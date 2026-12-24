use alloc::collections::{BTreeSet, VecDeque};
use alloc::rc::Rc;
use core::cell::{Cell, RefCell};
use core::mem;
use core::ops::Range;
use core::slice;
use std::collections::{HashMap, HashSet};

use crate::font::{self, Code, FontRole, FontUse, font_file, font_parts};
use crate::path::{Point, Step, exclude, hull, mapped, path_bounds, same_numbers, subpaths};
use crate::view::{SLIVER, Sight, Window, area, contains, corners, cut};
use signature_kit_pdf_core::cmap::CMap;
use signature_kit_pdf_core::color::ColorSpace;
use signature_kit_pdf_core::deflate::zlib_compress;
use signature_kit_pdf_core::display::{Matrix, PathData, inverted, moved, multiply};
use signature_kit_pdf_core::document::{Document, Page, Transient};
use signature_kit_pdf_core::failure::{Failure, FailureCode, Outcome};
use signature_kit_pdf_core::filters::decode_stream;
use signature_kit_pdf_core::font::{Font, Glyph, standard14_from_base_font};
use signature_kit_pdf_core::font_tables::{Standard14Font, encode_win_ansi_char};
use signature_kit_pdf_core::image::{
    ImageContext, ImageInput, Pixels as DecodedPixels, decode_image, expand_inline, image_filter,
};
use signature_kit_pdf_core::inspection::{Limits, visual_frame};
use signature_kit_pdf_core::num::{f64_to_i64, f64_to_usize, usize_to_f64, widen};
use signature_kit_pdf_core::object::{Dict, ObjRef, Object, Resolver as _, Stream, object_numbers};
use signature_kit_pdf_core::photo::jpeg_pixels;
use signature_kit_pdf_core::photo_encode::encode_jpeg;
use signature_kit_pdf_core::render::{OptionalContent, appearance_placement};
use signature_kit_pdf_core::revision::contains_signature;
use signature_kit_pdf_core::syntax::{ContentLexer, Operand};
use signature_kit_pdf_core::text::{
    op, rows, spans, tail_numbers, transformed_bounds, vertical_metrics,
};
use signature_kit_pdf_core::write::{
    Body, Changes, Packing, collect_refs, push_name, rewrite, serialize, write_inline_image,
    write_literal_string, write_operator, write_real,
};

const ALTERNATE_IMAGE_KEYS: [&[u8]; 3] = [b"SMask", b"Mask", b"Alternates"];
const ANNOTATION_CONTENT_KEYS: [&[u8]; 11] = [
    b"A",
    b"AA",
    b"AF",
    b"AP",
    b"FS",
    b"MK",
    b"Movie",
    b"RichMediaContent",
    b"Sound",
    b"3DD",
    b"PA",
];
const CONTACT: f64 = 1e-9;
const CATEGORIES: [&[u8]; 7] = [
    b"ColorSpace",
    b"ExtGState",
    b"Font",
    b"Pattern",
    b"Properties",
    b"Shading",
    b"XObject",
];
const COLOR_SPACE: u8 = 0;
const DRAWN_KEYS: [(&[u8], usize); 5] = [
    (b"CL", 1024),
    (b"InkList", 1024),
    (b"L", 4),
    (b"QuadPoints", 8),
    (b"Vertices", 0x0010_0000),
];
const EM_BOX: [f64; 4] = [-1.0, -1.0, 2.0, 2.0];
const EVERYWHERE: [f64; 4] = [-1e9, -1e9, 1e9, 1e9];
const EXT_G_STATE: u8 = 1;
const FAINT: f64 = 0.05;
const FIELD_KEYS: [&[u8]; 19] = [
    b"BS",
    b"Border",
    b"DA",
    b"F",
    b"FT",
    b"Ff",
    b"H",
    b"Kids",
    b"MaxLen",
    b"OC",
    b"P",
    b"Parent",
    b"Q",
    b"Rect",
    b"StructParent",
    b"Subtype",
    b"T",
    b"Type",
    b"C",
];
const FLUSH: f64 = 1e-9;
const FONT: u8 = 2;
const FORM_KEYS: [&[u8]; 9] = [
    b"BBox",
    b"FormType",
    b"Group",
    b"Matrix",
    b"OC",
    b"StructParent",
    b"StructParents",
    b"Subtype",
    b"Type",
];
const FULL_COVERAGE: f64 = 0.98;
const GLYPH_ROUNDING: f64 = 0.025;
const HALF_SAMPLE: f64 = 0.5;
const HAIR: f64 = 0.05;
const HIDDEN_FLAGS: i64 = 0b10_0010;
const READ_ONLY: i64 = 1;
const IDENTITY: Matrix = [1.0, 0.0, 0.0, 1.0, 0.0, 0.0];
const IMAGE_KEYS: [&[u8]; 5] = [b"Intent", b"Interpolate", b"Matte", b"OC", b"StructParent"];
const LINE_REACH: f64 = 1e5;
const MAX_FORM_DEPTH: usize = 24;
const MAX_NAME_TRIES: usize = 10_000;
const MAX_OPERANDS: usize = 4_096;
const MAX_AREAS: usize = 16;
const MAX_COPIES: usize = 16;
const MAX_IMAGE_PIXELS: usize = 1 << 26;
const MAX_IMAGE_WORK: u64 = 1 << 32;
const MAX_OUTLINE_WORK: usize = 1_000_000;
const MIN_SCALE: f64 = 1e-9;
const MIN_SHARE: f64 = 1e-3;
const MIN_TEXT: f64 = 0.7;
const OP_BDC: u32 = op(b"BDC");
const OP_BMC: u32 = op(b"BMC");
const OP_BT: u32 = op(b"BT");
const OP_CLIP: u32 = op(b"W");
const OP_CLIP_EVEN_ODD: u32 = op(b"W*");
const OP_CLOSE: u32 = op(b"h");
const OP_CM: u32 = op(b"cm");
const OP_CURVE: u32 = op(b"c");
const OP_CURVE_FROM: u32 = op(b"v");
const OP_CURVE_TO: u32 = op(b"y");
const OP_DASH: u32 = op(b"d");
const OP_DO: u32 = op(b"Do");
const OP_DP: u32 = op(b"DP");
const OP_DQUOTE: u32 = op(b"\"");
const OP_EMC: u32 = op(b"EMC");
const OP_END_IMAGE: u32 = op(b"EI");
const OP_FILL_SPACE: u32 = op(b"cs");
const OP_GLYPH_BOX: u32 = op(b"d1");
const OP_GLYPH_WIDTH: u32 = op(b"d0");
const OP_GS: u32 = op(b"gs");
const OP_LINE: u32 = op(b"l");
const OP_LINE_WIDTH: u32 = op(b"w");
const OP_MOVE: u32 = op(b"m");
const OP_QUOTE: u32 = op(b"'");
const OP_RECT: u32 = op(b"re");
const OP_RESTORE: u32 = op(b"Q");
const OP_SAVE: u32 = op(b"q");
const OP_SHADE: u32 = op(b"sh");
const OP_STROKE_SPACE: u32 = op(b"CS");
const OP_TC: u32 = op(b"Tc");
const OP_TD: u32 = op(b"Td");
const OP_TD_LEADING: u32 = op(b"TD");
const OP_TF: u32 = op(b"Tf");
const OP_TJ: u32 = op(b"Tj");
const OP_TJ_ARRAY: u32 = op(b"TJ");
const OP_TL: u32 = op(b"TL");
const OP_TM: u32 = op(b"Tm");
const OP_TR: u32 = op(b"Tr");
const OP_TS: u32 = op(b"Ts");
const OP_TSTAR: u32 = op(b"T*");
const OP_TW: u32 = op(b"Tw");
const OP_TZ: u32 = op(b"Tz");
const PAGE_KEYS: [&[u8]; 18] = [
    b"AA",
    b"Annots",
    b"ArtBox",
    b"B",
    b"BleedBox",
    b"BoxColorInfo",
    b"CropBox",
    b"Dur",
    b"Group",
    b"MediaBox",
    b"Parent",
    b"Rotate",
    b"StructParents",
    b"Tabs",
    b"Trans",
    b"TrimBox",
    b"Type",
    b"UserUnit",
];
const PATTERN: u8 = 3;
const PIXEL_EDGE: f64 = 1e-3;
const PROPERTIES: u8 = 4;
const PROPERTY_KEYS: [&[u8]; 4] = [b"Lang", b"MCID", b"Subtype", b"Type"];
const SHADING: u8 = 5;
const SHARED_KEYS: [&[u8]; 9] = [
    b"ColorSpace",
    b"ExtGState",
    b"Fields",
    b"Font",
    b"Group",
    b"Parent",
    b"Pattern",
    b"Properties",
    b"Shading",
];
const STRUCTURE_KEYS: [&[u8]; 10] = [
    b"C", b"ID", b"K", b"Lang", b"NS", b"P", b"Pg", b"R", b"S", b"Type",
];
const SAMPLE_KEYS: [&[u8]; 9] = [
    b"BitsPerComponent",
    b"ColorSpace",
    b"Decode",
    b"Height",
    b"ImageMask",
    b"Mask",
    b"Subtype",
    b"Type",
    b"Width",
];
const STRADDLED: usize = usize::MAX;
const TOUCHED: usize = usize::MAX - 1;
const UNIT: [f64; 4] = [0.0, 0.0, 1.0, 1.0];
const XMP_IMAGE_NAMESPACE: &[u8] = b"/xap/1.0/g/img/";
const X_OBJECT: u8 = 6;

#[derive(Clone, Debug, PartialEq)]
pub struct PageRedaction {
    pub page_index: u32,
    pub rects: Vec<[f64; 4]>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RedactionReport {
    pub bytes: Vec<u8>,
    pub redacted_image_ops: u64,
    pub redacted_pages: u64,
    pub redacted_text_ops: u64,
}

#[derive(Clone, Debug, PartialEq)]
pub struct RedactionRequest {
    pub fill_color: [f64; 3],
    pub invalidate_signatures: bool,
    pub label: Option<String>,
    pub strip_metadata: bool,
    pub targets: Vec<PageRedaction>,
}

impl Default for RedactionRequest {
    #[inline]
    fn default() -> Self {
        Self {
            fill_color: [0.0, 0.0, 0.0],
            invalidate_signatures: false,
            label: None,
            strip_metadata: false,
            targets: Vec::new(),
        }
    }
}

struct FontEntry {
    ascent: f64,
    descent: f64,
    dict: Dict,
    face: Option<Standard14Font>,
    font: Font,
    has_file: bool,
    inks: RefCell<HashMap<u32, Ink>>,
    number: Option<u32>,
    slot: Cell<Option<usize>>,
    type3: Option<Type3>,
}

enum Drawn {
    Kept,
    Removed,
    Replaced(ObjRef),
}

#[derive(Clone, Copy)]
enum Ink {
    Blank,
    Box([f64; 4]),
    Unreadable,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Pass {
    Discard,
    Redact,
    Scan,
}

#[derive(Clone, Copy, Default)]
struct Trace {
    is_changed: bool,
    is_touched: bool,
}

impl Trace {
    const NONE: Self = Self {
        is_changed: false,
        is_touched: false,
    };
    const REMOVED: Self = Self {
        is_changed: true,
        is_touched: true,
    };
}

struct Type3 {
    glyphs: Vec<Type3Glyph>,
    matrix: Matrix,
    resources: Option<Rc<Object>>,
}

impl Type3 {
    fn procedure(&self, code: u32) -> Option<ObjRef> {
        self.glyphs
            .iter()
            .find(|glyph| glyph.code == code)
            .map(|glyph| glyph.procedure)
    }
}

struct Type3Glyph {
    bounds: Option<[f64; 4]>,
    code: u32,
    procedure: ObjRef,
}

#[derive(Clone, Copy)]
enum Paint {
    Gradient,
    Nothing,
    Opaque,
    Plain,
    Tiling(ObjRef),
}

#[derive(Clone)]
struct GState {
    char_space: f64,
    clip: [f64; 4],
    ctm: Matrix,
    fill: Paint,
    fill_alpha: f64,
    font: Option<Rc<FontEntry>>,
    is_blended: bool,
    is_dashed: bool,
    is_masked: bool,
    leading: f64,
    line_width: f64,
    render: i64,
    rise: f64,
    scale: f64,
    size: f64,
    stroke: Paint,
    stroke_alpha: f64,
    veil: Sight,
    view: Rc<Window>,
    word_space: f64,
}

impl FontEntry {
    fn ink(&self, code: u32) -> Ink {
        if let Some(known) = self.inks.borrow().get(&code) {
            return *known;
        }
        let found = measure_ink(self, code);
        let _: Option<Ink> = self.inks.borrow_mut().insert(code, found);
        found
    }

    fn is_space(&self, code: u32) -> bool {
        let name = self.font.render_name(code);
        self.type3.is_none()
            && matches!(self.ink(code), Ink::Blank)
            && (name == Some(b"space")
                || self.font.unicode(code).map_or_else(
                    || name.is_none(),
                    |text| text.iter().all(|value| matches!(value, 0x20 | 0xA0)),
                ))
    }
}

impl GState {
    fn clip_to_text(&mut self) {
        if self.render >= 4 {
            Rc::make_mut(&mut self.view).blur();
        }
    }

    fn initial() -> Self {
        Self {
            char_space: 0.0,
            clip: EVERYWHERE,
            ctm: IDENTITY,
            fill: Paint::Plain,
            fill_alpha: 1.0,
            font: None,
            is_blended: false,
            is_dashed: false,
            is_masked: false,
            leading: 0.0,
            line_width: 1.0,
            render: 0,
            rise: 0.0,
            scale: 1.0,
            size: 0.0,
            stroke: Paint::Plain,
            stroke_alpha: 1.0,
            veil: Sight::Visible,
            view: Rc::new(Window::everything()),
            word_space: 0.0,
        }
    }

    fn pen_reach(&self) -> f64 {
        let [a, b, c, d, _, _] = self.ctm;
        self.line_width.abs() / 2.0_f64 * (a * a + b * b).max(c * c + d * d).sqrt()
    }

    fn seen_through(&self, ctm: Matrix) -> Self {
        Self {
            ctm,
            fill_alpha: self.fill_alpha,
            is_blended: self.is_blended,
            is_masked: self.is_masked,
            stroke_alpha: self.stroke_alpha,
            veil: self.veil,
            view: Rc::clone(&self.view),
            ..Self::initial()
        }
    }

    fn shown(&self, paint: Paint, alpha: f64) -> Sight {
        let own = if alpha <= 0.0_f64 || matches!(paint, Paint::Nothing) {
            Sight::Hidden
        } else if alpha >= FAINT
            && matches!(paint, Paint::Plain)
            && !self.is_blended
            && !self.is_masked
        {
            Sight::Visible
        } else {
            Sight::Unclear
        };
        own.min(self.veil)
    }

    fn sight(&self, [fills, strokes]: [bool; 2]) -> Sight {
        let fill = if fills {
            self.shown(self.fill, self.fill_alpha)
        } else {
            Sight::Hidden
        };
        let stroke = if strokes {
            let is_solid = !self.is_dashed
                && (self.line_width == 0.0_f64
                    || self.line_width.abs() * least_scale(&self.ctm) >= HAIR);
            self.shown(self.stroke, self.stroke_alpha).min(if is_solid {
                Sight::Visible
            } else {
                Sight::Unclear
            })
        } else {
            Sight::Hidden
        };
        fill.max(stroke)
    }

    const fn strokes_text(&self) -> bool {
        matches!(self.render, 1 | 2 | 5 | 6)
    }
}

#[derive(Clone, Copy)]
struct TextMatrices {
    drift: Option<Matrix>,
    tlm: Matrix,
    tm: Matrix,
}

impl TextMatrices {
    const START: Self = Self {
        drift: None,
        tlm: IDENTITY,
        tm: IDENTITY,
    };

    fn line_move(&mut self, tx: f64, ty: f64) {
        self.tlm = multiply(&[1.0_f64, 0.0_f64, 0.0_f64, 1.0_f64, tx, ty], &self.tlm);
        self.place(self.tlm);
    }

    const fn place(&mut self, matrix: Matrix) {
        self.drift = None;
        self.tlm = matrix;
        self.tm = matrix;
    }

    fn shift(&mut self, tx: f64, ty: f64) {
        self.translate(tx, ty);
        if tx < 0.0_f64 || ty > 0.0_f64 {
            self.drift = self.drift.map(|matrix| moved(&matrix, tx, ty));
        }
    }

    fn translate(&mut self, tx: f64, ty: f64) {
        self.tm = moved(&self.tm, tx, ty);
    }
}

#[derive(Clone, Default)]
struct Place {
    before: Vec<u32>,
    here: Option<(u32, usize)>,
}

#[derive(Default)]
struct MarkedFrame {
    at: Place,
    had_redaction: bool,
    is_filled: bool,
    named: Option<(Vec<u8>, Object)>,
    out: Vec<u8>,
    outer_layer: Option<Sight>,
    prefix: Vec<u8>,
    properties: Option<Dict>,
    tag: Vec<u8>,
}

#[derive(Default)]
struct PendingPath {
    clip: Option<Vec<u8>>,
    ctm: Matrix,
    current: [f64; 2],
    start: [f64; 2],
    steps: Vec<Step>,
}

impl PendingPath {
    fn push(&mut self, code: u32, operands: &[Operand<'_>], ctm: &Matrix) {
        let step = match code {
            OP_CLOSE => {
                self.current = self.start;
                (!self.steps.is_empty()).then_some(Step::Close)
            }
            OP_RECT => tail_numbers::<4, _>(operands).map(|rect| {
                self.start = [rect[0], rect[1]];
                self.current = self.start;
                Step::Rect(rect)
            }),
            OP_MOVE | OP_LINE => tail_numbers::<2, _>(operands).map(|point| {
                self.current = point;
                if code == OP_LINE && !self.steps.is_empty() {
                    Step::Line(point)
                } else {
                    self.start = point;
                    Step::Move(point)
                }
            }),
            _ => {
                let controls = if code == OP_CURVE {
                    tail_numbers::<6, _>(operands)
                } else {
                    tail_numbers::<4, _>(operands).map(|[x1, y1, x2, y2]| {
                        if code == OP_CURVE_FROM {
                            [self.current[0], self.current[1], x1, y1, x2, y2]
                        } else {
                            [x1, y1, x2, y2, x2, y2]
                        }
                    })
                };
                controls.map(|curve| {
                    self.current = [curve[4], curve[5]];
                    Step::Curve(curve)
                })
            }
        };
        if self.steps.is_empty() {
            self.ctm = *ctm;
        }
        self.steps.extend(step);
    }
}

struct Allocator {
    next: u32,
}

impl Allocator {
    fn new(document: &Document<'_>) -> Self {
        let base = u32::try_from(document.object_count()).unwrap_or(u32::MAX);
        Self { next: base.max(1) }
    }

    fn reserve(&mut self) -> Outcome<ObjRef> {
        let number = self.next;
        self.next = self
            .next
            .checked_add(1)
            .ok_or_else(|| Failure::limit("too many PDF objects during redaction"))?;
        Ok(ObjRef {
            number,
            generation: 0,
        })
    }
}

type Sources = Vec<(usize, u32)>;

struct Cut {
    areas: Vec<Area>,
    rest: Vec<Step>,
}

enum Gone {
    Blank,
    Content,
    Path(Cut),
}

struct Mark {
    at: (usize, usize),
    gone: Gone,
    met: usize,
}

#[derive(Default)]
struct Record {
    copies: Vec<u32>,
    covers: Vec<Area>,
    is_left: bool,
    is_settled: bool,
    ops: Vec<Mark>,
    uses: usize,
}

impl Record {
    const fn is_marked(&self) -> bool {
        !(self.covers.is_empty() && self.ops.is_empty())
    }

    fn restart(&mut self) {
        *self = Self {
            covers: mem::take(&mut self.covers),
            ops: mem::take(&mut self.ops),
            ..Self::default()
        };
    }

    fn span(&self, offset: usize, span: &Range<usize>) -> Range<usize> {
        let find = |index: usize| self.ops.partition_point(|mark| mark.at < (offset, index));
        find(span.start)..find(span.end)
    }
}

#[derive(Default)]
struct Ledger {
    fonts: Vec<FontUse>,
    painted: HashSet<u32>,
    properties: Vec<Dict>,
    records: HashMap<u32, Record>,
    replaced: Vec<(Dict, Dict)>,
    stamp: usize,
    tainted: HashSet<u32>,
    watched: HashSet<u32>,
    work: u64,
}

impl Ledger {
    fn font_slot(&mut self, document: &Document<'_>, entry: &FontEntry) -> Outcome<usize> {
        if let Some(slot) = entry.slot.get() {
            return Ok(slot);
        }
        let slot = self.track(document, entry.number, &entry.dict)?;
        entry.slot.set(Some(slot));
        Ok(slot)
    }

    fn is_marked(&self, number: u32) -> bool {
        self.records.get(&number).is_some_and(Record::is_marked)
    }

    fn mark(&mut self, number: u32, at: (usize, usize), gone: Gone) {
        let met = self.stamp;
        let ops = &mut self.record(number).ops;
        let index = ops.partition_point(|known| known.at < at);
        match ops.get_mut(index) {
            Some(known) if known.at == at => {
                known.met = met;
                if !matches!(gone, Gone::Blank) {
                    known.gone = gone;
                }
            }
            _ => ops.insert(index, Mark { at, gone, met }),
        }
    }

    fn marks(&self, number: u32, offset: usize, span: Range<usize>) -> &[Mark] {
        self.records
            .get(&number)
            .and_then(|record| record.ops.get(record.span(offset, &span)))
            .unwrap_or_default()
    }

    fn meet(&mut self, number: u32, offset: usize) {
        if let Some(record) = self.records.get_mut(&number) {
            let span = record.span(offset, &(0..usize::MAX));
            for mark in record.ops.get_mut(span).unwrap_or_default() {
                mark.met = self.stamp;
            }
        }
    }

    fn note(&mut self, number: u32, drawn: &Drawn) {
        let record = self.record(number);
        record.uses = record.uses.saturating_add(1);
        record.is_left |= !matches!(drawn, Drawn::Removed);
    }

    fn record(&mut self, number: u32) -> &mut Record {
        self.records.entry(number).or_default()
    }

    fn repeats_marked_content(&self) -> bool {
        self.records
            .values()
            .any(|record| record.uses > 1 && record.is_left && record.is_marked())
    }

    fn restart(mut self) -> Self {
        self.records.values_mut().for_each(Record::restart);
        Self {
            records: self.records,
            stamp: self.stamp,
            work: self.work,
            ..Self::default()
        }
    }

    fn start_scan(&mut self) {
        self.records.clear();
        self.painted.clear();
        for font in &mut self.fonts {
            font.shown.clear();
        }
        self.watch_fonts();
    }

    fn track(
        &mut self,
        document: &Document<'_>,
        number: Option<u32>,
        dict: &Dict,
    ) -> Outcome<usize> {
        let known = self
            .fonts
            .iter()
            .position(|font| font.number == number && (number.is_some() || font.dict == *dict));
        if let Some(slot) = known {
            return Ok(slot);
        }
        self.fonts.push(FontUse {
            dict: dict.clone(),
            gone: BTreeSet::new(),
            number,
            parts: font_parts(document, dict)?,
            shown: BTreeSet::new(),
        });
        Ok(self.fonts.len().saturating_sub(1))
    }

    fn watch_fonts(&mut self) {
        self.watched.clear();
        for font in self.fonts.iter().filter(|font| font.is_sensitive()) {
            self.watched.extend(font.number);
            self.watched.extend(&font.parts);
        }
    }
}

struct Rewritten {
    bytes: Vec<u8>,
    scope: Scope,
    trace: Trace,
}

struct Scope {
    added: Vec<(u8, Vec<u8>, Object)>,
    chain: Vec<Rc<Object>>,
    counter: usize,
    entries: HashMap<Vec<u8>, Object>,
    fonts: Vec<(Vec<u8>, Option<Rc<FontEntry>>)>,
    invoked: HashMap<(u8, u32), Vec<u8>>,
    listed: u8,
    patterns: HashSet<(u32, bool)>,
    used: HashSet<Vec<u8>>,
}

impl Scope {
    fn add(
        &mut self,
        document: &Document<'_>,
        tag: u8,
        prefix: &str,
        value: Object,
    ) -> Outcome<Vec<u8>> {
        for _ in 0..MAX_NAME_TRIES {
            let candidate = format!("{prefix}{}", self.counter).into_bytes();
            self.counter = self.counter.saturating_add(1);
            if self.lookup(document, tag, &candidate)?.is_none() {
                self.added.push((tag, candidate.clone(), value));
                return Ok(candidate);
            }
        }
        Err(Failure::limit("unable to allocate unique resource name"))
    }

    fn adopt(&mut self, document: &Document<'_>, inner: Self) -> Outcome<()> {
        let own = inner.chain.len().saturating_sub(self.chain.len());
        let mut used = inner.used;
        for (source, tag) in inner
            .chain
            .iter()
            .take(own)
            .flat_map(|source| (0_u8..).zip(CATEGORIES).map(move |(tag, _)| (source, tag)))
        {
            if let Some(found) = category(document, source, tag)? {
                for (name, _) in found.as_dict().into_iter().flat_map(|dict| &dict.entries) {
                    let _: bool = used.remove(&used_key(tag, name));
                }
            }
        }
        self.used.extend(used);
        Ok(())
    }

    fn finish(&self, document: &Document<'_>) -> Outcome<Dict> {
        let mut resources = Dict::default();
        let mut seen: HashSet<Vec<u8>> = HashSet::new();
        for (tag, key) in (0_u8..).zip(CATEGORIES) {
            let mut kept = Dict::default();
            for (rank, source) in self.chain.iter().enumerate() {
                let Some(entries) = category(document, source, tag)? else {
                    continue;
                };
                for (name, value) in entries.as_dict().into_iter().flat_map(|dict| &dict.entries) {
                    let known = used_key(tag, name);
                    if (self.used.contains(&known)
                        || (rank == 0 && tag == COLOR_SPACE && name.starts_with(b"Default")))
                        && seen.insert(known)
                    {
                        kept.entries.push((name.clone(), value.clone()));
                    }
                }
            }
            for (added_tag, name, value) in &self.added {
                if *added_tag == tag {
                    kept.entries.push((name.clone(), value.clone()));
                }
            }
            if !kept.entries.is_empty() {
                resources.insert(key, Object::Dict(kept));
            }
        }
        Ok(resources)
    }

    fn invoke(
        &mut self,
        document: &Document<'_>,
        tag: u8,
        prefix: &str,
        value: Object,
        operator: &[u8],
        out: &mut Vec<u8>,
    ) -> Outcome<()> {
        let key = value.as_reference().map(|own| (tag, own.number));
        let known = key.and_then(|own| self.invoked.get(&own).cloned());
        let name = match known {
            Some(name) => name,
            None => self.add(document, tag, prefix, value)?,
        };
        if let Some(own) = key {
            drop(self.invoked.insert(own, name.clone()));
        }
        push_name(out, &name);
        out.extend_from_slice(operator);
        Ok(())
    }

