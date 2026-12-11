#![forbid(unsafe_code)]

use crate::decode::sigmoid;
use crate::error::{VisionModelError, VisionModelErrorCode, VisionResult};

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
#[non_exhaustive]
pub enum LayerOp {
    DwConv3x3,
    GapLinear,
    HeadDecode,
    PwConv1x1,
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
            _ => None,
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
#[non_exhaustive]
pub enum Activation {
    None,
    Relu6,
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
            _ => None,
        }
    }
}

#[derive(Clone, Copy, Debug)]
struct DwPlaneSpec {
    bias_c: f32,
    in_h: usize,
    in_w: usize,
    kernel: [f32; 9],
    out_h: usize,
    out_w: usize,
    stride: usize,
}

#[derive(Clone, Debug)]
pub(crate) struct Tensor {
    pub(crate) channels: usize,
    pub(crate) data: Vec<f32>,
    pub(crate) height: usize,
    pub(crate) width: usize,
}

impl Tensor {
    pub(crate) fn new(
        channels: usize,
        height: usize,
        width: usize,
        data: Vec<f32>,
    ) -> VisionResult<Self> {
        let expected = channels
            .checked_mul(height)
            .and_then(|area| area.checked_mul(width))
            .ok_or_else(|| {
                VisionModelError::new(
                    VisionModelErrorCode::InferenceFailed,
                    "tensor dimensions overflow",
                )
            })?;
        if data.len() != expected {
            return Err(VisionModelError::new(
                VisionModelErrorCode::InferenceFailed,
                "tensor buffer length does not match shape",
            ));
        }
        Ok(Self {
            channels,
            data,
            height,
            width,
        })
    }
}

