use alloc::rc::Rc;
use std::collections::{HashMap, HashSet};

use crate::display::{Matrix, multiply};
use crate::document::{Document, Page, PageRequest, Transient, borrow_pages};
use crate::failure::{Failure, FailureCode, Outcome};
use crate::font::{Font, Glyph};
use crate::inspection::Limits;
use crate::object::{ObjRef, Object, Resolver as _};
use crate::syntax::{ContentLexer, Operand};
use crate::text::{actual_text, matrix_from, tail_numbers, transformed_bounds};

const IDENTITY: Matrix = [1.0, 0.0, 0.0, 1.0, 0.0, 0.0];
const MAX_OPERANDS: usize = 512;
const MAX_FORM_DEPTH: usize = 24;
const MAX_PASS_B_BYTES: usize = 0x0001_0000;
const UNIQUE_CODE_CAP: usize = 32;
const VECTOR_PATH_MIN: u32 = 1_000;
const VECTOR_PATH_RATIO: u32 = 200;
const VECTOR_UNIQUE_CODE_MAX: usize = 30;
const SCAN_IMAGE_COVERAGE_MIN: f64 = 0.5;
const SCAN_SPARSE_TEXT_OPS_MAX: u32 = 10;
const SCAN_HEALTHY_OCR_CHARS_MIN: u32 = 40;
const SHORT_PAGE_CHARS_MAX: u32 = 80;

const OP_SAVE: u32 = op(b"q");
const OP_RESTORE: u32 = op(b"Q");
const OP_CM: u32 = op(b"cm");
const OP_TF: u32 = op(b"Tf");
const OP_TR: u32 = op(b"Tr");
const OP_GS: u32 = op(b"gs");
const OP_TJ: u32 = op(b"Tj");
const OP_TJ_ARRAY: u32 = op(b"TJ");
const OP_QUOTE: u32 = op(b"'");
const OP_DQUOTE: u32 = op(b"\"");
const OP_DO: u32 = op(b"Do");
const OP_END_IMAGE: u32 = op(b"EI");
const OP_BMC: u32 = op(b"BMC");
const OP_BDC: u32 = op(b"BDC");
const OP_EMC: u32 = op(b"EMC");
const OP_MOVE: u32 = op(b"m");
const OP_LINE: u32 = op(b"l");
const OP_CURVE: u32 = op(b"c");
const OP_CURVE_V: u32 = op(b"v");
const OP_CURVE_Y: u32 = op(b"y");
const OP_RECT: u32 = op(b"re");
const OP_CLOSE: u32 = op(b"h");
const OP_STROKE: u32 = op(b"S");
const OP_CLOSE_STROKE: u32 = op(b"s");
const OP_FILL: u32 = op(b"f");
const OP_FILL_OLD: u32 = op(b"F");
const OP_FILL_EO: u32 = op(b"f*");
const OP_FILL_STROKE: u32 = op(b"B");
const OP_FILL_STROKE_EO: u32 = op(b"B*");
const OP_CLOSE_FILL_STROKE: u32 = op(b"b");
const OP_CLOSE_FILL_STROKE_EO: u32 = op(b"b*");

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[expect(
    clippy::exhaustive_enums,
    reason = "page triage classes form a fixed closed catalog"
)]
pub enum PageClass {
    DigitalOk,
    Empty,
    GarbledEncoding,
    ScannedImage,
    VectorText,
}

#[derive(Clone, Debug, PartialEq)]
#[expect(
    clippy::exhaustive_structs,
    reason = "page triage verdict fields are the public crate contract"
)]
pub struct PageVerdict {
    pub class: PageClass,
    pub image_coverage: f64,
    pub invisible_text_ratio: f64,
    pub path_ops: u32,
    pub reasons: Vec<&'static str>,
    pub text_ops: u32,
    pub unmapped_glyphs: u32,
}

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
enum FontKey {
    Indirect(ObjRef),
    Inline(u32, u32),
    Within(ObjRef, u32),
}

#[derive(Clone)]
struct State {
    ctm: Matrix,
    font: Option<Rc<Font>>,
    invisible: bool,
}

impl State {
    const fn initial() -> Self {
        Self {
            ctm: IDENTITY,
            font: None,
            invisible: false,
        }
    }
}

enum Lazy {
    Found(Rc<Object>),
    Missing,
    Unset,
}

struct Scope {
    ext_gstates: Lazy,
    fonts: Lazy,
    fonts_origin: Option<ObjRef>,
    id: u32,
    origin: Option<ObjRef>,
    resources: Rc<Object>,
    xobjects: Lazy,
}

impl Scope {
    fn category(&mut self, document: &Document<'_>, key: &[u8]) -> Option<Rc<Object>> {
        let slot = if key == b"Font" {
            &mut self.fonts
        } else if key == b"ExtGState" {
            &mut self.ext_gstates
        } else {
            &mut self.xobjects
        };
        if matches!(slot, Lazy::Unset) {
            let entry = self.resources.as_dict().and_then(|dict| dict.get(key));
            if key == b"Font"
                && let Some(Object::Ref(reference)) = entry
            {
                self.fonts_origin = Some(*reference);
            }
            let found = entry
                .and_then(|resolved_entry| document.follow(resolved_entry).ok())
                .filter(|resolved| resolved.as_dict().is_some());
            *slot = found.map_or(Lazy::Missing, Lazy::Found);
        }
        match slot {
            Lazy::Found(resolved) => Some(Rc::clone(resolved)),
            Lazy::Missing | Lazy::Unset => None,
        }
    }

