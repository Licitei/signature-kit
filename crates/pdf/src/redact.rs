use alloc::collections::VecDeque;
use alloc::rc::Rc;
use std::collections::{HashMap, HashSet};

use crate::deflate::zlib_compress;
use crate::display::{Matrix, multiply};
use crate::document::{Document, Page, Transient};
use crate::failure::{Failure, FailureCode, Outcome};
use crate::font::{Font, Glyph};
use crate::inspection::Limits;
use crate::num::widen;
use crate::object::{Dict, ObjRef, Object, Resolver as _, Stream};
use crate::revision::contains_signature;
use crate::syntax::{ContentLexer, Operand, is_delimiter, is_whitespace};
use crate::text::tail_numbers;
use crate::write::{Body, Changes, Packing, push_unsigned, rewrite, serialize};

const BOLD_ASCENT: f64 = 0.962;
const BOLD_DESCENT: f64 = 0.227;
const DEFAULT_ASCENT: f64 = 0.945;
const DEFAULT_DESCENT: f64 = 0.224;
const HEX_UPPER: &[u8; 16] = b"0123456789ABCDEF";
const IDENTITY: Matrix = [1.0, 0.0, 0.0, 1.0, 0.0, 0.0];
const MAX_FORM_DEPTH: usize = 24;
const MAX_NAME_TRIES: usize = 10_000;
const MAX_OPERANDS: usize = 4_096;
const MIN_SCALE: f64 = 1e-9;
const OP_BDC: u32 = op(b"BDC");
const OP_BMC: u32 = op(b"BMC");
const OP_BT: u32 = op(b"BT");
const OP_CM: u32 = op(b"cm");
const OP_DO: u32 = op(b"Do");
const OP_DQUOTE: u32 = op(b"\"");
const OP_EMC: u32 = op(b"EMC");
const OP_END_IMAGE: u32 = op(b"EI");
const OP_GS: u32 = op(b"gs");
const OP_QUOTE: u32 = op(b"'");
const OP_RESTORE: u32 = op(b"Q");
const OP_SAVE: u32 = op(b"q");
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

#[derive(Clone, Debug, PartialEq)]
#[expect(
    clippy::exhaustive_structs,
    reason = "page redaction targets are a closed contract for the redaction API"
)]
pub struct PageRedaction {
    pub page_index: u32,
    pub rects: Vec<[f64; 4]>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
#[expect(
    clippy::exhaustive_structs,
    reason = "redaction reports are a closed contract for the redaction API"
)]
pub struct RedactionReport {
    pub bytes: Vec<u8>,
    pub redacted_image_ops: u64,
    pub redacted_pages: u64,
    pub redacted_text_ops: u64,
}

#[derive(Clone, Debug, PartialEq)]
#[expect(
    clippy::exhaustive_structs,
    reason = "redaction requests are a closed contract for the redaction API"
)]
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
}

#[derive(Clone)]
struct GState {
    char_space: f64,
    ctm: Matrix,
    font: Option<Rc<FontEntry>>,
    leading: f64,
    rise: f64,
    scale: f64,
    size: f64,
    word_space: f64,
}

