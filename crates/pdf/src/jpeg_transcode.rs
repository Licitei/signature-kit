#![expect(
    clippy::arithmetic_side_effects,
    clippy::indexing_slicing,
    clippy::integer_division,
    clippy::integer_division_remainder_used,
    reason = "all stripe offsets are derived from validated JPEG frame geometry"
)]

use crate::jpeg_dct::{
    inverse, inverse_eighth, inverse_half, inverse_quarter, inverse_three_quarters,
};
use crate::jpeg_decode::{Block, ColorTransform, Decoder, Plane, RowEvent};
use crate::jpeg_encode::Encoder;
use crate::jpeg_tables::LUMA_QUANT;
use crate::resample::AreaRows;

#[derive(Debug, Default)]
struct RequantizationSample {
    after: usize,
    before: usize,
    finished: bool,
}

impl RequantizationSample {
    const fn negligible_gain(&self) -> bool {
        self.before >= 4096 && self.after * 100 >= self.before * 99
    }

    fn observe(&mut self, input: &Block, output: &Block) {
        if !self.finished {
            self.before += ac_cost(input);
            self.after += ac_cost(output);
        }
    }
}

#[derive(Debug)]
struct Stripe {
    block_side: usize,
    data: Vec<u8>,
    output: AreaRows,
    source: Plane,
    stride: usize,
    target: Plane,
}

impl Stripe {
    fn block(&mut self, x: usize, y: usize, block: &Block, quant: &[u8; 64]) -> Option<()> {
        let samples = match self.block_side {
            8 => inverse(block, quant)?,
            6 => inverse_three_quarters(block, quant)?,
            4 => inverse_half(block, quant)?,
            2 => inverse_quarter(block, quant)?,
            1 => inverse_eighth(block, quant)?,
            _ => return None,
        };
        let side = self.block_side;
        for (row, pixels) in samples.chunks_exact(side).take(side).enumerate() {
            let offset = (y * side + row) * self.stride + x * side;
            self.data
                .get_mut(offset..offset + side)?
                .copy_from_slice(pixels);
        }
        Some(())
    }

    fn end(&mut self, index: usize) {
        let height = self.source.vertical * self.block_side;
        let count = (self.source.height - index * height).min(height);
        self.output.compact();
        for row in self.data.chunks_exact(self.stride).take(count) {
            self.output.push(&row[..self.source.width]);
        }
    }

    fn new(source: Plane, target: Plane) -> Self {
        let block_side = [1, 2, 4, 6]
            .into_iter()
            .find(|&side| {
                target.width <= (source.width * side).div_ceil(8)
                    && target.height <= (source.height * side).div_ceil(8)
            })
            .unwrap_or(8);
        let stride = source.width.div_ceil(source.horizontal * 8) * source.horizontal * block_side;
        let reduced = Plane {
            width: (source.width * block_side).div_ceil(8),
            height: (source.height * block_side).div_ceil(8),
            ..source
        };
        Self {
            block_side,
            data: vec![0; stride * source.vertical * block_side],
            source: reduced,
            output: AreaRows::new(
                reduced.width,
                reduced.height,
                target.width,
                target.height,
                1,
            ),
            stride,
            target,
        }
    }

    const fn row_count(&self, index: usize) -> usize {
        let height = self.target.vertical * 8;
        let left = self.target.height - index * height;
        if left < height { left } else { height }
    }
}

