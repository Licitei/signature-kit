use core::mem;
use core::slice::from_ref;
use std::collections::{HashMap, HashSet};

use crate::document::{Document, Page};
use crate::failure::{Failure, Outcome};
use crate::font_tables::{encode_win_ansi, win_ansi_unicode};
use crate::inspection::Limits;
use crate::num::f64_to_i64;
use crate::object::{Dict, ObjRef, Object};
use crate::write::{self, rect_object, serialize};

const DOCUMENT_OVERHEAD: u64 = 4_096;
const FLAG_INVALIDATE: u32 = 1;
const MAX_NAME_TRIES: usize = 10_000;
const MAX_OUTLINE_DEPTH: usize = 64;
const MAX_OUTLINE_ITEMS: usize = 10_000;
const MAX_REAL_FRACTION: f64 = 900_000_000.0;
const OBJECT_OVERHEAD: u64 = 48;
const REAL_DIGITS: u64 = 10_000_000_000;
const REAL_SCALE: f64 = 10_000_000_000.0;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[expect(
    clippy::exhaustive_structs,
    reason = "page ranges are a closed contract shared with the engine schema"
)]
pub struct PageRange {
    pub end: u32,
    pub start: u32,
}

#[derive(Clone, Debug, PartialEq)]
#[expect(
    clippy::exhaustive_enums,
    reason = "transform steps are a closed contract shared with the engine schema"
)]
pub enum Step {
    Crop {
        pages: Vec<PageRange>,
        rectangle: [f64; 4],
    },
    Delete {
        ranges: Vec<PageRange>,
    },
    Flatten,
    InsertBlank {
        at: u32,
        size: Option<[f64; 2]>,
    },
    Reorder {
        order: Vec<u32>,
    },
    Rotate {
        degrees: i32,
        pages: Vec<PageRange>,
    },
    Select {
        ranges: Vec<PageRange>,
    },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[expect(
    clippy::exhaustive_structs,
    reason = "transform options are a closed contract shared with the engine schema"
)]
pub struct Options {
    pub invalidate_signatures: bool,
}

impl Default for Options {
    #[inline]
    fn default() -> Self {
        Self {
            invalidate_signatures: false,
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
#[expect(
    clippy::exhaustive_enums,
    reason = "split plans are a closed contract shared with the engine schema"
)]
pub enum SplitPlan {
    EveryPages(u32),
    MaxBytes(u64),
    Ranges(Vec<PageRange>),
}

#[derive(Clone)]
struct Leaf {
    appended: Vec<Vec<u8>>,
    crop: [f64; 4],
    flat_font: Option<Vec<u8>>,
    media: [f64; 4],
    rotate: i32,
    source: Option<Page>,
    xobjects: Vec<(Vec<u8>, ObjRef)>,
}

struct Baked {
    bytes: Vec<u8>,
    name: Vec<u8>,
    reference: ObjRef,
}

struct Cost {
    local: u64,
    shared: Vec<(u32, u64)>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
#[expect(
    clippy::exhaustive_structs,
    reason = "split results are a closed contract shared with the engine schema"
)]
pub struct SplitDocument {
    pub bytes: Vec<u8>,
    pub over_budget: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
#[expect(
    clippy::exhaustive_structs,
    reason = "size-split chunks are a closed contract shared with the engine schema"
)]
pub struct SizeSplitChunk {
    pub bytes: Vec<u8>,
    pub end_page: u32,
    pub over_budget: bool,
    pub start_page: u32,
}

#[derive(Clone, Debug, PartialEq, Eq)]
#[expect(
    clippy::exhaustive_structs,
    reason = "size-split outcomes are a closed contract shared with the engine schema"
)]
pub struct SizeSplitResult {
    pub chunks: Vec<SizeSplitChunk>,
    pub oversized_pages: Vec<u32>,
}

#[derive(Clone, Copy)]
enum Signatures {
    Invalidate,
    Preserve,
}

enum Anchor {
    External,
    Page(u32),
}

enum FieldValueText {
    Empty,
    Text(String),
    Unrenderable,
}

enum SynthesizedValue {
    Empty,
    Painted(Vec<u8>),
    Preserved,
}

struct OutlineNode {
    children: Vec<Self>,
    destination: Option<ExplicitDest>,
    title: Object,
}

pub(crate) struct ExplicitDest {
    pub(crate) page: u32,
    tail: Vec<Object>,
}

struct Cursor<'data> {
    at: usize,
    bytes: &'data [u8],
}

impl Cursor<'_> {
    fn f64(&mut self) -> Outcome<f64> {
        let mut bytes = [0_u8; 8];
        bytes.copy_from_slice(self.take(8)?);
        Ok(f64::from_le_bytes(bytes))
    }

    fn finish(&self) -> Outcome<()> {
        if self.at == self.bytes.len() {
            Ok(())
        } else {
            Err(Failure::request("transform payload has trailing bytes"))
        }
    }

    const fn new(bytes: &[u8]) -> Cursor<'_> {
        Cursor { at: 0, bytes }
    }

    fn options(&mut self) -> Outcome<Options> {
        let flags = self.u32()?;
        Ok(Options {
            invalidate_signatures: flags & FLAG_INVALIDATE != 0,
        })
    }

    fn positive(&mut self) -> Outcome<u32> {
        let value = self.u32()?;
        if value == 0 {
            Err(Failure::request("everyPages must be at least 1"))
        } else {
            Ok(value)
        }
    }

    fn ranges(&mut self) -> Outcome<Vec<PageRange>> {
        let count = usize::try_from(self.u32()?).unwrap_or(0);
        let mut ranges = Vec::with_capacity(count);
        for _ in 0..count {
            ranges.push(PageRange {
                start: self.u32()?,
                end: self.u32()?,
            });
        }
        Ok(ranges)
    }

    fn take(&mut self, len: usize) -> Outcome<&[u8]> {
        let end = self.at.saturating_add(len);
        let slice = self
            .bytes
            .get(self.at..end)
            .ok_or_else(|| Failure::request("transform payload is truncated"))?;
        self.at = end;
        Ok(slice)
    }

    fn u32(&mut self) -> Outcome<u32> {
        let mut bytes = [0_u8; 4];
        bytes.copy_from_slice(self.take(4)?);
        Ok(u32::from_le_bytes(bytes))
    }

    fn u64(&mut self) -> Outcome<u64> {
        let mut bytes = [0_u8; 8];
        bytes.copy_from_slice(self.take(8)?);
        Ok(u64::from_le_bytes(bytes))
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
#[must_use = "the transformed PDF is the result of the operation"]
pub fn transform(
    bytes: &[u8],
    steps: &[Step],
    options: &Options,
    limits: &Limits,
) -> Outcome<Vec<u8>> {
    let document = Document::open(bytes, limits)?;
    let signatures = signature_policy(*options);
    write::ensure_writable(bytes, *options)?;
    let mut leaves = initial_leaves(&document)?;
    for step in steps {
        leaves = apply_step(&document, leaves, step, signatures)?;
    }
    if leaves.is_empty() {
        return Err(Failure::request("transform produced no pages"));
    }
    emit(&document, &leaves)
}

#[expect(
    clippy::missing_errors_doc,
    reason = "the TypeScript bindings document the public error contract"
)]
#[expect(
    clippy::missing_inline_in_public_items,
    reason = "release LTO chooses inlining across the internal Rust boundary"
)]
#[must_use = "the split documents are the result of the operation"]
pub fn split(
    bytes: &[u8],
    plan: &SplitPlan,
    options: &Options,
    limits: &Limits,
) -> Outcome<Vec<SplitDocument>> {
    let document = Document::open(bytes, limits)?;
    write::ensure_writable(bytes, *options)?;
    let leaves = initial_leaves(&document)?;
    let groups = groups_for(&document, &leaves, plan)?;
    let budget = match plan {
        SplitPlan::MaxBytes(max_bytes) => Some(*max_bytes),
        SplitPlan::EveryPages(_) | SplitPlan::Ranges(_) => None,
    };
    let mut outputs = Vec::with_capacity(groups.len());
    for indexes in groups {
        emit_split(&document, &leaves, &indexes, budget, &mut outputs)?;
    }
    if outputs.is_empty() {
        return Err(Failure::request("split produced no documents"));
    }
    Ok(outputs)
}

#[expect(
    clippy::missing_errors_doc,
    reason = "the TypeScript bindings document the public error contract"
)]
#[expect(
    clippy::missing_inline_in_public_items,
    reason = "release LTO chooses inlining across the internal Rust boundary"
)]
#[must_use = "the size-split chunks are the result of the operation"]
pub fn split_by_max_bytes(
    bytes: &[u8],
    max_chunk_bytes: u64,
    options: &Options,
    limits: &Limits,
) -> Outcome<SizeSplitResult> {
    if max_chunk_bytes == 0 {
        return Err(Failure::request("maxChunkBytes must be at least 1"));
    }
    let document = Document::open(bytes, limits)?;
    write::ensure_writable(bytes, *options)?;
    let leaves = initial_leaves(&document)?;
    let costs = page_costs(&document, &leaves)?;
    let mut chunks = Vec::new();
    let mut oversized_pages = Vec::new();
    let mut cursor = 0_usize;
    while cursor < leaves.len() {
        let (count, chunk_bytes, over_budget) =
            pack_chunk(&document, &leaves, &costs, cursor, max_chunk_bytes)?;
        let start_page = u32::try_from(cursor).unwrap_or(u32::MAX);
        let end_page =
            u32::try_from(cursor.saturating_add(count).saturating_sub(1)).unwrap_or(u32::MAX);
        if over_budget {
            oversized_pages.push(start_page);
        }
        chunks.push(SizeSplitChunk {
            bytes: chunk_bytes,
            end_page,
            over_budget,
            start_page,
        });
        cursor = cursor.saturating_add(count);
    }
    Ok(SizeSplitResult {
        chunks,
        oversized_pages,
    })
}

#[expect(
    clippy::missing_errors_doc,
    reason = "the TypeScript bindings document the public error contract"
)]
#[expect(
    clippy::missing_inline_in_public_items,
    reason = "release LTO chooses inlining across the internal Rust boundary"
)]
#[must_use = "the transformed PDF is the result of the operation"]
pub fn from_payload(pdf: &[u8], payload: &[u8], limits: &Limits) -> Outcome<Vec<u8>> {
    let (options, steps) = decode_transform(payload)?;
    transform(pdf, &steps, &options, limits)
}

#[expect(
    clippy::missing_errors_doc,
    reason = "the TypeScript bindings document the public error contract"
)]
#[expect(
    clippy::missing_inline_in_public_items,
    reason = "release LTO chooses inlining across the internal Rust boundary"
)]
#[must_use = "the split documents are the result of the operation"]
pub fn split_payload(pdf: &[u8], payload: &[u8], limits: &Limits) -> Outcome<Vec<SplitDocument>> {
    let (plan, options) = decode_split(payload)?;
    split(pdf, &plan, &options, limits)
}

const fn add_rotation(current: i32, delta: i32) -> i32 {
    match (current, delta) {
        (0, 90) | (90, 0) | (180, 270) | (270, 180) => 90,
        (0, 180) | (90, 90) | (180, 0) | (270, 270) => 180,
        (0, 270) | (90, 180) | (180, 90) | (270, 0) => 270,
        _ => 0,
    }
}

fn add_flat_font(document: &Document<'_>, dict: &mut Dict, font_name: &[u8]) -> Outcome<()> {
    let existing = dict
        .get(b"Resources")
        .cloned()
        .unwrap_or_else(|| Object::Dict(Dict::default()));
    let mut resources = followed_dict(document, &existing)?;
    let mut fonts = match resources.get(b"Font") {
        Some(value) => followed_dict(document, value)?,
        None => Dict::default(),
    };
    let mut font = Dict::default();
    font.insert(b"Type", name(b"Font"));
    font.insert(b"Subtype", name(b"Type1"));
    font.insert(b"BaseFont", name(b"Helvetica"));
    font.insert(b"Encoding", name(b"WinAnsiEncoding"));
    fonts.insert(font_name, Object::Dict(font));
    resources.insert(b"Font", Object::Dict(fonts));
    dict.insert(b"Resources", Object::Dict(resources));
    Ok(())
}

