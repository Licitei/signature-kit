#![forbid(unsafe_code)]

use crate::resize::SampleTap;
use core::cmp::Ordering;

use crate::error::{VisionModelError, VisionModelErrorCode, VisionResult};
#[cfg(not(target_arch = "wasm32"))]
use crate::gemm::fma_val;
use crate::gemm::{
    GemmI8RunSpec, GemmRunSpec, MR, NR, PackedGemmF32, PackedGemmI8, apply_epilogue_val, pad4,
    pad16, run_gemm_f32_rows, run_gemm_i8_rows,
};

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
#[non_exhaustive]
pub enum LayerOp {
    ChannelMul,
    Concat,
    Conv3x3,
    CtcGreedy,
    DwConv3x3,
    Gap,
    GapLinear,
    HeadDecode,
    PwConv1x1,
    UpsampleBilinear2xAdd,
    UpsampleNearest2x,
}

impl LayerOp {
    #[inline]
    #[must_use]
    pub const fn from_u8(raw: u8) -> Option<Self> {
        match raw {
            1 => Some(Self::DwConv3x3),
            2 => Some(Self::PwConv1x1),
            3 => Some(Self::GapLinear),
            4 => Some(Self::HeadDecode),
            5 => Some(Self::Conv3x3),
            6 => Some(Self::UpsampleNearest2x),
            7 => Some(Self::Concat),
            8 => Some(Self::Gap),
            9 => Some(Self::ChannelMul),
            10 => Some(Self::UpsampleBilinear2xAdd),
            12 => Some(Self::CtcGreedy),
            _ => None,
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
#[non_exhaustive]
pub enum Activation {
    HardSigmoid,
    HardSwish,
    None,
    Relu6,
    SiLU,
    Sigmoid,
}

impl Activation {
    #[inline]
    #[must_use]
    pub const fn from_u8(raw: u8) -> Option<Self> {
        match raw {
            0 => Some(Self::None),
            1 => Some(Self::Relu6),
            2 => Some(Self::Sigmoid),
            3 => Some(Self::HardSwish),
            4 => Some(Self::HardSigmoid),
            5 => Some(Self::SiLU),
            _ => None,
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum ChannelMulMode {
    Broadcast,
    Spatial,
}

#[derive(Clone, Copy, Debug)]
pub(crate) struct Epilogue {
    pub(crate) act_scale: f32,
    pub(crate) act_shift: f32,
    pub(crate) activation: Activation,
    pub(crate) has_affine: bool,
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub(crate) struct SlotMeta {
    pub(crate) active_buf: usize,
    pub(crate) c_pad: usize,
    pub(crate) channels: usize,
    pub(crate) height: usize,
    pub(crate) populated: bool,
    pub(crate) width: usize,
}

impl SlotMeta {
    #[inline]
    #[must_use]
    pub(crate) const fn len_floats(&self) -> usize {
        self.height
            .saturating_mul(self.width)
            .saturating_mul(self.c_pad)
    }
}

#[derive(Clone, Debug)]
pub struct InferenceWorkspace {
    pub(crate) arena: Vec<f32>,
    pub(crate) buf_caps: [usize; 17],
    pub(crate) buf_offsets: [usize; 17],
    pub(crate) gather_tile: Vec<f32>,
    pub(crate) i8_tile: Vec<i8>,
    pub(crate) pong_buf: usize,
    pub(crate) slots: Vec<SlotMeta>,
    pub(crate) taps: [Vec<SampleTap>; 2],
}

#[derive(Clone, Copy, Debug)]
pub struct Tensor<'data> {
    pub(crate) channels: usize,
    pub(crate) data: &'data [f32],
    pub(crate) height: usize,
    pub(crate) stride: usize,
    pub(crate) width: usize,
}

impl Tensor<'_> {
    #[inline]
    pub fn pixels(&self) -> impl ExactSizeIterator<Item = &[f32]> {
        self.data
            .chunks_exact(self.stride)
            .map(|px| px.split_at(self.channels).0)
    }
    #[inline]
    #[must_use]
    pub const fn shape(&self) -> [usize; 3] {
        [self.height, self.width, self.channels]
    }
}

impl InferenceWorkspace {
    #[inline]
    #[must_use]
    pub const fn arena_len(&self) -> usize {
        self.arena.len()
    }

    pub(crate) fn buf_range(&self, buf_idx: usize) -> VisionResult<(usize, usize)> {
        let start = self.buf_offsets.get(buf_idx).copied().ok_or_else(|| {
            VisionModelError::new(
                VisionModelErrorCode::InferenceFailed,
                "workspace buffer offset out of bounds",
            )
        })?;
        let cap = self.buf_caps.get(buf_idx).copied().ok_or_else(|| {
            VisionModelError::new(
                VisionModelErrorCode::InferenceFailed,
                "workspace buffer capacity out of bounds",
            )
        })?;
        Ok((start, cap))
    }

    pub(crate) fn configure(
        &mut self,
        num_slots: usize,
        required_buf_caps: &[usize; 17],
        gather_cap: usize,
        i8_cap: usize,
    ) -> VisionResult<()> {
        let mut cursor = 0_usize;
        for (offset, &cap) in self.buf_offsets.iter_mut().zip(required_buf_caps) {
            *offset = cursor;
            cursor = cursor.checked_add(cap).ok_or_else(|| {
                VisionModelError::new(
                    VisionModelErrorCode::InferenceFailed,
                    "workspace arena capacity overflow",
                )
            })?;
        }
        self.buf_caps = *required_buf_caps;
        if cursor > self.arena.len() {
            self.arena
                .try_reserve_exact(cursor.saturating_sub(self.arena.len()))
                .map_err(|_err| {
                    VisionModelError::new(
                        VisionModelErrorCode::InferenceFailed,
                        "workspace arena too large",
                    )
                })?;
            self.arena.resize(cursor, 0.0);
        }

        if self.gather_tile.len() < gather_cap {
            self.gather_tile.resize(gather_cap, 0.0);
        }
        if self.i8_tile.len() < i8_cap {
            self.i8_tile.resize(i8_cap, 0);
        }

        self.pong_buf = num_slots;
        self.slots.clear();
        for idx in 0..num_slots {
            self.slots.push(SlotMeta {
                active_buf: idx,
                c_pad: 0,
                channels: 0,
                height: 0,
                populated: false,
                width: 0,
            });
        }
        Ok(())
    }

    #[inline]
    #[must_use]
    pub const fn empty() -> Self {
        Self {
            arena: Vec::new(),
            buf_caps: [0; 17],
            buf_offsets: [0; 17],
            gather_tile: Vec::new(),
            i8_tile: Vec::new(),
            pong_buf: 0,
            slots: Vec::new(),
            taps: [Vec::new(), Vec::new()],
        }
    }

    pub(crate) fn slice_buf(&self, buf_idx: usize, len: usize) -> VisionResult<&[f32]> {
        let (start, cap) = self.buf_range(buf_idx)?;
        if len > cap {
            return Err(VisionModelError::new(
                VisionModelErrorCode::InferenceFailed,
                "tensor exceeds workspace buffer capacity",
            ));
        }
        self.arena
            .get(start..start.saturating_add(len))
            .ok_or_else(|| {
                VisionModelError::new(
                    VisionModelErrorCode::InferenceFailed,
                    "workspace arena read slice out of bounds",
                )
            })
    }

    pub(crate) fn slice_buf_mut(&mut self, buf_idx: usize, len: usize) -> VisionResult<&mut [f32]> {
        let (start, cap) = self.buf_range(buf_idx)?;
        if len > cap {
            return Err(VisionModelError::new(
                VisionModelErrorCode::InferenceFailed,
                "tensor exceeds workspace buffer capacity",
            ));
        }
        self.arena
            .get_mut(start..start.saturating_add(len))
            .ok_or_else(|| {
                VisionModelError::new(
                    VisionModelErrorCode::InferenceFailed,
                    "workspace arena write slice out of bounds",
                )
            })
    }
    /// # Errors
    /// Fails if the graph did not populate the requested slot.
    #[inline]
    pub fn tensor(&self, slot: usize) -> VisionResult<Tensor<'_>> {
        let meta = self
            .slots
            .get(slot)
            .filter(|entry| entry.populated)
            .ok_or_else(|| {
                VisionModelError::new(
                    VisionModelErrorCode::InferenceFailed,
                    "missing output tensor",
                )
            })?;
        Ok(Tensor {
            channels: meta.channels,
            height: meta.height,
            width: meta.width,
            stride: meta.c_pad,
            data: self.slice_buf(meta.active_buf, meta.len_floats())?,
        })
    }
}

pub(crate) struct SplitArena<'arena> {
    pub(crate) aux: Option<&'arena [f32]>,
    pub(crate) dst: &'arena mut [f32],
    pub(crate) input: &'arena [f32],
    pub(crate) res: Option<&'arena [f32]>,
}

pub(crate) struct SplitArenaRequest {
    pub(crate) aux_buf: Option<(usize, usize)>,
    pub(crate) dst_buf: usize,
    pub(crate) dst_len: usize,
    pub(crate) in_buf: usize,
    pub(crate) in_len: usize,
    pub(crate) res_buf: Option<(usize, usize)>,
}

#[derive(Clone, Debug)]
pub(crate) struct PackedDwF32 {
    pub(crate) c_pad: usize,
    pub(crate) kernel_h: usize,
    pub(crate) kernel_w: usize,
    pub(crate) weights: Vec<f32>,
}

pub(crate) struct DwConvParams<'data> {
    pub(crate) bias_pad: &'data [f32],
    pub(crate) channels: usize,
    pub(crate) epilogue: Epilogue,
    pub(crate) in_h: usize,
    pub(crate) in_w: usize,
    pub(crate) out_h: usize,
    pub(crate) out_w: usize,
    pub(crate) packed: &'data PackedDwF32,
    pub(crate) pad_h: usize,
    pub(crate) pad_w: usize,
    pub(crate) stride_h: usize,
    pub(crate) stride_w: usize,
}

pub(crate) struct PwConvParams<'data> {
    pub(crate) bias_pad: &'data [f32],
    pub(crate) epilogue: Epilogue,
    pub(crate) in_c_pad: usize,
    pub(crate) in_w: usize,
    pub(crate) out_c_pad: usize,
    pub(crate) out_channels: usize,
    pub(crate) out_h: usize,
    pub(crate) out_w: usize,
    pub(crate) packed_f32: &'data PackedGemmF32,
    pub(crate) packed_i8: Option<&'data PackedGemmI8>,
    pub(crate) stride_h: usize,
    pub(crate) stride_w: usize,
    pub(crate) use_int8_act: bool,
}

pub(crate) struct DenseConvParams<'data> {
    pub(crate) bias_pad: &'data [f32],
    pub(crate) epilogue: Epilogue,
    pub(crate) groups: usize,
    pub(crate) in_c_pad: usize,
    pub(crate) in_channels: usize,
    pub(crate) in_h: usize,
    pub(crate) in_w: usize,
    pub(crate) kernel_h: usize,
    pub(crate) kernel_w: usize,
    pub(crate) out_c_pad: usize,
    pub(crate) out_channels: usize,
    pub(crate) out_h: usize,
    pub(crate) out_w: usize,
    pub(crate) packed_f32: &'data PackedGemmF32,
    pub(crate) pad_h: usize,
    pub(crate) pad_w: usize,
    pub(crate) stride_h: usize,
    pub(crate) stride_w: usize,
}

