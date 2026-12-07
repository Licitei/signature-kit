use crate::photo::{Orientation, Raster};

const ORIENTATION_TAG: u16 = 0x0112;
const SHORT_TYPE: u16 = 3;

#[derive(Clone, Copy, Debug)]
struct Tiff<'data> {
    big_endian: bool,
    bytes: &'data [u8],
}

impl Tiff<'_> {
    fn u16_at(self, offset: usize) -> Option<u16> {
        let bytes: [u8; 2] = self
            .bytes
            .get(offset..offset.checked_add(2)?)?
            .try_into()
            .ok()?;
        Some(if self.big_endian {
            u16::from_be_bytes(bytes)
        } else {
            u16::from_le_bytes(bytes)
        })
    }

    fn u32_at(self, offset: usize) -> Option<u32> {
        let bytes: [u8; 4] = self
            .bytes
            .get(offset..offset.checked_add(4)?)?
            .try_into()
            .ok()?;
        Some(if self.big_endian {
            u32::from_be_bytes(bytes)
        } else {
            u32::from_le_bytes(bytes)
        })
    }
}

#[cfg_attr(
    not(test),
    expect(
        dead_code,
        reason = "the photo pipeline orients rasters once the decoders land"
    )
)]
fn destination(
    orientation: Orientation,
    [x, y]: [usize; 2],
    [width, height]: [usize; 2],
) -> Option<[usize; 2]> {
    let right = width.checked_sub(1)?.checked_sub(x)?;
    let bottom = height.checked_sub(1)?.checked_sub(y)?;
    Some(match orientation {
        Orientation::Normal => [x, y],
        Orientation::FlipHorizontal => [right, y],
        Orientation::Rotate180 => [right, bottom],
        Orientation::FlipVertical => [x, bottom],
        Orientation::Transpose => [y, x],
        Orientation::Rotate90 => [bottom, x],
        Orientation::Transverse => [bottom, right],
        Orientation::Rotate270 => [y, right],
    })
}

#[cfg_attr(
    not(test),
    expect(
        dead_code,
        reason = "the photo pipeline orients rasters once the decoders land"
    )
)]
pub(crate) fn orient(raster: Raster, orientation: Orientation) -> Raster {
    if orientation == Orientation::Normal {
        return raster;
    }
    let channels = raster.layout.channels();
    let (Ok(width), Ok(height)) = (
        usize::try_from(raster.width),
        usize::try_from(raster.height),
    ) else {
        return raster;
    };
    if width
        .checked_mul(height)
        .and_then(|pixels| pixels.checked_mul(channels))
        != Some(raster.samples.len())
    {
        return raster;
    }
    let swap = matches!(
        orientation,
        Orientation::Transpose
            | Orientation::Rotate90
            | Orientation::Transverse
            | Orientation::Rotate270
    );
    let out_width = if swap { height } else { width };
    let mut samples = vec![0_u8; raster.samples.len()];
    let mut source = raster.samples.chunks_exact(channels);
    for y in 0..height {
        for x in 0..width {
            let (Some(pixel), Some([out_x, out_y])) = (
                source.next(),
                destination(orientation, [x, y], [width, height]),
            ) else {
                return raster;
            };
            let Some(start) = out_y
                .checked_mul(out_width)
                .and_then(|row| row.checked_add(out_x))
                .and_then(|index| index.checked_mul(channels))
            else {
                return raster;
            };
            let Some(target) = start
                .checked_add(channels)
                .and_then(|end| samples.get_mut(start..end))
            else {
                return raster;
            };
            target.copy_from_slice(pixel);
        }
    }
    let [out_width_u32, out_height_u32] = if swap {
        [raster.height, raster.width]
    } else {
        [raster.width, raster.height]
    };
    Raster {
        height: out_height_u32,
        layout: raster.layout,
        samples,
        width: out_width_u32,
    }
}

pub(crate) fn orientation(exif: &[u8]) -> Orientation {
    match value(exif) {
        Some(2) => Orientation::FlipHorizontal,
        Some(3) => Orientation::Rotate180,
        Some(4) => Orientation::FlipVertical,
        Some(5) => Orientation::Transpose,
        Some(6) => Orientation::Rotate90,
        Some(7) => Orientation::Transverse,
        Some(8) => Orientation::Rotate270,
        Some(_) | None => Orientation::Normal,
    }
}

