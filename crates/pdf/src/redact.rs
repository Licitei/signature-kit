use alloc::rc::Rc;
use core::mem;
use std::collections::HashSet;

use crate::cmap::CMap;
use crate::deflate::zlib_compress;
use crate::display::{Matrix, multiply};
use crate::document::{Document, Page, Transient};
use crate::failure::{Failure, FailureCode, Outcome};
use crate::filters::decode_stream;
use crate::font::{Font, Glyph};
use crate::font_tables::encode_win_ansi_char;
use crate::image::{ImageContext, ImageInput, Pixels as DecodedPixels, decode_image, image_filter};
use crate::inspection::{Limits, visual_frame};
use crate::num::{f64_to_usize, usize_to_f64, widen};
use crate::object::{Dict, ObjRef, Object, Resolver as _, Stream};
use crate::photo::jpeg_pixels;
use crate::photo_encode::encode_jpeg;
use crate::redact_path::{Step, exclude, path_bounds, same_numbers};
use crate::revision::contains_signature;
use crate::syntax::{ContentLexer, Operand};
use crate::text::{op, rows, spans, tail_numbers, transformed_bounds};
use crate::write::{
    Body, Changes, Packing, collect_refs, push_name, push_unsigned, rewrite, serialize,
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
const BOLD_ASCENT: f64 = 0.962;
const BOLD_DESCENT: f64 = 0.227;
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
const DEFAULT_ASCENT: f64 = 0.945;
const DEFAULT_DESCENT: f64 = 0.224;
const EVERYWHERE: [f64; 4] = [-1e9, -1e9, 1e9, 1e9];
const EXT_G_STATE: u8 = 1;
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
const FULL_IMAGE_DROP_COVERAGE: f64 = 0.98;
const IDENTITY: Matrix = [1.0, 0.0, 0.0, 1.0, 0.0, 0.0];
const IMAGE_KEYS: [&[u8]; 5] = [b"Intent", b"Interpolate", b"Matte", b"OC", b"StructParent"];
const MAX_FORM_DEPTH: usize = 24;
const MAX_NAME_TRIES: usize = 10_000;
const MAX_OPERANDS: usize = 4_096;
const MIN_SCALE: f64 = 1e-9;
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
    font: Font,
    type3: Option<Type3>,
}

struct Type3 {
    glyphs: Vec<Type3Glyph>,
    matrix: Matrix,
    resources: Option<Rc<Object>>,
}

struct Type3Glyph {
    bounds: Option<[f64; 4]>,
    code: u32,
    procedure: ObjRef,
}

#[derive(Clone, Copy)]
enum Paint {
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
    font: Option<Rc<FontEntry>>,
    leading: f64,
    rise: f64,
    scale: f64,
    size: f64,
    stroke: Paint,
    word_space: f64,
}

impl GState {
    const fn initial() -> Self {
        Self {
            char_space: 0.0,
            clip: EVERYWHERE,
            ctm: IDENTITY,
            fill: Paint::Plain,
            font: None,
            leading: 0.0,
            rise: 0.0,
            scale: 1.0,
            size: 0.0,
            stroke: Paint::Plain,
            word_space: 0.0,
        }
    }
}

#[derive(Clone, Copy)]
struct TextMatrices {
    tlm: Matrix,
    tm: Matrix,
}

impl TextMatrices {
    const START: Self = Self {
        tlm: IDENTITY,
        tm: IDENTITY,
    };

    fn line_move(&mut self, tx: f64, ty: f64) {
        self.tlm = multiply(&[1.0_f64, 0.0_f64, 0.0_f64, 1.0_f64, tx, ty], &self.tlm);
        self.tm = self.tlm;
    }

    fn translate(&mut self, tx: f64, ty: f64) {
        let [a, b, c, d, e, f] = self.tm;
        self.tm = [a, b, c, d, e + tx * a + ty * c, f + tx * b + ty * d];
    }
}

#[derive(Default)]
struct MarkedFrame {
    had_redaction: bool,
    named: Option<(Vec<u8>, Object)>,
    out: Vec<u8>,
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

#[derive(Default)]
struct Ledger {
    painted: HashSet<u32>,
    properties: Vec<Dict>,
    tainted: HashSet<u32>,
}

struct Rewritten {
    bytes: Vec<u8>,
    changed: bool,
    scope: Scope,
}

struct Scope {
    added: Vec<(u8, Vec<u8>, Object)>,
    chain: Vec<Rc<Object>>,
    counter: usize,
    fonts: Vec<(Vec<u8>, Option<Rc<FontEntry>>)>,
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
        let sources = inner.chain.get(..own).unwrap_or_default();
        let inherited = inner
            .used
            .into_iter()
            .filter_map(|key| {
                let (tag, name) = key.split_first()?;
                match find_entry(document, sources, *tag, name) {
                    Ok(Some(_)) => None,
                    Ok(None) => Some(Ok(key)),
                    Err(failure) => Some(Err(failure)),
                }
            })
            .collect::<Outcome<Vec<_>>>()?;
        self.used.extend(inherited);
        Ok(())
    }

