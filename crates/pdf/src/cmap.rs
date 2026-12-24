use alloc::collections::BinaryHeap;
use core::iter;
use core::slice;

use crate::inspection::Limits;
use crate::num::sort_total;
use crate::syntax::{hex_value, is_regular, is_whitespace};

const MAX_ENTRIES: usize = 0x0004_0000;
const MAX_HEX_BYTES: usize = 64;
const MAX_ARRAY_ITEMS: usize = 0x0001_0000;
const MAX_PARENT_DEPTH: usize = 4;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Token<'data> {
    ArrayClose,
    ArrayOpen,
    Hex(&'data [u8]),
    Int(i64),
    Keyword(&'data [u8]),
    Name(&'data [u8]),
}

struct Lexer<'data> {
    data: &'data [u8],
    position: usize,
}

impl<'data> Lexer<'data> {
    const fn advance(&mut self, count: usize) {
        self.position = self.position.saturating_add(count);
    }

    const fn new(data: &'data [u8]) -> Self {
        Self { data, position: 0 }
    }

    fn skip_string(&mut self) {
        let mut depth = 0_usize;
        while let Some(byte) = self.data.get(self.position).copied() {
            self.advance(1);
            match byte {
                b'\\' => self.advance(1),
                b'(' => depth = depth.saturating_add(1),
                b')' => {
                    depth = depth.saturating_sub(1);
                    if depth == 0 {
                        return;
                    }
                }
                _ => {}
            }
        }
    }

    fn take_run<P>(&mut self, accept: P) -> &'data [u8]
    where
        P: Fn(u8) -> bool,
    {
        let start = self.position;
        while let Some(byte) = self.data.get(self.position) {
            if !accept(*byte) {
                break;
            }
            self.advance(1);
        }
        self.data.get(start..self.position).unwrap_or_default()
    }
}

impl<'data> Iterator for Lexer<'data> {
    type Item = Token<'data>;

    fn next(&mut self) -> Option<Token<'data>> {
        loop {
            let byte = *self.data.get(self.position)?;
            match byte {
                _ if is_whitespace(byte) => self.advance(1),
                b'%' => {
                    let _: &[u8] = self.take_run(|other| !matches!(other, b'\n' | b'\r'));
                }
                b'(' => self.skip_string(),
                b'<' => {
                    self.advance(1);
                    if self.data.get(self.position) == Some(&b'<') {
                        self.advance(1);
                        continue;
                    }
                    let raw = self.take_run(|other| other != b'>');
                    self.advance(1);
                    return Some(Token::Hex(raw));
                }
                b'>' | b')' | b'{' | b'}' => self.advance(1),
                b'[' => {
                    self.advance(1);
                    return Some(Token::ArrayOpen);
                }
                b']' => {
                    self.advance(1);
                    return Some(Token::ArrayClose);
                }
                b'/' => {
                    self.advance(1);
                    return Some(Token::Name(self.take_run(is_regular)));
                }
                _ => {
                    let word = self.take_run(is_regular);
                    if word.is_empty() {
                        self.advance(1);
                        continue;
                    }
                    return Some(parse_int(word).map_or(Token::Keyword(word), Token::Int));
                }
            }
        }
    }
}

#[derive(Clone, Copy)]
enum CidMapping {
    Cid,
    Notdef,
}

#[derive(Clone, Debug, PartialEq)]
enum RangeDest {
    Incrementing(Box<[u32]>),
    PerCode(Vec<Box<[u32]>>),
}

#[derive(Clone, Debug, PartialEq)]
struct UnicodeRange {
    dest: RangeDest,
    end: u32,
    start: u32,
}

pub(crate) enum Lookup<'data> {
    One(u32),
    Owned(Vec<u32>),
    Slice(&'data [u32]),
}

impl Lookup<'_> {
    pub(crate) fn as_slice(&self) -> &[u32] {
        match self {
            Lookup::Slice(slice) => slice,
            Lookup::One(value) => slice::from_ref(value),
            Lookup::Owned(vec) => vec,
        }
    }
}

#[derive(Clone, Debug, Default, PartialEq)]
pub(crate) struct UnicodeMap {
    chars: Vec<(u32, Box<[u32]>)>,
    has_unusable: bool,
    ranges: Vec<UnicodeRange>,
    segments: Vec<(u32, u32, usize)>,
}

impl UnicodeMap {
    pub(crate) fn code_for_char(&self, character: u32) -> Option<u32> {
        let wanted = [character];
        if let Some((code, _)) = self.chars.iter().find(|(_, dest)| **dest == wanted) {
            return Some(*code);
        }
        for range in &self.ranges {
            match &range.dest {
                RangeDest::Incrementing(base) => {
                    if let [single] = &**base
                        && character >= *single
                        && character.saturating_sub(*single)
                            <= range.end.saturating_sub(range.start)
                    {
                        return Some(
                            range
                                .start
                                .saturating_add(character.saturating_sub(*single)),
                        );
                    }
                }
                RangeDest::PerCode(items) => {
                    if let Some(position) = items.iter().position(|item| **item == wanted) {
                        return range.start.checked_add(u32::try_from(position).ok()?);
                    }
                }
            }
        }
        None
    }

