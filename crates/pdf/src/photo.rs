#![expect(
    clippy::arithmetic_side_effects,
    clippy::indexing_slicing,
    clippy::integer_division,
    clippy::integer_division_remainder_used,
    reason = "photo geometry derives from validated JPEG frames and PNG headers checked against the pixel limits"
)]

use crate::failure::{Failure, Outcome};
use crate::inflate::inflate;
use crate::jpeg_dct::{
    inverse, inverse_eighth, inverse_half, inverse_quarter, inverse_six, inverse_twelve,
};
use crate::jpeg_decode::{
    Block, Decoder, MAX_PHOTO_BLOCKS, MAX_SAMPLES, Plane, RowEvent, marker, segment,
};
use crate::num::{sort_total, widen};
use crate::png::{self as png_core, ADAM7, Chunks, SIGNATURE, Transparency};

const EXIF: &[u8] = b"Exif\0\0";
const ICC: &[u8] = b"ICC_PROFILE\0";
const MAX_ICC: usize = 16 << 20;
const MAX_INFLATED: u64 = 256 << 20;
const MAX_PIXELS: u64 = 64 << 20;

static YCC: Ycc = Ycc::new();

#[derive(Clone, Debug, PartialEq, Eq)]
#[expect(
    clippy::exhaustive_structs,
    reason = "the compose photo pipeline reads these fields directly"
)]
pub struct Header {
    pub exif: Vec<u8>,
    pub height: u32,
    pub width: u32,
}

#[derive(Clone, Debug, PartialEq, Eq)]
#[expect(
    clippy::exhaustive_structs,
    reason = "the compose photo pipeline reads these fields directly"
)]
pub struct Pixels {
    pub channels: u8,
    pub exif: Vec<u8>,
    pub full_height: u32,
    pub height: u32,
    pub icc: Vec<u8>,
    pub samples: Vec<u8>,
    pub top: u32,
    pub width: u32,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Color {
    Cmyk,
    Gray,
    Rgb,
    YCbCr,
    Ycck,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Upsample {
    Both,
    BothFancy,
    Copy,
    Horizontal,
    HorizontalFancy,
    Vertical,
    VerticalFancy,
}

#[derive(Debug)]
struct Channel {
    first: usize,
    height: usize,
    line: Vec<u8>,
    rows: Vec<u8>,
    side: usize,
    stride: usize,
    stripe: Vec<u8>,
    sums: Vec<u16>,
    upsample: Upsample,
    vertical: usize,
    width: usize,
}

impl Channel {
    fn block(&mut self, x: usize, y: usize, block: &Block, quant: &[u8; 64]) -> Option<()> {
        let samples = idct(self.side, block, quant)?;
        let side = self.side;
        for (row, pixels) in samples.chunks_exact(side).take(side).enumerate() {
            let offset = (y * side + row) * self.stride + x * side;
            self.stripe
                .get_mut(offset..offset + side)?
                .copy_from_slice(pixels);
        }
        Some(())
    }

    fn end(&mut self, index: usize) {
        let height = self.vertical * self.side;
        let count = self.height.saturating_sub(index * height).min(height);
        for row in self.stripe.chunks_exact(self.stride).take(count) {
            self.rows.extend_from_slice(&row[..self.width]);
        }
    }

    fn fill(&mut self, y: usize) -> Option<()> {
        let [near, far] = self.pair(y);
        let width = self.width;
        let near_row = self
            .rows
            .get(near.checked_sub(self.first)? * width..)?
            .get(..width)?;
        let far_row = self
            .rows
            .get(far.checked_sub(self.first)? * width..)?
            .get(..width)?;
        let line = &mut self.line;
        match self.upsample {
            Upsample::Copy | Upsample::Vertical => line.copy_from_slice(near_row),
            Upsample::Horizontal | Upsample::Both => {
                for (pair, &value) in line.as_chunks_mut::<2>().0.iter_mut().zip(near_row) {
                    *pair = [value; 2];
                }
            }
            Upsample::VerticalFancy => {
                let bias = if y.is_multiple_of(2) { 1 } else { 2 };
                for ((target, &close), &away) in line.iter_mut().zip(near_row).zip(far_row) {
                    *target = narrow((u16::from(close) * 3 + u16::from(away) + bias) >> 2_u32);
                }
            }
            Upsample::HorizontalFancy => {
                for (sum, &value) in self.sums.iter_mut().zip(near_row) {
                    *sum = u16::from(value);
                }
                spread(line, &self.sums, [1, 2], 2);
            }
            Upsample::BothFancy => {
                for ((sum, &close), &away) in self.sums.iter_mut().zip(near_row).zip(far_row) {
                    *sum = u16::from(close) * 3 + u16::from(away);
                }
                spread(line, &self.sums, [8, 7], 4);
            }
        }
        Some(())
    }

    fn new(plane: Plane, frame: Plane, side: usize) -> Self {
        let mut scaled = side;
        while scaled < 8
            && (frame.horizontal * side).is_multiple_of(plane.horizontal * scaled * 2)
            && (frame.vertical * side).is_multiple_of(plane.vertical * scaled * 2)
        {
            scaled *= 2;
        }
        let width = (frame.width * plane.horizontal * scaled).div_ceil(frame.horizontal * 8);
        let height = (frame.height * plane.vertical * scaled).div_ceil(frame.vertical * 8);
        let across = frame.horizontal * side / (plane.horizontal * scaled);
        let down = frame.vertical * side / (plane.vertical * scaled);
        let fancy = side > 1;
        let upsample = match (across > 1, down > 1) {
            (false, false) => Upsample::Copy,
            (true, false) if fancy && width > 2 => Upsample::HorizontalFancy,
            (true, false) => Upsample::Horizontal,
            (false, true) if fancy => Upsample::VerticalFancy,
            (false, true) => Upsample::Vertical,
            (true, true) if fancy && width > 2 => Upsample::BothFancy,
            (true, true) => Upsample::Both,
        };
        let stride = frame.width.div_ceil(frame.horizontal * 8) * plane.horizontal * scaled;
        Self {
            first: 0,
            height,
            line: vec![0; width * across],
            rows: Vec::with_capacity(stride * plane.vertical * scaled),
            side: scaled,
            stride,
            stripe: vec![0; stride * plane.vertical * scaled],
            sums: vec![0; width],
            upsample,
            vertical: plane.vertical,
            width,
        }
    }

    fn pair(&self, y: usize) -> [usize; 2] {
        match self.upsample {
            Upsample::Copy | Upsample::Horizontal | Upsample::HorizontalFancy => [y, y],
            Upsample::Both | Upsample::Vertical => [y / 2, y / 2],
            Upsample::BothFancy | Upsample::VerticalFancy => {
                let center = y / 2;
                let neighbor = if y.is_multiple_of(2) {
                    center.saturating_sub(1)
                } else {
                    (center + 1).min(self.height.saturating_sub(1))
                };
                [center, neighbor]
            }
        }
    }

    fn ready(&self, y: usize) -> bool {
        let [near, far] = self.pair(y);
        near.max(far) < self.first + self.rows.len() / self.width
    }

    fn trim(&mut self, y: usize) {
        let [near, far] = self.pair(y);
        let keep = near.min(far).max(self.first);
        let count = ((keep - self.first) * self.width).min(self.rows.len());
        drop(self.rows.drain(..count));
        self.first = keep;
    }
}

#[derive(Debug)]
struct Ycc {
    blue: [i32; 256],
    green_blue: [i32; 256],
    green_red: [i32; 256],
    red: [i32; 256],
}

impl Ycc {
    const fn new() -> Self {
        let mut tables = Self {
            blue: [0_i32; 256],
            green_blue: [0_i32; 256],
            green_red: [0_i32; 256],
            red: [0_i32; 256],
        };
        let mut index = 0_usize;
        let mut chroma = -128_i32;
        while index < 256 {
            tables.red[index] = (91_881_i32 * chroma + 0x8000_i32) >> 16_i32;
            tables.blue[index] = (116_130_i32 * chroma + 0x8000_i32) >> 16_i32;
            tables.green_red[index] = -46_802_i32 * chroma;
            tables.green_blue[index] = -22_554_i32 * chroma + 0x8000_i32;
            index += 1;
            chroma += 1_i32;
        }
        tables
    }

    fn rgb(&self, luma: u8, blue: u8, red: u8) -> [u8; 3] {
        let base = i32::from(luma);
        let (cb, cr) = (usize::from(blue), usize::from(red));
        [
            clamp(base + self.red[cr]),
            clamp(base + ((self.green_blue[cb] + self.green_red[cr]) >> 16_i32)),
            clamp(base + self.blue[cb]),
        ]
    }
}

#[derive(Debug)]
struct PngRows<'data> {
    channels: usize,
    color: u8,
    depth: u8,
    palette: &'data [u8],
    palette_alpha: &'data [u8],
    samples: usize,
    transparency: Transparency,
}

impl PngRows<'_> {
    fn row(&self, row: &[u8], out: &mut [u8]) {
        let depth = self.depth;
        for (column, pixel) in out.chunks_exact_mut(self.channels).enumerate() {
            let raw = |channel: usize| raw_sample(row, column * self.samples + channel, depth);
            let values = match self.color {
                3 => {
                    let index = usize::from(raw(0));
                    let [red, green, blue] = self
                        .palette
                        .get(index * 3..index * 3 + 3)
                        .and_then(|entry| <[u8; 3]>::try_from(entry).ok())
                        .unwrap_or_default();
                    let alpha = self.palette_alpha.get(index).copied().unwrap_or(u8::MAX);
                    [red, green, blue, alpha]
                }
                0 => {
                    let gray = raw(0);
                    let alpha = if self.transparency == Transparency::Gray(gray) {
                        0
                    } else {
                        u8::MAX
                    };
                    [reduce(gray, depth), alpha, 0, 0]
                }
                2 => {
                    let rgb = [raw(0), raw(1), raw(2)];
                    let alpha = if self.transparency == Transparency::Rgb(rgb) {
                        0
                    } else {
                        u8::MAX
                    };
                    let [red, green, blue] = rgb.map(|value| reduce(value, depth));
                    [red, green, blue, alpha]
                }
                4 => [reduce(raw(0), depth), reduce(raw(1), depth), 0, 0],
                _ => [0, 1, 2, 3].map(|channel| reduce(raw(channel), depth)),
            };
            pixel.copy_from_slice(values.get(..self.channels).unwrap_or_default());
        }
    }
}