    fn finish(&self, document: &Document<'_>) -> Outcome<Dict> {
        let mut resources = Dict::default();
        for (tag, key) in (0_u8..).zip(CATEGORIES) {
            let mut kept = Dict::default();
            for (rank, source) in self.chain.iter().enumerate() {
                let Some(entries) = category(document, source, tag)? else {
                    continue;
                };
                for (name, value) in entries.as_dict().into_iter().flat_map(|dict| &dict.entries) {
                    if (self.used.contains(&used_key(tag, name))
                        || (rank == 0 && tag == COLOR_SPACE && name.starts_with(b"Default")))
                        && kept.get(name).is_none()
                    {
                        kept.entries.push((name.clone(), value.clone()));
                    }
                }
            }
            for (added_tag, name, value) in &self.added {
                if *added_tag == tag {
                    kept.insert(name, value.clone());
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
        let name = self.add(document, tag, prefix, value)?;
        push_name(out, &name);
        out.extend_from_slice(operator);
        Ok(())
    }

    fn lookup(&self, document: &Document<'_>, tag: u8, name: &[u8]) -> Outcome<Option<Object>> {
        find_entry(document, &self.chain, tag, name)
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
            fonts: Vec::new(),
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

struct PageContext<'call, 'data> {
    affected: HashSet<u32>,
    allocator: Allocator,
    changes: Changes,
    document: &'call Document<'data>,
    fields: HashSet<u32>,
    image_ops: u64,
    label_font: Option<ObjRef>,
    ledger: Ledger,
    limits: &'call Limits,
    redacted: Vec<RedactedPage>,
    strip_metadata: bool,
    structure: HashSet<u32>,
    text_ops: u64,
}

impl<'data> PageContext<'_, 'data> {
    fn body(&self, reference: ObjRef) -> Outcome<Option<Body>> {
        if let Some(existing) = self.changes.get(reference.number) {
            return Ok(Some(existing.clone()));
        }
        let loaded = self.document.load(reference)?;
        Ok((!matches!(*loaded, Object::Null)).then(|| dict_body((*loaded).clone())))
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

    fn edit<T, F>(&mut self, node: &mut Object, action: F) -> Outcome<Option<T>>
    where
        F: FnOnce(&mut Self, &mut Object) -> Outcome<T>,
    {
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

    fn is_dead(&self, value: &Object) -> bool {
        value.as_reference().is_some_and(|reference| {
            self.ledger.tainted.contains(&reference.number)
                && !self.ledger.painted.contains(&reference.number)
        })
    }

    fn is_redacted_content(&self, page: Option<u32>, id: i64) -> bool {
        u32::try_from(id).is_ok_and(|own| {
            self.redacted.iter().any(|record| {
                page.is_none_or(|number| record.number == number) && record.mcids.contains(&own)
            })
        })
    }

    fn is_redacted_page(&self, number: u32) -> bool {
        self.redacted.iter().any(|record| record.number == number)
    }

    fn page_content(&mut self, page: &Page) -> Outcome<Vec<u8>> {
        let mut content = Vec::new();
        for part in page_parts(self.document, page)? {
            self.ledger
                .tainted
                .extend(part.as_reference().map(|reference| reference.number));
            append_part(self.document, &part, self.limits, &mut content)?;
        }
        Ok(content)
    }

    fn redact_annotations(&mut self, page_dict: &mut Dict, targets: &[[f64; 4]]) -> Outcome<()> {
        let Some(entry) = page_dict.get(b"Annots") else {
            return Ok(());
        };
        let resolved = self.document.follow(entry)?;
        let mut items: Vec<(Option<u32>, Object, Dict, bool)> = Vec::new();
        for item in resolved.as_array().unwrap_or_default() {
            let annotation = self.document.follow(item)?;
            let Some(dict) = annotation.as_dict() else {
                continue;
            };
            let bounds = match dict.get(b"Rect") {
                Some(rect) => self.document.rect(rect)?,
                None => None,
            };
            let hit = bounds.is_none_or(|rect| {
                rect.iter().any(|value| !value.is_finite())
                    || targets.iter().any(|target| rect_intersects(rect, *target))
            });
            items.push((
                item.as_reference().map(|reference| reference.number),
                item.clone(),
                dict.clone(),
                hit,
            ));
        }
        loop {
            let related: HashSet<u32> = items
                .iter()
                .filter(|(_, _, _, hit)| *hit)
                .flat_map(|(number, _, dict, _)| {
                    let popup = dict.get(b"Popup").and_then(Object::as_reference);
                    number
                        .iter()
                        .copied()
                        .chain(popup.map(|reference| reference.number))
                })
                .collect();
            let mut grew = false;
            for (number, _, dict, hit) in &mut items {
                if !*hit
                    && (number.is_some_and(|own| related.contains(&own))
                        || [&b"IRT"[..], b"Parent"].iter().any(|key| {
                            dict.get(key)
                                .and_then(Object::as_reference)
                                .is_some_and(|parent| related.contains(&parent.number))
                        }) && name_entry(self.document, dict, b"Subtype")? != b"Widget")
                {
                    *hit = true;
                    grew = true;
                }
            }
            if !grew {
                break;
            }
        }
        let mut kept = Vec::new();
        for (number, mut item, dict, hit) in items {
            if !hit {
                kept.push(item);
                continue;
            }
            self.affected.extend(number);
            self.ledger.tainted.extend(reachable(
                self.document,
                contents_of(&dict),
                FormContents::Include,
            )?);
            if name_entry(self.document, &dict, b"Subtype")? == b"Widget" {
                let _: Option<()> = self.edit(&mut item, |_, node| {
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
        let trailer = self.document.trailer();
        let Some(mut root) = trailer.get(b"Root").cloned() else {
            return Ok(());
        };
        let _: Option<()> = self.edit(&mut root, |context, node| {
            let Some(catalog) = node.as_dict_mut() else {
                return Ok(());
            };
            context.drop_embedded_thumbnails(catalog)?;
            if let Some(form) = entry_mut(catalog, b"AcroForm") {
                let _: Option<()> = context.edit(form, |inner, object| {
                    let Some(settings) = object.as_dict_mut() else {
                        return Ok(());
                    };
                    drop_key(settings, b"XFA");
                    if let Some(fields) = entry_mut(settings, b"Fields") {
                        let _: bool = inner.redact_fields(fields)?;
                    }
                    Ok(())
                })?;
            }
            if let Some(structure) = entry_mut(catalog, b"StructTreeRoot") {
                let _: Option<()> = context.edit(structure, |inner, object| {
                    if let Some(kids) = object.as_dict_mut().and_then(|dict| entry_mut(dict, b"K"))
                    {
                        let _: StructWalk = inner.redact_structure(kids, None)?;
                    }
                    Ok(())
                })?;
            }
            Ok(())
        })?;
        Ok(())
    }

    fn redact_fields(&mut self, node: &mut Object) -> Outcome<bool> {
        let number = node.as_reference().map(|reference| reference.number);
        if let Some(own) = number
            && !self.fields.insert(own)
        {
            return Ok(self.affected.contains(&own));
        }
        let affected = self
            .edit(node, |context, object| {
                if let Object::Array(items) = object {
                    let mut any = false;
                    for item in items {
                        any |= context.redact_fields(item)?;
                    }
                    return Ok(any);
                }
                let Some(field) = object.as_dict_mut() else {
                    return Ok(false);
                };
                let mut affected = number.is_some_and(|own| context.affected.contains(&own))
                    || context.widget_is_hit(field)?;
                if let Some(kids) = entry_mut(field, b"Kids") {
                    affected |= context.redact_fields(kids)?;
                }
                if affected {
                    context.ledger.tainted.extend(reachable(
                        context.document,
                        contents_of(field),
                        FormContents::Include,
                    )?);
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
        let page_ref = page
            .obj_ref
            .ok_or_else(|| Failure::invalid("page is missing an indirect reference"))?;
        let data = self.page_content(page)?;
        let mut matrices = TextMatrices::START;
        let mut rewriter = self.rewriter(targets);
        let mut rewritten = rewriter.rewrite_stream(
            &data,
            vec![Rc::clone(&page.resources)],
            &mut GState::initial(),
            &mut matrices,
            0,
        )?;
        let counts = (rewriter.redacted_text_ops, rewriter.redacted_image_ops);
        let mcids = rewriter.redacted_mcids;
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
        self.redact_annotations(&mut page_dict, targets)?;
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
                .edit(&mut node, |context, object| {
                    let Some(field) = object.as_dict_mut() else {
                        return Ok(None);
                    };
                    if field.get(b"MediaBox").is_some() || field.get(b"Resources").is_some() {
                        return Ok(None);
                    }
                    context.ledger.tainted.extend(reachable(
                        context.document,
                        contents_of(field),
                        FormContents::Include,
                    )?);
                    keep_only(field, &FIELD_KEYS);
                    Ok(field.get(b"Parent").and_then(Object::as_reference))
                })?
                .flatten();
        }
        Ok(())
    }

    fn redact_structure(&mut self, node: &mut Object, page: Option<u32>) -> Outcome<StructWalk> {
        if let Some(reference) = node.as_reference() {
            if !self.structure.insert(reference.number) {
                return Ok(StructWalk {
                    has_page: page.is_some(),
                    ..StructWalk::default()
                });
            }
            return Ok(self
                .edit(node, |context, object| {
                    context.redact_structure(object, page)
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
                    let child = self.redact_structure(item, page)?;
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
                    let child = self.redact_structure(kids, own)?;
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

    fn rewriter<'page>(&'page mut self, targets: &'page [[f64; 4]]) -> Rewriter<'page, 'data> {
        Rewriter {
            active: Vec::new(),
            allocator: &mut self.allocator,
            budget: self.limits.max_decoded_stream_bytes,
            changes: &mut self.changes,
            document: self.document,
            ledger: &mut self.ledger,
            limits: self.limits,
            max_depth: self.limits.max_nesting.min(MAX_FORM_DEPTH),
            redacted_image_ops: 0,
            redacted_mcids: HashSet::new(),
            redacted_text_ops: 0,
            targets,
        }
    }

    fn spare_page(&mut self, page: &Page, clean: &mut HashSet<u32>) -> Outcome<()> {
        let rewritten = page
            .obj_ref
            .is_some_and(|reference| self.is_redacted_page(reference.number));
        let annotations = match page.obj_ref.and_then(|own| self.changes.get(own.number)) {
            Some(body) if rewritten => body.object.as_dict().and_then(|dict| dict.get(b"Annots")),
            _ => page.dict.get(b"Annots"),
        }
        .cloned()
        .unwrap_or(Object::Null);
        let mut roots = vec![annotations.clone()];
        let parts = page_parts(self.document, page)?;
        if !rewritten {
            roots.extend_from_slice(&parts);
            roots.push((*page.resources).clone());
        }
        if !self.touches_tainted(&roots, clean)? {
            return Ok(());
        }
        let mut data = Vec::new();
        if !rewritten {
            for part in &parts {
                self.ledger
                    .painted
                    .extend(part.as_reference().map(|reference| reference.number));
                append_part(self.document, part, self.limits, &mut data)?;
            }
        }
        let mut matrices = TextMatrices::START;
        let mut rewriter = self.rewriter(&[]);
        drop(rewriter.rewrite_stream(
            &data,
            vec![Rc::clone(&page.resources)],
            &mut GState::initial(),
            &mut matrices,
            0,
        )?);
        rewriter.spare_annotations(&annotations)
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

    fn touches_tainted(&self, roots: &[Object], clean: &mut HashSet<u32>) -> Outcome<bool> {
        let mut queue = Vec::new();
        for root in roots {
            collect_refs(root, &mut queue);
        }
        let mut visited: HashSet<u32> = HashSet::new();
        while let Some(reference) = queue.pop() {
            if self.ledger.tainted.contains(&reference.number) {
                return Ok(true);
            }
            if clean.contains(&reference.number) || !visited.insert(reference.number) {
                continue;
            }
            let object = self.document.load_transient(reference)?;
            if !object.as_dict().is_some_and(is_document_node) {
                collect_refs(&object, &mut queue);
            }
        }
        clean.extend(visited);
        Ok(false)
    }

    fn widget_is_hit(&self, field: &Dict) -> Outcome<bool> {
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
    document: &'doc Document<'data>,
    ledger: &'doc mut Ledger,
    limits: &'doc Limits,
    max_depth: usize,
    redacted_image_ops: u64,
    redacted_mcids: HashSet<u32>,
    redacted_text_ops: u64,
    targets: &'doc [[f64; 4]],
}

impl Rewriter<'_, '_> {
    fn descriptor_metrics(&self, descriptor: &Object) -> Option<(f64, f64)> {
        let resolved = self.document.follow_transient(descriptor).ok()?;
        let dict = resolved.as_dict()?;
        let ascent = dict.get(b"Ascent").and_then(Object::as_number)? / 1_000.0_f64;
        let descent = dict.get(b"Descent").and_then(Object::as_number)?.abs() / 1_000.0_f64;
        ((0.2..=2.0).contains(&ascent) && (0.0..=1.0).contains(&descent))
            .then_some((ascent, descent))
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
        depth: usize,
        out: &mut Vec<u8>,
    ) -> Outcome<bool> {
        let action = self.evaluate_string(scope, state, matrices, bytes, depth)?;
        if matches!(action, StringAction::Keep) {
            write_operator(out, op_call.operands, op_call.op_name);
            return Ok(false);
        }
        self.redacted_text_ops = self.redacted_text_ops.saturating_add(1);
        emit_line_prefix(out, spacing, advance);
        let mut items = Vec::new();
        let _modified = push_action(&mut items, state, bytes, action);
        emit_tj_items(out, &items);
        Ok(true)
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
    ) -> bool {
        let Some(frame) = marked.pop() else {
            return false;
        };
        let out = match marked.last_mut() {
            Some(outer) => {
                outer.had_redaction |= frame.had_redaction;
                &mut outer.out
            }
            None => root,
        };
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
        self.write_properties(&frame, scope, out);
        out.extend_from_slice(&frame.out);
        out.extend_from_slice(b"EMC\n");
        frame.had_redaction
    }

    fn evaluate_string(
        &mut self,
        scope: &mut Scope,
        state: &GState,
        matrices: &mut TextMatrices,
        bytes: &[u8],
        depth: usize,
    ) -> Outcome<StringAction> {
        if bytes.is_empty() {
            return Ok(StringAction::Keep);
        }
        let Some(entry) = state.font.as_ref() else {
            self.settle_paint(state.fill, Coverage::Clear, scope, depth)?;
            return if self.targets.is_empty() {
                Ok(StringAction::Keep)
            } else {
                Err(uninspectable("text uses a font that cannot be measured"))
            };
        };
        let mut glyphs: Vec<Glyph> = Vec::new();
        entry.font.decode_codes(bytes, &mut glyphs);
        let lengths = entry
            .font
            .code_lengths(bytes)
            .filter(|lengths| lengths.len() == glyphs.len())
            .ok_or_else(|| uninspectable("text uses a character map that cannot be measured"))?;
        let (hits, pen_x, pen_y) = self.measure_glyph_hits(entry, state, matrices, &glyphs)?;
        matrices.translate(pen_x, pen_y);
        let any_hit = hits.iter().any(|&(hit, _, _)| hit);
        for paint in [state.fill, state.stroke] {
            self.settle_paint(paint, any_hit.into(), scope, depth)?;
        }
        if let Some(type3) = &entry.type3 {
            for (glyph, &(hit, _, _)) in glyphs.iter().zip(&hits) {
                self.settle_glyph(type3, glyph.code, hit.into(), scope, depth)?;
            }
        }
        Ok(classify_string_hits(bytes, &lengths, &hits, pen_x, pen_y))
    }

    fn finish_path(
        &mut self,
        name: &[u8],
        path: PendingPath,
        scope: &mut Scope,
        state: &mut GState,
        depth: usize,
        out: &mut Vec<u8>,
    ) -> Outcome<bool> {
        if path.steps.is_empty() {
            if let Some(clip) = &path.clip {
                write_operator(out, &[], clip);
            }
            write_operator(out, &[], name);
            return Ok(false);
        }
        let bounds = path_bounds(&state.ctm, &path.steps);
        let hit = self.hits(intersection(bounds, state.clip))?;
        if hit && !same_numbers(&path.ctm, &state.ctm) {
            return Err(Failure::invalid(
                "content stream transforms an unfinished path",
            ));
        }
        let (fills, strokes) = match name {
            b"n" => (false, false),
            b"S" | b"s" => (false, true),
            b"F" | b"f" | b"f*" => (true, false),
            _ => (true, true),
        };
        if fills {
            self.settle_paint(state.fill, hit.into(), scope, depth)?;
        }
        if strokes {
            self.settle_paint(
                state.stroke,
                (!self.targets.is_empty()).into(),
                scope,
                depth,
            )?;
        }
        let mut steps = path.steps;
        let mut changed = false;
        for target in self.targets {
            if let Some(remaining) = rect_intersects(bounds, *target)
                .then(|| exclude(&state.ctm, &steps, *target))
                .flatten()
            {
                steps = remaining;
                changed = true;
            }
        }
        if path.clip.is_some() {
            state.clip = intersection(state.clip, bounds);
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
        Ok(changed)
    }

    fn handle_do(
        &mut self,
        operands: &[Operand<'_>],
        scope: &mut Scope,
        state: &GState,
        matrices: &TextMatrices,
        depth: usize,
        out: &mut Vec<u8>,
    ) -> Outcome<bool> {
        let Some(name) = operands.last().and_then(Operand::as_name) else {
            return Ok(false);
        };
        let Some(entry) = scope.lookup(self.document, X_OBJECT, name)? else {
            return Ok(false);
        };
        let resolved = self.document.follow_transient(&entry)?;
        let Object::Stream(stream) = &*resolved else {
            return Ok(false);
        };
        let subtype = name_entry(self.document, &stream.dict, b"Subtype")?;
        let replacement = if subtype == b"Image" {
            let bounds = transformed_bounds(&state.ctm, 0.0_f64, 0.0_f64, 1.0_f64, 1.0_f64);
            let hit = self.hits(bounds)?;
            self.settle_stencil(&stream.dict, hit.into(), scope, state, depth)?;
            let owned = image_objects(self.document, &entry, &stream.dict)?;
            if hit {
                self.ledger.tainted.extend(owned);
                self.redacted_image_ops = self.redacted_image_ops.saturating_add(1);
                let raw = self.document.stream_data(stream);
                Some(self.redact_image(&stream.dict, raw, &state.ctm)?)
            } else {
                self.ledger.painted.extend(owned);
                None
            }
        } else if subtype == b"Form" {
            match self.nested(
                stream,
                entry.as_reference(),
                &scope.chain,
                state.clone(),
                *matrices,
                depth,
            )? {
                Some(rewritten) => self
                    .settle_form(stream, &entry, rewritten, scope)?
                    .map(Some),
                None => Some(None),
            }
        } else if self.targets.is_empty() {
            None
        } else {
            return Err(uninspectable("page paints an unknown kind of XObject"));
        };
        match replacement {
            None => {
                scope.mark(X_OBJECT, name);
                write_operator(out, operands, b"Do");
            }
            Some(Some(reference)) => {
                let prefix = if subtype == b"Image" {
                    "SKRedImg"
                } else {
                    "SKRedForm"
                };
                let value = Object::Ref(reference);
                scope.invoke(self.document, X_OBJECT, prefix, value, b" Do\n", out)?;
            }
            Some(None) => {}
        }
        Ok(replacement.is_some())
    }

    fn handle_graphics_state(
        &mut self,
        operands: &[Operand<'_>],
        scope: &mut Scope,
        state: &mut GState,
        depth: usize,
        out: &mut Vec<u8>,
    ) -> Outcome<bool> {
        let Some(name) = operands.last().and_then(Operand::as_name) else {
            return Ok(false);
        };
        let Some(entry) = scope.lookup(self.document, EXT_G_STATE, name)? else {
            return Ok(false);
        };
        let resolved = self.document.follow(&entry)?;
        let Some(settings) = resolved.as_dict() else {
            return Ok(false);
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
        let mask = match settings.get(b"SMask") {
            Some(value) => self.document.follow(value)?,
            None => Rc::new(Object::Null),
        };
        if let Object::Dict(mask_dict) = &*mask {
            let group = mask_dict.get(b"G").cloned().unwrap_or(Object::Null);
            let group_object = self.document.follow_transient(&group)?;
            let Object::Stream(stream) = &*group_object else {
                return Err(uninspectable("soft mask has no readable group"));
            };
            let mut inner = GState::initial();
            inner.ctm = state.ctm;
            let replacement = match self.nested(
                stream,
                group.as_reference(),
                &scope.chain,
                inner,
                TextMatrices::START,
                depth,
            )? {
                Some(rewritten) => self.settle_form(stream, &group, rewritten, scope)?,
                None => return Ok(true),
            };
            if let Some(reference) = replacement {
                let mut new_mask = mask_dict.clone();
                new_mask.insert(b"G", Object::Ref(reference));
                let mut new_settings = settings.clone();
                new_settings.insert(b"SMask", Object::Dict(new_mask));
                let value = Object::Dict(new_settings);
                scope.invoke(self.document, EXT_G_STATE, "SKRedG", value, b" gs\n", out)?;
                return Ok(true);
            }
        }
        scope.mark(EXT_G_STATE, name);
        write_operator(out, operands, b"gs");
        Ok(false)
    }

    fn handle_inline_image(
        &mut self,
        dict: &Dict,
        raw_image: &[u8],
        scope: &mut Scope,
        state: &GState,
        depth: usize,
        out: &mut Vec<u8>,
    ) -> Outcome<bool> {
        let bounds = transformed_bounds(&state.ctm, 0.0_f64, 0.0_f64, 1.0_f64, 1.0_f64);
        let hit = self.hits(bounds)?;
        let mut normalized = normalize_inline_image_dict(dict);
        self.settle_stencil(&normalized, hit.into(), scope, state, depth)?;
        let space = normalized
            .get(b"ColorSpace")
            .and_then(Object::as_name)
            .map(<[u8]>::to_vec);
        if !hit {
            if let Some(name) = space {
                scope.mark(COLOR_SPACE, &name);
            }
            write_inline_image(out, dict, raw_image);
            return Ok(false);
        }
        if let Some(name) = space
            && let Some(found) = scope.lookup(self.document, COLOR_SPACE, &name)?
        {
            normalized.insert(b"ColorSpace", found);
        }
        self.redacted_image_ops = self.redacted_image_ops.saturating_add(1);
        let decoded = decode_stream(
            &normalized,
            raw_image,
            self.limits.max_decoded_stream_bytes,
            None,
        );
        if let Some(reference) = self.redact_image(&normalized, decoded, &state.ctm)? {
            let value = Object::Ref(reference);
            scope.invoke(self.document, X_OBJECT, "SKRedImg", value, b" Do\n", out)?;
        }
        Ok(true)
    }

    #[expect(
        clippy::too_many_arguments,
        reason = "text operators carry the scope, state, matrices, depth, and output stream"
    )]
    fn handle_text_op(
        &mut self,
        op_call: &TextOp<'_, '_>,
        scope: &mut Scope,
        state: &mut GState,
        matrices: &mut TextMatrices,
        depth: usize,
        scratch: &mut Vec<u8>,
        out: &mut Vec<u8>,
    ) -> Outcome<bool> {
        let operands = op_call.operands;
        if op_call.code == OP_TJ_ARRAY {
            let Some(Operand::Array(items)) = operands.last() else {
                return Ok(false);
            };
            return self.handle_tj_array(items, scope, state, matrices, depth, scratch, out);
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
            return Ok(false);
        };
        self.emit_single_string(
            op_call, scope, state, matrices, bytes, spacing, advance, depth, out,
        )
    }

    #[expect(
        clippy::too_many_arguments,
        reason = "array text carries the scope, state, matrices, depth, and output stream"
    )]
    fn handle_tj_array(
        &mut self,
        items: &[Operand<'_>],
        scope: &mut Scope,
        state: &GState,
        matrices: &mut TextMatrices,
        depth: usize,
        scratch: &mut Vec<u8>,
        out: &mut Vec<u8>,
    ) -> Outcome<bool> {
        let vertical = state
            .font
            .as_ref()
            .is_some_and(|entry| entry.font.is_vertical());
        let mut rebuilt: Vec<TjItem> = Vec::new();
        let mut modified = false;
        for item in items {
            if let Some(bytes) = item.string(scratch) {
                let action = self.evaluate_string(scope, state, matrices, bytes, depth)?;
                modified |= push_action(&mut rebuilt, state, bytes, action);
            } else if let Some(amount) = item.as_number() {
                let shift = -amount / 1_000.0_f64 * state.size;
                if vertical {
                    matrices.translate(0.0, shift);
                } else {
                    matrices.translate(shift * state.scale, 0.0);
                }
                push_tj_number(&mut rebuilt, amount);
            }
        }
        if modified {
            self.redacted_text_ops = self.redacted_text_ops.saturating_add(1);
        }
        emit_tj_items(out, &rebuilt);
        Ok(modified)
    }

    fn hits(&self, bounds: [f64; 4]) -> Outcome<bool> {
        if self.targets.is_empty() {
            return Ok(false);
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

    fn insert_image(
        &mut self,
        source: &Dict,
        image: &DecodedImage,
        mask: Option<ObjRef>,
    ) -> Outcome<ObjRef> {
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
        if let Some(reference) = mask {
            dict.insert(b"SMask", Object::Ref(reference));
        }
        let reference = self.allocator.reserve()?;
        self.changes
            .insert(reference.number, stream_body(dict, encoded));
        Ok(reference)
    }

    fn load_font(&self, object: &Object) -> Outcome<Option<Rc<FontEntry>>> {
        let resolved = self.document.follow_transient(object)?;
        let Some(dict) = resolved.as_dict() else {
            return Ok(None);
        };
        let subtype = name_entry(self.document, dict, b"Subtype")?;
        let is_type3 = subtype == b"Type3";
        if (self.targets.is_empty() && !is_type3)
            || (subtype == b"Type0" && !self.encoding_is_known(dict.get(b"Encoding"), 0)?)
        {
            return Ok(None);
        }
        let font = match Font::load(&Transient(self.document), dict, self.limits) {
            Ok(font) => font,
            Err(failure) if failure.code == FailureCode::LimitExceeded => return Err(failure),
            Err(_) => return Ok(None),
        };
        let type3 = if is_type3 {
            Some(self.load_type3(dict, &font)?)
        } else {
            None
        };
        let (ascent, descent) = self.vertical_metrics(dict);
        Ok(Some(Rc::new(FontEntry {
            ascent,
            descent,
            font,
            type3,
        })))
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

    fn lookup_font(&self, scope: &mut Scope, name: &[u8]) -> Outcome<Option<Rc<FontEntry>>> {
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

    fn measure_glyph_hits(
        &self,
        entry: &FontEntry,
        state: &GState,
        matrices: &TextMatrices,
        glyphs: &[Glyph],
    ) -> Outcome<GlyphHits> {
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
        let mut hits: Vec<(bool, f64, f64)> = Vec::with_capacity(glyphs.len());
        for glyph in glyphs {
            let spacing = state.char_space
                + if glyph.is_word_space {
                    state.word_space
                } else {
                    0.0_f64
                };
            let (bounds, step_x, step_y);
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
                step_x = 0.0_f64;
                step_y = -span + spacing;
            } else {
                let width = glyph.advance * state.size * state.scale;
                bounds = spans(&mapping, pen_x, pen_x + width, line);
                step_x = width + spacing * state.scale;
                step_y = 0.0_f64;
            }
            let mut hit = self.hits(bounds)?;
            if let Some(type3) = &entry.type3
                && !self.targets.is_empty()
                && let Some(drawn) = type3.glyphs.iter().find(|drawn| drawn.code == glyph.code)
            {
                let [x0, y0, x1, y1] = drawn
                    .bounds
                    .ok_or_else(|| uninspectable("Type 3 glyph does not declare its bounds"))?;
                let placement = multiply(
                    &type3.matrix,
                    &multiply(
                        &[
                            state.size * state.scale,
                            0.0_f64,
                            0.0_f64,
                            state.size,
                            pen_x,
                            pen_y + state.rise,
                        ],
                        &mapping,
                    ),
                );
                hit |= self.hits(transformed_bounds(&placement, x0, y0, x1, y1))?;
            }
            hits.push((hit, step_x, step_y));
            pen_x += step_x;
            pen_y += step_y;
        }
        Ok((hits, pen_x, pen_y))
    }

    fn nested(
        &mut self,
        stream: &Stream,
        reference: Option<ObjRef>,
        chain: &[Rc<Object>],
        mut state: GState,
        mut matrices: TextMatrices,
        depth: usize,
    ) -> Outcome<Option<Rewritten>> {
        if reference.is_some_and(|form| self.active.contains(&form)) {
            return Ok(None);
        }
        if depth >= self.max_depth {
            return Err(Failure::limit("form XObjects nest too deeply to redact"));
        }
        let data = content_data(self.document, stream)?;
        state.ctm = multiply(
            &matrix_entry(self.document, &stream.dict, b"Matrix")?,
            &state.ctm,
        );
        if let Some(value) = stream.dict.get(b"BBox")
            && let Some([x0, y0, x1, y1]) = self.document.rect(value)?
        {
            state.clip = intersection(state.clip, transformed_bounds(&state.ctm, x0, y0, x1, y1));
        }
        let resources: Vec<Rc<Object>> = own_resources(self.document, &stream.dict)?
            .into_iter()
            .chain(chain.iter().cloned())
            .collect();
        self.active.extend(reference);
        let outcome = self.rewrite_stream(
            &data,
            resources,
            &mut state,
            &mut matrices,
            depth.saturating_add(1),
        );
        if reference.is_some() {
            let _: Option<ObjRef> = self.active.pop();
        }
        outcome.map(Some)
    }

    fn open_frame(
        &self,
        name: &[u8],
        operands: &[Operand<'_>],
        scope: &Scope,
    ) -> Outcome<MarkedFrame> {
        let mut frame = MarkedFrame::default();
        write_operator(&mut frame.prefix, operands, name);
        if let [.., tag, properties] = operands {
            frame.tag = tag.as_name().unwrap_or(b"Span").to_vec();
            frame.properties = properties.as_dict().cloned();
            if let Some(key) = properties.as_name()
                && let Some(entry) = scope.lookup(self.document, PROPERTIES, key)?
            {
                frame.properties = self.document.follow(&entry)?.as_dict().cloned();
                frame.named = Some((key.to_vec(), entry));
            }
        }
        Ok(frame)
    }

    fn redact_image(
        &mut self,
        dict: &Dict,
        raw: Outcome<Vec<u8>>,
        ctm: &Matrix,
    ) -> Outcome<Option<ObjRef>> {
        let Some(inverse) = invert_matrix(ctm) else {
            return Ok(None);
        };
        if is_axis_aligned_or_quarter_turn(ctm)
            && self.targets.iter().any(|&target| {
                target_unit_bounds(&inverse, target).is_some_and(|[u0, v0, u1, v1]| {
                    (u1 - u0) * (v1 - v0) >= FULL_IMAGE_DROP_COVERAGE
                })
            })
        {
            return Ok(None);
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
                separate = Some((stream.clone(), role));
            }
        }
        let Some(mut decoded) = self.redact_plane(&color, raw, ctm, &inverse, ImageRole::Color)?
        else {
            return Ok(None);
        };
        let mut mask = None;
        if let Some((stream, role)) = separate {
            let data = self.document.stream_data(&stream);
            let Some(plane) = self.redact_plane(&stream.dict, data, ctm, &inverse, role)? else {
                return Ok(None);
            };
            mask = Some(self.insert_image(&stream.dict, &plane, None)?);
        } else if decoded.channels == 4 {
            let alpha = take_channel(&decoded.samples, 3);
            if alpha.iter().any(|value| *value < 255) {
                let plane = DecodedImage {
                    channels: 1,
                    encode_as_jpeg: false,
                    samples: alpha,
                    ..decoded
                };
                mask = Some(self.insert_image(&Dict::default(), &plane, None)?);
            }
        }
        if decoded.channels == 4 {
            decoded.channels = 3;
            decoded.samples = decoded
                .samples
                .as_chunks::<4>()
                .0
                .iter()
                .flat_map(|&[red, green, blue, _]| [red, green, blue])
                .collect();
        }
        drop_key(&mut color, b"Matte");
        self.insert_image(&color, &decoded, mask).map(Some)
    }

    fn redact_plane(
        &self,
        dict: &Dict,
        raw: Outcome<Vec<u8>>,
        ctm: &Matrix,
        inverse: &Matrix,
        role: ImageRole,
    ) -> Outcome<Option<DecodedImage>> {
        let data = match raw {
            Ok(data) => data,
            Err(failure) if failure.code == FailureCode::LimitExceeded => return Err(failure),
            Err(_) => return Ok(None),
        };
        let Some(mut decoded) = decode_image_for_redaction(self.document, dict, &data, self.limits)
        else {
            return Ok(None);
        };
        let redacted_fraction = black_out_image_pixels(
            &mut decoded.samples,
            decoded.width,
            decoded.height,
            decoded.channels,
            ctm,
            inverse,
            self.targets,
        );
        if redacted_fraction >= FULL_IMAGE_DROP_COVERAGE {
            return Ok(None);
        }
        if role != ImageRole::Color && decoded.channels != 1 {
            if decoded.channels != 4 {
                return Ok(None);
            }
            let channel = if role == ImageRole::Stencil { 3 } else { 0 };
            decoded.samples = take_channel(&decoded.samples, channel);
            decoded.channels = 1;
        }
        Ok(Some(decoded))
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
        chain: Vec<Rc<Object>>,
        state: &mut GState,
        matrices: &mut TextMatrices,
        depth: usize,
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
        let mut changed = false;
        let mut lexer = ContentLexer::new(data);
        while let Some(step) = lexer.operator(&mut operands, MAX_OPERANDS) {
            let name = step?;
            let code = op(name);
            let frames = marked.len();
            let out = marked
                .last_mut()
                .map_or(&mut root_out, |frame| &mut frame.out);
            let did_change = match code {
                OP_END_IMAGE => match lexer.take_inline_image() {
                    Some((dict, raw_image)) => {
                        self.handle_inline_image(&dict, raw_image, &mut scope, state, depth, out)?
                    }
                    None => false,
                },
                OP_SAVE => {
                    if stack.len() >= max_stack {
                        return Err(Failure::limit("graphics states nest too deeply to redact"));
                    }
                    stack.push(state.clone());
                    out.extend_from_slice(b"q\n");
                    false
                }
                OP_RESTORE => {
                    if let Some(previous) = stack.pop() {
                        *state = previous;
                        out.extend_from_slice(b"Q\n");
                    }
                    false
                }
                OP_BDC | OP_BMC | OP_DP => {
                    if frames >= max_stack {
                        return Err(Failure::limit("marked content nests too deeply to redact"));
                    }
                    let mut frame = self.open_frame(name, &operands, &scope)?;
                    if code == OP_DP {
                        frame.had_redaction = !self.targets.is_empty();
                        self.write_properties(&frame, &mut scope, out);
                    } else {
                        marked.push(frame);
                    }
                    false
                }
                OP_EMC => self.end_frame(&mut marked, &mut scope, &mut root_out),
                OP_DO => self.handle_do(&operands, &mut scope, state, matrices, depth, out)?,
                OP_GS => self.handle_graphics_state(&operands, &mut scope, state, depth, out)?,
                OP_TJ | OP_TJ_ARRAY | OP_QUOTE | OP_DQUOTE => {
                    let op_call = TextOp {
                        code,
                        op_name: name,
                        operands: &operands,
                    };
                    self.handle_text_op(
                        &op_call,
                        &mut scope,
                        state,
                        matrices,
                        depth,
                        &mut scratch,
                        out,
                    )?
                }
                OP_MOVE | OP_LINE | OP_CURVE | OP_CURVE_FROM | OP_CURVE_TO | OP_CLOSE | OP_RECT => {
                    path.push(code, &operands, &state.ctm);
                    false
                }
                OP_CLIP | OP_CLIP_EVEN_ODD => {
                    path.clip = Some(name.to_vec());
                    false
                }
                _ if matches!(
                    name,
                    b"S" | b"s" | b"f" | b"F" | b"f*" | b"B" | b"B*" | b"b" | b"b*" | b"n"
                ) =>
                {
                    self.finish_path(name, mem::take(&mut path), &mut scope, state, depth, out)?
                }
                _ => {
                    self.update_state(name, &operands, &mut scope, state, matrices)?;
                    write_operator(out, &operands, name);
                    false
                }
            };
            if did_change {
                changed = true;
                if let Some(frame) = marked.last_mut() {
                    frame.had_redaction = true;
                }
            }
        }
        while !marked.is_empty() {
            let _: bool = self.end_frame(&mut marked, &mut scope, &mut root_out);
        }
        for _ in &stack {
            root_out.extend_from_slice(b"Q\n");
        }
        Ok(Rewritten {
            bytes: root_out,
            changed,
            scope,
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
        if !rewritten.changed || self.targets.is_empty() {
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
        let reference = self.allocator.reserve()?;
        self.changes
            .insert(reference.number, flate_body(dict, &rewritten.bytes));
        Ok(Some(reference))
    }

    fn settle_glyph(
        &mut self,
        type3: &Type3,
        code: u32,
        coverage: Coverage,
        scope: &mut Scope,
        depth: usize,
    ) -> Outcome<()> {
        let Some(glyph) = type3.glyphs.iter().find(|glyph| glyph.code == code) else {
            return Ok(());
        };
        let seen = if coverage == Coverage::Covered {
            &self.ledger.tainted
        } else {
            &self.ledger.painted
        };
        if type3.resources.is_some() && seen.contains(&glyph.procedure.number) {
            return Ok(());
        }
        let chain: Vec<Rc<Object>> = type3
            .resources
            .iter()
            .chain(&scope.chain)
            .cloned()
            .collect();
        let targets: &[[f64; 4]] = if coverage == Coverage::Covered {
            &[EVERYWHERE]
        } else {
            &[]
        };
        self.visit(glyph.procedure, targets, &chain, scope, depth)
    }

    fn settle_paint(
        &mut self,
        paint: Paint,
        coverage: Coverage,
        scope: &mut Scope,
        depth: usize,
    ) -> Outcome<()> {
        match paint {
            Paint::Plain => Ok(()),
            Paint::Tiling(reference) if coverage == Coverage::Clear => {
                if self.ledger.painted.contains(&reference.number) {
                    return Ok(());
                }
                let chain = scope.chain.clone();
                self.visit(reference, &[], &chain, scope, depth)
            }
            Paint::Opaque if coverage == Coverage::Clear => Ok(()),
            Paint::Opaque | Paint::Tiling(_) => Err(uninspectable(
                "a pattern or mesh paints inside a redaction rectangle",
            )),
        }
    }

    fn settle_stencil(
        &mut self,
        dict: &Dict,
        coverage: Coverage,
        scope: &mut Scope,
        state: &GState,
        depth: usize,
    ) -> Outcome<()> {
        if is_stencil(self.document, dict)? {
            self.settle_paint(state.fill, coverage, scope, depth)?;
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
            Paint::Plain
        } else {
            Paint::Opaque
        })
    }

    fn spare_annotations(&mut self, annotations: &Object) -> Outcome<()> {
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
                let object = self.document.follow_transient(&Object::Ref(reference))?;
                if object
                    .as_stream()
                    .is_some_and(|stream| stream.dict.get(b"BBox").is_some())
                {
                    let mut scope = Scope::new(Vec::new());
                    self.visit(reference, &[], &[], &mut scope, 0)?;
                } else {
                    let _: bool = self.ledger.painted.insert(number);
                }
            }
        }
        Ok(())
    }

    fn update_color(
        &self,
        name: &[u8],
        operands: &[Operand<'_>],
        scope: &mut Scope,
        state: &mut GState,
    ) -> Outcome<()> {
        let paint = match name {
            b"cs" | b"CS" => {
                scope.mark_operand(COLOR_SPACE, operands);
                Paint::Plain
            }
            b"scn" | b"SCN" => self.resolve_paint(operands, scope)?,
            _ => Paint::Plain,
        };
        if name.first().is_some_and(u8::is_ascii_uppercase) {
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
                    matrices.tm = matrix;
                    matrices.tlm = matrix;
                }
            }
            (OP_TSTAR, _) => matrices.line_move(0.0, -state.leading),
            (OP_SHADE, _) => {
                scope.mark_operand(SHADING, operands);
                let entry = match operands.last().and_then(Operand::as_name) {
                    Some(shading) => scope.lookup(self.document, SHADING, shading)?,
                    None => None,
                };
                if entry.is_some() && self.hits(state.clip)? {
                    let paint = self.shading_paint(entry.as_ref())?;
                    self.settle_paint(paint, Coverage::Covered, scope, 0)?;
                }
            }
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

    fn vertical_metrics(&self, font: &Dict) -> (f64, f64) {
        if let Some(metrics) = font
            .get(b"FontDescriptor")
            .and_then(|descriptor| self.descriptor_metrics(descriptor))
        {
            return metrics;
        }
        let descendant = font
            .get(b"DescendantFonts")
            .and_then(|object| self.document.follow_transient(object).ok())
            .and_then(|resolved| {
                let first = resolved.as_array().and_then(|items| items.first())?;
                self.document.follow_transient(first).ok()
            });
        if let Some(metrics) = descendant
            .as_deref()
            .and_then(Object::as_dict)
            .and_then(|dict| dict.get(b"FontDescriptor"))
            .and_then(|descriptor| self.descriptor_metrics(descriptor))
        {
            return metrics;
        }
        let bold = font
            .get(b"BaseFont")
            .and_then(Object::as_name)
            .is_some_and(|name| name.windows(4).any(|window| window == b"Bold"));
        if bold {
            (BOLD_ASCENT, BOLD_DESCENT)
        } else {
            (DEFAULT_ASCENT, DEFAULT_DESCENT)
        }
    }

    fn visit(
        &mut self,
        reference: ObjRef,
        targets: &'static [[f64; 4]],
        chain: &[Rc<Object>],
        scope: &mut Scope,
        depth: usize,
    ) -> Outcome<()> {
        let keeps = targets.is_empty();
        let ledger = if keeps {
            &mut self.ledger.painted
        } else {
            &mut self.ledger.tainted
        };
        let _: bool = ledger.insert(reference.number);
        let object = self.document.follow_transient(&Object::Ref(reference))?;
        let Some(stream) = object.as_stream() else {
            return Ok(());
        };
        let outer = mem::replace(&mut self.targets, targets);
        let counts = (self.redacted_image_ops, self.redacted_text_ops);
        let outcome = self.nested(
            stream,
            Some(reference),
            chain,
            GState::initial(),
            TextMatrices::START,
            depth,
        );
        self.targets = outer;
        (self.redacted_image_ops, self.redacted_text_ops) = counts;
        if let Some(rewritten) = outcome?
            && keeps
        {
            scope.adopt(self.document, rewritten.scope)?;
        }
        Ok(())
    }

    fn write_properties(&mut self, frame: &MarkedFrame, scope: &mut Scope, out: &mut Vec<u8>) {
        if frame.had_redaction
            && let Some(properties) = &frame.properties
            && !is_optional_content(properties)
        {
            let mut kept = properties.clone();
            keep_only(&mut kept, &PROPERTY_KEYS);
            kept.entries.retain(|(_, value)| !value.is_ref());
            if kept != *properties {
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
                return;
            }
        }
        if let Some((name, entry)) = &frame.named {
            scope.mark(PROPERTIES, name);
            self.ledger
                .painted
                .extend(entry.as_reference().map(|reference| reference.number));
        }
        out.extend_from_slice(&frame.prefix);
    }
}

type GlyphHits = (Vec<(bool, f64, f64)>, f64, f64);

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
    let mut context = PageContext {
        affected: HashSet::new(),
        allocator: Allocator::new(&document),
        changes: Changes::default(),
        document: &document,
        fields: HashSet::new(),
        image_ops: 0,
        label_font: None,
        ledger: Ledger::default(),
        limits,
        redacted: Vec::new(),
        strip_metadata: request.strip_metadata,
        structure: HashSet::new(),
        text_ops: 0,
    };
    let mut redacted_pages = 0_u64;
    for (page, targets) in pages.iter().zip(&grouped) {
        if !targets.is_empty() {
            redacted_pages = redacted_pages.saturating_add(1);
            context.redact_page(page, targets, request, label.as_deref())?;
        }
    }
    if redacted_pages > 0 {
        context.redact_catalog()?;
        let mut clean = HashSet::new();
        for page in &pages {
            context.spare_page(page, &mut clean)?;
        }
    }
    if redacted_pages > 0 || request.strip_metadata {
        context.sweep()?;
    }
    let output = rewrite(&document, &context.changes, Packing::Classic)?;
    Ok(RedactionReport {
        bytes: output,
        redacted_image_ops: context.image_ops,
        redacted_pages,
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

fn apply_point(matrix: &Matrix, x: f64, y: f64) -> (f64, f64) {
    let [a, b, c, d, e, f] = *matrix;
    (x * a + y * c + e, x * b + y * d + f)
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

fn classify_string_hits(
    bytes: &[u8],
    lengths: &[usize],
    hits: &[(bool, f64, f64)],
    pen_x: f64,
    pen_y: f64,
) -> StringAction {
    if !hits.iter().any(|&(hit, _, _)| hit) {
        return StringAction::Keep;
    }
    let mut segments: Vec<TextSegment> = Vec::new();
    let mut rest = bytes;
    for (&(hit, step_x, step_y), length) in hits.iter().zip(lengths) {
        let (code, after) = rest.split_at(rest.len().min(*length));
        rest = after;
        let kept = if hit { &[][..] } else { code };
        if let Some(last) = segments.last_mut()
            && last.kept != hit
        {
            last.bytes.extend_from_slice(kept);
            last.step_x += step_x;
            last.step_y += step_y;
        } else {
            segments.push(TextSegment {
                bytes: kept.to_vec(),
                kept: !hit,
                step_x,
                step_y,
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

fn drop_key(dict: &mut Dict, name: &[u8]) {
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

fn find_entry(
    document: &Document<'_>,
    chain: &[Rc<Object>],
    tag: u8,
    name: &[u8],
) -> Outcome<Option<Object>> {
    for source in chain {
        if let Some(entries) = category(document, source, tag)?
            && let Some(value) = entries.as_dict().and_then(|dict| dict.get(name))
        {
            return Ok(Some(value.clone()));
        }
    }
    Ok(None)
}

fn flate_body(mut dict: Dict, bytes: &[u8]) -> Body {
    dict.insert(b"Filter", Object::Name(b"FlateDecode".to_vec()));
    stream_body(dict, zlib_compress(bytes))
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

fn group_targets(targets: &[PageRedaction], page_count: usize) -> Outcome<Vec<Vec<[f64; 4]>>> {
    let mut grouped = vec![Vec::new(); page_count];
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
            slot.push(normalized);
        }
    }
    Ok(grouped)
}

fn helvetica_font_dict() -> Dict {
    let mut dict = Dict::default();
    dict.insert(b"Type", Object::Name(b"Font".to_vec()));
    dict.insert(b"Subtype", Object::Name(b"Type1".to_vec()));
    dict.insert(b"BaseFont", Object::Name(b"Helvetica".to_vec()));
    dict.insert(b"Encoding", Object::Name(b"WinAnsiEncoding".to_vec()));
    dict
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
        let is_image = object.as_stream().is_some_and(|stream| {
            stream.dict.get(b"Width").is_some() && stream.dict.get(b"Height").is_some()
        });
        if is_image {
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

fn invert_matrix(matrix: &Matrix) -> Option<Matrix> {
    let [a, b, c, d, e, f] = *matrix;
    let det = a * d - b * c;
    if !det.is_finite() || det.abs() <= MIN_SCALE {
        return None;
    }
    Some([
        d / det,
        -b / det,
        -c / det,
        a / det,
        (c * f - d * e) / det,
        (b * e - a * f) / det,
    ])
}

fn is_axis_aligned_or_quarter_turn(matrix: &Matrix) -> bool {
    let [a, b, c, d, _, _] = *matrix;
    (b.abs() <= MIN_SCALE && c.abs() <= MIN_SCALE) || (a.abs() <= MIN_SCALE && d.abs() <= MIN_SCALE)
}

fn is_document_node(dict: &Dict) -> bool {
    matches!(
        dict.get(b"Type").and_then(Object::as_name),
        Some(b"Page" | b"Pages" | b"Catalog" | b"StructTreeRoot" | b"StructElem")
    )
}

fn is_optional_content(dict: &Dict) -> bool {
    matches!(
        dict.get(b"Type").and_then(Object::as_name),
        Some(b"OCG" | b"OCMD")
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

fn page_parts(document: &Document<'_>, page: &Page) -> Outcome<Vec<Object>> {
    let Some(entry) = page.dict.get(b"Contents") else {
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

fn target_unit_bounds(inverse: &Matrix, target: [f64; 4]) -> Option<[f64; 4]> {
    let corners = [
        apply_point(inverse, target[0], target[1]),
        apply_point(inverse, target[2], target[1]),
        apply_point(inverse, target[0], target[3]),
        apply_point(inverse, target[2], target[3]),
    ];
    let mut u0 = f64::INFINITY;
    let mut v0 = f64::INFINITY;
    let mut u1 = f64::NEG_INFINITY;
    let mut v1 = f64::NEG_INFINITY;
    for (unit_x, unit_y) in corners {
        if !(unit_x.is_finite() && unit_y.is_finite()) {
            return None;
        }
        u0 = u0.min(unit_x);
        v0 = v0.min(unit_y);
        u1 = u1.max(unit_x);
        v1 = v1.max(unit_y);
    }
    let cu0 = u0.clamp(0.0_f64, 1.0_f64);
    let cv0 = v0.clamp(0.0_f64, 1.0_f64);
    let cu1 = u1.clamp(0.0_f64, 1.0_f64);
    let cv1 = v1.clamp(0.0_f64, 1.0_f64);
    (cu1 > cu0 && cv1 > cv0).then_some([cu0, cv0, cu1, cv1])
}

#[cold]
#[inline(never)]
fn uninspectable(message: &'static str) -> Failure {
    Failure::new(FailureCode::UnsupportedFeature, message)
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
    let (filter, parms) = image_filter(&Transient(document), dict);
    if filter.as_deref() == Some(b"DCTDecode") {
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
    if filter.is_none()
        && !is_image_mask
        && dict.get(b"Decode").is_none()
        && dict.get(b"Mask").is_none()
        && dict.get(b"Matte").is_none()
        && integer_entry(document, dict, b"BitsPerComponent").unwrap_or(8) == 8
    {
        let space = dict
            .get(b"ColorSpace")
            .and_then(|value| document.follow_transient(value).ok());
        let direct_channels = match space.as_deref().and_then(Object::as_name) {
            Some(b"DeviceGray" | b"G") => Some(1_usize),
            Some(b"DeviceRGB" | b"RGB") => Some(3_usize),
            _ => None,
        };
        if let Some(channels) = direct_channels {
            let expected = width_usize
                .checked_mul(height_usize)?
                .checked_mul(channels)?;
            if raw.len() == expected {
                return Some(DecodedImage {
                    channels,
                    encode_as_jpeg: false,
                    height,
                    samples: raw.to_vec(),
                    width,
                });
            }
        }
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
        filter: filter.as_deref(),
        parms: parms.as_ref(),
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

fn black_out_image_pixels(
    samples: &mut [u8],
    width: u32,
    height: u32,
    channels: usize,
    ctm: &Matrix,
    inverse: &Matrix,
    hitting: &[[f64; 4]],
) -> f64 {
    let img_w = widen(width);
    let img_h = widen(height);
    let total = img_w.saturating_mul(img_h);
    if total == 0 || channels == 0 {
        return 1.0_f64;
    }
    let width_f = f64::from(width);
    let height_f = f64::from(height);
    let aligned = is_axis_aligned_or_quarter_turn(ctm);
    let mut mask = vec![false; total];
    let mut count = 0_usize;
    for &target in hitting {
        let Some([u0, v0, u1, v1]) = target_unit_bounds(inverse, target) else {
            continue;
        };
        let col_start = f64_to_usize((u0 * width_f).floor()).min(img_w);
        let col_end = f64_to_usize((u1 * width_f).ceil()).min(img_w);
        let row_start = f64_to_usize(((1.0_f64 - v1) * height_f).floor()).min(img_h);
        let row_end = f64_to_usize(((1.0_f64 - v0) * height_f).ceil()).min(img_h);
        for row in row_start..row_end {
            let row_base = row.saturating_mul(img_w);
            let pv0 = 1.0_f64 - usize_to_f64(row.saturating_add(1)) / height_f;
            let pv1 = 1.0_f64 - usize_to_f64(row) / height_f;
            for col in col_start..col_end {
                let pu0 = usize_to_f64(col) / width_f;
                let pu1 = usize_to_f64(col.saturating_add(1)) / width_f;
                if !aligned && !rect_intersects(transformed_bounds(ctm, pu0, pv0, pu1, pv1), target)
                {
                    continue;
                }
                let index = row_base.saturating_add(col);
                if let Some(slot) = mask.get_mut(index)
                    && !*slot
                {
                    *slot = true;
                    count = count.saturating_add(1);
                }
                let offset = index.saturating_mul(channels);
                if let Some(pixel) = samples.get_mut(offset..offset.saturating_add(channels)) {
                    pixel.fill(0);
                    if channels == 4
                        && let Some(alpha) = pixel.get_mut(3)
                    {
                        *alpha = 255;
                    }
                }
            }
        }
    }
    usize_to_f64(count) / usize_to_f64(total)
}

fn normalize_inline_image_dict(inline: &Dict) -> Dict {
    let mut out = Dict::default();
    for (key, value) in &inline.entries {
        let expanded_key: &[u8] = match key.as_slice() {
            b"BPC" => b"BitsPerComponent",
            b"CS" => b"ColorSpace",
            b"D" => b"Decode",
            b"DP" => b"DecodeParms",
            b"F" => b"Filter",
            b"H" => b"Height",
            b"IM" => b"ImageMask",
            b"W" => b"Width",
            other => other,
        };
        let expanded_val = match (expanded_key, value) {
            (b"ColorSpace", Object::Name(name)) => Object::Name(match name.as_slice() {
                b"G" => b"DeviceGray".to_vec(),
                b"RGB" => b"DeviceRGB".to_vec(),
                b"CMYK" => b"DeviceCMYK".to_vec(),
                _ => name.clone(),
            }),
            (b"Filter", Object::Name(name)) => Object::Name(match name.as_slice() {
                b"AHx" => b"ASCIIHexDecode".to_vec(),
                b"A85" => b"ASCII85Decode".to_vec(),
                b"LZW" => b"LZWDecode".to_vec(),
                b"Fl" => b"FlateDecode".to_vec(),
                b"RL" => b"RunLengthDecode".to_vec(),
                b"CCF" => b"CCITTFaxDecode".to_vec(),
                b"DCT" => b"DCTDecode".to_vec(),
                _ => name.clone(),
            }),
            _ => value.clone(),
        };
        out.insert(expanded_key, expanded_val);
    }
    out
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

pub(crate) fn write_inline_image(out: &mut Vec<u8>, dict: &Dict, data: &[u8]) {
    out.extend_from_slice(b"BI\n");
    for (key, value) in &dict.entries {
        push_name(out, key);
        out.push(b' ');
        serialize(out, value, &Object::Ref);
        out.push(b'\n');
    }
    out.extend_from_slice(b"ID\n");
    out.extend_from_slice(data);
    out.extend_from_slice(b"\nEI\n");
}

fn write_literal_string(out: &mut Vec<u8>, bytes: &[u8]) {
    out.push(b'(');
    for &byte in bytes {
        match byte {
            b'\\' => out.extend_from_slice(b"\\\\"),
            b'(' => out.extend_from_slice(b"\\("),
            b')' => out.extend_from_slice(b"\\)"),
            b'\r' => out.extend_from_slice(b"\\r"),
            b'\n' => out.extend_from_slice(b"\\n"),
            other => out.push(other),
        }
    }
    out.push(b')');
}

fn write_operand(out: &mut Vec<u8>, operand: &Operand<'_>) {
    match operand {
        Operand::Null => out.extend_from_slice(b"null"),
        Operand::Bool(value) => out.extend_from_slice(if *value { b"true" } else { b"false" }),
        Operand::Integer(value) => write_signed(out, *value),
        Operand::Real(value) => write_real(out, *value),
        Operand::Name(name) => push_name(out, name),
        Operand::Literal(bytes) => write_literal_string(out, bytes),
        Operand::Hex(raw) => {
            out.push(b'<');
            out.extend_from_slice(raw);
            out.push(b'>');
        }
        Operand::Array(items) => {
            out.push(b'[');
            for (index, item) in items.iter().enumerate() {
                if index > 0 {
                    out.push(b' ');
                }
                write_operand(out, item);
            }
            out.push(b']');
        }
        Operand::Object(object) => serialize(out, object, &Object::Ref),
    }
}

pub(crate) fn write_operator(out: &mut Vec<u8>, operands: &[Operand<'_>], name: &[u8]) {
    for operand in operands {
        write_operand(out, operand);
        out.push(b' ');
    }
    out.extend_from_slice(name);
    out.push(b'\n');
}

pub(crate) fn write_real(out: &mut Vec<u8>, value: f64) {
    let mut formatted = Vec::with_capacity(24);
    serialize(&mut formatted, &Object::Real(value), &Object::Ref);
    out.extend_from_slice(&formatted);
}

fn write_signed(out: &mut Vec<u8>, value: i64) {
    if value < 0 {
        out.push(b'-');
    }
    push_unsigned(out, value.unsigned_abs());
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::document::inspect;
    use crate::inspection::{Graphics, InspectOptions};
    use crate::test_pdf::{PageSpec, build, document as build_doc, page, stream_object, text};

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
}
