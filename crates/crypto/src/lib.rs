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
