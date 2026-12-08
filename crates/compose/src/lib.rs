#![cfg_attr(
    test,
    expect(
        dead_code_pub_in_binary,
        reason = "the compose ABI links this crate separately"
    )
)]

extern crate alloc;

mod catalog;
#[cfg(feature = "graphics")]
mod chart;
#[cfg(feature = "graphics")]
mod codes;
#[cfg(not(feature = "graphics"))]
mod disabled;
mod draw;
mod figure;
#[cfg(feature = "graphics")]
mod graphic;
#[cfg(feature = "typography")]
mod hyphen;
mod images;
mod layout;
mod pdf;
#[cfg(not(feature = "typography"))]
mod plain;
mod spec;
#[cfg(feature = "graphics")]
mod svg;
mod text;
#[cfg(feature = "typography")]
mod typography;
mod vector;

#[cfg(not(feature = "graphics"))]
use disabled as graphic;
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
    let faces: Vec<_> = document
        .fonts
        .iter()
        .map(|&id| {
            asset(id)
                .and_then(Face::parse)
                .ok_or_else(|| Failure::request("Invalid or unregistered OpenType font"))
        })
        .collect::<Outcome<_>>()?;
    let images: Vec<_> = document
        .images
        .iter()
        .map(|&id| {
            let bytes = asset(id).ok_or_else(|| Failure::request("Unregistered image"))?;
            images::Image::parse(bytes)
        })
        .collect::<Outcome<_>>()?;
    let sizes: Vec<_> = images.iter().map(|image| image.size).collect();
    let fonts: Vec<_> = faces.iter().map(text::FontMetrics::new).collect();
    let layout = layout::Layout {
        fonts: &fonts,
        hyphenator: hyphen::Hyphenator::new(),
        images: &sizes,
        lines: RefCell::default(),
        notes: &document.extension.notes,
    };
    let mut pages = Vec::new();
    for section in &document.sections {
        pages.extend(layout.section(section)?);
        if pages.len() > 1000 {
            return Err(Failure::limit("Too many composed pages"));
        }
    }
    pdf::write(&pages, &faces, &images, &document)
}
