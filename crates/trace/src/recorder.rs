use crate::{Counter, Span, clock};
use core::cell::RefCell;
use core::ptr;
use core::sync::atomic::{AtomicU8, Ordering};

pub(crate) const NONE: u16 = u16::MAX;
pub const RECORD_LEN: usize = 32;
pub const RECORD_CAPACITY: usize = 4096;

const SPAN_AT: usize = 0;
const PARENT_AT: usize = 2;
const FIRST_KIND_AT: usize = 4;
const SECOND_KIND_AT: usize = 5;
const FIRST_VALUE_AT: usize = 8;
const SECOND_VALUE_AT: usize = 12;
const START_AT: usize = 16;
const END_AT: usize = 24;
const COUNT_AT: usize = 0;
const DROPPED_AT: usize = 4;
const LEN_AT: usize = 8;

static LEVEL: AtomicU8 = AtomicU8::new(0);

type Record = [u8; RECORD_LEN];

std::thread_local! {
    static STATE: RefCell<State> = const { RefCell::new(State::new()) };
}

#[derive(Debug)]
struct State {
    current: u16,
    dropped: u32,
    records: Vec<Record>,
}

impl State {
    fn begin(&mut self, span: Span, now: u64) -> u16 {
        let Some(slot) = self
            .records
            .len()
            .checked_sub(1)
            .filter(|used| *used < RECORD_CAPACITY)
            .and_then(|used| u16::try_from(used).ok())
        else {
            self.dropped = self.dropped.saturating_add(1);
            return NONE;
        };
        let mut record = [0_u8; RECORD_LEN];
        put(&mut record, SPAN_AT, &span.id().to_le_bytes());
        put(&mut record, PARENT_AT, &self.current.to_le_bytes());
        put(&mut record, START_AT, &now.to_le_bytes());
        self.records.push(record);
        self.current = slot;
        slot
    }

    fn count(&mut self, slot: u16, counter: Counter, value: usize) {
        let Some(record) = self.record(slot) else {
            return;
        };
        let saturated = u32::try_from(value).unwrap_or(u32::MAX);
        for (kind_at, value_at) in [
            (FIRST_KIND_AT, FIRST_VALUE_AT),
            (SECOND_KIND_AT, SECOND_VALUE_AT),
        ] {
            let kind = record.get(kind_at).copied();
            if kind == Some(0) || kind == Some(counter.id()) {
                put(record, kind_at, &[counter.id()]);
                put(record, value_at, &saturated.to_le_bytes());
                return;
            }
        }
    }

    fn drain(&mut self) -> *const u8 {
        let count = self.records.len().saturating_sub(1);
        let dropped = self.dropped;
        let Some(header) = self.records.first_mut() else {
            return ptr::null();
        };
        put(
            header,
            COUNT_AT,
            &u32::try_from(count).unwrap_or_default().to_le_bytes(),
        );
        put(header, DROPPED_AT, &dropped.to_le_bytes());
        put(
            header,
            LEN_AT,
            &u32::try_from(RECORD_LEN).unwrap_or_default().to_le_bytes(),
        );
        let data = self.records.as_ptr().cast::<u8>();
        self.records.truncate(1);
        self.current = NONE;
        self.dropped = 0;
        data
    }

    fn end(&mut self, slot: u16, now: u64) {
        let Some(record) = self.record(slot) else {
            return;
        };
        let end = now.max(read_u64(record, START_AT)).max(1);
        put(record, END_AT, &end.to_le_bytes());
        self.current = read_u16(record, PARENT_AT);
    }

    const fn new() -> Self {
        Self {
            current: NONE,
            dropped: 0,
            records: Vec::new(),
        }
    }

    fn record(&mut self, slot: u16) -> Option<&mut Record> {
        let index = usize::from(slot).checked_add(1)?;
        self.records.get_mut(index)
    }

    fn reserve(&mut self) {
        if self.records.capacity() == 0 {
            self.records = Vec::with_capacity(RECORD_CAPACITY.saturating_add(1));
            self.records.push([0; RECORD_LEN]);
        }
    }
}