#[derive(Clone, Copy)]
struct Im2ColGroupSlice {
    in_c_offset: usize,
    in_per_group: usize,
    k_per_tap_pad: usize,
}

pub(crate) struct GapParams {
    pub(crate) c_pad: usize,
    pub(crate) channels: usize,
    pub(crate) epilogue: Epilogue,
    pub(crate) in_h: usize,
    pub(crate) in_w: usize,
}

pub(crate) struct GapLinearParams<'data> {
    pub(crate) bias_pad: &'data [f32],
    pub(crate) epilogue: Epilogue,
    pub(crate) in_c_pad: usize,
    pub(crate) in_channels: usize,
    pub(crate) in_h: usize,
    pub(crate) in_w: usize,
    pub(crate) out_c_pad: usize,
    pub(crate) out_channels: usize,
    pub(crate) packed_f32: &'data PackedGemmF32,
}

pub(crate) struct ConcatParams {
    pub(crate) left_c: usize,
    pub(crate) left_c_pad: usize,
    pub(crate) out_c_pad: usize,
    pub(crate) pixels: usize,
    pub(crate) right_c: usize,
    pub(crate) right_c_pad: usize,
}

pub(crate) struct ChannelMulParams {
    pub(crate) c_pad: usize,
    pub(crate) channels: usize,
    pub(crate) epilogue: Epilogue,
    pub(crate) mode: ChannelMulMode,
    pub(crate) pixels: usize,
}

fn pick_ro_slice<'arena>(
    before: &'arena [f32],
    after: &'arena [f32],
    dst_start: usize,
    dst_end: usize,
    src_start: usize,
    src_len: usize,
) -> VisionResult<&'arena [f32]> {
    let src_end = src_start.saturating_add(src_len);
    if src_end <= dst_start {
        before.get(src_start..src_end).ok_or_else(|| {
            VisionModelError::new(
                VisionModelErrorCode::InferenceFailed,
                "workspace read slice before dst out of bounds",
            )
        })
    } else if src_start >= dst_end {
        let rel = src_start.saturating_sub(dst_end);
        after.get(rel..rel.saturating_add(src_len)).ok_or_else(|| {
            VisionModelError::new(
                VisionModelErrorCode::InferenceFailed,
                "workspace read slice after dst out of bounds",
            )
        })
    } else {
        Err(VisionModelError::new(
            VisionModelErrorCode::InferenceFailed,
            "workspace read and write buffers overlap",
        ))
    }
}

pub(crate) fn split_arena_mut<'arena>(
    arena: &'arena mut [f32],
    offsets: &[usize],
    caps: &[usize],
    req: &SplitArenaRequest,
) -> VisionResult<SplitArena<'arena>> {
    let dst_start = offsets.get(req.dst_buf).copied().ok_or_else(|| {
        VisionModelError::new(
            VisionModelErrorCode::InferenceFailed,
            "dst buffer index out of bounds",
        )
    })?;
    let dst_cap = caps.get(req.dst_buf).copied().ok_or_else(|| {
        VisionModelError::new(
            VisionModelErrorCode::InferenceFailed,
            "dst buffer capacity out of bounds",
        )
    })?;
    if req.dst_len > dst_cap {
        return Err(VisionModelError::new(
            VisionModelErrorCode::InferenceFailed,
            "output tensor exceeds workspace buffer capacity",
        ));
    }
    let dst_end = dst_start.saturating_add(dst_cap);
    if dst_end > arena.len() {
        return Err(VisionModelError::new(
            VisionModelErrorCode::InferenceFailed,
            "dst buffer exceeds arena length",
        ));
    }
    let (before, rest) = arena.split_at_mut(dst_start);
    let (dst_full, after) = rest.split_at_mut(dst_cap);
    let dst = dst_full.get_mut(..req.dst_len).ok_or_else(|| {
        VisionModelError::new(
            VisionModelErrorCode::InferenceFailed,
            "dst slice length out of bounds",
        )
    })?;

    let in_start = offsets.get(req.in_buf).copied().ok_or_else(|| {
        VisionModelError::new(
            VisionModelErrorCode::InferenceFailed,
            "input buffer index out of bounds",
        )
    })?;
    let input = pick_ro_slice(before, after, dst_start, dst_end, in_start, req.in_len)?;

    let res = match req.res_buf {
        Some((buf_idx, len)) => {
            let start = offsets.get(buf_idx).copied().ok_or_else(|| {
                VisionModelError::new(
                    VisionModelErrorCode::InferenceFailed,
                    "residual buffer index out of bounds",
                )
            })?;
            Some(pick_ro_slice(
                before, after, dst_start, dst_end, start, len,
            )?)
        }
        None => None,
    };

    let aux = match req.aux_buf {
        Some((buf_idx, len)) => {
            let start = offsets.get(buf_idx).copied().ok_or_else(|| {
                VisionModelError::new(
                    VisionModelErrorCode::InferenceFailed,
                    "aux buffer index out of bounds",
                )
            })?;
            Some(pick_ro_slice(
                before, after, dst_start, dst_end, start, len,
            )?)
        }
        None => None,
    };

    Ok(SplitArena {
        aux,
        dst,
        input,
        res,
    })
}