#[expect(
    clippy::missing_errors_doc,
    reason = "the TypeScript bindings document the public error contract"
)]
#[expect(
    clippy::missing_inline_in_public_items,
    reason = "release LTO chooses inlining across the internal Rust boundary"
)]
pub fn jpeg_header(bytes: &[u8]) -> Outcome<Header> {
    let mut data = bytes
        .strip_prefix(&[0xFF, 0xD8])
        .ok_or_else(|| Failure::request("not a JPEG image"))?;
    let mut exif: &[u8] = &[];
    let mut size = None;
    loop {
        let code = marker(&mut data).ok_or_else(|| Failure::request("JPEG markers are corrupt"))?;
        let body =
            segment(&mut data).ok_or_else(|| Failure::request("JPEG segment is truncated"))?;
        match code {
            0xC0..=0xC2 => {
                let &[8, height_hi, height_lo, width_hi, width_lo, count, ..] = body else {
                    return Err(Failure::request("unsupported JPEG frame header"));
                };
                if size.is_some() || !matches!(count, 1 | 3 | 4) {
                    return Err(Failure::request("unsupported JPEG frame header"));
                }
                size = Some([
                    u16::from_be_bytes([width_hi, width_lo]),
                    u16::from_be_bytes([height_hi, height_lo]),
                ]);
            }
            0xC3 | 0xC5..=0xC7 | 0xC9..=0xCB | 0xCD..=0xCF => {
                return Err(Failure::request(
                    "lossless, hierarchical and arithmetic JPEG coding are not supported",
                ));
            }
            0xDA => break,
            0xE1 if exif.is_empty() => exif = body.strip_prefix(EXIF).unwrap_or_default(),
            _ => {}
        }
    }
    let [width, height] = size.ok_or_else(|| Failure::request("JPEG frame header is missing"))?;
    if width == 0 || height == 0 {
        return Err(Failure::request("JPEG image has no pixels"));
    }
    if usize::from(width) * usize::from(height) > MAX_SAMPLES {
        return Err(Failure::limit("JPEG image exceeds the pixel limit"));
    }
    Ok(Header {
        exif: exif.to_vec(),
        height: u32::from(height),
        width: u32::from(width),
    })
}