    const fn new(id: u32, resources: Rc<Object>, origin: Option<ObjRef>) -> Self {
        Self {
            id,
            resources,
            origin,
            fonts_origin: None,
            fonts: Lazy::Unset,
            xobjects: Lazy::Unset,
            ext_gstates: Lazy::Unset,
        }
    }
}

struct Walker<'doc, 'data> {
    active: Vec<ObjRef>,
    actual: Option<String>,
    actual_emitted: bool,
    budget: usize,
    clip: Option<[f64; 4]>,
    codes_shown: u32,
    decoded_buf: String,
    decoded_text: String,
    document: &'doc Document<'data>,
    fonts: HashMap<FontKey, Option<Rc<Font>>>,
    glyphs: Vec<Glyph>,
    image_count: u32,
    image_coverage: f64,
    invisible_glyphs: u32,
    limits: &'doc Limits,
    max_depth: usize,
    page_area: f64,
    path_ops: u32,
    scopes: u32,
    text_ops: u32,
    unique_text_codes: HashSet<u32>,
    unmapped_glyphs: u32,
    used_actual_text: bool,
    used_fonts_broken: u32,
    used_fonts_total: u32,
    visible_box: [f64; 4],
}

impl<'doc, 'data> Walker<'doc, 'data> {
    fn apply_ext_gstate(&mut self, operands: &[Operand<'_>], scope: &mut Scope, state: &mut State) {
        let Some(key) = operands.last().and_then(Operand::as_name) else {
            return;
        };
        let Some(ext) = scope.category(self.document, b"ExtGState") else {
            return;
        };
        let Some(dict) = ext.as_dict() else {
            return;
        };
        let Some(entry) = dict.entries.iter().find(|(name, _)| name.as_slice() == key) else {
            return;
        };
        let Ok(resolved) = self.document.follow(&entry.1) else {
            return;
        };
        let Some(gs) = resolved.as_dict() else {
            return;
        };
        if let Some(Object::Array(items)) = gs.get(b"Font")
            && let Some(name) = items
                .len()
                .checked_sub(2)
                .and_then(|index| items.get(index))
                .and_then(Object::as_name)
        {
            state.font = self.lookup_font(scope, name);
        }
    }

    fn dispatch_operator(
        &mut self,
        code: u32,
        operands: &[Operand<'_>],
        scope: &mut Scope,
        state: &mut State,
        depth: usize,
        scratch: &mut Vec<u8>,
    ) -> Outcome<()> {
        match code {
            OP_CM => {
                if let Some(matrix) = tail_numbers::<6, _>(operands) {
                    state.ctm = multiply(&matrix, &state.ctm);
                }
            }
            OP_TF => {
                if let Some(font_name) = operands
                    .len()
                    .checked_sub(2)
                    .and_then(|index| operands.get(index))
                    .and_then(Operand::as_name)
                {
                    state.font = self.lookup_font(scope, font_name);
                }
            }
            OP_TR => {
                if let Some([value]) = tail_numbers::<1, _>(operands) {
                    state.invisible =
                        (value - 3.0_f64).abs() < 0.5_f64 || (value - 7.0_f64).abs() < 0.5_f64;
                }
            }
            OP_GS => self.apply_ext_gstate(operands, scope, state),
            OP_TJ | OP_QUOTE | OP_DQUOTE => {
                if let Some(bytes) = operands.last().and_then(|last| last.string(scratch))
                    && !bytes.is_empty()
                {
                    self.text_ops = self.text_ops.saturating_add(1);
                    self.show_bytes(state, bytes);
                }
            }
            OP_TJ_ARRAY => {
                if let Some(Operand::Array(items)) = operands.last() {
                    let mut showed = false;
                    for item in items {
                        if let Some(bytes) = item.string(scratch)
                            && !bytes.is_empty()
                        {
                            showed = true;
                            self.show_bytes(state, bytes);
                        }
                    }
                    if showed {
                        self.text_ops = self.text_ops.saturating_add(1);
                    }
                }
            }
            OP_DO => {
                if let Some(xobject) = operands.last().and_then(Operand::as_name) {
                    self.do_xobject(xobject, scope, state, depth)?;
                }
            }
            OP_MOVE
            | OP_LINE
            | OP_CURVE
            | OP_CURVE_V
            | OP_CURVE_Y
            | OP_RECT
            | OP_CLOSE
            | OP_STROKE
            | OP_CLOSE_STROKE
            | OP_FILL
            | OP_FILL_OLD
            | OP_FILL_EO
            | OP_FILL_STROKE
            | OP_FILL_STROKE_EO
            | OP_CLOSE_FILL_STROKE
            | OP_CLOSE_FILL_STROKE_EO => {
                self.path_ops = self.path_ops.saturating_add(1);
            }
            _ => {}
        }
        Ok(())
    }

    fn do_xobject(
        &mut self,
        name: &[u8],
        scope: &mut Scope,
        state: &State,
        depth: usize,
    ) -> Outcome<()> {
        if depth >= self.max_depth {
            return Ok(());
        }
        let Some(xobjects) = scope.category(self.document, b"XObject") else {
            return Ok(());
        };
        let Some(entry) = xobjects.as_dict().and_then(|dict| dict.get(name)) else {
            return Ok(());
        };
        let reference = if let Object::Ref(reference) = entry {
            Some(*reference)
        } else {
            None
        };
        if let Some(inner_ref) = reference
            && self.active.contains(&inner_ref)
        {
            return Ok(());
        }
        let Ok(Some(subtype)) = self.document.stream_subtype(entry) else {
            return Ok(());
        };
        if subtype == b"Image" {
            self.record_image(&state.ctm);
            return Ok(());
        }
        if subtype != b"Form" {
            return Ok(());
        }
        let Ok(resolved) = self.document.follow_transient(entry) else {
            return Ok(());
        };
        let Object::Stream(stream) = &*resolved else {
            return Ok(());
        };
        let data = match self.document.stream_data(stream) {
            Ok(bytes) => bytes,
            Err(failure) if failure.code == FailureCode::LimitExceeded => return Err(failure),
            Err(_) => return Ok(()),
        };
        let form_matrix = matrix_from(stream.dict.get(b"Matrix")).unwrap_or(IDENTITY);
        let own = stream.dict.get(b"Resources");
        let (resources, origin) = match own
            .and_then(|object| self.document.follow(object).ok())
            .filter(|object| object.as_dict().is_some())
        {
            Some(resources) => (
                resources,
                match own {
                    Some(Object::Ref(own_ref)) => Some(*own_ref),
                    _ => None,
                },
            ),
            None => (Rc::clone(&scope.resources), scope.origin),
        };
        let mut inner_scope = Scope::new(self.next_scope(), resources, origin);
        let mut inner_state = state.clone();
        inner_state.ctm = multiply(&form_matrix, &state.ctm);
        let outer_clip = self.clip;
        if let Some(bounds) = stream
            .dict
            .get(b"BBox")
            .and_then(Object::as_array)
            .filter(|items| items.len() == 4)
            .and_then(tail_numbers::<4, _>)
            .map(|[x0, y0, x1, y1]| [x0.min(x1), y0.min(y1), x0.max(x1), y0.max(y1)])
            .filter(|[x0, y0, x1, y1]| x1 - x0 > 0.0_f64 && y1 - y0 > 0.0_f64)
        {
            let form_bounds =
                transformed_bounds(&inner_state.ctm, bounds[0], bounds[1], bounds[2], bounds[3]);
            self.clip =
                Some(outer_clip.map_or(form_bounds, |outer| rect_intersection(outer, form_bounds)));
        }
        if let Some(inner_ref) = reference {
            self.active.push(inner_ref);
        }
        let result = self.run(
            &data,
            &mut inner_scope,
            &mut inner_state,
            depth.saturating_add(1),
        );
        if reference.is_some() {
            let _: Option<ObjRef> = self.active.pop();
        }
        self.clip = outer_clip;
        result
    }

    fn finish(self) -> PageVerdict {
        let invisible_text_ratio = if self.codes_shown > 0 {
            (f64::from(self.invisible_glyphs) / f64::from(self.codes_shown)).clamp(0.0_f64, 1.0_f64)
        } else {
            0.0_f64
        };
        let non_space_chars = count_non_space(&self.decoded_text);
        let pass_b_reasons =
            evaluate_text_quality(&self.decoded_text, self.unmapped_glyphs, self.codes_shown);
        let all_fonts_broken = self.text_ops > 0
            && self.used_fonts_total > 0
            && self.used_fonts_broken == self.used_fonts_total
            && !self.used_actual_text;

        let mut reasons = Vec::new();
        let class = if self.path_ops >= VECTOR_PATH_MIN
            && self.path_ops > self.text_ops.saturating_mul(VECTOR_PATH_RATIO)
            && self.unique_text_codes.len() < VECTOR_UNIQUE_CODE_MAX
        {
            reasons.push("high_path_to_text_ratio");
            PageClass::VectorText
        } else if self.text_ops == 0 && self.image_count == 0 {
            reasons.push("no_text_or_images");
            PageClass::Empty
        } else if self.image_coverage >= SCAN_IMAGE_COVERAGE_MIN
            && (self.text_ops == 0
                || (self.text_ops < SCAN_SPARSE_TEXT_OPS_MAX
                    && non_space_chars < SCAN_HEALTHY_OCR_CHARS_MIN)
                || all_fonts_broken
                || !pass_b_reasons.is_empty())
        {
            if self.text_ops == 0 {
                reasons.push("full_page_image_without_text");
            } else if self.text_ops < SCAN_SPARSE_TEXT_OPS_MAX
                && non_space_chars < SCAN_HEALTHY_OCR_CHARS_MIN
            {
                reasons.push("full_page_image_with_sparse_text");
            } else {
                reasons.push("full_page_image_with_garbled_text");
            }
            if all_fonts_broken {
                reasons.push("all_fonts_lack_unicode_mapping");
            }
            reasons.extend(pass_b_reasons);
            PageClass::ScannedImage
        } else if all_fonts_broken || !pass_b_reasons.is_empty() {
            if all_fonts_broken {
                reasons.push("all_fonts_lack_unicode_mapping");
            }
            reasons.extend(pass_b_reasons);
            PageClass::GarbledEncoding
        } else {
            PageClass::DigitalOk
        };

        PageVerdict {
            class,
            image_coverage: self.image_coverage,
            invisible_text_ratio,
            path_ops: self.path_ops,
            reasons,
            text_ops: self.text_ops,
            unmapped_glyphs: self.unmapped_glyphs,
        }
    }

    fn lookup_font(&mut self, scope: &mut Scope, name: &[u8]) -> Option<Rc<Font>> {
        let fonts = scope.category(self.document, b"Font")?;
        let dict = fonts.as_dict()?;
        let (index, (_, entry)) = dict
            .entries
            .iter()
            .enumerate()
            .find(|(_, (key, _))| key.as_slice() == name)?;
        let index_u32 = u32::try_from(index).ok()?;
        let key = match (entry, scope.fonts_origin.or(scope.origin)) {
            (Object::Ref(reference), _) => FontKey::Indirect(*reference),
            (_, Some(origin)) => FontKey::Within(origin, index_u32),
            (_, None) => FontKey::Inline(scope.id, index_u32),
        };
        if let Some(hit) = self.fonts.get(&key) {
            return hit.clone();
        }
        let loaded = self
            .document
            .follow_transient(entry)
            .ok()
            .and_then(|resolved| {
                let font_dict = resolved.as_dict()?;
                Font::load(&Transient(self.document), font_dict, self.limits).ok()
            })
            .map(Rc::new);
        drop(self.fonts.insert(key, loaded.clone()));
        loaded
    }

    fn new(document: &'doc Document<'data>, page: &Page, limits: &'doc Limits) -> Self {
        let visible_box = page.info.visible_box();
        let page_area = rect_area(visible_box, visible_box);
        Self {
            active: Vec::new(),
            actual: None,
            actual_emitted: false,
            budget: limits.max_decoded_stream_bytes,
            clip: None,
            codes_shown: 0,
            decoded_buf: String::new(),
            decoded_text: String::new(),
            document,
            fonts: HashMap::new(),
            glyphs: Vec::new(),
            image_count: 0,
            image_coverage: 0.0_f64,
            invisible_glyphs: 0,
            limits,
            max_depth: limits.max_nesting.min(MAX_FORM_DEPTH),
            page_area,
            path_ops: 0,
            scopes: 0,
            text_ops: 0,
            unique_text_codes: HashSet::new(),
            unmapped_glyphs: 0,
            used_actual_text: false,
            used_fonts_broken: 0,
            used_fonts_total: 0,
            visible_box,
        }
    }

    const fn next_scope(&mut self) -> u32 {
        self.scopes = self.scopes.wrapping_add(1);
        self.scopes
    }

    fn push_decoded(&mut self, piece: &str) {
        if self.decoded_text.len() >= MAX_PASS_B_BYTES {
            return;
        }
        let remaining = MAX_PASS_B_BYTES.saturating_sub(self.decoded_text.len());
        if piece.len() <= remaining {
            self.decoded_text.push_str(piece);
        } else {
            for ch in piece.chars() {
                if self.decoded_text.len().saturating_add(ch.len_utf8()) > MAX_PASS_B_BYTES {
                    break;
                }
                self.decoded_text.push(ch);
            }
        }
    }

    fn record_image(&mut self, ctm: &Matrix) {
        let bounds = transformed_bounds(ctm, 0.0_f64, 0.0_f64, 1.0_f64, 1.0_f64);
        let clipped = self
            .clip
            .map_or(bounds, |clip| rect_intersection(bounds, clip));
        let footprint = rect_area(clipped, self.visible_box);
        if footprint <= 0.0_f64 {
            return;
        }
        self.image_count = self.image_count.saturating_add(1);
        if self.page_area > 0.0_f64 {
            let fraction = (footprint / self.page_area).clamp(0.0_f64, 1.0_f64);
            self.image_coverage = self.image_coverage.max(fraction);
        }
    }

    fn run(
        &mut self,
        data: &[u8],
        scope: &mut Scope,
        state: &mut State,
        depth: usize,
    ) -> Outcome<()> {
        self.budget = self
            .budget
            .checked_sub(data.len())
            .ok_or_else(|| Failure::limit("content streams exceed limit"))?;
        let max_stack = self.limits.max_nesting.saturating_mul(4);
        let mut stack: Vec<State> = Vec::new();
        let mut overflow = 0_usize;
        let mut operands: Vec<Operand<'_>> = Vec::new();
        let mut marked: Vec<bool> = Vec::new();
        let mut scratch: Vec<u8> = Vec::new();
        let mut lexer = ContentLexer::new(data);

        while let Some(Ok(name)) = lexer.operator(&mut operands, MAX_OPERANDS) {
            let code = op(name);
            match code {
                OP_END_IMAGE => {
                    if lexer.take_inline_image().is_some() {
                        self.record_image(&state.ctm);
                    }
                }
                OP_SAVE => {
                    if stack.len() >= max_stack {
                        overflow = overflow.saturating_add(1);
                    } else {
                        stack.push(state.clone());
                    }
                }
                OP_RESTORE => {
                    if overflow > 0 {
                        overflow = overflow.saturating_sub(1);
                    } else if let Some(previous) = stack.pop() {
                        *state = previous;
                    }
                }
                OP_BMC => {
                    if marked.len() < max_stack {
                        marked.push(false);
                    }
                }
                OP_BDC => {
                    let replacement = if self.actual.is_none() {
                        actual_text(&operands)
                    } else {
                        None
                    };
                    if marked.len() < max_stack {
                        marked.push(replacement.is_some());
                        if replacement.is_some() {
                            self.actual = replacement;
                            self.actual_emitted = false;
                            self.used_actual_text = true;
                        }
                    }
                }
                OP_EMC => {
                    if marked.pop() == Some(true) {
                        self.actual = None;
                    }
                }
                _ => {
                    self.dispatch_operator(code, &operands, scope, state, depth, &mut scratch)?;
                }
            }
        }
        if marked.contains(&true) {
            self.actual = None;
        }
        Ok(())
    }

    fn show_bytes(&mut self, state: &State, bytes: &[u8]) {
        if let Some(actual) = self.actual.clone() {
            if !self.actual_emitted {
                self.actual_emitted = true;
                self.push_decoded(&actual);
                self.push_decoded(" ");
            }
            let count = u32::try_from(bytes.len()).unwrap_or(u32::MAX);
            self.codes_shown = self.codes_shown.saturating_add(count);
            if state.invisible {
                self.invisible_glyphs = self.invisible_glyphs.saturating_add(count);
            }
            return;
        }

        self.used_fonts_total = self.used_fonts_total.saturating_add(1);
        let Some(font) = state.font.as_ref() else {
            self.used_fonts_broken = self.used_fonts_broken.saturating_add(1);
            let count = u32::try_from(bytes.len()).unwrap_or(u32::MAX);
            self.codes_shown = self.codes_shown.saturating_add(count);
            self.unmapped_glyphs = self.unmapped_glyphs.saturating_add(count);
            if state.invisible {
                self.invisible_glyphs = self.invisible_glyphs.saturating_add(count);
            }
            return;
        };

        if font.lacks_unicode_mapping() {
            self.used_fonts_broken = self.used_fonts_broken.saturating_add(1);
        }

        self.glyphs.clear();
        self.decoded_buf.clear();
        let dropped = font.decode_counting(bytes, &mut self.glyphs, &mut self.decoded_buf);
        let glyph_count = u32::try_from(self.glyphs.len()).unwrap_or(u32::MAX);
        self.codes_shown = self.codes_shown.saturating_add(glyph_count);
        self.unmapped_glyphs = self.unmapped_glyphs.saturating_add(dropped);
        if state.invisible {
            self.invisible_glyphs = self.invisible_glyphs.saturating_add(glyph_count);
        }
        if self.unique_text_codes.len() < UNIQUE_CODE_CAP {
            for glyph in &self.glyphs {
                let _: bool = self.unique_text_codes.insert(glyph.code);
                if self.unique_text_codes.len() >= UNIQUE_CODE_CAP {
                    break;
                }
            }
        }
        if !self.decoded_buf.is_empty() {
            let chunk = self.decoded_buf.clone();
            self.push_decoded(&chunk);
            self.push_decoded(" ");
        }
    }
}

const fn op(name: &[u8]) -> u32 {
    match name {
        [a] => u32::from_be_bytes([0, 0, 0, *a]),
        [a, b] => u32::from_be_bytes([0, 0, *a, *b]),
        [a, b, c] => u32::from_be_bytes([0, *a, *b, *c]),
        _ => 0,
    }
}

const fn rect_intersection([x0, y0, x1, y1]: [f64; 4], [a0, b0, a1, b1]: [f64; 4]) -> [f64; 4] {
    [x0.max(a0), y0.max(b0), x1.min(a1), y1.min(b1)]
}

const fn rect_area(bounds: [f64; 4], clip: [f64; 4]) -> f64 {
    let [left, bottom, right, top] = rect_intersection(bounds, clip);
    let area = (right - left).max(0.0_f64) * (top - bottom).max(0.0_f64);
    if area.is_finite() { area } else { 0.0_f64 }
}

fn count_non_space(text: &str) -> u32 {
    let mut total = 0_u32;
    for ch in text.chars() {
        if !ch.is_whitespace() {
            total = total.saturating_add(1);
        }
    }
    total
}

#[must_use]
#[expect(
    clippy::missing_inline_in_public_items,
    reason = "release LTO chooses inlining across the internal Rust boundary"
)]
pub fn evaluate_text_quality(
    text: &str,
    unmapped_glyphs: u32,
    codes_shown: u32,
) -> Vec<&'static str> {
    let mut reasons = Vec::new();
    let chars: Vec<char> = text.chars().collect();
    let mut non_space = 0_u32;
    let mut replacement = 0_u32;
    let mut pua = 0_u32;
    let mut c1_controls = 0_u32;
    let mut latin1_high = 0_u32;
    let mut ascii_alpha = 0_u32;
    let mut sandwiched_dollars = 0_u32;
    let mut non_currency_dollars = 0_u32;

    for (index, &ch) in chars.iter().enumerate() {
        if ch.is_whitespace() {
            continue;
        }
        non_space = non_space.saturating_add(1);
        if ch == char::REPLACEMENT_CHARACTER {
            replacement = replacement.saturating_add(1);
        } else if ('\u{E000}'..='\u{F8FF}').contains(&ch) {
            pua = pua.saturating_add(1);
        } else if ('\u{0080}'..='\u{009F}').contains(&ch) {
            c1_controls = c1_controls.saturating_add(1);
        } else if ('\u{00A0}'..='\u{00FF}').contains(&ch) {
            latin1_high = latin1_high.saturating_add(1);
        } else if ch.is_ascii_alphabetic() {
            ascii_alpha = ascii_alpha.saturating_add(1);
        } else if ch == '$' {
            let prev = index.checked_sub(1).and_then(|pos| chars.get(pos)).copied();
            let next = chars.get(index.saturating_add(1)).copied();
            let next_non_space = chars
                .get(index.saturating_add(1)..)
                .and_then(|rest| rest.iter().find(|candidate| !candidate.is_whitespace()))
                .copied();
            let currency_prefix = matches!(prev, Some('R' | 'r' | 'S' | 's' | 'U' | 'u'));
            let currency_digit = next_non_space.is_some_and(|digit| digit.is_ascii_digit());
            if !currency_prefix && !currency_digit {
                non_currency_dollars = non_currency_dollars.saturating_add(1);
                if prev.is_some_and(char::is_alphabetic) && next.is_some_and(char::is_alphabetic) {
                    sandwiched_dollars = sandwiched_dollars.saturating_add(1);
                }
            }
        }
    }

    if codes_shown > 0 {
        let unmapped_ratio = f64::from(unmapped_glyphs) / f64::from(codes_shown);
        if unmapped_ratio >= 0.05_f64 && unmapped_glyphs >= 12 {
            reasons.push("unmapped_glyph_ratio");
        } else if non_space <= SHORT_PAGE_CHARS_MAX && unmapped_glyphs >= 2 {
            reasons.push("unmapped_glyph_short_page");
        }
    }

    if non_space > 0 {
        let denom = f64::from(non_space);
        if (f64::from(replacement) / denom >= 0.02_f64 && replacement >= 3)
            || (non_space <= SHORT_PAGE_CHARS_MAX && replacement >= 2)
        {
            reasons.push("replacement_char_density");
        }
        if (f64::from(pua) / denom >= 0.05_f64 && pua >= 5)
            || (non_space <= SHORT_PAGE_CHARS_MAX && pua >= 3 && f64::from(pua) / denom >= 0.15_f64)
        {
            reasons.push("private_use_area_density");
        }
        if (f64::from(c1_controls) / denom >= 0.02_f64 && c1_controls >= 3)
            || (non_space <= SHORT_PAGE_CHARS_MAX && c1_controls >= 2)
        {
            reasons.push("c1_control_chars");
        }
        if (sandwiched_dollars >= 4 && f64::from(sandwiched_dollars) / denom >= 0.03_f64)
            || (non_currency_dollars >= 6 && f64::from(non_currency_dollars) / denom >= 0.05_f64)
        {
            reasons.push("dollar_as_space");
        }
        if non_space >= 12
            && f64::from(latin1_high) / denom >= 0.40_f64
            && f64::from(ascii_alpha) / denom < (1.0_f64 / 3.0_f64)
        {
            reasons.push("cid_as_latin1");
        }
    }

    reasons
}

