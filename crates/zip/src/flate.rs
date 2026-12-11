use crate::error::{ZipError, ZipErrorCode, ZipResult};
use core::iter;

const _: () = assert!(
    usize::BITS >= u32::BITS,
    "usize must be at least 32 bits wide"
);

const WINDOW: usize = 1 << 15;
const WINDOW_MASK: usize = WINDOW - 1;
const HASH_SIZE: usize = 1 << 15;
const HASH_MASK: u32 = (1 << 15) - 1;
const MIN_MATCH: usize = 3;
const MAX_MATCH: usize = 258;
const FAST_MAX_CHAIN: usize = 48;
const BEST_MAX_CHAIN: usize = 128;
const NICE_MATCH: usize = 128;
const BLOCK_TOKENS: usize = 1 << 15;
const MAX_STORED: usize = 0xFFFF;
const NO_POSITION: u32 = u32::MAX;
const MATCH_FLAG: u32 = 1 << 31;
const LITERAL_CODES: usize = 286;
const DISTANCE_CODES: usize = 30;
const CODE_LENGTH_CODES: usize = 19;
const END_OF_BLOCK: usize = 256;
const MAX_CODE_BITS: u8 = 15;
const MAX_LENGTH_CODE_BITS: u8 = 7;

const MAX_BITS: usize = 15;
const FAST_BITS: u32 = 10;
const FAST_SIZE: usize = 1 << FAST_BITS;
const FAST_MASK: u64 = (1 << FAST_BITS) - 1;
const MAX_SYMBOLS: usize = 288;
const INITIAL_INFLATE_CAP: usize = 0x0001_0000;

const LENGTH_BASE: [u16; 29] = [
    3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131,
    163, 195, 227, 258,
];

const LENGTH_EXTRA: [u8; 29] = [
    0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0,
];

#[expect(
    clippy::decimal_literal_representation,
    reason = "RFC 1951 section 3.2.5 lists the distance base table in decimal"
)]
const DISTANCE_BASE: [u16; 30] = [
    1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537,
    2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577,
];

const DISTANCE_EXTRA: [u8; 30] = [
    0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13,
    13,
];

const CODE_LENGTH_ORDER: [u8; 19] = [
    16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15,
];

const FIXED_DIST_LENS: [u8; 32] = [5_u8; 32];

#[derive(Clone, Copy)]
enum BlockFinality {
    Final,
    Intermediate,
}

#[derive(Clone, Copy)]
enum Matching {
    Greedy,
    Lazy,
}

#[derive(Clone, Copy)]
enum TreeKind {
    CodeLength,
    Distance,
    LiteralLength,
}

struct BitReader<'data> {
    bit_buf: u64,
    bit_count: u32,
    data: &'data [u8],
    pos: usize,
}

struct BitWriter {
    buffer: u64,
    count: u32,
    out: Vec<u8>,
}

struct Block<'data> {
    distance_freq: [u32; DISTANCE_CODES],
    literal_freq: [u32; LITERAL_CODES],
    raw: &'data [u8],
    tokens: &'data [u32],
}

struct Code {
    bits: Vec<u16>,
    lengths: Vec<u8>,
}

struct Header {
    code_lengths: Code,
    distance_count: usize,
    literal_count: usize,
    runs: Vec<(u8, u8)>,
}

struct Huffman {
    counts: [u16; MAX_BITS + 1],
    empty: bool,
    fast: [u32; FAST_SIZE],
    first_code: [u16; MAX_BITS + 1],
    max_bits: u8,
    offset: [u16; MAX_BITS + 1],
    symbols: [u16; MAX_SYMBOLS],
}

struct Matcher {
    head: Vec<u32>,
    previous: Vec<u32>,
}

impl<'data> BitReader<'data> {
    fn align_byte(&mut self) {
        let whole = widen(self.bit_count >> 3_i32);
        self.pos = self.pos.saturating_sub(whole);
        self.bit_buf = 0;
        self.bit_count = 0;
    }

    fn copy_stored_bytes(&mut self, out: &mut Vec<u8>, len: usize, max: usize) -> ZipResult<()> {
        self.align_byte();
        let Some(end) = self.pos.checked_add(len) else {
            return Err(ZipError::new(
                ZipErrorCode::CorruptDeflate,
                "stored block length overflow",
            ));
        };
        let chunk = self
            .data
            .get(self.pos..end)
            .ok_or_else(|| ZipError::new(ZipErrorCode::CorruptDeflate, "truncated stored block"))?;
        let new_len = out.len().checked_add(chunk.len()).ok_or_else(|| {
            ZipError::new(ZipErrorCode::LimitExceeded, "inflated output exceeds limit")
        })?;
        if new_len > max {
            return Err(ZipError::new(
                ZipErrorCode::LimitExceeded,
                "inflated output exceeds limit",
            ));
        }
        out.extend_from_slice(chunk);
        self.pos = end;
        Ok(())
    }

    const fn new(data: &'data [u8]) -> Self {
        Self {
            bit_buf: 0,
            bit_count: 0,
            data,
            pos: 0,
        }
    }

    #[inline]
    fn refill(&mut self) {
        if let Some(chunk) = self
            .pos
            .checked_add(8)
            .and_then(|end| self.data.get(self.pos..end))
            && let Ok(bytes) = <[u8; 8]>::try_from(chunk)
        {
            let word = u64::from_le_bytes(bytes);
            self.bit_buf |= word << self.bit_count;
            let consumed = 63_u32.saturating_sub(self.bit_count) >> 3_i32;
            self.pos = self.pos.saturating_add(widen(consumed));
            self.bit_count = self.bit_count.saturating_add(consumed << 3_i32);
            return;
        }
        while self.bit_count <= 56 {
            let Some(byte) = self.data.get(self.pos) else {
                break;
            };
            self.bit_buf |= u64::from(*byte) << self.bit_count;
            self.bit_count = self.bit_count.saturating_add(8);
            self.pos = self.pos.saturating_add(1);
        }
    }

