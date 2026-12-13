#![forbid(unsafe_code)]

use core::{error, fmt};

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
#[non_exhaustive]
pub enum VisionModelErrorCode {
    CapacityExceeded,
    InferenceFailed,
    InvalidInput,
    ModelCorrupt,
    ModelNotLoaded,
    UnsupportedFormat,
}

impl VisionModelErrorCode {
    #[inline]
    #[must_use]
    pub const fn as_abi_code(self) -> i32 {
        match self {
            Self::CapacityExceeded => -6,
            Self::ModelCorrupt => -1,
            Self::UnsupportedFormat => -2,
            Self::InvalidInput => -3,
            Self::InferenceFailed => -4,
            Self::ModelNotLoaded => -5,
        }
    }

    #[inline]
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::CapacityExceeded => "vision.CAPACITY_EXCEEDED",
            Self::ModelNotLoaded => "vision.MODEL_NOT_LOADED",
            Self::ModelCorrupt => "vision.MODEL_CORRUPT",
            Self::UnsupportedFormat => "vision.UNSUPPORTED_FORMAT",
            Self::InvalidInput => "vision.INVALID_INPUT",
            Self::InferenceFailed => "vision.INFERENCE_FAILED",
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct VisionModelError {
    code: VisionModelErrorCode,
    message: &'static str,
}

impl VisionModelError {
    #[inline]
    #[must_use]
    pub const fn code(&self) -> VisionModelErrorCode {
        self.code
    }

    #[inline]
    #[must_use]
    pub const fn message(&self) -> &'static str {
        self.message
    }

    #[inline]
    #[must_use]
    pub const fn new(code: VisionModelErrorCode, message: &'static str) -> Self {
        Self { code, message }
    }
}

impl fmt::Display for VisionModelError {
    #[inline]
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}: {}", self.code.as_str(), self.message)
    }
}

impl error::Error for VisionModelError {}

pub type VisionResult<T> = Result<T, VisionModelError>;
