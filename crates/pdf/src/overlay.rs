use std::collections::{HashMap, HashSet};

use crate::deflate::zlib_compress;
use crate::document::{Document, Page};
use crate::failure::{Failure, FailureCode, Outcome};
use crate::font_tables::{Standard14Font, win_ansi_unicode};
use crate::inspection::Limits;
use crate::num::f64_to_i64;
use crate::object::{Dict, ObjRef, Object, Stream};
use crate::revision::contains_signature;
use crate::transform::PageRange;
use crate::write::{Body, Changes, Packing, number_object, rewrite, serialize};

const MAX_FONT_SIZE: f64 = 500.0;
const MAX_MARGIN: f64 = 720.0;
const MAX_NAME_TRIES: usize = 10_000;
const MAX_PAGE_NUMBER_FONT_SIZE: f64 = 200.0;
const MAX_TILES: usize = 128;
const MIN_FONT_SIZE: f64 = 4.0;
const MIN_OPACITY: f64 = 0.05;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[expect(
    clippy::exhaustive_enums,
    reason = "page number positions are a closed contract shared with the engine schema"
)]
pub enum PageNumberPosition {
    BottomCenter,
    BottomLeft,
    BottomRight,
    TopCenter,
    TopLeft,
    TopRight,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[expect(
    clippy::exhaustive_enums,
    reason = "overlay layers are a closed contract shared with the engine schema"
)]
#[expect(
    clippy::module_name_repetitions,
    reason = "OverlayLayer distinguishes stacking placement from other layer types"
)]
pub enum OverlayLayer {
    Above,
    Behind,
}

#[derive(Clone, Copy, Debug, PartialEq)]
#[expect(
    clippy::exhaustive_structs,
    reason = "RGB colors are a closed contract shared with the engine schema"
)]
pub struct RgbColor {
    pub blue: f64,
    pub green: f64,
    pub red: f64,
}

impl Default for RgbColor {
    #[inline]
    fn default() -> Self {
        Self {
            blue: 0.2_f64,
            green: 0.2_f64,
            red: 0.2_f64,
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
#[expect(
    clippy::exhaustive_structs,
    reason = "page number options are a closed contract shared with the engine schema"
)]
pub struct PageNumbersOptions {
    pub bold: bool,
    pub color: RgbColor,
    pub font_size: f64,
    pub format: String,
    pub margin: f64,
    pub opacity: f64,
    pub pages: Option<Vec<PageRange>>,
    pub position: PageNumberPosition,
    pub skip_first_page: bool,
    pub start_page: u32,
}

impl Default for PageNumbersOptions {
    #[inline]
    fn default() -> Self {
        Self {
            bold: false,
            color: RgbColor::default(),
            font_size: 10.0_f64,
            format: "{page}/{total}".to_owned(),
            margin: 24.0_f64,
            opacity: 1.0_f64,
            pages: None,
            position: PageNumberPosition::BottomCenter,
            skip_first_page: false,
            start_page: 1,
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
#[expect(
    clippy::exhaustive_structs,
    reason = "watermark options are a closed contract shared with the engine schema"
)]
pub struct WatermarkOptions {
    pub angle_degrees: f64,
    pub bold: bool,
    pub color: RgbColor,
    pub font_size: Option<f64>,
    pub layer: OverlayLayer,
    pub opacity: f64,
    pub pages: Option<Vec<PageRange>>,
    pub text: String,
    pub tiled: bool,
}

impl Default for WatermarkOptions {
    #[inline]
    fn default() -> Self {
        Self {
            angle_degrees: 45.0_f64,
            bold: true,
            color: RgbColor {
                blue: 0.5_f64,
                green: 0.5_f64,
                red: 0.5_f64,
            },
            font_size: None,
            layer: OverlayLayer::Above,
            opacity: 0.25_f64,
            pages: None,
            text: String::new(),
            tiled: false,
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
#[expect(
    clippy::exhaustive_structs,
    reason = "overlay write options are a closed contract shared with the engine schema"
)]
#[expect(
    clippy::module_name_repetitions,
    reason = "the public operation is overlay, so the write option type keeps that prefix"
)]
pub struct OverlayWriteOptions {
    pub invalidate_signatures: bool,
}

#[derive(Clone, Debug, Default, PartialEq)]
#[expect(
    clippy::exhaustive_structs,
    reason = "overlay options are a closed contract shared with the engine schema"
)]
#[expect(
    clippy::module_name_repetitions,
    reason = "the public operation is overlay, so the option type keeps that prefix"
)]
pub struct OverlayOptions {
    pub invalidate_signatures: bool,
    pub page_numbers: Option<PageNumbersOptions>,
    pub watermark: Option<WatermarkOptions>,
}

#[derive(Clone, Copy)]
enum FontWeight {
    Bold,
    Regular,
}

#[derive(Clone, Copy)]
enum StreamEncoding {
    Flate,
    Raw,
}

#[derive(Clone, Copy)]
enum WatermarkLayout {
    Single,
    Tiled,
}

struct SharedAssets {
    bold_font: Option<ObjRef>,
    ext_gstates: HashMap<u32, ObjRef>,
    next_object: u32,
    q_close: Option<ObjRef>,
    q_open: Option<ObjRef>,
    regular_font: Option<ObjRef>,
}

impl SharedAssets {
    fn font(&mut self, changes: &mut Changes, weight: FontWeight) -> Outcome<ObjRef> {
        let existing = match weight {
            FontWeight::Bold => self.bold_font,
            FontWeight::Regular => self.regular_font,
        };
        if let Some(found) = existing {
            return Ok(found);
        }
        let reference = self.reserve()?;
        let base_font = match weight {
            FontWeight::Bold => b"Helvetica-Bold".as_slice(),
            FontWeight::Regular => b"Helvetica".as_slice(),
        };
        let mut dict = Dict::default();
        dict.insert(b"Type", Object::Name(b"Font".to_vec()));
        dict.insert(b"Subtype", Object::Name(b"Type1".to_vec()));
        dict.insert(b"BaseFont", Object::Name(base_font.to_vec()));
        dict.insert(b"Encoding", Object::Name(b"WinAnsiEncoding".to_vec()));
        changes.insert(
            reference.number,
            Body {
                data: None,
                generation: 0,
                object: Object::Dict(dict),
            },
        );
        match weight {
            FontWeight::Bold => self.bold_font = Some(reference),
            FontWeight::Regular => self.regular_font = Some(reference),
        }
        Ok(reference)
    }