    #[inline]
    fn take_bits(&mut self, count: u8) -> Option<u32> {
        let count_u32 = u32::from(count);
        if count_u32 == 0 {
            return Some(0);
        }
        if self.bit_count < count_u32 {
            self.refill();
            if self.bit_count < count_u32 {
                return None;
            }
        }
        let value = u32::try_from(self.bit_buf & ((1_u64 << count_u32).saturating_sub(1)))
            .unwrap_or(u32::MAX);
        self.bit_buf >>= count_u32;
        self.bit_count = self.bit_count.saturating_sub(count_u32);
        Some(value)
    }
}

impl BitWriter {
    fn align(&mut self) {
        if self.count & 7 != 0 {
            self.put(0, 8_u32.saturating_sub(self.count & 7));
        }
        self.flush();
    }

    fn flush(&mut self) {
        while self.count >= 8 {
            self.out.push(u8::try_from(self.buffer & 0xFF).unwrap_or(0));
            self.buffer >>= 8_i32;
            self.count = self.count.saturating_sub(8);
        }
    }

    fn put(&mut self, value: u32, bits: u32) {
        if bits == 0 {
            return;
        }
        let mask = (1_u64 << bits).wrapping_sub(1);
        self.buffer |= (u64::from(value) & mask) << self.count;
        self.count = self.count.saturating_add(bits);
        if self.count >= 32 {
            self.flush();
        }
    }
}

impl<'data> Block<'data> {
    fn new(raw: &'data [u8], tokens: &'data [u32]) -> Self {
        let mut literal_freq = [0_u32; LITERAL_CODES];
        let mut distance_freq = [0_u32; DISTANCE_CODES];
        for &token in tokens {
            if token & MATCH_FLAG == 0 {
                bump(&mut literal_freq, widen(token));
            } else {
                let (length, distance) = unpack(token);
                bump(
                    &mut literal_freq,
                    257_usize.saturating_add(length_code(length)),
                );
                bump(&mut distance_freq, distance_code(distance));
            }
        }
        bump(&mut literal_freq, END_OF_BLOCK);
        Self {
            distance_freq,
            literal_freq,
            raw,
            tokens,
        }
    }

    fn payload_bits(&self, literal: &[u8], distance: &[u8]) -> u64 {
        let mut total = 0_u64;
        for (symbol, &freq) in self.literal_freq.iter().enumerate() {
            let length = u64::from(literal.get(symbol).copied().unwrap_or(0));
            let extra = symbol
                .checked_sub(257)
                .and_then(|code| LENGTH_EXTRA.get(code))
                .map_or(0, |bits| u64::from(*bits));
            total =
                total.saturating_add(u64::from(freq).saturating_mul(length.saturating_add(extra)));
        }
        for (symbol, &freq) in self.distance_freq.iter().enumerate() {
            let length = u64::from(distance.get(symbol).copied().unwrap_or(0));
            let extra = u64::from(DISTANCE_EXTRA.get(symbol).copied().unwrap_or(0));
            total =
                total.saturating_add(u64::from(freq).saturating_mul(length.saturating_add(extra)));
        }
        total
    }

    fn write(&self, writer: &mut BitWriter, finality: BlockFinality, fixed: &(Code, Code)) {
        let final_bit = u32::from(matches!(finality, BlockFinality::Final));
        let literal = Code::from_lengths(huffman_lengths(&self.literal_freq, MAX_CODE_BITS));
        let mut distance_lengths = huffman_lengths(&self.distance_freq, MAX_CODE_BITS);
        if distance_lengths.iter().all(|&length| length == 0)
            && let Some(first) = distance_lengths.first_mut()
        {
            *first = 1;
        }
        let distance = Code::from_lengths(distance_lengths);
        let header = Header::new(&literal, &distance);
        let dynamic_bits = header
            .bits()
            .saturating_add(self.payload_bits(&literal.lengths, &distance.lengths));
        let fixed_bits = self.payload_bits(&fixed.0.lengths, &fixed.1.lengths);
        let stored_bits = u64::try_from(self.raw.len())
            .unwrap_or(u64::MAX)
            .saturating_add(5)
            .saturating_mul(8)
            .saturating_add(
                u64::try_from(self.raw.len().saturating_div(MAX_STORED))
                    .unwrap_or(0)
                    .saturating_mul(40),
            );
        if stored_bits <= dynamic_bits.min(fixed_bits) {
            write_stored(writer, self.raw, finality);
        } else if fixed_bits <= dynamic_bits {
            writer.put(final_bit | 2, 3);
            self.write_tokens(writer, &fixed.0, &fixed.1);
        } else {
            writer.put(final_bit | 4, 3);
            header.write(writer);
            self.write_tokens(writer, &literal, &distance);
        }
    }

    fn write_tokens(&self, writer: &mut BitWriter, literal: &Code, distance: &Code) {
        for &token in self.tokens {
            if token & MATCH_FLAG == 0 {
                literal.put(writer, widen(token));
                continue;
            }
            let (length, offset) = unpack(token);
            let length_index = length_code(length);
            literal.put(writer, 257_usize.saturating_add(length_index));
            let base = usize::from(LENGTH_BASE.get(length_index).copied().unwrap_or(3));
            let extra = u32::from(LENGTH_EXTRA.get(length_index).copied().unwrap_or(0));
            writer.put(
                u32::try_from(length.saturating_sub(base)).unwrap_or(0),
                extra,
            );
            let distance_index = distance_code(offset);
            distance.put(writer, distance_index);
            let distance_base =
                usize::from(DISTANCE_BASE.get(distance_index).copied().unwrap_or(1));
            let distance_extra =
                u32::from(DISTANCE_EXTRA.get(distance_index).copied().unwrap_or(0));
            writer.put(
                u32::try_from(offset.saturating_sub(distance_base)).unwrap_or(0),
                distance_extra,
            );
        }
        literal.put(writer, END_OF_BLOCK);
    }
}

