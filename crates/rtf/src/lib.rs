#![forbid(unsafe_code)]
#![expect(
    clippy::pub_use,
    reason = "the crate exposes one flat API over private modules"
)]

mod cp1252;
mod error;
mod parse;
#[cfg(test)]
mod tests;

pub use cp1252::decode_cp1252;
pub use error::{RtfError, RtfErrorCode, RtfResult};
pub use parse::{RtfDocument, RtfLimits, parse_rtf, parse_rtf_with_limits};
