use alloc::collections::BTreeMap;
use signature_kit_pdf_core::{
    deflate::zlib_compress,
    failure::{Failure, Outcome},
    num::widen,
    photo as codec, photo_encode,
    write::Composition,
};

use crate::spec::Reader;
use crate::{photo_adjust as adjust, photo_exif as exif, photo_icc as icc, webp};

pub(crate) const MAX_PIXELS: u64 = 64 * 1024 * 1024;
pub(crate) const MAX_SIDE: u32 = 30_000;
const MAX_OUTPUT_PIXELS: f64 = 16_000_000.0;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Format {
    Jpeg,
    Png,
    Webp,
}

impl Format {
    pub(crate) fn sniff(bytes: &[u8]) -> Option<Self> {
        if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
            Some(Self::Jpeg)
        } else if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
            Some(Self::Png)
        } else if bytes.get(..4) == Some(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
            Some(Self::Webp)
        } else {
            None
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Layout {
    Gray,
    GrayAlpha,
    Rgb,
    Rgba,
}

impl Layout {
    pub(crate) const fn alpha(self) -> bool {
        matches!(self, Self::GrayAlpha | Self::Rgba)
    }

    pub(crate) const fn channels(self) -> usize {
        match self {
            Self::Gray => 1,
            Self::GrayAlpha => 2,
            Self::Rgb => 3,
            Self::Rgba => 4,
        }
    }

    const fn from_channels(channels: u8) -> Option<Self> {
        match channels {
            1 => Some(Self::Gray),
            2 => Some(Self::GrayAlpha),
            3 => Some(Self::Rgb),
            4 => Some(Self::Rgba),
            _ => None,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Raster {
    pub(crate) height: u32,
    pub(crate) layout: Layout,
    pub(crate) samples: Vec<u8>,
    pub(crate) width: u32,
}

impl Raster {
    fn crop(&self, origin: [u32; 2], size: [u32; 2]) -> Outcome<Self> {
        let channels = self.layout.channels();
        let [x, y] = origin.map(widen);
        let [width, height] = size.map(widen);
        let stride = widen(self.width).saturating_mul(channels);
        if [x.saturating_add(width), y.saturating_add(height)]
            .iter()
            .zip([self.width, self.height])
            .any(|(&end, limit)| end > widen(limit))
            || width == 0
            || height == 0
        {
            return Err(Failure::request("Photo crop falls outside the image"));
        }
        if origin == [0, 0] && size == [self.width, self.height] {
            return Ok(self.clone());
        }
        let row = width.saturating_mul(channels);
        let mut samples = Vec::with_capacity(row.saturating_mul(height));
        for line in self.samples.chunks_exact(stride).skip(y).take(height) {
            let start = x.saturating_mul(channels);
            samples.extend_from_slice(
                line.get(start..start.saturating_add(row))
                    .ok_or_else(|| Failure::request("Photo crop falls outside the image"))?,
            );
        }
        Ok(Self {
            height: size[1],
            layout: self.layout,
            samples,
            width: size[0],
        })
    }

    fn resize(self, size: [u32; 2]) -> Outcome<Self> {
        if size == [self.width, self.height] {
            return Ok(self);
        }
        let samples = photo_encode::resize(
            &self.samples,
            self.layout.channels(),
            [self.width, self.height],
            size,
        )?;
        Ok(Self {
            height: size[1],
            layout: self.layout,
            samples,
            width: size[0],
        })
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Orientation {
    FlipHorizontal,
    FlipVertical,
    Normal,
    Rotate180,
    Rotate270,
    Rotate90,
    Transpose,
    Transverse,
}

impl Orientation {
    const fn swaps(self) -> bool {
        matches!(
            self,
            Self::Rotate90 | Self::Rotate270 | Self::Transpose | Self::Transverse
        )
    }
}

#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Adjustments {
    pub(crate) blur: f64,
    pub(crate) brightness: f64,
    pub(crate) contrast: f64,
    pub(crate) curve: Vec<[f64; 2]>,
    pub(crate) edges: f64,
    pub(crate) exposure: f64,
    pub(crate) gamma: f64,
    pub(crate) grayscale: bool,
    pub(crate) levels: [f64; 2],
    pub(crate) posterize: u8,
    pub(crate) saturation: f64,
    pub(crate) sharpen: [f64; 2],
    pub(crate) tone: Vec<u32>,
    pub(crate) vignette: [f64; 2],
}

impl Default for Adjustments {
    fn default() -> Self {
        Self {
            blur: 0.0,
            brightness: 0.0,
            contrast: 0.0,
            curve: Vec::new(),
            edges: 0.0,
            exposure: 0.0,
            gamma: 1.0,
            grayscale: false,
            levels: [0.0, 1.0],
            posterize: 0,
            saturation: 0.0,
            sharpen: [0.0, 1.0],
            tone: Vec::new(),
            vignette: [0.0, 0.5],
        }
    }
}

#[derive(Debug)]
pub(crate) struct Photo {
    pub(crate) adjustments: Adjustments,
    pub(crate) cover: bool,
    pub(crate) dpi: f64,
    pub(crate) focus: [f64; 2],
    pub(crate) quality: u8,
    pub(crate) source: u32,
}

impl Photo {
    pub(crate) const fn source(&self) -> u32 {
        self.source
    }
}

#[derive(Debug)]
pub(crate) struct Source<'data> {
    bytes: &'data [u8],
    format: Format,
    orientation: Orientation,
    stored: [u32; 2],
}

impl<'data> Source<'data> {
    fn decode(&self, minimum: [u32; 2]) -> Outcome<Raster> {
        let stored_minimum = if self.orientation.swaps() {
            [minimum[1], minimum[0]]
        } else {
            minimum
        };
        let (raster, profile) = match self.format {
            Format::Jpeg => pixels(codec::jpeg_pixels(self.bytes, stored_minimum)?)?,
            Format::Png => pixels(codec::png_pixels(self.bytes)?)?,
            Format::Webp => {
                let decoded = webp::decode(self.bytes)?;
                (decoded.raster, decoded.icc.to_vec())
            }
        };
        let mut oriented = exif::orient(raster, self.orientation);
        icc::to_srgb(&mut oriented, &profile);
        Ok(oriented)
    }

    pub(crate) fn probe(bytes: &'data [u8]) -> Outcome<Self> {
        let format =
            Format::sniff(bytes).ok_or_else(|| Failure::request("Unsupported photo format"))?;
        let (stored, orientation) = match format {
            Format::Jpeg => {
                let header = codec::jpeg_header(bytes)?;
                (
                    [header.width, header.height],
                    exif::orientation(&header.exif),
                )
            }
            Format::Png => {
                let header = codec::png_header(bytes)?;
                (
                    [header.width, header.height],
                    exif::orientation(&header.exif),
                )
            }
            Format::Webp => {
                let header = webp::header(bytes)?;
                (
                    [header.width, header.height],
                    exif::orientation(webp_exif(bytes)),
                )
            }
        };
        let [width, height] = stored;
        if width == 0
            || height == 0
            || width.max(height) > MAX_SIDE
            || u64::from(width).saturating_mul(u64::from(height)) > MAX_PIXELS
        {
            return Err(Failure::limit("Photo exceeds the pixel limit"));
        }
        Ok(Self {
            bytes,
            format,
            orientation,
            stored,
        })
    }

    pub(crate) const fn size(&self) -> [u32; 2] {
        let [width, height] = self.stored;
        if self.orientation.swaps() {
            [height, width]
        } else {
            [width, height]
        }
    }
}

#[derive(Debug)]
pub(crate) struct Rendition {
    pub(crate) raster: Raster,
    pub(crate) shown: [f64; 2],
}

pub(crate) fn render(source: &Source<'_>, photo: &Photo, area: [f64; 2]) -> Outcome<Rendition> {
    let [image_width, image_height] = source.size().map(f64::from);
    let [box_width, box_height] = area.map(|side| side.max(0.01_f64));
    let (crop_size, crop_origin, shown) = if photo.cover {
        let scale = (box_width / image_width).max(box_height / image_height);
        let crop = [
            (box_width / scale).min(image_width),
            (box_height / scale).min(image_height),
        ];
        let origin = [
            ((image_width * photo.focus[0]) - crop[0] * 0.5_f64).clamp(0.0, image_width - crop[0]),
            ((image_height * photo.focus[1]) - crop[1] * 0.5_f64)
                .clamp(0.0, image_height - crop[1]),
        ];
        (crop, origin, [box_width, box_height])
    } else {
        let scale = (box_width / image_width).min(box_height / image_height);
        (
            [image_width, image_height],
            [0.0, 0.0],
            [image_width * scale, image_height * scale],
        )
    };
    let pixels_per_point = photo.dpi / 72.0_f64;
    let mut target = [
        (shown[0] * pixels_per_point).min(crop_size[0]),
        (shown[1] * pixels_per_point).min(crop_size[1]),
    ];
    let area_pixels = target[0] * target[1];
    if area_pixels > MAX_OUTPUT_PIXELS {
        let shrink = (MAX_OUTPUT_PIXELS / area_pixels).sqrt();
        target = target.map(|side| side * shrink);
    }
    let target = target.map(|side| pixel_count(side.round().max(1.0_f64)));
    let ratio = [
        f64::from(target[0]) / crop_size[0],
        f64::from(target[1]) / crop_size[1],
    ];
    let minimum = [
        pixel_count((image_width * ratio[0]).ceil()),
        pixel_count((image_height * ratio[1]).ceil()),
    ];
    let decoded = source.decode(minimum)?;
    let scale = [
        f64::from(decoded.width) / image_width,
        f64::from(decoded.height) / image_height,
    ];
    let origin = [
        pixel_count((crop_origin[0] * scale[0]).floor()),
        pixel_count((crop_origin[1] * scale[1]).floor()),
    ];
    let size = [
        pixel_count((crop_size[0] * scale[0]).round())
            .clamp(1, decoded.width.saturating_sub(origin[0]).max(1)),
        pixel_count((crop_size[1] * scale[1]).round())
            .clamp(1, decoded.height.saturating_sub(origin[1]).max(1)),
    ];
    let cropped = decoded.crop(origin, size)?;
    let fitted = [target[0].min(size[0]), target[1].min(size[1])];
    let mut raster = cropped.resize(fitted)?;
    adjust::apply(&mut raster, &photo.adjustments);
    Ok(Rendition { raster, shown })
}

pub(crate) fn write(pdf: &mut Composition, raster: &Raster, quality: u8) -> Outcome<u32> {
    let channels = raster.layout.channels();
    let alpha = raster.layout.alpha()
        && raster
            .samples
            .chunks_exact(channels)
            .any(|pixel| pixel.last() != Some(&u8::MAX));
    let colors = if raster.layout.alpha() {
        let color = channels.saturating_sub(1);
        raster
            .samples
            .chunks_exact(channels)
            .flat_map(|pixel| pixel.get(..color).unwrap_or_default().iter().copied())
            .collect()
    } else {
        raster.samples.clone()
    };
    let color_channels = if matches!(raster.layout, Layout::Gray | Layout::GrayAlpha) {
        1
    } else {
        3
    };
    let [width, height] = [raster.width, raster.height];
    let mask = if alpha {
        let opacity: Vec<u8> = raster
            .samples
            .chunks_exact(channels)
            .filter_map(|pixel| pixel.last().copied())
            .collect();
        Some(pdf.stream(
            &format!("/Type /XObject /Subtype /Image /Width {width} /Height {height} /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /FlateDecode"),
            &zlib_compress(&opacity),
        ))
    } else {
        None
    };
    let smask = mask.map_or_else(String::new, |reference| format!(" /SMask {reference} 0 R"));
    let base = format!(
        "/Type /XObject /Subtype /Image /Width {width} /Height {height} /BitsPerComponent 8{smask}"
    );
    if let Some((palette, indices)) = palette(&colors, color_channels) {
        let count = palette.len() / color_channels;
        let space = if color_channels == 1 {
            "DeviceGray"
        } else {
            "DeviceRGB"
        };
        let hex: String = palette.iter().map(|byte| format!("{byte:02X}")).collect();
        let indexed = pdf.stream(
            &format!(
                "{base} /ColorSpace [/Indexed /{space} {} <{hex}>] /Filter /FlateDecode",
                count.saturating_sub(1)
            ),
            &zlib_compress(&indices),
        );
        return Ok(indexed);
    }
    let jpeg = photo_encode::encode_jpeg(
        &colors,
        color_channels,
        [width, height],
        u32::from(quality.clamp(1, 100)),
    )?;
    let space = if color_channels == 1 {
        "DeviceGray"
    } else {
        "DeviceRGB"
    };
    Ok(pdf.stream(
        &format!("{base} /ColorSpace /{space} /Filter /DCTDecode"),
        &jpeg,
    ))
}

pub(crate) fn parse(reader: &mut Reader<'_>) -> Option<Photo> {
    let source = reader.word()?;
    let cover = match reader.byte()? {
        0 => false,
        1 => true,
        _ => return None,
    };
    let focus = [unit(reader.number()?)?, unit(reader.number()?)?];
    let dpi = reader.number()?;
    let quality = reader.byte()?;
    if !(36.0_f64..=1200.0_f64).contains(&dpi) || !(1..=100).contains(&quality) {
        return None;
    }
    let exposure = reader.number()?;
    let brightness = reader.number()?;
    let contrast = reader.number()?;
    let gamma = reader.number()?;
    let levels = [reader.number()?, reader.number()?];
    let saturation = reader.number()?;
    let grayscale = reader.byte()? != 0;
    let sharpen = [reader.number()?, reader.number()?];
    let edges = reader.number()?;
    let blur = reader.number()?;
    let vignette = [reader.number()?, reader.number()?];
    let posterize = reader.byte()?;
    let curve_count = reader.count(16)?;
    let mut curve = Vec::with_capacity(curve_count);
    for _ in 0..curve_count {
        curve.push([reader.number()?, reader.number()?]);
    }
    let tone_count = reader.count(3)?;
    let mut tone = Vec::with_capacity(tone_count);
    for _ in 0..tone_count {
        tone.push(reader.word()? & 0x00FF_FFFF);
    }
    Some(Photo {
        adjustments: Adjustments {
            blur,
            brightness,
            contrast,
            curve,
            edges,
            exposure,
            gamma,
            grayscale,
            levels,
            posterize,
            saturation,
            sharpen,
            tone,
            vignette,
        },
        cover,
        dpi,
        focus,
        quality,
        source,
    })
}

#[derive(Debug, Default)]
pub(crate) struct Cache {
    entries: BTreeMap<(usize, u64, u64), (u32, [f64; 2])>,
}

impl Cache {
    pub(crate) fn placed(
        &mut self,
        pdf: &mut Composition,
        key: usize,
        source: &Source<'_>,
        photo: &Photo,
        area: [f64; 2],
    ) -> Outcome<(u32, [f64; 2])> {
        let entry = (key, area[0].to_bits(), area[1].to_bits());
        if let Some(&placed) = self.entries.get(&entry) {
            return Ok(placed);
        }
        let rendition = render(source, photo, area)?;
        let reference = write(pdf, &rendition.raster, photo.quality)?;
        let _previous = self.entries.insert(entry, (reference, rendition.shown));
        Ok((reference, rendition.shown))
    }
}

pub(crate) fn decode_for_fuzzing(bytes: &[u8]) -> Outcome<[u32; 2]> {
    let source = Source::probe(bytes)?;
    let photo = Photo {
        adjustments: Adjustments {
            blur: 1.0_f64,
            brightness: 0.1_f64,
            contrast: 0.2_f64,
            curve: vec![[0.0_f64, 0.0_f64], [0.5_f64, 0.6_f64], [1.0_f64, 1.0_f64]],
            edges: 0.3_f64,
            exposure: 0.5_f64,
            gamma: 1.2_f64,
            grayscale: false,
            levels: [0.05_f64, 0.95_f64],
            posterize: 6,
            saturation: 0.2_f64,
            sharpen: [1.0_f64, 1.5_f64],
            tone: vec![0x0011_2233, 0x00EE_DDCC],
            vignette: [0.4_f64, 0.5_f64],
        },
        cover: true,
        dpi: 72.0_f64,
        focus: [0.3_f64, 0.7_f64],
        quality: 70,
        source: 0,
    };
    let rendition = render(&source, &photo, [96.0_f64, 32.0_f64])?;
    let mut pdf = Composition::default();
    let _reference = write(&mut pdf, &rendition.raster, photo.quality)?;
    Ok([rendition.raster.width, rendition.raster.height])
}

fn palette(colors: &[u8], channels: usize) -> Option<(Vec<u8>, Vec<u8>)> {
    let mut table: BTreeMap<[u8; 3], u8> = BTreeMap::new();
    let mut indices = Vec::with_capacity(colors.len() / channels.max(1));
    for pixel in colors.chunks_exact(channels) {
        let key = [
            pixel.first().copied().unwrap_or_default(),
            pixel.get(1).copied().unwrap_or_default(),
            pixel.get(2).copied().unwrap_or_default(),
        ];
        let next = table.len();
        let index = match table.get(&key) {
            Some(&index) => index,
            None => {
                let index = u8::try_from(next).ok()?;
                let _previous = table.insert(key, index);
                index
            }
        };
        indices.push(index);
    }
    let mut ordered: Vec<([u8; 3], u8)> = table.into_iter().collect();
    ordered.sort_unstable_by_key(|&(_, index)| index);
    let palette = ordered
        .iter()
        .flat_map(|(color, _)| color.get(..channels).unwrap_or_default().iter().copied())
        .collect();
    Some((palette, indices))
}

fn pixels(decoded: codec::Pixels) -> Outcome<(Raster, Vec<u8>)> {
    let layout = Layout::from_channels(decoded.channels)
        .ok_or_else(|| Failure::request("Unsupported photo channel layout"))?;
    Ok((
        Raster {
            height: decoded.height,
            layout,
            samples: decoded.samples,
            width: decoded.width,
        },
        decoded.icc,
    ))
}

fn pixel_count(value: f64) -> u32 {
    if value >= f64::from(MAX_SIDE) {
        MAX_SIDE
    } else if value >= 1.0_f64 {
        let mut count = 1_u32;
        let mut step = 1_u32 << 14_u32;
        while step > 0 {
            if f64::from(count.saturating_add(step)) <= value {
                count = count.saturating_add(step);
            }
            step >>= 1_u32;
        }
        count
    } else {
        1
    }
}

fn unit(value: f64) -> Option<f64> {
    (0.0_f64..=1.0_f64).contains(&value).then_some(value)
}

fn webp_exif(bytes: &[u8]) -> &[u8] {
    let mut rest = bytes.get(12..).unwrap_or_default();
    while let Some((header, body)) = rest.split_first_chunk::<8>() {
        let [a, b, c, d, e, f, g, h] = *header;
        let length = widen(u32::from_le_bytes([e, f, g, h]));
        let Some(payload) = body.get(..length) else {
            return &[];
        };
        if [a, b, c, d] == *b"EXIF" {
            return payload;
        }
        rest = body
            .get(length.saturating_add(length & 1)..)
            .unwrap_or_default();
    }
    &[]
}