fn add_xobjects(
    document: &Document<'_>,
    dict: &mut Dict,
    xobjects: &[(Vec<u8>, ObjRef)],
) -> Outcome<()> {
    let existing = dict
        .get(b"Resources")
        .cloned()
        .unwrap_or_else(|| Object::Dict(Dict::default()));
    let mut resources = followed_dict(document, &existing)?;
    let mut forms = match resources.get(b"XObject") {
        Some(value) => followed_dict(document, value)?,
        None => Dict::default(),
    };
    for (name, reference) in xobjects {
        forms.insert(name, Object::Ref(*reference));
    }
    resources.insert(b"XObject", Object::Dict(forms));
    dict.insert(b"Resources", Object::Dict(resources));
    Ok(())
}

fn apply_crop(leaves: &mut [Leaf], pages: &[PageRange], rectangle: [f64; 4]) -> Outcome<()> {
    if rectangle.iter().any(|value| !value.is_finite()) {
        return Err(Failure::request("crop box is not finite"));
    }
    let crop = normalize_rect(rectangle);
    if crop[2] <= crop[0] || crop[3] <= crop[1] {
        return Err(Failure::request("crop box is empty"));
    }
    for index in expand_ranges(leaves.len(), pages)? {
        let Some(leaf) = leaves.get_mut(index) else {
            return Err(Failure::request("crop page is out of range"));
        };
        if !inside(crop, leaf.media) {
            return Err(Failure::request("crop box is outside the media box"));
        }
        leaf.crop = crop;
    }
    Ok(())
}

fn apply_delete(leaves: Vec<Leaf>, ranges: &[PageRange]) -> Outcome<Vec<Leaf>> {
    let removed = expand_ranges(leaves.len(), ranges)?;
    let mut dropping = HashSet::new();
    for index in removed {
        let _: bool = dropping.insert(index);
    }
    Ok(leaves
        .into_iter()
        .enumerate()
        .filter(|(index, _)| !dropping.contains(index))
        .map(|(_, leaf)| leaf)
        .collect())
}

fn apply_insert(leaves: Vec<Leaf>, at: u32, size: Option<[f64; 2]>) -> Outcome<Vec<Leaf>> {
    let index = usize::try_from(at).unwrap_or(usize::MAX);
    if index > leaves.len() {
        return Err(Failure::request("insertBlank position is out of range"));
    }
    let media = match size {
        Some([width, height]) => {
            if !(width.is_finite() && height.is_finite() && width > 0.0_f64 && height > 0.0_f64) {
                return Err(Failure::request("blank page size is out of range"));
            }
            [0.0_f64, 0.0_f64, width, height]
        }
        None => neighbour_media(&leaves, index)?,
    };
    let mut next = leaves;
    next.insert(index, blank_leaf(media));
    Ok(next)
}

fn apply_reorder(leaves: Vec<Leaf>, order: &[u32]) -> Outcome<Vec<Leaf>> {
    if order.len() != leaves.len() {
        return Err(Failure::request(
            "reorder is not a permutation of the pages",
        ));
    }
    let mut seen = vec![false; leaves.len()];
    let mut indexes = Vec::with_capacity(order.len());
    for &index in order {
        let position = usize::try_from(index).unwrap_or(usize::MAX);
        let Some(slot) = seen.get_mut(position) else {
            return Err(Failure::request("reorder index is out of range"));
        };
        if *slot {
            return Err(Failure::request("reorder repeats a page"));
        }
        *slot = true;
        indexes.push(position);
    }
    let mut taken: Vec<Option<Leaf>> = leaves.into_iter().map(Some).collect();
    let mut next = Vec::with_capacity(indexes.len());
    for position in indexes {
        let Some(slot) = taken.get_mut(position) else {
            return Err(Failure::request("reorder index is out of range"));
        };
        let Some(leaf) = slot.take() else {
            return Err(Failure::request("reorder repeats a page"));
        };
        next.push(leaf);
    }
    Ok(next)
}

fn apply_rotate(leaves: &mut [Leaf], pages: &[PageRange], degrees: i32) -> Outcome<()> {
    let delta = match degrees {
        90_i32 | 180_i32 | 270_i32 => degrees,
        _ => return Err(Failure::request("rotation must be 90, 180 or 270")),
    };
    for index in expand_ranges(leaves.len(), pages)? {
        let Some(leaf) = leaves.get_mut(index) else {
            return Err(Failure::request("rotate page is out of range"));
        };
        leaf.rotate = add_rotation(leaf.rotate, delta);
    }
    Ok(())
}

fn apply_select(leaves: &[Leaf], ranges: &[PageRange]) -> Outcome<Vec<Leaf>> {
    let indexes = expand_ranges(leaves.len(), ranges)?;
    let mut next = Vec::with_capacity(indexes.len());
    for index in indexes {
        let Some(leaf) = leaves.get(index) else {
            return Err(Failure::request("select page is out of range"));
        };
        next.push(leaf.clone());
    }
    Ok(next)
}

fn apply_step(
    document: &Document<'_>,
    mut leaves: Vec<Leaf>,
    step: &Step,
    signatures: Signatures,
) -> Outcome<Vec<Leaf>> {
    match step {
        Step::Crop { pages, rectangle } => apply_crop(&mut leaves, pages, *rectangle)?,
        Step::Delete { ranges } => return apply_delete(leaves, ranges),
        Step::Flatten => flatten_all(document, &mut leaves, signatures)?,
        Step::InsertBlank { at, size } => return apply_insert(leaves, *at, *size),
        Step::Reorder { order } => return apply_reorder(leaves, order),
        Step::Rotate { degrees, pages } => apply_rotate(&mut leaves, pages, *degrees)?,
        Step::Select { ranges } => return apply_select(&leaves, ranges),
    }
    Ok(leaves)
}

fn appearance_ref(document: &Document<'_>, dict: &Dict) -> Outcome<Option<ObjRef>> {
    let Some(appearances) = dict.get(b"AP") else {
        return Ok(None);
    };
    let resolved = document.follow(appearances)?;
    let Some(appearance_dict) = resolved.as_dict() else {
        return Ok(None);
    };
    let Some(normal) = appearance_dict.get(b"N") else {
        return Ok(None);
    };
    let Some(reference) = normal.as_reference() else {
        return Ok(None);
    };
    let loaded = document.follow(normal)?;
    if loaded.as_stream().is_some() {
        return Ok(Some(reference));
    }
    let Some(states) = loaded.as_dict() else {
        return Ok(None);
    };
    let Some(state) = dict.get(b"AS").and_then(Object::as_name) else {
        return Ok(None);
    };
    Ok(states.get(state).and_then(Object::as_reference))
}

fn blank_dict(leaf: &Leaf) -> Dict {
    let mut dict = Dict::default();
    dict.insert(b"Type", name(b"Page"));
    dict.insert(b"MediaBox", rect_object(leaf.media));
    write_crop_rotate(&mut dict, leaf);
    dict.insert(b"Resources", Object::Dict(Dict::default()));
    dict
}

const fn blank_leaf(media: [f64; 4]) -> Leaf {
    Leaf {
        appended: Vec::new(),
        crop: media,
        flat_font: None,
        media,
        rotate: 0,
        source: None,
        xobjects: Vec::new(),
    }
}

fn chunks(len: usize, size: usize) -> Vec<Vec<usize>> {
    let mut groups = Vec::new();
    let mut index = 0_usize;
    while index < len {
        let end = index.saturating_add(size).min(len);
        let mut group = Vec::new();
        let mut cursor = index;
        while cursor < end {
            group.push(cursor);
            cursor = cursor.saturating_add(1);
        }
        groups.push(group);
        index = end;
    }
    groups
}

fn decode_split(payload: &[u8]) -> Outcome<(SplitPlan, Options)> {
    let mut cursor = Cursor::new(payload);
    let options = cursor.options()?;
    let plan = match cursor.u32()? {
        1 => SplitPlan::EveryPages(cursor.positive()?),
        2 => SplitPlan::Ranges(cursor.ranges()?),
        3 => SplitPlan::MaxBytes(cursor.u64()?),
        _ => return Err(Failure::request("unknown split plan")),
    };
    if matches!(plan, SplitPlan::MaxBytes(0)) {
        return Err(Failure::request("maxBytes must be at least 1"));
    }
    cursor.finish()?;
    Ok((plan, options))
}

fn decode_step(cursor: &mut Cursor<'_>) -> Outcome<Step> {
    match cursor.u32()? {
        1 => Ok(Step::Select {
            ranges: cursor.ranges()?,
        }),
        2 => Ok(Step::Delete {
            ranges: cursor.ranges()?,
        }),
        3 => {
            let count = cursor.u32()?;
            let mut order = Vec::new();
            for _ in 0..count {
                order.push(cursor.u32()?);
            }
            Ok(Step::Reorder { order })
        }
        4 => {
            let degrees = i32::try_from(cursor.u32()?).unwrap_or(i32::MAX);
            Ok(Step::Rotate {
                degrees,
                pages: cursor.ranges()?,
            })
        }
        5 => {
            let rectangle = [cursor.f64()?, cursor.f64()?, cursor.f64()?, cursor.f64()?];
            Ok(Step::Crop {
                pages: cursor.ranges()?,
                rectangle,
            })
        }
        6 => Ok(Step::Flatten),
        7 => {
            let at = cursor.u32()?;
            let size = if cursor.u32()? == 0 {
                None
            } else {
                Some([cursor.f64()?, cursor.f64()?])
            };
            Ok(Step::InsertBlank { at, size })
        }
        _ => Err(Failure::request("unknown transform step")),
    }
}

fn decode_transform(payload: &[u8]) -> Outcome<(Options, Vec<Step>)> {
    let mut cursor = Cursor::new(payload);
    let options = cursor.options()?;
    let count = cursor.u32()?;
    let mut steps = Vec::new();
    for _ in 0..count {
        steps.push(decode_step(&mut cursor)?);
    }
    cursor.finish()?;
    Ok((options, steps))
}

fn destination_anchor(document: &Document<'_>, object: &Object) -> Outcome<Anchor> {
    Ok(
        explicit_destination(document, object)?.map_or(Anchor::External, |destination| {
            Anchor::Page(destination.page)
        }),
    )
}

fn dict_is_signature(dict: &Dict) -> bool {
    dict.get(b"FT").and_then(Object::as_name) == Some(b"Sig".as_slice())
        || dict.get(b"Type").and_then(Object::as_name) == Some(b"Sig".as_slice())
        || (dict.get(b"ByteRange").is_some()
            && dict.get(b"Contents").is_some()
            && dict.get(b"Filter").is_some())
}

fn emit(document: &Document<'_>, leaves: &[Leaf]) -> Outcome<Vec<u8>> {
    let mut kept = HashSet::new();
    for leaf in leaves {
        if let Some(number) = leaf
            .source
            .as_ref()
            .and_then(|page| page.obj_ref.map(|reference| reference.number))
        {
            let _: bool = kept.insert(number);
        }
    }
    let mut pages = Vec::with_capacity(leaves.len());
    let mut widgets = Vec::new();
    for leaf in leaves {
        pages.push(write::CopiedPage {
            dict: source_dict(document, leaf, &kept, &mut widgets)?,
            source: leaf
                .source
                .as_ref()
                .and_then(|page| page.obj_ref.map(|reference| reference.number)),
            streams: leaf.appended.clone(),
        });
    }
    let mut seen = HashSet::new();
    let mut fields = Vec::new();
    for reference in widgets {
        if seen.insert(reference.number) {
            fields.push(reference.number);
        }
    }
    write::assemble_document(document, &pages, &outline_pieces(document, &kept)?, &fields)
}

fn expand_ranges(len: usize, ranges: &[PageRange]) -> Outcome<Vec<usize>> {
    if ranges.is_empty() {
        return Err(Failure::request("page range list is empty"));
    }
    let mut indexes = Vec::new();
    for range in ranges {
        if range.start > range.end {
            return Err(Failure::request("page range is reversed"));
        }
        let start = usize::try_from(range.start).unwrap_or(usize::MAX);
        let end = usize::try_from(range.end).unwrap_or(usize::MAX);
        if end >= len {
            return Err(Failure::request("page range is out of range"));
        }
        let mut index = start;
        loop {
            indexes.push(index);
            if index == end {
                break;
            }
            index = index.saturating_add(1);
        }
    }
    Ok(indexes)
}

fn explicit_destination(document: &Document<'_>, object: &Object) -> Outcome<Option<ExplicitDest>> {
    let resolved = document.follow(object)?;
    if let Some(name) = resolved.as_name().map(<[u8]>::to_vec) {
        return named_destination(document, &name);
    }
    if let Some(name) = resolved.as_string().map(<[u8]>::to_vec) {
        return named_destination(document, &name);
    }
    destination_array(document, &resolved)
}

