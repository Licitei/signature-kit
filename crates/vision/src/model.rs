#![forbid(unsafe_code)]

use signature_kit_crypto::sha2::sha256;

use crate::decode::{DecodeOptions, InferenceOutput, decode_detections, decode_orientation};
use crate::error::{VisionModelError, VisionModelErrorCode, VisionResult};
use crate::ops::{
    Activation, LayerOp, Tensor, apply_residual_and_activation, run_dwconv3x3, run_gap_linear,
    run_pwconv1x1,
};
use crate::resize::resize_interleaved_to_chw;

pub const SKVM_MAGIC: [u8; 4] = *b"SKVM";
pub const SKVM_VERSION: u32 = 1;
pub const SKVM_MODEL_KIND_SIGN_SPOTTER_V1: u32 = 1;
pub const HEADER_SIZE: usize = 48;
pub const LAYER_DESC_SIZE: usize = 48;
pub const ALIGN_BYTES: usize = 16;
pub const SHA256_SIZE: usize = 32;

pub const SLOT_MAIN: usize = 0;
pub const SLOT_BACKBONE: usize = 1;
pub const SLOT_DET_HEAD: usize = 2;
pub const SLOT_ORIENT_OUT: usize = 3;
pub const SLOT_DET_OUT: usize = 4;
const NUM_SLOTS: usize = 5;

const LAYER_FLAG_RESIDUAL_ADD: u8 = 1;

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
    pub activation: Activation,
    pub bias: Vec<f32>,
    pub in_channels: u16,
    pub input_slot: usize,
    pub kernel_h: u16,
    pub kernel_w: u16,
    pub op: LayerOp,
    pub out_channels: u16,
    pub output_slot: usize,
    pub residual: bool,
    pub scales: Vec<f32>,
    pub stride: u8,
    pub weights: Vec<i8>,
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
pub struct SkvmModel {
    header: SkvmHeader,
    layers: Vec<SkvmLayer>,
    sha256: [u8; SHA256_SIZE],
}

#[derive(Clone, Copy, Debug)]
struct LayerShapeSpec {
    in_c: usize,
    kernel_h: u16,
    kernel_w: u16,
    op: LayerOp,
    out_c: usize,
    stride: u8,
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

