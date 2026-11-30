#![expect(
    unsafe_code,
    reason = "the hash ABI reads caller-owned WebAssembly buffers"
)]

use crate::abi::view;
use core::slice;
use signature_kit_pdf_core::pdf_hash::sha2_blocks;

/// # Safety
///
/// `state_ptr` must point to an exclusive initialized mutable range of 32 bytes for SHA-256
/// or 64 for SHA-384/512. `input_ptr` must satisfy [`view`] and cannot overlap it.
#[unsafe(no_mangle)]
pub(crate) unsafe extern "C" fn pdf_core_sha2_blocks(
    algorithm: u32,
    state_ptr: *mut u8,
    input_ptr: *const u8,
    input_len: usize,
) -> u32 {
    let width = match algorithm {
        256 => 32,
        384 | 512 => 64,
        _ => return 0,
    };
    if state_ptr.is_null() || (input_ptr.is_null() && input_len != 0) {
        return 0;
    }
    // SAFETY: the state and input buffers are valid and disjoint by the call contract.
    let state = unsafe { slice::from_raw_parts_mut(state_ptr, width) };
    // SAFETY: forwarded from this function's contract.
    let Ok(input) = (unsafe { view(input_ptr, input_len) }) else {
        return 0;
    };
    u32::from(sha2_blocks(algorithm, state, input))
}