pub(crate) fn destination_array(
    document: &Document<'_>,
    object: &Object,
) -> Outcome<Option<ExplicitDest>> {
    let resolved = document.follow(object)?;
    let destination = resolved
        .as_dict()
        .and_then(|dict| dict.get(b"D"))
        .map(|value| document.follow(value))
        .transpose()?;
    let Some(items) = destination.as_deref().unwrap_or(&resolved).as_array() else {
        return Ok(None);
    };
    let Some(first) = items.first() else {
        return Ok(None);
    };
    let Some(reference) = first.as_reference() else {
        return Ok(None);
    };
    let page = document.load(reference)?;
    if !name_is(page.as_dict(), b"Type", b"Page") {
        return Ok(None);
    }
    let mut tail = Vec::new();
    for item in items.get(1..).unwrap_or_default() {
        tail.push(plain_object(item));
    }
    Ok(Some(ExplicitDest {
        page: reference.number,
        tail,
    }))
}

fn field_is_signature(
    document: &Document<'_>,
    dict: &Dict,
    visited: &mut HashSet<u32>,
) -> Outcome<bool> {
    if dict_is_signature(dict) {
        return Ok(true);
    }
    if let Some(value) = dict.get(b"V") {
        let resolved = document.follow(value)?;
        if resolved.as_dict().is_some_and(dict_is_signature) {
            return Ok(true);
        }
    }
    let Some(parent) = dict.get(b"Parent") else {
        return Ok(false);
    };
    if let Some(parent_ref) = parent.as_reference()
        && !visited.insert(parent_ref.number)
    {
        return Ok(false);
    }
    let resolved = document.follow(parent)?;
    let Some(parent_dict) = resolved.as_dict() else {
        return Ok(false);
    };
    if name_is(Some(parent_dict), b"Type", b"Page") {
        return Ok(false);
    }
    field_is_signature(document, parent_dict, visited)
}

fn inherited_field_entry(
    document: &Document<'_>,
    dict: &Dict,
    key: &[u8],
) -> Outcome<Option<Object>> {
    let mut visited: HashSet<u32> = HashSet::new();
    let mut current = dict.clone();
    loop {
        if let Some(value) = current.get(key) {
            let resolved = document.follow(value)?;
            if !matches!(*resolved, Object::Null) {
                return Ok(Some((*resolved).clone()));
            }
        }
        let Some(parent) = current.get(b"Parent") else {
            return Ok(None);
        };
        if let Some(parent_ref) = parent.as_reference()
            && !visited.insert(parent_ref.number)
        {
            return Ok(None);
        }
        let resolved = document.follow(parent)?;
        let Some(parent_dict) = resolved.as_dict() else {
            return Ok(None);
        };
        if name_is(Some(parent_dict), b"Type", b"Page") {
            return Ok(None);
        }
        current = parent_dict.clone();
    }
}

fn decode_pdf_field_string(raw: &[u8]) -> Option<String> {
    if let Some(rest) = raw.strip_prefix(&[0xFE, 0xFF]) {
        if !rest.len().is_multiple_of(2) {
            return None;
        }
        let units: Vec<u16> = rest
            .as_chunks::<2>()
            .0
            .iter()
            .map(|&pair| u16::from_be_bytes(pair))
            .collect();
        return String::from_utf16(&units).ok();
    }
    if let Some(rest) = raw.strip_prefix(&[0xEF, 0xBB, 0xBF]) {
        return String::from_utf8(rest.to_vec()).ok();
    }
    let mut out = String::with_capacity(raw.len());
    for &byte in raw {
        if (0x20..=0x7E).contains(&byte) || (0xA0..=0xFF).contains(&byte) {
            out.push(char::from(byte));
        } else if (0x80..=0x9F).contains(&byte) {
            let unicode = win_ansi_unicode(byte);
            if unicode != 0
                && let Some(ch) = char::from_u32(u32::from(unicode))
            {
                out.push(ch);
            } else {
                return None;
            }
        } else if matches!(byte, b'\t' | b'\n' | b'\r') {
            out.push(' ');
        } else {
            return None;
        }
    }
    Some(out)
}

fn widget_value_text(
    document: &Document<'_>,
    value: &Object,
    field_type: Option<&[u8]>,
) -> Outcome<FieldValueText> {
    match value {
        Object::String(bytes) => {
            let Some(decoded) = decode_pdf_field_string(bytes) else {
                return Ok(FieldValueText::Unrenderable);
            };
            let trimmed = decoded.trim();
            Ok(if trimmed.is_empty() {
                FieldValueText::Empty
            } else {
                FieldValueText::Text(trimmed.to_owned())
            })
        }
        Object::Name(bytes) => {
            if field_type == Some(b"Btn".as_slice()) {
                if bytes == b"Off" || bytes.is_empty() {
                    Ok(FieldValueText::Empty)
                } else {
                    Ok(FieldValueText::Text("X".to_owned()))
                }
            } else {
                let Some(decoded) = decode_pdf_field_string(bytes) else {
                    return Ok(FieldValueText::Unrenderable);
                };
                let trimmed = decoded.trim();
                Ok(if trimmed.is_empty() {
                    FieldValueText::Empty
                } else {
                    FieldValueText::Text(trimmed.to_owned())
                })
            }
        }
        Object::Array(items) => {
            let mut parts = Vec::new();
            for item in items {
                let resolved = document.follow(item)?;
                match &*resolved {
                    Object::String(bytes) | Object::Name(bytes) => {
                        let Some(decoded) = decode_pdf_field_string(bytes) else {
                            return Ok(FieldValueText::Unrenderable);
                        };
                        let trimmed = decoded.trim();
                        if !trimmed.is_empty() {
                            parts.push(trimmed.to_owned());
                        }
                    }
                    Object::Null => {}
                    Object::Array(_)
                    | Object::Bool(_)
                    | Object::Dict(_)
                    | Object::Integer(_)
                    | Object::Real(_)
                    | Object::Ref(_)
                    | Object::Stream(_) => return Ok(FieldValueText::Unrenderable),
                }
            }
            Ok(if parts.is_empty() {
                FieldValueText::Empty
            } else {
                FieldValueText::Text(parts.join(", "))
            })
        }
        Object::Null => Ok(FieldValueText::Empty),
        Object::Bool(_)
        | Object::Dict(_)
        | Object::Integer(_)
        | Object::Real(_)
        | Object::Ref(_)
        | Object::Stream(_) => Ok(FieldValueText::Unrenderable),
    }
}

fn synthesize_widget_value(
    document: &Document<'_>,
    dict: &Dict,
    font_name: &[u8],
) -> Outcome<SynthesizedValue> {
    let Some(value) = inherited_field_entry(document, dict, b"V")? else {
        return Ok(SynthesizedValue::Empty);
    };
    let ft_obj = inherited_field_entry(document, dict, b"FT")?;
    let field_type = ft_obj.as_ref().and_then(Object::as_name);
    let text = match widget_value_text(document, &value, field_type)? {
        FieldValueText::Empty => return Ok(SynthesizedValue::Empty),
        FieldValueText::Unrenderable => return Ok(SynthesizedValue::Preserved),
        FieldValueText::Text(found) => found,
    };
    let Some(encoded) = encode_win_ansi(&text) else {
        return Ok(SynthesizedValue::Preserved);
    };
    let Some(rect) = read_rect(document, dict.get(b"Rect"))? else {
        return Ok(SynthesizedValue::Preserved);
    };
    let width = rect[2] - rect[0];
    let height = rect[3] - rect[1];
    if !(width > 0.0_f64 && height > 0.0_f64) {
        return Ok(SynthesizedValue::Preserved);
    }
    let font_size = (height * 0.65_f64).clamp(6.0_f64, 14.0_f64);
    let tx = rect[0] + 2.0_f64.min(width * 0.1_f64);
    let ty = rect[1] + ((height - font_size * 0.72_f64) * 0.5_f64).max(1.0_f64);
    let mut out = b"q\n".to_vec();
    push_real(&mut out, rect[0]);
    out.push(b' ');
    push_real(&mut out, rect[1]);
    out.push(b' ');
    push_real(&mut out, width);
    out.push(b' ');
    push_real(&mut out, height);
    out.extend_from_slice(b" re W n\n0 g\nBT /");
    out.extend_from_slice(font_name);
    out.push(b' ');
    push_real(&mut out, font_size);
    out.extend_from_slice(b" Tf 1 0 0 1 ");
    push_real(&mut out, tx);
    out.push(b' ');
    push_real(&mut out, ty);
    out.extend_from_slice(b" Tm ");
    serialize(&mut out, &Object::String(encoded), &Object::Ref);
    out.extend_from_slice(b" Tj ET\nQ\n");
    Ok(SynthesizedValue::Painted(out))
}

fn font_names(document: &Document<'_>, dict: &Dict) -> HashSet<Vec<u8>> {
    let mut names = HashSet::new();
    let Some(resources) = dict.get(b"Resources") else {
        return names;
    };
    let Ok(resolved_resources) = document.follow(resources) else {
        return names;
    };
    let Some(resource_dict) = resolved_resources.as_dict() else {
        return names;
    };
    let Some(fonts) = resource_dict.get(b"Font") else {
        return names;
    };
    let Ok(resolved_fonts) = document.follow(fonts) else {
        return names;
    };
    let Some(font_dict) = resolved_fonts.as_dict() else {
        return names;
    };
    for (font_name, _) in &font_dict.entries {
        let _: bool = names.insert(font_name.clone());
    }
    names
}

fn fresh_font_name(used: &HashSet<Vec<u8>>) -> Vec<u8> {
    for counter in 0..MAX_NAME_TRIES {
        let candidate = format!("SkFlatF{counter}").into_bytes();
        if !used.contains(&candidate) {
            return candidate;
        }
    }
    b"SkFlatFont".to_vec()
}

fn filter_annots(
    document: &Document<'_>,
    annots: &Object,
    kept: &HashSet<u32>,
    widgets: &mut Vec<ObjRef>,
) -> Outcome<Option<Object>> {
    let resolved = document.follow(annots)?;
    let Some(items) = resolved.as_array() else {
        return Ok(Some(annots.clone()));
    };
    let mut kept_items = Vec::new();
    for item in items {
        let Some(reference) = item.as_reference() else {
            kept_items.push(item.clone());
            continue;
        };
        let object = document.load(reference)?;
        let Some(dict) = object.as_dict() else {
            continue;
        };
        if is_link(dict) && !link_kept(document, dict, kept)? {
            continue;
        }
        if is_widget(dict) {
            widgets.push(reference);
        }
        kept_items.push(Object::Ref(reference));
    }
    Ok((!kept_items.is_empty()).then_some(Object::Array(kept_items)))
}

fn flatten_all(
    document: &Document<'_>,
    leaves: &mut [Leaf],
    signatures: Signatures,
) -> Outcome<()> {
    for leaf in leaves {
        flatten_leaf(document, leaf, signatures)?;
    }
    Ok(())
}

fn flatten_leaf(document: &Document<'_>, leaf: &mut Leaf, signatures: Signatures) -> Outcome<()> {
    let Some(page) = leaf.source.as_mut() else {
        return Ok(());
    };
    let Some(annots) = page.dict.get(b"Annots").cloned() else {
        return Ok(());
    };
    let resolved = document.follow(&annots)?;
    let Some(items) = resolved.as_array() else {
        return Ok(());
    };
    let mut kept_items = Vec::new();
    let mut used = xobject_names(document, &page.dict);
    let used_fonts = font_names(document, &page.dict);
    let flat_font_name = leaf
        .flat_font
        .clone()
        .unwrap_or_else(|| fresh_font_name(&used_fonts));
    let mut used_flat_font = false;
    let mut additions = Vec::new();
    let mut synthesized_streams = Vec::new();
    for item in items {
        let Some(reference) = item.as_reference() else {
            kept_items.push(item.clone());
            continue;
        };
        let object = document.load(reference)?;
        let Some(dict) = object.as_dict() else {
            continue;
        };
        if !is_widget(dict) {
            kept_items.push(Object::Ref(reference));
            continue;
        }
        let mut sig_visited = HashSet::from([reference.number]);
        if field_is_signature(document, dict, &mut sig_visited)?
            && matches!(signatures, Signatures::Preserve)
        {
            kept_items.push(Object::Ref(reference));
            continue;
        }
        if let Some(appearance) = appearance_ref(document, dict)?
            && let Some(content) = widget_content(document, dict, appearance, &used)?
        {
            let _: bool = used.insert(content.name.clone());
            additions.push(content);
            continue;
        }
        match synthesize_widget_value(document, dict, &flat_font_name)? {
            SynthesizedValue::Empty => {}
            SynthesizedValue::Preserved => kept_items.push(Object::Ref(reference)),
            SynthesizedValue::Painted(ops) => {
                used_flat_font = true;
                synthesized_streams.push(ops);
            }
        }
    }
    for baked in additions {
        leaf.xobjects.push((baked.name, baked.reference));
        leaf.appended.push(baked.bytes);
    }
    if used_flat_font {
        leaf.flat_font = Some(flat_font_name);
        leaf.appended.extend(synthesized_streams);
    }
    page.dict
        .entries
        .retain(|(key, _)| key.as_slice() != b"Annots");
    if !kept_items.is_empty() {
        page.dict.insert(b"Annots", Object::Array(kept_items));
    }
    Ok(())
}