#[inline]
pub(crate) fn conv_out_dim(
    in_dim: usize,
    kernel: usize,
    stride: usize,
    pad: usize,
) -> VisionResult<usize> {
    if stride == 0 {
        return Err(VisionModelError::new(
            VisionModelErrorCode::InferenceFailed,
            "convolution stride must be non-zero",
        ));
    }
    let padded = in_dim.checked_add(pad.saturating_mul(2)).ok_or_else(|| {
        VisionModelError::new(
            VisionModelErrorCode::InferenceFailed,
            "padded spatial dimension overflow",
        )
    })?;
    if padded < kernel {
        return Err(VisionModelError::new(
            VisionModelErrorCode::InferenceFailed,
            "convolution kernel exceeds padded input size",
        ));
    }
    Ok(padded
        .saturating_sub(kernel)
        .checked_div(stride)
        .unwrap_or(0)
        .saturating_add(1))
}

#[inline]
pub(crate) fn ceil_div(value: usize, stride: usize) -> VisionResult<usize> {
    if stride == 0 {
        return Err(VisionModelError::new(
            VisionModelErrorCode::InferenceFailed,
            "convolution stride must be non-zero",
        ));
    }
    value
        .checked_add(stride.saturating_sub(1))
        .and_then(|num| num.checked_div(stride))
        .ok_or_else(|| {
            VisionModelError::new(
                VisionModelErrorCode::InferenceFailed,
                "output spatial dimension overflow",
            )
        })
}

pub(crate) fn chw_to_nhwc_into(
    input_chw: &[f32],
    channels: usize,
    height: usize,
    width: usize,
    c_pad: usize,
    dst_nhwc: &mut [f32],
) -> VisionResult<()> {
    let plane_len = height.checked_mul(width).ok_or_else(|| {
        VisionModelError::new(
            VisionModelErrorCode::InvalidInput,
            "input plane length overflow",
        )
    })?;
    let expected = channels.checked_mul(plane_len).ok_or_else(|| {
        VisionModelError::new(
            VisionModelErrorCode::InvalidInput,
            "input CHW length overflow",
        )
    })?;
    if input_chw.len() != expected {
        return Err(VisionModelError::new(
            VisionModelErrorCode::InvalidInput,
            "tensor buffer length does not match shape",
        ));
    }
    let dst_len = plane_len.checked_mul(c_pad).ok_or_else(|| {
        VisionModelError::new(
            VisionModelErrorCode::InferenceFailed,
            "NHWC tensor length overflow",
        )
    })?;
    let Some(dst_active) = dst_nhwc.get_mut(..dst_len) else {
        return Err(VisionModelError::new(
            VisionModelErrorCode::InferenceFailed,
            "workspace input buffer too small for NHWC input",
        ));
    };
    if channels == 3 {
        let (r_plane, gb) = input_chw.split_at(plane_len);
        let (g_plane, b_plane) = gb.split_at(plane_len);
        for (dst_px, ((&rv, &gv), &bv)) in dst_active
            .chunks_exact_mut(c_pad)
            .zip(r_plane.iter().zip(g_plane.iter()).zip(b_plane.iter()))
        {
            dst_px.fill(0.0);
            if let Some(rgb) = dst_px.get_mut(..3) {
                rgb.copy_from_slice(&[rv, gv, bv]);
            }
        }
        return Ok(());
    }
    dst_active.fill(0.0);
    for ch in 0..channels {
        let src_start = ch.saturating_mul(plane_len);
        let Some(src_plane) = input_chw.get(src_start..src_start.saturating_add(plane_len)) else {
            continue;
        };
        for (dst_px, &val) in dst_active.chunks_exact_mut(c_pad).zip(src_plane.iter()) {
            if let Some(slot) = dst_px.get_mut(ch) {
                *slot = val;
            }
        }
    }
    Ok(())
}

pub(crate) fn nhwc_to_chw(
    src_nhwc: &[f32],
    channels: usize,
    height: usize,
    width: usize,
    c_pad: usize,
) -> VisionResult<Vec<f32>> {
    let plane_len = height.checked_mul(width).ok_or_else(|| {
        VisionModelError::new(
            VisionModelErrorCode::InferenceFailed,
            "output plane length overflow",
        )
    })?;
    let out_len = channels.checked_mul(plane_len).ok_or_else(|| {
        VisionModelError::new(
            VisionModelErrorCode::InferenceFailed,
            "output CHW length overflow",
        )
    })?;
    let mut out = vec![0.0_f32; out_len];
    for (px_idx, src_px) in src_nhwc.chunks_exact(c_pad).enumerate().take(plane_len) {
        for (ch, &val) in src_px.iter().enumerate().take(channels) {
            let dst_idx = ch.saturating_mul(plane_len).saturating_add(px_idx);
            if let Some(slot) = out.get_mut(dst_idx) {
                *slot = val;
            }
        }
    }
    Ok(out)
}

#[inline]
pub(crate) fn zero_nhwc_tail(buf: &mut [f32], channels: usize, c_pad: usize) {
    if channels >= c_pad {
        return;
    }
    for px in buf.chunks_exact_mut(c_pad) {
        if let Some(tail) = px.get_mut(channels..) {
            tail.fill(0.0);
        }
    }
}

#[inline]
pub(crate) fn verify_finite_nhwc(buf: &[f32]) -> VisionResult<()> {
    let (chunks, rem) = buf.as_chunks::<4>();
    let mut all_ok = true;
    for chunk in chunks {
        all_ok &= chunk[0].is_finite()
            & chunk[1].is_finite()
            & chunk[2].is_finite()
            & chunk[3].is_finite();
    }
    for &val in rem {
        all_ok &= val.is_finite();
    }
    if !all_ok {
        return Err(VisionModelError::new(
            VisionModelErrorCode::InferenceFailed,
            "non-finite activation encountered during inference",
        ));
    }
    Ok(())
}

pub(crate) fn pack_dw_f32(
    channels: usize,
    kernel_h: usize,
    kernel_w: usize,
    weights: &[i8],
    scales: &[f32],
) -> VisionResult<PackedDwF32> {
    let c_pad = pad16(channels);
    let taps = kernel_h.saturating_mul(kernel_w);
    let total = taps.checked_mul(c_pad).ok_or_else(|| {
        VisionModelError::new(
            VisionModelErrorCode::ModelCorrupt,
            "packed dwconv weight size overflow",
        )
    })?;
    let mut packed = vec![0.0_f32; total];
    for ch in 0..channels {
        let scale_c = scales.get(ch).copied().unwrap_or(0.0);
        let w_base = ch.saturating_mul(taps);
        for tap in 0..taps {
            let quant = weights
                .get(w_base.saturating_add(tap))
                .copied()
                .unwrap_or(0);
            let dst_idx = tap.saturating_mul(c_pad).saturating_add(ch);
            if let Some(slot) = packed.get_mut(dst_idx) {
                *slot = f32::from(quant) * scale_c;
            }
        }
    }
    Ok(PackedDwF32 {
        c_pad,
        kernel_h,
        kernel_w,
        weights: packed,
    })
}

#[cfg_attr(target_arch = "wasm32", inline(never))]
#[cfg_attr(not(target_arch = "wasm32"), inline)]
fn finish_dw_pixel(
    out_px: &mut [f32],
    res_px: Option<&[f32]>,
    epilogue: Epilogue,
    channels: usize,
) {
    let active_len = pad4(channels);
    if let Some(dst_act) = out_px.get_mut(..active_len) {
        if let Some(res) = res_px
            && let Some(res_act) = res.get(..active_len)
        {
            for (dst_val, &res_val) in dst_act.iter_mut().zip(res_act.iter()) {
                *dst_val += res_val;
            }
        }
        if !epilogue.has_affine && epilogue.activation == Activation::Relu6 {
            for dst_val in dst_act.iter_mut() {
                *dst_val = dst_val.clamp(0.0, 6.0);
            }
        } else if epilogue.has_affine || epilogue.activation != Activation::None {
            for dst_val in dst_act.iter_mut() {
                *dst_val = apply_epilogue_val(*dst_val, epilogue);
            }
        }
    }
    if channels < out_px.len()
        && let Some(tail) = out_px.get_mut(channels..)
    {
        tail.fill(0.0);
    }
}

#[cfg_attr(target_arch = "wasm32", inline(never))]
#[cfg_attr(not(target_arch = "wasm32"), inline)]
fn fma_slice_vec4(dst: &mut [f32], src: &[f32], weight: &[f32]) {
    for ((out_val, &in_val), &w_val) in dst.iter_mut().zip(src.iter()).zip(weight.iter()) {
        *out_val += in_val * w_val;
    }
}

