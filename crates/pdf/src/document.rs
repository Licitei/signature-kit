use crate::num::{f64_to_i64, f64_to_usize, sort_total, widen};
use crate::syntax::is_whitespace;
use crate::text::Session;
use crate::text::{Capture, Reposition, extract_content};
use crate::transform::link_page;
use alloc::collections::VecDeque;
use alloc::rc::Rc;
#[cfg(feature = "tools")]
use core::cell::Ref;
use core::cell::{Cell, RefCell};
use core::fmt;
use core::mem;
use signature_kit_trace::{self as trace, Counter, Span};
use std::collections::{HashMap, HashSet};

use crate::encryption::Encryption;
use crate::failure::{Failure, FailureCode, Outcome};
use crate::filters;
use crate::gaps::{IncompleteReason, IncompleteReasons};
use crate::inspection::{
    Graphics, HiddenText, InspectOptions, Inspection, Limits, LinkInfo, PageGraphics, PageInfo,
    PageText,
};
use crate::lazy::Sparse;
use crate::object::{Dict, ObjRef, Object, Resolver, Stream};
use crate::syntax::{
    Grammar, IndirectObject, Parser, find_bytes, keyword_at, parse_indirect_object,
    parse_object_head, parse_object_header, read_unsigned, skip_whitespace_at,
};
use crate::write::{Changes, Packing, rewrite};

const EXACT_APPEND_BYTES: usize = 1 << 20;
const HEADER_PROBE: usize = 1024;
const HEAD_PROBE: usize = 4096;
pub(crate) const STARTXREF_PROBE: usize = 4096;
pub(crate) const MAX_SECTIONS: usize = 4096;
const MAX_DENSE_GAP: usize = 4096;
const MAX_OBJECT_STREAM_ENTRIES: usize = 0x0001_0000;
const MAX_REF_CHAIN: usize = 32;
const MAX_LENGTH_DEPTH: u32 = 4;
const MAX_DEEP_RESOLVE: usize = 8;
const DEFAULT_MEDIA_BOX: [f64; 4] = [0.0, 0.0, 612.0, 792.0];

const PDF_DOC_LOW: [char; 8] = [
    '\u{02D8}', '\u{02C7}', '\u{02C6}', '\u{02D9}', '\u{02DD}', '\u{02DB}', '\u{02DA}', '\u{02DC}',
];

const PDF_DOC_HIGH: [char; 31] = [
    '\u{2022}', '\u{2020}', '\u{2021}', '\u{2026}', '\u{2014}', '\u{2013}', '\u{0192}', '\u{2044}',
    '\u{2039}', '\u{203A}', '\u{2212}', '\u{2030}', '\u{201E}', '\u{201C}', '\u{201D}', '\u{2018}',
    '\u{2019}', '\u{201A}', '\u{2122}', '\u{FB01}', '\u{FB02}', '\u{0141}', '\u{0152}', '\u{0160}',
    '\u{0178}', '\u{017D}', '\u{0131}', '\u{0142}', '\u{0153}', '\u{0161}', '\u{017E}',
];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Entry {
    Compressed { index: u32, stream: u32 },
    Free,
    Offset(usize),
    Unset,
}

#[derive(Clone, Copy)]
pub(crate) enum Extent {
    Complete,
    Partial,
}

#[derive(Debug)]
struct ObjectStream {
    data: Vec<u8>,
    entries: Vec<(u32, usize)>,
    first: usize,
}

#[derive(Debug)]
pub(crate) struct Section {
    pub entries: Vec<(u32, Entry)>,
    pub hybrid: Option<usize>,
    pub trailer: Dict,
}

#[derive(Clone, Copy)]
pub(crate) enum PendingReads {
    Abort,
    Continue,
}

#[derive(Clone, Copy)]
enum Retention {
    Retain,
    Transient,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Page {
    pub dict: Dict,
    pub info: PageInfo,
    pub obj_ref: Option<ObjRef>,
    pub resources: Rc<Object>,
    pub resources_ref: Option<ObjRef>,
}

impl Page {
    #[must_use]
    pub const fn info(&self) -> &PageInfo {
        &self.info
    }

    pub(crate) fn resources_for_write(&self) -> Object {
        self.resources_ref.map_or_else(
            || Object::Dict(self.resources.as_dict().cloned().unwrap_or_default()),
            Object::Ref,
        )
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[expect(
    clippy::exhaustive_enums,
    reason = "the internal ABI shares these variants with the WASM crate"
)]
pub enum PageRequest<T> {
    First(usize),
    Indexes(Option<T>),
    Span(usize, usize),
}

impl PageRequest<&[u32]> {
    pub(crate) fn owned(self) -> PageRequest<Vec<u32>> {
        match self {
            Self::First(count) => PageRequest::First(count),
            Self::Indexes(indexes) => PageRequest::Indexes(indexes.map(<[u32]>::to_vec)),
            Self::Span(start, end) => PageRequest::Span(start, end),
        }
    }

    pub(crate) fn select(self, count: usize) -> Outcome<Vec<usize>> {
        match self {
            Self::First(limit) => Ok((0..count.min(limit)).collect()),
            Self::Indexes(indexes) => select_pages(count, indexes),
            Self::Span(start, end) => Ok((start..end.min(count)).collect()),
        }
    }

    pub(crate) fn stop_after(self) -> Option<usize> {
        match self {
            Self::First(count) | Self::Span(_, count) => Some(count),
            Self::Indexes(indexes) => indexes.map(|items| {
                items
                    .iter()
                    .copied()
                    .max()
                    .map_or(0, |last| widen(last).saturating_add(1))
            }),
        }
    }
}

impl PageRequest<Vec<u32>> {
    pub(crate) fn borrowed(&self) -> PageRequest<&[u32]> {
        match self {
            Self::First(count) => PageRequest::First(*count),
            Self::Indexes(indexes) => PageRequest::Indexes(indexes.as_deref()),
            Self::Span(start, end) => PageRequest::Span(*start, *end),
        }
    }
}

type PageVisitor<'visit> =
    dyn FnMut(usize, Option<ObjRef>, &Dict, &Inherited) -> Outcome<()> + 'visit;

#[derive(Clone, Default)]
struct Inherited {
    crop_box: Option<Rc<Object>>,
    media_box: Option<Rc<Object>>,
    resources: Option<Rc<Object>>,
    rotate: Option<Rc<Object>>,
}

impl Inherited {
    fn merged(&self, dict: &Dict) -> Self {
        let pick = |key: &[u8], parent: &Option<Rc<Object>>| {
            dict.get(key)
                .map(|value| Rc::new(value.clone()))
                .or_else(|| parent.clone())
        };
        Self {
            resources: pick(b"Resources", &self.resources),
            media_box: pick(b"MediaBox", &self.media_box),
            crop_box: pick(b"CropBox", &self.crop_box),
            rotate: pick(b"Rotate", &self.rotate),
        }
    }
}

#[derive(Clone, Copy)]
enum WriteMode {
    KeepExisting,
    Overwrite,
}

#[derive(Debug, Default)]
struct ObjectTable {
    dense: Vec<Entry>,
    max_len: usize,
    populated: usize,
    sparse: HashMap<u32, Entry>,
}

impl ObjectTable {
    const fn dense_len(&self) -> usize {
        self.dense.len()
    }

    #[cfg(feature = "tools")]
    fn from_dense(dense: Vec<Entry>) -> Self {
        let populated = dense
            .iter()
            .filter(|entry| !matches!(entry, Entry::Unset))
            .count();
        let max_len = dense.len();
        Self {
            dense,
            max_len,
            populated,
            sparse: HashMap::new(),
        }
    }

    fn get(&self, number: u32) -> Entry {
        let index = widen(number);
        self.dense.get(index).map_or_else(
            || self.sparse.get(&number).copied().unwrap_or(Entry::Unset),
            |entry| *entry,
        )
    }

    fn insert(&mut self, number: u32, entry: Entry, mode: WriteMode, bound: usize) -> Outcome<()> {
        let overwrite = matches!(mode, WriteMode::Overwrite);
        let index = widen(number);
        if index >= bound {
            return Err(Failure::limit("object number exceeds limit"));
        }
        if let Some(slot) = self.dense.get_mut(index) {
            if *slot == Entry::Unset {
                if self.populated >= bound {
                    return Err(Failure::limit("cross-reference table exceeds object limit"));
                }
                self.populated = self.populated.saturating_add(1);
                *slot = entry;
            } else if overwrite {
                *slot = entry;
            }
        } else if index <= self.dense.len().saturating_add(MAX_DENSE_GAP) {
            let existing = self.sparse.remove(&number);
            if existing.is_none() && self.populated >= bound {
                return Err(Failure::limit("cross-reference table exceeds object limit"));
            }
            self.dense.resize(index.saturating_add(1), Entry::Unset);
            if !self.sparse.is_empty() {
                let dense = &mut self.dense;
                self.sparse.retain(|&key, &mut value| {
                    let pos = widen(key);
                    dense.get_mut(pos).is_none_or(|slot| {
                        *slot = value;
                        false
                    })
                });
            }
            if let Some(slot) = self.dense.get_mut(index) {
                if let Some(previous) = existing {
                    *slot = if overwrite || previous == Entry::Unset {
                        entry
                    } else {
                        previous
                    };
                } else {
                    self.populated = self.populated.saturating_add(1);
                    *slot = entry;
                }
            }
        } else if let Some(slot) = self.sparse.get_mut(&number) {
            if *slot == Entry::Unset {
                self.populated = self.populated.saturating_add(1);
                *slot = entry;
            } else if overwrite {
                *slot = entry;
            }
        } else {
            if self.populated >= bound {
                return Err(Failure::limit("cross-reference table exceeds object limit"));
            }
            self.populated = self.populated.saturating_add(1);
            let _: Option<Entry> = self.sparse.insert(number, entry);
        }
        self.max_len = self.max_len.max(index.saturating_add(1));
        Ok(())
    }

    fn is_empty(&self) -> bool {
        self.dense.is_empty() && self.sparse.is_empty()
    }

    #[cfg(feature = "tools")]
    fn is_sparse(&self) -> bool {
        !self.sparse.is_empty()
    }

    const fn len(&self) -> usize {
        self.max_len
    }
}

#[derive(Default)]
struct Scan {
    catalogs: Vec<u32>,
    object_streams: Vec<(u32, usize)>,
    table: ObjectTable,
    trailers: Vec<Dict>,
}

#[derive(Debug)]
pub(crate) struct DocumentCache {
    objects: RefCell<Vec<Option<Rc<Object>>>>,
    sparse_objects: RefCell<HashMap<u32, Rc<Object>>>,
    streams: RefCell<HashMap<u32, Rc<ObjectStream>>>,
}

impl DocumentCache {
    fn get_object(&self, number: u32) -> Option<Rc<Object>> {
        let index = widen(number);
        let objects = self.objects.borrow();
        if index < objects.len() {
            objects.get(index).and_then(Clone::clone)
        } else {
            self.sparse_objects.borrow().get(&number).cloned()
        }
    }

    pub(crate) fn new() -> Self {
        Self {
            objects: RefCell::new(Vec::new()),
            sparse_objects: RefCell::new(HashMap::new()),
            streams: RefCell::new(HashMap::new()),
        }
    }

    fn put_object(&self, number: u32, object: Rc<Object>) {
        let index = widen(number);
        let mut objects = self.objects.borrow_mut();
        if let Some(slot) = objects.get_mut(index) {
            *slot = Some(object);
        } else {
            drop(objects);
            drop(self.sparse_objects.borrow_mut().insert(number, object));
        }
    }
}

struct SparseDocument<'data> {
    abort: bool,
    cache: &'data DocumentCache,
    source: &'data Sparse,
    table: &'data [Entry],
    trailer: &'data Dict,
}

pub struct Document<'data> {
    bytes: &'data [u8],
    cache: DocumentCache,
    decoded_stream_bytes: Cell<usize>,
    depth: Cell<u32>,
    encryption: RefCell<Option<Encryption>>,
    indexed: bool,
    limits: Limits,
    marks: Cell<Option<IncompleteReasons>>,
    repaired: Cell<bool>,
    shift: Cell<usize>,
    sparse: Option<SparseDocument<'data>>,
    table: RefCell<ObjectTable>,
    trailer: RefCell<Dict>,
}

impl fmt::Debug for Document<'_> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Document").finish_non_exhaustive()
    }
}

impl<'data> Document<'data> {
    fn adopt_catalog(&self, catalogs: &[u32], compressed: &[u32]) -> Outcome<()> {
        for number in catalogs.iter().rev().chain(compressed.iter().rev()) {
            let candidate = ObjRef {
                number: *number,
                generation: 0,
            };
            let is_catalog = matches!(
                lenient(self.load(candidate)),
                Ok(Some(object)) if object
                    .as_dict()
                    .is_some_and(|dict| name_is(dict, b"Type", b"Catalog"))
            );
            if !is_catalog {
                continue;
            }
            self.trailer
                .borrow_mut()
                .insert(b"Root", Object::Ref(candidate));
            if self.root_valid() {
                return Ok(());
            }
        }
        Err(Failure::invalid("no document catalog found"))
    }