fn ceil_div(value: usize, stride: usize) -> VisionResult<usize> {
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

fn convolve_dw_plane(in_plane: &[f32], out_plane: &mut [f32], spec: &DwPlaneSpec) {
    for oy in 0..spec.out_h {
        let out_row_start = oy.saturating_mul(spec.out_w);
        let out_row_end = out_row_start.saturating_add(spec.out_w);
        let Some(out_row) = out_plane.get_mut(out_row_start..out_row_end) else {
            continue;
        };
        let base_y = oy.saturating_mul(spec.stride);
        for (ox, slot) in out_row.iter_mut().enumerate() {
            let base_x = ox.saturating_mul(spec.stride);
            let mut acc = spec.bias_c;
            for ky in 0_usize..3 {
                let src_row_p1 = base_y.saturating_add(ky);
                if src_row_p1 == 0 {
                    continue;
                }
                let src_row = src_row_p1.saturating_sub(1);
                if src_row >= spec.in_h {
                    continue;
                }
                let in_row_off = src_row.saturating_mul(spec.in_w);
                let k_row_off = ky.saturating_mul(3);
                for kx in 0_usize..3 {
                    let src_col_p1 = base_x.saturating_add(kx);
                    if src_col_p1 == 0 {
                        continue;
                    }
                    let src_col = src_col_p1.saturating_sub(1);
                    if src_col >= spec.in_w {
                        continue;
                    }
                    if let Some(&px) = in_plane.get(in_row_off.saturating_add(src_col))
                        && let Some(&kw) = spec.kernel.get(k_row_off.saturating_add(kx))
                    {
                        acc += px * kw;
                    }
                }
            }
            *slot = acc;
        }
    }
}

pub(crate) fn run_dwconv3x3(
    input: &Tensor,
    weights: &[i8],
    scales: &[f32],
    bias: &[f32],
    stride: usize,
) -> VisionResult<Tensor> {
    let channels = input.channels;
    let in_h = input.height;
    let in_w = input.width;
    let out_h = ceil_div(in_h, stride)?;
    let out_w = ceil_div(in_w, stride)?;

    let in_plane_len = in_h.checked_mul(in_w).ok_or_else(|| {
        VisionModelError::new(
            VisionModelErrorCode::InferenceFailed,
            "input plane size overflow",
        )
    })?;
    let out_plane_len = out_h.checked_mul(out_w).ok_or_else(|| {
        VisionModelError::new(
            VisionModelErrorCode::InferenceFailed,
            "output plane size overflow",
        )
    })?;
    let total_out = channels.checked_mul(out_plane_len).ok_or_else(|| {
        VisionModelError::new(
            VisionModelErrorCode::InferenceFailed,
            "output tensor size overflow",
        )
    })?;
    let expected_weights = channels.checked_mul(9).ok_or_else(|| {
        VisionModelError::new(
            VisionModelErrorCode::InferenceFailed,
            "dwconv weight length overflow",
        )
    })?;
    if weights.len() != expected_weights || scales.len() != channels || bias.len() != channels {
        return Err(VisionModelError::new(
            VisionModelErrorCode::InferenceFailed,
            "dwconv weight or channel parameter mismatch",
        ));
    }

    let mut out_data = vec![0.0_f32; total_out];

    for channel in 0..channels {
        let Some(&scale_c) = scales.get(channel) else {
            return Err(VisionModelError::new(
                VisionModelErrorCode::InferenceFailed,
                "dwconv scale out of bounds",
            ));
        };
        let Some(&bias_c) = bias.get(channel) else {
            return Err(VisionModelError::new(
                VisionModelErrorCode::InferenceFailed,
                "dwconv bias out of bounds",
            ));
        };
        let w_start = channel.saturating_mul(9);
        let w_end = w_start.saturating_add(9);
        let Some(w_slice) = weights.get(w_start..w_end) else {
            return Err(VisionModelError::new(
                VisionModelErrorCode::InferenceFailed,
                "dwconv weight slice out of bounds",
            ));
        };
        let mut kernel = [0.0_f32; 9];
        for (dst, &quant) in kernel.iter_mut().zip(w_slice.iter()) {
            *dst = f32::from(quant) * scale_c;
        }

        let in_start = channel.saturating_mul(in_plane_len);
        let in_end = in_start.saturating_add(in_plane_len);
        let Some(in_plane) = input.data.get(in_start..in_end) else {
            return Err(VisionModelError::new(
                VisionModelErrorCode::InferenceFailed,
                "dwconv input plane out of bounds",
            ));
        };
        let out_start = channel.saturating_mul(out_plane_len);
        let out_end = out_start.saturating_add(out_plane_len);
        let Some(out_plane) = out_data.get_mut(out_start..out_end) else {
            return Err(VisionModelError::new(
                VisionModelErrorCode::InferenceFailed,
                "dwconv output plane out of bounds",
            ));
        };

        convolve_dw_plane(
            in_plane,
            out_plane,
            &DwPlaneSpec {
                bias_c,
                in_h,
                in_w,
                kernel,
                out_h,
                out_w,
                stride,
            },
        );
    }

    Tensor::new(channels, out_h, out_w, out_data)
}

fn subsample_strided(
    input: &Tensor,
    out_h: usize,
    out_w: usize,
    stride: usize,
) -> VisionResult<Vec<f32>> {
    let in_plane_len = input.height.saturating_mul(input.width);
    let out_plane_len = out_h.saturating_mul(out_w);
    let sub_total = input.channels.checked_mul(out_plane_len).ok_or_else(|| {
        VisionModelError::new(
            VisionModelErrorCode::InferenceFailed,
            "strided input buffer overflow",
        )
    })?;
    let mut sub = vec![0.0_f32; sub_total];
    for ic in 0..input.channels {
        let in_off = ic.saturating_mul(in_plane_len);
        let sub_off = ic.saturating_mul(out_plane_len);
        for oy in 0..out_h {
            let iy = oy.saturating_mul(stride);
            let in_row = in_off.saturating_add(iy.saturating_mul(input.width));
            let sub_row = sub_off.saturating_add(oy.saturating_mul(out_w));
            for ox in 0..out_w {
                let ix = ox.saturating_mul(stride);
                if let Some(&val) = input.data.get(in_row.saturating_add(ix))
                    && let Some(slot) = sub.get_mut(sub_row.saturating_add(ox))
                {
                    *slot = val;
                }
            }
        }
    }
    Ok(sub)
}

pub(crate) fn run_pwconv1x1(
    input: &Tensor,
    out_channels: usize,
    weights: &[i8],
    scales: &[f32],
    bias: &[f32],
    stride: usize,
) -> VisionResult<Tensor> {
    let in_channels = input.channels;
    let out_h = ceil_div(input.height, stride)?;
    let out_w = ceil_div(input.width, stride)?;

    let out_plane_len = out_h.checked_mul(out_w).ok_or_else(|| {
        VisionModelError::new(
            VisionModelErrorCode::InferenceFailed,
            "output plane size overflow",
        )
    })?;
    let total_out = out_channels.checked_mul(out_plane_len).ok_or_else(|| {
        VisionModelError::new(
            VisionModelErrorCode::InferenceFailed,
            "output tensor size overflow",
        )
    })?;
    let expected_weights = out_channels.checked_mul(in_channels).ok_or_else(|| {
        VisionModelError::new(
            VisionModelErrorCode::InferenceFailed,
            "pwconv weight length overflow",
        )
    })?;
    if weights.len() != expected_weights
        || scales.len() != out_channels
        || bias.len() != out_channels
    {
        return Err(VisionModelError::new(
            VisionModelErrorCode::InferenceFailed,
            "pwconv weight or channel parameter mismatch",
        ));
    }

    let subsampled = if stride == 1 {
        None
    } else {
        Some(subsample_strided(input, out_h, out_w, stride)?)
    };
    let src_data: &[f32] = subsampled.as_deref().unwrap_or(&input.data);
    let mut out_data = vec![0.0_f32; total_out];

    for oc in 0..out_channels {
        let Some(&scale_oc) = scales.get(oc) else {
            return Err(VisionModelError::new(
                VisionModelErrorCode::InferenceFailed,
                "pwconv scale out of bounds",
            ));
        };
        let Some(&bias_oc) = bias.get(oc) else {
            return Err(VisionModelError::new(
                VisionModelErrorCode::InferenceFailed,
                "pwconv bias out of bounds",
            ));
        };
        let out_start = oc.saturating_mul(out_plane_len);
        let out_end = out_start.saturating_add(out_plane_len);
        let Some(out_plane) = out_data.get_mut(out_start..out_end) else {
            return Err(VisionModelError::new(
                VisionModelErrorCode::InferenceFailed,
                "pwconv output plane out of bounds",
            ));
        };
        let w_row_start = oc.saturating_mul(in_channels);
        let w_row_end = w_row_start.saturating_add(in_channels);
        let Some(w_row) = weights.get(w_row_start..w_row_end) else {
            return Err(VisionModelError::new(
                VisionModelErrorCode::InferenceFailed,
                "pwconv weight row out of bounds",
            ));
        };

        for (ic, &quant) in w_row.iter().enumerate() {
            let wf = f32::from(quant) * scale_oc;
            if wf == 0.0 {
                continue;
            }
            let in_start = ic.saturating_mul(out_plane_len);
            let in_end = in_start.saturating_add(out_plane_len);
            let Some(in_plane) = src_data.get(in_start..in_end) else {
                continue;
            };
            for (dst, &src) in out_plane.iter_mut().zip(in_plane.iter()) {
                *dst += src * wf;
            }
        }

        for dst in out_plane.iter_mut() {
            *dst += bias_oc;
        }
    }

    Tensor::new(out_channels, out_h, out_w, out_data)
}

pub(crate) fn run_gap_linear(
    input: &Tensor,
    out_channels: usize,
    weights: &[i8],
    scales: &[f32],
    bias: &[f32],
) -> VisionResult<Tensor> {
    let in_channels = input.channels;
    let area = input.height.checked_mul(input.width).ok_or_else(|| {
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
    let expected_weights = out_channels.checked_mul(in_channels).ok_or_else(|| {
        VisionModelError::new(
            VisionModelErrorCode::InferenceFailed,
            "gap linear weight length overflow",
        )
    })?;
    if weights.len() != expected_weights
        || scales.len() != out_channels
        || bias.len() != out_channels
    {
        return Err(VisionModelError::new(
            VisionModelErrorCode::InferenceFailed,
            "gap linear weight or channel parameter mismatch",
        ));
    }

    let rows_u16 = u16::try_from(input.height).map_err(|_err| {
        VisionModelError::new(
            VisionModelErrorCode::InferenceFailed,
            "gap height exceeds u16 range",
        )
    })?;
    let cols_u16 = u16::try_from(input.width).map_err(|_err| {
        VisionModelError::new(
            VisionModelErrorCode::InferenceFailed,
            "gap width exceeds u16 range",
        )
    })?;
    let inv_area = 1.0 / (f32::from(rows_u16) * f32::from(cols_u16));

    let mut pooled = vec![0.0_f32; in_channels];
    for (ic, slot) in pooled.iter_mut().enumerate() {
        let start = ic.saturating_mul(area);
        let end = start.saturating_add(area);
        let Some(plane) = input.data.get(start..end) else {
            return Err(VisionModelError::new(
                VisionModelErrorCode::InferenceFailed,
                "gap input plane out of bounds",
            ));
        };
        let mut sum = 0.0_f32;
        for &val in plane {
            sum += val;
        }
        *slot = sum * inv_area;
    }

    let mut out_data = vec![0.0_f32; out_channels];
    for (oc, slot) in out_data.iter_mut().enumerate() {
        let Some(&scale_oc) = scales.get(oc) else {
            return Err(VisionModelError::new(
                VisionModelErrorCode::InferenceFailed,
                "gap linear scale out of bounds",
            ));
        };
        let Some(&bias_oc) = bias.get(oc) else {
            return Err(VisionModelError::new(
                VisionModelErrorCode::InferenceFailed,
                "gap linear bias out of bounds",
            ));
        };
        let w_start = oc.saturating_mul(in_channels);
        let w_end = w_start.saturating_add(in_channels);
        let Some(w_row) = weights.get(w_start..w_end) else {
            return Err(VisionModelError::new(
                VisionModelErrorCode::InferenceFailed,
                "gap linear weight row out of bounds",
            ));
        };
        let mut acc = 0.0_f32;
        for (&gap_val, &quant) in pooled.iter().zip(w_row.iter()) {
            acc += gap_val * (f32::from(quant) * scale_oc);
        }
        *slot = acc + bias_oc;
    }

    Tensor::new(out_channels, 1, 1, out_data)
}

pub(crate) fn apply_residual_and_activation(
    output: &mut Tensor,
    residual_input: Option<&Tensor>,
    activation: Activation,
) -> VisionResult<()> {
    if let Some(res) = residual_input {
        if output.channels != res.channels
            || output.height != res.height
            || output.width != res.width
            || output.data.len() != res.data.len()
        {
            return Err(VisionModelError::new(
                VisionModelErrorCode::InferenceFailed,
                "residual add shape mismatch",
            ));
        }
        for (dst, &src) in output.data.iter_mut().zip(res.data.iter()) {
            *dst += src;
        }
    }

    match activation {
        Activation::None => {}
        Activation::Relu6 => {
            for val in &mut output.data {
                *val = val.clamp(0.0, 6.0);
            }
        }
        Activation::Sigmoid => {
            for val in &mut output.data {
                *val = sigmoid(*val);
            }
        }
    }

    if output.data.iter().any(|val| !val.is_finite()) {
        return Err(VisionModelError::new(
            VisionModelErrorCode::InferenceFailed,
            "non-finite activation encountered during inference",
        ));
    }
    Ok(())
}