#[inline]
fn fma3_row_init(dst: &mut [f32], bias: &[f32], src: [&[f32]; 3], weights: [&[f32]; 3]) {
    let [s0, s1, s2] = src;
    let [w0, w1, w2] = weights;
    for (((((((out_val, &bias_val), &a0), &k0), &a1), &k1), &a2), &k2) in dst
        .iter_mut()
        .zip(bias.iter())
        .zip(s0.iter())
        .zip(w0.iter())
        .zip(s1.iter())
        .zip(w1.iter())
        .zip(s2.iter())
        .zip(w2.iter())
    {
        #[cfg(not(target_arch = "wasm32"))]
        {
            *out_val = fma_val(fma_val(fma_val(bias_val, a0, k0), a1, k1), a2, k2);
        }
        #[cfg(target_arch = "wasm32")]
        {
            *out_val = bias_val + a0 * k0 + a1 * k1 + a2 * k2;
        }
    }
}

#[inline]
fn fma3_row_slice(dst: &mut [f32], src: [&[f32]; 3], weights: [&[f32]; 3]) {
    let [s0, s1, s2] = src;
    let [w0, w1, w2] = weights;
    for ((((((out_val, &a0), &k0), &a1), &k1), &a2), &k2) in dst
        .iter_mut()
        .zip(s0.iter())
        .zip(w0.iter())
        .zip(s1.iter())
        .zip(w1.iter())
        .zip(s2.iter())
        .zip(w2.iter())
    {
        #[cfg(not(target_arch = "wasm32"))]
        {
            *out_val = fma_val(fma_val(fma_val(*out_val, a0, k0), a1, k1), a2, k2);
        }
        #[cfg(target_arch = "wasm32")]
        {
            *out_val += a0 * k0 + a1 * k1 + a2 * k2;
        }
    }
}

#[cfg(not(target_arch = "wasm32"))]
#[inline]
fn fma_arr4(acc: &mut [f32; 4], src: [f32; 4], weight: [f32; 4]) {
    for ((dst_v, &src_v), &w_v) in acc.iter_mut().zip(src.iter()).zip(weight.iter()) {
        *dst_v = fma_val(*dst_v, src_v, w_v);
    }
}

#[cfg(not(target_arch = "wasm32"))]
#[inline]
fn load_arr4(slice: &[f32], offset: usize) -> [f32; 4] {
    let mut out = [0.0_f32; 4];
    if let Some(src) = slice.get(offset..offset.saturating_add(4)) {
        out.copy_from_slice(src);
    }
    out
}

#[cfg(not(target_arch = "wasm32"))]
#[inline(never)]
fn run_dwconv3x3_interior_row_c4(
    in_rows: [&[f32]; 3],
    out_row: &mut [f32],
    res_row: Option<&[f32]>,
    params: &DwConvParams<'_>,
) {
    let c_pad = params.packed.c_pad;
    let w_all = &params.packed.weights;
    let bias4 = load_arr4(params.bias_pad, 0);
    let mut w_taps = [[0.0_f32; 4]; 9];
    for (tap, slot) in w_taps.iter_mut().enumerate() {
        *slot = load_arr4(w_all, tap.saturating_mul(c_pad));
    }
    let ox_end = params
        .in_w
        .saturating_sub(2)
        .checked_div(params.stride_w)
        .unwrap_or(0)
        .saturating_add(1)
        .min(params.out_w);
    let fast_relu6 = !params.epilogue.has_affine && params.epilogue.activation == Activation::Relu6;

    for ox in 1..ox_end {
        let ix0 = ox
            .saturating_mul(params.stride_w)
            .saturating_sub(params.pad_w);
        if ix0.saturating_add(2) >= params.in_w {
            continue;
        }
        let col_start = ix0.saturating_mul(c_pad);
        let mut acc = bias4;
        for (ky, row_in) in in_rows.iter().enumerate() {
            let k_base = ky.saturating_mul(3);
            for kx in 0..3_usize {
                let c_off = col_start.saturating_add(kx.saturating_mul(c_pad));
                if let Some(&w_tap) = w_taps.get(k_base.saturating_add(kx)) {
                    fma_arr4(&mut acc, load_arr4(row_in, c_off), w_tap);
                }
            }
        }

        let out_off = ox.saturating_mul(c_pad);
        if let Some(res_r) = res_row {
            let res4 = load_arr4(res_r, out_off);
            for (dst_v, &res_v) in acc.iter_mut().zip(res4.iter()) {
                *dst_v += res_v;
            }
        }
        if fast_relu6 {
            for val in &mut acc {
                *val = val.clamp(0.0, 6.0);
            }
        } else {
            for val in &mut acc {
                *val = apply_epilogue_val(*val, params.epilogue);
            }
        }
        if let Some(dst_px) = out_row.get_mut(out_off..out_off.saturating_add(c_pad)) {
            if let Some(dst4) = dst_px.get_mut(..4) {
                dst4.copy_from_slice(&acc);
            }
            if params.channels < dst_px.len()
                && let Some(tail) = dst_px.get_mut(params.channels..)
            {
                tail.fill(0.0);
            }
        }
    }
}

#[inline(never)]
fn run_dwconv3x3_interior_row(
    input: &[f32],
    out_row: &mut [f32],
    res_row: Option<&[f32]>,
    iy0: usize,
    params: &DwConvParams<'_>,
) {
    let c_pad = params.packed.c_pad;
    let in_row_stride = params.in_w.saturating_mul(c_pad);
    let (Some(in_r0), Some(in_r1), Some(in_r2)) = (
        input.get(
            iy0.saturating_mul(in_row_stride)..iy0.saturating_add(1).saturating_mul(in_row_stride),
        ),
        input.get(
            iy0.saturating_add(1).saturating_mul(in_row_stride)
                ..iy0.saturating_add(2).saturating_mul(in_row_stride),
        ),
        input.get(
            iy0.saturating_add(2).saturating_mul(in_row_stride)
                ..iy0.saturating_add(3).saturating_mul(in_row_stride),
        ),
    ) else {
        return;
    };
    #[cfg(not(target_arch = "wasm32"))]
    if params.channels <= 4 {
        run_dwconv3x3_interior_row_c4([in_r0, in_r1, in_r2], out_row, res_row, params);
        return;
    }

    let w_all = &params.packed.weights;
    let active_len = pad4(params.channels);
    let Some(bias_act) = params.bias_pad.get(..active_len) else {
        return;
    };
    let tap = |idx: usize| {
        let off = idx.saturating_mul(c_pad);
        w_all.get(off..off.saturating_add(active_len))
    };
    let (Some(w0), Some(w1), Some(w2), Some(w3), Some(w4), Some(w5), Some(w6), Some(w7), Some(w8)) = (
        tap(0),
        tap(1),
        tap(2),
        tap(3),
        tap(4),
        tap(5),
        tap(6),
        tap(7),
        tap(8),
    ) else {
        return;
    };
    let ox_end = params
        .in_w
        .saturating_sub(2)
        .checked_div(params.stride_w)
        .unwrap_or(0)
        .saturating_add(1)
        .min(params.out_w);

    for ox in 1..ox_end {
        let ix0 = ox
            .saturating_mul(params.stride_w)
            .saturating_sub(params.pad_w);
        if ix0.saturating_add(2) >= params.in_w {
            continue;
        }
        let col_start = ix0.saturating_mul(c_pad);
        let col_mid = col_start.saturating_add(c_pad);
        let col_end = col_mid.saturating_add(c_pad);
        let out_off = ox.saturating_mul(c_pad);
        let Some(dst_px) = out_row.get_mut(out_off..out_off.saturating_add(c_pad)) else {
            continue;
        };
        let Some(dst_act) = dst_px.get_mut(..active_len) else {
            continue;
        };
        if let (Some(s0), Some(s1), Some(s2)) = (
            in_r0.get(col_start..col_start.saturating_add(active_len)),
            in_r0.get(col_mid..col_mid.saturating_add(active_len)),
            in_r0.get(col_end..col_end.saturating_add(active_len)),
        ) {
            fma3_row_init(dst_act, bias_act, [s0, s1, s2], [w0, w1, w2]);
        } else {
            dst_act.copy_from_slice(bias_act);
        }
        if let (Some(s0), Some(s1), Some(s2)) = (
            in_r1.get(col_start..col_start.saturating_add(active_len)),
            in_r1.get(col_mid..col_mid.saturating_add(active_len)),
            in_r1.get(col_end..col_end.saturating_add(active_len)),
        ) {
            fma3_row_slice(dst_act, [s0, s1, s2], [w3, w4, w5]);
        }
        if let (Some(s0), Some(s1), Some(s2)) = (
            in_r2.get(col_start..col_start.saturating_add(active_len)),
            in_r2.get(col_mid..col_mid.saturating_add(active_len)),
            in_r2.get(col_end..col_end.saturating_add(active_len)),
        ) {
            fma3_row_slice(dst_act, [s0, s1, s2], [w6, w7, w8]);
        }
        let res_px = res_row.and_then(|row| row.get(out_off..out_off.saturating_add(c_pad)));
        finish_dw_pixel(dst_px, res_px, params.epilogue, params.channels);
    }
}