    #[cfg(feature = "tools")]
    pub(crate) fn book_entries(&self) -> Outcome<Ref<'_, Vec<Entry>>> {
        if self.is_encrypted() || self.was_repaired() {
            return Err(Failure::new(
                FailureCode::UnsupportedFeature,
                "book index requires an intact unencrypted PDF",
            ));
        }
        let table = self.table.borrow();
        if table.is_sparse() {
            return Err(Failure::new(
                FailureCode::UnsupportedFeature,
                "book index requires a compact cross-reference table",
            ));
        }
        Ok(Ref::map(table, |inner| &inner.dense))
    }

    #[cfg(feature = "tools")]
    pub(crate) fn book_page(
        &self,
        reference: ObjRef,
        crop_box: [f64; 4],
        rotate: i32,
    ) -> Outcome<Page> {
        let object = self.load_transient(reference)?;
        let dict = object
            .as_dict()
            .ok_or_else(|| Failure::invalid("invalid indexed book page"))?;
        let mut page = self.page(Some(reference), dict, &Inherited::default())?;
        page.info.crop_box = crop_box;
        page.info.rotate = rotate;
        Ok(page)
    }

    #[cfg(feature = "tools")]
    pub(crate) fn book_page_index<Visit>(&self, mut visit: Visit) -> Outcome<usize>
    where
        Visit: FnMut(ObjRef, &Dict, &PageInfo) -> Outcome<()>,
    {
        self.walk_pages(None, None, &mut |_, page_ref, dict, inherited| {
            let reference = page_ref.ok_or_else(|| {
                Failure::new(
                    FailureCode::UnsupportedFeature,
                    "book index requires indirect pages",
                )
            })?;
            if inherited.resources.is_some() && dict.get(b"Resources").is_none() {
                return Err(Failure::new(
                    FailureCode::UnsupportedFeature,
                    "book index requires page-local resources",
                ));
            }
            visit(
                reference,
                dict,
                &self.page_info(dict, &inherited.merged(dict))?,
            )
        })
    }

    pub(crate) const fn bytes(&self) -> &'data [u8] {
        self.bytes
    }

    fn cache(&self) -> &DocumentCache {
        self.sparse
            .as_ref()
            .map_or(&self.cache, |sparse| sparse.cache)
    }

    pub fn catalog(&self) -> Outcome<Option<Rc<Object>>> {
        let root = self.sparse.as_ref().map_or_else(
            || self.trailer.borrow().get(b"Root").cloned(),
            |sparse| sparse.trailer.get(b"Root").cloned(),
        );
        let Some(root_next) = root else {
            return Ok(None);
        };
        let Some(object) = lenient(self.follow(&root_next))? else {
            return Ok(None);
        };
        Ok(object.as_dict().is_some().then_some(object))
    }

    pub fn content(&self, page: &Page) -> Outcome<Vec<u8>> {
        self.page_content(page, Self::follow)
    }

    fn encryption_dictionary(&self, reference: ObjRef) -> Option<Dict> {
        let entry = self.entry(reference.number);
        let Entry::Offset(offset) = entry else {
            return None;
        };
        let start = offset.saturating_add(self.shift.get());
        let parsed = self.parse_at(start, &|_| None).ok()??;
        if parsed.obj_ref == reference
            && let Object::Dict(dict) = parsed.object
        {
            return Some(dict);
        }
        None
    }

    fn entry(&self, number: u32) -> Entry {
        self.sparse.as_ref().map_or_else(
            || self.table.borrow().get(number),
            |sparse| {
                sparse
                    .table
                    .get(widen(number))
                    .copied()
                    .unwrap_or(Entry::Unset)
            },
        )
    }

    pub fn follow(&self, object: &Object) -> Outcome<Rc<Object>> {
        self.follow_with(object, Retention::Retain)
    }

    #[inline(never)]
    pub(crate) fn follow_key(&self, dict: &Dict, key: &[u8]) -> Option<Rc<Object>> {
        self.follow(dict.get(key)?).ok()
    }

    pub fn follow_transient(&self, object: &Object) -> Outcome<Rc<Object>> {
        self.follow_with(object, Retention::Transient)
    }

    fn follow_with(&self, object: &Object, retention: Retention) -> Outcome<Rc<Object>> {
        let Object::Ref(first) = object else {
            return Ok(Rc::new(object.clone()));
        };
        let mut current = self.load_with(*first, retention)?;
        for _ in 0..MAX_REF_CHAIN {
            if let &Object::Ref(next) = &*current {
                current = self.load_with(next, retention)?;
            } else {
                return Ok(current);
            }
        }
        Ok(Rc::new(Object::Null))
    }

    fn index_object_streams(&self, object_streams: Vec<(u32, usize)>) -> Outcome<Vec<u32>> {
        let bound = self.object_bound();
        let mut compressed: Vec<u32> = Vec::new();
        let mut seen: HashSet<u32> = HashSet::new();
        for (number, offset) in object_streams {
            if !seen.insert(number) {
                continue;
            }
            let stream = match self.object_stream(number) {
                Ok(stream) => stream,
                Err(failure) if failure.code == FailureCode::LimitExceeded => return Err(failure),
                Err(_) => continue,
            };
            let mut table = self.table.borrow_mut();
            for (index, (member, _)) in stream.entries.iter().enumerate() {
                if widen(*member) >= bound {
                    continue;
                }
                let replace = match table.get(*member) {
                    Entry::Unset | Entry::Free | Entry::Compressed { .. } => true,
                    Entry::Offset(existing) => existing < offset,
                };
                if replace {
                    let entry = Entry::Compressed {
                        stream: number,
                        index: u32::try_from(index).unwrap_or(u32::MAX),
                    };
                    table.insert(*member, entry, WriteMode::Overwrite, bound)?;
                    compressed.push(*member);
                }
            }
            let dense_len = table.dense_len();
            drop(table);
            let mut cache = self.cache.objects.borrow_mut();
            if cache.len() < dense_len {
                cache.resize(dense_len, None);
            }
        }
        Ok(compressed)
    }

    #[cfg(feature = "tools")]
    pub(crate) fn indexed(bytes: &'data [u8], limits: &Limits, table: Vec<Entry>) -> Self {
        let mut document = Self::new(bytes, limits);
        document.indexed = true;
        document.shift.set(0);
        document.install(ObjectTable::from_dense(table), Dict::default());
        document
    }

    fn install(&self, table: ObjectTable, trailer: Dict) {
        *self.cache.objects.borrow_mut() = vec![None; table.dense_len()];
        self.cache.sparse_objects.borrow_mut().clear();
        *self.table.borrow_mut() = table;
        *self.trailer.borrow_mut() = trailer;
        self.cache.streams.borrow_mut().clear();
        *self.encryption.borrow_mut() = None;
    }

    pub fn is_encrypted(&self) -> bool {
        self.encryption.borrow().is_some()
    }

    pub(crate) const fn is_marking(&self) -> bool {
        cfg!(feature = "tools") && self.marks.get().is_some()
    }

    fn length_of(&self, reference: ObjRef) -> Option<i64> {
        if self.depth.get() >= MAX_LENGTH_DEPTH {
            return None;
        }
        self.depth.set(self.depth.get().saturating_add(1));
        let length = self
            .load(reference)
            .ok()
            .and_then(|object| object.as_integer());
        self.depth.set(self.depth.get().saturating_sub(1));
        length
    }

    pub(crate) fn link_uri(&self, dict: &Dict) -> Outcome<Option<String>> {
        if !name_is(dict, b"Subtype", b"Link") {
            return Ok(None);
        }
        let Some(action) = dict.get(b"A") else {
            return Ok(None);
        };
        let Some(resolved_action) = lenient(self.follow_transient(action))? else {
            return Ok(None);
        };
        let Some(action_dict) = resolved_action.as_dict() else {
            return Ok(None);
        };
        if !name_is(action_dict, b"S", b"URI") {
            return Ok(None);
        }
        let Some(uri) = action_dict.get(b"URI") else {
            return Ok(None);
        };
        let Some(resolved_uri) = lenient(self.follow(uri))? else {
            return Ok(None);
        };
        Ok(uri_from_action(&resolved_uri))
    }

    pub(crate) fn links(&self, pages: &[Page]) -> Outcome<Vec<LinkInfo>> {
        let mut links = Vec::new();
        let mut destinations = HashMap::new();
        for (index, page) in pages.iter().enumerate() {
            if cfg!(feature = "tools")
                && let Some(reference) = page.obj_ref
            {
                let _previous = destinations.insert(reference.number, index.saturating_add(1));
            }
        }
        for (index, page) in pages.iter().enumerate() {
            let Ok(page_index) = u32::try_from(index) else {
                break;
            };
            self.page_links_with_destinations(page, page_index, &mut links, &destinations)?;
        }
        Ok(links)
    }

    pub fn load(&self, reference: ObjRef) -> Outcome<Rc<Object>> {
        self.load_with(reference, Retention::Retain)
    }

    fn load_at(&self, number: u32, offset: usize) -> Outcome<Object> {
        let start = offset.saturating_add(self.shift.get());
        let Some(mut parsed) = self.parse_at(start, &|length| self.length_of(length))? else {
            return Ok(Object::Null);
        };
        if parsed.obj_ref.number != number {
            return Err(Failure::invalid("object number mismatch"));
        }
        if self.is_encrypted()
            && let Object::Stream(stream) = &mut parsed.object
        {
            self.resolve_crypt_filter(&mut stream.dict)?;
        }
        if let Some(encryption) = self.encryption.borrow().as_ref() {
            let window = self
                .sparse
                .as_ref()
                .map_or(self.bytes, |sparse| sparse.source.object(start).0);
            encryption.decrypt_object(&mut parsed.object, parsed.obj_ref, window)?;
        }
        if self.sparse.is_some()
            && let Object::Stream(stream) = &mut parsed.object
        {
            stream.data =
                stream.data.start.saturating_add(start)..stream.data.end.saturating_add(start);
        }
        Ok(parsed.object)
    }

    fn load_compressed(&self, number: u32, stream: u32, index: u32) -> Outcome<Object> {
        if !matches!(self.entry(stream), Entry::Offset(_)) {
            return Err(Failure::invalid("object stream is not a direct object"));
        }
        let object_stream = self.object_stream(stream)?;
        let relative = match object_stream.entries.get(widen(index)) {
            Some(&(member, relative)) if member == number => Some(relative),
            _ => object_stream
                .entries
                .iter()
                .find(|(member, _)| *member == number)
                .map(|&(_, relative)| relative),
        }
        .ok_or_else(|| Failure::invalid("object missing from object stream"))?;
        let start = object_stream
            .first
            .checked_add(relative)
            .ok_or_else(|| Failure::invalid("object stream offset overflow"))?;
        Parser::new(
            &object_stream.data,
            start,
            self.limits.max_nesting,
            Grammar::Object,
        )
        .parse_object()
    }

    pub fn load_transient(&self, reference: ObjRef) -> Outcome<Rc<Object>> {
        self.load_with(reference, Retention::Transient)
    }

    fn load_with(&self, reference: ObjRef, retention: Retention) -> Outcome<Rc<Object>> {
        let cache = self.cache();
        if let Some(hit) = cache.get_object(reference.number) {
            return Ok(hit);
        }
        let before = self.pending_reads();
        let loaded = match self.entry(reference.number) {
            Entry::Unset | Entry::Free => return Ok(Rc::new(Object::Null)),
            Entry::Offset(usize::MAX) if self.indexed => {
                self.repaired.set(true);
                return Err(Failure::new(
                    FailureCode::UnsupportedFeature,
                    "book index needs omitted data",
                ));
            }
            Entry::Offset(offset) => self.load_at(reference.number, offset),
            Entry::Compressed {
                stream,
                index: position,
            } => self.load_compressed(reference.number, stream, position),
        };
        if self.pending_reads() != before {
            return Ok(Rc::new(Object::Null));
        }
        match loaded {
            Ok(object) => {
                let shared_object = Rc::new(object);
                if matches!(retention, Retention::Retain) {
                    cache.put_object(reference.number, Rc::clone(&shared_object));
                }
                Ok(shared_object)
            }
            Err(failure)
                if matches!(
                    failure.code,
                    FailureCode::LimitExceeded | FailureCode::EncryptedPdf
                ) || self.repaired.get() =>
            {
                Err(failure)
            }
            Err(_) => {
                self.rebuild()?;
                self.load_with(reference, retention)
            }
        }
    }

    fn new(bytes: &'data [u8], limits: &Limits) -> Self {
        Self {
            bytes,
            shift: Cell::new(header_shift(bytes)),
            limits: *limits,
            sparse: None,
            table: RefCell::new(ObjectTable::default()),
            trailer: RefCell::new(Dict::default()),
            cache: DocumentCache::new(),
            decoded_stream_bytes: Cell::new(0),
            repaired: Cell::new(false),
            depth: Cell::new(0),
            encryption: RefCell::new(None),
            indexed: false,
            marks: Cell::new(None),
        }
    }

    const fn object_bound(&self) -> usize {
        object_bound(self.bytes.len(), &self.limits)
    }

    pub fn object_count(&self) -> usize {
        self.table.borrow().len()
    }

    fn object_stream(&self, number: u32) -> Outcome<Rc<ObjectStream>> {
        let streams = &self.cache().streams;
        let before = self.pending_reads();
        if let Some(hit) = streams.borrow().get(&number) {
            return Ok(Rc::clone(hit));
        }
        let object = self.load(ObjRef {
            number,
            generation: 0,
        })?;
        let Object::Stream(stream) = &*object else {
            return Err(Failure::invalid("object stream expected"));
        };
        let integer = |key: &[u8]| -> Outcome<Option<i64>> {
            let Some(value) = stream.dict.get(key) else {
                return Ok(None);
            };
            Ok(lenient(self.follow(value))?.and_then(|inner_value| inner_value.as_integer()))
        };
        let count = integer(b"N")?
            .and_then(|value| usize::try_from(value).ok())
            .ok_or_else(|| Failure::invalid("object stream without /N"))?;
        let first = integer(b"First")?
            .and_then(|value| usize::try_from(value).ok())
            .ok_or_else(|| Failure::invalid("object stream without /First"))?;
        if count > MAX_OBJECT_STREAM_ENTRIES || count > self.limits.max_objects {
            return Err(Failure::limit("object stream too large"));
        }
        let data = self.stream_data(stream)?;
        let header = data
            .get(..first)
            .ok_or_else(|| Failure::invalid("object stream /First exceeds stream length"))?;
        if count.saturating_mul(4) > header.len().saturating_add(1) {
            return Err(Failure::invalid("object stream /N exceeds header length"));
        }
        let body_len = data.len().saturating_sub(first);
        let mut entries = Vec::new();
        let mut pos = 0_usize;
        let mut previous_offset: Option<usize> = None;
        for _ in 0..count {
            pos = skip_whitespace_at(header, pos);
            let member = read_unsigned(header, &mut pos)
                .ok_or_else(|| Failure::invalid("truncated object stream header"))?;
            pos = skip_whitespace_at(header, pos);
            let relative = read_unsigned(header, &mut pos)
                .ok_or_else(|| Failure::invalid("truncated object stream header"))?;
            let member_u32 = u32::try_from(member)
                .ok()
                .filter(|&value| value > 0)
                .ok_or_else(|| Failure::invalid("invalid object number in object stream"))?;
            let relative_usize = usize::try_from(relative)
                .map_err(|_overflow| Failure::invalid("invalid object offset in object stream"))?;
            if relative_usize >= body_len {
                return Err(Failure::invalid("object stream offset out of range"));
            }
            if previous_offset.is_some_and(|prev| relative_usize < prev) {
                return Err(Failure::invalid("object stream offsets are not monotonic"));
            }
            previous_offset = Some(relative_usize);
            entries.push((member_u32, relative_usize));
        }
        pos = skip_whitespace_at(header, pos);
        if pos != header.len() {
            return Err(Failure::invalid("malformed trailing object stream header"));
        }
        let parsed = Rc::new(ObjectStream {
            data,
            entries,
            first,
        });
        if self.pending_reads() == before {
            drop(streams.borrow_mut().insert(number, Rc::clone(&parsed)));
        }
        Ok(parsed)
    }

    pub(crate) fn offset(&self, reference: ObjRef) -> Option<usize> {
        match self.entry(reference.number) {
            Entry::Offset(offset) => Some(offset),
            Entry::Compressed { stream, .. } => match self.entry(stream) {
                Entry::Offset(offset) => Some(offset),
                Entry::Compressed { .. } | Entry::Free | Entry::Unset => None,
            },
            Entry::Free | Entry::Unset => None,
        }
    }

    pub fn open(bytes: &'data [u8], limits: &Limits) -> Outcome<Self> {
        Self::open_inner::<false>(bytes, b"", limits)
    }

    fn open_inner<const WITH_PASSWORD: bool>(
        bytes: &'data [u8],
        password: &[u8],
        limits: &Limits,
    ) -> Outcome<Self> {
        let trace = trace::span(Span::PdfOpen);
        trace.count(Counter::Bytes, bytes.len());
        if bytes.len() > limits.max_pdf_bytes {
            return Err(Failure::limit("pdf exceeds size limit"));
        }
        let document = Self::new(bytes, limits);
        match document.read_xref_chain() {
            Ok(()) => document.unlock::<WITH_PASSWORD>(password)?,
            Err(failure) if failure.code == FailureCode::LimitExceeded => return Err(failure),
            Err(_) => document.rebuild_with_password::<WITH_PASSWORD>(password)?,
        }
        if !document.root_valid() && !document.repaired.get() {
            document.rebuild_with_password::<WITH_PASSWORD>(password)?;
        }
        if !document.root_valid() {
            return Err(Failure::invalid("missing document catalog"));
        }
        Ok(document)
    }

    pub fn open_with_password(
        bytes: &'data [u8],
        password: &[u8],
        limits: &Limits,
    ) -> Outcome<Self> {
        Self::open_inner::<true>(bytes, password, limits)
    }

    fn page(&self, obj_ref: Option<ObjRef>, dict: &Dict, inherited: &Inherited) -> Outcome<Page> {
        let merged = inherited.merged(dict);
        let resources = match &merged.resources {
            Some(object) if object.is_ref() => lenient(self.follow(object))?,
            Some(object) => Some(Rc::clone(object)),
            None => None,
        }
        .filter(|value| value.as_dict().is_some())
        .unwrap_or_else(|| Rc::new(Object::Dict(Dict::default())));
        let resources_ref = match merged.resources.as_deref() {
            Some(Object::Ref(reference)) => Some(*reference),
            _ => None,
        };
        Ok(Page {
            obj_ref,
            dict: dict.clone(),
            resources,
            resources_ref,
            info: self.page_info(dict, &merged)?,
        })
    }

    fn page_content(
        &self,
        page: &Page,
        follow: fn(&Self, &Object) -> Outcome<Rc<Object>>,
    ) -> Outcome<Vec<u8>> {
        if self.sparse.as_ref().is_some_and(|sparse| sparse.abort) && self.pending_reads() != 0 {
            return Err(Failure::invalid("byte ranges are pending"));
        }
        let Some(contents) = page.dict.get(b"Contents") else {
            return Ok(Vec::new());
        };
        let Some(resolved) = lenient(follow(self, contents))? else {
            self.mark(IncompleteReason::Content);
            return Ok(Vec::new());
        };
        let max = self.limits.max_decoded_stream_bytes;
        let mut out: Vec<u8> = Vec::new();
        let mut append = |object: &Object| -> Outcome<()> {
            let Object::Stream(stream) = object else {
                self.mark(IncompleteReason::Content);
                return Ok(());
            };
            let Some(mut data) = lenient(self.stream_data(stream))? else {
                return Ok(());
            };
            if out.is_empty() {
                if data.len() > max {
                    return Err(Failure::limit("page content exceeds limit"));
                }
                out = data;
                return Ok(());
            }
            let extra = data.len().saturating_add(1);
            if out.len().saturating_add(extra) > max {
                return Err(Failure::limit("page content exceeds limit"));
            }
            if data.len() > out.len() {
                mem::swap(&mut out, &mut data);
                data.push(b'\n');
                out.reserve_exact(data.len());
                let end = out.len();
                out.resize(end.saturating_add(data.len()), 0);
                out.copy_within(..end, data.len());
                if let Some(front) = out.get_mut(..data.len()) {
                    front.copy_from_slice(&data);
                }
                return Ok(());
            }
            if out.len() >= EXACT_APPEND_BYTES {
                out.reserve_exact(extra.max(out.len() >> 5_i32));
            }
            out.push(b'\n');
            out.extend_from_slice(&data);
            Ok(())
        };
        if let Object::Array(items) = &*resolved {
            for item in items {
                if let Some(part) = lenient(follow(self, item))? {
                    append(&part)?;
                } else {
                    self.mark(IncompleteReason::Content);
                }
            }
        } else {
            append(&resolved)?;
        }
        Ok(out)
    }

    fn page_info(&self, dict: &Dict, inherited: &Inherited) -> Outcome<PageInfo> {
        let valid = |rect: [f64; 4]| rect[2] > rect[0] && rect[3] > rect[1];
        let media_box = match &inherited.media_box {
            Some(object) => self.rect(object)?.filter(|rect| valid(*rect)),
            None => None,
        }
        .unwrap_or(DEFAULT_MEDIA_BOX);
        let crop_box = match &inherited.crop_box {
            Some(object) => self.rect(object)?.filter(|rect| valid(*rect)),
            None => None,
        }
        .map(|crop| {
            [
                crop[0].max(media_box[0]),
                crop[1].max(media_box[1]),
                crop[2].min(media_box[2]),
                crop[3].min(media_box[3]),
            ]
        })
        .filter(|rect| valid(*rect))
        .unwrap_or(media_box);
        let rotate = match &inherited.rotate {
            Some(object) => lenient(self.follow(object))?.and_then(|value| value.as_number()),
            None => None,
        }
        .map_or(0_i32, normalize_rotation);
        let user_unit = match dict.get(b"UserUnit") {
            Some(object) => lenient(self.follow(object))?
                .and_then(|value| value.as_number())
                .filter(|value| value.is_finite() && *value > 0.0_f64),
            None => None,
        }
        .unwrap_or(1.0_f64);
        Ok(PageInfo {
            crop_box,
            media_box,
            rotate,
            user_unit,
        })
    }

    #[cfg(feature = "tools")]
    pub(crate) fn page_links(
        &self,
        page: &Page,
        page_index: u32,
        links: &mut Vec<LinkInfo>,
    ) -> Outcome<()> {
        self.page_links_with_destinations(page, page_index, links, &HashMap::new())
    }

    fn page_links_with_destinations(
        &self,
        page: &Page,
        page_index: u32,
        links: &mut Vec<LinkInfo>,
        destinations: &HashMap<u32, usize>,
    ) -> Outcome<()> {
        let Some(annots) = page.dict.get(b"Annots") else {
            return Ok(());
        };
        let Some(resolved_annots) = lenient(self.follow_transient(annots))? else {
            return Ok(());
        };
        let Some(items) = resolved_annots.as_array() else {
            return Ok(());
        };
        for item in items {
            let Some(annotation) = lenient(self.follow_transient(item))? else {
                continue;
            };
            let Some(dict) = annotation.as_dict() else {
                continue;
            };
            let uri_next = if let Some(uri) = self.link_uri(dict)? {
                uri
            } else if cfg!(feature = "tools")
                && !destinations.is_empty()
                && name_is(dict, b"Subtype", b"Link")
                && let Some(target) = lenient(link_page(self, dict))?.flatten()
                && let Some(number) = destinations.get(&target)
            {
                format!("#page={number}")
            } else {
                continue;
            };
            let Some(rect) = dict.get(b"Rect") else {
                continue;
            };
            let Some(rect_next) = self.rect(rect)? else {
                continue;
            };
            links.push(LinkInfo {
                page_index,
                rect: rect_next,
                uri: uri_next,
            });
        }
        Ok(())
    }

    pub fn pages(&self) -> Outcome<Vec<Page>> {
        let mut pages = Vec::new();
        let mut collect = |_, obj_ref, dict: &Dict, inherited: &Inherited| {
            pages.push(self.page(obj_ref, dict, inherited)?);
            Ok(())
        };
        if self.walk_pages(None, None, &mut collect)? == 0
            && !self.repaired.get()
            && self.rebuild().is_ok()
        {
            let _: usize = self.walk_pages(None, None, &mut collect)?;
        }
        Ok(pages)
    }

    fn parse_at(
        &self,
        start: usize,
        resolve: &dyn Fn(ObjRef) -> Option<i64>,
    ) -> Outcome<Option<IndirectObject>> {
        let Some(sparse) = &self.sparse else {
            return parse_indirect_object(self.bytes, start, self.limits.max_nesting, resolve)
                .map(Some);
        };
        let (window, ceiling) = sparse.source.object(start);
        let end = start.saturating_add(window.len());
        let parsed = parse_indirect_object(window, 0, self.limits.max_nesting, resolve);
        if let Ok(object) = &parsed
            && (object.end < window.len() || end == ceiling)
            && object_terminated(window, object.end)
            && (!matches!(object.object, Object::Stream(_))
                || object.used_declared_length
                || end == ceiling)
        {
            return parsed.map(Some);
        }
        if end < ceiling {
            sparse.source.request(end, ceiling);
            return Ok(None);
        }
        drop(parsed?);
        Err(Failure::invalid("incomplete sparse object"))
    }

    pub(crate) fn pending_reads(&self) -> usize {
        self.sparse
            .as_ref()
            .map_or(0, |sparse| sparse.source.misses())
    }

    fn read_classic_section(&self, start: usize, extent: Extent) -> Outcome<Section> {
        let data = self.bytes;
        let mut pos = start;
        let mut entries: Vec<(u32, Entry)> = Vec::new();
        loop {
            pos = skip_whitespace_at(data, pos);
            if keyword_at(data, pos, b"trailer") {
                pos = pos.saturating_add(7);
                break;
            }
            let mut first = read_unsigned(data, &mut pos)
                .ok_or_else(|| Failure::invalid("bad xref subsection"))?;
            pos = skip_whitespace_at(data, pos);
            let count = read_unsigned(data, &mut pos)
                .ok_or_else(|| Failure::invalid("bad xref subsection"))?;
            let remaining = data.len().saturating_sub(pos);
            let Ok(entry_count) = usize::try_from(count) else {
                return Err(Failure::invalid("xref subsection exceeds file"));
            };
            if entry_count > remaining {
                return Err(Failure::invalid("xref subsection exceeds file"));
            }
            if entries.len().saturating_add(entry_count) > self.limits.max_objects {
                return Err(Failure::limit("cross-reference table exceeds object limit"));
            }
            for index in 0..count {
                pos = skip_whitespace_at(data, pos);
                let offset = read_unsigned(data, &mut pos)
                    .ok_or_else(|| Failure::invalid("bad xref entry"))?;
                pos = skip_whitespace_at(data, pos);
                let generation = read_unsigned(data, &mut pos)
                    .ok_or_else(|| Failure::invalid("bad xref entry"))?;
                pos = skip_whitespace_at(data, pos);
                let flag = data.get(pos).copied();
                pos = pos.saturating_add(1);
                let entry = match flag {
                    Some(b'n') => match usize::try_from(offset) {
                        Ok(inner_offset) if inner_offset > 0 => Entry::Offset(inner_offset),
                        _ => Entry::Free,
                    },
                    Some(b'f') => {
                        if index == 0 && first == 1 && generation == 0xFFFF {
                            first = 0;
                        }
                        Entry::Free
                    }
                    _ => return Err(Failure::invalid("bad xref entry flag")),
                };
                let number = u32::try_from(first.saturating_add(index))
                    .ok()
                    .ok_or_else(|| Failure::invalid("object number out of range"))?;
                entries.push((number, entry));
            }
        }
        let mut parser = Parser::new(data, pos, self.limits.max_nesting, Grammar::Object);
        let Object::Dict(trailer) = parser.parse_object()? else {
            return Err(Failure::invalid("trailer is not a dictionary"));
        };
        if matches!(extent, Extent::Partial) && parser.position() >= data.len() {
            return Err(Failure::invalid("incomplete xref trailer"));
        }
        let hybrid = trailer
            .get(b"XRefStm")
            .and_then(Object::as_integer)
            .and_then(|value| usize::try_from(value).ok());
        Ok(Section {
            entries,
            hybrid,
            trailer,
        })
    }

    fn read_section(&self, offset: usize) -> Outcome<Section> {
        let shift = self.shift.get();
        let candidates = [offset.saturating_add(shift), offset];
        for (index, candidate) in candidates.iter().enumerate() {
            if index == 1 && *candidate == candidates[0] {
                break;
            }
            let pos = skip_whitespace_at(self.bytes, *candidate);
            if keyword_at(self.bytes, pos, b"xref")
                || parse_object_header(self.bytes, pos).is_some()
            {
                return self.section_at(pos, Extent::Complete);
            }
        }
        Err(Failure::invalid("cross-reference section not found"))
    }

    fn read_stream_section(&self, pos: usize, extent: Extent) -> Outcome<Section> {
        let parsed = parse_indirect_object(self.bytes, pos, self.limits.max_nesting, &|_| None)?;
        if matches!(extent, Extent::Partial)
            && (parsed.end >= self.bytes.len() || !object_terminated(self.bytes, parsed.end))
        {
            return Err(Failure::invalid("incomplete xref stream"));
        }
        let Object::Stream(stream) = parsed.object else {
            return Err(Failure::invalid("xref stream expected"));
        };
        if matches!(extent, Extent::Partial)
            && stream
                .dict
                .get(b"Length")
                .and_then(Object::as_integer)
                .and_then(|value| usize::try_from(value).ok())
                .is_some_and(|length| stream.data.start.saturating_add(length) >= self.bytes.len())
        {
            return Err(Failure::invalid("incomplete xref stream data"));
        }
        let widths = stream
            .dict
            .get(b"W")
            .and_then(Object::as_array)
            .ok_or_else(|| Failure::invalid("xref stream without /W"))?;
        let mut widths_by_field = [0_usize; 3];
        if widths.len() < 3 {
            return Err(Failure::invalid("bad xref /W"));
        }
        for (slot, value) in widths_by_field.iter_mut().zip(widths) {
            *slot = value
                .as_integer()
                .and_then(|width| usize::try_from(width).ok())
                .filter(|width| *width <= 8)
                .ok_or_else(|| Failure::invalid("bad xref /W"))?;
        }
        let [w0, w1, w2] = widths_by_field;
        let row = (w0.saturating_add(w1)).saturating_add(w2);
        if row == 0 {
            return Err(Failure::invalid("empty xref row"));
        }
        let size = stream
            .dict
            .get(b"Size")
            .and_then(Object::as_integer)
            .unwrap_or(0);
        let index: Vec<i64> = stream
            .dict
            .get(b"Index")
            .and_then(Object::as_array)
            .map_or_else(
                || vec![0, size],
                |items| items.iter().filter_map(Object::as_integer).collect(),
            );
        let data = self.stream_data(&stream)?;
        let mut entries = Vec::new();
        let mut cursor = 0_usize;
        for pair in index.chunks(2) {
            let [start, count] = pair else { break };
            if *start < 0 || *count < 0 {
                continue;
            }
            for offset in 0..*count {
                let Some(bytes) = data.get(cursor..cursor.saturating_add(row)) else {
                    break;
                };
                cursor = cursor.saturating_add(row);
                let (kind, rest) = bytes.split_at(w0);
                let (second, third) = rest.split_at(w1);
                let kind_next = if w0 == 0 { 1 } else { be_value(kind) };
                let second_next = be_value(second);
                let third_next = be_value(third);
                let Ok(number) = u32::try_from(start.saturating_add(offset)) else {
                    continue;
                };
                let entry = match kind_next {
                    0 => Entry::Free,
                    1 => usize::try_from(second_next).map_or(Entry::Free, Entry::Offset),
                    2 => match (u32::try_from(second_next), u32::try_from(third_next)) {
                        (Ok(holder), Ok(position)) => Entry::Compressed {
                            stream: holder,
                            index: position,
                        },
                        _ => Entry::Free,
                    },
                    _ => continue,
                };
                if entries.len() >= self.limits.max_objects {
                    return Err(Failure::limit(
                        "cross-reference stream exceeds object limit",
                    ));
                }
                entries.push((number, entry));
            }
        }
        Ok(Section {
            entries,
            trailer: stream.dict,
            hybrid: None,
        })
    }

    fn read_xref_chain(&self) -> Outcome<()> {
        let trace = trace::span(Span::PdfXref);
        let start =
            find_startxref(self.bytes).ok_or_else(|| Failure::invalid("missing startxref"))?;
        let bound = self.object_bound();
        let mut table = ObjectTable::default();
        let mut trailer: Option<Dict> = None;
        let mut visited: HashSet<usize> = HashSet::new();
        let mut next = Some(start);
        while let Some(offset) = next {
            if !visited.insert(offset) || visited.len() > MAX_SECTIONS {
                break;
            }
            let section = self.read_section(offset)?;
            if let Some(hybrid) = section.hybrid {
                match self.read_section(hybrid) {
                    Ok(extra) => {
                        for (number, entry) in extra.entries {
                            table.insert(number, entry, WriteMode::KeepExisting, bound)?;
                        }
                    }
                    Err(failure) if failure.code == FailureCode::LimitExceeded => {
                        return Err(failure);
                    }
                    Err(_) => {}
                }
            }
            for (number, entry) in section.entries {
                table.insert(number, entry, WriteMode::KeepExisting, bound)?;
            }
            next = previous_section(&section.trailer);
            merge_section_trailer(&mut trailer, section.trailer);
        }
        let trailer_next = trailer.ok_or_else(|| Failure::invalid("missing trailer"))?;
        if table.is_empty() {
            return Err(Failure::invalid("empty cross-reference table"));
        }
        trace.count(Counter::Entries, visited.len());
        trace.count(Counter::Objects, table.len());
        self.install(table, trailer_next);
        Ok(())
    }

    fn rebuild(&self) -> Outcome<()> {
        self.rebuild_with_password::<false>(b"")
    }

    fn rebuild_with_password<const WITH_PASSWORD: bool>(&self, password: &[u8]) -> Outcome<()> {
        let _trace = trace::span(Span::PdfRepair);
        if self.sparse.is_some() {
            if !self.waiting() {
                self.repaired.set(true);
            }
            return Err(Failure::invalid(
                "sparse cross-reference table requires repair",
            ));
        }
        let existing_encryption = self.encryption.borrow_mut().take();
        self.repaired.set(true);
        self.shift.set(0);
        let scan = self.scan_objects();
        self.install(scan.table, merged_trailer(&scan.trailers));
        if let Some(encryption) = existing_encryption {
            *self.encryption.borrow_mut() = Some(encryption);
        } else {
            self.unlock::<WITH_PASSWORD>(password)?;
        }
        let compressed = self.index_object_streams(scan.object_streams)?;
        if self.root_valid() {
            return Ok(());
        }
        self.adopt_catalog(&scan.catalogs, &compressed)
    }

    pub fn rect(&self, object: &Object) -> Outcome<Option<[f64; 4]>> {
        let Some(resolved) = lenient(self.follow(object))? else {
            return Ok(None);
        };
        let Some(items) = resolved.as_array() else {
            return Ok(None);
        };
        if items.len() < 4 {
            return Ok(None);
        }
        let mut values = [0.0_f64; 4];
        for (slot, item) in values.iter_mut().zip(items) {
            let number = lenient(self.follow(item))?.and_then(|value| value.as_number());
            match number {
                Some(inner_number) if inner_number.is_finite() => *slot = inner_number,
                _ => return Ok(None),
            }
        }
        let [x0, y0, x1, y1] = values;
        Ok(Some([x0.min(x1), y0.min(y1), x0.max(x1), y0.max(y1)]))
    }

    #[cfg(feature = "tools")]
    pub fn replace(&self, number: u32, object: Object) {
        self.cache().put_object(number, Rc::new(object));
    }

    fn requested_pages(
        &self,
        indexes: &[u32],
        stop_after: Option<usize>,
    ) -> Outcome<(usize, Vec<(usize, Page)>)> {
        let mut chosen: HashMap<_, _> = indexes.iter().map(|&index| (widen(index), None)).collect();
        let mut wanted: Vec<_> = chosen.keys().copied().collect();
        sort_total(&mut wanted, &Ord::cmp);
        let count = self.walk_pages(
            stop_after,
            Some(&wanted),
            &mut |index, obj_ref, dict, inherited| {
                if let Some(page) = chosen.get_mut(&index) {
                    *page = Some(self.page(obj_ref, dict, inherited)?);
                }
                Ok(())
            },
        )?;
        let pages = collect_requested(indexes, &mut chosen);
        Ok((count, pages))
    }

    fn resolve_crypt_filter(&self, dict: &mut Dict) -> Outcome<()> {
        let Some(value) = dict.get(b"Filter") else {
            return Ok(());
        };
        let first = value
            .as_array()
            .and_then(<[Object]>::first)
            .unwrap_or(value);
        if !first.is_ref() && first.as_name() != Some(b"Crypt") {
            return Ok(());
        }
        if self.depth.get() >= MAX_LENGTH_DEPTH {
            return Err(Failure::invalid("cyclic stream filter reference"));
        }
        self.depth.set(self.depth.get().saturating_add(1));
        let resolved = self.resolve_filter_head(value);
        self.depth.set(self.depth.get().saturating_sub(1));
        let filter = resolved?;
        let first_filter = filter
            .as_array()
            .and_then(<[Object]>::first)
            .unwrap_or(&filter);
        if first_filter.as_name() != Some(b"Crypt") {
            return Ok(());
        }
        if let Some(parameters) = dict.get(b"DecodeParms").or_else(|| dict.get(b"DP")) {
            self.depth.set(self.depth.get().saturating_add(1));
            let resolved_parameters = self.resolve_filter_head(parameters);
            self.depth.set(self.depth.get().saturating_sub(1));
            dict.insert(b"DecodeParms", resolved_parameters?);
        }
        dict.insert(b"Filter", filter);
        Ok(())
    }

    fn resolve_deep(&self, object: &Object, depth: usize) -> Outcome<Object> {
        if depth > MAX_DEEP_RESOLVE {
            return Ok(Object::Null);
        }
        let resolved = self.follow(object)?;
        if let Object::Array(items) = &*resolved {
            items
                .iter()
                .map(|item| self.resolve_deep(item, depth.saturating_add(1)))
                .collect::<Outcome<Vec<_>>>()
                .map(Object::Array)
        } else if let Object::Dict(dict) = &*resolved {
            let mut out = Dict::default();
            for (key, value) in &dict.entries {
                out.entries.push((
                    key.clone(),
                    self.resolve_deep(value, depth.saturating_add(1))?,
                ));
            }
            Ok(Object::Dict(out))
        } else {
            Ok((*resolved).clone())
        }
    }

    fn resolve_filter_head(&self, value: &Object) -> Outcome<Object> {
        let resolved = self.follow(value)?;
        let Object::Array(items) = &*resolved else {
            return self.resolve_deep(&resolved, 0);
        };
        let mut filters = items.clone();
        if let Some(first) = filters.first_mut() {
            *first = self.resolve_deep(first, 0)?;
        }
        Ok(Object::Array(filters))
    }

    #[cfg(feature = "tools")]
    pub fn restart_budget(&self) {
        self.decoded_stream_bytes.set(0);
    }

    pub(crate) fn root_valid(&self) -> bool {
        let Ok(Some(catalog)) = self.catalog() else {
            return false;
        };
        let Some(pages) = catalog.as_dict().and_then(|dict| dict.get(b"Pages")) else {
            return false;
        };
        matches!(
            lenient(self.follow(pages)),
            Ok(Some(object)) if object.as_dict().is_some()
        )
    }

    fn scan_object(&self, scan: &mut Scan, at: usize, floor: usize, bound: usize) -> Option<usize> {
        let data = self.bytes;
        let start = header_before(data, at, floor)?;
        let parsed = parse_indirect_object(data, start, self.limits.max_nesting, &|_| None).ok()?;
        let number = parsed.obj_ref.number;
        let index = widen(number);
        if index < bound {
            drop(
                scan.table
                    .insert(number, Entry::Offset(start), WriteMode::Overwrite, bound),
            );
        }
        if let Some(dict) = parsed.object.as_dict() {
            if name_is(dict, b"Type", b"Catalog") {
                scan.catalogs.push(number);
            } else if name_is(dict, b"Type", b"XRef") {
                scan.trailers.push(dict.clone());
            } else if name_is(dict, b"Type", b"ObjStm") {
                scan.object_streams.push((number, start));
            }
        }
        Some(parsed.end.max(at.saturating_add(3)))
    }

    fn scan_objects(&self) -> Scan {
        let data = self.bytes;
        let bound = self.object_bound();
        let nesting = self.limits.max_nesting;
        let mut scan = Scan::default();
        let mut pos = 0_usize;
        while let Some(rest) = data.get(pos..) {
            let Some(found) = rest.iter().position(|&byte| byte == b'o' || byte == b't') else {
                break;
            };
            let at = pos.saturating_add(found);
            pos = if keyword_at(data, at, b"obj") {
                self.scan_object(&mut scan, at, pos, bound)
                    .unwrap_or_else(|| at.saturating_add(3))
            } else if keyword_at(data, at, b"trailer") {
                let mut parser = Parser::new(data, at.saturating_add(7), nesting, Grammar::Object);
                if let Ok(Object::Dict(dict)) = parser.parse_object() {
                    scan.trailers.push(dict);
                    parser.position().max(at.saturating_add(7))
                } else {
                    at.saturating_add(7)
                }
            } else {
                at.saturating_add(1)
            };
        }
        scan
    }

    fn section_at(&self, pos: usize, extent: Extent) -> Outcome<Section> {
        if keyword_at(self.bytes, pos, b"xref") {
            self.read_classic_section(pos.saturating_add(4), extent)
        } else {
            self.read_stream_section(pos, extent)
        }
    }

    pub(crate) fn section_window(
        bytes: &'data [u8],
        limits: &Limits,
        extent: Extent,
    ) -> Outcome<Section> {
        Self::new(bytes, limits).section_at(skip_whitespace_at(bytes, 0), extent)
    }

    pub(crate) fn selected_page_entries(
        &self,
        selection: PageRequest<&[u32]>,
    ) -> Outcome<Vec<(usize, Page)>> {
        let initial = self.walk_selected_pages(selection)?;
        let (count, pages) = if initial.0 == 0
            && selection.stop_after() != Some(0)
            && !self.repaired.get()
            && self.rebuild().is_ok()
        {
            self.walk_selected_pages(selection)?
        } else {
            initial
        };
        if selection.stop_after().is_some_and(|limit| limit > count)
            && matches!(selection, PageRequest::Indexes(Some(_)))
        {
            return Err(Failure::page_out_of_range());
        }
        Ok(pages)
    }

    pub(crate) fn selected_pages(&self, selection: Option<&[u32]>) -> Outcome<Vec<Page>> {
        self.selected_page_entries(PageRequest::Indexes(selection))
            .map(|pages| pages.into_iter().map(|(_, page)| page).collect())
    }

    pub(crate) const fn shift(&self) -> usize {
        self.shift.get()
    }

    pub(crate) fn sparse(
        source: &'data Sparse,
        table: &'data [Entry],
        trailer: &'data Dict,
        cache: &'data DocumentCache,
        limits: &Limits,
        pending: PendingReads,
    ) -> Outcome<Self> {
        let mut document = Self::new(&[], limits);
        document.sparse = Some(SparseDocument {
            abort: matches!(pending, PendingReads::Abort),
            cache,
            source,
            table,
            trailer,
        });
        if cache.objects.borrow().is_empty() {
            *cache.objects.borrow_mut() = vec![None; table.len()];
        }
        document.unlock::<false>(b"")?;
        Ok(document)
    }

    pub(crate) fn sparse_pages(
        &self,
        selection: PageRequest<&[u32]>,
    ) -> Outcome<(usize, Vec<(usize, Page)>)> {
        if !self.root_valid() {
            return Err(Failure::invalid("missing document catalog"));
        }
        let (count, pages) = self.walk_selected_pages(selection)?;
        if count == 0 && selection.stop_after() != Some(0) {
            return Err(Failure::invalid("page tree requires repair"));
        }
        Ok((count, pages))
    }

    pub(crate) fn startxref(&self) -> Option<usize> {
        find_startxref(self.bytes)
    }

    pub(crate) fn stream_member(&self, stream: u32, index: u64) -> Outcome<Option<u64>> {
        let members = self.object_stream(stream)?;
        let position = usize::try_from(index).unwrap_or(usize::MAX);
        Ok(members
            .entries
            .get(position)
            .map(|&(member, _)| u64::from(member)))
    }

    pub(crate) fn stream_subtype(&self, object: &Object) -> Outcome<Option<Vec<u8>>> {
        let subtype = |found: &Object| {
            found.as_stream().map(|stream| {
                stream
                    .dict
                    .get(b"Subtype")
                    .and_then(Object::as_name)
                    .unwrap_or_default()
                    .to_vec()
            })
        };
        let Object::Ref(reference) = object else {
            return Ok(subtype(object));
        };
        let cached = self.cache().get_object(reference.number);
        if let Some(hit) = cached {
            return Ok(subtype(&hit));
        }
        let Entry::Offset(offset) = self.entry(reference.number) else {
            return Ok(lenient(self.follow_transient(object))?.and_then(|found| subtype(&found)));
        };
        let start = offset.saturating_add(self.shift.get());
        let (window, ceiling) = self.sparse.as_ref().map_or_else(
            || {
                (
                    self.bytes.get(start..).unwrap_or_default(),
                    self.bytes.len(),
                )
            },
            |sparse| sparse.source.object(start),
        );
        if let Some((found, head, stream)) = parse_object_head(window, 0, self.limits.max_nesting)
            && found.number == reference.number
        {
            return Ok(stream.then(|| head.as_dict()).flatten().map(|dict| {
                dict.get(b"Subtype")
                    .and_then(Object::as_name)
                    .unwrap_or_default()
                    .to_vec()
            }));
        }
        let end = start.saturating_add(window.len());
        if let Some(sparse) = &self.sparse
            && end < ceiling
        {
            sparse
                .source
                .request(end, ceiling.min(end.saturating_add(HEAD_PROBE)));
            return Ok(None);
        }
        Ok(lenient(self.follow_transient(object))?.and_then(|found| subtype(&found)))
    }

    #[cfg(feature = "tools")]
    pub(crate) fn take_marks(&self) -> IncompleteReasons {
        self.marks
            .replace(Some(IncompleteReasons::default()))
            .unwrap_or_default()
    }

    fn touch_pages(&self, stack: &[(Object, Inherited)], budget: usize) -> Outcome<()> {
        let mut queue: VecDeque<Object> =
            stack.iter().rev().map(|(node, _)| node.clone()).collect();
        let mut touched = 0_usize;
        while touched < budget
            && let Some(node) = queue.pop_front()
        {
            touched = touched.saturating_add(1);
            let Some(resolved) = lenient(self.follow_transient(&node))? else {
                continue;
            };
            let Some(dict) = resolved.as_dict() else {
                continue;
            };
            match dict.get(b"Kids") {
                Some(kids) if !name_is(dict, b"Type", b"Page") => {
                    if let Some(items) = lenient(self.follow_transient(kids))?
                        && let Some(array) = items.as_array()
                    {
                        queue.extend(array.iter().cloned());
                    }
                }
                _ => {
                    for key in [b"Resources".as_slice(), b"MediaBox", b"CropBox"] {
                        if let Some(value @ Object::Ref(_)) = dict.get(key) {
                            drop(lenient(self.follow(value))?);
                        }
                    }
                }
            }
        }
        Ok(())
    }

    pub fn trailer(&self) -> Dict {
        self.trailer.borrow().clone()
    }

    #[cfg(feature = "tools")]
    pub(crate) fn transient_content(&self, page: &Page) -> Outcome<Vec<u8>> {
        self.page_content(page, Self::follow_transient)
    }

    fn unlock<const WITH_PASSWORD: bool>(&self, password: &[u8]) -> Outcome<()> {
        let stored = self.trailer.borrow();
        let trailer = self
            .sparse
            .as_ref()
            .map_or(&*stored, |sparse| sparse.trailer);
        let Some(setting) = trailer.get(b"Encrypt") else {
            return Ok(());
        };
        let owned_dict;
        let (encrypt_dict, reference) = match setting {
            Object::Null => return Ok(()),
            Object::Dict(dict) => (Some(dict), None),
            Object::Ref(reference) => match self.encryption_dictionary(*reference) {
                Some(dict) => {
                    owned_dict = dict;
                    (Some(&owned_dict), Some(*reference))
                }
                None if !self.repaired.get() => {
                    drop(stored);
                    return self.rebuild_with_password::<WITH_PASSWORD>(password);
                }
                None => (None, None),
            },
            Object::Array(_)
            | Object::Bool(_)
            | Object::Integer(_)
            | Object::Name(_)
            | Object::Real(_)
            | Object::Stream(_)
            | Object::String(_) => (None, None),
        };
        let encryption = encrypt_dict.and_then(|dict| {
            Encryption::authenticate::<WITH_PASSWORD>(dict, trailer, reference, password)
        });
        *self.encryption.borrow_mut() = Some(encryption.ok_or_else(|| {
            Failure::new(
                FailureCode::EncryptedPdf,
                if !WITH_PASSWORD || password.is_empty() {
                    "cannot open encrypted PDF with an empty user password"
                } else {
                    "cannot open encrypted PDF with the provided password"
                },
            )
        })?);
        Ok(())
    }

    #[cfg(feature = "tools")]
    pub(crate) fn visit_page_range<Visit>(
        &self,
        start: usize,
        end: Option<usize>,
        mut visit: Visit,
    ) -> Outcome<usize>
    where
        Visit: FnMut(usize, Page) -> Outcome<()>,
    {
        let mut selected = |index, reference, dict: &Dict, inherited: &Inherited| {
            if index >= start && end.is_none_or(|limit| index < limit) {
                visit(index, self.page(reference, dict, inherited)?)?;
            }
            Ok(())
        };
        let count = self.walk_pages(end, None, &mut selected)?;
        if count == 0 && !self.repaired.get() && self.rebuild().is_ok() {
            return self.walk_pages(end, None, &mut selected);
        }
        Ok(count)
    }

    fn waiting(&self) -> bool {
        self.pending_reads() != 0
    }

    fn walk_pages(
        &self,
        stop_after: Option<usize>,
        wanted: Option<&[usize]>,
        visit: &mut PageVisitor<'_>,
    ) -> Outcome<usize> {
        let Some(catalog) = self.catalog()? else {
            return Err(Failure::invalid("missing document catalog"));
        };
        let Some(root) = catalog.as_dict().and_then(|dict| dict.get(b"Pages")) else {
            return Err(Failure::invalid("missing page tree"));
        };
        let mut count = 0_usize;
        let mut visited: HashSet<u32> = HashSet::new();
        let mut stack: Vec<(Object, Inherited)> = vec![(root.clone(), Inherited::default())];
        let first = stop_after == Some(1);
        let mut declared = self.limits.max_pages;
        while let Some((node, inherited)) = stack.pop() {
            let obj_ref = if let Object::Ref(reference) = &node {
                if !visited.insert(reference.number) {
                    if first {
                        return self.walk_pages(None, None, visit);
                    }
                    continue;
                }
                Some(*reference)
            } else {
                None
            };
            if visited.len() > self.limits.max_objects {
                return Err(Failure::limit("page tree too large"));
            }
            let Some(resolved) = lenient(self.follow_transient(&node))? else {
                continue;
            };
            if let Some(limit) = stop_after
                && self.waiting()
            {
                self.touch_pages(&stack, limit.saturating_sub(count))?;
                break;
            }
            let Some(dict) = resolved.as_dict() else {
                if first {
                    return self.walk_pages(None, None, visit);
                }
                continue;
            };
            let kids = match dict.get(b"Kids") {
                Some(kids) if !name_is(dict, b"Type", b"Page") => {
                    lenient(self.follow_transient(kids))?
                        .filter(|inner_kids| inner_kids.as_array().is_some())
                }
                _ => None,
            };
            if let Some(limit) = stop_after
                && self.waiting()
            {
                self.touch_pages(&stack, limit.saturating_sub(count))?;
                break;
            }
            if let Some(items) = kids.as_deref().and_then(Object::as_array) {
                let subtree_count = page_count(dict, items.len(), declared);
                if first {
                    let Some(valid_count) = subtree_count else {
                        return self.walk_pages(None, None, visit);
                    };
                    declared = valid_count.saturating_sub(items.len().saturating_sub(1));
                }
                if self.sparse.is_some()
                    && let (Some(selection), Some(leaves)) = (wanted, subtree_count)
                {
                    let start = count;
                    let end = start.saturating_add(leaves);
                    let first_wanted = selection.partition_point(|index| *index < start);
                    if selection
                        .get(first_wanted)
                        .is_none_or(|index| *index >= end)
                    {
                        count = end;
                        continue;
                    }
                }
                let merged = inherited.merged(dict);
                stack.extend(items.iter().rev().map(|kid| (kid.clone(), merged.clone())));
                continue;
            }
            if name_is(dict, b"Type", b"Pages") {
                if first {
                    return self.walk_pages(None, None, visit);
                }
                continue;
            }
            if count >= self.limits.max_pages {
                return Err(Failure::limit("page count exceeds limit"));
            }
            visit(count, obj_ref, dict, &inherited)?;
            count = count.saturating_add(1);
            if stop_after == Some(count) {
                break;
            }
        }
        Ok(count)
    }

    fn walk_selected_pages(
        &self,
        selection: PageRequest<&[u32]>,
    ) -> Outcome<(usize, Vec<(usize, Page)>)> {
        let stop_after = selection.stop_after();
        if stop_after == Some(0) {
            return Ok((0, Vec::new()));
        }
        if let PageRequest::Indexes(Some(indexes)) = selection {
            return self.requested_pages(indexes, stop_after);
        }
        if let PageRequest::Span(start, end) = selection {
            let wanted = selection.select(self.limits.max_pages)?;
            let mut pages = Vec::new();
            let count = self.walk_pages(
                stop_after,
                Some(&wanted),
                &mut |index, obj_ref, dict, inherited| {
                    if index >= start && index < end {
                        pages.push((index, self.page(obj_ref, dict, inherited)?));
                    }
                    Ok(())
                },
            )?;
            return Ok((count, pages));
        }
        let mut pages = Vec::new();
        let count = self.walk_pages(stop_after, None, &mut |index, obj_ref, dict, inherited| {
            if stop_after.is_none_or(|limit| index < limit) {
                pages.push((index, self.page(obj_ref, dict, inherited)?));
            }
            Ok(())
        })?;
        Ok((count, pages))
    }

    pub(crate) const fn was_repaired(&self) -> bool {
        self.repaired.get()
    }
}

