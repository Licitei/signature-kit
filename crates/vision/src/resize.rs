#![forbid(unsafe_code)]

use crate::error::{VisionModelError, VisionModelErrorCode, VisionResult};

const MAX_IMAGE_DIM: usize = 0x4000;
const INV_255: f32 = 1.0 / 255.0;

#[derive(Clone, Copy, Debug)]
pub(crate) struct SampleTap {
    first: usize,
    second: usize,
    weight: f32,
}

#[derive(Clone, Copy, Debug)]
struct PixelGrid<'data> {
    channels_stride: usize,
    dst_channels: usize,
    pixels: &'data [u8],
    signed: bool,
}

pub(crate) struct ResizeToNhwcParams {
    pub(crate) c_pad: usize,
    pub(crate) channels_stride: usize,
    pub(crate) dst_channels: usize,
    pub(crate) dst_h: usize,
    pub(crate) dst_w: usize,
    pub(crate) signed: bool,
    pub(crate) src_h: usize,
    pub(crate) src_w: usize,
}

fn build_axis_taps(
    src_len: usize,
    dst_len: usize,
    scale: usize,
    taps: &mut Vec<SampleTap>,
) -> VisionResult<()> {
    if src_len == 0 || dst_len == 0 || src_len > MAX_IMAGE_DIM || dst_len > MAX_IMAGE_DIM {
        return Err(VisionModelError::new(
            VisionModelErrorCode::InvalidInput,
            "image dimensions must be positive and within bounds",
        ));
    }
    let denom = dst_len.checked_mul(2).ok_or_else(|| {
        VisionModelError::new(
            VisionModelErrorCode::InvalidInput,
            "destination dimension overflow",
        )
    })?;
    let denom_int = u16::try_from(denom).map_err(|_err| {
        VisionModelError::new(
            VisionModelErrorCode::InvalidInput,
            "destination dimension exceeds supported range",
        )
    })?;
    let denom_float = f32::from(denom_int);
    let max_idx = src_len.saturating_sub(1);

    taps.clear();
    for dst_idx in 0..dst_len {
        let num = dst_idx
            .checked_mul(2)
            .and_then(|val| val.checked_add(1))
            .and_then(|val| val.checked_mul(src_len))
            .ok_or_else(|| {
                VisionModelError::new(
                    VisionModelErrorCode::InvalidInput,
                    "resize coordinate overflow",
                )
            })?;
        let (idx0, idx1, weight) = if num <= dst_len {
            (0_usize, 0_usize, 0.0_f32)
        } else {
            let shifted = num.saturating_sub(dst_len);
            let base_idx = shifted.checked_div(denom).unwrap_or(0);
            if base_idx >= max_idx {
                (max_idx, max_idx, 0.0_f32)
            } else {
                let rem = shifted.checked_rem(denom).unwrap_or(0);
                let rem_int = u16::try_from(rem).map_err(|_err| {
                    VisionModelError::new(
                        VisionModelErrorCode::InvalidInput,
                        "resize fractional remainder overflow",
                    )
                })?;
                (
                    base_idx,
                    base_idx.saturating_add(1),
                    f32::from(rem_int) / denom_float,
                )
            }
        };
        let first = idx0.checked_mul(scale).ok_or_else(|| {
            VisionModelError::new(
                VisionModelErrorCode::InvalidInput,
                "source stride offset overflow",
            )
        })?;
        let second = idx1.checked_mul(scale).ok_or_else(|| {
            VisionModelError::new(
                VisionModelErrorCode::InvalidInput,
                "source stride offset overflow",
            )
        })?;
        taps.push(SampleTap {
            first,
            second,
            weight,
        });
    }
    Ok(())
}

