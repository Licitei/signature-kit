#![expect(
    clippy::arithmetic_side_effects,
    reason = "RIFF canvas sizes and alpha gradients are bounded by 24-bit fields and 8-bit samples"
)]

use signature_kit_pdf_core::failure::{Failure, Outcome};

use crate::photo::{Layout, MAX_PIXELS, Raster};
use crate::{webp_lossless as lossless, webp_lossy as lossy};

const ALPHA_FLAG: u8 = 0x10;
const ANIMATION_FLAG: u8 = 0x02;

struct Container<'data> {
    alpha: Option<&'data [u8]>,
    canvas: Option<[u32; 2]>,
    exif: &'data [u8],
    flags: u8,
    icc: &'data [u8],
    image: Image<'data>,
}

#[derive(Debug)]
pub(crate) struct Decoded<'data> {
    pub(crate) exif: &'data [u8],
    pub(crate) icc: &'data [u8],
    pub(crate) raster: Raster,
}

#[derive(Debug)]
pub(crate) struct Header {
    pub(crate) alpha: bool,
    pub(crate) height: u32,
    pub(crate) width: u32,
}

#[derive(Clone, Copy)]
enum Image<'data> {
    Lossless(&'data [u8]),
    Lossy(&'data [u8]),
}

fn alpha_plane(chunk: &[u8], width: u32, height: u32) -> Outcome<Vec<u8>> {
    let (&flags, data) = chunk
        .split_first()
        .filter(|(_, data)| !data.is_empty())
        .ok_or_else(|| Failure::request("Truncated WebP alpha chunk"))?;
    let method = flags & 3;
    let filter = (flags >> 2_u32) & 3;
    if method > 1 || (flags >> 4_u32) & 3 > 1 || flags >> 6_u32 != 0 {
        return Err(Failure::request("Unsupported WebP alpha encoding"));
    }
    let width_index = usize::try_from(width).unwrap_or_default();
    let size = width_index.saturating_mul(usize::try_from(height).unwrap_or_default());
    let mut plane = if method == 0 {
        data.get(..size)
            .ok_or_else(|| Failure::request("Truncated WebP alpha plane"))?
            .to_vec()
    } else {
        lossless::decode_alpha(data, width, height)?
    };
    unfilter(&mut plane, width_index, filter);
    Ok(plane)
}

fn animated() -> Failure {
    Failure::request("Animated WebP is not supported")
}

fn chunk(body: &[u8], offset: usize) -> Option<([u8; 4], &[u8], usize)> {
    let [t0, t1, t2, t3, s0, s1, s2, s3] = *body.get(offset..)?.first_chunk::<8>()?;
    let size = usize::try_from(u32::from_le_bytes([s0, s1, s2, s3])).ok()?;
    let start = offset.checked_add(8)?;
    let end = start.checked_add(size)?;
    let payload = body.get(start..end)?;
    Some(([t0, t1, t2, t3], payload, end.checked_add(size & 1)?))
}

fn container(bytes: &[u8]) -> Outcome<Container<'_>> {
    let [r0, r1, r2, r3, s0, s1, s2, s3, w0, w1, w2, w3] = *bytes
        .first_chunk::<12>()
        .ok_or_else(|| Failure::request("Truncated WebP header"))?;
    if [r0, r1, r2, r3] != *b"RIFF" || [w0, w1, w2, w3] != *b"WEBP" {
        return Err(Failure::request("Missing WebP RIFF header"));
    }
    let riff_size = u32::from_le_bytes([s0, s1, s2, s3]);
    if riff_size < 12 {
        return Err(Failure::request("WebP RIFF size is too small"));
    }
    let end = usize::try_from(riff_size)
        .ok()
        .and_then(|size| size.checked_add(8))
        .ok_or_else(|| Failure::request("Truncated WebP file"))?;
    let body = bytes
        .get(12..end)
        .ok_or_else(|| Failure::request("Truncated WebP file"))?;
    let (tag, payload, mut offset) =
        chunk(body, 0).ok_or_else(|| Failure::request("Truncated WebP chunk"))?;
    let simple = |image| Container {
        alpha: None,
        canvas: None,
        exif: &[],
        flags: 0,
        icc: &[],
        image,
    };
    match &tag {
        b"VP8 " => return Ok(simple(Image::Lossy(payload))),
        b"VP8L" => return Ok(simple(Image::Lossless(payload))),
        b"VP8X" => {}
        _ => return Err(Failure::request("Unsupported WebP chunk layout")),
    }
    let [flags, _, _, _, c0, c1, c2, c3, c4, c5] = *payload
        .first_chunk::<10>()
        .filter(|_| payload.len() == 10)
        .ok_or_else(|| Failure::request("Invalid WebP VP8X chunk"))?;
    if flags & ANIMATION_FLAG != 0 {
        return Err(animated());
    }
    let canvas = [
        u32::from_le_bytes([c0, c1, c2, 0]) + 1,
        u32::from_le_bytes([c3, c4, c5, 0]) + 1,
    ];
    let mut alpha = None;
    let mut exif: &[u8] = &[];
    let mut icc: &[u8] = &[];
    let mut image = None;
    while let Some((kind, data, next)) = chunk(body, offset) {
        match &kind {
            b"ANIM" | b"ANMF" => return Err(animated()),
            b"ALPH" if image.is_none() => alpha = Some(data),
            b"EXIF" if exif.is_empty() => exif = data,
            b"ICCP" if icc.is_empty() => icc = data,
            b"VP8 " if image.is_none() => image = Some(Image::Lossy(data)),
            b"VP8L" if image.is_none() => image = Some(Image::Lossless(data)),
            _ => {}
        }
        offset = next;
    }
    Ok(Container {
        alpha,
        canvas: Some(canvas),
        exif,
        flags,
        icc,
        image: image.ok_or_else(|| Failure::request("Missing WebP image chunk"))?,
    })
}

