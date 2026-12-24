#![expect(
    unsafe_code,
    reason = "the hash ABI reads caller-owned WebAssembly buffers"
)]

use core::slice;
use signature_kit_crypto::sha2::{sha256_blocks, sha512_blocks};

/// # Safety
///
/// `state_ptr` must address an exclusive initialized buffer of 32 bytes
/// when `wide` is zero and 64 bytes otherwise. `input_ptr` must address
/// `input_len` initialized bytes disjoint from the state. Null pointers return 0.
#[unsafe(no_mangle)]
pub(crate) unsafe extern "C" fn pdf_core_sha2(
    wide: u32,
    state_ptr: *mut u8,
    input_ptr: *const u8,
    input_len: usize,
) -> u32 {
    if state_ptr.is_null() || input_ptr.is_null() {
        return 0;
    }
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

#[cfg(test)]
mod tests {
    use super::pdf_core_sha2;
    use core::ptr;

    #[test]
    fn null_pointers_are_rejected_before_any_access() {
        let input = [0_u8; 128];
        let mut state = [7_u8; 64];
        for wide in [0, 1] {
            // SAFETY: a null state is rejected before it is dereferenced.
            let stateless =
                unsafe { pdf_core_sha2(wide, ptr::null_mut(), input.as_ptr(), input.len()) };
            assert_eq!(stateless, 0);
            for len in [0, input.len()] {
                // SAFETY: a null input is rejected before it is dereferenced.
                let missing = unsafe { pdf_core_sha2(wide, state.as_mut_ptr(), ptr::null(), len) };
                assert_eq!(missing, 0);
            }
        }
        assert_eq!(state, [7; 64]);
    }
}