    fn new(document: &Document<'_>) -> Self {
        let declared = document
            .trailer()
            .get(b"Size")
            .and_then(Object::as_integer)
            .and_then(|value| u32::try_from(value).ok())
            .unwrap_or(0);
        let next_object = declared
            .max(u32::try_from(document.object_count()).unwrap_or(u32::MAX))
            .max(1);
        Self {
            bold_font: None,
            ext_gstates: HashMap::new(),
            next_object,
            q_close: None,
            q_open: None,
            regular_font: None,
        }
    }

    fn opacity_state(&mut self, changes: &mut Changes, opacity: f64) -> Outcome<ObjRef> {
        let key = u32::try_from(f64_to_i64((opacity * 10_000.0_f64).round())).unwrap_or(10_000);
        if let Some(&existing) = self.ext_gstates.get(&key) {
            return Ok(existing);
        }
        let reference = self.reserve()?;
        let mut dict = Dict::default();
        dict.insert(b"Type", Object::Name(b"ExtGState".to_vec()));
        dict.insert(b"ca", number_object(opacity));
        dict.insert(b"CA", number_object(opacity));
        changes.insert(
            reference.number,
            Body {
                data: None,
                generation: 0,
                object: Object::Dict(dict),
            },
        );
        let _: Option<ObjRef> = self.ext_gstates.insert(key, reference);
        Ok(reference)
    }

    fn q_wrapper(&mut self, changes: &mut Changes) -> Outcome<(ObjRef, ObjRef)> {
        let open = if let Some(existing) = self.q_open {
            existing
        } else {
            let reference = self.reserve()?;
            insert_stream(changes, reference, b"q\n".to_vec(), StreamEncoding::Raw);
            self.q_open = Some(reference);
            reference
        };
        let close = if let Some(existing) = self.q_close {
            existing
        } else {
            let reference = self.reserve()?;
            insert_stream(changes, reference, b"\nQ\n".to_vec(), StreamEncoding::Raw);
            self.q_close = Some(reference);
            reference
        };
        Ok((open, close))
    }

    fn reserve(&mut self) -> Outcome<ObjRef> {
        let number = self.next_object;
        self.next_object = self
            .next_object
            .checked_add(1)
            .ok_or_else(|| Failure::limit("too many PDF objects"))?;
        Ok(ObjRef {
            generation: 0,
            number,
        })
    }
}

struct PageResources {
    ext_gstates: Dict,
    fonts: Dict,
    root: Dict,
    used_fonts: HashSet<Vec<u8>>,
    used_gstates: HashSet<Vec<u8>>,
}

impl PageResources {
    fn add_font(&mut self, reference: ObjRef) -> Vec<u8> {
        for (name, value) in &self.fonts.entries {
            if *value == Object::Ref(reference) {
                return name.clone();
            }
        }
        let name = fresh_resource_name(&self.used_fonts, "SkOvF");
        let _: bool = self.used_fonts.insert(name.clone());
        self.fonts.insert(&name, Object::Ref(reference));
        name
    }

    fn add_gstate(&mut self, reference: ObjRef) -> Vec<u8> {
        for (name, value) in &self.ext_gstates.entries {
            if *value == Object::Ref(reference) {
                return name.clone();
            }
        }
        let name = fresh_resource_name(&self.used_gstates, "SkOvGs");
        let _: bool = self.used_gstates.insert(name.clone());
        self.ext_gstates.insert(&name, Object::Ref(reference));
        name
    }

    fn finish(mut self) -> Dict {
        if !self.fonts.entries.is_empty() {
            self.root.insert(b"Font", Object::Dict(self.fonts));
        }
        if !self.ext_gstates.entries.is_empty() {
            self.root
                .insert(b"ExtGState", Object::Dict(self.ext_gstates));
        }
        self.root
    }

    fn load(document: &Document<'_>, page: &Page) -> Outcome<Self> {
        let base = page
            .dict
            .get(b"Resources")
            .cloned()
            .unwrap_or_else(|| page.resources_for_write());
        let root = follow_dict(document, &base)?;
        let fonts = match root.get(b"Font") {
            Some(value) => follow_dict(document, value)?,
            None => Dict::default(),
        };
        let ext_gstates = match root.get(b"ExtGState") {
            Some(value) => follow_dict(document, value)?,
            None => Dict::default(),
        };
        let used_fonts = fonts.entries.iter().map(|(name, _)| name.clone()).collect();
        let used_gstates = ext_gstates
            .entries
            .iter()
            .map(|(name, _)| name.clone())
            .collect();
        Ok(Self {
            ext_gstates,
            fonts,
            root,
            used_fonts,
            used_gstates,
        })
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
#[must_use = "the stamped PDF is the result of the operation"]
pub fn add_page_numbers(
    pdf: &[u8],
    options: &PageNumbersOptions,
    write_options: &OverlayWriteOptions,
    limits: &Limits,
) -> Outcome<Vec<u8>> {
    apply_overlay(
        pdf,
        &OverlayOptions {
            invalidate_signatures: write_options.invalidate_signatures,
            page_numbers: Some(options.clone()),
            watermark: None,
        },
        limits,
    )
}

#[expect(
    clippy::missing_errors_doc,
    reason = "the TypeScript bindings document the public error contract"
)]
#[expect(
    clippy::missing_inline_in_public_items,
    reason = "release LTO chooses inlining across the internal Rust boundary"
)]
#[must_use = "the watermarked PDF is the result of the operation"]
pub fn add_watermark(
    pdf: &[u8],
    options: &WatermarkOptions,
    write_options: &OverlayWriteOptions,
    limits: &Limits,
) -> Outcome<Vec<u8>> {
    apply_overlay(
        pdf,
        &OverlayOptions {
            invalidate_signatures: write_options.invalidate_signatures,
            page_numbers: None,
            watermark: Some(options.clone()),
        },
        limits,
    )
}

