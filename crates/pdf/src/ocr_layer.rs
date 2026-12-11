use std::collections::{HashMap, HashSet};

use crate::deflate::zlib_compress;
use crate::document::{Document, Page};
use crate::failure::{Failure, FailureCode, Outcome};
use crate::font_tables::{Standard14Font, win_ansi_unicode};
use crate::inspection::Limits;
use crate::object::{Dict, ObjRef, Object, Stream};
use crate::revision::contains_signature;
use crate::write::{Body, Changes, Packing, number_object, rewrite, serialize};

const DEFAULT_ASCENT: f64 = 0.945;
const DEFAULT_DESCENT: f64 = 0.224;
const MAX_FONT_SIZE: f64 = 2_000.0;
const MAX_HORIZ_SCALE: f64 = 10_000.0;
const MAX_NAME_TRIES: usize = 10_000;
const MIN_BOX_SIDE: f64 = 1.0e-3;
const MIN_FONT_SIZE: f64 = 0.5;
const MIN_HORIZ_SCALE: f64 = 1.0;

#[derive(Clone, Debug, PartialEq)]
#[expect(
    clippy::exhaustive_structs,
    reason = "OCR word boxes are a closed contract for embedding searchable text layers"
)]
#[expect(
    clippy::module_name_repetitions,
    reason = "OcrLayerWord distinguishes OCR layer inputs from other word types"
)]
pub struct OcrLayerWord {
    pub rect: [f64; 4],
    pub text: String,
}

#[derive(Clone, Debug, PartialEq)]
#[expect(
    clippy::exhaustive_structs,
    reason = "OCR page word lists are a closed contract for embedding searchable text layers"
)]
#[expect(
    clippy::module_name_repetitions,
    reason = "OcrLayerPage distinguishes OCR layer inputs from document pages"
)]
pub struct OcrLayerPage {
    pub page_index: u32,
    pub words: Vec<OcrLayerWord>,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
#[expect(
    clippy::exhaustive_structs,
    reason = "OCR layer write options are a closed contract"
)]
#[expect(
    clippy::module_name_repetitions,
    reason = "OcrLayerOptions distinguishes OCR layer write options"
)]
pub struct OcrLayerOptions {
    pub invalidate_signatures: bool,
}

#[derive(Clone, Copy)]
enum StreamEncoding {
    Flate,
    Raw,
}

struct SharedAssets {
    font: Option<ObjRef>,
    next_object: u32,
    q_close: Option<ObjRef>,
    q_open: Option<ObjRef>,
}

impl SharedAssets {
    fn font(&mut self, changes: &mut Changes) -> Outcome<ObjRef> {
        if let Some(existing) = self.font {
            return Ok(existing);
        }
        let reference = self.reserve()?;
        let mut dict = Dict::default();
        dict.insert(b"Type", Object::Name(b"Font".to_vec()));
        dict.insert(b"Subtype", Object::Name(b"Type1".to_vec()));
        dict.insert(b"BaseFont", Object::Name(b"Helvetica".to_vec()));
        dict.insert(b"Encoding", Object::Name(b"WinAnsiEncoding".to_vec()));
        changes.insert(
            reference.number,
            Body {
                data: None,
                generation: 0,
                object: Object::Dict(dict),
            },
        );
        self.font = Some(reference);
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
            font: None,
            next_object,
            q_close: None,
            q_open: None,
        }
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
    fonts: Dict,
    root: Dict,
    used_fonts: HashSet<Vec<u8>>,
}

impl PageResources {
    fn add_font(&mut self, reference: ObjRef) -> Vec<u8> {
        for (name, value) in &self.fonts.entries {
            if *value == Object::Ref(reference) {
                return name.clone();
            }
        }
        let name = fresh_resource_name(&self.used_fonts, "SKOcrF");
        let _: bool = self.used_fonts.insert(name.clone());
        self.fonts.insert(&name, Object::Ref(reference));
        name
    }

