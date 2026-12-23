#![expect(
    unsafe_code,
    reason = "the C ABI owns byte buffers shared with the host"
)]

#[cfg(feature = "codecs")]
use crate::codecs::MAX_INPUT;
use alloc::alloc::{alloc, dealloc, realloc};
use core::alloc::Layout;
#[cfg(any(test, feature = "pdf-abi", feature = "parsers"))]
use core::slice;
use core::{mem, ptr};

pub(crate) const ALIGNMENT: usize = 8;
pub(crate) const RESULT_HEADER_LEN: usize = 8;

#[derive(Clone, Copy, Debug)]
enum WriterState {
    Exhausted,
    Overflowed,
    Writing,
}

#[derive(Debug)]
pub(crate) struct Writer {
    capacity: usize,
    data: *mut u8,
    len: usize,
    state: WriterState,
}

impl Writer {
    #[cfg(feature = "pdf-abi")]
    pub(crate) fn align(&mut self) {
        let remainder = self.payload_len() & (ALIGNMENT - 1);
        if remainder != 0 {
            let zeros = [0_u8; ALIGNMENT];
            self.bytes(zeros.get(remainder..).unwrap_or_default());
        }
    }

    #[cfg(feature = "pdf-abi")]
    pub(crate) fn boxed(&mut self, rect: &[f64; 4]) {
        for value in rect {
            self.f64(*value);
        }
    }

    pub(crate) fn bytes(&mut self, bytes: &[u8]) {
        if !matches!(self.state, WriterState::Writing) {
            return;
        }
        let Some(needed) = self.len.checked_add(bytes.len()) else {
            self.state = WriterState::Overflowed;
            return;
        };
        if needed > self.capacity && !self.grow(needed) {
            return;
        }
        let tail = self.data.wrapping_add(self.len);
        // SAFETY: the block holds `capacity >= needed` bytes, so `bytes` fits at `len`, and Rust-owned `bytes` cannot overlap it.
        unsafe { ptr::copy_nonoverlapping(bytes.as_ptr(), tail, bytes.len()) };
        self.len = needed;
    }

    #[cfg(feature = "codecs")]
    pub(crate) const fn exhausted(&self) -> bool {
        matches!(self.state, WriterState::Exhausted)
    }

    #[cfg(feature = "pdf-abi")]
    pub(crate) fn f64(&mut self, value: f64) {
        self.bytes(&value.to_le_bytes());
    }

    #[cfg(feature = "codecs")]
    pub(crate) const fn fail(&mut self) {
        self.state = WriterState::Overflowed;
    }

    #[cfg(any(feature = "pdf-abi", feature = "codecs"))]
    pub(crate) const fn failed(&self) -> bool {
        !matches!(self.state, WriterState::Writing)
    }

    fn grow(&mut self, needed: usize) -> bool {
        let target = needed.max(self.capacity.saturating_mul(2));
        let (Some(current), Some(_)) = (block_layout(self.capacity), block_layout(target)) else {
            self.state = WriterState::Overflowed;
            return false;
        };
        // SAFETY: `data` was allocated with `current`, and `target` is a valid non-zero size for the same alignment.
        let grown = unsafe { realloc(self.data, current, target) };
        if grown.is_null() {
            self.state = WriterState::Exhausted;
            return false;
        }
        self.data = grown;
        self.capacity = target;
        true
    }

    #[cfg(feature = "pdf-abi")]
    pub(crate) fn i32(&mut self, value: i32) {
        self.bytes(&value.to_le_bytes());
    }

    #[cfg(any(feature = "pdf-abi", feature = "parsers"))]
    pub(crate) const fn len(&self) -> usize {
        self.len
    }

    #[cfg(any(feature = "pdf-abi", feature = "parsers"))]
    pub(crate) fn patch_u32(&mut self, at: usize, value: u32) {
        if let Some(slot) = at
            .checked_add(4)
            .and_then(|end| self.payload_mut().get_mut(at..end))
        {
            slot.copy_from_slice(&value.to_le_bytes());
        }
    }

    #[cfg(all(test, any(feature = "pdf-abi", feature = "codecs")))]
    pub(crate) fn payload(mut self) -> Vec<u8> {
        self.payload_mut().to_vec()
    }

