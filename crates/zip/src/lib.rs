#![forbid(unsafe_code)]
#![expect(
    clippy::pub_use,
    reason = "the crate exposes one flat API over private modules"
)]

extern crate alloc;

mod crc32;
mod error;
mod flate;
mod path;
mod read;
#[cfg(test)]
mod tests;
mod time;
mod write;

pub use crc32::{Crc32Hasher, crc32};
pub use error::{ZipError, ZipErrorCode, ZipResult};
pub use flate::{deflate_raw, deflate_raw_best, inflate_raw};
pub use path::{
    DEFAULT_MAX_SANITIZED_NAME_BYTES, EntryNameDeduplicator, sanitize_entry_name,
    sanitize_entry_name_with_max_bytes,
};
pub use read::{ZipArchive, ZipEntryMeta, ZipLimits, read_zip, read_zip_with_limits};
pub use time::DosDateTime;
pub use write::{
    CompressionMethod, CompressionMode, ZipEntryInput, ZipWriteOptions, ZipWriter, write_zip,
    write_zip_borrowed, write_zip_with_deflater, write_zip_with_options,
};
