#![expect(
    clippy::arithmetic_side_effects,
    clippy::indexing_slicing,
    reason = "plane geometry is validated against the 16-bit JPEG frame limits before sampling"
)]

use crate::failure::{Failure, Outcome};
use crate::jpeg_decode::Plane;
use crate::jpeg_encode::Encoder;
use crate::num::widen;
use crate::resample::AreaRows;

#[expect(
    clippy::missing_errors_doc,
    reason = "the TypeScript bindings document the public error contract"
)]
#[expect(
    clippy::missing_inline_in_public_items,
    reason = "release LTO chooses inlining across the internal Rust boundary"
)]
pub fn encode_jpeg(
    samples: &[u8],
    channels: usize,
    size: [u32; 2],
    quality: u32,
) -> Outcome<Vec<u8>> {
    let [width, height] = size.map(widen);
    if !matches!(channels, 1 | 3)
        || width == 0
        || height == 0
        || width > 0xFFFF
        || height > 0xFFFF
        || samples.len() != width * height * channels
        || !(1..=100).contains(&quality)
    {
        return Err(Failure::request("Invalid JPEG encoder input"));
    }
    let limit = samples.len().saturating_mul(2).saturating_add(0x1_0000);
    let planes = if channels == 1 {
        vec![Plane {
            height,
            horizontal: 1,
            vertical: 1,
            width,
        }]
    } else {
        let chroma = Plane {
            height: height.div_ceil(2),
            horizontal: 1,
            vertical: 1,
            width: width.div_ceil(2),
        };
        vec![
            Plane {
                height,
                horizontal: 2,
                vertical: 2,
                width,
            },
            chroma,
            chroma,
        ]
    };
    let data = if channels == 1 {
        vec![samples.to_vec()]
    } else {
        ycbcr_planes(samples, width, height)
    };
    let failed = || Failure::limit("JPEG encoder output exceeds its limit");
    let mut encoder = Encoder::new(&planes, &[], quality, limit).ok_or_else(failed)?;
    let luma = planes.first().copied().ok_or_else(failed)?;
    let rows = height.div_ceil(luma.vertical * 8);
    for row in 0..rows {
        let mut available = [&[][..]; 3];
        for ((slot, plane), plane_samples) in available.iter_mut().zip(&planes).zip(&data) {
            let start = (row * plane.vertical * 8).min(plane.height - 1) * plane.width;
            *slot = &plane_samples[start..];
        }
        encoder.row(&planes, &available).ok_or_else(failed)?;
    }
    encoder
        .finish_optimized(&planes, &[], quality, limit)
        .ok_or_else(failed)
}

#[expect(
    clippy::missing_errors_doc,
    reason = "the TypeScript bindings document the public error contract"
)]
#[expect(
    clippy::missing_inline_in_public_items,
    reason = "release LTO chooses inlining across the internal Rust boundary"
)]
pub fn resize(
    samples: &[u8],
    channels: usize,
    size: [u32; 2],
    target: [u32; 2],
) -> Outcome<Vec<u8>> {
    let [width, height] = size.map(widen);
    let [out_width, out_height] = target.map(widen);
    if channels == 0
        || channels > 4
        || out_width == 0
        || out_height == 0
        || out_width > width
        || out_height > height
        || samples.len() != width * height * channels
    {
        return Err(Failure::request("Invalid resize request"));
    }
    if [width, height] == [out_width, out_height] {
        return Ok(samples.to_vec());
    }
    let mut rows = AreaRows::new(width, height, out_width, out_height, channels);
    let mut output = Vec::with_capacity(out_width * out_height * channels);
    for row in samples.chunks_exact(width * channels) {
        rows.push(row);
        rows.drain_into(&mut output);
    }
    if output.len() == out_width * out_height * channels {
        Ok(output)
    } else {
        Err(Failure::request("Resize produced an unexpected row count"))
    }
}