pub(crate) fn decode(bytes: &[u8]) -> Outcome<Decoded<'_>> {
    let parsed = container(bytes)?;
    let header = describe(&parsed)?;
    if u64::from(header.width) * u64::from(header.height) > MAX_PIXELS {
        return Err(Failure::limit("WebP image exceeds the pixel limit"));
    }
    let layout = if header.alpha {
        Layout::Rgba
    } else {
        Layout::Rgb
    };
    let samples = match parsed.image {
        Image::Lossy(data) => {
            let mut samples = lossy::decode(data, layout.channels())?;
            if let Some(chunk) = parsed.alpha.filter(|_| header.alpha) {
                let plane = alpha_plane(chunk, header.width, header.height)?;
                for (pixel, &value) in samples.as_chunks_mut::<4>().0.iter_mut().zip(&plane) {
                    if let Some(slot) = pixel.get_mut(3) {
                        *slot = value;
                    }
                }
            }
            samples
        }
        Image::Lossless(data) => {
            let pixels = lossless::decode(data)?;
            let mut samples = Vec::with_capacity(pixels.len() * layout.channels());
            for pixel in pixels {
                let [blue, green, red, alpha] = pixel.to_le_bytes();
                samples.extend(
                    [red, green, blue, alpha]
                        .into_iter()
                        .take(layout.channels()),
                );
            }
            samples
        }
    };
    Ok(Decoded {
        exif: parsed.exif,
        icc: parsed.icc,
        raster: Raster {
            height: header.height,
            layout,
            samples,
            width: header.width,
        },
    })
}

fn describe(parsed: &Container<'_>) -> Outcome<Header> {
    let flagged = parsed.flags & ALPHA_FLAG != 0;
    let (width, height, alpha) = match parsed.image {
        Image::Lossy(data) => {
            let [width, height] = lossy::dimensions(data)?;
            (width, height, flagged || parsed.alpha.is_some())
        }
        Image::Lossless(data) => {
            let info = lossless::header(data)?;
            let alpha = if parsed.canvas.is_some() {
                flagged
            } else {
                info.alpha
            };
            (info.width, info.height, alpha)
        }
    };
    if parsed
        .canvas
        .is_some_and(|canvas| canvas != [width, height])
    {
        return Err(Failure::request("WebP canvas disagrees with its image"));
    }
    Ok(Header {
        alpha,
        height,
        width,
    })
}

