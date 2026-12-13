#![forbid(unsafe_code)]

use core::{array, convert, mem};
use signature_kit_crypto::sha2::sha256;

use crate::db::{INVALID, dense_page};
use crate::decode::{DecodeOptions, InferenceOutput, decode_detections, decode_orientation};
use crate::error::{VisionModelError, VisionModelErrorCode, VisionResult};
use crate::gemm::{
    GemmI8RunSpec, MR, PackGemmSpec, PackedGemmF32, PackedGemmI8, pack_gemm_f32,
    pack_gemm_i8_nr8_k4, pad4, pad8, run_gemm_i8_rows,
};
use crate::ops::{
    Activation, ChannelMulMode, ChannelMulParams, ConcatParams, DenseConvParams, DwConvParams,
    Epilogue, GapLinearParams, GapParams, InferenceWorkspace, LayerOp, PackedDwF32, PwConvParams,
    SlotMeta, SplitArena, SplitArenaRequest, ceil_div, chw_to_nhwc_into, conv_out_dim, nhwc_to_chw,
    pack_dw_f32, run_channel_mul_nhwc, run_concat_nhwc, run_conv_nhwc, run_ctc_greedy_nhwc,
    run_dwconv_nhwc, run_gap_linear_nhwc, run_gap_nhwc, run_pwconv1x1_nhwc,
    run_upsample_nearest2x_nhwc, split_arena_mut, upsample_add, verify_finite_nhwc, zero_nhwc_tail,
};
use crate::resize::{
    ResizeToNhwcParams, input_shape, normalize_paper, resize_interleaved_to_nhwc_into,
};

pub const SKVM_MAGIC: [u8; 4] = *b"SKVM";
pub const SKVM_VERSION: u32 = 1;
pub const SKVM_VERSION_V2: u32 = 2;
pub const SKVM_MODEL_KIND_SIGN_SPOTTER_V1: u32 = 1;
pub const SKVM_MODEL_KIND_OCR_REC_V1: u32 = 2;
pub const SKVM_MODEL_KIND_OCR_DET_V1: u32 = 3;
pub const MODEL_FLAG_SIGNED_INPUT: u32 = 4;
pub const HEADER_SIZE: usize = 48;
pub const LAYER_DESC_SIZE: usize = 48;
pub const LAYER_DESC_SIZE_V2: usize = 64;
pub const ALIGN_BYTES: usize = 16;
pub const SHA256_SIZE: usize = 32;

pub const SLOT_MAIN: usize = 0;
pub const SLOT_BACKBONE: usize = 1;
pub const SLOT_DET_HEAD: usize = 2;
pub const SLOT_ORIENT_OUT: usize = 3;
pub const SLOT_DET_OUT: usize = 4;
const NUM_SLOTS_V1: usize = 5;
const NUM_SLOTS_V2: usize = 16;

pub const LAYER_FLAG_RESIDUAL_ADD: u8 = 1;
pub const LAYER_FLAG_PREPACKED_NR8_K4: u8 = 2;
pub const LAYER_FLAG_RESIDUAL_FROM_AUX: u8 = 4;
pub const LAYER_FLAG_EXPLICIT_PAD: u8 = 8;
pub const LAYER_FLAG_INT8_ACT: u8 = 16;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[non_exhaustive]
pub struct SkvmHeader {
    pub det_stride: u32,
    pub flags: u32,
    pub input_channels: u32,
    pub input_height: u32,
    pub input_width: u32,
    pub model_kind: u32,
    pub num_classes: u32,
    pub num_layers: u32,
    pub num_orientations: u32,
    pub version: u32,
}

#[derive(Clone, Debug, PartialEq)]
#[non_exhaustive]
pub struct SkvmLayer {
    pub act_scale: f32,
    pub act_shift: f32,
    pub activation: Activation,
    pub aux_slot: usize,
    pub bias: Vec<f32>,
    pub flags: u8,
    pub groups: u8,
    pub in_channels: u16,
    pub input_slot: usize,
    pub kernel_h: u16,
    pub kernel_w: u16,
    pub op: LayerOp,
    pub out_channels: u16,
    pub output_slot: usize,
    pub pad_h: u8,
    pub pad_w: u8,
    pub residual: bool,
    pub scales: Vec<f32>,
    pub stride: u8,
    pub stride_w: u8,
    pub weights: Vec<i8>,
}

impl SkvmLayer {
    #[inline]
    #[must_use]
    pub const fn is_prepacked_nr8_k4(&self) -> bool {
        (self.flags & LAYER_FLAG_PREPACKED_NR8_K4) != 0
    }

    #[inline]
    #[must_use]
    pub const fn is_residual_from_aux(&self) -> bool {
        (self.flags & LAYER_FLAG_RESIDUAL_FROM_AUX) != 0
    }

    #[inline]
    #[must_use]
    pub const fn uses_int8_act(&self) -> bool {
        (self.flags & LAYER_FLAG_INT8_ACT) != 0
    }
}

#[derive(Clone, Debug, PartialEq)]
#[non_exhaustive]
pub struct RawForwardOutput {
    pub backbone_shape: [usize; 3],
    pub det_map: Vec<f32>,
    pub det_shape: [usize; 3],
    pub orient_logits: Vec<f32>,
}

#[derive(Clone, Debug)]
enum PackedLayerWeights {
    Dw(PackedDwF32),
    Gemm(PackedGemmF32),
    None,
    Quantized(PackedGemmI8),
}

#[derive(Clone, Debug)]
struct PackedLayer {
    bias_pad: Vec<f32>,
    epilogue: Epilogue,
    weights: PackedLayerWeights,
}

#[derive(Clone, Debug)]
pub struct SkvmModel {
    header: SkvmHeader,
    layers: Vec<SkvmLayer>,
    num_slots: usize,
    packed: Vec<PackedLayer>,
    sha256: [u8; SHA256_SIZE],
}

#[derive(Clone, Copy, Debug)]
struct LayerShapeSpec {
    groups: usize,
    in_c: usize,
    kernel_h: u16,
    kernel_w: u16,
    op: LayerOp,
    out_c: usize,
    prepacked_nr8_k4: bool,
    stride_h: u8,
    stride_w: u8,
    version: u32,
}

#[derive(Clone, Copy, Debug)]
struct RawLayerPayloads {
    bias_len: usize,
    bias_offset: usize,
    scales_len: usize,
    scales_offset: usize,
    weights_len: usize,
    weights_offset: usize,
}

impl SkvmModel {
    /// # Errors
    ///
    /// Returns `VisionModelErrorCode::InferenceFailed` if the model graph overflows workspace dimensions.
    #[inline]
    pub fn create_workspace(&self) -> VisionResult<InferenceWorkspace> {
        let mut workspace = InferenceWorkspace::empty();
        let in_h = usize::try_from(self.header.input_height).map_err(|_err| {
            VisionModelError::new(
                VisionModelErrorCode::ModelCorrupt,
                "model input height exceeds addressable range",
            )
        })?;
        let in_w = usize::try_from(self.header.input_width).map_err(|_err| {
            VisionModelError::new(
                VisionModelErrorCode::ModelCorrupt,
                "model input width exceeds addressable range",
            )
        })?;
        let _stride = self.plan_workspace(in_h, in_w, &mut workspace)?;
        Ok(workspace)
    }

    /// # Errors
    ///
    /// Returns `VisionModelErrorCode::InferenceFailed` if the detection map or orientation logits are malformed.
    #[inline]
    pub fn decode_raw(
        &self,
        raw: &RawForwardOutput,
        options: DecodeOptions,
    ) -> VisionResult<InferenceOutput> {
        let num_classes = usize::try_from(self.header.num_classes).map_err(|_err| {
            VisionModelError::new(
                VisionModelErrorCode::InferenceFailed,
                "num_classes exceeds addressable range",
            )
        })?;
        let detections = decode_detections(
            &raw.det_map,
            num_classes,
            raw.det_shape[1],
            raw.det_shape[2],
            options,
        )?;
        let (orientation, orientation_confidence) = decode_orientation(&raw.orient_logits)?;
        Ok(InferenceOutput {
            detections,
            orientation,
            orientation_confidence,
        })
    }

    fn execute_all_layers(&self, workspace: &mut InferenceWorkspace) -> VisionResult<()> {
        for (layer, packed) in self.layers.iter().zip(self.packed.iter()) {
            execute_layer(layer, packed, workspace)?;
        }
        Ok(())
    }

