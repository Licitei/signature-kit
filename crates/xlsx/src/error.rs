use core::{error, fmt};
use signature_kit_xml::{XmlError, XmlErrorCode};

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
#[non_exhaustive]
pub enum XlsxErrorCode {
    EmptyWorkbook,
    InvalidPackage,
    InvalidXml,
    MissingWorkbookPart,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct XlsxError {
    code: XlsxErrorCode,
    message: &'static str,
}

pub type XlsxResult<T> = Result<T, XlsxError>;

impl XlsxErrorCode {
    #[inline]
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::EmptyWorkbook => "xlsx.EMPTY_WORKBOOK",
            Self::InvalidPackage => "xlsx.INVALID_PACKAGE",
            Self::InvalidXml => "xlsx.INVALID_XML",
            Self::MissingWorkbookPart => "xlsx.MISSING_WORKBOOK_PART",
        }
    }
}

impl XlsxError {
    #[inline]
    #[must_use]
    pub const fn code(&self) -> XlsxErrorCode {
        self.code
    }

    #[inline]
    #[must_use]
    pub const fn message(&self) -> &'static str {
        self.message
    }

    #[inline]
    #[must_use]
    pub const fn new(code: XlsxErrorCode, message: &'static str) -> Self {
        Self { code, message }
    }
}

impl From<XmlError> for XlsxError {
    #[inline]
    fn from(err: XmlError) -> Self {
        let code = match err.code() {
            XmlErrorCode::InvalidZip => XlsxErrorCode::InvalidPackage,
            XmlErrorCode::MissingPart | XmlErrorCode::MissingRelationship => {
                XlsxErrorCode::MissingWorkbookPart
            }
            XmlErrorCode::DocumentTooLarge
            | XmlErrorCode::DtdForbidden
            | XmlErrorCode::InvalidAttribute
            | XmlErrorCode::InvalidUtf8
            | XmlErrorCode::MalformedTag
            | XmlErrorCode::MaxAttributesExceeded
            | XmlErrorCode::MaxDepthExceeded
            | _ => XlsxErrorCode::InvalidXml,
        };
        Self::new(code, err.message())
    }
}

impl fmt::Display for XlsxError {
    #[inline]
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}: {}", self.code.as_str(), self.message)
    }
}

impl error::Error for XlsxError {}
