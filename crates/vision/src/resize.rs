#![forbid(unsafe_code)]

use crate::db::{CAPACITY, INVALID};
use crate::error::{VisionModelError, VisionModelErrorCode, VisionResult};
use core::array;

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
    if params.dst_channels == 0 || params.dst_channels > params.c_pad {
        return Err(VisionModelError::new(
            VisionModelErrorCode::InvalidInput,
            "destination channel count exceeds padded stride",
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
            let limit = match (max_h.max(max_w), longest) {
                (960, 3201..) => 1536,
                (960, 2201..) => 1280,
                (side, _) => side,
            };
            let side = limit.min(longest.saturating_mul(2));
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

#[expect(
    clippy::arithmetic_side_effects,
    clippy::indexing_slicing,
    reason = "validated raster up to 16384 per axis, fixed sample grid and bounded Q12 gains"
)]
pub(crate) fn normalize_paper(
    pixels: &[u8],
    width: usize,
    height: usize,
    channels: usize,
    scratch: &mut Vec<u8>,
) -> VisionResult<()> {
    const SIDE: usize = 16;
    const UNIT: u32 = 4096;
    scratch.clear();
    if width.min(height) < 64 {
        return Ok(());
    }
    let mut gains = [[0_u32; SIDE + 1]; SIDE + 1];
    let mut bright = 0;
    let mut dark = 0;
    let mut dim = 0;
    let mut colorful = 0;
    for (gy, line) in gains.iter_mut().enumerate() {
        for (gx, gain) in line.iter_mut().enumerate() {
            let mut samples = [0_u8; 64];
            for (index, sample) in samples.iter_mut().enumerate() {
                let coord = |cell: usize, offset: usize, side: usize| {
                    ((cell * 8 + offset).saturating_sub(4) * side)
                        .div_euclid(SIDE * 8)
                        .min(side - 1)
                };
                let x = coord(gx, index.rem_euclid(8), width);
                let y = coord(gy, index.div_euclid(8), height);
                let pos = (y * width + x) * channels;
                let red = pixels[pos];
                *sample = if channels == 1 {
                    red
                } else {
                    let green = pixels[pos + 1];
                    let blue = pixels[pos + 2];
                    let high = red.max(green).max(blue);
                    let low = red.min(green).min(blue);
                    if u16::from(high - low) * 255 > 45 * u16::from(high) {
                        colorful += 1;
                    }
                    red.midpoint(blue).midpoint(green)
                };
            }
            let bg = *samples.select_nth_unstable(54).1;
            bright += usize::from(bg >= 225);
            dark += usize::from(bg < 185);
            dim += usize::from(bg < 210);
            *gain = (235 * UNIT)
                .div_euclid(u32::from(bg) + 8)
                .clamp((UNIT * 7).div_euclid(10), (UNIT * 28).div_euclid(10));
        }
    }
    let nodes = (SIDE + 1) * (SIDE + 1);
    if colorful * 2 > nodes * 64 || (dim * 2 < nodes && bright.min(dark) * 10 < nodes) {
        return Ok(());
    }
    scratch
        .try_reserve_exact(pixels.len())
        .map_err(|_err| CAPACITY)?;
    scratch.extend_from_slice(pixels);
    for (y, row) in scratch.chunks_exact_mut(width * channels).enumerate() {
        let gy = (y * SIDE).div_euclid(height);
        let frac = u32::try_from(((y * SIDE).rem_euclid(height) * 256).div_euclid(height))
            .unwrap_or_default();
        let line: [u32; SIDE + 1] = array::from_fn(|idx| {
            (gains[gy][idx] * (256 - frac) + gains[gy + 1][idx] * frac) >> 8_u32
        });
        for (gx, pair) in line.windows(2).enumerate() {
            let left = (gx * width).div_euclid(SIDE);
            let right = ((gx + 1) * width).div_euclid(SIDE);
            let span = u32::try_from(right - left).map_err(|_err| INVALID)?;
            let &[first, second] = pair else {
                return Err(INVALID);
            };
            let step = (first.abs_diff(second) << 16_u32).div_euclid(span);
            let delta = if second < first {
                step.wrapping_neg()
            } else {
                step
            };
            let mut weight = first << 16_u32;
            let correct = |value: u8, gain: u32| {
                u8::try_from((u32::from(value) * gain + UNIT.div_euclid(2)) >> 12_u32)
                    .unwrap_or(255)
            };
            let tile = &mut row[left * channels..right * channels];
            if channels == 1 {
                for value in tile {
                    *value = correct(*value, weight >> 16_u32);
                    weight = weight.wrapping_add(delta);
                }
            } else {
                for pixel in tile.chunks_exact_mut(channels) {
                    let [red, green, blue, ..] = pixel else {
                        return Err(INVALID);
                    };
                    let gain = weight >> 16_u32;
                    *red = correct(*red, gain);
                    *green = correct(*green, gain);
                    *blue = correct(*blue, gain);
                    weight = weight.wrapping_add(delta);
                }
            }
        }
    }
    Ok(())
}
