#![expect(
    clippy::arithmetic_side_effects,
    clippy::indexing_slicing,
    clippy::integer_division,
    clippy::integer_division_remainder_used,
    reason = "LUT indices are 8-bit samples or clamped 16-bit linear values and offsets are bounds-checked with get"
)]

use crate::photo::{Layout, Raster};
use crate::photo_adjust::{pow, srgb_decode};

const HEADER: usize = 128;
const LINEAR_MAX: f64 = 65_535.0_f64;
const MATRIX_BITS: u32 = 14;
const MAX_COEFFICIENT: f64 = 16.0_f64;
const SRGB_COLORANTS: [[f64; 3]; 3] = [
    [0.436_074_7_f64, 0.385_064_9_f64, 0.143_080_4_f64],
    [0.222_504_5_f64, 0.716_878_6_f64, 0.060_616_9_f64],
    [0.013_932_2_f64, 0.097_104_5_f64, 0.714_173_3_f64],
];
const SRGB_TOLERANCE: f64 = 0.002_f64;

#[derive(Debug)]
enum Profile {
    Gray(Box<[u16; 256]>),
    Rgb {
        curves: Box<[[u16; 256]; 3]>,
        matrix: Box<[[f64; 3]; 3]>,
    },
}

fn be_u16(data: &[u8], offset: usize) -> Option<u16> {
    Some(u16::from_be_bytes(
        data.get(offset..offset.checked_add(2)?)?.try_into().ok()?,
    ))
}

fn be_u32(data: &[u8], offset: usize) -> Option<u32> {
    Some(u32::from_be_bytes(
        data.get(offset..offset.checked_add(4)?)?.try_into().ok()?,
    ))
}

fn curve(data: &[u8]) -> Option<[u16; 256]> {
    let kind = data.get(..4)?;
    let mut table = [0_u16; 256];
    if kind == b"curv" {
        let count = usize::try_from(be_u32(data, 8)?).ok()?;
        let entries = data.get(12..12_usize.checked_add(count.checked_mul(2)?)?)?;
        for (input, slot) in (0_u32..).zip(table.iter_mut()) {
            let x = f64::from(input) / 255.0_f64;
            let y = match count {
                0 => x,
                1 => pow(x, f64::from(be_u16(entries, 0)?) / 256.0_f64),
                _ => sampled(entries, count, x)?,
            };
            *slot = linear(y)?;
        }
        return Some(table);
    }
    if kind != b"para" {
        return None;
    }
    let function = be_u16(data, 8)?;
    let count = match function {
        0 => 1,
        1 => 3,
        2 => 4,
        3 => 5,
        4 => 7,
        _ => return None,
    };
    let mut params = [0.0_f64; 7];
    for (index, param) in params.iter_mut().enumerate().take(count) {
        *param = s15_fixed16(data, 12 + 4 * index)?;
    }
    let [gamma, a, b, c, d, e, f] = params;
    for (input, slot) in (0_u32..).zip(table.iter_mut()) {
        let x = f64::from(input) / 255.0_f64;
        let shifted = a * x + b;
        let raised = if shifted > 0.0_f64 {
            pow(shifted, gamma)
        } else {
            0.0_f64
        };
        let value = match function {
            0 => pow(x, gamma),
            1 => raised,
            2 => raised + c,
            3 if x >= d => raised,
            3 => c * x,
            _ if x >= d => raised + e,
            _ => c * x + f,
        };
        *slot = linear(value)?;
    }
    Some(table)
}

fn encode_table() -> Vec<u8> {
    let thresholds: Vec<f64> = (1_u32..256)
        .map(|level| srgb_decode((f64::from(level) - 0.5_f64) / 255.0_f64) * LINEAR_MAX)
        .collect();
    let mut table = vec![0_u8; 0x1_0000];
    let mut level = 0_usize;
    for (value, slot) in (0_u32..).zip(table.iter_mut()) {
        while thresholds
            .get(level)
            .is_some_and(|&threshold| f64::from(value) >= threshold)
        {
            level += 1;
        }
        *slot = u8::try_from(level).unwrap_or(u8::MAX);
    }
    table
}

fn cross(left: [f64; 3], right: [f64; 3]) -> [f64; 3] {
    [
        left[1] * right[2] - left[2] * right[1],
        left[2] * right[0] - left[0] * right[2],
        left[0] * right[1] - left[1] * right[0],
    ]
}

