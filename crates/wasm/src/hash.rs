#![expect(
    unsafe_code,
    reason = "the hash ABI reads caller-owned WebAssembly buffers"
)]

use core::slice;
use signature_kit_pdf_core::pdf_hash::{sha256_blocks, sha512_blocks};

/// # Safety
///
/// `state_ptr` must address an exclusive initialized buffer of 32 bytes for
/// SHA-256 or 64 bytes for SHA-512-family compression. `input_ptr` must address
/// `input_len` initialized bytes disjoint from the state.
#[unsafe(no_mangle)]
pub(crate) unsafe extern "C" fn pdf_core_sha2_blocks(
    algorithm: u32,
    state_ptr: *mut u8,
    input_ptr: *const u8,
    input_len: usize,
) -> u32 {
    if state_ptr.is_null() || input_ptr.is_null() {
        return 0;
    }
    // SAFETY: the input buffer is initialized and disjoint from the state by the call contract.
    let input = unsafe { slice::from_raw_parts(input_ptr, input_len) };
    let updated = match algorithm {
        // SAFETY: the caller provides an initialized, exclusive state of the matching size.
        256 => sha256_blocks(unsafe { &mut *state_ptr.cast::<[u8; 32]>() }, input),
        // SAFETY: the caller provides an initialized, exclusive state of the matching size.
        512 => sha512_blocks(unsafe { &mut *state_ptr.cast::<[u8; 64]>() }, input),
        _ => false,
    };
    u32::from(updated)
}
