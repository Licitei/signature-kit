use alloc::collections::{BTreeMap, BTreeSet};
use core::fmt::{Result as FmtResult, Write as _};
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

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Index(pub(crate) usize);

impl Index {
    pub(crate) const fn get(&self) -> usize {
        self.0
    }
}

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
    const fn flips_rows(self) -> bool {
        matches!(self, Self::FlipVertical | Self::Rotate180)
    }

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
    fn decode(&self, minimum: [u32; 2], rows: [f64; 2]) -> Outcome<Decoded> {
        let swaps = self.orientation.swaps();
        let stored_minimum = if swaps {
            [minimum[1], minimum[0]]
        } else {
            minimum
        };
        let [first, last] = if swaps {
            [0.0_f64, 1.0_f64]
        } else if self.orientation.flips_rows() {
            [1.0_f64 - rows[1], 1.0_f64 - rows[0]]
        } else {
            rows
        };
        let stored_height = f64::from(self.stored[1]);
        let window = [
            pixel_offset((first * stored_height).floor()),
            pixel_count((last * stored_height).ceil()),
        ];
        let (raster, profile, top, full_height) = match self.format {
            Format::Jpeg => {
                let decoded = codec::jpeg_pixels(self.bytes, stored_minimum, window)?;
                let (top, full_height) = (decoded.top, decoded.full_height);
                let (raster, profile) = pixels(decoded)?;
                (raster, profile, top, full_height)
            }
            Format::Png => {
                let (raster, profile) = pixels(codec::png_pixels(self.bytes)?)?;
                let height = raster.height;
                (raster, profile, 0, height)
            }
            Format::Webp => {
                let decoded = webp::decode(self.bytes)?;
                if exif::orientation(decoded.exif) != self.orientation {
                    return Err(Failure::request("WebP orientation changed between reads"));
                }
                let height = decoded.raster.height;
                (decoded.raster, decoded.icc.to_vec(), 0, height)
            }
        };
        let band = raster.height;
        let width = raster.width;
        let mut oriented = exif::orient(raster, self.orientation);
        icc::to_srgb(&mut oriented, &profile);
        let (full, shown_top) = if swaps {
            ([full_height, width], 0)
        } else if self.orientation.flips_rows() {
            (
                [width, full_height],
                full_height.saturating_sub(top.saturating_add(band)),
            )
        } else {
            ([width, full_height], top)
        };
        Ok(Decoded {
            full,
            raster: oriented,
            top: shown_top,
        })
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
struct Decoded {
    full: [u32; 2],
    raster: Raster,
    top: u32,
}

#[derive(Debug)]
pub(crate) struct Rendition {
    pub(crate) raster: Raster,
    pub(crate) shown: [f64; 2],
}

#[derive(Debug, Default)]
pub(crate) struct Painter<'data> {
    entries: BTreeMap<(usize, u64, u64), (u32, [f64; 2])>,
    nodes: &'data [Photo],
    objects: BTreeSet<u32>,
    sources: &'data [Source<'data>],
}

