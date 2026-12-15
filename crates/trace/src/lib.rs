#![cfg_attr(not(feature = "record"), forbid(unsafe_code))]
#![cfg_attr(
    feature = "record",
    expect(
        clippy::pub_use,
        reason = "the crate exposes one flat API over private modules"
    )
)]

#[cfg(feature = "record")]
mod clock;
#[cfg(feature = "record")]
mod recorder;

#[cfg(feature = "record")]
pub use recorder::{RECORD_CAPACITY, RECORD_LEN, drain, set_level};

pub const PHASE: u8 = 1;
pub const DETAIL: u8 = 2;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[non_exhaustive]
#[repr(u16)]
pub enum Span {
    PdfOpen = 1,
    PdfXref = 2,
    PdfRepair = 3,
    PdfInspect = 4,
    PdfText = 5,
    PdfRender = 6,
    PdfPage = 7,
    PdfLazyFeed = 8,
    PdfLazyRun = 9,
    PdfSignaturePrepare = 10,
    PdfOptimize = 11,
    PdfMerge = 12,
    FlateInflate = 13,
    FlateDeflate = 14,
    CryptoDigest = 15,
    ComposeLayout = 16,
    ComposePaint = 17,
    FontSubset = 18,
    ZipRead = 19,
    ZipWrite = 20,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[non_exhaustive]
#[repr(u8)]
pub enum Counter {
    Bytes = 1,
    BytesOut = 2,
    Pages = 3,
    Objects = 4,
    Entries = 5,
    Glyphs = 6,
}

#[derive(Debug)]
#[must_use = "a span ends when its guard is dropped"]
pub struct Guard {
    #[cfg(feature = "record")]
    slot: u16,
}

impl Span {
    #[expect(
        clippy::as_conversions,
        reason = "a fieldless repr(u16) enum converts to its discriminant only through `as`"
    )]
    #[must_use]
    pub const fn id(self) -> u16 {
        self as u16
    }

    #[must_use]
    pub const fn level(self) -> u8 {
        match self {
            Self::PdfPage
            | Self::FlateInflate
            | Self::FlateDeflate
            | Self::CryptoDigest
            | Self::FontSubset => DETAIL,
            Self::PdfOpen
            | Self::PdfXref
            | Self::PdfRepair
            | Self::PdfInspect
            | Self::PdfText
            | Self::PdfRender
            | Self::PdfLazyFeed
            | Self::PdfLazyRun
            | Self::PdfSignaturePrepare
            | Self::PdfOptimize
            | Self::PdfMerge
            | Self::ComposeLayout
            | Self::ComposePaint
            | Self::ZipRead
            | Self::ZipWrite => PHASE,
        }
    }
}

impl Counter {
    #[expect(
        clippy::as_conversions,
        reason = "a fieldless repr(u8) enum converts to its discriminant only through `as`"
    )]
    #[must_use]
    pub const fn id(self) -> u8 {
        self as u8
    }
}

impl Guard {
    #[inline]
    #[cfg_attr(
        not(feature = "record"),
        expect(
            unused_variables,
            clippy::missing_const_for_fn,
            reason = "the recorder is compiled out without the record feature"
        )
    )]
    pub fn count(&self, counter: Counter, value: usize) {
        #[cfg(feature = "record")]
        if self.slot != recorder::NONE {
            recorder::count(self.slot, counter, value);
        }
    }
}

#[cfg(feature = "record")]
impl Drop for Guard {
    #[inline]
    fn drop(&mut self) {
        if self.slot != recorder::NONE {
            recorder::end(self.slot);
        }
    }
}

#[inline]
#[cfg_attr(
    not(feature = "record"),
    expect(
        unused_variables,
        clippy::missing_const_for_fn,
        reason = "the recorder is compiled out without the record feature"
    )
)]
pub fn span(span: Span) -> Guard {
    #[cfg(feature = "record")]
    {
        Guard {
            slot: if recorder::active(span.level()) {
                recorder::begin(span)
            } else {
                recorder::NONE
            },
        }
    }
    #[cfg(not(feature = "record"))]
    {
        Guard {}
    }
}
