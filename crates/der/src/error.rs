use core::{error, fmt};

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
#[non_exhaustive]
pub enum ErrorCode {
    Decode,
    Oid,
    Structure,
}

impl ErrorCode {
    #[inline]
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Decode => "asn1.DECODE_ERROR",
            Self::Oid => "asn1.OID_ERROR",
            Self::Structure => "asn1.STRUCTURE_ERROR",
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
#[non_exhaustive]
pub enum Reason {
    ConstructedStringInDer,
    DepthExceeded,
    EmptyInput,
    EmptyInteger,
    EmptyOid,
    ExpectedConstructed,
    ExpectedPrimitive,
    IndefiniteInDer,
    IndefinitePrimitive,
    InputTooLarge,
    IntegerOutOfRange,
    InvalidBitString,
    InvalidBoolean,
    InvalidForm,
    InvalidNull,
    InvalidOidText,
    InvalidTime,
    LengthTooLong,
    MissingElement,
    MissingEndOfContent,
    NonMinimalInteger,
    NonMinimalLength,
    NonMinimalOid,
    NonMinimalTag,
    OidArcOverflow,
    TagTooLarge,
    TimeOutOfRange,
    TrailingBytes,
    TrailingElements,
    TruncatedLength,
    TruncatedOid,
    TruncatedTag,
    TruncatedValue,
    UnexpectedEndOfContent,
    UnexpectedTag,
    UnsortedSet,
}

impl Reason {
    #[inline(never)]
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::ConstructedStringInDer => "Constructed string encoding is invalid in DER",
            Self::DepthExceeded => "Maximum ASN.1 nesting depth exceeded",
            Self::EmptyInput => "Cannot decode empty data",
            Self::EmptyInteger => "Empty INTEGER encoding",
            Self::EmptyOid => "Empty OID data",
            Self::ExpectedConstructed => "Expected a constructed encoding",
            Self::ExpectedPrimitive => "Expected a primitive encoding",
            Self::IndefiniteInDer => "Indefinite length is invalid in DER",
            Self::IndefinitePrimitive => "Indefinite length on primitive encoding is invalid",
            Self::InputTooLarge => "Input exceeds the 4 GiB limit",
            Self::IntegerOutOfRange => "INTEGER out of range",
            Self::InvalidBitString => "Invalid BIT STRING encoding",
            Self::InvalidBoolean => "Invalid BOOLEAN encoding",
            Self::InvalidForm => "Invalid primitive or constructed form for universal tag",
            Self::InvalidNull => "Invalid NULL encoding",
            Self::InvalidOidText => "Invalid OBJECT IDENTIFIER",
            Self::InvalidTime => "Invalid time encoding",
            Self::LengthTooLong => "Length exceeds four octets",
            Self::MissingElement => "Missing ASN.1 element",
            Self::MissingEndOfContent => {
                "Truncated indefinite-length encoding: missing end-of-content"
            }
            Self::NonMinimalInteger => "Non-minimal INTEGER encoding",
            Self::NonMinimalLength => "Non-minimal length encoding",
            Self::NonMinimalOid => "Non-minimal VLQ encoding in OID",
            Self::NonMinimalTag => "Non-minimal high-tag encoding",
            Self::OidArcOverflow => "OID arc exceeds 128 bits",
            Self::TagTooLarge => "Tag number exceeds supported range",
            Self::TimeOutOfRange => "Time outside the encodable range",
            Self::TrailingBytes => "Extra trailing bytes",
            Self::TrailingElements => "Unexpected trailing ASN.1 elements",
            Self::TruncatedLength => "Truncated length encoding",
            Self::TruncatedOid => "Truncated VLQ in OID",
            Self::TruncatedTag => "Truncated tag",
            Self::TruncatedValue => "Truncated value",
            Self::UnexpectedEndOfContent => "Unexpected end-of-content",
            Self::UnexpectedTag => "Unexpected ASN.1 tag",
            Self::UnsortedSet => "SET OF elements are not in DER order",
        }
    }

    #[inline]
    #[must_use]
    pub const fn code(self) -> ErrorCode {
        match self {
            Self::EmptyOid
            | Self::InvalidOidText
            | Self::NonMinimalOid
            | Self::OidArcOverflow
            | Self::TruncatedOid => ErrorCode::Oid,
            Self::ExpectedConstructed
            | Self::ExpectedPrimitive
            | Self::IntegerOutOfRange
            | Self::MissingElement
            | Self::TimeOutOfRange
            | Self::TrailingElements
            | Self::UnexpectedTag => ErrorCode::Structure,
            Self::ConstructedStringInDer
            | Self::DepthExceeded
            | Self::EmptyInput
            | Self::EmptyInteger
            | Self::IndefiniteInDer
            | Self::IndefinitePrimitive
            | Self::InputTooLarge
            | Self::InvalidBitString
            | Self::InvalidBoolean
            | Self::InvalidForm
            | Self::InvalidNull
            | Self::InvalidTime
            | Self::LengthTooLong
            | Self::MissingEndOfContent
            | Self::NonMinimalInteger
            | Self::NonMinimalLength
            | Self::NonMinimalTag
            | Self::TagTooLarge
            | Self::TrailingBytes
            | Self::TruncatedLength
            | Self::TruncatedTag
            | Self::TruncatedValue
            | Self::UnexpectedEndOfContent
            | Self::UnsortedSet => ErrorCode::Decode,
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
    pub code: ErrorCode,
    pub reason: Reason,
}

impl Error {
    pub(crate) const fn new(reason: Reason) -> Self {
        Self {
            code: reason.code(),
            reason,
        }
    }
}

impl fmt::Display for Error {
    #[inline]
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.reason.as_str())
    }
}

impl error::Error for Error {}

impl From<Reason> for Error {
    #[inline]
    fn from(reason: Reason) -> Self {
        Self::new(reason)
    }
}
