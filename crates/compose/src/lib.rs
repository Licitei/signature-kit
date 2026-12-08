#![cfg_attr(
    test,
    expect(
        dead_code_pub_in_binary,
        reason = "the compose ABI links this crate separately"
    )
)]

extern crate alloc;

#[cfg(feature = "graphics")]
mod blue;
mod catalog;
#[cfg(feature = "graphics")]
mod chart;
#[cfg(feature = "graphics")]
mod codes;
#[cfg(not(feature = "graphics"))]
mod disabled;
#[cfg(feature = "graphics")]
mod dither;
#[cfg(not(feature = "graphics"))]
mod dither_disabled;
mod draw;
mod figure;
#[cfg(feature = "graphics")]
mod graphic;
#[cfg(feature = "graphics")]
mod guard;
#[cfg(feature = "typography")]
mod hyphen;
mod images;
mod layout;
#[cfg(feature = "graphics")]
mod mosaic;
#[cfg(feature = "graphics")]
mod noise;
#[cfg(feature = "graphics")]
mod outline;
mod pdf;
#[cfg(feature = "photo")]
mod photo;
#[cfg(feature = "photo")]
mod photo_adjust;
#[cfg(not(feature = "photo"))]
mod photo_disabled;
#[cfg(feature = "photo")]
mod photo_exif;
#[cfg(feature = "photo")]
mod photo_icc;
#[cfg(not(feature = "typography"))]
mod plain;
mod spec;
#[cfg(feature = "graphics")]
mod svg;
mod text;
#[cfg(feature = "typography")]
mod typography;
mod vector;
#[cfg(feature = "photo")]
mod webp;
#[cfg(feature = "photo")]
mod webp_lossless;
#[cfg(feature = "photo")]
mod webp_lossy;

#[cfg(not(feature = "photo"))]
use photo_disabled as photo;

#[cfg(not(feature = "graphics"))]
use disabled as graphic;
#[cfg(not(feature = "graphics"))]
use dither_disabled as dither;
#[cfg(not(feature = "typography"))]
use plain as hyphen;
#[cfg(not(feature = "typography"))]
use plain as typography;

use core::cell::RefCell;
use signature_kit_font::sfnt::Face;
use signature_kit_pdf_core::failure::{Failure, Outcome};

#[expect(
    clippy::missing_errors_doc,
    reason = "the TypeScript ABI documents compose errors"
)]
#[inline]
pub fn compose<'data, F>(request: &[u8], asset: F) -> Outcome<Vec<u8>>
where
    F: Fn(u32) -> Option<&'data [u8]>,
{
    let document = spec::parse(request)?;
    let assets = |ids: &[u32], missing: &'static str| {
        ids.iter()
            .map(|&id| asset(id).ok_or_else(|| Failure::request(missing)))
            .collect::<Outcome<Vec<_>>>()
    };
    let fonts = assets(&document.fonts, "Invalid or unregistered OpenType font")?;
    let images = assets(&document.images, "Unregistered image")?;
    #[cfg(feature = "photo")]
    let photos = assets(&document.photos, "Unregistered photo")?;
    render(
        &document,
        &fonts,
        &images,
        #[cfg(feature = "photo")]
        &photos,
    )
}

fn render(
    document: &spec::Document<'_>,
    fonts: &[&[u8]],
    pictures: &[&[u8]],
    #[cfg(feature = "photo")] photos: &[&[u8]],
) -> Outcome<Vec<u8>> {
    let faces: Vec<_> = fonts
        .iter()
        .map(|bytes| {
            Face::parse(bytes)
                .ok_or_else(|| Failure::request("Invalid or unregistered OpenType font"))
        })
        .collect::<Outcome<_>>()?;
    let images: Vec<_> = pictures
        .iter()
        .map(|bytes| images::Image::parse(bytes))
        .collect::<Outcome<_>>()?;
    #[cfg(feature = "photo")]
    let sources: Vec<_> = photos
        .iter()
        .map(|bytes| photo::Source::probe(bytes))
        .collect::<Outcome<_>>()?;
    #[cfg(feature = "photo")]
    let photo_sizes: Vec<_> = document
        .photo_nodes
        .iter()
        .map(|node| {
            sources
                .get(usize::try_from(node.source()).unwrap_or(usize::MAX))
                .map(photo::Source::size)
                .ok_or_else(|| Failure::request("Unknown photo"))
        })
        .collect::<Outcome<_>>()?;
    #[cfg(feature = "photo")]
    let painter = photo::Painter::new(&document.photo_nodes, &sources);
    #[cfg(not(feature = "photo"))]
    let (painter, photo_sizes) = (photo::Painter::default(), Vec::new());
    let sizes: Vec<_> = images.iter().map(|image| image.size).collect();
    let metrics: Vec<_> = faces.iter().map(text::FontMetrics::new).collect();
    let layout = layout::Layout {
        fonts: &metrics,
        hyphenator: hyphen::Hyphenator::new(),
        images: &sizes,
        lines: RefCell::default(),
        notes: &document.extension.notes,
        photos: &photo_sizes,
    };
    let mut pages = Vec::new();
    for section in &document.sections {
        pages.extend(layout.section(section)?);
        if pages.len() > 1000 {
            return Err(Failure::limit("Too many composed pages"));
        }
    }
    pdf::write(&pages, &faces, &images, painter, document)
}

#[cfg(feature = "photo")]
#[expect(
    clippy::missing_errors_doc,
    reason = "the fuzz target only asserts that hostile photos never panic"
)]
#[inline]
pub fn decode_photo_for_fuzzing(bytes: &[u8]) -> Outcome<[u32; 2]> {
    photo::decode_for_fuzzing(bytes)
}
