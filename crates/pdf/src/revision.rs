#[path = "revision_changes.rs"]
pub mod changes;
#[path = "revision_cover.rs"]
mod cover;

use alloc::rc::Rc;
use core::cell::{OnceCell, RefCell};
use core::mem;
use std::collections::HashMap;

use crate::deflate::adler32;
use crate::document::{Document, header_shift};
use crate::edit::final_eof_end;
use crate::edit::signing::has_signature_value;
use crate::failure::{Failure, FailureCode, Outcome};
use crate::filters::{self, paeth_filter};
use crate::inflate::inflate;
use crate::inspection::Limits;
use crate::num::{f64_to_i64, sort_total, u64_to_f64, widen};
use crate::object::{Dict, ObjRef, Object};
use crate::syntax::hex_value;

const LINEARIZATION_WINDOW: usize = 4096;
const MAX_REVISIONS: usize = 128;
const MAX_SIGNATURE_DICTIONARIES: usize = 1024;
const MAX_INDIRECT_VALUES: usize = 200 * 1000;
const MAX_REVISION_WORK: usize = 200 * 1000;
const MAX_CROSS_REFERENCE_SOURCES: usize = MAX_REVISIONS * 2;
const MAX_TOTAL_ENTRIES: usize = 500 * 1000;
const MAX_XREF_STREAM_BYTES: usize = 16 * 1024 * 1024;
const MAX_XREF_ENTRIES: u64 = 1000 * 1000;
const MAX_OBJECT_STREAM_BYTES: usize = 16 * 1024 * 1024;
const MAX_OBJECT_STREAM_OBJECTS: u64 = 100 * 1000;
const MAX_OBJECT_STREAM_RESOLUTIONS: usize = 10 * 1000;
const MAX_DECOMPRESSED_BYTES: usize = 64 * 1024 * 1024;
const MAX_FIELD_DEPTH: usize = 64;
const MAX_FIELD_NODES: usize = 10 * 1000;
const MAX_NESTING: usize = 512;
const MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;
const PLACEHOLDER_NAME: &[u8] = b"**********";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[expect(
    clippy::exhaustive_enums,
    reason = "the internal ABI shares these variants with the WASM crate"
)]
pub enum Analysis {
    Dictionaries,
    Scan,
    Verification,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[expect(
    clippy::exhaustive_enums,
    reason = "the internal ABI shares these variants with the WASM crate"
)]
pub enum Reason {
    CrossReferenceStream,
    DictionaryParse,
    IndirectLengths,
    InvalidByteRange,
    LengthBudget,
    ObjectStream,
    RevisionLengths,
    RevisionStructure,
    StreamEnd,
    TraversalBudget,
}

impl From<Reason> for u32 {
    #[inline]
    fn from(reason: Reason) -> Self {
        match reason {
            Reason::StreamEnd => 1,
            Reason::RevisionLengths => 2,
            Reason::IndirectLengths => 3,
            Reason::LengthBudget => 4,
            Reason::DictionaryParse => 5,
            Reason::RevisionStructure => 6,
            Reason::CrossReferenceStream => 7,
            Reason::ObjectStream => 8,
            Reason::TraversalBudget => 9,
            Reason::InvalidByteRange => 10,
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
#[expect(
    clippy::struct_excessive_bools,
    reason = "each flag is an independent scanner outcome reported over the ABI"
)]
pub struct ScanFlags {
    pub limit: bool,
    pub parse_failed: bool,
    pub stream_failed: bool,
    pub stream_uncertain: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct FieldSpan {
    pub key_start: usize,
    pub value_end: usize,
    pub value_start: usize,
}

#[derive(Clone, Debug, PartialEq)]
pub struct SignatureDictionary {
    pub byte_range: Option<FieldSpan>,
    pub byte_range_values: Option<[f64; 4]>,
    pub contents: Option<FieldSpan>,
    pub generation: u64,
    pub number: u64,
    pub object_start: usize,
    pub sub_filter: Option<String>,
    pub timestamp: bool,
    pub unsigned_placeholder: bool,
    pub usage_rights: bool,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Report {
    pub dictionaries: Vec<SignatureDictionary>,
    pub failure: Option<Reason>,
    pub flags: ScanFlags,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
struct Key {
    generation: u64,
    number: u64,
}

#[derive(Clone, Debug, PartialEq)]
enum Value {
    Array(Vec<Self>),
    Bool,
    Dict(Vec<Field>),
    Name(Vec<u8>),
    Null,
    Number(f64),
    Ref(Key),
    Text,
}

#[derive(Clone, Debug, PartialEq)]
struct Field {
    key: Vec<u8>,
    key_start: usize,
    value: Value,
    value_end: usize,
    value_start: usize,
}

impl Value {
    fn anchor(&self) -> Option<usize> {
        self.as_dict()?.first().map(|field| field.key_start)
    }

    fn as_array(&self) -> Option<&[Self]> {
        match self {
            Self::Array(items) => Some(items),
            Self::Bool
            | Self::Dict(_)
            | Self::Name(_)
            | Self::Null
            | Self::Number(_)
            | Self::Ref(_)
            | Self::Text => None,
        }
    }

    fn as_dict(&self) -> Option<&[Field]> {
        match self {
            Self::Dict(fields) => Some(fields),
            Self::Array(_)
            | Self::Bool
            | Self::Name(_)
            | Self::Null
            | Self::Number(_)
            | Self::Ref(_)
            | Self::Text => None,
        }
    }

    const fn as_number(&self) -> Option<f64> {
        if let Self::Number(value) = self {
            Some(*value)
        } else {
            None
        }
    }

    fn field(&self, key: &[u8]) -> Option<&Field> {
        self.as_dict()?
            .iter()
            .rev()
            .find(|field| field.key.as_slice() == key)
    }

    fn field_count(&self, key: &[u8]) -> usize {
        self.as_dict().map_or(0, |fields| {
            fields
                .iter()
                .filter(|field| field.key.as_slice() == key)
                .count()
        })
    }

    fn get(&self, key: &[u8]) -> Option<&Self> {
        self.field(key).map(|field| &field.value)
    }

    fn is_name(&self, expected: &[u8]) -> bool {
        matches!(self, Self::Name(name) if name.as_slice() == expected)
    }

    fn name_string(&self) -> Option<String> {
        if let Self::Name(name) = self {
            Some(name.iter().copied().map(char::from).collect())
        } else {
            None
        }
    }

    fn repeats_keys(&self) -> bool {
        match self {
            Self::Array(items) => items.iter().any(Self::repeats_keys),
            Self::Dict(fields) => {
                repeats(fields.iter().map(|field| field.key.as_slice()))
                    || fields.iter().any(|field| field.value.repeats_keys())
            }
            Self::Bool
            | Self::Name(_)
            | Self::Null
            | Self::Number(_)
            | Self::Ref(_)
            | Self::Text => false,
        }
    }

    fn safe_integer(&self) -> Option<i64> {
        self.as_number().and_then(safe_integer)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Mode {
    Numbers,
    Revisions,
    Signatures,
}

#[derive(Clone, Copy)]
struct FieldParent<'value> {
    signature: bool,
    value: Option<&'value Value>,
}

#[derive(Clone, Debug)]
pub(crate) struct Keyed<Value> {
    positions: HashMap<[u64; 2], u32>,
    values: Vec<Value>,
}

impl<Value> Default for Keyed<Value> {
    fn default() -> Self {
        Self {
            positions: HashMap::new(),
            values: Vec::new(),
        }
    }
}

impl<Value> Keyed<Value> {
    pub(crate) fn get(&self, key: impl Into<[u64; 2]>) -> Option<&Value> {
        self.values
            .get(widen(position(&self.positions, key.into())?))
    }

    pub(crate) fn insert(&mut self, key: impl Into<[u64; 2]>, value: Value) {
        let slot = place(&mut self.positions, key.into());
        match self.values.get_mut(slot) {
            Some(existing) => *existing = value,
            None => self.values.push(value),
        }
    }

    pub(crate) const fn len(&self) -> usize {
        self.values.len()
    }

    fn update<Result>(
        &mut self,
        key: impl Into<[u64; 2]>,
        change: impl FnOnce(&mut Value) -> Result,
    ) -> Result
    where
        Value: Default,
    {
        let slot = place(&mut self.positions, key.into());
        if let Some(existing) = self.values.get_mut(slot) {
            return change(existing);
        }
        let mut value = Value::default();
        let result = change(&mut value);
        self.values.push(value);
        result
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Thrown;

type Parsed<T> = Result<T, Thrown>;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Definition {
    key: Key,
    start: usize,
    stream: Option<(usize, usize)>,
    value_start: usize,
}

#[derive(Debug, Default)]
struct NumberIndex {
    entries: Vec<[u64; 4]>,
    failure: Option<usize>,
    first_offsets: Vec<usize>,
    values: Vec<f64>,
}

#[derive(Debug)]
struct RevisionNumbers {
    eof_ends: Vec<usize>,
    index: NumberIndex,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Entry {
    Compressed { index: u64, stream: u64 },
    Free { generation: u64 },
    Uncompressed { generation: u64, offset: u64 },
}

#[derive(Clone, Debug, Default)]
struct Entries {
    conflicting: bool,
    rows: Vec<(u64, Entry)>,
}

#[derive(Clone, Debug, Default)]
struct KeySet(Vec<Key>);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum SourceKind {
    Stream,
    Table,
}

#[derive(Clone, Debug)]
struct Source {
    entries: Entries,
    has_trailer: bool,
    kind: SourceKind,
    offset: usize,
    previous: Option<i64>,
    repeated_keys: bool,
    root: Option<Value>,
    supplemental: Option<i64>,
}

#[derive(Clone, Debug)]
struct XrefStream {
    dict: Value,
    end: usize,
    expected_length: usize,
    ranges: Vec<(u64, u64)>,
    start: usize,
    widths: [usize; 3],
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
struct Terminal {
    eof_end: usize,
    xref_offset: u64,
}

#[derive(Debug, Default)]
struct Structure {
    appended: Vec<(u64, usize)>,
    entry_count: usize,
    limit: bool,
    linearized_marker: Option<usize>,
    pending_table: Option<usize>,
    sources: Vec<Source>,
    streams: Vec<(usize, XrefStream)>,
    terminals: Vec<Terminal>,
    valid: bool,
}

#[derive(Debug, Default)]
struct SignatureScan {
    anchors: Vec<usize>,
    definitions: Vec<Definition>,
    dictionaries: Vec<SignatureDictionary>,
    flags: ScanFlags,
    numbers: Keyed<f64>,
}

#[derive(Clone, Copy, Debug)]
struct Predictor {
    bits: usize,
    colors: usize,
    columns: usize,
    kind: usize,
}

impl Predictor {
    fn row_bytes(self) -> Option<usize> {
        self.colors
            .checked_mul(self.columns)?
            .checked_mul(self.bits)?
            .checked_add(7)?
            .checked_div(8)
            .filter(|bytes| *bytes > 0)
    }
}

struct Scanner<'ctx> {
    current: Option<(Key, usize)>,
    current_stream: Option<(usize, usize)>,
    data: &'ctx [u8],
    dict_depth: usize,
    index: NumberIndex,
    mode: Mode,
    nesting: usize,
    own: Keyed<f64>,
    pos: usize,
    record: bool,
    revisions: Option<&'ctx RevisionNumbers>,
    signatures: SignatureScan,
    structure: Structure,
}

impl<'ctx> Scanner<'ctx> {
    fn array(&mut self) -> Parsed<Value> {
        self.enter()?;
        self.pos = self.pos.saturating_add(1);
        self.skip_ws_comments();
        let mut items = Vec::new();
        while self.peek() != Some(b']') {
            items.push(self.object()?);
            self.skip_ws_comments();
        }
        self.pos = self.pos.saturating_add(1);
        self.nesting = self.nesting.saturating_sub(1);
        Ok(Value::Array(items))
    }

    fn consume_eol(&mut self) -> bool {
        match self.peek() {
            Some(b'\r') => {
                self.pos = self.pos.saturating_add(1);
                if self.peek() == Some(b'\n') {
                    self.pos = self.pos.saturating_add(1);
                }
                true
            }
            Some(b'\n') => {
                self.pos = self.pos.saturating_add(1);
                true
            }
            _ => false,
        }
    }

    fn cross_reference_table(&mut self) -> bool {
        let offset = self.pos;
        if !self.keyword(b"xref") {
            return false;
        }
        self.skip_ws_comments();
        let mut entries: Vec<(u64, Entry)> = Vec::new();
        let mut subsections = 0_usize;
        while self.peek().is_some_and(|byte| byte.is_ascii_digit()) {
            let first = self.raw_int();
            self.skip_ws_comments();
            if !self.peek().is_some_and(|byte| byte.is_ascii_digit()) {
                self.structure.valid = false;
                return true;
            }
            let count = self.raw_int();
            self.skip_ws_comments();
            let remaining =
                u64::try_from(self.data.len().saturating_sub(self.pos)).unwrap_or(u64::MAX);
            if first > MAX_SAFE_INTEGER || count > MAX_XREF_ENTRIES || count > remaining {
                self.structure.valid = false;
                self.structure.limit = count > MAX_XREF_ENTRIES;
                return true;
            }
            self.structure.entry_count = self
                .structure
                .entry_count
                .saturating_add(usize::try_from(count).unwrap_or(usize::MAX));
            if self.structure.entry_count > MAX_TOTAL_ENTRIES {
                self.structure.limit = true;
                self.structure.valid = false;
                return true;
            }
            for entry in 0..count {
                if !self.table_entry(first, entry, &mut entries) {
                    self.structure.valid = false;
                    return true;
                }
            }
            subsections = subsections.saturating_add(1);
        }
        if subsections == 0 {
            self.structure.valid = false;
            return true;
        }
        if self.structure.sources.len() >= MAX_CROSS_REFERENCE_SOURCES {
            self.structure.limit = true;
            self.structure.valid = false;
            return true;
        }
        self.insert_source(Source {
            entries: Entries::first_wins(&entries),
            has_trailer: false,
            kind: SourceKind::Table,
            offset,
            previous: None,
            repeated_keys: false,
            root: None,
            supplemental: None,
        });
        self.structure.pending_table = Some(offset);
        true
    }

    fn dict_or_stream(&mut self) -> Parsed<Value> {
        self.enter()?;
        self.dict_depth = self.dict_depth.saturating_add(1);
        self.pos = self.pos.saturating_add(2);
        self.skip_ws_comments();
        let mut fields: Vec<Field> = Vec::new();
        while self.pos < self.data.len()
            && (self.peek() != Some(b'>') || self.peek_at(1) != Some(b'>'))
        {
            let key_start = self.pos;
            let key = self.name()?;
            self.skip_ws_comments();
            let value_start = self.pos;
            let value = self.object()?;
            fields.push(Field {
                key,
                key_start,
                value,
                value_end: self.pos,
                value_start,
            });
            self.skip_ws_comments();
        }
        self.skip_ws_comments();
        if self.peek() != Some(b'>') || self.peek_at(1) != Some(b'>') {
            return Err(Thrown);
        }
        self.pos = self.pos.saturating_add(2);
        self.dict_depth = self.dict_depth.saturating_sub(1);
        self.nesting = self.nesting.saturating_sub(1);
        let dict = Value::Dict(fields);
        if self.mode == Mode::Signatures && self.record {
            self.record_signature(&dict);
        }
        let before = self.pos;
        self.skip_ws_comments();
        if !self.keyword(b"stream") {
            return Ok(dict);
        }
        match self.mode {
            Mode::Numbers => self.number_stream(dict, before),
            Mode::Revisions => Ok(self.revision_stream(dict)),
            Mode::Signatures => Ok(self.signature_stream(dict)),
        }
    }

    const fn enter(&mut self) -> Parsed<()> {
        self.nesting = self.nesting.saturating_add(1);
        if self.nesting > MAX_NESTING {
            return Err(Thrown);
        }
        Ok(())
    }

    fn header(&mut self) -> Option<Key> {
        if !self.peek().is_some_and(|byte| byte.is_ascii_digit()) {
            return None;
        }
        let number = self.raw_int();
        self.skip_ws_comments();
        if !self.peek().is_some_and(|byte| byte.is_ascii_digit()) {
            return None;
        }
        let generation = self.raw_int();
        self.skip_ws_comments();
        if !self.keyword(b"obj") {
            return None;
        }
        Some(Key { generation, number })
    }

    fn hex_string(&mut self) -> Parsed<Value> {
        let rest = self
            .data
            .get(self.pos.saturating_add(1)..)
            .unwrap_or_default();
        let close = rest.iter().position(|&byte| byte == b'>').ok_or(Thrown)?;
        self.pos = self.pos.saturating_add(close).saturating_add(2);
        Ok(Value::Text)
    }

    fn indirect_length(&self, key: Key) -> Option<f64> {
        if let (Some((_, start)), Some(revisions)) = (self.current, self.revisions) {
            for &eof_end in &revisions.eof_ends {
                if start < eof_end {
                    return revisions.index.lookup(key, eof_end);
                }
            }
        }
        self.own.get(key).copied()
    }

    fn insert_source(&mut self, source: Source) {
        match self
            .structure
            .sources
            .binary_search_by_key(&source.offset, |found| found.offset)
        {
            Ok(position) => {
                if let Some(slot) = self.structure.sources.get_mut(position) {
                    *slot = source;
                }
            }
            Err(position) => self.structure.sources.insert(position, source),
        }
    }

    fn keyword(&mut self, keyword: &[u8]) -> bool {
        let matched = self
            .data
            .get(self.pos..)
            .is_some_and(|rest| rest.starts_with(keyword));
        if !matched {
            return false;
        }
        let end = self.pos.saturating_add(keyword.len());
        if !self.data.get(end).copied().is_none_or(is_token_boundary) {
            return false;
        }
        self.pos = end;
        true
    }

    fn literal_string(&mut self) -> Parsed<Value> {
        let mut nesting = 0_usize;
        let mut escaped = false;
        while let Some(byte) = self.peek() {
            self.pos = self.pos.saturating_add(1);
            if !escaped {
                if byte == b'(' {
                    nesting = nesting.saturating_add(1);
                }
                if byte == b')' {
                    nesting = nesting.wrapping_sub(1);
                }
            }
            if byte == b'\\' {
                escaped = !escaped;
            } else {
                escaped = false;
            }
            if nesting == 0 {
                return Ok(Value::Text);
            }
        }
        Err(Thrown)
    }

    fn main_loop(&mut self) -> Parsed<()> {
        loop {
            self.skip_ws_comments();
            if self.pos >= self.data.len() {
                return Ok(());
            }
            if self.mode == Mode::Revisions {
                if self.cross_reference_table() || self.trailer()? || self.start_xref() {
                    continue;
                }
            } else {
                if self.keyword(b"trailer") {
                    self.skip_ws_comments();
                    drop(self.object()?);
                    continue;
                }
                if self.keyword(b"startxref") {
                    self.skip_ws_comments();
                    if self.peek().is_some_and(|byte| byte.is_ascii_digit()) {
                        let _: u64 = self.raw_int();
                    }
                    continue;
                }
            }
            let start = self.pos;
            let Some(key) = self.header() else {
                self.pos = self.pos.saturating_add(1);
                continue;
            };
            self.object_body(key, start)?;
        }
    }

    fn match_literal(&mut self, literal: &[u8]) -> bool {
        let matched = self
            .data
            .get(self.pos..)
            .is_some_and(|rest| rest.starts_with(literal));
        if matched {
            self.pos = self.pos.saturating_add(literal.len());
        }
        matched
    }

    fn name(&mut self) -> Parsed<Vec<u8>> {
        if self.peek() != Some(b'/') {
            return Err(Thrown);
        }
        self.pos = self.pos.saturating_add(1);
        let start = self.pos;
        while let Some(byte) = self.peek() {
            if is_whitespace(byte) || is_delimiter(byte) {
                break;
            }
            self.pos = self.pos.saturating_add(1);
        }
        let raw = self.data.get(start..self.pos).unwrap_or_default();
        Ok(decode_name(raw))
    }

    fn new(data: &'ctx [u8], mode: Mode, revisions: Option<&'ctx RevisionNumbers>) -> Self {
        Self {
            current: None,
            current_stream: None,
            data,
            dict_depth: 0,
            index: NumberIndex::default(),
            mode,
            nesting: 0,
            own: Keyed::default(),
            pos: 0,
            record: true,
            revisions,
            signatures: SignatureScan::default(),
            structure: Structure {
                valid: true,
                ..Structure::default()
            },
        }
    }

    fn number_or_ref(&mut self) -> Parsed<Value> {
        let first = self.raw_number()?;
        self.skip_ws_comments();
        let lookahead = self.pos;
        if self.peek().is_some_and(|byte| byte.is_ascii_digit()) {
            let second = self.raw_number()?;
            self.skip_ws_comments();
            if self.peek() == Some(b'R') {
                self.pos = self.pos.saturating_add(1);
                return Ok(Value::Ref(Key {
                    generation: reference_part(second),
                    number: reference_part(first),
                }));
            }
        }
        self.pos = lookahead;
        Ok(Value::Number(first))
    }

    fn number_stream(&mut self, dict: Value, before: usize) -> Parsed<Value> {
        if !self.consume_eol() {
            self.pos = before;
            return Ok(dict);
        }
        let start = self.pos;
        let declared = dict
            .get(b"Length")
            .and_then(Value::as_number)
            .and_then(|length| stream_end(start, length, self.data.len()));
        if let Some(end) = declared {
            self.pos = end;
            self.skip_ws_comments();
            if self.match_literal(b"endstream") {
                if self.dict_depth == 0 {
                    self.current_stream = Some((start, end));
                }
                return Ok(dict);
            }
        }
        let marker = find(self.data, start, b"endstream").ok_or(Thrown)?;
        if self.dict_depth == 0 {
            self.current_stream = Some((start, marker));
        }
        self.pos = marker.saturating_add(9);
        Ok(dict)
    }

    fn object(&mut self) -> Parsed<Value> {
        self.skip_ws_comments();
        if self.match_literal(b"true") || self.match_literal(b"false") {
            return Ok(Value::Bool);
        }
        if self.match_literal(b"null") {
            return Ok(Value::Null);
        }
        match self.peek() {
            Some(b'<') if self.peek_at(1) == Some(b'<') => self.dict_or_stream(),
            Some(b'<') => self.hex_string(),
            Some(b'(') => self.literal_string(),
            Some(b'/') => self.name().map(Value::Name),
            Some(b'[') => self.array(),
            Some(b'0'..=b'9' | b'.' | b'+' | b'-') => self.number_or_ref(),
            _ => Err(Thrown),
        }
    }

    fn object_body(&mut self, key: Key, start: usize) -> Parsed<()> {
        self.skip_ws_comments();
        let value_start = self.pos;
        self.current = Some((key, start));
        self.current_stream = None;
        self.dict_depth = 0;
        let value = self.object()?;
        let stream = self.current_stream.take();
        self.current = None;
        match self.mode {
            Mode::Signatures => self.record_definition(key, start, value_start, stream, &value),
            Mode::Numbers => self.record_number(key, start, stream, &value)?,
            Mode::Revisions => {
                self.record_appended(key, start);
                self.record_revision_object(start, &value);
            }
        }
        self.skip_ws_comments();
        if !self.keyword(b"endobj") && self.mode == Mode::Revisions {
            self.structure.valid = false;
        }
        Ok(())
    }

    fn object_stream_numbers(&mut self, dict: &Value, decoded: &[u8], start: usize) -> Parsed<()> {
        let count = dict.get(b"N").and_then(Value::safe_integer).ok_or(Thrown)?;
        let first = dict
            .get(b"First")
            .and_then(Value::safe_integer)
            .and_then(|value| usize::try_from(value).ok())
            .ok_or(Thrown)?;
        let mut header = Scanner::new(decoded, Mode::Numbers, None);
        let mut members: Vec<(u64, usize)> = Vec::new();
        for _ in 0..count.max(0) {
            header.skip_ws_comments();
            if !header.peek().is_some_and(|byte| byte.is_ascii_digit()) {
                return Err(Thrown);
            }
            let number = header.raw_int();
            header.skip_ws_comments();
            if !header.peek().is_some_and(|byte| byte.is_ascii_digit()) {
                return Err(Thrown);
            }
            let relative = usize::try_from(header.raw_int()).ok().ok_or(Thrown)?;
            members.push((number, relative));
        }
        for (number, relative) in members {
            let mut member = Scanner::new(decoded, Mode::Numbers, None);
            member.pos = first.saturating_add(relative);
            if let Value::Number(value) = member.object()? {
                self.index.push(
                    Key {
                        generation: 0,
                        number,
                    },
                    start,
                    value,
                );
            }
        }
        Ok(())
    }

    fn peek(&self) -> Option<u8> {
        self.data.get(self.pos).copied()
    }

    fn peek_at(&self, ahead: usize) -> Option<u8> {
        self.data.get(self.pos.saturating_add(ahead)).copied()
    }

    fn raw_int(&mut self) -> u64 {
        let mut value = 0_u64;
        while let Some(byte) = self.peek() {
            if !byte.is_ascii_digit() {
                break;
            }
            value = value
                .saturating_mul(10)
                .saturating_add(u64::from(byte.saturating_sub(b'0')));
            self.pos = self.pos.saturating_add(1);
        }
        value
    }

    fn raw_number(&mut self) -> Parsed<f64> {
        let start = self.pos;
        while self
            .peek()
            .is_some_and(|byte| byte.is_ascii_digit() || matches!(byte, b'.' | b'+' | b'-'))
        {
            self.pos = self.pos.saturating_add(1);
        }
        let lexeme = self.data.get(start..self.pos).unwrap_or_default();
        parse_js_number(lexeme).ok_or(Thrown)
    }

    fn record_appended(&mut self, key: Key, start: usize) {
        if self.structure.terminals.is_empty() {
            return;
        }
        if self.structure.appended.len() >= MAX_INDIRECT_VALUES {
            self.structure.limit = true;
        } else {
            self.structure.appended.push((key.number, start));
        }
    }

    fn record_definition(
        &mut self,
        key: Key,
        start: usize,
        value_start: usize,
        stream: Option<(usize, usize)>,
        value: &Value,
    ) {
        if self.signatures.definitions.len() >= MAX_INDIRECT_VALUES {
            self.signatures.flags.limit = true;
        } else {
            self.signatures.definitions.push(Definition {
                key,
                start,
                stream,
                value_start,
            });
        }
        if let Value::Number(number) = value {
            if self.own.len() >= MAX_INDIRECT_VALUES {
                self.signatures.flags.limit = true;
            } else {
                self.own.insert(key, *number);
            }
        }
    }

    fn record_number(
        &mut self,
        key: Key,
        start: usize,
        stream: Option<(usize, usize)>,
        value: &Value,
    ) -> Parsed<()> {
        if let Value::Number(number) = value {
            self.index.push(key, start, *number);
            return Ok(());
        }
        if let Some((data_start, data_end)) = stream
            && value
                .get(b"Type")
                .is_some_and(|kind| kind.is_name(b"ObjStm"))
        {
            let raw = self.data.get(data_start..data_end).unwrap_or_default();
            let decoded = decode_object_stream(value, raw).ok_or(Thrown)?;
            self.object_stream_numbers(value, &decoded, start)?;
        }
        Ok(())
    }

    fn record_revision_object(&mut self, start: usize, value: &Value) {
        if value.as_dict().is_none()
            || !value.get(b"Type").is_some_and(|kind| kind.is_name(b"XRef"))
        {
            return;
        }
        let previous = previous_offset(value);
        if value.get(b"Prev").is_some() && previous.is_none() {
            self.structure.valid = false;
        }
        if !self
            .structure
            .streams
            .iter()
            .any(|(offset, _)| *offset == start)
        {
            self.structure.valid = false;
        }
        if self.structure.sources.len() >= MAX_CROSS_REFERENCE_SOURCES {
            self.structure.limit = true;
            self.structure.valid = false;
            return;
        }
        self.insert_source(Source {
            entries: Entries::default(),
            has_trailer: true,
            kind: SourceKind::Stream,
            offset: start,
            previous,
            repeated_keys: value.repeats_keys(),
            root: value.get(b"Root").cloned(),
            supplemental: None,
        });
    }

    fn record_signature(&mut self, dict: &Value) {
        let Some((key, object_start)) = self.current else {
            return;
        };
        let byte_range_count = dict.field_count(b"ByteRange");
        let contents_count = dict.field_count(b"Contents");
        let byte_range = (byte_range_count == 1)
            .then(|| dict.field(b"ByteRange"))
            .flatten();
        let contents = (contents_count == 1)
            .then(|| dict.field(b"Contents"))
            .flatten();
        let kind = dict.get(b"Type");
        let timestamp = match kind {
            Some(value) if value.is_name(b"DocTimeStamp") => true,
            Some(value) if value.is_name(b"Sig") => false,
            None if byte_range_count > 0 && contents_count > 0 => false,
            _ => return,
        };
        if self.signatures.dictionaries.len() >= MAX_SIGNATURE_DICTIONARIES {
            self.signatures.flags.limit = true;
            return;
        }
        let duplicated = byte_range_count > 1 || contents_count > 1;
        let byte_range_values = if duplicated {
            None
        } else {
            byte_range.and_then(|field| byte_range_values(&field.value))
        };
        let unsigned_placeholder = !duplicated
            && byte_range.is_some_and(|field| is_placeholder_array(&field.value))
            && contents.is_some_and(|field| self.zero_contents(field));
        let sub_filter = if dict.field_count(b"SubFilter") == 1 {
            dict.get(b"SubFilter").and_then(Value::name_string)
        } else {
            None
        };
        self.signatures
            .anchors
            .push(dict.anchor().unwrap_or(object_start));
        self.signatures.dictionaries.push(SignatureDictionary {
            byte_range: if duplicated {
                None
            } else {
                byte_range.map(span)
            },
            byte_range_values,
            contents: if duplicated { None } else { contents.map(span) },
            generation: key.generation,
            number: key.number,
            object_start,
            sub_filter,
            timestamp,
            unsigned_placeholder,
            usage_rights: false,
        });
    }

    fn revision_stream(&mut self, dict: Value) -> Value {
        if !self.consume_eol() {
            self.structure.valid = false;
            return dict;
        }
        let start = self.pos;
        let Some(length) = self.stream_length(&dict) else {
            self.structure.valid = false;
            if !self.skip_unknown_stream() {
                self.structure.valid = false;
            }
            return dict;
        };
        let Some(end) = stream_end(start, length, self.data.len()) else {
            self.structure.valid = false;
            self.pos = self.data.len();
            return dict;
        };
        self.pos = end;
        self.skip_ws_comments();
        if !self.keyword(b"endstream") {
            self.structure.valid = false;
            return dict;
        }
        if dict.get(b"Type").is_some_and(|kind| kind.is_name(b"XRef")) {
            let definition = self.current.and_then(|(_, offset)| {
                xref_stream_definition(&dict, start, end).map(|stream| (offset, stream))
            });
            match definition {
                Some((offset, stream)) => {
                    if let Some(slot) = self
                        .structure
                        .streams
                        .iter_mut()
                        .find(|(found, _)| *found == offset)
                    {
                        slot.1 = stream;
                    } else {
                        self.structure.streams.push((offset, stream));
                    }
                }
                None => self.structure.valid = false,
            }
        }
        dict
    }

    fn signature_stream(&mut self, dict: Value) -> Value {
        if !self.consume_eol() {
            self.signatures.flags.stream_failed = true;
            return dict;
        }
        let start = self.pos;
        let Some(length) = self.stream_length(&dict) else {
            self.signatures.flags.stream_uncertain = true;
            if !self.skip_unknown_stream() {
                self.signatures.flags.stream_failed = true;
            }
            return dict;
        };
        let Some(end) = stream_end(start, length, self.data.len()) else {
            self.signatures.flags.stream_failed = true;
            self.pos = self.data.len();
            return dict;
        };
        self.pos = end;
        self.skip_ws_comments();
        if !self.keyword(b"endstream") {
            self.signatures.flags.stream_failed = true;
        } else if self.current.is_some() && self.dict_depth == 0 {
            self.current_stream = Some((start, end));
        }
        dict
    }

    fn skip_unknown_stream(&mut self) -> bool {
        let mut from = self.pos;
        while let Some(found) = find(self.data, from, b"endstream") {
            let previous = found
                .checked_sub(1)
                .and_then(|at| self.data.get(at).copied());
            let after = self.data.get(found.saturating_add(9)).copied();
            if found > 0
                && matches!(previous, Some(b'\n' | b'\r'))
                && after.is_none_or(is_token_boundary)
            {
                self.pos = found.saturating_add(9);
                return true;
            }
            from = found.saturating_add(1);
        }
        self.pos = self.data.len();
        false
    }

    fn skip_whitespace(&mut self) {
        while self.peek().is_some_and(is_whitespace) {
            self.pos = self.pos.saturating_add(1);
        }
    }

    fn skip_ws_comments(&mut self) {
        self.skip_whitespace();
        while self.peek() == Some(b'%') {
            while let Some(byte) = self.peek() {
                if byte == b'\n' || byte == b'\r' {
                    break;
                }
                self.pos = self.pos.saturating_add(1);
            }
            self.skip_whitespace();
        }
    }

    fn start_xref(&mut self) -> bool {
        if !self.keyword(b"startxref") {
            return false;
        }
        self.skip_whitespace();
        if !self.peek().is_some_and(|byte| byte.is_ascii_digit()) {
            self.structure.valid = false;
            return true;
        }
        let xref_offset = self.raw_int();
        self.skip_whitespace();
        if xref_offset > MAX_SAFE_INTEGER || !self.keyword(b"%%EOF") {
            self.structure.valid = false;
            return true;
        }
        if xref_offset == 0 {
            if self.structure.terminals.is_empty()
                && self.structure.linearized_marker.is_none()
                && starts_linearized(self.data)
            {
                self.structure.linearized_marker = Some(self.pos);
            } else {
                self.structure.valid = false;
            }
            return true;
        }
        if self.structure.terminals.len() >= MAX_REVISIONS {
            self.structure.limit = true;
            self.structure.valid = false;
            return true;
        }
        self.structure.terminals.push(Terminal {
            eof_end: self.pos,
            xref_offset,
        });
        true
    }

    fn stream_length(&self, dict: &Value) -> Option<f64> {
        match dict.get(b"Length")? {
            Value::Number(length) => Some(*length),
            Value::Ref(key) => self.indirect_length(*key),
            Value::Array(_)
            | Value::Bool
            | Value::Dict(_)
            | Value::Name(_)
            | Value::Null
            | Value::Text => None,
        }
    }

    fn table_entry(&mut self, first: u64, entry: u64, entries: &mut Vec<(u64, Entry)>) -> bool {
        if !self.peek().is_some_and(|byte| byte.is_ascii_digit()) {
            return false;
        }
        let offset = self.raw_int();
        self.skip_ws_comments();
        if !self.peek().is_some_and(|byte| byte.is_ascii_digit()) {
            return false;
        }
        let generation = self.raw_int();
        self.skip_ws_comments();
        let kind = self.peek();
        if !matches!(kind, Some(b'n' | b'f')) || !self.peek_at(1).is_none_or(is_token_boundary) {
            return false;
        }
        let number = first.saturating_add(entry);
        if number > MAX_SAFE_INTEGER || offset > MAX_SAFE_INTEGER || generation > MAX_SAFE_INTEGER {
            return false;
        }
        entries.push((
            number,
            if kind == Some(b'n') {
                Entry::Uncompressed { generation, offset }
            } else {
                Entry::Free { generation }
            },
        ));
        self.pos = self.pos.saturating_add(1);
        self.skip_ws_comments();
        true
    }

    fn trailer(&mut self) -> Parsed<bool> {
        if !self.keyword(b"trailer") {
            return Ok(false);
        }
        self.skip_ws_comments();
        let trailer = self.object()?;
        let pending = self.structure.pending_table;
        let (Some(table), Some(_)) = (pending, trailer.as_dict()) else {
            self.structure.valid = false;
            return Ok(true);
        };
        let previous = previous_offset(&trailer);
        let supplemental = trailer
            .get(b"XRefStm")
            .and_then(Value::safe_integer)
            .filter(|value| *value >= 0);
        let table_offset = i64::try_from(table).unwrap_or(i64::MAX);
        if (trailer.get(b"Prev").is_some() && previous.is_none())
            || (trailer.get(b"XRefStm").is_some() && supplemental.is_none())
            || supplemental.is_some_and(|offset| offset >= table_offset)
        {
            self.structure.valid = false;
        }
        let root = trailer.get(b"Root").cloned();
        let repeated_keys = trailer.repeats_keys();
        let Some(source) = self.structure.source_mut(table) else {
            self.structure.valid = false;
            return Ok(true);
        };
        source.previous = previous;
        source.supplemental = supplemental;
        source.has_trailer = true;
        source.repeated_keys = repeated_keys;
        source.root = root;
        self.structure.pending_table = None;
        Ok(true)
    }

    fn zero_contents(&self, field: &Field) -> bool {
        let start = field.value_start;
        let Some(end) = field.value_end.checked_sub(1) else {
            return false;
        };
        if end <= start || self.data.get(start) != Some(&b'<') || self.data.get(end) != Some(&b'>')
        {
            return false;
        }
        self.data
            .get(start.saturating_add(1)..end)
            .unwrap_or_default()
            .iter()
            .all(|&byte| byte == b'0' || is_whitespace(byte))
    }
}

impl Entries {
    fn first_wins(rows: &[(u64, Entry)]) -> Self {
        let mut order: Vec<[u64; 4]> = rows
            .iter()
            .enumerate()
            .map(|(position, (number, _))| [*number, sequence(position), 0, 0])
            .collect();
        sort_total(&mut order, &Ord::cmp);
        let mut kept: Vec<(u64, Entry)> = Vec::with_capacity(order.len());
        let mut conflicting = false;
        for (number, entry) in order
            .iter()
            .filter_map(|key| rows.get(usize::try_from(key[1]).ok()?).copied())
        {
            match kept.last() {
                Some(&(last, first)) if last == number => {
                    conflicting |= number != 0 && first != entry;
                }
                _ => kept.push((number, entry)),
            }
        }
        Self {
            conflicting,
            rows: kept,
        }
    }

    fn get(&self, number: u64) -> Option<Entry> {
        self.rows
            .binary_search_by_key(&number, |(found, _)| *found)
            .ok()
            .and_then(|position| self.rows.get(position))
            .map(|(_, entry)| *entry)
    }

    const fn len(&self) -> usize {
        self.rows.len()
    }

    fn overlaid(&self, below: &Self) -> Self {
        let mut rows = self.rows.clone();
        rows.extend_from_slice(&below.rows);
        let conflicting = self.conflicting
            || below.conflicting
            || below.rows.iter().any(|&(number, entry)| {
                number != 0
                    && self
                        .get(number)
                        .is_some_and(|shown| shown != entry && !matches!(shown, Entry::Free { .. }))
            });
        Self {
            conflicting,
            rows: Self::first_wins(&rows).rows,
        }
    }
}

impl KeySet {
    fn add(&mut self, key: Key) {
        if let Err(position) = self.0.binary_search(&key) {
            self.0.insert(position, key);
        }
    }

    fn contains(&self, key: Key) -> bool {
        self.0.binary_search(&key).is_ok()
    }

    fn insert(&mut self, key: Key) -> bool {
        let fresh = !self.contains(key);
        self.add(key);
        fresh
    }
}

impl NumberIndex {
    fn build(data: &[u8]) -> Self {
        let mut scanner = Scanner::new(data, Mode::Numbers, None);
        if scanner.main_loop().is_err() {
            let failed_at = scanner.current.map_or(scanner.pos, |(_, start)| start);
            scanner.index.failure = Some(failed_at);
        }
        let mut index = scanner.index;
        sort_total(&mut index.entries, &Ord::cmp);
        let mut previous: Option<(u64, u64)> = None;
        let mut firsts: Vec<[u64; 4]> = Vec::new();
        for [number, generation, offset, _] in &index.entries {
            if previous != Some((*number, *generation)) {
                firsts.push([*offset, 0, 0, 0]);
                previous = Some((*number, *generation));
            }
        }
        sort_total(&mut firsts, &Ord::cmp);
        index.first_offsets = firsts
            .iter()
            .map(|[offset, ..]| usize::try_from(*offset).unwrap_or(usize::MAX))
            .collect();
        index
    }

    fn distinct_before(&self, bound: usize) -> usize {
        self.first_offsets.partition_point(|&offset| offset < bound)
    }

    fn lookup(&self, key: Key, bound: usize) -> Option<f64> {
        let limit = u64::try_from(bound).unwrap_or(u64::MAX);
        let start = self.entries.partition_point(|[number, generation, ..]| {
            (*number, *generation) < (key.number, key.generation)
        });
        self.entries
            .get(start..)?
            .iter()
            .take_while(|[number, generation, ..]| {
                *number == key.number && *generation == key.generation
            })
            .filter(|[_, _, offset, _]| *offset < limit)
            .last()
            .and_then(|[.., position]| self.values.get(usize::try_from(*position).ok()?))
            .copied()
    }

    fn push(&mut self, key: Key, offset: usize, value: f64) {
        let position = sequence(self.values.len());
        self.values.push(value);
        self.entries.push([
            key.number,
            key.generation,
            u64::try_from(offset).unwrap_or(u64::MAX),
            position,
        ]);
    }

    fn snapshot(&self) -> Keyed<f64> {
        let mut found = Keyed::default();
        for &[number, generation, _, position] in &self.entries {
            if let Some(value) = usize::try_from(position)
                .ok()
                .and_then(|at| self.values.get(at))
            {
                found.insert(Key { generation, number }, *value);
            }
        }
        found
    }
}

impl Source {
    const fn irregular(&self) -> bool {
        self.repeated_keys || self.entries.conflicting
    }
}

impl Structure {
    fn chain(&self, terminal: Terminal) -> Option<Vec<&Source>> {
        if !self.valid {
            return None;
        }
        let mut chain: Vec<&Source> = Vec::new();
        let mut offset = usize::try_from(terminal.xref_offset).ok()?;
        while chain.len() < self.sources.len() {
            let source = self.usable(offset, terminal)?;
            chain.push(source);
            let Some(previous) = source.previous else {
                return Some(chain);
            };
            offset = usize::try_from(previous).ok()?;
        }
        None
    }

    fn chain_complete(&self, terminal: Terminal) -> bool {
        self.chain(terminal).is_some()
    }

    fn source(&self, offset: usize) -> Option<&Source> {
        let position = self
            .sources
            .binary_search_by_key(&offset, |found| found.offset)
            .ok()?;
        self.sources.get(position)
    }

    fn source_mut(&mut self, offset: usize) -> Option<&mut Source> {
        let position = self
            .sources
            .binary_search_by_key(&offset, |found| found.offset)
            .ok()?;
        self.sources.get_mut(position)
    }

    fn terminal_for_range(&self, pdf: &[u8], range_end: usize) -> Option<Terminal> {
        let mut chosen: Option<Terminal> = None;
        for &candidate in &self.terminals {
            let whitespace = pdf
                .get(candidate.eof_end..range_end)
                .is_some_and(|gap| gap.iter().all(|&byte| is_whitespace(byte)));
            if whitespace
                && chosen.is_none_or(|current| candidate.eof_end > current.eof_end)
                && self.chain_complete(candidate)
            {
                chosen = Some(candidate);
            }
        }
        chosen
    }

    fn usable(&self, offset: usize, terminal: Terminal) -> Option<&Source> {
        let source = self.source(offset)?;
        if source.offset >= terminal.eof_end
            || (source.kind == SourceKind::Table && !source.has_trailer)
        {
            return None;
        }
        Some(source)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Location {
    Compressed { index: u64, stream: usize },
    Direct(usize),
}

impl From<Key> for [u64; 2] {
    fn from(key: Key) -> Self {
        [key.number, key.generation]
    }
}

impl From<Location> for [u64; 2] {
    fn from(location: Location) -> Self {
        match location {
            Location::Compressed { index, stream } => [sequence(stream), index.saturating_add(1)],
            Location::Direct(offset) => [sequence(offset), 0],
        }
    }
}

impl From<ObjRef> for [u64; 2] {
    fn from(reference: ObjRef) -> Self {
        [u64::from(reference.number), 0]
    }
}

struct Resolver<'ctx> {
    budget: usize,
    chain: Vec<&'ctx Source>,
    decoded: Keyed<Rc<DecodedObjectStream>>,
    decompressed: usize,
    definitions: &'ctx [Definition],
    parsed: Keyed<Rc<Value>>,
    pdf: &'ctx [u8],
    resolutions: usize,
    revisions: Option<&'ctx RevisionNumbers>,
    terminal: Terminal,
}

#[derive(Debug)]
struct DecodedObjectStream {
    bytes: Vec<u8>,
    first: usize,
    references: Vec<(u64, usize)>,
}

impl Resolver<'_> {
    fn decode_object_stream(
        &mut self,
        definition: Definition,
    ) -> Result<Rc<DecodedObjectStream>, Reason> {
        if let Some(decoded) = self.decoded.get(Location::Direct(definition.start)) {
            return Ok(Rc::clone(decoded));
        }
        let (start, end) = definition.stream.ok_or(Reason::ObjectStream)?;
        if end < start
            || end > self.pdf.len()
            || end.saturating_sub(start) > MAX_OBJECT_STREAM_BYTES
        {
            return Err(Reason::ObjectStream);
        }
        let dict = self
            .parse_definition(definition)
            .ok_or(Reason::ObjectStream)?;
        if !dict
            .get(b"Type")
            .is_some_and(|kind| kind.is_name(b"ObjStm"))
        {
            return Err(Reason::ObjectStream);
        }
        let count = dict
            .get(b"N")
            .and_then(Value::safe_integer)
            .and_then(|value| u64::try_from(value).ok())
            .filter(|value| *value <= MAX_OBJECT_STREAM_OBJECTS)
            .ok_or(Reason::ObjectStream)?;
        let first = dict
            .get(b"First")
            .and_then(Value::safe_integer)
            .and_then(|value| usize::try_from(value).ok())
            .filter(|value| *value <= MAX_OBJECT_STREAM_BYTES)
            .ok_or(Reason::ObjectStream)?;
        let encoded = self.pdf.get(start..end).unwrap_or_default();
        let bytes = decode_object_stream(&dict, encoded).ok_or(Reason::ObjectStream)?;
        if self.decompressed.saturating_add(bytes.len()) > MAX_DECOMPRESSED_BYTES
            || first > bytes.len()
        {
            return Err(Reason::ObjectStream);
        }
        let references =
            object_stream_references(&bytes, first, count).ok_or(Reason::ObjectStream)?;
        self.decompressed = self.decompressed.saturating_add(bytes.len());
        let decoded = Rc::new(DecodedObjectStream {
            bytes,
            first,
            references,
        });
        self.decoded
            .insert(Location::Direct(definition.start), Rc::clone(&decoded));
        Ok(decoded)
    }

    fn definition(&self, number: u64, offset: u64) -> Option<Definition> {
        let start = usize::try_from(offset).ok()?;
        let position = self
            .definitions
            .partition_point(|definition| definition.start < start);
        self.definitions.get(position).copied().filter(|found| {
            found.key.number == number
                && found.start < self.terminal.eof_end
                && self
                    .pdf
                    .get(start..found.start)
                    .is_some_and(|gap| gap.iter().copied().all(is_whitespace))
        })
    }

    fn entry(&self, number: u64) -> Option<Entry> {
        self.chain
            .iter()
            .find_map(|source| source.entries.get(number))
    }

    fn follow(&mut self, value: &Value) -> Result<(Option<Key>, Rc<Value>), Reason> {
        let mut key = None;
        let mut current = Rc::new(value.clone());
        for _ in 0..MAX_FIELD_DEPTH {
            let Value::Ref(next) = *current else {
                return Ok((key, current));
            };
            key = Some(next);
            current = self.load(next)?;
        }
        Err(Reason::TraversalBudget)
    }

    fn load(&mut self, key: Key) -> Result<Rc<Value>, Reason> {
        let (location, definition) = match self.entry(key.number) {
            None | Some(Entry::Free { .. }) => return Ok(Rc::new(Value::Null)),
            Some(Entry::Uncompressed { offset, .. }) => {
                let found = self
                    .definition(key.number, offset)
                    .ok_or(Reason::RevisionStructure)?;
                (Location::Direct(found.start), found)
            }
            Some(Entry::Compressed { index, stream }) => {
                let Some(Entry::Uncompressed { offset, .. }) = self.entry(stream) else {
                    return Err(Reason::ObjectStream);
                };
                let found = self
                    .definition(stream, offset)
                    .ok_or(Reason::ObjectStream)?;
                let location = Location::Compressed {
                    index,
                    stream: found.start,
                };
                (location, found)
            }
        };
        if let Some(hit) = self.parsed.get(location) {
            return Ok(Rc::clone(hit));
        }
        let value = Rc::new(match location {
            Location::Direct(_) => self
                .parse_definition(definition)
                .ok_or(Reason::RevisionStructure)?,
            Location::Compressed { index, .. } => {
                self.load_compressed(key.number, index, definition)?
            }
        });
        self.parsed.insert(location, Rc::clone(&value));
        Ok(value)
    }

    fn load_compressed(
        &mut self,
        number: u64,
        index: u64,
        container: Definition,
    ) -> Result<Value, Reason> {
        if self.resolutions >= MAX_OBJECT_STREAM_RESOLUTIONS {
            return Err(Reason::ObjectStream);
        }
        let decoded = self.decode_object_stream(container)?;
        let position = usize::try_from(index).ok().ok_or(Reason::ObjectStream)?;
        let &(member, relative) = decoded
            .references
            .get(position)
            .ok_or(Reason::ObjectStream)?;
        if member != number {
            return Err(Reason::ObjectStream);
        }
        let start = decoded.first.saturating_add(relative);
        let end = decoded
            .references
            .get(position.saturating_add(1))
            .map_or(decoded.bytes.len(), |next| {
                decoded.first.saturating_add(next.1)
            });
        if start < decoded.first || end <= start || end > decoded.bytes.len() {
            return Err(Reason::ObjectStream);
        }
        let slice = decoded.bytes.get(start..end).unwrap_or_default();
        let mut scanner = Scanner::new(slice, Mode::Numbers, None);
        let value = scanner.object().map_err(|Thrown| Reason::ObjectStream)?;
        self.resolutions = self.resolutions.saturating_add(1);
        Ok(value)
    }

    fn parse_definition(&self, definition: Definition) -> Option<Value> {
        let mut scanner = Scanner::new(self.pdf, Mode::Signatures, self.revisions);
        scanner.record = false;
        scanner.pos = definition.value_start;
        scanner.current = Some((definition.key, definition.start));
        scanner.object().ok()
    }

    const fn spend(&mut self) -> Result<(), Reason> {
        if self.budget == 0 {
            return Err(Reason::TraversalBudget);
        }
        self.budget = self.budget.saturating_sub(1);
        Ok(())
    }
}

#[derive(Clone, Debug, PartialEq)]
struct Reached {
    anchor: Option<usize>,
    key: Key,
    sub_filter: Option<String>,
    usage_rights: bool,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Purpose {
    Signature,
    UsageRights,
}

struct Reachability<'ctx, 'res> {
    reached: Vec<Reached>,
    resolver: &'res mut Resolver<'ctx>,
    traversed: usize,
    visited: KeySet,
}

impl Reachability<'_, '_> {
    fn inherits_signature(
        &mut self,
        value: Option<&Value>,
        parents: &KeySet,
        depth: usize,
    ) -> Result<bool, Reason> {
        if depth > MAX_FIELD_DEPTH {
            return Err(Reason::TraversalBudget);
        }
        self.resolver.spend()?;
        let Some(found) = value else {
            return Ok(false);
        };
        let mut next = parents.clone();
        if let Value::Ref(key) = found
            && !next.insert(*key)
        {
            return Ok(false);
        }
        let (_, dict) = self.resolver.follow(found)?;
        if dict.as_dict().is_none() {
            return Ok(false);
        }
        if let Some(signature) = self.signature_type(&dict)? {
            return Ok(signature);
        }
        self.inherits_signature(dict.get(b"Parent"), &next, depth.saturating_add(1))
    }

    fn reach(&mut self, value: &Value, owner: Key, purpose: Purpose) -> Result<(), Reason> {
        let (target, signature) = self.resolver.follow(value)?;
        if *signature == Value::Null {
            return Ok(());
        }
        let key = target.unwrap_or(owner);
        let compressed = matches!(
            self.resolver.entry(key.number),
            Some(Entry::Compressed { .. })
        );
        let sub_filter = match signature.get(b"SubFilter") {
            Some(filter @ Value::Ref(_)) => self.resolver.follow(filter)?.1.name_string(),
            _ => None,
        };
        let found = Reached {
            anchor: signature.anchor().filter(|_| !compressed),
            key,
            sub_filter,
            usage_rights: purpose == Purpose::UsageRights,
        };
        if !self.reached.contains(&found) {
            self.reached.push(found);
        }
        Ok(())
    }

    fn signature_type(&mut self, field: &Value) -> Result<Option<bool>, Reason> {
        let Some(kind) = field.get(b"FT") else {
            return Ok(None);
        };
        Ok(Some(self.resolver.follow(kind)?.1.is_name(b"Sig")))
    }

    fn visit(
        &mut self,
        value: &Value,
        owner: Key,
        parent: FieldParent<'_>,
        depth: usize,
    ) -> Result<(), Reason> {
        if depth > MAX_FIELD_DEPTH {
            return Err(Reason::TraversalBudget);
        }
        if let Value::Ref(key) = value
            && !self.visited.insert(*key)
        {
            return Ok(());
        }
        self.resolver.spend()?;
        let (target, field) = self.resolver.follow(value)?;
        if field.as_dict().is_none() {
            return Ok(());
        }
        let key = target.unwrap_or(owner);
        self.traversed = self.traversed.saturating_add(1);
        if self.traversed > MAX_FIELD_NODES {
            return Err(Reason::TraversalBudget);
        }
        let signature = match self.signature_type(&field)? {
            Some(signature) => signature,
            None => {
                parent.signature
                    || self.inherits_signature(
                        field.get(b"Parent"),
                        &KeySet::default(),
                        depth.saturating_add(1),
                    )?
            }
        };
        let inherited = field
            .get(b"V")
            .filter(|own| **own != Value::Null)
            .or(parent.value);
        if signature && let Some(current) = inherited {
            self.reach(current, key, Purpose::Signature)?;
        }
        let Some(kids) = field.get(b"Kids") else {
            return Ok(());
        };
        let (_, items) = self.resolver.follow(kids)?;
        for kid in items.as_array().unwrap_or_default() {
            self.visit(
                kid,
                key,
                FieldParent {
                    signature,
                    value: inherited,
                },
                depth.saturating_add(1),
            )?;
        }
        Ok(())
    }
}

type Scanned = (SignatureScan, Option<RevisionNumbers>);

#[derive(Debug)]
struct Located {
    end: usize,
    structure: Structure,
    unread_tail: Option<Reason>,
}

#[derive(Clone, Debug)]
struct Unreadable {
    failure: Failure,
    reason: Reason,
}

impl From<Reason> for Unreadable {
    fn from(reason: Reason) -> Self {
        Self {
            failure: index_reason(reason),
            reason,
        }
    }
}

#[derive(Debug, Default)]
struct RevisionCache {
    complete: OnceCell<Option<bool>>,
    draft: bool,
    steps: RefCell<Vec<(usize, Rc<changes::Step>)>>,
    structure: OnceCell<Result<Located, Unreadable>>,
    texts: changes::Texts,
    verification: OnceCell<Report>,
    work: cover::Work,
}

#[derive(Debug)]
struct ResidentBuffer {
    base_length: usize,
    bytes: Vec<u8>,
}

#[derive(Debug)]
pub struct ResidentDocument {
    buffer: Rc<ResidentBuffer>,
    cache: Rc<RevisionCache>,
    length: usize,
}

impl ResidentDocument {
    #[must_use]
    pub fn allocate(length: usize, spare: usize) -> Option<Self> {
        let capacity = length.checked_add(spare)?;
        if length == 0 || capacity > Limits::default().max_pdf_bytes {
            return None;
        }
        let mut bytes = Vec::new();
        bytes.try_reserve_exact(capacity).ok()?;
        bytes.resize(capacity, 0);
        Some(Self {
            buffer: Rc::new(ResidentBuffer {
                base_length: length,
                bytes,
            }),
            length,
            cache: Rc::default(),
        })
    }

    pub fn buffer(&mut self) -> Option<&mut [u8]> {
        if self.length != self.buffer.base_length {
            return None;
        }
        let buffer = Rc::get_mut(&mut self.buffer)?;
        self.cache = Rc::default();
        Some(buffer.bytes.as_mut_slice())
    }

    #[must_use]
    pub fn extended(&self, additional: usize) -> Option<Self> {
        let length = self.length.checked_add(additional)?;
        if self.length != self.buffer.base_length || length > self.buffer.bytes.len() {
            return None;
        }
        Some(Self {
            buffer: Rc::clone(&self.buffer),
            cache: Rc::new(RevisionCache {
                draft: true,
                ..RevisionCache::default()
            }),
            length,
        })
    }

    #[must_use]
    pub fn revision(&self) -> DocumentRevisions<'_> {
        DocumentRevisions {
            pdf: self.buffer.bytes.get(..self.length).unwrap_or_default(),
            cache: Rc::clone(&self.cache),
        }
    }
}

#[derive(Debug)]
pub struct DocumentRevisions<'data> {
    cache: Rc<RevisionCache>,
    pdf: &'data [u8],
}

impl<'data> DocumentRevisions<'data> {
    #[must_use]
    pub fn analyze(&self, analysis: Analysis) -> Report {
        match analysis {
            Analysis::Scan => {
                let mut scanner = Scanner::new(self.pdf, Mode::Signatures, None);
                let parsed = scanner.main_loop();
                let mut scan = finish_signatures(scanner);
                if parsed.is_err() {
                    scan.flags.parse_failed = true;
                    scan.dictionaries.clear();
                }
                Report {
                    dictionaries: scan.dictionaries,
                    failure: None,
                    flags: scan.flags,
                }
            }
            Analysis::Dictionaries => match dictionary_scan(self.pdf) {
                Ok((scan, _)) if scan.flags.stream_failed || scan.flags.stream_uncertain => {
                    Report {
                        dictionaries: Vec::new(),
                        failure: Some(Reason::StreamEnd),
                        flags: scan.flags,
                    }
                }
                Ok((scan, _)) => Report {
                    dictionaries: scan.dictionaries,
                    failure: None,
                    flags: scan.flags,
                },
                Err(reason) => Report {
                    dictionaries: Vec::new(),
                    failure: Some(reason),
                    flags: ScanFlags::default(),
                },
            },
            Analysis::Verification => self.verification().clone(),
        }
    }

    pub(crate) const fn bytes(&self) -> &'data [u8] {
        self.pdf
    }

    pub(crate) fn complete(&self) -> bool {
        self.cache
            .complete
            .get_or_init(|| complete_revision(self.pdf))
            .is_some()
    }

    fn draft(&self) -> bool {
        self.cache.draft
    }

    pub(crate) fn index(&self) -> Outcome<RevisionIndex<'_>> {
        let (_, located) = self.located();
        let Located { structure, .. } = located.map_err(|unreadable| unreadable.failure.clone())?;
        Ok(RevisionIndex {
            pdf: self.pdf,
            structure,
        })
    }

    fn located(&self) -> (Option<Scanned>, Result<&Located, &Unreadable>) {
        let mut scanned = None;
        let located = self.cache.structure.get_or_init(|| {
            let read = |end: usize| -> Result<(Scanned, Located), Unreadable> {
                let (scan, structure) = read_structure(self.pdf.get(..end).unwrap_or_default())?;
                Ok((
                    scan,
                    Located {
                        end,
                        structure,
                        unread_tail: None,
                    },
                ))
            };
            let (scan, found) = read(self.pdf.len()).or_else(|original| {
                let Some(end) = final_eof_end(self.pdf).filter(|end| *end < self.pdf.len()) else {
                    return Err(original);
                };
                let (scan, mut found) = read(end)?;
                found.unread_tail = Some(original.reason);
                Ok((scan, found))
            })?;
            scanned = Some(scan);
            Ok(found)
        });
        (scanned, located.as_ref())
    }

    #[must_use]
    #[inline]
    pub fn new(pdf: &'data [u8]) -> Self {
        Self {
            pdf,
            cache: Rc::default(),
        }
    }

    fn remember(&self, position: usize, step: Rc<changes::Step>) {
        self.cache.steps.borrow_mut().push((position, step));
    }

    pub(crate) fn single_revision(&self) -> bool {
        *self
            .cache
            .complete
            .get_or_init(|| complete_revision(self.pdf))
            == Some(true)
    }

    fn step(&self, position: usize) -> Option<Rc<changes::Step>> {
        self.cache
            .steps
            .borrow()
            .iter()
            .find(|(found, _)| *found == position)
            .map(|(_, step)| Rc::clone(step))
    }

    pub(crate) fn verification(&self) -> &Report {
        self.cache
            .verification
            .get_or_init(|| match verification(self) {
                Ok((dictionaries, failure)) => Report {
                    dictionaries,
                    failure,
                    flags: ScanFlags::default(),
                },
                Err(reason) => Report {
                    dictionaries: Vec::new(),
                    failure: Some(reason),
                    flags: ScanFlags::default(),
                },
            })
    }
}

#[derive(Debug)]
pub(crate) struct RevisionIndex<'data> {
    pdf: &'data [u8],
    structure: &'data Structure,
}

impl<'data> RevisionIndex<'data> {
    pub(crate) fn contains_end(&self, end: usize) -> bool {
        end <= self.pdf.len() && self.structure.terminal_for_range(self.pdf, end).is_some()
    }

    pub(crate) fn current(&self) -> &'data [u8] {
        let end = self
            .structure
            .terminals
            .last()
            .map_or(0, |terminal| terminal.end(self.pdf));
        self.pdf.get(..end).unwrap_or_default()
    }

    fn defines(&self, key: Key, offset: u64) -> bool {
        let mut scanner = Scanner::new(self.pdf, Mode::Revisions, None);
        usize::try_from(offset).is_ok_and(|start| {
            scanner.pos = start;
            scanner.skip_ws_comments();
            scanner.header() == Some(key)
        })
    }

    pub(crate) fn ends(&self) -> Vec<usize> {
        self.structure
            .terminals
            .iter()
            .map(|terminal| terminal.end(self.pdf))
            .collect()
    }
}

impl Terminal {
    fn end(self, pdf: &[u8]) -> usize {
        let tail = pdf.get(self.eof_end..).unwrap_or_default();
        let extra = if tail.starts_with(b"\r\n") {
            2
        } else {
            usize::from(tail.starts_with(b"\r") || tail.starts_with(b"\n"))
        };
        self.eof_end.saturating_add(extra)
    }
}

pub fn contains_signature(pdf: &[u8]) -> Outcome<bool> {
    let report = analyze(pdf, Analysis::Dictionaries);
    if let Some(reason) = report.failure {
        return Err(index_reason(reason));
    }
    if report.flags.limit {
        return Err(index_reason(Reason::TraversalBudget));
    }
    Ok(!report.dictionaries.is_empty() || holds_signature_value(pdf))
}

fn holds_signature_value(pdf: &[u8]) -> bool {
    Document::open(pdf, &Limits::default())
        .and_then(|document| has_signature_value(&document))
        .unwrap_or(false)
}

#[must_use]
pub fn analyze(pdf: &[u8], analysis: Analysis) -> Report {
    DocumentRevisions::new(pdf).analyze(analysis)
}

#[expect(
    clippy::module_name_repetitions,
    reason = "the internal ABI retains the existing PDF operation names"
)]
#[must_use]
pub fn revision_complete(pdf: &[u8], end: usize) -> bool {
    if end == 0 || end > pdf.len() {
        return false;
    }
    pdf.get(..end).and_then(complete_revision).is_some()
}

fn complete_revision(prefix: &[u8]) -> Option<bool> {
    let index = NumberIndex::build(prefix);
    if index.failure.is_some() || index.first_offsets.len() > MAX_INDIRECT_VALUES {
        return None;
    }
    let mut scanner = Scanner::new(prefix, Mode::Revisions, None);
    scanner.own = index.snapshot();
    if scanner.main_loop().is_err() {
        return None;
    }
    let structure = finish_structure(scanner);
    let &terminal = structure.terminals.last()?;
    let trailing_whitespace = prefix
        .get(terminal.eof_end..)
        .unwrap_or_default()
        .iter()
        .all(|&byte| is_whitespace(byte));
    if !trailing_whitespace || !structure.chain_complete(terminal) {
        return None;
    }
    if !Document::open(prefix, &Limits::default())
        .and_then(|document| document.catalog())
        .is_ok_and(|catalog| catalog.is_some())
    {
        return None;
    }
    Some(
        structure.terminals.len() == 1
            && structure.sources.len() == 1
            && terminal.end(prefix) == prefix.len(),
    )
}

fn repeats<'key>(keys: impl Iterator<Item = &'key [u8]>) -> bool {
    let mut sorted: Vec<&[u8]> = keys.collect();
    sort_total(&mut sorted, &Ord::cmp);
    sorted
        .iter()
        .zip(sorted.iter().skip(1))
        .any(|(key, next)| key == next)
}

fn read_structure(pdf: &[u8]) -> Result<(Scanned, Structure), Unreadable> {
    let (scan, revisions) = dictionary_scan(pdf)?;
    if scan.flags.stream_failed || scan.flags.stream_uncertain {
        return Err(Reason::StreamEnd.into());
    }
    let mut scanner = Scanner::new(pdf, Mode::Revisions, revisions.as_ref());
    scanner.own.clone_from(&scan.numbers);
    scanner
        .main_loop()
        .map_err(|_cause| Reason::RevisionStructure)?;
    let mut structure = finish_structure(scanner);
    hydrate(pdf, &mut structure)?;
    validate_structure(&structure, pdf).map_err(|failure| Unreadable {
        failure,
        reason: Reason::RevisionStructure,
    })?;
    Ok(((scan, revisions), structure))
}

fn index_reason(reason: Reason) -> Failure {
    let label = match reason {
        Reason::StreamEnd => {
            return Failure::invalid("could not bound a stream when reading PDF revisions");
        }
        Reason::RevisionStructure => {
            return Failure::invalid("could not parse PDF revision structure");
        }
        Reason::CrossReferenceStream => {
            return Failure::invalid("could not read PDF cross-references: CrossReferenceStream");
        }
        Reason::DictionaryParse => "could not parse PDF revisions: DictionaryParse",
        Reason::IndirectLengths => "could not parse PDF revisions: IndirectLengths",
        Reason::InvalidByteRange => "could not parse PDF revisions: InvalidByteRange",
        Reason::LengthBudget => "could not parse PDF revisions: LengthBudget",
        Reason::ObjectStream => "could not parse PDF revisions: ObjectStream",
        Reason::RevisionLengths => "could not parse PDF revisions: RevisionLengths",
        Reason::TraversalBudget => "could not parse PDF revisions: TraversalBudget",
    };
    Failure::invalid(label)
}

fn validate_structure(structure: &Structure, pdf: &[u8]) -> Outcome<()> {
    if structure.terminals.is_empty()
        || !structure
            .terminals
            .iter()
            .all(|terminal| structure.chain_complete(*terminal))
    {
        let shift = header_shift(pdf);
        if shift > 0
            && structure.terminals.iter().any(|terminal| {
                usize::try_from(terminal.xref_offset).is_ok_and(|offset| {
                    structure.source(offset).is_none()
                        && structure
                            .usable(offset.saturating_add(shift), *terminal)
                            .is_some()
                })
            })
        {
            return Err(Failure::new(
                FailureCode::DamagedXref,
                "PDF cross-references are displaced by bytes before the header",
            ));
        }
        return Err(Failure::invalid("incomplete PDF revision chain"));
    }
    Ok(())
}

fn byte_range_values(value: &Value) -> Option<[f64; 4]> {
    let [a, b, c, d] = value.as_array()? else {
        return None;
    };
    let mut values = [0.0_f64; 4];
    for (slot, item) in values.iter_mut().zip([a, b, c, d]) {
        let number = item.as_number()?;
        let _: i64 = safe_integer(number).filter(|integer| *integer >= 0)?;
        *slot = number;
    }
    Some(values)
}

fn decode_name(raw: &[u8]) -> Vec<u8> {
    if !raw.contains(&b'#') {
        return raw.to_vec();
    }
    let mut out = Vec::with_capacity(raw.len());
    let mut index = 0_usize;
    while let Some(&byte) = raw.get(index) {
        let high = raw
            .get(index.saturating_add(1))
            .copied()
            .and_then(hex_value);
        let low = raw
            .get(index.saturating_add(2))
            .copied()
            .and_then(hex_value);
        if byte == b'#'
            && let (Some(first), Some(second)) = (high, low)
        {
            out.push((first << 4_i32) | second);
            index = index.saturating_add(3);
        } else {
            out.push(byte);
            index = index.saturating_add(1);
        }
    }
    out
}

fn decode_object_stream(dict: &Value, raw: &[u8]) -> Option<Vec<u8>> {
    let mut converted = Dict::default();
    for key in [b"Filter".as_slice(), b"DecodeParms".as_slice()] {
        if let Some(value) = dict.get(key) {
            converted.insert(key, to_object(value)?);
        }
    }
    filters::decode_stream(&converted, raw, MAX_OBJECT_STREAM_BYTES, None).ok()
}

fn decode_predictor(input: &[u8], expected: usize, predictor: Predictor) -> Option<Vec<u8>> {
    if predictor.kind == 1 {
        return (input.len() == expected).then(|| input.to_vec());
    }
    let row_bytes = predictor.row_bytes()?;
    if expected.checked_rem(row_bytes)? != 0 {
        return None;
    }
    if predictor.kind == 2 {
        if input.len() != expected {
            return None;
        }
        return Some(tiff_predictor(input, expected, row_bytes, predictor));
    }
    let rows = expected.checked_div(row_bytes)?;
    if input.len() != expected.checked_add(rows)? {
        return None;
    }
    let bytes_per_pixel = predictor
        .colors
        .checked_mul(predictor.bits)?
        .checked_add(7)?
        .checked_div(8)?;
    if bytes_per_pixel == 0 {
        return None;
    }
    let mut output = vec![0_u8; expected];
    let mut cursor = 0_usize;
    for row in 0..rows {
        let filter = *input.get(cursor)?;
        cursor = cursor.saturating_add(1);
        if filter > 4
            || (predictor.kind != 15 && usize::from(filter) != predictor.kind.saturating_sub(10))
        {
            return None;
        }
        let row_start = row.saturating_mul(row_bytes);
        for column in 0..row_bytes {
            let encoded = *input.get(cursor)?;
            cursor = cursor.saturating_add(1);
            let at = row_start.saturating_add(column);
            let left = if column >= bytes_per_pixel {
                output
                    .get(at.saturating_sub(bytes_per_pixel))
                    .copied()
                    .unwrap_or(0)
            } else {
                0
            };
            let above = if row > 0 {
                output
                    .get(at.saturating_sub(row_bytes))
                    .copied()
                    .unwrap_or(0)
            } else {
                0
            };
            let upper_left = if row > 0 && column >= bytes_per_pixel {
                output
                    .get(at.saturating_sub(row_bytes).saturating_sub(bytes_per_pixel))
                    .copied()
                    .unwrap_or(0)
            } else {
                0
            };
            if let Some(slot) = output.get_mut(at) {
                *slot = paeth_filter(filter, encoded, left, above, upper_left);
            }
        }
    }
    Some(output)
}

fn dictionary_scan(pdf: &[u8]) -> Result<(SignatureScan, Option<RevisionNumbers>), Reason> {
    let mut initial = Scanner::new(pdf, Mode::Signatures, None);
    if initial.main_loop().is_ok() {
        let scan = finish_signatures(initial);
        if !scan.flags.stream_failed && !scan.flags.stream_uncertain {
            return Ok((scan, None));
        }
    }
    let revisions = revision_numbers(pdf)?;
    let mut fallback = Scanner::new(pdf, Mode::Signatures, Some(&revisions));
    if fallback.main_loop().is_err() {
        return Err(Reason::DictionaryParse);
    }
    let scan = finish_signatures(fallback);
    Ok((scan, Some(revisions)))
}

fn entries_from_stream(stream: &XrefStream, decoded: &[u8]) -> Option<Entries> {
    if decoded.len() != stream.expected_length {
        return None;
    }
    let [type_width, first_width, second_width] = stream.widths;
    let row = type_width
        .saturating_add(first_width)
        .saturating_add(second_width);
    let mut entries: Vec<(u64, Entry)> = Vec::new();
    let mut offset = 0_usize;
    for &(first, count) in &stream.ranges {
        for index in 0..count {
            let kind = if type_width == 0 {
                1
            } else {
                read_field(decoded, offset, type_width)?
            };
            let first_field = read_field(decoded, offset.saturating_add(type_width), first_width)?;
            let second_field = read_field(
                decoded,
                offset
                    .saturating_add(type_width)
                    .saturating_add(first_width),
                second_width,
            )?;
            let number = first
                .checked_add(index)
                .filter(|value| *value <= MAX_SAFE_INTEGER)?;
            let entry = match kind {
                0 => Entry::Free {
                    generation: second_field,
                },
                1 => Entry::Uncompressed {
                    generation: second_field,
                    offset: first_field,
                },
                2 => {
                    if second_field > MAX_OBJECT_STREAM_OBJECTS {
                        return None;
                    }
                    Entry::Compressed {
                        index: second_field,
                        stream: first_field,
                    }
                }
                _ => return None,
            };
            entries.push((number, entry));
            offset = offset.saturating_add(row);
        }
    }
    entries.reverse();
    Some(Entries::first_wins(&entries))
}

fn find(data: &[u8], from: usize, needle: &[u8]) -> Option<usize> {
    let haystack = data.get(from..)?;
    let first = *needle.first()?;
    let mut cursor = 0_usize;
    while let Some(position) = haystack
        .get(cursor..)?
        .iter()
        .position(|&byte| byte == first)
    {
        let at = cursor.saturating_add(position);
        if haystack
            .get(at..)
            .is_some_and(|rest| rest.starts_with(needle))
        {
            return Some(from.saturating_add(at));
        }
        cursor = at.saturating_add(1);
    }
    None
}

fn finish_signatures(scanner: Scanner<'_>) -> SignatureScan {
    let mut scan = scanner.signatures;
    scan.numbers = scanner.own;
    let (ranged, unranged): (Vec<_>, Vec<_>) = mem::take(&mut scan.dictionaries)
        .into_iter()
        .zip(mem::take(&mut scan.anchors))
        .partition(|(dictionary, _)| dictionary.byte_range.is_some());
    (scan.dictionaries, scan.anchors) = ranged.into_iter().chain(unranged).unzip();
    scan
}

fn finish_structure(scanner: Scanner<'_>) -> Structure {
    let mut structure = scanner.structure;
    if structure.pending_table.is_some() {
        structure.valid = false;
    }
    if let Some(marker) = structure.linearized_marker
        && structure
            .terminals
            .first()
            .and_then(|terminal| usize::try_from(terminal.xref_offset).ok())
            .is_none_or(|offset| offset >= marker)
    {
        structure.valid = false;
    }
    structure
}

fn starts_linearized(pdf: &[u8]) -> bool {
    let head = pdf
        .get(..pdf.len().min(LINEARIZATION_WINDOW))
        .unwrap_or_default();
    let Some(start) = find(head, 0, b" obj") else {
        return false;
    };
    let body = head.get(start..).unwrap_or_default();
    let end = find(body, 0, b"endobj").unwrap_or(body.len());
    body.get(..end)
        .is_some_and(|dict| find(dict, 0, b"/Linearized").is_some())
}

fn finite_sum(start: f64, length: f64) -> Option<usize> {
    let total = start + length;
    usize::try_from(safe_integer(total)?).ok()
}

fn hydrate(pdf: &[u8], structure: &mut Structure) -> Result<(), Reason> {
    if structure.limit {
        return Err(Reason::CrossReferenceStream);
    }
    let mut entry_count = structure
        .sources
        .iter()
        .filter(|source| source.kind == SourceKind::Table)
        .map(|source| source.entries.len())
        .fold(0_usize, usize::saturating_add);
    if entry_count > MAX_TOTAL_ENTRIES {
        return Err(Reason::CrossReferenceStream);
    }
    let streams = mem::take(&mut structure.streams);
    for (offset, stream) in &streams {
        let declared = stream
            .ranges
            .iter()
            .map(|(_, count)| usize::try_from(*count).unwrap_or(usize::MAX))
            .fold(0_usize, usize::saturating_add);
        if entry_count.saturating_add(declared) > MAX_TOTAL_ENTRIES {
            return Err(Reason::CrossReferenceStream);
        }
        let entries = xref_stream_entries(pdf, stream).ok_or(Reason::CrossReferenceStream)?;
        entry_count = entry_count.saturating_add(entries.len());
        let source = structure
            .source_mut(*offset)
            .ok_or(Reason::CrossReferenceStream)?;
        source.entries = entries;
    }
    structure.streams = streams;
    let tables: Vec<usize> = structure
        .sources
        .iter()
        .filter(|source| source.kind == SourceKind::Table && source.supplemental.is_some())
        .map(|source| source.offset)
        .collect();
    for offset in tables {
        let Some(source) = structure.source(offset) else {
            continue;
        };
        let supplemental_offset = source
            .supplemental
            .and_then(|value| usize::try_from(value).ok())
            .ok_or(Reason::CrossReferenceStream)?;
        let supplemental = structure
            .source(supplemental_offset)
            .ok_or(Reason::CrossReferenceStream)?;
        if supplemental.kind != SourceKind::Stream
            || supplemental.offset >= source.offset
            || supplemental
                .previous
                .is_some_and(|previous| Some(previous) != source.previous)
        {
            return Err(Reason::CrossReferenceStream);
        }
        let merged = source.entries.overlaid(&supplemental.entries);
        if let Some(target) = structure.source_mut(offset) {
            target.entries = merged;
        }
    }
    Ok(())
}

fn inflate_zlib(encoded: &[u8], max: usize) -> Option<Vec<u8>> {
    let [cmf, flg, ..] = *encoded else {
        return None;
    };
    let header = (u16::from(cmf) << 8_i32) | u16::from(flg);
    if cmf & 0x0f != 8 || cmf >> 4_i32 > 7 || header.rem_euclid(31) != 0 || flg & 0x20 != 0 {
        return None;
    }
    let output = inflate(encoded, max).ok()?;
    let trailer = encoded.get(encoded.len().checked_sub(4)?..)?;
    let expected = u32::from_be_bytes(<[u8; 4]>::try_from(trailer).ok()?);
    (adler32(&output) == expected).then_some(output)
}

const fn is_delimiter(byte: u8) -> bool {
    matches!(
        byte,
        b'(' | b')' | b'<' | b'>' | b'[' | b']' | b'{' | b'}' | b'/' | b'%'
    )
}

fn is_placeholder_array(value: &Value) -> bool {
    let Some([first, second, third, fourth]) = value.as_array() else {
        return false;
    };
    first.as_number().is_some_and(|number| number == 0.0_f64)
        && [second, third, fourth]
            .iter()
            .all(|item| item.is_name(PLACEHOLDER_NAME))
}

const fn is_token_boundary(byte: u8) -> bool {
    is_whitespace(byte) || is_delimiter(byte)
}

const fn is_whitespace(byte: u8) -> bool {
    matches!(byte, 0x00 | 0x09 | 0x0a | 0x0c | 0x0d | 0x20)
}

fn object_stream_references(bytes: &[u8], first: usize, count: u64) -> Option<Vec<(u64, usize)>> {
    let wanted = usize::try_from(count).ok()?.checked_mul(2)?;
    let mut values: Vec<u64> = Vec::with_capacity(wanted.min(1024));
    let mut offset = 0_usize;
    while values.len() < wanted {
        while bytes.get(offset).copied().is_some_and(is_whitespace) {
            offset = offset.saturating_add(1);
        }
        if bytes.get(offset) == Some(&b'%') {
            if offset >= first {
                return None;
            }
            while offset < first && !matches!(bytes.get(offset), Some(b'\n' | b'\r')) {
                offset = offset.saturating_add(1);
            }
            continue;
        }
        if offset >= first || !bytes.get(offset).is_some_and(u8::is_ascii_digit) {
            return None;
        }
        let mut value = 0_u64;
        while let Some(&digit) = bytes.get(offset).filter(|byte| byte.is_ascii_digit()) {
            value = value
                .checked_mul(10)?
                .checked_add(u64::from(digit.saturating_sub(b'0')))?;
            if value > MAX_SAFE_INTEGER {
                return None;
            }
            offset = offset.saturating_add(1);
        }
        values.push(value);
    }
    while offset < first && bytes.get(offset).copied().is_some_and(is_whitespace) {
        offset = offset.saturating_add(1);
    }
    if offset != first {
        return None;
    }
    let mut references: Vec<(u64, usize)> = Vec::with_capacity(values.len().saturating_div(2));
    let mut previous: Option<u64> = None;
    let (pairs, _) = values.as_chunks::<2>();
    for &[number, relative] in pairs {
        if previous.is_some_and(|last| relative <= last) {
            return None;
        }
        previous = Some(relative);
        references.push((number, usize::try_from(relative).ok()?));
    }
    let mut numbers: Vec<u64> = references.iter().map(|(number, _)| *number).collect();
    sort_total(&mut numbers, &Ord::cmp);
    if numbers.windows(2).any(|pair| pair.first() == pair.get(1)) {
        return None;
    }
    Some(references)
}

fn parse_js_number(lexeme: &[u8]) -> Option<f64> {
    let (negative, unsigned) = match lexeme.split_first() {
        Some((b'-', rest)) => (true, rest),
        Some((b'+', rest)) => (false, rest),
        _ => (false, lexeme),
    };
    let mut whole = 0.0_f64;
    let mut fraction = 0.0_f64;
    let mut scale = 1.0_f64;
    let mut digits = 0_usize;
    let mut dotted = false;
    for &byte in unsigned {
        match byte {
            b'.' if !dotted => dotted = true,
            b'0'..=b'9' => {
                let digit = f64::from(byte.saturating_sub(b'0'));
                digits = digits.saturating_add(1);
                if dotted {
                    if scale < 1e300_f64 {
                        scale *= 10.0_f64;
                        fraction = fraction * 10.0_f64 + digit;
                    }
                } else {
                    whole = whole * 10.0_f64 + digit;
                }
            }
            _ => return None,
        }
    }
    if digits == 0 {
        return None;
    }
    let magnitude = whole + fraction / scale;
    let value = if negative { -magnitude } else { magnitude };
    value.is_finite().then_some(value)
}

fn previous_offset(dict: &Value) -> Option<i64> {
    dict.get(b"Prev").and_then(Value::safe_integer)
}

fn read_field(decoded: &[u8], offset: usize, width: usize) -> Option<u64> {
    let mut value = 0_u64;
    for index in 0..width {
        let byte = *decoded.get(offset.saturating_add(index))?;
        value = value.checked_mul(256)?.checked_add(u64::from(byte))?;
        if value > MAX_SAFE_INTEGER {
            return None;
        }
    }
    Some(value)
}

fn reference_part(value: f64) -> u64 {
    safe_integer(value)
        .and_then(|integer| u64::try_from(integer).ok())
        .unwrap_or(u64::MAX)
}

fn revision_numbers(pdf: &[u8]) -> Result<RevisionNumbers, Reason> {
    let mut scanner = Scanner::new(pdf, Mode::Revisions, None);
    if scanner.main_loop().is_err() {
        return Err(Reason::RevisionLengths);
    }
    let structure = finish_structure(scanner);
    if structure.limit || structure.terminals.is_empty() {
        return Err(Reason::RevisionLengths);
    }
    let index = NumberIndex::build(pdf);
    let mut eof_ends = Vec::with_capacity(structure.terminals.len());
    for terminal in &structure.terminals {
        if index
            .failure
            .is_some_and(|failed| failed < terminal.eof_end)
        {
            return Err(Reason::IndirectLengths);
        }
        if index.distinct_before(terminal.eof_end) > MAX_INDIRECT_VALUES {
            return Err(Reason::LengthBudget);
        }
        eof_ends.push(terminal.eof_end);
    }
    Ok(RevisionNumbers { eof_ends, index })
}

fn safe_integer(value: f64) -> Option<i64> {
    (value.is_finite() && value.fract() == 0.0 && value.abs() <= u64_to_f64(MAX_SAFE_INTEGER))
        .then(|| f64_to_i64(value))
}

const fn span(field: &Field) -> FieldSpan {
    FieldSpan {
        key_start: field.key_start,
        value_end: field.value_end,
        value_start: field.value_start,
    }
}

#[inline(never)]
fn place(positions: &mut HashMap<[u64; 2], u32>, key: [u64; 2]) -> usize {
    let next = u32::try_from(positions.len()).unwrap_or(u32::MAX);
    widen(*positions.entry(key).or_insert(next))
}

#[inline(never)]
fn position(positions: &HashMap<[u64; 2], u32>, key: [u64; 2]) -> Option<u32> {
    positions.get(&key).copied()
}

fn sequence(position: usize) -> u64 {
    u64::try_from(position).unwrap_or(u64::MAX)
}

fn stream_end(start: usize, length: f64, size: usize) -> Option<usize> {
    let value = usize::try_from(safe_integer(length).filter(|integer| *integer >= 0)?).ok()?;
    let end = start.checked_add(value)?;
    (end <= size).then_some(end)
}

fn tiff_predictor(
    input: &[u8],
    expected: usize,
    row_bytes: usize,
    predictor: Predictor,
) -> Vec<u8> {
    let mut output = input.to_vec();
    let samples = predictor.colors.saturating_mul(predictor.columns);
    let bits = predictor.bits;
    let rows = expected.checked_div(row_bytes).unwrap_or(0);
    let read_bits = |buffer: &[u8], bit_offset: usize| -> u32 {
        let mut value = 0_u32;
        for bit in 0..bits {
            let absolute = bit_offset.saturating_add(bit);
            let byte = buffer.get(absolute >> 3_i32).copied().unwrap_or(0);
            let shift = 7_usize.saturating_sub(absolute & 7);
            value = (value << 1_i32) | u32::from((byte >> shift) & 1);
        }
        value
    };
    for row in 0..rows {
        let row_bit = row.saturating_mul(row_bytes).saturating_mul(8);
        for sample in predictor.colors..samples {
            let bit_offset = row_bit.saturating_add(sample.saturating_mul(bits));
            let previous_offset = bit_offset.saturating_sub(predictor.colors.saturating_mul(bits));
            let encoded = read_bits(input, bit_offset);
            let previous = read_bits(&output, previous_offset);
            let mask = if bits >= 32 {
                u32::MAX
            } else {
                (1_u32 << bits).wrapping_sub(1)
            };
            let value = encoded.wrapping_add(previous) & mask;
            for bit in 0..bits {
                let absolute = bit_offset.saturating_add(bit);
                let shift = 7_usize.saturating_sub(absolute & 7);
                let set = (value >> (bits.saturating_sub(bit).saturating_sub(1))) & 1 == 1;
                if let Some(slot) = output.get_mut(absolute >> 3_i32) {
                    if set {
                        *slot |= 1 << shift;
                    } else {
                        *slot &= !(1 << shift);
                    }
                }
            }
        }
    }
    output
}

fn to_object(value: &Value) -> Option<Object> {
    Some(match value {
        Value::Name(name) => Object::Name(name.clone()),
        Value::Null => Object::Null,
        Value::Number(number) => {
            safe_integer(*number).map_or(Object::Real(*number), Object::Integer)
        }
        Value::Array(items) => {
            Object::Array(items.iter().map(to_object).collect::<Option<Vec<_>>>()?)
        }
        Value::Dict(fields) => {
            let mut dict = Dict::default();
            for field in fields {
                dict.insert(&field.key, to_object(&field.value)?);
            }
            Object::Dict(dict)
        }
        Value::Bool | Value::Ref(_) | Value::Text => return None,
    })
}

fn verification(
    document: &DocumentRevisions<'_>,
) -> Result<(Vec<SignatureDictionary>, Option<Reason>), Reason> {
    let (fresh, located) = document.located();
    let Located {
        end,
        structure,
        unread_tail,
    } = located.map_err(|unreadable| unreadable.reason)?;
    let pdf = document.pdf.get(..*end).unwrap_or_default();
    let (scan, revisions) = match fresh {
        Some(scanned) => scanned,
        None => dictionary_scan(pdf)?,
    };
    if scan.flags.limit {
        return Err(Reason::TraversalBudget);
    }
    let mut resolver = Resolver {
        budget: 0,
        chain: Vec::new(),
        decoded: Keyed::default(),
        decompressed: 0,
        definitions: &scan.definitions,
        parsed: Keyed::default(),
        pdf,
        resolutions: 0,
        revisions: revisions.as_ref(),
        terminal: Terminal::default(),
    };
    let covered: Vec<Option<Terminal>> = scan
        .dictionaries
        .iter()
        .map(|dictionary| {
            let [_, _, start, length] = dictionary.byte_range_values?;
            let range_end = finite_sum(start, length).filter(|sum| *sum <= pdf.len())?;
            structure.terminal_for_range(pdf, range_end)
        })
        .collect();
    let mut bound: Vec<Option<(Reached, bool)>> = vec![None; scan.dictionaries.len()];
    let mut unscanned: Vec<Reached> = Vec::new();
    for &terminal in &structure.terminals {
        for reached in reachable_signatures(&mut resolver, structure, terminal)? {
            let position = reached
                .anchor
                .and_then(|anchor| scan.anchors.iter().position(|found| *found == anchor));
            let Some((slot, range)) =
                position.and_then(|at| Some((bound.get_mut(at)?, covered.get(at)?)))
            else {
                if !unscanned.contains(&reached) {
                    unscanned.push(reached);
                }
                continue;
            };
            let covers = *range == Some(terminal);
            let known = slot.as_ref().is_some_and(|(_, covering)| *covering);
            let usage_rights = reached.usage_rights
                && slot
                    .as_ref()
                    .is_none_or(|(previous, _)| previous.usage_rights);
            *slot = Some((
                Reached {
                    usage_rights,
                    ..reached
                },
                covers || known,
            ));
        }
    }
    let (mut signatures, mut invalid) = (Vec::new(), Vec::new());
    for (mut dictionary, state) in scan.dictionaries.into_iter().zip(bound) {
        let Some((reached, covers)) = state else {
            continue;
        };
        dictionary.sub_filter = dictionary.sub_filter.or(reached.sub_filter);
        dictionary.usage_rights = reached.usage_rights;
        if covers {
            signatures.push(dictionary);
        } else {
            invalid.push(dictionary);
        }
    }
    invalid.extend(unscanned.into_iter().map(|reached| SignatureDictionary {
        byte_range: None,
        byte_range_values: None,
        contents: None,
        generation: reached.key.generation,
        number: reached.key.number,
        object_start: 0,
        sub_filter: reached.sub_filter,
        timestamp: false,
        unsigned_placeholder: false,
        usage_rights: reached.usage_rights,
    }));
    let failure = invalid
        .iter()
        .any(|dictionary| !dictionary.usage_rights)
        .then_some(Reason::InvalidByteRange);
    signatures.append(&mut invalid);
    match unread_tail {
        Some(reason) if signatures.iter().all(|dictionary| dictionary.usage_rights) => Err(*reason),
        _ => Ok((signatures, failure)),
    }
}

fn reachable_signatures<'ctx>(
    resolver: &mut Resolver<'ctx>,
    structure: &'ctx Structure,
    terminal: Terminal,
) -> Result<Vec<Reached>, Reason> {
    resolver.budget = MAX_REVISION_WORK;
    resolver.resolutions = 0;
    resolver.terminal = terminal;
    resolver.chain = structure.chain(terminal).ok_or(Reason::RevisionStructure)?;
    let root = resolver
        .chain
        .iter()
        .find_map(|source| source.root.as_ref())
        .ok_or(Reason::RevisionStructure)?;
    let (key, catalog) = resolver.follow(root)?;
    let owner = key.ok_or(Reason::RevisionStructure)?;
    if catalog.as_dict().is_none() {
        return Err(Reason::RevisionStructure);
    }
    let mut walk = Reachability {
        reached: Vec::new(),
        resolver,
        traversed: 0,
        visited: KeySet::default(),
    };
    if let Some(value) = catalog.get(b"AcroForm") {
        let (form_key, form) = walk.resolver.follow(value)?;
        if let Some(fields) = form.get(b"Fields") {
            let (fields_key, list) = walk.resolver.follow(fields)?;
            for field in list.as_array().unwrap_or_default() {
                walk.visit(
                    field,
                    fields_key.or(form_key).unwrap_or(owner),
                    FieldParent {
                        signature: false,
                        value: None,
                    },
                    0,
                )?;
            }
        }
    }
    if let Some(value) = catalog.get(b"Perms") {
        let (perms_key, permissions) = walk.resolver.follow(value)?;
        for (entry, purpose) in [
            (b"DocMDP".as_slice(), Purpose::Signature),
            (b"UR3", Purpose::UsageRights),
        ] {
            if let Some(signature) = permissions.get(entry) {
                walk.reach(signature, perms_key.unwrap_or(owner), purpose)?;
            }
        }
    }
    Ok(walk.reached)
}

