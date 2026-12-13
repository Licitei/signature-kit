use core::{error, fmt};

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
#[non_exhaustive]
pub enum CsvErrorCode {
    DocumentTooLarge,
    InvalidUtf8,
    TooManyColumns,
    TooManyRows,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CsvError {
    code: CsvErrorCode,
    message: &'static str,
}

pub type CsvResult<T> = Result<T, CsvError>;

impl CsvErrorCode {
    #[inline]
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::DocumentTooLarge => "csv.DOCUMENT_TOO_LARGE",
            Self::InvalidUtf8 => "csv.INVALID_UTF8",
            Self::TooManyColumns => "csv.TOO_MANY_COLUMNS",
            Self::TooManyRows => "csv.TOO_MANY_ROWS",
        }
    }
}

impl CsvError {
    #[inline]
    #[must_use]
    pub const fn code(&self) -> CsvErrorCode {
        self.code
    }

    #[inline]
    #[must_use]
    pub const fn message(&self) -> &'static str {
        self.message
    }

    #[inline]
    #[must_use]
    pub const fn new(code: CsvErrorCode, message: &'static str) -> Self {
        Self { code, message }
    }
}

impl fmt::Display for CsvError {
    #[inline]
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}: {}", self.code.as_str(), self.message)
    }
}

impl error::Error for CsvError {}