fn ycbcr_planes(samples: &[u8], width: usize, height: usize) -> Vec<Vec<u8>> {
    let pixels = width * height;
    let mut luma = Vec::with_capacity(pixels);
    let mut blue = Vec::with_capacity(pixels);
    let mut red = Vec::with_capacity(pixels);
    for pixel in samples.as_chunks::<3>().0 {
        let [red_value, green, blue_value] = pixel.map(i32::from);
        let luma_value =
            (19_595_i32 * red_value + 38_470_i32 * green + 7_471_i32 * blue_value + 0x8000_i32)
                >> 16_i32;
        let cb = (-11_059_i32 * red_value - 21_709_i32 * green
            + 0x8000_i32 * blue_value
            + 0x80_8000_i32
            + 0x7FFF_i32)
            >> 16_i32;
        let cr = (0x8000_i32 * red_value - 27_439_i32 * green - 5_329_i32 * blue_value
            + 0x80_8000_i32
            + 0x7FFF_i32)
            >> 16_i32;
        luma.push(clamp_byte(luma_value));
        blue.push(clamp_byte(cb));
        red.push(clamp_byte(cr));
    }
    let half_width = width.div_ceil(2);
    let half_height = height.div_ceil(2);
    let subsample = |plane: &[u8]| {
        let mut output = Vec::with_capacity(half_width * half_height);
        for y in 0..half_height {
            let top = y * 2 * width;
            let bottom = (y * 2 + 1).min(height - 1) * width;
            for x in 0..half_width {
                let left = x * 2;
                let right = (x * 2 + 1).min(width - 1);
                let sum = u32::from(plane[top + left])
                    + u32::from(plane[top + right])
                    + u32::from(plane[bottom + left])
                    + u32::from(plane[bottom + right]);
                output.push(sum.div_ceil(4).to_le_bytes()[0]);
            }
        }
        output
    };
    let blue_half = subsample(&blue);
    let red_half = subsample(&red);
    vec![luma, blue_half, red_half]
}

fn clamp_byte(value: i32) -> u8 {
    u8::try_from(value.clamp(0, 255)).unwrap_or(u8::MAX)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::failure::FailureCode;
    use crate::jpeg_decode::{ColorTransform, Decoder};

    fn gradient(width: usize, height: usize) -> Vec<u8> {
        let mut samples = Vec::with_capacity(width * height * 3);
        for y in 0..height {
            for x in 0..width {
                samples.extend_from_slice(&[
                    (x * 7).to_le_bytes()[0],
                    (y * 5).to_le_bytes()[0],
                    (x + y).to_le_bytes()[0],
                ]);
            }
        }
        samples
    }

    #[test]
    fn encodes_rgb_and_gray_at_odd_sizes() {
        for (width, height) in [(1, 1), (17, 9), (33, 65), (200, 31)] {
            let rgb = gradient(width, height);
            let size = [
                u32::try_from(width).unwrap_or(1),
                u32::try_from(height).unwrap_or(1),
            ];
            let jpeg = encode_jpeg(&rgb, 3, size, 82).unwrap_or_default();
            assert!(jpeg.starts_with(&[255, 216]) && jpeg.ends_with(&[255, 217]));
            assert!(Decoder::new(&jpeg, ColorTransform::YCbCr).is_some());
            let gray: Vec<u8> = rgb
                .as_chunks::<3>()
                .0
                .iter()
                .map(|pixel| pixel[1])
                .collect();
            let gray_jpeg = encode_jpeg(&gray, 1, size, 60).unwrap_or_default();
            assert!(Decoder::new(&gray_jpeg, ColorTransform::YCbCr).is_some());
        }
    }

    #[test]
    fn rejects_bad_geometry_and_quality() {
        assert_eq!(
            encode_jpeg(&[0; 3], 3, [1, 1], 0)
                .err()
                .map(|failure| failure.code),
            Some(FailureCode::InvalidRequest)
        );
        assert_eq!(
            encode_jpeg(&[0; 2], 3, [1, 1], 80)
                .err()
                .map(|failure| failure.code),
            Some(FailureCode::InvalidRequest)
        );
        assert_eq!(
            encode_jpeg(&[0; 4], 4, [1, 1], 80)
                .err()
                .map(|failure| failure.code),
            Some(FailureCode::InvalidRequest)
        );
        assert_eq!(
            resize(&[0; 12], 3, [2, 2], [3, 3])
                .err()
                .map(|failure| failure.code),
            Some(FailureCode::InvalidRequest)
        );
        assert_eq!(
            resize(&[0; 12], 3, [2, 2], [0, 1])
                .err()
                .map(|failure| failure.code),
            Some(FailureCode::InvalidRequest)
        );
    }

    #[test]
    fn resize_averages_area_and_keeps_identity() {
        let samples = [0, 100, 200, 50, 150, 250, 10, 20, 30, 40, 50, 60];
        assert_eq!(
            resize(&samples, 3, [2, 2], [2, 2]).unwrap_or_default(),
            samples
        );
        let small = resize(&samples, 3, [2, 2], [1, 1]).unwrap_or_default();
        assert_eq!(small, [25, 80, 135]);
        let wide = gradient(400, 300);
        let half = resize(&wide, 3, [400, 300], [123, 77]).unwrap_or_default();
        assert_eq!(half.len(), 123 * 77 * 3);
    }
}
