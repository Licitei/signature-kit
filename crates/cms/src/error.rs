use core::{error, fmt};

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
#[non_exhaustive]
pub enum ErrorCode {
    Decode,
    Encode,
    Sign,
    Timestamp,
    UnsupportedAlgorithm,
}

impl ErrorCode {
    #[inline]
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Decode => "cms.DECODE_ERROR",
            Self::Encode => "cms.ENCODE_ERROR",
            Self::Sign => "cms.SIGN_ERROR",
            Self::Timestamp => "cms.TIMESTAMP_ERROR",
            Self::UnsupportedAlgorithm => "cms.UNSUPPORTED_ALGORITHM",
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
#[non_exhaustive]
#[expect(
    clippy::error_impl_error,
    reason = "every codec crate exposes its failure as Error"
)]
pub struct Error {
    pub asn1: Option<signature_kit_der::ErrorCode>,
    pub code: ErrorCode,
    pub reason: &'static str,
}

impl Error {
    pub(crate) const fn asn1(
        code: ErrorCode,
        reason: &'static str,
        source: signature_kit_der::Error,
    ) -> Self {
        Self {
            asn1: Some(source.code),
            code,
            reason,
        }
    }

    pub(crate) const fn new(code: ErrorCode, reason: &'static str) -> Self {
        Self {
            asn1: None,
            code,
            reason,
        }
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
        let catalog = [
            (ErrorCode::Encode, "cms.ENCODE_ERROR"),
            (ErrorCode::Decode, "cms.DECODE_ERROR"),
            (ErrorCode::Sign, "cms.SIGN_ERROR"),
            (ErrorCode::UnsupportedAlgorithm, "cms.UNSUPPORTED_ALGORITHM"),
            (ErrorCode::Timestamp, "cms.TIMESTAMP_ERROR"),
        ];
        for (code, text) in catalog {
            assert_eq!(code.as_str(), text);
        }
        let error = Error::new(ErrorCode::Decode, "CMS ContentInfo is not signedData.");
        assert_eq!(error.to_string(), "CMS ContentInfo is not signedData.");
        assert_eq!(error.asn1, None);
    }
}