    fn lookup(&mut self, document: &Document<'_>, tag: u8, name: &[u8]) -> Outcome<Option<Object>> {
        let bit = 1_u8 << tag;
        if self.listed & bit == 0 {
            for source in &self.chain {
                if let Some(found) = category(document, source, tag)? {
                    for (key, value) in found.as_dict().into_iter().flat_map(|dict| &dict.entries) {
                        let _: &mut Object = self
                            .entries
                            .entry(used_key(tag, key))
                            .or_insert_with(|| value.clone());
                    }
                }
            }
            self.listed |= bit;
        }
        Ok(self.entries.get(&used_key(tag, name)).cloned())
    }

    fn mark(&mut self, tag: u8, name: &[u8]) {
        let _: bool = self.used.insert(used_key(tag, name));
    }

    fn mark_operand(&mut self, tag: u8, operands: &[Operand<'_>]) {
        if let Some(name) = operands.last().and_then(Operand::as_name) {
            self.mark(tag, name);
        }
    }

    fn new(chain: Vec<Rc<Object>>) -> Self {
        Self {
            added: Vec::new(),
            chain,
            counter: 0,
            entries: HashMap::new(),
            fonts: Vec::new(),
            invoked: HashMap::new(),
            listed: 0,
            patterns: HashSet::new(),
            used: HashSet::new(),
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Coverage {
    Clear,
    Covered,
}

impl From<bool> for Coverage {
    fn from(hit: bool) -> Self {
        if hit { Self::Covered } else { Self::Clear }
    }
}

struct TextSegment {
    bytes: Vec<u8>,
    kept: bool,
    step_x: f64,
    step_y: f64,
}

#[derive(Clone, Copy)]
enum LineAdvance {
    Next,
    Same,
}

enum StringAction {
    Keep,
    Replace(Vec<TextSegment>),
    StripAll { step_x: f64, step_y: f64 },
}

struct TextOp<'call, 'data> {
    code: u32,
    op_name: &'call [u8],
    operands: &'call [Operand<'data>],
}

type OwnedPlane = (&'static [u8], Option<u32>, Body);

struct Plane {
    alpha: Option<OwnedPlane>,
    body: Body,
    is_wiped: bool,
    key: &'static [u8],
}

#[derive(Default)]
struct Wipe {
    marked: Vec<Area>,
    own: Vec<Area>,
    view: [Vec<Point>; 2],
}

impl Wipe {
    fn is_shown(&self) -> bool {
        self.marked
            .iter()
            .all(|marked| contains(&self.view[1], &marked.shape, FLUSH))
    }
}

#[derive(Clone, Debug, PartialEq)]
struct Area {
    shape: Vec<Point>,
    slack: [f64; 2],
}

impl From<Vec<Point>> for Area {
    fn from(shape: Vec<Point>) -> Self {
        Self {
            shape,
            slack: [0.0_f64; 2],
        }
    }
}

impl Area {
    fn covered(ctm: &Matrix, target: [f64; 4]) -> Option<Self> {
        let [a, b, c, d, ..] = *ctm;
        let shape = cut(&on_unit(ctm, &corners(target)), &corners(UNIT));
        let slack = [side_length([a, b], [c, d]), side_length([c, d], [a, b])]
            .map(|length| CONTACT / length);
        let [x0, y0, x1, y1] = hull(&shape);
        let is_touched = x1 - x0 > slack[0].min(HALF_SAMPLE) && y1 - y0 > slack[1].min(HALF_SAMPLE);
        is_touched.then_some(Self { shape, slack })
    }
}

struct Layer<'area> {
    change: [u8; 2],
    columns: Range<usize>,
    is_upright: bool,
    rows: Range<usize>,
    shape: &'area [Point],
    size: [f64; 2],
    slack: [f64; 2],
}

impl<'area> Layer<'area> {
    fn new(area: &'area Area, size: [f64; 2], change: [u8; 2]) -> Self {
        let shape = area.shape.as_slice();
        let [x0, y0, x1, y1] = hull(shape);
        let slack = [size[0] * area.slack[0], size[1] * area.slack[1]]
            .map(|samples| samples.min(HALF_SAMPLE));
        let is_corner =
            |&[x, y]: &Point| (x - x0) * (x1 - x) <= 0.0_f64 && (y - y0) * (y1 - y) <= 0.0_f64;
        Self {
            change,
            columns: samples([x0, x1], size[0], slack[0]),
            is_upright: shape.iter().all(is_corner)
                && self::area(shape) > 0.75_f64 * (x1 - x0) * (y1 - y0),
            rows: samples([y0, y1], size[1], slack[1]),
            shape,
            size,
            slack,
        }
    }

    fn span(&self, level: usize) -> Range<usize> {
        if self.is_upright {
            return self.columns.clone();
        }
        let ([columns, rows], [across, along]) = (self.size, self.slack);
        let inset = if self.change[0] == 0 { 0.0_f64 } else { along };
        let low = usize_to_f64(level);
        let band = [low + inset, low + 1.0_f64 - inset].map(|side| side / rows);
        let [x0, _, x1, _] = hull(&cut(
            self.shape,
            &corners([-1.0_f64, band[0], 2.0_f64, band[1]]),
        ));
        samples([x0, x1], columns, across)
    }
}

struct DecodedImage {
    channels: usize,
    encode_as_jpeg: bool,
    height: u32,
    samples: Vec<u8>,
    width: u32,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum ImageRole {
    Alpha,
    Color,
    Stencil,
}

#[derive(Clone, Copy, Default)]
struct StructWalk {
    affected: bool,
    has_content: bool,
    has_page: bool,
}

struct RedactedPage {
    mcids: HashSet<u32>,
    number: u32,
    targets: Vec<[f64; 4]>,
}

type FontCache = HashMap<(u32, u8), Option<Rc<FontEntry>>>;

struct Annotation {
    dict: Dict,
    is_hit: bool,
    is_widget: bool,
    item: Object,
}

impl Annotation {
    fn number(&self) -> Option<u32> {
        self.item.as_reference().map(|reference| reference.number)
    }
}

struct PageContext<'call, 'data> {
    affected: HashSet<u32>,
    allocator: Allocator,
    changes: Changes,
    clean: HashSet<u32>,
    document: &'call Document<'data>,
    fields: HashSet<u32>,
    fonts: FontCache,
    image_ops: u64,
    label_font: Option<ObjRef>,
    layers: &'call OptionalContent,
    ledger: Ledger,
    limits: &'call Limits,
    on_pages: HashSet<u32>,
    redacted: Vec<RedactedPage>,
    strip_metadata: bool,
    structure: HashSet<u32>,
    text_ops: u64,
}

impl<'data> PageContext<'_, 'data> {
    fn annotation_is_hit(&self, dict: &Dict, targets: &[[f64; 4]]) -> Outcome<bool> {
        let bounds = match dict.get(b"Rect") {
            Some(rect) => self.document.rect(rect)?,
            None => None,
        };
        let is_hit = |rect: [f64; 4]| {
            rect.iter().any(|value| !value.is_finite())
                || targets.iter().any(|target| rect_intersects(rect, *target))
        };
        if bounds.is_none_or(is_hit) {
            return Ok(true);
        }
        for (key, size) in DRAWN_KEYS {
            let Some(entry) = dict.get(key) else {
                continue;
            };
            let mut strokes: Vec<Vec<f64>> = Vec::new();
            let mut numbers = Vec::new();
            for item in self
                .document
                .follow_transient(entry)?
                .as_array()
                .unwrap_or_default()
            {
                let value = self.document.follow_transient(item)?;
                if value.as_array().is_some() {
                    strokes.push(object_numbers(Some(&value)));
                } else {
                    numbers.extend(value.as_number());
                }
            }
            strokes.extend(numbers.chunks(size).map(<[f64]>::to_vec));
            let is_drawn_over = strokes.iter().any(|stroke| {
                let steps: Vec<Step> = stroke
                    .as_chunks::<2>()
                    .0
                    .iter()
                    .map(|point| Step::Line(*point))
                    .collect();
                !steps.is_empty() && is_hit(path_bounds(&IDENTITY, &steps))
            });
            if is_drawn_over {
                return Ok(true);
            }
        }
        Ok(false)
    }

    fn body(&self, reference: ObjRef) -> Outcome<Option<Body>> {
        if let Some(existing) = self.changes.get(reference.number) {
            return Ok(Some(existing.clone()));
        }
        let loaded = self.document.load(reference)?;
        Ok((!matches!(*loaded, Object::Null)).then(|| dict_body((*loaded).clone())))
    }

    fn check_depth(&self, depth: usize, message: &'static str) -> Outcome<usize> {
        if depth > self.limits.max_nesting.saturating_mul(2) {
            return Err(Failure::limit(message));
        }
        Ok(depth.saturating_add(1))
    }

    fn commit(&self, number: u32) {
        if let Some(body) = self.changes.get(number) {
            let mut object = body.object.clone();
            if let (Object::Stream(stream), Some(data)) = (&mut object, &body.data) {
                stream.decrypted = Some(Rc::from(data.as_slice()));
            }
            self.document.replace(number, object);
        }
    }

    fn discard(&mut self, contents: Vec<Object>) -> Outcome<()> {
        self.ledger.tainted.extend(reachable(
            self.document,
            contents.clone(),
            FormContents::Include,
        )?);
        for number in reachable(self.document, contents, FormContents::Skip)? {
            let reference = ObjRef {
                number,
                generation: 0,
            };
            let object = self.document.load_transient(reference)?;
            if is_form(&object) {
                let _: bool = self.rewriter(Pass::Discard, &[EVERYWHERE]).visit(
                    reference,
                    Pass::Discard,
                    &[],
                    &mut Scope::new(Vec::new()),
                    &GState::initial(),
                )?;
            } else if object.as_dict().is_some_and(is_image) {
                self.ledger.note(number, &Drawn::Removed);
                gather(&mut self.ledger.record(number).covers, corners(UNIT).into());
            }
        }
        Ok(())
    }

    fn drop_embedded_thumbnails(&self, catalog: &mut Dict) -> Outcome<()> {
        let Some(entry) = catalog.get(b"Metadata") else {
            return Ok(());
        };
        let packet = self.document.follow_transient(entry)?;
        let keeps = packet.as_stream().is_none_or(|stream| {
            self.document.stream_data(stream).is_ok_and(|mut data| {
                data.retain(|byte| *byte != 0);
                !data
                    .windows(XMP_IMAGE_NAMESPACE.len())
                    .any(|window| window == XMP_IMAGE_NAMESPACE)
            })
        });
        if !keeps {
            drop_key(catalog, b"Metadata");
        }
        Ok(())
    }

    fn edit<T>(
        &mut self,
        node: &mut Object,
        action: &mut dyn FnMut(&mut Self, &mut Object) -> Outcome<T>,
    ) -> Outcome<Option<T>> {
        let Some(reference) = node.as_reference() else {
            return action(self, node).map(Some);
        };
        let Some(mut body) = self.body(reference)? else {
            return Ok(None);
        };
        let original = body.object.clone();
        let outcome = action(self, &mut body.object)?;
        if body.object != original {
            self.changes.insert(reference.number, body);
        }
        Ok(Some(outcome))
    }

    fn edit_catalog(
        &mut self,
        action: &mut dyn FnMut(&mut Self, &mut Dict) -> Outcome<()>,
    ) -> Outcome<()> {
        let Some(mut root) = self.document.trailer().get(b"Root").cloned() else {
            return Ok(());
        };
        let _: Option<()> = self.edit(&mut root, &mut |context, node| {
            node.as_dict_mut()
                .map_or(Ok(()), |catalog| action(context, catalog))
        })?;
        Ok(())
    }

    fn form_fonts(&self) -> Outcome<HashSet<u32>> {
        let mut found = Vec::new();
        let mut node = self
            .document
            .catalog()?
            .unwrap_or_else(|| Rc::new(Object::Null));
        for key in [&b"AcroForm"[..], b"DR", b"Font"] {
            let Some(entry) = node.as_dict().and_then(|dict| dict.get(key)).cloned() else {
                return Ok(HashSet::new());
            };
            node = self.document.follow_transient(&entry)?;
        }
        collect_refs(&node, &mut found);
        Ok(found.iter().map(|font| font.number).collect())
    }

    fn is_dead(&self, value: &Object) -> bool {
        value.as_reference().is_some_and(|reference| {
            self.ledger.tainted.contains(&reference.number)
                && !self.ledger.painted.contains(&reference.number)
        })
    }

    fn is_read_only(&self, field: &Dict) -> Outcome<bool> {
        let mut node = Rc::new(Object::Dict(field.clone()));
        for _ in 0..MAX_FORM_DEPTH {
            let Some(dict) = node.as_dict() else {
                return Ok(false);
            };
            if let Some(flags) = dict.get(b"Ff") {
                let value = self.document.follow_transient(flags)?;
                return Ok(value.as_integer().unwrap_or(0) & READ_ONLY != 0);
            }
            let Some(parent) = dict.get(b"Parent") else {
                return Ok(false);
            };
            let next = self.document.follow(parent)?;
            node = next;
        }
        Err(Failure::limit("form fields nest too deeply to redact"))
    }

    fn is_redacted_content(&self, page: Option<u32>, id: i64) -> bool {
        u32::try_from(id).is_ok_and(|own| {
            self.redacted.iter().any(|record| {
                page.is_none_or(|number| record.number == number) && record.mcids.contains(&own)
            })
        })
    }

    fn is_redacted_page(&self, number: u32) -> bool {
        self.redacted
            .iter()
            .any(|record| record.number == number && !record.targets.is_empty())
    }

    fn page_content(&self, parts: &[Object]) -> Outcome<(Vec<u8>, Sources)> {
        let mut content = Vec::new();
        let mut sources = Vec::new();
        for part in parts {
            sources.extend(
                part.as_reference()
                    .map(|reference| (content.len(), reference.number)),
            );
            append_part(self.document, part, self.limits, &mut content)?;
        }
        Ok((content, sources))
    }

    fn reaches(&mut self, roots: &[Object], is_wanted: fn(&Ledger, u32) -> bool) -> Outcome<bool> {
        let mut queue = Vec::new();
        for root in roots {
            collect_refs(root, &mut queue);
        }
        let mut visited: HashSet<u32> = HashSet::new();
        while let Some(reference) = queue.pop() {
            if is_wanted(&self.ledger, reference.number) {
                return Ok(true);
            }
            if self.clean.contains(&reference.number) || !visited.insert(reference.number) {
                continue;
            }
            let object = self.document.load_transient(reference)?;
            if !object.as_dict().is_some_and(is_document_node) {
                collect_refs(&object, &mut queue);
            }
        }
        self.clean.extend(visited);
        Ok(false)
    }

    fn redact_annotations(&mut self, page_dict: &mut Dict, targets: &[[f64; 4]]) -> Outcome<()> {
        let Some(entry) = page_dict.get(b"Annots") else {
            return Ok(());
        };
        let resolved = self.document.follow(entry)?;
        let mut items: Vec<Annotation> = Vec::new();
        for item in resolved.as_array().unwrap_or_default() {
            let annotation = self.document.follow(item)?;
            if let Some(dict) = annotation.as_dict() {
                items.push(Annotation {
                    dict: dict.clone(),
                    is_hit: self.annotation_is_hit(dict, targets)?,
                    is_widget: name_entry(self.document, dict, b"Subtype")? == b"Widget",
                    item: item.clone(),
                });
            }
        }
        spread_hits(&mut items);
        let mut kept = Vec::new();
        for annotation in items {
            let number = annotation.number();
            let Annotation {
                dict,
                is_hit,
                is_widget,
                mut item,
            } = annotation;
            if !is_hit {
                kept.push(item);
                continue;
            }
            self.affected.extend(number);
            self.discard(contents_of(&dict))?;
            if is_widget {
                let _: Option<()> = self.edit(&mut item, &mut |_, node| {
                    if let Some(widget) = node.as_dict_mut() {
                        keep_only(widget, &FIELD_KEYS);
                    }
                    Ok(())
                })?;
                kept.push(item);
                self.redact_parent_fields(dict.get(b"Parent"))?;
            } else {
                self.ledger.tainted.extend(number);
            }
        }
        page_dict.insert(b"Annots", Object::Array(kept));
        Ok(())
    }

    fn redact_catalog(&mut self) -> Outcome<()> {
        self.edit_catalog(&mut |context, catalog| {
            context.drop_embedded_thumbnails(catalog)?;
            let Some(form) = entry_mut(catalog, b"AcroForm") else {
                return Ok(());
            };
            let _: Option<()> = context.edit(form, &mut |inner, object| {
                let Some(settings) = object.as_dict_mut() else {
                    return Ok(());
                };
                drop_key(settings, b"XFA");
                if let Some(fields) = entry_mut(settings, b"Fields") {
                    let _: bool = inner.redact_fields(fields, 0)?;
                }
                Ok(())
            })?;
            Ok(())
        })
    }

    fn redact_fields(&mut self, node: &mut Object, depth: usize) -> Outcome<bool> {
        let next = self.check_depth(depth, "form fields nest too deeply to redact")?;
        let number = node.as_reference().map(|reference| reference.number);
        if let Some(own) = number
            && !self.fields.insert(own)
        {
            return Ok(self.affected.contains(&own));
        }
        let affected = self
            .edit(node, &mut |context, object| {
                if let Object::Array(items) = object {
                    let mut any = false;
                    for item in items {
                        any |= context.redact_fields(item, next)?;
                    }
                    return Ok(any);
                }
                let Some(field) = object.as_dict_mut() else {
                    return Ok(false);
                };
                let mut affected = number.is_some_and(|own| context.affected.contains(&own))
                    || context.widget_is_hit(field, number)?;
                if let Some(kids) = entry_mut(field, b"Kids") {
                    affected |= context.redact_fields(kids, next)?;
                }
                if affected {
                    context.discard(contents_of(field))?;
                    keep_only(field, &FIELD_KEYS);
                }
                Ok(affected)
            })?
            .unwrap_or(false);
        if affected {
            self.affected.extend(number);
        }
        Ok(affected)
    }

    fn redact_page(
        &mut self,
        page: &Page,
        targets: &[[f64; 4]],
        request: &RedactionRequest,
        label: Option<&[u8]>,
    ) -> Outcome<()> {
        let parts = page_parts(self.document, &page.dict)?;
        if targets.is_empty() {
            let mut roots = parts.clone();
            roots.push((*page.resources).clone());
            if !self.reaches(&roots, Ledger::is_marked)? {
                return Ok(());
            }
        }
        let page_ref = page
            .obj_ref
            .ok_or_else(|| Failure::invalid("page is missing an indirect reference"))?;
        let (data, sources) = self.page_content(&parts)?;
        let mut state = GState::initial();
        state.view = Rc::new(Window::exactly(corners(page.info.crop_box)));
        for (_, number) in &sources {
            self.ledger.note(*number, &Drawn::Kept);
        }
        let mut rewriter = self.rewriter(Pass::Redact, targets);
        let mut rewritten = rewriter.rewrite_stream(
            &data,
            &sources,
            vec![Rc::clone(&page.resources)],
            &mut state,
            &mut TextMatrices::START.clone(),
        )?;
        rewriter.check_met(&sources)?;
        if targets.is_empty() && !rewritten.trace.is_changed {
            return Ok(());
        }
        let counts = (rewriter.redacted_text_ops, rewriter.redacted_image_ops);
        let mcids = rewriter.redacted_mcids;
        self.ledger
            .tainted
            .extend(sources.iter().map(|(_, number)| number));
        self.text_ops = self.text_ops.saturating_add(counts.0);
        self.image_ops = self.image_ops.saturating_add(counts.1);
        self.redacted.push(RedactedPage {
            mcids,
            number: page_ref.number,
            targets: targets.to_vec(),
        });
        let painted_boxes = visible_boxes(targets, page.info.crop_box);
        let label_font_name = if label.is_some() && !painted_boxes.is_empty() {
            let font_ref = if let Some(existing) = self.label_font {
                existing
            } else {
                let reserved = self.allocator.reserve()?;
                self.changes.insert(
                    reserved.number,
                    dict_body(Object::Dict(helvetica_font_dict())),
                );
                self.label_font = Some(reserved);
                reserved
            };
            Some(
                rewritten
                    .scope
                    .add(self.document, FONT, "SKRedF", Object::Ref(font_ref))?,
            )
        } else {
            None
        };
        let mut content = Vec::with_capacity(rewritten.bytes.len().saturating_add(256));
        if !rewritten.bytes.is_empty() {
            content.extend_from_slice(b"q\n");
            content.extend_from_slice(&rewritten.bytes);
            content.extend_from_slice(b"Q\n");
        }
        append_redaction_boxes(
            &mut content,
            &painted_boxes,
            page,
            request.fill_color,
            label,
            label_font_name.as_deref(),
        );
        let content_ref = self.allocator.reserve()?;
        self.changes
            .insert(content_ref.number, flate_body(Dict::default(), &content));
        let mut page_dict = page.dict.clone();
        keep_only(&mut page_dict, &PAGE_KEYS);
        if !targets.is_empty() {
            self.redact_annotations(&mut page_dict, targets)?;
        }
        page_dict.insert(b"Contents", Object::Ref(content_ref));
        page_dict.insert(
            b"Resources",
            Object::Dict(rewritten.scope.finish(self.document)?),
        );
        self.changes
            .insert(page_ref.number, dict_body(Object::Dict(page_dict)));
        Ok(())
    }

    fn redact_parent_fields(&mut self, parent: Option<&Object>) -> Outcome<()> {
        let mut next = parent.and_then(Object::as_reference);
        while let Some(reference) = next.take() {
            if !self.affected.insert(reference.number) {
                break;
            }
            let mut node = Object::Ref(reference);
            next = self
                .edit(&mut node, &mut |context, object| {
                    let Some(field) = object.as_dict_mut() else {
                        return Ok(None);
                    };
                    if field.get(b"MediaBox").is_some() || field.get(b"Resources").is_some() {
                        return Ok(None);
                    }
                    context.discard(contents_of(field))?;
                    keep_only(field, &FIELD_KEYS);
                    Ok(field.get(b"Parent").and_then(Object::as_reference))
                })?
                .flatten();
        }
        Ok(())
    }

    fn redact_structure(
        &mut self,
        node: &mut Object,
        page: Option<u32>,
        depth: usize,
    ) -> Outcome<StructWalk> {
        let next = self.check_depth(depth, "structure elements nest too deeply to redact")?;
        if let Some(reference) = node.as_reference() {
            if !self.structure.insert(reference.number) {
                return Ok(StructWalk {
                    has_page: page.is_some(),
                    ..StructWalk::default()
                });
            }
            return Ok(self
                .edit(node, &mut |context, object| {
                    context.redact_structure(object, page, depth)
                })?
                .unwrap_or_default());
        }
        let mut result = StructWalk {
            has_page: page.is_some(),
            ..StructWalk::default()
        };
        match node {
            Object::Integer(id) => {
                result.affected = self.is_redacted_content(page, *id);
                result.has_content = true;
            }
            Object::Array(items) => {
                for item in items {
                    let child = self.redact_structure(item, page, next)?;
                    result.affected |= child.affected;
                    result.has_content |= child.has_content;
                    result.has_page |= child.has_page;
                }
            }
            Object::Dict(dict) => {
                let own = dict
                    .get(b"Pg")
                    .and_then(Object::as_reference)
                    .map(|reference| reference.number)
                    .or(page);
                result.has_page = own.is_some();
                let number_of = |key: &[u8]| {
                    dict.get(key)
                        .and_then(Object::as_reference)
                        .map(|reference| reference.number)
                };
                if let Some(id) = dict.get(b"MCID").and_then(Object::as_integer) {
                    result.affected = self.is_redacted_content(own, id)
                        || number_of(b"Stm")
                            .is_some_and(|stream| self.ledger.tainted.contains(&stream));
                    result.has_content = true;
                    return Ok(result);
                }
                if let Some(target) = number_of(b"Obj") {
                    result.affected =
                        self.affected.contains(&target) || self.ledger.tainted.contains(&target);
                    result.has_content = true;
                    return Ok(result);
                }
                if let Some(kids) = entry_mut(dict, b"K") {
                    let child = self.redact_structure(kids, own, next)?;
                    result.affected = child.affected;
                    result.has_content = child.has_content;
                    result.has_page |= child.has_page;
                }
                if !result.has_content
                    && (own.is_some_and(|number| self.is_redacted_page(number)) || !result.has_page)
                {
                    result.affected = true;
                }
                if result.affected {
                    keep_only(dict, &STRUCTURE_KEYS);
                }
            }
            Object::Bool(_)
            | Object::Name(_)
            | Object::Null
            | Object::Real(_)
            | Object::Ref(_)
            | Object::Stream(_)
            | Object::String(_) => {}
        }
        Ok(result)
    }

    fn redact_structure_tree(&mut self) -> Outcome<()> {
        self.edit_catalog(&mut |context, catalog| {
            let Some(structure) = entry_mut(catalog, b"StructTreeRoot") else {
                return Ok(());
            };
            let _: Option<()> = context.edit(structure, &mut |inner, object| {
                if let Some(kids) = object.as_dict_mut().and_then(|dict| entry_mut(dict, b"K")) {
                    let _: StructWalk = inner.redact_structure(kids, None, 0)?;
                }
                Ok(())
            })?;
            Ok(())
        })
    }

    fn redact_targets(
        &mut self,
        pages: &[Page],
        grouped: &[Vec<[f64; 4]>],
        request: &RedactionRequest,
        label: Option<&[u8]>,
    ) -> Outcome<()> {
        for (page, targets) in pages.iter().zip(grouped) {
            if !targets.is_empty() {
                self.redact_page(page, targets, request, label)?;
            }
            if let Some(entry) = page.dict.get(b"Annots") {
                let annotations = self.document.follow(entry)?;
                let mut found = Vec::new();
                collect_refs(&annotations, &mut found);
                self.on_pages
                    .extend(found.iter().map(|annotation| annotation.number));
            }
        }
        self.redact_catalog()
    }

    fn rewriter<'page>(
        &'page mut self,
        pass: Pass,
        targets: &[[f64; 4]],
    ) -> Rewriter<'page, 'data> {
        self.ledger.stamp = self.ledger.stamp.saturating_add(1);
        Rewriter {
            active: Vec::new(),
            allocator: &mut self.allocator,
            budget: self.limits.max_decoded_stream_bytes,
            changes: &mut self.changes,
            depth: 0,
            document: self.document,
            fonts: &mut self.fonts,
            is_marked: false,
            layer: Sight::Visible,
            layers: self.layers,
            ledger: &mut self.ledger,
            limits: self.limits,
            max_depth: self.limits.max_nesting.min(MAX_FORM_DEPTH),
            pass,
            place: Place::default(),
            redacted_image_ops: 0,
            redacted_mcids: HashSet::new(),
            redacted_text_ops: 0,
            shown_bytes: 0,
            targets: Rc::from(targets),
        }
    }

    fn scan(&mut self, pages: &[Page]) -> Outcome<()> {
        for number in self.changes.numbers() {
            self.commit(number);
        }
        self.document.restart_budget();
        self.fonts.clear();
        self.clean.clear();
        self.ledger.start_scan();
        for page in pages {
            self.scan_page(page)?;
            self.ledger.watch_fonts();
        }
        Ok(())
    }

    fn scan_annotations(&mut self, annotations: &Object) -> Outcome<()> {
        let resolved = self.document.follow(annotations)?;
        for item in resolved.as_array().unwrap_or_default() {
            self.ledger
                .painted
                .extend(item.as_reference().map(|reference| reference.number));
            let annotation = self.document.follow(item)?;
            let Some(dict) = annotation.as_dict() else {
                continue;
            };
            for number in reachable(self.document, contents_of(dict), FormContents::Skip)? {
                let reference = ObjRef {
                    number,
                    generation: 0,
                };
                if is_form(&*self.document.load_transient(reference)?) {
                    let _: bool = self.rewriter(Pass::Scan, &[]).visit(
                        reference,
                        Pass::Scan,
                        &[],
                        &mut Scope::new(Vec::new()),
                        &GState::initial(),
                    )?;
                } else {
                    let _: bool = self.ledger.painted.insert(number);
                }
            }
        }
        Ok(())
    }

    fn scan_page(&mut self, page: &Page) -> Outcome<()> {
        let changed = page
            .obj_ref
            .and_then(|own| self.changes.get(own.number))
            .and_then(|body| body.object.as_dict())
            .cloned();
        let is_changed = changed.is_some();
        let dict = changed.unwrap_or_else(|| page.dict.clone());
        let resources = match dict.get(b"Resources") {
            Some(entry) if is_changed => self.document.follow(entry)?,
            _ => Rc::clone(&page.resources),
        };
        let annotations = dict.get(b"Annots").cloned().unwrap_or(Object::Null);
        let parts = page_parts(self.document, &dict)?;
        let mut roots = parts.clone();
        roots.push(annotations.clone());
        roots.push((*resources).clone());
        let scans_all = self
            .ledger
            .fonts
            .iter()
            .any(|font| font.number.is_none() && font.is_sensitive());
        if !is_changed
            && !scans_all
            && !self.reaches(&roots, |ledger, number| {
                ledger.tainted.contains(&number) || ledger.watched.contains(&number)
            })?
        {
            return Ok(());
        }
        let (data, sources) = self.page_content(&parts)?;
        self.ledger
            .painted
            .extend(sources.iter().map(|(_, number)| number));
        drop(self.rewriter(Pass::Scan, &[]).rewrite_stream(
            &data,
            &sources,
            vec![resources],
            &mut GState::initial(),
            &mut TextMatrices::START.clone(),
        )?);
        self.scan_annotations(&annotations)
    }

    fn settle_annotation(&mut self, dict: &mut Dict, crop: [f64; 4]) -> Outcome<()> {
        for key in ANNOTATION_CONTENT_KEYS {
            if key != b"AP"
                && let Some(value) = dict.get(key).cloned()
                && self.reaches(&[value], Ledger::is_marked)?
            {
                drop_key(dict, key);
            }
        }
        let Some(entry) = dict.get(b"AP").cloned() else {
            return Ok(());
        };
        if !self.reaches(slice::from_ref(&entry), Ledger::is_marked)? {
            return Ok(());
        }
        let Some(mut appearances) = self.document.follow(&entry)?.as_dict().cloned() else {
            return Ok(());
        };
        let flags = match dict.get(b"F") {
            Some(value) => self.document.follow_transient(value)?.as_integer(),
            None => None,
        };
        let rect = match dict.get(b"Rect") {
            Some(value) => self.document.rect(value)?,
            None => None,
        };
        let shown = if flags.unwrap_or(0) & HIDDEN_FLAGS != 0 {
            Sight::Hidden
        } else if let Some(layer) = dict.get(b"OC") {
            layer_sight(self.document, self.layers, layer)
        } else {
            Sight::Visible
        };
        let is_live = name_entry(self.document, dict, b"Subtype")? == b"Widget"
            && !self.is_read_only(dict)?;
        let chosen = name_entry(self.document, dict, b"AS")?;
        for (kind, value) in &mut appearances.entries {
            let veil = if is_live || kind == b"N" {
                shown
            } else {
                Sight::Hidden
            };
            let resolved = self.document.follow_transient(value)?;
            if let Object::Dict(states) = &*resolved {
                let mut settled = states.clone();
                for (name, item) in &mut settled.entries {
                    let own = if is_live || *name == chosen {
                        veil
                    } else if chosen.is_empty() {
                        veil.min(Sight::Unclear)
                    } else {
                        Sight::Hidden
                    };
                    self.settle_appearance(item, rect, crop, own)?;
                }
                if settled != *states {
                    *value = Object::Dict(settled);
                }
            } else {
                self.settle_appearance(value, rect, crop, veil)?;
            }
        }
        dict.insert(b"AP", Object::Dict(appearances));
        Ok(())
    }

    fn settle_annotations(&mut self, page: &Page) -> Outcome<()> {
        let (Some(reference), Some(entry)) = (page.obj_ref, page.dict.get(b"Annots")) else {
            return Ok(());
        };
        if !self.reaches(slice::from_ref(entry), Ledger::is_marked)? {
            return Ok(());
        }
        let crop = page.info.crop_box;
        let mut node = Object::Ref(reference);
        let _: Option<()> = self.edit(&mut node, &mut |context, object| {
            let Some(list) = object
                .as_dict_mut()
                .and_then(|dict| entry_mut(dict, b"Annots"))
            else {
                return Ok(());
            };
            let _: Option<()> = context.edit(list, &mut |inner, items| {
                if let Object::Array(annotations) = items {
                    for item in annotations {
                        let _: Option<()> = inner.edit(item, &mut |own, annotation| {
                            annotation
                                .as_dict_mut()
                                .map_or(Ok(()), |dict| own.settle_annotation(dict, crop))
                        })?;
                    }
                }
                Ok(())
            })?;
            Ok(())
        })?;
        Ok(())
    }

    fn settle_appearance(
        &mut self,
        value: &mut Object,
        rect: Option<[f64; 4]>,
        crop: [f64; 4],
        veil: Sight,
    ) -> Outcome<()> {
        let object = self.document.follow_transient(value)?;
        let Some(stream) = object.as_stream() else {
            return Ok(());
        };
        let bbox = match stream.dict.get(b"BBox") {
            Some(entry) => self.document.rect(entry)?,
            None => None,
        };
        let matrix = matrix_entry(self.document, &stream.dict, b"Matrix")?;
        let placement = rect
            .zip(bbox)
            .and_then(|(outer, inner)| appearance_placement(outer, inner, &matrix));
        let mut state = GState::initial();
        state.ctm = placement.unwrap_or(IDENTITY);
        state.view = Rc::new(Window::exactly(corners(crop)));
        state.veil = if placement.is_some() {
            veil
        } else {
            Sight::Hidden
        };
        let mut rewriter = self.rewriter(Pass::Redact, &[]);
        let settled = rewriter.nested(
            stream,
            value.as_reference(),
            &[],
            &state,
            &TextMatrices::START,
        )?;
        if let Some(rewritten) = settled
            && let Some(copy) =
                rewriter.settle_form(stream, value, rewritten, &mut Scope::new(Vec::new()))?
        {
            *value = Object::Ref(copy);
        }
        Ok(())
    }

    fn settle_elsewhere(
        &mut self,
        pages: &[Page],
        grouped: &[Vec<[f64; 4]>],
        request: &RedactionRequest,
    ) -> Outcome<()> {
        if !self.ledger.records.values().any(Record::is_marked) {
            return Ok(());
        }
        self.document.restart_budget();
        for (page, targets) in pages.iter().zip(grouped) {
            if targets.is_empty() {
                self.redact_page(page, &[], request, None)?;
            }
            self.settle_annotations(page)?;
        }
        Ok(())
    }

    fn settle_fonts(&mut self) -> Outcome<()> {
        let fonts = mem::take(&mut self.ledger.fonts);
        let form_fonts = self.form_fonts()?;
        let (allocator, changes) = (&mut self.allocator, &mut self.changes);
        let settled = font::settle(
            self.document,
            self.limits,
            &fonts,
            &|font| {
                let is_named = font.number.is_some_and(|own| form_fonts.contains(&own));
                if is_named && !font::is_subset(&font.dict) {
                    FontRole::Form
                } else {
                    FontRole::Content
                }
            },
            &mut |dict, data| {
                let reference = allocator.reserve()?;
                changes.insert(reference.number, flate_body(dict, data));
                Ok(reference)
            },
        )?;
        for (slot, dict) in settled.dicts {
            if let Some(font) = fonts.get(slot) {
                match font.number {
                    Some(number) => self.changes.insert(number, dict_body(Object::Dict(dict))),
                    None => self.ledger.replaced.push((font.dict.clone(), dict)),
                }
            }
        }
        self.ledger.tainted.extend(&settled.spent);
        Ok(())
    }

    fn sweep(&mut self) -> Outcome<()> {
        let trailer = self.document.trailer();
        let mut queue: Vec<ObjRef> = Vec::new();
        for key in [&b"Root"[..], b"Info"] {
            let Some(reference) = trailer.get(key).and_then(Object::as_reference) else {
                continue;
            };
            if key == b"Info" && self.strip_metadata {
                self.changes
                    .insert(reference.number, dict_body(Object::Null));
            }
            queue.push(reference);
        }
        let mut visited: HashSet<u32> = HashSet::new();
        while let Some(reference) = queue.pop() {
            if !visited.insert(reference.number) {
                continue;
            }
            let Some(mut body) = self.body(reference)? else {
                continue;
            };
            let mut changed = !self.redacted.is_empty()
                && !self.structure.contains(&reference.number)
                && scrub_detached_element(&mut body.object);
            changed |= self.sweep_object(&mut body.object);
            collect_refs(&body.object, &mut queue);
            if changed {
                self.changes.insert(reference.number, body);
            }
        }
        Ok(())
    }

    fn sweep_object(&self, object: &mut Object) -> bool {
        if let Object::Array(items) = object {
            let mut changed = false;
            let mut index = 0_usize;
            while let Some(item) = items.get_mut(index) {
                if self.is_dead(item) {
                    changed = true;
                    *item = Object::Null;
                    if let Some(before) = index.checked_sub(1)
                        && items
                            .get(before)
                            .is_some_and(|key| key.as_string().is_some())
                    {
                        drop(items.drain(before..=index));
                        index = before;
                        continue;
                    }
                } else {
                    changed |= self.sweep_object(item);
                }
                index = index.saturating_add(1);
            }
            return changed;
        }
        let Some(dict) = object.as_dict_mut() else {
            return false;
        };
        if let Some((_, replacement)) = self
            .ledger
            .replaced
            .iter()
            .find(|(original, _)| original == dict)
        {
            *dict = replacement.clone();
            return true;
        }
        let before = dict.entries.len();
        if !self.redacted.is_empty() {
            drop_repeated_keys(dict);
        }
        if self.ledger.properties.contains(dict) {
            keep_only(dict, &PROPERTY_KEYS);
        }
        dict.entries.retain(|(key, value)| {
            !(self.is_dead(value)
                || (key == b"PieceInfo" && !self.redacted.is_empty())
                || (key == b"Metadata" && self.strip_metadata))
        });
        let mut changed = dict.entries.len() != before;
        for (_, value) in &mut dict.entries {
            changed |= self.sweep_object(value);
        }
        changed
    }

    fn widget_is_hit(&self, field: &Dict, number: Option<u32>) -> Outcome<bool> {
        if number.is_some_and(|own| self.on_pages.contains(&own)) {
            return Ok(false);
        }
        let Some(rect) = field.get(b"Rect") else {
            return Ok(false);
        };
        let Some(bounds) = self.document.rect(rect)? else {
            return Ok(false);
        };
        let page = field.get(b"P").and_then(Object::as_reference);
        Ok(self.redacted.iter().any(|record| {
            page.is_none_or(|own| own.number == record.number)
                && record
                    .targets
                    .iter()
                    .any(|target| rect_intersects(bounds, *target))
        }))
    }
}
struct Rewriter<'doc, 'data> {
    active: Vec<ObjRef>,
    allocator: &'doc mut Allocator,
    budget: usize,
    changes: &'doc mut Changes,
    depth: usize,
    document: &'doc Document<'data>,
    fonts: &'doc mut FontCache,
    is_marked: bool,
    layer: Sight,
    layers: &'doc OptionalContent,
    ledger: &'doc mut Ledger,
    limits: &'doc Limits,
    max_depth: usize,
    pass: Pass,
    place: Place,
    redacted_image_ops: u64,
    redacted_mcids: HashSet<u32>,
    redacted_text_ops: u64,
    shown_bytes: usize,
    targets: Rc<[[f64; 4]]>,
}

impl Rewriter<'_, '_> {
    fn charge(&mut self, layers: &[Layer<'_>], [width, height]: [u32; 2]) -> Outcome<()> {
        let length = |count: usize| u64::try_from(count).unwrap_or(u64::MAX);
        let covered = layers
            .iter()
            .filter(|layer| layer.change[0] == 0)
            .fold(0_u64, |rows, layer| {
                rows.saturating_add(length(layer.rows.len()))
            });
        let walked = covered.min(height.into()).saturating_mul(width.into());
        let bands = length(layers.len()).saturating_mul(length(layers.len()));
        self.ledger.work = layers
            .iter()
            .map(|layer| {
                length(layer.rows.len())
                    .saturating_mul(length(layer.columns.len()).saturating_add(1))
            })
            .fold(
                self.ledger
                    .work
                    .saturating_add(walked)
                    .saturating_add(bands),
                u64::saturating_add,
            );
        if self.ledger.work > MAX_IMAGE_WORK {
            return Err(Failure::limit("images take too much work to redact"));
        }
        Ok(())
    }

    fn check_line(
        &self,
        entry: &FontEntry,
        state: &GState,
        matrices: &mut TextMatrices,
        pen: [f64; 2],
        code: u32,
    ) -> Outcome<()> {
        if matrices.drift.is_none() && !entry.font.advance_is_known(code) {
            matrices.drift = Some(moved(&matrices.tm, pen[0], pen[1]));
        }
        let Some(start) = matrices
            .drift
            .as_ref()
            .filter(|_| !self.targets.is_empty() && self.pass != Pass::Discard)
        else {
            return Ok(());
        };
        let em = state.size.abs();
        let reach = if state.size * state.scale < 0.0_f64 {
            [-LINE_REACH, 0.0_f64]
        } else {
            [0.0_f64, LINE_REACH]
        };
        let line = mapped(
            &multiply(start, &state.ctm),
            &corners([reach[0], state.rise - em, reach[1], state.rise + em]),
        );
        if self
            .targets
            .iter()
            .any(|target| area(&cut(&line, &corners(*target))) > 0.0_f64)
        {
            return Err(uninspectable(
                "text of unknown width runs towards a redaction rectangle",
            ));
        }
        Ok(())
    }

    fn check_met(&self, sources: &[(usize, u32)]) -> Outcome<()> {
        let is_met = sources
            .iter()
            .filter_map(|(_, number)| self.ledger.records.get(number))
            .flat_map(|record| &record.ops)
            .all(|mark| mark.met == self.ledger.stamp);
        if is_met { Ok(()) } else { Err(split_reading()) }
    }

    fn check_straddled(&self) -> Outcome<()> {
        let is_marked = self
            .place
            .before
            .iter()
            .any(|number| !self.ledger.marks(*number, STRADDLED, 0..1).is_empty());
        if is_marked && !self.is_marked_within(0..usize::MAX) {
            return Err(split_reading());
        }
        Ok(())
    }

    fn conceals(sight: Sight) -> Outcome<bool> {
        match sight {
            Sight::Hidden => Ok(true),
            Sight::Unclear => Err(uninspectable(
                "removed content is used again where it cannot be shown to be visible or hidden",
            )),
            Sight::Visible => Ok(false),
        }
    }

    fn covered_areas(&self, state: &GState, inverse: Option<&Matrix>) -> Outcome<Vec<Area>> {
        let bounds = transformed_bounds(&state.ctm, 0.0_f64, 0.0_f64, 1.0_f64, 1.0_f64);
        Ok(match inverse {
            _ if !self.hits(bounds)? => Vec::new(),
            Some(_) => self
                .targets
                .iter()
                .filter_map(|target| Area::covered(&state.ctm, *target))
                .collect(),
            None => vec![corners(UNIT).into()],
        })
    }

    #[expect(
        clippy::too_many_arguments,
        reason = "single-string emission preserves quote and dquote leading and spacing side effects"
    )]
    fn emit_single_string(
        &mut self,
        op_call: &TextOp<'_, '_>,
        scope: &mut Scope,
        state: &GState,
        matrices: &mut TextMatrices,
        bytes: &[u8],
        spacing: Option<[f64; 2]>,
        advance: LineAdvance,
        out: &mut Vec<u8>,
    ) -> Outcome<Trace> {
        let action = self.evaluate_string(scope, state, matrices, bytes)?;
        if matches!(action, StringAction::Keep) {
            write_operator(out, op_call.operands, op_call.op_name);
            return Ok(Trace::NONE);
        }
        self.redacted_text_ops = self.redacted_text_ops.saturating_add(1);
        emit_line_prefix(out, spacing, advance);
        let mut items = Vec::new();
        let _modified = push_action(&mut items, state, bytes, action);
        emit_tj_items(out, &items);
        Ok(Trace::REMOVED)
    }

    fn encoding_is_known(&self, encoding: Option<&Object>, depth: usize) -> Outcome<bool> {
        let Some(entry) = encoding else {
            return Ok(false);
        };
        let resolved = self.document.follow_transient(entry)?;
        if let Some(name) = resolved.as_name() {
            return Ok(CMap::predefined(name).is_some());
        }
        let Some(stream) = resolved.as_stream().filter(|_| depth < MAX_FORM_DEPTH) else {
            return Ok(false);
        };
        let data = self.document.stream_data(stream)?;
        if let Some(parent) = stream.dict.get(b"UseCMap") {
            return self.encoding_is_known(Some(parent), depth.saturating_add(1));
        }
        Ok(CMap::parse(&data, self.limits)
            .parent
            .is_none_or(|name| CMap::predefined(&name).is_some()))
    }

    fn end_frame(
        &mut self,
        marked: &mut Vec<MarkedFrame>,
        scope: &mut Scope,
        root: &mut Vec<u8>,
    ) -> Trace {
        let Some(mut frame) = marked.pop() else {
            return Trace::NONE;
        };
        self.layer = frame.outer_layer.unwrap_or(self.layer);
        let is_touched = frame.had_redaction;
        let out = match marked.last_mut() {
            Some(outer) => {
                outer.had_redaction |= is_touched;
                outer.is_filled |= frame.is_filled;
                &mut outer.out
            }
            None => root,
        };
        self.place = mem::take(&mut frame.at);
        if !frame.is_filled {
            frame.had_redaction |= self.has_targets() || self.is_marked_at(0);
        }
        if frame.had_redaction {
            self.redacted_mcids.extend(
                frame
                    .properties
                    .as_ref()
                    .and_then(|dict| dict.get(b"MCID"))
                    .and_then(Object::as_integer)
                    .and_then(|id| u32::try_from(id).ok()),
            );
        }
        let is_changed = self.write_properties(&frame, scope, out);
        out.extend_from_slice(&frame.out);
        out.extend_from_slice(b"EMC\n");
        Trace {
            is_changed,
            is_touched,
        }
    }

    fn enter(&mut self, data: &[u8], sources: &[(usize, u32)], span: Range<usize>) {
        self.shown_bytes = 0;
        self.place = Place::default();
        let split = sources.partition_point(|(start, _)| *start < span.end);
        let Some(((start, number), earlier)) =
            sources.get(..split).and_then(<[(usize, u32)]>::split_last)
        else {
            return;
        };
        self.place.here = Some((*number, span.end.saturating_sub(*start)));
        let is_split = data
            .get(span.start..*start)
            .is_some_and(|tokens| !tokens.trim_ascii().is_empty());
        if is_split {
            let first = earlier.partition_point(|(at, _)| *at <= span.start);
            self.place.before = earlier
                .get(first.saturating_sub(1)..)
                .unwrap_or_default()
                .iter()
                .map(|(_, own)| *own)
                .collect();
        }
        if self.is_marked {
            self.ledger.meet(*number, span.end.saturating_sub(*start));
            for own in &self.place.before {
                self.ledger.meet(*own, STRADDLED);
            }
        }
    }

    fn enter_layer(&mut self, layer: &Object) {
        self.layer = self
            .layer
            .min(layer_sight(self.document, self.layers, layer));
    }

    fn evaluate_string(
        &mut self,
        scope: &mut Scope,
        state: &GState,
        matrices: &mut TextMatrices,
        bytes: &[u8],
    ) -> Outcome<StringAction> {
        if bytes.is_empty() {
            return Ok(StringAction::Keep);
        }
        let first = self.shown_bytes;
        self.shown_bytes = first.saturating_add(bytes.len());
        let readable = state.font.as_ref().and_then(|entry| {
            let mut glyphs: Vec<Glyph> = Vec::new();
            entry.font.decode_codes(bytes, &mut glyphs);
            let lengths = entry.font.code_lengths(bytes)?;
            (lengths.len() == glyphs.len()).then_some((entry, glyphs, lengths))
        });
        let Some((entry, glyphs, lengths)) = readable else {
            return self.unreadable_string(scope, state, matrices, first..self.shown_bytes);
        };
        if !self.has_targets()
            && !self.is_marked
            && entry.type3.is_none()
            && entry.slot.get().is_none()
        {
            self.settle_paint(state.fill, Coverage::Clear, scope)?;
            self.settle_paint(state.stroke, Coverage::Clear, scope)?;
            return Ok(StringAction::Keep);
        }
        let steps = self.measure_glyphs(entry, state, matrices, &glyphs, &lengths, first)?;
        let (pen_x, pen_y) = steps.iter().fold((0.0_f64, 0.0_f64), |(x, y), step| {
            (x + step.step_x, y + step.step_y)
        });
        matrices.translate(pen_x, pen_y);
        let is_covered = steps.iter().any(|step| step.is_covered);
        for paint in [state.fill, state.stroke] {
            self.settle_paint(paint, is_covered.into(), scope)?;
        }
        if let Some(type3) = &entry.type3 {
            for (glyph, step) in glyphs.iter().zip(&steps) {
                self.settle_glyph(type3, glyph.code, step, scope, state)?;
            }
        }
        if steps.iter().any(|step| step.is_hit) || entry.slot.get().is_some() {
            self.track_codes(entry, bytes, &lengths, &glyphs, &steps)?;
        }
        Ok(classify_string_hits(bytes, &lengths, &steps, pen_x, pen_y))
    }

    fn exclude_subpath(
        &mut self,
        state: &GState,
        part: &[Step],
        index: usize,
        sight: Sight,
        reach: f64,
    ) -> Outcome<Option<Vec<Step>>> {
        let known = self
            .place
            .here
            .and_then(|(number, offset)| {
                let span = index..index.saturating_add(1);
                self.ledger.marks(number, offset, span).first()
            })
            .and_then(|mark| match &mark.gone {
                Gone::Path(cut) => Some(cut),
                Gone::Blank | Gone::Content => None,
            });
        let mut kept: Option<Vec<Step>> = None;
        if let Some(cut) = known {
            let (mut least, mut most) = (Sight::Visible, Sight::Hidden);
            for Area { shape, .. } in &cut.areas {
                let region = mapped(&state.ctm, shape);
                let bounds = hull(&region);
                let is_own = self
                    .targets
                    .iter()
                    .any(|target| same_numbers(&intersection(bounds, *target), &bounds));
                if !is_own {
                    let seen = self.judge(state, sight, &region, reach);
                    least = least.min(seen);
                    most = most.max(seen);
                }
            }
            if least < Sight::Visible {
                kept = Self::conceals(if least == most { least } else { Sight::Unclear })?
                    .then(|| cut.rest.clone());
            }
        }
        let own = self.exclude_targets(&state.ctm, part);
        if own.is_some() {
            let earlier = known.map_or(part, |cut| cut.rest.as_slice());
            let rest = self
                .exclude_targets(&state.ctm, earlier)
                .unwrap_or_else(|| earlier.to_vec());
            let mut areas = known.map_or_else(Vec::new, |cut| cut.areas.clone());
            let bounds = path_bounds(&state.ctm, part);
            let inverse = inverted(&state.ctm, MIN_SCALE);
            for target in self.targets.iter() {
                let [x0, y0, x1, y1] = intersection(bounds, *target);
                if x0 <= x1 && y0 <= y1 {
                    let found = inverse.map_or_else(
                        || corners(path_bounds(&IDENTITY, part)),
                        |matrix| mapped(&matrix, &corners([x0, y0, x1, y1])),
                    );
                    gather(&mut areas, found.into());
                }
            }
            self.mark(index, Gone::Path(Cut { areas, rest }));
        }
        Ok(kept.map_or(own, |steps| {
            Some(self.exclude_targets(&state.ctm, &steps).unwrap_or(steps))
        }))
    }

    fn exclude_targets(&self, ctm: &Matrix, part: &[Step]) -> Option<Vec<Step>> {
        let mut kept: Option<Vec<Step>> = None;
        for target in self.targets.iter() {
            let current = kept.as_deref().unwrap_or(part);
            if current.is_empty() {
                break;
            }
            if let Some(remaining) = exclude(ctm, current, *target) {
                kept = Some(remaining);
            }
        }
        kept
    }

    fn finish_path(
        &mut self,
        name: &[u8],
        path: &PendingPath,
        scope: &mut Scope,
        state: &mut GState,
        out: &mut Vec<u8>,
    ) -> Outcome<Trace> {
        if path.steps.is_empty() {
            if let Some(clip) = &path.clip {
                write_operator(out, &[], clip);
            }
            write_operator(out, &[], name);
            return Ok(Trace::NONE);
        }
        let (fills, strokes) = match name {
            b"n" => (false, false),
            b"S" | b"s" => (false, true),
            b"F" | b"f" | b"f*" => (true, false),
            _ => (true, true),
        };
        let bounds = path_bounds(&state.ctm, &path.steps);
        let reach = if strokes { state.pen_reach() } else { 0.0_f64 };
        let is_covered = self.hits(intersection(bounds, state.clip))?;
        if is_covered && self.pass != Pass::Discard && !same_numbers(&path.ctm, &state.ctm) {
            return Err(Failure::invalid(
                "content stream transforms an unfinished path",
            ));
        }
        let paints = fills || strokes;
        let extent = intersection(grow(bounds, reach), state.clip);
        let mut is_touched = paints && self.hits(extent)?;
        if fills {
            self.settle_paint(state.fill, (is_touched && is_covered).into(), scope)?;
        }
        if strokes {
            self.settle_paint(state.stroke, is_touched.into(), scope)?;
        }
        let sight = if paints {
            state
                .sight([fills, strokes])
                .min(if is_collapsed(&state.ctm) {
                    Sight::Unclear
                } else {
                    Sight::Visible
                })
        } else if path.clip.is_some() {
            Sight::Unclear
        } else {
            Sight::Hidden
        };
        if is_touched {
            self.mark(TOUCHED, Gone::Content);
        } else if self.is_marked_at(TOUCHED) {
            is_touched =
                self.judge(state, sight, &corners(bounds), reach.max(HAIR)) != Sight::Visible;
        }
        let mut is_changed = false;
        let mut steps = Vec::new();
        if self.has_targets() || self.is_marked {
            let is_frame = !paints && matches!(path.steps.as_slice(), [Step::Rect(_)]);
            for (index, part) in subpaths(&path.steps).into_iter().enumerate() {
                let remaining = if is_frame {
                    self.exclude_targets(&state.ctm, &part)
                } else {
                    self.exclude_subpath(state, &part, index, sight, reach.max(HAIR))?
                };
                is_changed |= remaining.is_some();
                steps.extend(remaining.unwrap_or(part));
            }
        }
        if !is_changed {
            steps.clone_from(&path.steps);
        }
        if path.clip.is_some() {
            state.clip = intersection(state.clip, bounds);
            state.view = Rc::new(state.view.narrow(&state.ctm, &path.steps));
            if steps.is_empty() {
                steps.push(Step::Rect([0.0_f64; 4]));
            }
        }
        if !steps.is_empty() {
            write_steps(out, &steps);
            if let Some(clip) = &path.clip {
                write_operator(out, &[], clip);
            }
            write_operator(out, &[], name);
        }
        Ok(Trace {
            is_changed,
            is_touched: is_touched || is_changed,
        })
    }

    fn glyph_is_hit(
        &self,
        entry: &FontEntry,
        state: &GState,
        code: u32,
        bounds: [f64; 4],
        placement: &Matrix,
    ) -> Outcome<bool> {
        if self.targets.is_empty() || self.pass == Pass::Discard {
            return Ok(self.pass == Pass::Discard);
        }
        let reach = if state.strokes_text() {
            state.pen_reach()
        } else {
            0.0_f64
        };
        let extent = grow(bounds, reach);
        let is_covered = self.hits(extent)?;
        let ink = glyph_ink(entry, code)?;
        match ink {
            Ink::Box([x0, y0, x1, y1]) => {
                let drawn = grow(transformed_bounds(placement, x0, y0, x1, y1), reach);
                return Ok(is_covered || self.hits(drawn)?);
            }
            Ink::Unreadable => {
                let [x0, y0, x1, y1] = EM_BOX;
                if !is_covered && self.hits(transformed_bounds(placement, x0, y0, x1, y1))? {
                    return Err(uninspectable(
                        "text next to a redaction rectangle uses an unreadable font program",
                    ));
                }
            }
            Ink::Blank => {}
        }
        Ok(is_covered)
    }

    fn glyph_sight(
        &self,
        entry: &FontEntry,
        state: &GState,
        code: u32,
        bounds: [f64; 4],
        placement: &Matrix,
        most: Sight,
    ) -> Outcome<Sight> {
        let is_type3 = entry.type3.is_some();
        let paint = match state.render {
            _ if is_type3 => state.sight([true, false]),
            0..=2 => state.sight([state.render != 1, state.render != 0]),
            3 => Sight::Hidden,
            _ => return Ok(Sight::Unclear),
        };
        let quad = |[x0, y0, x1, y1]: [f64; 4]| mapped(placement, &corners([x0, y0, x1, y1]));
        let (region, is_known) = match glyph_ink(entry, code)? {
            Ink::Box([x0, y0, x1, y1]) => {
                let inset = GLYPH_ROUNDING
                    .min((x1 - x0) / 2.0_f64)
                    .min((y1 - y0) / 2.0_f64);
                let inner = [x0 + inset, y0 + inset, x1 - inset, y1 - inset];
                let is_known = if is_type3 {
                    state.render == 0
                } else {
                    least_scale(placement) >= MIN_TEXT
                };
                (quad(inner), is_known)
            }
            Ink::Blank => (corners(bounds), false),
            Ink::Unreadable => (quad(EM_BOX), false),
        };
        let limit = if is_known {
            Sight::Visible
        } else {
            Sight::Unclear
        };
        let reach = if state.strokes_text() {
            state.pen_reach()
        } else {
            0.0_f64
        };
        Ok(self.judge(state, paint.min(limit).min(most), &region, reach))
    }

    fn handle_do(
        &mut self,
        operands: &[Operand<'_>],
        scope: &mut Scope,
        state: &GState,
        matrices: &TextMatrices,
        out: &mut Vec<u8>,
    ) -> Outcome<Trace> {
        let Some(name) = operands.last().and_then(Operand::as_name) else {
            return Ok(Trace::NONE);
        };
        let Some(entry) = scope.lookup(self.document, X_OBJECT, name)? else {
            return Ok(Trace::NONE);
        };
        let resolved = self.document.follow_transient(&entry)?;
        let Object::Stream(stream) = &*resolved else {
            return Ok(Trace::NONE);
        };
        let subtype = name_entry(self.document, &stream.dict, b"Subtype")?;
        let outer_layer = self.layer;
        if let Some(own) = stream.dict.get(b"OC") {
            self.enter_layer(own);
        }
        let (trace, replacement) = if subtype == b"Image" {
            self.handle_image(&entry, stream, scope, state)?
        } else if subtype == b"Form" {
            let reference = entry.as_reference();
            match self.nested(stream, reference, &scope.chain, state, matrices)? {
                Some(rewritten) => {
                    let mut trace = rewritten.trace;
                    let copy = self.settle_form(stream, &entry, rewritten, scope)?;
                    trace.is_changed &= self.pass == Pass::Scan || copy.is_some();
                    (trace, copy.map_or(Drawn::Kept, Drawn::Replaced))
                }
                None if !self.has_targets() => (Trace::NONE, Drawn::Kept),
                None => (
                    Trace {
                        is_changed: true,
                        is_touched: false,
                    },
                    Drawn::Removed,
                ),
            }
        } else if self.pass == Pass::Discard || !self.has_targets() {
            (Trace::NONE, Drawn::Kept)
        } else {
            return Err(uninspectable("page paints an unknown kind of XObject"));
        };
        self.layer = outer_layer;
        match replacement {
            Drawn::Kept => {
                scope.mark(X_OBJECT, name);
                write_operator(out, operands, b"Do");
            }
            Drawn::Replaced(copy) => {
                let prefix = if subtype == b"Image" {
                    "SKRedImg"
                } else {
                    "SKRedForm"
                };
                let value = Object::Ref(copy);
                scope.invoke(self.document, X_OBJECT, prefix, value, b" Do\n", out)?;
            }
            Drawn::Removed => {}
        }
        Ok(trace)
    }

    fn handle_graphics_state(
        &mut self,
        operands: &[Operand<'_>],
        scope: &mut Scope,
        state: &mut GState,
        out: &mut Vec<u8>,
    ) -> Outcome<Trace> {
        let Some(name) = operands.last().and_then(Operand::as_name) else {
            return Ok(Trace::NONE);
        };
        let Some(entry) = scope.lookup(self.document, EXT_G_STATE, name)? else {
            return Ok(Trace::NONE);
        };
        let resolved = self.document.follow(&entry)?;
        let Some(settings) = resolved.as_dict() else {
            return Ok(Trace::NONE);
        };
        if let Some(font) = settings.get(b"Font") {
            let pair = self.document.follow(font)?;
            state.font = None;
            if let Some([face, size]) = pair.as_array()
                && let Some(number) = self.document.follow(size)?.as_number()
            {
                state.font = self.load_font(face)?;
                state.size = number;
            }
        }
        if let Some(width) = settings.get(b"LW")
            && let Some(number) = self.document.follow_transient(width)?.as_number()
        {
            state.line_width = number;
        }
        if let Some(value) = settings.get(b"D") {
            let pair = self.document.follow(value)?;
            let array = match pair.as_array().and_then(<[Object]>::first) {
                Some(first) => self.document.follow_transient(first)?,
                None => Rc::new(Object::Null),
            };
            state.is_dashed = array.as_array().is_none_or(|items| !items.is_empty());
        }
        if let Some(value) = settings.get(b"BM") {
            let mode = self.document.follow_transient(value)?;
            let first = mode.as_array().map_or(Some(&*mode), <[Object]>::first);
            state.is_blended = !matches!(
                first.and_then(Object::as_name),
                Some(b"Compatible" | b"Normal")
            );
        }
        for (key, alpha) in [
            (&b"CA"[..], &mut state.stroke_alpha),
            (b"ca", &mut state.fill_alpha),
        ] {
            if let Some(value) = settings.get(key) {
                *alpha = self
                    .document
                    .follow_transient(value)?
                    .as_number()
                    .unwrap_or(1.0_f64);
            }
        }
        let mask = match settings.get(b"SMask") {
            Some(value) => {
                let mask = self.document.follow(value)?;
                state.is_masked = mask.as_dict().is_some();
                mask
            }
            None => Rc::new(Object::Null),
        };
        let mut is_touched = false;
        if let Object::Dict(mask_dict) = &*mask {
            let group = mask_dict.get(b"G").cloned().unwrap_or(Object::Null);
            let group_object = self.document.follow_transient(&group)?;
            let Object::Stream(stream) = &*group_object else {
                return Err(uninspectable("soft mask has no readable group"));
            };
            let mut inner = GState::initial();
            inner.ctm = state.ctm;
            inner.view = Rc::new(state.view.limited(Sight::Unclear));
            let Some(rewritten) = self.nested(
                stream,
                group.as_reference(),
                &scope.chain,
                &inner,
                &TextMatrices::START,
            )?
            else {
                return Ok(Trace {
                    is_changed: true,
                    is_touched: false,
                });
            };
            is_touched = rewritten.trace.is_touched;
            if let Some(reference) = self.settle_form(stream, &group, rewritten, scope)? {
                let mut new_mask = mask_dict.clone();
                new_mask.insert(b"G", Object::Ref(reference));
                let mut new_settings = settings.clone();
                new_settings.insert(b"SMask", Object::Dict(new_mask));
                let value = Object::Dict(new_settings);
                scope.invoke(self.document, EXT_G_STATE, "SKRedG", value, b" gs\n", out)?;
                return Ok(Trace {
                    is_changed: true,
                    is_touched,
                });
            }
        }
        scope.mark(EXT_G_STATE, name);
        write_operator(out, operands, b"gs");
        Ok(Trace {
            is_changed: false,
            is_touched,
        })
    }

    fn handle_image(
        &mut self,
        entry: &Object,
        stream: &Stream,
        scope: &mut Scope,
        state: &GState,
    ) -> Outcome<(Trace, Drawn)> {
        let inverse = inverted(&state.ctm, MIN_SCALE);
        let mut wipe = Wipe {
            own: self.covered_areas(state, inverse.as_ref())?,
            ..Wipe::default()
        };
        let is_hit = !wipe.own.is_empty();
        self.settle_stencil(&stream.dict, is_hit.into(), scope, state)?;
        let owned = image_objects(self.document, entry, &stream.dict)?;
        if is_hit {
            for number in &owned {
                let _: bool = self.ledger.tainted.insert(*number);
                let covers = &mut self.ledger.record(*number).covers;
                for shape in &wipe.own {
                    gather(covers, shape.clone());
                }
            }
        }
        let paint = if is_stencil(self.document, &stream.dict)? {
            state.fill
        } else {
            Paint::Plain
        };
        let seen = state.view.limited(self.image_sight(state, paint));
        let quad = mapped(&state.ctm, &corners(UNIT));
        let sight = seen.sight(&quad, 0.0_f64);
        let is_touched = is_hit || (self.is_marked_at(TOUCHED) && sight != Sight::Visible);
        if is_hit {
            self.mark(TOUCHED, Gone::Content);
        }
        if self.pass == Pass::Discard {
            self.note_images(&owned, &Drawn::Removed);
            return Ok((Trace::REMOVED, Drawn::Removed));
        }
        if let Some(matrix) = &inverse {
            for record in owned
                .iter()
                .filter_map(|number| self.ledger.records.get(number))
            {
                wipe.marked.extend(record.covers.iter().cloned());
            }
            wipe.view = seen.shapes(matrix);
        } else if !is_hit && owned.iter().any(|number| self.ledger.is_marked(*number)) {
            return Ok((Trace::REMOVED, Drawn::Removed));
        }
        let kept = Trace {
            is_changed: false,
            is_touched,
        };
        if !is_hit && (wipe.marked.is_empty() || wipe.is_shown()) {
            self.ledger.painted.extend(&owned);
            self.note_images(&owned, &Drawn::Kept);
            return Ok((kept, Drawn::Kept));
        }
        if !is_hit && (sight == Sight::Hidden || self.pass == Pass::Scan) {
            return Ok((Trace::REMOVED, Drawn::Removed));
        }
        self.redacted_image_ops = self.redacted_image_ops.saturating_add(u64::from(is_hit));
        let raw = self.document.stream_data(stream);
        let source = entry.as_reference().map(|reference| reference.number);
        let drawn = self.redact_image(source, &stream.dict, raw, &wipe)?;
        self.note_images(&owned, &drawn);
        if matches!(drawn, Drawn::Kept) {
            self.ledger.painted.extend(&owned);
            return Ok((kept, drawn));
        }
        Ok((Trace::REMOVED, drawn))
    }

    fn handle_inline_image(
        &mut self,
        dict: &Dict,
        raw_image: &[u8],
        scope: &mut Scope,
        state: &GState,
        out: &mut Vec<u8>,
    ) -> Outcome<Trace> {
        let wipe = Wipe {
            own: self.covered_areas(state, inverted(&state.ctm, MIN_SCALE).as_ref())?,
            ..Wipe::default()
        };
        let is_hit = !wipe.own.is_empty();
        let is_marked = self.is_marked_at(0);
        let sight = self.judge(
            state,
            self.image_sight(state, Paint::Plain),
            &mapped(&state.ctm, &corners(UNIT)),
            0.0_f64,
        );
        let hit = is_hit || (is_marked && Self::conceals(sight)?);
        if is_hit {
            self.mark(0, Gone::Content);
        }
        let mut normalized = expand_inline(dict);
        for (key, name) in [(&b"Type"[..], &b"XObject"[..]), (b"Subtype", b"Image")] {
            normalized.insert(key, Object::Name(name.to_vec()));
        }
        self.settle_stencil(&normalized, is_hit.into(), scope, state)?;
        let space = normalized
            .get(b"ColorSpace")
            .and_then(Object::as_name)
            .map(<[u8]>::to_vec);
        if !hit {
            if let Some(name) = space {
                scope.mark(COLOR_SPACE, &name);
            }
            write_inline_image(out, dict, raw_image);
            return Ok(Trace::NONE);
        }
        if let Some(name) = space
            && let Some(found) = scope.lookup(self.document, COLOR_SPACE, &name)?
        {
            normalized.insert(b"ColorSpace", found);
        }
        if !is_hit || self.pass == Pass::Discard || (is_marked && sight != Sight::Visible) {
            return Ok(Trace::REMOVED);
        }
        self.redacted_image_ops = self.redacted_image_ops.saturating_add(1);
        let decoded = decode_stream(
            &normalized,
            raw_image,
            self.limits.max_decoded_stream_bytes,
            None,
        );
        if let Drawn::Replaced(reference) = self.redact_image(None, &normalized, decoded, &wipe)? {
            let value = Object::Ref(reference);
            scope.invoke(self.document, X_OBJECT, "SKRedImg", value, b" Do\n", out)?;
        }
        Ok(Trace::REMOVED)
    }

    fn handle_shading(
        &mut self,
        operands: &[Operand<'_>],
        scope: &mut Scope,
        state: &GState,
        out: &mut Vec<u8>,
    ) -> Outcome<Trace> {
        scope.mark_operand(SHADING, operands);
        let entry = match operands.last().and_then(Operand::as_name) {
            Some(shading) => scope.lookup(self.document, SHADING, shading)?,
            None => None,
        };
        let mut is_touched = entry.is_some() && self.hits(state.clip)?;
        if is_touched {
            self.mark(TOUCHED, Gone::Content);
            let paint = self.shading_paint(entry.as_ref())?;
            self.settle_paint(paint, Coverage::Covered, scope)?;
            if matches!(paint, Paint::Opaque) {
                self.mark(0, Gone::Content);
                return Ok(Trace::REMOVED);
            }
        } else if self.is_marked {
            let seen = state
                .shown(Paint::Gradient, state.fill_alpha)
                .min(self.layer)
                .min(state.view.opening());
            is_touched = self.is_marked_at(TOUCHED) && seen != Sight::Visible;
            if self.is_marked_at(0) && Self::conceals(seen)? {
                return Ok(Trace::REMOVED);
            }
        }
        write_operator(out, operands, b"sh");
        Ok(Trace {
            is_changed: false,
            is_touched,
        })
    }

    fn handle_text_op(
        &mut self,
        op_call: &TextOp<'_, '_>,
        scope: &mut Scope,
        state: &mut GState,
        matrices: &mut TextMatrices,
        scratch: &mut Vec<u8>,
        out: &mut Vec<u8>,
    ) -> Outcome<Trace> {
        let operands = op_call.operands;
        if op_call.code == OP_TJ_ARRAY {
            let Some(Operand::Array(items)) = operands.last() else {
                return Ok(Trace::NONE);
            };
            let trace = self.handle_tj_array(items, scope, state, matrices, scratch, out)?;
            state.clip_to_text();
            return Ok(trace);
        }
        let mut spacing = None;
        let mut advance = LineAdvance::Same;
        if op_call.code != OP_TJ {
            advance = LineAdvance::Next;
            if op_call.code == OP_DQUOTE {
                spacing = operands
                    .len()
                    .checked_sub(3)
                    .and_then(|start| operands.get(start..start.saturating_add(2)))
                    .and_then(tail_numbers::<2, _>);
            }
            if let Some([word, character]) = spacing {
                state.word_space = word;
                state.char_space = character;
            }
            matrices.line_move(0.0, -state.leading);
        }
        let Some(bytes) = operands.last().and_then(|last| last.string(scratch)) else {
            emit_line_prefix(out, spacing, advance);
            return Ok(Trace::NONE);
        };
        let trace = self.emit_single_string(
            op_call, scope, state, matrices, bytes, spacing, advance, out,
        )?;
        state.clip_to_text();
        Ok(trace)
    }

    fn handle_tj_array(
        &mut self,
        items: &[Operand<'_>],
        scope: &mut Scope,
        state: &GState,
        matrices: &mut TextMatrices,
        scratch: &mut Vec<u8>,
        out: &mut Vec<u8>,
    ) -> Outcome<Trace> {
        let vertical = state
            .font
            .as_ref()
            .is_some_and(|entry| entry.font.is_vertical());
        let mut rebuilt: Vec<TjItem> = Vec::new();
        let mut modified = false;
        for item in items {
            if let Some(bytes) = item.string(scratch) {
                let action = self.evaluate_string(scope, state, matrices, bytes)?;
                modified |= push_action(&mut rebuilt, state, bytes, action);
            } else if let Some(amount) = item.as_number() {
                let shift = -amount / 1_000.0_f64 * state.size;
                if vertical {
                    matrices.shift(0.0, shift);
                } else {
                    matrices.shift(shift * state.scale, 0.0);
                }
                push_tj_number(&mut rebuilt, amount);
            }
        }
        if modified {
            self.redacted_text_ops = self.redacted_text_ops.saturating_add(1);
        }
        emit_tj_items(out, &rebuilt);
        Ok(if modified {
            Trace::REMOVED
        } else {
            Trace::NONE
        })
    }

    fn has_targets(&self) -> bool {
        !self.targets.is_empty()
    }

    fn hits(&self, bounds: [f64; 4]) -> Outcome<bool> {
        if self.targets.is_empty() || self.pass == Pass::Discard {
            return Ok(self.pass == Pass::Discard);
        }
        if bounds.iter().any(|value| !value.is_finite()) {
            return Err(Failure::invalid("content position is out of range"));
        }
        Ok(bounds[0] <= bounds[2]
            && bounds[1] <= bounds[3]
            && self
                .targets
                .iter()
                .any(|target| rect_intersects(bounds, *target)))
    }

    fn image_sight(&self, state: &GState, paint: Paint) -> Sight {
        let least = if least_scale(&state.ctm) >= SLIVER {
            Sight::Visible
        } else {
            Sight::Unclear
        };
        state
            .shown(paint, state.fill_alpha)
            .min(self.layer)
            .min(least)
    }

    fn is_blank(&self, span: Range<usize>) -> bool {
        self.place.here.is_some_and(|(number, offset)| {
            self.ledger
                .marks(number, offset, span)
                .iter()
                .all(|mark| matches!(mark.gone, Gone::Blank))
        })
    }

    fn is_inkless(&self, space: Option<&Object>) -> Outcome<bool> {
        let Some(entry) = space else {
            return Ok(false);
        };
        let resolved = self.document.follow_transient(entry)?;
        let Some([kind, names, ..]) = resolved.as_array() else {
            return Ok(false);
        };
        let colorants = self.document.follow_transient(names)?;
        let is_none = |name: &Object| name.as_name() == Some(b"None");
        Ok(match kind.as_name() {
            Some(b"Separation") => is_none(&colorants),
            Some(b"DeviceN") => colorants
                .as_array()
                .is_some_and(|list| list.iter().all(is_none)),
            _ => false,
        })
    }

    fn is_marked_at(&self, index: usize) -> bool {
        self.is_marked_within(index..index.saturating_add(1))
    }

    fn is_marked_within(&self, span: Range<usize>) -> bool {
        self.place
            .here
            .is_some_and(|(number, offset)| !self.ledger.marks(number, offset, span).is_empty())
    }

    fn is_watched(&self, number: Option<u32>, dict: &Dict) -> Outcome<bool> {
        if number.is_some_and(|own| self.ledger.watched.contains(&own))
            || self
                .ledger
                .fonts
                .iter()
                .any(|font| number.is_none() && font.number.is_none() && font.dict == *dict)
        {
            return Ok(true);
        }
        Ok(!self.ledger.watched.is_empty()
            && !font_parts(self.document, dict)?.is_disjoint(&self.ledger.watched))
    }

    fn judge(&self, state: &GState, limit: Sight, region: &[Point], reach: f64) -> Sight {
        limit.min(self.layer).min(state.view.sight(region, reach))
    }

    fn load_font(&mut self, object: &Object) -> Outcome<Option<Rc<FontEntry>>> {
        let number = object.as_reference().map(|reference| reference.number);
        let key = number.map(|own| {
            let detail = match self.pass {
                Pass::Discard => 0,
                Pass::Redact => 1,
                Pass::Scan => 2,
            };
            (own, detail)
        });
        if let Some(known) = key.and_then(|own| self.fonts.get(&own)) {
            return Ok(known.clone());
        }
        let loaded = self.read_font(object, number)?;
        if let Some(own) = key {
            drop(self.fonts.insert(own, loaded.clone()));
        }
        Ok(loaded)
    }

    fn load_type3(&self, dict: &Dict, font: &Font) -> Outcome<Type3> {
        let declared = match dict.get(b"FontBBox") {
            Some(value) => self.document.rect(value)?,
            None => None,
        }
        .filter(|[x0, y0, x1, y1]| x1 > x0 && y1 > y0);
        let procedures = match dict.get(b"CharProcs") {
            Some(value) => self.document.follow(value)?,
            None => Rc::new(Object::Null),
        };
        let mut glyphs = Vec::new();
        for code in 0..=255_u32 {
            let Some(procedure) = font
                .render_name(code)
                .and_then(|name| procedures.as_dict()?.get(name)?.as_reference())
            else {
                continue;
            };
            let object = self.document.follow_transient(&Object::Ref(procedure))?;
            let Some(stream) = object.as_stream() else {
                continue;
            };
            glyphs.push(Type3Glyph {
                bounds: glyph_box(&content_data(self.document, stream)?)?.or(declared),
                code,
                procedure,
            });
        }
        Ok(Type3 {
            glyphs,
            matrix: matrix_entry(self.document, dict, b"FontMatrix")?,
            resources: own_resources(self.document, dict)?,
        })
    }

    fn lookup_font(&mut self, scope: &mut Scope, name: &[u8]) -> Outcome<Option<Rc<FontEntry>>> {
        if let Some((_, cached)) = scope.fonts.iter().find(|(key, _)| key.as_slice() == name) {
            return Ok(cached.clone());
        }
        let loaded = match scope.lookup(self.document, FONT, name)? {
            Some(entry) => self.load_font(&entry)?,
            None => None,
        };
        scope.fonts.push((name.to_vec(), loaded.clone()));
        Ok(loaded)
    }

    fn mark(&mut self, index: usize, gone: Gone) {
        if self.pass == Pass::Scan {
            return;
        }
        for number in &self.place.before {
            self.ledger.mark(*number, (STRADDLED, 0), Gone::Content);
        }
        if let Some((number, offset)) = self.place.here {
            self.ledger.mark(number, (offset, index), gone);
        }
    }

    fn measure_glyphs(
        &mut self,
        entry: &FontEntry,
        state: &GState,
        matrices: &mut TextMatrices,
        glyphs: &[Glyph],
        lengths: &[usize],
        first: usize,
    ) -> Outcome<Vec<GlyphStep>> {
        let mapping = multiply(&matrices.tm, &state.ctm);
        let [a, b, c, d, _, _] = mapping;
        let vertical = entry.font.is_vertical();
        let line = rows(
            &[a, b, c, d, 0.0_f64, 0.0_f64],
            state.rise - entry.descent * state.size,
            state.rise + entry.ascent * state.size,
        );
        let mut pen_x = 0.0_f64;
        let mut pen_y = 0.0_f64;
        let mut steps: Vec<GlyphStep> = Vec::with_capacity(glyphs.len());
        let mut at = first;
        for (glyph, length) in glyphs.iter().zip(lengths) {
            self.check_line(entry, state, matrices, [pen_x, pen_y], glyph.code)?;
            let spacing = state.char_space
                + if glyph.is_word_space {
                    state.word_space
                } else {
                    0.0_f64
                };
            let (bounds, origin, step_x, step_y);
            if vertical {
                let metrics = entry.font.vertical_metrics(glyph.code);
                let span = metrics.advance * state.size;
                let em = state.size.abs() * state.scale;
                let x0 = pen_x - metrics.origin_x * em;
                let y1 = pen_y + state.rise;
                bounds = spans(
                    &mapping,
                    x0,
                    x0 + glyph.advance * em,
                    rows(&mapping, y1 - span, y1),
                );
                origin = [x0, y1 - metrics.origin_y * state.size];
                step_x = 0.0_f64;
                step_y = -span + spacing;
            } else {
                let width = glyph.advance * state.size * state.scale;
                bounds = spans(&mapping, pen_x, pen_x + width, line);
                origin = [pen_x, pen_y + state.rise];
                step_x = width + spacing * state.scale;
                step_y = 0.0_f64;
            }
            let placement = multiply(
                &[
                    state.size * state.scale,
                    0.0_f64,
                    0.0_f64,
                    state.size,
                    origin[0],
                    origin[1],
                ],
                &mapping,
            );
            let is_covered = self.glyph_is_hit(entry, state, glyph.code, bounds, &placement)?;
            let end = at.saturating_add(*length);
            let is_reused = !is_covered && self.is_marked_within(at..end);
            let is_shared = entry
                .type3
                .as_ref()
                .and_then(|type3| type3.procedure(glyph.code))
                .is_some_and(|procedure| self.ledger.is_marked(procedure.number));
            let is_hit = if is_covered {
                let is_space = entry.is_space(glyph.code);
                for index in at..end {
                    self.mark(index, if is_space { Gone::Blank } else { Gone::Content });
                }
                true
            } else if (is_reused && !(self.is_blank(at..end) && entry.is_space(glyph.code)))
                || is_shared
            {
                let is_known = matrices.drift.is_none() && !(is_reused && entry.type3.is_some());
                let most = if is_known {
                    Sight::Visible
                } else {
                    Sight::Unclear
                };
                Self::conceals(
                    self.glyph_sight(entry, state, glyph.code, bounds, &placement, most)?,
                )?
            } else {
                false
            };
            at = end;
            steps.push(GlyphStep {
                is_covered,
                is_hit,
                placement,
                step_x,
                step_y,
            });
            pen_x += step_x;
            pen_y += step_y;
        }
        Ok(steps)
    }

    fn nested(
        &mut self,
        stream: &Stream,
        reference: Option<ObjRef>,
        chain: &[Rc<Object>],
        origin: &GState,
        matrices: &TextMatrices,
    ) -> Outcome<Option<Rewritten>> {
        if reference.is_some_and(|form| self.active.contains(&form)) {
            return Ok(None);
        }
        if self.depth >= self.max_depth {
            return Err(Failure::limit("form XObjects nest too deeply to redact"));
        }
        let data = content_data(self.document, stream)?;
        let mut state = origin.clone();
        state.ctm = multiply(
            &matrix_entry(self.document, &stream.dict, b"Matrix")?,
            &state.ctm,
        );
        let bbox = match stream.dict.get(b"BBox") {
            Some(value) => self.document.rect(value)?,
            None => None,
        };
        if let Some([x0, y0, x1, y1]) = bbox {
            state.clip = intersection(state.clip, transformed_bounds(&state.ctm, x0, y0, x1, y1));
            let frame = [Step::Rect([x0, y0, x1 - x0, y1 - y0])];
            state.view = Rc::new(state.view.narrow(&state.ctm, &frame));
        }
        if stream.dict.get(b"Group").is_some() {
            state.veil = state.shown(Paint::Plain, state.fill_alpha);
            state.fill_alpha = 1.0_f64;
            state.stroke_alpha = 1.0_f64;
            state.is_blended = false;
            state.is_masked = false;
        }
        let sources: Vec<(usize, u32)> = reference.iter().map(|own| (0, own.number)).collect();
        if let Some(own) = reference {
            let drawn = if self.pass == Pass::Discard {
                Drawn::Removed
            } else {
                Drawn::Kept
            };
            self.ledger.note(own.number, &drawn);
        }
        let resources: Vec<Rc<Object>> = own_resources(self.document, &stream.dict)?
            .into_iter()
            .chain(chain.iter().cloned())
            .collect();
        self.active.extend(reference);
        self.depth = self.depth.saturating_add(1);
        let outer = (mem::take(&mut self.place), self.shown_bytes, self.is_marked);
        let outcome = self.rewrite_stream(
            &data,
            &sources,
            resources,
            &mut state,
            &mut matrices.clone(),
        );
        (self.place, self.shown_bytes, self.is_marked) = outer;
        self.depth = self.depth.saturating_sub(1);
        if reference.is_some() {
            let _: Option<ObjRef> = self.active.pop();
        }
        outcome.map(Some)
    }

    fn note_images(&mut self, owned: &[u32], drawn: &Drawn) {
        for number in owned {
            self.ledger.note(*number, drawn);
        }
    }

    fn open_frame(
        &mut self,
        name: &[u8],
        operands: &[Operand<'_>],
        scope: &mut Scope,
    ) -> Outcome<MarkedFrame> {
        let mut frame = MarkedFrame {
            at: self.place.clone(),
            outer_layer: Some(self.layer),
            ..MarkedFrame::default()
        };
        write_operator(&mut frame.prefix, operands, name);
        if let [.., tag, properties] = operands {
            frame.tag = tag.as_name().unwrap_or(b"Span").to_vec();
            frame.properties = properties.as_dict().cloned();
            let entry = match properties.as_name() {
                Some(key) => scope.lookup(self.document, PROPERTIES, key)?,
                None => None,
            };
            if frame.tag == b"OC" {
                self.enter_layer(entry.as_ref().unwrap_or(&Object::Null));
            }
            if let Some(found) = entry {
                frame.properties = self.document.follow(&found)?.as_dict().cloned();
                frame.named = Some((properties.as_name().unwrap_or_default().to_vec(), found));
            }
        }
        Ok(frame)
    }

    fn read_font(
        &mut self,
        object: &Object,
        number: Option<u32>,
    ) -> Outcome<Option<Rc<FontEntry>>> {
        let resolved = self.document.follow_transient(object)?;
        let Some(dict) = resolved.as_dict() else {
            return Ok(None);
        };
        let subtype = name_entry(self.document, dict, b"Subtype")?;
        let is_type3 = subtype == b"Type3";
        let is_watched = self.pass == Pass::Scan && self.is_watched(number, dict)?;
        if self.pass == Pass::Scan && !is_type3 && !is_watched {
            return Ok(None);
        }
        let is_drawn = self.pass != Pass::Scan;
        let is_known = subtype != b"Type0" || self.encoding_is_known(dict.get(b"Encoding"), 0)?;
        let load = if is_drawn {
            Font::load_for_render
        } else {
            Font::load
        };
        let loaded = if is_known {
            match load(&Transient(self.document), dict, self.limits) {
                Ok(font) => Some(font),
                Err(failure) if failure.code == FailureCode::LimitExceeded => return Err(failure),
                Err(_) => None,
            }
        } else {
            None
        };
        let Some(font) = loaded else {
            if is_watched {
                return Err(uninspectable(
                    "removed text shares a font that cannot be read",
                ));
            }
            if self.pass == Pass::Discard {
                let slot = self.ledger.track(self.document, number, dict)?;
                if let Some(tracked) = self.ledger.fonts.get_mut(slot) {
                    let _: bool = tracked.gone.insert(Code::UNREADABLE);
                }
            }
            return Ok(None);
        };
        let type3 = if is_type3 {
            Some(self.load_type3(dict, &font)?)
        } else {
            None
        };
        let (ascent, descent) = vertical_metrics(self.document, dict);
        let entry = FontEntry {
            ascent,
            descent,
            dict: dict.clone(),
            face: standard14_from_base_font(dict.get(b"BaseFont")),
            font,
            has_file: font_file(self.document, dict)?.is_some(),
            inks: RefCell::new(HashMap::new()),
            number,
            slot: Cell::new(None),
            type3,
        };
        if is_watched {
            let _: usize = self.ledger.font_slot(self.document, &entry)?;
        }
        Ok(Some(Rc::new(entry)))
    }

    fn redact_image(
        &mut self,
        source: Option<u32>,
        dict: &Dict,
        raw: Outcome<Vec<u8>>,
        wipe: &Wipe,
    ) -> Outcome<Drawn> {
        if wipe.own.iter().any(|own| area(&own.shape) >= FULL_COVERAGE) {
            return Ok(Drawn::Removed);
        }
        let mut color = dict.clone();
        let mut separate = None;
        for (key, role) in [
            (&b"Mask"[..], ImageRole::Stencil),
            (b"SMask", ImageRole::Alpha),
        ] {
            if let Some(value) = dict.get(key)
                && let Some(stream) = self.document.follow_transient(value)?.as_stream()
            {
                drop_key(&mut color, key);
                let owner = value.as_reference().map(|reference| reference.number);
                separate = Some((stream.clone(), role, owner));
            }
        }
        let gone = || {
            if wipe.own.is_empty() {
                Err(uninspectable("shared image cannot be rewritten"))
            } else {
                Ok(Drawn::Removed)
            }
        };
        let Some(mut plane) = self.redact_plane(&color, raw, wipe, ImageRole::Color)? else {
            return gone();
        };
        let mut is_wiped = plane.is_wiped;
        let mut is_whole = plane.is_wiped;
        if let Some((stream, role, owner)) = separate {
            let data = self.document.stream_data(&stream);
            let Some(mask) = self.redact_plane(&stream.dict, data, wipe, role)? else {
                return gone();
            };
            is_wiped |= mask.is_wiped;
            is_whole &= mask.is_wiped;
            plane.alpha = Some((mask.key, owner, mask.body));
        }
        if !wipe.own.is_empty() && !is_whole {
            return Err(uninspectable(
                "a redaction rectangle covers too little of an image sample",
            ));
        }
        if !is_wiped {
            return Ok(Drawn::Kept);
        }
        if let Some((key, owner, mask)) = plane.alpha {
            let reference = self.store(owner, mask)?;
            if let Some(target) = plane.body.object.as_dict_mut() {
                target.insert(key, Object::Ref(reference));
            }
        }
        self.store(source, plane.body).map(Drawn::Replaced)
    }

    fn redact_plane(
        &mut self,
        dict: &Dict,
        raw: Outcome<Vec<u8>>,
        wipe: &Wipe,
        role: ImageRole,
    ) -> Outcome<Option<Plane>> {
        let mut data = match raw {
            Ok(data) => data,
            Err(failure) if failure.code == FailureCode::LimitExceeded => return Err(failure),
            Err(_) => return Ok(None),
        };
        let [Some(width), Some(height)] =
            [&b"Width"[..], b"Height"].map(|key| integer_entry(self.document, dict, key))
        else {
            return Ok(None);
        };
        let pixels = widen(width).saturating_mul(widen(height));
        if pixels == 0 || pixels > MAX_IMAGE_PIXELS {
            return Ok(None);
        }
        let mut plane = Plane {
            alpha: None,
            body: dict_body(Object::Null),
            is_wiped: false,
            key: b"SMask",
        };
        let (filter, parms) = image_filter(&Transient(self.document), dict);
        let wiped = if filter.is_none() {
            let depth = if is_stencil(self.document, dict)? {
                plane.key = b"Mask";
                Some(1)
            } else {
                dict.get(b"ColorSpace")
                    .and_then(|space| ColorSpace::parse(&Transient(self.document), space, None))
                    .zip(integer_entry(self.document, dict, b"BitsPerComponent"))
                    .map(|(space, bits)| space.components().saturating_mul(widen(bits)))
            };
            let Some(bits) = depth.filter(|bits| (1..=1024).contains(bits)) else {
                return Ok(None);
            };
            let stride = widen(width).saturating_mul(bits).div_ceil(8);
            let size = stride.saturating_mul(widen(height));
            if data.len() < size {
                return Ok(None);
            }
            data.truncate(size);
            let wiped = self.wipe_rows(&mut data, [width, height], bits, wipe)?;
            let mut kept = dict.clone();
            drop_repeated_keys(&mut kept);
            kept.entries.retain(|(key, _)| {
                IMAGE_KEYS.contains(&key.as_slice()) || SAMPLE_KEYS.contains(&key.as_slice())
            });
            plane.body = flate_body(kept, &data);
            wiped
        } else {
            let Some(mut decoded) = decode_image_for_redaction(
                self.document,
                dict,
                &data,
                self.limits,
                (filter.as_deref(), parms.as_ref()),
            ) else {
                return Ok(None);
            };
            if decoded.channels == 4 {
                plane.alpha = self.split_alpha(&mut decoded, role, wipe)?;
            } else if role != ImageRole::Color && decoded.channels != 1 {
                return Ok(None);
            }
            let bits = decoded.channels.saturating_mul(8);
            let wiped = self.wipe_rows(&mut decoded.samples, [width, height], bits, wipe)?;
            let mut source = dict.clone();
            if role == ImageRole::Color {
                drop_key(&mut source, b"Matte");
            }
            plane.body = image_body(&source, &decoded);
            wiped
        };
        plane.is_wiped = wiped > 0;
        let is_gone =
            wipe.marked.is_empty() && usize_to_f64(wiped) >= FULL_COVERAGE * usize_to_f64(pixels);
        Ok((!is_gone).then_some(plane))
    }

    fn resolve_paint(&self, operands: &[Operand<'_>], scope: &mut Scope) -> Outcome<Paint> {
        let Some(name) = operands.last().and_then(Operand::as_name) else {
            return Ok(Paint::Plain);
        };
        scope.mark(PATTERN, name);
        let Some(entry) = scope.lookup(self.document, PATTERN, name)? else {
            return Ok(Paint::Plain);
        };
        let resolved = self.document.follow_transient(&entry)?;
        if resolved.as_stream().is_some()
            && let Some(reference) = entry.as_reference()
        {
            return Ok(Paint::Tiling(reference));
        }
        let shading = resolved.as_dict().and_then(|dict| dict.get(b"Shading"));
        self.shading_paint(shading)
    }

    fn rewrite_stream(
        &mut self,
        data: &[u8],
        sources: &[(usize, u32)],
        chain: Vec<Rc<Object>>,
        state: &mut GState,
        matrices: &mut TextMatrices,
    ) -> Outcome<Rewritten> {
        self.budget = self
            .budget
            .checked_sub(data.len())
            .ok_or_else(|| Failure::limit("content streams exceed limit"))?;
        let mut scope = Scope::new(chain);
        let max_stack = self.limits.max_nesting.saturating_mul(4);
        let mut stack: Vec<GState> = Vec::new();
        let mut operands: Vec<Operand<'_>> = Vec::new();
        let mut scratch: Vec<u8> = Vec::new();
        let mut root_out: Vec<u8> = Vec::with_capacity(data.len());
        let mut marked: Vec<MarkedFrame> = Vec::new();
        let mut path = PendingPath::default();
        let mut trace = Trace::NONE;
        let mut lexer = ContentLexer::new(data);
        let mut since = 0_usize;
        self.is_marked = sources
            .iter()
            .any(|(_, number)| self.ledger.is_marked(*number));
        while let Some(step) = lexer.operator(&mut operands, MAX_OPERANDS) {
            let name = step?;
            let code = op(name);
            let end = lexer.position();
            self.enter(data, sources, since..end);
            let frames = marked.len();
            let out = marked
                .last_mut()
                .map_or(&mut root_out, |frame| &mut frame.out);
            let is_paint = is_paint_operator(name);
            let effect = match code {
                OP_END_IMAGE => match lexer.take_inline_image() {
                    Some((dict, raw_image)) => {
                        self.handle_inline_image(&dict, raw_image, &mut scope, state, out)?
                    }
                    None => Trace::NONE,
                },
                OP_SAVE => {
                    if stack.len() >= max_stack {
                        return Err(Failure::limit("graphics states nest too deeply to redact"));
                    }
                    stack.push(state.clone());
                    out.extend_from_slice(b"q\n");
                    Trace::NONE
                }
                OP_RESTORE => {
                    if let Some(previous) = stack.pop() {
                        *state = previous;
                        out.extend_from_slice(b"Q\n");
                    }
                    Trace::NONE
                }
                OP_BDC | OP_BMC | OP_DP => {
                    if frames >= max_stack {
                        return Err(Failure::limit("marked content nests too deeply to redact"));
                    }
                    let mut begun = self.open_frame(name, &operands, &mut scope)?;
                    let is_rewritten = if code == OP_DP {
                        begun.had_redaction = self.has_targets() || self.is_marked_at(0);
                        self.write_properties(&begun, &mut scope, out)
                    } else {
                        marked.push(begun);
                        false
                    };
                    Trace {
                        is_changed: is_rewritten,
                        is_touched: false,
                    }
                }
                OP_EMC => self.end_frame(&mut marked, &mut scope, &mut root_out),
                OP_DO => self.handle_do(&operands, &mut scope, state, matrices, out)?,
                OP_GS => self.handle_graphics_state(&operands, &mut scope, state, out)?,
                OP_SHADE => self.handle_shading(&operands, &mut scope, state, out)?,
                OP_TJ | OP_TJ_ARRAY | OP_QUOTE | OP_DQUOTE => {
                    let op_call = TextOp {
                        code,
                        op_name: name,
                        operands: &operands,
                    };
                    self.handle_text_op(&op_call, &mut scope, state, matrices, &mut scratch, out)?
                }
                OP_MOVE | OP_LINE | OP_CURVE | OP_CURVE_FROM | OP_CURVE_TO | OP_CLOSE | OP_RECT => {
                    path.push(code, &operands, &state.ctm);
                    Trace::NONE
                }
                OP_CLIP | OP_CLIP_EVEN_ODD => {
                    path.clip = Some(name.to_vec());
                    Trace::NONE
                }
                _ if is_paint || name == b"n" => {
                    self.finish_path(name, &mem::take(&mut path), &mut scope, state, out)?
                }
                _ => {
                    self.update_state(name, &operands, &mut scope, state, matrices)?;
                    write_operator(out, &operands, name);
                    Trace::NONE
                }
            };
            if path.steps.is_empty() {
                self.check_straddled()?;
                since = end;
            }
            trace.is_changed |= effect.is_changed;
            trace.is_touched |= effect.is_touched;
            if let Some(frame) = marked.last_mut() {
                frame.had_redaction |= effect.is_touched;
                frame.is_filled |= is_paint;
            }
        }
        while !marked.is_empty() {
            let effect = self.end_frame(&mut marked, &mut scope, &mut root_out);
            trace.is_changed |= effect.is_changed;
            trace.is_touched |= effect.is_touched;
        }
        for _ in &stack {
            root_out.extend_from_slice(b"Q\n");
        }
        Ok(Rewritten {
            bytes: root_out,
            scope,
            trace,
        })
    }

    fn settle_form(
        &mut self,
        stream: &Stream,
        entry: &Object,
        rewritten: Rewritten,
        scope: &mut Scope,
    ) -> Outcome<Option<ObjRef>> {
        let number = entry.as_reference().map(|reference| reference.number);
        if self.pass == Pass::Discard {
            self.ledger.tainted.extend(number);
            return Ok(None);
        }
        if self.pass == Pass::Scan || !rewritten.trace.is_changed {
            self.ledger.painted.extend(number);
            scope.adopt(self.document, rewritten.scope)?;
            return Ok(None);
        }
        self.ledger.tainted.extend(number);
        let mut dict = stream.dict.clone();
        keep_only(&mut dict, &FORM_KEYS);
        dict.insert(
            b"Resources",
            Object::Dict(rewritten.scope.finish(self.document)?),
        );
        self.store(number, flate_body(dict, &rewritten.bytes))
            .map(Some)
    }

    fn settle_glyph(
        &mut self,
        type3: &Type3,
        code: u32,
        step: &GlyphStep,
        scope: &mut Scope,
        state: &GState,
    ) -> Outcome<()> {
        let Some(procedure) = type3.procedure(code) else {
            return Ok(());
        };
        let number = procedure.number;
        let (pass, drawn) = if step.is_hit {
            (Pass::Discard, Drawn::Removed)
        } else {
            (Pass::Scan, Drawn::Kept)
        };
        let is_settled = if step.is_hit {
            self.ledger.is_marked(number)
        } else if self.ledger.is_marked(number) {
            self.ledger.record(number).is_settled
        } else {
            self.ledger.painted.contains(&number)
        };
        if type3.resources.is_some() && is_settled {
            self.ledger.note(number, &drawn);
            return Ok(());
        }
        let chain: Vec<Rc<Object>> = type3
            .resources
            .iter()
            .chain(&scope.chain)
            .cloned()
            .collect();
        let inner = state.seen_through(multiply(&type3.matrix, &step.placement));
        if self.visit(procedure, pass, &chain, scope, &inner)? && !step.is_hit {
            let _: bool = Self::conceals(Sight::Unclear)?;
        }
        if !step.is_hit {
            self.ledger.record(number).is_settled = true;
        }
        Ok(())
    }

    fn settle_paint(&mut self, paint: Paint, coverage: Coverage, scope: &mut Scope) -> Outcome<()> {
        let reference = match paint {
            Paint::Gradient | Paint::Nothing | Paint::Plain => return Ok(()),
            Paint::Opaque if coverage == Coverage::Clear => return Ok(()),
            Paint::Opaque => None,
            Paint::Tiling(reference) => Some(reference),
        };
        let pass = match (coverage, self.pass) {
            (Coverage::Clear, _) => Pass::Scan,
            (Coverage::Covered, Pass::Discard) => Pass::Discard,
            (Coverage::Covered, Pass::Redact | Pass::Scan) => {
                return Err(uninspectable(
                    "a pattern or mesh paints inside a redaction rectangle",
                ));
            }
        };
        if let Some(own) = reference
            && scope
                .patterns
                .insert((own.number, coverage == Coverage::Clear))
        {
            let chain = scope.chain.clone();
            let mut inner = GState::initial();
            inner.veil = Sight::Unclear;
            if self.visit(own, pass, &chain, scope, &inner)? && pass == Pass::Scan {
                let _: bool = Self::conceals(Sight::Unclear)?;
            }
        }
        Ok(())
    }

    fn settle_stencil(
        &mut self,
        dict: &Dict,
        coverage: Coverage,
        scope: &mut Scope,
        state: &GState,
    ) -> Outcome<()> {
        if is_stencil(self.document, dict)? {
            self.settle_paint(state.fill, coverage, scope)?;
        }
        Ok(())
    }

    fn shading_paint(&self, entry: Option<&Object>) -> Outcome<Paint> {
        let Some(value) = entry else {
            return Ok(Paint::Opaque);
        };
        let shading = self.document.follow_transient(value)?;
        let kind = match shading.as_dict().and_then(|dict| dict.get(b"ShadingType")) {
            Some(number) => self.document.follow_transient(number)?.as_integer(),
            None => None,
        };
        Ok(if matches!(kind, Some(2 | 3)) {
            Paint::Gradient
        } else {
            Paint::Opaque
        })
    }

    fn split_alpha(
        &mut self,
        decoded: &mut DecodedImage,
        role: ImageRole,
        wipe: &Wipe,
    ) -> Outcome<Option<OwnedPlane>> {
        let channel = if role == ImageRole::Alpha { 0 } else { 3 };
        let mut single = DecodedImage {
            channels: 1,
            encode_as_jpeg: false,
            samples: take_channel(&decoded.samples, channel),
            ..*decoded
        };
        if role != ImageRole::Color {
            *decoded = single;
            return Ok(None);
        }
        decoded.channels = 3;
        decoded.samples = decoded
            .samples
            .as_chunks::<4>()
            .0
            .iter()
            .flat_map(|&[red, green, blue, _]| [red, green, blue])
            .collect();
        if single.samples.iter().all(|value| *value == u8::MAX) {
            return Ok(None);
        }
        let size = [single.width, single.height];
        let _: usize = self.wipe_rows(&mut single.samples, size, 8, wipe)?;
        Ok(Some((
            b"SMask",
            None,
            image_body(&Dict::default(), &single),
        )))
    }

    fn store(&mut self, source: Option<u32>, body: Body) -> Outcome<ObjRef> {
        let known = source.and_then(|own| self.ledger.records.get(&own));
        let same = known.and_then(|record| {
            record
                .copies
                .iter()
                .rev()
                .take(MAX_COPIES)
                .find(|number| self.changes.get(**number) == Some(&body))
        });
        if let Some(number) = same {
            return Ok(ObjRef {
                number: *number,
                generation: 0,
            });
        }
        let reference = self.allocator.reserve()?;
        self.changes.insert(reference.number, body);
        if let Some(own) = source {
            self.ledger.record(own).copies.push(reference.number);
        }
        Ok(reference)
    }

    fn track_codes(
        &mut self,
        entry: &FontEntry,
        bytes: &[u8],
        lengths: &[usize],
        glyphs: &[Glyph],
        steps: &[GlyphStep],
    ) -> Outcome<()> {
        let slot = self.ledger.font_slot(self.document, entry)?;
        let Some(font) = self.ledger.fonts.get_mut(slot) else {
            return Ok(());
        };
        let mut rest = bytes;
        for ((length, glyph), step) in lengths.iter().zip(glyphs).zip(steps) {
            let (own, after) = rest.split_at(rest.len().min(*length));
            rest = after;
            let code = Code {
                bits: own
                    .iter()
                    .fold(0_u32, |value, byte| (value << 8_u32) | u32::from(*byte)),
                length: *length,
                glyph: glyph.code,
            };
            if step.is_hit {
                let _: bool = font.gone.insert(code);
            } else if self.pass == Pass::Scan {
                let _: bool = font.shown.insert(code);
            }
        }
        Ok(())
    }

    fn unreadable_string(
        &mut self,
        scope: &mut Scope,
        state: &GState,
        matrices: &mut TextMatrices,
        span: Range<usize>,
    ) -> Outcome<StringAction> {
        let gone = StringAction::StripAll {
            step_x: 0.0_f64,
            step_y: 0.0_f64,
        };
        if self.pass == Pass::Discard {
            self.mark(span.start, Gone::Content);
            return Ok(gone);
        }
        let is_followed = state
            .font
            .as_ref()
            .is_some_and(|entry| entry.slot.get().is_some());
        if self.has_targets() || is_followed {
            return Err(uninspectable("text uses a font that cannot be measured"));
        }
        if self.is_marked_within(span) {
            let sight = if state.render > 3 {
                Sight::Unclear
            } else {
                state.sight([true, true]).min(self.layer)
            };
            let _: bool = Self::conceals(sight.min(Sight::Unclear))?;
            return Ok(gone);
        }
        self.settle_paint(state.fill, Coverage::Clear, scope)?;
        matrices.drift = matrices.drift.or(Some(matrices.tm));
        Ok(StringAction::Keep)
    }

    fn update_color(
        &self,
        name: &[u8],
        operands: &[Operand<'_>],
        scope: &mut Scope,
        state: &mut GState,
    ) -> Outcome<()> {
        let is_stroke = name.first().is_some_and(u8::is_ascii_uppercase);
        let earlier = if is_stroke { state.stroke } else { state.fill };
        let paint = match name {
            b"cs" | b"CS" => {
                scope.mark_operand(COLOR_SPACE, operands);
                let space = match operands.last().and_then(Operand::as_name) {
                    Some(own) => scope.lookup(self.document, COLOR_SPACE, own)?,
                    None => None,
                };
                if self.is_inkless(space.as_ref())? {
                    Paint::Nothing
                } else {
                    Paint::Plain
                }
            }
            b"sc" | b"SC" | b"scn" | b"SCN" => {
                let found = self.resolve_paint(operands, scope)?;
                if matches!((earlier, found), (Paint::Nothing, Paint::Plain)) {
                    earlier
                } else {
                    found
                }
            }
            _ => Paint::Plain,
        };
        if is_stroke {
            state.stroke = paint;
        } else {
            state.fill = paint;
        }
        Ok(())
    }

    fn update_state(
        &mut self,
        name: &[u8],
        operands: &[Operand<'_>],
        scope: &mut Scope,
        state: &mut GState,
        matrices: &mut TextMatrices,
    ) -> Outcome<()> {
        let number = tail_numbers::<1, _>(operands).map(|[value]| value);
        let is_complete = match op(name) {
            OP_CM | OP_TM => tail_numbers::<6, _>(operands).is_some(),
            OP_TD | OP_TD_LEADING => tail_numbers::<2, _>(operands).is_some(),
            _ => true,
        };
        if !is_complete && self.pass == Pass::Redact {
            return Err(Failure::invalid("PDF content has a malformed matrix"));
        }
        match (op(name), number) {
            (OP_CM, _) => {
                if let Some(matrix) = tail_numbers::<6, _>(operands) {
                    state.ctm = multiply(&matrix, &state.ctm);
                }
            }
            (OP_BT, _) => *matrices = TextMatrices::START,
            (OP_TC, Some(value)) => state.char_space = value,
            (OP_TW, Some(value)) => state.word_space = value,
            (OP_TZ, Some(value)) => state.scale = value / 100.0_f64,
            (OP_TL, Some(value)) => state.leading = value,
            (OP_TS, Some(value)) => state.rise = value,
            (OP_TR, Some(value)) => state.render = f64_to_i64(value),
            (OP_LINE_WIDTH, Some(value)) => state.line_width = value,
            (OP_DASH, _) => {
                state.is_dashed =
                    !matches!(operands.first(), Some(Operand::Array(items)) if items.is_empty());
            }
            (OP_TF, _) => {
                state.font = None;
                if let [.., Operand::Name(font), size] = operands
                    && let Some(value) = size.as_number()
                {
                    scope.mark(FONT, font);
                    state.size = value;
                    state.font = self.lookup_font(scope, font)?;
                }
            }
            (OP_TD | OP_TD_LEADING, _) => {
                if let Some([tx, ty]) = tail_numbers::<2, _>(operands) {
                    if op(name) == OP_TD_LEADING {
                        state.leading = -ty;
                    }
                    matrices.line_move(tx, ty);
                }
            }
            (OP_TM, _) => {
                if let Some(matrix) = tail_numbers::<6, _>(operands) {
                    matrices.place(matrix);
                }
            }
            (OP_TSTAR, _) => matrices.line_move(0.0, -state.leading),
            (OP_FILL_SPACE | OP_STROKE_SPACE, _) => {
                self.update_color(name, operands, scope, state)?;
            }
            _ => {
                if matches!(
                    name,
                    b"g" | b"rg" | b"k" | b"sc" | b"scn" | b"G" | b"RG" | b"K" | b"SC" | b"SCN"
                ) {
                    self.update_color(name, operands, scope, state)?;
                }
            }
        }
        Ok(())
    }

    fn visit(
        &mut self,
        reference: ObjRef,
        pass: Pass,
        chain: &[Rc<Object>],
        scope: &mut Scope,
        state: &GState,
    ) -> Outcome<bool> {
        let is_kept = pass == Pass::Scan;
        let ledger = if is_kept {
            &mut self.ledger.painted
        } else {
            &mut self.ledger.tainted
        };
        let _: bool = ledger.insert(reference.number);
        let object = self.document.follow_transient(&Object::Ref(reference))?;
        let Some(stream) = object.as_stream() else {
            return Ok(false);
        };
        let targets: Rc<[[f64; 4]]> = if is_kept {
            Rc::from([])
        } else {
            Rc::from([EVERYWHERE])
        };
        let outer_targets = mem::replace(&mut self.targets, targets);
        let outer_pass = mem::replace(&mut self.pass, pass);
        let counts = (self.redacted_image_ops, self.redacted_text_ops);
        let outcome = self.nested(stream, Some(reference), chain, state, &TextMatrices::START);
        self.targets = outer_targets;
        self.pass = outer_pass;
        (self.redacted_image_ops, self.redacted_text_ops) = counts;
        let Some(rewritten) = outcome? else {
            return Ok(false);
        };
        if is_kept {
            scope.adopt(self.document, rewritten.scope)?;
        }
        Ok(rewritten.trace.is_changed)
    }

    fn wipe_rows(
        &mut self,
        data: &mut [u8],
        [width, height]: [u32; 2],
        bits: usize,
        wipe: &Wipe,
    ) -> Outcome<usize> {
        let size = [f64::from(width), f64::from(height)];
        let [outer, inner] = wipe.view.clone().map(|shape| Area {
            shape,
            slack: size.map(|count| PIXEL_EDGE / count),
        });
        let mut layers: Vec<Layer<'_>> = Vec::new();
        for area in &wipe.own {
            layers.push(Layer::new(area, size, [0, 1]));
        }
        for area in &wipe.marked {
            layers.push(Layer::new(area, size, [0, 3]));
        }
        if !wipe.marked.is_empty() {
            layers.push(Layer::new(&outer, size, [3, 2]));
            layers.push(Layer::new(&inner, size, [2, 0]));
        }
        self.charge(&layers, [width, height])?;
        let mut edges: Vec<usize> = layers
            .iter()
            .flat_map(|layer| [layer.rows.start, layer.rows.end])
            .collect();
        edges.sort_unstable();
        edges.dedup();
        let span = widen(width);
        let stride = span.saturating_mul(bits).div_ceil(8).saturating_mul(8);
        let mut cells = vec![0_u8; span];
        let mut wiped = 0_usize;
        for (&low, &high) in edges.iter().zip(edges.iter().skip(1)) {
            let active: Vec<&Layer<'_>> = layers
                .iter()
                .filter(|layer| layer.rows.contains(&low))
                .collect();
            if active.iter().all(|layer| layer.change[0] != 0) {
                continue;
            }
            let is_steady = active.iter().all(|layer| layer.is_upright);
            let mut runs = Vec::new();
            for level in low..high {
                if level == low || !is_steady {
                    runs = Self::wiped_runs(&active, level, &mut cells)?;
                }
                let row = widen(height).saturating_sub(level).saturating_sub(1);
                let base = row.saturating_mul(stride);
                for run in &runs {
                    let [start, end] = [run.start, run.end]
                        .map(|column| base.saturating_add(column.saturating_mul(bits)));
                    clear_bits(data, start, end);
                    wiped = wiped.saturating_add(run.len());
                }
            }
        }
        Ok(wiped)
    }

    fn wiped_runs(
        active: &[&Layer<'_>],
        level: usize,
        cells: &mut [u8],
    ) -> Outcome<Vec<Range<usize>>> {
        cells.fill(0);
        for layer in active {
            let [from, value] = layer.change;
            for cell in cells.get_mut(layer.span(level)).unwrap_or_default() {
                if *cell == from {
                    *cell = value;
                }
            }
        }
        let mut runs = Vec::new();
        let mut column = 0_usize;
        for run in cells.chunk_by(|first, second| (*first == 0) == (*second == 0)) {
            if run.contains(&2) {
                let _: bool = Self::conceals(Sight::Unclear)?;
            }
            let end = column.saturating_add(run.len());
            if run.first().is_some_and(|cell| *cell != 0) {
                runs.push(column..end);
            }
            column = end;
        }
        Ok(runs)
    }

    fn write_properties(
        &mut self,
        frame: &MarkedFrame,
        scope: &mut Scope,
        out: &mut Vec<u8>,
    ) -> bool {
        if frame.had_redaction
            && let Some(properties) = &frame.properties
            && !is_optional_content(properties)
        {
            let mut kept = properties.clone();
            keep_only(&mut kept, &PROPERTY_KEYS);
            kept.entries.retain(|(_, value)| !value.is_ref());
            if kept != *properties {
                if !frame.is_filled {
                    self.mark(0, Gone::Content);
                }
                if let Some((_, entry)) = &frame.named {
                    match entry.as_reference() {
                        Some(reference) => {
                            let _: bool = self.ledger.tainted.insert(reference.number);
                        }
                        None => self.ledger.properties.push(properties.clone()),
                    }
                }
                push_name(out, &frame.tag);
                out.push(b' ');
                serialize(out, &Object::Dict(kept), &Object::Ref);
                out.extend_from_slice(if frame.prefix.ends_with(b"DP\n") {
                    b" DP\n"
                } else {
                    b" BDC\n"
                });
                return true;
            }
        }
        if let Some((name, entry)) = &frame.named {
            scope.mark(PROPERTIES, name);
            self.ledger
                .painted
                .extend(entry.as_reference().map(|reference| reference.number));
        }
        out.extend_from_slice(&frame.prefix);
        false
    }
}

struct GlyphStep {
    is_covered: bool,
    is_hit: bool,
    placement: Matrix,
    step_x: f64,
    step_y: f64,
}

enum TjItem {
    Bytes(Vec<u8>),
    Number(f64),
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum FormContents {
    Include,
    Skip,
}

#[must_use = "the redacted PDF report is the result of the operation"]
pub fn redact(
    bytes: &[u8],
    request: &RedactionRequest,
    limits: &Limits,
) -> Outcome<RedactionReport> {
    validate_color(request.fill_color)?;
    let document = Document::open(bytes, limits)?;
    if document.is_encrypted() {
        return Err(Failure::new(
            FailureCode::EncryptedPdf,
            "encrypted PDFs cannot be redacted without a password",
        ));
    }
    if !request.invalidate_signatures && contains_signature(bytes)? {
        return Err(Failure::new(
            FailureCode::SignedPdf,
            "PDF contains signatures; pass invalidate_signatures to redact it",
        ));
    }
    let pages = document.pages()?;
    let grouped = group_targets(&request.targets, pages.len())?;
    let label = request
        .label
        .as_deref()
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .map(encode_winansi);
    let redacted_pages = grouped.iter().filter(|targets| !targets.is_empty()).count();
    let layers = OptionalContent::load(&document);
    let begin = |ledger: Ledger| PageContext {
        affected: HashSet::new(),
        allocator: Allocator::new(&document),
        changes: Changes::default(),
        clean: HashSet::new(),
        document: &document,
        fields: HashSet::new(),
        fonts: HashMap::new(),
        image_ops: 0,
        label_font: None,
        layers: &layers,
        ledger,
        limits,
        on_pages: HashSet::new(),
        redacted: Vec::new(),
        strip_metadata: request.strip_metadata,
        structure: HashSet::new(),
        text_ops: 0,
    };
    let mut context = begin(Ledger::default());
    if redacted_pages > 0 {
        context.redact_targets(&pages, &grouped, request, label.as_deref())?;
        if context.ledger.repeats_marked_content() {
            document.restart_budget();
            context = begin(mem::take(&mut context.ledger).restart());
            context.redact_targets(&pages, &grouped, request, label.as_deref())?;
        }
        context.settle_elsewhere(&pages, &grouped, request)?;
        context.scan(&pages)?;
        context.redact_structure_tree()?;
        context.settle_fonts()?;
    }
    if redacted_pages > 0 || request.strip_metadata {
        context.sweep()?;
    }
    let output = rewrite(&document, &context.changes, Packing::Classic)?;
    Ok(RedactionReport {
        bytes: output,
        redacted_image_ops: context.image_ops,
        redacted_pages: u64::try_from(redacted_pages).unwrap_or(u64::MAX),
        redacted_text_ops: context.text_ops,
    })
}

fn advance_to_tj_number(state: &GState, step_x: f64, step_y: f64) -> Option<f64> {
    let vertical = state
        .font
        .as_ref()
        .is_some_and(|entry| entry.font.is_vertical());
    let denom = if vertical {
        state.size
    } else {
        state.size * state.scale
    };
    if !denom.is_finite() || denom.abs() <= MIN_SCALE {
        return None;
    }
    let distance = if vertical { step_y } else { step_x };
    let adjustment = -distance * 1_000.0_f64 / denom;
    (adjustment.is_finite() && adjustment.abs() > 1e-6_f64).then_some(adjustment)
}

fn append_part(
    document: &Document<'_>,
    part: &Object,
    limits: &Limits,
    content: &mut Vec<u8>,
) -> Outcome<()> {
    let resolved = document.follow_transient(part)?;
    if let Some(stream) = resolved.as_stream() {
        content.extend_from_slice(&content_data(document, stream)?);
        content.push(b'\n');
        if content.len() > limits.max_decoded_stream_bytes {
            return Err(Failure::limit("content streams exceed limit"));
        }
    }
    Ok(())
}

fn append_redaction_boxes(
    out: &mut Vec<u8>,
    boxes: &[[f64; 4]],
    page: &Page,
    fill_color: [f64; 3],
    label: Option<&[u8]>,
    font_name: Option<&[u8]>,
) {
    if boxes.is_empty() {
        return;
    }
    let [red, green, blue] = fill_color;
    let luminance = 0.299_f64 * red + 0.587_f64 * green + 0.114_f64 * blue;
    let text_gray = if luminance < 0.5_f64 {
        1.0_f64
    } else {
        0.0_f64
    };
    let rotate = page.info.rotate.rem_euclid(360_i32);
    for &[x0, y0, x1, y1] in boxes {
        let width = x1 - x0;
        let height = y1 - y0;
        if !(width > 0.0_f64 && height > 0.0_f64) {
            continue;
        }
        out.extend_from_slice(b"q\n");
        write_real(out, red);
        out.push(b' ');
        write_real(out, green);
        out.push(b' ');
        write_real(out, blue);
        out.extend_from_slice(b" rg\n");
        write_real(out, x0);
        out.push(b' ');
        write_real(out, y0);
        out.push(b' ');
        write_real(out, width);
        out.push(b' ');
        write_real(out, height);
        out.extend_from_slice(b" re f\n");
        if let (Some(winansi), Some(font)) = (label, font_name)
            && !winansi.is_empty()
        {
            let (local_w, local_h, matrix) = visual_frame([x0, y0, x1, y1], rotate);
            let char_count = f64::from(u32::try_from(winansi.len()).unwrap_or(1).max(1));
            let width_factor = char_count * 0.56_f64;
            let font_size = (local_h * 0.65_f64)
                .min((local_w * 0.85_f64) / width_factor)
                .clamp(4.0_f64, 18.0_f64);
            let text_width = width_factor * font_size;
            let tx = ((local_w - text_width) * 0.5_f64).max(1.0_f64);
            let ty = ((local_h - font_size * 0.72_f64) * 0.5_f64).max(1.0_f64);
            write_real(out, text_gray);
            out.push(b' ');
            write_real(out, text_gray);
            out.push(b' ');
            write_real(out, text_gray);
            out.extend_from_slice(b" rg\n");
            for value in matrix {
                write_real(out, value);
                out.push(b' ');
            }
            out.extend_from_slice(b"cm\n0 0 ");
            write_real(out, local_w);
            out.push(b' ');
            write_real(out, local_h);
            out.extend_from_slice(b" re W n\nBT ");
            push_name(out, font);
            out.push(b' ');
            write_real(out, font_size);
            out.extend_from_slice(b" Tf 1 0 0 1 ");
            write_real(out, tx);
            out.push(b' ');
            write_real(out, ty);
            out.extend_from_slice(b" Tm ");
            write_literal_string(out, winansi);
            out.extend_from_slice(b" Tj ET\n");
        }
        out.extend_from_slice(b"Q\n");
    }
}

fn category(document: &Document<'_>, source: &Object, tag: u8) -> Outcome<Option<Rc<Object>>> {
    CATEGORIES
        .get(usize::from(tag))
        .and_then(|key| source.as_dict()?.get(key))
        .map(|entries| document.follow(entries))
        .transpose()
}

fn clamp_rect(rect: [f64; 4], bounds: [f64; 4]) -> Option<[f64; 4]> {
    let x0 = rect[0].max(bounds[0]);
    let y0 = rect[1].max(bounds[1]);
    let x1 = rect[2].min(bounds[2]);
    let y1 = rect[3].min(bounds[3]);
    (x1 > x0 && y1 > y0).then_some([x0, y0, x1, y1])
}

fn clear_bits(data: &mut [u8], start: usize, end: usize) {
    let (first, last) = (start >> 3_u32, end >> 3_u32);
    let head = 0xFF_u8
        .checked_shr(u32::try_from(start & 7).unwrap_or(0))
        .unwrap_or(0);
    let tail = 0xFF_u8
        .checked_shr(u32::try_from(end & 7).unwrap_or(0))
        .unwrap_or(0);
    if first == last {
        if let Some(byte) = data.get_mut(first) {
            *byte &= !head | tail;
        }
        return;
    }
    if let Some(byte) = data.get_mut(first) {
        *byte &= !head;
    }
    let limit = data.len();
    if let Some(bytes) = data.get_mut(first.saturating_add(1)..last.min(limit)) {
        bytes.fill(0);
    }
    if let Some(byte) = data.get_mut(last) {
        *byte &= tail;
    }
}

fn classify_string_hits(
    bytes: &[u8],
    lengths: &[usize],
    steps: &[GlyphStep],
    pen_x: f64,
    pen_y: f64,
) -> StringAction {
    if !steps.iter().any(|step| step.is_hit) {
        return StringAction::Keep;
    }
    let mut segments: Vec<TextSegment> = Vec::new();
    let mut rest = bytes;
    for (step, length) in steps.iter().zip(lengths) {
        let (code, after) = rest.split_at(rest.len().min(*length));
        rest = after;
        let kept = if step.is_hit { &[][..] } else { code };
        if let Some(last) = segments.last_mut()
            && last.kept != step.is_hit
        {
            last.bytes.extend_from_slice(kept);
            last.step_x += step.step_x;
            last.step_y += step.step_y;
        } else {
            segments.push(TextSegment {
                bytes: kept.to_vec(),
                kept: !step.is_hit,
                step_x: step.step_x,
                step_y: step.step_y,
            });
        }
    }
    if segments.iter().any(|segment| segment.kept) {
        StringAction::Replace(segments)
    } else {
        StringAction::StripAll {
            step_x: pen_x,
            step_y: pen_y,
        }
    }
}

fn content_data(document: &Document<'_>, stream: &Stream) -> Outcome<Vec<u8>> {
    if image_filter(&Transient(document), &stream.dict).0.is_some() {
        return Err(uninspectable("content stream uses an image filter"));
    }
    document.stream_data(stream)
}

fn contents_of(dict: &Dict) -> Vec<Object> {
    ANNOTATION_CONTENT_KEYS
        .iter()
        .filter_map(|key| dict.get(key).cloned())
        .collect()
}

const fn dict_body(object: Object) -> Body {
    Body {
        data: None,
        generation: 0,
        object,
    }
}

fn drop_repeated_keys(dict: &mut Dict) {
    let mut seen: HashSet<Vec<u8>> = HashSet::with_capacity(dict.entries.len());
    dict.entries.retain(|(key, _)| seen.insert(key.clone()));
}

pub(crate) fn drop_key(dict: &mut Dict, name: &[u8]) {
    dict.entries.retain(|(key, _)| key.as_slice() != name);
}

fn emit_line_prefix(out: &mut Vec<u8>, spacing: Option<[f64; 2]>, advance: LineAdvance) {
    if let Some([word, character]) = spacing {
        write_real(out, word);
        out.extend_from_slice(b" Tw ");
        write_real(out, character);
        out.extend_from_slice(b" Tc\n");
    }
    if matches!(advance, LineAdvance::Next) {
        out.extend_from_slice(b"T*\n");
    }
}

fn emit_tj_items(out: &mut Vec<u8>, items: &[TjItem]) {
    if items.is_empty() {
        return;
    }
    out.push(b'[');
    for (index, item) in items.iter().enumerate() {
        if index > 0 {
            out.push(b' ');
        }
        match item {
            TjItem::Bytes(bytes) => write_literal_string(out, bytes),
            TjItem::Number(value) => write_real(out, *value),
        }
    }
    out.extend_from_slice(b"] TJ\n");
}

fn encode_winansi(text: &str) -> Vec<u8> {
    text.chars()
        .map(|ch| encode_win_ansi_char(ch).unwrap_or(b'?'))
        .collect()
}

fn entry_mut<'dict>(dict: &'dict mut Dict, name: &[u8]) -> Option<&'dict mut Object> {
    dict.entries
        .iter_mut()
        .find_map(|(key, value)| (key.as_slice() == name).then_some(value))
}

fn flate_body(mut dict: Dict, bytes: &[u8]) -> Body {
    dict.insert(b"Filter", Object::Name(b"FlateDecode".to_vec()));
    stream_body(dict, zlib_compress(bytes))
}

fn gather(shapes: &mut Vec<Area>, shape: Area) {
    if shapes.contains(&shape) {
        return;
    }
    shapes.push(shape);
    if shapes.len() > MAX_AREAS {
        let slack = shapes
            .iter()
            .fold([f64::INFINITY; 2], |[across, along], area| {
                [across.min(area.slack[0]), along.min(area.slack[1])]
            });
        let points: Vec<Point> = shapes.drain(..).flat_map(|area| area.shape).collect();
        shapes.push(Area {
            shape: corners(hull(&points)),
            slack,
        });
    }
}

fn glyph_box(data: &[u8]) -> Outcome<Option<[f64; 4]>> {
    let mut lexer = ContentLexer::new(data);
    let mut operands = Vec::new();
    while let Some(step) = lexer.operator(&mut operands, MAX_OPERANDS) {
        match op(step?) {
            OP_GLYPH_BOX => {
                return Ok(tail_numbers::<4, _>(&operands)
                    .map(normalize_rect)
                    .filter(|[x0, y0, x1, y1]| x1 > x0 && y1 > y0));
            }
            OP_GLYPH_WIDTH => return Ok(None),
            _ => {}
        }
    }
    Ok(None)
}

fn glyph_ink(entry: &FontEntry, code: u32) -> Outcome<Ink> {
    let Some(type3) = &entry.type3 else {
        return Ok(entry.ink(code));
    };
    let Some(drawn) = type3.glyphs.iter().find(|drawn| drawn.code == code) else {
        return Ok(Ink::Blank);
    };
    let [x0, y0, x1, y1] = drawn
        .bounds
        .ok_or_else(|| uninspectable("Type 3 glyph does not declare its bounds"))?;
    Ok(Ink::Box(transformed_bounds(&type3.matrix, x0, y0, x1, y1)))
}

fn group_targets(targets: &[PageRedaction], page_count: usize) -> Outcome<Vec<Vec<[f64; 4]>>> {
    let mut grouped = vec![Vec::new(); page_count];
    let mut seen: HashSet<Vec<u8>> = HashSet::new();
    for target in targets {
        let slot = grouped
            .get_mut(widen(target.page_index))
            .ok_or_else(Failure::page_out_of_range)?;
        for &rect in &target.rects {
            if rect.iter().any(|value| !value.is_finite()) {
                return Err(Failure::request(
                    "redaction rectangle contains non-finite coordinates",
                ));
            }
            let normalized = normalize_rect(rect);
            if normalized[2] <= normalized[0] || normalized[3] <= normalized[1] {
                return Err(Failure::request(
                    "redaction rectangle must have positive area",
                ));
            }
            let mut key = target.page_index.to_be_bytes().to_vec();
            key.extend(normalized.iter().flat_map(|side| side.to_be_bytes()));
            if seen.insert(key) {
                slot.push(normalized);
            }
        }
    }
    Ok(grouped)
}

const fn grow([x0, y0, x1, y1]: [f64; 4], reach: f64) -> [f64; 4] {
    [x0 - reach, y0 - reach, x1 + reach, y1 + reach]
}

fn helvetica_font_dict() -> Dict {
    let mut dict = Dict::default();
    dict.insert(b"Type", Object::Name(b"Font".to_vec()));
    dict.insert(b"Subtype", Object::Name(b"Type1".to_vec()));
    dict.insert(b"BaseFont", Object::Name(b"Helvetica".to_vec()));
    dict.insert(b"Encoding", Object::Name(b"WinAnsiEncoding".to_vec()));
    dict
}

fn image_body(source: &Dict, image: &DecodedImage) -> Body {
    let jpeg = image
        .encode_as_jpeg
        .then(|| {
            encode_jpeg(
                &image.samples,
                image.channels,
                [image.width, image.height],
                92,
            )
            .ok()
        })
        .flatten();
    let (filter, encoded) = jpeg.map_or_else(
        || (&b"FlateDecode"[..], zlib_compress(&image.samples)),
        |bytes| (&b"DCTDecode"[..], bytes),
    );
    let space: &[u8] = if image.channels == 1 {
        b"DeviceGray"
    } else {
        b"DeviceRGB"
    };
    let mut dict = Dict::default();
    for (key, name) in [
        (&b"Type"[..], &b"XObject"[..]),
        (b"Subtype", b"Image"),
        (b"ColorSpace", space),
        (b"Filter", filter),
    ] {
        dict.insert(key, Object::Name(name.to_vec()));
    }
    dict.insert(b"Width", Object::Integer(i64::from(image.width)));
    dict.insert(b"Height", Object::Integer(i64::from(image.height)));
    dict.insert(b"BitsPerComponent", Object::Integer(8));
    for key in IMAGE_KEYS {
        if let Some(value) = source.get(key) {
            dict.insert(key, value.clone());
        }
    }
    stream_body(dict, encoded)
}

fn image_objects(document: &Document<'_>, entry: &Object, dict: &Dict) -> Outcome<Vec<u32>> {
    let mut found = Vec::new();
    collect_refs(entry, &mut found);
    for key in ALTERNATE_IMAGE_KEYS {
        if let Some(value) = dict.get(key) {
            collect_refs(value, &mut found);
            collect_refs(&*document.follow_transient(value)?, &mut found);
        }
    }
    let mut numbers = Vec::new();
    for reference in found {
        let object = document.follow_transient(&Object::Ref(reference))?;
        if object
            .as_stream()
            .is_some_and(|stream| is_image(&stream.dict))
        {
            numbers.push(reference.number);
        } else if let Some(alternate) = object.as_dict() {
            let mut inner = Vec::new();
            for (_, value) in &alternate.entries {
                collect_refs(value, &mut inner);
            }
            numbers.extend(inner.iter().map(|nested| nested.number));
        }
    }
    Ok(numbers)
}

fn integer_entry(document: &Document<'_>, dict: &Dict, key: &[u8]) -> Option<u32> {
    let value = dict.get(key)?;
    let resolved = document.follow_transient(value).ok()?;
    u32::try_from(resolved.as_integer()?).ok()
}

const fn intersection(a: [f64; 4], b: [f64; 4]) -> [f64; 4] {
    [
        a[0].max(b[0]),
        a[1].max(b[1]),
        a[2].min(b[2]),
        a[3].min(b[3]),
    ]
}

fn is_document_node(dict: &Dict) -> bool {
    matches!(
        dict.get(b"Type").and_then(Object::as_name),
        Some(b"Page" | b"Pages" | b"Catalog" | b"StructTreeRoot" | b"StructElem")
    )
}

fn is_form(object: &Object) -> bool {
    object
        .as_stream()
        .is_some_and(|stream| stream.dict.get(b"BBox").is_some())
}

fn is_image(dict: &Dict) -> bool {
    dict.get(b"Width").is_some() && dict.get(b"Height").is_some()
}

fn is_optional_content(dict: &Dict) -> bool {
    matches!(
        dict.get(b"Type").and_then(Object::as_name),
        Some(b"OCG" | b"OCMD")
    )
}

const fn is_paint_operator(name: &[u8]) -> bool {
    matches!(
        name,
        b"\""
            | b"'"
            | b"B"
            | b"B*"
            | b"Do"
            | b"EI"
            | b"F"
            | b"S"
            | b"TJ"
            | b"Tj"
            | b"b"
            | b"b*"
            | b"f"
            | b"f*"
            | b"s"
            | b"sh"
    )
}

fn is_stencil(document: &Document<'_>, dict: &Dict) -> Outcome<bool> {
    match dict.get(b"ImageMask") {
        Some(value) => Ok(matches!(
            *document.follow_transient(value)?,
            Object::Bool(true)
        )),
        None => Ok(false),
    }
}

fn keep_only(dict: &mut Dict, keys: &[&[u8]]) {
    drop_repeated_keys(dict);
    dict.entries
        .retain(|(key, _)| keys.contains(&key.as_slice()));
}

fn is_collapsed(matrix: &Matrix) -> bool {
    let [a, b, c, d, _, _] = *matrix;
    least_scale(matrix) < MIN_SHARE * (a * a + b * b + c * c + d * d).sqrt()
}

fn layer_sight(document: &Document<'_>, layers: &OptionalContent, layer: &Object) -> Sight {
    match layers.standing(document, layer) {
        Some(true) => Sight::Visible,
        Some(false) => Sight::Hidden,
        None => Sight::Unclear,
    }
}

fn least_scale(matrix: &Matrix) -> f64 {
    let [a, b, c, d, _, _] = *matrix;
    let most = (a * a + b * b + c * c + d * d).sqrt();
    if most > 0.0_f64 {
        (a * d - b * c).abs() / most
    } else {
        0.0_f64
    }
}

fn matrix_entry(document: &Document<'_>, dict: &Dict, key: &[u8]) -> Outcome<Matrix> {
    let Some(entry) = dict.get(key) else {
        return Ok(IDENTITY);
    };
    let resolved = document.follow_transient(entry)?;
    if matches!(*resolved, Object::Null) {
        return Ok(IDENTITY);
    }
    let mut values: Vec<f64> = Vec::with_capacity(6);
    for item in resolved.as_array().unwrap_or_default() {
        values.extend(document.follow_transient(item)?.as_number());
    }
    values
        .first_chunk::<6>()
        .copied()
        .filter(|matrix| matrix.iter().all(|value| value.is_finite()))
        .ok_or_else(|| Failure::invalid("PDF content has a malformed matrix"))
}

fn measure_ink(entry: &FontEntry, code: u32) -> Ink {
    let Some(program) = entry.font.program() else {
        if entry.has_file {
            return Ink::Unreadable;
        }
        return entry
            .face
            .and_then(|face| face.ink(entry.font.render_name(code)?))
            .filter(|[_, y0, _, y1]| y1 > y0)
            .map_or(Ink::Blank, Ink::Box);
    };
    let Some(glyph) = entry.font.render_gid(code) else {
        return Ink::Blank;
    };
    let mut path = PathData::default();
    let mut work = MAX_OUTLINE_WORK;
    if program.outline(glyph, &mut path, &mut work).is_none() {
        return Ink::Unreadable;
    }
    let steps: Vec<Step> = path
        .coords
        .as_chunks::<2>()
        .0
        .iter()
        .map(|point| Step::Line(point.map(f64::from)))
        .collect();
    if steps.is_empty() {
        Ink::Blank
    } else {
        Ink::Box(path_bounds(&program.font_matrix(glyph), &steps))
    }
}

fn name_entry(document: &Document<'_>, dict: &Dict, key: &[u8]) -> Outcome<Vec<u8>> {
    Ok(match dict.get(key) {
        Some(value) => document
            .follow_transient(value)?
            .as_name()
            .unwrap_or_default()
            .to_vec(),
        None => Vec::new(),
    })
}

const fn normalize_rect(rect: [f64; 4]) -> [f64; 4] {
    [
        rect[0].min(rect[2]),
        rect[1].min(rect[3]),
        rect[0].max(rect[2]),
        rect[1].max(rect[3]),
    ]
}

fn own_resources(document: &Document<'_>, dict: &Dict) -> Outcome<Option<Rc<Object>>> {
    let Some(entry) = dict.get(b"Resources") else {
        return Ok(None);
    };
    let resolved = document.follow(entry)?;
    if matches!(*resolved, Object::Null) {
        return Ok(None);
    }
    if matches!(*resolved, Object::Dict(_)) {
        return Ok(Some(resolved));
    }
    Err(Failure::invalid("PDF resources are not a dictionary"))
}

fn page_parts(document: &Document<'_>, dict: &Dict) -> Outcome<Vec<Object>> {
    let Some(entry) = dict.get(b"Contents") else {
        return Ok(Vec::new());
    };
    let resolved = document.follow_transient(entry)?;
    Ok(resolved
        .as_array()
        .map_or_else(|| vec![entry.clone()], <[Object]>::to_vec))
}

fn push_action(
    items: &mut Vec<TjItem>,
    state: &GState,
    bytes: &[u8],
    action: StringAction,
) -> bool {
    let segments = match action {
        StringAction::Keep => {
            items.push(TjItem::Bytes(bytes.to_vec()));
            return false;
        }
        StringAction::Replace(segments) => segments,
        StringAction::StripAll { step_x, step_y } => vec![TextSegment {
            bytes: Vec::new(),
            kept: false,
            step_x,
            step_y,
        }],
    };
    for segment in segments {
        if segment.kept {
            items.push(TjItem::Bytes(segment.bytes));
        } else if let Some(gap) = advance_to_tj_number(state, segment.step_x, segment.step_y) {
            push_tj_number(items, gap);
        }
    }
    true
}

fn push_tj_number(items: &mut Vec<TjItem>, value: f64) {
    if !value.is_finite() || value.abs() <= 1e-6_f64 {
        return;
    }
    if let Some(TjItem::Number(previous)) = items.last_mut() {
        *previous += value;
        if previous.abs() <= 1e-6_f64 {
            drop(items.pop());
        }
    } else {
        items.push(TjItem::Number(value));
    }
}

fn ranges_overlap(a0: f64, a1: f64, b0: f64, b1: f64) -> bool {
    if (a1 - a0).abs() <= f64::EPSILON {
        a0 >= b0 && a0 <= b1
    } else {
        a0 < b1 && a1 > b0
    }
}

fn reachable(
    document: &Document<'_>,
    roots: Vec<Object>,
    forms: FormContents,
) -> Outcome<Vec<u32>> {
    let mut visited: HashSet<u32> = HashSet::new();
    let mut found = Vec::new();
    let mut queue = roots;
    while let Some(object) = queue.pop() {
        let reference = object.as_reference();
        let value = if let Some(own) = reference {
            if !visited.insert(own.number) {
                continue;
            }
            (*document.load_transient(own)?).clone()
        } else {
            object
        };
        if let Some(dict) = value.as_dict() {
            if is_document_node(dict)
                || is_optional_content(dict)
                || (reference.is_some()
                    && (dict.get(b"Rect").is_some() || dict.get(b"FT").is_some()))
            {
                continue;
            }
            found.extend(reference.map(|own| own.number));
            if forms == FormContents::Skip && dict.get(b"BBox").is_some() {
                continue;
            }
            queue.extend(
                dict.entries
                    .iter()
                    .filter(|(key, _)| !SHARED_KEYS.contains(&key.as_slice()))
                    .map(|(_, entry)| entry.clone()),
            );
        } else {
            found.extend(reference.map(|own| own.number));
            queue.extend(value.as_array().unwrap_or_default().iter().cloned());
        }
    }
    Ok(found)
}

fn rect_intersects(a: [f64; 4], b: [f64; 4]) -> bool {
    ranges_overlap(a[0], a[2], b[0], b[2]) && ranges_overlap(a[1], a[3], b[1], b[3])
}

fn scrub_detached_element(object: &mut Object) -> bool {
    let Object::Dict(dict) = object else {
        return false;
    };
    let is_element = dict.get(b"S").and_then(Object::as_name).is_some()
        && dict.get(b"P").is_some_and(Object::is_ref)
        && (dict.get(b"K").is_some() || dict.get(b"Pg").is_some());
    let before = dict.entries.len();
    if is_element {
        keep_only(dict, &STRUCTURE_KEYS);
    }
    dict.entries.len() != before
}

fn spread_hits(items: &mut [Annotation]) {
    let mut by_number: HashMap<u32, Vec<usize>> = HashMap::new();
    for (index, item) in items.iter().enumerate() {
        let parents = [&b"IRT"[..], b"Parent"]
            .into_iter()
            .filter(|_| !item.is_widget)
            .filter_map(|key| item.dict.get(key)?.as_reference())
            .map(|parent| parent.number);
        for number in item.number().into_iter().chain(parents) {
            by_number.entry(number).or_default().push(index);
        }
    }
    let mut queue: VecDeque<usize> = items
        .iter()
        .enumerate()
        .filter(|(_, item)| item.is_hit)
        .map(|(index, _)| index)
        .collect();
    while let Some(index) = queue.pop_front() {
        let Some(item) = items.get(index) else {
            continue;
        };
        let popup = item.dict.get(b"Popup").and_then(Object::as_reference);
        let related: Vec<usize> = item
            .number()
            .into_iter()
            .chain(popup.map(|reference| reference.number))
            .filter_map(|number| by_number.remove(&number))
            .flatten()
            .collect();
        for other in related {
            if let Some(found) = items.get_mut(other)
                && !found.is_hit
            {
                found.is_hit = true;
                queue.push_back(other);
            }
        }
    }
}

fn stream_body(mut dict: Dict, data: Vec<u8>) -> Body {
    dict.insert(
        b"Length",
        Object::Integer(i64::try_from(data.len()).unwrap_or(i64::MAX)),
    );
    Body {
        data: Some(data),
        generation: 0,
        object: Object::Stream(Stream {
            data: 0..0,
            decrypted: None,
            dict,
        }),
    }
}

fn take_channel(samples: &[u8], channel: usize) -> Vec<u8> {
    samples
        .as_chunks::<4>()
        .0
        .iter()
        .filter_map(|pixel| pixel.get(channel).copied())
        .collect()
}

fn split_reading() -> Failure {
    uninspectable("pages read the same content stream in different ways")
}

#[cold]
#[inline(never)]
fn uninspectable(message: &'static str) -> Failure {
    Failure::new(FailureCode::UnsupportedFeature, message)
}

fn on_unit(ctm: &Matrix, shape: &[Point]) -> Vec<Point> {
    let [a, b, c, d, e, f] = *ctm;
    let is_turned = (a * d).abs() < (b * c).abs();
    let [xx, xy, yx, yy] = if is_turned {
        [b, a, d, c]
    } else {
        [a, b, c, d]
    };
    shape
        .iter()
        .map(|&[x, y]| {
            let (across, along) = if is_turned {
                (y - f, x - e)
            } else {
                (x - e, y - f)
            };
            [
                (across - yx / yy * along) / (xx - yx / yy * xy),
                (along - xy / xx * across) / (yy - xy / xx * yx),
            ]
        })
        .collect()
}

fn samples([low, high]: [f64; 2], count: f64, slack: f64) -> Range<usize> {
    if (high - low) * count <= slack {
        return 0..0;
    }
    f64_to_usize((low * count + slack).floor())
        ..f64_to_usize((high * count - slack).ceil().min(count))
}

fn side_length([x, y]: Point, [other_x, other_y]: Point) -> f64 {
    if other_x.abs() <= 0.0_f64 {
        x.abs()
    } else if other_y.abs() <= 0.0_f64 {
        y.abs()
    } else {
        (x * x + y * y).sqrt()
    }
}

fn used_key(tag: u8, name: &[u8]) -> Vec<u8> {
    let mut key = Vec::with_capacity(name.len().saturating_add(1));
    key.push(tag);
    key.extend_from_slice(name);
    key
}

fn write_steps(out: &mut Vec<u8>, steps: &[Step]) {
    for step in steps {
        let (values, name): (&[f64], &[u8]) = match step {
            Step::Close => (&[], b"h"),
            Step::Curve(controls) => (controls, b"c"),
            Step::Line(point) => (point, b"l"),
            Step::Move(point) => (point, b"m"),
            Step::Rect(rect) => (rect, b"re"),
        };
        for value in values {
            write_real(out, *value);
            out.push(b' ');
        }
        out.extend_from_slice(name);
        out.push(b'\n');
    }
}

fn decode_image_for_redaction(
    document: &Document<'_>,
    dict: &Dict,
    raw: &[u8],
    limits: &Limits,
    (filter, parms): (Option<&[u8]>, Option<&Dict>),
) -> Option<DecodedImage> {
    let width = integer_entry(document, dict, b"Width")?;
    let height = integer_entry(document, dict, b"Height")?;
    if width == 0 || height == 0 {
        return None;
    }
    let width_usize = widen(width);
    let height_usize = widen(height);
    let is_image_mask = dict
        .get(b"ImageMask")
        .and_then(|value| document.follow_transient(value).ok())
        .is_some_and(|value| matches!(*value, Object::Bool(true)));
    if filter == Some(b"DCTDecode") {
        if is_image_mask || dict.get(b"Decode").is_some() || dict.get(b"Mask").is_some() {
            return None;
        }
        let decoded = jpeg_pixels(raw, [u32::MAX, u32::MAX], [0, u32::MAX]).ok()?;
        let channels = usize::from(decoded.channels);
        if decoded.width != width
            || decoded.height != height
            || !matches!(channels, 1 | 3)
            || decoded.samples.len()
                != width_usize
                    .checked_mul(height_usize)?
                    .checked_mul(channels)?
        {
            return None;
        }
        return Some(DecodedImage {
            channels,
            encode_as_jpeg: true,
            height,
            samples: decoded.samples,
            width,
        });
    }
    let resolver = Transient(document);
    let ctx = ImageContext {
        device: (f64::from(width), f64::from(height)),
        fill: [0, 0, 0, 255],
        max_bytes: limits.max_decoded_stream_bytes,
        resolver: &resolver,
        space: None,
    };
    let input = ImageInput {
        data: raw,
        dict,
        filter,
        parms,
    };
    let decoded = decode_image(&ctx, &input)?;
    let DecodedPixels::Raster(raster) = decoded.image else {
        return None;
    };
    if raster.width != width || raster.height != height {
        return None;
    }
    Some(DecodedImage {
        channels: 4,
        encode_as_jpeg: false,
        height: raster.height,
        samples: raster.pixels,
        width: raster.width,
    })
}

fn validate_color(color: [f64; 3]) -> Outcome<()> {
    if color
        .iter()
        .all(|channel| channel.is_finite() && (0.0_f64..=1.0_f64).contains(channel))
    {
        Ok(())
    } else {
        Err(Failure::request(
            "redaction fill_color channels must be finite values in 0.0..=1.0",
        ))
    }
}

fn visible_boxes(targets: &[[f64; 4]], crop_box: [f64; 4]) -> Vec<[f64; 4]> {
    targets
        .iter()
        .filter_map(|&target| clamp_rect(target, crop_box))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_pdf::{PageSpec, build, document as build_doc, page, stream_object, text};
    use signature_kit_pdf_core::document::inspect;
    use signature_kit_pdf_core::inspection::{Graphics, InspectOptions};

    fn extract_page_text(bytes: &[u8]) -> Vec<String> {
        let inspection = inspect(
            bytes,
            &InspectOptions {
                graphics: Graphics::Collect,
                links: false,
                page_indexes: None,
                runs: false,
                text: true,
            },
            &Limits::default(),
        )
        .unwrap();
        inspection
            .text
            .into_iter()
            .map(|entry| {
                entry
                    .items
                    .into_iter()
                    .map(|item| item.text)
                    .collect::<Vec<_>>()
                    .join(" ")
            })
            .collect()
    }

    fn decoded_page_content(bytes: &[u8], page_index: usize) -> Vec<u8> {
        let doc = Document::open(bytes, &Limits::default()).unwrap();
        let pages = doc.pages().unwrap();
        doc.content(&pages[page_index]).unwrap()
    }

    fn find_item_rect(bytes: &[u8], page_index: usize, needle: &str) -> [f64; 4] {
        let inspection = inspect(
            bytes,
            &InspectOptions {
                graphics: Graphics::Skip,
                links: false,
                page_indexes: Some(vec![u32::try_from(page_index).unwrap()]),
                runs: false,
                text: true,
            },
            &Limits::default(),
        )
        .unwrap();
        inspection.text[0]
            .items
            .iter()
            .find(|item| item.text.contains(needle))
            .unwrap()
            .rect
    }

    #[test]
    fn redacts_cpf_while_keeping_adjacent_company_name_intact() {
        let content = format!(
            "{}{}",
            text(72.0, 720.0, 12.0, "Razao Social: Licitei"),
            text(72.0, 690.0, 12.0, "123.456.789-00"),
        );
        let pdf = build_doc(&[page(content)], &[]);
        let cpf_rect = find_item_rect(&pdf, 0, "123.456.789-00");
        let report = redact(
            &pdf,
            &RedactionRequest {
                targets: vec![PageRedaction {
                    page_index: 0,
                    rects: vec![cpf_rect],
                }],
                label: Some("LGPD".to_owned()),
                ..RedactionRequest::default()
            },
            &Limits::default(),
        )
        .unwrap();
        assert_eq!(report.redacted_pages, 1);
        assert_eq!(report.redacted_text_ops, 1);
        assert_eq!(report.redacted_image_ops, 0);
        let extracted = extract_page_text(&report.bytes);
        assert!(!extracted[0].contains("123.456.789-00"));
        assert!(extracted[0].contains("Licitei"));
        assert!(extracted[0].contains("LGPD"));
        let raw = decoded_page_content(&report.bytes, 0);
        assert!(!raw.windows(14).any(|window| window == b"123.456.789-00"));
        assert!(raw.windows(7).any(|window| window == b"Licitei"));
    }

    #[test]
    fn redacts_cpf_inside_same_text_operator_and_tj_array() {
        let content = concat!(
            "BT /F1 12 Tf 1 0 0 1 72 720 Tm (Razao Social: Licitei  123.456.789-00) Tj ET\n",
            "BT /F1 12 Tf 1 0 0 1 72 690 Tm [(Contrato ) -50 (123.456.789-00) -2000 (Vigente)] TJ ET\n",
        );
        let pdf = build_doc(&[page(content.to_owned())], &[]);
        let report = redact(
            &pdf,
            &RedactionRequest {
                targets: vec![PageRedaction {
                    page_index: 0,
                    rects: vec![
                        [190.0_f64, 715.0_f64, 310.0_f64, 735.0_f64],
                        [120.0_f64, 685.0_f64, 205.0_f64, 705.0_f64],
                    ],
                }],
                ..RedactionRequest::default()
            },
            &Limits::default(),
        )
        .unwrap();
        assert_eq!(report.redacted_text_ops, 2);
        let extracted = extract_page_text(&report.bytes);
        assert!(!extracted[0].contains("123.456.789-00"));
        assert!(extracted[0].contains("Licitei"));
        assert!(extracted[0].contains("Contrato"));
        assert!(extracted[0].contains("Vigente"));
        let raw = decoded_page_content(&report.bytes, 0);
        assert!(!raw.windows(14).any(|window| window == b"123.456.789-00"));
    }

    #[test]
    fn redacts_quote_dquote_and_actual_text_marked_content() {
        let content = concat!(
            "BT /F1 12 Tf 16 TL 1 0 0 1 72 740 Tm\n",
            "(Linha Publica) Tj\n",
            "/Span << /ActualText (123.456.789-00) >> BDC\n",
            "(123.456.789-00) '\n",
            "EMC\n",
            "0 0 (Segredo DQuote) \"\n",
            "(Linha Final Licitei) '\n",
            "ET\n",
        );
        let pdf = build_doc(&[page(content.to_owned())], &[]);
        let rect_first = find_item_rect(&pdf, 0, "123.456.789-00");
        let rect_second = find_item_rect(&pdf, 0, "Segredo DQuote");
        let report = redact(
            &pdf,
            &RedactionRequest {
                targets: vec![PageRedaction {
                    page_index: 0,
                    rects: vec![rect_first, rect_second],
                }],
                ..RedactionRequest::default()
            },
            &Limits::default(),
        )
        .unwrap();
        assert_eq!(report.redacted_text_ops, 2);
        let extracted = extract_page_text(&report.bytes);
        assert!(extracted[0].contains("Linha Publica"));
        assert!(extracted[0].contains("Linha Final Licitei"));
        assert!(!extracted[0].contains("123.456.789-00"));
        assert!(!extracted[0].contains("Segredo DQuote"));
        let raw = decoded_page_content(&report.bytes, 0);
        assert!(!raw.windows(14).any(|window| window == b"123.456.789-00"));
        assert!(!raw.windows(14).any(|window| window == b"Segredo DQuote"));
    }

    #[test]
    fn redacts_inline_image_and_respects_crop_box_and_validation() {
        let pdf = build(&[
            (1, "<< /Type /Catalog /Pages 2 0 R >>".to_owned()),
            (2, "<< /Type /Pages /Kids [10 0 R] /Count 1 >>".to_owned()),
            (
                3,
                "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>".to_owned(),
            ),
            (
                10,
                "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /CropBox [50 50 550 750] /Contents 11 0 R /Resources << /Font << /F1 3 0 R >> >> >>".to_owned(),
            ),
            (
                11,
                stream_object(
                    "",
                    "q 100 0 0 100 100 500 cm BI /W 1 /H 1 /CS /RGB /BPC 8 ID\nABC\nEI Q\nBT /F1 12 Tf 1 0 0 1 100 200 Tm (Preservado) Tj ET\n",
                ),
            ),
        ]);
        let report = redact(
            &pdf,
            &RedactionRequest {
                targets: vec![PageRedaction {
                    page_index: 0,
                    rects: vec![[20.0_f64, 490.0_f64, 220.0_f64, 620.0_f64]],
                }],
                ..RedactionRequest::default()
            },
            &Limits::default(),
        )
        .unwrap();
        assert_eq!(report.redacted_image_ops, 1);
        let inspection = inspect(
            &report.bytes,
            &InspectOptions {
                graphics: Graphics::Collect,
                links: false,
                page_indexes: None,
                runs: false,
                text: true,
            },
            &Limits::default(),
        )
        .unwrap();
        assert_eq!(inspection.graphics[0].images.len(), 0);
        assert!(extract_page_text(&report.bytes)[0].contains("Preservado"));
        let raw = decoded_page_content(&report.bytes, 0);
        let raw_str = String::from_utf8_lossy(&raw);
        assert!(raw_str.contains("50 490 170 130 re f"));

        let bad_page = redact(
            &pdf,
            &RedactionRequest {
                targets: vec![PageRedaction {
                    page_index: 4,
                    rects: vec![[10.0_f64, 10.0_f64, 20.0_f64, 20.0_f64]],
                }],
                ..RedactionRequest::default()
            },
            &Limits::default(),
        )
        .unwrap_err();
        assert_eq!(bad_page.code, FailureCode::PageOutOfRange);

        let bad_color = redact(
            &pdf,
            &RedactionRequest {
                fill_color: [1.5_f64, 0.0_f64, 0.0_f64],
                ..RedactionRequest::default()
            },
            &Limits::default(),
        )
        .unwrap_err();
        assert_eq!(bad_color.code, FailureCode::InvalidRequest);
    }

    #[test]
    fn redacts_on_rotated_pages_90_180_270() {
        for rotate in [90_i32, 180_i32, 270_i32] {
            let content = format!(
                "{}{}",
                text(100.0, 400.0, 14.0, "CPF 123.456.789-00"),
                text(100.0, 200.0, 14.0, "Licitei Publico"),
            );
            let pdf = build_doc(&[PageSpec { content, rotate }], &[]);
            let cpf_rect = find_item_rect(&pdf, 0, "123.456.789-00");
            let report = redact(
                &pdf,
                &RedactionRequest {
                    targets: vec![PageRedaction {
                        page_index: 0,
                        rects: vec![cpf_rect],
                    }],
                    label: Some("LGPD".to_owned()),
                    ..RedactionRequest::default()
                },
                &Limits::default(),
            )
            .unwrap();
            assert_eq!(report.redacted_pages, 1, "rotate={rotate}");
            assert_eq!(report.redacted_text_ops, 1, "rotate={rotate}");
            let extracted = extract_page_text(&report.bytes);
            assert!(!extracted[0].contains("123.456.789-00"), "rotate={rotate}");
            assert!(extracted[0].contains("Licitei Publico"), "rotate={rotate}");
            let raw = decoded_page_content(&report.bytes, 0);
            assert!(
                !raw.windows(14).any(|window| window == b"123.456.789-00"),
                "rotate={rotate}"
            );
        }
    }

    #[test]
    fn redacts_shared_form_xobject_without_affecting_unredacted_page() {
        let form_content = format!(
            "{}{}",
            text(10.0, 50.0, 12.0, "123.456.789-00"),
            text(10.0, 20.0, 12.0, "Licitei"),
        );
        let pdf = build(&[
            (1, "<< /Type /Catalog /Pages 2 0 R >>".to_owned()),
            (2, "<< /Type /Pages /Kids [10 0 R 12 0 R] /Count 2 >>".to_owned()),
            (
                3,
                "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>".to_owned(),
            ),
            (
                5,
                stream_object(
                    "/Type /XObject /Subtype /Form /BBox [0 0 250 100] /Resources << /Font << /F1 3 0 R >> >>",
                    &form_content,
                ),
            ),
            (
                10,
                "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Contents 11 0 R /Resources << /XObject << /Fm1 5 0 R >> >> >>".to_owned(),
            ),
            (11, stream_object("", "q 1 0 0 1 50 500 cm /Fm1 Do Q\n")),
            (
                12,
                "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Contents 13 0 R /Resources << /XObject << /Fm1 5 0 R >> >> >>".to_owned(),
            ),
            (13, stream_object("", "q 1 0 0 1 50 500 cm /Fm1 Do Q\n")),
        ]);
        let cpf_rect = find_item_rect(&pdf, 0, "123.456.789-00");
        let report = redact(
            &pdf,
            &RedactionRequest {
                targets: vec![PageRedaction {
                    page_index: 0,
                    rects: vec![cpf_rect],
                }],
                ..RedactionRequest::default()
            },
            &Limits::default(),
        )
        .unwrap();
        assert_eq!(report.redacted_pages, 1);
        assert_eq!(report.redacted_text_ops, 1);
        let extracted = extract_page_text(&report.bytes);
        assert!(!extracted[0].contains("123.456.789-00"));
        assert!(extracted[0].contains("Licitei"));
        assert!(extracted[1].contains("123.456.789-00"));
        assert!(extracted[1].contains("Licitei"));
    }

    #[test]
    fn redacts_image_xobject_intersecting_target_rect() {
        let pdf = build(&[
            (1, "<< /Type /Catalog /Pages 2 0 R >>".to_owned()),
            (2, "<< /Type /Pages /Kids [10 0 R] /Count 1 >>".to_owned()),
            (
                3,
                "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>".to_owned(),
            ),
            (
                6,
                stream_object(
                    "/Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceRGB /BitsPerComponent 8",
                    "RGB",
                ),
            ),
            (
                7,
                stream_object(
                    "/Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceRGB /BitsPerComponent 8",
                    "XYZ",
                ),
            ),
            (
                10,
                "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Contents 11 0 R /Resources << /Font << /F1 3 0 R >> /XObject << /ImSecret 6 0 R /ImKeep 7 0 R >> >> >>".to_owned(),
            ),
            (
                11,
                stream_object(
                    "",
                    "q 120 0 0 80 50 600 cm /ImSecret Do Q\nq 100 0 0 60 50 200 cm /ImKeep Do Q\n",
                ),
            ),
        ]);
        let report = redact(
            &pdf,
            &RedactionRequest {
                targets: vec![PageRedaction {
                    page_index: 0,
                    rects: vec![[40.0_f64, 590.0_f64, 180.0_f64, 690.0_f64]],
                }],
                ..RedactionRequest::default()
            },
            &Limits::default(),
        )
        .unwrap();
        assert_eq!(report.redacted_image_ops, 1);
        let inspection = inspect(
            &report.bytes,
            &InspectOptions {
                graphics: Graphics::Collect,
                links: false,
                page_indexes: None,
                runs: false,
                text: false,
            },
            &Limits::default(),
        )
        .unwrap();
        assert_eq!(inspection.graphics[0].images.len(), 1);
        let raw = decoded_page_content(&report.bytes, 0);
        assert!(!raw.windows(9).any(|window| window == b"/ImSecret"));
        assert!(raw.windows(7).any(|window| window == b"/ImKeep"));
    }

    #[test]
    fn signed_pdf_fails_closed_unless_invalidate_signatures_is_true() {
        let pdf = build(&[
            (
                1,
                "<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [30 0 R] /SigFlags 3 >> >>".to_owned(),
            ),
            (2, "<< /Type /Pages /Kids [10 0 R] /Count 1 >>".to_owned()),
            (
                3,
                "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>".to_owned(),
            ),
            (
                10,
                "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Contents 11 0 R /Resources << /Font << /F1 3 0 R >> >> >>".to_owned(),
            ),
            (11, stream_object("", &text(72.0, 700.0, 12.0, "123.456.789-00"))),
            (
                30,
                "<< /Type /Sig /Filter /Adobe.PPKLite /SubFilter /adbe.pkcs7.detached /ByteRange [0 10 20 30] /Contents <00> >>".to_owned(),
            ),
        ]);
        assert_eq!(contains_signature(&pdf), Ok(true));
        let mut request = RedactionRequest {
            targets: vec![PageRedaction {
                page_index: 0,
                rects: vec![[60.0_f64, 690.0_f64, 200.0_f64, 720.0_f64]],
            }],
            ..RedactionRequest::default()
        };
        let denied = redact(&pdf, &request, &Limits::default()).unwrap_err();
        assert_eq!(denied.code, FailureCode::SignedPdf);
        let mut malformed = pdf.clone();
        malformed.extend_from_slice(b"\n31 0 obj\n<< /A [1 2 >>\nendobj\n");
        let error = redact(&malformed, &request, &Limits::default()).unwrap_err();
        assert_eq!(error.code, FailureCode::InvalidPdf);
        request.invalidate_signatures = true;
        let allowed = redact(&pdf, &request, &Limits::default()).unwrap();
        assert_eq!(allowed.redacted_text_ops, 1);
        assert!(!extract_page_text(&allowed.bytes)[0].contains("123.456.789-00"));
    }

    #[test]
    fn strip_metadata_removes_info_and_xmp_streams() {
        let mut bytes = b"%PDF-1.7\n".to_vec();
        let xmp = "<x:xmpmeta>SecretXmpAuthor</x:xmpmeta>";
        let objects = [
            (
                1_u32,
                "<< /Type /Catalog /Pages 2 0 R /Metadata 6 0 R >>".to_owned(),
            ),
            (2, "<< /Type /Pages /Kids [10 0 R] /Count 1 >>".to_owned()),
            (
                3,
                "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>".to_owned(),
            ),
            (
                5,
                "<< /Author (Joao Secreto) /Title (Contrato Confidencial) >>".to_owned(),
            ),
            (6, stream_object("/Type /Metadata /Subtype /XML", xmp)),
            (
                10,
                "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Contents 11 0 R /Resources << /Font << /F1 3 0 R >> >> >>".to_owned(),
            ),
            (11, stream_object("", &text(72.0, 700.0, 12.0, "Publico"))),
        ];
        let mut offsets = Vec::new();
        for (number, body) in &objects {
            offsets.push((*number, bytes.len()));
            bytes.extend_from_slice(format!("{number} 0 obj\n{body}\nendobj\n").as_bytes());
        }
        let xref = bytes.len();
        bytes.extend_from_slice(b"xref\n0 12\n");
        for number in 0_u32..=11_u32 {
            match offsets.iter().find(|(found, _)| *found == number) {
                Some((_, offset)) => {
                    bytes.extend_from_slice(format!("{offset:010} 00000 n \n").as_bytes());
                }
                None => bytes.extend_from_slice(b"0000000000 65535 f \n"),
            }
        }
        bytes.extend_from_slice(
            format!("trailer\n<< /Size 12 /Root 1 0 R /Info 5 0 R >>\nstartxref\n{xref}\n%%EOF\n")
                .as_bytes(),
        );
        let report = redact(
            &bytes,
            &RedactionRequest {
                strip_metadata: true,
                ..RedactionRequest::default()
            },
            &Limits::default(),
        )
        .unwrap();
        assert!(
            !report
                .bytes
                .windows(12)
                .any(|window| window == b"Joao Secreto")
        );
        assert!(
            !report
                .bytes
                .windows(21)
                .any(|window| window == b"Contrato Confidencial")
        );
        assert!(
            !report
                .bytes
                .windows(15)
                .any(|window| window == b"SecretXmpAuthor")
        );
        let reopened = Document::open(&report.bytes, &Limits::default()).unwrap();
        let catalog = reopened.catalog().unwrap().unwrap();
        assert!(catalog.as_dict().unwrap().get(b"Metadata").is_none());
    }

    fn make_scan_pdf(filter: &str, payload: &[u8]) -> Vec<u8> {
        let mut img_obj = format!(
            "<< /Type /XObject /Subtype /Image /Width 100 /Height 100 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /{filter} /Length {} >>\nstream\n",
            payload.len()
        )
        .into_bytes();
        img_obj.extend_from_slice(payload);
        img_obj.extend_from_slice(b"\nendstream");
        let objects: Vec<(u32, Vec<u8>)> = vec![
            (1, b"<< /Type /Catalog /Pages 2 0 R >>".to_vec()),
            (2, b"<< /Type /Pages /Kids [10 0 R] /Count 1 >>".to_vec()),
            (
                10,
                b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Contents 11 0 R /Resources << /XObject << /ImScan 6 0 R >> >> >>"
                    .to_vec(),
            ),
            (
                11,
                stream_object("", "q 600 0 0 800 0 0 cm /ImScan Do Q\n").into_bytes(),
            ),
            (6, img_obj),
        ];
        let mut out = b"%PDF-1.7\n".to_vec();
        let mut offsets = Vec::new();
        for (number, body) in &objects {
            offsets.push((*number, out.len()));
            out.extend_from_slice(format!("{number} 0 obj\n").as_bytes());
            out.extend_from_slice(body);
            out.extend_from_slice(b"\nendobj\n");
        }
        let xref = out.len();
        out.extend_from_slice(b"xref\n0 12\n");
        for number in 0_u32..=11 {
            match offsets.iter().find(|(found, _)| *found == number) {
                Some((_, offset)) => {
                    out.extend_from_slice(format!("{offset:010} 00000 n \n").as_bytes());
                }
                None => out.extend_from_slice(b"0000000000 65535 f \n"),
            }
        }
        out.extend_from_slice(
            format!("trailer\n<< /Size 12 /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n").as_bytes(),
        );
        out
    }

    #[test]
    fn partial_image_redaction_blacks_out_only_target_pixels_on_scanned_page() {
        let width = 100_usize;
        let height = 100_usize;
        let raw_pixels = vec![240_u8; width * height * 3];
        let compressed = zlib_compress(&raw_pixels);
        let jpeg = encode_jpeg(&raw_pixels, 3, [100, 100], 95).unwrap();

        for (label, filter, payload) in [
            ("flate", "FlateDecode", compressed.as_slice()),
            ("jpeg", "DCTDecode", jpeg.as_slice()),
        ] {
            let pdf = make_scan_pdf(filter, payload);
            let report = redact(
                &pdf,
                &RedactionRequest {
                    targets: vec![PageRedaction {
                        page_index: 0,
                        rects: vec![[60.0_f64, 640.0_f64, 180.0_f64, 720.0_f64]],
                    }],
                    ..RedactionRequest::default()
                },
                &Limits::default(),
            )
            .unwrap();
            assert_eq!(report.redacted_image_ops, 1, "{label}");
            let inspected = inspect(
                &report.bytes,
                &InspectOptions {
                    graphics: Graphics::Collect,
                    links: false,
                    page_indexes: None,
                    runs: false,
                    text: false,
                },
                &Limits::default(),
            )
            .unwrap();
            assert_eq!(
                inspected.graphics[0].images.len(),
                1,
                "{label}: partial redaction must keep the scanned page image"
            );

            let reopened = Document::open(&report.bytes, &Limits::default()).unwrap();
            let page = &reopened.pages().unwrap()[0];
            let xobjs = reopened
                .follow(page.resources.as_dict().unwrap().get(b"XObject").unwrap())
                .unwrap();
            let (_, img_entry) = xobjs.as_dict().unwrap().entries.first().unwrap();
            let img_obj = reopened.follow(img_entry).unwrap();
            let img_stream = img_obj.as_stream().unwrap();
            let stream_bytes = reopened.stream_data(img_stream).unwrap();
            let decoded_samples = if filter == "DCTDecode" {
                jpeg_pixels(&stream_bytes, [u32::MAX, u32::MAX], [0, u32::MAX])
                    .unwrap()
                    .samples
            } else {
                stream_bytes
            };

            let inside_idx = (15 * width + 20) * 3;
            let outside_idx = (80 * width + 80) * 3;
            assert!(
                decoded_samples[inside_idx] < 10
                    && decoded_samples[inside_idx + 1] < 10
                    && decoded_samples[inside_idx + 2] < 10,
                "{label}: pixel inside target must be black, got {:?}",
                &decoded_samples[inside_idx..inside_idx + 3]
            );
            assert!(
                decoded_samples[outside_idx] > 220
                    && decoded_samples[outside_idx + 1] > 220
                    && decoded_samples[outside_idx + 2] > 220,
                "{label}: pixel outside target must remain intact, got {:?}",
                &decoded_samples[outside_idx..outside_idx + 3]
            );

            let full_drop = redact(
                &pdf,
                &RedactionRequest {
                    targets: vec![PageRedaction {
                        page_index: 0,
                        rects: vec![[0.0_f64, 0.0_f64, 600.0_f64, 800.0_f64]],
                    }],
                    ..RedactionRequest::default()
                },
                &Limits::default(),
            )
            .unwrap();
            let full_inspected = inspect(
                &full_drop.bytes,
                &InspectOptions {
                    graphics: Graphics::Collect,
                    links: false,
                    page_indexes: None,
                    runs: false,
                    text: false,
                },
                &Limits::default(),
            )
            .unwrap();
            assert_eq!(
                full_inspected.graphics[0].images.len(),
                0,
                "{label}: >=98% coverage must drop the entire Do XObject"
            );
        }
    }

    #[test]
    fn scrubs_overlapping_annots_acroform_values_and_struct_actual_text() {
        let content = concat!(
            "/P << /MCID 0 >> BDC\n",
            "BT /F1 12 Tf 1 0 0 1 72 720 Tm (SecretCPF 529.982.247-25) Tj ET\n",
            "EMC\n",
            "/P << /MCID 1 >> BDC\n",
            "BT /F1 12 Tf 1 0 0 1 72 500 Tm (PublicClause) Tj ET\n",
            "EMC\n",
        );
        let pdf = build(&[
            (
                1,
                "<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [30 0 R 31 0 R] >> /StructTreeRoot 40 0 R >>"
                    .to_owned(),
            ),
            (2, "<< /Type /Pages /Kids [10 0 R] /Count 1 >>".to_owned()),
            (
                3,
                "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>"
                    .to_owned(),
            ),
            (
                10,
                "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Contents 11 0 R /Resources << /Font << /F1 3 0 R >> >> /Annots [20 0 R 21 0 R 30 0 R 31 0 R] >>"
                    .to_owned(),
            ),
            (11, stream_object("", content)),
            (
                20,
                "<< /Type /Annot /Subtype /FreeText /Rect [70 700 260 740] /Contents (AnnotSecretNote) /AP << /N 22 0 R >> >>"
                    .to_owned(),
            ),
            (
                21,
                "<< /Type /Annot /Subtype /Text /Rect [70 400 120 420] /Contents (PublicAnnotKeep) >>"
                    .to_owned(),
            ),
            (
                22,
                stream_object(
                    "/Type /XObject /Subtype /Form /BBox [0 0 100 20]",
                    "BT /F1 10 Tf (AnnotApSecret) Tj ET",
                ),
            ),
            (
                30,
                "<< /Type /Annot /Subtype /Widget /FT /Tx /T (CpfField) /V (FormSecretValue) /Rect [70 700 260 740] /P 10 0 R /AP << /N 32 0 R >> >>"
                    .to_owned(),
            ),
            (
                31,
                "<< /Type /Annot /Subtype /Widget /FT /Tx /T (CityField) /V (PublicCityKeep) /Rect [70 300 200 320] /P 10 0 R >>"
                    .to_owned(),
            ),
            (
                32,
                stream_object(
                    "/Type /XObject /Subtype /Form /BBox [0 0 100 20]",
                    "BT /F1 10 Tf (WidgetApSecret) Tj ET",
                ),
            ),
            (
                40,
                "<< /Type /StructTreeRoot /K [41 0 R 42 0 R] >>".to_owned(),
            ),
            (
                41,
                "<< /Type /StructElem /S /P /Pg 10 0 R /K 0 /ActualText (StructSecretCPF) >>"
                    .to_owned(),
            ),
            (
                42,
                "<< /Type /StructElem /S /P /Pg 10 0 R /K 1 /ActualText (StructPublicKeep) >>"
                    .to_owned(),
            ),
        ]);

        let report = redact(
            &pdf,
            &RedactionRequest {
                targets: vec![PageRedaction {
                    page_index: 0,
                    rects: vec![[65.0_f64, 705.0_f64, 270.0_f64, 745.0_f64]],
                }],
                ..RedactionRequest::default()
            },
            &Limits::default(),
        )
        .unwrap();

        for secret in [
            b"529.982.247-25".as_slice(),
            b"AnnotSecretNote",
            b"AnnotApSecret",
            b"FormSecretValue",
            b"WidgetApSecret",
            b"StructSecretCPF",
        ] {
            assert!(
                !report
                    .bytes
                    .windows(secret.len())
                    .any(|window| window == secret),
                "non-content PII leaked: {:?}",
                String::from_utf8_lossy(secret)
            );
        }
        for public_text in [
            b"PublicAnnotKeep".as_slice(),
            b"PublicCityKeep",
            b"StructPublicKeep",
        ] {
            assert!(
                report
                    .bytes
                    .windows(public_text.len())
                    .any(|window| window == public_text),
                "non-overlapping public data should be preserved: {:?}",
                String::from_utf8_lossy(public_text)
            );
        }
    }

    #[test]
    fn content_stream_lexer_errors_fail_closed() {
        let deeply_nested = format!("{}{}", "[".repeat(64), "]".repeat(64));
        let content = format!(
            "{}{deeply_nested}\n{}",
            text(72.0, 740.0, 12.0, "Before"),
            text(72.0, 700.0, 12.0, "123.456.789-00"),
        );
        let pdf = build_doc(&[page(content)], &[]);
        let err = redact(
            &pdf,
            &RedactionRequest {
                targets: vec![PageRedaction {
                    page_index: 0,
                    rects: vec![[60.0_f64, 690.0_f64, 250.0_f64, 720.0_f64]],
                }],
                ..RedactionRequest::default()
            },
            &Limits::default(),
        )
        .expect_err("malformed content stream must fail closed instead of truncating");
        assert!(matches!(
            err.code,
            FailureCode::InvalidPdf | FailureCode::LimitExceeded
        ));
    }

    #[test]
    fn redact_strips_rotated_ctm_text_form_xobject_hidden_text_and_partial_image_edge_coords() {
        let form_stream = b"BT /F1 12 Tf 3 Tr 1 0 0 1 10 10 Tm (HiddenFormSecret) Tj ET\n";
        let form_body = format!(
            "<< /Type /XObject /Subtype /Form /BBox [0 0 220 40] /Resources << /Font << /F1 3 0 R >> >> /Length {} >>\nstream\n{}\nendstream",
            form_stream.len(),
            str::from_utf8(form_stream).unwrap(),
        );

        let mut img_pixels = vec![255_u8; 4_usize.saturating_mul(4).saturating_mul(3)];
        for px in img_pixels.as_chunks_mut::<3>().0 {
            *px = [200, 150, 100];
        }
        let img_compressed = zlib_compress(&img_pixels);
        let mut img_obj = format!(
            "<< /Type /XObject /Subtype /Image /Width 4 /Height 4 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode /Length {} >>\nstream\n",
            img_compressed.len()
        )
        .into_bytes();
        img_obj.extend_from_slice(&img_compressed);
        img_obj.extend_from_slice(b"\nendstream");

        let content = concat!(
            "q 0 1 -1 0 120 400 cm BT /F1 12 Tf 1 0 0 1 0 0 Tm (Rotated90Secret) Tj ET Q\n",
            "q 1 0 0 1 70 600 cm /Fm1 Do Q\n",
            "q 40 0 0 40 200 200 cm /Im1 Do Q\n",
            "BT /F1 12 Tf 1 0 0 1 70 100 Tm (PublicSafeText) Tj ET\n",
        );

        let objects: Vec<(u32, Vec<u8>)> = vec![
            (1, b"<< /Type /Catalog /Pages 2 0 R >>".to_vec()),
            (2, b"<< /Type /Pages /Kids [4 0 R] /Count 1 >>".to_vec()),
            (
                3,
                b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>".to_vec(),
            ),
            (
                4,
                b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Resources << /Font << /F1 3 0 R >> /XObject << /Fm1 6 0 R /Im1 7 0 R >> >> /Contents 5 0 R >>".to_vec(),
            ),
            (
                5,
                format!(
                    "<< /Length {} >>\nstream\n{content}endstream",
                    content.len()
                )
                .into_bytes(),
            ),
            (6, form_body.into_bytes()),
            (7, img_obj),
        ];
        let mut pdf = b"%PDF-1.7\n".to_vec();
        let mut offsets = [0_usize; 8];
        for (number, body) in &objects {
            offsets[usize::try_from(*number).unwrap()] = pdf.len();
            pdf.extend_from_slice(format!("{number} 0 obj\n").as_bytes());
            pdf.extend_from_slice(body);
            pdf.extend_from_slice(b"\nendobj\n");
        }
        let xref = pdf.len();
        pdf.extend_from_slice(b"xref\n0 8\n0000000000 65535 f \n");
        for offset in offsets.iter().skip(1) {
            pdf.extend_from_slice(format!("{offset:010} 00000 n \n").as_bytes());
        }
        pdf.extend_from_slice(
            format!("trailer\n<< /Size 8 /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n").as_bytes(),
        );

        let report = redact(
            &pdf,
            &RedactionRequest {
                targets: vec![PageRedaction {
                    page_index: 0,
                    rects: vec![
                        [100.0_f64, 395.0_f64, 140.0_f64, 520.0_f64],
                        [70.0_f64, 600.0_f64, 240.0_f64, 635.0_f64],
                        [198.0_f64, 198.0_f64, 211.0_f64, 211.0_f64],
                    ],
                }],
                ..RedactionRequest::default()
            },
            &Limits::default(),
        )
        .expect("adversarial redaction");

        assert!(report.redacted_text_ops >= 2);
        assert_eq!(report.redacted_image_ops, 1);

        let reopened = Document::open(&report.bytes, &Limits::default()).unwrap();
        let pages = reopened.pages().unwrap();
        let rewritten = reopened.content(&pages[0]).unwrap();
        assert!(
            !rewritten.windows(15).any(|win| win == b"Rotated90Secret"),
            "rotated CTM text survived redaction"
        );
        assert!(
            !report
                .bytes
                .windows(16)
                .any(|win| win == b"HiddenFormSecret"),
            "hidden text inside Form XObject survived redaction"
        );
        assert!(
            rewritten.windows(14).any(|win| win == b"PublicSafeText"),
            "non-overlapping text must be preserved"
        );

        let xobjs = pages[0]
            .resources
            .as_dict()
            .and_then(|res| res.get(b"XObject"))
            .and_then(|xo| reopened.follow(xo).ok())
            .expect("XObject dict");
        let redacted_img = xobjs
            .as_dict()
            .unwrap()
            .entries
            .iter()
            .find(|(key, _)| key.starts_with(b"SKRedImg"))
            .map(|(_, val)| reopened.follow(val).unwrap())
            .expect("partial redacted image XObject");
        let pixels = reopened
            .stream_data(redacted_img.as_stream().unwrap())
            .unwrap();
        assert_eq!(pixels.len(), 4 * 4 * 3);
        let bottom_left_row = 3_usize;
        let bl_off = bottom_left_row * 4 * 3;
        assert_eq!(&pixels[bl_off..bl_off + 3], &[0, 0, 0]);
        assert_eq!(&pixels[0..3], &[200, 150, 100]);
    }

    fn on_first_page(rects: Vec<[f64; 4]>) -> RedactionRequest {
        RedactionRequest {
            targets: vec![PageRedaction {
                page_index: 0,
                rects,
            }],
            ..RedactionRequest::default()
        }
    }

    #[test]
    fn text_after_a_removed_word_does_not_move() {
        let fonts = [
            "/BaseFont /Helvetica /Encoding << /Differences [105 /W] >>",
            "/BaseFont /Helvetica /FirstChar 105 /LastChar 105 /Widths [310]",
            "/BaseFont /Times-Italic",
        ];
        for font in fonts {
            let pdf = build_doc(
                &[page(
                    "BT /F9 12 Tf 1 0 0 1 72 700 Tm (iiiiiiii) Tj ( Stays) Tj ET\n".to_owned(),
                )],
                &[(60, format!("<< /Type /Font /Subtype /Type1 {font} >>"))],
            );
            let source = String::from_utf8(pdf)
                .unwrap()
                .replace("/Font <<", "/Font << /F9 60 0 R");
            let before = find_item_rect(source.as_bytes(), 0, "Stays");
            let request = on_first_page(vec![[70.0_f64, 690.0_f64, 74.0_f64, 720.0_f64]]);
            let output = redact(source.as_bytes(), &request, &Limits::default())
                .unwrap()
                .bytes;
            let after = find_item_rect(&output, 0, "Stays");
            assert!((before[2] - after[2]).abs() < 0.01_f64, "{font}");
        }
    }

    #[test]
    fn a_long_reply_chain_follows_its_removed_note() {
        const COUNT: u32 = 20_000;
        let annotations: Vec<(u32, String)> = (0..COUNT)
            .map(|index| {
                let number = index.saturating_add(100);
                let entry = if index.saturating_add(1) == COUNT {
                    "/Rect [70 690 200 720]".to_owned()
                } else {
                    format!("/Rect [10 10 20 20] /IRT {} 0 R", number.saturating_add(1))
                };
                (
                    number,
                    format!("<< /Type /Annot /Subtype /Text /Contents (note) {entry} >>"),
                )
            })
            .collect();
        let list: Vec<String> = annotations
            .iter()
            .map(|(number, _)| format!("{number} 0 R"))
            .collect();
        let pdf = build_doc(&[page(text(72.0, 300.0, 12.0, "Public"))], &annotations);
        let source = String::from_utf8(pdf).unwrap().replacen(
            "/Type /Page /",
            &format!("/Type /Page /Annots [{}] /", list.join(" ")),
            1,
        );
        assert!(source.contains("/Annots"));
        let request = on_first_page(vec![[60.0_f64, 690.0_f64, 300.0_f64, 730.0_f64]]);
        let output = redact(source.as_bytes(), &request, &Limits::default())
            .unwrap()
            .bytes;
        assert!(!output.windows(6).any(|window| window == b"(note)"));
        assert_eq!(extract_page_text(&output), ["Public"]);
    }

    #[test]
    fn many_placements_of_one_image_are_all_removed() {
        const COUNT: usize = 20_000;
        let placements: Vec<String> = (0..COUNT)
            .map(|index| {
                let (row, column) = (index.div_euclid(200), index.rem_euclid(200));
                format!("q 1 0 0 1 {} {} cm /Im Do Q\n", column + 70, row + 600)
            })
            .collect();
        let image = stream_object(
            "/Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceGray /BitsPerComponent 8",
            "S",
        );
        let content = format!(
            "{}{}",
            placements.concat(),
            text(72.0, 300.0, 12.0, "Public")
        );
        let pdf = build_doc(&[page(content)], &[(60, image)]);
        let source = String::from_utf8(pdf)
            .unwrap()
            .replace("/Font <<", "/XObject << /Im 60 0 R >> /Font <<");
        let request = on_first_page(vec![[60.0_f64, 590.0_f64, 300.0_f64, 730.0_f64]]);
        let report = redact(source.as_bytes(), &request, &Limits::default()).unwrap();
        assert_eq!(report.redacted_image_ops, 20_000);
        assert!(!report.bytes.windows(4).any(|window| window == b" Do\n"));
        assert_eq!(extract_page_text(&report.bytes), ["Public"]);
    }

    #[test]
    fn equal_partial_replacements_share_one_name() {
        const COUNT: usize = 4_800;
        let placements: Vec<String> = (0..COUNT)
            .map(|index| {
                format!(
                    "q 40 0 0 40 280 {} cm /Im Do Q\n",
                    index.rem_euclid(3) + 690
                )
            })
            .collect();
        let image = stream_object(
            "/Type /XObject /Subtype /Image /Width 4 /Height 4 /ColorSpace /DeviceGray /BitsPerComponent 8",
            "SecrSecrSecrSecr",
        );
        let content = format!(
            "{}{}",
            placements.concat(),
            text(72.0, 300.0, 12.0, "Public")
        );
        let pdf = build_doc(&[page(content)], &[(60, image)]);
        let source = String::from_utf8(pdf)
            .unwrap()
            .replace("/Font <<", "/XObject << /Im 60 0 R >> /Font <<");
        let request = on_first_page(vec![[60.0_f64, 600.0_f64, 300.0_f64, 760.0_f64]]);
        let report = redact(source.as_bytes(), &request, &Limits::default()).unwrap();
        assert_eq!(report.redacted_image_ops, 4_800);
        assert!(!report.bytes.windows(4).any(|window| window == b"Secr"));
        let document = Document::open(&report.bytes, &Limits::default()).unwrap();
        let pages = document.pages().unwrap();
        let resources = pages[0].resources.as_dict().unwrap();
        let images = document
            .follow_transient(resources.get(b"XObject").unwrap())
            .unwrap();
        assert_eq!(images.as_dict().unwrap().entries.len(), 1);
    }

    #[test]
    fn image_samples_follow_the_overlap_in_points() {
        for case in 0_u32..6_000 {
            let pick = |step: u32, limit: u32| {
                f64::from((case * step + 7).rem_euclid(7_919).rem_euclid(limit))
            };
            let count = pick(31, 60) + 1.0_f64;
            let side = pick(17, 2_000) / 10.0_f64 + 1.0_f64;
            let start = pick(101, 5_000) / 10.0_f64;
            let low = start + (pick(211, 300) - 40.0_f64) * side / 256.0_f64;
            let line = start + side * pick(53, 61).rem_euclid(count) / count;
            let high = match case.rem_euclid(4) {
                0 if line > low => line,
                1 if line > low => line + 0.5e-9_f64,
                2 if line > low => line + 2e-9_f64,
                _ => low + (pick(307, 900) + 1.0_f64) / 1_024.0_f64,
            };
            let expected: Vec<usize> = (0..f64_to_usize(count))
                .filter(|&index| {
                    let left = start + side * usize_to_f64(index) / count;
                    let right = start + side * (usize_to_f64(index) + 1.0_f64) / count;
                    high.min(right) - low.max(left) > CONTACT
                })
                .collect();
            for (ctm, target) in [
                (
                    [side, 0.0_f64, 0.0_f64, 9.0_f64, start, 5.0_f64],
                    [low, 5.0_f64, high, 14.0_f64],
                ),
                (
                    [0.0_f64, side, -9.0_f64, 0.0_f64, 14.0_f64, start],
                    [5.0_f64, low, 14.0_f64, high],
                ),
                (
                    [side, 3.0_f64, 0.0_f64, 9.0_f64, start, 5.0_f64],
                    [low, 0.0_f64, high, 20.0_f64],
                ),
            ] {
                let found: Vec<usize> = Area::covered(&ctm, target).map_or_else(Vec::new, |area| {
                    Layer::new(&area, [count, 1.0_f64], [0, 1])
                        .span(0)
                        .collect()
                });
                assert_eq!(found, expected, "case {case}: {ctm:?} {target:?}");
            }
        }
    }

    #[test]
    fn equal_targets_are_read_once() {
        let rect = [99.0_f64, 209.0_f64, 160.0_f64, 209.01_f64];
        let target = PageRedaction {
            page_index: 0,
            rects: vec![rect; 512],
        };
        assert_eq!(group_targets(&[target], 1).unwrap(), vec![vec![rect]]);
    }
}