#[inline(never)]
fn convolve_dw_pixel_general(
    input: &[f32],
    out_px: &mut [f32],
    res_px: Option<&[f32]>,
    oy: usize,
    ox: usize,
    params: &DwConvParams<'_>,
) {
    let c_pad = params.packed.c_pad;
    if let Some(bias_slice) = params.bias_pad.get(..c_pad) {
        out_px.copy_from_slice(bias_slice);
    }

    let kh = params.packed.kernel_h;
    let kw = params.packed.kernel_w;
    let base_y = oy.saturating_mul(params.stride_h);
    let base_x = ox.saturating_mul(params.stride_w);

    for ky in 0..kh {
        let row_padded = base_y.saturating_add(ky);
        if row_padded < params.pad_h {
            continue;
        }
        let iy = row_padded.saturating_sub(params.pad_h);
        if iy >= params.in_h {
            continue;
        }
        let in_row_base = iy.saturating_mul(params.in_w);
        let k_row_base = ky.saturating_mul(kw);
        for kx in 0..kw {
            let col_padded = base_x.saturating_add(kx);
            if col_padded < params.pad_w {
                continue;
            }
            let ix = col_padded.saturating_sub(params.pad_w);
            if ix >= params.in_w {
                continue;
            }
            let in_off = in_row_base.saturating_add(ix).saturating_mul(c_pad);
            let w_off = k_row_base.saturating_add(kx).saturating_mul(c_pad);
            let (Some(in_px), Some(w_tap)) = (
                input.get(in_off..in_off.saturating_add(c_pad)),
                params
                    .packed
                    .weights
                    .get(w_off..w_off.saturating_add(c_pad)),
            ) else {
                continue;
            };
            fma_slice_vec4(out_px, in_px, w_tap);
        }
    }

    finish_dw_pixel(out_px, res_px, params.epilogue, params.channels);
}

#[inline(never)]
pub(crate) fn run_dwconv_nhwc(
    input: &[f32],
    residual: Option<&[f32]>,
    output: &mut [f32],
    params: &DwConvParams<'_>,
) -> VisionResult<()> {
    let c_pad = params.packed.c_pad;
    let out_row_stride = params.out_w.saturating_mul(c_pad);
    let fast_3x3 = params.packed.kernel_h == 3
        && params.packed.kernel_w == 3
        && params.pad_h == 1
        && params.pad_w == 1
        && params.in_h >= 3
        && params.in_w >= 3;

    for oy in 0..params.out_h {
        let out_row_start = oy.saturating_mul(out_row_stride);
        let Some(out_row) =
            output.get_mut(out_row_start..out_row_start.saturating_add(out_row_stride))
        else {
            continue;
        };
        let res_row = residual
            .and_then(|buf| buf.get(out_row_start..out_row_start.saturating_add(out_row_stride)));
        let base_y = oy.saturating_mul(params.stride_h);

        if fast_3x3 && base_y >= 1 && base_y.saturating_add(1) < params.in_h {
            let iy0 = base_y.saturating_sub(1);
            if let Some(first_px) = out_row.get_mut(..c_pad) {
                let res0 = res_row.and_then(|row| row.get(..c_pad));
                convolve_dw_pixel_general(input, first_px, res0, oy, 0, params);
            }
            run_dwconv3x3_interior_row(input, out_row, res_row, iy0, params);
            let ox_end = params
                .in_w
                .saturating_sub(2)
                .checked_div(params.stride_w)
                .unwrap_or(0)
                .saturating_add(1)
                .min(params.out_w);
            for ox in ox_end.max(1)..params.out_w {
                let px_off = ox.saturating_mul(c_pad);
                if let Some(px) = out_row.get_mut(px_off..px_off.saturating_add(c_pad)) {
                    let res_px =
                        res_row.and_then(|row| row.get(px_off..px_off.saturating_add(c_pad)));
                    convolve_dw_pixel_general(input, px, res_px, oy, ox, params);
                }
            }
        } else {
            for ox in 0..params.out_w {
                let px_off = ox.saturating_mul(c_pad);
                if let Some(px) = out_row.get_mut(px_off..px_off.saturating_add(c_pad)) {
                    let res_px =
                        res_row.and_then(|row| row.get(px_off..px_off.saturating_add(c_pad)));
                    convolve_dw_pixel_general(input, px, res_px, oy, ox, params);
                }
            }
        }
    }

    verify_finite_nhwc(output)
}

#[inline(never)]
pub(crate) fn run_pwconv1x1_nhwc(
    input: &[f32],
    residual: Option<&[f32]>,
    output: &mut [f32],
    gather_tile: &mut [f32],
    i8_tile: &mut [i8],
    params: &PwConvParams<'_>,
) -> VisionResult<()> {
    let total_px = params.out_h.saturating_mul(params.out_w);
    if params.use_int8_act
        && params.stride_h == 1
        && params.stride_w == 1
        && let Some(packed_i8) = params.packed_i8
    {
        let i8_spec = GemmI8RunSpec {
            bias_pad: params.bias_pad,
            epilogue: params.epilogue,
            in_c_pad: params.in_c_pad,
            out_c_pad: params.out_c_pad,
            out_channels: params.out_channels,
            packed: packed_i8,
            residual,
        };
        run_gemm_i8_rows(input, total_px, i8_tile, output, &i8_spec);
        zero_nhwc_tail(output, params.out_channels, params.out_c_pad);
        return verify_finite_nhwc(output);
    }

    let gemm_spec = GemmRunSpec {
        bias_pad: params.bias_pad,
        epilogue: params.epilogue,
        k_active: params.packed_f32.k_active,
        k_pad: params.packed_f32.k_pad,
        n_blocks: params.packed_f32.n_blocks_per_group,
        out_c_pad: params.out_c_pad,
        out_channels: params.out_channels,
        out_col_offset: 0,
        residual,
        w_packed: &params.packed_f32.weights,
    };

    if params.stride_h == 1 && params.stride_w == 1 {
        run_gemm_f32_rows(input, total_px, output, &gemm_spec);
    } else {
        let k_pad = params.in_c_pad;
        let out_stride = params.out_c_pad;
        let mut row_cur = 0_usize;
        let mut col_cur = 0_usize;
        let mut px_idx = 0_usize;
        while px_idx < total_px {
            let tile_count = MR.min(total_px.saturating_sub(px_idx));
            for local in 0..tile_count {
                let iy = row_cur.saturating_mul(params.stride_h);
                let ix = col_cur.saturating_mul(params.stride_w);
                let src_off = iy
                    .saturating_mul(params.in_w)
                    .saturating_add(ix)
                    .saturating_mul(k_pad);
                let dst_off = local.saturating_mul(k_pad);
                if let (Some(src_px), Some(dst_px)) = (
                    input.get(src_off..src_off.saturating_add(k_pad)),
                    gather_tile.get_mut(dst_off..dst_off.saturating_add(k_pad)),
                ) {
                    dst_px.copy_from_slice(src_px);
                }
                col_cur = col_cur.saturating_add(1);
                if col_cur == params.out_w {
                    col_cur = 0;
                    row_cur = row_cur.saturating_add(1);
                }
            }
            let out_off = px_idx.saturating_mul(out_stride);
            let out_len = tile_count.saturating_mul(out_stride);
            let res_slice =
                residual.and_then(|buf| buf.get(out_off..out_off.saturating_add(out_len)));
            let tile_spec = GemmRunSpec {
                residual: res_slice,
                ..gemm_spec
            };
            if let Some(out_slice) = output.get_mut(out_off..out_off.saturating_add(out_len)) {
                run_gemm_f32_rows(gather_tile, tile_count, out_slice, &tile_spec);
            }
            px_idx = px_idx.saturating_add(tile_count);
        }
    }

    zero_nhwc_tail(output, params.out_channels, params.out_c_pad);
    verify_finite_nhwc(output)
}