    /// # Errors
    /// Rejects invalid input dimensions, non-finite samples or an inconsistent graph.
    #[inline]
    pub fn forward_chw<'arena>(
        &self,
        height: usize,
        width: usize,
        input: &[f32],
        workspace: &'arena mut InferenceWorkspace,
    ) -> VisionResult<&'arena InferenceWorkspace> {
        self.run_graph_from_chw(height, width, input, workspace)?;
        Ok(workspace)
    }

    /// # Errors
    /// Rejects invalid grayscale, RGB or RGBA buffers and incompatible graphs.
    #[inline]
    pub fn forward_pixels<'arena>(
        &self,
        width: u32,
        height: u32,
        channels_stride: usize,
        pixels: &[u8],
        workspace: &'arena mut InferenceWorkspace,
    ) -> VisionResult<&'arena InferenceWorkspace> {
        let src_w = usize::try_from(width).map_err(|_err| {
            VisionModelError::new(
                VisionModelErrorCode::InvalidInput,
                "image width exceeds addressable range",
            )
        })?;
        let src_h = usize::try_from(height).map_err(|_err| {
            VisionModelError::new(
                VisionModelErrorCode::InvalidInput,
                "image height exceeds addressable range",
            )
        })?;
        let max_w = usize::try_from(self.header.input_width).map_err(|_err| {
            VisionModelError::new(
                VisionModelErrorCode::ModelCorrupt,
                "model input width exceeds addressable range",
            )
        })?;
        let max_h = usize::try_from(self.header.input_height).map_err(|_err| {
            VisionModelError::new(
                VisionModelErrorCode::ModelCorrupt,
                "model input height exceeds addressable range",
            )
        })?;
        let in_channels = usize::try_from(self.header.input_channels).map_err(|_err| {
            VisionModelError::new(
                VisionModelErrorCode::ModelCorrupt,
                "model input channels exceed addressable range",
            )
        })?;

        let mut shape = input_shape(self.header.model_kind, src_h, src_w, max_h, max_w)?;
        if !matches!(channels_stride, 1 | 3 | 4)
            || pixels.len() != src_h.saturating_mul(src_w).saturating_mul(channels_stride)
        {
            return Err(INVALID);
        }
        if self.header.model_kind == SKVM_MODEL_KIND_OCR_DET_V1 {
            if max_h.max(max_w) == 960 && dense_page(pixels, src_w, src_h, channels_stride) {
                shape = (1472, 640);
            }
            normalize_paper(pixels, src_w, src_h, channels_stride, &mut workspace.paper)?;
        } else {
            workspace.paper.clear();
        }
        let (dst_h, dst_w) = shape;
        let c_pad = self.plan_workspace(dst_h, dst_w, workspace)?;
        let in_len = dst_h.saturating_mul(dst_w).saturating_mul(c_pad);
        let main_buf = workspace
            .slots
            .get(SLOT_MAIN)
            .map_or(SLOT_MAIN, |meta| meta.active_buf);
        let (start, _) = workspace.buf_range(main_buf)?;
        let dst_nhwc = workspace
            .arena
            .get_mut(start..start.saturating_add(in_len))
            .ok_or_else(|| {
                VisionModelError::new(VisionModelErrorCode::InferenceFailed, "invalid input range")
            })?;
        resize_interleaved_to_nhwc_into(
            if workspace.paper.is_empty() {
                pixels
            } else {
                &workspace.paper
            },
            &ResizeToNhwcParams {
                c_pad,
                channels_stride,
                dst_channels: in_channels,
                dst_h,
                dst_w,
                src_h,
                src_w,
                signed: self.header.version == SKVM_VERSION_V2
                    && self.header.flags & MODEL_FLAG_SIGNED_INPUT != 0,
            },
            dst_nhwc,
            &mut workspace.taps,
        )?;
        if let Some(meta) = workspace.slots.get_mut(SLOT_MAIN) {
            meta.channels = in_channels;
            meta.c_pad = c_pad;
            meta.height = dst_h;
            meta.width = dst_w;
            meta.populated = true;
        }

        self.execute_all_layers(workspace)?;
        Ok(workspace)
    }

    /// # Errors
    ///
    /// Returns `VisionModelErrorCode::ModelCorrupt` on SHA-256 mismatch, truncation, or invalid payload metadata,
    /// or `VisionModelErrorCode::UnsupportedFormat` on unsupported magic, version, model kind, or op code.
    #[inline]
    pub fn from_bytes(bytes: &[u8]) -> VisionResult<Self> {
        Self::from_bytes_with_payloads::<true>(bytes)
    }

    pub(crate) fn from_bytes_with_payloads<const RETAIN_PAYLOADS: bool>(
        bytes: &[u8],
    ) -> VisionResult<Self> {
        let min_len = HEADER_SIZE.saturating_add(SHA256_SIZE);
        if bytes.len() < min_len {
            return Err(VisionModelError::new(
                VisionModelErrorCode::ModelCorrupt,
                "SKVM binary is smaller than minimum header + SHA-256 footer size",
            ));
        }
        let body_len = bytes.len().saturating_sub(SHA256_SIZE);
        let (body, footer) = bytes.split_at(body_len);
        let expected_digest = sha256(body);
        if footer != expected_digest {
            return Err(VisionModelError::new(
                VisionModelErrorCode::ModelCorrupt,
                "SKVM SHA-256 integrity footer mismatch",
            ));
        }

        let header = parse_header(body)?;
        let desc_size = if header.version == SKVM_VERSION_V2 {
            LAYER_DESC_SIZE_V2
        } else {
            LAYER_DESC_SIZE
        };
        let num_slots = if header.version == SKVM_VERSION_V2 {
            NUM_SLOTS_V2
        } else {
            NUM_SLOTS_V1
        };
        let num_layers = usize::try_from(header.num_layers).map_err(|_err| {
            VisionModelError::new(
                VisionModelErrorCode::ModelCorrupt,
                "layer count exceeds addressable range",
            )
        })?;
        let table_bytes = num_layers.checked_mul(desc_size).ok_or_else(|| {
            VisionModelError::new(
                VisionModelErrorCode::ModelCorrupt,
                "layer descriptor table size overflow",
            )
        })?;
        let table_end = HEADER_SIZE.checked_add(table_bytes).ok_or_else(|| {
            VisionModelError::new(
                VisionModelErrorCode::ModelCorrupt,
                "layer descriptor table end overflow",
            )
        })?;
        if table_end > body.len() {
            return Err(VisionModelError::new(
                VisionModelErrorCode::ModelCorrupt,
                "SKVM binary truncated inside layer descriptor table",
            ));
        }

        let mut layers = Vec::with_capacity(num_layers);
        let mut packed = Vec::with_capacity(num_layers);
        for idx in 0..num_layers {
            let offset = HEADER_SIZE.saturating_add(idx.saturating_mul(desc_size));
            let mut layer = parse_layer(body, offset, table_end, header.version, num_slots)?;
            let packed_layer = pack_layer(&layer)?;
            if !RETAIN_PAYLOADS {
                layer.weights = Vec::new();
                layer.scales = Vec::new();
                layer.bias = Vec::new();
            }
            layers.push(layer);
            packed.push(packed_layer);
        }

        Ok(Self {
            header,
            layers,
            num_slots,
            packed,
            sha256: expected_digest,
        })
    }

    #[inline]
    #[must_use]
    pub const fn header(&self) -> SkvmHeader {
        self.header
    }

    /// # Errors
    ///
    /// Returns `VisionModelErrorCode::InvalidInput` if tensor dimensions or values are invalid,
    /// or `VisionModelErrorCode::InferenceFailed` if layer execution fails.
    #[inline]
    pub fn infer_chw(
        &self,
        height: usize,
        width: usize,
        input_chw: &[f32],
    ) -> VisionResult<RawForwardOutput> {
        let mut workspace = InferenceWorkspace::empty();
        self.infer_chw_with_workspace(height, width, input_chw, &mut workspace)
    }

    /// # Errors
    ///
    /// Returns `VisionModelErrorCode::InvalidInput` if tensor dimensions or values are invalid,
    /// or `VisionModelErrorCode::InferenceFailed` if layer execution fails.
    #[inline]
    pub fn infer_chw_with_workspace(
        &self,
        height: usize,
        width: usize,
        input_chw: &[f32],
        workspace: &mut InferenceWorkspace,
    ) -> VisionResult<RawForwardOutput> {
        self.run_graph_from_chw(height, width, input_chw, workspace)?;
        extract_forward_output(workspace)
    }

    fn infer_interleaved_with_workspace(
        &self,
        width: u32,
        height: u32,
        channels_stride: usize,
        pixels: &[u8],
        options: DecodeOptions,
        workspace: &mut InferenceWorkspace,
    ) -> VisionResult<InferenceOutput> {
        let outputs = self.forward_pixels(width, height, channels_stride, pixels, workspace)?;
        let raw = extract_forward_output(outputs)?;
        self.decode_raw(&raw, options)
    }

    /// # Errors
    ///
    /// Returns `VisionModelErrorCode::InvalidInput` if image dimensions or buffer size are invalid,
    /// or `VisionModelErrorCode::InferenceFailed` if inference fails.
    #[inline]
    pub fn infer_rgb(&self, width: u32, height: u32, rgb: &[u8]) -> VisionResult<InferenceOutput> {
        self.infer_rgb_with_options(width, height, rgb, DecodeOptions::default())
    }

    /// # Errors
    ///
    /// Returns `VisionModelErrorCode::InvalidInput` if image dimensions or buffer size are invalid,
    /// or `VisionModelErrorCode::InferenceFailed` if inference fails.
    #[inline]
    pub fn infer_rgb_with_options(
        &self,
        width: u32,
        height: u32,
        rgb: &[u8],
        options: DecodeOptions,
    ) -> VisionResult<InferenceOutput> {
        let mut workspace = InferenceWorkspace::empty();
        self.infer_interleaved_with_workspace(width, height, 3, rgb, options, &mut workspace)
    }

    /// # Errors
    ///
    /// Returns `VisionModelErrorCode::InvalidInput` if image dimensions or buffer size are invalid,
    /// or `VisionModelErrorCode::InferenceFailed` if inference fails.
    #[inline]
    pub fn infer_rgba(
        &self,
        width: u32,
        height: u32,
        rgba: &[u8],
    ) -> VisionResult<InferenceOutput> {
        self.infer_rgba_with_options(width, height, rgba, DecodeOptions::default())
    }

    /// # Errors
    ///
    /// Returns `VisionModelErrorCode::InvalidInput` if image dimensions or buffer size are invalid,
    /// or `VisionModelErrorCode::InferenceFailed` if inference fails.
    #[inline]
    pub fn infer_rgba_with_options(
        &self,
        width: u32,
        height: u32,
        rgba: &[u8],
        options: DecodeOptions,
    ) -> VisionResult<InferenceOutput> {
        let mut workspace = InferenceWorkspace::empty();
        self.infer_interleaved_with_workspace(width, height, 4, rgba, options, &mut workspace)
    }

    /// # Errors
    ///
    /// Returns `VisionModelErrorCode::InvalidInput` if image dimensions or buffer size are invalid,
    /// or `VisionModelErrorCode::InferenceFailed` if inference fails.
    #[inline]
    pub fn infer_rgba_with_workspace(
        &self,
        width: u32,
        height: u32,
        rgba: &[u8],
        options: DecodeOptions,
        workspace: &mut InferenceWorkspace,
    ) -> VisionResult<InferenceOutput> {
        self.infer_interleaved_with_workspace(width, height, 4, rgba, options, workspace)
    }

    /// # Errors
    ///
    /// Returns `VisionModelErrorCode::InvalidInput` if tensor dimensions or values are invalid,
    /// or `VisionModelErrorCode::InferenceFailed` if layer execution or slot extraction fails.
    #[inline]
    pub fn infer_slot_chw_with_workspace(
        &self,
        height: usize,
        width: usize,
        input_chw: &[f32],
        output_slot: usize,
        workspace: &mut InferenceWorkspace,
    ) -> VisionResult<([usize; 3], Vec<f32>)> {
        self.run_graph_from_chw(height, width, input_chw, workspace)?;
        extract_slot_chw(workspace, output_slot)
    }

    #[inline]
    #[must_use]
    pub fn layers(&self) -> &[SkvmLayer] {
        &self.layers
    }

    fn plan_workspace(
        &self,
        in_h: usize,
        in_w: usize,
        workspace: &mut InferenceWorkspace,
    ) -> VisionResult<usize> {
        let in_channels = usize::try_from(self.header.input_channels).map_err(|_err| {
            VisionModelError::new(
                VisionModelErrorCode::ModelCorrupt,
                "input channels exceed addressable range",
            )
        })?;
        let num_slots = self.num_slots;
        let mut caps = [0_usize; 17];
        let mut buffers: [usize; 16] = array::from_fn(convert::identity);
        let mut pong = num_slots;
        let mut shapes = [None; 16];

        let compact = matches!(self.layers.as_slice(), [stem, next, ..]
            if stem.op == LayerOp::Conv3x3
                && !stem.residual
                && next.op == LayerOp::DwConv3x3
                && next.input_slot == stem.output_slot
                && !next.residual
                && next.output_slot == SLOT_MAIN);
        let input_stride = if compact {
            in_channels
        } else {
            pad8(in_channels)
        };
        let main_len = in_h
            .checked_mul(in_w)
            .and_then(|area| area.checked_mul(input_stride))
            .ok_or_else(|| {
                VisionModelError::new(
                    VisionModelErrorCode::InferenceFailed,
                    "input NHWC tensor size overflow",
                )
            })?;
        if let Some(slot_cap) = caps.get_mut(SLOT_MAIN) {
            *slot_cap = main_len;
        }
        if let Some(shape) = shapes.get_mut(SLOT_MAIN) {
            *shape = Some((in_channels, in_h, in_w));
        }

        let mut gather_cap = 0_usize;
        let mut i8_cap = 0_usize;

        for (layer, packed) in self.layers.iter().zip(self.packed.iter()) {
            if layer.op == LayerOp::HeadDecode {
                continue;
            }
            let Some(&(cur_c, cur_h, cur_w)) =
                shapes.get(layer.input_slot).and_then(Option::as_ref)
            else {
                return Err(VisionModelError::new(
                    VisionModelErrorCode::InferenceFailed,
                    "uninitialized graph input",
                ));
            };
            let (out_c, out_h, out_w) = compute_layer_output_shape(layer, cur_c, cur_h, cur_w)?;
            let out_len = out_h
                .checked_mul(out_w)
                .and_then(|area| area.checked_mul(pad8(out_c)))
                .ok_or_else(|| {
                    VisionModelError::new(
                        VisionModelErrorCode::InferenceFailed,
                        "layer output NHWC tensor size overflow",
                    )
                })?;

            if layer.op == LayerOp::UpsampleBilinear2xAdd
                && (cur_c != usize::from(layer.in_channels)
                    || shapes.get(layer.aux_slot) != Some(&Some((out_c, out_h, out_w))))
            {
                return Err(VisionModelError::new(
                    VisionModelErrorCode::InferenceFailed,
                    "bilinear lateral shape mismatch",
                ));
            }
            let reads_aux = layer.is_residual_from_aux()
                || matches!(
                    layer.op,
                    LayerOp::ChannelMul | LayerOp::Concat | LayerOp::UpsampleBilinear2xAdd
                );
            let dst = plan_output(
                &mut buffers,
                &mut pong,
                layer.input_slot,
                layer.output_slot,
                reads_aux.then_some(layer.aux_slot),
            )?;
            if let Some(cap) = caps.get_mut(dst) {
                *cap = (*cap).max(out_len);
            }
            if let Some(shape) = shapes.get_mut(layer.output_slot) {
                *shape = Some((out_c, out_h, out_w));
            }

            match &packed.weights {
                PackedLayerWeights::Gemm(weights) => {
                    let rows = if layer.op == LayerOp::GapLinear {
                        1
                    } else if layer.op == LayerOp::PwConv1x1
                        && layer.stride == 1
                        && layer.stride_w == 1
                    {
                        0
                    } else {
                        MR
                    };
                    gather_cap = gather_cap.max(rows.saturating_mul(weights.k_pad));
                }
                PackedLayerWeights::Quantized(weights) => {
                    i8_cap = i8_cap.max(weights.k_blocks4.saturating_mul(4));
                }
                PackedLayerWeights::Dw(_) | PackedLayerWeights::None => {}
            }
        }

        workspace.configure(num_slots, &caps, gather_cap, i8_cap)?;
        Ok(input_stride)
    }

    fn run_graph_from_chw(
        &self,
        height: usize,
        width: usize,
        input_chw: &[f32],
        workspace: &mut InferenceWorkspace,
    ) -> VisionResult<()> {
        let in_channels = usize::try_from(self.header.input_channels).map_err(|_err| {
            VisionModelError::new(
                VisionModelErrorCode::InvalidInput,
                "input channels exceed addressable range",
            )
        })?;
        if height == 0
            || width == 0
            || height
                .checked_mul(width)
                .and_then(|area| area.checked_mul(in_channels))
                != Some(input_chw.len())
        {
            return Err(VisionModelError::new(
                VisionModelErrorCode::InvalidInput,
                "invalid input tensor dimensions",
            ));
        }
        if input_chw.iter().any(|val| !val.is_finite()) {
            return Err(VisionModelError::new(
                VisionModelErrorCode::InvalidInput,
                "input tensor contains non-finite values",
            ));
        }

        let c_pad = self.plan_workspace(height, width, workspace)?;
        let in_len = height.saturating_mul(width).saturating_mul(c_pad);
        let main_buf = workspace
            .slots
            .get(SLOT_MAIN)
            .map_or(SLOT_MAIN, |meta| meta.active_buf);
        let dst = workspace.slice_buf_mut(main_buf, in_len)?;
        chw_to_nhwc_into(input_chw, in_channels, height, width, c_pad, dst)?;
        if let Some(meta) = workspace.slots.get_mut(SLOT_MAIN) {
            meta.channels = in_channels;
            meta.c_pad = c_pad;
            meta.height = height;
            meta.width = width;
            meta.populated = true;
        }

        self.execute_all_layers(workspace)
    }

    #[inline]
    #[must_use]
    pub const fn sha256(&self) -> [u8; SHA256_SIZE] {
        self.sha256
    }
}