    fn finish(&mut self) {
        let mut order: Vec<(u32, usize)> = self
            .chars
            .iter()
            .enumerate()
            .map(|(position, (key, _))| (*key, position))
            .collect();
        sort_total(&mut order, &Ord::cmp);
        let mut slots: Vec<Option<(u32, Box<[u32]>)>> = self.chars.drain(..).map(Some).collect();
        self.chars = order
            .iter()
            .zip(order.iter().skip(1).map(Some).chain(iter::once(None)))
            .filter(|(current, next)| next.is_none_or(|following| following.0 != current.0))
            .filter_map(|(&(_, position), _)| slots.get_mut(position)?.take())
            .collect();
        let spans: Vec<(u32, u32)> = self
            .ranges
            .iter()
            .map(|range| (range.start, range.end))
            .collect();
        self.segments = disjoint(&spans);
    }

    pub(crate) const fn has_unusable(&self) -> bool {
        self.has_unusable
    }

    pub(crate) const fn is_empty(&self) -> bool {
        self.chars.is_empty() && self.ranges.is_empty()
    }

    pub(crate) fn lookup(&self, code: u32) -> Option<Lookup<'_>> {
        if let Ok(position) = self.chars.binary_search_by_key(&code, |(key, _)| *key)
            && let Some((_, dest)) = self.chars.get(position)
        {
            return Some(Lookup::Slice(dest));
        }
        let &(_, _, index) = covering(&self.segments, code)?;
        let range = self.ranges.get(index)?;
        let offset = code.saturating_sub(range.start);
        match &range.dest {
            RangeDest::Incrementing(base) => match &**base {
                [] => None,
                [single] => Some(Lookup::One(single.saturating_add(offset))),
                [head @ .., last] => {
                    let mut text = head.to_vec();
                    text.push(last.saturating_add(offset));
                    Some(Lookup::Owned(text))
                }
            },
            RangeDest::PerCode(items) => items
                .get(usize::try_from(offset).ok()?)
                .map(|item| Lookup::Slice(item)),
        }
    }

    pub(crate) fn parse(data: &[u8], limits: &Limits) -> Self {
        parse_cmap_data(data, limits).unicode
    }

    pub(crate) fn usable(&self, code: u32) -> Option<Lookup<'_>> {
        self.lookup(code)
            .filter(|found| text_usable(found.as_slice()))
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Codespace {
    high: [u8; 4],
    length: u8,
    low: [u8; 4],
}

impl Codespace {
    fn contains(self, bytes: &[u8]) -> bool {
        let length = usize::from(self.length);
        bytes.len() >= length
            && self
                .low
                .iter()
                .zip(self.high.iter())
                .zip(bytes.iter())
                .take(length)
                .all(|((low, high), byte)| byte >= low && byte <= high)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct CidRange {
    cid: u32,
    high: u32,
    length: u8,
    low: u32,
}

#[derive(Clone, Debug, Default)]
struct CMapData {
    cid_ranges: Vec<CidRange>,
    codespace: Vec<Codespace>,
    notdef: Vec<CidRange>,
    parent: Option<Vec<u8>>,
    unicode: UnicodeMap,
    vertical: bool,
}

struct CMapParser<'data> {
    cap: usize,
    entries: usize,
    lexer: Lexer<'data>,
    out: CMapData,
}

impl<'data> CMapParser<'data> {
    fn bf_chars(&mut self) {
        while let Some(Token::Hex(source)) = self.lexer.next() {
            let Some(dest) = self.lexer.next() else { break };
            let Token::Hex(dest_next) = dest else {
                continue;
            };
            if !self.take_slot() {
                break;
            }
            if let Some((code, _)) = hex_code(source) {
                let text = decode_utf16(&hex_bytes(dest_next));
                self.out.unicode.has_unusable |= !text_usable(&text);
                self.out.unicode.chars.push((code, text.into_boxed_slice()));
            }
        }
    }

    fn bf_ranges(&mut self) {
        while let Some(Token::Hex(low)) = self.lexer.next() {
            let (Some(Token::Hex(high)), Some(dest)) = (self.lexer.next(), self.lexer.next())
            else {
                break;
            };
            let bounds = hex_code(low).zip(hex_code(high));
            let dest_next = match dest {
                Token::Hex(raw) => {
                    let text = decode_utf16(&hex_bytes(raw)).into_boxed_slice();
                    self.out.unicode.has_unusable |= !text_usable(&text);
                    Some(RangeDest::Incrementing(text))
                }
                Token::ArrayOpen => {
                    let items: Vec<Box<[u32]>> = array_items(&mut self.lexer)
                        .into_iter()
                        .map(|raw| decode_utf16(&hex_bytes(raw)).into_boxed_slice())
                        .collect();
                    self.out.unicode.has_unusable |= items.iter().any(|item| !text_usable(item));
                    Some(RangeDest::PerCode(items))
                }
                Token::Int(_) | Token::Name(_) | Token::Keyword(_) | Token::ArrayClose => None,
            };
            if !self.take_slot() {
                break;
            }
            if let (Some(((start, _), (end, _))), Some(inner_dest)) = (bounds, dest_next)
                && start <= end
            {
                self.out.unicode.ranges.push(UnicodeRange {
                    start,
                    end,
                    dest: inner_dest,
                });
            }
        }
    }

