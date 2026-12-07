use signature_kit_font::read_u16;
use signature_kit_pdf_core::{
    deflate::zlib_compress,
    failure::{Failure, Outcome},
    png,
    write::Composition,
};

#[cfg(feature = "graphics")]
use crate::dither::{count, float};
#[cfg(feature = "graphics")]
use signature_kit_pdf_core::jpeg_gray;

#[derive(Debug)]
pub(crate) struct Image<'data> {
    colors: u32,
    data: Data<'data>,
    pub(crate) size: [u32; 2],
}

#[derive(Debug)]
enum Data<'data> {
    Jpeg(&'data [u8]),
    Png(png::Image),
}

#[cfg(feature = "graphics")]
#[derive(Debug)]
pub(crate) struct Luma {
    height: usize,
    pixels: Vec<u8>,
    width: usize,
}

impl<'data> Image<'data> {
    #[cfg(feature = "graphics")]
    pub(crate) fn luma(&self) -> Outcome<Luma> {
        let decoded;
        let image = match &self.data {
            Data::Jpeg(bytes) => {
                decoded = jpeg_gray::decode(bytes)?;
                &decoded
            }
            Data::Png(image) => image,
        };
        let colors = usize::try_from(image.components).unwrap_or(1);
        let step = colors.saturating_add(usize::from(image.alpha));
        let pixels = image
            .samples
            .chunks_exact(step.max(1))
            .map(|pixel| {
                let gray = match pixel {
                    [red, green, blue, ..] if colors == 3 => u32::from(*red)
                        .saturating_mul(77)
                        .saturating_add(u32::from(*green).saturating_mul(150))
                        .saturating_add(u32::from(*blue).saturating_mul(29))
                        .wrapping_shr(8),
                    [value, ..] => u32::from(*value),
                    [] => 255,
                };
                let alpha = if image.alpha {
                    pixel.last().map_or(255, |value| u32::from(*value))
                } else {
                    255
                };
                let mixed = gray
                    .saturating_mul(alpha)
                    .saturating_add(255_u32.saturating_mul(255_u32.saturating_sub(alpha)))
                    .checked_div(255)
                    .unwrap_or(255);
                u8::try_from(mixed).unwrap_or(u8::MAX)
            })
            .collect();
        Ok(Luma {
            height: usize::try_from(image.height).unwrap_or(0),
            pixels,
            width: usize::try_from(image.width).unwrap_or(0),
        })
    }

    pub(crate) fn parse(bytes: &'data [u8]) -> Outcome<Self> {
        if bytes.starts_with(b"\xFF\xD8") {
            let (size, colors) =
                jpeg_geometry(bytes).ok_or_else(|| Failure::request("Unsupported JPEG frame"))?;
            return Ok(Self {
                size,
                colors,
                data: Data::Jpeg(bytes),
            });
        }
        let image = png::decode(bytes)?;
        Ok(Self {
            size: [image.width, image.height],
            colors: image.components,
            data: Data::Png(image),
        })
    }

    pub(crate) fn write(&self, pdf: &mut Composition) -> u32 {
        let [width, height] = self.size;
        let space = if self.colors == 1 {
            "DeviceGray"
        } else {
            "DeviceRGB"
        };
        let base = format!(
            "/Type /XObject /Subtype /Image /Width {width} /Height {height} /ColorSpace /{space} /BitsPerComponent 8"
        );
        match &self.data {
            Data::Jpeg(bytes) => pdf.stream(&format!("{base} /Filter /DCTDecode"), bytes),
            Data::Png(image) if !image.alpha => pdf.stream(
                &format!("{base} /Filter /FlateDecode"),
                &zlib_compress(&image.samples),
            ),
            Data::Png(image) => {
                let components = usize::try_from(self.colors).unwrap_or(3);
                let mut colors = Vec::new();
                let mut opacity = Vec::new();
                for pixel in image.samples.chunks_exact(components.saturating_add(1)) {
                    if let Some((alpha, samples)) = pixel.split_last() {
                        opacity.push(*alpha);
                        colors.extend_from_slice(samples);
                    }
                }
                let smask = pdf.stream(&format!("/Type /XObject /Subtype /Image /Width {width} /Height {height} /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /FlateDecode"), &zlib_compress(&opacity));
                pdf.stream(
                    &format!("{base} /SMask {smask} 0 R /Filter /FlateDecode"),
                    &zlib_compress(&colors),
                )
            }
        }
    }
}

#[cfg(feature = "graphics")]
impl Luma {
    pub(crate) fn mean(&self, left: f64, top: f64, right: f64, bottom: f64) -> f64 {
        let last_x = self.width.saturating_sub(1);
        let last_y = self.height.saturating_sub(1);
        let from_x = count(left.max(0.0_f64).floor()).min(last_x);
        let from_y = count(top.max(0.0_f64).floor()).min(last_y);
        let to_x = count(right.ceil()).clamp(from_x.saturating_add(1), self.width);
        let to_y = count(bottom.ceil()).clamp(from_y.saturating_add(1), self.height);
        let mut total = 0_u64;
        let mut samples = 0_u64;
        for row in from_y..to_y {
            let start = row.saturating_mul(self.width);
            if let Some(line) = self
                .pixels
                .get(start.saturating_add(from_x)..start.saturating_add(to_x))
            {
                total = total.saturating_add(line.iter().map(|value| u64::from(*value)).sum());
                samples = samples.saturating_add(u64::try_from(line.len()).unwrap_or(0));
            }
        }
        if samples == 0 {
            return 1.0_f64;
        }
        ratio(total, samples) / 255.0_f64
    }

    pub(crate) const fn size(&self) -> [f64; 2] {
        [float(self.width), float(self.height)]
    }
}

#[cfg(feature = "graphics")]
#[expect(
    clippy::as_conversions,
    clippy::cast_precision_loss,
    reason = "pixel sums stay far below 2^52, where f64 is exact"
)]
const fn ratio(total: u64, samples: u64) -> f64 {
    total as f64 / samples as f64
}

fn jpeg_geometry(mut bytes: &[u8]) -> Option<([u32; 2], u32)> {
    bytes = bytes.get(2..)?;
    while let Some((&0xFF, rest)) = bytes.split_first() {
        let (&marker, tail) = rest.split_first()?;
        if marker == 0xFF {
            bytes = rest;
            continue;
        }
        if matches!(marker, 0xD9 | 0xDA) {
            return None;
        }
        let len = usize::from(read_u16(tail, 0)?);
        if len < 2 {
            return None;
        }
        let segment = tail.get(..len)?;
        if matches!(marker, 0xC0..=0xC2) {
            let width = u32::from(read_u16(segment, 5)?);
            let height = u32::from(read_u16(segment, 3)?);
            let colors = u32::from(*segment.get(7)?);
            return (width != 0
                && height != 0
                && matches!(colors, 1 | 3)
                && segment.get(2) == Some(&8))
            .then_some(([width, height], colors));
        }
        bytes = tail.get(len..)?;
    }
    None
}