#[expect(
    clippy::missing_errors_doc,
    reason = "the TypeScript bindings document the public error contract"
)]
#[expect(
    clippy::missing_inline_in_public_items,
    reason = "release LTO chooses inlining across the internal Rust boundary"
)]
pub fn jpeg_pixels(bytes: &[u8], minimum: [u32; 2], rows: [u32; 2]) -> Outcome<Pixels> {
    let header = jpeg_header(bytes)?;
    let decoder = Decoder::photo(bytes)
        .ok_or_else(|| Failure::request("JPEG tables or frame are corrupt or unsupported"))?;
    let planes: Vec<Plane> = decoder.frame.planes().collect();
    let luma = Plane {
        height: decoder.frame.height,
        horizontal: planes
            .iter()
            .map(|plane| plane.horizontal)
            .max()
            .unwrap_or(1),
        vertical: planes.iter().map(|plane| plane.vertical).max().unwrap_or(1),
        width: decoder.frame.width,
    };
    if [luma.width, luma.height] != [header.width, header.height].map(widen) {
        return Err(Failure::request("JPEG frame disagrees with its header"));
    }
    let side = dct_side(luma, minimum);
    let width = (luma.width * side).div_ceil(8);
    let height = (luma.height * side).div_ceil(8);
    if u64::try_from(width * height).unwrap_or(u64::MAX) > MAX_PIXELS {
        return Err(Failure::limit("JPEG output exceeds the pixel limit"));
    }
    if decoder.buffered() {
        let units =
            luma.width.div_ceil(luma.horizontal * 8) * luma.height.div_ceil(luma.vertical * 8);
        let per_unit: usize = planes
            .iter()
            .map(|plane| plane.horizontal * plane.vertical)
            .sum();
        if units * per_unit > MAX_PHOTO_BLOCKS {
            return Err(Failure::limit(
                "progressive JPEG exceeds the coefficient memory limit",
            ));
        }
    }
    let color = color(&decoder, planes.len());
    let channels: u8 = if color == Color::Gray { 1 } else { 3 };
    let exif = decoder.exif().unwrap_or_default().to_vec();
    let icc = icc_profile(decoder.icc());
    let mut lanes: Vec<Channel> = planes
        .iter()
        .map(|&plane| Channel::new(plane, luma, side))
        .collect();
    let [start, end] = rows.map(|row| widen(row).min(luma.height));
    let top = (start * side / 8).min(height - 1);
    let bottom = (end * side).div_ceil(8).clamp(top + 1, height);
    let band = luma.vertical * side;
    let first_band = (top / band).saturating_sub(1);
    let row_len = width * usize::from(channels);
    let mut samples = vec![0; row_len * (bottom - top)];
    let mut written = 0;
    let mut current = 0;
    let finished = decoder.decode(|event| {
        match event {
            RowEvent::Block {
                block,
                index,
                quant,
                x,
                y,
            } => {
                if current >= first_band {
                    lanes.get_mut(index)?.block(x, y, block, quant)?;
                }
            }
            RowEvent::End(row) => {
                for lane in &mut lanes {
                    lane.end(row);
                }
                current = row + 1;
                while written < bottom && lanes.iter().all(|lane| lane.ready(written)) {
                    if written >= top {
                        for lane in &mut lanes {
                            lane.fill(written)?;
                        }
                        let out = samples
                            .get_mut((written - top) * row_len..)?
                            .get_mut(..row_len)?;
                        convert(color, &lanes, out);
                    }
                    written += 1;
                }
                if written >= bottom {
                    return None;
                }
                for lane in &mut lanes {
                    lane.trim(written);
                }
            }
        }
        Some(())
    });
    if finished.is_none() && written < bottom {
        return Err(Failure::request(
            "JPEG entropy data is corrupt or truncated",
        ));
    }
    if written != bottom {
        return Err(Failure::request("JPEG image ended before its last row"));
    }
    let narrow = |value: usize| {
        u32::try_from(value).map_err(|_overflow| Failure::limit("JPEG is too large"))
    };
    Ok(Pixels {
        channels,
        exif,
        full_height: narrow(height)?,
        height: narrow(bottom - top)?,
        icc,
        samples,
        top: narrow(top)?,
        width: narrow(width)?,
    })
}

#[expect(
    clippy::missing_errors_doc,
    reason = "the TypeScript bindings document the public error contract"
)]
#[expect(
    clippy::missing_inline_in_public_items,
    reason = "release LTO chooses inlining across the internal Rust boundary"
)]
pub fn png_header(bytes: &[u8]) -> Outcome<Header> {
    let (header, chunks) = png_chunks(bytes)?;
    Ok(Header {
        exif: png_exif(&chunks),
        height: header.height,
        width: header.width,
    })
}

#[expect(
    clippy::missing_errors_doc,
    reason = "the TypeScript bindings document the public error contract"
)]
#[expect(
    clippy::missing_inline_in_public_items,
    reason = "release LTO chooses inlining across the internal Rust boundary"
)]
pub fn png_pixels(bytes: &[u8]) -> Outcome<Pixels> {
    let (header, chunks) = png_chunks(bytes)?;
    let expected = header.inflated_len();
    if expected > MAX_INFLATED {
        return Err(Failure::limit("PNG image exceeds the decoded size limit"));
    }
    let inflated = usize::try_from(expected)
        .map_err(|_overflow| Failure::limit("PNG image exceeds the decoded size limit"))?;
    let alpha = matches!(header.color, 4 | 6) || chunks.transparency != Transparency::None;
    let color_channels: usize = if matches!(header.color, 0 | 4) { 1 } else { 3 };
    let channels = color_channels + usize::from(alpha);
    let width = usize::try_from(header.width)
        .map_err(|_overflow| Failure::limit("PNG image is too wide"))?;
    let height = usize::try_from(header.height)
        .map_err(|_overflow| Failure::limit("PNG image is too tall"))?;
    let joined;
    let compressed: &[u8] = match chunks.idat.as_slice() {
        [single] => single,
        [] => return Err(Failure::request("PNG image has no data")),
        parts => {
            joined = parts.concat();
            &joined
        }
    };
    let mut data = inflate(compressed, inflated).map_err(|_inflate_failure| {
        Failure::request("PNG image data is corrupt or exceeds its scanlines")
    })?;
    if data.len() != inflated {
        return Err(Failure::request("PNG image data is truncated"));
    }
    let rows = PngRows {
        channels,
        color: header.color,
        depth: header.depth,
        palette: chunks.palette,
        palette_alpha: chunks.palette_alpha,
        samples: usize::try_from(header.channels).unwrap_or(4),
        transparency: chunks.transparency,
    };
    let mut samples = vec![0; width * height * channels];
    let passes: &[[u32; 4]] = if header.interlaced {
        &ADAM7
    } else {
        &[[0, 0, 1, 1]]
    };
    let mut offset = 0;
    let mut line = Vec::new();
    for &[start_x, start_y, step_x, step_y] in passes {
        let pass_width = png_core::extent(header.width, start_x, step_x);
        let pass_height = png_core::extent(header.height, start_y, step_y);
        let length = usize::try_from(header.filtered_len(pass_width, pass_height))
            .map_err(|_overflow| Failure::limit("PNG pass is too large"))?;
        let pass = data
            .get_mut(offset..offset + length)
            .ok_or_else(|| Failure::request("PNG image data is truncated"))?;
        offset += length;
        if length == 0 {
            continue;
        }
        png_core::unfilter(pass, pass_width, &header)?;
        let row_len = length / usize::try_from(pass_height).unwrap_or(usize::MAX).max(1);
        let pass_columns = usize::try_from(pass_width).unwrap_or_default();
        line.resize(pass_columns * channels, 0);
        let [x0, y0, dx, dy] = [start_x, start_y, step_x, step_y]
            .map(|value| usize::try_from(value).unwrap_or_default());
        for (index, row) in pass.chunks_exact(row_len).enumerate() {
            rows.row(&row[1..], &mut line);
            let y = y0 + index * dy;
            if dx == 1 {
                samples[y * width * channels..][..line.len()].copy_from_slice(&line);
            } else {
                for (column, pixel) in line.chunks_exact(channels).enumerate() {
                    let at = (y * width + x0 + column * dx) * channels;
                    samples[at..at + channels].copy_from_slice(pixel);
                }
            }
        }
    }
    Ok(Pixels {
        channels: u8::try_from(channels).unwrap_or(4),
        exif: png_exif(&chunks),
        full_height: header.height,
        height: header.height,
        icc: png_icc(chunks.icc),
        samples,
        top: 0,
        width: header.width,
    })
}

