use signature_kit_pdf_core::failure::{Failure, Outcome};

use crate::{photo_adjust as adjust, photo_exif as exif, photo_icc as icc, webp};

pub(crate) const MAX_PIXELS: u64 = 64 * 1024 * 1024;
pub(crate) const MAX_SIDE: u32 = 30_000;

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
#[expect(
    dead_code,
    reason = "constructed by the decoders that land in the following commits"
)]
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
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Raster {
    pub(crate) height: u32,
    pub(crate) layout: Layout,
    pub(crate) samples: Vec<u8>,
    pub(crate) width: u32,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[expect(
    dead_code,
    reason = "constructed by the decoders that land in the following commits"
)]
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

pub(crate) fn decode_for_fuzzing(bytes: &[u8]) -> Outcome<[u32; 2]> {
    let format =
        Format::sniff(bytes).ok_or_else(|| Failure::request("Unsupported photo format"))?;
    let (mut raster, exif, icc) = match format {
        Format::Webp => {
            let header = webp::header(bytes)?;
            if u64::from(header.width).saturating_mul(u64::from(header.height)) > MAX_PIXELS
                || header.width.max(header.height) > MAX_SIDE
            {
                return Err(Failure::limit("Photo exceeds the pixel limit"));
            }
            let decoded = webp::decode(bytes)?;
            if decoded.raster.layout.alpha() != header.alpha {
                return Err(Failure::request(
                    "WebP alpha flag disagrees with its pixels",
                ));
            }
            (decoded.raster, decoded.exif, decoded.icc)
        }
        Format::Jpeg | Format::Png => {
            return Err(Failure::request("Photo decoding is not wired yet"));
        }
    };
    let orientation = exif::orientation(exif);
    icc::to_srgb(&mut raster, icc);
    let expected = usize::try_from(raster.width)
        .unwrap_or(usize::MAX)
        .saturating_mul(usize::try_from(raster.height).unwrap_or(usize::MAX))
        .saturating_mul(raster.layout.channels());
    if raster.samples.len() != expected {
        return Err(Failure::request("Decoded photo has the wrong sample count"));
    }
    let grayscale = matches!(raster.layout, Layout::Gray | Layout::GrayAlpha);
    adjust::apply(
        &mut raster,
        &Adjustments {
            blur: 1.0_f64,
            brightness: 0.1_f64,
            contrast: 0.2_f64,
            curve: vec![[0.0_f64, 0.0_f64], [0.5_f64, 0.6_f64], [1.0_f64, 1.0_f64]],
            edges: 0.3_f64,
            exposure: 0.5_f64,
            gamma: 1.2_f64,
            grayscale,
            levels: [0.05_f64, 0.95_f64],
            posterize: 6,
            saturation: 0.2_f64,
            sharpen: [1.0_f64, 1.5_f64],
            tone: vec![0x0011_2233, 0x00EE_DDCC],
            vignette: [0.4_f64, 0.5_f64],
        },
    );
    let [width, height] = [raster.width, raster.height];
    Ok(match orientation {
        Orientation::Rotate90
        | Orientation::Rotate270
        | Orientation::Transpose
        | Orientation::Transverse => [height, width],
        Orientation::FlipHorizontal
        | Orientation::FlipVertical
        | Orientation::Normal
        | Orientation::Rotate180 => [width, height],
    })
}