fn value(exif: &[u8]) -> Option<u16> {
    let bytes = exif.strip_prefix(b"Exif\0\0").unwrap_or(exif);
    let big_endian = match bytes.get(..2)? {
        b"II" => false,
        b"MM" => true,
        _ => return None,
    };
    let tiff = Tiff { big_endian, bytes };
    if tiff.u16_at(2)? != 42 {
        return None;
    }
    let directory = usize::try_from(tiff.u32_at(4)?).ok()?;
    let count = tiff.u16_at(directory)?;
    let entries = directory.checked_add(2)?;
    for index in 0..usize::from(count) {
        let entry = entries.checked_add(index.checked_mul(12)?)?;
        if tiff.u16_at(entry)? != ORIENTATION_TAG {
            continue;
        }
        if tiff.u16_at(entry.checked_add(2)?)? != SHORT_TYPE
            || tiff.u32_at(entry.checked_add(4)?)? == 0
        {
            return None;
        }
        return tiff.u16_at(entry.checked_add(8)?);
    }
    None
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
        reason = "test fixtures and oracles favour direct arithmetic and indexing next to the assertion they describe"
    )]

    use std::io::{ErrorKind, Write as _};
    use std::process::{Command, Stdio};
    use std::thread;

    use super::*;
    use crate::photo::Layout;

    const ALL: [(u16, Orientation, &str); 8] = [
        (1, Orientation::Normal, "TopLeft"),
        (2, Orientation::FlipHorizontal, "TopRight"),
        (3, Orientation::Rotate180, "BottomRight"),
        (4, Orientation::FlipVertical, "BottomLeft"),
        (5, Orientation::Transpose, "LeftTop"),
        (6, Orientation::Rotate90, "RightTop"),
        (7, Orientation::Transverse, "RightBottom"),
        (8, Orientation::Rotate270, "LeftBottom"),
    ];

    fn tiff(big_endian: bool, entries: &[(u16, u16, u32, u16)]) -> Vec<u8> {
        let short = |value: u16| {
            if big_endian {
                value.to_be_bytes()
            } else {
                value.to_le_bytes()
            }
        };
        let long = |value: u32| {
            if big_endian {
                value.to_be_bytes()
            } else {
                value.to_le_bytes()
            }
        };
        let mut bytes = if big_endian {
            b"MM".to_vec()
        } else {
            b"II".to_vec()
        };
        bytes.extend_from_slice(&short(42));
        bytes.extend_from_slice(&long(8));
        bytes.extend_from_slice(&short(u16::try_from(entries.len()).unwrap()));
        for &(tag, kind, count, value) in entries {
            bytes.extend_from_slice(&short(tag));
            bytes.extend_from_slice(&short(kind));
            bytes.extend_from_slice(&long(count));
            bytes.extend_from_slice(&short(value));
            bytes.extend_from_slice(&[0, 0]);
        }
        bytes.extend_from_slice(&long(0));
        bytes
    }

    fn oracle(args: &[&str], bytes: &[u8]) -> Option<Vec<u8>> {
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

    fn raster(width: u32, height: u32, layout: Layout) -> Raster {
        let count = usize::try_from(width * height).unwrap() * layout.channels();
        Raster {
            height,
            layout,
            samples: (0..count)
                .map(|index| u8::try_from(index * 37 % 256).unwrap())
                .collect(),
            width,
        }
    }

    #[test]
    fn hand_made_transforms_match_exif_semantics() {
        let source = Raster {
            height: 2,
            layout: Layout::Gray,
            samples: vec![0, 1, 2, 3, 4, 5],
            width: 3,
        };
        let expected: [(Orientation, [u32; 2], [u8; 6]); 8] = [
            (Orientation::Normal, [3, 2], [0, 1, 2, 3, 4, 5]),
            (Orientation::FlipHorizontal, [3, 2], [2, 1, 0, 5, 4, 3]),
            (Orientation::Rotate180, [3, 2], [5, 4, 3, 2, 1, 0]),
            (Orientation::FlipVertical, [3, 2], [3, 4, 5, 0, 1, 2]),
            (Orientation::Transpose, [2, 3], [0, 3, 1, 4, 2, 5]),
            (Orientation::Rotate90, [2, 3], [3, 0, 4, 1, 5, 2]),
            (Orientation::Transverse, [2, 3], [5, 2, 4, 1, 3, 0]),
            (Orientation::Rotate270, [2, 3], [2, 5, 1, 4, 0, 3]),
        ];
        for (orientation, [width, height], samples) in expected {
            let oriented = orient(source.clone(), orientation);
            assert_eq!(
                [oriented.width, oriented.height],
                [width, height],
                "{orientation:?}"
            );
            assert_eq!(oriented.samples, samples, "{orientation:?}");
        }
    }

    #[test]
    fn transforms_match_magick_auto_orient() {
        for (_, orientation, name) in ALL {
            for [width, height] in [[3, 2], [7, 5], [1, 4]] {
                let source = raster(width, height, Layout::Rgb);
                let mut ppm = format!("P6\n{width} {height}\n255\n").into_bytes();
                ppm.extend_from_slice(&source.samples);
                let Some(reference) =
                    oracle(&["ppm:-", "-orient", name, "-auto-orient", "ppm:-"], &ppm)
                else {
                    return;
                };
                let oriented = orient(source, orientation);
                let header = format!("P6\n{} {}\n255\n", oriented.width, oriented.height);
                let pixels = reference.strip_prefix(header.as_bytes()).unwrap();
                assert_eq!(oriented.samples, pixels, "{name} {width}x{height}");
            }
        }
    }

    #[test]
    fn transforms_keep_every_layout_intact() {
        for layout in [Layout::Gray, Layout::GrayAlpha, Layout::Rgb, Layout::Rgba] {
            let source = raster(5, 3, layout);
            for (_, orientation, _) in ALL {
                let oriented = orient(source.clone(), orientation);
                assert_eq!(oriented.layout, layout);
                let mut sorted = oriented
                    .samples
                    .chunks(layout.channels())
                    .collect::<Vec<_>>();
                let mut original = source.samples.chunks(layout.channels()).collect::<Vec<_>>();
                sorted.sort_unstable();
                original.sort_unstable();
                assert_eq!(sorted, original);
            }
        }
        let broken = Raster {
            height: 4,
            layout: Layout::Rgb,
            samples: vec![1, 2, 3],
            width: 4,
        };
        assert_eq!(orient(broken.clone(), Orientation::Rotate90), broken);
    }

    #[test]
    fn reads_orientation_in_both_byte_orders() {
        for (value, orientation, _) in ALL {
            for big_endian in [false, true] {
                let bytes = tiff(big_endian, &[(0x0100, 3, 1, 640), (0x0112, 3, 1, value)]);
                assert_eq!(super::orientation(&bytes), orientation);
                let mut prefixed = b"Exif\0\0".to_vec();
                prefixed.extend_from_slice(&bytes);
                assert_eq!(super::orientation(&prefixed), orientation);
            }
        }
    }

    #[test]
    fn malformed_or_missing_orientation_is_normal() {
        let cases = [
            Vec::new(),
            b"Exif\0\0".to_vec(),
            b"garbage that is not a tiff header".to_vec(),
            tiff(false, &[(0x0100, 3, 1, 640)]),
            tiff(true, &[(0x0112, 4, 1, 6)]),
            tiff(false, &[(0x0112, 3, 0, 6)]),
            tiff(false, &[(0x0112, 3, 1, 0)]),
            tiff(true, &[(0x0112, 3, 1, 9)]),
            b"II\x2a\0\xff\xff\xff\xff".to_vec(),
            b"MM\0\x2b\0\0\0\x08\0\x01".to_vec(),
        ];
        for bytes in cases {
            assert_eq!(orientation(&bytes), Orientation::Normal, "{bytes:?}");
        }
        let valid = tiff(true, &[(0x0112, 3, 1, 6)]);
        for end in 0..valid.len() - 6 {
            assert_eq!(orientation(&valid[..end]), Orientation::Normal, "{end}");
        }
    }

    #[test]
    fn hostile_bytes_never_panic() {
        let mut state = 0x9E37_79B9_7F4A_7C15_u64;
        let mut next = || {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            state
        };
        let valid = tiff(false, &[(0x0100, 3, 1, 640), (0x0112, 3, 1, 6)]);
        for _ in 0..20_000 {
            let mut bytes = valid.clone();
            for _ in 0..next() % 4 + 1 {
                let position =
                    usize::try_from(next() % u64::try_from(bytes.len()).unwrap()).unwrap();
                bytes[position] ^= 1 << (next() % 8);
            }
            let end = usize::try_from(next() % u64::try_from(bytes.len() + 1).unwrap()).unwrap();
            let _orientation = orientation(&bytes[..end]);
            let random: Vec<u8> = (0..next() % 64).map(|_| next().to_le_bytes()[0]).collect();
            let _random = orientation(&random);
        }
    }
}