#[expect(
    clippy::missing_errors_doc,
    reason = "the TypeScript bindings document the public error contract"
)]
#[expect(
    clippy::missing_inline_in_public_items,
    reason = "release LTO chooses inlining across the internal Rust boundary"
)]
pub fn page(doc: &Document<'_>, target: &Page, limits: &Limits) -> Outcome<PageVerdict> {
    let content = doc.content(target)?;
    let mut walker = Walker::new(doc, target, limits);
    if !content.is_empty() {
        let mut scope = Scope::new(
            walker.next_scope(),
            Rc::clone(&target.resources),
            target.resources_ref,
        );
        let mut state = State::initial();
        walker.run(&content, &mut scope, &mut state, 0)?;
    }
    Ok(walker.finish())
}

#[expect(
    clippy::missing_errors_doc,
    reason = "the TypeScript bindings document the public error contract"
)]
#[expect(
    clippy::missing_inline_in_public_items,
    reason = "release LTO chooses inlining across the internal Rust boundary"
)]
pub fn opened(
    doc: &Document<'_>,
    selected: &[(usize, &Page)],
    limits: &Limits,
) -> Outcome<Vec<PageVerdict>> {
    let mut verdicts = Vec::with_capacity(selected.len());
    for &(_, target) in selected {
        verdicts.push(page(doc, target, limits)?);
    }
    Ok(verdicts)
}