fn read_u16_le(bytes: &[u8], offset: usize) -> VisionResult<u16> {
    let end = offset.checked_add(2).ok_or_else(|| {
        VisionModelError::new(VisionModelErrorCode::ModelCorrupt, "u16 offset overflow")
    })?;
    let slice = bytes.get(offset..end).ok_or_else(|| {
        VisionModelError::new(
            VisionModelErrorCode::ModelCorrupt,
            "unexpected end of model bytes reading u16",
        )
    })?;
    let arr: [u8; 2] = slice.try_into().map_err(|_err| {
        VisionModelError::new(VisionModelErrorCode::ModelCorrupt, "invalid u16 slice")
    })?;
    Ok(u16::from_le_bytes(arr))
}

fn read_u32_le(bytes: &[u8], offset: usize) -> VisionResult<u32> {
    let end = offset.checked_add(4).ok_or_else(|| {
        VisionModelError::new(VisionModelErrorCode::ModelCorrupt, "u32 offset overflow")
    })?;
    let slice = bytes.get(offset..end).ok_or_else(|| {
        VisionModelError::new(
            VisionModelErrorCode::ModelCorrupt,
            "unexpected end of model bytes reading u32",
        )
    })?;
    let arr: [u8; 4] = slice.try_into().map_err(|_err| {
        VisionModelError::new(VisionModelErrorCode::ModelCorrupt, "invalid u32 slice")
    })?;
    Ok(u32::from_le_bytes(arr))
}

