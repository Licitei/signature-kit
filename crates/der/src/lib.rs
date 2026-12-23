#![forbid(unsafe_code)]
#![expect(
    clippy::pub_use,
    reason = "the crate exposes one flat API over private modules"
)]

extern crate alloc;

mod decode;
mod error;
pub mod fuzzing;
mod oid;
#[cfg(test)]
mod properties;
#[cfg(test)]
mod tests;
mod time;
mod value;
mod write;

pub use decode::{Class, Form, MAX_DEPTH, Mode, Reader, Tag, Tlv, parse, parse_prefix};
pub use error::{Error, ErrorCode, Reason};
pub use oid::{Oid, algorithm_identifier, oid};
pub use time::{Time, generalized_time, strict_generalized_time, utc_time};
pub use value::{
    BitString, Integer, bit_string, boolean, integer, null, octets, string, utf16be_text,
    utf32be_text,
};
pub use write::Writer;