#[expect(
    clippy::missing_errors_doc,
    reason = "the TypeScript bindings document the public error contract"
)]
#[expect(
    clippy::missing_inline_in_public_items,
    reason = "release LTO chooses inlining across the internal Rust boundary"
)]
pub fn document(
    bytes: &[u8],
    selection: PageRequest<&[u32]>,
    limits: &Limits,
) -> Outcome<Vec<PageVerdict>> {
    let doc = Document::open(bytes, limits)?;
    let pages = doc.selected_page_entries(selection)?;
    opened(&doc, &borrow_pages(&pages), limits)
}

#[cfg(test)]
mod tests {
    use core::fmt::Write as _;

    use super::*;
    use crate::document::inspect;
    use crate::inspection::InspectOptions;
    use crate::test_pdf::{build, document as pdf_document, page as pdf_page, stream_object, text};

    #[test]
    fn portuguese_edital_with_currency_and_accents_is_digital_ok() {
        let content = [
            text(
                40.0,
                760.0,
                11.0,
                "PREG\\303O ELETR\\324NICO N\\260 045/2026 - LICITA\\307\\303O P\\332BLICA",
            ),
            text(
                40.0,
                740.0,
                10.0,
                "Objeto: Contrata\\347\\343o de servi\\347os t\\351cnicos de avalia\\347\\343o e certifica\\347\\343o.",
            ),
            text(
                40.0,
                720.0,
                10.0,
                "Lote 01: R$ 1.234,56 | Lote 02: R$ 9.876,54 | Total estimado: R$ 11.111,10.",
            ),
            text(
                40.0,
                700.0,
                10.0,
                "Condi\\347\\365es de habilita\\347\\343o jur\\355dica, qualifica\\347\\343o econ\\364mico-financeira e regularidade fiscal.",
            ),
        ]
        .join("");
        let bytes = pdf_document(&[pdf_page(content)], &[]);
        let verdicts = document(&bytes, PageRequest::Indexes(None), &Limits::default()).unwrap();
        assert_eq!(verdicts.len(), 1);
        let verdict = verdicts.first().unwrap();
        assert_eq!(verdict.class, PageClass::DigitalOk);
        assert_eq!(verdict.unmapped_glyphs, 0);
        assert_eq!(verdict.reasons, Vec::<&str>::new());
    }