fn read_f32_le(bytes: &[u8], offset: usize) -> VisionResult<f32> {
    let bits = read_u32_le(bytes, offset)?;
    let val = f32::from_bits(bits);
    if !val.is_finite() {
        return Err(VisionModelError::new(
            VisionModelErrorCode::ModelCorrupt,
            "non-finite f32 parameter in SKVM descriptor",
        ));
    }
    Ok(val)
}

fn read_usize_le(bytes: &[u8], offset: usize) -> VisionResult<usize> {
    usize::try_from(read_u32_le(bytes, offset)?).map_err(|_err| {
        VisionModelError::new(
            VisionModelErrorCode::ModelCorrupt,
            "u32 field exceeds addressable range",
        )
    })
}

fn read_f32_vec(
    body: &[u8],
    offset: usize,
    count: usize,
    table_end: usize,
) -> VisionResult<Vec<f32>> {
    if offset.checked_rem(ALIGN_BYTES) != Some(0) || offset < table_end {
        return Err(VisionModelError::new(
            VisionModelErrorCode::ModelCorrupt,
            "f32 tensor offset is unaligned or overlaps header/table",
        ));
    }
    let byte_len = count.checked_mul(4).ok_or_else(|| {
        VisionModelError::new(
            VisionModelErrorCode::ModelCorrupt,
            "f32 tensor length overflow",
        )
    })?;
    let end = offset.checked_add(byte_len).ok_or_else(|| {
        VisionModelError::new(
            VisionModelErrorCode::ModelCorrupt,
            "f32 tensor end overflow",
        )
    })?;
    let slice = body.get(offset..end).ok_or_else(|| {
        VisionModelError::new(
            VisionModelErrorCode::ModelCorrupt,
            "f32 tensor slice out of bounds",
        )
    })?;
    let mut values = Vec::with_capacity(count);
    for &chunk in slice.as_chunks::<4>().0 {
        let val = f32::from_le_bytes(chunk);
        if !val.is_finite() {
            return Err(VisionModelError::new(
                VisionModelErrorCode::ModelCorrupt,
                "non-finite scale or bias value in model weights",
            ));
        }
        values.push(val);
    }
    Ok(values)
}

fn read_i8_vec(
    body: &[u8],
    offset: usize,
    count: usize,
    table_end: usize,
) -> VisionResult<Vec<i8>> {
    if offset.checked_rem(ALIGN_BYTES) != Some(0) || offset < table_end {
        return Err(VisionModelError::new(
            VisionModelErrorCode::ModelCorrupt,
            "i8 weight tensor offset is unaligned or overlaps header/table",
        ));
    }
    let end = offset.checked_add(count).ok_or_else(|| {
        VisionModelError::new(
            VisionModelErrorCode::ModelCorrupt,
            "i8 weight tensor end overflow",
        )
    })?;
    let slice = body.get(offset..end).ok_or_else(|| {
        VisionModelError::new(
            VisionModelErrorCode::ModelCorrupt,
            "i8 weight tensor slice out of bounds",
        )
    })?;
    let mut values = Vec::with_capacity(count);
    for &byte in slice {
        values.push(i8::from_le_bytes([byte]));
    }
    Ok(values)
}

fn parse_header(body: &[u8]) -> VisionResult<SkvmHeader> {
    let magic = body.get(0..4).ok_or_else(|| {
        VisionModelError::new(VisionModelErrorCode::ModelCorrupt, "missing SKVM header")
    })?;
    if magic != SKVM_MAGIC {
        return Err(VisionModelError::new(
            VisionModelErrorCode::UnsupportedFormat,
            "invalid SKVM magic bytes",
        ));
    }
    let version = read_u32_le(body, 4)?;
    if version != SKVM_VERSION && version != SKVM_VERSION_V2 {
        return Err(VisionModelError::new(
            VisionModelErrorCode::UnsupportedFormat,
            "unsupported SKVM format version",
        ));
    }
    let model_kind = read_u32_le(body, 8)?;
    let kind_supported = if version == SKVM_VERSION {
        model_kind == SKVM_MODEL_KIND_SIGN_SPOTTER_V1
    } else {
        matches!(
            model_kind,
            SKVM_MODEL_KIND_SIGN_SPOTTER_V1
                | SKVM_MODEL_KIND_OCR_REC_V1
                | SKVM_MODEL_KIND_OCR_DET_V1
        )
    };
    if !kind_supported {
        return Err(VisionModelError::new(
            VisionModelErrorCode::UnsupportedFormat,
            "unsupported SKVM model kind",
        ));
    }
    let input_width = read_u32_le(body, 12)?;
    let input_height = read_u32_le(body, 16)?;
    let input_channels = read_u32_le(body, 20)?;
    let num_classes = read_u32_le(body, 24)?;
    let num_orientations = read_u32_le(body, 28)?;
    let det_stride = read_u32_le(body, 32)?;
    let num_layers = read_u32_le(body, 36)?;
    let flags = read_u32_le(body, 40)?;
    let reserved = read_u32_le(body, 44)?;

    if reserved != 0 {
        return Err(VisionModelError::new(
            VisionModelErrorCode::ModelCorrupt,
            "non-zero reserved field in SKVM header",
        ));
    }
    let channels_ok = if version == SKVM_VERSION {
        input_channels == 3
    } else {
        input_channels == 1 || input_channels == 3
    };
    let orient_ok = if model_kind == SKVM_MODEL_KIND_SIGN_SPOTTER_V1 {
        num_orientations == 4
    } else {
        num_orientations == 0 || num_orientations == 4
    };
    if input_width == 0
        || input_height == 0
        || !channels_ok
        || num_classes == 0
        || !orient_ok
        || det_stride == 0
        || num_layers == 0
    {
        return Err(VisionModelError::new(
            VisionModelErrorCode::ModelCorrupt,
            "invalid SKVM header dimensions or layer count",
        ));
    }

    Ok(SkvmHeader {
        det_stride,
        flags,
        input_channels,
        input_height,
        input_width,
        model_kind,
        num_classes,
        num_layers,
        num_orientations,
        version,
    })
}