fn put(record: &mut Record, at: usize, bytes: &[u8]) {
    if let Some(field) = at
        .checked_add(bytes.len())
        .and_then(|end| record.get_mut(at..end))
    {
        field.copy_from_slice(bytes);
    }
}

fn read_u16(record: &Record, at: usize) -> u16 {
    record
        .get(at..)
        .and_then(<[u8]>::first_chunk)
        .map_or(NONE, |bytes| u16::from_le_bytes(*bytes))
}

fn read_u64(record: &Record, at: usize) -> u64 {
    record
        .get(at..)
        .and_then(<[u8]>::first_chunk)
        .map_or(0, |bytes| u64::from_le_bytes(*bytes))
}

#[inline]
pub(crate) fn active(level: u8) -> bool {
    LEVEL.load(Ordering::Relaxed) >= level
}

#[cold]
#[inline(never)]
pub(crate) fn begin(span: Span) -> u16 {
    let now = clock::now();
    STATE.with_borrow_mut(|state| state.begin(span, now))
}

#[cold]
#[inline(never)]
pub(crate) fn count(slot: u16, counter: Counter, value: usize) {
    STATE.with_borrow_mut(|state| state.count(slot, counter, value));
}

#[cold]
#[inline(never)]
pub(crate) fn end(slot: u16) {
    let now = clock::now();
    STATE.with_borrow_mut(|state| state.end(slot, now));
}

pub fn set_level(level: u8) {
    if level == 0 {
        LEVEL.store(0, Ordering::Relaxed);
        STATE.with_borrow_mut(|state| *state = State::new());
    } else {
        STATE.with_borrow_mut(State::reserve);
        LEVEL.store(level, Ordering::Relaxed);
    }
}