fn invert(matrix: &[[f64; 3]; 3]) -> Option<[[f64; 3]; 3]> {
    let [top, middle, bottom] = *matrix;
    let columns = [
        cross(middle, bottom),
        cross(bottom, top),
        cross(top, middle),
    ];
    let det = top[0] * columns[0][0] + top[1] * columns[0][1] + top[2] * columns[0][2];
    if !det.is_normal() {
        return None;
    }
    Some([0, 1, 2].map(|row| columns.map(|column| column[row] / det)))
}

#[expect(
    clippy::as_conversions,
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss,
    reason = "the value is clamped to the 16-bit range before the saturating cast"
)]
fn linear(value: f64) -> Option<u16> {
    if !value.is_finite() {
        return None;
    }
    Some((value.clamp(0.0_f64, 1.0_f64) * LINEAR_MAX + 0.5_f64) as u16)
}

fn multiply(left: &[[f64; 3]; 3], right: &[[f64; 3]; 3]) -> [[f64; 3]; 3] {
    let mut product = [[0.0_f64; 3]; 3];
    for (row, out) in left.iter().zip(product.iter_mut()) {
        for (column, slot) in out.iter_mut().enumerate() {
            *slot =
                row[0] * right[0][column] + row[1] * right[1][column] + row[2] * right[2][column];
        }
    }
    product
}

fn parse(profile: &[u8]) -> Option<Profile> {
    let header = profile.get(..HEADER)?;
    if header.get(36..40)? != b"acsp" || header.get(20..24)? != b"XYZ " {
        return None;
    }
    let declared = usize::try_from(be_u32(header, 0)?).ok()?;
    let data = profile.get(..declared.min(profile.len()))?;
    let count = usize::try_from(be_u32(data, HEADER)?)
        .ok()?
        .min(data.len().saturating_sub(HEADER + 4) / 12);
    let tag = |signature: &[u8; 4]| -> Option<&[u8]> {
        (0..count).find_map(|index| {
            let entry = HEADER + 4 + index.checked_mul(12)?;
            if data.get(entry..entry.checked_add(4)?)? != signature {
                return None;
            }
            let offset = usize::try_from(be_u32(data, entry + 4)?).ok()?;
            let size = usize::try_from(be_u32(data, entry + 8)?).ok()?;
            data.get(offset..offset.checked_add(size)?)
        })
    };
    match header.get(16..20)? {
        b"GRAY" => Some(Profile::Gray(Box::new(curve(tag(b"kTRC")?)?))),
        b"RGB " => {
            let columns = [
                xyz(tag(b"rXYZ")?)?,
                xyz(tag(b"gXYZ")?)?,
                xyz(tag(b"bXYZ")?)?,
            ];
            let colorants = [0, 1, 2].map(|row| columns.map(|column| column[row]));
            let matrix = multiply(&invert(&SRGB_COLORANTS)?, &colorants);
            if matrix
                .iter()
                .flatten()
                .any(|value| !value.is_finite() || value.abs() > MAX_COEFFICIENT)
            {
                return None;
            }
            Some(Profile::Rgb {
                curves: Box::new([
                    curve(tag(b"rTRC")?)?,
                    curve(tag(b"gTRC")?)?,
                    curve(tag(b"bTRC")?)?,
                ]),
                matrix: Box::new(matrix),
            })
        }
        _ => None,
    }
}

fn s15_fixed16(data: &[u8], offset: usize) -> Option<f64> {
    let raw = i32::from_be_bytes(data.get(offset..offset.checked_add(4)?)?.try_into().ok()?);
    Some(f64::from(raw) / 65_536.0_f64)
}

fn sampled(entries: &[u8], count: usize, x: f64) -> Option<f64> {
    let last = f64::from(u32::try_from(count - 1).ok()?);
    let position = x * last;
    let index = position.floor();
    let fraction = position - index;
    let lower = usize::try_from(u32::try_from(fixed_floor(index)).ok()?).ok()?;
    let upper = (lower + 1).min(count - 1);
    let low = f64::from(be_u16(entries, lower * 2)?);
    let high = f64::from(be_u16(entries, upper * 2)?);
    Some((low + (high - low) * fraction) / LINEAR_MAX)
}