pub(crate) fn header(bytes: &[u8]) -> Outcome<Header> {
    describe(&container(bytes)?)
}

fn unfilter(plane: &mut [u8], width: usize, filter: u8) {
    if filter == 0 || width == 0 {
        return;
    }
    let mut previous: Option<&[u8]> = None;
    for row in plane.chunks_exact_mut(width) {
        match (filter, previous) {
            (1, above) | (_, above @ None) => {
                let mut prediction = above.and_then(<[u8]>::first).copied().unwrap_or_default();
                for value in row.iter_mut() {
                    *value = value.wrapping_add(prediction);
                    prediction = *value;
                }
            }
            (2, Some(above)) => {
                for (value, &top) in row.iter_mut().zip(above) {
                    *value = value.wrapping_add(top);
                }
            }
            (_, Some(above)) => {
                let mut left = above.first().copied().unwrap_or_default();
                let mut top_left = left;
                for (value, &top) in row.iter_mut().zip(above) {
                    let gradient = i32::from(left) + i32::from(top) - i32::from(top_left);
                    *value = value.wrapping_add(gradient.clamp(0_i32, 255_i32).to_le_bytes()[0]);
                    left = *value;
                    top_left = top;
                }
            }
        }
        previous = Some(row);
    }
}

#[cfg(test)]
mod tests {
    use core::str;
    use core::sync::atomic::{AtomicU32, Ordering};
    use std::env;
    use std::fs;
    use std::io::ErrorKind;
    use std::path::PathBuf;
    use std::process::{self, Command};
    use std::time::Instant;

    use super::*;

    const FIXTURES: [(&str, &[u8], bool, u64); 7] = [
        (
            "extended",
            include_bytes!("../tests/fixtures/webp/extended.webp"),
            false,
            0xDE02_0171_C021_ECE8,
        ),
        (
            "lossless",
            include_bytes!("../tests/fixtures/webp/lossless.webp"),
            false,
            0xD7F2_8250_DC45_68C4,
        ),
        (
            "lossless_palette",
            include_bytes!("../tests/fixtures/webp/lossless_palette.webp"),
            false,
            0x1C8C_3A79_DB7C_BCFF,
        ),
        (
            "lossy",
            include_bytes!("../tests/fixtures/webp/lossy.webp"),
            false,
            0x106F_5528_C653_74D2,
        ),
        (
            "lossy_alpha",
            include_bytes!("../tests/fixtures/webp/lossy_alpha.webp"),
            true,
            0x17EE_3082_1D59_F89C,
        ),
        (
            "lossy_simple",
            include_bytes!("../tests/fixtures/webp/lossy_simple.webp"),
            false,
            0xDE02_0171_C021_ECE8,
        ),
        (
            "partitions",
            include_bytes!("../tests/fixtures/webp/partitions.webp"),
            false,
            0x685A_FADE_409B_0879,
        ),
    ];
    const SIZES: [[usize; 2]; 4] = [[1, 1], [17, 9], [33, 65], [257, 129]];

    static SCRATCH: AtomicU32 = AtomicU32::new(0);

    #[derive(Clone, Copy)]
    enum Style {
        Alpha,
        Color,
        Gray,
    }

    struct Report {
        exact: usize,
        minimum: f64,
        total: usize,
    }

    impl Report {
        const fn new() -> Self {
            Self {
                exact: 0,
                minimum: f64::INFINITY,
                total: 0,
            }
        }

        fn record(&mut self, psnr: f64) {
            self.total += 1;
            if psnr.is_infinite() {
                self.exact += 1;
            }
            self.minimum = self.minimum.min(psnr);
        }
    }

    fn checksum(samples: &[u8]) -> u64 {
        samples
            .iter()
            .fold(0xCBF2_9CE4_8422_2325_u64, |hash, &byte| {
                (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01B3)
            })
    }