impl Code {
    fn from_lengths(lengths: Vec<u8>) -> Self {
        let mut counts = [0_u16; 16];
        for &length in &lengths {
            if let Some(slot) = counts.get_mut(usize::from(length)) {
                *slot = slot.saturating_add(1);
            }
        }
        if let Some(zero) = counts.first_mut() {
            *zero = 0;
        }
        let mut next = [0_u16; 16];
        let mut code = 0_u16;
        for bits in 1..16_usize {
            let previous = counts.get(bits.saturating_sub(1)).copied().unwrap_or(0);
            code = code.wrapping_add(previous) << 1_i32;
            if let Some(slot) = next.get_mut(bits) {
                *slot = code;
            }
        }
        let bits = lengths
            .iter()
            .map(|&length| {
                if length == 0 {
                    return 0;
                }
                let Some(slot) = next.get_mut(usize::from(length)) else {
                    return 0;
                };
                let assigned = *slot;
                *slot = slot.wrapping_add(1);
                assigned.reverse_bits() >> 16_u32.saturating_sub(u32::from(length))
            })
            .collect();
        Self { bits, lengths }
    }

    fn put(&self, writer: &mut BitWriter, symbol: usize) {
        let bits = self.bits.get(symbol).copied().unwrap_or(0);
        let length = self.lengths.get(symbol).copied().unwrap_or(0);
        writer.put(u32::from(bits), u32::from(length));
    }
}

impl Header {
    fn bits(&self) -> u64 {
        let mut total = 14_u64
            .saturating_add(3_u64.saturating_mul(u64::try_from(self.order_count()).unwrap_or(19)));
        for &(symbol, _) in &self.runs {
            let length = u64::from(
                self.code_lengths
                    .lengths
                    .get(usize::from(symbol))
                    .copied()
                    .unwrap_or(0),
            );
            let extra = match symbol {
                16 => 2,
                17 => 3,
                18 => 7,
                _ => 0,
            };
            total = total.saturating_add(length.saturating_add(extra));
        }
        total
    }

    fn new(literal: &Code, distance: &Code) -> Self {
        let literal_count = used_prefix(&literal.lengths, 257);
        let distance_count = used_prefix(&distance.lengths, 1);
        let mut joined: Vec<u8> = Vec::with_capacity(literal_count.saturating_add(distance_count));
        joined.extend_from_slice(literal.lengths.get(..literal_count).unwrap_or_default());
        joined.extend_from_slice(distance.lengths.get(..distance_count).unwrap_or_default());
        let runs = run_length_encode(&joined);
        let mut freq = [0_u32; CODE_LENGTH_CODES];
        for &(symbol, _) in &runs {
            if let Some(slot) = freq.get_mut(usize::from(symbol)) {
                *slot = slot.saturating_add(1);
            }
        }
        let code_lengths = Code::from_lengths(huffman_lengths(&freq, MAX_LENGTH_CODE_BITS));
        Self {
            code_lengths,
            distance_count,
            literal_count,
            runs,
        }
    }

    fn order_count(&self) -> usize {
        let mut count = CODE_LENGTH_CODES;
        while count > 4 {
            let symbol = CODE_LENGTH_ORDER
                .get(count.saturating_sub(1))
                .copied()
                .unwrap_or(0);
            if self
                .code_lengths
                .lengths
                .get(usize::from(symbol))
                .copied()
                .unwrap_or(0)
                != 0
            {
                break;
            }
            count = count.saturating_sub(1);
        }
        count
    }

    fn write(&self, writer: &mut BitWriter) {
        let order_count = self.order_count();
        writer.put(
            u32::try_from(self.literal_count.saturating_sub(257)).unwrap_or(0),
            5,
        );
        writer.put(
            u32::try_from(self.distance_count.saturating_sub(1)).unwrap_or(0),
            5,
        );
        writer.put(u32::try_from(order_count.saturating_sub(4)).unwrap_or(0), 4);
        for &symbol in CODE_LENGTH_ORDER.get(..order_count).unwrap_or_default() {
            let length = self
                .code_lengths
                .lengths
                .get(usize::from(symbol))
                .copied()
                .unwrap_or(0);
            writer.put(u32::from(length), 3);
        }
        for &(symbol, extra) in &self.runs {
            self.code_lengths.put(writer, usize::from(symbol));
            match symbol {
                16 => writer.put(u32::from(extra), 2),
                17 => writer.put(u32::from(extra), 3),
                18 => writer.put(u32::from(extra), 7),
                _ => {}
            }
        }
    }
}

impl Huffman {
    fn build(&mut self, lengths: &[u8], kind: TreeKind) -> ZipResult<()> {
        let mut counts = [0_u16; MAX_BITS + 1];
        let mut max_len = 0_u8;
        let mut total_symbols = 0_u32;
        for &len in lengths {
            if usize::from(len) > MAX_BITS {
                return Err(ZipError::new(
                    ZipErrorCode::CorruptDeflate,
                    "huffman code length exceeds 15 bits",
                ));
            }
            if len > 0 {
                max_len = max_len.max(len);
                total_symbols = total_symbols.saturating_add(1);
                if let Some(entry) = counts.get_mut(usize::from(len)) {
                    *entry = entry.saturating_add(1);
                }
            }
        }

        if total_symbols == 0 {
            if matches!(kind, TreeKind::Distance) {
                self.counts = counts;
                self.max_bits = 0;
                self.empty = true;
                self.fast.fill(0);
                return Ok(());
            }
            return Err(ZipError::new(
                ZipErrorCode::CorruptDeflate,
                "empty huffman tree",
            ));
        }

        let mut available = 1_u32;
        for bits in 1..=MAX_BITS {
            available <<= 1_i32;
            let count = u32::from(counts.get(bits).copied().unwrap_or(0));
            if count > available {
                return Err(ZipError::new(
                    ZipErrorCode::CorruptDeflate,
                    "oversubscribed huffman tree",
                ));
            }
            available = available.saturating_sub(count);
        }

        let single_symbol_ok = total_symbols == 1 && counts.get(1).copied().unwrap_or(0) == 1;
        if available != 0 && !single_symbol_ok {
            return Err(ZipError::new(
                ZipErrorCode::CorruptDeflate,
                "incomplete huffman tree",
            ));
        }

        let mut code = 0_u16;
        let mut symbol_offset = 0_u16;
        for bits in 1..=MAX_BITS {
            let prev_count = counts.get(bits.saturating_sub(1)).copied().unwrap_or(0);
            code = code.saturating_add(prev_count) << 1_i32;
            if let Some(dst) = self.first_code.get_mut(bits) {
                *dst = code;
            }
            if let Some(dst) = self.offset.get_mut(bits) {
                *dst = symbol_offset;
            }
            symbol_offset = symbol_offset.saturating_add(counts.get(bits).copied().unwrap_or(0));
        }

        let mut fill = self.offset;
        for (sym, &len) in lengths.iter().enumerate() {
            if len == 0 {
                continue;
            }
            if let Some(at) = fill.get_mut(usize::from(len)) {
                if let Some(cell) = self.symbols.get_mut(usize::from(*at)) {
                    *cell = u16::try_from(sym).unwrap_or(u16::MAX);
                }
                *at = at.saturating_add(1);
            }
        }

        self.fast.fill(0);
        let fast_max = usize::from(max_len).min(widen(FAST_BITS));
        for len in 1..=fast_max {
            let first = u32::from(self.first_code.get(len).copied().unwrap_or(0));
            let count = usize::from(counts.get(len).copied().unwrap_or(0));
            let base = usize::from(self.offset.get(len).copied().unwrap_or(0));
            let len32 = u32::try_from(len).unwrap_or(u32::MAX);
            let symbols = self
                .symbols
                .get(base..base.saturating_add(count))
                .unwrap_or_default();
            for (assigned_code, &sym) in (first..).zip(symbols) {
                if assigned_code >= (1_u32 << len32) {
                    break;
                }
                let reversed = assigned_code.reverse_bits() >> 32_u32.saturating_sub(len32);
                let entry = (len32 << 16_i32) | u32::from(sym);
                for cell in self
                    .fast
                    .iter_mut()
                    .skip(widen(reversed))
                    .step_by(1_usize << len)
                {
                    *cell = entry;
                }
            }
        }

        self.counts = counts;
        self.max_bits = max_len;
        self.empty = false;
        Ok(())
    }