fn fill_im2col_pixel(
    input: &[f32],
    dst_row: &mut [f32],
    oy: usize,
    ox: usize,
    grp: Im2ColGroupSlice,
    params: &DenseConvParams<'_>,
) {
    dst_row.fill(0.0);
    let base_y = oy.saturating_mul(params.stride_h);
    let base_x = ox.saturating_mul(params.stride_w);
    let copy_len = if params.groups == 1 {
        params.in_c_pad
    } else {
        grp.in_per_group
    };

    for ky in 0..params.kernel_h {
        let row_padded = base_y.saturating_add(ky);
        if row_padded < params.pad_h {
            continue;
        }
        let iy = row_padded.saturating_sub(params.pad_h);
        if iy >= params.in_h {
            continue;
        }
        let in_row_base = iy.saturating_mul(params.in_w);
        let tap_row = ky.saturating_mul(params.kernel_w);
        for kx in 0..params.kernel_w {
            let col_padded = base_x.saturating_add(kx);
            if col_padded < params.pad_w {
                continue;
            }
            let ix = col_padded.saturating_sub(params.pad_w);
            if ix >= params.in_w {
                continue;
            }
            let src_off = in_row_base
                .saturating_add(ix)
                .saturating_mul(params.in_c_pad)
                .saturating_add(grp.in_c_offset);
            let dst_off = tap_row.saturating_add(kx).saturating_mul(grp.k_per_tap_pad);
            if let (Some(src), Some(dst)) = (
                input.get(src_off..src_off.saturating_add(copy_len)),
                dst_row.get_mut(dst_off..dst_off.saturating_add(copy_len)),
            ) {
                dst.copy_from_slice(src);
            }
        }
    }
}

#[inline(never)]
pub(crate) fn run_conv_nhwc(
    input: &[f32],
    residual: Option<&[f32]>,
    output: &mut [f32],
    gather_tile: &mut [f32],
    params: &DenseConvParams<'_>,
) -> VisionResult<()> {
    let groups = params.groups.max(1);
    let in_per_group = params.in_channels.checked_div(groups).unwrap_or(0);
    let out_per_group = params.out_channels.checked_div(groups).unwrap_or(0);
    let k_per_tap_pad = if groups == 1 {
        pad16(in_per_group)
    } else {
        pad4(in_per_group)
    };
    let k_pad = params.packed_f32.k_pad;
    let total_px = params.out_h.saturating_mul(params.out_w);
    let group_weight_stride = params
        .packed_f32
        .n_blocks_per_group
        .saturating_mul(params.packed_f32.k_active)
        .saturating_mul(NR);

    for grp in 0..groups {
        let in_c_off = grp.saturating_mul(in_per_group);
        let out_c_off = grp.saturating_mul(out_per_group);
        let w_off = grp.saturating_mul(group_weight_stride);
        let Some(w_grp) = params
            .packed_f32
            .weights
            .get(w_off..w_off.saturating_add(group_weight_stride))
        else {
            continue;
        };
        let bias_grp = params.bias_pad.get(out_c_off..).unwrap_or(&[]);
        let gemm_spec = GemmRunSpec {
            bias_pad: bias_grp,
            epilogue: params.epilogue,
            k_active: params.packed_f32.k_active,
            k_pad,
            n_blocks: params.packed_f32.n_blocks_per_group,
            out_c_pad: params.out_c_pad,
            out_channels: out_per_group,
            out_col_offset: out_c_off,
            residual,
            w_packed: w_grp,
        };

        let mut row_cur = 0_usize;
        let mut col_cur = 0_usize;
        let mut px_idx = 0_usize;
        while px_idx < total_px {
            let tile_count = MR.min(total_px.saturating_sub(px_idx));
            for local in 0..tile_count {
                let row_off = local.saturating_mul(k_pad);
                if let Some(dst_row) = gather_tile.get_mut(row_off..row_off.saturating_add(k_pad)) {
                    fill_im2col_pixel(
                        input,
                        dst_row,
                        row_cur,
                        col_cur,
                        Im2ColGroupSlice {
                            in_c_offset: in_c_off,
                            in_per_group,
                            k_per_tap_pad,
                        },
                        params,
                    );
                }
                col_cur = col_cur.saturating_add(1);
                if col_cur == params.out_w {
                    col_cur = 0;
                    row_cur = row_cur.saturating_add(1);
                }
            }
            let out_off = px_idx.saturating_mul(params.out_c_pad);
            let out_len = tile_count.saturating_mul(params.out_c_pad);
            let res_slice =
                residual.and_then(|buf| buf.get(out_off..out_off.saturating_add(out_len)));
            let tile_spec = GemmRunSpec {
                residual: res_slice,
                ..gemm_spec
            };
            if let Some(out_slice) = output.get_mut(out_off..out_off.saturating_add(out_len)) {
                run_gemm_f32_rows(gather_tile, tile_count, out_slice, &tile_spec);
            }
            px_idx = px_idx.saturating_add(tile_count);
        }
    }

    zero_nhwc_tail(output, params.out_channels, params.out_c_pad);
    verify_finite_nhwc(output)
}

pub(crate) fn run_gap_nhwc(
    input: &[f32],
    params: &GapParams,
    output: &mut [f32],
) -> VisionResult<()> {
    let area = params.in_h.checked_mul(params.in_w).ok_or_else(|| {
        VisionModelError::new(
            VisionModelErrorCode::InferenceFailed,
            "gap spatial area overflow",
        )
    })?;
    if area == 0 {
        return Err(VisionModelError::new(
            VisionModelErrorCode::InferenceFailed,
            "gap input tensor has zero spatial area",
        ));
    }
    let rows_u16 = u16::try_from(params.in_h).map_err(|_err| {
        VisionModelError::new(
            VisionModelErrorCode::InferenceFailed,
            "gap height exceeds u16 range",
        )
    })?;
    let cols_u16 = u16::try_from(params.in_w).map_err(|_err| {
        VisionModelError::new(
            VisionModelErrorCode::InferenceFailed,
            "gap width exceeds u16 range",
        )
    })?;
    let inv_area = 1.0 / (f32::from(rows_u16) * f32::from(cols_u16));

    let Some(dst_px) = output.get_mut(..params.c_pad) else {
        return Err(VisionModelError::new(
            VisionModelErrorCode::InferenceFailed,
            "gap output buffer too small",
        ));
    };
    dst_px.fill(0.0);
    for src_px in input.chunks_exact(params.c_pad).take(area) {
        for (dst_val, &src_val) in dst_px.iter_mut().zip(src_px.iter()) {
            *dst_val += src_val;
        }
    }
    for val in dst_px.iter_mut().take(params.channels) {
        *val = apply_epilogue_val(*val * inv_area, params.epilogue);
    }
    if let Some(tail) = dst_px.get_mut(params.channels..) {
        tail.fill(0.0);
    }
    verify_finite_nhwc(output)
}

pub(crate) fn run_gap_linear_nhwc(
    input: &[f32],
    residual: Option<&[f32]>,
    output: &mut [f32],
    gather_tile: &mut [f32],
    params: &GapLinearParams<'_>,
) -> VisionResult<()> {
    let gap_params = GapParams {
        c_pad: params.in_c_pad,
        channels: params.in_channels,
        epilogue: Epilogue {
            act_scale: 1.0,
            act_shift: 0.0,
            activation: Activation::None,
            has_affine: false,
        },
        in_h: params.in_h,
        in_w: params.in_w,
    };
    let Some(pooled) = gather_tile.get_mut(..params.in_c_pad) else {
        return Err(VisionModelError::new(
            VisionModelErrorCode::InferenceFailed,
            "gap_linear scratch buffer too small",
        ));
    };
    run_gap_nhwc(input, &gap_params, pooled)?;

    let gemm_spec = GemmRunSpec {
        bias_pad: params.bias_pad,
        epilogue: params.epilogue,
        k_active: params.packed_f32.k_active,
        k_pad: params.packed_f32.k_pad,
        n_blocks: params.packed_f32.n_blocks_per_group,
        out_c_pad: params.out_c_pad,
        out_channels: params.out_channels,
        out_col_offset: 0,
        residual,
        w_packed: &params.packed_f32.weights,
    };
    run_gemm_f32_rows(pooled, 1, output, &gemm_spec);
    zero_nhwc_tail(output, params.out_channels, params.out_c_pad);
    verify_finite_nhwc(output)
}