fn expected_weight_count(spec: LayerShapeSpec) -> VisionResult<Option<usize>> {
    match spec.op {
        LayerOp::HeadDecode
        | LayerOp::UpsampleBilinear2xAdd
        | LayerOp::UpsampleNearest2x
        | LayerOp::Concat
        | LayerOp::Gap
        | LayerOp::ChannelMul
        | LayerOp::CtcGreedy => Ok(None),
        LayerOp::DwConv3x3 => {
            let valid_kernel = if spec.version == SKVM_VERSION {
                spec.kernel_h == 3 && spec.kernel_w == 3
            } else {
                spec.kernel_h > 0 && spec.kernel_w > 0
            };
            if spec.in_c == 0
                || spec.in_c != spec.out_c
                || !valid_kernel
                || spec.stride_h == 0
                || spec.stride_w == 0
            {
                return Err(VisionModelError::new(
                    VisionModelErrorCode::ModelCorrupt,
                    "invalid dwconv layer parameters",
                ));
            }
            let taps = usize::from(spec.kernel_h).saturating_mul(usize::from(spec.kernel_w));
            let count = spec.out_c.checked_mul(taps).ok_or_else(|| {
                VisionModelError::new(
                    VisionModelErrorCode::ModelCorrupt,
                    "dwconv weight count overflow",
                )
            })?;
            Ok(Some(count))
        }
        LayerOp::PwConv1x1 => {
            if spec.in_c == 0
                || spec.out_c == 0
                || spec.groups != 1
                || spec.kernel_h != 1
                || spec.kernel_w != 1
                || spec.stride_h == 0
                || spec.stride_w == 0
            {
                return Err(VisionModelError::new(
                    VisionModelErrorCode::ModelCorrupt,
                    "invalid pwconv1x1 layer parameters",
                ));
            }
            let count = if spec.prepacked_nr8_k4 {
                pad8(spec.out_c).checked_mul(pad4(spec.in_c))
            } else {
                spec.out_c.checked_mul(spec.in_c)
            }
            .ok_or_else(|| {
                VisionModelError::new(
                    VisionModelErrorCode::ModelCorrupt,
                    "pwconv1x1 weight count overflow",
                )
            })?;
            Ok(Some(count))
        }
        LayerOp::GapLinear => {
            if spec.in_c == 0 || spec.out_c == 0 || spec.groups != 1 {
                return Err(VisionModelError::new(
                    VisionModelErrorCode::ModelCorrupt,
                    "invalid gap_linear layer parameters",
                ));
            }
            let count = if spec.prepacked_nr8_k4 {
                pad8(spec.out_c).checked_mul(pad4(spec.in_c))
            } else {
                spec.out_c.checked_mul(spec.in_c)
            }
            .ok_or_else(|| {
                VisionModelError::new(
                    VisionModelErrorCode::ModelCorrupt,
                    "gap_linear weight count overflow",
                )
            })?;
            Ok(Some(count))
        }
        LayerOp::Conv3x3 => {
            let groups = spec.groups.max(1);
            if spec.in_c == 0
                || spec.out_c == 0
                || spec.kernel_h == 0
                || spec.kernel_w == 0
                || spec.stride_h == 0
                || spec.stride_w == 0
                || spec.in_c.checked_rem(groups) != Some(0)
                || spec.out_c.checked_rem(groups) != Some(0)
            {
                return Err(VisionModelError::new(
                    VisionModelErrorCode::ModelCorrupt,
                    "invalid conv3x3 layer parameters",
                ));
            }
            let in_per_g = spec.in_c.checked_div(groups).unwrap_or(0);
            let k_dim = in_per_g
                .saturating_mul(usize::from(spec.kernel_h))
                .saturating_mul(usize::from(spec.kernel_w));
            let count = if spec.prepacked_nr8_k4 {
                pad8(spec.out_c).checked_mul(pad4(k_dim))
            } else {
                spec.out_c.checked_mul(k_dim)
            }
            .ok_or_else(|| {
                VisionModelError::new(
                    VisionModelErrorCode::ModelCorrupt,
                    "conv3x3 weight count overflow",
                )
            })?;
            Ok(Some(count))
        }
    }
}

fn load_layer_tensors(
    body: &[u8],
    table_end: usize,
    spec: LayerShapeSpec,
    payloads: RawLayerPayloads,
) -> VisionResult<(Vec<i8>, Vec<f32>, Vec<f32>)> {
    let Some(expected_weights) = expected_weight_count(spec)? else {
        if payloads.weights_len != 0 || payloads.scales_len != 0 || payloads.bias_len != 0 {
            return Err(VisionModelError::new(
                VisionModelErrorCode::ModelCorrupt,
                "parameterless layer must not carry weight payloads",
            ));
        }
        return Ok((Vec::new(), Vec::new(), Vec::new()));
    };

    if payloads.weights_len != expected_weights
        || payloads.scales_len != spec.out_c
        || payloads.bias_len != spec.out_c
    {
        return Err(VisionModelError::new(
            VisionModelErrorCode::ModelCorrupt,
            "layer tensor lengths do not match layer shape",
        ));
    }

    Ok((
        read_i8_vec(
            body,
            payloads.weights_offset,
            payloads.weights_len,
            table_end,
        )?,
        read_f32_vec(body, payloads.scales_offset, payloads.scales_len, table_end)?,
        read_f32_vec(body, payloads.bias_offset, payloads.bias_len, table_end)?,
    ))
}

fn parse_layer_ext(
    body: &[u8],
    offset: usize,
    version: u32,
    layer_flags: u8,
    stride: u8,
    kernel_h: u16,
    kernel_w: u16,
) -> VisionResult<(usize, u8, u8, u8, u8, f32, f32)> {
    let field_44 = read_usize_le(body, offset.saturating_add(44))?;
    let auto_pad_y = u8::try_from(kernel_h >> 1_u16).unwrap_or(0);
    let auto_pad_x = u8::try_from(kernel_w >> 1_u16).unwrap_or(0);
    if version != SKVM_VERSION_V2 {
        if field_44 != 0 {
            return Err(VisionModelError::new(
                VisionModelErrorCode::ModelCorrupt,
                "non-zero reserved field in layer descriptor",
            ));
        }
        return Ok((0, stride, auto_pad_y, auto_pad_x, 1, 1.0, 0.0));
    }

    let sw_raw = body.get(offset.saturating_add(48)).copied().unwrap_or(0);
    let raw_pad_y = body.get(offset.saturating_add(49)).copied().unwrap_or(0);
    let raw_pad_x = body.get(offset.saturating_add(50)).copied().unwrap_or(0);
    let grp_raw = body.get(offset.saturating_add(51)).copied().unwrap_or(1);
    let scale_raw = read_f32_le(body, offset.saturating_add(52))?;
    let shift_raw = read_f32_le(body, offset.saturating_add(56))?;
    let reserved_v2 = read_u32_le(body, offset.saturating_add(60))?;
    if reserved_v2 != 0 {
        return Err(VisionModelError::new(
            VisionModelErrorCode::ModelCorrupt,
            "non-zero reserved field in SKVM v2 layer descriptor",
        ));
    }
    let explicit_pad = (layer_flags & LAYER_FLAG_EXPLICIT_PAD) != 0;
    Ok((
        field_44,
        if sw_raw == 0 { stride } else { sw_raw },
        if explicit_pad { raw_pad_y } else { auto_pad_y },
        if explicit_pad { raw_pad_x } else { auto_pad_x },
        if grp_raw == 0 { 1 } else { grp_raw },
        if scale_raw == 0.0 { 1.0 } else { scale_raw },
        shift_raw,
    ))
}