    fn cid_chars(&mut self, mapping: CidMapping) {
        while let Some(Token::Hex(source)) = self.lexer.next() {
            let Some(Token::Int(cid)) = self.lexer.next() else {
                break;
            };
            if !self.take_slot() {
                break;
            }
            if let (Some((code, length)), Ok(cid_u32)) = (hex_code(source), u32::try_from(cid)) {
                let range = CidRange {
                    length: u8::try_from(length).unwrap_or(u8::MAX),
                    low: code,
                    high: code,
                    cid: cid_u32,
                };
                self.push_cid(mapping, range);
            }
        }
    }

    fn cid_ranges(&mut self, mapping: CidMapping) {
        while let Some(Token::Hex(low)) = self.lexer.next() {
            let (Some(Token::Hex(high)), Some(Token::Int(cid))) =
                (self.lexer.next(), self.lexer.next())
            else {
                break;
            };
            if !self.take_slot() {
                break;
            }
            if let (Some((start, length)), Some((end, _)), Ok(inner_cid)) =
                (hex_code(low), hex_code(high), u32::try_from(cid))
                && start <= end
            {
                let range = CidRange {
                    length: u8::try_from(length).unwrap_or(u8::MAX),
                    low: start,
                    high: end,
                    cid: inner_cid,
                };
                self.push_cid(mapping, range);
            }
        }
    }

    fn codespace_ranges(&mut self) {
        while let Some(Token::Hex(low)) = self.lexer.next() {
            let Some(Token::Hex(high)) = self.lexer.next() else {
                break;
            };
            let (low_next, high_next) = (hex_bytes(low), hex_bytes(high));
            if (1..=4).contains(&low_next.len())
                && low_next.len() == high_next.len()
                && self.out.codespace.len() < 256
            {
                let mut space = Codespace {
                    length: u8::try_from(low_next.len()).unwrap_or(u8::MAX),
                    low: [0; 4],
                    high: [0; 4],
                };
                for (slot, byte) in space.low.iter_mut().zip(low_next.iter()) {
                    *slot = *byte;
                }
                for (slot, byte) in space.high.iter_mut().zip(high_next.iter()) {
                    *slot = *byte;
                }
                self.out.codespace.push(space);
            }
        }
    }

    fn new(data: &'data [u8], limits: &Limits) -> Self {
        Self {
            lexer: Lexer::new(data),
            out: CMapData::default(),
            entries: 0,
            cap: limits.max_items.min(MAX_ENTRIES),
        }
    }

    fn parse(mut self) -> CMapData {
        let mut last_name: Option<&[u8]> = None;
        while let Some(token) = self.lexer.next() {
            match token {
                Token::Name(name) => last_name = Some(name),
                Token::Keyword(b"usecmap") => {
                    if let Some(name) = last_name {
                        self.out.parent = Some(name.to_vec());
                    }
                }
                Token::Int(value) if last_name == Some(b"WMode".as_slice()) => {
                    self.out.vertical = value == 1;
                    last_name = None;
                }
                Token::Keyword(b"begincodespacerange") => self.codespace_ranges(),
                Token::Keyword(b"beginbfchar") => self.bf_chars(),
                Token::Keyword(b"beginbfrange") => self.bf_ranges(),
                Token::Keyword(b"begincidchar") => self.cid_chars(CidMapping::Cid),
                Token::Keyword(b"beginnotdefchar") => self.cid_chars(CidMapping::Notdef),
                Token::Keyword(b"begincidrange") => self.cid_ranges(CidMapping::Cid),
                Token::Keyword(b"beginnotdefrange") => self.cid_ranges(CidMapping::Notdef),
                Token::Hex(_)
                | Token::Int(_)
                | Token::Keyword(_)
                | Token::ArrayOpen
                | Token::ArrayClose => {}
            }
        }
        self.out.unicode.finish();
        self.out.cid_ranges = disjoint_cids(&self.out.cid_ranges);
        self.out.notdef = disjoint_cids(&self.out.notdef);
        self.out
    }

    fn push_cid(&mut self, mapping: CidMapping, range: CidRange) {
        match mapping {
            CidMapping::Cid => self.out.cid_ranges.push(range),
            CidMapping::Notdef => self.out.notdef.push(range),
        }
    }