#[expect(
    clippy::indexing_slicing,
    clippy::arithmetic_side_effects,
    reason = "validated doubled NHWC shapes bound all four input taps"
)]
pub(crate) fn upsample_add(input: &[f32], lateral: &[f32], meta: SlotMeta, dst: &mut [f32]) {
    let neighbor = |pos: usize, len: usize| {
        let center = pos >> 1_usize;
        if pos.is_multiple_of(2) {
            center.saturating_sub(1)
        } else {
            (center + 1).min(len - 1)
        }
    };
    let stride = meta.c_pad;
    let row = 2 * meta.width * stride;
    for (y, (out, add)) in dst
        .chunks_exact_mut(row)
        .zip(lateral.chunks_exact(row))
        .enumerate()
    {
        let first = (y >> 1_usize) * meta.width;
        let second = neighbor(y, meta.height) * meta.width;
        for (x, (pixel, skip)) in out
            .chunks_exact_mut(stride)
            .zip(add.chunks_exact(stride))
            .enumerate()
        {
            let left = x >> 1_usize;
            let right = neighbor(x, meta.width);
            let tap = |base, col| &input[(base + col) * stride..(base + col + 1) * stride];
            let [a, b, c, d] = [
                tap(first, left),
                tap(first, right),
                tap(second, left),
                tap(second, right),
            ];
            for (ch, value) in pixel.iter_mut().enumerate() {
                *value = skip[ch]
                    + (a[ch] * 0.75 + b[ch] * 0.25) * 0.75
                    + (c[ch] * 0.75 + d[ch] * 0.25) * 0.25;
            }
        }
    }
}

pub(crate) fn run_upsample_nearest2x_nhwc(
    input: &[f32],
    in_h: usize,
    in_w: usize,
    c_pad: usize,
    output: &mut [f32],
) {
    let out_w = in_w.saturating_mul(2);
    let out_row_stride = out_w.saturating_mul(c_pad);
    let in_row_stride = in_w.saturating_mul(c_pad);

    for iy in 0..in_h {
        let src_row_start = iy.saturating_mul(in_row_stride);
        let Some(src_row) = input.get(src_row_start..src_row_start.saturating_add(in_row_stride))
        else {
            continue;
        };
        let dst_row0_start = iy.saturating_mul(2).saturating_mul(out_row_stride);
        let dst_row1_start = dst_row0_start.saturating_add(out_row_stride);

        for (ix, src_px) in src_row.chunks_exact(c_pad).enumerate() {
            let dst_x0 = ix.saturating_mul(2).saturating_mul(c_pad);
            let dst_x1 = dst_x0.saturating_add(c_pad);
            if let Some(slot) = output.get_mut(
                dst_row0_start.saturating_add(dst_x0)..dst_row0_start.saturating_add(dst_x1),
            ) {
                slot.copy_from_slice(src_px);
            }
            if let Some(slot) = output.get_mut(
                dst_row0_start.saturating_add(dst_x1)
                    ..dst_row0_start.saturating_add(dst_x1).saturating_add(c_pad),
            ) {
                slot.copy_from_slice(src_px);
            }
            if let Some(slot) = output.get_mut(
                dst_row1_start.saturating_add(dst_x0)..dst_row1_start.saturating_add(dst_x1),
            ) {
                slot.copy_from_slice(src_px);
            }
            if let Some(slot) = output.get_mut(
                dst_row1_start.saturating_add(dst_x1)
                    ..dst_row1_start.saturating_add(dst_x1).saturating_add(c_pad),
            ) {
                slot.copy_from_slice(src_px);
            }
        }
    }
}

pub(crate) fn run_concat_nhwc(
    left: &[f32],
    right: &[f32],
    params: &ConcatParams,
    output: &mut [f32],
) {
    let out_c = params.left_c.saturating_add(params.right_c);
    for ((dst_px, left_px), right_px) in output
        .chunks_exact_mut(params.out_c_pad)
        .zip(left.chunks_exact(params.left_c_pad))
        .zip(right.chunks_exact(params.right_c_pad))
        .take(params.pixels)
    {
        if let (Some(src_l), Some(dst_l)) = (
            left_px.get(..params.left_c),
            dst_px.get_mut(..params.left_c),
        ) {
            dst_l.copy_from_slice(src_l);
        }
        if let (Some(src_r), Some(dst_r)) = (
            right_px.get(..params.right_c),
            dst_px.get_mut(params.left_c..out_c),
        ) {
            dst_r.copy_from_slice(src_r);
        }
        if let Some(tail) = dst_px.get_mut(out_c..) {
            tail.fill(0.0);
        }
    }
}

#[inline(never)]
fn mul_epilogue_pixel(
    dst_px: &mut [f32],
    src_px: &[f32],
    scale_px: &[f32],
    channels: usize,
    epilogue: Epilogue,
) {
    for ((dst_v, &src_v), &s_v) in dst_px
        .iter_mut()
        .zip(src_px.iter())
        .zip(scale_px.iter())
        .take(channels)
    {
        *dst_v = apply_epilogue_val(src_v * s_v, epilogue);
    }
    if let Some(tail) = dst_px.get_mut(channels..) {
        tail.fill(0.0);
    }
}

#[inline(never)]
pub(crate) fn run_channel_mul_nhwc(
    input: &[f32],
    scale_tensor: &[f32],
    params: &ChannelMulParams,
    output: &mut [f32],
) -> VisionResult<()> {
    match params.mode {
        ChannelMulMode::Broadcast => {
            let Some(scale_px) = scale_tensor.get(..params.c_pad) else {
                return Err(VisionModelError::new(
                    VisionModelErrorCode::InferenceFailed,
                    "channel_mul scale vector out of bounds",
                ));
            };
            for (dst_px, src_px) in output
                .chunks_exact_mut(params.c_pad)
                .zip(input.chunks_exact(params.c_pad))
                .take(params.pixels)
            {
                mul_epilogue_pixel(dst_px, src_px, scale_px, params.channels, params.epilogue);
            }
        }
        ChannelMulMode::Spatial => {
            for ((dst_px, src_px), scale_px) in output
                .chunks_exact_mut(params.c_pad)
                .zip(input.chunks_exact(params.c_pad))
                .zip(scale_tensor.chunks_exact(params.c_pad))
                .take(params.pixels)
            {
                mul_epilogue_pixel(dst_px, src_px, scale_px, params.channels, params.epilogue);
            }
        }
    }
    verify_finite_nhwc(output)
}