#[expect(
    clippy::missing_errors_doc,
    reason = "the TypeScript bindings document the public error contract"
)]
#[expect(
    clippy::missing_inline_in_public_items,
    reason = "release LTO chooses inlining across the internal Rust boundary"
)]
#[expect(
    clippy::module_name_repetitions,
    reason = "apply_overlay names the combined overlay entry point"
)]
#[must_use = "the overlaid PDF is the result of the operation"]
pub fn apply_overlay(pdf: &[u8], options: &OverlayOptions, limits: &Limits) -> Outcome<Vec<u8>> {
    if options.page_numbers.is_none() && options.watermark.is_none() {
        return Err(Failure::request(
            "overlay requires pageNumbers or watermark options",
        ));
    }
    let document = Document::open(pdf, limits)?;
    if document.is_encrypted() {
        return Err(Failure::new(
            FailureCode::EncryptedPdf,
            "encrypted PDFs cannot be modified without a password",
        ));
    }
    if !options.invalidate_signatures && contains_signature(pdf) {
        return Err(Failure::new(
            FailureCode::SignedPdf,
            "PDF contains signatures; pass invalidateSignatures to rewrite it",
        ));
    }
    let pages = document.pages()?;
    if pages.is_empty() {
        return Err(Failure::invalid("document has no pages"));
    }
    let number_pages = match &options.page_numbers {
        Some(config) => {
            validate_page_numbers(config)?;
            Some(selected_pages(pages.len(), config.pages.as_deref())?)
        }
        None => None,
    };
    let (watermark_pages, watermark_bytes) = match &options.watermark {
        Some(config) => {
            let encoded = validate_watermark(config)?;
            let selected = selected_pages(pages.len(), config.pages.as_deref())?;
            (Some(selected), Some(encoded))
        }
        None => (None, None),
    };
    let page_count = u32::try_from(pages.len()).unwrap_or(u32::MAX);
    let mut changes = Changes::default();
    let mut assets = SharedAssets::new(&document);
    for (index, page) in pages.iter().enumerate() {
        let number_config = options.page_numbers.as_ref().filter(|config| {
            !(config.skip_first_page && index == 0)
                && number_pages
                    .as_ref()
                    .is_some_and(|set| set.contains(&index))
        });
        let watermark_pair = options
            .watermark
            .as_ref()
            .zip(watermark_bytes.as_deref())
            .filter(|_| {
                watermark_pages
                    .as_ref()
                    .is_some_and(|set| set.contains(&index))
            });
        if number_config.is_none() && watermark_pair.is_none() {
            continue;
        }
        stamp_page(
            &document,
            page,
            index,
            page_count,
            number_config,
            watermark_pair,
            &mut assets,
            &mut changes,
        )?;
    }
    rewrite(&document, &changes, Packing::Classic)
}

#[expect(
    clippy::too_many_arguments,
    reason = "stamping a single page combines document context, overlay configs, and shared object pools"
)]
fn stamp_page(
    document: &Document<'_>,
    page: &Page,
    index: usize,
    page_count: u32,
    number_config: Option<&PageNumbersOptions>,
    watermark_pair: Option<(&WatermarkOptions, &[u8])>,
    assets: &mut SharedAssets,
    changes: &mut Changes,
) -> Outcome<()> {
    let page_ref = page
        .obj_ref
        .ok_or_else(|| Failure::invalid("page is missing an object reference"))?;
    let mut resources = PageResources::load(document, page)?;
    let (vis_w, vis_h, frame_ctm) = visual_frame(visible_box(page), page.info.rotate);
    let mut behind = Vec::new();
    let mut above = Vec::new();
    if let Some((config, encoded)) = watermark_pair {
        let weight = if config.bold {
            FontWeight::Bold
        } else {
            FontWeight::Regular
        };
        let font_ref = assets.font(changes, weight)?;
        let font_name = resources.add_font(font_ref);
        let gs_name = if config.opacity < 1.0_f64 {
            let gs_ref = assets.opacity_state(changes, config.opacity)?;
            Some(resources.add_gstate(gs_ref))
        } else {
            None
        };
        let target = match config.layer {
            OverlayLayer::Above => &mut above,
            OverlayLayer::Behind => &mut behind,
        };
        append_watermark_ops(
            target,
            config,
            encoded,
            &font_name,
            gs_name.as_deref(),
            vis_w,
            vis_h,
            frame_ctm,
        );
    }
    if let Some(config) = number_config {
        let ordinal = config
            .start_page
            .saturating_add(u32::try_from(index).unwrap_or(u32::MAX));
        let total = config
            .start_page
            .saturating_sub(1)
            .saturating_add(page_count);
        let formatted = format_page_number(&config.format, ordinal, total);
        let encoded = encode_win_ansi(&formatted)?;
        let weight = if config.bold {
            FontWeight::Bold
        } else {
            FontWeight::Regular
        };
        let font_ref = assets.font(changes, weight)?;
        let font_name = resources.add_font(font_ref);
        let gs_name = if config.opacity < 1.0_f64 {
            let gs_ref = assets.opacity_state(changes, config.opacity)?;
            Some(resources.add_gstate(gs_ref))
        } else {
            None
        };
        append_page_number_ops(
            &mut above,
            config,
            &encoded,
            &font_name,
            gs_name.as_deref(),
            vis_w,
            vis_h,
            frame_ctm,
        );
    }
    let existing = existing_contents(document, &page.dict)?;
    let mut content_items = Vec::new();
    if !behind.is_empty() {
        let behind_ref = assets.reserve()?;
        insert_stream(changes, behind_ref, behind, StreamEncoding::Flate);
        content_items.push(Object::Ref(behind_ref));
    }
    if !existing.is_empty() {
        let (open_ref, close_ref) = assets.q_wrapper(changes)?;
        content_items.push(Object::Ref(open_ref));
        content_items.extend(existing);
        content_items.push(Object::Ref(close_ref));
    }
    if !above.is_empty() {
        let above_ref = assets.reserve()?;
        insert_stream(changes, above_ref, above, StreamEncoding::Flate);
        content_items.push(Object::Ref(above_ref));
    }
    let mut updated_page = page.dict.clone();
    updated_page.insert(b"Resources", Object::Dict(resources.finish()));
    if content_items.len() == 1 {
        if let Some(only) = content_items.into_iter().next() {
            updated_page.insert(b"Contents", only);
        }
    } else if !content_items.is_empty() {
        updated_page.insert(b"Contents", Object::Array(content_items));
    }
    changes.insert(
        page_ref.number,
        Body {
            data: None,
            generation: 0,
            object: Object::Dict(updated_page),
        },
    );
    Ok(())
}