fn followed_dict(document: &Document<'_>, object: &Object) -> Outcome<Dict> {
    let resolved = document.follow(object)?;
    Ok(resolved.as_dict().cloned().unwrap_or_default())
}

fn form_bytes(names: &[Vec<u8>], matrix: [f64; 6]) -> Vec<u8> {
    let mut out = b"q\n".to_vec();
    for value in matrix {
        push_real(&mut out, value);
        out.push(b' ');
    }
    out.extend_from_slice(b"cm\n");
    for name in names {
        out.push(b'/');
        out.extend_from_slice(name);
        out.extend_from_slice(b" Do\n");
    }
    out.extend_from_slice(b"Q\n");
    out
}

fn fresh_name(used: &HashSet<Vec<u8>>, index: usize) -> Vec<u8> {
    let mut counter = index;
    while counter < index.saturating_add(MAX_NAME_TRIES) {
        let name = format!("Sk{counter}").into_bytes();
        if !used.contains(&name) {
            return name;
        }
        counter = counter.saturating_add(1);
    }
    b"SkFlat".to_vec()
}

fn groups_for(
    document: &Document<'_>,
    leaves: &[Leaf],
    plan: &SplitPlan,
) -> Outcome<Vec<Vec<usize>>> {
    match plan {
        SplitPlan::EveryPages(count) => {
            let size = usize::try_from(*count).unwrap_or(0);
            if size == 0 {
                return Err(Failure::request("everyPages must be at least 1"));
            }
            Ok(chunks(leaves.len(), size))
        }
        SplitPlan::MaxBytes(max_bytes) => {
            if *max_bytes == 0 {
                return Err(Failure::request("maxBytes must be at least 1"));
            }
            let costs = page_costs(document, leaves)?;
            Ok(group_by_bytes(&costs, *max_bytes))
        }
        SplitPlan::Ranges(ranges) => {
            let mut groups = Vec::with_capacity(ranges.len());
            for range in ranges {
                groups.push(expand_ranges(leaves.len(), &[*range])?);
            }
            Ok(groups)
        }
    }
}

fn group_by_bytes(costs: &[Cost], max_bytes: u64) -> Vec<Vec<usize>> {
    let mut groups = Vec::new();
    let mut current = Vec::new();
    let mut used = HashSet::new();
    let mut total = DOCUMENT_OVERHEAD;
    for (index, cost) in costs.iter().enumerate() {
        let extra = page_extra(cost, &used);
        if !current.is_empty() && total.saturating_add(extra) > max_bytes {
            groups.push(mem::take(&mut current));
            used.clear();
            total = DOCUMENT_OVERHEAD;
            let alone = page_extra(cost, &used);
            remember(cost, &mut used);
            current.push(index);
            total = total.saturating_add(alone);
        } else {
            remember(cost, &mut used);
            current.push(index);
            total = total.saturating_add(extra);
        }
    }
    if !current.is_empty() {
        groups.push(current);
    }
    groups
}

fn estimate_chunk_len(costs: &[Cost], start: usize, max_chunk_bytes: u64) -> usize {
    let mut used = HashSet::new();
    let mut total = DOCUMENT_OVERHEAD;
    let mut count = 0_usize;
    for cost in costs.get(start..).unwrap_or_default() {
        let extra = page_extra(cost, &used);
        if count > 0 && total.saturating_add(extra) > max_chunk_bytes {
            break;
        }
        remember(cost, &mut used);
        total = total.saturating_add(extra);
        count = count.saturating_add(1);
    }
    count.max(1)
}

fn emit_contiguous(
    document: &Document<'_>,
    leaves: &[Leaf],
    start: usize,
    count: usize,
) -> Outcome<Vec<u8>> {
    let end = start.saturating_add(count);
    let slice = leaves
        .get(start..end)
        .ok_or_else(|| Failure::request("split page range is out of range"))?;
    emit(document, slice)
}

fn pack_chunk(
    document: &Document<'_>,
    leaves: &[Leaf],
    costs: &[Cost],
    cursor: usize,
    max_chunk_bytes: u64,
) -> Outcome<(usize, Vec<u8>, bool)> {
    let remaining = leaves.len().saturating_sub(cursor);
    let estimate = estimate_chunk_len(costs, cursor, max_chunk_bytes).clamp(1, remaining);
    let first = emit_contiguous(document, leaves, cursor, estimate)?;
    if u64::try_from(first.len()).unwrap_or(u64::MAX) <= max_chunk_bytes {
        let mut low = estimate;
        let mut best = first;
        if low < remaining {
            let mut step = 1_usize;
            let mut high = remaining;
            let mut exceeded = false;
            while low < remaining {
                let probe = low.saturating_add(step).min(remaining);
                let candidate = emit_contiguous(document, leaves, cursor, probe)?;
                if u64::try_from(candidate.len()).unwrap_or(u64::MAX) <= max_chunk_bytes {
                    low = probe;
                    best = candidate;
                    step = step.saturating_mul(2);
                } else {
                    high = probe;
                    exceeded = true;
                    break;
                }
            }
            if exceeded {
                while low.saturating_add(1) < high {
                    let mid = low.saturating_add(high.saturating_sub(low).div_euclid(2));
                    let candidate = emit_contiguous(document, leaves, cursor, mid)?;
                    if u64::try_from(candidate.len()).unwrap_or(u64::MAX) <= max_chunk_bytes {
                        low = mid;
                        best = candidate;
                    } else {
                        high = mid;
                    }
                }
            }
        }
        return Ok((low, best, false));
    }
    if estimate == 1 {
        return Ok((1, first, true));
    }
    let mut low = 0_usize;
    let mut high = estimate;
    let mut best: Option<Vec<u8>> = None;
    let mut single_over: Option<Vec<u8>> = None;
    while low.saturating_add(1) < high {
        let mid = low.saturating_add(high.saturating_sub(low).div_euclid(2));
        let candidate = emit_contiguous(document, leaves, cursor, mid)?;
        if u64::try_from(candidate.len()).unwrap_or(u64::MAX) <= max_chunk_bytes {
            low = mid;
            best = Some(candidate);
        } else {
            if mid == 1 {
                single_over = Some(candidate);
            }
            high = mid;
        }
    }
    if let Some(chunk_bytes) = best {
        Ok((low, chunk_bytes, false))
    } else {
        let bytes = match single_over {
            Some(cached) => cached,
            None => emit_contiguous(document, leaves, cursor, 1)?,
        };
        Ok((1, bytes, true))
    }
}

fn initial_leaves(document: &Document<'_>) -> Outcome<Vec<Leaf>> {
    let pages = document.selected_pages(None)?;
    if pages.is_empty() {
        return Err(Failure::invalid("document has no pages"));
    }
    Ok(pages.into_iter().map(leaf_from_page).collect())
}

fn inside(crop: [f64; 4], media: [f64; 4]) -> bool {
    crop[0] >= media[0] && crop[1] >= media[1] && crop[2] <= media[2] && crop[3] <= media[3]
}

fn is_link(dict: &Dict) -> bool {
    dict.get(b"Subtype").and_then(Object::as_name) == Some(b"Link".as_slice())
}

fn is_widget(dict: &Dict) -> bool {
    dict.get(b"Subtype").and_then(Object::as_name) == Some(b"Widget".as_slice())
        || dict.get(b"FT").is_some()
}

const fn leaf_from_page(page: Page) -> Leaf {
    let crop = page.info().crop_box;
    let media = page.info().media_box;
    let rotate = page.info().rotate;
    Leaf {
        appended: Vec::new(),
        crop,
        flat_font: None,
        media,
        rotate,
        source: Some(page),
        xobjects: Vec::new(),
    }
}

fn link_anchor(document: &Document<'_>, dict: &Dict) -> Outcome<Anchor> {
    if let Some(destination) = dict.get(b"Dest") {
        return destination_anchor(document, destination);
    }
    let Some(action) = dict.get(b"A") else {
        return Ok(Anchor::External);
    };
    let resolved = document.follow(action)?;
    let Some(action_dict) = resolved.as_dict() else {
        return Ok(Anchor::External);
    };
    if action_dict.get(b"S").and_then(Object::as_name) != Some(b"GoTo".as_slice()) {
        return Ok(Anchor::External);
    }
    action_dict.get(b"D").map_or_else(
        || Ok(Anchor::External),
        |destination| destination_anchor(document, destination),
    )
}

fn link_kept(document: &Document<'_>, dict: &Dict, kept: &HashSet<u32>) -> Outcome<bool> {
    Ok(match link_anchor(document, dict)? {
        Anchor::External => true,
        Anchor::Page(page) => kept.contains(&page),
    })
}

fn matrix_of(document: &Document<'_>, object: Option<&Object>) -> [f64; 6] {
    let identity = [1.0_f64, 0.0_f64, 0.0_f64, 1.0_f64, 0.0_f64, 0.0_f64];
    let Some(value) = object else {
        return identity;
    };
    let Ok(resolved) = document.follow(value) else {
        return identity;
    };
    let Some(items) = resolved.as_array() else {
        return identity;
    };
    if items.len() < 6 {
        return identity;
    }
    let mut matrix = identity;
    for (slot, item) in matrix.iter_mut().zip(items) {
        if let Ok(followed) = document.follow(item)
            && let Some(number) = followed.as_number()
        {
            *slot = number;
        }
    }
    matrix
}

fn is_page_tree(object: &Object) -> bool {
    matches!(
        object
            .as_dict()
            .and_then(|dict| dict.get(b"Type"))
            .and_then(Object::as_name),
        Some(b"Page" | b"Pages")
    )
}

fn measure_object(
    document: &Document<'_>,
    object: &Object,
    sizes: &mut HashMap<u32, u64>,
    foreign: &HashSet<u32>,
) -> Outcome<()> {
    match object {
        Object::Array(items) => {
            for item in items {
                measure_object(document, item, sizes, foreign)?;
            }
        }
        Object::Dict(dict) => {
            for (key, value) in &dict.entries {
                if key.as_slice() == b"Parent" {
                    continue;
                }
                measure_object(document, value, sizes, foreign)?;
            }
        }
        Object::Ref(reference) => {
            if foreign.contains(&reference.number) || sizes.contains_key(&reference.number) {
                return Ok(());
            }
            let loaded = document.load(*reference)?;
            if is_page_tree(&loaded) {
                return Ok(());
            }
            let _: Option<u64> = sizes.insert(reference.number, object_cost(document, &loaded));
            measure_object(document, &loaded, sizes, foreign)?;
        }
        Object::Stream(stream) => {
            for (key, value) in &stream.dict.entries {
                if key.as_slice() != b"Length" {
                    measure_object(document, value, sizes, foreign)?;
                }
            }
        }
        Object::Bool(_)
        | Object::Integer(_)
        | Object::Name(_)
        | Object::Null
        | Object::Real(_)
        | Object::String(_) => {}
    }
    Ok(())
}

fn name(bytes: &[u8]) -> Object {
    Object::Name(bytes.to_vec())
}

fn name_is(dict: Option<&Dict>, key: &[u8], expected: &[u8]) -> bool {
    dict.and_then(|entry| entry.get(key))
        .and_then(Object::as_name)
        == Some(expected)
}

fn name_tree_get(
    document: &Document<'_>,
    object: &Object,
    wanted: &[u8],
    depth: usize,
) -> Outcome<Option<Object>> {
    if depth > 32 {
        return Ok(None);
    }
    let resolved = document.follow(object)?;
    let Some(dict) = resolved.as_dict() else {
        return Ok(None);
    };
    if let Some(names) = dict.get(b"Names") {
        let resolved_names = document.follow(names)?;
        if let Some(found) = pair_get(
            document,
            resolved_names.as_array().unwrap_or_default(),
            wanted,
        )? {
            return Ok(Some(found));
        }
    }
    if let Some(kids) = dict.get(b"Kids") {
        let resolved_kids = document.follow(kids)?;
        if let Some(items) = resolved_kids.as_array() {
            for kid in items {
                if let Some(found) = name_tree_get(document, kid, wanted, depth.saturating_add(1))?
                {
                    return Ok(Some(found));
                }
            }
        }
    }
    Ok(None)
}

