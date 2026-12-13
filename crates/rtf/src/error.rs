use core::{error, fmt};

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
#[non_exhaustive]
pub enum RtfErrorCode {
    DocumentTooLarge,
    EmptyDocument,
    InvalidHeader,
    MaxDepthExceeded,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RtfError {
    code: RtfErrorCode,
    message: &'static str,
}

pub type RtfResult<T> = Result<T, RtfError>;

impl RtfErrorCode {
    #[inline]
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::DocumentTooLarge => "rtf.DOCUMENT_TOO_LARGE",
            Self::EmptyDocument => "rtf.EMPTY_DOCUMENT",
            Self::InvalidHeader => "rtf.INVALID_HEADER",
            Self::MaxDepthExceeded => "rtf.MAX_DEPTH_EXCEEDED",
        }
    }
}

impl RtfError {
    #[inline]
    #[must_use]
    pub const fn code(&self) -> RtfErrorCode {
        self.code
    }

    #[inline]
    #[must_use]
    pub const fn message(&self) -> &'static str {
        self.message
    }

    #[inline]
    #[must_use]
    pub const fn new(code: RtfErrorCode, message: &'static str) -> Self {
        Self { code, message }
    }
}

impl fmt::Display for RtfError {
    #[inline]
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}: {}", self.code.as_str(), self.message)
    }
}

impl error::Error for RtfError {}
