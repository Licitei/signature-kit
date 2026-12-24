use core::error;
use core::fmt;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[non_exhaustive]
pub enum ErrorCode {
    CipherError,
    CorruptedFile,
    LimitExceeded,
}

impl ErrorCode {
    #[inline]
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::CipherError => "crypto.CIPHER_ERROR",
            Self::CorruptedFile => "crypto.CORRUPTED_FILE",
            Self::LimitExceeded => "crypto.LIMIT_EXCEEDED",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[non_exhaustive]
#[expect(
    clippy::error_impl_error,
    reason = "every codec crate exposes one `Error` carrying its code catalog"
)]
pub struct Error {
    code: ErrorCode,
    reason: &'static str,
}

impl Error {
    #[inline]
    #[must_use]
    pub const fn code(&self) -> ErrorCode {
        self.code
    }

    pub(crate) const fn new(code: ErrorCode, reason: &'static str) -> Self {
        Self { code, reason }
    }

    #[inline]
    #[must_use]
    pub const fn reason(&self) -> &'static str {
        self.reason
    }
}

impl fmt::Display for Error {
    #[inline]
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.reason)
    }
}

impl error::Error for Error {}

#[cfg(test)]
mod tests {
    use super::{Error, ErrorCode};

    #[test]
    fn codes_match_the_typescript_catalog() {
        assert_eq!(ErrorCode::CipherError.as_str(), "crypto.CIPHER_ERROR");
        assert_eq!(ErrorCode::CorruptedFile.as_str(), "crypto.CORRUPTED_FILE");
        assert_eq!(ErrorCode::LimitExceeded.as_str(), "crypto.LIMIT_EXCEEDED");
        let error = Error::new(ErrorCode::CipherError, "Invalid PKCS#7 padding.");
        assert_eq!(error.to_string(), "Invalid PKCS#7 padding.");
    }
}