fn named_destination(document: &Document<'_>, wanted: &[u8]) -> Outcome<Option<ExplicitDest>> {
    let Some(catalog) = document.catalog()? else {
        return Ok(None);
    };
    let Some(dict) = catalog.as_dict() else {
        return Ok(None);
    };
    if let Some(destinations) = dict.get(b"Dests") {
        let resolved = document.follow(destinations)?;
        if let Some(found) = resolved.as_dict().and_then(|map| map.get(wanted)) {
            return destination_array(document, found);
        }
    }
    let Some(names) = dict.get(b"Names") else {
        return Ok(None);
    };
    let resolved_names = document.follow(names)?;
    let Some(tree) = resolved_names.as_dict().and_then(|map| map.get(b"Dests")) else {
        return Ok(None);
    };
    let Some(found) = name_tree_get(document, tree, wanted, 0)? else {
        return Ok(None);
    };
    destination_array(document, &found)
}

fn neighbour_media(leaves: &[Leaf], index: usize) -> Outcome<[f64; 4]> {
    if let Some(leaf) = leaves.get(index) {
        return Ok(leaf.media);
    }
    if index > 0
        && let Some(leaf) = leaves.get(index.saturating_sub(1))
    {
        return Ok(leaf.media);
    }
    Err(Failure::request(
        "insertBlank needs a size or a neighbour page",
    ))
}

const fn normalize_rect(rect: [f64; 4]) -> [f64; 4] {
    [
        rect[0].min(rect[2]),
        rect[1].min(rect[3]),
        rect[0].max(rect[2]),
        rect[1].max(rect[3]),
    ]
}

fn object_cost(document: &Document<'_>, object: &Object) -> u64 {
    let stream = object.as_stream().and_then(|stream| {
        stream
            .encoded_bytes(document.bytes())
            .ok()
            .map(|bytes| u64::try_from(bytes.len()).unwrap_or(u64::MAX))
    });
    stream.unwrap_or(0).saturating_add(OBJECT_OVERHEAD)
}

fn outline_items(
    document: &Document<'_>,
    object: &Object,
    depth: usize,
    seen: &mut HashSet<u32>,
) -> Outcome<Vec<OutlineNode>> {
    if depth > MAX_OUTLINE_DEPTH {
        return Ok(Vec::new());
    }
    let mut nodes = Vec::new();
    let mut current = Some(object.clone());
    let mut guard = 0_usize;
    while let Some(item) = current {
        if guard >= MAX_OUTLINE_ITEMS {
            break;
        }
        guard = guard.saturating_add(1);
        if let Some(reference) = item.as_reference()
            && !seen.insert(reference.number)
        {
            break;
        }
        let resolved = document.follow(&item)?;
        let Some(dict) = resolved.as_dict() else {
            break;
        };
        let children = dict.get(b"First").map_or_else(
            || Ok(Vec::new()),
            |child| outline_items(document, child, depth.saturating_add(1), seen),
        )?;
        let destination = dict
            .get(b"Dest")
            .map(|destination| explicit_destination(document, destination))
            .transpose()?
            .flatten()
            .or(action_destination(document, dict)?);
        nodes.push(OutlineNode {
            children,
            destination,
            title: title_object(document, dict),
        });
        current = dict.get(b"Next").cloned();
    }
    Ok(nodes)
}

pub(crate) fn link_page(document: &Document<'_>, dict: &Dict) -> Outcome<Option<u32>> {
    let destination = if let Some(dest) = dict.get(b"Dest") {
        explicit_destination(document, dest)?
    } else {
        action_destination(document, dict)?
    };
    Ok(destination.map(|dest| dest.page))
}

fn action_destination(document: &Document<'_>, dict: &Dict) -> Outcome<Option<ExplicitDest>> {
    let Some(action) = dict.get(b"A") else {
        return Ok(None);
    };
    let resolved = document.follow(action)?;
    let Some(action_dict) = resolved.as_dict() else {
        return Ok(None);
    };
    if action_dict.get(b"S").and_then(Object::as_name) != Some(b"GoTo".as_slice()) {
        return Ok(None);
    }
    action_dict.get(b"D").map_or_else(
        || Ok(None),
        |destination| explicit_destination(document, destination),
    )
}

fn page_costs(document: &Document<'_>, leaves: &[Leaf]) -> Outcome<Vec<Cost>> {
    let mut all_pages = HashSet::new();
    for leaf in leaves {
        if let Some(reference) = leaf.source.as_ref().and_then(|page| page.obj_ref) {
            let _: bool = all_pages.insert(reference.number);
        }
    }
    let mut costs = Vec::with_capacity(leaves.len());
    for leaf in leaves {
        costs.push(Cost {
            local: OBJECT_OVERHEAD.saturating_add(
                leaf.appended.iter().fold(0_u64, |total, bytes| {
                    total.saturating_add(u64::try_from(bytes.len()).unwrap_or(0))
                }),
            ),
            shared: shared_cost(document, leaf, &all_pages)?,
        });
    }
    Ok(costs)
}

fn page_extra(cost: &Cost, used: &HashSet<u32>) -> u64 {
    cost.shared
        .iter()
        .fold(cost.local, |total, (number, size)| {
            if used.contains(number) {
                total
            } else {
                total.saturating_add(*size)
            }
        })
}

fn pair_get(document: &Document<'_>, items: &[Object], wanted: &[u8]) -> Outcome<Option<Object>> {
    let mut index = 0_usize;
    while index < items.len() {
        let Some(key) = items.get(index) else {
            break;
        };
        let Some(value) = items.get(index.saturating_add(1)) else {
            break;
        };
        let resolved = document.follow(key)?;
        let bytes = resolved.as_string().or_else(|| resolved.as_name());
        if bytes == Some(wanted) {
            return Ok(Some(value.clone()));
        }
        index = index.saturating_add(2);
    }
    Ok(None)
}

fn placement(rect: [f64; 4], bbox: [f64; 4], matrix: [f64; 6]) -> Option<[f64; 6]> {
    let corners = [
        (bbox[0], bbox[1]),
        (bbox[2], bbox[1]),
        (bbox[0], bbox[3]),
        (bbox[2], bbox[3]),
    ];
    let mut min_x = f64::INFINITY;
    let mut max_x = f64::NEG_INFINITY;
    let mut min_y = f64::INFINITY;
    let mut max_y = f64::NEG_INFINITY;
    for (x, y) in corners {
        let mapped_x = x * matrix[0] + y * matrix[2] + matrix[4];
        let mapped_y = x * matrix[1] + y * matrix[3] + matrix[5];
        min_x = min_x.min(mapped_x);
        max_x = max_x.max(mapped_x);
        min_y = min_y.min(mapped_y);
        max_y = max_y.max(mapped_y);
    }
    let width = max_x - min_x;
    let height = max_y - min_y;
    if width.abs() < f64::EPSILON || height.abs() < f64::EPSILON {
        return None;
    }
    let scale_x = (rect[2] - rect[0]) / width;
    let scale_y = (rect[3] - rect[1]) / height;
    Some([
        scale_x,
        0.0_f64,
        0.0_f64,
        scale_y,
        rect[0] - min_x * scale_x,
        rect[1] - min_y * scale_y,
    ])
}

fn plain_object(object: &Object) -> Object {
    match object {
        Object::Array(items) => Object::Array(items.iter().map(plain_object).collect()),
        Object::Bool(value) => Object::Bool(*value),
        Object::Dict(dict) => {
            let mut copied = Dict::default();
            for (key, value) in &dict.entries {
                copied.insert(key, plain_object(value));
            }
            Object::Dict(copied)
        }
        Object::Integer(value) => Object::Integer(*value),
        Object::Name(value) => Object::Name(value.clone()),
        Object::Null | Object::Ref(_) | Object::Stream(_) => Object::Null,
        Object::Real(value) => Object::Real(*value),
        Object::String(value) => Object::String(value.clone()),
    }
}

fn prune_outlines(nodes: Vec<OutlineNode>, kept: &HashSet<u32>) -> Vec<OutlineNode> {
    let mut pruned = Vec::new();
    for node in nodes {
        let children = prune_outlines(node.children, kept);
        let destination = node
            .destination
            .filter(|destination| kept.contains(&destination.page));
        if destination.is_none() && children.is_empty() {
            continue;
        }
        pruned.push(OutlineNode {
            children,
            destination,
            title: node.title,
        });
    }
    pruned
}

fn outline_piece(node: OutlineNode) -> write::OutlinePiece {
    let (dest_page, dest_tail) = node.destination.map_or((None, Vec::new()), |destination| {
        (Some(destination.page), destination.tail)
    });
    write::OutlinePiece {
        children: node.children.into_iter().map(outline_piece).collect(),
        dest_page,
        dest_tail,
        title: node.title,
    }
}

fn outline_pieces(
    document: &Document<'_>,
    kept: &HashSet<u32>,
) -> Outcome<Vec<write::OutlinePiece>> {
    Ok(prune_outlines(read_outlines(document)?, kept)
        .into_iter()
        .map(outline_piece)
        .collect())
}

fn push_real(out: &mut Vec<u8>, value: f64) {
    if !value.is_finite() || value.abs() < 0.5e-10_f64 {
        out.push(b'0');
        return;
    }
    if value < 0.0_f64 {
        out.push(b'-');
    }
    let magnitude = value.abs();
    if magnitude >= MAX_REAL_FRACTION {
        push_unsigned(
            out,
            u64::try_from(f64_to_i64(magnitude.round())).unwrap_or(u64::MAX),
        );
        return;
    }
    let scaled = u64::try_from(f64_to_i64((magnitude * REAL_SCALE).round())).unwrap_or(0);
    let whole = scaled.checked_div(REAL_DIGITS).unwrap_or(0);
    let mut fraction = scaled.checked_rem(REAL_DIGITS).unwrap_or(0);
    push_unsigned(out, whole);
    if fraction == 0 {
        return;
    }
    let mut width = 10_usize;
    while fraction.is_multiple_of(10) {
        fraction = fraction.checked_div(10).unwrap_or(0);
        width = width.saturating_sub(1);
    }
    out.push(b'.');
    push_unsigned_padded(out, fraction, width);
}

fn push_unsigned(out: &mut Vec<u8>, value: u64) {
    let digits = value.to_string();
    out.extend_from_slice(digits.as_bytes());
}

fn push_unsigned_padded(out: &mut Vec<u8>, value: u64, width: usize) {
    let digits = value.to_string();
    let rendered = digits.as_bytes();
    let padding = width.saturating_sub(rendered.len());
    for _ in 0..padding {
        out.push(b'0');
    }
    out.extend_from_slice(rendered);
}

fn read_outlines(document: &Document<'_>) -> Outcome<Vec<OutlineNode>> {
    let Some(catalog) = document.catalog()? else {
        return Ok(Vec::new());
    };
    let Some(dict) = catalog.as_dict() else {
        return Ok(Vec::new());
    };
    let Some(outlines) = dict.get(b"Outlines") else {
        return Ok(Vec::new());
    };
    let resolved = document.follow(outlines)?;
    let Some(outline_dict) = resolved.as_dict() else {
        return Ok(Vec::new());
    };
    let Some(first) = outline_dict.get(b"First") else {
        return Ok(Vec::new());
    };
    outline_items(document, first, 0, &mut HashSet::new())
}

fn read_rect(document: &Document<'_>, object: Option<&Object>) -> Outcome<Option<[f64; 4]>> {
    let Some(value) = object else {
        return Ok(None);
    };
    let resolved = document.follow(value)?;
    let Some(items) = resolved.as_array() else {
        return Ok(None);
    };
    if items.len() < 4 {
        return Ok(None);
    }
    let mut values = [0.0_f64; 4];
    for (slot, item) in values.iter_mut().zip(items) {
        let followed = document.follow(item)?;
        let Some(number) = followed.as_number().filter(|number| number.is_finite()) else {
            return Ok(None);
        };
        *slot = number;
    }
    Ok(Some(normalize_rect(values)))
}

fn remember(cost: &Cost, used: &mut HashSet<u32>) {
    for (number, _) in &cost.shared {
        let _: bool = used.insert(*number);
    }
}

