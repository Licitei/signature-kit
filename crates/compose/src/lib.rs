#![forbid(unsafe_code)]

extern crate alloc;

#[cfg(feature = "typography")]
mod archive;
#[cfg(feature = "art")]
mod blue;
mod catalog;
#[cfg(feature = "graphics")]
mod chart;
#[cfg(feature = "graphics")]
mod codes;
#[cfg(any(not(target_arch = "wasm32"), feature = "art"))]
pub mod diagram;
#[cfg(not(feature = "graphics"))]
mod disabled;
#[cfg(feature = "art")]
pub mod dither;
#[cfg(not(feature = "art"))]
mod dither_disabled;
mod draw;
mod figure;
#[cfg(feature = "graphics")]
mod graphic;
#[cfg(feature = "art")]
mod guard;
pub mod guilloche;
#[cfg(feature = "typography")]
mod hyphen;
mod images;
pub mod ink_trace;
mod layout;
#[cfg(any(not(target_arch = "wasm32"), feature = "art"))]
pub mod math;
#[cfg(feature = "art")]
pub mod mosaic;
#[cfg(feature = "art")]
mod noise;
#[cfg(feature = "art")]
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
#[cfg(feature = "art")]
mod typeset;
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
#[cfg(not(feature = "art"))]
use dither_disabled as dither;
#[cfg(not(feature = "typography"))]
use plain as hyphen;
#[cfg(not(feature = "typography"))]
use plain as typography;

#[cfg(feature = "typography")]
use core::cell::Cell;
use core::cell::RefCell;
use signature_kit_font::sfnt::Face;
use signature_kit_pdf_core::failure::{Failure, Outcome};
use signature_kit_trace::{self as trace, Counter, Span};

#[inline]
pub fn compose<'data, F>(request: &[u8], asset: F) -> Outcome<Vec<u8>>
where
    F: Fn(u32) -> Option<&'data [u8]>,
{
    compose_inner(request, &asset)
}

#[inline(never)]
fn compose_inner<'data>(
    request: &[u8],
    asset: &dyn Fn(u32) -> Option<&'data [u8]>,
) -> Outcome<Vec<u8>> {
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
        #[cfg(feature = "typography")]
        marks: Cell::new([""; 7]),
        notes: &document.extension.notes,
        photos: &photo_sizes,
    };
    let mut emitter = pdf::Emitter::new(&faces, &images, painter, document);
    let mut state = layout::BookState::new(document.metadata[0]);
    let mut target = layout::PageTarget::Stream(&mut emitter);
    let trace = trace::span(Span::ComposeLayout);
    trace.count(Counter::Entries, document.sections.len());
    for section in &document.sections {
        layout.section_stream(section, &mut state, &mut target)?;
    }
    drop(trace);
    let paint = trace::span(Span::ComposePaint);
    let pdf = emitter.finish(document)?;
    paint.count(Counter::BytesOut, pdf.len());
    Ok(pdf)
}

#[cfg(feature = "photo")]
#[inline]
pub fn decode_photo_for_fuzzing(bytes: &[u8]) -> Outcome<[u32; 2]> {
    photo::decode_for_fuzzing(bytes)
}