fn parse_layer(
    body: &[u8],
    offset: usize,
    table_end: usize,
    version: u32,
    num_slots: usize,
) -> VisionResult<SkvmLayer> {
    let [op_raw, act_raw, stride, layer_flags] = read_u32_le(body, offset)?.to_le_bytes();

    let op = LayerOp::from_u8(op_raw).ok_or_else(|| {
        VisionModelError::new(
            VisionModelErrorCode::UnsupportedFormat,
            "unknown layer op in SKVM descriptor",
        )
    })?;
    let activation = Activation::from_u8(act_raw).ok_or_else(|| {
        VisionModelError::new(
            VisionModelErrorCode::UnsupportedFormat,
            "unknown activation in SKVM descriptor",
        )
    })?;

    let in_channels = read_u16_le(body, offset.saturating_add(4))?;
    let out_channels = read_u16_le(body, offset.saturating_add(6))?;
    let kernel_h = read_u16_le(body, offset.saturating_add(8))?;
    let kernel_w = read_u16_le(body, offset.saturating_add(10))?;
    let payloads = RawLayerPayloads {
        bias_len: read_usize_le(body, offset.saturating_add(32))?,
        bias_offset: read_usize_le(body, offset.saturating_add(28))?,
        scales_len: read_usize_le(body, offset.saturating_add(24))?,
        scales_offset: read_usize_le(body, offset.saturating_add(20))?,
        weights_len: read_usize_le(body, offset.saturating_add(16))?,
        weights_offset: read_usize_le(body, offset.saturating_add(12))?,
    };
    let input_slot = read_usize_le(body, offset.saturating_add(36))?;
    let output_slot = read_usize_le(body, offset.saturating_add(40))?;
    let (aux_slot, stride_w, pad_h, pad_w, groups, act_scale, act_shift) = parse_layer_ext(
        body,
        offset,
        version,
        layer_flags,
        stride,
        kernel_h,
        kernel_w,
    )?;

    if input_slot >= num_slots || output_slot >= num_slots || aux_slot >= num_slots {
        return Err(VisionModelError::new(
            VisionModelErrorCode::ModelCorrupt,
            "layer buffer slot out of bounds",
        ));
    }

    if op == LayerOp::UpsampleBilinear2xAdd
        && (version != SKVM_VERSION_V2
            || in_channels == 0
            || in_channels != out_channels
            || input_slot == aux_slot
            || activation != Activation::None
            || layer_flags != 0
            || kernel_h != 0
            || kernel_w != 0
            || stride != 0
            || stride_w != 0
            || groups != 1
            || act_scale.to_bits() != 1.0_f32.to_bits()
            || act_shift != 0.0)
    {
        return Err(VisionModelError::new(
            VisionModelErrorCode::ModelCorrupt,
            "invalid bilinear add descriptor",
        ));
    }

    let normalized_flags = if version == SKVM_VERSION_V2 {
        layer_flags
    } else {
        layer_flags & LAYER_FLAG_RESIDUAL_ADD
    };
    let prepacked_nr8_k4 = (normalized_flags & LAYER_FLAG_PREPACKED_NR8_K4) != 0;
    let shape_spec = LayerShapeSpec {
        groups: usize::from(groups),
        in_c: usize::from(in_channels),
        kernel_h,
        kernel_w,
        op,
        out_c: usize::from(out_channels),
        prepacked_nr8_k4,
        stride_h: stride,
        stride_w,
        version,
    };
    let (weights, scales, bias) = load_layer_tensors(body, table_end, shape_spec, payloads)?;

    Ok(SkvmLayer {
        act_scale,
        act_shift,
        activation,
        aux_slot,
        bias,
        flags: normalized_flags,
        groups,
        in_channels,
        input_slot,
        kernel_h,
        kernel_w,
        op,
        out_channels,
        output_slot,
        pad_h,
        pad_w,
        residual: (normalized_flags & LAYER_FLAG_RESIDUAL_ADD) != 0,
        scales,
        stride,
        stride_w,
        weights,
    })
}

fn pack_layer(layer: &SkvmLayer) -> VisionResult<PackedLayer> {
    let has_affine =
        (layer.act_scale - 1.0).abs() > f32::EPSILON || layer.act_shift.abs() > f32::EPSILON;
    let epilogue = Epilogue {
        act_scale: layer.act_scale,
        act_shift: layer.act_shift,
        activation: layer.activation,
        has_affine,
    };
    let out_c = usize::from(layer.out_channels);
    let mut bias_pad = vec![0.0_f32; pad8(out_c)];
    for (dst, &src) in bias_pad.iter_mut().zip(layer.bias.iter()) {
        *dst = src;
    }

    let weights = match layer.op {
        LayerOp::DwConv3x3 => PackedLayerWeights::Dw(pack_dw_f32(
            out_c,
            usize::from(layer.kernel_h),
            usize::from(layer.kernel_w),
            &layer.weights,
            &layer.scales,
        )?),
        LayerOp::PwConv1x1 | LayerOp::GapLinear | LayerOp::Conv3x3 => {
            let (kh, kw) = if layer.op == LayerOp::GapLinear {
                (1_usize, 1_usize)
            } else {
                (usize::from(layer.kernel_h), usize::from(layer.kernel_w))
            };
            let spec = PackGemmSpec {
                groups: usize::from(layer.groups).max(1),
                in_channels: usize::from(layer.in_channels),
                kernel_h: kh,
                kernel_w: kw,
                out_channels: out_c,
                prepacked_nr8_k4: layer.is_prepacked_nr8_k4(),
                scales: &layer.scales,
                weights: &layer.weights,
            };
            if layer.uses_int8_act()
                && layer.op == LayerOp::PwConv1x1
                && layer.stride == 1
                && layer.stride_w == 1
            {
                PackedLayerWeights::Quantized(pack_gemm_i8_nr8_k4(&spec)?)
            } else {
                PackedLayerWeights::Gemm(pack_gemm_f32(&spec)?)
            }
        }
        LayerOp::HeadDecode
        | LayerOp::UpsampleBilinear2xAdd
        | LayerOp::UpsampleNearest2x
        | LayerOp::Concat
        | LayerOp::Gap
        | LayerOp::ChannelMul
        | LayerOp::CtcGreedy => PackedLayerWeights::None,
    };

    Ok(PackedLayer {
        bias_pad,
        epilogue,
        weights,
    })
}

fn plan_output(
    buffers: &mut [usize],
    pong: &mut usize,
    input: usize,
    output: usize,
    aux: Option<usize>,
) -> VisionResult<usize> {
    let dst = buffers.get_mut(output).ok_or_else(|| {
        VisionModelError::new(
            VisionModelErrorCode::InferenceFailed,
            "invalid destination slot",
        )
    })?;
    if input == output || aux == Some(output) {
        mem::swap(dst, pong);
    }
    Ok(*dst)
}

fn compute_layer_output_shape(
    layer: &SkvmLayer,
    in_c: usize,
    in_h: usize,
    in_w: usize,
) -> VisionResult<(usize, usize, usize)> {
    let out_c = usize::from(layer.out_channels);
    match layer.op {
        LayerOp::DwConv3x3 => {
            let oh = if usize::from(layer.kernel_h) == 3
                && usize::from(layer.pad_h) == 1
                && layer.stride > 0
            {
                ceil_div(in_h, usize::from(layer.stride))?
            } else {
                conv_out_dim(
                    in_h,
                    usize::from(layer.kernel_h),
                    usize::from(layer.stride),
                    usize::from(layer.pad_h),
                )?
            };
            let ow = if usize::from(layer.kernel_w) == 3
                && usize::from(layer.pad_w) == 1
                && layer.stride_w > 0
            {
                ceil_div(in_w, usize::from(layer.stride_w))?
            } else {
                conv_out_dim(
                    in_w,
                    usize::from(layer.kernel_w),
                    usize::from(layer.stride_w),
                    usize::from(layer.pad_w),
                )?
            };
            Ok((out_c, oh, ow))
        }
        LayerOp::PwConv1x1 => Ok((
            out_c,
            ceil_div(in_h, usize::from(layer.stride))?,
            ceil_div(in_w, usize::from(layer.stride_w))?,
        )),
        LayerOp::Conv3x3 => Ok((
            out_c,
            conv_out_dim(
                in_h,
                usize::from(layer.kernel_h),
                usize::from(layer.stride),
                usize::from(layer.pad_h),
            )?,
            conv_out_dim(
                in_w,
                usize::from(layer.kernel_w),
                usize::from(layer.stride_w),
                usize::from(layer.pad_w),
            )?,
        )),
        LayerOp::GapLinear => Ok((out_c, 1, 1)),
        LayerOp::Gap => Ok((in_c, 1, 1)),
        LayerOp::UpsampleBilinear2xAdd | LayerOp::UpsampleNearest2x => {
            Ok((in_c, in_h.saturating_mul(2), in_w.saturating_mul(2)))
        }
        LayerOp::Concat | LayerOp::HeadDecode => Ok((out_c, in_h, in_w)),
        LayerOp::ChannelMul => Ok((in_c, in_h, in_w)),
        LayerOp::CtcGreedy => Ok((2, 1, in_w)),
    }
}