    fn compare(webp: &[u8], label: &str) -> Option<f64> {
        let (width, height, reference) = dwebp(webp)?;
        let decoded = decode(webp).unwrap_or_else(|failure| panic!("{label}: {failure:?}"));
        let raster = decoded.raster;
        assert_eq!(
            [raster.width, raster.height],
            [width, height].map(|side| u32::try_from(side).unwrap()),
            "{label}"
        );
        assert_eq!(
            header(webp).unwrap().alpha,
            raster.layout.alpha(),
            "{label}"
        );
        let channels = raster.layout.channels();
        assert_eq!(raster.samples.len(), width * height * channels, "{label}");
        let mut squared = 0_u64;
        for (ours, theirs) in raster
            .samples
            .chunks_exact(channels)
            .zip(reference.as_chunks::<4>().0)
        {
            for (&left, &right) in ours.iter().zip(theirs).take(3) {
                squared += u64::from(left.abs_diff(right)).pow(2);
            }
            if channels == 4 {
                assert_eq!(ours[3], theirs[3], "{label}: alpha");
            }
        }
        Some(psnr(squared, width * height * 3))
    }

    fn cwebp(width: usize, height: usize, rgba: &[u8], options: &[&str]) -> Option<Vec<u8>> {
        let directory = scratch();
        let input = directory.join("input.pam");
        let output = directory.join("output.webp");
        fs::write(&input, pam(width, height, rgba)).unwrap();
        let mut args = vec!["-quiet"];
        args.extend_from_slice(options);
        args.extend([input.to_str()?, "-o", output.to_str()?]);
        let encoded = run("cwebp", &args).map(|()| fs::read(&output).unwrap());
        fs::remove_dir_all(&directory).unwrap();
        encoded
    }

    fn dwebp(webp: &[u8]) -> Option<(usize, usize, Vec<u8>)> {
        let directory = scratch();
        let input = directory.join("input.webp");
        let output = directory.join("output.pam");
        fs::write(&input, webp).unwrap();
        let decoded = run(
            "dwebp",
            &["-quiet", input.to_str()?, "-pam", "-o", output.to_str()?],
        )
        .map(|()| fs::read(&output).unwrap());
        fs::remove_dir_all(&directory).unwrap();
        let bytes = decoded?;
        let end = bytes.windows(7).position(|window| window == b"ENDHDR\n")? + 7;
        let text = str::from_utf8(&bytes[..end]).unwrap();
        let field = |name: &str| -> usize {
            text.lines()
                .find_map(|line| line.strip_prefix(name))
                .unwrap()
                .trim()
                .parse()
                .unwrap()
        };
        Some((field("WIDTH "), field("HEIGHT "), bytes[end..].to_vec()))
    }

    fn exercise(bytes: &[u8]) {
        let parsed = header(bytes);
        if let Ok(decoded) = decode(bytes) {
            let raster = decoded.raster;
            let parsed_header = parsed.unwrap();
            assert_eq!(
                [raster.width, raster.height],
                [parsed_header.width, parsed_header.height]
            );
            assert_eq!(raster.layout.alpha(), parsed_header.alpha);
            let pixels = usize::try_from(raster.width * raster.height).unwrap();
            assert_eq!(raster.samples.len(), pixels * raster.layout.channels());
        }
    }

    fn extended(simple: &[u8], icc: &[u8], exif: &[u8]) -> Vec<u8> {
        let mut parts: Vec<([u8; 4], Vec<u8>)> = Vec::new();
        let mut offset = 0;
        let body = &simple[12..];
        while let Some((tag, payload, next)) = chunk(body, offset) {
            parts.push((tag, payload.to_vec()));
            offset = next;
        }
        let parsed = header(simple).unwrap();
        if parts[0].0 != *b"VP8X" {
            let mut vp8x = vec![0_u8; 10];
            vp8x[4..7].copy_from_slice(&(parsed.width - 1).to_le_bytes()[..3]);
            vp8x[7..10].copy_from_slice(&(parsed.height - 1).to_le_bytes()[..3]);
            if parsed.alpha {
                vp8x[0] = ALPHA_FLAG;
            }
            parts.insert(0, (*b"VP8X", vp8x));
        }
        parts[0].1[0] |= 0x20 | 0x08;
        parts.insert(1, (*b"ICCP", icc.to_vec()));
        parts.push((*b"EXIF", exif.to_vec()));
        riff(&parts)
    }