    const fn new() -> Self {
        Self {
            counts: [0; MAX_BITS + 1],
            empty: true,
            fast: [0; FAST_SIZE],
            first_code: [0; MAX_BITS + 1],
            max_bits: 0,
            offset: [0; MAX_BITS + 1],
            symbols: [0; MAX_SYMBOLS],
        }
    }
}

impl Matcher {
    fn chain_hash(data: &[u8], position: usize) -> Option<usize> {
        let window = data.get(position..position.saturating_add(MIN_MATCH))?;
        let [first, second, third] = *window else {
            return None;
        };
        let mixed = (u32::from(first) << 16_i32) | (u32::from(second) << 8_i32) | u32::from(third);
        Some(widen(
            (mixed.wrapping_mul(0x9E37_79B1) >> 17_i32) & HASH_MASK,
        ))
    }

    fn insert(&mut self, data: &[u8], position: usize) {
        let Some(hash) = Self::chain_hash(data, position) else {
            return;
        };
        let Ok(current) = u32::try_from(position) else {
            return;
        };
        let Some(head) = self.head.get_mut(hash) else {
            return;
        };
        let previous = *head;
        *head = current;
        if let Some(slot) = self.previous.get_mut(position & WINDOW_MASK) {
            *slot = previous;
        }
    }

    fn insert_run(&mut self, data: &[u8], position: usize, length: usize) {
        for offset in 0..length {
            self.insert(data, position.saturating_add(offset));
        }
    }

    fn longest(&self, data: &[u8], position: usize, max_chain: usize) -> (usize, usize) {
        let Some(hash) = Self::chain_hash(data, position) else {
            return (0, 0);
        };
        let limit = MAX_MATCH.min(data.len().saturating_sub(position));
        let Some(target) = data.get(position..position.saturating_add(limit)) else {
            return (0, 0);
        };
        let mut candidate = self.head.get(hash).copied().unwrap_or(NO_POSITION);
        let mut best_length = 0_usize;
        let mut best_distance = 0_usize;
        for _ in 0..max_chain {
            if candidate == NO_POSITION {
                break;
            }
            let start = widen(candidate);
            if start >= position {
                break;
            }
            let distance = position.saturating_sub(start);
            if distance > WINDOW {
                break;
            }
            let length = data
                .get(start..)
                .map_or(0, |earlier| common_prefix(earlier, target));
            if length > best_length {
                best_length = length;
                best_distance = distance;
                if length >= NICE_MATCH || length == limit {
                    break;
                }
            }
            let next = self
                .previous
                .get(start & WINDOW_MASK)
                .copied()
                .unwrap_or(NO_POSITION);
            if next == NO_POSITION || widen(next) >= start {
                break;
            }
            candidate = next;
        }
        (best_length, best_distance)
    }

    fn new() -> Self {
        Self {
            head: vec![NO_POSITION; HASH_SIZE],
            previous: vec![NO_POSITION; WINDOW],
        }
    }
}

fn bump(freq: &mut [u32], symbol: usize) {
    if let Some(slot) = freq.get_mut(symbol) {
        *slot = slot.saturating_add(1);
    }
}

fn common_prefix(earlier: &[u8], target: &[u8]) -> usize {
    let mut length = 0_usize;
    let (left, _) = earlier.as_chunks::<8>();
    let (right, _) = target.as_chunks::<8>();
    for (left_word, right_word) in left.iter().zip(right) {
        let difference = u64::from_le_bytes(*left_word) ^ u64::from_le_bytes(*right_word);
        if difference != 0 {
            return length.saturating_add(widen(difference.trailing_zeros() >> 3_i32));
        }
        length = length.saturating_add(8);
    }
    let tail_left = earlier.get(length..).unwrap_or_default();
    let tail_right = target.get(length..).unwrap_or_default();
    length.saturating_add(
        tail_left
            .iter()
            .zip(tail_right)
            .take_while(|(left_byte, right_byte)| left_byte == right_byte)
            .count(),
    )
}