    const fn take_slot(&mut self) -> bool {
        if self.entries >= self.cap {
            return false;
        }
        self.entries = self.entries.saturating_add(1);
        true
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Kind {
    Embedded,
    Identity,
    Ucs2,
    Utf16,
}

#[derive(Clone, Copy)]
pub(crate) enum WritingMode {
    Horizontal,
    Vertical,
}

#[derive(Clone, Debug)]
pub struct CMap {
    cid_ranges: Vec<CidRange>,
    codespace: Vec<Codespace>,
    kind: Kind,
    notdef: Vec<CidRange>,
    parent: Option<Box<Self>>,
    vertical: bool,
}

#[derive(Debug)]
pub struct ParsedCMap {
    pub cmap: CMap,
    pub parent: Option<Vec<u8>>,
}

impl CMap {
    pub(crate) fn cid(&self, code: u32, length: usize) -> Option<u32> {
        match self.kind {
            Kind::Identity => Some(code),
            Kind::Ucs2 | Kind::Utf16 => None,
            Kind::Embedded => Some(self.table_cid(code, length).unwrap_or(0)),
        }
    }

    pub(crate) fn direct_unicode(&self, code: u32) -> Option<Vec<u32>> {
        match self.kind {
            Kind::Ucs2 => Some(vec![code]),
            Kind::Utf16 => Some(if code > 0xFFFF {
                vec![surrogate_pair(code >> 16, code & 0xFFFF)]
            } else {
                vec![code]
            }),
            Kind::Identity | Kind::Embedded => None,
        }
    }

    fn effective_codespace(&self) -> &[Codespace] {
        if self.codespace.is_empty()
            && let Some(parent) = self.parent.as_deref()
        {
            return parent.effective_codespace();
        }
        &self.codespace
    }

    pub(crate) const fn identity(mode: WritingMode) -> Self {
        Self::with_kind(Kind::Identity, mode)
    }

    pub(crate) fn is_empty_table(&self) -> bool {
        self.kind == Kind::Embedded
            && self.codespace.is_empty()
            && self.cid_ranges.is_empty()
            && self.parent.is_none()
    }

    pub(crate) fn is_identity(&self) -> bool {
        self.kind == Kind::Identity
    }

    pub(crate) const fn is_unicode_keyed(&self) -> bool {
        matches!(self.kind, Kind::Ucs2 | Kind::Utf16)
    }

    pub(crate) const fn is_vertical(&self) -> bool {
        self.vertical
    }

    #[must_use]
    pub fn parse(data: &[u8], limits: &Limits) -> ParsedCMap {
        let parsed = parse_cmap_data(data, limits);
        ParsedCMap {
            cmap: Self {
                kind: Kind::Embedded,
                codespace: parsed.codespace,
                cid_ranges: parsed.cid_ranges,
                notdef: parsed.notdef,
                parent: None,
                vertical: parsed.vertical,
            },
            parent: parsed.parent,
        }
    }

    #[must_use]
    pub fn predefined(name: &[u8]) -> Option<Self> {
        let mode = match name {
            b"Identity-H" => return Some(Self::identity(WritingMode::Horizontal)),
            b"Identity-V" => return Some(Self::identity(WritingMode::Vertical)),
            _ if name.ends_with(b"-V") => WritingMode::Vertical,
            _ if name.ends_with(b"-H") => WritingMode::Horizontal,
            _ => return None,
        };
        if !name.starts_with(b"Uni") {
            return None;
        }
        let contains = |needle: &[u8]| name.windows(needle.len()).any(|window| window == needle);
        if contains(b"UCS2") {
            Some(Self::with_kind(Kind::Ucs2, mode))
        } else if contains(b"UTF16") {
            Some(Self::with_kind(Kind::Utf16, mode))
        } else {
            None
        }
    }

    pub(crate) fn read(&self, bytes: &[u8], offset: usize) -> Option<(u32, usize)> {
        let rest = bytes.get(offset..)?;
        let first = *rest.first()?;
        match self.kind {
            Kind::Identity | Kind::Ucs2 => {
                let pair = rest.get(..2)?;
                Some((
                    (u32::from(*pair.first()?) << 8) | u32::from(*pair.get(1)?),
                    2,
                ))
            }
            Kind::Utf16 => {
                let pair = rest.get(..2)?;
                let unit = (u32::from(*pair.first()?) << 8) | u32::from(*pair.get(1)?);
                if (0xD800..0xDC00).contains(&unit)
                    && let Some(tail) = rest.get(2..4)
                {
                    let trail = (u32::from(*tail.first()?) << 8) | u32::from(*tail.get(1)?);
                    if (0xDC00..0xE000).contains(&trail) {
                        return Some(((unit << 16) | trail, 4));
                    }
                }
                Some((unit, 2))
            }
            Kind::Embedded => {
                let spaces = self.effective_codespace();
                if spaces.is_empty() {
                    let pair = rest.get(..2);
                    return match pair {
                        Some(inner_pair) => Some((
                            (u32::from(*inner_pair.first()?) << 8) | u32::from(*inner_pair.get(1)?),
                            2,
                        )),
                        None => Some((u32::from(first), 1)),
                    };
                }
                for length in 1..=4_usize {
                    let Some(window) = rest.get(..length) else {
                        break;
                    };
                    if spaces
                        .iter()
                        .any(|space| usize::from(space.length) == length && space.contains(window))
                    {
                        return Some((be_value(window), length));
                    }
                }
                let shortest = spaces.iter().map(|space| usize::from(space.length)).min()?;
                let length = shortest.min(rest.len());
                Some((be_value(rest.get(..length)?), length))
            }
        }
    }

    fn table_cid(&self, code: u32, length: usize) -> Option<u32> {
        let length_u8 = u8::try_from(length).ok()?;
        find_range(&self.cid_ranges, length_u8, code)
            .map(|range| range.cid.saturating_add(code.saturating_sub(range.low)))
            .or_else(|| {
                let parent = self.parent.as_deref()?;
                parent.table_cid(code, usize::from(length_u8))
            })
            .or_else(|| find_range(&self.notdef, length_u8, code).map(|range| range.cid))
    }

    const fn with_kind(kind: Kind, mode: WritingMode) -> Self {
        Self {
            kind,
            codespace: Vec::new(),
            cid_ranges: Vec::new(),
            notdef: Vec::new(),
            parent: None,
            vertical: matches!(mode, WritingMode::Vertical),
        }
    }

    pub(crate) fn with_parent(mut self, parent: Self) -> Self {
        let mut depth = 0_usize;
        let mut cursor = &parent;
        while let Some(next) = cursor.parent.as_deref() {
            depth = depth.saturating_add(1);
            cursor = next;
        }
        if depth < MAX_PARENT_DEPTH {
            if !self.vertical {
                self.vertical = parent.vertical;
            }
            self.parent = Some(Box::new(parent));
        }
        self
    }

    pub(crate) const fn with_writing_mode(mut self, mode: WritingMode) -> Self {
        self.vertical = matches!(mode, WritingMode::Vertical);
        self
    }
}

fn parse_int(word: &[u8]) -> Option<i64> {
    let digits = match word.first()? {
        b'+' | b'-' => word.get(1..)?,
        _ => word,
    };
    if digits.is_empty() || !digits.iter().all(u8::is_ascii_digit) {
        return None;
    }
    let value = str::from_utf8(word).ok()?.parse::<i64>().ok()?;
    Some(value)
}

fn hex_bytes(raw: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(raw.len().div_ceil(2));
    let mut high: Option<u8> = None;
    for byte in raw {
        let Some(value) = hex_value(*byte) else {
            continue;
        };
        if out.len() >= MAX_HEX_BYTES {
            break;
        }
        match high.take() {
            Some(first) => out.push((first << 4_i32) | value),
            None => high = Some(value),
        }
    }
    if let Some(first) = high {
        out.push(first << 4_i32);
    }
    out
}

fn hex_code(raw: &[u8]) -> Option<(u32, usize)> {
    let bytes = hex_bytes(raw);
    if bytes.is_empty() || bytes.len() > 4 {
        return None;
    }
    let value = bytes
        .iter()
        .fold(0_u32, |acc, byte| (acc << 8_i32) | u32::from(*byte));
    Some((value, bytes.len()))
}

const fn surrogate_pair(lead: u32, trail: u32) -> u32 {
    0x1_0000_u32
        .saturating_add(lead.saturating_sub(0xD800) << 10)
        .saturating_add(trail.saturating_sub(0xDC00))
}

pub(crate) fn decode_utf16(bytes: &[u8]) -> Vec<u32> {
    if let [single] = bytes {
        return vec![u32::from(*single)];
    }
    let mut out = Vec::with_capacity(bytes.len().div_euclid(2));
    let mut units = bytes.as_chunks::<2>().0.iter().map(|pair| {
        (u32::from(pair.first().copied().unwrap_or(0)) << 8_i32)
            | u32::from(pair.get(1).copied().unwrap_or(0))
    });
    while let Some(unit) = units.next() {
        if (0xD800..0xDC00).contains(&unit) {
            let mut lookahead = units.clone();
            if let Some(trail) = lookahead.next()
                && (0xDC00..0xE000).contains(&trail)
            {
                units = lookahead;
                out.push(surrogate_pair(unit, trail));
                continue;
            }
        }
        out.push(unit);
    }
    out
}

pub(crate) fn text_usable(codepoints: &[u32]) -> bool {
    !codepoints.is_empty()
        && codepoints.iter().all(|cp| {
            char::from_u32(*cp).is_some_and(|ch| {
                *cp != 0xFEFF
                    && *cp != 0xFFFD
                    && (!ch.is_control() || matches!(ch, '\t' | '\n' | '\r'))
            })
        })
}

pub(crate) fn disjoint(spans: &[(u32, u32)]) -> Vec<(u32, u32, usize)> {
    let start_of = |index: usize| spans.get(index).map_or(0, |span| u64::from(span.0));
    let end_of = |index: usize| spans.get(index).map_or(0, |span| u64::from(span.1));
    let mut order: Vec<usize> = (0..spans.len())
        .filter(|&index| start_of(index) <= end_of(index))
        .collect();
    sort_total(&mut order, &|&left, &right| {
        start_of(left).cmp(&start_of(right)).then(left.cmp(&right))
    });
    let mut active: BinaryHeap<usize> = BinaryHeap::new();
    let mut out: Vec<(u32, u32, usize)> = Vec::new();
    let mut next = 0_usize;
    let mut cursor = 0_u64;
    loop {
        if active.is_empty() {
            let Some(&first) = order.get(next) else {
                break;
            };
            cursor = start_of(first);
        }
        while let Some(&index) = order.get(next)
            && start_of(index) <= cursor
        {
            active.push(index);
            next = next.saturating_add(1);
        }
        while let Some(&top) = active.peek()
            && end_of(top) < cursor
        {
            let _: Option<usize> = active.pop();
        }
        let Some(&top) = active.peek() else {
            continue;
        };
        let top_end = end_of(top);
        let limit = order.get(next).map_or(top_end, |&index| {
            top_end.min(start_of(index).saturating_sub(1))
        });
        let (Ok(low), Ok(high)) = (u32::try_from(cursor), u32::try_from(limit)) else {
            break;
        };
        match out.last_mut() {
            Some(last) if last.2 == top && u64::from(last.1).saturating_add(1) == cursor => {
                last.1 = high;
            }
            _ => out.push((low, high, top)),
        }
        cursor = limit.saturating_add(1);
    }
    out
}

pub(crate) fn covering<T>(segments: &[(u32, u32, T)], code: u32) -> Option<&(u32, u32, T)> {
    let upper = segments.partition_point(|segment| segment.0 <= code);
    segments
        .get(upper.checked_sub(1)?)
        .filter(|segment| code <= segment.1)
}

fn array_items<'data>(lexer: &mut Lexer<'data>) -> Vec<&'data [u8]> {
    let mut items = Vec::new();
    for token in lexer {
        match token {
            Token::Hex(raw) if items.len() < MAX_ARRAY_ITEMS => items.push(raw),
            Token::ArrayClose => break,
            Token::Hex(_)
            | Token::Name(_)
            | Token::Int(_)
            | Token::Keyword(_)
            | Token::ArrayOpen => {}
        }
    }
    items
}

fn parse_cmap_data(data: &[u8], limits: &Limits) -> CMapData {
    CMapParser::new(data, limits).parse()
}

fn disjoint_cids(ranges: &[CidRange]) -> Vec<CidRange> {
    let mut out = Vec::with_capacity(ranges.len());
    for length in 1..=4_u8 {
        let group: Vec<&CidRange> = ranges
            .iter()
            .filter(|range| range.length == length)
            .collect();
        let spans: Vec<(u32, u32)> = group.iter().map(|range| (range.low, range.high)).collect();
        for (low, high, index) in disjoint(&spans) {
            if let Some(range) = group.get(index) {
                out.push(CidRange {
                    length,
                    low,
                    high,
                    cid: range.cid.saturating_add(low.saturating_sub(range.low)),
                });
            }
        }
    }
    out
}

fn find_range(ranges: &[CidRange], length: u8, code: u32) -> Option<&CidRange> {
    let upper = ranges.partition_point(|range| (range.length, range.low) <= (length, code));
    ranges
        .get(upper.checked_sub(1)?)
        .filter(|range| range.length == length && code <= range.high)
}

fn be_value(bytes: &[u8]) -> u32 {
    bytes
        .iter()
        .fold(0_u32, |acc, byte| (acc << 8_i32) | u32::from(*byte))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::num::widen;
    use core::fmt::Write as _;
    use core::hint::black_box;

    fn limits() -> Limits {
        Limits::default()
    }

    fn found(map: &UnicodeMap, code: u32) -> Option<Vec<u32>> {
        map.lookup(code).map(|value| value.as_slice().to_vec())
    }

    #[test]
    fn bfchar_and_count_before_keyword() {
        let data = b"1 begincodespacerange <0000> <FFFF> endcodespacerange\n2 beginbfchar\n<0001> <0041>\n<0002> <00660069>\nendbfchar";
        let map = UnicodeMap::parse(data, &limits());
        assert_eq!(found(&map, 1), Some(vec![0x41]));
        assert_eq!(found(&map, 2), Some(vec![0x66, 0x69]));
        assert_eq!(found(&map, 3), None);
        assert!(!map.has_unusable());
    }

    #[test]
    fn bfrange_incrementing_array_surrogate_and_multi() {
        let data = b"4 beginbfrange\n<0010> <0012> <0061>\n<0020> <0021> [<0041> <00420043>]\n<0030> <0030> <d800dc00>\n<0040> <0042> <00660066>\nendbfrange";
        let map = UnicodeMap::parse(data, &limits());
        assert_eq!(found(&map, 0x10), Some(vec![0x61]));
        assert_eq!(found(&map, 0x12), Some(vec![0x63]));
        assert_eq!(found(&map, 0x13), None);
        assert_eq!(found(&map, 0x20), Some(vec![0x41]));
        assert_eq!(found(&map, 0x21), Some(vec![0x42, 0x43]));
        assert_eq!(found(&map, 0x30), Some(vec![0x1_0000]));
        assert_eq!(found(&map, 0x42), Some(vec![0x66, 0x68]));
    }

    #[test]
    fn later_definition_wins_and_usable_filters() {
        let data = b"2 beginbfchar <01> <0041> <01> <0042> endbfchar 2 beginbfchar <02> <0000> <03> <FFFD> endbfchar";
        let map = UnicodeMap::parse(data, &limits());
        assert_eq!(found(&map, 1), Some(vec![0x42]));
        assert!(map.usable(2).is_none());
        assert!(map.usable(3).is_none());
        assert!(map.usable(1).is_some());
        assert!(map.has_unusable());
    }

    #[test]
    fn ligature_nul_destination_is_flagged() {
        let data = b"beginbfrange <0130> <0130> <0000> endbfrange";
        let map = UnicodeMap::parse(data, &limits());
        assert!(map.has_unusable());
        assert!(map.usable(0x130).is_none());
    }

    #[test]
    fn code_for_char_searches_chars_and_ranges() {
        let data = b"beginbfchar <05> <0074> endbfchar beginbfrange <10> <1f> <0061> <20> <21> [<0058> <0059>] endbfrange";
        let map = UnicodeMap::parse(data, &limits());
        assert_eq!(map.code_for_char(0x74), Some(5));
        assert_eq!(map.code_for_char(0x61), Some(0x10));
        assert_eq!(map.code_for_char(0x63), Some(0x12));
        assert_eq!(map.code_for_char(0x59), Some(0x21));
        assert_eq!(map.code_for_char(0x7A), None);
        assert_eq!(map.code_for_char(0x40), None);
    }

    #[test]
    fn many_overlapping_ranges_are_searched() {
        let data = b"beginbfrange <0000> <00ff> <0100> <0010> <0010> <0900> endbfrange";
        let map = UnicodeMap::parse(data, &limits());
        assert_eq!(found(&map, 0x10), Some(vec![0x900]));
        assert_eq!(found(&map, 0x11), Some(vec![0x111]));
    }

    #[test]
    fn overlapping_ranges_resolve_to_the_latest_definition() {
        let mut data = String::from("beginbfrange <0000> <00ff> <0100> ");
        for code in 1_i32..=40_i32 {
            write!(
                data,
                "<{code:04x}> <{code:04x}> <{:04x}> ",
                0x1000_i32 + code
            )
            .unwrap();
        }
        data.push_str("<0020> <0023> <0041> endbfrange");
        let map = UnicodeMap::parse(data.as_bytes(), &limits());
        assert_eq!(found(&map, 0x05), Some(vec![0x1005]));
        assert_eq!(found(&map, 0x21), Some(vec![0x42]));
        assert_eq!(found(&map, 0x24), Some(vec![0x1024]));
        assert_eq!(found(&map, 0x80), Some(vec![0x180]));
        assert_eq!(found(&map, 0x100), None);
    }

    #[test]
    fn disjoint_keeps_the_latest_span_and_merges_neighbours() {
        assert_eq!(
            disjoint(&[(0, 10), (5, 6), (3, 20), (30, 25), (21, 21)]),
            [(0, 2, 0), (3, 20, 2), (21, 21, 4)]
        );
        assert_eq!(
            disjoint(&[(0, u32::MAX), (u32::MAX, u32::MAX)]),
            [(0, u32::MAX - 1, 0), (u32::MAX, u32::MAX, 1)]
        );
        assert_eq!(disjoint(&[(4, 9), (1, 2)]), [(1, 2, 1), (4, 9, 0)]);
        assert_eq!(disjoint(&[]), []);
    }

    #[test]
    fn overlapping_cid_ranges_resolve_to_the_latest_definition() {
        let data = b"begincodespacerange <0000> <ffff> endcodespacerange begincidrange <0000> <00ff> 0 <0010> <0010> 500 endcidrange begincidrange <0040> <0050> 900 <0045> <0045> 7 endcidrange";
        let cmap = CMap::parse(data, &limits()).cmap;
        assert_eq!(cmap.cid(0x10, 2), Some(500));
        assert_eq!(cmap.cid(0x11, 2), Some(0x11));
        assert_eq!(cmap.cid(0x45, 2), Some(7));
        assert_eq!(cmap.cid(0x46, 2), Some(906));
        assert_eq!(cmap.cid(0x3f, 2), Some(0x3f));
    }

    #[test]
    fn comments_strings_and_dicts_are_skipped() {
        let data = b"%% comment <0001> <0002>\n/CIDInit /ProcSet findresource begin 12 dict begin (a<b) pop << /Registry (Adobe) >> beginbfchar <03> <0058> endbfchar";
        let map = UnicodeMap::parse(data, &limits());
        assert_eq!(found(&map, 3), Some(vec![0x58]));
        assert_eq!(found(&map, 1), None);
    }

    #[test]
    fn embedded_cmap_with_mixed_codespace_and_cids() {
        let data = b"/WMode 1 def 2 begincodespacerange <00> <80> <8140> <9FFC> endcodespacerange 1 begincidchar <20> 1 endcidchar 2 begincidrange <8140> <817e> 633 <8180> <81ac> 696 endcidrange 1 beginnotdefrange <00> <1f> 1 endnotdefrange";
        let parsed = CMap::parse(data, &limits());
        let cmap = parsed.cmap;
        assert!(cmap.is_vertical());
        assert_eq!(cmap.read(&[0x41, 0x81, 0x41], 0), Some((0x41, 1)));
        assert_eq!(cmap.read(&[0x41, 0x81, 0x41], 1), Some((0x8141, 2)));
        assert_eq!(cmap.cid(0x20, 1), Some(1));
        assert_eq!(cmap.cid(0x8141, 2), Some(634));
        assert_eq!(cmap.cid(0x8185, 2), Some(701));
        assert_eq!(cmap.cid(0x05, 1), Some(1));
        assert_eq!(cmap.cid(0x9000, 2), Some(0));
        assert_eq!(cmap.read(&[0x81], 0), Some((0x81, 1)));
    }

    #[test]
    fn usecmap_chains_to_parent_codespace_and_cids() {
        let child = b"/Base usecmap 1 begincidrange <0100> <01ff> 1000 endcidrange";
        let parsed = CMap::parse(child, &limits());
        assert_eq!(parsed.parent.as_deref(), Some(b"Base".as_slice()));
        let parent_data = b"1 begincodespacerange <0000> <ffff> endcodespacerange 1 begincidrange <0000> <00ff> 0 endcidrange";
        let parent = CMap::parse(parent_data, &limits()).cmap;
        let cmap = parsed.cmap.with_parent(parent);
        assert_eq!(cmap.cid(0x0105, 2), Some(1005));
        assert_eq!(cmap.cid(0x0010, 2), Some(0x10));
        assert_eq!(cmap.read(&[0x01, 0x05, 0x00], 0), Some((0x0105, 2)));
    }

    #[test]
    fn parent_depth_is_bounded() {
        let mut cmap = CMap::identity(WritingMode::Horizontal);
        for _ in 0_i32..16_i32 {
            cmap = CMap::parse(b"", &limits()).cmap.with_parent(cmap);
        }
        assert!(cmap.cid(1, 2).is_some());
    }

    #[test]
    fn identity_and_unicode_predefined_cmaps() {
        let identity = CMap::predefined(b"Identity-H").expect("identity");
        assert!(identity.is_identity() && !identity.is_vertical());
        assert_eq!(identity.read(&[0x12, 0x34, 0x56], 0), Some((0x1234, 2)));
        assert_eq!(identity.read(&[0x12], 0), None);
        assert_eq!(identity.cid(0x1234, 2), Some(0x1234));
        let vertical = CMap::predefined(b"Identity-V").expect("identity-v");
        assert!(vertical.is_vertical());
        for name in [
            "UniGB-UCS2-H",
            "UniCNS-UCS2-V",
            "UniJIS-UCS2-HW-H",
            "UniKS-UCS2-H",
            "UniGB-UTF16-H",
            "UniJIS-UTF16-V",
        ] {
            let cmap = CMap::predefined(name.as_bytes()).expect(name);
            assert!(cmap.is_unicode_keyed());
            assert_eq!(cmap.is_vertical(), name.ends_with("-V"));
            assert_eq!(cmap.cid(0x4E00, 2), None);
        }
        assert!(CMap::predefined(b"90ms-RKSJ-H").is_none());
        assert!(CMap::predefined(b"UniJIS-UTF8-H").is_none());
        assert!(CMap::predefined(b"").is_none());
    }

    #[test]
    fn ucs2_and_utf16_decode_direct_unicode() {
        let ucs2 = CMap::predefined(b"UniGB-UCS2-H").expect("ucs2");
        assert_eq!(ucs2.read(&[0x4E, 0x2D, 0x65, 0x87], 2), Some((0x6587, 2)));
        assert_eq!(ucs2.direct_unicode(0x4E2D), Some(vec![0x4E2D]));
        let utf16 = CMap::predefined(b"UniJIS-UTF16-H").expect("utf16");
        assert_eq!(utf16.read(&[0x4E, 0x2D], 0), Some((0x4E2D, 2)));
        let pair = [0xD8, 0x40, 0xDC, 0x0B, 0x00, 0x41];
        let (code, length) = utf16.read(&pair, 0).expect("pair");
        assert_eq!(length, 4);
        assert_eq!(utf16.direct_unicode(code), Some(vec![0x2000B]));
        assert_eq!(utf16.read(&pair, 4), Some((0x41, 2)));
        assert_eq!(utf16.read(&[0xD8, 0x40, 0x00, 0x41], 0), Some((0xD840, 2)));
        assert_eq!(utf16.read(&[0xD8, 0x40], 0), Some((0xD840, 2)));
    }

    #[test]
    fn empty_codespace_defaults_to_two_bytes() {
        let cmap = CMap::parse(b"", &limits()).cmap;
        assert!(cmap.is_empty_table());
        assert_eq!(cmap.read(&[1, 2, 3], 0), Some((0x0102, 2)));
        assert_eq!(cmap.read(&[1], 0), Some((1, 1)));
    }

    #[test]
    fn decode_utf16_handles_odd_and_unpaired_units() {
        assert_eq!(decode_utf16(&[0x41]), vec![0x41]);
        assert_eq!(decode_utf16(&[0xD8, 0x00]), vec![0xD800]);
        assert_eq!(decode_utf16(&[0xD8, 0x00, 0x00, 0x41]), vec![0xD800, 0x41]);
        assert_eq!(decode_utf16(&[]), Vec::<u32>::new());
        assert!(!text_usable(&[0xD800]));
        assert!(!text_usable(&[]));
        assert!(text_usable(&[0x41, 0x20]));
    }

    #[test]
    fn garbage_never_panics() {
        let mut seed = 0x9E37_79B9_u32;
        let keywords: [&[u8]; 8] = [
            b" begincodespacerange ",
            b" beginbfchar ",
            b" beginbfrange ",
            b" begincidrange ",
            b" begincidchar ",
            b" beginnotdefrange ",
            b" usecmap ",
            b" [ ",
        ];
        for round in 0..2048_usize {
            let mut data = Vec::new();
            for _ in 0..(8 + round.rem_euclid(40)) {
                seed = seed.wrapping_mul(1_103_515_245).wrapping_add(12_345);
                match (seed >> 16_i32).rem_euclid(6) {
                    0 => data.extend_from_slice(
                        keywords[widen(seed >> 20_i32).rem_euclid(keywords.len())],
                    ),
                    1 => data.extend_from_slice(b"<00"),
                    2 => data.extend_from_slice(b"<ffff> "),
                    3 => data.push(u8::try_from((seed >> 8_i32) & 0xFF).unwrap()),
                    4 => data.extend_from_slice(b" 12345678901234567890 "),
                    _ => data.extend_from_slice(b"> ] "),
                }
            }
            let map = UnicodeMap::parse(&data, &limits());
            drop(black_box(map.lookup(1)));
            let parsed = CMap::parse(&data, &limits());
            let _: Option<(u32, usize)> = black_box(parsed.cmap.read(&data, 0));
            let _: Option<u32> = black_box(parsed.cmap.cid(0x41, 1));
            let _: Option<u32> = black_box(parsed.cmap.cid(0x4141, 2));
        }
    }
}