#[expect(
    clippy::too_many_arguments,
    reason = "rendering a page number needs geometry, styling, and allocated resource names together"
)]
fn append_page_number_ops(
    out: &mut Vec<u8>,
    config: &PageNumbersOptions,
    encoded: &[u8],
    font_name: &[u8],
    gs_name: Option<&[u8]>,
    vis_w: f64,
    vis_h: f64,
    frame_ctm: [f64; 6],
) {
    let font = if config.bold {
        Standard14Font::HelveticaBold
    } else {
        Standard14Font::Helvetica
    };
    let text_w = text_width(encoded, font, config.font_size);
    let ascent = config.font_size * 0.72_f64;
    let x = match config.position {
        PageNumberPosition::BottomLeft | PageNumberPosition::TopLeft => config.margin,
        PageNumberPosition::BottomCenter | PageNumberPosition::TopCenter => {
            ((vis_w - text_w) * 0.5_f64).max(0.0_f64)
        }
        PageNumberPosition::BottomRight | PageNumberPosition::TopRight => {
            (vis_w - config.margin - text_w).max(0.0_f64)
        }
    };
    let y = match config.position {
        PageNumberPosition::BottomCenter
        | PageNumberPosition::BottomLeft
        | PageNumberPosition::BottomRight => config.margin,
        PageNumberPosition::TopCenter
        | PageNumberPosition::TopLeft
        | PageNumberPosition::TopRight => (vis_h - config.margin - ascent).max(0.0_f64),
    };
    out.extend_from_slice(b"q\n");
    push_matrix(out, frame_ctm);
    if let Some(gs) = gs_name {
        out.push(b'/');
        out.extend_from_slice(gs);
        out.extend_from_slice(b" gs\n");
    }
    push_rgb_fill(out, config.color);
    out.extend_from_slice(b"BT /");
    out.extend_from_slice(font_name);
    out.push(b' ');
    push_number(out, config.font_size);
    out.extend_from_slice(b" Tf 1 0 0 1 ");
    push_number(out, x);
    out.push(b' ');
    push_number(out, y);
    out.extend_from_slice(b" Tm ");
    serialize(out, &Object::String(encoded.to_vec()), &Object::Ref);
    out.extend_from_slice(b" Tj ET\nQ\n");
}

#[expect(
    clippy::too_many_arguments,
    reason = "rendering a watermark needs geometry, styling, and allocated resource names together"
)]
fn append_watermark_ops(
    out: &mut Vec<u8>,
    config: &WatermarkOptions,
    encoded: &[u8],
    font_name: &[u8],
    gs_name: Option<&[u8]>,
    vis_w: f64,
    vis_h: f64,
    frame_ctm: [f64; 6],
) {
    let font = if config.bold {
        Standard14Font::HelveticaBold
    } else {
        Standard14Font::Helvetica
    };
    let theta = config.angle_degrees.to_radians();
    let cos = theta.cos();
    let sin = theta.sin();
    let layout = if config.tiled {
        WatermarkLayout::Tiled
    } else {
        WatermarkLayout::Single
    };
    let font_size = config
        .font_size
        .unwrap_or_else(|| auto_watermark_font_size(encoded, font, vis_w, vis_h, cos, sin, layout));
    let text_w = text_width(encoded, font, font_size);
    let cap_h = font_size * 0.72_f64;
    out.extend_from_slice(b"q\n");
    push_matrix(out, frame_ctm);
    out.extend_from_slice(b"0 0 ");
    push_number(out, vis_w);
    out.push(b' ');
    push_number(out, vis_h);
    out.extend_from_slice(b" re W n\n");
    if let Some(gs) = gs_name {
        out.push(b'/');
        out.extend_from_slice(gs);
        out.extend_from_slice(b" gs\n");
    }
    push_rgb_fill(out, config.color);
    match layout {
        WatermarkLayout::Tiled => {
            let step_x = (text_w * 1.4_f64).max(vis_w / 3.0_f64).max(80.0_f64);
            let step_y = (font_size * 4.0_f64).max(vis_h / 4.0_f64).max(80.0_f64);
            let mut emitted = 0_usize;
            let mut row = 0_u32;
            let mut cy = 0.0_f64;
            while cy <= vis_h + step_y * 0.5_f64 && emitted < MAX_TILES {
                let offset = if row.is_multiple_of(2) {
                    0.0_f64
                } else {
                    step_x * 0.5_f64
                };
                let mut cx = offset;
                while cx <= vis_w + step_x * 0.5_f64 && emitted < MAX_TILES {
                    push_centered_rotated_text(
                        out, font_name, font_size, encoded, text_w, cap_h, cx, cy, cos, sin,
                    );
                    emitted = emitted.saturating_add(1);
                    cx += step_x;
                }
                row = row.saturating_add(1);
                cy += step_y;
            }
        }
        WatermarkLayout::Single => {
            push_centered_rotated_text(
                out,
                font_name,
                font_size,
                encoded,
                text_w,
                cap_h,
                vis_w * 0.5_f64,
                vis_h * 0.5_f64,
                cos,
                sin,
            );
        }
    }
    out.extend_from_slice(b"Q\n");
}