pub struct Transient<'doc, 'data>(pub &'doc Document<'data>);

impl fmt::Debug for Transient<'_, '_> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Transient").finish_non_exhaustive()
    }
}

impl Resolver for Transient<'_, '_> {
    fn mark(&self, reason: IncompleteReason) {
        self.0.mark(reason);
    }

    fn resolve(&self, object: &Object) -> Outcome<Rc<Object>> {
        self.0.follow_transient(object)
    }

    fn stream_data(&self, stream: &Stream) -> Outcome<Vec<u8>> {
        self.0.stream_data(stream)
    }

    fn stream_prefix(&self, stream: &Stream, len: usize) -> Outcome<Vec<u8>> {
        self.0.stream_prefix(stream, len)
    }
}

impl Resolver for Document<'_> {
    #[inline(never)]
    fn mark(&self, reason: IncompleteReason) {
        if self.is_marking() {
            let found = self.marks.get().unwrap_or_default();
            self.marks
                .set(Some(found.union(IncompleteReasons::of(reason))));
        }
    }

    fn resolve(&self, object: &Object) -> Outcome<Rc<Object>> {
        self.follow(object)
    }

    fn stream_data(&self, stream: &Stream) -> Outcome<Vec<u8>> {
        if !self.is_marking() {
            return self.decode_stream(stream, None, None);
        }
        let damaged = Cell::new(false);
        let decoded = self.decode_stream(stream, None, Some(&damaged));
        if decoded.is_err() || damaged.get() {
            self.mark(IncompleteReason::Content);
        }
        decoded
    }

    fn stream_prefix(&self, stream: &Stream, len: usize) -> Outcome<Vec<u8>> {
        self.decode_stream(stream, Some(len), None)
    }
}

