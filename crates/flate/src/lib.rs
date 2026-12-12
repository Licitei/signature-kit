#![forbid(unsafe_code)]
#![expect(
    clippy::pub_use,
    reason = "the crate exposes one flat API over private modules"
)]

mod deflate;
mod inflate;

pub use deflate::{
    ZlibCompressor, adler32, deflate_raw, deflate_raw_best, zlib_compress, zlib_compress_best,
};
pub use inflate::{inflate_raw, inflate_zlib, inflate_zlib_prefix};

use core::{error, fmt};

const _: () = assert!(
    usize::BITS >= u32::BITS,
    "usize must be at least 32 bits wide"
);

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
#[non_exhaustive]
pub enum FlateErrorKind {
    InvalidData,
    LimitExceeded,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct FlateError {
    kind: FlateErrorKind,
    message: &'static str,
}

impl FlateError {
    #[inline]
    #[must_use]
    pub const fn invalid(message: &'static str) -> Self {
        Self {
            kind: FlateErrorKind::InvalidData,
            message,
        }
    }

    #[inline]
    #[must_use]
    pub const fn kind(&self) -> FlateErrorKind {
        self.kind
    }

    #[inline]
    #[must_use]
    pub const fn limit(message: &'static str) -> Self {
        Self {
            kind: FlateErrorKind::LimitExceeded,
            message,
        }
    }

    #[inline]
    #[must_use]
    pub const fn message(&self) -> &'static str {
        self.message
    }
}

impl fmt::Display for FlateError {
    #[inline]
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.message)
    }
}

impl error::Error for FlateError {}

pub type FlateResult<T> = Result<T, FlateError>;

#[expect(
    clippy::as_conversions,
    reason = "usize is at least 32 bits wide, asserted at compile time above"
)]
#[inline]
pub(crate) fn widen<T>(value: T) -> usize
where
    T: Into<u32>,
{
    value.into() as usize
}