fn auto_watermark_font_size(
    encoded: &[u8],
    font: Standard14Font,
    vis_w: f64,
    vis_h: f64,
    cos: f64,
    sin: f64,
    layout: WatermarkLayout,
) -> f64 {
    if matches!(layout, WatermarkLayout::Tiled) {
        return (vis_w.min(vis_h) * 0.055_f64).clamp(14.0_f64, 36.0_f64);
    }
    let unit_w = text_width(encoded, font, 1.0_f64).max(0.5_f64);
    let cos_abs = cos.abs();
    let sin_abs = sin.abs();
    let horiz = if cos_abs > 1.0e-4_f64 {
        (vis_w * 0.8_f64) / cos_abs
    } else {
        f64::INFINITY
    };
    let vert = if sin_abs > 1.0e-4_f64 {
        (vis_h * 0.8_f64) / sin_abs
    } else {
        f64::INFINITY
    };
    let diagonal = (vis_w * vis_w + vis_h * vis_h).sqrt() * 0.8_f64;
    let available = horiz.min(vert).min(diagonal);
    let height_cap = (vis_w.min(vis_h) * 0.18_f64).max(12.0_f64);
    (available / unit_w)
        .min(height_cap)
        .clamp(12.0_f64, 96.0_f64)
}

fn encode_win_ansi(text: &str) -> Outcome<Vec<u8>> {
    text.chars()
        .map(|character| {
            let unicode = u16::try_from(u32::from(character)).unwrap_or(0);
            if matches!(unicode, 0x20..=0x7E | 0xA0..=0xFF) {
                return u8::try_from(unicode).ok();
            }
            (0x80_u8..=0x9F).find(|&code| unicode != 0 && win_ansi_unicode(code) == unicode)
        })
        .collect::<Option<Vec<u8>>>()
        .ok_or_else(|| Failure::request("overlay text is outside WinAnsiEncoding"))
}

fn existing_contents(document: &Document<'_>, page_dict: &Dict) -> Outcome<Vec<Object>> {
    let Some(contents) = page_dict.get(b"Contents") else {
        return Ok(Vec::new());
    };
    match contents {
        Object::Array(items) => Ok(items.clone()),
        Object::Ref(reference) => {
            let resolved = document.load(*reference)?;
            match &*resolved {
                Object::Array(items) => Ok(items.clone()),
                Object::Null => Ok(Vec::new()),
                Object::Bool(_)
                | Object::Dict(_)
                | Object::Integer(_)
                | Object::Name(_)
                | Object::Real(_)
                | Object::Ref(_)
                | Object::Stream(_)
                | Object::String(_) => Ok(vec![Object::Ref(*reference)]),
            }
        }
        Object::Bool(_)
        | Object::Dict(_)
        | Object::Integer(_)
        | Object::Name(_)
        | Object::Null
        | Object::Real(_)
        | Object::Stream(_)
        | Object::String(_) => Ok(vec![contents.clone()]),
    }
}

fn follow_dict(document: &Document<'_>, object: &Object) -> Outcome<Dict> {
    let resolved = document.follow(object)?;
    Ok(resolved.as_dict().cloned().unwrap_or_default())
}

fn format_page_number(template: &str, page: u32, total: u32) -> String {
    let mut out = String::with_capacity(template.len().saturating_add(16));
    let mut rest = template;
    while let Some(open) = rest.find('{') {
        let Some((prefix, after_open)) = rest.split_at_checked(open) else {
            break;
        };
        out.push_str(prefix);
        let Some(close) = after_open.find('}') else {
            out.push_str(after_open);
            return out;
        };
        let token = after_open.get(1..close).unwrap_or_default();
        if let Some(rendered) = render_placeholder(token, page, total) {
            out.push_str(&rendered);
        } else if let Some(raw) = after_open.get(..close.saturating_add(1)) {
            out.push_str(raw);
        }
        rest = after_open
            .get(close.saturating_add(1)..)
            .unwrap_or_default();
    }
    out.push_str(rest);
    out
}

fn fresh_resource_name(used: &HashSet<Vec<u8>>, prefix: &str) -> Vec<u8> {
    for counter in 0..MAX_NAME_TRIES {
        let candidate = format!("{prefix}{counter}").into_bytes();
        if !used.contains(&candidate) {
            return candidate;
        }
    }
    format!("{prefix}Extra").into_bytes()
}

fn insert_stream(
    changes: &mut Changes,
    reference: ObjRef,
    data: Vec<u8>,
    encoding: StreamEncoding,
) {
    let mut dict = Dict::default();
    let payload = match encoding {
        StreamEncoding::Flate => {
            dict.insert(b"Filter", Object::Name(b"FlateDecode".to_vec()));
            zlib_compress(&data)
        }
        StreamEncoding::Raw => data,
    };
    changes.insert(
        reference.number,
        Body {
            data: Some(payload),
            generation: 0,
            object: Object::Stream(Stream {
                data: 0..0,
                decrypted: None,
                dict,
            }),
        },
    );
}

#[expect(
    clippy::too_many_arguments,
    reason = "emits one centered rotated text operator sequence with precomputed trig values"
)]
fn push_centered_rotated_text(
    out: &mut Vec<u8>,
    font_name: &[u8],
    font_size: f64,
    encoded: &[u8],
    text_w: f64,
    cap_h: f64,
    cx: f64,
    cy: f64,
    cos: f64,
    sin: f64,
) {
    let half_w = text_w * 0.5_f64;
    let half_h = cap_h * 0.5_f64;
    let tx = cx - half_w * cos + half_h * sin;
    let ty = cy - half_w * sin - half_h * cos;
    out.extend_from_slice(b"BT /");
    out.extend_from_slice(font_name);
    out.push(b' ');
    push_number(out, font_size);
    out.extend_from_slice(b" Tf ");
    for value in [cos, sin, -sin, cos, tx, ty] {
        push_number(out, value);
        out.push(b' ');
    }
    out.extend_from_slice(b"Tm ");
    serialize(out, &Object::String(encoded.to_vec()), &Object::Ref);
    out.extend_from_slice(b" Tj ET\n");
}

