#![forbid(unsafe_code)]

use core::str::from_utf8;

use signature_kit_pdf_core::deflate::raw_compress;
#[cfg(feature = "tools")]
use signature_kit_pdf_core::failure::FailureCode;
use signature_kit_pdf_core::failure::{Failure, Outcome};
#[cfg(feature = "tools")]
use signature_kit_pdf_core::inflate::raw_decompress;
#[cfg(feature = "tools")]
use signature_kit_zip::{CompressionMethod, ZipErrorCode, ZipLimits, read_zip_with_limits};
use signature_kit_zip::{
    CompressionMode, DEFAULT_MAX_SANITIZED_NAME_BYTES, DosDateTime, ZipError, ZipWriteOptions,
    write_zip_borrowed,
};

use crate::abi::{ZIP_CREATE_MAGIC, ZIP_CREATE_VERSION};
#[cfg(feature = "tools")]
use crate::abi::{ZIP_EXTRACT_MAGIC, ZIP_EXTRACT_VERSION};

const CREATE_FLAG_TIMESTAMP: u32 = 1 << 0;
const CREATE_FLAG_FORCE_ZIP64: u32 = 1 << 1;
const CREATE_ALLOWED_FLAGS: u32 = CREATE_FLAG_TIMESTAMP | CREATE_FLAG_FORCE_ZIP64;

#[cfg(feature = "tools")]
const EXTRACT_FLAG_MAX_ENTRIES: u32 = 1 << 0;
#[cfg(feature = "tools")]
const EXTRACT_FLAG_MAX_ENTRY_BYTES: u32 = 1 << 1;
#[cfg(feature = "tools")]
const EXTRACT_FLAG_MAX_TOTAL_BYTES: u32 = 1 << 2;
#[cfg(feature = "tools")]
const EXTRACT_FLAG_MAX_RATIO: u32 = 1 << 3;
#[cfg(feature = "tools")]
const EXTRACT_FLAG_RATIO_THRESHOLD: u32 = 1 << 4;
#[cfg(feature = "tools")]
const EXTRACT_FLAG_MAX_PATH_BYTES: u32 = 1 << 5;
#[cfg(feature = "tools")]
const EXTRACT_FLAG_REJECT_DUPLICATES: u32 = 1 << 6;
#[cfg(feature = "tools")]
const EXTRACT_FLAG_REJECT_DUPLICATES_VALUE: u32 = 1 << 7;
#[cfg(feature = "tools")]
const EXTRACT_ALLOWED_FLAGS: u32 = EXTRACT_FLAG_MAX_ENTRIES
    | EXTRACT_FLAG_MAX_ENTRY_BYTES
    | EXTRACT_FLAG_MAX_TOTAL_BYTES
    | EXTRACT_FLAG_MAX_RATIO
    | EXTRACT_FLAG_RATIO_THRESHOLD
    | EXTRACT_FLAG_MAX_PATH_BYTES
    | EXTRACT_FLAG_REJECT_DUPLICATES
    | EXTRACT_FLAG_REJECT_DUPLICATES_VALUE;

#[derive(Debug)]
pub(crate) enum ZipCreateOutput {
    Ok(Vec<u8>),
    ZipError(ZipError),
}

#[cfg(feature = "tools")]
#[derive(Debug)]
pub(crate) struct ZipExtractedItem {
    pub(crate) bytes: Vec<u8>,
    pub(crate) crc32: u32,
    pub(crate) method: u32,
    pub(crate) name: String,
    pub(crate) uncompressed_size: u64,
}

#[cfg(feature = "tools")]
#[derive(Debug)]
pub(crate) enum ZipExtractOutput {
    Ok(Vec<ZipExtractedItem>),
    ZipError(ZipError),
}

struct Cursor<'data> {
    rest: &'data [u8],
}

impl<'data> Cursor<'data> {
    fn bytes(&mut self) -> Outcome<&'data [u8]> {
        let len = usize::try_from(self.u32()?).map_err(|_overflow| bad_request())?;
        self.take(len)
    }

    fn finish(self) -> Outcome<()> {
        if self.rest.is_empty() {
            Ok(())
        } else {
            Err(bad_request())
        }
    }

    fn i64(&mut self) -> Outcome<i64> {
        let raw = self.take(8)?;
        let bytes = <[u8; 8]>::try_from(raw).map_err(|_len| bad_request())?;
        Ok(i64::from_le_bytes(bytes))
    }

    const fn new(data: &'data [u8]) -> Self {
        Self { rest: data }
    }

    fn take(&mut self, len: usize) -> Outcome<&'data [u8]> {
        let (head, tail) = self.rest.split_at_checked(len).ok_or_else(bad_request)?;
        self.rest = tail;
        Ok(head)
    }

    fn u32(&mut self) -> Outcome<u32> {
        let raw = self.take(4)?;
        let bytes = <[u8; 4]>::try_from(raw).map_err(|_len| bad_request())?;
        Ok(u32::from_le_bytes(bytes))
    }

    #[cfg(feature = "tools")]
    fn u64(&mut self) -> Outcome<u64> {
        let raw = self.take(8)?;
        let bytes = <[u8; 8]>::try_from(raw).map_err(|_len| bad_request())?;
        Ok(u64::from_le_bytes(bytes))
    }
}

fn bad_request() -> Failure {
    Failure::request("invalid zip request")
}

fn decode_compression_mode(code: u32) -> Outcome<CompressionMode> {
    match code {
        0 => Ok(CompressionMode::Auto),
        1 => Ok(CompressionMode::Store),
        2 => Ok(CompressionMode::Deflate),
        _ => Err(bad_request()),
    }
}