    /// # Errors
    ///
    /// Returns `VisionModelErrorCode::ModelCorrupt` on SHA-256 mismatch, truncation, or invalid payload metadata,
    /// or `VisionModelErrorCode::UnsupportedFormat` on unsupported magic, version, model kind, or op code.
    #[inline]
    pub fn from_bytes(bytes: &[u8]) -> VisionResult<Self> {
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
        let num_layers = usize::try_from(header.num_layers).map_err(|_err| {
            VisionModelError::new(
                VisionModelErrorCode::ModelCorrupt,
                "layer count exceeds addressable range",
            )
        })?;
        let table_bytes = num_layers.checked_mul(LAYER_DESC_SIZE).ok_or_else(|| {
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
        for idx in 0..num_layers {
            let offset = HEADER_SIZE.saturating_add(idx.saturating_mul(LAYER_DESC_SIZE));
            layers.push(parse_layer(body, offset, table_end)?);
        }

        Ok(Self {
            header,
            layers,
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
        let in_channels = usize::try_from(self.header.input_channels).map_err(|_err| {
            VisionModelError::new(
                VisionModelErrorCode::InvalidInput,
                "input channels exceed addressable range",
            )
        })?;
        if height == 0 || width == 0 {
            return Err(VisionModelError::new(
                VisionModelErrorCode::InvalidInput,
                "input tensor height and width must be positive",
            ));
        }
        if input_chw.iter().any(|val| !val.is_finite()) {
            return Err(VisionModelError::new(
                VisionModelErrorCode::InvalidInput,
                "input tensor contains non-finite values",
            ));
        }

        let initial = Tensor::new(in_channels, height, width, input_chw.to_vec())?;
        let mut slots: Vec<Option<Tensor>> = vec![None; NUM_SLOTS];
        if let Some(main_slot) = slots.get_mut(SLOT_MAIN) {
            *main_slot = Some(initial);
        }

        for layer in &self.layers {
            execute_layer(layer, &mut slots)?;
        }

        extract_forward_output(&slots)
    }

    fn infer_interleaved(
        &self,
        width: u32,
        height: u32,
        channels_stride: usize,
        pixels: &[u8],
        options: DecodeOptions,
    ) -> VisionResult<InferenceOutput> {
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
        let dst_w = usize::try_from(self.header.input_width).map_err(|_err| {
            VisionModelError::new(
                VisionModelErrorCode::ModelCorrupt,
                "model input width exceeds addressable range",
            )
        })?;
        let dst_h = usize::try_from(self.header.input_height).map_err(|_err| {
            VisionModelError::new(
                VisionModelErrorCode::ModelCorrupt,
                "model input height exceeds addressable range",
            )
        })?;

        let input_chw =
            resize_interleaved_to_chw(pixels, src_w, src_h, channels_stride, dst_w, dst_h)?;
        let raw = self.infer_chw(dst_h, dst_w, &input_chw)?;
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
        self.infer_interleaved(width, height, 3, rgb, options)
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
        self.infer_interleaved(width, height, 4, rgba, options)
    }

    #[inline]
    #[must_use]
    pub fn layers(&self) -> &[SkvmLayer] {
        &self.layers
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
    if version != SKVM_VERSION {
        return Err(VisionModelError::new(
            VisionModelErrorCode::UnsupportedFormat,
            "unsupported SKVM format version",
        ));
    }
    let model_kind = read_u32_le(body, 8)?;
    if model_kind != SKVM_MODEL_KIND_SIGN_SPOTTER_V1 {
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
    if input_width == 0
        || input_height == 0
        || input_channels != 3
        || num_classes == 0
        || num_orientations != 4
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

fn load_layer_tensors(
    body: &[u8],
    table_end: usize,
    spec: LayerShapeSpec,
    payloads: RawLayerPayloads,
) -> VisionResult<(Vec<i8>, Vec<f32>, Vec<f32>)> {
    let expected_weights = match spec.op {
        LayerOp::HeadDecode => {
            if payloads.weights_len != 0 || payloads.scales_len != 0 || payloads.bias_len != 0 {
                return Err(VisionModelError::new(
                    VisionModelErrorCode::ModelCorrupt,
                    "head_decode layer must not carry weight payloads",
                ));
            }
            return Ok((Vec::new(), Vec::new(), Vec::new()));
        }
        LayerOp::DwConv3x3 => {
            if spec.in_c == 0
                || spec.in_c != spec.out_c
                || spec.kernel_h != 3
                || spec.kernel_w != 3
                || spec.stride == 0
            {
                return Err(VisionModelError::new(
                    VisionModelErrorCode::ModelCorrupt,
                    "invalid dwconv3x3 layer parameters",
                ));
            }
            spec.out_c.checked_mul(9).ok_or_else(|| {
                VisionModelError::new(
                    VisionModelErrorCode::ModelCorrupt,
                    "dwconv3x3 weight count overflow",
                )
            })?
        }
        LayerOp::PwConv1x1 => {
            if spec.in_c == 0
                || spec.out_c == 0
                || spec.kernel_h != 1
                || spec.kernel_w != 1
                || spec.stride == 0
            {
                return Err(VisionModelError::new(
                    VisionModelErrorCode::ModelCorrupt,
                    "invalid pwconv1x1 layer parameters",
                ));
            }
            spec.out_c.checked_mul(spec.in_c).ok_or_else(|| {
                VisionModelError::new(
                    VisionModelErrorCode::ModelCorrupt,
                    "pwconv1x1 weight count overflow",
                )
            })?
        }
        LayerOp::GapLinear => {
            if spec.in_c == 0 || spec.out_c == 0 {
                return Err(VisionModelError::new(
                    VisionModelErrorCode::ModelCorrupt,
                    "invalid gap_linear layer parameters",
                ));
            }
            spec.out_c.checked_mul(spec.in_c).ok_or_else(|| {
                VisionModelError::new(
                    VisionModelErrorCode::ModelCorrupt,
                    "gap_linear weight count overflow",
                )
            })?
        }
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

fn parse_layer(body: &[u8], offset: usize, table_end: usize) -> VisionResult<SkvmLayer> {
    let op_raw = body.get(offset).copied().ok_or_else(|| {
        VisionModelError::new(
            VisionModelErrorCode::ModelCorrupt,
            "truncated layer descriptor op",
        )
    })?;
    let act_raw = body.get(offset.saturating_add(1)).copied().ok_or_else(|| {
        VisionModelError::new(
            VisionModelErrorCode::ModelCorrupt,
            "truncated layer descriptor activation",
        )
    })?;
    let stride = body.get(offset.saturating_add(2)).copied().ok_or_else(|| {
        VisionModelError::new(
            VisionModelErrorCode::ModelCorrupt,
            "truncated layer descriptor stride",
        )
    })?;
    let layer_flags = body.get(offset.saturating_add(3)).copied().ok_or_else(|| {
        VisionModelError::new(
            VisionModelErrorCode::ModelCorrupt,
            "truncated layer descriptor flags",
        )
    })?;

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
    let reserved = read_u32_le(body, offset.saturating_add(44))?;

    if reserved != 0 {
        return Err(VisionModelError::new(
            VisionModelErrorCode::ModelCorrupt,
            "non-zero reserved field in layer descriptor",
        ));
    }
    if input_slot >= NUM_SLOTS || output_slot >= NUM_SLOTS {
        return Err(VisionModelError::new(
            VisionModelErrorCode::ModelCorrupt,
            "layer buffer slot out of bounds",
        ));
    }

    let shape_spec = LayerShapeSpec {
        in_c: usize::from(in_channels),
        kernel_h,
        kernel_w,
        op,
        out_c: usize::from(out_channels),
        stride,
    };
    let (weights, scales, bias) = load_layer_tensors(body, table_end, shape_spec, payloads)?;

    Ok(SkvmLayer {
        activation,
        bias,
        in_channels,
        input_slot,
        kernel_h,
        kernel_w,
        op,
        out_channels,
        output_slot,
        residual: (layer_flags & LAYER_FLAG_RESIDUAL_ADD) != 0,
        scales,
        stride,
        weights,
    })
}

fn execute_layer(layer: &SkvmLayer, slots: &mut [Option<Tensor>]) -> VisionResult<()> {
    if layer.op == LayerOp::HeadDecode {
        return Ok(());
    }
    let input_ref = slots
        .get(layer.input_slot)
        .and_then(Option::as_ref)
        .ok_or_else(|| {
            VisionModelError::new(
                VisionModelErrorCode::InferenceFailed,
                "layer input buffer slot is uninitialized",
            )
        })?;

    if input_ref.channels != usize::from(layer.in_channels) {
        return Err(VisionModelError::new(
            VisionModelErrorCode::InferenceFailed,
            "layer input channels do not match tensor in slot",
        ));
    }

    let mut out = match layer.op {
        LayerOp::DwConv3x3 => run_dwconv3x3(
            input_ref,
            &layer.weights,
            &layer.scales,
            &layer.bias,
            usize::from(layer.stride),
        )?,
        LayerOp::PwConv1x1 => run_pwconv1x1(
            input_ref,
            usize::from(layer.out_channels),
            &layer.weights,
            &layer.scales,
            &layer.bias,
            usize::from(layer.stride),
        )?,
        LayerOp::GapLinear => run_gap_linear(
            input_ref,
            usize::from(layer.out_channels),
            &layer.weights,
            &layer.scales,
            &layer.bias,
        )?,
        LayerOp::HeadDecode => return Ok(()),
    };

    apply_residual_and_activation(
        &mut out,
        layer.residual.then_some(input_ref),
        layer.activation,
    )?;

    if let Some(dst_slot) = slots.get_mut(layer.output_slot) {
        *dst_slot = Some(out);
    }
    Ok(())
}

fn extract_forward_output(slots: &[Option<Tensor>]) -> VisionResult<RawForwardOutput> {
    let backbone = slots
        .get(SLOT_BACKBONE)
        .and_then(Option::as_ref)
        .ok_or_else(|| {
            VisionModelError::new(
                VisionModelErrorCode::InferenceFailed,
                "backbone output slot was not populated",
            )
        })?;
    let det_tensor = slots
        .get(SLOT_DET_HEAD)
        .and_then(Option::as_ref)
        .ok_or_else(|| {
            VisionModelError::new(
                VisionModelErrorCode::InferenceFailed,
                "detection head output slot was not populated",
            )
        })?;
    let orient_tensor = slots
        .get(SLOT_ORIENT_OUT)
        .and_then(Option::as_ref)
        .ok_or_else(|| {
            VisionModelError::new(
                VisionModelErrorCode::InferenceFailed,
                "orientation head output slot was not populated",
            )
        })?;

    Ok(RawForwardOutput {
        backbone_shape: [backbone.channels, backbone.height, backbone.width],
        det_map: det_tensor.data.clone(),
        det_shape: [det_tensor.channels, det_tensor.height, det_tensor.width],
        orient_logits: orient_tensor.data.clone(),
    })
}