fn push_matrix(out: &mut Vec<u8>, matrix: [f64; 6]) {
    for value in matrix {
        push_number(out, value);
        out.push(b' ');
    }
    out.extend_from_slice(b"cm\n");
}

fn push_number(out: &mut Vec<u8>, value: f64) {
    serialize(out, &number_object(value), &Object::Ref);
}

fn push_rgb_fill(out: &mut Vec<u8>, color: RgbColor) {
    for channel in [color.red, color.green, color.blue] {
        push_number(out, channel);
        out.push(b' ');
    }
    out.extend_from_slice(b"rg\n");
}

fn render_placeholder(token: &str, page: u32, total: u32) -> Option<String> {
    let (name, width) = match token.split_once(':') {
        Some((key, spec)) => {
            let digits = spec.strip_prefix('0')?;
            let parsed = digits.parse::<usize>().ok()?;
            if !(1..=9).contains(&parsed) {
                return None;
            }
            (key, Some(parsed))
        }
        None => (token, None),
    };
    let value = match name {
        "page" => page,
        "total" => total,
        _ => return None,
    };
    Some(width.map_or_else(|| value.to_string(), |pad| format!("{value:0pad$}")))
}

fn selected_pages(page_count: usize, ranges: Option<&[PageRange]>) -> Outcome<HashSet<usize>> {
    let Some(list) = ranges else {
        return Ok((0..page_count).collect());
    };
    if list.is_empty() {
        return Err(Failure::request("page range list is empty"));
    }
    let mut indexes = HashSet::new();
    for range in list {
        if range.start > range.end {
            return Err(Failure::request("page range is reversed"));
        }
        let start = usize::try_from(range.start).unwrap_or(usize::MAX);
        let end = usize::try_from(range.end).unwrap_or(usize::MAX);
        if end >= page_count {
            return Err(Failure::request("page range is out of range"));
        }
        for index in start..=end {
            let _: bool = indexes.insert(index);
        }
    }
    Ok(indexes)
}

fn text_width(encoded: &[u8], font: Standard14Font, font_size: f64) -> f64 {
    let widths = font.widths();
    let units = encoded.iter().fold(0_u64, |sum, &code| {
        let width = widths.get(usize::from(code)).copied().unwrap_or(500);
        sum.saturating_add(u64::from(width))
    });
    let units_f64 = f64::from(u32::try_from(units).unwrap_or(u32::MAX));
    units_f64 * font_size / 1000.0_f64
}

fn validate_color(color: RgbColor) -> Outcome<()> {
    for channel in [color.red, color.green, color.blue] {
        if !channel.is_finite() || !(0.0_f64..=1.0_f64).contains(&channel) {
            return Err(Failure::request(
                "overlay color channels must be between 0 and 1",
            ));
        }
    }
    Ok(())
}

fn validate_page_numbers(config: &PageNumbersOptions) -> Outcome<()> {
    if config.format.is_empty() {
        return Err(Failure::request("page number format must not be empty"));
    }
    if config.start_page == 0 {
        return Err(Failure::request("startPage must be at least 1"));
    }
    if !config.font_size.is_finite()
        || !(MIN_FONT_SIZE..=MAX_PAGE_NUMBER_FONT_SIZE).contains(&config.font_size)
    {
        return Err(Failure::request(
            "page number fontSize must be between 4 and 200",
        ));
    }
    if !config.margin.is_finite() || !(0.0_f64..=MAX_MARGIN).contains(&config.margin) {
        return Err(Failure::request(
            "page number margin must be between 0 and 720",
        ));
    }
    if !config.opacity.is_finite() || !(MIN_OPACITY..=1.0_f64).contains(&config.opacity) {
        return Err(Failure::request(
            "page number opacity must be between 0.05 and 1",
        ));
    }
    validate_color(config.color)
}

fn validate_watermark(config: &WatermarkOptions) -> Outcome<Vec<u8>> {
    if config.text.is_empty() {
        return Err(Failure::request("watermark text must not be empty"));
    }
    if !config.angle_degrees.is_finite()
        || !(-360.0_f64..=360.0_f64).contains(&config.angle_degrees)
    {
        return Err(Failure::request(
            "watermark angle must be between -360 and 360 degrees",
        ));
    }
    if !config.opacity.is_finite() || !(MIN_OPACITY..=1.0_f64).contains(&config.opacity) {
        return Err(Failure::request(
            "watermark opacity must be between 0.05 and 1",
        ));
    }
    if let Some(size) = config.font_size
        && (!size.is_finite() || !(MIN_FONT_SIZE..=MAX_FONT_SIZE).contains(&size))
    {
        return Err(Failure::request(
            "watermark fontSize must be between 4 and 500",
        ));
    }
    validate_color(config.color)?;
    encode_win_ansi(&config.text)
}

fn visible_box(page: &Page) -> [f64; 4] {
    let [m0, m1, m2, m3] = page.info.media_box;
    let [c0, c1, c2, c3] = page.info.crop_box;
    let x0 = m0.min(m2).max(c0.min(c2));
    let y0 = m1.min(m3).max(c1.min(c3));
    let x1 = m0.max(m2).min(c0.max(c2));
    let y1 = m1.max(m3).min(c1.max(c3));
    if x1 > x0 && y1 > y0 {
        [x0, y0, x1, y1]
    } else {
        [m0.min(m2), m1.min(m3), m0.max(m2), m1.max(m3)]
    }
}

fn visual_frame(box_rect: [f64; 4], rotate: i32) -> (f64, f64, [f64; 6]) {
    let [x0, y0, x1, y1] = box_rect;
    let width = (x1 - x0).max(1.0_f64);
    let height = (y1 - y0).max(1.0_f64);
    match rotate.rem_euclid(360_i32) {
        90_i32 => (height, width, [0.0_f64, 1.0_f64, -1.0_f64, 0.0_f64, x1, y0]),
        180_i32 => (
            width,
            height,
            [-1.0_f64, 0.0_f64, 0.0_f64, -1.0_f64, x1, y1],
        ),
        270_i32 => (height, width, [0.0_f64, -1.0_f64, 1.0_f64, 0.0_f64, x0, y1]),
        _ => (width, height, [1.0_f64, 0.0_f64, 0.0_f64, 1.0_f64, x0, y0]),
    }
}