#[must_use]
pub fn drain() -> *const u8 {
    STATE.with_borrow_mut(State::drain)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn field<const N: usize>(record: &Record, at: usize) -> [u8; N] {
        *record.get(at..).and_then(<[u8]>::first_chunk).unwrap()
    }

    fn reserved() -> State {
        let mut state = State::new();
        state.reserve();
        state
    }

    #[test]
    fn nested_spans_link_parents_and_restore_the_current_slot() {
        let mut state = reserved();
        let outer = state.begin(Span::PdfOpen, 10);
        let inner = state.begin(Span::PdfXref, 11);
        state.count(inner, Counter::Objects, 7);
        state.end(inner, 12);
        let sibling = state.begin(Span::PdfRepair, 13);
        state.end(sibling, 14);
        state.end(outer, 15);
        assert_eq!((outer, inner, sibling), (0, 1, 2));
        assert_eq!(state.current, NONE);
        let records = &state.records[1..];
        let parents: Vec<u16> = records
            .iter()
            .map(|record| u16::from_le_bytes(field(record, PARENT_AT)))
            .collect();
        assert_eq!(parents, [NONE, 0, 0]);
        let inner_record = &records[1];
        assert_eq!(
            field::<1>(inner_record, FIRST_KIND_AT),
            [Counter::Objects.id()]
        );
        assert_eq!(u32::from_le_bytes(field(inner_record, FIRST_VALUE_AT)), 7);
        assert_eq!(u64::from_le_bytes(field(inner_record, START_AT)), 11);
        assert_eq!(u64::from_le_bytes(field(inner_record, END_AT)), 12);
    }

    #[test]
    fn overflow_drops_new_spans_counts_them_and_keeps_ancestors_intact() {
        let mut state = reserved();
        let root = state.begin(Span::PdfRender, 1);
        for _ in 1..RECORD_CAPACITY {
            let page = state.begin(Span::PdfPage, 2);
            state.end(page, 3);
        }
        let lost = state.begin(Span::PdfPage, 4);
        assert_eq!(lost, NONE);
        state.count(lost, Counter::Pages, 1);
        state.end(lost, 5);
        assert_eq!(state.current, root);
        state.end(root, 6);
        assert_eq!(state.records.len(), RECORD_CAPACITY + 1);
        assert_eq!(state.dropped, 1);
        assert_eq!(state.records.capacity(), RECORD_CAPACITY + 1);
    }

    #[test]
    fn a_regressing_clock_never_ends_a_span_before_it_started() {
        let mut state = reserved();
        let span = state.begin(Span::PdfOpen, 50);
        state.end(span, 20);
        assert_eq!(span, 0);
        assert_eq!(u64::from_le_bytes(field(&state.records[1], END_AT)), 50);
    }

    #[test]
    fn drain_publishes_a_header_and_resets_without_reallocating() {
        let mut state = reserved();
        let capacity = state.records.capacity();
        let span = state.begin(Span::ZipRead, 1);
        state.end(span, 2);
        assert_eq!(state.begin(Span::ZipWrite, 3), 1);
        state.dropped = 2;
        assert!(!state.drain().is_null());
        let header = state.records.first().unwrap();
        assert_eq!(u32::from_le_bytes(field(header, COUNT_AT)), 2);
        assert_eq!(u32::from_le_bytes(field(header, DROPPED_AT)), 2);
        assert_eq!(u32::from_le_bytes(field(header, LEN_AT)), 32);
        assert_eq!(state.records.len(), 1);
        assert_eq!((state.current, state.dropped), (NONE, 0));
        assert_eq!(state.records.capacity(), capacity);
    }

    #[test]
    fn counters_fill_two_slots_update_in_place_and_saturate() {
        let mut state = reserved();
        let span = state.begin(Span::FlateInflate, 1);
        state.count(span, Counter::Bytes, 1);
        state.count(span, Counter::BytesOut, usize::MAX);
        state.count(span, Counter::Bytes, 9);
        state.count(span, Counter::Pages, 3);
        let record = &state.records[1];
        assert_eq!(field::<2>(record, FIRST_KIND_AT), [1, 2]);
        assert_eq!(u32::from_le_bytes(field(record, FIRST_VALUE_AT)), 9);
        assert_eq!(u32::from_le_bytes(field(record, SECOND_VALUE_AT)), u32::MAX);
    }

    #[test]
    fn unreserved_state_records_nothing_and_never_allocates() {
        let mut state = State::new();
        assert_eq!(state.begin(Span::PdfOpen, 1), NONE);
        state.end(0, 2);
        assert!(state.drain().is_null());
        assert_eq!(state.records.capacity(), 0);
    }

    #[test]
    fn disabled_recorder_skips_spans_and_frees_the_buffer() {
        set_level(0);
        let guard = crate::span(Span::PdfOpen);
        assert_eq!(guard.slot, NONE);
        drop(guard);
        STATE.with_borrow(|state| assert_eq!(state.records.capacity(), 0));
        set_level(crate::PHASE);
        let phase = crate::span(Span::PdfOpen);
        let detail = crate::span(Span::PdfPage);
        assert_eq!((phase.slot, detail.slot), (0, NONE));
        drop((detail, phase));
        let header = drain();
        assert!(!header.is_null());
        set_level(0);
        STATE.with_borrow(|state| assert_eq!(state.records.capacity(), 0));
    }
}

#[cfg(kani)]
mod proofs {
    use super::*;

    #[kani::proof]
    #[kani::unwind(4)]
    fn spans_never_escape_the_buffer_and_restore_their_parent() {
        let mut state = State {
            current: NONE,
            dropped: 0,
            records: Vec::with_capacity(3),
        };
        state.records.push([0; RECORD_LEN]);
        let used: u16 = kani::any();
        kani::assume(usize::from(used) <= 2);
        for _ in 0..used {
            state.records.push([0; RECORD_LEN]);
        }
        let parent = state.current;
        let slot = state.begin(Span::PdfOpen, kani::any());
        if slot == NONE {
            assert_eq!(state.current, parent);
        } else {
            assert_eq!(usize::from(slot), usize::from(used));
            state.end(slot, kani::any());
            assert_eq!(state.current, parent);
            let record = &state.records[usize::from(slot) + 1];
            assert!(read_u64(record, END_AT) >= read_u64(record, START_AT).max(1));
        }
        let stale: u16 = kani::any();
        state.end(stale, kani::any());
        assert!(state.records.len() <= RECORD_CAPACITY + 1);
        kani::cover!(slot != NONE);
    }
}
