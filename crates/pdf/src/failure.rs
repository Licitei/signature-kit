#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[expect(
    clippy::module_name_repetitions,
    reason = "the internal ABI retains the existing PDF operation names"
)]
#[expect(
    clippy::exhaustive_enums,
    reason = "the internal ABI shares these variants with the WASM crate"
)]
pub enum FailureCode {
    DamagedXref,
    DocumentLocked,
    EncryptedPdf,
    FieldAmbiguous,
    FieldNotFound,
    FieldSigned,
    IncompleteRevision,
    InvalidPdf,
    InvalidRequest,
    LimitExceeded,
    MemoryExhausted,
    PageOutOfRange,
    PrintCoverageExceeded,
    PrintEdgeExceeded,
    SignedPdf,
    UnsupportedFeature,
}

impl From<FailureCode> for u32 {
    #[inline]
    fn from(code: FailureCode) -> Self {
        match code {
            FailureCode::InvalidPdf => 1,
            FailureCode::EncryptedPdf => 2,
            FailureCode::LimitExceeded => 3,
            FailureCode::UnsupportedFeature => 4,
            FailureCode::InvalidRequest => 5,
            FailureCode::DamagedXref => 6,
            FailureCode::SignedPdf => 7,
            FailureCode::DocumentLocked => 8,
            FailureCode::FieldAmbiguous => 9,
            FailureCode::FieldNotFound => 10,
            FailureCode::FieldSigned => 11,
            FailureCode::PageOutOfRange => 12,
            FailureCode::IncompleteRevision => 13,
            FailureCode::PrintEdgeExceeded => 14,
            FailureCode::PrintCoverageExceeded => 15,
            FailureCode::MemoryExhausted => 16,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Failure {
    pub code: FailureCode,
    pub reason: String,
}

impl Failure {
    #[cold]
    #[inline(never)]
    pub fn invalid<R>(reason: R) -> Self
    where
        R: Into<String>,
    {
        Self::new(FailureCode::InvalidPdf, reason)
    }

    #[cold]
    #[inline(never)]
    pub fn limit<R>(reason: R) -> Self
    where
        R: Into<String>,
    {
        Self::new(FailureCode::LimitExceeded, reason)
    }

    #[cold]
    #[inline(never)]
    pub fn memory<R>(reason: R) -> Self
    where
        R: Into<String>,
    {
        Self::new(FailureCode::MemoryExhausted, reason)
    }

    #[cold]
    #[inline(never)]
    pub fn new<R>(code: FailureCode, reason: R) -> Self
    where
        R: Into<String>,
    {
        Self {
            code,
            reason: reason.into(),
        }
    }

    #[cold]
    #[inline(never)]
    #[must_use]
    pub fn page_out_of_range() -> Self {
        Self::new(FailureCode::PageOutOfRange, "page index out of range")
    }

    #[cold]
    #[inline(never)]
    pub fn request<R>(reason: R) -> Self
    where
        R: Into<String>,
    {
        Self::new(FailureCode::InvalidRequest, reason)
    }
}

pub type Outcome<T> = Result<T, Failure>;