#[cfg(test)]
mod tests {
    use std::env::temp_dir;
    use std::fs;
    use std::process::{Command, id as process_id};

    use super::*;
    use crate::document::PageRequest;
    use crate::layout::{TextOptions, document_text};
    use crate::object::Resolver as _;
    use crate::test_pdf::{PageSpec, build, document, page, stream_object, text};

    const SIGNED: &[u8] = include_bytes!("../tests/fixtures/pdf/icp-signed.pdf");

    fn extract_pages_text(pdf: &[u8]) -> Vec<String> {
        document_text(
            pdf,
            PageRequest::Indexes(None),
            &Limits::default(),
            TextOptions {
                drop_running: false,
                markdown: false,
                merge_across_pages: false,
            },
        )
        .expect("extract text")
    }

    fn qpdf_check_if_installed(pdf: &[u8], label: &str) {
        if Command::new("qpdf").arg("--version").output().is_err() {
            return;
        }
        let path = temp_dir().join(format!(
            "signature-kit-overlay-{label}-{}.pdf",
            process_id()
        ));
        fs::write(&path, pdf).expect("write temp pdf");
        let status = Command::new("qpdf")
            .args(["--check", path.to_str().expect("utf8 path")])
            .status()
            .expect("run qpdf");
        let _removed = fs::remove_file(&path);
        assert!(status.success(), "qpdf --check failed for {label}");
    }