pub(crate) fn transcode(
    bytes: &[u8],
    components: usize,
    input: (usize, usize),
    output: (usize, usize),
    requested_quality: Option<u32>,
    transform: ColorTransform,
) -> Option<Vec<u8>> {
    if bytes.len() < 1024
        || output.0 == 0
        || output.1 == 0
        || output.0 > input.0
        || output.1 > input.1
        || requested_quality.is_some_and(|quality| !(1..=100).contains(&quality))
    {
        return None;
    }
    let decoder = Decoder::new(bytes, transform)?;
    if (decoder.frame.width, decoder.frame.height) != input
        || decoder.frame.planes().count() != components
    {
        return None;
    }
    let estimated_quality = decoder.luma_quant().map(source_quality);
    if input == output
        && requested_quality
            .zip(estimated_quality)
            .is_some_and(|(requested, existing)| requested >= existing)
    {
        return None;
    }
    let quality = requested_quality.unwrap_or_else(|| estimated_quality.unwrap_or(85).min(85));
    let luma = decoder.frame.planes().next()?;
    let factor = if luma.horizontal == 2 || luma.vertical == 2 {
        2
    } else {
        1
    };
    let targets: Vec<Plane> = decoder
        .frame
        .planes()
        .enumerate()
        .map(|(index, _)| {
            let (sampling, divisor) = if index == 0 { (factor, 1) } else { (1, factor) };
            Plane {
                width: output.0.div_ceil(divisor),
                height: output.1.div_ceil(divisor),
                horizontal: sampling,
                vertical: sampling,
            }
        })
        .collect();
    let icc = decoder.icc().to_vec();
    let mut encoder = if requested_quality.is_some() {
        Encoder::new(&targets, &icc, quality, bytes.len())?
    } else {
        Encoder::standard(&targets, &icc, quality, bytes.len())?
    };
    if input == output && luma.horizontal == factor && luma.vertical == factor {
        requantize(decoder, &targets, &mut encoder)?;
        return encoder.finish_optimized(&targets, &icc, quality, bytes.len());
    }
    let mut stripes: Vec<Stripe> = decoder
        .frame
        .planes()
        .zip(&targets)
        .map(|(source, &target)| Stripe::new(source, target))
        .collect();
    let rows = output.1.div_ceil(factor * 8);
    let mut written = 0;
    decoder.decode(|event| {
        match event {
            RowEvent::Block {
                index,
                x,
                y,
                block,
                quant,
            } => {
                stripes[index].block(x, y, block, quant)?;
            }
            RowEvent::End(index) => {
                for stripe in &mut stripes {
                    stripe.end(index);
                }
                while written < rows
                    && stripes.iter().all(|stripe| {
                        stripe.output.rows().len()
                            >= stripe.row_count(written) * stripe.target.width
                    })
                {
                    let mut available = [&[][..]; 3];
                    for (slot, stripe) in available.iter_mut().zip(&stripes) {
                        *slot = stripe.output.rows();
                    }
                    encoder.row(&targets, &available)?;
                    for stripe in &mut stripes {
                        let count = stripe.row_count(written);
                        stripe.output.consume(count);
                    }
                    written += 1;
                }
            }
        }
        Some(())
    })?;
    if written != rows {
        return None;
    }
    if requested_quality.is_some() {
        encoder.finish_optimized(&targets, &icc, quality, bytes.len())
    } else {
        encoder.finish()
    }
}

pub(crate) fn dct_scaled_size(input: (usize, usize), target: (usize, usize)) -> (usize, usize) {
    [1, 2, 4, 6, 8]
        .into_iter()
        .map(|side| ((input.0 * side).div_ceil(8), (input.1 * side).div_ceil(8)))
        .find(|&(width, height)| target.0 <= width && target.1 <= height)
        .filter(|&(width, height)| width * 50 <= target.0 * 51 && height * 50 <= target.1 * 51)
        .unwrap_or(target)
}

fn requantize(decoder: Decoder<'_>, planes: &[Plane], encoder: &mut Encoder) -> Option<()> {
    let columns = encoder.columns();
    let mut sample = RequantizationSample::default();
    let mut blocks: Vec<Vec<Block>> = planes
        .iter()
        .map(|plane| vec![[0; 64]; columns * plane.horizontal * plane.vertical])
        .collect();
    decoder.decode(|event| {
        match event {
            RowEvent::Block {
                index,
                x,
                y,
                block,
                quant,
            } => {
                let stride = columns * planes[index].horizontal;
                let adjusted = encoder.requantize(index, block, quant);
                sample.observe(block, &adjusted);
                blocks[index][y * stride + x] = adjusted;
            }
            RowEvent::End(row) => {
                if row == 3 {
                    if sample.negligible_gain() {
                        return None;
                    }
                    sample.finished = true;
                }
                for col in 0..columns {
                    for (index, plane) in planes.iter().enumerate() {
                        for y in 0..plane.vertical {
                            for x in 0..plane.horizontal {
                                let at = (y * columns + col) * plane.horizontal + x;
                                encoder.write_block(index, &blocks[index][at])?;
                            }
                        }
                    }
                }
            }
        }
        Some(())
    })
}

