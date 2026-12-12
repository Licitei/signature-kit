use core::{error, fmt};

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
#[non_exhaustive]
pub enum ZipErrorCode {
    ArchiveTooLarge,
    CompressionRatioExceeded,
    CorruptDeflate,
    CrcMismatch,
    DuplicateEntry,
    EncryptedEntry,
    EntryNotFound,
    InvalidCentralDirectory,
    InvalidEocd,
    InvalidLocalHeader,
    InvalidPath,
    InvalidZip64,
    LimitExceeded,
    OverlappingEntries,
    SizeMismatch,
    TruncatedArchive,
    UnsafePath,
    UnsupportedCompression,
    UnsupportedFeature,
}

impl ZipErrorCode {
    #[inline]
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::ArchiveTooLarge => "zip.ARCHIVE_TOO_LARGE",
            Self::CompressionRatioExceeded => "zip.COMPRESSION_RATIO_EXCEEDED",
            Self::CorruptDeflate => "zip.CORRUPT_DEFLATE",
            Self::CrcMismatch => "zip.CRC_MISMATCH",
            Self::DuplicateEntry => "zip.DUPLICATE_ENTRY",
            Self::EncryptedEntry => "zip.ENCRYPTED_ENTRY",
            Self::EntryNotFound => "zip.ENTRY_NOT_FOUND",
            Self::InvalidCentralDirectory => "zip.INVALID_CENTRAL_DIRECTORY",
            Self::InvalidEocd => "zip.INVALID_EOCD",
            Self::InvalidLocalHeader => "zip.INVALID_LOCAL_HEADER",
            Self::InvalidPath => "zip.INVALID_PATH",
            Self::InvalidZip64 => "zip.INVALID_ZIP64",
            Self::LimitExceeded => "zip.LIMIT_EXCEEDED",
            Self::OverlappingEntries => "zip.OVERLAPPING_ENTRIES",
            Self::SizeMismatch => "zip.SIZE_MISMATCH",
            Self::TruncatedArchive => "zip.TRUNCATED_ARCHIVE",
            Self::UnsafePath => "zip.UNSAFE_PATH",
            Self::UnsupportedCompression => "zip.UNSUPPORTED_COMPRESSION",
            Self::UnsupportedFeature => "zip.UNSUPPORTED_FEATURE",
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ZipError {
    code: ZipErrorCode,
    message: &'static str,
}

impl ZipError {
    #[inline]
    #[must_use]
    pub const fn code(&self) -> ZipErrorCode {
        self.code
    }

    #[inline]
    #[must_use]
    pub const fn message(&self) -> &'static str {
        self.message
    }

    #[inline]
    #[must_use]
    pub const fn new(code: ZipErrorCode, message: &'static str) -> Self {
        Self { code, message }
    }
}

impl fmt::Display for ZipError {
    #[inline]
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}: {}", self.code.as_str(), self.message)
    }
}

impl error::Error for ZipError {}

pub type ZipResult<T> = Result<T, ZipError>;
