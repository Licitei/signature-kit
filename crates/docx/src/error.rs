use core::{error, fmt};
use signature_kit_xml::{XmlError, XmlErrorCode};

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
#[non_exhaustive]
pub enum DocxErrorCode {
    EmptyDocument,
    InvalidPackage,
    InvalidXml,
    MissingDocumentPart,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DocxError {
    code: DocxErrorCode,
    message: &'static str,
}

pub type DocxResult<T> = Result<T, DocxError>;

impl DocxErrorCode {
    #[inline]
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::EmptyDocument => "docx.EMPTY_DOCUMENT",
            Self::InvalidPackage => "docx.INVALID_PACKAGE",
            Self::InvalidXml => "docx.INVALID_XML",
            Self::MissingDocumentPart => "docx.MISSING_DOCUMENT_PART",
        }
    }
}

impl DocxError {
    #[inline]
    #[must_use]
    pub const fn code(&self) -> DocxErrorCode {
        self.code
    }

    #[inline]
    #[must_use]
    pub const fn message(&self) -> &'static str {
        self.message
    }

    #[inline]
    #[must_use]
    pub const fn new(code: DocxErrorCode, message: &'static str) -> Self {
        Self { code, message }
    }
}

impl From<XmlError> for DocxError {
    #[inline]
    fn from(err: XmlError) -> Self {
        let code = match err.code() {
            XmlErrorCode::InvalidZip => DocxErrorCode::InvalidPackage,
            XmlErrorCode::MissingPart | XmlErrorCode::MissingRelationship => {
                DocxErrorCode::MissingDocumentPart
            }
            XmlErrorCode::DocumentTooLarge
            | XmlErrorCode::DtdForbidden
            | XmlErrorCode::InvalidAttribute
            | XmlErrorCode::InvalidUtf8
            | XmlErrorCode::MalformedTag
            | XmlErrorCode::MaxAttributesExceeded
            | XmlErrorCode::MaxDepthExceeded
            | _ => DocxErrorCode::InvalidXml,
        };
        Self::new(code, err.message())
    }
}

impl fmt::Display for DocxError {
    #[inline]
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}: {}", self.code.as_str(), self.message)
    }
}

impl error::Error for DocxError {}
