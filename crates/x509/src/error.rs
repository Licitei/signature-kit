use core::{error, fmt};

use signature_kit_der as der;

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
#[non_exhaustive]
pub enum ErrorCode {
    MalformedEvidence,
    X509ParseFailed,
}

impl ErrorCode {
    #[inline]
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::MalformedEvidence => "malformedEvidence",
            Self::X509ParseFailed => "certificates.X509_PARSE_FAILED",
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
    pub asn1: Option<der::ErrorCode>,
    pub code: ErrorCode,
    pub reason: &'static str,
}

impl Error {
    pub(crate) const fn asn1(error: der::Error) -> Self {
        Self {
            asn1: Some(error.code),
            code: ErrorCode::X509ParseFailed,
            reason: error.reason.as_str(),
        }
    }

    pub(crate) const fn evidence(self) -> Self {
        Self {
            asn1: self.asn1,
            code: ErrorCode::MalformedEvidence,
            reason: self.reason,
        }
    }

    pub(crate) const fn x509(reason: &'static str) -> Self {
        Self {
            asn1: None,
            code: ErrorCode::X509ParseFailed,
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

impl From<der::Error> for Error {
    #[inline]
    fn from(error: der::Error) -> Self {
        Self::asn1(error)
    }
}