impl Document<'_> {
    fn decode_stream(
        &self,
        stream: &Stream,
        prefix: Option<usize>,
        damaged: Option<&Cell<bool>>,
    ) -> Outcome<Vec<u8>> {
        let raw = if let Some(sparse) = &self.sparse
            && stream.decrypted.is_none()
        {
            sparse
                .source
                .bytes(stream.data.clone())
                .ok_or_else(|| Failure::invalid("sparse stream data out of range"))?
        } else {
            stream.encoded_bytes(self.bytes)?
        };
        let total_budget = self.limits.max_total_decoded_stream_bytes;
        let used = self.decoded_stream_bytes.get();
        let Some(remaining) = total_budget.checked_sub(used) else {
            return Err(Failure::limit("decoded stream bytes exceed document limit"));
        };
        let max = self.limits.max_decoded_stream_bytes.min(remaining);
        let decoded = if let Some(filter) = stream.dict.get(b"Filter") {
            let mut resolved = Dict::default();
            resolved
                .entries
                .push((b"Filter".to_vec(), self.resolve_deep(filter, 0)?));
            if let Some(parms) = stream
                .dict
                .get(b"DecodeParms")
                .or_else(|| stream.dict.get(b"DP"))
            {
                resolved
                    .entries
                    .push((b"DecodeParms".to_vec(), self.resolve_deep(parms, 0)?));
            }
            filters::decode_checked(&resolved, raw, max, prefix, damaged)?
        } else {
            filters::decode_checked(&stream.dict, raw, max, prefix, damaged)?
        };
        let next = used
            .checked_add(decoded.len())
            .filter(|&total| total <= total_budget)
            .ok_or_else(|| Failure::limit("decoded stream bytes exceed document limit"))?;
        self.decoded_stream_bytes.set(next);
        Ok(decoded)
    }
}

pub(crate) fn object_terminated(bytes: &[u8], end: usize) -> bool {
    end >= 6 && keyword_at(bytes, end.saturating_sub(6), b"endobj")
}

pub(crate) fn previous_section(trailer: &Dict) -> Option<usize> {
    trailer
        .get(b"Prev")
        .and_then(Object::as_number)
        .filter(|value| value.is_finite() && *value >= 0.0_f64)
        .map(f64_to_usize)
}

pub(crate) fn merge_section_trailer(trailer: &mut Option<Dict>, section: Dict) {
    if let Some(base) = trailer {
        for (key, value) in section.entries {
            if base.get(&key).is_none() {
                base.entries.push((key, value));
            }
        }
    } else {
        *trailer = Some(section);
    }
}

pub(crate) fn apply_entries(table: &mut Vec<Entry>, entries: Vec<(u32, Entry)>, bound: usize) {
    let dense_limit = table
        .len()
        .saturating_add(entries.len())
        .saturating_add(MAX_DENSE_GAP)
        .min(bound);
    for (number, entry) in entries {
        let index = widen(number);
        if index >= dense_limit {
            continue;
        }
        if table.len() <= index {
            table.resize(index.saturating_add(1), Entry::Unset);
        }
        if let Some(slot) = table.get_mut(index)
            && *slot == Entry::Unset
        {
            *slot = entry;
        }
    }
}

pub(crate) const fn object_bound(size: usize, limits: &Limits) -> usize {
    let bound = size.saturating_mul(8).saturating_add(4096);
    if limits.max_objects < bound {
        limits.max_objects
    } else {
        bound
    }
}

fn pdf_doc_char(byte: u8) -> char {
    match byte {
        0x18..=0x1f => PDF_DOC_LOW
            .get(usize::from(byte.saturating_sub(0x18)))
            .copied()
            .unwrap_or('\u{FFFD}'),
        0x7f | 0x9f => '\u{FFFD}',
        0x80..=0x9e => PDF_DOC_HIGH
            .get(usize::from(byte.saturating_sub(0x80)))
            .copied()
            .unwrap_or('\u{FFFD}'),
        0xa0 => '\u{20AC}',
        other => char::from(other),
    }
}

pub(crate) fn decode_pdf_name(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len());
    let mut index = 0_usize;
    while let Some(byte) = bytes.get(index).copied() {
        index = index.saturating_add(1);
        if byte == b'#' {
            let h0 = bytes.get(index).copied();
            let h1 = bytes.get(index.saturating_add(1)).copied();
            if let (Some(inner_h0), Some(inner_h1)) = (h0, h1)
                && inner_h0.is_ascii_hexdigit()
                && inner_h1.is_ascii_hexdigit()
            {
                let hex = [inner_h0, inner_h1];
                if let Ok(text) = str::from_utf8(&hex)
                    && let Ok(value) = u8::from_str_radix(text, 16)
                {
                    out.push(char::from(value));
                    index = index.saturating_add(2);
                    continue;
                }
            }
            out.push('#');
        } else {
            out.push(char::from(byte));
        }
    }
    out
}

fn uri_from_action(value: &Object) -> Option<String> {
    if let Some(bytes) = value.as_string() {
        return Some(decode_text_string(bytes));
    }
    value.as_name().map(decode_pdf_name)
}

#[must_use]
pub fn decode_text_string(bytes: &[u8]) -> String {
    if let Some(rest) = bytes.strip_prefix(&[0xfe, 0xff]) {
        let units = rest.chunks(2).map(|pair| match pair {
            [high, low] => (u16::from(*high) << 8_i32) | u16::from(*low),
            [high] => u16::from(*high) << 8_i32,
            _ => 0,
        });
        return char::decode_utf16(units)
            .map(|unit| unit.unwrap_or('\u{FFFD}'))
            .collect();
    }
    if let Some(rest) = bytes.strip_prefix(&[0xff, 0xfe]) {
        let units = rest.chunks(2).map(|pair| match pair {
            [low, high] => (u16::from(*high) << 8_i32) | u16::from(*low),
            [low] => u16::from(*low),
            _ => 0,
        });
        return char::decode_utf16(units)
            .map(|unit| unit.unwrap_or('\u{FFFD}'))
            .collect();
    }
    if let Some(rest) = bytes.strip_prefix(&[0xef, 0xbb, 0xbf]) {
        return String::from_utf8_lossy(rest).into_owned();
    }
    bytes.iter().map(|&byte| pdf_doc_char(byte)).collect()
}