fn dct_side(luma: Plane, minimum: [u32; 2]) -> usize {
    let reaches = |length: usize, side: usize, wanted: u32| {
        u64::try_from((length * side).div_ceil(8)).unwrap_or(u64::MAX) >= u64::from(wanted)
    };
    [1, 2, 4, 6]
        .into_iter()
        .find(|&side| {
            reaches(luma.width, side, minimum[0]) && reaches(luma.height, side, minimum[1])
        })
        .unwrap_or(8)
}

fn png_chunks(bytes: &[u8]) -> Outcome<(png_core::Header, Chunks<'_>)> {
    if bytes.get(..8) != Some(SIGNATURE.as_slice()) {
        return Err(Failure::request("not a PNG image"));
    }
    let header = png_core::header(bytes, MAX_PIXELS)?;
    let chunks = png_core::chunks(bytes, &header)?;
    Ok((header, chunks))
}

fn png_exif(chunks: &Chunks<'_>) -> Vec<u8> {
    chunks
        .exif
        .strip_prefix(EXIF)
        .unwrap_or(chunks.exif)
        .to_vec()
}

fn png_icc(chunk: &[u8]) -> Vec<u8> {
    let Some(name) = chunk.iter().position(|&byte| byte == 0) else {
        return Vec::new();
    };
    match chunk.get(name + 1..) {
        Some([0, compressed @ ..]) => inflate(compressed, MAX_ICC).unwrap_or_default(),
        _ => Vec::new(),
    }
}

fn color(decoder: &Decoder<'_>, components: usize) -> Color {
    let (adobe, jfif) = decoder.markers();
    match components {
        1 => Color::Gray,
        3 => {
            let rgb = if jfif {
                false
            } else if let Some(transform) = adobe {
                transform == 0
            } else {
                decoder.component_ids().eq(*b"RGB")
            };
            if rgb { Color::Rgb } else { Color::YCbCr }
        }
        _ => match adobe {
            Some(0) | None => Color::Cmyk,
            Some(_) => Color::Ycck,
        },
    }
}

fn convert(color: Color, lanes: &[Channel], out: &mut [u8]) {
    let line = |index: usize| {
        lanes
            .get(index)
            .map_or(&[][..], |lane| lane.line.as_slice())
    };
    let [first, second, third, fourth] = [line(0), line(1), line(2), line(3)];
    match color {
        Color::Gray => {
            let width = out.len();
            out.copy_from_slice(&first[..width]);
        }
        Color::Rgb => {
            for (pixel, ((&red, &green), &blue)) in out
                .as_chunks_mut::<3>()
                .0
                .iter_mut()
                .zip(first.iter().zip(second).zip(third))
            {
                *pixel = [red, green, blue];
            }
        }
        Color::YCbCr => {
            for (pixel, ((&luma, &blue), &red)) in out
                .as_chunks_mut::<3>()
                .0
                .iter_mut()
                .zip(first.iter().zip(second).zip(third))
            {
                *pixel = YCC.rgb(luma, blue, red);
            }
        }
        Color::Cmyk | Color::Ycck => {
            for (pixel, (((&one, &two), &three), &key)) in out
                .as_chunks_mut::<3>()
                .0
                .iter_mut()
                .zip(first.iter().zip(second).zip(third).zip(fourth))
            {
                let inks = if color == Color::Ycck {
                    YCC.rgb(one, two, three).map(|value| !value)
                } else {
                    [one, two, three]
                };
                for (target, ink) in pixel.iter_mut().zip(inks) {
                    *target = narrow((u16::from(ink) * u16::from(key) + 127) / 255);
                }
            }
        }
    }
}

fn icc_profile(chunks: &[&[u8]]) -> Vec<u8> {
    let mut parts: Vec<(u8, u8, &[u8])> = chunks
        .iter()
        .filter_map(|chunk| match chunk.strip_prefix(ICC)? {
            [sequence, count, data @ ..] => Some((*sequence, *count, data)),
            _ => None,
        })
        .collect();
    sort_total(&mut parts, &|left, right| left.0.cmp(&right.0));
    let complete = parts.len() == chunks.len()
        && parts
            .iter()
            .zip(1_usize..)
            .all(|(&(sequence, count, _), expected)| {
                usize::from(sequence) == expected && usize::from(count) == chunks.len()
            });
    if complete {
        parts
            .into_iter()
            .flat_map(|(_, _, data)| data)
            .copied()
            .collect()
    } else {
        Vec::new()
    }
}

fn idct(side: usize, block: &Block, quant: &[u8; 64]) -> Option<[u8; 144]> {
    let widen = |samples: [u8; 64]| {
        let mut wide = [0; 144];
        wide[..64].copy_from_slice(&samples);
        wide
    };
    match side {
        1 => inverse_eighth(block, quant).map(widen),
        2 => inverse_quarter(block, quant).map(widen),
        4 => inverse_half(block, quant).map(widen),
        6 => inverse_six(block, quant),
        8 => inverse(block, quant).map(widen),
        12 => inverse_twelve(block, quant),
        _ => None,
    }
}

fn spread(line: &mut [u8], sums: &[u16], bias: [u16; 2], shift: u32) {
    let last = sums.len().saturating_sub(1);
    let [left_bias, right_bias] = bias;
    for (index, (pair, &sum)) in line.as_chunks_mut::<2>().0.iter_mut().zip(sums).enumerate() {
        let left = sums[index.saturating_sub(1)];
        let right = sums[(index + 1).min(last)];
        *pair = [
            narrow((sum * 3 + left + left_bias) >> shift),
            narrow((sum * 3 + right + right_bias) >> shift),
        ];
    }
}

fn raw_sample(row: &[u8], index: usize, depth: u8) -> u16 {
    match depth {
        16 => {
            let high = row.get(index * 2).copied().unwrap_or_default();
            let low = row.get(index * 2 + 1).copied().unwrap_or_default();
            u16::from_be_bytes([high, low])
        }
        8 => u16::from(row.get(index).copied().unwrap_or_default()),
        _ => {
            let bit = index * usize::from(depth);
            let byte = row.get(bit / 8).copied().unwrap_or_default();
            let shift = 8 - u32::try_from(bit % 8).unwrap_or_default() - u32::from(depth);
            u16::from((byte >> shift) & (u8::MAX >> (8 - u32::from(depth))))
        }
    }
}

fn reduce(value: u16, depth: u8) -> u8 {
    match depth {
        16 => narrow16((u32::from(value) * 255 + 32_895) >> 16_u32),
        8 => narrow(value),
        4 => narrow(value * 17),
        2 => narrow(value * 85),
        _ => narrow(value * 255),
    }
}

fn narrow(value: u16) -> u8 {
    u8::try_from(value).unwrap_or(u8::MAX)
}

fn narrow16(value: u32) -> u8 {
    u8::try_from(value).unwrap_or(u8::MAX)
}