impl<'data> Painter<'data> {
    pub(crate) const fn new(nodes: &'data [Photo], sources: &'data [Source<'data>]) -> Self {
        Self {
            entries: BTreeMap::new(),
            nodes,
            objects: BTreeSet::new(),
            sources,
        }
    }

    pub(crate) fn objects(&self) -> impl Iterator<Item = u32> {
        self.objects.iter().copied()
    }

    pub(crate) fn paint(
        &mut self,
        pdf: &mut Composition,
        index: &Index,
        area: [f64; 2],
    ) -> Outcome<(u32, [f64; 2])> {
        let key = index.get();
        let photo = self
            .nodes
            .get(key)
            .ok_or_else(|| Failure::request("Unknown photo"))?;
        let source = self
            .sources
            .get(usize::try_from(photo.source()).unwrap_or(usize::MAX))
            .ok_or_else(|| Failure::request("Unknown photo"))?;
        let entry = (key, area[0].to_bits(), area[1].to_bits());
        if let Some(&placed) = self.entries.get(&entry) {
            return Ok(placed);
        }
        let rendition = render(source, photo, area)?;
        let reference = write(pdf, &rendition.raster, photo.quality)?;
        let _previous = self.entries.insert(entry, (reference, rendition.shown));
        let _inserted = self.objects.insert(reference);
        Ok((reference, rendition.shown))
    }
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
            [0.0_f64, 0.0_f64],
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
    let pixels_out = target.map(|side| pixel_count(side.round().max(1.0_f64)));
    let ratio = [
        f64::from(pixels_out[0]) / crop_size[0],
        f64::from(pixels_out[1]) / crop_size[1],
    ];
    let minimum = [
        pixel_count((image_width * ratio[0]).ceil()),
        pixel_count((image_height * ratio[1]).ceil()),
    ];
    let rows = [
        crop_origin[1] / image_height,
        (crop_origin[1] + crop_size[1]) / image_height,
    ];
    let Decoded {
        full,
        raster: decoded,
        top,
    } = source.decode(minimum, rows)?;
    let scale = [
        f64::from(full[0]) / image_width,
        f64::from(full[1]) / image_height,
    ];
    let origin = [
        pixel_offset((crop_origin[0] * scale[0]).floor()),
        pixel_offset((crop_origin[1] * scale[1]).floor())
            .saturating_sub(top)
            .min(decoded.height.saturating_sub(1)),
    ];
    let size = [
        pixel_count((crop_size[0] * scale[0]).round())
            .clamp(1, decoded.width.saturating_sub(origin[0]).max(1)),
        pixel_count((crop_size[1] * scale[1]).round())
            .clamp(1, decoded.height.saturating_sub(origin[1]).max(1)),
    ];
    let cropped = decoded.crop(origin, size)?;
    let fitted = [pixels_out[0].min(size[0]), pixels_out[1].min(size[1])];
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
    let mask = alpha.then(|| {
        let opacity: Vec<u8> = raster
            .samples
            .chunks_exact(channels)
            .filter_map(|pixel| pixel.last().copied())
            .collect();
        pdf.stream(
            &format!("/Type /XObject /Subtype /Image /Width {width} /Height {height} /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /FlateDecode"),
            &zlib_compress(&opacity),
        )
    });
    let smask = mask.map_or_else(String::new, |reference| format!(" /SMask {reference} 0 R"));
    let base = format!(
        "/Type /XObject /Subtype /Image /Width {width} /Height {height} /BitsPerComponent 8{smask}"
    );
    if let Some((count, palette, indices)) = palette(&colors, color_channels) {
        let space = if color_channels == 1 {
            "DeviceGray"
        } else {
            "DeviceRGB"
        };
        let hex = palette.iter().fold(String::new(), |mut text, byte| {
            let _written: FmtResult = write!(text, "{byte:02X}");
            text
        });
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

fn palette(colors: &[u8], channels: usize) -> Option<(usize, Vec<u8>, Vec<u8>)> {
    let mut table: BTreeMap<[u8; 3], u8> = BTreeMap::new();
    let mut indices = Vec::with_capacity(colors.len());
    for pixel in colors.chunks_exact(channels) {
        let key = [
            pixel.first().copied().unwrap_or_default(),
            pixel.get(1).copied().unwrap_or_default(),
            pixel.get(2).copied().unwrap_or_default(),
        ];
        let next = table.len();
        let index = if let Some(&known) = table.get(&key) {
            known
        } else {
            let fresh = u8::try_from(next).ok()?;
            let _previous = table.insert(key, fresh);
            fresh
        };
        indices.push(index);
    }
    let mut ordered: Vec<([u8; 3], u8)> = table.into_iter().collect();
    ordered.sort_unstable_by_key(|&(_, index)| index);
    let palette = ordered
        .iter()
        .flat_map(|(color, _)| color.get(..channels).unwrap_or_default().iter().copied())
        .collect();
    Some((ordered.len(), palette, indices))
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

fn pixel_offset(value: f64) -> u32 {
    if value < 1.0_f64 {
        0
    } else {
        pixel_count(value)
    }
}

fn unit(value: f64) -> Option<f64> {
    (0.0_f64..=1.0_f64).contains(&value).then_some(value)
}

fn webp_exif(bytes: &[u8]) -> &[u8] {
    let mut rest = bytes.get(12..).unwrap_or_default();
    while let Some((header, body)) = rest.split_first_chunk::<8>() {
        let (tag, size) = header.split_at(4);
        let length = widen(u32::from_le_bytes(size.try_into().unwrap_or_default()));
        let Some(payload) = body.get(..length) else {
            return &[];
        };
        if tag == b"EXIF" {
            return payload;
        }
        rest = body
            .get(length.saturating_add(length & 1)..)
            .unwrap_or_default();
    }
    &[]
}

#[cfg(test)]
mod tests {
    #![expect(
        clippy::default_numeric_fallback,
        clippy::fn_params_excessive_bools,
        reason = "photo fixture geometry stays next to the assertion it describes"
    )]

    use super::*;

    const WEBP: &[u8] = include_bytes!("../tests/fixtures/webp/lossy.webp");
    const WEBP_ALPHA: &[u8] = include_bytes!("../tests/fixtures/webp/lossy_alpha.webp");
    const ROTATED_JPEG: &[u8] = include_bytes!("../../pdf/tests/fixtures/photo/exif_icc.jpg");
    const FIXTURES: [&[u8]; 13] = [
        WEBP,
        WEBP_ALPHA,
        ROTATED_JPEG,
        include_bytes!("../tests/fixtures/webp/extended.webp"),
        include_bytes!("../tests/fixtures/webp/lossless.webp"),
        include_bytes!("../tests/fixtures/webp/lossless_palette.webp"),
        include_bytes!("../tests/fixtures/webp/lossy_simple.webp"),
        include_bytes!("../tests/fixtures/webp/partitions.webp"),
        include_bytes!("../../pdf/tests/fixtures/photo/cmyk.jpg"),
        include_bytes!("../../pdf/tests/fixtures/photo/ycck.jpg"),
        include_bytes!("../../pdf/tests/fixtures/photo/progressive.jpg"),
        include_bytes!("../../pdf/tests/fixtures/photo/palette.png"),
        include_bytes!("../../pdf/tests/fixtures/photo/rgba16_interlaced.png"),
    ];

    fn photo(cover: bool, focus: [f64; 2], dpi: f64) -> Photo {
        Photo {
            adjustments: Adjustments::default(),
            cover,
            dpi,
            focus,
            quality: 80,
            source: 0,
        }
    }

    #[test]
    fn formats_are_detected_by_signature_not_name() {
        assert_eq!(Format::sniff(WEBP), Some(Format::Webp));
        assert_eq!(Format::sniff(ROTATED_JPEG), Some(Format::Jpeg));
        assert_eq!(Format::sniff(b"GIF89a"), None);
        assert_eq!(
            Source::probe(b"GIF89a....")
                .err()
                .map(|failure| failure.reason),
            Some(String::from("Unsupported photo format"))
        );
    }

    #[test]
    fn exif_orientation_swaps_the_display_size() {
        let source = Source::probe(ROTATED_JPEG).expect("probe");
        assert_eq!(source.size(), [16, 24]);
        let rendition =
            render(&source, &photo(false, [0.5, 0.5], 72.0), [16.0, 24.0]).expect("render");
        assert_eq!([rendition.raster.width, rendition.raster.height], [16, 24]);
    }

    fn oriented_jpeg(orientation: u8) -> Vec<u8> {
        let size = [64_u32, 200_u32];
        let samples: Vec<u8> = (0..size[1])
            .flat_map(|y| {
                (0..size[0]).flat_map(move |x| {
                    [
                        x.wrapping_mul(3),
                        y,
                        x.wrapping_mul(5).wrapping_add(y.wrapping_mul(7)),
                    ]
                    .map(|value| u8::try_from(value & 0xFF).unwrap_or(0))
                })
            })
            .collect();
        let jpeg = photo_encode::encode_jpeg(&samples, 3, size, 90).expect("encode");
        let mut exif = b"Exif\0\0MM\0*\0\0\0\x08\0\x01\x01\x12\0\x03\0\0\0\x01\0".to_vec();
        exif.extend_from_slice(&[orientation, 0, 0, 0, 0, 0]);
        let length = u16::try_from(exif.len().saturating_add(2)).expect("segment");
        let mut out = vec![0xFF, 0xD8, 0xFF, 0xE1];
        out.extend_from_slice(&length.to_be_bytes());
        out.extend_from_slice(&exif);
        out.extend_from_slice(jpeg.get(2..).unwrap_or_default());
        out
    }

    #[test]
    fn jpeg_bands_match_crops_of_the_full_decode() {
        for orientation in [1_u8, 3, 4, 6, 8] {
            let bytes = oriented_jpeg(orientation);
            let source = Source::probe(&bytes).expect("probe");
            let [width, height] = source.size();
            let full = source.decode([width, height], [0.0, 1.0]).expect("full");
            assert_eq!(full.full, [width, height]);
            assert_eq!(
                [full.raster.width, full.raster.height, full.top],
                [width, height, 0]
            );
            let swapped = width > height;
            let area = if swapped { [40.0, 64.0] } else { [64.0, 40.0] };
            for focus in [0.0, 0.07, 0.3, 0.5, 0.81, 1.0] {
                let rendition =
                    render(&source, &photo(true, [focus, focus], 72.0), area).expect("render");
                let along = if swapped { width } else { height };
                let start = (f64::from(along) * focus - 20.0).clamp(0.0, f64::from(along) - 40.0);
                let offset = pixel_offset(start.floor());
                let (origin, size) = if swapped {
                    ([offset, 0], [40, 64])
                } else {
                    ([0, offset], [64, 40])
                };
                let expected = full.raster.crop(origin, size).expect("crop");
                assert_eq!(
                    rendition.raster.samples, expected.samples,
                    "orientation {orientation} focus {focus}"
                );
            }
        }
    }

    #[test]
    fn cover_crops_to_the_box_around_the_focus() {
        let source = Source::probe(WEBP).expect("probe");
        assert_eq!(source.size(), [40, 24]);
        let left = render(&source, &photo(true, [0.0, 0.5], 72.0), [12.0, 24.0]).expect("left");
        let right = render(&source, &photo(true, [1.0, 0.5], 72.0), [12.0, 24.0]).expect("right");
        assert_eq!([left.raster.width, left.raster.height], [12, 24]);
        assert_eq!(left.shown, [12.0, 24.0]);
        assert_ne!(left.raster.samples, right.raster.samples);
        let full = source.decode([40, 24], [0.0, 1.0]).expect("decode");
        let edge = full.raster.crop([28, 0], [12, 24]).expect("crop");
        assert_eq!(right.raster.samples, edge.samples);
    }

    #[test]
    fn contain_keeps_the_aspect_and_never_upscales() {
        let source = Source::probe(WEBP).expect("probe");
        let rendition =
            render(&source, &photo(false, [0.5, 0.5], 600.0), [200.0, 200.0]).expect("render");
        assert_eq!([rendition.raster.width, rendition.raster.height], [40, 24]);
        assert_eq!(rendition.shown, [200.0, 120.0]);
        let small = render(&source, &photo(false, [0.5, 0.5], 72.0), [20.0, 20.0]).expect("small");
        assert_eq!([small.raster.width, small.raster.height], [20, 12]);
    }

    #[test]
    fn alpha_becomes_a_soft_mask_and_posterized_photos_are_indexed() {
        let source = Source::probe(WEBP_ALPHA).expect("probe");
        let rendition =
            render(&source, &photo(false, [0.5, 0.5], 72.0), [33.0, 17.0]).expect("render");
        let mut pdf = Composition::default();
        let _image = write(&mut pdf, &rendition.raster, 80).expect("write");
        let bytes = pdf.finish(1, 1);
        let text = String::from_utf8_lossy(&bytes);
        assert!(text.contains("/SMask"));
        assert!(text.contains("/DCTDecode"));

        let mut posterized = photo(false, [0.5, 0.5], 72.0);
        posterized.adjustments.posterize = 4;
        let flat = render(
            &Source::probe(WEBP).expect("probe"),
            &posterized,
            [40.0, 24.0],
        )
        .expect("posterized");
        let mut indexed = Composition::default();
        let _indexed_image = write(&mut indexed, &flat.raster, 80).expect("write");
        let indexed_text = String::from_utf8_lossy(&indexed.finish(1, 1)).into_owned();
        assert!(indexed_text.contains("/Indexed /DeviceRGB"));
        assert!(!indexed_text.contains("/DCTDecode"));
    }

    #[test]
    fn every_fixture_renders_through_the_whole_pipeline() {
        for bytes in FIXTURES {
            let size = decode_for_fuzzing(bytes).expect("fixture");
            assert!(size[0] > 0 && size[1] > 0);
        }
    }

    #[test]
    fn hostile_bytes_never_panic() {
        for bytes in FIXTURES {
            for end in 0..bytes.len() {
                let _truncated = decode_for_fuzzing(bytes.get(..end).unwrap_or_default());
            }
            let mut flipped = bytes.to_vec();
            for index in (0..flipped.len()).step_by(7) {
                if let Some(byte) = flipped.get_mut(index) {
                    *byte ^= 0x5A;
                }
                let _mutated = decode_for_fuzzing(&flipped);
            }
        }
    }
}
