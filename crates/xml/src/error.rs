use core::{error, fmt};
use signature_kit_zip::ZipError;

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
#[non_exhaustive]
pub enum XmlErrorCode {
    DocumentTooLarge,
    DtdForbidden,
    InvalidAttribute,
    InvalidUtf8,
    InvalidZip,
    MalformedTag,
    MaxAttributesExceeded,
    MaxDepthExceeded,
    MissingPart,
    MissingRelationship,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct XmlError {
    code: XmlErrorCode,
    message: &'static str,
    offset: Option<usize>,
}

pub type XmlResult<T> = Result<T, XmlError>;

impl XmlErrorCode {
    #[inline]
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::DocumentTooLarge => "xml.DOCUMENT_TOO_LARGE",
            Self::DtdForbidden => "xml.DTD_FORBIDDEN",
            Self::InvalidAttribute => "xml.INVALID_ATTRIBUTE",
            Self::InvalidUtf8 => "xml.INVALID_UTF8",
            Self::InvalidZip => "xml.INVALID_ZIP",
            Self::MalformedTag => "xml.MALFORMED_TAG",
            Self::MaxAttributesExceeded => "xml.MAX_ATTRIBUTES_EXCEEDED",
            Self::MaxDepthExceeded => "xml.MAX_DEPTH_EXCEEDED",
            Self::MissingPart => "xml.MISSING_PART",
            Self::MissingRelationship => "xml.MISSING_RELATIONSHIP",
        }
    }
}

impl XmlError {
    #[inline]
    #[must_use]
    pub const fn code(&self) -> XmlErrorCode {
        self.code
    }

    #[inline]
    #[must_use]
    pub const fn message(&self) -> &'static str {
        self.message
    }

    #[inline]
    #[must_use]
    pub const fn new(code: XmlErrorCode, message: &'static str) -> Self {
        Self {
            code,
            message,
            offset: None,
        }
    }

    #[inline]
    #[must_use]
    pub const fn offset(&self) -> Option<usize> {
        self.offset
    }

    #[inline]
    #[must_use]
    pub const fn with_offset(code: XmlErrorCode, message: &'static str, offset: usize) -> Self {
        Self {
            code,
            message,
            offset: Some(offset),
        }
    }
}

impl From<ZipError> for XmlError {
    #[inline]
    fn from(err: ZipError) -> Self {
        Self::new(XmlErrorCode::InvalidZip, err.message())
    }
}

impl fmt::Display for XmlError {
    #[inline]
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self.offset {
            Some(pos) => write!(
                f,
                "{} at byte {}: {}",
                self.code.as_str(),
                pos,
                self.message
            ),
            None => write!(f, "{}: {}", self.code.as_str(), self.message),
        }
    }
}

impl error::Error for XmlError {}