fn copy_match(out: &mut Vec<u8>, distance: usize, length: usize, max: usize) -> ZipResult<()> {
    if distance == 0 || distance > out.len() {
        return Err(ZipError::new(
            ZipErrorCode::CorruptDeflate,
            "invalid back-reference distance",
        ));
    }
    let new_len = out.len().checked_add(length).ok_or_else(|| {
        ZipError::new(ZipErrorCode::LimitExceeded, "inflated output exceeds limit")
    })?;
    if new_len > max {
        return Err(ZipError::new(
            ZipErrorCode::LimitExceeded,
            "inflated output exceeds limit",
        ));
    }
    let start = out.len().saturating_sub(distance);
    if distance == 1 {
        let byte = out.get(start).copied().unwrap_or(0);
        out.resize(new_len, byte);
    } else {
        let mut remaining = length;
        while remaining > 0 {
            let available = out.len().saturating_sub(start);
            let chunk = remaining.min(available);
            out.extend_from_within(start..start.saturating_add(chunk));
            remaining = remaining.saturating_sub(chunk);
        }
    }
    Ok(())
}

fn decode_slow(bits: &mut BitReader<'_>, tree: &Huffman) -> Option<u16> {
    let mut code = 0_u32;
    let mut len = 1_u8;
    while len <= tree.max_bits {
        if bits.bit_count == 0 {
            return None;
        }
        let bit = u32::from(bits.bit_buf & 1 == 1);
        bits.bit_buf >>= 1_i32;
        bits.bit_count = bits.bit_count.saturating_sub(1);
        code = (code << 1_i32) | bit;
        let slot = usize::from(len);
        let count = tree.counts.get(slot).copied().unwrap_or(0);
        if count > 0 {
            let first = u32::from(tree.first_code.get(slot).copied().unwrap_or(0));
            let max = first.saturating_add(u32::from(count));
            if code >= first && code < max {
                let base = tree.offset.get(slot).copied().unwrap_or(0);
                let index =
                    usize::from(base.saturating_add(
                        u16::try_from(code.saturating_sub(first)).unwrap_or(u16::MAX),
                    ));
                return tree.symbols.get(index).copied();
            }
        }
        len = len.saturating_add(1);
    }
    None
}

#[expect(
    clippy::inline_always,
    reason = "per-symbol decoding sits in the inner inflate loop"
)]
#[inline(always)]
fn decode_symbol(bits: &mut BitReader<'_>, tree: &Huffman) -> Option<u16> {
    if tree.empty {
        return None;
    }
    if bits.bit_count < u32::try_from(MAX_BITS).unwrap_or(u32::MAX) {
        bits.refill();
    }
    let window = usize::try_from(bits.bit_buf & FAST_MASK).unwrap_or_default();
    let entry = tree.fast.get(window).copied().unwrap_or(0);
    if entry != 0 {
        let len = entry >> 16_i32;
        if len > bits.bit_count {
            return None;
        }
        bits.bit_buf >>= len;
        bits.bit_count = bits.bit_count.saturating_sub(len);
        return u16::try_from(entry & 0xFFFF).ok();
    }
    decode_slow(bits, tree)
}

#[must_use]
#[expect(
    clippy::missing_inline_in_public_items,
    reason = "release LTO chooses inlining across crate boundaries"
)]
pub fn deflate_raw(data: &[u8]) -> Vec<u8> {
    deflate_raw_with(data, FAST_MAX_CHAIN, Matching::Greedy)
}

#[must_use]
#[expect(
    clippy::missing_inline_in_public_items,
    reason = "release LTO chooses inlining across crate boundaries"
)]
pub fn deflate_raw_best(data: &[u8]) -> Vec<u8> {
    deflate_raw_with(data, BEST_MAX_CHAIN, Matching::Lazy)
}

fn deflate_raw_with(data: &[u8], max_chain: usize, matching: Matching) -> Vec<u8> {
    let mut writer = BitWriter {
        buffer: 0,
        count: 0,
        out: Vec::with_capacity(data.len().saturating_div(2).saturating_add(64)),
    };
    let mut matcher = Matcher::new();
    let fixed = (
        Code::from_lengths(fixed_literal_lengths().to_vec()),
        Code::from_lengths(vec![5_u8; DISTANCE_CODES]),
    );
    let mut tokens: Vec<u32> = Vec::with_capacity(BLOCK_TOKENS.saturating_add(MAX_MATCH));
    let mut position = 0_usize;
    let mut emitted_final = false;
    let mut pending = None;
    while position < data.len() || !emitted_final {
        let block_start = position;
        tokens.clear();
        while position < data.len() && tokens.len() < BLOCK_TOKENS {
            let (length, distance) = pending
                .take()
                .unwrap_or_else(|| matcher.longest(data, position, max_chain));
            if matches!(matching, Matching::Lazy) {
                matcher.insert(data, position);
                if length < MIN_MATCH {
                    tokens.push(u32::from(data.get(position).copied().unwrap_or(0)));
                    position = position.saturating_add(1);
                    continue;
                }
                if length < NICE_MATCH {
                    let next = matcher.longest(data, position.saturating_add(1), max_chain);
                    if next.0 > length {
                        tokens.push(u32::from(data.get(position).copied().unwrap_or(0)));
                        position = position.saturating_add(1);
                        pending = Some(next);
                        continue;
                    }
                }
                tokens.push(match_token(length, distance));
                matcher.insert_run(data, position.saturating_add(1), length.saturating_sub(1));
                position = position.saturating_add(length);
                continue;
            }
            if length >= MIN_MATCH {
                tokens.push(match_token(length, distance));
                matcher.insert_run(data, position, length);
                position = position.saturating_add(length);
            } else {
                tokens.push(u32::from(data.get(position).copied().unwrap_or(0)));
                matcher.insert(data, position);
                position = position.saturating_add(1);
            }
        }
        let last = position >= data.len();
        let block = Block::new(data.get(block_start..position).unwrap_or_default(), &tokens);
        let finality = if last {
            BlockFinality::Final
        } else {
            BlockFinality::Intermediate
        };
        block.write(&mut writer, finality, &fixed);
        emitted_final = last;
    }
    writer.align();
    writer.out
}

fn distance_code(distance: usize) -> usize {
    let value = u16::try_from(distance).unwrap_or(u16::MAX);
    DISTANCE_BASE
        .partition_point(|&base| base <= value)
        .saturating_sub(1)
}