fn shared_cost(
    document: &Document<'_>,
    leaf: &Leaf,
    all_pages: &HashSet<u32>,
) -> Outcome<Vec<(u32, u64)>> {
    let Some(page) = &leaf.source else {
        return Ok(Vec::new());
    };
    let mut sizes = HashMap::new();
    let mut dict = page.dict.clone();
    dict.entries.retain(|(key, _)| key.as_slice() != b"Parent");
    if dict.get(b"Resources").is_none() {
        dict.insert(b"Resources", page.resources_for_write());
    }
    measure_object(document, &Object::Dict(dict), &mut sizes, all_pages)?;
    if let Some(reference) = page.obj_ref {
        let _: &mut u64 = sizes.entry(reference.number).or_insert(OBJECT_OVERHEAD);
    }
    Ok(sizes.into_iter().collect())
}

const fn signature_policy(options: Options) -> Signatures {
    if options.invalidate_signatures {
        Signatures::Invalidate
    } else {
        Signatures::Preserve
    }
}

fn emit_split(
    document: &Document<'_>,
    leaves: &[Leaf],
    indexes: &[usize],
    budget: Option<u64>,
    outputs: &mut Vec<SplitDocument>,
) -> Outcome<()> {
    let bytes = emit(document, &subset_of(leaves, indexes)?)?;
    let over_budget =
        budget.is_some_and(|limit| u64::try_from(bytes.len()).unwrap_or(u64::MAX) > limit);
    if over_budget && indexes.len() > 1 {
        drop(bytes);
        let (left, right) = indexes.split_at(indexes.len().div_euclid(2));
        emit_split(document, leaves, left, budget, outputs)?;
        emit_split(document, leaves, right, budget, outputs)?;
    } else {
        outputs.push(SplitDocument { bytes, over_budget });
    }
    Ok(())
}

fn subset_of(leaves: &[Leaf], indexes: &[usize]) -> Outcome<Vec<Leaf>> {
    let mut subset = Vec::with_capacity(indexes.len());
    for index in indexes {
        let Some(leaf) = leaves.get(*index) else {
            return Err(Failure::request("split page is out of range"));
        };
        subset.push(leaf.clone());
    }
    if subset.is_empty() {
        return Err(Failure::request("split produced an empty document"));
    }
    Ok(subset)
}

fn source_dict(
    document: &Document<'_>,
    leaf: &Leaf,
    kept: &HashSet<u32>,
    widgets: &mut Vec<ObjRef>,
) -> Outcome<Dict> {
    let Some(page) = &leaf.source else {
        return Ok(blank_dict(leaf));
    };
    let mut dict = page.dict.clone();
    dict.entries.retain(|(key, _)| key.as_slice() != b"Parent");
    dict.insert(b"Type", name(b"Page"));
    dict.insert(b"MediaBox", rect_object(leaf.media));
    write_crop_rotate(&mut dict, leaf);
    if dict.get(b"Resources").is_none() {
        dict.insert(b"Resources", page.resources_for_write());
    }
    if !leaf.xobjects.is_empty() {
        add_xobjects(document, &mut dict, &leaf.xobjects)?;
    }
    if let Some(font_name) = &leaf.flat_font {
        add_flat_font(document, &mut dict, font_name)?;
    }
    if let Some(annots) = dict.get(b"Annots").cloned() {
        match filter_annots(document, &annots, kept, widgets)? {
            Some(value) => dict.insert(b"Annots", value),
            None => {
                dict.entries.retain(|(key, _)| key.as_slice() != b"Annots");
            }
        }
    }
    Ok(dict)
}

fn title_object(document: &Document<'_>, dict: &Dict) -> Object {
    let Some(title) = dict.get(b"Title") else {
        return Object::String(b"Untitled".to_vec());
    };
    let Ok(resolved) = document.follow(title) else {
        return Object::String(b"Untitled".to_vec());
    };
    match &*resolved {
        Object::Name(bytes) => Object::Name(bytes.clone()),
        Object::String(bytes) => Object::String(bytes.clone()),
        Object::Array(_)
        | Object::Bool(_)
        | Object::Dict(_)
        | Object::Integer(_)
        | Object::Null
        | Object::Real(_)
        | Object::Ref(_)
        | Object::Stream(_) => Object::String(b"Untitled".to_vec()),
    }
}

fn widget_content(
    document: &Document<'_>,
    dict: &Dict,
    appearance: ObjRef,
    used: &HashSet<Vec<u8>>,
) -> Outcome<Option<Baked>> {
    let Some(rect) = read_rect(document, dict.get(b"Rect"))? else {
        return Ok(None);
    };
    let loaded = document.load(appearance)?;
    let Some(stream) = loaded.as_stream() else {
        return Ok(None);
    };
    let Some(bbox) = read_rect(document, stream.dict.get(b"BBox"))? else {
        return Ok(None);
    };
    let matrix = matrix_of(document, stream.dict.get(b"Matrix"));
    let Some(placement) = placement(rect, bbox, matrix) else {
        return Ok(None);
    };
    let name = fresh_name(used, 0);
    Ok(Some(Baked {
        bytes: form_bytes(from_ref(&name), placement),
        name,
        reference: appearance,
    }))
}

fn write_crop_rotate(dict: &mut Dict, leaf: &Leaf) {
    if same_rect(leaf.crop, leaf.media) {
        dict.entries.retain(|(key, _)| key.as_slice() != b"CropBox");
    } else {
        dict.insert(b"CropBox", rect_object(leaf.crop));
    }
    if leaf.rotate == 0_i32 {
        dict.entries.retain(|(key, _)| key.as_slice() != b"Rotate");
    } else {
        dict.insert(b"Rotate", Object::Integer(i64::from(leaf.rotate)));
    }
}

fn xobject_names(document: &Document<'_>, dict: &Dict) -> HashSet<Vec<u8>> {
    let mut names = HashSet::new();
    let Some(resources) = dict.get(b"Resources") else {
        return names;
    };
    let Ok(resolved_resources) = document.follow(resources) else {
        return names;
    };
    let Some(resource_dict) = resolved_resources.as_dict() else {
        return names;
    };
    let Some(xobjects) = resource_dict.get(b"XObject") else {
        return names;
    };
    let Ok(resolved_xobjects) = document.follow(xobjects) else {
        return names;
    };
    let Some(xobject_dict) = resolved_xobjects.as_dict() else {
        return names;
    };
    for (name, _) in &xobject_dict.entries {
        let _: bool = names.insert(name.clone());
    }
    names
}

fn same_rect(left: [f64; 4], right: [f64; 4]) -> bool {
    left.iter()
        .zip(right)
        .all(|(one, other)| one.to_bits() == other.to_bits())
}

#[cfg(test)]
mod tests {
    use core::time::Duration;
    use std::fs;
    use std::path::Path;
    use std::time::Instant;

    use super::{
        Options, PageRange, Signatures, SplitPlan, Step, from_payload, split, split_by_max_bytes,
        transform,
    };
    use crate::deflate::zlib_compress;
    use crate::document::{Document, PageRequest, inspect};
    use crate::failure::FailureCode;
    use crate::inspection::{Graphics, InspectOptions, Limits, PageInfo};
    use crate::layout::{TextOptions, document_text};
    use crate::render::render_pages;
    use crate::test_pdf::{build, document, page, stream_object, text};

    const SIGNED: &[u8] = include_bytes!("../tests/fixtures/pdf/icp-signed.pdf");

    fn geometry(bytes: &[u8]) -> Vec<PageInfo> {
        inspect(
            bytes,
            &InspectOptions {
                graphics: Graphics::Skip,
                links: false,
                page_indexes: None,
                runs: false,
                text: false,
            },
            &Limits::default(),
        )
        .expect("inspect")
        .pages
    }

    fn options(signatures: Signatures) -> Options {
        Options {
            invalidate_signatures: matches!(signatures, Signatures::Invalidate),
        }
    }

    fn pages_text(bytes: &[u8]) -> Vec<String> {
        document_text(
            bytes,
            PageRequest::Indexes(None),
            &Limits::default(),
            TextOptions {
                drop_running: false,
                markdown: false,
                merge_across_pages: false,
            },
        )
        .expect("text")
    }

    fn range(start: u32, end: u32) -> PageRange {
        PageRange { end, start }
    }

    fn raw_document(objects: &[(u32, Vec<u8>)]) -> Vec<u8> {
        let mut bytes = b"%PDF-1.7\n".to_vec();
        let mut offsets = Vec::new();
        for (number, body) in objects {
            offsets.push((*number, bytes.len()));
            bytes.extend_from_slice(format!("{number} 0 obj\n").as_bytes());
            bytes.extend_from_slice(body);
            bytes.extend_from_slice(b"\nendobj\n");
        }
        let xref = bytes.len();
        let max = objects.iter().map(|(number, _)| *number).max().unwrap_or(0);
        bytes.extend_from_slice(format!("xref\n0 {}\n", max.saturating_add(1)).as_bytes());
        for number in 0..=max {
            match offsets.iter().find(|(found, _)| *found == number) {
                Some((_, offset)) => {
                    bytes.extend_from_slice(format!("{offset:010} 00000 n \n").as_bytes());
                }
                None => bytes.extend_from_slice(b"0000000000 65535 f \n"),
            }
        }
        bytes.extend_from_slice(
            format!(
                "trailer\n<< /Size {} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n",
                max.saturating_add(1)
            )
            .as_bytes(),
        );
        bytes
    }

    fn sample() -> Vec<u8> {
        document(
            &[
                page(text(72.0, 720.0, 12.0, "Alpha")),
                page(text(72.0, 720.0, 12.0, "Beta")),
                page(text(72.0, 720.0, 12.0, "Gamma")),
            ],
            &[],
        )
    }

    #[test]
    fn wasm_payloads_decode_into_the_same_operations() {
        let bytes = sample();
        let mut payload = Vec::new();
        payload.extend_from_slice(&0_u32.to_le_bytes());
        payload.extend_from_slice(&0_u32.to_le_bytes());
        let rewritten = from_payload(&bytes, &payload, &Limits::default()).expect("rewrite");
        assert!(rewritten.starts_with(b"%PDF-"));
        payload.clear();
        payload.extend_from_slice(&1_u32.to_le_bytes());
        payload.extend_from_slice(&1_u32.to_le_bytes());
        payload.extend_from_slice(&1_u32.to_le_bytes());
        let parts = super::split_payload(&bytes, &payload, &Limits::default()).expect("split");
        assert_eq!(parts.len(), 3);
        assert!(parts.iter().all(|part| !part.over_budget));
    }

    #[test]
    fn select_keeps_the_given_order_and_delete_removes_ranges() {
        let bytes = sample();
        let selected = transform(
            &bytes,
            &[Step::Select {
                ranges: vec![range(2, 2), range(0, 0)],
            }],
            &Options::default(),
            &Limits::default(),
        )
        .expect("select");
        let text = pages_text(&selected);
        assert_eq!(text.len(), 2);
        assert!(text[0].contains("Gamma"), "{text:?}");
        assert!(text[1].contains("Alpha"), "{text:?}");
        let deleted = transform(
            &bytes,
            &[Step::Delete {
                ranges: vec![range(1, 1)],
            }],
            &Options::default(),
            &Limits::default(),
        )
        .expect("delete");
        let deleted_text = pages_text(&deleted);
        assert_eq!(deleted_text.len(), 2);
        assert!(deleted_text[0].contains("Alpha") && deleted_text[1].contains("Gamma"));
    }

    #[test]
    fn reorder_is_a_permutation_and_rejects_a_repeat() {
        let bytes = sample();
        let moved = transform(
            &bytes,
            &[Step::Reorder {
                order: vec![2, 0, 1],
            }],
            &Options::default(),
            &Limits::default(),
        )
        .expect("reorder");
        let text = pages_text(&moved);
        assert!(text[0].contains("Gamma") && text[1].contains("Alpha") && text[2].contains("Beta"));
        let error = transform(
            &bytes,
            &[Step::Reorder {
                order: vec![0, 0, 1],
            }],
            &Options::default(),
            &Limits::default(),
        );
        let _failure = error.unwrap_err();
    }