#[expect(
    clippy::as_conversions,
    clippy::cast_possible_truncation,
    reason = "the operand is an already floored, non-negative table position below 2^32"
)]
const fn fixed_floor(value: f64) -> i64 {
    value as i64
}

#[expect(
    clippy::as_conversions,
    clippy::cast_possible_truncation,
    reason = "matrix coefficients are bounded by MAX_COEFFICIENT before the saturating cast"
)]
fn coefficient(value: f64) -> i64 {
    (value * f64::from(1_u32 << MATRIX_BITS) + 0.5_f64).floor() as i64
}

pub(crate) fn to_srgb(raster: &mut Raster, profile: &[u8]) {
    if profile.is_empty() {
        return;
    }
    let Some(parsed) = parse(profile) else {
        return;
    };
    let channels = raster.layout.channels();
    let encode = encode_table();
    match (parsed, raster.layout) {
        (Profile::Gray(curve), Layout::Gray | Layout::GrayAlpha) => {
            let table: Vec<u8> = curve
                .iter()
                .map(|&value| encode[usize::from(value)])
                .collect();
            if table
                .iter()
                .zip(0_u8..=255)
                .all(|(&out, input)| out == input)
            {
                return;
            }
            for pixel in raster.samples.chunks_exact_mut(channels) {
                pixel[0] = table[usize::from(pixel[0])];
            }
        }
        (Profile::Rgb { curves, matrix }, Layout::Rgb | Layout::Rgba) => {
            let near_identity = matrix.iter().enumerate().all(|(row, values)| {
                values.iter().enumerate().all(|(column, &value)| {
                    let expected = if row == column { 1.0_f64 } else { 0.0_f64 };
                    (value - expected).abs() <= SRGB_TOLERANCE
                })
            });
            let srgb_curves = curves.iter().all(|channel| {
                channel
                    .iter()
                    .zip(0_u8..=255)
                    .all(|(&value, input)| encode[usize::from(value)].abs_diff(input) <= 1)
            });
            if near_identity && srgb_curves {
                return;
            }
            let fixed = matrix.map(|row| row.map(coefficient));
            let half = 1_i64 << (MATRIX_BITS - 1);
            for pixel in raster.samples.chunks_exact_mut(channels) {
                let Some(rgb) = pixel.first_chunk_mut::<3>() else {
                    continue;
                };
                let input = [
                    i64::from(curves[0][usize::from(rgb[0])]),
                    i64::from(curves[1][usize::from(rgb[1])]),
                    i64::from(curves[2][usize::from(rgb[2])]),
                ];
                *rgb = fixed.map(|row| {
                    let value = (row[0] * input[0] + row[1] * input[1] + row[2] * input[2] + half)
                        >> MATRIX_BITS;
                    encode[usize::try_from(value.clamp(0, 0xFFFF)).unwrap_or(0)]
                });
            }
        }
        (
            Profile::Gray(_) | Profile::Rgb { .. },
            Layout::Gray | Layout::GrayAlpha | Layout::Rgb | Layout::Rgba,
        ) => {}
    }
}

fn xyz(data: &[u8]) -> Option<[f64; 3]> {
    if data.get(..4)? != b"XYZ " {
        return None;
    }
    Some([
        s15_fixed16(data, 8)?,
        s15_fixed16(data, 12)?,
        s15_fixed16(data, 16)?,
    ])
}