fn xref_predictor(expected: usize, parameters: Option<&Value>) -> Option<(Predictor, usize)> {
    let read = |key: &[u8], fallback: i64| -> Option<i64> {
        match parameters.and_then(|dict| dict.get(key)) {
            Some(Value::Number(number)) => safe_integer(*number),
            _ => Some(fallback),
        }
    };
    let predictor = read(b"Predictor", 1)?;
    let colors = read(b"Colors", 1)?;
    let columns = read(b"Columns", 1)?;
    let bits = read(b"BitsPerComponent", 8)?;
    if colors <= 0 || columns <= 0 || !matches!(bits, 1 | 2 | 4 | 8 | 16) {
        return None;
    }
    let config = Predictor {
        bits: usize::try_from(bits).ok()?,
        colors: usize::try_from(colors).ok()?,
        columns: usize::try_from(columns).ok()?,
        kind: usize::try_from(predictor).ok()?,
    };
    if predictor == 1 || predictor == 2 {
        return Some((config, expected));
    }
    if !(10..=15).contains(&predictor) {
        return None;
    }
    let row_bytes = config.row_bytes()?;
    if expected.checked_rem(row_bytes)? != 0 {
        return None;
    }
    let maximum = expected.checked_add(expected.checked_div(row_bytes)?)?;
    (maximum <= MAX_XREF_STREAM_BYTES).then_some((config, maximum))
}

