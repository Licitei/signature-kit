#![forbid(unsafe_code)]
#![expect(
    clippy::module_name_repetitions,
    reason = "primitives are named after their algorithm, which also names their module"
)]

pub mod aes;
mod block;
pub mod des;
pub mod error;
pub mod fuzzing;
pub mod hash;
pub mod hmac;
pub mod kdf;
pub mod md5;
pub mod padding;
pub mod rc2;
pub mod rc4;
pub mod secret;
pub mod sha1;
pub mod sha2;

#[cfg(test)]
mod test_support;

#[must_use]
#[inline]
pub fn encode_hex(bytes: &[u8]) -> String {
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    let mut text = String::with_capacity(bytes.len().saturating_mul(2));
    for byte in bytes {
        for nibble in [byte >> 4_u32, byte & 0x0f] {
            text.push(char::from(
                DIGITS.get(usize::from(nibble)).copied().unwrap_or(b'0'),
            ));
        }
    }
    text
}