fn decode_entry_compression(code: u32) -> Outcome<Option<CompressionMode>> {
    match code {
        0 => Ok(Some(CompressionMode::Auto)),
        1 => Ok(Some(CompressionMode::Store)),
        2 => Ok(Some(CompressionMode::Deflate)),
        3 => Ok(None),
        _ => Err(bad_request()),
    }
}

pub(crate) fn create(request: &[u8]) -> Outcome<ZipCreateOutput> {
    let mut cursor = Cursor::new(request);
    if cursor.u32()? != ZIP_CREATE_MAGIC || cursor.u32()? != ZIP_CREATE_VERSION {
        return Err(bad_request());
    }
    let flags = cursor.u32()?;
    if flags & !CREATE_ALLOWED_FLAGS != 0 {
        return Err(bad_request());
    }
    let timestamp = cursor.i64()?;
    let default_compression = decode_compression_mode(cursor.u32()?)?;
    let entry_count = usize::try_from(cursor.u32()?).map_err(|_overflow| bad_request())?;

    let mut entries = Vec::with_capacity(entry_count.min(1_024));
    for _ in 0..entry_count {
        let compression = decode_entry_compression(cursor.u32()?)?;
        let name = from_utf8(cursor.bytes()?).map_err(|_utf8| bad_request())?;
        let data = cursor.bytes()?;
        entries.push((name, data, compression));
    }
    cursor.finish()?;

    let options = ZipWriteOptions {
        default_compression,
        force_zip64: flags & CREATE_FLAG_FORCE_ZIP64 != 0,
        max_name_bytes: DEFAULT_MAX_SANITIZED_NAME_BYTES,
        modified: if flags & CREATE_FLAG_TIMESTAMP != 0 {
            DosDateTime::from_unix_timestamp(timestamp)
        } else {
            DosDateTime::EPOCH
        },
    };

    match write_zip_borrowed(&entries, options, raw_compress) {
        Ok(bytes) => Ok(ZipCreateOutput::Ok(bytes)),
        Err(error) => Ok(ZipCreateOutput::ZipError(error)),
    }
}

#[cfg(feature = "tools")]
pub(crate) fn extract(request: &[u8]) -> Outcome<ZipExtractOutput> {
    let mut cursor = Cursor::new(request);
    if cursor.u32()? != ZIP_EXTRACT_MAGIC || cursor.u32()? != ZIP_EXTRACT_VERSION {
        return Err(bad_request());
    }
    let flags = cursor.u32()?;
    if flags & !EXTRACT_ALLOWED_FLAGS != 0 {
        return Err(bad_request());
    }
    let max_entries = cursor.u32()?;
    let max_path_bytes = cursor.u32()?;
    let max_entry_uncompressed_bytes = cursor.u64()?;
    let max_total_uncompressed_bytes = cursor.u64()?;
    let max_compression_ratio = cursor.u64()?;
    let compression_ratio_threshold_bytes = cursor.u64()?;
    let zip_bytes = cursor.bytes()?;
    cursor.finish()?;

    let mut limits = ZipLimits::default();
    if flags & EXTRACT_FLAG_MAX_ENTRIES != 0 {
        limits.max_entries = usize::try_from(max_entries).map_err(|_overflow| bad_request())?;
    }
    if flags & EXTRACT_FLAG_MAX_ENTRY_BYTES != 0 {
        limits.max_entry_uncompressed_bytes = max_entry_uncompressed_bytes;
    }
    if flags & EXTRACT_FLAG_MAX_TOTAL_BYTES != 0 {
        limits.max_total_uncompressed_bytes = max_total_uncompressed_bytes;
    }
    if flags & EXTRACT_FLAG_MAX_RATIO != 0 {
        limits.max_compression_ratio = (max_compression_ratio > 0).then_some(max_compression_ratio);
    }
    if flags & EXTRACT_FLAG_RATIO_THRESHOLD != 0 {
        limits.compression_ratio_threshold_bytes = compression_ratio_threshold_bytes;
    }
    if flags & EXTRACT_FLAG_MAX_PATH_BYTES != 0 {
        limits.max_path_bytes =
            usize::try_from(max_path_bytes).map_err(|_overflow| bad_request())?;
    }
    if flags & EXTRACT_FLAG_REJECT_DUPLICATES != 0 {
        limits.reject_duplicate_names = flags & EXTRACT_FLAG_REJECT_DUPLICATES_VALUE != 0;
    }

    let archive = match read_zip_with_limits(zip_bytes, limits) {
        Ok(opened) => opened,
        Err(error) => return Ok(ZipExtractOutput::ZipError(error)),
    };
    let extracted = match archive.read_all_with_inflater(|payload, max_output| {
        raw_decompress(payload, max_output).map_err(|failure| {
            if failure.code == FailureCode::LimitExceeded {
                ZipError::new(
                    ZipErrorCode::LimitExceeded,
                    "inflated output exceeds configured limit",
                )
            } else {
                ZipError::new(ZipErrorCode::CorruptDeflate, "corrupt deflate stream")
            }
        })
    }) {
        Ok(entries) => entries,
        Err(error) => return Ok(ZipExtractOutput::ZipError(error)),
    };

    let mut items = Vec::with_capacity(extracted.len());
    for (meta, (name, bytes)) in archive.entries().iter().zip(extracted) {
        let method = match meta.method() {
            CompressionMethod::Store => 0,
            CompressionMethod::Deflate => 1,
            _ => return Err(bad_request()),
        };
        items.push(ZipExtractedItem {
            bytes,
            crc32: meta.crc32(),
            method,
            name,
            uncompressed_size: meta.uncompressed_size(),
        });
    }
    Ok(ZipExtractOutput::Ok(items))
}