    fn finish(mut self) -> Dict {
        if !self.fonts.entries.is_empty() {
            self.root.insert(b"Font", Object::Dict(self.fonts));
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
        let used_fonts = fonts.entries.iter().map(|(name, _)| name.clone()).collect();
        Ok(Self {
            fonts,
            root,
            used_fonts,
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
#[must_use = "the searchable PDF is the result of the operation"]
pub fn embed_ocr_text_layer(
    bytes: &[u8],
    pages: &[OcrLayerPage],
    options: &OcrLayerOptions,
    limits: &Limits,
) -> Outcome<Vec<u8>> {
    let document = Document::open(bytes, limits)?;
    if document.is_encrypted() {
        return Err(Failure::new(
            FailureCode::EncryptedPdf,
            "encrypted PDFs cannot be modified without a password",
        ));
    }
    if !options.invalidate_signatures && contains_signature(bytes) {
        return Err(Failure::new(
            FailureCode::SignedPdf,
            "PDF contains signatures; pass invalidateSignatures to rewrite it",
        ));
    }
    let doc_pages = document.pages()?;
    if doc_pages.is_empty() {
        return Err(Failure::invalid("document has no pages"));
    }
    let mut words_by_page: HashMap<usize, Vec<&OcrLayerWord>> = HashMap::new();
    for entry in pages {
        let index = usize::try_from(entry.page_index).unwrap_or(usize::MAX);
        if index >= doc_pages.len() {
            return Err(Failure::request("OCR page index is out of range"));
        }
        for word in &entry.words {
            if !word.rect.iter().all(|coord| coord.is_finite()) {
                return Err(Failure::request(
                    "OCR word rectangle must contain finite coordinates",
                ));
            }
            words_by_page.entry(index).or_default().push(word);
        }
    }
    let mut changes = Changes::default();
    let mut assets = SharedAssets::new(&document);
    for (index, page) in doc_pages.iter().enumerate() {
        let Some(page_words) = words_by_page.get(&index) else {
            continue;
        };
        if page_words.is_empty() {
            continue;
        }
        inject_page_layer(&document, page, page_words, &mut assets, &mut changes)?;
    }
    rewrite(&document, &changes, Packing::Classic)
}

fn inject_page_layer(
    document: &Document<'_>,
    page: &Page,
    words: &[&OcrLayerWord],
    assets: &mut SharedAssets,
    changes: &mut Changes,
) -> Outcome<()> {
    let page_ref = page
        .obj_ref
        .ok_or_else(|| Failure::invalid("page is missing an object reference"))?;
    let mut resources = PageResources::load(document, page)?;
    let font_ref = assets.font(changes)?;
    let font_name = resources.add_font(font_ref);
    let box_rect = visible_box(page);
    let rotate = page.info.rotate;
    let frame_ctm = visual_frame_ctm(box_rect, rotate);
    let mut ops = Vec::new();
    let mut emitted = false;
    for word in words {
        let encoded = encode_win_ansi_lossy(&word.text);
        if encoded.is_empty() {
            continue;
        }
        let [vx0, vy0, vx1, vy1] = pdf_rect_to_visual(box_rect, rotate, word.rect);
        let box_w = vx1 - vx0;
        let box_h = vy1 - vy0;
        if box_w <= MIN_BOX_SIDE || box_h <= MIN_BOX_SIDE {
            continue;
        }
        if !emitted {
            ops.extend_from_slice(b"q\n");
            if !is_identity_matrix(frame_ctm) {
                push_matrix(&mut ops, frame_ctm);
            }
            emitted = true;
        }
        let font_size =
            (box_h / (DEFAULT_ASCENT + DEFAULT_DESCENT)).clamp(MIN_FONT_SIZE, MAX_FONT_SIZE);
        let baseline_y = vy0 + DEFAULT_DESCENT * font_size;
        let unscaled_w = helvetica_width(&encoded, font_size);
        let horiz_scale = if unscaled_w > MIN_BOX_SIDE {
            ((box_w / unscaled_w) * 100.0_f64).clamp(MIN_HORIZ_SCALE, MAX_HORIZ_SCALE)
        } else {
            100.0_f64
        };
        ops.extend_from_slice(b"BT 3 Tr /");
        ops.extend_from_slice(&font_name);
        ops.push(b' ');
        push_number(&mut ops, font_size);
        ops.extend_from_slice(b" Tf ");
        push_number(&mut ops, horiz_scale);
        ops.extend_from_slice(b" Tz 1 0 0 1 ");
        push_number(&mut ops, vx0);
        ops.push(b' ');
        push_number(&mut ops, baseline_y);
        ops.extend_from_slice(b" Tm ");
        serialize(&mut ops, &Object::String(encoded), &Object::Ref);
        ops.extend_from_slice(b" Tj ET\n");
    }
    if !emitted {
        return Ok(());
    }
    ops.extend_from_slice(b"Q\n");
    let existing = existing_contents(document, &page.dict)?;
    let mut content_items = Vec::new();
    if !existing.is_empty() {
        let (open_ref, close_ref) = assets.q_wrapper(changes)?;
        content_items.push(Object::Ref(open_ref));
        content_items.extend(existing);
        content_items.push(Object::Ref(close_ref));
    }
    let layer_ref = assets.reserve()?;
    insert_stream(changes, layer_ref, ops, StreamEncoding::Flate);
    content_items.push(Object::Ref(layer_ref));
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

const fn compose_combining(base: char, mark: char) -> Option<char> {
    match (base, mark) {
        ('a', '\u{0300}') => Some('\u{00E0}'),
        ('a', '\u{0301}') => Some('\u{00E1}'),
        ('a', '\u{0302}') => Some('\u{00E2}'),
        ('a', '\u{0303}') => Some('\u{00E3}'),
        ('a', '\u{0308}') => Some('\u{00E4}'),
        ('A', '\u{0300}') => Some('\u{00C0}'),
        ('A', '\u{0301}') => Some('\u{00C1}'),
        ('A', '\u{0302}') => Some('\u{00C2}'),
        ('A', '\u{0303}') => Some('\u{00C3}'),
        ('A', '\u{0308}') => Some('\u{00C4}'),
        ('c', '\u{0327}') => Some('\u{00E7}'),
        ('C', '\u{0327}') => Some('\u{00C7}'),
        ('e', '\u{0300}') => Some('\u{00E8}'),
        ('e', '\u{0301}') => Some('\u{00E9}'),
        ('e', '\u{0302}') => Some('\u{00EA}'),
        ('e', '\u{0308}') => Some('\u{00EB}'),
        ('E', '\u{0300}') => Some('\u{00C8}'),
        ('E', '\u{0301}') => Some('\u{00C9}'),
        ('E', '\u{0302}') => Some('\u{00CA}'),
        ('E', '\u{0308}') => Some('\u{00CB}'),
        ('i', '\u{0300}') => Some('\u{00EC}'),
        ('i', '\u{0301}') => Some('\u{00ED}'),
        ('i', '\u{0302}') => Some('\u{00EE}'),
        ('i', '\u{0308}') => Some('\u{00EF}'),
        ('I', '\u{0300}') => Some('\u{00CC}'),
        ('I', '\u{0301}') => Some('\u{00CD}'),
        ('I', '\u{0302}') => Some('\u{00CE}'),
        ('I', '\u{0308}') => Some('\u{00CF}'),
        ('n', '\u{0303}') => Some('\u{00F1}'),
        ('N', '\u{0303}') => Some('\u{00D1}'),
        ('o', '\u{0300}') => Some('\u{00F2}'),
        ('o', '\u{0301}') => Some('\u{00F3}'),
        ('o', '\u{0302}') => Some('\u{00F4}'),
        ('o', '\u{0303}') => Some('\u{00F5}'),
        ('o', '\u{0308}') => Some('\u{00F6}'),
        ('O', '\u{0300}') => Some('\u{00D2}'),
        ('O', '\u{0301}') => Some('\u{00D3}'),
        ('O', '\u{0302}') => Some('\u{00D4}'),
        ('O', '\u{0303}') => Some('\u{00D5}'),
        ('O', '\u{0308}') => Some('\u{00D6}'),
        ('u', '\u{0300}') => Some('\u{00F9}'),
        ('u', '\u{0301}') => Some('\u{00FA}'),
        ('u', '\u{0302}') => Some('\u{00FB}'),
        ('u', '\u{0308}') => Some('\u{00FC}'),
        ('U', '\u{0300}') => Some('\u{00D9}'),
        ('U', '\u{0301}') => Some('\u{00DA}'),
        ('U', '\u{0302}') => Some('\u{00DB}'),
        ('U', '\u{0308}') => Some('\u{00DC}'),
        _ => None,
    }
}

fn encode_win_ansi_char(character: char) -> Option<u8> {
    let unicode = u16::try_from(u32::from(character)).ok()?;
    if unicode == 0x00A0 {
        return Some(b' ');
    }
    if matches!(unicode, 0x20..=0x7E | 0xA1..=0xFF) {
        return u8::try_from(unicode).ok();
    }
    (0x80_u8..=0x9F).find(|&code| unicode != 0 && win_ansi_unicode(code) == unicode)
}

fn transliterate_fallback(character: char) -> &'static [u8] {
    match character {
        '\t' | '\n' | '\r' | '\u{2000}'..='\u{200A}' | '\u{202F}' | '\u{205F}' | '\u{3000}' => b" ",
        '\u{0300}'..='\u{036F}' | '\u{200B}'..='\u{200F}' | '\u{FEFF}' => b"",
        '\u{2010}'..='\u{2012}' | '\u{2015}' | '\u{2212}' => b"-",
        '\u{2116}' => b"No",
        '\u{FB00}' => b"ff",
        '\u{FB01}' => b"fi",
        '\u{FB02}' => b"fl",
        '\u{FB03}' => b"ffi",
        '\u{FB04}' => b"ffl",
        '\u{0100}' | '\u{0102}' | '\u{0104}' => b"A",
        '\u{0101}' | '\u{0103}' | '\u{0105}' => b"a",
        '\u{0106}' | '\u{0108}' | '\u{010A}' | '\u{010C}' => b"C",
        '\u{0107}' | '\u{0109}' | '\u{010B}' | '\u{010D}' => b"c",
        '\u{010E}' | '\u{0110}' => b"D",
        '\u{010F}' | '\u{0111}' => b"d",
        '\u{0112}' | '\u{0114}' | '\u{0116}' | '\u{0118}' | '\u{011A}' => b"E",
        '\u{0113}' | '\u{0115}' | '\u{0117}' | '\u{0119}' | '\u{011B}' => b"e",
        '\u{0128}' | '\u{012A}' | '\u{012C}' | '\u{012E}' | '\u{0130}' => b"I",
        '\u{0129}' | '\u{012B}' | '\u{012D}' | '\u{012F}' | '\u{0131}' => b"i",
        '\u{0141}' => b"L",
        '\u{0142}' => b"l",
        '\u{0143}' | '\u{0145}' | '\u{0147}' => b"N",
        '\u{0144}' | '\u{0146}' | '\u{0148}' => b"n",
        '\u{014C}' | '\u{014E}' | '\u{0150}' => b"O",
        '\u{014D}' | '\u{014F}' | '\u{0151}' => b"o",
        '\u{0154}' | '\u{0156}' | '\u{0158}' => b"R",
        '\u{0155}' | '\u{0157}' | '\u{0159}' => b"r",
        '\u{015A}' | '\u{015C}' | '\u{015E}' => b"S",
        '\u{015B}' | '\u{015D}' | '\u{015F}' => b"s",
        '\u{0162}' | '\u{0164}' | '\u{0166}' => b"T",
        '\u{0163}' | '\u{0165}' | '\u{0167}' => b"t",
        '\u{0168}' | '\u{016A}' | '\u{016C}' | '\u{016E}' | '\u{0170}' | '\u{0172}' => b"U",
        '\u{0169}' | '\u{016B}' | '\u{016D}' | '\u{016F}' | '\u{0171}' | '\u{0173}' => b"u",
        '\u{0179}' | '\u{017B}' => b"Z",
        '\u{017A}' | '\u{017C}' => b"z",
        other if other.is_control() => b"",
        _ => b"?",
    }
}

fn encode_win_ansi_lossy(text: &str) -> Vec<u8> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return Vec::new();
    }
    let mut out = Vec::with_capacity(trimmed.len());
    let mut chars = trimmed.chars().peekable();
    while let Some(character) = chars.next() {
        let resolved = if let Some(&next_char) = chars.peek()
            && let Some(composed) = compose_combining(character, next_char)
        {
            let _: Option<char> = chars.next();
            composed
        } else {
            character
        };
        if let Some(byte) = encode_win_ansi_char(resolved) {
            out.push(byte);
        } else {
            out.extend_from_slice(transliterate_fallback(resolved));
        }
    }
    while out.last() == Some(&b' ') {
        let _: Option<u8> = out.pop();
    }
    let start = out
        .iter()
        .position(|&byte| byte != b' ')
        .unwrap_or(out.len());
    if start > 0 {
        drop(out.drain(..start));
    }
    out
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

fn fresh_resource_name(used: &HashSet<Vec<u8>>, prefix: &str) -> Vec<u8> {
    for counter in 0..MAX_NAME_TRIES {
        let candidate = format!("{prefix}{counter}").into_bytes();
        if !used.contains(&candidate) {
            return candidate;
        }
    }
    format!("{prefix}Extra").into_bytes()
}

fn helvetica_width(encoded: &[u8], font_size: f64) -> f64 {
    let widths = Standard14Font::Helvetica.widths();
    let units = encoded.iter().fold(0_u64, |sum, &code| {
        let width = widths.get(usize::from(code)).copied().unwrap_or(500);
        sum.saturating_add(u64::from(width))
    });
    let units_f64 = f64::from(u32::try_from(units).unwrap_or(u32::MAX));
    units_f64 * font_size / 1_000.0_f64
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

fn is_identity_matrix(matrix: [f64; 6]) -> bool {
    let [a, b, c, d, e, f] = matrix;
    (a - 1.0_f64).abs() < 1.0e-9_f64
        && b.abs() < 1.0e-9_f64
        && c.abs() < 1.0e-9_f64
        && (d - 1.0_f64).abs() < 1.0e-9_f64
        && e.abs() < 1.0e-9_f64
        && f.abs() < 1.0e-9_f64
}

fn pdf_rect_to_visual(box_rect: [f64; 4], rotate: i32, rect: [f64; 4]) -> [f64; 4] {
    let [cx0, cy0, cx1, cy1] = box_rect;
    let ux0 = rect[0].min(rect[2]);
    let uy0 = rect[1].min(rect[3]);
    let ux1 = rect[0].max(rect[2]);
    let uy1 = rect[1].max(rect[3]);
    match rotate.rem_euclid(360_i32) {
        90_i32 => [uy0 - cy0, cx1 - ux1, uy1 - cy0, cx1 - ux0],
        180_i32 => [cx1 - ux1, cy1 - uy1, cx1 - ux0, cy1 - uy0],
        270_i32 => [cy1 - uy1, ux0 - cx0, cy1 - uy0, ux1 - cx0],
        _ => [ux0 - cx0, uy0 - cy0, ux1 - cx0, uy1 - cy0],
    }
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

const fn visual_frame_ctm(box_rect: [f64; 4], rotate: i32) -> [f64; 6] {
    let [x0, y0, x1, y1] = box_rect;
    match rotate.rem_euclid(360_i32) {
        90_i32 => [0.0_f64, 1.0_f64, -1.0_f64, 0.0_f64, x1, y0],
        180_i32 => [-1.0_f64, 0.0_f64, 0.0_f64, -1.0_f64, x1, y1],
        270_i32 => [0.0_f64, -1.0_f64, 1.0_f64, 0.0_f64, x0, y1],
        _ => [1.0_f64, 0.0_f64, 0.0_f64, 1.0_f64, x0, y0],
    }
}

#[cfg(test)]
mod tests {
    use std::env::temp_dir;
    use std::fs;
    use std::process::{Command, id as process_id};

    use super::*;
    use crate::document::{PageRequest, inspect};
    use crate::inspection::{Graphics, InspectOptions};
    use crate::render::render_pages;
    use crate::test_pdf::{build, stream_object};

    const SIGNED: &[u8] = include_bytes!("../tests/fixtures/pdf/icp-signed.pdf");

    fn image_only_pdf(rotate: i32, crop_box: Option<&str>) -> Vec<u8> {
        let crop = crop_box.map_or_else(String::new, |box_str| format!(" /CropBox {box_str}"));
        build(&[
            (1, "<< /Type /Catalog /Pages 2 0 R >>".to_owned()),
            (2, "<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_owned()),
            (
                3,
                format!(
                    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800]{crop} /Rotate {rotate} /Contents 5 0 R /Resources << /XObject << /Im0 4 0 R >> >> >>"
                ),
            ),
            (
                4,
                stream_object(
                    "/Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceGray /BitsPerComponent 8",
                    "\u{00FF}",
                ),
            ),
            (5, stream_object("", "q 600 0 0 800 0 0 cm /Im0 Do Q\n")),
        ])
    }

    fn qpdf_check_if_installed(pdf: &[u8], label: &str) {
        if Command::new("qpdf").arg("--version").output().is_err() {
            return;
        }
        let path = temp_dir().join(format!(
            "signature-kit-ocr-layer-{label}-{}.pdf",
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

    fn assert_rect_close(actual: [f64; 4], expected: [f64; 4], tolerance: f64) {
        for (index, (got, want)) in actual.iter().zip(expected.iter()).enumerate() {
            assert!(
                (got - want).abs() <= tolerance,
                "coord[{index}] mismatch: got={got} expected={want} (actual={actual:?}, expected={expected:?})"
            );
        }
    }

    #[test]
    fn embeds_invisible_portuguese_ocr_words_with_exact_bboxes_and_untouched_image() {
        let scan_pdf = image_only_pdf(0, None);
        let before = inspect(
            &scan_pdf,
            &InspectOptions {
                graphics: Graphics::Collect,
                links: false,
                page_indexes: None,
                runs: true,
                text: true,
            },
            &Limits::default(),
        )
        .expect("inspect original");
        assert_eq!(before.text[0].items.len(), 0);
        assert_eq!(before.graphics[0].images.len(), 1);

        let words = vec![
            OcrLayerWord {
                rect: [72.0_f64, 700.0_f64, 290.0_f64, 718.0_f64],
                text: "Preg\u{00E3}o Eletr\u{00F4}nico n\u{00BA} 42/2026".to_owned(),
            },
            OcrLayerWord {
                rect: [72.0_f64, 660.0_f64, 210.0_f64, 674.0_f64],
                text: "CPF: 123.456.789-00".to_owned(),
            },
            OcrLayerWord {
                rect: [72.0_f64, 620.0_f64, 175.0_f64, 636.0_f64],
                text: "R$ 150.000,00".to_owned(),
            },
        ];

        let searchable = embed_ocr_text_layer(
            &scan_pdf,
            &[OcrLayerPage {
                page_index: 0,
                words: words.clone(),
            }],
            &OcrLayerOptions::default(),
            &Limits::default(),
        )
        .expect("embed OCR layer");

        qpdf_check_if_installed(&searchable, "image-only-portuguese");

        let inspected = inspect(
            &searchable,
            &InspectOptions {
                graphics: Graphics::Collect,
                links: false,
                page_indexes: None,
                runs: true,
                text: true,
            },
            &Limits::default(),
        )
        .expect("inspect searchable");

        assert_eq!(inspected.graphics[0].images.len(), 1);
        let items = &inspected.text[0].items;
        assert_eq!(items.len(), words.len(), "items={items:?}");
        for (item, expected) in items.iter().zip(&words) {
            assert_eq!(item.text, expected.text);
            assert_rect_close(item.rect, expected.rect, 0.25_f64);
        }

        let rendered_before = render_pages(
            &scan_pdf,
            PageRequest::Indexes(None),
            1.0_f64,
            &Limits::default(),
        )
        .expect("render before");
        let rendered_after = render_pages(
            &searchable,
            PageRequest::Indexes(None),
            1.0_f64,
            &Limits::default(),
        )
        .expect("render after");
        assert_eq!(rendered_after[0].list.blobs, rendered_before[0].list.blobs);
        assert_eq!(
            rendered_after[0].list.ops.len(),
            rendered_before[0].list.ops.len().saturating_add(4),
            "only q/Q state wrappers should be added; 3 Tr text must emit zero visible paint ops"
        );
    }

    #[test]
    fn rotated_pages_and_crop_box_extract_at_exact_user_space_coordinates() {
        for rotate in [0_i32, 90_i32, 180_i32, 270_i32] {
            let scan_pdf = image_only_pdf(rotate, Some("[40 50 560 750]"));
            let rect = match rotate {
                90_i32 | 270_i32 => [200.0_f64, 140.0_f64, 216.0_f64, 320.0_f64],
                _ => [100.0_f64, 500.0_f64, 280.0_f64, 516.0_f64],
            };
            let word = OcrLayerWord {
                rect,
                text: "Certid\u{00E3}o \u{00A7}1\u{00BA} 25\u{00B0}".to_owned(),
            };
            let searchable = embed_ocr_text_layer(
                &scan_pdf,
                &[OcrLayerPage {
                    page_index: 0,
                    words: vec![word.clone()],
                }],
                &OcrLayerOptions::default(),
                &Limits::default(),
            )
            .expect("embed rotated OCR layer");

            qpdf_check_if_installed(&searchable, &format!("rotated-{rotate}"));

            let inspected = inspect(
                &searchable,
                &InspectOptions {
                    graphics: Graphics::Skip,
                    links: false,
                    page_indexes: None,
                    runs: true,
                    text: true,
                },
                &Limits::default(),
            )
            .expect("inspect rotated searchable");

            let items = &inspected.text[0].items;
            assert_eq!(items.len(), 1, "rotate={rotate} items={items:?}");
            assert_eq!(items[0].text, word.text, "rotate={rotate}");
            assert_rect_close(items[0].rect, word.rect, 0.25_f64);
        }
    }

    #[test]
    fn signed_pdfs_fail_closed_unless_invalidate_signatures_is_true() {
        let pages = [OcrLayerPage {
            page_index: 0,
            words: vec![OcrLayerWord {
                rect: [72.0_f64, 700.0_f64, 180.0_f64, 714.0_f64],
                text: "Assinado".to_owned(),
            }],
        }];
        let err = embed_ocr_text_layer(
            SIGNED,
            &pages,
            &OcrLayerOptions::default(),
            &Limits::default(),
        )
        .expect_err("signed PDF must fail closed");
        assert_eq!(err.code, FailureCode::SignedPdf);

        let rewritten = embed_ocr_text_layer(
            SIGNED,
            &pages,
            &OcrLayerOptions {
                invalidate_signatures: true,
            },
            &Limits::default(),
        )
        .expect("signed PDF with invalidate_signatures");
        qpdf_check_if_installed(&rewritten, "signed-invalidated");
    }

    #[test]
    fn handles_all_portuguese_accents_nfd_and_non_winansi_gracefully() {
        let scan_pdf = image_only_pdf(0, None);
        let portuguese = "\u{00E1}\u{00E0}\u{00E2}\u{00E3}\u{00E9}\u{00EA}\u{00ED}\u{00F3}\u{00F4}\u{00F5}\u{00FA}\u{00FC}\u{00E7}\u{00C1}\u{00C0}\u{00C2}\u{00C3}\u{00C9}\u{00CA}\u{00CD}\u{00D3}\u{00D4}\u{00D5}\u{00DA}\u{00DC}\u{00C7}\u{00BA}\u{00AA}\u{00A7}\u{00B0}";
        let nfd = "Prega\u{0303}o e Licita\u{0063}\u{0327}a\u{0303}o";
        let exotic = "\u{2116} 10 \u{2212} \u{FB01}m \u{2605}";
        let searchable = embed_ocr_text_layer(
            &scan_pdf,
            &[OcrLayerPage {
                page_index: 0,
                words: vec![
                    OcrLayerWord {
                        rect: [50.0_f64, 700.0_f64, 350.0_f64, 716.0_f64],
                        text: portuguese.to_owned(),
                    },
                    OcrLayerWord {
                        rect: [50.0_f64, 660.0_f64, 260.0_f64, 676.0_f64],
                        text: nfd.to_owned(),
                    },
                    OcrLayerWord {
                        rect: [50.0_f64, 620.0_f64, 220.0_f64, 636.0_f64],
                        text: exotic.to_owned(),
                    },
                ],
            }],
            &OcrLayerOptions::default(),
            &Limits::default(),
        )
        .expect("transliterate non-WinAnsi without failing");

        let inspected = inspect(
            &searchable,
            &InspectOptions {
                graphics: Graphics::Skip,
                links: false,
                page_indexes: None,
                runs: true,
                text: true,
            },
            &Limits::default(),
        )
        .expect("inspect accents");
        let items = &inspected.text[0].items;
        assert_eq!(items.len(), 3);
        assert_eq!(items[0].text, portuguese);
        assert_eq!(items[1].text, "Preg\u{00E3}o e Licita\u{00E7}\u{00E3}o");
        assert_eq!(items[2].text, "No 10 - fim ?");
    }

    #[test]
    fn isolates_leaked_graphics_state_and_avoids_existing_font_name_collision() {
        let pdf = build(&[
            (1, "<< /Type /Catalog /Pages 2 0 R >>".to_owned()),
            (2, "<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_owned()),
            (
                3,
                "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Contents 5 0 R /Resources << /Font << /SKOcrF0 4 0 R >> >> >>"
                    .to_owned(),
            ),
            (
                4,
                "<< /Type /Font /Subtype /Type1 /BaseFont /Courier /Encoding /WinAnsiEncoding >>"
                    .to_owned(),
            ),
            (5, stream_object("", "0.1 0 0 0.1 0 0 cm\n")),
        ]);
        let word = OcrLayerWord {
            rect: [80.0_f64, 500.0_f64, 240.0_f64, 514.0_f64],
            text: "Isolado".to_owned(),
        };
        let searchable = embed_ocr_text_layer(
            &pdf,
            &[OcrLayerPage {
                page_index: 0,
                words: vec![word.clone()],
            }],
            &OcrLayerOptions::default(),
            &Limits::default(),
        )
        .expect("embed with leaked state and name collision");
        qpdf_check_if_installed(&searchable, "isolated-state");
        let inspected = inspect(
            &searchable,
            &InspectOptions {
                graphics: Graphics::Skip,
                links: false,
                page_indexes: None,
                runs: true,
                text: true,
            },
            &Limits::default(),
        )
        .expect("inspect isolated");
        assert_eq!(inspected.text[0].items.len(), 1);
        assert_eq!(inspected.text[0].items[0].text, "Isolado");
        assert_rect_close(inspected.text[0].items[0].rect, word.rect, 0.25_f64);
    }

    #[test]
    fn rejects_out_of_range_page_and_non_finite_rects() {
        let scan_pdf = image_only_pdf(0, None);
        let oob = embed_ocr_text_layer(
            &scan_pdf,
            &[OcrLayerPage {
                page_index: 5,
                words: vec![],
            }],
            &OcrLayerOptions::default(),
            &Limits::default(),
        )
        .expect_err("out of range page");
        assert_eq!(oob.code, FailureCode::InvalidRequest);

        let nan_rect = embed_ocr_text_layer(
            &scan_pdf,
            &[OcrLayerPage {
                page_index: 0,
                words: vec![OcrLayerWord {
                    rect: [0.0_f64, f64::NAN, 10.0_f64, 10.0_f64],
                    text: "NaN".to_owned(),
                }],
            }],
            &OcrLayerOptions::default(),
            &Limits::default(),
        )
        .expect_err("NaN rect");
        assert_eq!(nan_rect.code, FailureCode::InvalidRequest);
    }

    #[test]
    fn encrypted_pdfs_always_fail_closed() {
        let mut encrypted = image_only_pdf(0, None);
        let trailer_needle = b"/Root 1 0 R";
        let position = encrypted
            .windows(trailer_needle.len())
            .position(|window| window == trailer_needle)
            .expect("trailer root");
        drop(
            encrypted.splice(
                position..position.saturating_add(trailer_needle.len()),
                b"/Root 1 0 R /Encrypt << /Filter /Standard >>"
                    .iter()
                    .copied(),
            ),
        );
        let err = embed_ocr_text_layer(
            &encrypted,
            &[OcrLayerPage {
                page_index: 0,
                words: vec![OcrLayerWord {
                    rect: [72.0_f64, 700.0_f64, 180.0_f64, 714.0_f64],
                    text: "Sigiloso".to_owned(),
                }],
            }],
            &OcrLayerOptions {
                invalidate_signatures: true,
            },
            &Limits::default(),
        )
        .expect_err("encrypted PDF must fail closed");
        assert_eq!(err.code, FailureCode::EncryptedPdf);
    }
}