fn xref_stream_definition(dict: &Value, start: usize, end: usize) -> Option<XrefStream> {
    if end.saturating_sub(start) > MAX_XREF_STREAM_BYTES {
        return None;
    }
    let [w0, w1, w2] = dict.get(b"W")?.as_array()? else {
        return None;
    };
    let mut widths = [0_usize; 3];
    for (slot, item) in widths.iter_mut().zip([w0, w1, w2]) {
        let width = safe_integer(item.as_number()?)?;
        if !(0..=8).contains(&width) {
            return None;
        }
        *slot = usize::try_from(width).ok()?;
    }
    let row = widths.iter().copied().fold(0_usize, usize::saturating_add);
    if row == 0 {
        return None;
    }
    let mut ranges: Vec<(u64, u64)> = Vec::new();
    if let Some(Value::Array(items)) = dict.get(b"Index") {
        let (pairs, rest) = items.as_chunks::<2>();
        if !rest.is_empty() {
            return None;
        }
        for [first, count] in pairs {
            let first_value = u64::try_from(safe_integer(first.as_number()?)?).ok()?;
            let count_value = u64::try_from(safe_integer(count.as_number()?)?).ok()?;
            ranges.push((first_value, count_value));
        }
    } else {
        let size = u64::try_from(safe_integer(dict.get(b"Size")?.as_number()?)?).ok()?;
        ranges.push((0, size));
    }
    let mut entry_count = 0_u64;
    for &(_, count) in &ranges {
        entry_count = entry_count.checked_add(count)?;
        if entry_count > MAX_XREF_ENTRIES {
            return None;
        }
    }
    let expected_length = usize::try_from(entry_count).ok()?.checked_mul(row)?;
    if expected_length > MAX_XREF_STREAM_BYTES {
        return None;
    }
    Some(XrefStream {
        dict: dict.clone(),
        end,
        expected_length,
        ranges,
        start,
        widths,
    })
}