    #[test]
    fn page_numbers_with_portuguese_accents_skip_first_and_extract_cleanly() {
        let pdf = document(
            &[
                page(text(72.0, 720.0, 12.0, "Capa")),
                page(text(72.0, 720.0, 12.0, "Clausula Primeira")),
                page(text(72.0, 720.0, 12.0, "Clausula Segunda")),
            ],
            &[],
        );
        #[expect(
            clippy::literal_string_with_formatting_args,
            reason = "template placeholders are evaluated at runtime by format_page_number"
        )]
        let template =
            "C\u{d3}PIA LICITA\u{c7}\u{c3}O \u{2014} Folha {page:02}/{total:02}".to_owned();
        let stamped = add_page_numbers(
            &pdf,
            &PageNumbersOptions {
                format: template,
                position: PageNumberPosition::BottomRight,
                skip_first_page: true,
                ..PageNumbersOptions::default()
            },
            &OverlayWriteOptions::default(),
            &Limits::default(),
        )
        .expect("page numbers");
        qpdf_check_if_installed(&stamped, "page-numbers");
        let extracted = extract_pages_text(&stamped);
        assert_eq!(extracted.len(), 3);
        assert!(extracted[0].contains("Capa"));
        assert!(!extracted[0].contains("Folha"));
        assert!(extracted[1].contains("Clausula Primeira"));
        assert!(
            extracted[1].contains("C\u{d3}PIA LICITA\u{c7}\u{c3}O \u{2014} Folha 02/03"),
            "{:?}",
            extracted[1]
        );
        assert!(
            extracted[2].contains("C\u{d3}PIA LICITA\u{c7}\u{c3}O \u{2014} Folha 03/03"),
            "{:?}",
            extracted[2]
        );
    }

    #[test]
    fn rotated_pages_and_cropped_boxes_place_overlays_in_visual_frame() {
        let rotated = document(
            &[
                PageSpec {
                    content: text(72.0, 720.0, 12.0, "R0"),
                    rotate: 0,
                },
                PageSpec {
                    content: text(72.0, 720.0, 12.0, "R90"),
                    rotate: 90,
                },
                PageSpec {
                    content: text(72.0, 720.0, 12.0, "R180"),
                    rotate: 180,
                },
                PageSpec {
                    content: text(72.0, 720.0, 12.0, "R270"),
                    rotate: 270,
                },
            ],
            &[],
        );
        let stamped = apply_overlay(
            &rotated,
            &OverlayOptions {
                invalidate_signatures: false,
                page_numbers: Some(PageNumbersOptions {
                    format: "Folha {page}/{total}".to_owned(),
                    position: PageNumberPosition::TopRight,
                    ..PageNumbersOptions::default()
                }),
                watermark: Some(WatermarkOptions {
                    layer: OverlayLayer::Behind,
                    opacity: 0.2_f64,
                    text: "CONFIDENCIAL".to_owned(),
                    ..WatermarkOptions::default()
                }),
            },
            &Limits::default(),
        )
        .expect("rotated overlay");
        qpdf_check_if_installed(&stamped, "rotated");
        let doc = Document::open(&stamped, &Limits::default()).expect("reopen rotated");
        let pages = doc.pages().expect("pages");
        assert_eq!(pages.len(), 4);
        assert_eq!(pages[0].info.rotate, 0_i32);
        assert_eq!(pages[1].info.rotate, 90_i32);
        assert_eq!(pages[2].info.rotate, 180_i32);
        assert_eq!(pages[3].info.rotate, 270_i32);
        let extracted = extract_pages_text(&stamped);
        for (index, page_text) in extracted.iter().enumerate() {
            let expected_num = format!("Folha {}/4", index.saturating_add(1));
            assert!(page_text.contains(&expected_num), "{page_text:?}");
            assert!(page_text.contains("CONFIDENCIAL"), "{page_text:?}");
        }
        let cropped = build(&[
            (1, "<< /Type /Catalog /Pages 2 0 R >>".to_owned()),
            (2, "<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_owned()),
            (
                3,
                "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /CropBox [50 60 550 740] /Contents 5 0 R /Resources << /Font << /F1 4 0 R >> >> >>"
                    .to_owned(),
            ),
            (
                4,
                "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>"
                    .to_owned(),
            ),
            (5, stream_object("", &text(100.0, 500.0, 12.0, "CroppedBody"))),
        ]);
        let cropped_stamped = add_page_numbers(
            &cropped,
            &PageNumbersOptions {
                format: "P{page}".to_owned(),
                position: PageNumberPosition::BottomCenter,
                ..PageNumbersOptions::default()
            },
            &OverlayWriteOptions::default(),
            &Limits::default(),
        )
        .expect("cropped stamp");
        qpdf_check_if_installed(&cropped_stamped, "cropped");
        let cropped_text = extract_pages_text(&cropped_stamped);
        assert!(cropped_text[0].contains("CroppedBody"));
        assert!(cropped_text[0].contains("P1"));
    }

    #[test]
    fn opacity_extgstate_and_graphics_state_wrapping_isolate_existing_streams() {
        let pdf = build(&[
            (1, "<< /Type /Catalog /Pages 2 0 R >>".to_owned()),
            (2, "<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_owned()),
            (
                3,
                "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Contents 6 0 R /Resources << /Font << /F1 4 0 R /SkOvF0 4 0 R >> /ExtGState << /SkOvGs0 5 0 R >> >> >>"
                    .to_owned(),
            ),
            (
                4,
                "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>"
                    .to_owned(),
            ),
            (5, "<< /Type /ExtGState /ca 0.9 /CA 0.9 >>".to_owned()),
            (
                6,
                stream_object(
                    "",
                    "0.1 0 0 0.1 0 0 cm 1 0 0 rg BT /F1 12 Tf 100 700 Td (LeakedState) Tj ET\n",
                ),
            ),
        ]);
        let watermarked = add_watermark(
            &pdf,
            &WatermarkOptions {
                opacity: 0.3_f64,
                text: "C\u{d3}PIA PARA LICITA\u{c7}\u{c3}O".to_owned(),
                tiled: true,
                ..WatermarkOptions::default()
            },
            &OverlayWriteOptions::default(),
            &Limits::default(),
        )
        .expect("watermark");
        qpdf_check_if_installed(&watermarked, "isolation");
        let doc = Document::open(&watermarked, &Limits::default()).expect("reopen");
        let page = &doc.pages().expect("pages")[0];
        let contents = doc
            .follow(page.dict.get(b"Contents").expect("contents"))
            .expect("follow contents");
        let items = contents.as_array().expect("wrapped contents array");
        assert_eq!(items.len(), 4);
        let first_stream = doc
            .stream_data(
                doc.follow(&items[0])
                    .expect("q")
                    .as_stream()
                    .expect("q stream"),
            )
            .expect("q data");
        let third_stream = doc
            .stream_data(
                doc.follow(&items[2])
                    .expect("Q")
                    .as_stream()
                    .expect("Q stream"),
            )
            .expect("Q data");
        assert_eq!(first_stream, b"q\n");
        assert_eq!(third_stream, b"\nQ\n");
        let resources = doc
            .follow(page.dict.get(b"Resources").expect("resources"))
            .expect("follow resources");
        let gstates = doc
            .follow(
                resources
                    .as_dict()
                    .expect("res dict")
                    .get(b"ExtGState")
                    .expect("gstate"),
            )
            .expect("follow gstate");
        let gstate_dict = gstates.as_dict().expect("gstate dict");
        assert!(gstate_dict.get(b"SkOvGs0").is_some());
        assert!(gstate_dict.get(b"SkOvGs1").is_some());
        let extracted = extract_pages_text(&watermarked);
        assert!(extracted[0].contains("LeakedState"));
        assert!(extracted[0].contains("C\u{d3}PIA PARA LICITA\u{c7}\u{c3}O"));
    }

    #[test]
    fn signed_pdf_fails_closed_unless_invalidate_signatures_is_set() {
        let rejected = add_watermark(
            SIGNED,
            &WatermarkOptions {
                text: "CONFIDENCIAL".to_owned(),
                ..WatermarkOptions::default()
            },
            &OverlayWriteOptions::default(),
            &Limits::default(),
        )
        .unwrap_err();
        assert_eq!(rejected.code, FailureCode::SignedPdf);
        let allowed = add_watermark(
            SIGNED,
            &WatermarkOptions {
                text: "CONFIDENCIAL".to_owned(),
                ..WatermarkOptions::default()
            },
            &OverlayWriteOptions {
                invalidate_signatures: true,
            },
            &Limits::default(),
        )
        .expect("allowed invalidate");
        qpdf_check_if_installed(&allowed, "signed-invalidated");
        let extracted = extract_pages_text(&allowed);
        assert!(extracted.iter().any(|text| text.contains("CONFIDENCIAL")));
    }

    #[test]
    fn validates_page_ranges_opacity_and_non_winansi_characters() {
        let pdf = document(
            &[
                page(text(72.0, 720.0, 12.0, "One")),
                page(text(72.0, 720.0, 12.0, "Two")),
            ],
            &[],
        );
        let bad_opacity = add_watermark(
            &pdf,
            &WatermarkOptions {
                opacity: 0.01_f64,
                text: "TEST".to_owned(),
                ..WatermarkOptions::default()
            },
            &OverlayWriteOptions::default(),
            &Limits::default(),
        )
        .unwrap_err();
        assert_eq!(bad_opacity.code, FailureCode::InvalidRequest);
        let bad_unicode = add_watermark(
            &pdf,
            &WatermarkOptions {
                text: "\u{6f22}\u{5b57}".to_owned(),
                ..WatermarkOptions::default()
            },
            &OverlayWriteOptions::default(),
            &Limits::default(),
        )
        .unwrap_err();
        assert_eq!(bad_unicode.code, FailureCode::InvalidRequest);
        let ranged = add_page_numbers(
            &pdf,
            &PageNumbersOptions {
                format: "P{page}/{total}".to_owned(),
                pages: Some(vec![PageRange { end: 1, start: 1 }]),
                start_page: 5,
                ..PageNumbersOptions::default()
            },
            &OverlayWriteOptions::default(),
            &Limits::default(),
        )
        .expect("ranged");
        let extracted = extract_pages_text(&ranged);
        assert!(!extracted[0].contains("P5"));
        assert!(extracted[1].contains("P6/6"), "{:?}", extracted[1]);
    }
}