fn fixed_literal_lengths() -> [u8; 288] {
    let mut lengths = [8_u8; 288];
    for (symbol, slot) in lengths.iter_mut().enumerate() {
        *slot = match symbol {
            0..=143 | 280.. => 8,
            144..=255 => 9,
            _ => 7,
        };
    }
    lengths
}

fn fixed_trees() -> ZipResult<(Huffman, Huffman)> {
    let mut lit = Huffman::new();
    lit.build(&fixed_literal_lengths(), TreeKind::LiteralLength)?;
    let mut dist = Huffman::new();
    dist.build(&FIXED_DIST_LENS, TreeKind::Distance)?;
    Ok((lit, dist))
}

fn huffman_lengths(freq: &[u32], max_bits: u8) -> Vec<u8> {
    let mut lengths = vec![0_u8; freq.len()];
    let mut leaves: Vec<(u32, usize)> = freq
        .iter()
        .enumerate()
        .filter(|(_, weight)| **weight > 0)
        .map(|(symbol, weight)| (*weight, symbol))
        .collect();
    if let [(_, only)] = leaves.as_slice() {
        if let Some(slot) = lengths.get_mut(*only) {
            *slot = 1;
        }
        return lengths;
    }
    if leaves.is_empty() {
        return lengths;
    }
    insertion_sort(&mut leaves);
    let leaf_count = leaves.len();
    let node_count = leaf_count.saturating_mul(2).saturating_sub(1);
    let mut weights: Vec<u64> = leaves
        .iter()
        .map(|(weight, _)| u64::from(*weight))
        .collect();
    weights.resize(node_count, 0);
    let mut parent: Vec<usize> = vec![0; node_count];
    let mut next_leaf = 0_usize;
    let mut next_internal = leaf_count;
    for created in leaf_count..node_count {
        let mut pick = || {
            let leaf_weight = weights
                .get(next_leaf)
                .copied()
                .filter(|_| next_leaf < leaf_count);
            let internal_weight = weights
                .get(next_internal)
                .copied()
                .filter(|_| next_internal < created);
            let take_leaf = match (leaf_weight, internal_weight) {
                (Some(leaf), Some(internal)) => leaf <= internal,
                (Some(_), None) => true,
                (None, Some(_) | None) => false,
            };
            if take_leaf {
                next_leaf = next_leaf.saturating_add(1);
                next_leaf.saturating_sub(1)
            } else {
                next_internal = next_internal.saturating_add(1);
                next_internal.saturating_sub(1)
            }
        };
        let left = pick();
        let right = pick();
        let total = weights
            .get(left)
            .copied()
            .unwrap_or(0)
            .saturating_add(weights.get(right).copied().unwrap_or(0));
        if let Some(slot) = weights.get_mut(created) {
            *slot = total;
        }
        for child in [left, right] {
            if let Some(slot) = parent.get_mut(child) {
                *slot = created;
            }
        }
    }
    let mut depth: Vec<u32> = vec![0; node_count];
    for node in (0..node_count.saturating_sub(1)).rev() {
        let above = parent
            .get(node)
            .and_then(|up| depth.get(*up))
            .copied()
            .unwrap_or(0);
        if let Some(slot) = depth.get_mut(node) {
            *slot = above.saturating_add(1);
        }
    }
    let mut counts = [0_u32; 64];
    for bits in depth.iter().take(leaf_count) {
        if let Some(slot) = counts.get_mut(widen((*bits).min(63))) {
            *slot = slot.saturating_add(1);
        }
    }
    limit_lengths(&mut counts, usize::from(max_bits));
    let mut ranked = leaves.iter().rev();
    for bits in 1..=max_bits {
        for _ in 0..counts.get(usize::from(bits)).copied().unwrap_or(0) {
            if let Some(slot) = ranked
                .next()
                .and_then(|(_, symbol)| lengths.get_mut(*symbol))
            {
                *slot = bits;
            }
        }
    }
    lengths
}

fn inflate_block(
    bits: &mut BitReader<'_>,
    out: &mut Vec<u8>,
    max: usize,
    lit: &Huffman,
    dist: &Huffman,
) -> ZipResult<()> {
    loop {
        let sym = decode_symbol(bits, lit).ok_or_else(|| {
            ZipError::new(
                ZipErrorCode::CorruptDeflate,
                "truncated or invalid literal/length symbol",
            )
        })?;
        if sym < 256 {
            if out.len() >= max {
                return Err(ZipError::new(
                    ZipErrorCode::LimitExceeded,
                    "inflated output exceeds limit",
                ));
            }
            out.push(u8::try_from(sym).unwrap_or(0));
            continue;
        }
        if sym == 256 {
            return Ok(());
        }
        let length_idx = usize::from(sym.saturating_sub(257));
        let base =
            usize::from(LENGTH_BASE.get(length_idx).copied().ok_or_else(|| {
                ZipError::new(ZipErrorCode::CorruptDeflate, "invalid length symbol")
            })?);
        let extra_len = LENGTH_EXTRA.get(length_idx).copied().ok_or_else(|| {
            ZipError::new(ZipErrorCode::CorruptDeflate, "invalid length extra count")
        })?;
        let extra = match extra_len {
            0 => 0_usize,
            count => widen(bits.take_bits(count).ok_or_else(|| {
                ZipError::new(ZipErrorCode::CorruptDeflate, "truncated length extra bits")
            })?),
        };
        let length = base.saturating_add(extra);
        let dist_sym = decode_symbol(bits, dist).ok_or_else(|| {
            ZipError::new(
                ZipErrorCode::CorruptDeflate,
                "truncated or invalid distance symbol",
            )
        })?;
        let dist_idx = usize::from(dist_sym);
        let dist_base = usize::from(DISTANCE_BASE.get(dist_idx).copied().ok_or_else(|| {
            ZipError::new(ZipErrorCode::CorruptDeflate, "invalid distance symbol")
        })?);
        let dist_extra = DISTANCE_EXTRA.get(dist_idx).copied().ok_or_else(|| {
            ZipError::new(ZipErrorCode::CorruptDeflate, "invalid distance extra count")
        })?;
        let dist_bits = match dist_extra {
            0 => 0_usize,
            count => widen(bits.take_bits(count).ok_or_else(|| {
                ZipError::new(
                    ZipErrorCode::CorruptDeflate,
                    "truncated distance extra bits",
                )
            })?),
        };
        let distance = dist_base.saturating_add(dist_bits);
        copy_match(out, distance, length, max)?;
    }
}

