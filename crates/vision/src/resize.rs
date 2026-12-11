#![forbid(unsafe_code)]

use crate::error::{VisionModelError, VisionModelErrorCode, VisionResult};

const MAX_IMAGE_DIM: usize = 0x4000;
const INV_255: f32 = 1.0 / 255.0;

#[derive(Clone, Copy, Debug)]
struct SampleTap {
    first: usize,
    second: usize,
    weight: f32,
}

#[derive(Clone, Copy, Debug)]
struct PixelGrid<'data> {
    channels_stride: usize,
    pixels: &'data [u8],
    row_stride: usize,
}

fn build_axis_taps(src_len: usize, dst_len: usize) -> VisionResult<Vec<SampleTap>> {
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

    let mut taps = Vec::with_capacity(dst_len);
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
        if num <= dst_len {
            taps.push(SampleTap {
                first: 0,
                second: 0,
                weight: 0.0,
            });
            continue;
        }
        let shifted = num.saturating_sub(dst_len);
        let base_idx = shifted.checked_div(denom).unwrap_or(0);
        if base_idx >= max_idx {
            taps.push(SampleTap {
                first: max_idx,
                second: max_idx,
                weight: 0.0,
            });
            continue;
        }
        let rem = shifted.checked_rem(denom).unwrap_or(0);
        let rem_int = u16::try_from(rem).map_err(|_err| {
            VisionModelError::new(
                VisionModelErrorCode::InvalidInput,
                "resize fractional remainder overflow",
            )
        })?;
        taps.push(SampleTap {
            first: base_idx,
            second: base_idx.saturating_add(1),
            weight: f32::from(rem_int) / denom_float,
        });
    }
    Ok(taps)
}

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

fn fill_resized_row(
    grid: PixelGrid<'_>,
    y_tap: SampleTap,
    x_taps: &[SampleTap],
    r_row: &mut [f32],
    g_row: &mut [f32],
    b_row: &mut [f32],
) -> VisionResult<()> {
    let row0_off = y_tap.first.checked_mul(grid.row_stride).ok_or_else(|| {
        VisionModelError::new(
            VisionModelErrorCode::InvalidInput,
            "source row offset overflow",
        )
    })?;
    let row1_off = y_tap.second.checked_mul(grid.row_stride).ok_or_else(|| {
        VisionModelError::new(
            VisionModelErrorCode::InvalidInput,
            "source row offset overflow",
        )
    })?;
    let wy1 = y_tap.weight;
    let wy0 = 1.0 - wy1;

    for (dst_col, x_tap) in x_taps.iter().enumerate() {
        let col0_off = x_tap
            .first
            .checked_mul(grid.channels_stride)
            .ok_or_else(|| {
                VisionModelError::new(
                    VisionModelErrorCode::InvalidInput,
                    "source column offset overflow",
                )
            })?;
        let col1_off = x_tap
            .second
            .checked_mul(grid.channels_stride)
            .ok_or_else(|| {
                VisionModelError::new(
                    VisionModelErrorCode::InvalidInput,
                    "source column offset overflow",
                )
            })?;
        let wx1 = x_tap.weight;
        let wx0 = 1.0 - wx1;
        let offsets = [
            row0_off.saturating_add(col0_off),
            row0_off.saturating_add(col1_off),
            row1_off.saturating_add(col0_off),
            row1_off.saturating_add(col1_off),
        ];
        let weights = [wy0 * wx0, wy0 * wx1, wy1 * wx0, wy1 * wx1];
        if let Some(slot) = r_row.get_mut(dst_col) {
            *slot = sample_channel(grid.pixels, offsets, weights, 0);
        }
        if let Some(slot) = g_row.get_mut(dst_col) {
            *slot = sample_channel(grid.pixels, offsets, weights, 1);
        }
        if let Some(slot) = b_row.get_mut(dst_col) {
            *slot = sample_channel(grid.pixels, offsets, weights, 2);
        }
    }
    Ok(())
}

pub(crate) fn resize_interleaved_to_chw(
    pixels: &[u8],
    src_w: usize,
    src_h: usize,
    channels_stride: usize,
    dst_w: usize,
    dst_h: usize,
) -> VisionResult<Vec<f32>> {
    if channels_stride != 3 && channels_stride != 4 {
        return Err(VisionModelError::new(
            VisionModelErrorCode::InvalidInput,
            "input pixel stride must be 3 (RGB) or 4 (RGBA)",
        ));
    }
    let expected_len = src_w
        .checked_mul(src_h)
        .and_then(|area| area.checked_mul(channels_stride))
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

    let y_taps = build_axis_taps(src_h, dst_h)?;
    let x_taps = build_axis_taps(src_w, dst_w)?;
    let plane_len = dst_w.checked_mul(dst_h).ok_or_else(|| {
        VisionModelError::new(
            VisionModelErrorCode::InvalidInput,
            "model input plane size overflow",
        )
    })?;
    let total_len = plane_len.checked_mul(3).ok_or_else(|| {
        VisionModelError::new(
            VisionModelErrorCode::InvalidInput,
            "model input tensor size overflow",
        )
    })?;
    let row_stride = src_w.checked_mul(channels_stride).ok_or_else(|| {
        VisionModelError::new(
            VisionModelErrorCode::InvalidInput,
            "input row stride overflow",
        )
    })?;
    let grid = PixelGrid {
        channels_stride,
        pixels,
        row_stride,
    };

    let mut out = vec![0.0_f32; total_len];
    let (r_plane, gb_planes) = out.split_at_mut(plane_len);
    let (g_plane, b_plane) = gb_planes.split_at_mut(plane_len);

    for (dst_row, &y_tap) in y_taps.iter().enumerate() {
        let start = dst_row.saturating_mul(dst_w);
        let end = start.saturating_add(dst_w);
        let (Some(r_row), Some(g_row), Some(b_row)) = (
            r_plane.get_mut(start..end),
            g_plane.get_mut(start..end),
            b_plane.get_mut(start..end),
        ) else {
            continue;
        };
        fill_resized_row(grid, y_tap, &x_taps, r_row, g_row, b_row)?;
    }

    Ok(out)
}