    #[test]
    fn rotate_accumulates_and_crop_must_sit_inside_the_media_box() {
        let bytes = sample();
        let turned = transform(
            &bytes,
            &[
                Step::Rotate {
                    degrees: 90_i32,
                    pages: vec![range(0, 0)],
                },
                Step::Rotate {
                    degrees: 90_i32,
                    pages: vec![range(0, 0)],
                },
            ],
            &Options::default(),
            &Limits::default(),
        )
        .expect("rotate");
        let pages = geometry(&turned);
        assert_eq!(pages[0].rotate, 180_i32);
        assert_eq!(pages[1].rotate, 0_i32);
        let cropped = transform(
            &bytes,
            &[Step::Crop {
                pages: vec![range(1, 1)],
                rectangle: [10.0_f64, 20.0_f64, 200.0_f64, 300.0_f64],
            }],
            &Options::default(),
            &Limits::default(),
        )
        .expect("crop");
        let cropped_pages = geometry(&cropped);
        assert_eq!(
            cropped_pages[1].crop_box,
            [10.0_f64, 20.0_f64, 200.0_f64, 300.0_f64]
        );
        assert_eq!(
            cropped_pages[1].media_box,
            [0.0_f64, 0.0_f64, 600.0_f64, 800.0_f64]
        );
        let error = transform(
            &bytes,
            &[Step::Crop {
                pages: vec![range(0, 0)],
                rectangle: [-1.0_f64, 0.0_f64, 10.0_f64, 10.0_f64],
            }],
            &Options::default(),
            &Limits::default(),
        );
        let _failure = error.unwrap_err();
    }

    #[test]
    fn insert_blank_uses_an_explicit_size_or_the_neighbour() {
        let bytes = sample();
        let inserted = transform(
            &bytes,
            &[Step::InsertBlank {
                at: 1,
                size: Some([300.0_f64, 400.0_f64]),
            }],
            &Options::default(),
            &Limits::default(),
        )
        .expect("blank");
        let pages = geometry(&inserted);
        assert_eq!(pages.len(), 4);
        assert_eq!(pages[1].media_box, [0.0_f64, 0.0_f64, 300.0_f64, 400.0_f64]);
        let copied = transform(
            &bytes,
            &[Step::InsertBlank { at: 0, size: None }],
            &Options::default(),
            &Limits::default(),
        )
        .expect("neighbour");
        assert_eq!(
            geometry(&copied)[0].media_box,
            [0.0_f64, 0.0_f64, 600.0_f64, 800.0_f64]
        );
    }

    #[test]
    fn inherited_boxes_rotation_and_resources_are_written_on_the_page() {
        let bytes = build(&[
            (
                1,
                "<< /Type /Catalog /Pages 2 0 R >>".to_owned(),
            ),
            (
                2,
                "<< /Type /Pages /Kids [3 0 R] /Count 1 /MediaBox [0 0 500 640] /CropBox [5 6 400 500] /Rotate 90 /Resources << /Font << /F1 4 0 R >> >> >>".to_owned(),
            ),
            (
                3,
                "<< /Type /Page /Parent 2 0 R /Contents 5 0 R >>".to_owned(),
            ),
            (
                4,
                "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>".to_owned(),
            ),
            (5, stream_object("", &text(72.0, 500.0, 12.0, "Inherited"))),
        ]);
        let output =
            transform(&bytes, &[], &Options::default(), &Limits::default()).expect("rewrite");
        let pages = geometry(&output);
        assert_eq!(pages[0].media_box, [0.0_f64, 0.0_f64, 500.0_f64, 640.0_f64]);
        assert_eq!(pages[0].crop_box, [5.0_f64, 6.0_f64, 400.0_f64, 500.0_f64]);
        assert_eq!(pages[0].rotate, 90_i32);
        let turned = transform(
            &bytes,
            &[Step::Rotate {
                degrees: 90_i32,
                pages: vec![range(0, 0)],
            }],
            &Options::default(),
            &Limits::default(),
        )
        .expect("turn inherited");
        assert_eq!(geometry(&turned)[0].rotate, 180_i32);
        assert!(pages_text(&output)[0].contains("Inherited"));
        let reopened = Document::open(&output, &Limits::default()).expect("reopen");
        let page = &reopened.selected_pages(None).expect("pages")[0];
        assert!(page.dict.get(b"Resources").is_some());
        assert!(page.dict.get(b"MediaBox").is_some());
    }

    #[test]
    fn page_selection_prunes_both_destination_catalogs() {
        let bytes = build(&[
            (1, "<< /Type /Catalog /Pages 2 0 R /Dests << /Stay [3 0 R /Fit] /Gone 7 0 R >> /Names 5 0 R >>".to_owned()),
            (2, "<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>".to_owned()),
            (3, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >>".to_owned()),
            (4, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >>".to_owned()),
            (5, "<< /Dests << /Kids [6 0 R] >> /EmbeddedFiles << /Names [] >> >>".to_owned()),
            (6, "<< /Names [(drop) 7 0 R (keep) << /D [3 0 R /XYZ 0 700 0] >>] /Limits [(drop) (keep)] >>".to_owned()),
            (7, "<< /D [4 0 R /XYZ 0 700 0] >>".to_owned()),
        ]);
        for step in [
            Step::Select {
                ranges: vec![range(0, 0)],
            },
            Step::Delete {
                ranges: vec![range(1, 1)],
            },
        ] {
            let output = transform(&bytes, &[step], &Options::default(), &Limits::default())
                .expect("transform");
            let doc = Document::open(&output, &Limits::default()).expect("open");
            for name in [b"Stay", b"keep"] {
                assert!(
                    super::named_destination(&doc, name)
                        .expect("resolve")
                        .is_some()
                );
            }
            let raw = String::from_utf8_lossy(&output);
            assert!(raw.contains("/EmbeddedFiles"));
            assert!(!raw.contains("Gone") && !raw.contains("drop") && !raw.contains("null /XYZ"));
        }
    }

    #[test]
    fn split_plans_prune_links_outlines_and_unreached_streams() {
        let bytes = build(&[
            (
                1,
                "<< /Type /Catalog /Pages 2 0 R /Outlines 6 0 R >>".to_owned(),
            ),
            (
                2,
                "<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>".to_owned(),
            ),
            (
                3,
                "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Contents 10 0 R /Resources << /Font << /F1 5 0 R >> >> /Annots [7 0 R 8 0 R] >>".to_owned(),
            ),
            (
                4,
                "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Contents 11 0 R /Resources << /Font << /F1 5 0 R >> >> >>".to_owned(),
            ),
            (
                5,
                "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>".to_owned(),
            ),
            (
                6,
                "<< /Type /Outlines /First 12 0 R /Last 13 0 R /Count 2 >>".to_owned(),
            ),
            (
                7,
                "<< /Type /Annot /Subtype /Link /Rect [0 0 10 10] /Dest [4 0 R /Fit] >>".to_owned(),
            ),
            (
                8,
                "<< /Type /Annot /Subtype /Link /Rect [0 0 10 10] /A << /S /URI /URI (https://example.test/keep) >> >>".to_owned(),
            ),
            (
                10,
                stream_object("", &text(72.0, 720.0, 12.0, "KeepPage")),
            ),
            (
                11,
                stream_object("", &text(72.0, 720.0, 12.0, "DropPage")),
            ),
            (
                12,
                "<< /Title (KeepOutline) /Parent 6 0 R /Dest [3 0 R /XYZ 0 700 0] /Next 13 0 R >>".to_owned(),
            ),
            (
                13,
                "<< /Title (DropOutline) /Parent 6 0 R /Dest [4 0 R /Fit] /Prev 12 0 R >>".to_owned(),
            ),
        ]);
        let parts = split(
            &bytes,
            &SplitPlan::Ranges(vec![range(0, 0)]),
            &Options::default(),
            &Limits::default(),
        )
        .expect("split");
        assert_eq!(parts.len(), 1);
        let output = &parts[0].bytes;
        assert!(pages_text(output)[0].contains("KeepPage"));
        assert!(!output.windows(8).any(|window| window == b"DropPage"));
        assert!(output.windows(11).any(|window| window == b"KeepOutline"));
        assert!(!output.windows(11).any(|window| window == b"DropOutline"));
        let uri = b"https://example.test/keep";
        assert!(output.windows(uri.len()).any(|window| window == uri));
        let every = split(
            &bytes,
            &SplitPlan::EveryPages(1),
            &Options::default(),
            &Limits::default(),
        )
        .expect("every");
        assert_eq!(every.len(), 2);
        assert!(pages_text(&every[1].bytes)[0].contains("DropPage"));
    }

    #[test]
    fn max_bytes_counts_a_shared_stream_once_and_copies_it_encoded() {
        let payload = "\u{7}".repeat(10_000);
        let other = "\u{9}".repeat(10_000);
        let compressed = zlib_compress(b"EncodedPayload");
        let shared = stream_object("/Subtype /Image /Width 1 /Height 1", &payload);
        let bytes = build(&[
            (1, "<< /Type /Catalog /Pages 2 0 R >>".to_owned()),
            (
                2,
                "<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>".to_owned(),
            ),
            (
                3,
                "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 6 0 R /Resources << /XObject << /Im 5 0 R >> >> >>".to_owned(),
            ),
            (
                4,
                "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 7 0 R /Resources << /XObject << /Im 5 0 R >> >> >>".to_owned(),
            ),
            (5, shared),
            (6, stream_object("", "q\n")),
            (7, stream_object("", "Q\n")),
        ]);
        let together = split(
            &bytes,
            &SplitPlan::MaxBytes(20_000),
            &Options::default(),
            &Limits::default(),
        )
        .expect("shared");
        assert_eq!(together.len(), 1, "a shared stream is charged once");
        let unique_a = stream_object("", &payload);
        let unique_b = stream_object("", &other);
        let separate = build(&[
            (1, "<< /Type /Catalog /Pages 2 0 R >>".to_owned()),
            (
                2,
                "<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>".to_owned(),
            ),
            (
                3,
                "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 5 0 R /Resources << >> >>".to_owned(),
            ),
            (
                4,
                "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 6 0 R /Resources << >> >>".to_owned(),
            ),
            (5, unique_a),
            (6, unique_b),
        ]);
        let apart = split(
            &separate,
            &SplitPlan::MaxBytes(20_000),
            &Options::default(),
            &Limits::default(),
        )
        .expect("unique");
        assert_eq!(apart.len(), 2, "distinct streams push the next page out");
        let mut encoded = format!(
            "<< /Length {} /Filter /FlateDecode >>\nstream\n",
            compressed.len()
        )
        .into_bytes();
        encoded.extend_from_slice(&compressed);
        encoded.extend_from_slice(b"\nendstream");
        let flate = raw_document(&[
            (1, b"<< /Type /Catalog /Pages 2 0 R >>".to_vec()),
            (2, b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_vec()),
            (
                3,
                b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 4 0 R /Resources << >> >>".to_vec(),
            ),
            (4, encoded),
        ]);
        let output = transform(&flate, &[], &Options::default(), &Limits::default()).expect("copy");
        assert!(
            output
                .windows(compressed.len())
                .any(|window| window == compressed),
            "encoded stream bytes are copied without decoding"
        );
        let filter = b"FlateDecode";
        assert!(output.windows(filter.len()).any(|window| window == filter));
    }

    #[test]
    fn max_bytes_rewrites_an_output_that_exceeds_the_budget() {
        let payload = "x".repeat(4_000);
        let mut objects = vec![
            (1, "<< /Type /Catalog /Pages 2 0 R >>".to_owned()),
            (
                2,
                "<< /Type /Pages /Kids [3 0 R 4 0 R 5 0 R] /Count 3 >>".to_owned(),
            ),
        ];
        for (number, contents) in [(3_u32, 6_u32), (4, 7), (5, 8)] {
            objects.push((
                number,
                format!(
                    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents {contents} 0 R /Resources << >> /LongValue ({payload}) >>"
                ),
            ));
        }
        for contents in [6_u32, 7, 8] {
            objects.push((contents, stream_object("", "")));
        }
        let bytes = build(&objects);
        let underestimated = split(
            &bytes,
            &SplitPlan::MaxBytes(6_000),
            &Options::default(),
            &Limits::default(),
        )
        .expect("budget");
        assert!(
            underestimated.len() > 1,
            "pages that do not fit together are written apart"
        );
        assert!(
            underestimated
                .iter()
                .all(|part| !part.over_budget && part.bytes.len() <= 6_000),
            "{:?}",
            underestimated
                .iter()
                .map(|part| part.bytes.len())
                .collect::<Vec<_>>()
        );
        let single = split(
            &bytes,
            &SplitPlan::MaxBytes(1),
            &Options::default(),
            &Limits::default(),
        )
        .expect("one page");
        assert_eq!(single.len(), 3);
        assert!(single.iter().all(|part| part.over_budget));
    }

    #[test]
    fn flatten_bakes_a_widget_and_signed_documents_fail_closed() {
        let appearance = "1 0 0 rg 0 0 80 20 re f\n";
        let bytes = build(&[
            (
                1,
                "<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [6 0 R] >> >>".to_owned(),
            ),
            (
                2,
                "<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_owned(),
            ),
            (
                3,
                "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] /Contents 4 0 R /Resources << >> /Annots [6 0 R] >>".to_owned(),
            ),
            (4, stream_object("", "")),
            (
                5,
                stream_object(
                    "/Type /XObject /Subtype /Form /BBox [0 0 80 20] /Resources << >>",
                    appearance,
                ),
            ),
            (
                6,
                "<< /Type /Annot /Subtype /Widget /FT /Tx /T (Name) /Rect [20 200 100 220] /AP << /N 5 0 R >> >>".to_owned(),
            ),
        ]);
        let flat = transform(
            &bytes,
            &[Step::Flatten],
            &Options::default(),
            &Limits::default(),
        )
        .expect("flatten");
        assert!(!flat.windows(9).any(|window| window == b"/AcroForm"));
        assert!(!flat.windows(7).any(|window| window == b"/Widget"));
        let rendered = render_pages(&flat, PageRequest::Indexes(None), 1.0, &Limits::default())
            .expect("render");
        assert_ne!(rendered[0].list.ops.len(), 0);
        let signed = build(&[
            (
                1,
                "<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [4 0 R] >> >>".to_owned(),
            ),
            (2, "<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_owned()),
            (
                3,
                "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Annots [4 0 R] >>"
                    .to_owned(),
            ),
            (
                4,
                "<< /Type /Annot /Subtype /Widget /FT /Sig /T (Sig) /Rect [0 0 10 10] >>"
                    .to_owned(),
            ),
        ]);
        let blank_signature = transform(
            &signed,
            &[Step::Flatten],
            &Options::default(),
            &Limits::default(),
        )
        .expect("empty signature widget remains available");
        assert!(
            blank_signature
                .windows(8)
                .any(|window| window == b"/FT /Sig")
        );
        let signed_document =
            transform(SIGNED, &[], &Options::default(), &Limits::default()).unwrap_err();
        assert_eq!(signed_document.code, FailureCode::SignedPdf);
        let split_failure = split(
            SIGNED,
            &SplitPlan::EveryPages(1),
            &Options::default(),
            &Limits::default(),
        )
        .unwrap_err();
        assert_eq!(split_failure.code, FailureCode::SignedPdf);
        let allowed = transform(
            SIGNED,
            &[],
            &options(Signatures::Invalidate),
            &Limits::default(),
        )
        .expect("invalidate");
        let _reopened = Document::open(&allowed, &Limits::default()).unwrap();
    }

    #[test]
    fn flatten_synthesizes_value_only_widgets_and_preserves_unrenderable_values() {
        let bytes = build(&[
            (
                1,
                "<< /Type /Catalog /Pages 2 0 R /AcroForm << /NeedAppearances true /Fields [5 0 R 6 0 R 7 0 R] >> >>"
                    .to_owned(),
            ),
            (2, "<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_owned()),
            (
                3,
                "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 400] /Contents 4 0 R /Resources << >> /Annots [5 0 R 6 0 R 7 0 R] >>"
                    .to_owned(),
            ),
            (4, stream_object("", "")),
            (
                5,
                "<< /Type /Annot /Subtype /Widget /FT /Tx /T (Valor) /V (R$ 50.000,00) /Rect [20 300 220 324] >>"
                    .to_owned(),
            ),
            (
                6,
                "<< /Type /Annot /Subtype /Widget /FT /Btn /T (Aceite) /V /Yes /Rect [20 260 40 280] >>"
                    .to_owned(),
            ),
            (
                7,
                "<< /Type /Annot /Subtype /Widget /FT /Tx /T (SemRect) /V (PreservedData) >>"
                    .to_owned(),
            ),
        ]);
        let flat = transform(
            &bytes,
            &[Step::Flatten],
            &Options::default(),
            &Limits::default(),
        )
        .expect("flatten value-only widgets");
        let extracted = pages_text(&flat);
        assert!(
            extracted[0].contains("R$ 50.000,00"),
            "synthesized /V text must be extractable: {extracted:?}"
        );
        assert!(
            extracted[0].contains('X'),
            "synthesized checked /Btn must render X: {extracted:?}"
        );
        assert!(
            flat.windows(13).any(|window| window == b"PreservedData"),
            "widget with /V that cannot be synthesized must be preserved instead of dropped"
        );
        let rendered = render_pages(&flat, PageRequest::Indexes(None), 1.0, &Limits::default())
            .expect("render flattened value-only widgets");
        assert_ne!(rendered[0].list.ops.len(), 0);
    }

    #[test]
    fn split_largest_fixture_reports_median_time_and_peak() {
        let path =
            Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/pdf/habilitacao-150.pdf");
        let bytes = fs::read(&path).expect("fixture");
        let mut times = Vec::new();
        let mut peaks = Vec::new();
        for _ in 0_i32..5_i32 {
            let (parts, elapsed, peak) = measure(&bytes, &SplitPlan::EveryPages(10));
            assert!(parts.len() > 1);
            times.push(elapsed);
            peaks.push(peak);
        }
        times.sort();
        peaks.sort_unstable();
        #[expect(
            clippy::print_stderr,
            reason = "records the required median split measurement"
        )]
        {
            eprintln!(
                "largest fixture {} bytes median_time_us {} median_peak_rss {}",
                bytes.len(),
                times[2].as_micros(),
                peaks[2]
            );
        };
        let mut objects = vec![
            (1_u32, "<< /Type /Catalog /Pages 2 0 R >>".to_owned()),
            (
                2,
                "<< /Type /Pages /Kids [3 0 R 4 0 R 5 0 R 6 0 R] /Count 4 >>".to_owned(),
            ),
        ];
        for index in 0..4_u32 {
            let page = 3_u32.saturating_add(index);
            let contents = 10_u32.saturating_add(index);
            objects.push((
                page,
                format!(
                    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents {contents} 0 R /Resources << >> >>"
                ),
            ));
            let fill = match index {
                0 => 'A',
                1 => 'B',
                2 => 'C',
                _ => 'D',
            };
            objects.push((
                contents,
                stream_object("", &fill.to_string().repeat(250_000)),
            ));
        }
        let large = build(&objects);
        let mut large_peaks = Vec::new();
        let mut sums = Vec::new();
        for _ in 0_i32..5_i32 {
            let (parts, _, peak) = measure(&large, &SplitPlan::EveryPages(1));
            assert_eq!(parts.len(), 4);
            let sum: usize = parts.iter().map(Vec::len).sum();
            assert!(sum < large.len().saturating_mul(3));
            sums.push(sum);
            large_peaks.push(peak);
        }
        large_peaks.sort_unstable();
        #[expect(
            clippy::print_stderr,
            reason = "records peak memory for a multi-megabyte split"
        )]
        {
            eprintln!(
                "synthetic {} bytes output_sum {} median_peak_rss {}",
                large.len(),
                sums[0],
                large_peaks[2]
            );
        }
    }