fn ac_cost(block: &Block) -> usize {
    block[1..]
        .iter()
        .filter(|&&coefficient| coefficient != 0)
        .map(|coefficient| {
            usize::try_from(coefficient.unsigned_abs().ilog2()).unwrap_or_default() + 3
        })
        .sum()
}

fn source_quality(quant: &[u8; 64]) -> u32 {
    let sum: u32 = quant.iter().take(16).copied().map(u32::from).sum();
    let baseline: u32 = LUMA_QUANT.iter().take(16).copied().map(u32::from).sum();
    let scale = (sum * 100 + baseline / 2) / baseline;
    let quality = if scale >= 100 {
        5000 / scale
    } else {
        (200 - scale) / 2
    };
    quality.clamp(1, 100)
}

#[cfg(test)]
mod tests {
    use std::io::{ErrorKind, Write as _};
    use std::process::{Command, Stdio};
    use std::thread;

    use super::*;
    use crate::inspection::Limits;
    use crate::optimize::{OptimizeOptions, optimize};
    use crate::test_pdf::{build, stream_object};

    const WIDTH: usize = 193;
    const HEIGHT: usize = 147;

    #[expect(
        clippy::integer_division,
        clippy::integer_division_remainder_used,
        reason = "fixture patterns are defined with integer coordinates and periods"
    )]
    fn samples(pattern: usize) -> Vec<u8> {
        (0..WIDTH * HEIGHT)
            .map(|index| {
                let (x, y) = (index % WIDTH, index / WIDTH);
                let value = match pattern {
                    0 => (x + y) * 255 / (WIDTH + HEIGHT),
                    1 => (x * x / 270 + y * y / 190 + (x * y) / 430) % 256,
                    _ => {
                        if y % 17 < 7 && x % 13 < 6 || y % 17 == 4 && x % 13 < 11 {
                            17
                        } else {
                            246
                        }
                    }
                };
                u8::try_from(value).unwrap()
            })
            .collect()
    }

    fn encode(source: &[u8], quality: u32) -> Vec<u8> {
        let plane = Plane {
            height: HEIGHT,
            horizontal: 1,
            vertical: 1,
            width: WIDTH,
        };
        let mut encoder = Encoder::new(&[plane], &[], quality, usize::MAX).unwrap();
        for rows in source.chunks(WIDTH * 8) {
            encoder.row(&[plane], &[rows]).unwrap();
        }
        encoder.finish().unwrap()
    }

    fn decode_luma(jpeg: &[u8]) -> Option<Vec<u8>> {
        let decoder = Decoder::new(jpeg, ColorTransform::YCbCr)?;
        let (width, height) = (decoder.frame.width, decoder.frame.height);
        let mut output = vec![0; width * height];
        let mut y0 = 0;
        let rows = decoder.frame.planes().next()?.vertical * 8;
        decoder.decode(|event| {
            match event {
                RowEvent::Block {
                    index: 0,
                    x,
                    y,
                    block,
                    quant,
                } => {
                    let samples = inverse(block, quant)?;
                    let x0 = x * 8;
                    if x0 < width {
                        let copy = (width - x0).min(8);
                        for (row, pixels) in samples.as_chunks::<8>().0.iter().enumerate() {
                            let y1 = y0 + y * 8 + row;
                            if y1 < height {
                                let at = y1 * width + x0;
                                output[at..at + copy].copy_from_slice(&pixels[..copy]);
                            }
                        }
                    }
                }
                RowEvent::End(_) => y0 += rows,
                RowEvent::Block { .. } => (),
            }
            Some(())
        })?;
        Some(output)
    }

    fn psnr(left: &[u8], right: &[u8]) -> f64 {
        assert_eq!(left.len(), right.len());
        let squared: f64 = left
            .iter()
            .zip(right)
            .map(|(&a, &b)| {
                let delta = f64::from(a) - f64::from(b);
                delta * delta
            })
            .sum();
        (65_025.0_f64 * f64::from(u32::try_from(left.len()).unwrap()) / squared).log10() * 10.0_f64
    }

    fn oracle(tool: &str, args: &[&str], bytes: &[u8]) -> Option<Vec<u8>> {
        let mut child = match Command::new(tool)
            .args(args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
        {
            Ok(child) => child,
            Err(error) if error.kind() == ErrorKind::NotFound => return None,
            Err(error) => panic!("{tool}: {error}"),
        };
        let mut stdin = child.stdin.take()?;
        thread::scope(|scope| {
            let input = scope.spawn(move || stdin.write_all(bytes));
            let output = child.wait_with_output().unwrap();
            input.join().unwrap().unwrap();
            assert!(output.status.success(), "{tool}: {:?}", output.status);
            Some(output.stdout)
        })
    }

    #[test]
    fn reduced_idct_agrees_with_djpeg_on_odd_dimensions() {
        let samples = samples(0);
        let mut pgm = format!("P5\n{WIDTH} {HEIGHT}\n255\n").into_bytes();
        pgm.extend_from_slice(&samples);
        let Some(source) = oracle("cjpeg", &["-quality", "100"], &pgm) else {
            return;
        };
        for (scale, side) in [("3/4", 6), ("1/2", 4), ("1/4", 2), ("1/8", 1)] {
            let Some(reference) =
                oracle("djpeg", &["-pnm", "-grayscale", "-scale", scale], &source)
            else {
                return;
            };
            let (width, height) = ((WIDTH * side).div_ceil(8), (HEIGHT * side).div_ceil(8));
            let header = format!("P5\n{width} {height}\n255\n");
            let pixels = reference.strip_prefix(header.as_bytes()).unwrap();
            let candidate = transcode(
                &source,
                1,
                (WIDTH, HEIGHT),
                (width, height),
                Some(95),
                ColorTransform::YCbCr,
            )
            .unwrap();
            let decoded = decode_luma(&candidate).unwrap();
            let score = psnr(&decoded, pixels);
            assert!(score > 43.0_f64, "scale {scale}: {score:.2} dB");
        }
    }

    #[test]
    fn transcode_rejects_upscaling_empty_targets_and_out_of_range_quality() {
        let source = encode(&samples(1), 90);
        let input = (WIDTH, HEIGHT);
        assert!(
            transcode(
                &source,
                1,
                input,
                (WIDTH / 2, HEIGHT / 2),
                Some(75),
                ColorTransform::YCbCr
            )
            .is_some()
        );
        for (output, quality) in [
            ((WIDTH + 1, HEIGHT), Some(75)),
            ((WIDTH, HEIGHT * 4), None),
            ((0, HEIGHT), Some(75)),
            ((WIDTH, 0), None),
            ((WIDTH / 2, HEIGHT / 2), Some(0)),
            ((WIDTH / 2, HEIGHT / 2), Some(101)),
            ((WIDTH / 2, HEIGHT / 2), Some(190)),
        ] {
            assert!(
                transcode(&source, 1, input, output, quality, ColorTransform::YCbCr).is_none(),
                "{output:?} {quality:?}"
            );
        }
    }

    #[test]
    fn targets_close_to_a_reduced_idct_size_snap_to_it() {
        assert_eq!(dct_scaled_size((1656, 2372), (1240, 1777)), (1242, 1779));
        assert_eq!(dct_scaled_size((1654, 2329), (826, 1163)), (827, 1165));
        assert_eq!(dct_scaled_size((1656, 2372), (1654, 2369)), (1656, 2372));
        assert_eq!(dct_scaled_size((1656, 2372), (1100, 1600)), (1100, 1600));
        assert_eq!(dct_scaled_size((1000, 1000), (1, 1)), (1, 1));
    }

    #[test]
    fn optimized_huffman_tables_preserve_every_coefficient() {
        let (width, height) = (WIDTH * 3, HEIGHT * 3);
        let plane = Plane {
            height,
            horizontal: 1,
            vertical: 1,
            width,
        };
        let pixels: Vec<u8> = (0..width * height)
            .map(|index| {
                let (x, y) = (index % width, index / width);
                u8::try_from((x * x / 90 + y * y / 70 + x * y / 130) % 256).unwrap()
            })
            .collect();
        let mut encoder = Encoder::new(&[plane], &[], 100, usize::MAX).unwrap();
        for rows in pixels.chunks(width * 8) {
            encoder.row(&[plane], &[rows]).unwrap();
        }
        let source = encoder.finish().unwrap();
        let size = (width, height);
        let standard = transcode(&source, 1, size, size, None, ColorTransform::YCbCr).unwrap();
        let optimized = transcode(&source, 1, size, size, Some(85), ColorTransform::YCbCr).unwrap();
        assert!(optimized.len() < standard.len());
        let coefficients = |bytes: &[u8]| {
            let mut blocks = Vec::new();
            Decoder::new(bytes, ColorTransform::YCbCr)
                .unwrap()
                .decode(|event| {
                    if let RowEvent::Block { block, .. } = event {
                        blocks.push(*block);
                    }
                    Some(())
                })
                .unwrap();
            blocks
        };
        assert_eq!(coefficients(&standard), coefficients(&optimized));
    }

    #[test]
    fn roundtrip_quality_for_gradients_photographic_texture_and_scan_strokes() {
        for (quality, thresholds) in [
            (100, [49.0_f64, 43.0_f64, 45.0_f64]),
            (85, [45.0_f64, 34.0_f64, 32.0_f64]),
            (75, [43.0_f64, 31.0_f64, 29.0_f64]),
            (60, [39.0_f64, 28.0_f64, 25.0_f64]),
        ] {
            for (pattern, threshold) in thresholds.into_iter().enumerate() {
                let input = samples(pattern);
                let jpeg = encode(&input, quality);
                let score = psnr(&input, &decode_luma(&jpeg).unwrap());
                assert!(
                    score >= threshold,
                    "quality {quality}, pattern {pattern}: {score:.2} dB"
                );
            }
        }
    }

    #[test]
    fn independent_decoders_agree_on_baseline_progressive_and_restart_scans() {
        let input = samples(1);
        let mut pgm = format!("P5\n{WIDTH} {HEIGHT}\n255\n").into_bytes();
        let header_len = pgm.len();
        pgm.extend_from_slice(&input);
        for options in [
            ["-quality", "93", "-baseline", "-optimize"],
            ["-quality", "93", "-progressive", "-optimize"],
            ["-quality", "93", "-restart", "2B"],
        ] {
            let Some(source) = oracle("cjpeg", &options, &pgm) else {
                return;
            };
            let Some(reference) = oracle("djpeg", &["-pnm", "-grayscale"], &source) else {
                return;
            };
            let decoded = decode_luma(&source).unwrap();
            assert!(psnr(&decoded, &reference[header_len..]) > 47.0_f64);
            let small = transcode(
                &source,
                1,
                (WIDTH, HEIGHT),
                (79, 61),
                Some(75),
                ColorTransform::YCbCr,
            )
            .unwrap();
            let native = decode_luma(&small).unwrap();
            let jpeg = oracle("djpeg", &["-pnm", "-grayscale"], &small).unwrap();
            assert_eq!(native.len(), 79 * 61);
            assert!(psnr(&native, &jpeg[b"P5\n79 61\n255\n".len()..]) > 47.0_f64);
            assert_eq!(decode_luma(&source[..source.len() - 2]), None);
        }
    }

    fn jpeg_pdf(image: &[u8], extras: &str, mask: Option<&str>) -> Vec<u8> {
        let content = "q 40 0 0 30 0 0 cm /Scan Do Q";
        let mut objects = vec![
            (1, "<< /Type /Catalog /Pages 2 0 R >>".to_owned()),
            (2, "<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_owned()),
            (3, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 40 30] /Contents 4 0 R /Resources << /XObject << /Scan 5 0 R /Masked 6 0 R >> >> >>".to_owned()),
            (4, stream_object("", content)),
            (5, stream_object(
                &format!("/Type /XObject /Subtype /Image /Width {WIDTH} /Height {HEIGHT} /BitsPerComponent 8 /ColorSpace /DeviceGray /Filter /DCTDecode {extras}"),
                &"X".repeat(image.len()),
            )),
        ];
        if let Some(mask_key) = mask {
            objects.push((6, stream_object(
                &format!("/Type /XObject /Subtype /Image /Width {WIDTH} /Height {HEIGHT} /BitsPerComponent 8 /ColorSpace /DeviceGray /{mask_key} 5 0 R"),
                "bad",
            )));
        }
        let mut pdf = build(&objects);
        let offset = pdf
            .windows(12)
            .position(|window| window == b"stream\nXXXXX")
            .unwrap()
            + 7;
        pdf[offset..offset + image.len()].copy_from_slice(image);
        pdf
    }

    #[test]
    fn color_preserves_chroma_geometry_and_icc_markers() {
        let input = samples(2);
        let mut ppm = format!("P6\n{WIDTH} {HEIGHT}\n255\n").into_bytes();
        for value in input {
            ppm.extend_from_slice(&[value, value.saturating_add(12), value.saturating_sub(9)]);
        }
        for (sampling, factor) in [("1x1,1x1,1x1", 1), ("2x2,1x1,1x1", 2)] {
            let Some(encoded) = oracle(
                "cjpeg",
                &["-quality", "92", "-progressive", "-sample", sampling],
                &ppm,
            ) else {
                return;
            };
            let marker = b"\xff\xe2\x00\x14ICC_PROFILE\0\x01\x01data";
            let mut source = encoded[..2].to_vec();
            source.extend_from_slice(marker);
            source.extend_from_slice(&encoded[2..]);
            let output = transcode(
                &source,
                3,
                (WIDTH, HEIGHT),
                (95, 71),
                None,
                ColorTransform::YCbCr,
            )
            .unwrap();
            let decoder = Decoder::new(&output, ColorTransform::YCbCr).unwrap();
            let planes: Vec<Plane> = decoder.frame.planes().collect();
            assert_eq!(planes[0].horizontal, factor);
            assert_eq!(planes[1].width, 95_usize.div_ceil(factor));
            assert_eq!(planes[1].height, 71_usize.div_ceil(factor));
            assert_eq!(decoder.icc(), &[&marker[4..]]);
            assert_eq!(decode_luma(&output).unwrap().len(), 95 * 71);
        }
    }

    #[test]
    fn pdf_replaces_only_smaller_opt_in_candidates_and_keeps_masks() {
        let source = encode(&samples(2), 100);
        let pdf = jpeg_pdf(&source, "/Decode [1 0]", None);
        let lossless = optimize(&pdf, OptimizeOptions::default(), &Limits::default()).unwrap();
        assert!(
            lossless
                .bytes
                .windows(source.len())
                .any(|part| part == source)
        );
        let options = OptimizeOptions {
            jpeg_quality: Some(75),
            max_image_dpi: Some(150),
            ..OptimizeOptions::default()
        };
        let output = optimize(&pdf, options, &Limits::default()).unwrap();
        assert_eq!(output.stats.images_downsampled, 1);
        assert!(output.stats.image_bytes_after < output.stats.image_bytes_before);
        assert!(
            !output
                .bytes
                .windows(source.len())
                .any(|part| part == source)
        );
        for (extras, mask) in [
            ("/Mask [0 20]", None),
            ("/Matte [0]", None),
            ("", Some("Mask")),
            ("", Some("SMask")),
        ] {
            let input = jpeg_pdf(&source, extras, mask);
            let protected = optimize(&input, options, &Limits::default()).unwrap();
            assert!(
                protected
                    .bytes
                    .windows(source.len())
                    .any(|part| part == source)
            );
        }
        assert!(
            transcode(
                &encode(&samples(0), 20),
                1,
                (WIDTH, HEIGHT),
                (WIDTH, HEIGHT),
                Some(100),
                ColorTransform::YCbCr
            )
            .is_none()
        );
    }
}