#[inline]
fn sample_channel(pixels: &[u8], offsets: [usize; 4], weights: [f32; 4], channel: usize) -> f32 {
    let val00 = f32::from(
        pixels
            .get(offsets[0].saturating_add(channel))
            .copied()
            .unwrap_or_default(),
    );
    let val01 = f32::from(
        pixels
            .get(offsets[1].saturating_add(channel))
            .copied()
            .unwrap_or_default(),
    );
    let val10 = f32::from(
        pixels
            .get(offsets[2].saturating_add(channel))
            .copied()
            .unwrap_or_default(),
    );
    let val11 = f32::from(
        pixels
            .get(offsets[3].saturating_add(channel))
            .copied()
            .unwrap_or_default(),
    );
    (val00 * weights[0] + val01 * weights[1] + val10 * weights[2] + val11 * weights[3]) * INV_255
}

fn fill_nhwc_row(
    grid: PixelGrid<'_>,
    y_tap: SampleTap,
    x_taps: &[SampleTap],
    c_pad: usize,
    dst_row: &mut [f32],
) {
    let row0_off = y_tap.first;
    let row1_off = y_tap.second;
    let wy1 = y_tap.weight;
    let wy0 = 1.0 - wy1;

    for (dst_px, x_tap) in dst_row.chunks_exact_mut(c_pad).zip(x_taps.iter()) {
        let wx1 = x_tap.weight;
        let wx0 = 1.0 - wx1;
        let offsets = [
            row0_off.saturating_add(x_tap.first),
            row0_off.saturating_add(x_tap.second),
            row1_off.saturating_add(x_tap.first),
            row1_off.saturating_add(x_tap.second),
        ];
        let weights = [wy0 * wx0, wy0 * wx1, wy1 * wx0, wy1 * wx1];
        let normalize = |value| {
            if grid.signed {
                value * 2.0 - 1.0
            } else {
                value
            }
        };
        if grid.dst_channels == 1 && grid.channels_stride >= 3 {
            let red = sample_channel(grid.pixels, offsets, weights, 0);
            let green = sample_channel(grid.pixels, offsets, weights, 1);
            let blue = sample_channel(grid.pixels, offsets, weights, 2);
            if let Some(slot) = dst_px.first_mut() {
                *slot = normalize(0.299 * red + 0.587 * green + 0.114 * blue);
            }
            if let Some(tail) = dst_px.get_mut(1..) {
                tail.fill(0.0);
            }
        } else {
            for (ch, slot) in dst_px.iter_mut().enumerate().take(grid.dst_channels) {
                let src_ch = ch.min(grid.channels_stride.saturating_sub(1));
                *slot = normalize(sample_channel(grid.pixels, offsets, weights, src_ch));
            }
            if let Some(tail) = dst_px.get_mut(grid.dst_channels..) {
                tail.fill(0.0);
            }
        }
    }
}