#[expect(
    clippy::missing_errors_doc,
    clippy::missing_inline_in_public_items,
    reason = "internal crate error contract is ZipResult"
)]
pub fn inflate_raw(data: &[u8], max_output: usize) -> ZipResult<Vec<u8>> {
    let initial_cap = data
        .len()
        .saturating_mul(2)
        .min(max_output)
        .min(INITIAL_INFLATE_CAP);
    let mut out = Vec::with_capacity(initial_cap);
    let mut bits = BitReader::new(data);
    let mut final_block = false;
    let mut fixed: Option<(Huffman, Huffman)> = None;
    let mut dynamic = (Huffman::new(), Huffman::new());

    while !final_block {
        let hdr = bits.take_bits(3).ok_or_else(|| {
            ZipError::new(
                ZipErrorCode::CorruptDeflate,
                "truncated deflate block header",
            )
        })?;
        final_block = (hdr & 1) != 0;
        let btype = (hdr >> 1_i32) & 3;
        match btype {
            0 => {
                bits.align_byte();
                let len_bits = bits.take_bits(16).ok_or_else(|| {
                    ZipError::new(ZipErrorCode::CorruptDeflate, "truncated stored length")
                })?;
                let nlen_bits = bits.take_bits(16).ok_or_else(|| {
                    ZipError::new(ZipErrorCode::CorruptDeflate, "truncated stored nlen")
                })?;
                if (len_bits ^ nlen_bits) != 0xFFFF {
                    return Err(ZipError::new(
                        ZipErrorCode::CorruptDeflate,
                        "stored block length complement mismatch",
                    ));
                }
                bits.copy_stored_bytes(&mut out, widen(len_bits), max_output)?;
            }
            1 => {
                if fixed.is_none() {
                    fixed = Some(fixed_trees()?);
                }
                let Some((lit, dist)) = &fixed else {
                    return Err(ZipError::new(
                        ZipErrorCode::CorruptDeflate,
                        "fixed huffman trees unavailable",
                    ));
                };
                inflate_block(&mut bits, &mut out, max_output, lit, dist)?;
            }
            2 => {
                let (lit, dist) = &mut dynamic;
                read_dynamic_trees(&mut bits, lit, dist)?;
                inflate_block(&mut bits, &mut out, max_output, lit, dist)?;
            }
            _ => {
                return Err(ZipError::new(
                    ZipErrorCode::CorruptDeflate,
                    "invalid deflate block type",
                ));
            }
        }
    }

    Ok(out)
}

fn insertion_sort(items: &mut [(u32, usize)]) {
    for index in 1..items.len() {
        let mut position = index;
        while position > 0 && items.get(position.saturating_sub(1)) > items.get(position) {
            items.swap(position.saturating_sub(1), position);
            position = position.saturating_sub(1);
        }
    }
}

fn length_code(length: usize) -> usize {
    let value = u16::try_from(length).unwrap_or(u16::MAX);
    LENGTH_BASE
        .partition_point(|&base| base <= value)
        .saturating_sub(1)
}

fn limit_lengths(counts: &mut [u32; 64], max_bits: usize) {
    let overflow: u32 = counts
        .get(max_bits.saturating_add(1)..)
        .map_or(0, |rest| rest.iter().sum());
    for slot in counts.iter_mut().skip(max_bits.saturating_add(1)) {
        *slot = 0;
    }
    if let Some(slot) = counts.get_mut(max_bits) {
        *slot = slot.saturating_add(overflow);
    }
    let capacity = 1_u64 << max_bits;
    let mut total: u64 = (1..=max_bits)
        .map(|bits| {
            u64::from(counts.get(bits).copied().unwrap_or(0)) << max_bits.saturating_sub(bits)
        })
        .sum();
    while total > capacity {
        if let Some(slot) = counts.get_mut(max_bits) {
            *slot = slot.saturating_sub(1);
        }
        for bits in (1..max_bits).rev() {
            if counts.get(bits).copied().unwrap_or(0) != 0 {
                if let Some(slot) = counts.get_mut(bits) {
                    *slot = slot.saturating_sub(1);
                }
                if let Some(slot) = counts.get_mut(bits.saturating_add(1)) {
                    *slot = slot.saturating_add(2);
                }
                break;
            }
        }
        total = total.saturating_sub(1);
    }
}

fn match_token(length: usize, distance: usize) -> u32 {
    let length_bits = u32::try_from(length.saturating_sub(MIN_MATCH)).unwrap_or(0);
    let distance_bits = u32::try_from(distance).unwrap_or(0);
    MATCH_FLAG | (length_bits << 16_i32) | distance_bits
}