    fn float(value: u64) -> f64 {
        let [low, high] =
            [value & 0xFFFF_FFFF, value >> 32_u32].map(|part| u32::try_from(part).unwrap());
        f64::from(high) * 4_294_967_296.0_f64 + f64::from(low)
    }

    fn pam(width: usize, height: usize, rgba: &[u8]) -> Vec<u8> {
        let mut bytes = format!(
            "P7\nWIDTH {width}\nHEIGHT {height}\nDEPTH 4\nMAXVAL 255\nTUPLTYPE RGB_ALPHA\nENDHDR\n"
        )
        .into_bytes();
        bytes.extend_from_slice(rgba);
        bytes
    }

    #[expect(
        clippy::integer_division,
        clippy::integer_division_remainder_used,
        reason = "synthetic photos are built from integer ramps and periodic edges"
    )]
    fn photo(width: usize, height: usize, seed: u32, style: Style) -> Vec<u8> {
        let mut state = seed;
        let mut samples = Vec::with_capacity(width * height * 4);
        for y in 0..height {
            for x in 0..width {
                state = state.wrapping_mul(1_103_515_245).wrapping_add(12_345);
                let noise = usize::try_from((state >> 16_u32) & 31).unwrap();
                let checker = if (x / 8 + y / 8) % 2 == 0 { 200 } else { 40 };
                let red = (x * 220 / width + noise).min(255);
                let green = (y * 220 / height + (x * y) % 23).min(255);
                let blue = (checker + noise / 2).min(255);
                let [out_red, out_green, out_blue] = match style {
                    Style::Gray => {
                        let gray = (red * 3 + green * 5 + blue * 2) / 10;
                        [
                            gray,
                            (gray + noise % 3).min(255),
                            gray.saturating_sub(noise % 2),
                        ]
                    }
                    Style::Alpha | Style::Color => [red, green, blue],
                };
                let alpha = match style {
                    Style::Alpha if x < width / 5 => 0,
                    Style::Alpha if x * 5 > width * 4 => 255,
                    Style::Alpha => (x * 37 + y * 11) % 256,
                    Style::Color | Style::Gray => 255,
                };
                samples.extend(
                    [out_red, out_green, out_blue, alpha].map(|value| u8::try_from(value).unwrap()),
                );
            }
        }
        samples
    }

    fn psnr(squared: u64, count: usize) -> f64 {
        if squared == 0 {
            return f64::INFINITY;
        }
        let mean = float(squared) / float(u64::try_from(count).unwrap());
        10.0_f64 * (65_025.0_f64 / mean).log10()
    }

    fn riff(parts: &[([u8; 4], Vec<u8>)]) -> Vec<u8> {
        let mut body = b"WEBP".to_vec();
        for (tag, payload) in parts {
            body.extend_from_slice(tag);
            body.extend_from_slice(&u32::try_from(payload.len()).unwrap().to_le_bytes());
            body.extend_from_slice(payload);
            if payload.len() & 1 == 1 {
                body.push(0);
            }
        }
        let mut file = b"RIFF".to_vec();
        file.extend_from_slice(&u32::try_from(body.len()).unwrap().to_le_bytes());
        file.extend_from_slice(&body);
        file
    }

    fn run(tool: &str, args: &[&str]) -> Option<()> {
        match Command::new(tool).args(args).output() {
            Ok(output) => {
                assert!(
                    output.status.success(),
                    "{tool} {args:?}: {}",
                    String::from_utf8_lossy(&output.stderr)
                );
                Some(())
            }
            Err(error) if error.kind() == ErrorKind::NotFound => None,
            Err(error) => panic!("{tool}: {error}"),
        }
    }

    fn scratch() -> PathBuf {
        let directory = env::temp_dir().join(format!(
            "sk-webp-{}-{}",
            process::id(),
            SCRATCH.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir_all(&directory).unwrap();
        directory
    }

    #[expect(
        clippy::print_stderr,
        reason = "the oracle report names skipped tools and PSNR"
    )]
    fn sweep(label: &str, styles: &[(u32, Style)], options: &[&[&str]]) -> Option<Report> {
        let mut report = Report::new();
        for &[width, height] in &SIZES {
            for &(seed, style) in styles {
                let rgba = photo(width, height, seed, style);
                for option in options {
                    let Some(webp) = cwebp(width, height, &rgba, option) else {
                        eprintln!("{label}: skipped because cwebp is not installed");
                        return None;
                    };
                    let name = format!("{label} {width}x{height} {option:?}");
                    let Some(psnr) = compare(&webp, &name) else {
                        eprintln!("{label}: skipped because dwebp is not installed");
                        return None;
                    };
                    report.record(psnr);
                }
            }
        }
        eprintln!(
            "{label}: {}/{} bit-exact against dwebp, minimum RGB PSNR {:.2} dB",
            report.exact, report.total, report.minimum
        );
        Some(report)
    }

    #[expect(
        clippy::integer_division,
        clippy::integer_division_remainder_used,
        reason = "BT.601 studio-range conversion uses integer rounding"
    )]
    fn y4m(width: usize, height: usize, rgba: &[u8]) -> Vec<u8> {
        let mut bytes =
            format!("YUV4MPEG2 W{width} H{height} F25:1 Ip A1:1 C420jpeg\nFRAME\n").into_bytes();
        let luma = |pixel: &[u8]| {
            let [red, green, blue] = [0, 1, 2].map(|index| u32::from(pixel[index]));
            u8::try_from((66 * red + 129 * green + 25 * blue + 128) / 256 + 16).unwrap()
        };
        bytes.extend(rgba.as_chunks::<4>().0.iter().map(|pixel| luma(pixel)));
        for [weight_r, weight_g, weight_b] in
            [[-38_i32, -74_i32, 112_i32], [112_i32, -94_i32, -18_i32]]
        {
            for row in 0..height.div_ceil(2) {
                for column in 0..width.div_ceil(2) {
                    let pixel = &rgba[((row * 2) * width + column * 2) * 4..][..3];
                    let [red, green, blue] = [0, 1, 2].map(|index| i32::from(pixel[index]));
                    let value = (weight_r * red + weight_g * green + weight_b * blue + 128_i32)
                        / 256_i32
                        + 128_i32;
                    bytes.push(u8::try_from(value.clamp(0_i32, 255_i32)).unwrap());
                }
            }
        }
        bytes
    }

    #[test]
    fn alpha_matches_dwebp_exactly() {
        let options: &[&[&str]] = &[
            &["-q", "70", "-alpha_q", "100"],
            &["-q", "70", "-alpha_q", "50"],
            &["-q", "50", "-alpha_filter", "none"],
            &["-q", "50", "-alpha_filter", "fast"],
            &["-q", "50", "-alpha_filter", "best"],
            &["-q", "50", "-alpha_method", "0"],
            &["-q", "90", "-exact"],
            &["-lossless", "-exact"],
            &["-lossless", "-z", "9"],
        ];
        if let Some(report) = sweep("alpha", &[(7, Style::Alpha)], options) {
            assert!(
                report.minimum >= 60.0_f64,
                "alpha minimum PSNR {}",
                report.minimum
            );
        }
    }

    #[test]
    fn animated_files_are_rejected() {
        let mut vp8x = vec![0_u8; 10];
        vp8x[0] = ANIMATION_FLAG;
        let file = riff(&[(*b"VP8X", vp8x), (*b"ANIM", vec![0; 6])]);
        let expected = Err(Failure::request("Animated WebP is not supported"));
        assert_eq!(header(&file).map(|parsed| parsed.width), expected);
        let late = riff(&[(*b"VP8X", vec![0; 10]), (*b"ANMF", vec![0; 16])]);
        assert_eq!(header(&late).map(|parsed| parsed.width), expected);
        assert_eq!(
            decode(&late[..20]).map(|decoded| decoded.raster.width),
            Err(Failure::request("Truncated WebP file"))
        );
    }

    #[test]
    fn committed_vectors_match_reference_checksums() {
        for (name, bytes, alpha, expected) in FIXTURES {
            let decoded = decode(bytes).unwrap_or_else(|failure| panic!("{name}: {failure:?}"));
            assert_eq!(decoded.raster.layout.alpha(), alpha, "{name}");
            assert_eq!(checksum(&decoded.raster.samples), expected, "{name}");
            if let Some(psnr) = compare(bytes, name) {
                assert!(psnr.is_infinite(), "{name}: {psnr}");
            }
        }
        let extended_file = decode(FIXTURES[0].1).unwrap();
        assert_eq!(extended_file.icc, b"fake-icc-profile-for-tests");
        assert_eq!(extended_file.exif, b"Exif\0\0MM\0*\0\0\0\x08\0\0");
    }

    #[test]
    fn hostile_inputs_never_panic() {
        for (_, bytes, _, _) in FIXTURES {
            for length in 0..bytes.len() {
                exercise(&bytes[..length]);
            }
            let mut mutated = bytes.to_vec();
            for bit in (0..bytes.len() * 8).step_by(3) {
                mutated[bit >> 3_u32] ^= 1 << (bit & 7);
                exercise(&mutated);
                mutated[bit >> 3_u32] ^= 1 << (bit & 7);
            }
        }
        for (_, bytes, _, _) in FIXTURES {
            for seed in 0_u32..48 {
                let mut state = seed;
                let mut scrambled = bytes.to_vec();
                for byte in scrambled
                    .iter_mut()
                    .skip(40 + usize::try_from(seed).unwrap())
                {
                    state = state.wrapping_mul(1_103_515_245).wrapping_add(12_345);
                    *byte = (state >> 23_u32).to_le_bytes()[0];
                }
                exercise(&scrambled);
            }
        }
        exercise(b"RIFF\xFF\xFF\xFF\xFFWEBPVP8 ");
        exercise(b"RIFF\x11\0\0\0WEBPVP8L\x05\0\0\0\x2f\xff\xff\xff\x0f");
    }

    #[test]
    fn lossless_matches_dwebp_exactly() {
        let options: &[&[&str]] = &[
            &["-lossless", "-z", "0"],
            &["-lossless", "-z", "1"],
            &["-lossless", "-z", "2"],
            &["-lossless", "-z", "3"],
            &["-lossless", "-z", "4"],
            &["-lossless", "-z", "5"],
            &["-lossless", "-z", "6"],
            &["-lossless", "-z", "7"],
            &["-lossless", "-z", "8"],
            &["-lossless", "-z", "9"],
            &["-near_lossless", "60"],
            &["-lossless", "-exact", "-m", "6"],
        ];
        if let Some(report) = sweep("lossless", &[(3, Style::Color), (4, Style::Gray)], options) {
            assert_eq!(report.exact, report.total, "lossless must be bit-exact");
        }
    }

    #[test]
    fn lossy_matches_dwebp() {
        let options: &[&[&str]] = &[
            &["-q", "10"],
            &["-q", "50"],
            &["-q", "95"],
            &["-q", "75", "-m", "0"],
            &["-q", "75", "-m", "1"],
            &["-q", "75", "-m", "2"],
            &["-q", "75", "-m", "3"],
            &["-q", "75", "-m", "5"],
            &["-q", "75", "-m", "6"],
            &["-segments", "1"],
            &["-segments", "4", "-sns", "100"],
            &["-sns", "0"],
            &["-f", "0"],
            &["-f", "60", "-sharpness", "7"],
            &["-f", "60", "-sharpness", "0"],
            &["-nostrong"],
            &["-nostrong", "-f", "100", "-sharpness", "3"],
            &["-partition_limit", "100"],
            &["-af"],
            &["-strong", "-f", "100", "-q", "30"],
        ];
        if let Some(report) = sweep("lossy", &[(1, Style::Color), (2, Style::Gray)], options) {
            assert!(
                report.minimum >= 60.0_f64,
                "lossy minimum PSNR {}",
                report.minimum
            );
        }
    }

    #[test]
    fn metadata_chunks_are_exposed() {
        let rgba = photo(33, 17, 11, Style::Alpha);
        let icc = b"icc-profile-bytes".to_vec();
        let exif = b"Exif\0\0II*\0\x08\0\0\0\0\0".to_vec();
        for options in [&["-q", "60"][..], &["-lossless"][..]] {
            let Some(simple) = cwebp(33, 17, &rgba, options) else {
                return;
            };
            let file = extended(&simple, &icc, &exif);
            let decoded = decode(&file).unwrap();
            assert_eq!(decoded.icc, icc.as_slice());
            assert_eq!(decoded.exif, exif.as_slice());
            assert!(decoded.raster.layout.alpha());
            if let Some(psnr) = compare(&file, "metadata") {
                assert!(psnr.is_infinite(), "metadata: {psnr}");
            }
        }
    }

    #[test]
    #[ignore = "measures release decode time on large synthetic photos"]
    #[expect(clippy::print_stderr, reason = "the benchmark reports its timings")]
    fn timing_large_photos() {
        for (width, height, options) in [
            (4000, 3000, &["-q", "80"][..]),
            (2000, 1500, &["-lossless"][..]),
        ] {
            let rgba = photo(width, height, 5, Style::Color);
            let Some(webp) = cwebp(width, height, &rgba, options) else {
                return;
            };
            let mut best = f64::INFINITY;
            for _ in 0_i32..5_i32 {
                let start = Instant::now();
                let decoded = decode(&webp).unwrap();
                best = best.min(start.elapsed().as_secs_f64());
                assert_eq!(decoded.raster.width, u32::try_from(width).unwrap());
            }
            eprintln!(
                "{width}x{height} {}: {} bytes, best decode {:.1} ms",
                options.join(" "),
                webp.len(),
                best * 1000.0_f64
            );
        }
    }

    #[test]
    #[expect(clippy::print_stderr, reason = "the oracle report names skipped tools")]
    fn token_partitions_from_libvpx_match_dwebp() {
        for &[width, height] in &SIZES[1..] {
            let rgba = photo(width, height, 9, Style::Color);
            for partitions in ["0", "1", "2", "3"] {
                let directory = scratch();
                let input = directory.join("input.y4m");
                let output = directory.join("output.ivf");
                fs::write(&input, y4m(width, height, &rgba)).unwrap();
                let token_parts = format!("--token-parts={partitions}");
                let encoded = run(
                    "vpxenc",
                    &[
                        "--codec=vp8",
                        "--ivf",
                        "--limit=1",
                        &token_parts,
                        "--good",
                        "--cpu-used=0",
                        "--end-usage=q",
                        "--cq-level=20",
                        "-q",
                        "-o",
                        output.to_str().unwrap(),
                        input.to_str().unwrap(),
                    ],
                )
                .map(|()| fs::read(&output).unwrap());
                fs::remove_dir_all(&directory).unwrap();
                let Some(ivf) = encoded else {
                    eprintln!("libvpx: skipped because vpxenc is not installed");
                    return;
                };
                let size =
                    usize::try_from(u32::from_le_bytes(ivf[32..36].try_into().unwrap())).unwrap();
                let file = riff(&[(*b"VP8 ", ivf[44..44 + size].to_vec())]);
                let label = format!("libvpx {width}x{height} {partitions}");
                if let Some(psnr) = compare(&file, &label) {
                    assert!(psnr.is_infinite(), "{label}: {psnr}");
                }
            }
        }
    }
}
