#![expect(
    clippy::pub_use,
    reason = "re-exports canonical deflate entry points from signature-kit-flate"
)]

pub(crate) use signature_kit_flate::adler32;
pub use signature_kit_flate::{ZlibCompressor, zlib_compress, zlib_compress_best};
