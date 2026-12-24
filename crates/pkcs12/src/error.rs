use core::{error, fmt};

use signature_kit_crypto::error::{Error as CryptoError, ErrorCode as CryptoErrorCode};
use signature_kit_der::{Error as DerError, ErrorCode as DerErrorCode};

pub(crate) const WRONG_PASSWORD: &str = "Wrong PKCS#12 password.";

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
#[non_exhaustive]
pub enum ErrorCode {
    CorruptedFile,
    DecodeError,
    InvalidFormat,
    LimitExceeded,
    NoCertificate,
    NoPrivateKey,
    UnsupportedAlgorithm,
    WrongPassword,
}

impl ErrorCode {
    #[inline]
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::CorruptedFile => "crypto.CORRUPTED_FILE",
            Self::DecodeError => "crypto.DECODE_ERROR",
            Self::InvalidFormat => "crypto.INVALID_FORMAT",
            Self::LimitExceeded => "crypto.LIMIT_EXCEEDED",
            Self::NoCertificate => "crypto.NO_CERTIFICATE",
            Self::NoPrivateKey => "crypto.NO_PRIVATE_KEY",
            Self::UnsupportedAlgorithm => "crypto.UNSUPPORTED_ALGORITHM",
            Self::WrongPassword => "crypto.WRONG_PASSWORD",
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
#[non_exhaustive]
pub enum Operation {
    Decode,
    Decrypt,
    Mac,
}

impl Operation {
    #[inline]
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Decode => "pkcs12.decode",
            Self::Decrypt => "pkcs12.decrypt",
            Self::Mac => "pkcs12.mac",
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
    pub asn1: Option<DerErrorCode>,
    pub code: ErrorCode,
    pub operation: Operation,
    pub reason: &'static str,
}

impl Error {
    pub(crate) const fn corrupted(reason: &'static str) -> Self {
        Self::new(ErrorCode::CorruptedFile, Operation::Decode, reason)
    }

    pub(crate) const fn from_crypto(error: CryptoError) -> Self {
        match error.code() {
            CryptoErrorCode::CipherError => {
                Self::new(ErrorCode::WrongPassword, Operation::Decrypt, WRONG_PASSWORD)
            }
            CryptoErrorCode::LimitExceeded => {
                Self::new(ErrorCode::LimitExceeded, Operation::Decode, error.reason())
            }
            CryptoErrorCode::CorruptedFile | _ => Self::corrupted(error.reason()),
        }
    }

    pub(crate) const fn new(code: ErrorCode, operation: Operation, reason: &'static str) -> Self {
        Self {
            asn1: None,
            code,
            operation,
            reason,
        }
    }

    pub(crate) const fn unsupported(reason: &'static str) -> Self {
        Self::new(ErrorCode::UnsupportedAlgorithm, Operation::Decode, reason)
    }
}

impl fmt::Display for Error {
    #[inline]
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.reason)
    }
}

impl error::Error for Error {}

impl From<DerError> for Error {
    #[inline]
    fn from(error: DerError) -> Self {
        Self {
            asn1: Some(error.code),
            code: ErrorCode::DecodeError,
            operation: Operation::Decode,
            reason: error.reason.as_str(),
        }
    }
}