pub(crate) fn run_ctc_greedy_nhwc(
    input: &[f32],
    num_classes: usize,
    in_c_pad: usize,
    timesteps: usize,
    out_c_pad: usize,
    output: &mut [f32],
) -> VisionResult<()> {
    for (src_px, dst_px) in input
        .chunks_exact(in_c_pad)
        .zip(output.chunks_exact_mut(out_c_pad))
        .take(timesteps)
    {
        let mut best_cls = 0_usize;
        let mut best_val = f32::NEG_INFINITY;
        for (cls, &logit) in src_px.iter().enumerate().take(num_classes) {
            if !logit.is_finite() {
                return Err(VisionModelError::new(
                    VisionModelErrorCode::InferenceFailed,
                    "ctc_greedy encountered non-finite logit",
                ));
            }
            if logit.total_cmp(&best_val) == Ordering::Greater {
                best_val = logit;
                best_cls = cls;
            }
        }
        let mut exp_sum = 0.0_f32;
        for &logit in src_px.iter().take(num_classes) {
            exp_sum += (logit - best_val).exp();
        }
        let prob = if exp_sum > 0.0 && exp_sum.is_finite() {
            (1.0 / exp_sum).clamp(0.0, 1.0)
        } else {
            0.0
        };
        let cls_u16 = u16::try_from(best_cls).map_err(|_err| {
            VisionModelError::new(
                VisionModelErrorCode::InferenceFailed,
                "ctc_greedy class index exceeds u16 range",
            )
        })?;
        dst_px.fill(0.0);
        if let Some(slot0) = dst_px.first_mut() {
            *slot0 = f32::from(cls_u16);
        }
        if let Some(slot1) = dst_px.get_mut(1) {
            *slot1 = prob;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Lcg(u32);

    impl Lcg {
        fn next_f32(&mut self) -> f32 {
            self.0 = self.0.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            let bits = i16::try_from((self.0 >> 16_u32) & 0x0fff)
                .unwrap_or(0)
                .saturating_sub(2048);
            f32::from(bits) / 512.0_f32
        }
    }

    #[expect(
        clippy::too_many_arguments,
        reason = "independent naive scalar reference mirrors DwConvParams fields explicitly"
    )]
    fn scalar_dwconv3x3(
        input: &[f32],
        residual: Option<&[f32]>,
        weights: &[f32],
        bias: &[f32],
        channels: usize,
        c_pad: usize,
        in_h: usize,
        in_w: usize,
        out_h: usize,
        out_w: usize,
        stride_h: usize,
        stride_w: usize,
        epilogue: Epilogue,
    ) -> Vec<f32> {
        let mut out = vec![0.0_f32; out_h.saturating_mul(out_w).saturating_mul(c_pad)];
        for oy in 0..out_h {
            for ox in 0..out_w {
                let dst_base = oy
                    .saturating_mul(out_w)
                    .saturating_add(ox)
                    .saturating_mul(c_pad);
                for ch in 0..channels {
                    let mut acc = bias[ch];
                    for ky in 0..3_usize {
                        let y_pad = oy.saturating_mul(stride_h).saturating_add(ky);
                        if y_pad < 1 {
                            continue;
                        }
                        let iy = y_pad.saturating_sub(1);
                        if iy >= in_h {
                            continue;
                        }
                        for kx in 0..3_usize {
                            let x_pad = ox.saturating_mul(stride_w).saturating_add(kx);
                            if x_pad < 1 {
                                continue;
                            }
                            let ix = x_pad.saturating_sub(1);
                            if ix >= in_w {
                                continue;
                            }
                            let src_idx = iy
                                .saturating_mul(in_w)
                                .saturating_add(ix)
                                .saturating_mul(c_pad)
                                .saturating_add(ch);
                            let tap = ky.saturating_mul(3).saturating_add(kx);
                            let w_idx = tap.saturating_mul(c_pad).saturating_add(ch);
                            acc += input[src_idx] * weights[w_idx];
                        }
                    }
                    if let Some(res) = residual {
                        acc += res[dst_base.saturating_add(ch)];
                    }
                    out[dst_base.saturating_add(ch)] = apply_epilogue_val(acc, epilogue);
                }
            }
        }
        out
    }

    const fn test_epilogues() -> [Epilogue; 3] {
        [
            Epilogue {
                act_scale: 1.0,
                act_shift: 0.0,
                activation: Activation::None,
                has_affine: false,
            },
            Epilogue {
                act_scale: 1.0,
                act_shift: 0.0,
                activation: Activation::Relu6,
                has_affine: false,
            },
            Epilogue {
                act_scale: 0.75,
                act_shift: -0.25,
                activation: Activation::HardSwish,
                has_affine: true,
            },
        ]
    }

    #[test]
    fn dwconv3x3_matches_scalar_reference_across_channels_shapes_and_strides() {
        let mut rng = Lcg(0x1337_cafe);
        let channel_counts = [1_usize, 3, 4, 5, 7, 9, 15, 16, 17, 31, 32, 33];
        let shapes = [(1_usize, 1_usize), (2, 2), (3, 3), (4, 4), (5, 6), (6, 5)];
        let strides = [(1_usize, 1_usize), (2, 2), (1, 2), (2, 1)];
        let epilogues = test_epilogues();

        for &channels in &channel_counts {
            let c_pad = pad16(channels);
            let mut weights = vec![0.0_f32; 9_usize.saturating_mul(c_pad)];
            for tap in 0..9_usize {
                let base = tap.saturating_mul(c_pad);
                for slot in &mut weights[base..base.saturating_add(channels)] {
                    *slot = rng.next_f32();
                }
            }
            let mut bias_pad = vec![0.0_f32; c_pad];
            for slot in bias_pad.iter_mut().take(channels) {
                *slot = rng.next_f32();
            }
            let packed = PackedDwF32 {
                c_pad,
                kernel_h: 3,
                kernel_w: 3,
                weights,
            };

            for &(in_h, in_w) in &shapes {
                let mut input = vec![0.0_f32; in_h.saturating_mul(in_w).saturating_mul(c_pad)];
                for px in input.chunks_exact_mut(c_pad) {
                    for slot in px.iter_mut().take(channels) {
                        *slot = rng.next_f32() * 16.0_f32;
                    }
                }
                for &(stride_h, stride_w) in &strides {
                    let out_h = conv_out_dim(in_h, 3, stride_h, 1).unwrap();
                    let out_w = conv_out_dim(in_w, 3, stride_w, 1).unwrap();
                    let out_len = out_h.saturating_mul(out_w).saturating_mul(c_pad);
                    let mut residual = vec![0.0_f32; out_len];
                    for px in residual.chunks_exact_mut(c_pad) {
                        for slot in px.iter_mut().take(channels) {
                            *slot = rng.next_f32();
                        }
                    }

                    for (ep_idx, &epilogue) in epilogues.iter().enumerate() {
                        let res_opt = ep_idx.is_multiple_of(2).then_some(residual.as_slice());
                        let params = DwConvParams {
                            bias_pad: &bias_pad,
                            channels,
                            epilogue,
                            in_h,
                            in_w,
                            out_h,
                            out_w,
                            packed: &packed,
                            pad_h: 1,
                            pad_w: 1,
                            stride_h,
                            stride_w,
                        };
                        let mut output = vec![999.0_f32; out_len];
                        run_dwconv_nhwc(&input, res_opt, &mut output, &params).unwrap();
                        let expected = scalar_dwconv3x3(
                            &input,
                            res_opt,
                            &packed.weights,
                            &bias_pad,
                            channels,
                            c_pad,
                            in_h,
                            in_w,
                            out_h,
                            out_w,
                            stride_h,
                            stride_w,
                            epilogue,
                        );
                        for (px_idx, (got_px, exp_px)) in output
                            .chunks_exact(c_pad)
                            .zip(expected.chunks_exact(c_pad))
                            .enumerate()
                        {
                            for (ch, (&got, &exp)) in
                                got_px.iter().zip(exp_px.iter()).take(channels).enumerate()
                            {
                                let diff = (got - exp).abs();
                                let tol = 1e-4_f32.max(exp.abs() * 1e-5_f32);
                                assert!(
                                    diff <= tol,
                                    "C={channels} {in_h}x{in_w} s=({stride_h},{stride_w}) px={px_idx} ch={ch} got={got} exp={exp} diff={diff}",
                                );
                            }
                            for (tail_ch, &val) in
                                got_px.iter().enumerate().take(c_pad).skip(channels)
                            {
                                assert_eq!(
                                    val.to_bits(),
                                    0.0_f32.to_bits(),
                                    "non-zero tail lane {tail_ch} for C={channels}"
                                );
                            }
                        }
                    }
                }
            }
        }
    }

    #[test]
    fn dwconv3x3_extreme_values_match_scalar_reference() {
        let extreme_c = 5_usize;
        let extreme_pad = pad16(extreme_c);
        let mut extreme_w = vec![0.0_f32; 9_usize.saturating_mul(extreme_pad)];
        for tap in 0..9_usize {
            let base = tap.saturating_mul(extreme_pad);
            for (ch, slot) in extreme_w[base..base.saturating_add(extreme_c)]
                .iter_mut()
                .enumerate()
            {
                *slot = if tap.saturating_add(ch).is_multiple_of(2) {
                    -2.0_f32
                } else {
                    2.0_f32
                };
            }
        }
        let mut extreme_in = vec![0.0_f32; 16_usize.saturating_mul(extreme_pad)];
        for (px_idx, px) in extreme_in.chunks_exact_mut(extreme_pad).enumerate() {
            for (ch, slot) in px.iter_mut().enumerate().take(extreme_c) {
                *slot = if px_idx.saturating_add(ch).is_multiple_of(2) {
                    -1024.0_f32
                } else {
                    1024.0_f32
                };
            }
        }
        let extreme_bias = vec![0.0_f32; extreme_pad];
        let extreme_packed = PackedDwF32 {
            c_pad: extreme_pad,
            kernel_h: 3,
            kernel_w: 3,
            weights: extreme_w,
        };
        let epilogue = Epilogue {
            act_scale: 1.0,
            act_shift: 0.0,
            activation: Activation::None,
            has_affine: false,
        };
        let params = DwConvParams {
            bias_pad: &extreme_bias,
            channels: extreme_c,
            epilogue,
            in_h: 4,
            in_w: 4,
            out_h: 4,
            out_w: 4,
            packed: &extreme_packed,
            pad_h: 1,
            pad_w: 1,
            stride_h: 1,
            stride_w: 1,
        };
        let mut out = vec![0.0_f32; 16_usize.saturating_mul(extreme_pad)];
        run_dwconv_nhwc(&extreme_in, None, &mut out, &params).unwrap();
        let exp = scalar_dwconv3x3(
            &extreme_in,
            None,
            &extreme_packed.weights,
            &extreme_bias,
            extreme_c,
            extreme_pad,
            4,
            4,
            4,
            4,
            1,
            1,
            epilogue,
        );
        for (got, want) in out.iter().zip(exp.iter()) {
            assert!(
                (got - want).abs() <= 1e-3_f32,
                "extreme mismatch {got} vs {want}"
            );
        }
    }
}