    #[test]
    fn broken_type0_identity_h_without_to_unicode_is_garbled_encoding() {
        let content = "BT /F1 12 Tf 40 720 Td <000100020003000400050006000700080009000A000B000C000D000E> Tj ET";
        let bytes = build(&[
            (1, "<< /Type /Catalog /Pages 2 0 R >>".to_owned()),
            (2, "<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_owned()),
            (
                3,
                "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>".to_owned(),
            ),
            (4, stream_object("", content)),
            (
                5,
                "<< /Type /Font /Subtype /Type0 /BaseFont /BrokenCID /Encoding /Identity-H /DescendantFonts [6 0 R] >>".to_owned(),
            ),
            (
                6,
                "<< /Type /Font /Subtype /CIDFontType2 /BaseFont /BrokenCID /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> >>".to_owned(),
            ),
        ]);
        let verdicts = document(&bytes, PageRequest::Indexes(None), &Limits::default()).unwrap();
        let verdict = verdicts.first().unwrap();
        assert_eq!(verdict.class, PageClass::GarbledEncoding);
        assert_eq!(verdict.unmapped_glyphs, 14);
        assert!(verdict.reasons.contains(&"all_fonts_lack_unicode_mapping"));
    }

    #[test]
    fn pass_b_catches_mojibake_signals_and_protects_portuguese() {
        let dollar_mojibake =
            "PREGAO$ELETRONICO$PARA$AQUISICAO$DE$SERVICOS$TECNICOS$DE$INFORMATICA";
        let reasons = evaluate_text_quality(dollar_mojibake, 0, 68);
        assert!(reasons.contains(&"dollar_as_space"), "{reasons:?}");

        let real_prices =
            "Valor unitario R$ 1.234,56 e valor global R$ 98.765,43 conforme planilha anexa.";
        assert_eq!(
            evaluate_text_quality(real_prices, 0, 78),
            Vec::<&str>::new()
        );

        let cid_latin1 = "\u{00A1}\u{00A2}\u{00A3}\u{00A4}\u{00A5}\u{00A6}\u{00A7}\u{00A8}\u{00A9}\u{00AA}\u{00AB}\u{00AC}\u{00AE}\u{00AF}\u{00B0}\u{00B1}";
        let cid_reasons = evaluate_text_quality(cid_latin1, 0, 16);
        assert!(cid_reasons.contains(&"cid_as_latin1"), "{cid_reasons:?}");

        let pt_prose = "Avalia\u{e7}\u{e3}o, certifica\u{e7}\u{e3}o, homologa\u{e7}\u{e3}o, licita\u{e7}\u{e3}o p\u{fa}blica e manuten\u{e7}\u{e3}o peri\u{f3}dica.";
        assert_eq!(evaluate_text_quality(pt_prose, 0, 80), Vec::<&str>::new());

        let fffd_text = "Contrato \u{FFFD}\u{FFFD}\u{FFFD}\u{FFFD} assinado em 2026";
        assert!(evaluate_text_quality(fffd_text, 0, 30).contains(&"replacement_char_density"));

        let pua_text = "\u{E001}\u{E002}\u{E003}\u{E004}\u{E005}\u{E006} Contrato";
        assert!(evaluate_text_quality(pua_text, 0, 16).contains(&"private_use_area_density"));

        let c1_text = "Texto \u{0081}\u{0082}\u{0083}\u{0084} quebrado";
        assert!(evaluate_text_quality(c1_text, 0, 20).contains(&"c1_control_chars"));

        let short_unmapped = evaluate_text_quality("Curto", 2, 7);
        assert!(short_unmapped.contains(&"unmapped_glyph_short_page"));
    }

    #[test]
    fn full_page_scan_without_ocr_is_scanned_image() {
        let scan = "q 590 0 0 790 5 5 cm BI /W 1 /H 1 /CS /G /BPC 8 ID X EI Q";
        let bytes = pdf_document(&[pdf_page(scan.to_owned())], &[]);
        let verdicts = document(&bytes, PageRequest::Indexes(None), &Limits::default()).unwrap();
        let verdict = verdicts.first().unwrap();
        assert_eq!(verdict.class, PageClass::ScannedImage);
        assert!(verdict.image_coverage >= 0.9_f64);
        assert_eq!(verdict.text_ops, 0);
    }

    #[test]
    fn full_page_scan_with_healthy_tr3_ocr_layer_stays_digital_ok() {
        let mut content =
            String::from("q 590 0 0 790 5 5 cm BI /W 1 /H 1 /CS /G /BPC 8 ID X EI Q\n3 Tr\n");
        for line in 0_u32..12_u32 {
            let y = 740.0_f64 - f64::from(line) * 18.0_f64;
            content.push_str(&text(
                40.0,
                y,
                10.0,
                "Clausula contratual de prestacao de servicos publicos valor R$ 1.234,56.",
            ));
        }
        let bytes = pdf_document(&[pdf_page(content)], &[]);
        let verdicts = document(&bytes, PageRequest::Indexes(None), &Limits::default()).unwrap();
        let verdict = verdicts.first().unwrap();
        assert_eq!(verdict.class, PageClass::DigitalOk);
        assert!(verdict.image_coverage >= 0.9_f64);
        assert!((verdict.invisible_text_ratio - 1.0_f64).abs() < 1e-6_f64);
    }

    #[test]
    fn outlined_vector_paths_classify_as_vector_text() {
        let mut content = String::new();
        for row in 0_u32..10_u32 {
            let y = f64::from(row) * 14.0_f64 + 100.0_f64;
            for col in 0_u32..40_u32 {
                let x = f64::from(col) * 12.0_f64 + 20.0_f64;
                writeln!(
                    content,
                    "{x:.1} {y:.1} m {:.1} {y:.1} l {:.1} {:.1} l f",
                    x + 6.0_f64,
                    x + 3.0_f64,
                    y + 8.0_f64
                )
                .unwrap();
            }
        }
        content.push_str(&text(540.0, 20.0, 9.0, "1"));
        let bytes = pdf_document(&[pdf_page(content)], &[]);
        let verdicts = document(&bytes, PageRequest::Indexes(None), &Limits::default()).unwrap();
        let verdict = verdicts.first().unwrap();
        assert_eq!(verdict.class, PageClass::VectorText);
        assert!(verdict.path_ops >= 1_000);
        assert_eq!(verdict.text_ops, 1);
    }

    #[test]
    fn empty_page_classifies_as_empty() {
        let bytes = pdf_document(&[pdf_page(String::new())], &[]);
        let verdicts = document(&bytes, PageRequest::Indexes(None), &Limits::default()).unwrap();
        let verdict = verdicts.first().unwrap();
        assert_eq!(verdict.class, PageClass::Empty);
        assert_eq!(verdict.text_ops, 0);
        assert_eq!(verdict.path_ops, 0);
        assert!(verdict.image_coverage.abs() < 1e-9_f64);
    }

    #[test]
    fn type3_without_to_unicode_or_encoding_is_garbled_and_emits_no_fffd() {
        let content = "BT /F1 12 Tf 40 700 Td <010203040506> Tj ET";
        let bytes = build(&[
            (1, "<< /Type /Catalog /Pages 2 0 R >>".to_owned()),
            (2, "<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_owned()),
            (
                3,
                "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>".to_owned(),
            ),
            (4, stream_object("", content)),
            (
                5,
                "<< /Type /Font /Subtype /Type3 /FontBBox [0 0 1000 1000] /FontMatrix [0.001 0 0 0.001 0 0] /CharProcs << /g1 6 0 R >> /Encoding << /Type /Encoding /Differences [1 /g1 /g2 /g3 /g4 /g5 /g6] >> /FirstChar 1 /LastChar 6 /Widths [500 500 500 500 500 500] >>".to_owned(),
            ),
            (6, stream_object("", "500 0 d0")),
        ]);
        let verdicts = document(&bytes, PageRequest::Indexes(None), &Limits::default()).unwrap();
        let verdict = verdicts.first().unwrap();
        assert_eq!(verdict.class, PageClass::GarbledEncoding);
        assert!(verdict.reasons.contains(&"all_fonts_lack_unicode_mapping"));
        let inspected = inspect(
            &bytes,
            &InspectOptions {
                text: true,
                ..InspectOptions::default()
            },
            &Limits::default(),
        )
        .unwrap();
        let combined: String = inspected
            .text
            .iter()
            .flat_map(|page_text| page_text.items.iter().map(|item| item.text.as_str()))
            .collect();
        assert!(!combined.contains(char::REPLACEMENT_CHARACTER));
    }

    #[test]
    fn full_page_scan_with_sparse_stamp_is_scanned_image() {
        let content = format!(
            "q 590 0 0 790 5 5 cm BI /W 1 /H 1 /CS /G /BPC 8 ID X EI Q\n{}",
            text(500.0, 20.0, 9.0, "Pag. 1")
        );
        let bytes = pdf_document(&[pdf_page(content)], &[]);
        let verdicts = document(&bytes, PageRequest::Indexes(None), &Limits::default()).unwrap();
        let verdict = verdicts.first().unwrap();
        assert_eq!(verdict.class, PageClass::ScannedImage);
        assert!(
            verdict
                .reasons
                .contains(&"full_page_image_with_sparse_text")
        );
    }
}