fn clamp(value: i32) -> u8 {
    u8::try_from(value.clamp(0, 255)).unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use core::str;
    use std::fs;
    use std::io::{ErrorKind, Write as _};
    use std::process::{Command, Stdio};
    use std::thread;
    use std::time::Instant;

    use super::*;
    use crate::failure::FailureCode;
    use crate::jpeg_decode::ColorTransform;
    use crate::jpeg_transcode::transcode;

    const ALL_ROWS: [u32; 2] = [0, u32::MAX];
    const FULL: [u32; 2] = [u32::MAX, u32::MAX];
    const ICC_FILE: &str =
        "/usr/share/blender/5.3/datafiles/colormanagement/icc/srgb_p3d65_display.icc";
    const PNG_CASES: [(&[&str], &[&str], [u8; 3]); 18] = [
        (
            &["-colorspace", "gray", "-threshold", "50%"],
            &["-define", "png:color-type=0", "-define", "png:bit-depth=1"],
            [0, 1, 0],
        ),
        (
            &["-colorspace", "gray", "-posterize", "4"],
            &["-define", "png:color-type=0", "-define", "png:bit-depth=2"],
            [0, 2, 0],
        ),
        (
            &["-colorspace", "gray", "-posterize", "4"],
            &[
                "-define",
                "png:color-type=0",
                "-define",
                "png:bit-depth=2",
                "-interlace",
                "PNG",
            ],
            [0, 2, 1],
        ),
        (
            &["-colorspace", "gray", "-posterize", "16"],
            &["-define", "png:color-type=0", "-define", "png:bit-depth=4"],
            [0, 4, 0],
        ),
        (
            &["-colorspace", "gray"],
            &["-define", "png:color-type=0", "-define", "png:bit-depth=8"],
            [0, 8, 0],
        ),
        (
            &["-depth", "16", "-blur", "0x1.5", "-colorspace", "gray"],
            &["-define", "png:color-type=0", "-define", "png:bit-depth=16"],
            [0, 16, 0],
        ),
        (&[], &["-define", "png:color-type=2"], [2, 8, 0]),
        (
            &[],
            &["-define", "png:color-type=2", "-interlace", "PNG"],
            [2, 8, 1],
        ),
        (
            &["-depth", "16", "-blur", "0x1.5"],
            &["-define", "png:color-type=2", "-define", "png:bit-depth=16"],
            [2, 16, 0],
        ),
        (
            &["-colors", "2"],
            &["-define", "png:bit-depth=1", "-define", "png:color-type=3"],
            [3, 1, 0],
        ),
        (
            &["-colors", "4"],
            &["-define", "png:bit-depth=2", "-define", "png:color-type=3"],
            [3, 2, 0],
        ),
        (
            &["-colors", "16"],
            &[
                "-define",
                "png:bit-depth=4",
                "-define",
                "png:color-type=3",
                "-interlace",
                "PNG",
            ],
            [3, 4, 1],
        ),
        (
            &["-colors", "200"],
            &["-define", "png:bit-depth=8", "-define", "png:color-type=3"],
            [3, 8, 0],
        ),
        (
            &["-colorspace", "gray"],
            &["-define", "png:color-type=4"],
            [4, 8, 0],
        ),
        (
            &["-depth", "16", "-blur", "0x1.5", "-colorspace", "gray"],
            &["-define", "png:color-type=4", "-define", "png:bit-depth=16"],
            [4, 16, 0],
        ),
        (&[], &["-define", "png:color-type=6"], [6, 8, 0]),
        (
            &["-depth", "16", "-blur", "0x1.5"],
            &[
                "-define",
                "png:color-type=6",
                "-define",
                "png:bit-depth=16",
                "-interlace",
                "PNG",
            ],
            [6, 16, 1],
        ),
        (
            &["-colors", "40"],
            &["-define", "png:color-type=3"],
            [3, 8, 0],
        ),
    ];
    const TIFF: &[u8] = b"MM\x00\x2a\x00\x00\x00\x08\x00\x01\x01\x12\x00\x03\x00\x00\x00\x01\x00\x06\x00\x00\x00\x00\x00\x00";
    const VECTORS: [Vector; 6] = [
        Vector {
            bytes: include_bytes!("../tests/fixtures/photo/cmyk.jpg"),
            channels: 3,
            checksum: 0x3383_73a2_2347_337f,
            name: "cmyk.jpg",
            size: [24, 16],
        },
        Vector {
            bytes: include_bytes!("../tests/fixtures/photo/ycck.jpg"),
            channels: 3,
            checksum: 0xeca1_a8b9_fe79_bf00,
            name: "ycck.jpg",
            size: [24, 16],
        },
        Vector {
            bytes: include_bytes!("../tests/fixtures/photo/progressive.jpg"),
            channels: 3,
            checksum: 0xdcdf_c84c_1fb0_125c,
            name: "progressive.jpg",
            size: [37, 23],
        },
        Vector {
            bytes: include_bytes!("../tests/fixtures/photo/exif_icc.jpg"),
            channels: 3,
            checksum: 0x466b_8f21_5827_c72c,
            name: "exif_icc.jpg",
            size: [24, 16],
        },
        Vector {
            bytes: include_bytes!("../tests/fixtures/photo/rgba16_interlaced.png"),
            channels: 4,
            checksum: 0x01f4_2567_8530_090d,
            name: "rgba16_interlaced.png",
            size: [24, 16],
        },
        Vector {
            bytes: include_bytes!("../tests/fixtures/photo/palette.png"),
            channels: 4,
            checksum: 0x10a7_f90b_1c54_53c0,
            name: "palette.png",
            size: [24, 16],
        },
    ];

    struct Vector {
        bytes: &'static [u8],
        channels: u8,
        checksum: u64,
        name: &'static str,
        size: [u32; 2],
    }

    impl Vector {
        fn header(&self) -> Outcome<Header> {
            if self.bytes.starts_with(&SIGNATURE) {
                png_header(self.bytes)
            } else {
                jpeg_header(self.bytes)
            }
        }

        fn pixels(&self) -> Outcome<Pixels> {
            decode(self.bytes, FULL)
        }
    }

    fn decode(bytes: &[u8], minimum: [u32; 2]) -> Outcome<Pixels> {
        if bytes.starts_with(&SIGNATURE) {
            png_pixels(bytes)
        } else {
            jpeg_pixels(bytes, minimum, ALL_ROWS)
        }
    }

    fn fnv(bytes: &[u8]) -> u64 {
        bytes.iter().fold(0xcbf2_9ce4_8422_2325_u64, |hash, &byte| {
            (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
        })
    }

    fn crc32(bytes: &[u8]) -> u32 {
        let mut crc = u32::MAX;
        for &byte in bytes {
            crc ^= u32::from(byte);
            for _ in 0_u32..8 {
                crc = if crc & 1 == 1 {
                    (crc >> 1_u32) ^ 0xEDB8_8320
                } else {
                    crc >> 1_u32
                };
            }
        }
        !crc
    }

    fn with_chunk(png: &[u8], kind: [u8; 4], body: &[u8]) -> Vec<u8> {
        let mut out = png[..33].to_vec();
        out.extend_from_slice(&u32::try_from(body.len()).unwrap().to_be_bytes());
        let mut tagged = kind.to_vec();
        tagged.extend_from_slice(body);
        out.extend_from_slice(&tagged);
        out.extend_from_slice(&crc32(&tagged).to_be_bytes());
        out.extend_from_slice(&png[33..]);
        out
    }

    fn without_segments(jpeg: &[u8], codes: &[u8]) -> Vec<u8> {
        let mut out = jpeg[..2].to_vec();
        let mut data = &jpeg[2..];
        loop {
            let start = data;
            let code = marker(&mut data).unwrap();
            let _body: &[u8] = segment(&mut data).unwrap();
            if !codes.contains(&code) {
                out.extend_from_slice(&start[..start.len() - data.len()]);
            }
            if code == 0xDA {
                out.extend_from_slice(data);
                return out;
            }
        }
    }

    fn photo(width: usize, height: usize) -> Vec<u8> {
        let mut ppm = format!("P6\n{width} {height}\n255\n").into_bytes();
        let mut seed = 12_345_u32;
        for y in 0..height {
            for x in 0..width {
                seed = seed.wrapping_mul(1_103_515_245).wrapping_add(12_345) & 0x7fff_ffff;
                let noise = i32::try_from((seed >> 16_u32) % 25).unwrap() - 12_i32;
                let edge = if (x / 23 + y / 17) % 2 == 0 {
                    40_i32
                } else {
                    -40_i32
                };
                let wave = i32::try_from((x * 7 + y * 3) % 97).unwrap() - 48_i32;
                let ring = i32::try_from((x * x + y * y) / 7 % 113).unwrap() - 56_i32;
                let ramp = i32::try_from(150 * y / height).unwrap();
                for value in [
                    128_i32 + wave + noise + edge,
                    60_i32 + ramp + noise,
                    128_i32 + ring - noise - edge / 2_i32,
                ] {
                    ppm.push(u8::try_from(value.clamp(0_i32, 255_i32)).unwrap());
                }
            }
        }
        ppm
    }

    fn oracle(tool: &str, args: &[&str], bytes: &[u8]) -> Option<Vec<u8>> {
        let mut child = match Command::new(tool)
            .args(args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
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
            assert!(
                output.status.success(),
                "{tool} {args:?}: {:?}",
                output.status
            );
            Some(output.stdout)
        })
    }

    fn pnm(bytes: &[u8]) -> ([u32; 2], u8, &[u8]) {
        let mut fields = Vec::new();
        let mut at = 0;
        while fields.len() < 4 {
            while bytes[at].is_ascii_whitespace() {
                at += 1;
            }
            let start = at;
            while !bytes[at].is_ascii_whitespace() {
                at += 1;
            }
            fields.push(str::from_utf8(&bytes[start..at]).unwrap().to_owned());
        }
        let channels = if fields[0] == "P5" { 1 } else { 3 };
        (
            [fields[1].parse().unwrap(), fields[2].parse().unwrap()],
            channels,
            &bytes[at + 1..],
        )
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
        if squared == 0.0_f64 {
            return f64::INFINITY;
        }
        (65_025.0_f64 * f64::from(u32::try_from(left.len()).unwrap()) / squared).log10() * 10.0_f64
    }

    fn against_djpeg(jpeg: &[u8], scale: usize) -> Option<f64> {
        let fraction = format!("{scale}/8");
        let reference = oracle("djpeg", &["-pnm", "-scale", &fraction], jpeg)?;
        let (size, channels, samples) = pnm(&reference);
        let pixels = jpeg_pixels(jpeg, if scale == 8 { FULL } else { size }, ALL_ROWS).unwrap();
        assert_eq!([pixels.width, pixels.height], size, "scale {scale}");
        assert_eq!(pixels.channels, channels);
        Some(psnr(&pixels.samples, samples))
    }

    fn against_magick(bytes: &[u8], pixels: &Pixels) -> Option<f64> {
        let format = match pixels.channels {
            1 => "gray:-",
            2 => "graya:-",
            3 => "rgb:-",
            _ => "rgba:-",
        };
        let reference = oracle("magick", &["-", "-depth", "8", format], bytes)?;
        Some(psnr(&pixels.samples, &reference))
    }

    #[test]
    fn committed_vectors_decode_to_known_checksums() {
        let mut actual = Vec::new();
        for vector in &VECTORS {
            let header = vector.header().unwrap();
            let pixels = vector.pixels().unwrap();
            assert_eq!(
                [header.width, header.height],
                vector.size,
                "{}",
                vector.name
            );
            assert_eq!(
                [pixels.width, pixels.height],
                vector.size,
                "{}",
                vector.name
            );
            assert_eq!(pixels.channels, vector.channels, "{}", vector.name);
            assert_eq!(header.exif, pixels.exif, "{}", vector.name);
            actual.push((vector.name, fnv(&pixels.samples)));
        }
        let expected: Vec<(&str, u64)> = VECTORS
            .iter()
            .map(|vector| (vector.name, vector.checksum))
            .collect();
        assert_eq!(actual, expected);
    }

    #[test]
    fn exif_and_split_icc_profiles_are_extracted() {
        let jpeg = &VECTORS[3];
        let png = &VECTORS[4];
        let from_jpeg = jpeg.pixels().unwrap();
        let from_png = png.pixels().unwrap();
        assert_eq!(from_jpeg.exif, TIFF);
        assert_eq!(from_png.exif, TIFF);
        assert_eq!(png.header().unwrap().exif, TIFF);
        assert_eq!(from_jpeg.icc.len(), 480);
        assert_eq!(from_jpeg.icc, from_png.icc);
        assert_eq!(&from_jpeg.icc[36..40], b"acsp");
        if let Ok(profile) = fs::read(ICC_FILE) {
            assert_eq!(from_jpeg.icc, profile);
        }
        let bare = without_segments(jpeg.bytes, &[0xE1, 0xE2]);
        let plain = jpeg_pixels(&bare, FULL, ALL_ROWS).unwrap();
        assert_eq!(plain.samples, from_jpeg.samples);
        assert!(plain.exif.is_empty() && plain.icc.is_empty());
        let mut broken = without_segments(jpeg.bytes, &[0xE1]);
        let first = broken
            .windows(ICC.len())
            .position(|window| window == ICC)
            .unwrap();
        broken[first + ICC.len() + 1] = 3;
        assert_eq!(
            jpeg_pixels(&broken, FULL, ALL_ROWS).unwrap().icc,
            Vec::<u8>::new()
        );
        let prefixed = with_chunk(VECTORS[5].bytes, *b"eXIf", &[EXIF, TIFF].concat());
        assert_eq!(png_pixels(&prefixed).unwrap().exif, TIFF);
    }

    #[test]
    fn transcoder_keeps_rejecting_exif_and_cmyk() {
        let exif = VECTORS[3].bytes;
        assert!(Decoder::new(exif, ColorTransform::YCbCr).is_none());
        let mut padded = exif.to_vec();
        padded.resize(2048, 0);
        assert!(
            transcode(
                &padded,
                3,
                (24, 16),
                (12, 8),
                Some(80),
                ColorTransform::YCbCr
            )
            .is_none()
        );
        let stripped = without_segments(exif, &[0xE1, 0xE2]);
        assert!(Decoder::new(&stripped, ColorTransform::YCbCr).is_some());
        for vector in &VECTORS[..2] {
            assert!(Decoder::new(vector.bytes, ColorTransform::YCbCr).is_none());
            assert!(Decoder::new(vector.bytes, ColorTransform::Untransformed).is_none());
            assert!(Decoder::photo(vector.bytes).is_some());
        }
    }

    #[test]
    fn minimum_picks_the_smallest_sufficient_dct_scale() {
        let jpeg = VECTORS[2].bytes;
        for (minimum, size) in [
            ([0, 0], [5_u32, 3_u32]),
            ([5, 3], [5, 3]),
            ([6, 1], [10, 6]),
            ([10, 6], [10, 6]),
            ([0, 7], [19, 12]),
            ([11, 0], [19, 12]),
            ([20, 0], [28, 18]),
            ([29, 0], [37, 23]),
            ([37, 23], [37, 23]),
            ([38, 0], [37, 23]),
            (FULL, [37, 23]),
        ] {
            let pixels = jpeg_pixels(jpeg, minimum, ALL_ROWS).unwrap();
            assert_eq!([pixels.width, pixels.height], size, "{minimum:?}");
            assert_eq!(
                pixels.samples.len(),
                usize::try_from(size[0] * size[1] * 3).unwrap()
            );
        }
    }

    #[test]
    fn row_windows_match_the_full_decode() {
        let ppm = photo(97, 211);
        let codings: [&[&str]; 4] = [
            &["-sample", "2x2"],
            &["-sample", "1x1", "-progressive"],
            &["-sample", "2x1", "-restart", "1"],
            &["-grayscale"],
        ];
        for coding in codings {
            let mut args = coding.to_vec();
            args.extend_from_slice(&["-quality", "90"]);
            let Some(jpeg) = oracle("cjpeg", &args, &ppm) else {
                return;
            };
            for minimum in [FULL, [25, 0], [49, 0]] {
                let full = jpeg_pixels(&jpeg, minimum, ALL_ROWS).unwrap();
                assert_eq!([full.top, full.full_height], [0, full.height]);
                for rows in [
                    [0, 1],
                    [0, 40],
                    [37, 90],
                    [100, 211],
                    [210, 400],
                    [500, 600],
                ] {
                    let band = jpeg_pixels(&jpeg, minimum, rows).unwrap();
                    assert_eq!(band.full_height, full.height, "{args:?} {rows:?}");
                    assert!(band.top + band.height <= full.height);
                    let stride = usize::try_from(full.width).unwrap() * usize::from(full.channels);
                    let start = usize::try_from(band.top).unwrap() * stride;
                    assert_eq!(
                        band.samples,
                        full.samples[start..start + band.samples.len()],
                        "{args:?} {minimum:?} {rows:?}"
                    );
                }
            }
        }
    }

    #[test]
    fn limits_are_checked_before_allocation() {
        let mut huge = VECTORS[2].bytes.to_vec();
        let sof = huge
            .windows(2)
            .position(|pair| pair == [0xFF, 0xC2])
            .unwrap();
        huge[sof + 5..sof + 9].copy_from_slice(&[0x27, 0x10, 0x27, 0x10]);
        assert_eq!(jpeg_header(&huge).unwrap().width, 10_000);
        assert_eq!(
            jpeg_pixels(&huge, [0, 0], ALL_ROWS).unwrap_err().code,
            FailureCode::LimitExceeded
        );
        huge[sof + 5..sof + 9].fill(0xFF);
        assert_eq!(
            jpeg_header(&huge).unwrap_err().code,
            FailureCode::LimitExceeded
        );
        huge[sof + 5..sof + 9].fill(0);
        assert_eq!(
            jpeg_header(&huge).unwrap_err().code,
            FailureCode::InvalidRequest
        );
        let mut wide = VECTORS[4].bytes.to_vec();
        wide[16..24].copy_from_slice(&[0, 1, 0, 0, 0, 1, 0, 0]);
        assert_eq!(
            png_header(&wide).unwrap_err().code,
            FailureCode::LimitExceeded
        );
        assert_eq!(
            png_pixels(&wide).unwrap_err().code,
            FailureCode::LimitExceeded
        );
        wide[16..24].copy_from_slice(&[0, 0, 0x20, 0, 0, 0, 0x20, 0]);
        assert_eq!(
            png_pixels(&wide).unwrap_err().code,
            FailureCode::LimitExceeded
        );
        for bytes in [&b""[..], b"\xFF\xD8", b"\x89PNG\r\n\x1a\n", b"GIF89a"] {
            drop(jpeg_pixels(bytes, FULL, ALL_ROWS).unwrap_err());
            drop(png_pixels(bytes).unwrap_err());
        }
    }

    #[test]
    fn truncation_and_bit_flips_never_panic() {
        let check = |bytes: &[u8], minimum: [u32; 2]| {
            if let Ok(pixels) = decode(bytes, minimum) {
                let expected =
                    u64::from(pixels.width) * u64::from(pixels.height) * u64::from(pixels.channels);
                assert_eq!(u64::try_from(pixels.samples.len()).unwrap(), expected);
                assert!(expected <= MAX_PIXELS * 4);
            }
            drop(jpeg_header(bytes));
            drop(png_header(bytes));
        };
        for vector in &VECTORS {
            for length in 0..vector.bytes.len() {
                check(&vector.bytes[..length], FULL);
            }
            for offset in 0..vector.bytes.len() {
                for (round, mask) in [0x01_u8, 0x10, 0x80, 0xFF].into_iter().enumerate() {
                    let mut flipped = vector.bytes.to_vec();
                    flipped[offset] ^= mask;
                    let minimum = [[0, 0], [7, 5], FULL, [20, 1]][(offset + round) % 4];
                    check(&flipped, minimum);
                }
            }
        }
    }

    #[test]
    #[expect(
        clippy::print_stderr,
        reason = "reports the measured agreement with the reference decoders"
    )]
    fn committed_vectors_match_reference_decoders() {
        let mut scores = Vec::new();
        for vector in &VECTORS {
            let pixels = vector.pixels().unwrap();
            let Some(score) = against_magick(vector.bytes, &pixels) else {
                return;
            };
            if vector.bytes.starts_with(&SIGNATURE) {
                assert!(score.is_infinite(), "{}: {score:.2} dB", vector.name);
            } else if vector.name.starts_with('c') || vector.name.starts_with('y') {
                assert!(score >= 30.0_f64, "{}: {score:.2} dB", vector.name);
            } else {
                let djpeg = against_djpeg(vector.bytes, 8).unwrap();
                assert!(djpeg >= 45.0_f64, "{}: {djpeg:.2} dB", vector.name);
            }
            scores.push((vector.name, score));
        }
        let mut plain = VECTORS[0].bytes.to_vec();
        let adobe = plain
            .windows(7)
            .position(|window| window.ends_with(b"Adobe"))
            .unwrap();
        plain[adobe - 1] = 0xEF;
        let pixels = jpeg_pixels(&plain, FULL, ALL_ROWS).unwrap();
        let score = against_magick(&plain, &pixels).unwrap();
        assert!(
            score >= 30.0_f64,
            "cmyk without Adobe marker: {score:.2} dB"
        );
        scores.push(("cmyk without Adobe marker", score));
        let report: Vec<String> = scores
            .iter()
            .map(|(name, value)| format!("{name} {value:.2} dB"))
            .collect();
        eprintln!("vectors vs magick: {}", report.join(", "));
    }

    #[test]
    #[expect(
        clippy::print_stderr,
        reason = "reports the measured agreement with the reference decoders"
    )]
    fn jpeg_matches_djpeg_at_every_scale() {
        let samplings = ["1x1", "2x1", "2x2", "1x2"];
        let codings: [&[&str]; 3] = [&[], &["-progressive"], &["-restart", "1"]];
        let mut worst = [f64::INFINITY; 2];
        for [width, height] in [[1, 1], [17, 9], [33, 65], [333, 211]] {
            let ppm = photo(width, height);
            let mut variants: Vec<Vec<&str>> =
                vec![vec!["-grayscale"], vec!["-grayscale", "-progressive"]];
            for sampling in samplings {
                for coding in codings {
                    let mut args = vec!["-sample", sampling];
                    args.extend_from_slice(coding);
                    variants.push(args);
                }
            }
            for mut args in variants {
                args.extend_from_slice(&["-quality", "90"]);
                let Some(jpeg) = oracle("cjpeg", &args, &ppm) else {
                    return;
                };
                let full = against_djpeg(&jpeg, 8).unwrap();
                assert!(full >= 45.0_f64, "{width}x{height} {args:?}: {full:.2} dB");
                worst[0] = worst[0].min(full);
                if width > 30 {
                    for scale in [1, 2, 4, 6] {
                        let reduced = against_djpeg(&jpeg, scale).unwrap();
                        assert!(
                            reduced >= 38.0_f64,
                            "{width}x{height} {args:?} scale {scale}/8: {reduced:.2} dB"
                        );
                        worst[1] = worst[1].min(reduced);
                    }
                }
            }
        }
        eprintln!(
            "djpeg agreement: full {:.2} dB, reduced {:.2} dB",
            worst[0], worst[1]
        );
    }

    #[test]
    #[expect(
        clippy::print_stderr,
        reason = "reports the measured agreement with the reference decoders"
    )]
    fn ycck_matches_imagemagick() {
        let mut worst = f64::INFINITY;
        for [width, height] in [[33, 65], [333, 211]] {
            let ppm = photo(width, height);
            for args in [
                ["-", "-colorspace", "CMYK", "-quality", "92", "jpeg:-"],
                ["-", "-colorspace", "CMYK", "-quality", "75", "jpeg:-"],
            ] {
                let Some(jpeg) = oracle("magick", &args, &ppm) else {
                    return;
                };
                let pixels = jpeg_pixels(&jpeg, FULL, ALL_ROWS).unwrap();
                let score = against_magick(&jpeg, &pixels).unwrap();
                assert!(score >= 30.0_f64, "{width}x{height}: {score:.2} dB");
                worst = worst.min(score);
            }
        }
        eprintln!("ycck vs magick: {worst:.2} dB");
    }

    #[test]
    fn png_matches_imagemagick_exactly() {
        let ppm = photo(61, 37);
        let alpha = [
            "(",
            "+clone",
            "-channel",
            "G",
            "-separate",
            ")",
            "-alpha",
            "off",
            "-compose",
            "CopyOpacity",
            "-composite",
        ];
        for (index, (before, options, [color, depth, interlace])) in
            PNG_CASES.into_iter().enumerate()
        {
            let mut args = vec!["-"];
            args.extend_from_slice(before);
            if matches!(color, 4 | 6) || index == 17 {
                args.extend_from_slice(&alpha);
            }
            args.extend_from_slice(options);
            args.push("png:-");
            let Some(png) = oracle("magick", &args, &ppm) else {
                return;
            };
            assert_eq!(
                [png[24], png[25], png[28]],
                [depth, color, interlace],
                "{args:?}"
            );
            let pixels = png_pixels(&png).unwrap();
            assert_eq!(
                against_magick(&png, &pixels),
                Some(f64::INFINITY),
                "{args:?}"
            );
        }
    }

    #[test]
    fn png_transparency_keys_and_icc_match_imagemagick() {
        let ppm = photo(61, 37);
        let Some(rgb) = oracle(
            "magick",
            &[
                "-",
                "-define",
                "png:color-type=2",
                "-define",
                "png:bit-depth=16",
                "png:-",
            ],
            &ppm,
        ) else {
            return;
        };
        assert_eq!(rgb[24], 16);
        let key = png_pixels(&rgb).unwrap();
        let rgb_key: Vec<u8> = key.samples[..3]
            .iter()
            .flat_map(|&value| [value, value])
            .collect();
        let keyed = with_chunk(&rgb, *b"tRNS", &rgb_key);
        let pixels = png_pixels(&keyed).unwrap();
        assert_eq!(pixels.channels, 4);
        assert_eq!(pixels.samples[3], 0);
        assert_eq!(against_magick(&keyed, &pixels), Some(f64::INFINITY));
        let gray = oracle(
            "magick",
            &[
                "-",
                "-colorspace",
                "gray",
                "-define",
                "png:color-type=0",
                "-define",
                "png:bit-depth=8",
                "png:-",
            ],
            &ppm,
        )
        .unwrap();
        let level = png_pixels(&gray).unwrap().samples[0];
        let keyed_gray = with_chunk(&gray, *b"tRNS", &[0, level]);
        let gray_pixels = png_pixels(&keyed_gray).unwrap();
        assert_eq!((gray_pixels.channels, gray_pixels.samples[1]), (2, 0));
        assert_eq!(
            against_magick(&keyed_gray, &gray_pixels),
            Some(f64::INFINITY)
        );
        if let Ok(profile) = fs::read(ICC_FILE) {
            let path = format!("icc:{ICC_FILE}");
            let tagged = oracle("magick", &["-", "-profile", &path, "png:-"], &ppm).unwrap();
            assert_eq!(png_pixels(&tagged).unwrap().icc, profile);
        }
    }

    #[test]
    #[ignore = "timing measurement, run with --release --ignored --nocapture"]
    #[expect(clippy::print_stderr, reason = "reports the measured decode times")]
    fn large_photo_timing() {
        let ppm = photo(4000, 3000);
        for coding in ["-baseline", "-progressive"] {
            let Some(jpeg) = oracle("cjpeg", &["-quality", "90", "-sample", "2x2", coding], &ppm)
            else {
                return;
            };
            for minimum in [[2480, 354], [1654, 236], FULL] {
                let started = Instant::now();
                let pixels = jpeg_pixels(&jpeg, minimum, ALL_ROWS).unwrap();
                let elapsed = started.elapsed();
                let scale = usize::try_from(pixels.width).unwrap() * 8 / 4000;
                let score = against_djpeg(&jpeg, scale).unwrap();
                eprintln!(
                    "{coding} minimum {}x{}: {}x{} in {:.1} ms, {score:.2} dB vs djpeg",
                    minimum[0],
                    minimum[1],
                    pixels.width,
                    pixels.height,
                    elapsed.as_secs_f64() * 1000.0_f64
                );
            }
        }
    }
}