pub(crate) fn resize_interleaved_to_nhwc_into(
    pixels: &[u8],
    params: &ResizeToNhwcParams,
    dst_nhwc: &mut [f32],
    [y_taps, x_taps]: &mut [Vec<SampleTap>; 2],
) -> VisionResult<()> {
    if params.channels_stride != 1 && params.channels_stride != 3 && params.channels_stride != 4 {
        return Err(VisionModelError::new(
            VisionModelErrorCode::InvalidInput,
            "input pixel stride must be 1 (Gray), 3 (RGB), or 4 (RGBA)",
        ));
    }
    if params.dst_channels == 0 || params.dst_channels > params.c_pad {
        return Err(VisionModelError::new(
            VisionModelErrorCode::InvalidInput,
            "destination channel count exceeds padded stride",
        ));
    }
    let expected_len = params
        .src_w
        .checked_mul(params.src_h)
        .and_then(|area| area.checked_mul(params.channels_stride))
        .ok_or_else(|| {
            VisionModelError::new(
                VisionModelErrorCode::InvalidInput,
                "input image byte length overflow",
            )
        })?;
    if pixels.len() != expected_len {
        return Err(VisionModelError::new(
            VisionModelErrorCode::InvalidInput,
            "input pixel buffer length does not match width * height * channels",
        ));
    }
    let row_stride = params
        .src_w
        .checked_mul(params.channels_stride)
        .ok_or_else(|| {
            VisionModelError::new(
                VisionModelErrorCode::InvalidInput,
                "input row stride overflow",
            )
        })?;
    let dst_row_len = params.dst_w.checked_mul(params.c_pad).ok_or_else(|| {
        VisionModelError::new(
            VisionModelErrorCode::InvalidInput,
            "destination NHWC row length overflow",
        )
    })?;
    let dst_total = params.dst_h.checked_mul(dst_row_len).ok_or_else(|| {
        VisionModelError::new(
            VisionModelErrorCode::InvalidInput,
            "destination NHWC buffer length overflow",
        )
    })?;
    if dst_nhwc.len() < dst_total {
        return Err(VisionModelError::new(
            VisionModelErrorCode::InferenceFailed,
            "workspace input buffer is smaller than resized NHWC tensor",
        ));
    }

    if params.src_h == params.dst_h
        && params.src_w == params.dst_w
        && params.c_pad == params.dst_channels
        && (params.channels_stride == 1 || params.dst_channels == 3)
    {
        let normalize = |channel: u8| {
            let value = f32::from(channel) * INV_255;
            if params.signed {
                value * 2.0 - 1.0
            } else {
                value
            }
        };
        if params.channels_stride == 1 {
            for (dst, &gray) in dst_nhwc.chunks_exact_mut(params.c_pad).zip(pixels) {
                dst.fill(normalize(gray));
            }
        } else {
            for (dst, src) in dst_nhwc
                .as_chunks_mut::<3>()
                .0
                .iter_mut()
                .zip(pixels.chunks_exact(params.channels_stride))
            {
                for (slot, &channel) in dst.iter_mut().zip(src) {
                    *slot = normalize(channel);
                }
            }
        }
        return Ok(());
    }

    build_axis_taps(params.src_h, params.dst_h, row_stride, y_taps)?;
    build_axis_taps(params.src_w, params.dst_w, params.channels_stride, x_taps)?;
    let grid = PixelGrid {
        channels_stride: params.channels_stride,
        dst_channels: params.dst_channels,
        pixels,
        signed: params.signed,
    };

    if let Some(dst_active) = dst_nhwc.get_mut(..dst_total) {
        for (dst_row, &y_tap) in dst_active.chunks_exact_mut(dst_row_len).zip(y_taps.iter()) {
            fill_nhwc_row(grid, y_tap, x_taps, params.c_pad, dst_row);
        }
    }

    Ok(())
}

pub(crate) fn input_shape(
    kind: u32,
    height: usize,
    width: usize,
    max_h: usize,
    max_w: usize,
) -> VisionResult<(usize, usize)> {
    if [height, width, max_h, max_w]
        .iter()
        .any(|&dim| dim == 0 || dim > MAX_IMAGE_DIM)
    {
        return Err(VisionModelError::new(
            VisionModelErrorCode::InvalidInput,
            "unsupported image dimensions",
        ));
    }
    match kind {
        crate::SKVM_MODEL_KIND_OCR_DET_V1 => {
            let longest = height.max(width);
            let side = max_h.max(max_w).min(longest.saturating_mul(2));
            let rounded = |dim: usize| {
                let denom = longest.saturating_mul(32);
                let num = dim.saturating_mul(side);
                let base = num.checked_div(denom).unwrap_or_default();
                let rem = num.checked_rem(denom).unwrap_or_default().saturating_mul(2);
                base.saturating_add(usize::from(
                    rem > denom || (rem == denom && !base.is_multiple_of(2)),
                ))
                .max(1)
                .saturating_mul(32)
            };
            Ok((rounded(height), rounded(width)))
        }
        crate::SKVM_MODEL_KIND_OCR_REC_V1 => Ok((
            48,
            width
                .saturating_mul(48)
                .div_ceil(height)
                .next_multiple_of(4)
                .clamp(4, 1600),
        )),
        _ => Ok((max_h, max_w)),
    }
}