fn xref_stream_entries(pdf: &[u8], stream: &XrefStream) -> Option<Entries> {
    let filter = stream.dict.get(b"Filter");
    let parms = stream.dict.get(b"DecodeParms");
    let parameters: Option<&Value> = match filter {
        None if parms.is_some() => return None,
        None => None,
        Some(value) if value.is_name(b"FlateDecode") => match parms {
            None | Some(Value::Null) => None,
            Some(dict @ Value::Dict(_)) => Some(dict),
            Some(_) => return None,
        },
        Some(Value::Array(items)) if matches!(items.as_slice(), [only] if only.is_name(b"FlateDecode")) => {
            match parms {
                None => None,
                Some(Value::Array(entries)) => match entries.as_slice() {
                    [Value::Null] => None,
                    [dict @ Value::Dict(_)] => Some(dict),
                    _ => return None,
                },
                Some(_) => return None,
            }
        }
        Some(_) => return None,
    };
    let (predictor, maximum) = xref_predictor(stream.expected_length, parameters)?;
    let encoded = pdf.get(stream.start..stream.end)?;
    let decoded = if filter.is_none() {
        encoded.to_vec()
    } else {
        inflate_zlib(encoded, maximum)?
    };
    let predicted = decode_predictor(&decoded, stream.expected_length, predictor)?;
    entries_from_stream(stream, &predicted)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::deflate::zlib_compress;
    use crate::filters::decode_stream;
    use core::fmt::Write as _;
    use core::iter;

    const FAKE_BYTE_RANGE: &str = "/ByteRange [0 0 0 0]";

    #[derive(Clone, Copy)]
    enum Fixture {
        Malformed,
        Valid,
    }

    struct RawSignature {
        byte_range_text: String,
        pdf: Vec<u8>,
        xref_offset: usize,
    }

    fn padded(values: [usize; 4]) -> String {
        format!(
            "[{:010} {:010} {:010} {:010}]",
            values[0], values[1], values[2], values[3]
        )
    }

    fn render_raw(
        kind: &str,
        byte_range_text: &str,
        field_body: &str,
        unindexed: &[(u32, &str)],
    ) -> (String, usize) {
        let stream_contents = "binary\nendstream fake\nstream payload";
        let objects: Vec<(u32, String)> = vec![
            (
                1,
                "<< /Type /Catalog /Pages 2 0 R /AcroForm 3 0 R >>".to_owned(),
            ),
            (2, "<< /Type /Pages /Kids [4 0 R] /Count 1 >>".to_owned()),
            (3, "<< /Fields [6 0 R] >>".to_owned()),
            (
                4,
                "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] /Contents 7 0 R >>"
                    .to_owned(),
            ),
            (6, field_body.to_owned()),
            (
                7,
                format!("<< /Length 5 0 R >>\nstream\n{stream_contents}\nendstream"),
            ),
            (
                8,
                format!("<< /Type /{kind} /ByteRange {byte_range_text} /Contents <00> >>"),
            ),
            (5, stream_contents.len().to_string()),
        ];
        let mut source = String::from("%PDF-1.7\n");
        let mut offsets = [None; 9];
        for (number, body) in &objects {
            offsets[usize::try_from(*number).unwrap()] = Some(source.len());
            write!(source, "{number} 0 obj\n{body}\nendobj\n").unwrap();
        }
        for (number, body) in unindexed {
            write!(source, "{number} 0 obj\n{body}\nendobj\n").unwrap();
        }
        let xref_offset = source.len();
        source.push_str("xref\n0 9\n0000000000 65535 f \n");
        for offset in offsets.iter().skip(1) {
            match offset {
                Some(value) => writeln!(source, "{value:010} 00000 n ").unwrap(),
                None => source.push_str("0000000000 00000 f \n"),
            }
        }
        write!(
            source,
            "trailer\n<< /Size 9 /Root 1 0 R >>\nstartxref\n{xref_offset}\n%%EOF"
        )
        .unwrap();
        (source, xref_offset)
    }

    fn raw_signature_with(
        kind: &str,
        format: fn([usize; 4]) -> String,
        field_body: &str,
        unindexed: &[(u32, &str)],
    ) -> RawSignature {
        let (template, _) = render_raw(kind, &format([0, 0, 0, 0]), field_body, unindexed);
        let contents_start = template
            .find("/Contents <")
            .unwrap()
            .saturating_add("/Contents ".len());
        let contents_end = contents_start.saturating_add(4);
        let byte_range_text = format([
            0,
            contents_start,
            contents_end,
            template.len().saturating_sub(contents_end),
        ]);
        let (source, xref_offset) = render_raw(kind, &byte_range_text, field_body, unindexed);
        RawSignature {
            byte_range_text,
            pdf: source.into_bytes(),
            xref_offset,
        }
    }

    fn raw_signature() -> RawSignature {
        raw_signature_with("Sig", padded, "<< /FT /Sig /V 8 0 R >>", &[])
    }

    fn verify(pdf: &[u8]) -> Report {
        analyze(pdf, Analysis::Verification)
    }

    fn scan(pdf: &[u8]) -> Report {
        analyze(pdf, Analysis::Scan)
    }

    fn has_byte_range(report: &Report) -> bool {
        report.flags.parse_failed
            || report.flags.stream_failed
            || report.flags.stream_uncertain
            || report
                .dictionaries
                .iter()
                .any(|item| item.byte_range.is_some())
    }

    fn has_dictionary(report: &Report) -> bool {
        report.flags.parse_failed
            || report.flags.stream_failed
            || report.flags.stream_uncertain
            || !report.dictionaries.is_empty()
    }

    fn regular(report: &Report) -> usize {
        report
            .dictionaries
            .iter()
            .filter(|item| !item.timestamp && item.byte_range.is_some())
            .count()
    }

    fn entry(kind: u8, first: usize, second: u16) -> [u8; 7] {
        let first_bytes = u32::try_from(first).unwrap().to_be_bytes();
        let second_bytes = second.to_be_bytes();
        [
            kind,
            first_bytes[0],
            first_bytes[1],
            first_bytes[2],
            first_bytes[3],
            second_bytes[0],
            second_bytes[1],
        ]
    }

    fn base_objects(byte_range_text: &str) -> Vec<(u32, String)> {
        vec![
            (
                1,
                "<< /Type /Catalog /Pages 2 0 R /AcroForm 3 0 R >>".to_owned(),
            ),
            (2, "<< /Type /Pages /Kids [4 0 R] /Count 1 >>".to_owned()),
            (3, "<< /Fields [6 0 R] >>".to_owned()),
            (
                4,
                "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] /Contents 7 0 R >>"
                    .to_owned(),
            ),
            (5, "3".to_owned()),
            (6, "<< /FT /Sig /V 8 0 R >>".to_owned()),
            (7, "<< /Length 5 0 R >>\nstream\nq\nQ\nendstream".to_owned()),
            (
                8,
                format!("<< /Type /Sig /ByteRange {byte_range_text} /Contents <00> >>"),
            ),
        ]
    }

    fn with_byte_range<F>(render: F) -> Vec<u8>
    where
        F: Fn(&str) -> Vec<u8>,
    {
        let template = render(&padded([0, 0, 0, 0]));
        let needle = b"/Contents <";
        let contents_start = template
            .windows(needle.len())
            .position(|window| window == needle)
            .unwrap()
            .saturating_add("/Contents ".len());
        let contents_end = contents_start.saturating_add(4);
        render(&padded([
            0,
            contents_start,
            contents_end,
            template.len().saturating_sub(contents_end),
        ]))
    }

    fn xref_stream_pdf(encoding: &str) -> Vec<u8> {
        with_byte_range(|byte_range_text| {
            let mut prefix = b"%PDF-1.7\n".to_vec();
            let mut offsets = [0_usize; 10];
            for (number, body) in base_objects(byte_range_text) {
                offsets[usize::try_from(number).unwrap()] = prefix.len();
                prefix.extend_from_slice(format!("{number} 0 obj\n{body}\nendobj\n").as_bytes());
            }
            let xref_offset = prefix.len();
            let mut entries = Vec::new();
            entries.extend_from_slice(&entry(0, 0, u16::MAX));
            for offset in offsets.iter().take(9).skip(1) {
                entries.extend_from_slice(&entry(1, *offset, 0));
            }
            entries.extend_from_slice(&entry(1, xref_offset, 0));
            let (encoded, filter) = match encoding {
                "plain" => (entries.clone(), String::new()),
                "scalar" => (zlib_compress(&entries), "/Filter /FlateDecode".to_owned()),
                "array" => (zlib_compress(&entries), "/Filter [/FlateDecode]".to_owned()),
                "predictor" => {
                    let mut predicted = Vec::new();
                    for (row, chunk) in entries.chunks(7).enumerate() {
                        predicted.push(2);
                        for (column, byte) in chunk.iter().enumerate() {
                            let above = if row == 0 {
                                0
                            } else {
                                entries[(row.saturating_sub(1))
                                    .saturating_mul(7)
                                    .saturating_add(column)]
                            };
                            predicted.push(byte.wrapping_sub(above));
                        }
                    }
                    (
                        zlib_compress(&predicted),
                        "/Filter [/FlateDecode] /DecodeParms [<< /Predictor 12 /Columns 7 >>]"
                            .to_owned(),
                    )
                }
                "malformed-predictor" => (
                    zlib_compress(&entries),
                    "/Filter [/FlateDecode] /DecodeParms [<< /Predictor 12 /Columns 7 >>]"
                        .to_owned(),
                ),
                _ => (entries.clone(), "/Filter /LZWDecode".to_owned()),
            };
            prefix.extend_from_slice(
                format!(
                    "9 0 obj\n<< /Type /XRef /Size 10 /Root 1 0 R /W [1 4 2] /Index [0 10] {filter} /Length {} >>\nstream\n",
                    encoded.len()
                )
                .as_bytes(),
            );
            prefix.extend_from_slice(&encoded);
            prefix.extend_from_slice(
                format!("\nendstream\nendobj\nstartxref\n{xref_offset}\n%%EOF").as_bytes(),
            );
            prefix
        })
    }

    #[test]
    fn single_revision_proof_requires_one_unambiguous_terminal_and_source() {
        for encoding in ["plain", "scalar", "array", "predictor"] {
            let pdf = xref_stream_pdf(encoding);
            assert!(DocumentRevisions::new(&pdf).single_revision(), "{encoding}");
        }
        let RawSignature {
            pdf, xref_offset, ..
        } = raw_signature();
        assert!(DocumentRevisions::new(&pdf).single_revision());
        let mut two_terminals = pdf;
        two_terminals.extend_from_slice(format!("\nstartxref\n{xref_offset}\n%%EOF\n").as_bytes());
        assert!(DocumentRevisions::new(&two_terminals).complete());
        assert!(!DocumentRevisions::new(&two_terminals).single_revision());
        let (source, _) = render_raw(
            "Sig",
            &padded([0, 0, 0, 0]),
            "<< /FT /Sig /V 8 0 R >>",
            &[(100, "(startxref\n12\n%%EOF)")],
        );
        assert!(DocumentRevisions::new(source.as_bytes()).single_revision());
    }

    #[test]
    fn xref_predictors_match_the_stream_filter_decoder() {
        let mut seed = 0x2545_f491_u32;
        let mut next = || {
            seed ^= seed << 13_i32;
            seed ^= seed >> 17_i32;
            seed ^= seed << 5_i32;
            seed.to_le_bytes()[0]
        };
        for bits in [1_usize, 2, 4, 8, 16] {
            for colors in 1_usize..=3 {
                for columns in 1_usize..=5 {
                    let predictor = |kind| Predictor {
                        bits,
                        colors,
                        columns,
                        kind,
                    };
                    let row_bytes = predictor(2).row_bytes().unwrap();
                    let expected = row_bytes.saturating_mul(3);
                    let tiff: Vec<u8> = iter::repeat_with(&mut next).take(expected).collect();
                    let mut png = Vec::new();
                    for _ in 0_i32..3_i32 {
                        png.push(next().rem_euclid(5));
                        png.extend(iter::repeat_with(&mut next).take(row_bytes));
                    }
                    for (kind, input) in [(2_usize, &tiff), (15, &png)] {
                        let mut parms = Dict::default();
                        for (key, value) in [
                            (&b"Predictor"[..], kind),
                            (b"Colors", colors),
                            (b"BitsPerComponent", bits),
                            (b"Columns", columns),
                        ] {
                            parms.insert(key, Object::Integer(i64::try_from(value).unwrap()));
                        }
                        let mut dict = Dict::default();
                        dict.insert(b"Filter", Object::Name(b"FlateDecode".to_vec()));
                        dict.insert(b"DecodeParms", Object::Dict(parms));
                        let reference =
                            decode_stream(&dict, &zlib_compress(input), 1 << 20_i32, None).unwrap();
                        assert_eq!(
                            decode_predictor(input, expected, predictor(kind)),
                            Some(reference),
                            "kind {kind} bits {bits} colors {colors} columns {columns}"
                        );
                    }
                    let mut mixed = png.clone();
                    mixed[0] = 1;
                    assert_eq!(decode_predictor(&mixed, expected, predictor(12)), None);
                    mixed[0] = 2;
                    let mut uniform = mixed.clone();
                    for row in 0..3_usize {
                        uniform[row * (row_bytes + 1)] = 2;
                    }
                    assert!(decode_predictor(&uniform, expected, predictor(12)).is_some());
                    assert_eq!(
                        decode_predictor(&tiff, expected, predictor(1)),
                        Some(tiff.clone())
                    );
                    assert_eq!(decode_predictor(&tiff[1..], expected, predictor(2)), None);
                }
            }
        }
    }

    #[test]
    fn stream_keywords_accept_carriage_return_line_ends() {
        let pdf = xref_stream_pdf("plain");
        for eol in [&b"\r\n"[..], b"\r", b"\n"] {
            let mut marker = b">>\nstream".to_vec();
            marker.extend_from_slice(eol);
            let at = pdf
                .windows(b">>\nstream\n".len())
                .rposition(|window| window == b">>\nstream\n")
                .unwrap();
            let mut edited = pdf[..at].to_vec();
            edited.extend_from_slice(&marker);
            edited.extend_from_slice(&pdf[at.saturating_add(b">>\nstream\n".len())..]);
            assert!(
                DocumentRevisions::new(&edited).complete(),
                "{}",
                String::from_utf8_lossy(eol).escape_debug()
            );
        }
    }

    #[test]
    fn single_revision_proof_rejects_hidden_updates() {
        let RawSignature { pdf, .. } = raw_signature();
        let mut appended_objects = pdf;
        appended_objects.extend_from_slice(b"1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n");
        assert!(!DocumentRevisions::new(&appended_objects).complete());
        assert!(!DocumentRevisions::new(&appended_objects).single_revision());

        let body = "%PDF-1.7\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [] /Count 0 >>\nendobj\n";
        let first_xref = body.len();
        let mut chained = format!(
            "{body}xref\n0 3\n0000000000 65535 f \n0000000009 00000 n \n0000000058 00000 n \ntrailer\n<< /Root 1 0 R /Size 3 >>\n"
        );
        let update = chained.len();
        chained.push_str("1 0 obj\n<< /Type /Catalog /Pages 2 0 R /Lang (pt) >>\nendobj\n");
        let second_xref = chained.len();
        write!(
            chained,
            "xref\n0 2\n0000000000 65535 f \n{update:010} 00000 n \ntrailer\n<< /Root 1 0 R /Size 3 /Prev {first_xref} >>\nstartxref\n{second_xref}\n%%EOF\n"
        ).unwrap();
        assert_eq!(chained.matches("startxref").count(), 1);
        assert!(!DocumentRevisions::new(chained.as_bytes()).single_revision());
    }

    #[test]
    fn reads_linearized_first_page_trailers_with_a_zero_startxref() {
        let header = "%PDF-1.7\n";
        let linearization = "3 0 obj\n<< /Linearized 1 >>\nendobj\n";
        let first_xref = header.len() + linearization.len();
        let first_section = format!(
            "{header}{linearization}xref\n3 1\n{:010} 00000 n \ntrailer\n<< /Root 1 0 R /Size 4 /Prev MAIN_XREF >>\nstartxref\n0\n%%EOF\n",
            header.len()
        );
        let catalog = first_section.len();
        let mut body =
            format!("{first_section}1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n");
        let pages = body.len();
        body.push_str("2 0 obj\n<< /Type /Pages /Kids [] /Count 0 >>\nendobj\n");
        let main_xref = body.len();
        write!(
            body,
            "xref\n0 3\n0000000000 65535 f \n{catalog:010} 00000 n \n{pages:010} 00000 n \ntrailer\n<< /Size 3 >>\nstartxref\n{first_xref}\n%%EOF\n"
        )
        .unwrap();
        let pdf = body.replace("MAIN_XREF", &format!("{main_xref:9}"));
        let revisions = DocumentRevisions::new(pdf.as_bytes());
        assert!(revisions.complete());
        let index: RevisionIndex<'_> = revisions.index().unwrap();
        let terminal = index.structure.terminals[0];
        for number in [1, 2, 3] {
            assert!(
                index
                    .structure
                    .chain(terminal)
                    .unwrap()
                    .iter()
                    .any(|source| source.entries.get(number).is_some()),
                "object {number} must resolve across the forward /Prev"
            );
        }
        assert!(revision_complete(pdf.as_bytes(), pdf.len()));
        let only_marker = pdf.replace(&format!("startxref\n{first_xref}\n"), "startxref\n0\n");
        assert!(!DocumentRevisions::new(only_marker.as_bytes()).complete());
        let unlinearized = pdf.replace("/Linearized 1", "/Linearizes 1");
        let _unlinearized: Failure = DocumentRevisions::new(unlinearized.as_bytes())
            .index()
            .unwrap_err();
        let mut hidden = pdf.clone();
        let update = hidden.len();
        hidden.push_str("1 0 obj\n<< /Type /Catalog /Pages 2 0 R /Lang (xx) >>\nendobj\n");
        let hidden_xref = hidden.len();
        write!(
            hidden,
            "xref\n1 1\n{update:010} 00000 n \ntrailer\n<< /Root 1 0 R /Size 4 /Prev {first_xref} >>\nstartxref\n0\n%%EOF\n"
        )
        .unwrap();
        assert!(hidden_xref > update);
        let _hidden: Failure = DocumentRevisions::new(hidden.as_bytes())
            .index()
            .unwrap_err();
    }

    #[test]
    fn rejects_hidden_updates_ending_in_a_zero_startxref() {
        let RawSignature { pdf, .. } = raw_signature();
        let _index: RevisionIndex<'_> = DocumentRevisions::new(&pdf).index().unwrap();
        let mut hidden = pdf;
        hidden.extend_from_slice(
            b"1 0 obj\n<< /Type /Catalog /Pages 2 0 R /Lang (xx) >>\nendobj\nxref\n0 1\n0000000000 65535 f \ntrailer\n<< /Size 9 >>\nstartxref\n0\n%%EOF\n",
        );
        let _failure: Failure = DocumentRevisions::new(&hidden).index().unwrap_err();
        assert!(!DocumentRevisions::new(&hidden).complete());
    }

    fn compressed_field_pdf(fixture: Fixture) -> Vec<u8> {
        let field = "<< /FT /Sig /V 8 0 R >>";
        let index = format!("6 0 9 {} ", field.len().saturating_add(1));
        let object_stream =
            zlib_compress(format!("{index}{field} /Example#2fSubFilter").as_bytes());
        with_byte_range(|byte_range_text| {
            let mut out = b"%PDF-1.7\n".to_vec();
            let mut offsets: Vec<(usize, usize)> = Vec::new();
            for (number, mut body) in base_objects(byte_range_text) {
                if number == 6 {
                    continue;
                }
                if number == 8 {
                    body = body.replace("/Type /Sig", "/Type /Sig /SubFilter 9 0 R");
                }
                offsets.push((usize::try_from(number).unwrap(), out.len()));
                out.extend_from_slice(format!("{number} 0 obj\n{body}\nendobj\n").as_bytes());
            }
            offsets.push((10, out.len()));
            out.extend_from_slice(
                format!(
                    "10 0 obj\n<< /Type /ObjStm /N 2 /First {} /Filter /FlateDecode /Length {} >>\nstream\n",
                    index.len(),
                    object_stream.len()
                )
                .as_bytes(),
            );
            out.extend_from_slice(&object_stream);
            out.extend_from_slice(b"\nendstream\nendobj\n");
            let xref_offset = out.len();
            let mut rows = vec![[0_u8; 7]; 12];
            rows[0] = entry(0, 0, u16::MAX);
            for (number, offset) in &offsets {
                rows[*number] = entry(1, *offset, 0);
            }
            rows[6] = entry(
                2,
                10,
                match fixture {
                    Fixture::Malformed => 2,
                    Fixture::Valid => 0,
                },
            );
            rows[9] = entry(2, 10, 1);
            rows[11] = entry(1, xref_offset, 0);
            out.extend_from_slice(
                b"11 0 obj\n<< /Type /XRef /Size 12 /Root 1 0 R /W [1 4 2] /Index [0 12] /Length 84 >>\nstream\n",
            );
            for row in rows {
                out.extend_from_slice(&row);
            }
            out.extend_from_slice(
                format!("\nendstream\nendobj\nstartxref\n{xref_offset}\n%%EOF").as_bytes(),
            );
            out
        })
    }

    fn hybrid_pdf(fixture: Fixture) -> Vec<u8> {
        with_byte_range(|byte_range_text| {
            let objects: Vec<(u32, String)> = vec![
                (
                    1,
                    "<< /Type /Catalog /Pages 2 0 R /AcroForm 3 0 R >>".to_owned(),
                ),
                (2, "<< /Type /Pages /Kids [4 0 R] /Count 1 >>".to_owned()),
                (3, "<< /Fields [6 0 R] >>".to_owned()),
                (
                    4,
                    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] >>".to_owned(),
                ),
                (6, "<< /FT /Sig /V 8 0 R >>".to_owned()),
                (
                    8,
                    format!("<< /Type /Sig /ByteRange {byte_range_text} /Contents <00> >>"),
                ),
            ];
            let mut out = b"%PDF-1.7\n".to_vec();
            let mut offsets = [0_usize; 11];
            for (number, body) in &objects {
                offsets[usize::try_from(*number).unwrap()] = out.len();
                out.extend_from_slice(format!("{number} 0 obj\n{body}\nendobj\n").as_bytes());
            }
            let stream_offset = out.len();
            out.extend_from_slice(
                b"10 0 obj\n<< /Type /XRef /Size 11 /W [1 4 2] /Index [6 1] /Length 7 >>\nstream\n",
            );
            out.extend_from_slice(&entry(1, offsets[6], 0));
            out.extend_from_slice(b"\nendstream\nendobj\n");
            let xref_offset = out.len();
            let row = |number: usize| format!("{:010} 00000 n \n", offsets[number]);
            out.extend_from_slice(
                format!(
                    "xref\n0 1\n0000000000 65535 f \n1 4\n{}{}{}{}8 1\n{}10 1\n{stream_offset:010} 00000 n \ntrailer\n<< /Size 11 /Root 1 0 R /XRefStm {} >>\nstartxref\n{xref_offset}\n%%EOF",
                    row(1),
                    row(2),
                    row(3),
                    row(4),
                    row(8),
                    stream_offset.saturating_add(usize::from(matches!(fixture, Fixture::Malformed)))
                )
                .as_bytes(),
            );
            out
        })
    }

    fn append_empty_revisions(raw: &RawSignature, count: usize) -> Vec<u8> {
        let mut source = String::from_utf8(raw.pdf.clone()).unwrap();
        let mut previous = raw.xref_offset;
        for index in 0..count {
            let number = index.saturating_add(9);
            let object_offset = source.len().saturating_add(1);
            write!(source, "\n{number} 0 obj\n<< /Note /Revision >>\nendobj\n").unwrap();
            let xref_offset = source.len();
            write!(
                source,
                "xref\n{number} 1\n{object_offset:010} 00000 n \ntrailer\n<< /Size {} /Prev {previous} >>\nstartxref\n{xref_offset}\n%%EOF",
                number.saturating_add(1)
            )
            .unwrap();
            previous = xref_offset;
        }
        source.into_bytes()
    }

    #[test]
    fn ignores_byte_range_syntax_in_comments_strings_and_streams() {
        let contents = format!("/Type /Sig {FAKE_BYTE_RANGE} /Contents <00>");
        let pdf = format!(
            "%PDF-1.7\n1 0 obj\n<< /Note ({FAKE_BYTE_RANGE} /Contents <00>) >>\nendobj\n2 0 obj\n<< /Length {} >>\nstream\n{contents}\nendstream\nendobj\n% {FAKE_BYTE_RANGE}\n%%EOF",
            contents.len()
        );
        let report = scan(pdf.as_bytes());
        assert!(!has_byte_range(&report));
        assert!(!has_dictionary(&report));
    }

    #[test]
    fn detects_typed_signature_dictionaries_without_byte_range() {
        let signature = scan(b"%PDF-1.7\n1 0 obj\n<< /Type /Sig /Contents <00> >>\nendobj\n%%EOF");
        let timestamp =
            scan(b"%PDF-1.7\n1 0 obj\n<< /Type /DocTimeStamp /Contents <00> >>\nendobj\n%%EOF");
        assert!(has_dictionary(&signature) && !has_byte_range(&signature));
        assert!(has_dictionary(&timestamp) && !has_byte_range(&timestamp));
        assert!(timestamp.dictionaries[0].timestamp);
    }

    #[test]
    fn discovers_untyped_and_malformed_signature_dictionaries() {
        let untyped =
            format!("%PDF-1.7\n1 0 obj\n<< {FAKE_BYTE_RANGE} /Contents <00> >>\nendobj\n%%EOF");
        let report = analyze(untyped.as_bytes(), Analysis::Dictionaries);
        assert_eq!(regular(&report), 1);
        let malformed = scan(
            b"%PDF-1.7\n1 0 obj\n<< /ByteRange [0 /Invalid 0 0] /Contents <00> >>\nendobj\n%%EOF",
        );
        assert!(has_byte_range(&malformed));
        assert!(malformed.dictionaries[0].byte_range_values.is_none());
    }

    #[test]
    fn finds_byte_range_offsets_owned_by_signature_dictionaries() {
        let contents = format!("/Type /Sig {FAKE_BYTE_RANGE} /Contents <00>");
        let signature =
            format!("3 0 obj\n<< /Type /Sig {FAKE_BYTE_RANGE} /Contents <0000> >>\nendobj");
        let pdf = format!(
            "%PDF-1.7\n1 0 obj\n<< /Note ({FAKE_BYTE_RANGE} /Contents <00>) >>\nendobj\n2 0 obj\n<< /Length {} >>\nstream\n{contents}\nendstream\nendobj\n% {FAKE_BYTE_RANGE}\n{signature}\n%%EOF",
            contents.len()
        );
        let report = analyze(pdf.as_bytes(), Analysis::Dictionaries);
        let expected = pdf
            .len()
            .saturating_sub(signature.len())
            .saturating_sub("\n%%EOF".len())
            .saturating_add(signature.find("/ByteRange").unwrap());
        assert_eq!(report.dictionaries.len(), 1);
        assert_eq!(
            report.dictionaries[0].byte_range.unwrap().key_start,
            expected
        );
    }

    #[test]
    fn resolves_forward_indirect_lengths_through_revision_values() {
        let raw = raw_signature();
        let initial = scan(&raw.pdf);
        assert!(initial.flags.stream_uncertain);
        let report = verify(&raw.pdf);
        assert_eq!(report.failure, None);
        assert_eq!(regular(&report), 1);
        assert!(revision_complete(&raw.pdf, raw.pdf.len()));
    }

    #[test]
    fn binds_signatures_through_xref_streams_and_filters() {
        for encoding in ["plain", "scalar", "array", "predictor"] {
            let pdf = xref_stream_pdf(encoding);
            let report = verify(&pdf);
            assert_eq!(report.failure, None, "{encoding}");
            assert_eq!(regular(&report), 1, "{encoding}");
        }
        assert!(revision_complete(
            &xref_stream_pdf("plain"),
            xref_stream_pdf("plain").len()
        ));
        for encoding in ["unsupported", "malformed-predictor"] {
            let report = verify(&xref_stream_pdf(encoding));
            assert_eq!(
                report.failure,
                Some(Reason::CrossReferenceStream),
                "{encoding}"
            );
        }
    }

    #[test]
    fn resolves_compressed_signature_fields_and_sub_filter() {
        let report = verify(&compressed_field_pdf(Fixture::Valid));
        assert_eq!(report.failure, None);
        assert_eq!(regular(&report), 1);
        assert_eq!(
            report.dictionaries[0].sub_filter.as_deref(),
            Some("Example/SubFilter")
        );
        let malformed = verify(&compressed_field_pdf(Fixture::Malformed));
        assert_eq!(malformed.failure, Some(Reason::ObjectStream));
    }

    #[cfg(feature = "tools")]
    #[test]
    #[expect(
        clippy::default_trait_access,
        reason = "the redaction crate links its own build of this crate, so its Limits cannot be named here"
    )]
    fn signed_rewrites_reject_damaged_or_hybrid_revisions() {
        use crate::failure::FailureCode;
        use crate::inspection::Limits;
        use crate::optimize::{OptimizeOptions, optimize};
        use signature_kit_redact::redact::{PageRedaction, RedactionRequest, redact};
        let limits = Limits::default();
        let request = RedactionRequest {
            targets: vec![PageRedaction {
                page_index: 0,
                rects: vec![[1.0_f64, 1.0_f64, 10.0_f64, 10.0_f64]],
            }],
            ..RedactionRequest::default()
        };
        let reject = |bytes: &[u8]| {
            let optimized = optimize(bytes, OptimizeOptions::default(), &limits).unwrap_err();
            let redacted = redact(bytes, &request, &Default::default()).unwrap_err();
            assert_eq!(
                format!("{:?}", redacted.code),
                format!("{:?}", optimized.code)
            );
            assert!(matches!(
                optimized.code,
                FailureCode::SignedPdf | FailureCode::InvalidPdf
            ));
        };
        for bytes in [
            hybrid_pdf(Fixture::Valid),
            hybrid_pdf(Fixture::Malformed),
            xref_stream_pdf("malformed-predictor"),
            raw_signature_with("Sig", padded, "<< /FT /Sig /V null >>", &[]).pdf,
        ] {
            reject(&bytes);
        }
        let raw = raw_signature();
        let trailer = raw
            .pdf
            .windows(7)
            .position(|part| part == b"trailer")
            .unwrap();
        for end in trailer..raw.pdf.len() {
            reject(&raw.pdf[..end]);
        }
        let source = String::from_utf8(raw.pdf).unwrap();
        for broken in [
            source.replace("/AcroForm 3 0 R", "/AcroForm 9 0 R"),
            source.replace(
                "/Type /Sig /ByteRange",
                "/Type /Sig /ByteRange null /ByteRange",
            ),
            source.replace("/Contents <00>", "/Contents null"),
        ] {
            reject(broken.as_bytes());
        }
    }

    #[test]
    fn merges_hybrid_supplemental_xref_streams() {
        let report = verify(&hybrid_pdf(Fixture::Valid));
        assert_eq!(report.failure, None);
        assert_eq!(regular(&report), 1);
        assert!(verify(&hybrid_pdf(Fixture::Malformed)).failure.is_some());
    }

    #[test]
    fn fails_closed_beyond_the_revision_budget() {
        let pdf = append_empty_revisions(&raw_signature(), MAX_REVISIONS);
        assert!(verify(&pdf).failure.is_some());
        let within = append_empty_revisions(&raw_signature(), 3);
        assert_eq!(regular(&verify(&within)), 1);
    }

    #[test]
    fn uses_each_revision_length_values() {
        let first = raw_signature();
        let mut source = String::from_utf8(first.pdf.clone()).unwrap();
        let object_offset = source.len().saturating_add(1);
        let object = "5 1 obj\n1\nendobj\n";
        let xref_offset = object_offset.saturating_add(object.len());
        write!(
            source,
            "\n{object}xref\n5 1\n{object_offset:010} 00001 n \ntrailer\n<< /Size 9 /Prev {} >>\nstartxref\n{xref_offset}\n%%EOF",
            first.xref_offset
        )
        .unwrap();
        let revised = source.into_bytes();
        assert_eq!(regular(&verify(&revised)), 1);
        assert!(revision_complete(&revised, first.pdf.len()));
        assert!(revision_complete(&revised, revised.len()));
    }

    #[test]
    fn accepts_comments_and_signed_integers_in_byte_range_arrays() {
        let raw = raw_signature_with(
            "Sig",
            |values| {
                format!(
                    "[+{:010} % byte range\n+{:010} +{:010} +{:010}]",
                    values[0], values[1], values[2], values[3]
                )
            },
            "<< /FT /Sig /V 8 0 R >>",
            &[],
        );
        let report = verify(&raw.pdf);
        assert_eq!(regular(&report), 1);
        assert_eq!(
            report.dictionaries[0].byte_range_values.unwrap()[0],
            0.0_f64
        );
    }

    #[test]
    fn excludes_unindexed_duplicates() {
        let raw = raw_signature();
        let source = String::from_utf8(raw.pdf.clone()).unwrap();
        let duplicate = format!(
            "\n8 0 obj\n<< /Type /Sig /ByteRange {} /Contents <00> >>\nendobj\n",
            raw.byte_range_text
        );
        let object_offset = raw.pdf.len().saturating_add(duplicate.len());
        let xref_offset =
            object_offset.saturating_add("9 0 obj\n<< /Note /Duplicate >>\nendobj\n".len());
        let pdf = format!(
            "{source}{duplicate}9 0 obj\n<< /Note /Duplicate >>\nendobj\nxref\n9 1\n{object_offset:010} 00000 n \ntrailer\n<< /Size 10 /Prev {} >>\nstartxref\n{xref_offset}\n%%EOF",
            raw.xref_offset
        );
        assert_eq!(regular(&verify(pdf.as_bytes())), 1);
        let field = raw_signature_with(
            "Sig",
            padded,
            "<< /FT /Sig >>",
            &[(6, "<< /FT /Sig /V 8 0 R >>")],
        );
        let report = verify(&field.pdf);
        assert_eq!(report.failure, None);
        assert_eq!(regular(&report), 0);
        assert_eq!(
            analyze(&field.pdf, Analysis::Dictionaries)
                .dictionaries
                .len(),
            1
        );
    }

    #[test]
    fn respects_explicit_types() {
        let other = raw_signature_with("XObject", padded, "<< /FT /Sig /V 8 0 R >>", &[]);
        assert_eq!(
            analyze(&other.pdf, Analysis::Dictionaries)
                .dictionaries
                .len(),
            0
        );
        let timestamp = raw_signature_with("DocTimeStamp", padded, "<< /FT /Sig /V 8 0 R >>", &[]);
        let report = verify(&timestamp.pdf);
        assert_eq!(report.dictionaries.len(), 1);
        assert!(report.dictionaries[0].timestamp);
    }

    #[test]
    fn rejects_xref_markers_inside_streams() {
        let marker = "XREF_OFFSET";
        let template = format!(
            "xref\n0 1\n0000000000 65535 f \ntrailer\n<< /Size 1 >>\nstartxref\n{marker}\n%%EOF"
        );
        let stream_prefix = "payload\n";
        let stream_contents = format!("{stream_prefix}{template}\ncontinued stream data");
        let before = format!(
            "%PDF-1.7\n1 0 obj\n<< /Type /Sig {FAKE_BYTE_RANGE} /Contents <00> >>\nendobj\n2 0 obj\n<< /Length {} >>\nstream\n",
            stream_contents.len()
        );
        let xref_offset = before.len().saturating_add(stream_prefix.len());
        let revision = template.replace(marker, &format!("{xref_offset:011}"));
        let prefix = format!("{before}{stream_prefix}{revision}");
        let pdf = format!("{prefix}\ncontinued stream data\nendstream\nendobj\n%%EOF");
        assert!(!revision_complete(pdf.as_bytes(), prefix.len()));
    }

    #[test]
    fn marks_unsigned_placeholders() {
        let pdf = b"%PDF-1.7\n1 0 obj\n<< /Type /Sig /ByteRange [0 /********** /********** /**********] /Note (/Contents <11111111>) /Contents <0000000000000000> >>\nendobj\n%%EOF";
        let report = analyze(pdf, Analysis::Dictionaries);
        let dictionary = &report.dictionaries[0];
        assert!(dictionary.unsigned_placeholder);
        let contents = dictionary.contents.unwrap();
        assert_eq!(
            &pdf[contents.value_start..contents.value_end],
            b"<0000000000000000>"
        );
    }

    #[test]
    fn parse_failures_fail_closed() {
        use crate::failure::FailureCode;

        let malformed = b"%PDF-1.7\n1 0 obj\n<< /A [1 2 >>\nendobj\n";
        let report = scan(malformed);
        assert_eq!(
            contains_signature(malformed).unwrap_err().code,
            FailureCode::InvalidPdf
        );
        assert!(report.flags.parse_failed);
        assert!(has_byte_range(&report));
        let truncated = b"%PDF-1.7\n1 0 obj\n<< /Length 5 >>\nstream\nab";
        assert!(scan(truncated).flags.stream_failed);
        assert_eq!(
            contains_signature(truncated).unwrap_err().code,
            FailureCode::InvalidPdf
        );
    }

    #[test]
    fn js_number_grammar() {
        assert_eq!(parse_js_number(b"+0000000000"), Some(0.0_f64));
        assert_eq!(parse_js_number(b"-.5"), Some(-0.5_f64));
        assert_eq!(parse_js_number(b"5."), Some(5.0_f64));
        assert_eq!(parse_js_number(b"1.2.3"), None);
        assert_eq!(parse_js_number(b"--5"), None);
        assert_eq!(parse_js_number(b"."), None);
        assert_eq!(parse_js_number(b"+"), None);
        assert_eq!(safe_integer(9_007_199_254_740_992.0), None);
        assert_eq!(safe_integer(-3.0), Some(-3));
    }

    #[test]
    fn rejects_duplicate_byte_range_contents_and_subfilter_keys() {
        let dup_br = raw_signature_with(
            "Sig /ByteRange [0 1 2 3]",
            padded,
            "<< /FT /Sig /V 8 0 R >>",
            &[],
        );
        let duplicate_br_report = verify(&dup_br.pdf);
        assert_eq!(duplicate_br_report.failure, Some(Reason::InvalidByteRange));
        assert_eq!(duplicate_br_report.dictionaries.len(), 1);
        assert_eq!(duplicate_br_report.dictionaries[0].byte_range_values, None);

        let dup_contents = raw_signature_with(
            "Sig /Contents <deadbeef>",
            padded,
            "<< /FT /Sig /V 8 0 R >>",
            &[],
        );
        let duplicate_contents_report = verify(&dup_contents.pdf);
        assert_eq!(
            duplicate_contents_report.failure,
            Some(Reason::InvalidByteRange)
        );
        assert_eq!(duplicate_contents_report.dictionaries.len(), 1);
        assert_eq!(duplicate_contents_report.dictionaries[0].contents, None);

        let duplicate_subfilter = b"%PDF-1.7\n1 0 obj\n<< /Type /Sig /SubFilter /ETSI.CAdES.detached /SubFilter /ETSI.RFC3161 /ByteRange [0 10 20 30] /Contents <00> >>\nendobj\n%%EOF";
        let subfilter_report = analyze(duplicate_subfilter, Analysis::Dictionaries);
        assert_eq!(subfilter_report.dictionaries.len(), 1);
        assert_eq!(subfilter_report.dictionaries[0].sub_filter, None);
    }
}