fn resolve_residual_meta(
    layer: &SkvmLayer,
    workspace: &InferenceWorkspace,
    out_meta: SlotMeta,
) -> VisionResult<Option<(usize, usize)>> {
    if !layer.residual {
        return Ok(None);
    }
    let res_slot = if layer.is_residual_from_aux() {
        layer.aux_slot
    } else {
        layer.input_slot
    };
    let res_meta = workspace.slots.get(res_slot).copied().ok_or_else(|| {
        VisionModelError::new(
            VisionModelErrorCode::InferenceFailed,
            "residual slot out of bounds",
        )
    })?;
    if !res_meta.populated
        || res_meta.channels != out_meta.channels
        || res_meta.height != out_meta.height
        || res_meta.width != out_meta.width
    {
        return Err(VisionModelError::new(
            VisionModelErrorCode::InferenceFailed,
            "residual add shape mismatch",
        ));
    }
    Ok(Some((res_meta.active_buf, res_meta.len_floats())))
}

fn execute_layer(
    layer: &SkvmLayer,
    packed: &PackedLayer,
    workspace: &mut InferenceWorkspace,
) -> VisionResult<()> {
    if layer.op == LayerOp::HeadDecode {
        return Ok(());
    }
    let in_meta = workspace
        .slots
        .get(layer.input_slot)
        .copied()
        .filter(|meta| meta.populated)
        .ok_or_else(|| {
            VisionModelError::new(
                VisionModelErrorCode::InferenceFailed,
                "layer input buffer slot is uninitialized",
            )
        })?;
    if layer.op != LayerOp::Concat && in_meta.channels != usize::from(layer.in_channels) {
        return Err(VisionModelError::new(
            VisionModelErrorCode::InferenceFailed,
            "layer input channels do not match tensor in slot",
        ));
    }

    let (out_c, out_h, out_w) =
        compute_layer_output_shape(layer, in_meta.channels, in_meta.height, in_meta.width)?;
    let out_c_pad = pad8(out_c);
    let out_len = out_h.saturating_mul(out_w).saturating_mul(out_c_pad);

    let aux_meta = if matches!(
        layer.op,
        LayerOp::Concat | LayerOp::ChannelMul | LayerOp::UpsampleBilinear2xAdd
    ) {
        Some(
            workspace
                .slots
                .get(layer.aux_slot)
                .copied()
                .filter(|meta| meta.populated)
                .ok_or_else(|| {
                    VisionModelError::new(
                        VisionModelErrorCode::InferenceFailed,
                        "layer auxiliary slot is uninitialized",
                    )
                })?,
        )
    } else {
        None
    };

    let out_meta_preview = SlotMeta {
        active_buf: 0,
        c_pad: out_c_pad,
        channels: out_c,
        height: out_h,
        populated: true,
        width: out_w,
    };
    let res_buf = resolve_residual_meta(layer, workspace, out_meta_preview)?;

    let out_slot_cur_buf = workspace
        .slots
        .get(layer.output_slot)
        .map_or(layer.output_slot, |meta| meta.active_buf);
    let aliases_input = out_slot_cur_buf == in_meta.active_buf
        || res_buf.is_some_and(|(buf_idx, _)| buf_idx == out_slot_cur_buf)
        || aux_meta.is_some_and(|meta| meta.active_buf == out_slot_cur_buf);
    let dst_buf = if aliases_input {
        workspace.pong_buf
    } else {
        out_slot_cur_buf
    };

    let req = SplitArenaRequest {
        aux_buf: aux_meta.map(|meta| (meta.active_buf, meta.len_floats())),
        dst_buf,
        dst_len: out_len,
        in_buf: in_meta.active_buf,
        in_len: in_meta.len_floats(),
        res_buf,
    };
    let mut split = split_arena_mut(
        &mut workspace.arena,
        &workspace.buf_offsets,
        &workspace.buf_caps,
        &req,
    )?;

    dispatch_layer_op(
        layer,
        packed,
        in_meta,
        aux_meta,
        out_meta_preview,
        &mut split,
        &mut workspace.gather_tile,
        &mut workspace.i8_tile,
    )?;

    if aliases_input {
        workspace.pong_buf = out_slot_cur_buf;
    }
    if let Some(dst_meta) = workspace.slots.get_mut(layer.output_slot) {
        dst_meta.active_buf = dst_buf;
        dst_meta.channels = out_c;
        dst_meta.c_pad = out_c_pad;
        dst_meta.height = out_h;
        dst_meta.width = out_w;
        dst_meta.populated = true;
    }
    Ok(())
}

#[inline(never)]
fn dispatch_conv_op(
    layer: &SkvmLayer,
    packed: &PackedLayer,
    in_meta: SlotMeta,
    out_meta: SlotMeta,
    split: &mut SplitArena<'_>,
    gather_tile: &mut [f32],
    i8_tile: &mut [i8],
) -> VisionResult<()> {
    match (&layer.op, &packed.weights) {
        (LayerOp::DwConv3x3, PackedLayerWeights::Dw(dw_packed)) => run_dwconv_nhwc(
            split.input,
            split.res,
            split.dst,
            &DwConvParams {
                bias_pad: &packed.bias_pad,
                channels: out_meta.channels,
                epilogue: packed.epilogue,
                in_h: in_meta.height,
                in_w: in_meta.width,
                out_h: out_meta.height,
                out_w: out_meta.width,
                packed: dw_packed,
                pad_h: usize::from(layer.pad_h),
                pad_w: usize::from(layer.pad_w),
                stride_h: usize::from(layer.stride),
                stride_w: usize::from(layer.stride_w),
            },
        ),
        (LayerOp::PwConv1x1, PackedLayerWeights::Quantized(weights)) => {
            let spec = GemmI8RunSpec {
                bias_pad: &packed.bias_pad,
                epilogue: packed.epilogue,
                in_c_pad: in_meta.c_pad,
                out_c_pad: out_meta.c_pad,
                out_channels: out_meta.channels,
                packed: weights,
                residual: split.res,
            };
            run_gemm_i8_rows(
                split.input,
                out_meta.height.saturating_mul(out_meta.width),
                i8_tile,
                split.dst,
                &spec,
            );
            zero_nhwc_tail(split.dst, out_meta.channels, out_meta.c_pad);
            verify_finite_nhwc(split.dst)
        }
        (LayerOp::PwConv1x1, PackedLayerWeights::Gemm(f32_packed)) => run_pwconv1x1_nhwc(
            split.input,
            split.res,
            split.dst,
            gather_tile,
            &PwConvParams {
                bias_pad: &packed.bias_pad,
                epilogue: packed.epilogue,
                in_c_pad: in_meta.c_pad,
                in_w: in_meta.width,
                out_c_pad: out_meta.c_pad,
                out_channels: out_meta.channels,
                out_h: out_meta.height,
                out_w: out_meta.width,
                packed_f32: f32_packed,
                stride_h: usize::from(layer.stride),
                stride_w: usize::from(layer.stride_w),
            },
        ),
        (LayerOp::Conv3x3, PackedLayerWeights::Gemm(f32_packed)) => run_conv_nhwc(
            split.input,
            split.res,
            split.dst,
            gather_tile,
            &DenseConvParams {
                bias_pad: &packed.bias_pad,
                epilogue: packed.epilogue,
                groups: usize::from(layer.groups).max(1),
                in_c_pad: in_meta.c_pad,
                in_channels: in_meta.channels,
                in_h: in_meta.height,
                in_w: in_meta.width,
                kernel_h: usize::from(layer.kernel_h),
                kernel_w: usize::from(layer.kernel_w),
                out_c_pad: out_meta.c_pad,
                out_channels: out_meta.channels,
                out_h: out_meta.height,
                out_w: out_meta.width,
                packed_f32: f32_packed,
                pad_h: usize::from(layer.pad_h),
                pad_w: usize::from(layer.pad_w),
                stride_h: usize::from(layer.stride),
                stride_w: usize::from(layer.stride_w),
            },
        ),
        (LayerOp::GapLinear, PackedLayerWeights::Gemm(f32_packed)) => run_gap_linear_nhwc(
            split.input,
            split.res,
            split.dst,
            gather_tile,
            &GapLinearParams {
                bias_pad: &packed.bias_pad,
                epilogue: packed.epilogue,
                in_c_pad: in_meta.c_pad,
                in_channels: in_meta.channels,
                in_h: in_meta.height,
                in_w: in_meta.width,
                out_c_pad: out_meta.c_pad,
                out_channels: out_meta.channels,
                packed_f32: f32_packed,
            },
        ),
        _ => Err(VisionModelError::new(
            VisionModelErrorCode::InferenceFailed,
            "missing packed weights for convolution or linear op",
        )),
    }
}

