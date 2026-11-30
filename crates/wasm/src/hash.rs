#![expect(
    unsafe_code,
    reason = "the hash ABI reads caller-owned WebAssembly buffers"
)]

use core::slice;
use signature_kit_pdf_core::pdf_hash::{sha256_blocks, sha512_blocks};

/// # Safety
///
/// `state_ptr` must address an exclusive initialized buffer of 32 bytes
/// when `wide` is zero and 64 bytes otherwise. `input_ptr` must be non-null
/// and address `input_len` initialized bytes disjoint from the state.
#[unsafe(no_mangle)]
pub(crate) unsafe extern "C" fn pdf_core_sha2_blocks(
    wide: u32,
    state_ptr: *mut u8,
    input_ptr: *const u8,
    input_len: usize,
) -> u32 {
    // SAFETY: the input buffer is initialized and disjoint from the state by the call contract.
    let input = unsafe { slice::from_raw_parts(input_ptr, input_len) };
    let updated = if wide == 0 {
        // SAFETY: the caller provides the initialized, exclusive SHA-256 state.
        sha256_blocks(unsafe { &mut *state_ptr.cast::<[u8; 32]>() }, input)
    } else {
        // SAFETY: the caller provides the initialized, exclusive SHA-512-family state.
        sha512_blocks(unsafe { &mut *state_ptr.cast::<[u8; 64]>() }, input)
    };
    u32::from(updated)
}