fn collect_requested(
    indexes: &[u32],
    chosen: &mut HashMap<usize, Option<Page>>,
) -> Vec<(usize, Page)> {
    indexes
        .iter()
        .filter_map(|&requested| {
            let index = widen(requested);
            chosen.remove(&index).flatten().map(|page| (index, page))
        })
        .collect()
}

fn lenient<T>(result: Outcome<T>) -> Outcome<Option<T>> {
    match result {
        Ok(value) => Ok(Some(value)),
        Err(failure)
            if matches!(
                failure.code,
                FailureCode::LimitExceeded | FailureCode::EncryptedPdf
            ) =>
        {
            Err(failure)
        }
        Err(_) => Ok(None),
    }
}

fn name_is(dict: &Dict, key: &[u8], expected: &[u8]) -> bool {
    dict.get(key)
        .and_then(Object::as_name)
        .is_some_and(|name| name == expected)
}

pub(crate) fn find_startxref(bytes: &[u8]) -> Option<usize> {
    let tail_start = bytes.len().saturating_sub(STARTXREF_PROBE);
    let mut found = None;
    let mut from = tail_start;
    while let Some(at) = find_bytes(bytes, from, b"startxref") {
        found = Some(at);
        from = at.saturating_add(9);
    }
    let mut pos = skip_whitespace_at(bytes, found?.saturating_add(9));
    let value = read_unsigned(bytes, &mut pos)?;
    usize::try_from(value).ok()
}

pub(crate) fn header_shift(bytes: &[u8]) -> usize {
    let probe = bytes
        .get(..HEADER_PROBE.min(bytes.len()))
        .unwrap_or_default();
    find_bytes(probe, 0, b"%PDF-").unwrap_or(0)
}

fn header_before(data: &[u8], keyword_index: usize, floor: usize) -> Option<usize> {
    let back = |mut index: usize, accept: fn(u8) -> bool, limit: usize| -> Option<usize> {
        let end = index;
        while index > floor
            && data
                .get(index.saturating_sub(1))
                .is_some_and(|&byte| accept(byte))
        {
            index = index.saturating_sub(1);
            if end.saturating_sub(index) > limit {
                return None;
            }
        }
        (index < end).then_some(index)
    };
    let generation_end = back(keyword_index, is_whitespace, 4096)?;
    let generation_start = back(generation_end, |byte| byte.is_ascii_digit(), 10)?;
    let number_end = back(generation_start, is_whitespace, 4096)?;
    back(number_end, |byte| byte.is_ascii_digit(), 10)
}

fn merged_trailer(trailers: &[Dict]) -> Dict {
    let mut merged = Dict::default();
    for trailer in trailers {
        for (key, value) in &trailer.entries {
            if matches!(key.as_slice(), b"Root" | b"Encrypt" | b"Info" | b"ID") {
                merged.insert(key, value.clone());
            }
        }
    }
    merged
}

fn be_value(bytes: &[u8]) -> u64 {
    bytes
        .iter()
        .fold(0_u64, |value, &byte| (value << 8_i32) | u64::from(byte))
}

fn normalize_rotation(value: f64) -> i32 {
    if !value.is_finite() || value.fract() != 0.0_f64 {
        return 0;
    }
    let degrees = f64_to_i64(value).rem_euclid(360);
    if degrees.rem_euclid(90) != 0 {
        return 0;
    }
    i32::try_from(degrees).unwrap_or(0)
}

fn page_count(dict: &Dict, kids: usize, declared: usize) -> Option<usize> {
    let count = usize::try_from(dict.get(b"Count")?.as_integer()?).ok()?;
    (kids > 0 && count >= kids && count <= declared).then_some(count)
}

pub(crate) fn borrow_pages(pages: &[(usize, Page)]) -> Vec<(usize, &Page)> {
    pages.iter().map(|(index, page)| (*index, page)).collect()
}

pub(crate) fn select_pages(count: usize, page_indexes: Option<&[u32]>) -> Outcome<Vec<usize>> {
    let Some(indexes) = page_indexes else {
        return Ok((0..count).collect());
    };
    let mut seen = HashSet::new();
    let mut chosen = Vec::with_capacity(indexes.len());
    for &index in indexes {
        let position = usize::try_from(index)
            .ok()
            .filter(|position| *position < count)
            .ok_or_else(Failure::page_out_of_range)?;
        if seen.insert(position) {
            chosen.push(position);
        }
    }
    Ok(chosen)
}

pub fn decrypt_pdf(bytes: &[u8], password: &[u8], limits: &Limits) -> Outcome<Vec<u8>> {
    let document = Document::open_with_password(bytes, password, limits)?;
    rewrite(&document, &Changes::default(), Packing::Classic)
}

pub fn inspect(bytes: &[u8], options: &InspectOptions, limits: &Limits) -> Outcome<Inspection> {
    let document = Document::open(bytes, limits)?;
    inspect_opened(&document, options, HiddenText::Keep, limits)
}