#[inline(never)]
fn dispatch_aux_op(
    layer: &SkvmLayer,
    packed: &PackedLayer,
    in_meta: SlotMeta,
    aux_meta: Option<SlotMeta>,
    out_meta: SlotMeta,
    split: &mut SplitArena<'_>,
) -> VisionResult<()> {
    match layer.op {
        LayerOp::Gap => run_gap_nhwc(
            split.input,
            &GapParams {
                c_pad: in_meta.c_pad,
                channels: in_meta.channels,
                epilogue: packed.epilogue,
                in_h: in_meta.height,
                in_w: in_meta.width,
            },
            split.dst,
        ),
        LayerOp::UpsampleBilinear2xAdd => {
            let lateral = split.aux.ok_or(INVALID)?;
            upsample_add(split.input, lateral, in_meta, split.dst);
            verify_finite_nhwc(split.dst)
        }
        LayerOp::UpsampleNearest2x => {
            run_upsample_nearest2x_nhwc(
                split.input,
                in_meta.height,
                in_meta.width,
                in_meta.c_pad,
                split.dst,
            );
            Ok(())
        }
        LayerOp::Concat => {
            let (Some(right), Some(right_meta)) = (split.aux, aux_meta) else {
                return Err(VisionModelError::new(
                    VisionModelErrorCode::InferenceFailed,
                    "concat missing auxiliary tensor",
                ));
            };
            if right_meta.height != in_meta.height
                || right_meta.width != in_meta.width
                || in_meta.channels.saturating_add(right_meta.channels) != out_meta.channels
            {
                return Err(VisionModelError::new(
                    VisionModelErrorCode::InferenceFailed,
                    "concat tensor shape mismatch",
                ));
            }
            run_concat_nhwc(
                split.input,
                right,
                &ConcatParams {
                    left_c: in_meta.channels,
                    left_c_pad: in_meta.c_pad,
                    out_c_pad: out_meta.c_pad,
                    pixels: in_meta.height.saturating_mul(in_meta.width),
                    right_c: right_meta.channels,
                    right_c_pad: right_meta.c_pad,
                },
                split.dst,
            );
            Ok(())
        }
        LayerOp::ChannelMul => {
            let (Some(scale_slice), Some(scale_meta)) = (split.aux, aux_meta) else {
                return Err(VisionModelError::new(
                    VisionModelErrorCode::InferenceFailed,
                    "channel_mul missing scale tensor",
                ));
            };
            if scale_meta.channels != in_meta.channels {
                return Err(VisionModelError::new(
                    VisionModelErrorCode::InferenceFailed,
                    "channel_mul channel count mismatch",
                ));
            }
            let mode = if scale_meta.height == 1 && scale_meta.width == 1 {
                ChannelMulMode::Broadcast
            } else if scale_meta.height == in_meta.height && scale_meta.width == in_meta.width {
                ChannelMulMode::Spatial
            } else {
                return Err(VisionModelError::new(
                    VisionModelErrorCode::InferenceFailed,
                    "channel_mul spatial dimensions mismatch",
                ));
            };
            run_channel_mul_nhwc(
                split.input,
                scale_slice,
                &ChannelMulParams {
                    c_pad: in_meta.c_pad,
                    channels: in_meta.channels,
                    epilogue: packed.epilogue,
                    mode,
                    pixels: in_meta.height.saturating_mul(in_meta.width),
                },
                split.dst,
            )
        }
        LayerOp::CtcGreedy => {
            if in_meta.height != 1 {
                return Err(VisionModelError::new(
                    VisionModelErrorCode::InferenceFailed,
                    "ctc_greedy requires height == 1 sequence tensor",
                ));
            }
            run_ctc_greedy_nhwc(
                split.input,
                in_meta.channels,
                in_meta.c_pad,
                in_meta.width,
                out_meta.c_pad,
                split.dst,
            )
        }
        LayerOp::DwConv3x3
        | LayerOp::PwConv1x1
        | LayerOp::Conv3x3
        | LayerOp::GapLinear
        | LayerOp::HeadDecode => Ok(()),
    }
}

#[expect(
    clippy::too_many_arguments,
    reason = "internal dispatch binds split arena slices and scratch tiles without extra wrapper structs"
)]
fn dispatch_layer_op(
    layer: &SkvmLayer,
    packed: &PackedLayer,
    in_meta: SlotMeta,
    aux_meta: Option<SlotMeta>,
    out_meta: SlotMeta,
    split: &mut SplitArena<'_>,
    gather_tile: &mut [f32],
    i8_tile: &mut [i8],
) -> VisionResult<()> {
    match layer.op {
        LayerOp::DwConv3x3 | LayerOp::PwConv1x1 | LayerOp::Conv3x3 | LayerOp::GapLinear => {
            dispatch_conv_op(
                layer,
                packed,
                in_meta,
                out_meta,
                split,
                gather_tile,
                i8_tile,
            )
        }
        LayerOp::Gap
        | LayerOp::UpsampleBilinear2xAdd
        | LayerOp::UpsampleNearest2x
        | LayerOp::Concat
        | LayerOp::ChannelMul
        | LayerOp::CtcGreedy => dispatch_aux_op(layer, packed, in_meta, aux_meta, out_meta, split),
        LayerOp::HeadDecode => Ok(()),
    }
}

fn extract_slot_chw(
    workspace: &InferenceWorkspace,
    slot_idx: usize,
) -> VisionResult<([usize; 3], Vec<f32>)> {
    let meta = workspace
        .slots
        .get(slot_idx)
        .copied()
        .filter(|entry| entry.populated)
        .ok_or_else(|| {
            VisionModelError::new(
                VisionModelErrorCode::InferenceFailed,
                "requested output slot was not populated",
            )
        })?;
    let raw = workspace.slice_buf(meta.active_buf, meta.len_floats())?;
    let chw = nhwc_to_chw(raw, meta.channels, meta.height, meta.width, meta.c_pad)?;
    Ok(([meta.channels, meta.height, meta.width], chw))
}

fn extract_forward_output(workspace: &InferenceWorkspace) -> VisionResult<RawForwardOutput> {
    let backbone = workspace
        .slots
        .get(SLOT_BACKBONE)
        .copied()
        .filter(|meta| meta.populated)
        .ok_or_else(|| {
            VisionModelError::new(
                VisionModelErrorCode::InferenceFailed,
                "backbone output slot was not populated",
            )
        })?;
    let (det_shape, det_map) = extract_slot_chw(workspace, SLOT_DET_HEAD)?;
    let (_, orient_logits) = extract_slot_chw(workspace, SLOT_ORIENT_OUT)?;

    Ok(RawForwardOutput {
        backbone_shape: [backbone.channels, backbone.height, backbone.width],
        det_map,
        det_shape,
        orient_logits,
    })
}

#[cfg(kani)]
mod proofs {
    use super::{NUM_SLOTS_V2, plan_output};

    #[kani::proof]
    #[kani::unwind(5)]
    fn output_planning_preserves_distinct_live_slots() {
        let input: usize = kani::any();
        let aux: usize = kani::any();
        let output: usize = kani::any();
        let other: usize = kani::any();
        kani::assume(input < NUM_SLOTS_V2 && aux < NUM_SLOTS_V2 && other < NUM_SLOTS_V2);
        let before: [usize; NUM_SLOTS_V2] = kani::any();
        let mut pong: usize = kani::any();
        let mut buffers = before;
        if output >= NUM_SLOTS_V2 {
            assert!(plan_output(&mut buffers, &mut pong, input, output, Some(aux)).is_err());
            kani::cover!(true);
            return;
        }
        for slot in [input, aux, other, output] {
            kani::assume(before[slot] != pong);
            kani::assume(slot == output || before[slot] != before[output]);
        }
        let dst = plan_output(&mut buffers, &mut pong, input, output, Some(aux)).unwrap();
        assert_eq!(buffers[output], dst);
        assert_ne!(dst, before[input]);
        assert_ne!(dst, before[aux]);
        assert_ne!(buffers[other], pong);
        if other != output {
            assert_eq!(buffers[other], before[other]);
            assert_ne!(buffers[other], dst);
        }
        kani::cover!(input == aux && aux == output && dst != before[output]);
        kani::cover!(input != output && aux == output && dst != before[output]);
        kani::cover!(input == aux && dst == before[output]);
    }
}