#[cfg(test)]
mod tests {
    #![allow(
        clippy::arithmetic_side_effects,
        clippy::integer_division,
        clippy::integer_division_remainder_used,
        clippy::modulo_arithmetic,
        clippy::missing_asserts_for_indexing,
        clippy::chunks_exact_to_as_chunks,
        clippy::cast_precision_loss,
        clippy::std_instead_of_alloc,
        clippy::shadow_unrelated,
        clippy::fn_params_excessive_bools,
        clippy::range_plus_one,
        clippy::map_with_unused_argument_over_ranges,
        clippy::trivially_copy_pass_by_ref,
        clippy::similar_names,
        clippy::default_numeric_fallback,
        clippy::float_arithmetic,
        clippy::as_conversions,
        clippy::cast_possible_truncation,
        clippy::cast_sign_loss,
        reason = "the float reference implementation stays next to the assertion it checks"
    )]

    use std::io::{ErrorKind, Write as _};
    use std::path::PathBuf;
    use std::process::{Command, Stdio};
    use std::thread;
    use std::{env, fs, process};

    use super::*;

    const BLENDER_ICC: &str = "/usr/share/blender/5.3/datafiles/colormanagement/icc";
    const D50: [f64; 3] = [0.9642, 1.0, 0.8249];
    const P3: [[f64; 2]; 3] = [[0.680, 0.320], [0.265, 0.690], [0.150, 0.060]];
    const REC709: [[f64; 2]; 3] = [[0.640, 0.330], [0.300, 0.600], [0.150, 0.060]];
    const SRGB_PARAMS: [f64; 5] = [2.4, 1.0 / 1.055, 0.055 / 1.055, 1.0 / 12.92, 0.04045];
    const WHITE_D65: [f64; 2] = [0.3127, 0.3290];

    fn adapt_to_d50(matrix: &[[f64; 3]; 3]) -> [[f64; 3]; 3] {
        let bradford = [
            [0.8951, 0.2664, -0.1614],
            [-0.7502, 1.7135, 0.0367],
            [0.0389, -0.0685, 1.0296],
        ];
        let white = apply_matrix(matrix, [1.0, 1.0, 1.0]);
        let source = apply_matrix(&bradford, white);
        let target = apply_matrix(&bradford, D50);
        let gains = [0, 1, 2].map(|row| {
            [0, 1, 2].map(|column| {
                if row == column {
                    target[row] / source[row]
                } else {
                    0.0
                }
            })
        });
        let adaptation = multiply(&invert(&bradford).unwrap(), &multiply(&gains, &bradford));
        multiply(&adaptation, matrix)
    }

    fn apply_matrix(matrix: &[[f64; 3]; 3], vector: [f64; 3]) -> [f64; 3] {
        matrix.map(|row| row[0] * vector[0] + row[1] * vector[1] + row[2] * vector[2])
    }

    fn checked_samples() -> Vec<u8> {
        let mut samples = Vec::new();
        for red in (0..=255).step_by(15) {
            for green in (0..=255).step_by(15) {
                for blue in (0..=255).step_by(15) {
                    samples.extend_from_slice(&[red, green, blue]);
                }
            }
        }
        samples.extend_from_slice(&[255, 0, 0, 0, 255, 0, 0, 0, 255, 1, 2, 3, 254, 253, 252]);
        samples
    }

    fn convert(profile: &[u8], samples: &[u8]) -> Raster {
        let mut raster = Raster {
            height: 1,
            layout: Layout::Rgb,
            samples: samples.to_vec(),
            width: u32::try_from(samples.len() / 3).unwrap(),
        };
        to_srgb(&mut raster, profile);
        raster
    }

    fn curv_gamma(gamma: u16) -> Vec<u8> {
        let mut tag = b"curv\0\0\0\0\0\0\0\x01".to_vec();
        tag.extend_from_slice(&gamma.to_be_bytes());
        tag
    }

    fn curv_table(entries: &[u16]) -> Vec<u8> {
        let mut tag = b"curv\0\0\0\0".to_vec();
        tag.extend_from_slice(&u32::try_from(entries.len()).unwrap().to_be_bytes());
        for entry in entries {
            tag.extend_from_slice(&entry.to_be_bytes());
        }
        tag
    }

    fn decode(value: f64) -> f64 {
        if value <= 0.04045 {
            value / 12.92
        } else {
            ((value + 0.055) / 1.055).powf(2.4)
        }
    }

    fn encode(value: f64) -> f64 {
        if value <= 0.003_130_8 {
            value * 12.92
        } else {
            1.055 * value.powf(1.0 / 2.4) - 0.055
        }
    }

    fn max_error(left: &[u8], right: &[u8]) -> u8 {
        assert_eq!(left.len(), right.len());
        left.iter()
            .zip(right)
            .map(|(&a, &b)| a.abs_diff(b))
            .max()
            .unwrap_or(0)
    }

    fn npm(primaries: [[f64; 2]; 3], white: [f64; 2]) -> [[f64; 3]; 3] {
        let columns = primaries.map(|[x, y]| [x / y, 1.0, (1.0 - x - y) / y]);
        let base = [0, 1, 2].map(|row| columns.map(|column| column[row]));
        let white_xyz = [
            white[0] / white[1],
            1.0,
            (1.0 - white[0] - white[1]) / white[1],
        ];
        let scale = apply_matrix(&invert(&base).unwrap(), white_xyz);
        base.map(|row| [row[0] * scale[0], row[1] * scale[1], row[2] * scale[2]])
    }

    fn oracle(args: &[String], bytes: &[u8]) -> Option<Vec<u8>> {
        let mut child = match Command::new("magick")
            .args(args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
        {
            Ok(child) => child,
            Err(error) if error.kind() == ErrorKind::NotFound => return None,
            Err(error) => panic!("magick: {error}"),
        };
        let mut stdin = child.stdin.take()?;
        thread::scope(|scope| {
            let input = scope.spawn(move || stdin.write_all(bytes));
            let output = child.wait_with_output().unwrap();
            input.join().unwrap().unwrap();
            assert!(output.status.success(), "magick: {:?}", output.status);
            Some(output.stdout)
        })
    }

    fn para(function: u16, params: &[f64]) -> Vec<u8> {
        let mut tag = b"para\0\0\0\0".to_vec();
        tag.extend_from_slice(&function.to_be_bytes());
        tag.extend_from_slice(&[0, 0]);
        for &param in params {
            tag.extend_from_slice(&s15(param));
        }
        tag
    }

    fn profile(space: &[u8; 4], tags: &[(&[u8; 4], Vec<u8>)]) -> Vec<u8> {
        let mut header = vec![0_u8; HEADER];
        header[8..12].copy_from_slice(&[4, 0x30, 0, 0]);
        header[12..16].copy_from_slice(b"mntr");
        header[16..20].copy_from_slice(space);
        header[20..24].copy_from_slice(b"XYZ ");
        header[36..40].copy_from_slice(b"acsp");
        let table = 4 + 12 * tags.len();
        let mut data = Vec::new();
        let mut entries = u32::try_from(tags.len()).unwrap().to_be_bytes().to_vec();
        for (signature, body) in tags {
            let offset = HEADER + table + data.len();
            entries.extend_from_slice(*signature);
            entries.extend_from_slice(&u32::try_from(offset).unwrap().to_be_bytes());
            entries.extend_from_slice(&u32::try_from(body.len()).unwrap().to_be_bytes());
            data.extend_from_slice(body);
            while data.len() % 4 != 0 {
                data.push(0);
            }
        }
        let mut bytes = header;
        bytes.extend_from_slice(&entries);
        bytes.extend_from_slice(&data);
        let size = u32::try_from(bytes.len()).unwrap().to_be_bytes();
        bytes[..4].copy_from_slice(&size);
        bytes
    }

    fn reference(primaries: [[f64; 2]; 3], samples: &[u8]) -> Vec<u8> {
        let to_xyz = npm(primaries, WHITE_D65);
        let to_srgb_linear = invert(&npm(REC709, WHITE_D65)).unwrap();
        samples
            .chunks_exact(3)
            .flat_map(|pixel| {
                let linear = [0, 1, 2].map(|index| decode(f64::from(pixel[index]) / 255.0));
                let srgb = apply_matrix(&to_srgb_linear, apply_matrix(&to_xyz, linear));
                srgb.map(|value| (encode(value.clamp(0.0, 1.0)) * 255.0 + 0.5) as u8)
            })
            .collect()
    }

    fn rgb_profile(primaries: [[f64; 2]; 3], curve: &[u8]) -> Vec<u8> {
        let colorants = adapt_to_d50(&npm(primaries, WHITE_D65));
        let column = |index: usize| xyz_tag([0, 1, 2].map(|row| colorants[row][index]));
        profile(
            b"RGB ",
            &[
                (b"rXYZ", column(0)),
                (b"gXYZ", column(1)),
                (b"bXYZ", column(2)),
                (b"rTRC", curve.to_vec()),
                (b"gTRC", curve.to_vec()),
                (b"bTRC", curve.to_vec()),
            ],
        )
    }

    fn s15(value: f64) -> [u8; 4] {
        ((value * 65_536.0).round() as i32).to_be_bytes()
    }

    fn scratch(name: &str) -> PathBuf {
        let directory = env::temp_dir().join(format!("sk-photo-icc-{}", process::id()));
        fs::create_dir_all(&directory).unwrap();
        directory.join(name)
    }

    fn xyz_tag(values: [f64; 3]) -> Vec<u8> {
        let mut tag = b"XYZ \0\0\0\0".to_vec();
        for value in values {
            tag.extend_from_slice(&s15(value));
        }
        tag
    }

    #[test]
    #[expect(clippy::print_stderr, reason = "reports the measured conversion error")]
    fn display_p3_converts_within_two_levels_of_a_float_reference() {
        let samples = checked_samples();
        let expected = reference(P3, &samples);
        let built = convert(&rgb_profile(P3, &para(3, &SRGB_PARAMS)), &samples);
        let built_error = max_error(&built.samples, &expected);
        let table: Vec<u16> = (0..1024)
            .map(|index| (decode(f64::from(index) / 1023.0) * 65_535.0).round() as u16)
            .collect();
        let sampled = convert(&rgb_profile(P3, &curv_table(&table)), &samples);
        let sampled_error = max_error(&sampled.samples, &expected);
        eprintln!("P3 para max error {built_error}, sampled curv max error {sampled_error}");
        assert!(built_error <= 2, "{built_error}");
        assert!(sampled_error <= 2, "{sampled_error}");
        assert_ne!(built.samples, samples);
        if let Ok(blender) = fs::read(format!("{BLENDER_ICC}/srgb_p3d65_display.icc")) {
            let converted = convert(&blender, &samples);
            let error = max_error(&converted.samples, &expected);
            eprintln!("Blender srgb_p3d65_display.icc max error {error}");
            assert!(error <= 2, "{error}");
        }
    }

    #[test]
    #[expect(clippy::print_stderr, reason = "reports the measured difference")]
    fn display_p3_agrees_with_magick() {
        let Ok(srgb) = fs::read(format!("{BLENDER_ICC}/srgb_rec709_display.icc")) else {
            return;
        };
        let samples = checked_samples();
        let p3 = rgb_profile(P3, &para(3, &SRGB_PARAMS));
        let p3_path = scratch("p3.icc");
        let srgb_path = scratch("srgb.icc");
        fs::write(&p3_path, &p3).unwrap();
        fs::write(&srgb_path, &srgb).unwrap();
        let width = samples.len() / 3;
        let mut ppm = format!("P6\n{width} 1\n255\n").into_bytes();
        ppm.extend_from_slice(&samples);
        let args = [
            "ppm:-".to_owned(),
            "-profile".to_owned(),
            p3_path.display().to_string(),
            "-profile".to_owned(),
            srgb_path.display().to_string(),
            "ppm:-".to_owned(),
        ];
        let Some(output) = oracle(&args, &ppm) else {
            return;
        };
        let header = format!("P6\n{width} 1\n255\n");
        let pixels = output.strip_prefix(header.as_bytes()).unwrap();
        let converted = convert(&p3, &samples);
        let error = max_error(&converted.samples, pixels);
        eprintln!("P3 vs magick max difference {error}");
        assert!(error <= 2, "{error}");
        fs::remove_dir_all(p3_path.parent().unwrap()).unwrap();
    }

    #[test]
    fn srgb_profiles_leave_pixels_untouched() {
        let samples = checked_samples();
        let built = rgb_profile(REC709, &para(3, &SRGB_PARAMS));
        assert_eq!(convert(&built, &samples).samples, samples);
        if let Ok(blender) = fs::read(format!("{BLENDER_ICC}/srgb_rec709_display.icc")) {
            assert_eq!(convert(&blender, &samples).samples, samples);
        }
    }

    #[test]
    fn parametric_functions_agree_with_the_gamma_curve() {
        let samples = checked_samples();
        let gamma = 2.25;
        let reference = convert(&rgb_profile(P3, &curv_gamma(576)), &samples).samples;
        let curves = [
            para(0, &[gamma]),
            para(1, &[gamma, 1.0, 0.0]),
            para(2, &[gamma, 1.0, 0.0, 0.0]),
            para(3, &[gamma, 1.0, 0.0, 0.0, 0.0]),
            para(4, &[gamma, 1.0, 0.0, 0.0, 0.0, 0.0, 0.0]),
        ];
        for curve in curves {
            let converted = convert(&rgb_profile(P3, &curve), &samples).samples;
            assert!(max_error(&converted, &reference) <= 1);
        }
        let identity = convert(&rgb_profile(P3, b"curv\0\0\0\0\0\0\0\0"), &samples).samples;
        let linear = convert(&rgb_profile(P3, &para(0, &[1.0])), &samples).samples;
        assert_eq!(identity, linear);
        assert_ne!(identity, reference);
    }

    #[test]
    fn gray_profiles_map_through_the_gray_curve() {
        let ramp: Vec<u8> = (0..=255).collect();
        let mut gray = Raster {
            height: 1,
            layout: Layout::GrayAlpha,
            samples: ramp
                .iter()
                .flat_map(|&value| [value, 255 - value])
                .collect(),
            width: 256,
        };
        to_srgb(&mut gray, &profile(b"GRAY", &[(b"kTRC", curv_gamma(256))]));
        for (index, pixel) in gray.samples.chunks_exact(2).enumerate() {
            let expected = (encode(index as f64 / 255.0) * 255.0 + 0.5) as u8;
            assert!(pixel[0].abs_diff(expected) <= 1, "{index}");
            assert_eq!(pixel[1], 255 - ramp[index]);
        }
        let mut untouched = Raster {
            height: 1,
            layout: Layout::Gray,
            samples: ramp.clone(),
            width: 256,
        };
        to_srgb(
            &mut untouched,
            &profile(b"GRAY", &[(b"kTRC", para(3, &SRGB_PARAMS))]),
        );
        assert_eq!(untouched.samples, ramp);
        let mut rgb_with_gray = Raster {
            height: 1,
            layout: Layout::Rgb,
            samples: vec![10, 20, 30],
            width: 1,
        };
        to_srgb(
            &mut rgb_with_gray,
            &profile(b"GRAY", &[(b"kTRC", curv_gamma(256))]),
        );
        assert_eq!(rgb_with_gray.samples, [10, 20, 30]);
    }

    #[test]
    fn alpha_and_unsupported_profiles_stay_untouched() {
        let mut rgba = Raster {
            height: 1,
            layout: Layout::Rgba,
            samples: vec![200, 30, 40, 7, 10, 250, 90, 129],
            width: 2,
        };
        to_srgb(&mut rgba, &rgb_profile(P3, &para(3, &SRGB_PARAMS)));
        assert_eq!([rgba.samples[3], rgba.samples[7]], [7, 129]);
        assert_ne!(rgba.samples[..3], [200, 30, 40]);
        let samples = checked_samples();
        let mut cmyk = rgb_profile(P3, &para(3, &SRGB_PARAMS));
        cmyk[16..20].copy_from_slice(b"CMYK");
        let mut lab = rgb_profile(P3, &para(3, &SRGB_PARAMS));
        lab[20..24].copy_from_slice(b"Lab ");
        let lut_only = profile(b"RGB ", &[(b"A2B0", b"mft2\0\0\0\0".to_vec())]);
        for unsupported in [Vec::new(), cmyk, lab, lut_only, vec![0; 200]] {
            assert_eq!(convert(&unsupported, &samples).samples, samples);
        }
    }

    #[test]
    fn hostile_profiles_never_panic() {
        let mut state = 0x2545_F491_4F6C_DD1D_u64;
        let mut next = || {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            state
        };
        let valid = rgb_profile(P3, &para(3, &SRGB_PARAMS));
        let samples = [0, 64, 128, 255, 1, 2];
        for round in 0..3_000 {
            let mut bytes = valid.clone();
            for _ in 0..next() % 6 + 1 {
                let position =
                    usize::try_from(next() % u64::try_from(bytes.len()).unwrap()).unwrap();
                bytes[position] ^= 1 << (next() % 8);
            }
            let end = if round % 3 == 0 {
                usize::try_from(next() % u64::try_from(bytes.len() + 1).unwrap()).unwrap()
            } else {
                bytes.len()
            };
            let converted = convert(&bytes[..end], &samples);
            assert_eq!(converted.samples.len(), samples.len());
            let random: Vec<u8> = (0..next() % 512).map(|_| next().to_le_bytes()[0]).collect();
            let _random = convert(&random, &samples);
        }
    }
}