fn read_dynamic_trees(
    bits: &mut BitReader<'_>,
    lit: &mut Huffman,
    dist: &mut Huffman,
) -> ZipResult<()> {
    let hlit = widen(
        bits.take_bits(5)
            .ok_or_else(|| ZipError::new(ZipErrorCode::CorruptDeflate, "truncated hlit"))?
            .saturating_add(257),
    );
    let hdist = widen(
        bits.take_bits(5)
            .ok_or_else(|| ZipError::new(ZipErrorCode::CorruptDeflate, "truncated hdist"))?
            .saturating_add(1),
    );
    let hclen = widen(
        bits.take_bits(4)
            .ok_or_else(|| ZipError::new(ZipErrorCode::CorruptDeflate, "truncated hclen"))?
            .saturating_add(4),
    );
    if hlit > LITERAL_CODES || hdist > DISTANCE_CODES {
        return Err(ZipError::new(
            ZipErrorCode::CorruptDeflate,
            "dynamic huffman table size out of range",
        ));
    }

    let mut clens = [0_u8; CODE_LENGTH_CODES];
    for position in 0..hclen {
        let ord = CODE_LENGTH_ORDER.get(position).copied().ok_or_else(|| {
            ZipError::new(ZipErrorCode::CorruptDeflate, "invalid code length order")
        })?;
        let len = bits
            .take_bits(3)
            .ok_or_else(|| ZipError::new(ZipErrorCode::CorruptDeflate, "truncated code length"))?;
        if let Some(slot) = clens.get_mut(usize::from(ord)) {
            *slot = u8::try_from(len).unwrap_or(0);
        }
    }
    let mut cl_tree = Huffman::new();
    cl_tree.build(&clens, TreeKind::CodeLength)?;

    let expected = hlit.saturating_add(hdist);
    let mut lengths = Vec::with_capacity(expected);
    while lengths.len() < expected {
        let sym = decode_symbol(bits, &cl_tree)
            .ok_or_else(|| ZipError::new(ZipErrorCode::CorruptDeflate, "truncated code lengths"))?;
        if sym < 16 {
            lengths.push(u8::try_from(sym).unwrap_or(0));
        } else if sym == 16 {
            let rep = widen(
                bits.take_bits(2)
                    .ok_or_else(|| ZipError::new(ZipErrorCode::CorruptDeflate, "truncated repeat"))?
                    .saturating_add(3),
            );
            let prev = *lengths.last().ok_or_else(|| {
                ZipError::new(ZipErrorCode::CorruptDeflate, "repeat without previous code")
            })?;
            lengths.extend(iter::repeat_n(prev, rep));
        } else if sym == 17 {
            let rep = widen(
                bits.take_bits(3)
                    .ok_or_else(|| {
                        ZipError::new(ZipErrorCode::CorruptDeflate, "truncated repeat 17")
                    })?
                    .saturating_add(3),
            );
            lengths.extend(iter::repeat_n(0_u8, rep));
        } else if sym == 18 {
            let rep = widen(
                bits.take_bits(7)
                    .ok_or_else(|| {
                        ZipError::new(ZipErrorCode::CorruptDeflate, "truncated repeat 18")
                    })?
                    .saturating_add(11),
            );
            lengths.extend(iter::repeat_n(0_u8, rep));
        } else {
            return Err(ZipError::new(
                ZipErrorCode::CorruptDeflate,
                "invalid code length symbol",
            ));
        }
        if lengths.len() > expected {
            return Err(ZipError::new(
                ZipErrorCode::CorruptDeflate,
                "code length repeat overflows table size",
            ));
        }
    }

    let lit_lengths = lengths.get(..hlit).ok_or_else(|| {
        ZipError::new(
            ZipErrorCode::CorruptDeflate,
            "missing literal/length code lengths",
        )
    })?;
    if lit_lengths.get(END_OF_BLOCK).copied().unwrap_or(0) == 0 {
        return Err(ZipError::new(
            ZipErrorCode::CorruptDeflate,
            "dynamic huffman table omits end-of-block symbol",
        ));
    }
    lit.build(lit_lengths, TreeKind::LiteralLength)?;
    let dist_lengths = lengths.get(hlit..expected).ok_or_else(|| {
        ZipError::new(
            ZipErrorCode::CorruptDeflate,
            "missing distance code lengths",
        )
    })?;
    dist.build(dist_lengths, TreeKind::Distance)
}

fn run_length_encode(lengths: &[u8]) -> Vec<(u8, u8)> {
    let mut runs: Vec<(u8, u8)> = Vec::new();
    let mut index = 0_usize;
    while let Some(&value) = lengths.get(index) {
        let run = lengths
            .get(index..)
            .unwrap_or_default()
            .iter()
            .take_while(|&&next| next == value)
            .count();
        let mut remaining = run;
        if value == 0 {
            while remaining >= 11 {
                let take = remaining.min(138);
                runs.push((18, u8::try_from(take.saturating_sub(11)).unwrap_or(0)));
                remaining = remaining.saturating_sub(take);
            }
            if remaining >= 3 {
                runs.push((17, u8::try_from(remaining.saturating_sub(3)).unwrap_or(0)));
                remaining = 0;
            }
        } else {
            runs.push((value, 0));
            remaining = remaining.saturating_sub(1);
            while remaining >= 3 {
                let take = remaining.min(6);
                runs.push((16, u8::try_from(take.saturating_sub(3)).unwrap_or(0)));
                remaining = remaining.saturating_sub(take);
            }
        }
        for _ in 0..remaining {
            runs.push((value, 0));
        }
        index = index.saturating_add(run);
    }
    runs
}

fn unpack(token: u32) -> (usize, usize) {
    let length = widen((token >> 16_i32) & 0xFF).saturating_add(MIN_MATCH);
    (length, widen(token & 0xFFFF))
}

fn used_prefix(lengths: &[u8], minimum: usize) -> usize {
    let used = lengths
        .iter()
        .rposition(|&length| length != 0)
        .map_or(0, |last| last.saturating_add(1));
    used.max(minimum)
}

#[expect(
    clippy::as_conversions,
    reason = "usize is at least 32 bits wide, asserted at compile time above"
)]
#[inline]
pub(crate) fn widen<T>(value: T) -> usize
where
    T: Into<u32>,
{
    value.into() as usize
}

fn write_stored(writer: &mut BitWriter, raw: &[u8], finality: BlockFinality) {
    let last = matches!(finality, BlockFinality::Final);
    let mut chunks = raw.chunks(MAX_STORED).peekable();
    if chunks.peek().is_none() {
        writer.put(u32::from(last), 3);
        writer.align();
        writer.out.extend_from_slice(&[0, 0, 0xFF, 0xFF]);
        return;
    }
    while let Some(chunk) = chunks.next() {
        let final_chunk = last && chunks.peek().is_none();
        writer.put(u32::from(final_chunk), 3);
        writer.align();
        let length = u16::try_from(chunk.len()).unwrap_or(u16::MAX);
        writer.out.extend_from_slice(&length.to_le_bytes());
        writer.out.extend_from_slice(&(!length).to_le_bytes());
        writer.out.extend_from_slice(chunk);
    }
}
