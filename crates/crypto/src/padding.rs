use core::hint::black_box;

use crate::error::{Error, ErrorCode};
use crate::secret::SecretBytes;

const INVALID: Error = Error::new(ErrorCode::CipherError, "Invalid PKCS#7 padding.");

/// # Errors
///
/// Returns [`ErrorCode::CipherError`] when the final byte is zero, larger than
/// `block_len` or the data, or when any padding byte differs from it.
#[inline]
pub fn unpad_pkcs7(data: &[u8], block_len: usize) -> Result<&[u8], Error> {
    let pad = data.last().copied().unwrap_or_default();
    let pad_len = usize::from(pad);
    let window = data.len().min(block_len);
    let mut invalid = u8::from(pad == 0) | u8::from(pad_len > window);
    for (offset, &byte) in data.iter().rev().take(window).enumerate() {
        invalid |= u8::from(offset < pad_len) & u8::from(byte != pad);
    }
    if black_box(invalid) != 0 {
        return Err(INVALID);
    }
    data.get(..data.len().saturating_sub(pad_len))
        .ok_or(INVALID)
}

pub(crate) fn unpad_secret(data: &mut SecretBytes, block_len: usize) -> Result<(), Error> {
    let len = unpad_pkcs7(data.expose(), block_len)?.len();
    data.truncate(len);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::unpad_pkcs7;
    use crate::error::ErrorCode;

    #[test]
    fn accepts_valid_padding() {
        assert_eq!(
            unpad_pkcs7(&[1, 2, 3, 5, 5, 5, 5, 5], 8).unwrap(),
            [1, 2, 3]
        );
        assert_eq!(unpad_pkcs7(&[8; 8], 8).unwrap(), [0_u8; 0]);
        assert_eq!(unpad_pkcs7(&[9, 9, 9, 1], 16).unwrap(), [9, 9, 9]);
        let full = [16_u8; 32];
        assert_eq!(unpad_pkcs7(&full, 16).unwrap(), [16_u8; 16]);
    }

    #[test]
    fn rejects_invalid_padding() {
        let cases: [(&[u8], usize); 7] = [
            (&[], 8),
            (&[1, 2, 3, 0], 8),
            (&[9; 9], 8),
            (&[1, 2, 4, 4, 3, 4], 8),
            (&[3, 3], 8),
            (&[2, 2], 0),
            (&[17; 32], 16),
        ];
        for (data, block_len) in cases {
            let error = unpad_pkcs7(data, block_len).unwrap_err();
            assert_eq!(error.code(), ErrorCode::CipherError);
            assert_eq!(error.reason(), "Invalid PKCS#7 padding.");
        }
    }
}