    #[cfg(any(
        feature = "pdf-abi",
        feature = "parsers",
        all(test, feature = "codecs")
    ))]
    pub(crate) const fn payload_len(&self) -> usize {
        self.len.saturating_sub(RESULT_HEADER_LEN)
    }

    #[cfg(any(
        feature = "pdf-abi",
        feature = "parsers",
        all(test, feature = "codecs")
    ))]
    pub(crate) const fn payload_mut(&mut self) -> &mut [u8] {
        if !matches!(self.state, WriterState::Writing) || self.data.is_null() {
            return &mut [];
        }
        let start = self.data.wrapping_add(RESULT_HEADER_LEN);
        // SAFETY: the block holds `len` initialised bytes owned by this writer, and the payload follows the header.
        unsafe { slice::from_raw_parts_mut(start, self.payload_len()) }
    }

    #[cfg(any(feature = "pdf-abi", feature = "parsers", feature = "codecs"))]
    pub(crate) fn publish(self, status: u32) -> *mut u8 {
        let Ok(total) = u32::try_from(self.len) else {
            return ptr::null_mut();
        };
        self.publish_header(total, status)
    }

    pub(crate) fn publish_header(mut self, first: u32, second: u32) -> *mut u8 {
        if !matches!(self.state, WriterState::Writing) {
            return ptr::null_mut();
        }
        if self.capacity != self.len {
            let Some(current) = block_layout(self.capacity) else {
                return ptr::null_mut();
            };
            // SAFETY: `data` was allocated with `current`, and `len >= RESULT_HEADER_LEN` is non-zero.
            let shrunk = unsafe { realloc(self.data, current, self.len) };
            if shrunk.is_null() {
                return ptr::null_mut();
            }
            self.data = shrunk;
            self.capacity = self.len;
        }
        let mut header = [0_u8; RESULT_HEADER_LEN];
        let (first_field, second_field) = header.split_at_mut(4);
        first_field.copy_from_slice(&first.to_le_bytes());
        second_field.copy_from_slice(&second.to_le_bytes());
        // SAFETY: the block holds at least `RESULT_HEADER_LEN` bytes, and `header` is a distinct local array.
        unsafe { ptr::copy_nonoverlapping(header.as_ptr(), self.data, RESULT_HEADER_LEN) };
        mem::replace(&mut self.data, ptr::null_mut())
    }

    #[cfg(feature = "pdf-abi")]
    pub(crate) fn u32(&mut self, value: u32) {
        self.bytes(&value.to_le_bytes());
    }

    #[cfg(feature = "tools")]
    pub(crate) fn u64(&mut self, value: u64) {
        self.bytes(&value.to_le_bytes());
    }

    pub(crate) fn with_capacity(payload: usize) -> Self {
        let capacity = payload.saturating_add(RESULT_HEADER_LEN);
        let data = alloc_block(capacity);
        Self {
            capacity,
            data,
            len: RESULT_HEADER_LEN,
            state: if data.is_null() {
                WriterState::Exhausted
            } else {
                WriterState::Writing
            },
        }
    }
}

impl Drop for Writer {
    fn drop(&mut self) {
        // SAFETY: `data` is still owned by this writer and was allocated with this layout.
        unsafe { sk_free(self.data, self.capacity) };
    }
}

fn block_layout(len: usize) -> Option<Layout> {
    Layout::from_size_align(len.max(1), ALIGNMENT).ok()
}

#[unsafe(no_mangle)]
pub(crate) extern "C" fn sk_alloc(len: usize) -> *mut u8 {
    #[cfg(feature = "codecs")]
    if len > MAX_INPUT {
        return ptr::null_mut();
    }
    alloc_block(len)
}

fn alloc_block(len: usize) -> *mut u8 {
    block_layout(len).map_or(ptr::null_mut(), |layout| {
        // SAFETY: `block_layout` never yields a zero-sized layout.
        unsafe { alloc(layout) }
    })
}

/// # Safety
///
/// `data` must be null or a block returned by this module with exactly `len` as the length it was requested or published with.
#[unsafe(no_mangle)]
pub(crate) unsafe extern "C" fn sk_free(data: *mut u8, len: usize) {
    if data.is_null() {
        return;
    }
    if let Some(layout) = block_layout(len) {
        // SAFETY: `data` came from `alloc` with the same layout by the caller contract.
        unsafe { dealloc(data, layout) };
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn alloc_is_eight_byte_aligned_and_zero_len_safe() {
        for len in [0_usize, 1, 7, 8, 9, 1000] {
            let block = sk_alloc(len);
            assert!(!block.is_null());
            assert_eq!(block.addr() & 7, 0);
            // SAFETY: `block` came from `sk_alloc(len)`.
            unsafe { sk_free(block, len) };
        }
        // SAFETY: freeing a null pointer is a documented no-op.
        unsafe { sk_free(ptr::null_mut(), 0) };
    }

    #[test]
    fn alloc_rejects_impossible_sizes() {
        assert!(sk_alloc(usize::MAX).is_null());
        #[cfg(feature = "codecs")]
        assert!(sk_alloc(MAX_INPUT.saturating_add(1)).is_null());
    }

    #[test]
    fn publishes_an_aligned_block_with_exact_length() {
        let mut writer = Writer::with_capacity(1);
        writer.bytes(&[1, 2, 3, 4, 5]);
        writer.bytes(&[6]);
        let block = writer.publish_header(14, 42);
        assert!(!block.is_null());
        assert_eq!(block.addr() & 7, 0);
        // SAFETY: the block was published by this module with exactly 14 bytes.
        let bytes = unsafe { slice::from_raw_parts(block, 14) };
        assert_eq!(bytes, &[14, 0, 0, 0, 42, 0, 0, 0, 1, 2, 3, 4, 5, 6]);
        // SAFETY: the block was published by this module with exactly 14 bytes.
        unsafe { sk_free(block, 14) };
    }
}