impl GState {
    const fn initial() -> Self {
        Self {
            char_space: 0.0,
            ctm: IDENTITY,
            font: None,
            leading: 0.0,
            rise: 0.0,
            scale: 1.0,
            size: 0.0,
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
    fn line_move(&mut self, tx: f64, ty: f64) {
        self.tlm = multiply(&[1.0_f64, 0.0_f64, 0.0_f64, 1.0_f64, tx, ty], &self.tlm);
        self.tm = self.tlm;
    }

    fn translate(&mut self, tx: f64, ty: f64) {
        let [a, b, c, d, e, f] = self.tm;
        self.tm = [a, b, c, d, e + tx * a + ty * c, f + tx * b + ty * d];
    }
}

struct MarkedFrame {
    had_redaction: bool,
    has_actual_text: bool,
    out: Vec<u8>,
    tag: Vec<u8>,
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

struct RewriteOutcome {
    bytes: Vec<u8>,
    changed: bool,
    updated_resources: Option<Dict>,
}

struct ScopeResources {
    added_xobjects: Vec<(Vec<u8>, ObjRef)>,
    fonts: HashMap<Vec<u8>, Option<Rc<FontEntry>>>,
    kept_xobjects: HashSet<Vec<u8>>,
    removed_xobjects: HashSet<Vec<u8>>,
    resources: Rc<Object>,
    xobject_counter: usize,
}

impl ScopeResources {
    fn finalize(&self, document: &Document<'_>) -> Option<Dict> {
        let pruned: Vec<&Vec<u8>> = self
            .removed_xobjects
            .iter()
            .filter(|name| !self.kept_xobjects.contains(*name))
            .collect();
        if self.added_xobjects.is_empty() && pruned.is_empty() {
            return None;
        }
        let mut resources = self.resources.as_dict().cloned().unwrap_or_default();
        let mut xobjects = resources
            .get(b"XObject")
            .and_then(|value| document.follow(value).ok())
            .and_then(|resolved| resolved.as_dict().cloned())
            .unwrap_or_default();
        for name in pruned {
            xobjects
                .entries
                .retain(|(key, _)| key.as_slice() != name.as_slice());
        }
        for (name, reference) in &self.added_xobjects {
            xobjects.insert(name, Object::Ref(*reference));
        }
        resources.insert(b"XObject", Object::Dict(xobjects));
        Some(resources)
    }

    fn new(resources: Rc<Object>) -> Self {
        Self {
            added_xobjects: Vec::new(),
            fonts: HashMap::new(),
            kept_xobjects: HashSet::new(),
            removed_xobjects: HashSet::new(),
            resources,
            xobject_counter: 0,
        }
    }

    fn unique_xobject_name(&mut self, document: &Document<'_>) -> Outcome<Vec<u8>> {
        let existing = self
            .resources
            .as_dict()
            .and_then(|dict| dict.get(b"XObject"))
            .and_then(|value| document.follow(value).ok());
        let existing_dict = existing.as_deref().and_then(Object::as_dict);
        for _ in 0..MAX_NAME_TRIES {
            let candidate = format!("SKRedForm{}", self.xobject_counter).into_bytes();
            self.xobject_counter = self.xobject_counter.saturating_add(1);
            let in_existing = existing_dict.is_some_and(|dict| dict.get(&candidate).is_some());
            let in_added = self
                .added_xobjects
                .iter()
                .any(|(name, _)| name == &candidate);
            if !in_existing && !in_added {
                return Ok(candidate);
            }
        }
        Err(Failure::limit("unable to allocate unique XObject name"))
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

struct PageContext<'call, 'data> {
    allocator: &'call mut Allocator,
    changes: &'call mut Changes,
    document: &'call Document<'data>,
    fill_color: [f64; 3],
    label: Option<&'call [u8]>,
    label_font: &'call mut Option<ObjRef>,
    limits: &'call Limits,
}

struct Rewriter<'doc, 'data> {
    active: Vec<ObjRef>,
    allocator: &'doc mut Allocator,
    budget: usize,
    changes: &'doc mut Changes,
    document: &'doc Document<'data>,
    limits: &'doc Limits,
    max_depth: usize,
    redacted_image_ops: u64,
    redacted_text_ops: u64,
    targets: &'doc [[f64; 4]],
}

impl Rewriter<'_, '_> {
    fn apply_ext_gstate(
        &self,
        operands: &[Operand<'_>],
        scope: &mut ScopeResources,
        state: &mut GState,
    ) {
        let Some(key) = operands.last().and_then(Operand::as_name) else {
            return;
        };
        let Some(ext_obj) = scope
            .resources
            .as_dict()
            .and_then(|dict| dict.get(b"ExtGState"))
            .and_then(|value| self.document.follow(value).ok())
        else {
            return;
        };
        let Some(entry) = ext_obj.as_dict().and_then(|dict| dict.get(key)) else {
            return;
        };
        let Ok(resolved) = self.document.follow(entry) else {
            return;
        };
        let Some(gs) = resolved.as_dict() else {
            return;
        };
        if let Some(Object::Array(items)) = gs.get(b"Font") {
            let name = items
                .len()
                .checked_sub(2)
                .and_then(|index| items.get(index))
                .and_then(Object::as_name);
            let size = items.last().and_then(Object::as_number);
            self.set_font(name, size, scope, state);
        }
    }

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
        state: &GState,
        matrices: &mut TextMatrices,
        bytes: &[u8],
        spacing: Option<[f64; 2]>,
        advance: LineAdvance,
        out: &mut Vec<u8>,
    ) -> bool {
        match self.evaluate_string(state, matrices, bytes) {
            StringAction::Keep => {
                write_operator(out, op_call.operands, op_call.op_name);
                false
            }
            StringAction::StripAll { step_x, step_y } => {
                self.redacted_text_ops = self.redacted_text_ops.saturating_add(1);
                emit_line_prefix(out, spacing, advance);
                emit_text_advance(out, state, step_x, step_y);
                true
            }
            StringAction::Replace(segments) => {
                self.redacted_text_ops = self.redacted_text_ops.saturating_add(1);
                emit_line_prefix(out, spacing, advance);
                emit_segments_as_tj_array(out, state, &segments);
                true
            }
        }
    }

    fn evaluate_string(
        &self,
        state: &GState,
        matrices: &mut TextMatrices,
        bytes: &[u8],
    ) -> StringAction {
        let Some(entry) = state.font.as_ref() else {
            let origin = apply_point(&multiply(&matrices.tm, &state.ctm), 0.0, 0.0);
            let hit = self
                .targets
                .iter()
                .any(|target| rect_intersects([origin.0, origin.1, origin.0, origin.1], *target));
            return if hit {
                StringAction::StripAll {
                    step_x: 0.0,
                    step_y: 0.0,
                }
            } else {
                StringAction::Keep
            };
        };
        let mut glyphs: Vec<Glyph> = Vec::new();
        let mut decoded = String::new();
        entry.font.decode(bytes, &mut glyphs, &mut decoded);
        let (hits, pen_x, pen_y) =
            measure_glyph_hits(entry, state, matrices, &glyphs, self.targets);
        matrices.translate(pen_x, pen_y);
        classify_string_hits(bytes, &hits, pen_x, pen_y)
    }

    fn handle_do(
        &mut self,
        operands: &[Operand<'_>],
        scope: &mut ScopeResources,
        state: &GState,
        matrices: &TextMatrices,
        depth: usize,
        out: &mut Vec<u8>,
    ) -> Outcome<bool> {
        let Some(name) = operands.last().and_then(Operand::as_name) else {
            write_operator(out, operands, b"Do");
            return Ok(false);
        };
        let Some(entry) = scope
            .resources
            .as_dict()
            .and_then(|dict| dict.get(b"XObject"))
            .and_then(|value| self.document.follow(value).ok())
            .and_then(|xobjects| xobjects.as_dict().and_then(|dict| dict.get(name)).cloned())
        else {
            write_operator(out, operands, b"Do");
            return Ok(false);
        };
        let Ok(Some(subtype)) = self.document.stream_subtype(&entry) else {
            write_operator(out, operands, b"Do");
            return Ok(false);
        };
        if subtype == b"Image" {
            let bounds = transformed_bounds(&state.ctm, 0.0_f64, 0.0_f64, 1.0_f64, 1.0_f64);
            if self
                .targets
                .iter()
                .any(|target| rect_intersects(bounds, *target))
            {
                self.redacted_image_ops = self.redacted_image_ops.saturating_add(1);
                let _: bool = scope.removed_xobjects.insert(name.to_vec());
                return Ok(true);
            }
            let _: bool = scope.kept_xobjects.insert(name.to_vec());
            write_operator(out, operands, b"Do");
            return Ok(false);
        }
        if subtype != b"Form" || depth >= self.max_depth {
            let _: bool = scope.kept_xobjects.insert(name.to_vec());
            write_operator(out, operands, b"Do");
            return Ok(false);
        }
        self.handle_form_xobject(name, &entry, operands, scope, state, matrices, depth, out)
    }

    #[expect(
        clippy::too_many_arguments,
        reason = "form recursion carries the enclosing scope, state, matrices, depth, and output stream"
    )]
    fn handle_form_xobject(
        &mut self,
        name: &[u8],
        entry: &Object,
        operands: &[Operand<'_>],
        scope: &mut ScopeResources,
        state: &GState,
        matrices: &TextMatrices,
        depth: usize,
        out: &mut Vec<u8>,
    ) -> Outcome<bool> {
        let reference = entry.as_reference();
        if let Some(form_ref) = reference
            && self.active.contains(&form_ref)
        {
            let _: bool = scope.kept_xobjects.insert(name.to_vec());
            write_operator(out, operands, b"Do");
            return Ok(false);
        }
        let Ok(resolved) = self.document.follow_transient(entry) else {
            let _: bool = scope.kept_xobjects.insert(name.to_vec());
            write_operator(out, operands, b"Do");
            return Ok(false);
        };
        let Object::Stream(stream) = &*resolved else {
            let _: bool = scope.kept_xobjects.insert(name.to_vec());
            write_operator(out, operands, b"Do");
            return Ok(false);
        };
        let data = match self.document.stream_data(stream) {
            Ok(data) => data,
            Err(failure) if failure.code == FailureCode::LimitExceeded => return Err(failure),
            Err(_) => {
                let _: bool = scope.kept_xobjects.insert(name.to_vec());
                write_operator(out, operands, b"Do");
                return Ok(false);
            }
        };
        let form_matrix = matrix_from(stream.dict.get(b"Matrix")).unwrap_or(IDENTITY);
        let form_resources = stream
            .dict
            .get(b"Resources")
            .and_then(|value| self.document.follow(value).ok())
            .filter(|resolved_res| resolved_res.as_dict().is_some())
            .unwrap_or_else(|| Rc::clone(&scope.resources));
        let mut inner_state = state.clone();
        inner_state.ctm = multiply(&form_matrix, &state.ctm);
        let mut inner_matrices = *matrices;
        if let Some(form_ref) = reference {
            self.active.push(form_ref);
        }
        let outcome = self.rewrite_stream(
            &data,
            form_resources,
            &mut inner_state,
            &mut inner_matrices,
            depth.saturating_add(1),
        );
        if reference.is_some() {
            let _: Option<ObjRef> = self.active.pop();
        }
        let rewritten = outcome?;
        if !rewritten.changed {
            let _: bool = scope.kept_xobjects.insert(name.to_vec());
            write_operator(out, operands, b"Do");
            return Ok(false);
        }
        let new_ref = self.allocator.reserve()?;
        let new_body = build_form_body(&stream.dict, &rewritten);
        self.changes.insert(new_ref.number, new_body);
        let new_name = scope.unique_xobject_name(self.document)?;
        scope.added_xobjects.push((new_name.clone(), new_ref));
        let _: bool = scope.removed_xobjects.insert(name.to_vec());
        write_name(out, &new_name);
        out.extend_from_slice(b" Do\n");
        Ok(true)
    }

    fn handle_text_op(
        &mut self,
        op_call: &TextOp<'_, '_>,
        state: &mut GState,
        matrices: &mut TextMatrices,
        scratch: &mut Vec<u8>,
        out: &mut Vec<u8>,
    ) -> bool {
        let operands = op_call.operands;
        match op_call.code {
            OP_TJ => {
                let Some(bytes) = operands.last().and_then(|last| last.string(scratch)) else {
                    write_operator(out, operands, op_call.op_name);
                    return false;
                };
                self.emit_single_string(
                    op_call,
                    state,
                    matrices,
                    bytes,
                    None,
                    LineAdvance::Same,
                    out,
                )
            }
            OP_QUOTE => {
                matrices.line_move(0.0, -state.leading);
                let Some(bytes) = operands.last().and_then(|last| last.string(scratch)) else {
                    write_operator(out, operands, op_call.op_name);
                    return false;
                };
                self.emit_single_string(
                    op_call,
                    state,
                    matrices,
                    bytes,
                    None,
                    LineAdvance::Next,
                    out,
                )
            }
            OP_DQUOTE => {
                let spacing = operands
                    .len()
                    .checked_sub(3)
                    .and_then(|start| operands.get(start..start.saturating_add(2)))
                    .and_then(tail_numbers::<2, _>);
                if let Some([word, character]) = spacing {
                    state.word_space = word;
                    state.char_space = character;
                }
                matrices.line_move(0.0, -state.leading);
                let Some(bytes) = operands.last().and_then(|last| last.string(scratch)) else {
                    write_operator(out, operands, op_call.op_name);
                    return false;
                };
                self.emit_single_string(
                    op_call,
                    state,
                    matrices,
                    bytes,
                    spacing,
                    LineAdvance::Next,
                    out,
                )
            }
            OP_TJ_ARRAY => {
                let Some(Operand::Array(items)) = operands.last() else {
                    write_operator(out, operands, op_call.op_name);
                    return false;
                };
                self.handle_tj_array(operands, items, state, matrices, scratch, out)
            }
            _ => {
                write_operator(out, operands, op_call.op_name);
                false
            }
        }
    }

    fn handle_tj_array(
        &mut self,
        operands: &[Operand<'_>],
        items: &[Operand<'_>],
        state: &GState,
        matrices: &mut TextMatrices,
        scratch: &mut Vec<u8>,
        out: &mut Vec<u8>,
    ) -> bool {
        let vertical = state
            .font
            .as_ref()
            .is_some_and(|entry| entry.font.is_vertical());
        let mut rebuilt: Vec<TjItem> = Vec::new();
        let mut modified = false;
        for item in items {
            if let Some(bytes) = item.string(scratch) {
                let owned = bytes.to_vec();
                match self.evaluate_string(state, matrices, &owned) {
                    StringAction::Keep => rebuilt.push(TjItem::Bytes(owned)),
                    StringAction::StripAll { step_x, step_y } => {
                        modified = true;
                        if let Some(adjustment) = advance_to_tj_number(state, step_x, step_y) {
                            push_tj_number(&mut rebuilt, adjustment);
                        }
                    }
                    StringAction::Replace(segments) => {
                        modified = true;
                        for segment in segments {
                            if segment.kept {
                                if !segment.bytes.is_empty() {
                                    rebuilt.push(TjItem::Bytes(segment.bytes));
                                }
                            } else if let Some(adjustment) =
                                advance_to_tj_number(state, segment.step_x, segment.step_y)
                            {
                                push_tj_number(&mut rebuilt, adjustment);
                            }
                        }
                    }
                }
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
        if !modified {
            write_operator(out, operands, b"TJ");
            return false;
        }
        self.redacted_text_ops = self.redacted_text_ops.saturating_add(1);
        emit_tj_items(out, &rebuilt);
        true
    }

    fn load_font(&self, object: &Object) -> Option<Rc<FontEntry>> {
        let resolved = self.document.follow_transient(object).ok()?;
        let dict = resolved.as_dict()?;
        let font = Font::load(&Transient(self.document), dict, self.limits).ok()?;
        let (ascent, descent) = self.vertical_metrics(dict);
        Some(Rc::new(FontEntry {
            ascent,
            descent,
            font,
        }))
    }

    fn lookup_font(&self, scope: &mut ScopeResources, name: &[u8]) -> Option<Rc<FontEntry>> {
        if let Some(cached) = scope.fonts.get(name) {
            return cached.clone();
        }
        let loaded = scope
            .resources
            .as_dict()
            .and_then(|dict| dict.get(b"Font"))
            .and_then(|value| self.document.follow(value).ok())
            .and_then(|resolved| resolved.as_dict().and_then(|dict| dict.get(name)).cloned())
            .and_then(|entry| self.load_font(&entry));
        drop(scope.fonts.insert(name.to_vec(), loaded.clone()));
        loaded
    }

    fn rewrite_stream(
        &mut self,
        data: &[u8],
        resources: Rc<Object>,
        state: &mut GState,
        matrices: &mut TextMatrices,
        depth: usize,
    ) -> Outcome<RewriteOutcome> {
        self.budget = self
            .budget
            .checked_sub(data.len())
            .ok_or_else(|| Failure::limit("content streams exceed limit"))?;
        let mut scope = ScopeResources::new(resources);
        let max_stack = self.limits.max_nesting.saturating_mul(4);
        let mut stack: Vec<GState> = Vec::new();
        let mut overflow = 0_usize;
        let mut operands: Vec<Operand<'_>> = Vec::new();
        let mut scratch: Vec<u8> = Vec::new();
        let mut root_out: Vec<u8> = Vec::with_capacity(data.len());
        let mut marked: Vec<MarkedFrame> = Vec::new();
        let mut changed = false;
        let mut lexer = ContentLexer::new(data);
        while let Some(step) = lexer.operator(&mut operands, MAX_OPERANDS) {
            let Ok(name) = step else {
                break;
            };
            let code = op(name);
            match code {
                OP_END_IMAGE => {
                    if let Some((dict, raw_image)) = lexer.take_inline_image() {
                        let bounds =
                            transformed_bounds(&state.ctm, 0.0_f64, 0.0_f64, 1.0_f64, 1.0_f64);
                        if self
                            .targets
                            .iter()
                            .any(|target| rect_intersects(bounds, *target))
                        {
                            self.redacted_image_ops = self.redacted_image_ops.saturating_add(1);
                            changed = true;
                            mark_redacted(&mut marked);
                        } else {
                            let target_out = active_out(&mut marked, &mut root_out);
                            write_inline_image(target_out, &dict, raw_image);
                        }
                    }
                }
                OP_SAVE => {
                    if stack.len() >= max_stack {
                        overflow = overflow.saturating_add(1);
                    } else {
                        stack.push(state.clone());
                    }
                    write_operator(active_out(&mut marked, &mut root_out), &operands, name);
                }
                OP_RESTORE => {
                    if overflow > 0 {
                        overflow = overflow.saturating_sub(1);
                    } else if let Some(previous) = stack.pop() {
                        *state = previous;
                    }
                    write_operator(active_out(&mut marked, &mut root_out), &operands, name);
                }
                OP_BDC | OP_BMC | OP_EMC => {
                    handle_marked_op(code, name, &operands, max_stack, &mut marked, &mut root_out);
                }
                OP_DO => {
                    let did_change = {
                        let target_out = active_out(&mut marked, &mut root_out);
                        self.handle_do(&operands, &mut scope, state, matrices, depth, target_out)?
                    };
                    if did_change {
                        changed = true;
                        mark_redacted(&mut marked);
                    }
                }
                OP_TJ | OP_TJ_ARRAY | OP_QUOTE | OP_DQUOTE => {
                    let op_call = TextOp {
                        code,
                        op_name: name,
                        operands: &operands,
                    };
                    let did_change = {
                        let target_out = active_out(&mut marked, &mut root_out);
                        self.handle_text_op(&op_call, state, matrices, &mut scratch, target_out)
                    };
                    if did_change {
                        changed = true;
                        mark_redacted(&mut marked);
                    }
                }
                _ => {
                    self.update_state(code, &operands, &mut scope, state, matrices);
                    write_operator(active_out(&mut marked, &mut root_out), &operands, name);
                }
            }
        }
        flush_unclosed_marked(marked, &mut root_out);
        let updated_resources = scope.finalize(self.document);
        Ok(RewriteOutcome {
            bytes: root_out,
            changed,
            updated_resources,
        })
    }

    fn set_font(
        &self,
        name: Option<&[u8]>,
        size: Option<f64>,
        scope: &mut ScopeResources,
        state: &mut GState,
    ) {
        let (Some(name_next), Some(size_next)) = (name, size) else {
            return;
        };
        state.size = size_next;
        state.font = self.lookup_font(scope, name_next);
    }

    fn update_state(
        &self,
        code: u32,
        operands: &[Operand<'_>],
        scope: &mut ScopeResources,
        state: &mut GState,
        matrices: &mut TextMatrices,
    ) {
        match code {
            OP_CM => {
                if let Some(matrix) = tail_numbers::<6, _>(operands) {
                    state.ctm = multiply(&matrix, &state.ctm);
                }
            }
            OP_BT => {
                matrices.tm = IDENTITY;
                matrices.tlm = IDENTITY;
            }
            OP_TC => {
                if let Some([value]) = tail_numbers::<1, _>(operands) {
                    state.char_space = value;
                }
            }
            OP_TW => {
                if let Some([value]) = tail_numbers::<1, _>(operands) {
                    state.word_space = value;
                }
            }
            OP_TZ => {
                if let Some([value]) = tail_numbers::<1, _>(operands) {
                    state.scale = value / 100.0_f64;
                }
            }
            OP_TL => {
                if let Some([value]) = tail_numbers::<1, _>(operands) {
                    state.leading = value;
                }
            }
            OP_TS => {
                if let Some([value]) = tail_numbers::<1, _>(operands) {
                    state.rise = value;
                }
            }
            OP_TF => {
                let name = operands
                    .len()
                    .checked_sub(2)
                    .and_then(|index| operands.get(index))
                    .and_then(Operand::as_name);
                let size = operands.last().and_then(Operand::as_number);
                self.set_font(name, size, scope, state);
            }
            OP_GS => self.apply_ext_gstate(operands, scope, state),
            OP_TD => {
                if let Some([tx, ty]) = tail_numbers::<2, _>(operands) {
                    matrices.line_move(tx, ty);
                }
            }
            OP_TD_LEADING => {
                if let Some([tx, ty]) = tail_numbers::<2, _>(operands) {
                    state.leading = -ty;
                    matrices.line_move(tx, ty);
                }
            }
            OP_TM => {
                if let Some(matrix) = tail_numbers::<6, _>(operands) {
                    matrices.tm = matrix;
                    matrices.tlm = matrix;
                }
            }
            OP_TSTAR => {
                matrices.line_move(0.0, -state.leading);
            }
            _ => {}
        }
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
}

enum TjItem {
    Bytes(Vec<u8>),
    Number(f64),
}

#[expect(
    clippy::missing_errors_doc,
    reason = "the public PDF failure contract is documented on Failure"
)]
#[expect(
    clippy::missing_inline_in_public_items,
    reason = "release LTO chooses inlining across the internal Rust boundary"
)]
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
    if !request.invalidate_signatures && contains_signature(bytes) {
        return Err(Failure::new(
            FailureCode::SignedPdf,
            "PDF contains signatures; pass invalidate_signatures to redact it",
        ));
    }
    let pages = document.pages()?;
    let grouped = group_targets(&request.targets, pages.len())?;
    let mut allocator = Allocator::new(&document);
    let mut changes = Changes::default();
    let label_bytes = request
        .label
        .as_deref()
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .map(encode_winansi);
    let mut label_font: Option<ObjRef> = None;
    let mut redacted_text_ops = 0_u64;
    let mut redacted_image_ops = 0_u64;
    let mut redacted_pages = 0_u64;

    for (page_index, page) in pages.iter().enumerate() {
        let Some(targets) = grouped.get(&page_index) else {
            continue;
        };
        if targets.is_empty() {
            continue;
        }
        redacted_pages = redacted_pages.saturating_add(1);
        let mut ctx = PageContext {
            allocator: &mut allocator,
            changes: &mut changes,
            document: &document,
            fill_color: request.fill_color,
            label: label_bytes.as_deref(),
            label_font: &mut label_font,
            limits,
        };
        let (text_ops, image_ops) = redact_page(&mut ctx, page, targets)?;
        redacted_text_ops = redacted_text_ops.saturating_add(text_ops);
        redacted_image_ops = redacted_image_ops.saturating_add(image_ops);
    }

    if request.strip_metadata {
        strip_document_metadata(&document, &mut changes)?;
    }

    let output = rewrite(&document, &changes, Packing::Classic)?;
    Ok(RedactionReport {
        bytes: output,
        redacted_image_ops,
        redacted_pages,
        redacted_text_ops,
    })
}

fn active_out<'buf>(marked: &'buf mut [MarkedFrame], root: &'buf mut Vec<u8>) -> &'buf mut Vec<u8> {
    marked.last_mut().map_or(root, |frame| &mut frame.out)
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
            let (local_w, local_h, matrix) = label_frame(rotate, x0, y0, width, height);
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
            write_name(out, font);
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

fn attach_font(
    document: &Document<'_>,
    resources: &mut Dict,
    font_ref: ObjRef,
) -> Outcome<Vec<u8>> {
    let mut fonts = resources
        .get(b"Font")
        .and_then(|value| document.follow(value).ok())
        .and_then(|resolved| resolved.as_dict().cloned())
        .unwrap_or_default();
    for suffix in 0..MAX_NAME_TRIES {
        let candidate = format!("SKRedF{suffix}").into_bytes();
        if fonts.get(&candidate).is_none() {
            fonts.insert(&candidate, Object::Ref(font_ref));
            resources.insert(b"Font", Object::Dict(fonts));
            return Ok(candidate);
        }
    }
    Err(Failure::limit(
        "unable to allocate unique redaction font name",
    ))
}

fn build_form_body(original: &Dict, rewritten: &RewriteOutcome) -> Body {
    let mut new_dict = original.clone();
    new_dict
        .entries
        .retain(|(key, _)| !matches!(key.as_slice(), b"Filter" | b"DecodeParms" | b"Length"));
    if let Some(updated_res) = &rewritten.updated_resources {
        new_dict.insert(b"Resources", Object::Dict(updated_res.clone()));
    }
    let compressed = zlib_compress(&rewritten.bytes);
    new_dict.insert(b"Filter", Object::Name(b"FlateDecode".to_vec()));
    new_dict.insert(
        b"Length",
        Object::Integer(i64::try_from(compressed.len()).unwrap_or(i64::MAX)),
    );
    Body {
        data: Some(compressed),
        generation: 0,
        object: Object::Stream(Stream {
            data: 0..0,
            decrypted: None,
            dict: new_dict,
        }),
    }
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
    hits: &[(bool, f64, f64)],
    pen_x: f64,
    pen_y: f64,
) -> StringAction {
    let any_hit = hits.iter().any(|&(hit, _, _)| hit);
    if !any_hit {
        return StringAction::Keep;
    }
    let any_kept = hits.iter().any(|&(hit, _, _)| !hit);
    if !any_kept {
        return StringAction::StripAll {
            step_x: pen_x,
            step_y: pen_y,
        };
    }
    let stride = if bytes.len() == hits.len() {
        Some(1_usize)
    } else if !hits.is_empty() && bytes.len() == hits.len().saturating_mul(2) {
        Some(2_usize)
    } else {
        None
    };
    let Some(unit) = stride else {
        return StringAction::StripAll {
            step_x: pen_x,
            step_y: pen_y,
        };
    };
    let mut segments: Vec<TextSegment> = Vec::new();
    for (index, &(hit, step_x, step_y)) in hits.iter().enumerate() {
        let kept = !hit;
        let start = index.saturating_mul(unit);
        let slice = bytes
            .get(start..start.saturating_add(unit))
            .unwrap_or_default();
        if let Some(last) = segments.last_mut()
            && last.kept == kept
        {
            if kept {
                last.bytes.extend_from_slice(slice);
            }
            last.step_x += step_x;
            last.step_y += step_y;
        } else {
            segments.push(TextSegment {
                bytes: if kept { slice.to_vec() } else { Vec::new() },
                kept,
                step_x,
                step_y,
            });
        }
    }
    StringAction::Replace(segments)
}

fn collect_refs(object: &Object, found: &mut Vec<ObjRef>) {
    match object {
        Object::Ref(reference) => found.push(*reference),
        Object::Array(items) => {
            for item in items {
                collect_refs(item, found);
            }
        }
        Object::Dict(dict) => {
            for (_, value) in &dict.entries {
                collect_refs(value, found);
            }
        }
        Object::Stream(stream) => {
            for (_, value) in &stream.dict.entries {
                collect_refs(value, found);
            }
        }
        Object::Bool(_)
        | Object::Integer(_)
        | Object::Name(_)
        | Object::Null
        | Object::Real(_)
        | Object::String(_) => {}
    }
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

fn emit_segments_as_tj_array(out: &mut Vec<u8>, state: &GState, segments: &[TextSegment]) {
    let mut items: Vec<TjItem> = Vec::new();
    for segment in segments {
        if segment.kept {
            if !segment.bytes.is_empty() {
                items.push(TjItem::Bytes(segment.bytes.clone()));
            }
        } else if let Some(adjustment) = advance_to_tj_number(state, segment.step_x, segment.step_y)
        {
            push_tj_number(&mut items, adjustment);
        }
    }
    emit_tj_items(out, &items);
}

fn emit_text_advance(out: &mut Vec<u8>, state: &GState, step_x: f64, step_y: f64) {
    if let Some(adjustment) = advance_to_tj_number(state, step_x, step_y) {
        out.push(b'[');
        write_real(out, adjustment);
        out.extend_from_slice(b"] TJ\n");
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
        .map(|ch| match ch {
            '\u{20AC}' => 0x80,
            '\u{201A}' => 0x82,
            '\u{0192}' => 0x83,
            '\u{201E}' => 0x84,
            '\u{2026}' => 0x85,
            '\u{2020}' => 0x86,
            '\u{2021}' => 0x87,
            '\u{02C6}' => 0x88,
            '\u{2030}' => 0x89,
            '\u{0160}' => 0x8A,
            '\u{2039}' => 0x8B,
            '\u{0152}' => 0x8C,
            '\u{017D}' => 0x8E,
            '\u{2018}' => 0x91,
            '\u{2019}' => 0x92,
            '\u{201C}' => 0x93,
            '\u{201D}' => 0x94,
            '\u{2022}' => 0x95,
            '\u{2013}' => 0x96,
            '\u{2014}' => 0x97,
            '\u{02DC}' => 0x98,
            '\u{2122}' => 0x99,
            '\u{0161}' => 0x9A,
            '\u{203A}' => 0x9B,
            '\u{0153}' => 0x9C,
            '\u{017E}' => 0x9E,
            '\u{0178}' => 0x9F,
            other => {
                let code = u32::from(other);
                if (0x20..=0x7E).contains(&code) || (0xA0..=0xFF).contains(&code) {
                    u8::try_from(code).unwrap_or(b'?')
                } else {
                    b'?'
                }
            }
        })
        .collect()
}

fn flush_unclosed_marked(marked: Vec<MarkedFrame>, root_out: &mut Vec<u8>) {
    for frame in marked {
        if frame.has_actual_text && frame.had_redaction {
            write_name(root_out, &frame.tag);
            root_out.extend_from_slice(b" << >> BDC\n");
            if let Some(body) = strip_first_line(&frame.out) {
                root_out.extend_from_slice(body);
            }
        } else {
            root_out.extend_from_slice(&frame.out);
        }
    }
}

fn group_targets(
    targets: &[PageRedaction],
    page_count: usize,
) -> Outcome<HashMap<usize, Vec<[f64; 4]>>> {
    let mut grouped: HashMap<usize, Vec<[f64; 4]>> = HashMap::new();
    for target in targets {
        let index = widen(target.page_index);
        if index >= page_count {
            return Err(Failure::page_out_of_range());
        }
        let slot = grouped.entry(index).or_default();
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

fn handle_marked_op(
    code: u32,
    name: &[u8],
    operands: &[Operand<'_>],
    max_stack: usize,
    marked: &mut Vec<MarkedFrame>,
    root_out: &mut Vec<u8>,
) {
    match code {
        OP_BDC => {
            let has_actual = operands
                .last()
                .and_then(Operand::as_dict)
                .and_then(|dict| dict.get(b"ActualText"))
                .is_some();
            if marked.len() < max_stack {
                let tag = if has_actual {
                    operands
                        .first()
                        .and_then(Operand::as_name)
                        .unwrap_or(b"Span")
                        .to_vec()
                } else {
                    Vec::new()
                };
                let mut prefix = Vec::new();
                write_operator(&mut prefix, operands, name);
                marked.push(MarkedFrame {
                    had_redaction: false,
                    has_actual_text: has_actual,
                    out: prefix,
                    tag,
                });
            } else {
                write_operator(active_out(marked, root_out), operands, name);
            }
        }
        OP_BMC => {
            if marked.len() < max_stack {
                let mut prefix = Vec::new();
                write_operator(&mut prefix, operands, name);
                marked.push(MarkedFrame {
                    had_redaction: false,
                    has_actual_text: false,
                    out: prefix,
                    tag: Vec::new(),
                });
            } else {
                write_operator(active_out(marked, root_out), operands, name);
            }
        }
        OP_EMC => {
            if let Some(frame) = marked.pop() {
                let parent = active_out(marked, root_out);
                if frame.has_actual_text && frame.had_redaction {
                    write_name(parent, &frame.tag);
                    parent.extend_from_slice(b" << >> BDC\n");
                    if let Some(body) = strip_first_line(&frame.out) {
                        parent.extend_from_slice(body);
                    }
                    parent.extend_from_slice(b"EMC\n");
                    mark_redacted(marked);
                } else {
                    parent.extend_from_slice(&frame.out);
                    parent.extend_from_slice(b"EMC\n");
                    if frame.had_redaction {
                        mark_redacted(marked);
                    }
                }
            } else {
                write_operator(root_out, operands, name);
            }
        }
        _ => write_operator(active_out(marked, root_out), operands, name),
    }
}

fn helvetica_font_dict() -> Dict {
    let mut dict = Dict::default();
    dict.insert(b"Type", Object::Name(b"Font".to_vec()));
    dict.insert(b"Subtype", Object::Name(b"Type1".to_vec()));
    dict.insert(b"BaseFont", Object::Name(b"Helvetica".to_vec()));
    dict.insert(b"Encoding", Object::Name(b"WinAnsiEncoding".to_vec()));
    dict
}

const fn label_frame(rotate: i32, x0: f64, y0: f64, width: f64, height: f64) -> (f64, f64, Matrix) {
    match rotate {
        90_i32 => (height, width, [0.0, 1.0, -1.0, 0.0, x0 + width, y0]),
        180_i32 => (
            width,
            height,
            [-1.0, 0.0, 0.0, -1.0, x0 + width, y0 + height],
        ),
        270_i32 => (height, width, [0.0, -1.0, 1.0, 0.0, x0, y0 + height]),
        _ => (width, height, [1.0, 0.0, 0.0, 1.0, x0, y0]),
    }
}

const fn mark_redacted(marked: &mut [MarkedFrame]) {
    if let Some(frame) = marked.last_mut() {
        frame.had_redaction = true;
    }
}

fn matrix_from(object: Option<&Object>) -> Option<Matrix> {
    let items = object?.as_array()?;
    if items.len() != 6 {
        return None;
    }
    tail_numbers::<6, _>(items)
}

fn measure_glyph_hits(
    entry: &FontEntry,
    state: &GState,
    matrices: &TextMatrices,
    glyphs: &[Glyph],
    targets: &[[f64; 4]],
) -> (Vec<(bool, f64, f64)>, f64, f64) {
    let [a1, b1, c1, d1, e1, f1] = matrices.tm;
    let [a2, b2, c2, d2, e2, f2] = state.ctm;
    let a = a1 * a2 + b1 * c2;
    let b = a1 * b2 + b1 * d2;
    let c = c1 * a2 + d1 * c2;
    let d = c1 * b2 + d1 * d2;
    let e = e1 * a2 + f1 * c2 + e2;
    let f = e1 * b2 + f1 * d2 + f2;
    let mapping = [a, b, c, d, e, f];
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
        let hit = targets
            .iter()
            .any(|target| rect_intersects(bounds, *target));
        hits.push((hit, step_x, step_y));
        pen_x += step_x;
        pen_y += step_y;
    }
    (hits, pen_x, pen_y)
}

const fn normalize_rect(rect: [f64; 4]) -> [f64; 4] {
    [
        rect[0].min(rect[2]),
        rect[1].min(rect[3]),
        rect[0].max(rect[2]),
        rect[1].max(rect[3]),
    ]
}

const fn op(name: &[u8]) -> u32 {
    match name {
        [a] => u32::from_be_bytes([0, 0, 0, *a]),
        [a, b] => u32::from_be_bytes([0, 0, *a, *b]),
        [a, b, c] => u32::from_be_bytes([0, *a, *b, *c]),
        _ => 0,
    }
}

const fn ordered(first: f64, second: f64) -> (f64, f64) {
    if second < first {
        (second, first)
    } else {
        (first, second)
    }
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

fn rect_intersects(a: [f64; 4], b: [f64; 4]) -> bool {
    ranges_overlap(a[0], a[2], b[0], b[2]) && ranges_overlap(a[1], a[3], b[1], b[3])
}

fn redact_page(
    ctx: &mut PageContext<'_, '_>,
    page: &Page,
    targets: &[[f64; 4]],
) -> Outcome<(u64, u64)> {
    let page_ref = page
        .obj_ref
        .ok_or_else(|| Failure::invalid("page is missing an indirect reference"))?;
    let raw_content = ctx.document.content(page)?;
    let mut rewriter = Rewriter {
        active: Vec::new(),
        allocator: ctx.allocator,
        budget: ctx.limits.max_decoded_stream_bytes,
        changes: ctx.changes,
        document: ctx.document,
        limits: ctx.limits,
        max_depth: ctx.limits.max_nesting.min(MAX_FORM_DEPTH),
        redacted_image_ops: 0,
        redacted_text_ops: 0,
        targets,
    };
    let mut state = GState::initial();
    let mut matrices = TextMatrices {
        tm: IDENTITY,
        tlm: IDENTITY,
    };
    let rewritten = rewriter.rewrite_stream(
        &raw_content,
        Rc::clone(&page.resources),
        &mut state,
        &mut matrices,
        0,
    )?;
    let text_ops = rewriter.redacted_text_ops;
    let image_ops = rewriter.redacted_image_ops;
    let mut page_resources = rewritten
        .updated_resources
        .unwrap_or_else(|| page.resources.as_dict().cloned().unwrap_or_default());
    let painted_boxes = visible_boxes(targets, page.info.crop_box);
    let label_font_name = if let Some(winansi) = ctx.label
        && !winansi.is_empty()
        && !painted_boxes.is_empty()
    {
        let font_ref = if let Some(existing) = *ctx.label_font {
            existing
        } else {
            let reserved = ctx.allocator.reserve()?;
            ctx.changes.insert(
                reserved.number,
                Body {
                    data: None,
                    generation: 0,
                    object: Object::Dict(helvetica_font_dict()),
                },
            );
            *ctx.label_font = Some(reserved);
            reserved
        };
        Some(attach_font(ctx.document, &mut page_resources, font_ref)?)
    } else {
        None
    };
    let mut final_content = Vec::with_capacity(rewritten.bytes.len().saturating_add(256));
    if !rewritten.bytes.is_empty() {
        final_content.extend_from_slice(b"q\n");
        final_content.extend_from_slice(&rewritten.bytes);
        if !final_content.ends_with(b"\n") {
            final_content.push(b'\n');
        }
        final_content.extend_from_slice(b"Q\n");
    }
    append_redaction_boxes(
        &mut final_content,
        &painted_boxes,
        page,
        ctx.fill_color,
        ctx.label,
        label_font_name.as_deref(),
    );
    let content_ref = ctx.allocator.reserve()?;
    let compressed = zlib_compress(&final_content);
    let mut stream_dict = Dict::default();
    stream_dict.insert(b"Filter", Object::Name(b"FlateDecode".to_vec()));
    stream_dict.insert(
        b"Length",
        Object::Integer(i64::try_from(compressed.len()).unwrap_or(i64::MAX)),
    );
    ctx.changes.insert(
        content_ref.number,
        Body {
            data: Some(compressed),
            generation: 0,
            object: Object::Stream(Stream {
                data: 0..0,
                decrypted: None,
                dict: stream_dict,
            }),
        },
    );
    let mut page_dict = page.dict.clone();
    page_dict.insert(b"Contents", Object::Ref(content_ref));
    page_dict.insert(b"Resources", Object::Dict(page_resources));
    ctx.changes.insert(
        page_ref.number,
        Body {
            data: None,
            generation: 0,
            object: Object::Dict(page_dict),
        },
    );
    Ok((text_ops, image_ops))
}

const fn rows(matrix: &Matrix, y0: f64, y1: f64) -> [f64; 4] {
    let [_, _, c, d, _, _] = *matrix;
    let (c0, c1) = ordered(y0 * c, y1 * c);
    let (d0, d1) = ordered(y0 * d, y1 * d);
    [c0, d0, c1, d1]
}

const fn spans(matrix: &Matrix, x0: f64, x1: f64, row_bounds: [f64; 4]) -> [f64; 4] {
    let [a, b, _, _, e, f] = *matrix;
    let (a0, a1) = ordered(x0 * a, x1 * a);
    let (b0, b1) = ordered(x0 * b, x1 * b);
    let [c0, d0, c1, d1] = row_bounds;
    [a0 + c0 + e, b0 + d0 + f, a1 + c1 + e, b1 + d1 + f]
}

fn strip_document_metadata(document: &Document<'_>, changes: &mut Changes) -> Outcome<()> {
    let trailer = document.trailer();
    if let Some(info_ref) = trailer.get(b"Info").and_then(Object::as_reference) {
        changes.insert(
            info_ref.number,
            Body {
                data: None,
                generation: 0,
                object: Object::Null,
            },
        );
    }
    let Some(root) = trailer.get(b"Root").and_then(Object::as_reference) else {
        return Ok(());
    };
    let mut visited: HashSet<u32> = HashSet::new();
    let mut queue: VecDeque<ObjRef> = VecDeque::from([root]);
    while let Some(reference) = queue.pop_front() {
        if !visited.insert(reference.number) {
            continue;
        }
        let body = if let Some(existing) = changes.get(reference.number) {
            existing.clone()
        } else {
            let loaded = document.load(reference)?;
            if matches!(*loaded, Object::Null) {
                continue;
            }
            Body {
                data: None,
                generation: 0,
                object: (*loaded).clone(),
            }
        };
        let mut updated = body.object.clone();
        let removed = strip_metadata_entry(&mut updated);
        let mut refs = Vec::new();
        collect_refs(&updated, &mut refs);
        for next in refs {
            queue.push_back(next);
        }
        if removed {
            changes.insert(
                reference.number,
                Body {
                    data: body.data,
                    generation: body.generation,
                    object: updated,
                },
            );
        }
    }
    Ok(())
}

fn strip_first_line(bytes: &[u8]) -> Option<&[u8]> {
    let newline = bytes.iter().position(|&byte| byte == b'\n')?;
    bytes.get(newline.saturating_add(1)..)
}

fn strip_metadata_entry(object: &mut Object) -> bool {
    match object {
        Object::Dict(dict) => {
            let before = dict.entries.len();
            dict.entries
                .retain(|(key, _)| key.as_slice() != b"Metadata");
            let mut changed = dict.entries.len() != before;
            for (_, value) in &mut dict.entries {
                changed |= strip_metadata_entry(value);
            }
            changed
        }
        Object::Stream(stream) => {
            let before = stream.dict.entries.len();
            stream
                .dict
                .entries
                .retain(|(key, _)| key.as_slice() != b"Metadata");
            let mut changed = stream.dict.entries.len() != before;
            for (_, value) in &mut stream.dict.entries {
                changed |= strip_metadata_entry(value);
            }
            changed
        }
        Object::Array(items) => {
            let mut changed = false;
            for item in items {
                changed |= strip_metadata_entry(item);
            }
            changed
        }
        Object::Bool(_)
        | Object::Integer(_)
        | Object::Name(_)
        | Object::Null
        | Object::Real(_)
        | Object::Ref(_)
        | Object::String(_) => false,
    }
}

const fn transformed_bounds(matrix: &Matrix, x0: f64, y0: f64, x1: f64, y1: f64) -> [f64; 4] {
    spans(matrix, x0, x1, rows(matrix, y0, y1))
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

fn write_inline_image(out: &mut Vec<u8>, dict: &Dict, data: &[u8]) {
    out.extend_from_slice(b"BI\n");
    for (key, value) in &dict.entries {
        write_name(out, key);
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

fn write_name(out: &mut Vec<u8>, name: &[u8]) {
    out.push(b'/');
    for &byte in name {
        if byte == b'#'
            || is_whitespace(byte)
            || is_delimiter(byte)
            || !(0x21..=0x7E).contains(&byte)
        {
            out.push(b'#');
            if let Some(&high) = HEX_UPPER.get(usize::from(byte >> 4_u8)) {
                out.push(high);
            }
            if let Some(&low) = HEX_UPPER.get(usize::from(byte & 0x0F)) {
                out.push(low);
            }
        } else {
            out.push(byte);
        }
    }
}

fn write_operand(out: &mut Vec<u8>, operand: &Operand<'_>) {
    match operand {
        Operand::Null => out.extend_from_slice(b"null"),
        Operand::Bool(value) => out.extend_from_slice(if *value { b"true" } else { b"false" }),
        Operand::Integer(value) => write_signed(out, *value),
        Operand::Real(value) => write_real(out, *value),
        Operand::Name(name) => write_name(out, name),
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

fn write_operator(out: &mut Vec<u8>, operands: &[Operand<'_>], name: &[u8]) {
    for operand in operands {
        write_operand(out, operand);
        out.push(b' ');
    }
    out.extend_from_slice(name);
    out.push(b'\n');
}

fn write_real(out: &mut Vec<u8>, value: f64) {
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
        assert!(contains_signature(&pdf));
        let denied = redact(
            &pdf,
            &RedactionRequest {
                targets: vec![PageRedaction {
                    page_index: 0,
                    rects: vec![[60.0_f64, 690.0_f64, 200.0_f64, 720.0_f64]],
                }],
                invalidate_signatures: false,
                ..RedactionRequest::default()
            },
            &Limits::default(),
        )
        .unwrap_err();
        assert_eq!(denied.code, FailureCode::SignedPdf);
        let allowed = redact(
            &pdf,
            &RedactionRequest {
                targets: vec![PageRedaction {
                    page_index: 0,
                    rects: vec![[60.0_f64, 690.0_f64, 200.0_f64, 720.0_f64]],
                }],
                invalidate_signatures: true,
                ..RedactionRequest::default()
            },
            &Limits::default(),
        )
        .unwrap();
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
}