#[cfg(kani)]
mod proofs {
    use super::*;

    fn inspection(input: &[u8], analysis: Analysis) -> Report {
        assert_eq!(analysis, Analysis::Dictionaries);
        let mut scan = Report::default();
        scan.failure = match input[0] {
            0 => None,
            1 => Some(Reason::DictionaryParse),
            2 => Some(Reason::StreamEnd),
            _ => Some(Reason::TraversalBudget),
        };
        scan.flags.limit = input[1] != 0;
        if input[2] != 0 {
            scan.dictionaries.push(SignatureDictionary {
                byte_range: None,
                byte_range_values: None,
                contents: None,
                generation: 0,
                number: 1,
                object_start: 0,
                sub_filter: None,
                timestamp: false,
                unsigned_placeholder: false,
                usage_rights: false,
            });
        }
        scan
    }

    fn no_signature_value(_: &[u8]) -> bool {
        false
    }

    #[kani::proof]
    #[kani::stub(analyze, inspection)]
    #[kani::stub(holds_signature_value, no_signature_value)]
    #[kani::unwind(3)]
    fn rewrite_requires_a_conclusive_unsigned_scan() {
        let input: [u8; 3] = kani::any();
        let result = contains_signature(&input);
        if input[..2] == [0; 2] {
            assert_eq!(result, Ok(input[2] != 0));
        } else {
            assert!(result.is_err());
        }
        kani::cover!(result == Ok(true));
        kani::cover!(result == Ok(false));
        kani::cover!(result.is_err() && input[0] == 1);
        kani::cover!(result.is_err() && input[0] == 2);
        kani::cover!(result.is_err() && input[0] == 0 && input[1] != 0);
    }
}