pub fn inspect_opened(
    document: &Document<'_>,
    options: &InspectOptions,
    hidden_text: HiddenText,
    limits: &Limits,
) -> Outcome<Inspection> {
    let trace = trace::span(Span::PdfInspect);
    let pages = document.pages()?;
    trace.count(Counter::Pages, pages.len());
    let mut inspection = Inspection {
        pages: pages.iter().map(|page| page.info).collect(),
        ..Inspection::default()
    };
    if options.links {
        inspection.links = document.links(&pages)?;
    }
    if options.text || options.graphics == Graphics::Collect {
        let selected = select_pages(pages.len(), options.page_indexes.as_deref())?;
        let mut total_items = 0_usize;
        let mut total_bytes = 0_usize;
        let mut session = Session::showing(hidden_text);
        for position in selected {
            let Some(page) = pages.get(position) else {
                continue;
            };
            let capture = Capture {
                graphics: options.graphics,
                reposition: if options.runs {
                    Reposition::SplitGapped
                } else {
                    Reposition::Join
                },
                split_style: options.runs,
                structure: false,
                skip_rulings: false,
            };
            let mut content = extract_content(document, page, limits, capture, &mut session)?;
            let page_index = u32::try_from(position)
                .ok()
                .ok_or_else(Failure::page_out_of_range)?;
            if options.graphics == Graphics::Collect {
                inspection.graphics.push(PageGraphics {
                    page_index,
                    rulings: content
                        .rulings
                        .iter()
                        .map(|ruling| [ruling.x0, ruling.y0, ruling.x1, ruling.y1, ruling.width])
                        .collect(),
                    images: mem::take(&mut content.images),
                });
            }
            if !options.text {
                continue;
            }
            let items = content.items();
            if items.len() > limits.max_items_per_page {
                return Err(Failure::limit("page text items exceed limit"));
            }
            total_items = total_items.saturating_add(items.len());
            if total_items > limits.max_items {
                return Err(Failure::limit("text items exceed limit"));
            }
            total_bytes = items
                .iter()
                .fold(total_bytes, |sum, item| sum.saturating_add(item.text.len()));
            if total_bytes > limits.max_text_bytes {
                return Err(Failure::limit("text bytes exceed limit"));
            }
            inspection.text.push(PageText { items, page_index });
        }
    }
    Ok(inspection)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::lazy::{Lazy, Plan, Purpose, Tuning};
    use crate::test_pdf::assert_exact;
    use core::fmt::Write as _;
    use core::hint::black_box;
    use core::iter;
    use core::time::Duration;
    use std::time::Instant;

    const CATALOG: &str = "<< /Type /Catalog /Pages 2 0 R >>";
    const PAGES: &str = "<< /Type /Pages /Kids [3 0 R] /Count 1 >>";
    const PAGE: &str = "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] /Contents 4 0 R >>";

    struct Built {
        bytes: Vec<u8>,
        xref: usize,
    }

    struct ObjStmFile {
        bytes: Vec<u8>,
        content: usize,
        object_stream: usize,
        xref_stream: usize,
    }

    #[derive(Clone, Copy)]
    enum XrefLayout {
        Hybrid,
        Stream,
    }

    struct XorShift(u64);

    impl XorShift {
        fn below(&mut self, bound: usize) -> usize {
            let bound_u64 = u64::try_from(bound.max(1)).unwrap_or(1);
            usize::try_from(self.next().checked_rem(bound_u64).unwrap_or(0)).unwrap_or(0)
        }

        fn next(&mut self) -> u64 {
            let mut x = self.0;
            x ^= x << 13_i32;
            x ^= x >> 7_i32;
            x ^= x << 17_i32;
            self.0 = x;
            x
        }
    }

    fn stream_object(dict: &str, data: &str) -> String {
        format!(
            "<< /Length {} {} >>\nstream\n{}\nendstream",
            data.len(),
            dict,
            data
        )
    }

    fn basic_objects() -> Vec<(u32, String)> {
        vec![
            (1, CATALOG.to_owned()),
            (2, PAGES.to_owned()),
            (3, PAGE.to_owned()),
            (4, stream_object("", "BT /F1 12 Tf (Hi) Tj ET")),
        ]
    }

    fn build_classic(objects: &[(u32, String)], extra: &str, skew: usize) -> Built {
        let mut bytes = b"%PDF-1.7\n".to_vec();
        let mut offsets = Vec::new();
        for (number, body) in objects {
            offsets.push((*number, bytes.len()));
            bytes.extend_from_slice(format!("{number} 0 obj\n{body}\nendobj\n").as_bytes());
        }
        let xref = bytes.len();
        let max = objects.iter().map(|(number, _)| *number).max().unwrap_or(0);
        bytes.extend_from_slice(format!("xref\n0 {}\n", max.saturating_add(1)).as_bytes());
        for number in 0..=max {
            match offsets.iter().find(|(found, _)| *found == number) {
                Some((_, offset)) => {
                    bytes.extend_from_slice(
                        format!("{:010} 00000 n \n", offset.saturating_add(skew)).as_bytes(),
                    );
                }
                None => bytes.extend_from_slice(b"0000000000 65535 f \n"),
            }
        }
        bytes.extend_from_slice(
            format!(
                "trailer\n<< /Size {} /Root 1 0 R {extra} >>\nstartxref\n{xref}\n%%EOF\n",
                max.saturating_add(1)
            )
            .as_bytes(),
        );
        Built { bytes, xref }
    }

    fn basic_pdf() -> Vec<u8> {
        build_classic(&basic_objects(), "", 0).bytes
    }

    fn push_object(bytes: &mut Vec<u8>, offsets: &mut [usize], number: u32, body: &str) {
        offsets[usize::try_from(number).unwrap()] = bytes.len();
        bytes.extend_from_slice(format!("{number} 0 obj\n{body}\nendobj\n").as_bytes());
    }

    fn many_page_pdf(pages: u32) -> Vec<u8> {
        const FANOUT: u32 = 100;
        let groups = pages.div_ceil(FANOUT);
        let first_page = groups.saturating_add(4);
        let last = first_page.saturating_add(pages.saturating_sub(1));
        let group_refs = (0..groups)
            .map(|index| format!("{} 0 R", index.saturating_add(4)))
            .collect::<Vec<_>>()
            .join(" ");
        let mut bytes = b"%PDF-1.7\n".to_vec();
        let mut offsets = vec![0_usize; usize::try_from(last).unwrap().saturating_add(1)];
        push_object(
            &mut bytes,
            &mut offsets,
            1,
            "<< /Type /Catalog /Pages 2 0 R >>",
        );
        push_object(
            &mut bytes,
            &mut offsets,
            2,
            &format!("<< /Type /Pages /Kids [{group_refs}] /Count {pages} >>"),
        );
        push_object(
            &mut bytes,
            &mut offsets,
            3,
            "<< /Length 0 >>\nstream\n\nendstream",
        );
        for group in 0..groups {
            let first = group.saturating_mul(FANOUT);
            let count = pages.saturating_sub(first).min(FANOUT);
            let kids = (first..first.saturating_add(count))
                .map(|index| format!("{} 0 R", index.saturating_add(first_page)))
                .collect::<Vec<_>>()
                .join(" ");
            push_object(
                &mut bytes,
                &mut offsets,
                group.saturating_add(4),
                &format!("<< /Type /Pages /Parent 2 0 R /Kids [{kids}] /Count {count} >>"),
            );
        }
        for index in 0..pages {
            push_object(
                &mut bytes,
                &mut offsets,
                index.saturating_add(first_page),
                "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 10 10] /Contents 3 0 R >>",
            );
        }
        let xref = bytes.len();
        bytes.extend_from_slice(format!("xref\n0 {}\n", last.saturating_add(1)).as_bytes());
        bytes.extend_from_slice(b"0000000000 65535 f \n");
        for offset in offsets.iter().skip(1) {
            bytes.extend_from_slice(format!("{offset:010} 00000 n \n").as_bytes());
        }
        bytes.extend_from_slice(
            format!(
                "trailer\n<< /Size {} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n",
                last.saturating_add(1)
            )
            .as_bytes(),
        );
        bytes
    }

    fn inspect_all(bytes: &[u8]) -> Outcome<Inspection> {
        inspect(
            bytes,
            &InspectOptions {
                graphics: Graphics::Skip,
                runs: false,
                text: true,
                links: true,
                page_indexes: None,
            },
            &Limits::default(),
        )
    }

    fn open(bytes: &[u8]) -> Document<'_> {
        Document::open(bytes, &Limits::default()).unwrap()
    }

    fn replace(bytes: &[u8], from: &[u8], to: &[u8]) -> Vec<u8> {
        let at = find_bytes(bytes, 0, from).unwrap();
        let mut out = bytes[..at].to_vec();
        out.extend_from_slice(to);
        out.extend_from_slice(&bytes[at.saturating_add(from.len())..]);
        out
    }

    #[test]
    fn opens_documents_beyond_ten_thousand_pages() {
        let bytes = many_page_pdf(12_000);
        let document = open(&bytes);
        assert_eq!(document.pages().unwrap().len(), 12_000);
    }

    #[test]
    fn lazy_large_documents_read_selected_pages_selectively() {
        let bytes = many_page_pdf(12_000);
        let indexes = [11_999_u32];
        let mut lazy = Lazy::new(
            bytes.len(),
            Tuning {
                gap: 1024,
                probe: 4096,
                round_bytes: 64 * 1024,
            },
        );
        let mut requested = 0_usize;
        for _ in 0_i32..512_i32 {
            match lazy.plan(
                PageRequest::Indexes(Some(&indexes)),
                Purpose::Text,
                &Limits::default(),
            ) {
                Plan::Ready => {
                    let selected = lazy
                        .execute(&Limits::default(), |_, pages| Ok((pages.len(), pages[0].0)))
                        .unwrap()
                        .unwrap();
                    assert_eq!(selected, (1, 11_999));
                    assert!(requested.saturating_mul(2) < bytes.len());
                    return;
                }
                Plan::Failed(_) | Plan::Fallback | Plan::Full(_) => {
                    panic!("large document did not use a selective lazy plan")
                }
                Plan::Need(ranges) => {
                    for range in ranges {
                        requested = requested.saturating_add(range.len());
                        let offset = range.start;
                        assert!(lazy.feed(offset, &bytes[range]));
                    }
                }
            }
        }
        panic!("lazy planner did not finish");
    }

    #[test]
    fn opens_classic_xref() {
        let bytes = basic_pdf();
        let document = open(&bytes);
        assert!(!document.was_repaired());
        let pages = document.pages().unwrap();
        assert_eq!(pages.len(), 1);
        assert_exact(
            &pages[0].info.media_box,
            &[0.0_f64, 0.0_f64, 200.0_f64, 100.0_f64],
        );
        assert_exact(
            &pages[0].info.crop_box,
            &[0.0_f64, 0.0_f64, 200.0_f64, 100.0_f64],
        );
        assert_eq!(pages[0].info.rotate, 0_i32);
        assert_eq!(
            pages[0].obj_ref,
            Some(ObjRef {
                number: 3,
                generation: 0
            })
        );
        assert_eq!(
            document.content(&pages[0]).unwrap(),
            b"BT /F1 12 Tf (Hi) Tj ET"
        );
    }

    #[test]
    fn inspect_returns_pages_links_and_text_placeholder() {
        let bytes = basic_pdf();
        let result = inspect_all(&bytes).unwrap();
        assert_eq!(result.pages.len(), 1);
        assert_eq!(result.links, []);
        assert_eq!(result.text.len(), 1);
        assert_eq!(result.text[0].page_index, 0);
        let plain = inspect(&bytes, &InspectOptions::default(), &Limits::default()).unwrap();
        assert_eq!(plain.text, []);
    }

    #[test]
    fn inspect_runs_split_by_style_and_position_and_report_bold() {
        use crate::test_pdf::{bold, document, page, text};
        let content = [
            bold(28.0, 700.0, 9.0, "17/06/2026 15:39:26"),
            text(122.0, 700.0, 9.0, "MENSAGEM PREGOEIRO"),
            "BT /F1 9 Tf 1 0 0 1 28 680 Tm (Marca: ) Tj /F2 9 Tf (ACME) Tj ET\n".to_owned(),
            text(28.0, 660.0, 9.0, "AB"),
            text(40.006, 660.0, 9.0, "CD"),
            text(28.0, 640.0, 9.0, "EF"),
            text(39.004, 640.0, 9.0, "    "),
            text(49.0, 640.0, 9.0, "GH"),
        ]
        .concat();
        let bytes = document(&[page(content)], &[]);
        let run = |runs: bool| {
            let inspection = inspect(
                &bytes,
                &InspectOptions {
                    graphics: Graphics::Skip,
                    runs,
                    text: true,
                    links: false,
                    page_indexes: None,
                },
                &Limits::default(),
            )
            .unwrap();
            let page = inspection.text.into_iter().next().unwrap();
            let texts: Vec<String> = page
                .items
                .iter()
                .map(|item| item.text.trim().to_owned())
                .collect();
            let styles: Vec<u8> = page.items.iter().map(|item| item.style).collect();
            (texts, styles)
        };
        let (merged, _) = run(false);
        assert_eq!(merged.len(), 4);
        let (texts, styles) = run(true);
        assert_eq!(
            texts,
            [
                "17/06/2026 15:39:26",
                "MENSAGEM PREGOEIRO",
                "Marca:",
                "ACME",
                "ABCD",
                "EF",
                "GH"
            ]
        );
        assert_eq!(styles, [1, 0, 0, 1, 0, 0, 0]);
    }

    #[test]
    fn inspect_runs_keep_kerning_split_same_pen_words_and_bold_stroked_text() {
        use crate::test_pdf::{document, page};
        let content = [
            "BT /F1 9 Tf 1 0 0 1 28 700 Tm [(Ka) -400 (Kb)] TJ ET\n",
            "BT /F1 9 Tf 1 0 0 1 28 680 Tm (Rua ) Tj 1 0 0 1 47.008 680 Tm (Principal) Tj ET\n",
            "BT /F1 9 Tf 2 Tr 1 0 0 1 28 660 Tm (Forte) Tj ET\n",
        ]
        .concat();
        let bytes = document(&[page(content)], &[]);
        let inspection = inspect(
            &bytes,
            &InspectOptions {
                graphics: Graphics::Skip,
                runs: true,
                text: true,
                links: false,
                page_indexes: None,
            },
            &Limits::default(),
        )
        .unwrap();
        let page = inspection.text.into_iter().next().unwrap();
        let texts: Vec<&str> = page.items.iter().map(|item| item.text.as_str()).collect();
        assert_eq!(texts, ["Ka Kb", "Rua", "Principal", "Forte"]);
        let styles: Vec<u8> = page.items.iter().map(|item| item.style).collect();
        assert_eq!(styles, [0, 0, 0, 1]);
    }

    #[test]
    fn inspect_enforces_limits_and_page_indexes() {
        let bytes = basic_pdf();
        let tiny = Limits {
            max_pdf_bytes: 10,
            ..Limits::default()
        };
        let error = inspect(&bytes, &InspectOptions::default(), &tiny).unwrap_err();
        assert_eq!(error.code, FailureCode::LimitExceeded);
        let options = InspectOptions {
            graphics: Graphics::Skip,
            runs: false,
            text: true,
            links: false,
            page_indexes: Some(vec![5]),
        };
        let error_2 = inspect(&bytes, &options, &Limits::default()).unwrap_err();
        assert_eq!(error_2.code, FailureCode::PageOutOfRange);
        let options_2 = InspectOptions {
            graphics: Graphics::Skip,
            runs: false,
            text: true,
            links: false,
            page_indexes: Some(vec![0, 0]),
        };
        let result = inspect(&bytes, &options_2, &Limits::default()).unwrap();
        assert_eq!(result.text.len(), 1);
        let few_pages = Limits {
            max_pages: 0,
            ..Limits::default()
        };
        let error_3 = inspect(&bytes, &InspectOptions::default(), &few_pages).unwrap_err();
        assert_eq!(error_3.code, FailureCode::LimitExceeded);
    }

    fn be(value: u64, width: usize) -> Vec<u8> {
        value.to_be_bytes()[8_usize.saturating_sub(width)..].to_vec()
    }

    fn object_stream_pdf(layout: XrefLayout) -> ObjStmFile {
        let compressed = [(1_u32, CATALOG), (2, PAGES), (3, PAGE)];
        let mut header = String::new();
        let mut bodies = String::new();
        for (number, body) in compressed {
            write!(header, "{number} {} ", bodies.len()).unwrap();
            bodies.push_str(body);
            bodies.push('\n');
        }
        let data = format!("{header}{bodies}");
        let mut bytes = b"%PDF-1.5\n".to_vec();
        let content = bytes.len();
        bytes.extend_from_slice(
            format!("4 0 obj\n{}\nendobj\n", stream_object("", "BT (Hi) Tj ET")).as_bytes(),
        );
        let object_stream = bytes.len();
        bytes.extend_from_slice(
            format!(
                "5 0 obj\n{}\nendobj\n",
                stream_object(
                    &format!("/Type /ObjStm /N 3 /First {}", header.len()),
                    &data
                )
            )
            .as_bytes(),
        );
        let xref_stream = bytes.len();
        let mut rows: Vec<u8> = Vec::new();
        let row = |sink: &mut Vec<u8>, kind: u64, second: u64, third: u64| {
            sink.extend(be(kind, 1));
            sink.extend(be(second, 4));
            sink.extend(be(third, 1));
        };
        if matches!(layout, XrefLayout::Hybrid) {
            row(&mut rows, 2, 5, 0);
            row(&mut rows, 2, 5, 1);
            row(&mut rows, 2, 5, 2);
            let mut section = format!(
                "6 0 obj\n<< /Type /XRef /Size 7 /W [1 4 1] /Index [1 3] /Length {} >>\nstream\n",
                rows.len()
            )
            .into_bytes();
            section.extend_from_slice(&rows);
            section.extend_from_slice(b"\nendstream\nendobj\n");
            bytes.extend_from_slice(&section);
            let table = bytes.len();
            let mut text = String::from("xref\n0 7\n0000000000 65535 f \n");
            for _ in 0_i32..3_i32 {
                text.push_str("0000000000 00000 f \n");
            }
            writeln!(text, "{content:010} 00000 n ").unwrap();
            writeln!(text, "{object_stream:010} 00000 n ").unwrap();
            writeln!(text, "{xref_stream:010} 00000 n ").unwrap();
            write!(
                text,
                "trailer\n<< /Size 7 /Root 1 0 R /XRefStm {xref_stream} >>\nstartxref\n{table}\n%%EOF\n"
            )
            .unwrap();
            bytes.extend_from_slice(text.as_bytes());
            return ObjStmFile {
                bytes,
                content,
                object_stream,
                xref_stream,
            };
        }
        row(&mut rows, 0, 0, 0);
        row(&mut rows, 2, 5, 0);
        row(&mut rows, 2, 5, 1);
        row(&mut rows, 2, 5, 2);
        row(&mut rows, 1, u64::try_from(content).unwrap(), 0);
        row(&mut rows, 1, u64::try_from(object_stream).unwrap(), 0);
        row(&mut rows, 1, u64::try_from(xref_stream).unwrap(), 0);
        let mut section = format!(
            "6 0 obj\n<< /Type /XRef /Size 7 /W [1 4 1] /Root 1 0 R /Length {} >>\nstream\n",
            rows.len()
        )
        .into_bytes();
        section.extend_from_slice(&rows);
        section.extend_from_slice(b"\nendstream\nendobj\n");
        bytes.extend_from_slice(&section);
        bytes.extend_from_slice(format!("startxref\n{xref_stream}\n%%EOF\n").as_bytes());
        ObjStmFile {
            bytes,
            content,
            object_stream,
            xref_stream,
        }
    }

    #[test]
    fn opens_xref_stream_with_object_stream() {
        let file = object_stream_pdf(XrefLayout::Stream);
        let document = open(&file.bytes);
        assert!(!document.was_repaired());
        let pages = document.pages().unwrap();
        assert_eq!(pages.len(), 1);
        assert_exact(
            &pages[0].info.media_box,
            &[0.0_f64, 0.0_f64, 200.0_f64, 100.0_f64],
        );
        assert_eq!(document.content(&pages[0]).unwrap(), b"BT (Hi) Tj ET");
        assert!(file.xref_stream > file.object_stream && file.object_stream > file.content);
    }

    #[test]
    fn opens_hybrid_xref_stream() {
        let file = object_stream_pdf(XrefLayout::Hybrid);
        let document = open(&file.bytes);
        assert!(!document.was_repaired());
        let pages = document.pages().unwrap();
        assert_eq!(pages.len(), 1);
        assert_eq!(document.content(&pages[0]).unwrap(), b"BT (Hi) Tj ET");
    }

    #[test]
    fn repairs_xref_stream_without_startxref() {
        let file = object_stream_pdf(XrefLayout::Stream);
        let cut = find_bytes(&file.bytes, 0, b"startxref").unwrap();
        let bytes = file.bytes[..cut].to_vec();
        let document = open(&bytes);
        assert!(document.was_repaired());
        let pages = document.pages().unwrap();
        assert_eq!(pages.len(), 1);
        assert_eq!(document.content(&pages[0]).unwrap(), b"BT (Hi) Tj ET");
    }

    #[test]
    fn incremental_update_prev_overrides_object() {
        let base = build_classic(&basic_objects(), "", 0);
        let mut bytes = base.bytes.clone();
        let updated = bytes.len();
        bytes.extend_from_slice(
            b"3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 400] /Contents 4 0 R >>\nendobj\n",
        );
        let xref = bytes.len();
        bytes.extend_from_slice(
            format!(
                "xref\n3 1\n{:010} 00000 n \ntrailer\n<< /Size 5 /Root 1 0 R /Prev {} >>\nstartxref\n{xref}\n%%EOF\n",
                updated, base.xref
            )
            .as_bytes(),
        );
        let document = open(&bytes);
        assert!(!document.was_repaired());
        let pages = document.pages().unwrap();
        assert_exact(
            &pages[0].info.media_box,
            &[0.0_f64, 0.0_f64, 300.0_f64, 400.0_f64],
        );
        assert_eq!(
            document.content(&pages[0]).unwrap(),
            b"BT /F1 12 Tf (Hi) Tj ET"
        );
    }

    #[test]
    fn incremental_update_free_entry_hides_object() {
        let base = build_classic(&basic_objects(), "", 0);
        let mut bytes = base.bytes.clone();
        let xref = bytes.len();
        bytes.extend_from_slice(
            format!(
                "xref\n4 1\n0000000000 00001 f \ntrailer\n<< /Size 5 /Root 1 0 R /Prev {} >>\nstartxref\n{xref}\n%%EOF\n",
                base.xref
            )
            .as_bytes(),
        );
        let document = open(&bytes);
        let pages = document.pages().unwrap();
        assert_eq!(document.content(&pages[0]).unwrap(), []);
    }

    #[test]
    fn prev_cycle_terminates() {
        let base = build_classic(&basic_objects(), "", 0);
        let mut bytes = base.bytes;
        let xref = bytes.len();
        bytes.extend_from_slice(
            format!(
                "xref\n0 1\n0000000000 65535 f \ntrailer\n<< /Size 5 /Root 1 0 R /Prev {xref} >>\nstartxref\n{xref}\n%%EOF\n"
            )
            .as_bytes(),
        );
        let document = open(&bytes);
        assert_eq!(document.pages().unwrap().len(), 1);
    }

    #[test]
    fn broken_startxref_triggers_repair() {
        let bytes = replace(&basic_pdf(), b"startxref\n", b"startxref\n9999");
        let document = open(&bytes);
        assert!(document.was_repaired());
        assert_eq!(document.pages().unwrap().len(), 1);
        let missing = {
            let cut = find_bytes(&basic_pdf(), 0, b"startxref").unwrap();
            basic_pdf()[..cut].to_vec()
        };
        let document_2 = open(&missing);
        assert!(document_2.was_repaired());
        assert_eq!(document_2.pages().unwrap().len(), 1);
    }

    #[test]
    fn xref_stream_index_starting_at_object_zero_is_read_without_repair() {
        let file = object_stream_pdf(XrefLayout::Stream);
        let bytes = replace(&file.bytes, b"/W [1 4 1]", b"/W [1 4 1] /Index [0 7]");
        let document = open(&bytes);
        assert!(!document.was_repaired());
        let pages = document.pages().unwrap();
        assert_eq!(document.content(&pages[0]).unwrap(), b"BT (Hi) Tj ET");
    }

    #[test]
    fn repair_prefers_the_later_definition_of_an_object() {
        let objects = |late_page: &str| {
            let mut header = String::new();
            write!(header, "3 0 ").unwrap();
            let mut bytes = b"%PDF-1.5\n".to_vec();
            for (number, body) in [
                (1_u32, CATALOG),
                (2, PAGES),
                (3, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] >>"),
            ] {
                bytes.extend_from_slice(format!("{number} 0 obj\n{body}\nendobj\n").as_bytes());
            }
            bytes.extend_from_slice(
                format!(
                    "5 0 obj\n{}\nendobj\n",
                    stream_object(
                        &format!("/Type /ObjStm /N 1 /First {}", header.len()),
                        &format!("{header}{late_page}\n")
                    )
                )
                .as_bytes(),
            );
            bytes.extend_from_slice(b"trailer\n<< /Root 1 0 R /Size 6 >>\n%%EOF\n");
            bytes
        };
        let bytes = objects("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] >>");
        let document = open(&bytes);
        assert!(document.was_repaired());
        let pages = document.pages().unwrap();
        assert_eq!(pages.len(), 1);
        assert_exact(
            &pages[0].info.media_box,
            &[0.0_f64, 0.0_f64, 300.0_f64, 200.0_f64],
        );
    }

    #[test]
    fn wrong_offsets_trigger_repair() {
        let bytes = build_classic(&basic_objects(), "", 7).bytes;
        let document = open(&bytes);
        let pages = document.pages().unwrap();
        assert!(document.was_repaired());
        assert_eq!(pages.len(), 1);
        assert_eq!(
            document.content(&pages[0]).unwrap(),
            b"BT /F1 12 Tf (Hi) Tj ET"
        );
    }

    #[test]
    fn missing_trailer_scans_for_catalog() {
        let built = build_classic(&basic_objects(), "", 0);
        let bytes = built.bytes[..built.xref].to_vec();
        let document = open(&bytes);
        assert!(document.was_repaired());
        assert_eq!(document.pages().unwrap().len(), 1);
    }

    #[test]
    fn repair_last_object_wins() {
        let mut objects = basic_objects();
        objects.push((
            3,
            "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 50 60] >>".to_owned(),
        ));
        let built = build_classic(&objects, "", 0);
        let bytes = built.bytes[..built.xref].to_vec();
        let document = open(&bytes);
        let pages = document.pages().unwrap();
        assert_exact(
            &pages[0].info.media_box,
            &[0.0_f64, 0.0_f64, 50.0_f64, 60.0_f64],
        );
    }

    #[test]
    fn junk_before_header_uses_shifted_offsets() {
        let mut bytes = b"garbage garbage\n\n".to_vec();
        bytes.extend_from_slice(&basic_pdf());
        let document = open(&bytes);
        assert!(!document.was_repaired());
        assert_eq!(document.pages().unwrap().len(), 1);
    }

    #[test]
    fn junk_with_absolute_offsets_still_opens() {
        let junk = b"garbage garbage\n\n";
        let built = build_classic(&basic_objects(), "", junk.len());
        let startxref = built.xref;
        let mut bytes = junk.to_vec();
        bytes.extend_from_slice(&built.bytes);
        let bytes_next = replace(
            &bytes,
            format!("startxref\n{startxref}").as_bytes(),
            format!("startxref\n{}", startxref + junk.len()).as_bytes(),
        );
        let document = open(&bytes_next);
        assert_eq!(document.pages().unwrap().len(), 1);
    }

    #[test]
    fn indirect_length_is_resolved() {
        let mut objects = basic_objects();
        drop(objects.pop());
        objects.push((
            4,
            "<< /Length 5 0 R >>\nstream\nBT (A) Tj ET\nendstream".to_owned(),
        ));
        objects.push((5, "12".to_owned()));
        let bytes = build_classic(&objects, "", 0).bytes;
        let document = open(&bytes);
        let pages = document.pages().unwrap();
        assert!(!document.was_repaired());
        assert_eq!(document.content(&pages[0]).unwrap(), b"BT (A) Tj ET");
    }

    #[test]
    fn indirect_length_cycle_does_not_hang() {
        let mut objects = basic_objects();
        drop(objects.pop());
        objects.push((
            4,
            "<< /Length 5 0 R >>\nstream\nBT ET\nendstream".to_owned(),
        ));
        objects.push((5, "<< /Length 4 0 R >>\nstream\nxx\nendstream".to_owned()));
        let bytes = build_classic(&objects, "", 0).bytes;
        let document = open(&bytes);
        let pages = document.pages().unwrap();
        assert_eq!(document.content(&pages[0]).unwrap(), b"BT ET");
    }

    #[test]
    fn wrong_length_falls_back_to_endstream() {
        let mut objects = basic_objects();
        drop(objects.pop());
        objects.push((
            4,
            "<< /Length 3 >>\nstream\nBT (A) Tj ET\nendstream".to_owned(),
        ));
        let bytes = build_classic(&objects, "", 0).bytes;
        let document = open(&bytes);
        let pages = document.pages().unwrap();
        assert_eq!(document.content(&pages[0]).unwrap(), b"BT (A) Tj ET");
    }

    #[test]
    fn contents_array_is_joined_and_skips_broken_parts() {
        let objects = vec![
            (1, CATALOG.to_owned()),
            (2, PAGES.to_owned()),
            (
                3,
                "<< /Type /Page /Parent 2 0 R /Contents [4 0 R 9 0 R 5 0 R 7 0 R] >>".to_owned(),
            ),
            (4, stream_object("", "q")),
            (5, stream_object("", "Q")),
            (7, "42".to_owned()),
        ];
        let bytes = build_classic(&objects, "", 0).bytes;
        let document = open(&bytes);
        let pages = document.pages().unwrap();
        assert_eq!(document.content(&pages[0]).unwrap(), b"q\nQ");
        assert_exact(&pages[0].info.media_box, &DEFAULT_MEDIA_BOX);
    }

    #[test]
    fn contents_array_keeps_order_when_a_later_part_is_larger() {
        let big = "0 0 m 1 1 l S\n".repeat(20_000);
        let layouts = [
            ("[4 0 R 5 0 R 6 0 R]", format!("q\n{big}\nQ")),
            ("[5 0 R 4 0 R]", format!("{big}\nq")),
            ("[4 0 R 5 0 R]", format!("q\n{big}")),
        ];
        for (contents, expected) in layouts {
            let objects = vec![
                (1, CATALOG.to_owned()),
                (2, PAGES.to_owned()),
                (
                    3,
                    format!("<< /Type /Page /Parent 2 0 R /Contents {contents} >>"),
                ),
                (4, stream_object("", "q")),
                (5, stream_object("", &big)),
                (6, stream_object("", "Q")),
            ];
            let bytes = build_classic(&objects, "", 0).bytes;
            let document = open(&bytes);
            let pages = document.pages().unwrap();
            assert_eq!(
                document.content(&pages[0]).unwrap(),
                expected.as_bytes(),
                "{contents}"
            );
        }
    }

    #[test]
    fn content_limit_is_enforced() {
        let bytes = basic_pdf();
        let limits = Limits {
            max_decoded_stream_bytes: 4,
            ..Limits::default()
        };
        let document = Document::open(&bytes, &limits).unwrap();
        let pages = document.pages().unwrap();
        let error = document.content(&pages[0]).unwrap_err();
        assert_eq!(error.code, FailureCode::LimitExceeded);
    }

    #[test]
    fn nested_page_tree_with_inheritance_and_cycle() {
        let objects = vec![
            (1, CATALOG.to_owned()),
            (
                2,
                "<< /Type /Pages /Kids [3 0 R 5 0 R] /Count 3 /Rotate 90 /MediaBox [0 0 400 500] /Resources << /Font << /F1 9 0 R >> >> >>".to_owned(),
            ),
            (
                3,
                "<< /Type /Pages /Parent 2 0 R /Kids [4 0 R 2 0 R 3 0 R] /Rotate 180 >>".to_owned(),
            ),
            (4, "<< /Type /Page /Parent 3 0 R >>".to_owned()),
            (
                5,
                "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 10 20] /Resources << /XObject << >> >> >>".to_owned(),
            ),
        ];
        let bytes = build_classic(&objects, "", 0).bytes;
        let document = open(&bytes);
        let pages = document.pages().unwrap();
        assert_eq!(pages.len(), 2);
        assert_exact(
            &pages[0].info.media_box,
            &[0.0_f64, 0.0_f64, 400.0_f64, 500.0_f64],
        );
        assert_eq!(pages[0].info.rotate, 180_i32);
        assert!(pages[0].resources.as_dict().unwrap().get(b"Font").is_some());
        assert_exact(
            &pages[1].info.media_box,
            &[0.0_f64, 0.0_f64, 10.0_f64, 20.0_f64],
        );
        assert_eq!(pages[1].info.rotate, 90_i32);
        assert!(
            pages[1]
                .resources
                .as_dict()
                .unwrap()
                .get(b"XObject")
                .is_some()
        );
        assert!(pages[1].resources.as_dict().unwrap().get(b"Font").is_none());
    }

    #[test]
    fn page_tree_tolerates_garbage_kids() {
        let objects = vec![
            (1, CATALOG.to_owned()),
            (
                2,
                "<< /Type /Pages /Kids [3 0 R 77 0 R 5 null (x) 3 0 R] >>".to_owned(),
            ),
            (3, PAGE.to_owned()),
        ];
        let bytes = build_classic(&objects, "", 0).bytes;
        let document = open(&bytes);
        assert_eq!(document.pages().unwrap().len(), 1);
    }

    fn page_info_with(extra: &str) -> PageInfo {
        let objects = vec![
            (1, CATALOG.to_owned()),
            (2, PAGES.to_owned()),
            (3, format!("<< /Type /Page /Parent 2 0 R {extra} >>")),
        ];
        let bytes = build_classic(&objects, "", 0).bytes;
        let document = open(&bytes);
        document.pages().unwrap()[0].info
    }

    #[test]
    fn rotation_is_normalised() {
        assert_eq!(page_info_with("/Rotate 90").rotate, 90_i32);
        assert_eq!(page_info_with("/Rotate -90").rotate, 270_i32);
        assert_eq!(page_info_with("/Rotate 450").rotate, 90_i32);
        assert_eq!(page_info_with("/Rotate 360").rotate, 0_i32);
        assert_eq!(page_info_with("/Rotate 45").rotate, 0_i32);
        assert_eq!(page_info_with("/Rotate 90.0").rotate, 90_i32);
        assert_eq!(page_info_with("/Rotate 90.5").rotate, 0_i32);
        assert_eq!(page_info_with("/Rotate /Foo").rotate, 0_i32);
        assert_eq!(page_info_with("").rotate, 0_i32);
    }

    #[test]
    fn user_unit_defaults_to_one_and_reads_positive_finite_values() {
        assert_eq!(page_info_with("").user_unit.to_bits(), 1.0_f64.to_bits());
        assert_eq!(
            page_info_with("/UserUnit 2.5").user_unit.to_bits(),
            2.5_f64.to_bits()
        );
        assert_eq!(
            page_info_with("/UserUnit 10").user_unit.to_bits(),
            10.0_f64.to_bits()
        );
        assert_eq!(
            page_info_with("/UserUnit 0").user_unit.to_bits(),
            1.0_f64.to_bits()
        );
        assert_eq!(
            page_info_with("/UserUnit -3").user_unit.to_bits(),
            1.0_f64.to_bits()
        );
        assert_eq!(
            page_info_with("/UserUnit /Bad").user_unit.to_bits(),
            1.0_f64.to_bits()
        );
        let objects = vec![
            (1, CATALOG.to_owned()),
            (2, PAGES.to_owned()),
            (
                3,
                "<< /Type /Page /Parent 2 0 R /UserUnit 4 0 R >>".to_owned(),
            ),
            (4, "3.25".to_owned()),
        ];
        let bytes = build_classic(&objects, "", 0).bytes;
        let document = open(&bytes);
        assert_eq!(
            document.pages().unwrap()[0].info.user_unit.to_bits(),
            3.25_f64.to_bits()
        );
    }

    #[test]
    fn boxes_are_normalised() {
        let info = page_info_with("");
        assert_exact(&info.media_box, &DEFAULT_MEDIA_BOX);
        assert_exact(&info.crop_box, &DEFAULT_MEDIA_BOX);
        assert_exact(
            &page_info_with("/MediaBox [200 100 0 0]").media_box,
            &[0.0_f64, 0.0_f64, 200.0_f64, 100.0_f64],
        );
        assert_exact(
            &page_info_with("/MediaBox [0 0 0 0]").media_box,
            &DEFAULT_MEDIA_BOX,
        );
        assert_exact(
            &page_info_with("/MediaBox [1 2 3]").media_box,
            &DEFAULT_MEDIA_BOX,
        );
        assert_exact(
            &page_info_with("/MediaBox [a b c d]").media_box,
            &DEFAULT_MEDIA_BOX,
        );
        assert_exact(
            &page_info_with("/MediaBox [0.5 0.5 10.5 20.25]").media_box,
            &[0.5_f64, 0.5_f64, 10.5_f64, 20.25_f64],
        );
    }

    #[test]
    fn cropbox_is_intersected_with_mediabox() {
        let info = page_info_with("/MediaBox [0 0 200 100] /CropBox [50 -20 500 60]");
        assert_exact(&info.crop_box, &[50.0_f64, 0.0_f64, 200.0_f64, 60.0_f64]);
        let disjoint = page_info_with("/MediaBox [0 0 200 100] /CropBox [300 300 400 400]");
        assert_exact(
            &disjoint.crop_box,
            &[0.0_f64, 0.0_f64, 200.0_f64, 100.0_f64],
        );
        let invalid = page_info_with("/MediaBox [0 0 200 100] /CropBox [5 5 5 5]");
        assert_exact(&invalid.crop_box, &[0.0_f64, 0.0_f64, 200.0_f64, 100.0_f64]);
        let inner = page_info_with("/MediaBox [0 0 200 100] /CropBox [10 20 30 40]");
        assert_exact(&inner.crop_box, &[10.0_f64, 20.0_f64, 30.0_f64, 40.0_f64]);
    }

    #[test]
    fn indirect_box_values_are_resolved() {
        let objects = vec![
            (1, CATALOG.to_owned()),
            (2, PAGES.to_owned()),
            (
                3,
                "<< /Type /Page /Parent 2 0 R /MediaBox 5 0 R /Rotate 6 0 R >>".to_owned(),
            ),
            (5, "[0 0 7 0 R 8 0 R]".to_owned()),
            (6, "90".to_owned()),
            (7, "120".to_owned()),
            (8, "240".to_owned()),
        ];
        let bytes = build_classic(&objects, "", 0).bytes;
        let document = open(&bytes);
        let info = document.pages().unwrap()[0].info;
        assert_exact(&info.media_box, &[0.0_f64, 0.0_f64, 120.0_f64, 240.0_f64]);
        assert_eq!(info.rotate, 90_i32);
    }

    fn link_objects(page_extra: &str) -> Vec<(u32, String)> {
        vec![
            (1, CATALOG.to_owned()),
            (2, PAGES.to_owned()),
            (
                3,
                format!("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] {page_extra} >>"),
            ),
            (
                4,
                "<< /Type /Annot /Subtype /Link /Rect [100 50 10 20] /A << /S /URI /URI (https://example.com/a) >> >>".to_owned(),
            ),
            (
                5,
                "<< /Type /Annot /Subtype /Link /Rect [0 0 5 5] /A 6 0 R >>".to_owned(),
            ),
            (
                6,
                "<< /S /URI /URI <FEFF0068007400740070003A002F002F00E9> >>".to_owned(),
            ),
            (
                7,
                "<< /Subtype /Link /Rect [0 0 1 1] /Dest [3 0 R /Fit] >>".to_owned(),
            ),
            (
                8,
                "<< /Subtype /Text /Rect [0 0 1 1] /A << /S /URI /URI (x) >> >>".to_owned(),
            ),
            (
                9,
                "<< /Subtype /Link /Rect [0 0 1 1] /A << /S /GoTo /D (x) >> >>".to_owned(),
            ),
            (10, "[4 0 R 5 0 R 7 0 R 8 0 R 9 0 R 99 0 R null]".to_owned()),
        ]
    }

    #[test]
    fn extracts_uri_links() {
        let bytes = build_classic(
            &link_objects("/Annots [4 0 R 5 0 R 7 0 R 8 0 R 9 0 R 99 0 R]"),
            "",
            0,
        )
        .bytes;
        let result = inspect_all(&bytes).unwrap();
        assert_eq!(
            result.links.len(),
            if cfg!(feature = "tools") { 3 } else { 2 }
        );
        #[cfg(feature = "tools")]
        assert_eq!(result.links[2].uri, "#page=1");
        assert_eq!(
            result.links[0],
            LinkInfo {
                page_index: 0,
                rect: [10.0_f64, 20.0_f64, 100.0_f64, 50.0_f64],
                uri: "https://example.com/a".to_owned()
            }
        );
        assert_eq!(result.links[1].uri, "http://\u{e9}");
        assert_exact(&result.links[1].rect, &[0.0_f64, 0.0_f64, 5.0_f64, 5.0_f64]);
        let indirect = build_classic(&link_objects("/Annots 10 0 R"), "", 0).bytes;
        assert_eq!(inspect_all(&indirect).unwrap().links, result.links);
        let none = inspect(&indirect, &InspectOptions::default(), &Limits::default()).unwrap();
        assert_eq!(none.links, []);
    }

    #[test]
    fn encrypted_documents_are_rejected() {
        let bytes = build_classic(&basic_objects(), "/Encrypt 9 0 R", 0).bytes;
        let error = Document::open(&bytes, &Limits::default()).err().unwrap();
        assert_eq!(error.code, FailureCode::EncryptedPdf);
        let built = build_classic(&basic_objects(), "/Encrypt << /Filter /Standard >>", 0);
        let broken = built.bytes[..built.xref].to_vec();
        let mut with_trailer = broken;
        with_trailer
            .extend_from_slice(b"trailer\n<< /Root 1 0 R /Encrypt << /Filter /Standard >> >>\n");
        let error_4 = Document::open(&with_trailer, &Limits::default())
            .err()
            .unwrap();
        assert_eq!(error_4.code, FailureCode::EncryptedPdf);
    }

    #[test]
    fn garbage_is_rejected() {
        for input in [
            &b""[..],
            b"hello world",
            b"%PDF-1.4\n",
            b"%PDF-1.4\n1 0 obj << >> endobj",
        ] {
            let error = Document::open(input, &Limits::default()).err().unwrap();
            assert_eq!(error.code, FailureCode::InvalidPdf);
        }
    }

    #[test]
    fn document_without_pages_is_empty_not_error() {
        let objects = vec![
            (1, CATALOG.to_owned()),
            (2, "<< /Type /Pages /Kids [] /Count 0 >>".to_owned()),
        ];
        let bytes = build_classic(&objects, "", 0).bytes;
        let result = inspect_all(&bytes).unwrap();
        assert_eq!(result.pages, []);
    }

    #[test]
    fn resolver_follows_chains_and_missing_objects() {
        let objects = vec![
            (1, CATALOG.to_owned()),
            (2, PAGES.to_owned()),
            (3, PAGE.to_owned()),
            (5, "6 0 R".to_owned()),
            (6, "7 0 R".to_owned()),
            (7, "(done)".to_owned()),
            (8, "8 0 R".to_owned()),
        ];
        let bytes = build_classic(&objects, "", 0).bytes;
        let document = open(&bytes);
        let chained = document
            .resolve(&Object::Ref(ObjRef {
                number: 5,
                generation: 0,
            }))
            .unwrap();
        assert_eq!(*chained, Object::String(b"done".to_vec()));
        let missing = document
            .resolve(&Object::Ref(ObjRef {
                number: 50,
                generation: 0,
            }))
            .unwrap();
        assert_eq!(*missing, Object::Null);
        let looped = document
            .resolve(&Object::Ref(ObjRef {
                number: 8,
                generation: 0,
            }))
            .unwrap();
        assert_eq!(*looped, Object::Null);
        assert_eq!(
            *document.resolve(&Object::Integer(3)).unwrap(),
            Object::Integer(3)
        );
    }

    fn append_binary_stream_pdf(dict: &str, data: &[u8]) -> Vec<u8> {
        let objects = [
            (1_u32, CATALOG),
            (2_u32, PAGES),
            (3_u32, PAGE),
            (5_u32, "/FlateDecode"),
        ];
        let mut bytes = b"%PDF-1.7\n".to_vec();
        let mut offsets = Vec::new();
        for (number, body) in objects {
            offsets.push((number, bytes.len()));
            bytes.extend_from_slice(format!("{number} 0 obj\n{body}\nendobj\n").as_bytes());
        }
        let stream_obj = bytes.len();
        offsets.push((4, stream_obj));
        bytes.extend_from_slice(b"4 0 obj\n");
        bytes.extend_from_slice(
            format!(
                "<< /Length {} {} /Filter 5 0 R >>\nstream\n",
                data.len(),
                dict
            )
            .as_bytes(),
        );
        bytes.extend_from_slice(data);
        bytes.extend_from_slice(b"\nendstream\nendobj\n");
        let xref = bytes.len();
        bytes.extend_from_slice(b"xref\n0 6\n0000000000 65535 f \n");
        for number in 1..=5 {
            let offset = offsets
                .iter()
                .find(|(found, _)| *found == number)
                .map_or(0, |(_, offset)| *offset);
            bytes.extend_from_slice(format!("{offset:010} 00000 n \n").as_bytes());
        }
        bytes.extend_from_slice(
            format!("trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n").as_bytes(),
        );
        bytes
    }

    #[test]
    fn stream_data_resolves_indirect_filter_to_filters_module() {
        let flate_ab = [
            0x78_u8, 0x9c, 0x4b, 0x4c, 0x02, 0x00, 0x01, 0x26, 0x00, 0xc4,
        ];
        let bytes = append_binary_stream_pdf("", &flate_ab);
        let document = open(&bytes);
        let object = document
            .load(ObjRef {
                number: 4,
                generation: 0,
            })
            .unwrap();
        let Object::Stream(stream) = &*object else {
            panic!("not a stream");
        };
        assert_eq!(document.stream_data(stream).unwrap(), b"ab");
    }

    #[test]
    fn decodes_pdf_name_uri_escapes() {
        assert_eq!(
            decode_pdf_name(b"https:#2F#2Fsignature-kit.dev#2Fcorpus"),
            "https://signature-kit.dev/corpus"
        );
    }

    #[test]
    fn decodes_text_strings() {
        assert_eq!(decode_text_string(b"plain"), "plain");
        assert_eq!(
            decode_text_string(&[0xfe, 0xff, 0x00, 0x41, 0x00, 0xe9]),
            "A\u{e9}"
        );
        assert_eq!(decode_text_string(&[0xff, 0xfe, 0x41, 0x00]), "A");
        assert_eq!(
            decode_text_string(&[0xfe, 0xff, 0xd8, 0x3d, 0xde, 0x00]),
            "\u{1F600}"
        );
        assert_eq!(decode_text_string(&[0xfe, 0xff, 0xd8, 0x3d]), "\u{FFFD}");
        assert_eq!(
            decode_text_string(&[0xef, 0xbb, 0xbf, 0xc3, 0xa9]),
            "\u{e9}"
        );
        assert_eq!(
            decode_text_string(&[0x80, 0x81, 0x84, 0x92, 0xa0, 0xe9]),
            "\u{2022}\u{2020}\u{2014}\u{2122}\u{20ac}\u{e9}"
        );
        assert_eq!(
            decode_text_string(&[0x18, 0x1f, 0x93, 0x9e]),
            "\u{2d8}\u{2dc}\u{fb01}\u{17e}"
        );
        assert_eq!(decode_text_string(&[0x7f, 0x9f]), "\u{FFFD}\u{FFFD}");
    }

    fn plan_first(bytes: &[u8]) -> Option<Lazy> {
        let mut lazy = Lazy::new(
            bytes.len(),
            Tuning {
                gap: 16 * 1024,
                probe: 32 * 1024,
                round_bytes: 1024 * 1024,
            },
        );
        for _ in 0_i32..64_i32 {
            match lazy.plan(
                PageRequest::Indexes(Some(&[0])),
                Purpose::Text,
                &Limits::default(),
            ) {
                Plan::Ready => return Some(lazy),
                Plan::Failed(_) | Plan::Fallback | Plan::Full(_) => return None,
                Plan::Need(ranges) => {
                    for range in ranges {
                        let offset = range.start;
                        assert!(lazy.feed(offset, &bytes[range]));
                    }
                }
            }
        }
        panic!("lazy planner did not finish");
    }

    fn lazy_contents(lazy: &Lazy) -> Vec<u8> {
        lazy.execute(&Limits::default(), |document, pages| {
            assert_eq!(pages[0].0, 0);
            document.content(pages[0].1)
        })
        .unwrap()
        .unwrap()
    }

    #[test]
    fn lazy_planner_handles_classic_stream_and_hybrid_indexes() {
        let classic = basic_pdf();
        let expected = open(&classic);
        let expected_content = expected.content(&expected.pages().unwrap()[0]).unwrap();
        assert_eq!(
            lazy_contents(&plan_first(&classic).unwrap()),
            expected_content
        );
        for layout in [XrefLayout::Stream, XrefLayout::Hybrid] {
            let file = object_stream_pdf(layout);
            assert_eq!(
                lazy_contents(&plan_first(&file.bytes).unwrap()),
                b"BT (Hi) Tj ET"
            );
        }
    }

    #[test]
    fn lazy_planner_accepts_xref_offsets_at_the_preceding_newline() {
        let mut bytes = basic_pdf();
        let xref = find_startxref(&bytes).unwrap();
        let mut line = find_bytes(&bytes, xref, b"65535 f \n")
            .unwrap()
            .saturating_add(9);
        for _ in 0_i32..4_i32 {
            let last_digit = line.saturating_add(10);
            let offset = str::from_utf8(&bytes[line..last_digit])
                .unwrap()
                .parse::<usize>()
                .unwrap();
            let previous_byte = offset.saturating_sub(1);
            bytes[line..last_digit].copy_from_slice(format!("{previous_byte:010}").as_bytes());
            line = line.saturating_add(20);
        }
        assert_eq!(
            lazy_contents(&plan_first(&bytes).unwrap()),
            b"BT /F1 12 Tf (Hi) Tj ET"
        );
    }

    #[test]
    fn lazy_planner_uses_prev_and_falls_back_when_startxref_is_broken() {
        let base = build_classic(&basic_objects(), "", 0);
        let mut bytes = base.bytes;
        let updated = bytes.len();
        bytes.extend_from_slice(
            format!(
                "4 0 obj\n{}\nendobj\n",
                stream_object("", "BT (Updated) Tj ET")
            )
            .as_bytes(),
        );
        let xref = bytes.len();
        bytes.extend_from_slice(format!("xref\n4 1\n{updated:010} 00000 n \ntrailer\n<< /Size 5 /Prev {} >>\nstartxref\n{xref}\n%%EOF\n", base.xref).as_bytes());
        assert_eq!(
            lazy_contents(&plan_first(&bytes).unwrap()),
            b"BT (Updated) Tj ET"
        );
        assert!(plan_first(include_bytes!("../tests/fixtures/pdf/broken-xref.pdf")).is_none());
    }

    #[test]
    fn lazy_planner_unlocks_rc4_and_aes() {
        let vectors = [
            (
                "d2a1b8340024ec0293a0f34da5092a93e2d573c1c005fc711b12c829745f092bdc101c0f37003b61e6fc65066568464ac60da87c26dc6ae398d214ad4f094a9c3018fa3ca26a43526b556b6742d28d8ba9d42e960ac929ac78df07ef103b46e3f7d82913cce35279c657d10d",
                "<< /Filter /Standard /Length 40 /O <a0b130ed69fe55902dc33d8c602379c856fe7ed15e9d8e0bacd7367a5f67b6dc> /P -4 /R 2 /U <e0dcfef423e881eb379f48274cf2f6c4deb74ca157e4a2ed17813dfddf601617> /V 1 >>",
            ),
            (
                "0e1c2a38465462707e8c9aa8b6c4d2e0db4f7853f5e2f47456927395c5850459dc16dbf12c0700e5b5e30c8b22231a2914ff78041ed4395d7d81ae37daceea24e89aa7c7956d75bbb01217441266f7fdf150d7f98b37565da339833385cfca10134778a8af002791c98f3e4d2e6c6bc842bee258d6c96a605c69759782d0860e",
                "<< /CF << /StdCF << /AuthEvent /DocOpen /CFM /AESV2 /Length 16 >> >> /Filter /Standard /Length 128 /O <5a0c0b55deda723d6a1a77ca020e0bf91273d02733c4748c700d9eb9a6d68a09> /OE <> /P -4 /R 4 /StmF /StdCF /StrF /StdCF /U <7556a3ea1d7266be2635f8b0c1eb48ab0021446990b9e4114071a4d9104984c1> /UE <> /V 4 >>",
            ),
        ];
        let trailer = "/Encrypt 7 0 R /ID [<31415926535897932384626433832795><31415926535897932384626433832795>]";
        for (hex, dictionary) in vectors {
            let ciphertext: Vec<_> = hex
                .as_bytes()
                .as_chunks::<2>()
                .0
                .iter()
                .map(|pair| u8::from_str_radix(str::from_utf8(pair).unwrap(), 16).unwrap())
                .collect();
            let mut objects = basic_objects();
            let stream = objects.iter_mut().find(|(number, _)| *number == 4).unwrap();
            stream.0 = 5;
            stream.1 = stream_object("/Filter /FlateDecode", &" ".repeat(ciphertext.len()));
            let leaf = objects.iter_mut().find(|(number, _)| *number == 3).unwrap();
            leaf.1 = leaf.1.replace("/Contents 4 0 R", "/Contents 5 0 R");
            objects.push((7, dictionary.to_owned()));
            let mut bytes = build_classic(&objects, trailer, 0).bytes;
            let start = find_bytes(&bytes, 0, b"stream\n")
                .unwrap()
                .saturating_add(7);
            let end = start.saturating_add(ciphertext.len());
            bytes[start..end].copy_from_slice(&ciphertext);
            let lazy = plan_first(&bytes).unwrap();
            let expected = open(&bytes);
            assert!(expected.is_encrypted());
            let content = lazy_contents(&lazy);
            assert_eq!(
                content,
                expected.content(&expected.pages().unwrap()[0]).unwrap()
            );
            assert!(find_bytes(&content, 0, b"(Item)").is_some());
        }
    }

    fn mutate(seed: &[u8], rng: &mut XorShift) -> Vec<u8> {
        let mut bytes = seed.to_vec();
        for _ in 0..=rng.below(8) {
            if bytes.is_empty() {
                break;
            }
            match rng.below(6) {
                0 => {
                    let at = rng.below(bytes.len());
                    bytes[at] = u8::try_from(rng.next() & 0xFF).unwrap();
                }
                1 => {
                    let at = rng.below(bytes.len());
                    let end = (at.saturating_add(rng.below(32))).min(bytes.len());
                    drop(bytes.drain(at..end));
                }
                2 => {
                    let at = rng.below(bytes.len());
                    let count = rng.below(16);
                    let extra: Vec<u8> =
                        iter::repeat_with(|| u8::try_from(rng.next() & 0xFF).unwrap())
                            .take(count)
                            .collect();
                    drop(bytes.splice(at..at, extra));
                }
                3 => {
                    let keep = rng.below(bytes.len());
                    bytes.truncate(keep);
                }
                4 => {
                    let at = rng.below(bytes.len());
                    let end = (at.saturating_add(rng.below(64))).min(bytes.len());
                    let chunk = bytes[at..end].to_vec();
                    let to = rng.below(bytes.len());
                    drop(bytes.splice(to..to, chunk));
                }
                _ => {
                    let at = rng.below(bytes.len());
                    bytes[at] = b"0123456789 <>[]()/%\n"[rng.below(20)];
                }
            }
        }
        bytes
    }

    #[test]
    fn mutated_inputs_never_panic_and_stay_bounded() {
        let seeds = [
            basic_pdf(),
            object_stream_pdf(XrefLayout::Stream).bytes,
            object_stream_pdf(XrefLayout::Hybrid).bytes,
            build_classic(&link_objects("/Annots [4 0 R 5 0 R]"), "", 0).bytes,
        ];
        let limits = Limits {
            max_pdf_bytes: 1 << 20,
            max_decoded_stream_bytes: 1 << 20,
            max_objects: 100_000,
            max_pages: 1_000,
            ..Limits::default()
        };
        let options = InspectOptions {
            graphics: Graphics::Skip,
            runs: false,
            text: true,
            links: true,
            page_indexes: None,
        };
        let mut rng = XorShift(0x9e37_79b9_7f4a_7c15);
        let started = Instant::now();
        for iteration in 0_usize..4000 {
            let seed = &seeds[iteration.rem_euclid(seeds.len())];
            let mutated = mutate(seed, &mut rng);
            let one = Instant::now();
            drop(black_box(inspect(&mutated, &options, &limits)));
            assert!(
                one.elapsed().as_secs() < 5,
                "slow input at iteration {iteration}"
            );
        }
        assert!(started.elapsed().as_secs() < 120);
    }

    #[test]
    fn pathological_inputs_stay_linear() {
        let mut many_objects = b"%PDF-1.4\n".to_vec();
        for number in 1_i32..20_000_i32 {
            many_objects.extend_from_slice(format!("{number} 0 obj [ ").as_bytes());
        }
        let started = Instant::now();
        drop(black_box(inspect_all(&many_objects)));
        assert!(started.elapsed().as_secs() < 10);

        let mut nested = b"%PDF-1.4\n1 0 obj ".to_vec();
        nested.extend(iter::repeat_n(b'[', 200_000));
        let started_2 = Instant::now();
        drop(black_box(inspect_all(&nested)));
        assert!(started_2.elapsed().as_secs() < 10);

        let mut huge_xref = b"%PDF-1.4\nxref\n0 99999999999\n".to_vec();
        huge_xref.extend_from_slice(b"trailer\n<< >>\nstartxref\n9\n");
        drop(black_box(inspect_all(&huge_xref)));
    }

    #[test]
    fn selected_pages_skip_unrequested_resources_and_keep_order() {
        let bytes = build_classic(
            &[
                (1, CATALOG.to_owned()),
                (
                    2,
                    "<< /Type /Pages /Kids [3 0 R 4 0 R 5 0 R] /Count 3 /MediaBox [0 0 100 100] >>"
                        .to_owned(),
                ),
                (
                    3,
                    "<< /Type /Page /Parent 2 0 R /Resources 6 0 R >>".to_owned(),
                ),
                (
                    4,
                    "<< /Type /Page /Parent 2 0 R /Resources 7 0 R >>".to_owned(),
                ),
                (
                    5,
                    "<< /Type /Page /Parent 2 0 R /Resources 8 0 R >>".to_owned(),
                ),
                (6, "<< /ProcSet [/PDF] >>".to_owned()),
                (7, "<< /ProcSet [/Text] >>".to_owned()),
                (8, "<< /ProcSet [/ImageB] >>".to_owned()),
            ],
            "",
            0,
        )
        .bytes;
        let document = Document::open(&bytes, &Limits::default()).unwrap();
        let pages = document.selected_pages(Some(&[2, 0, 2])).unwrap();
        let numbers: Vec<_> = pages
            .iter()
            .filter_map(|page| page.obj_ref.map(|reference| reference.number))
            .collect();
        assert_eq!(numbers, [5, 3]);
        let cache = document.cache().objects.borrow();
        assert!(cache[6].is_some());
        assert!(cache[7].is_none());
        assert!(cache[8].is_some());
        drop(cache);
        let invalid = document.selected_pages(Some(&[3])).unwrap_err();
        assert_eq!(invalid.code, FailureCode::PageOutOfRange);
    }

    #[test]
    fn two_thousand_pages_open_within_budget() {
        let pages = 2000_u32;
        let mut objects = vec![(1_u32, CATALOG.to_owned())];
        let kids = (0..pages).fold(String::new(), |mut kids, index| {
            write!(kids, "{} 0 R ", 10 + index * 3).unwrap();
            kids
        });
        objects.push((
            2,
            format!("<< /Type /Pages /Kids [{kids}] /Count {pages} /MediaBox [0 0 612 792] >>"),
        ));
        for index in 0..pages {
            let page = 10 + index * 3;
            objects.push((
                page,
                format!(
                    "<< /Type /Page /Parent 2 0 R /Annots [{} 0 R] /Contents {} 0 R >>",
                    page + 1,
                    page + 2
                ),
            ));
            objects.push((
                page + 1,
                "<< /Subtype /Link /Rect [10 10 100 30] /A << /S /URI /URI (https://example.com/x) >> >>".to_owned(),
            ));
            objects.push((page + 2, stream_object("", "BT /F1 12 Tf (Hello) Tj ET")));
        }
        let bytes = build_classic(&objects, "", 0).bytes;
        let started = Instant::now();
        let document = Document::open(&bytes, &Limits::default()).unwrap();
        let opened = started.elapsed();
        let listed = Instant::now();
        let list = document.pages().unwrap();
        let pages_time = listed.elapsed();
        let linked = Instant::now();
        let links = document.links(&list).unwrap();
        let links_time = linked.elapsed();
        let budget = Duration::from_secs(5);
        assert!(opened < budget, "open took {opened:?}");
        assert!(pages_time < budget, "pages took {pages_time:?}");
        assert!(links_time < budget, "links took {links_time:?}");
        assert_eq!(list.len(), widen(pages));
        assert_eq!(links.len(), widen(pages));
        let repaired = replace(&bytes, b"startxref\n", b"startxref\n9");
        let started_3 = Instant::now();
        let document_3 = Document::open(&repaired, &Limits::default()).unwrap();
        let count = document_3.pages().unwrap().len();
        assert!(
            started_3.elapsed() < budget,
            "repair took {:?}",
            started_3.elapsed()
        );
        assert_eq!(count, widen(pages));
    }

    #[test]
    fn rejects_crafted_object_stream_header_and_huge_n() {
        let base = object_stream_pdf(XrefLayout::Stream).bytes;

        let huge_n = replace(&base, b"/N 3 ", b"/N 10000000 ");
        let huge_n_err = Document::open(&huge_n, &Limits::default()).unwrap_err();
        assert_eq!(huge_n_err.code, FailureCode::LimitExceeded);

        let build_bad_objstm = |count: usize, first: usize, header: &str, body: &str| {
            let data = format!("{header}{body}");
            let mut bytes = b"%PDF-1.5\n".to_vec();
            let objstm_offset = bytes.len();
            bytes.extend_from_slice(
                format!(
                    "5 0 obj\n{}\nendobj\n",
                    stream_object(&format!("/Type /ObjStm /N {count} /First {first}"), &data)
                )
                .as_bytes(),
            );
            let xref_offset = bytes.len();
            let mut rows = Vec::new();
            let row = |sink: &mut Vec<u8>, kind: u64, second: u64, third: u64| {
                sink.extend(be(kind, 1));
                sink.extend(be(second, 4));
                sink.extend(be(third, 1));
            };
            row(&mut rows, 0, 0, 0);
            row(&mut rows, 2, 5, 0);
            row(&mut rows, 2, 5, 1);
            row(&mut rows, 1, u64::try_from(objstm_offset).unwrap(), 0);
            row(&mut rows, 1, u64::try_from(xref_offset).unwrap(), 0);
            let mut section = format!(
                "6 0 obj\n<< /Type /XRef /Size 7 /W [1 4 1] /Index [0 3 5 2] /Root 1 0 R /Length {} >>\nstream\n",
                rows.len()
            )
            .into_bytes();
            section.extend_from_slice(&rows);
            section.extend_from_slice(b"\nendstream\nendobj\n");
            bytes.extend_from_slice(&section);
            bytes.extend_from_slice(format!("startxref\n{xref_offset}\n%%EOF\n").as_bytes());
            bytes
        };

        let first_oob = build_bad_objstm(1, 99_999, "1 0 ", &format!("{CATALOG}\n"));
        let first_oob_err = Document::open(&first_oob, &Limits::default()).unwrap_err();
        assert_eq!(first_oob_err.code, FailureCode::InvalidPdf);

        let non_monotonic = build_bad_objstm(2, 9, "1 10 2 0 ", &format!("{CATALOG}\n{PAGES}\n"));
        let non_monotonic_err = Document::open(&non_monotonic, &Limits::default()).unwrap_err();
        assert_eq!(non_monotonic_err.code, FailureCode::InvalidPdf);

        let trailing_junk = build_bad_objstm(1, 9, "1 0 junk ", &format!("{CATALOG}\n"));
        let trailing_junk_err = Document::open(&trailing_junk, &Limits::default()).unwrap_err();
        assert_eq!(trailing_junk_err.code, FailureCode::InvalidPdf);

        let truncated = build_bad_objstm(2, 6, "1 0   ", &format!("{CATALOG}\n"));
        let truncated_err = Document::open(&truncated, &Limits::default()).unwrap_err();
        assert_eq!(truncated_err.code, FailureCode::InvalidPdf);
    }

    #[test]
    fn bounds_memory_for_sparse_high_object_numbers() {
        let mut bytes = b"%PDF-1.7\n".to_vec();
        let catalog_offset = bytes.len();
        bytes.extend_from_slice(format!("1 0 obj\n{CATALOG}\nendobj\n").as_bytes());
        let pages_offset = bytes.len();
        bytes.extend_from_slice(format!("2 0 obj\n{PAGES}\nendobj\n").as_bytes());
        let page_offset = bytes.len();
        bytes.extend_from_slice(format!("3 0 obj\n{PAGE}\nendobj\n").as_bytes());
        let sparse_offset = bytes.len();
        bytes.extend_from_slice(b"7999999 0 obj\n<< /Length 0 >>\nendobj\n");
        let xref = bytes.len();
        bytes.extend_from_slice(
            format!(
                "xref\n0 4\n0000000000 65535 f \n{catalog_offset:010} 00000 n \n{pages_offset:010} 00000 n \n{page_offset:010} 00000 n \n7999999 1\n{sparse_offset:010} 00000 n \ntrailer\n<< /Size 8000000 /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n"
            )
            .as_bytes(),
        );
        let error = Document::open(&bytes, &Limits::default()).unwrap_err();
        assert_eq!(error.code, FailureCode::LimitExceeded);

        let mut sparse_within_bound = b"%PDF-1.7\n".to_vec();
        sparse_within_bound.extend(iter::repeat_n(b'%', 16 * 1024));
        sparse_within_bound.push(b'\n');
        let catalog_pos = sparse_within_bound.len();
        sparse_within_bound.extend_from_slice(format!("1 0 obj\n{CATALOG}\nendobj\n").as_bytes());
        let tree_pos = sparse_within_bound.len();
        sparse_within_bound.extend_from_slice(format!("2 0 obj\n{PAGES}\nendobj\n").as_bytes());
        let leaf_pos = sparse_within_bound.len();
        sparse_within_bound.extend_from_slice(
            b"3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] /Contents 100000 0 R >>\nendobj\n",
        );
        let stream_pos = sparse_within_bound.len();
        sparse_within_bound.extend_from_slice(
            format!(
                "100000 0 obj\n{}\nendobj\n",
                stream_object("", "BT /F1 12 Tf (Sparse) Tj ET")
            )
            .as_bytes(),
        );
        let hi_xref = sparse_within_bound.len();
        sparse_within_bound.extend_from_slice(
            format!(
                "xref\n0 4\n0000000000 65535 f \n{catalog_pos:010} 00000 n \n{tree_pos:010} 00000 n \n{leaf_pos:010} 00000 n \n100000 1\n{stream_pos:010} 00000 n \ntrailer\n<< /Size 100001 /Root 1 0 R >>\nstartxref\n{hi_xref}\n%%EOF\n"
            )
            .as_bytes(),
        );
        let document = Document::open(&sparse_within_bound, &Limits::default()).unwrap();
        assert!(document.table.borrow().dense_len() < 16);
        assert!(document.cache.objects.borrow().len() < 16);
        let pages = document.pages().unwrap();
        assert_eq!(
            document.content(&pages[0]).unwrap(),
            b"BT /F1 12 Tf (Sparse) Tj ET"
        );

        let mut lazy_table = Vec::new();
        apply_entries(
            &mut lazy_table,
            vec![(7_999_999, Entry::Offset(10))],
            8_000_000,
        );
        assert_eq!(lazy_table.len(), 0);
    }

    #[test]
    fn enforces_cumulative_decoded_stream_budget() {
        let chunk = "BT /F1 12 Tf (0123456789012345678901234567890123456789) Tj ET";
        let objects = vec![
            (1, CATALOG.to_owned()),
            (
                2,
                "<< /Type /Pages /Kids [3 0 R 4 0 R 5 0 R] /Count 3 >>".to_owned(),
            ),
            (
                3,
                "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] /Contents 6 0 R >>"
                    .to_owned(),
            ),
            (
                4,
                "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] /Contents 7 0 R >>"
                    .to_owned(),
            ),
            (
                5,
                "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] /Contents 8 0 R >>"
                    .to_owned(),
            ),
            (6, stream_object("", chunk)),
            (7, stream_object("", chunk)),
            (8, stream_object("", chunk)),
        ];
        let bytes = build_classic(&objects, "", 0).bytes;
        let limits = Limits {
            max_decoded_stream_bytes: 100,
            max_total_decoded_stream_bytes: 150,
            ..Limits::default()
        };
        let document = Document::open(&bytes, &limits).unwrap();
        let pages = document.pages().unwrap();
        assert_eq!(document.content(&pages[0]).unwrap(), chunk.as_bytes());
        assert_eq!(document.content(&pages[1]).unwrap(), chunk.as_bytes());
        let error = document.content(&pages[2]).unwrap_err();
        assert_eq!(error.code, FailureCode::LimitExceeded);
    }
}