    fn measure(bytes: &[u8], plan: &SplitPlan) -> (Vec<Vec<u8>>, Duration, u64) {
        let before = rss_bytes();
        let started = Instant::now();
        let parts = split(bytes, plan, &Options::default(), &Limits::default())
            .expect("split")
            .into_iter()
            .map(|part| part.bytes)
            .collect();
        let elapsed = started.elapsed();
        let peak = rss_bytes().saturating_sub(before);
        (parts, elapsed, peak)
    }

    fn rss_bytes() -> u64 {
        let status = fs::read_to_string("/proc/self/status").unwrap_or_default();
        status
            .lines()
            .find_map(|line| {
                let rest = line.strip_prefix("VmRSS:")?;
                let number = rest.split_whitespace().next()?;
                Some(number.parse::<u64>().unwrap_or(0).saturating_mul(1024))
            })
            .unwrap_or(0)
    }

    #[test]
    fn split_by_max_bytes_packs_contiguous_chunks_and_preserves_all_pages_and_text() {
        let mut specs = Vec::new();
        for index in 1_u32..=10 {
            let marker = format!("EditalPage{index:02}");
            let filler = format!("% {}\n", "P".repeat(2_000));
            let content = format!("{filler}{}", text(72.0, 720.0, 12.0, &marker));
            specs.push(page(content));
        }
        let pdf = document(&specs, &[]);
        let max_bytes = 8_500_u64;
        let result = split_by_max_bytes(&pdf, max_bytes, &Options::default(), &Limits::default())
            .expect("split_by_max_bytes");
        assert!(result.chunks.len() >= 3, "chunks={}", result.chunks.len());
        assert_eq!(result.oversized_pages, Vec::<u32>::new());
        let mut collected_text = Vec::new();
        let mut expected_next = 0_u32;
        for chunk in &result.chunks {
            assert!(!chunk.over_budget);
            assert!(
                u64::try_from(chunk.bytes.len()).unwrap() <= max_bytes,
                "chunk len {} > {max_bytes}",
                chunk.bytes.len()
            );
            assert_eq!(chunk.start_page, expected_next);
            let page_count = geometry(&chunk.bytes).len();
            let expected_pages = chunk
                .end_page
                .saturating_sub(chunk.start_page)
                .saturating_add(1);
            assert_eq!(u32::try_from(page_count).unwrap(), expected_pages);
            expected_next = chunk.end_page.saturating_add(1);
            collected_text.extend(pages_text(&chunk.bytes));
        }
        assert_eq!(expected_next, 10);
        assert_eq!(collected_text.len(), 10);
        for (index, extracted) in collected_text.iter().enumerate() {
            let expected = format!("EditalPage{:02}", index.saturating_add(1));
            assert!(extracted.contains(&expected), "{extracted:?}");
        }
        let single_chunk =
            split_by_max_bytes(&pdf, 1_000_000, &Options::default(), &Limits::default())
                .expect("single chunk");
        assert_eq!(single_chunk.chunks.len(), 1);
        assert_eq!(single_chunk.chunks[0].start_page, 0);
        assert_eq!(single_chunk.chunks[0].end_page, 9);
        assert_eq!(single_chunk.oversized_pages, Vec::<u32>::new());
    }

    #[test]
    fn split_by_max_bytes_handles_single_oversized_page_and_validates_inputs() {
        let specs = vec![
            page(format!(
                "% {}\n{}",
                "A".repeat(2_000),
                text(72.0, 720.0, 12.0, "PartOne")
            )),
            page(format!(
                "% {}\n{}",
                "B".repeat(2_000),
                text(72.0, 720.0, 12.0, "PartTwo")
            )),
            page(format!(
                "% {}\n{}",
                "X".repeat(22_000),
                text(72.0, 720.0, 12.0, "GiantPage")
            )),
            page(format!(
                "% {}\n{}",
                "C".repeat(2_000),
                text(72.0, 720.0, 12.0, "PartFour")
            )),
            page(format!(
                "% {}\n{}",
                "D".repeat(2_000),
                text(72.0, 720.0, 12.0, "PartFive")
            )),
        ];
        let pdf = document(&specs, &[]);
        let max_bytes = 10_000_u64;
        let result = split_by_max_bytes(&pdf, max_bytes, &Options::default(), &Limits::default())
            .expect("oversized split");
        assert_eq!(result.oversized_pages, vec![2]);
        let mut all_text = Vec::new();
        for chunk in &result.chunks {
            if chunk.start_page == 2 {
                assert_eq!(chunk.end_page, 2);
                assert!(chunk.over_budget);
                assert!(u64::try_from(chunk.bytes.len()).unwrap() > max_bytes);
            } else {
                assert!(!chunk.over_budget);
                assert!(u64::try_from(chunk.bytes.len()).unwrap() <= max_bytes);
            }
            all_text.extend(pages_text(&chunk.bytes));
        }
        assert_eq!(all_text.len(), 5);
        assert!(all_text[0].contains("PartOne"));
        assert!(all_text[1].contains("PartTwo"));
        assert!(all_text[2].contains("GiantPage"));
        assert!(all_text[3].contains("PartFour"));
        assert!(all_text[4].contains("PartFive"));
        let zero =
            split_by_max_bytes(&pdf, 0, &Options::default(), &Limits::default()).unwrap_err();
        assert_eq!(zero.code, FailureCode::InvalidRequest);
        let signed = split_by_max_bytes(SIGNED, 100_000, &Options::default(), &Limits::default())
            .unwrap_err();
        assert_eq!(signed.code, FailureCode::SignedPdf);
    }
}
