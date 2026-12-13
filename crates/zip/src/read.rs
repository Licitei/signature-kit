use crate::crc32::crc32;
use crate::error::{ZipError, ZipErrorCode, ZipResult};
use crate::path::{fold_entry_key, insert_sorted_unique, validate_archive_path};
use crate::time::DosDateTime;
use crate::write::{
    CDFH_FIXED_SIZE, CDFH_SIGNATURE, CompressionMethod, EOCD_FIXED_SIZE, EOCD_SIGNATURE, FLAG_UTF8,
    LFH_FIXED_SIZE, LFH_SIGNATURE, ZIP64_EOCD_BODY_SIZE, ZIP64_EOCD_SIGNATURE, ZIP64_EOCD_SIZE,
    ZIP64_EXTRA_ID, ZIP64_LOCATOR_SIGNATURE, ZIP64_LOCATOR_SIZE,
};
use core::str;
use signature_kit_flate::FlateErrorKind;

const MAX_EOCD_COMMENT_LEN: usize = 0xFFFF;
const FLAG_ENCRYPTED: u16 = 0x0001;
const FLAG_DATA_DESCRIPTOR: u16 = 0x0008;
const FLAG_STRONG_ENCRYPTED: u16 = 0x0040;
const ZIP64_U16_SENTINEL: u16 = u16::MAX;
const ZIP64_U32_SENTINEL: u32 = u32::MAX;
const INFO_ZIP_UNICODE_PATH_EXTRA_ID: u16 = 0x7075;
const DATA_DESCRIPTOR_SIGNATURE: u32 = 0x0807_4B50;
const DATA_DESCRIPTOR_SIZE: usize = 16;

const CP850_HIGH: [char; 128] = [
    '\u{00C7}', '\u{00FC}', '\u{00E9}', '\u{00E2}', '\u{00E4}', '\u{00E0}', '\u{00E5}', '\u{00E7}',
    '\u{00EA}', '\u{00EB}', '\u{00E8}', '\u{00EF}', '\u{00EE}', '\u{00EC}', '\u{00C4}', '\u{00C5}',
    '\u{00C9}', '\u{00E6}', '\u{00C6}', '\u{00F4}', '\u{00F6}', '\u{00F2}', '\u{00FB}', '\u{00F9}',
    '\u{00FF}', '\u{00D6}', '\u{00DC}', '\u{00F8}', '\u{00A3}', '\u{00D8}', '\u{00D7}', '\u{0192}',
    '\u{00E1}', '\u{00ED}', '\u{00F3}', '\u{00FA}', '\u{00F1}', '\u{00D1}', '\u{00AA}', '\u{00BA}',
    '\u{00BF}', '\u{00AE}', '\u{00AC}', '\u{00BD}', '\u{00BC}', '\u{00A1}', '\u{00AB}', '\u{00BB}',
    '\u{2591}', '\u{2592}', '\u{2593}', '\u{2502}', '\u{2524}', '\u{00C1}', '\u{00C2}', '\u{00C0}',
    '\u{00A9}', '\u{2563}', '\u{2551}', '\u{2557}', '\u{255D}', '\u{00A2}', '\u{00A5}', '\u{2510}',
    '\u{2514}', '\u{2534}', '\u{252C}', '\u{251C}', '\u{2500}', '\u{253C}', '\u{00E3}', '\u{00C3}',
    '\u{255A}', '\u{2554}', '\u{2569}', '\u{2566}', '\u{2560}', '\u{2550}', '\u{256C}', '\u{00A4}',
    '\u{00F0}', '\u{00D0}', '\u{00CA}', '\u{00CB}', '\u{00C8}', '\u{0131}', '\u{00CD}', '\u{00CE}',
    '\u{00CF}', '\u{2518}', '\u{250C}', '\u{2588}', '\u{2584}', '\u{00A6}', '\u{00CC}', '\u{2580}',
    '\u{00D3}', '\u{00DF}', '\u{00D4}', '\u{00D2}', '\u{00F5}', '\u{00D5}', '\u{00B5}', '\u{00FE}',
    '\u{00DE}', '\u{00DA}', '\u{00DB}', '\u{00D9}', '\u{00FD}', '\u{00DD}', '\u{00AF}', '\u{00B4}',
    '\u{00AD}', '\u{00B1}', '\u{2017}', '\u{00BE}', '\u{00B6}', '\u{00A7}', '\u{00F7}', '\u{00B8}',
    '\u{00B0}', '\u{00A8}', '\u{00B7}', '\u{00B9}', '\u{00B3}', '\u{00B2}', '\u{25A0}', '\u{00A0}',
];

struct CentralFixed {
    comment_len: usize,
    comp_32: u32,
    crc: u32,
    creator_os: u8,
    disk_start_16: u16,
    dos_date: u16,
    dos_time: u16,
    extra_len: usize,
    flags: u16,
    lfh_offset_32: u32,
    method: CompressionMethod,
    name_len: usize,
    uncomp_32: u32,
}

struct EocdInfo {
    cd_offset: u64,
    cd_size: u64,
    entries_total: u64,
    is_zip64: bool,
    records_end: usize,
}

struct LocalHeaderExpected<'data> {
    compressed_size: u64,
    crc: u32,
    method: CompressionMethod,
    name: &'data [u8],
    offset: u64,
    uncompressed_size: u64,
}

enum LocalScanStep {
    Recovered {
        is_zip64: bool,
        meta: ZipEntryMeta,
        next_cursor: usize,
        span: (usize, usize),
    },
    Skip(usize),
    Stop,
}

struct RecoveredBounds {
    compressed_size: u64,
    crc: u32,
    data_end: usize,
    is_zip64: bool,
    next_cursor: usize,
    uncompressed_size: u64,
}

struct Zip64ExtraValues {
    compressed_size: u64,
    disk_start: u32,
    local_header_offset: u64,
    uncompressed_size: u64,
}

#[derive(Clone, Debug)]
pub struct ZipArchive<'data> {
    data: &'data [u8],
    entries: Vec<ZipEntryMeta>,
    is_zip64: bool,
    limits: ZipLimits,
    recovered: bool,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ZipEntryMeta {
    compressed_size: u64,
    crc32: u32,
    data_end: usize,
    data_start: usize,
    is_utf8: bool,
    local_header_offset: u64,
    method: CompressionMethod,
    modified: DosDateTime,
    name: String,
    uncompressed_size: u64,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[expect(
    clippy::exhaustive_structs,
    reason = "plain limits configuration struct with explicit fields and Default"
)]
pub struct ZipLimits {
    pub compression_ratio_threshold_bytes: u64,
    pub max_compression_ratio: Option<u64>,
    pub max_entries: usize,
    pub max_entry_uncompressed_bytes: u64,
    pub max_path_bytes: usize,
    pub max_total_uncompressed_bytes: u64,
    pub reject_duplicate_names: bool,
}

impl Default for ZipLimits {
    #[inline]
    fn default() -> Self {
        Self {
            compression_ratio_threshold_bytes: 64_u64.saturating_mul(1024),
            max_compression_ratio: Some(200),
            max_entries: 10_000,
            max_entry_uncompressed_bytes: 256_u64.saturating_mul(1024).saturating_mul(1024),
            max_path_bytes: 1_024,
            max_total_uncompressed_bytes: 512_u64.saturating_mul(1024).saturating_mul(1024),
            reject_duplicate_names: true,
        }
    }
}

impl ZipEntryMeta {
    #[inline]
    #[must_use]
    pub const fn compressed_size(&self) -> u64 {
        self.compressed_size
    }

    #[inline]
    #[must_use]
    pub const fn crc32(&self) -> u32 {
        self.crc32
    }

    #[inline]
    #[must_use]
    pub fn is_dir(&self) -> bool {
        self.name.ends_with('/')
    }

    #[inline]
    #[must_use]
    pub const fn is_utf8(&self) -> bool {
        self.is_utf8
    }

    #[inline]
    #[must_use]
    pub const fn local_header_offset(&self) -> u64 {
        self.local_header_offset
    }

    #[inline]
    #[must_use]
    pub const fn method(&self) -> CompressionMethod {
        self.method
    }

    #[inline]
    #[must_use]
    pub const fn modified(&self) -> DosDateTime {
        self.modified
    }

    #[inline]
    #[must_use]
    pub fn name(&self) -> &str {
        &self.name
    }

    #[inline]
    #[must_use]
    pub const fn uncompressed_size(&self) -> u64 {
        self.uncompressed_size
    }
}

impl<'data> ZipArchive<'data> {
    #[inline]
    #[must_use]
    pub fn entries(&self) -> &[ZipEntryMeta] {
        &self.entries
    }

    #[inline]
    #[must_use]
    pub fn entry(&self, index: usize) -> Option<&ZipEntryMeta> {
        self.entries.get(index)
    }

    #[inline]
    #[must_use]
    pub fn entry_by_name(&self, name: &str) -> Option<(usize, &ZipEntryMeta)> {
        self.entries
            .iter()
            .enumerate()
            .find(|(_, entry)| entry.name == name)
    }

    fn extract_entry(&self, entry: &ZipEntryMeta, remaining_budget: u64) -> ZipResult<Vec<u8>> {
        let payload = self
            .data
            .get(entry.data_start..entry.data_end)
            .ok_or_else(|| ZipError::new(ZipErrorCode::TruncatedArchive, "truncated archive"))?;
        let allowed_u64 = entry
            .uncompressed_size
            .min(self.limits.max_entry_uncompressed_bytes)
            .min(remaining_budget);
        if entry.uncompressed_size > allowed_u64 {
            return Err(ZipError::new(
                ZipErrorCode::LimitExceeded,
                "archive limit exceeded",
            ));
        }
        let max_output = usize::try_from(allowed_u64).map_err(|_overflow| {
            ZipError::new(ZipErrorCode::LimitExceeded, "archive limit exceeded")
        })?;

        let decoded = match entry.method {
            CompressionMethod::Store => {
                if u64::try_from(payload.len()).ok() != Some(entry.uncompressed_size) {
                    return Err(ZipError::new(
                        ZipErrorCode::SizeMismatch,
                        "entry size mismatch",
                    ));
                }
                payload.to_vec()
            }
            CompressionMethod::Deflate => {
                let effective_cap = ratio_capped_output(
                    max_output,
                    entry.compressed_size,
                    self.limits.max_compression_ratio,
                    self.limits.compression_ratio_threshold_bytes,
                );
                let inflated = inflate_raw(payload, effective_cap)?;
                let inflated_u64 = u64::try_from(inflated.len()).map_err(|_overflow| {
                    ZipError::new(ZipErrorCode::LimitExceeded, "archive limit exceeded")
                })?;
                check_compression_ratio(
                    inflated_u64,
                    entry.compressed_size,
                    self.limits.max_compression_ratio,
                    self.limits.compression_ratio_threshold_bytes,
                )?;
                if inflated_u64 != entry.uncompressed_size {
                    return Err(ZipError::new(
                        ZipErrorCode::SizeMismatch,
                        "entry size mismatch",
                    ));
                }
                inflated
            }
        };

        let computed_crc = crc32(&decoded);
        if computed_crc != entry.crc32 {
            return Err(ZipError::new(
                ZipErrorCode::CrcMismatch,
                "entry CRC-32 mismatch",
            ));
        }

        Ok(decoded)
    }

    #[inline]
    #[must_use]
    pub const fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    #[inline]
    #[must_use]
    pub const fn is_recovered(&self) -> bool {
        self.recovered
    }

    #[inline]
    #[must_use]
    pub const fn is_zip64(&self) -> bool {
        self.is_zip64
    }

    #[inline]
    #[must_use]
    pub const fn len(&self) -> usize {
        self.entries.len()
    }

    #[expect(
        clippy::missing_errors_doc,
        clippy::missing_inline_in_public_items,
        reason = "internal crate error contract is ZipResult"
    )]
    pub fn open(data: &'data [u8], limits: ZipLimits) -> ZipResult<Self> {
        let eocd = locate_and_parse_eocd(data)?;
        let entry_count = usize::try_from(eocd.entries_total).map_err(|_overflow| {
            ZipError::new(ZipErrorCode::LimitExceeded, "archive limit exceeded")
        })?;
        if entry_count > limits.max_entries {
            return Err(ZipError::new(
                ZipErrorCode::LimitExceeded,
                "archive limit exceeded",
            ));
        }

        let cd_offset = usize::try_from(eocd.cd_offset).map_err(|_overflow| {
            ZipError::new(
                ZipErrorCode::InvalidCentralDirectory,
                "invalid central directory",
            )
        })?;
        let cd_size = usize::try_from(eocd.cd_size).map_err(|_overflow| {
            ZipError::new(
                ZipErrorCode::InvalidCentralDirectory,
                "invalid central directory",
            )
        })?;
        let cd_end = cd_offset.checked_add(cd_size).ok_or_else(|| {
            ZipError::new(
                ZipErrorCode::InvalidCentralDirectory,
                "invalid central directory",
            )
        })?;
        if cd_end > eocd.records_end {
            return Err(ZipError::new(
                ZipErrorCode::InvalidCentralDirectory,
                "invalid central directory",
            ));
        }
        let min_cd_bytes = entry_count.checked_mul(CDFH_FIXED_SIZE).ok_or_else(|| {
            ZipError::new(
                ZipErrorCode::InvalidCentralDirectory,
                "invalid central directory",
            )
        })?;
        if min_cd_bytes > cd_size {
            return Err(ZipError::new(
                ZipErrorCode::InvalidCentralDirectory,
                "invalid central directory",
            ));
        }

        let mut entries = Vec::with_capacity(entry_count);
        let mut seen_names: Vec<String> = Vec::with_capacity(if limits.reject_duplicate_names {
            entry_count.min(256)
        } else {
            0
        });
        let mut spans: Vec<(usize, usize)> = Vec::with_capacity(entry_count);
        let mut cursor = cd_offset;
        let mut total_uncompressed = 0_u64;

        for _ in 0..entry_count {
            let (entry, span, next_cursor) =
                parse_central_entry(data, cursor, cd_offset, cd_end, limits)?;
            cursor = next_cursor;

            if limits.reject_duplicate_names {
                let key = fold_entry_key(&entry.name);
                if !insert_sorted_unique(&mut seen_names, key) {
                    return Err(ZipError::new(
                        ZipErrorCode::DuplicateEntry,
                        "duplicate archive entry",
                    ));
                }
            }

            total_uncompressed = total_uncompressed
                .checked_add(entry.uncompressed_size)
                .ok_or_else(|| {
                    ZipError::new(ZipErrorCode::LimitExceeded, "archive limit exceeded")
                })?;
            if total_uncompressed > limits.max_total_uncompressed_bytes {
                return Err(ZipError::new(
                    ZipErrorCode::LimitExceeded,
                    "archive limit exceeded",
                ));
            }

            spans.push(span);
            entries.push(entry);
        }

        if cursor != cd_end {
            return Err(ZipError::new(
                ZipErrorCode::InvalidCentralDirectory,
                "invalid central directory",
            ));
        }

        verify_non_overlapping_spans(&mut spans)?;

        Ok(Self {
            data,
            entries,
            is_zip64: eocd.is_zip64,
            limits,
            recovered: false,
        })
    }

    #[expect(
        clippy::missing_errors_doc,
        clippy::missing_inline_in_public_items,
        reason = "internal crate error contract is ZipResult"
    )]
    pub fn open_recovering(data: &'data [u8], limits: ZipLimits) -> ZipResult<Self> {
        match Self::open(data, limits) {
            Ok(archive) => Ok(archive),
            Err(error)
                if matches!(
                    error.code(),
                    ZipErrorCode::TruncatedArchive
                        | ZipErrorCode::InvalidEocd
                        | ZipErrorCode::InvalidCentralDirectory
                        | ZipErrorCode::InvalidZip64
                ) =>
            {
                recover_from_local_headers(data, limits, error)
            }
            Err(error) => Err(error),
        }
    }

    #[expect(
        clippy::missing_errors_doc,
        clippy::missing_inline_in_public_items,
        reason = "internal crate error contract is ZipResult"
    )]
    pub fn read_all(&self) -> ZipResult<Vec<(String, Vec<u8>)>> {
        let mut results = Vec::with_capacity(self.entries.len());
        let mut remaining_budget = self.limits.max_total_uncompressed_bytes;
        for entry in &self.entries {
            let bytes = self.extract_entry(entry, remaining_budget)?;
            let actual_len = u64::try_from(bytes.len()).map_err(|_overflow| {
                ZipError::new(ZipErrorCode::LimitExceeded, "archive limit exceeded")
            })?;
            remaining_budget = remaining_budget.checked_sub(actual_len).ok_or_else(|| {
                ZipError::new(ZipErrorCode::LimitExceeded, "archive limit exceeded")
            })?;
            results.push((entry.name.clone(), bytes));
        }
        Ok(results)
    }

    #[expect(
        clippy::missing_errors_doc,
        clippy::missing_inline_in_public_items,
        reason = "internal crate error contract is ZipResult"
    )]
    pub fn read_by_name(&self, name: &str) -> ZipResult<Vec<u8>> {
        let (index, _) = self
            .entry_by_name(name)
            .ok_or_else(|| ZipError::new(ZipErrorCode::EntryNotFound, "entry name not found"))?;
        self.read_entry(index)
    }

    #[expect(
        clippy::missing_errors_doc,
        clippy::missing_inline_in_public_items,
        reason = "internal crate error contract is ZipResult"
    )]
    pub fn read_entry(&self, index: usize) -> ZipResult<Vec<u8>> {
        let entry = self.entries.get(index).ok_or_else(|| {
            ZipError::new(ZipErrorCode::EntryNotFound, "entry index out of bounds")
        })?;
        self.extract_entry(entry, self.limits.max_total_uncompressed_bytes)
    }
}

const fn check_compression_ratio(
    uncompressed: u64,
    compressed: u64,
    max_ratio: Option<u64>,
    threshold_bytes: u64,
) -> ZipResult<()> {
    let Some(limit_ratio) = max_ratio else {
        return Ok(());
    };
    if uncompressed <= threshold_bytes {
        return Ok(());
    }
    if compressed == 0 || uncompressed > compressed.saturating_mul(limit_ratio) {
        return Err(ZipError::new(
            ZipErrorCode::CompressionRatioExceeded,
            "compression ratio exceeded",
        ));
    }
    Ok(())
}

fn decode_central_fixed(data: &[u8], offset: usize, cd_end: usize) -> ZipResult<CentralFixed> {
    let fixed_end = offset.checked_add(CDFH_FIXED_SIZE).ok_or_else(|| {
        ZipError::new(
            ZipErrorCode::InvalidCentralDirectory,
            "invalid central directory",
        )
    })?;
    if fixed_end > cd_end {
        return Err(ZipError::new(
            ZipErrorCode::InvalidCentralDirectory,
            "invalid central directory",
        ));
    }
    if read_u32_le(data, offset)? != CDFH_SIGNATURE {
        return Err(ZipError::new(
            ZipErrorCode::InvalidCentralDirectory,
            "invalid central directory",
        ));
    }
    let flags = read_u16_le(data, offset.saturating_add(8))?;
    if (flags & (FLAG_ENCRYPTED | FLAG_STRONG_ENCRYPTED)) != 0 {
        return Err(ZipError::new(
            ZipErrorCode::EncryptedEntry,
            "encrypted entry unsupported",
        ));
    }
    let method_id = read_u16_le(data, offset.saturating_add(10))?;
    let method = CompressionMethod::from_method_id(method_id).ok_or_else(|| {
        ZipError::new(
            ZipErrorCode::UnsupportedCompression,
            "unsupported compression method",
        )
    })?;

    let creator_os = data
        .get(offset.saturating_add(5))
        .copied()
        .ok_or_else(|| ZipError::new(ZipErrorCode::TruncatedArchive, "truncated archive"))?;
    Ok(CentralFixed {
        comment_len: usize::from(read_u16_le(data, offset.saturating_add(32))?),
        comp_32: read_u32_le(data, offset.saturating_add(20))?,
        crc: read_u32_le(data, offset.saturating_add(16))?,
        creator_os,
        disk_start_16: read_u16_le(data, offset.saturating_add(34))?,
        dos_date: read_u16_le(data, offset.saturating_add(14))?,
        dos_time: read_u16_le(data, offset.saturating_add(12))?,
        extra_len: usize::from(read_u16_le(data, offset.saturating_add(30))?),
        flags,
        lfh_offset_32: read_u32_le(data, offset.saturating_add(42))?,
        method,
        name_len: usize::from(read_u16_le(data, offset.saturating_add(28))?),
        uncomp_32: read_u32_le(data, offset.saturating_add(24))?,
    })
}

fn locate_and_parse_eocd(data: &[u8]) -> ZipResult<EocdInfo> {
    if data.len() < EOCD_FIXED_SIZE {
        return Err(ZipError::new(
            ZipErrorCode::TruncatedArchive,
            "truncated archive",
        ));
    }

    let min_pos = data
        .len()
        .saturating_sub(EOCD_FIXED_SIZE.saturating_add(MAX_EOCD_COMMENT_LEN));
    let max_pos = data.len().saturating_sub(EOCD_FIXED_SIZE);

    let mut eocd_pos: Option<usize> = None;
    let mut candidate = max_pos;
    loop {
        if read_u32_le(data, candidate)? == EOCD_SIGNATURE {
            let comment_len = usize::from(read_u16_le(data, candidate.saturating_add(20))?);
            let expected_end = candidate
                .saturating_add(EOCD_FIXED_SIZE)
                .saturating_add(comment_len);
            if expected_end == data.len() {
                eocd_pos = Some(candidate);
                break;
            }
        }
        if candidate == min_pos {
            break;
        }
        candidate = candidate.saturating_sub(1);
    }

    let pos = eocd_pos.ok_or_else(|| ZipError::new(ZipErrorCode::InvalidEocd, "invalid EOCD"))?;

    if pos >= ZIP64_LOCATOR_SIZE
        && read_u32_le(data, pos.saturating_sub(ZIP64_LOCATOR_SIZE))? == ZIP64_LOCATOR_SIGNATURE
    {
        return parse_zip64_eocd(data, pos.saturating_sub(ZIP64_LOCATOR_SIZE));
    }

    let disk_number = read_u16_le(data, pos.saturating_add(4))?;
    let cd_start_disk = read_u16_le(data, pos.saturating_add(6))?;
    let entries_disk = read_u16_le(data, pos.saturating_add(8))?;
    let entries_total = read_u16_le(data, pos.saturating_add(10))?;
    let cd_size = read_u32_le(data, pos.saturating_add(12))?;
    let cd_offset = read_u32_le(data, pos.saturating_add(16))?;

    if entries_total == ZIP64_U16_SENTINEL
        || entries_disk == ZIP64_U16_SENTINEL
        || cd_size == ZIP64_U32_SENTINEL
        || cd_offset == ZIP64_U32_SENTINEL
    {
        return Err(ZipError::new(
            ZipErrorCode::InvalidZip64,
            "invalid ZIP64 record",
        ));
    }
    if disk_number != 0 || cd_start_disk != 0 {
        return Err(ZipError::new(
            ZipErrorCode::UnsupportedFeature,
            "multi-disk archive unsupported",
        ));
    }
    if entries_disk != entries_total {
        return Err(ZipError::new(ZipErrorCode::InvalidEocd, "invalid EOCD"));
    }

    Ok(EocdInfo {
        cd_offset: u64::from(cd_offset),
        cd_size: u64::from(cd_size),
        entries_total: u64::from(entries_total),
        is_zip64: false,
        records_end: pos,
    })
}

fn parse_central_entry(
    data: &[u8],
    offset: usize,
    cd_offset: usize,
    cd_end: usize,
    limits: ZipLimits,
) -> ZipResult<(ZipEntryMeta, (usize, usize), usize)> {
    let fixed = decode_central_fixed(data, offset, cd_end)?;
    let fixed_end = offset.saturating_add(CDFH_FIXED_SIZE);
    let name_end = fixed_end.checked_add(fixed.name_len).ok_or_else(|| {
        ZipError::new(
            ZipErrorCode::InvalidCentralDirectory,
            "invalid central directory",
        )
    })?;
    let extra_end = name_end.checked_add(fixed.extra_len).ok_or_else(|| {
        ZipError::new(
            ZipErrorCode::InvalidCentralDirectory,
            "invalid central directory",
        )
    })?;
    let next_cursor = extra_end.checked_add(fixed.comment_len).ok_or_else(|| {
        ZipError::new(
            ZipErrorCode::InvalidCentralDirectory,
            "invalid central directory",
        )
    })?;
    if next_cursor > cd_end {
        return Err(ZipError::new(
            ZipErrorCode::InvalidCentralDirectory,
            "invalid central directory",
        ));
    }

    let name_bytes = data.get(fixed_end..name_end).ok_or_else(|| {
        ZipError::new(
            ZipErrorCode::InvalidCentralDirectory,
            "invalid central directory",
        )
    })?;
    let extra_bytes = data.get(name_end..extra_end).ok_or_else(|| {
        ZipError::new(
            ZipErrorCode::InvalidCentralDirectory,
            "invalid central directory",
        )
    })?;
    let resolved = resolve_zip64_extra(
        extra_bytes,
        fixed.uncomp_32,
        fixed.comp_32,
        Some(fixed.lfh_offset_32),
        Some(fixed.disk_start_16),
    )?;
    if resolved.disk_start != 0 {
        return Err(ZipError::new(
            ZipErrorCode::UnsupportedFeature,
            "multi-disk archive unsupported",
        ));
    }

    validate_entry_sizes(
        fixed.method,
        resolved.compressed_size,
        resolved.uncompressed_size,
        limits,
    )?;

    let expected = LocalHeaderExpected {
        compressed_size: resolved.compressed_size,
        crc: fixed.crc,
        method: fixed.method,
        name: name_bytes,
        offset: resolved.local_header_offset,
        uncompressed_size: resolved.uncompressed_size,
    };
    let (data_start, data_end, span_start, lfh_extra) =
        validate_local_header(data, cd_offset, &expected)?;
    let name = decode_entry_name(
        name_bytes,
        extra_bytes,
        lfh_extra,
        fixed.flags,
        Some(fixed.creator_os),
    )?;
    validate_archive_path(&name, limits.max_path_bytes)?;

    let meta = ZipEntryMeta {
        compressed_size: resolved.compressed_size,
        crc32: fixed.crc,
        data_end,
        data_start,
        is_utf8: (fixed.flags & FLAG_UTF8) != 0,
        local_header_offset: resolved.local_header_offset,
        method: fixed.method,
        modified: DosDateTime::from_dos_parts(fixed.dos_date, fixed.dos_time),
        name,
        uncompressed_size: resolved.uncompressed_size,
    };

    Ok((meta, (span_start, data_end), next_cursor))
}

fn parse_zip64_eocd(data: &[u8], locator_pos: usize) -> ZipResult<EocdInfo> {
    let zip64_disk = read_u32_le(data, locator_pos.saturating_add(4))?;
    let zip64_eocd_offset_u64 = read_u64_le(data, locator_pos.saturating_add(8))?;
    let total_disks = read_u32_le(data, locator_pos.saturating_add(16))?;
    if zip64_disk != 0 || total_disks > 1 {
        return Err(ZipError::new(
            ZipErrorCode::UnsupportedFeature,
            "multi-disk archive unsupported",
        ));
    }
    let zip64_pos = usize::try_from(zip64_eocd_offset_u64)
        .map_err(|_overflow| ZipError::new(ZipErrorCode::InvalidZip64, "invalid ZIP64 record"))?;
    let zip64_min_end = zip64_pos
        .checked_add(ZIP64_EOCD_SIZE)
        .ok_or_else(|| ZipError::new(ZipErrorCode::InvalidZip64, "invalid ZIP64 record"))?;
    if zip64_min_end > locator_pos {
        return Err(ZipError::new(
            ZipErrorCode::InvalidZip64,
            "invalid ZIP64 record",
        ));
    }
    if read_u32_le(data, zip64_pos)? != ZIP64_EOCD_SIGNATURE {
        return Err(ZipError::new(
            ZipErrorCode::InvalidZip64,
            "invalid ZIP64 record",
        ));
    }
    let record_size = read_u64_le(data, zip64_pos.saturating_add(4))?;
    if record_size < ZIP64_EOCD_BODY_SIZE {
        return Err(ZipError::new(
            ZipErrorCode::InvalidZip64,
            "invalid ZIP64 record",
        ));
    }
    let record_end_u64 = u64::try_from(zip64_pos)
        .ok()
        .and_then(|start| start.checked_add(12))
        .and_then(|after_hdr| after_hdr.checked_add(record_size))
        .ok_or_else(|| ZipError::new(ZipErrorCode::InvalidZip64, "invalid ZIP64 record"))?;
    if record_end_u64 > u64::try_from(locator_pos).unwrap_or(u64::MAX) {
        return Err(ZipError::new(
            ZipErrorCode::InvalidZip64,
            "invalid ZIP64 record",
        ));
    }
    let disk64 = read_u32_le(data, zip64_pos.saturating_add(16))?;
    let cd_disk64 = read_u32_le(data, zip64_pos.saturating_add(20))?;
    let entries_disk64 = read_u64_le(data, zip64_pos.saturating_add(24))?;
    let entries_total64 = read_u64_le(data, zip64_pos.saturating_add(32))?;
    let cd_size64 = read_u64_le(data, zip64_pos.saturating_add(40))?;
    let cd_offset64 = read_u64_le(data, zip64_pos.saturating_add(48))?;
    if disk64 != 0 || cd_disk64 != 0 {
        return Err(ZipError::new(
            ZipErrorCode::UnsupportedFeature,
            "multi-disk archive unsupported",
        ));
    }
    if entries_disk64 != entries_total64 {
        return Err(ZipError::new(
            ZipErrorCode::InvalidZip64,
            "invalid ZIP64 record",
        ));
    }
    Ok(EocdInfo {
        cd_offset: cd_offset64,
        cd_size: cd_size64,
        entries_total: entries_total64,
        is_zip64: true,
        records_end: zip64_pos,
    })
}

fn ratio_capped_output(
    base_cap: usize,
    compressed: u64,
    max_ratio: Option<u64>,
    threshold_bytes: u64,
) -> usize {
    let Some(limit_ratio) = max_ratio else {
        return base_cap;
    };
    let ratio_budget = compressed.saturating_mul(limit_ratio).max(threshold_bytes);
    let ratio_usize = usize::try_from(ratio_budget).unwrap_or(usize::MAX);
    base_cap.min(ratio_usize)
}

fn read_array<const N: usize>(data: &[u8], offset: usize) -> ZipResult<[u8; N]> {
    let end = offset
        .checked_add(N)
        .ok_or_else(|| ZipError::new(ZipErrorCode::TruncatedArchive, "truncated archive"))?;
    let slice = data
        .get(offset..end)
        .ok_or_else(|| ZipError::new(ZipErrorCode::TruncatedArchive, "truncated archive"))?;
    <[u8; N]>::try_from(slice)
        .map_err(|_len| ZipError::new(ZipErrorCode::TruncatedArchive, "truncated archive"))
}

fn read_u16_le(data: &[u8], offset: usize) -> ZipResult<u16> {
    Ok(u16::from_le_bytes(read_array::<2>(data, offset)?))
}

fn read_u32_le(data: &[u8], offset: usize) -> ZipResult<u32> {
    Ok(u32::from_le_bytes(read_array::<4>(data, offset)?))
}

fn read_u64_le(data: &[u8], offset: usize) -> ZipResult<u64> {
    Ok(u64::from_le_bytes(read_array::<8>(data, offset)?))
}

#[expect(
    clippy::missing_errors_doc,
    clippy::missing_inline_in_public_items,
    reason = "internal crate error contract is ZipResult"
)]
pub fn inflate_raw(data: &[u8], max_output: usize) -> ZipResult<Vec<u8>> {
    signature_kit_flate::inflate_raw(data, max_output).map_err(|error| match error.kind() {
        FlateErrorKind::LimitExceeded => {
            ZipError::new(ZipErrorCode::LimitExceeded, "inflated output exceeds limit")
        }
        FlateErrorKind::InvalidData | _ => {
            ZipError::new(ZipErrorCode::CorruptDeflate, error.message())
        }
    })
}

fn decode_cp850(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len());
    for &byte in bytes {
        if byte < 0x80 {
            out.push(char::from(byte));
        } else if let Some(&ch) = CP850_HIGH.get(usize::from(byte.saturating_sub(0x80))) {
            out.push(ch);
        }
    }
    out
}

fn find_unicode_path_extra(extra: &[u8], raw_name: &[u8]) -> Option<String> {
    let mut pos = 0_usize;
    while pos
        .checked_add(4)
        .is_some_and(|hdr_end| hdr_end <= extra.len())
    {
        let header_id = read_u16_le(extra, pos).ok()?;
        let field_size = usize::from(read_u16_le(extra, pos.saturating_add(2)).ok()?);
        let field_start = pos.saturating_add(4);
        let field_end = field_start.checked_add(field_size)?;
        if field_end > extra.len() {
            return None;
        }
        if header_id == INFO_ZIP_UNICODE_PATH_EXTRA_ID
            && field_size >= 5
            && extra.get(field_start).copied() == Some(1)
        {
            let name_crc = read_u32_le(extra, field_start.saturating_add(1)).ok()?;
            if name_crc == crc32(raw_name)
                && let Some(unicode_bytes) = extra.get(field_start.saturating_add(5)..field_end)
                && let Ok(decoded) = str::from_utf8(unicode_bytes)
            {
                return Some(decoded.to_owned());
            }
        }
        pos = field_end;
    }
    None
}

fn decode_entry_name(
    raw_name: &[u8],
    cd_extra: &[u8],
    lfh_extra: &[u8],
    flags: u16,
    creator_os: Option<u8>,
) -> ZipResult<String> {
    if (flags & FLAG_UTF8) != 0 {
        return str::from_utf8(raw_name)
            .map(str::to_owned)
            .map_err(|_utf8| ZipError::new(ZipErrorCode::InvalidPath, "invalid archive path"));
    }
    if let Some(unicode_name) = find_unicode_path_extra(cd_extra, raw_name)
        .or_else(|| find_unicode_path_extra(lfh_extra, raw_name))
    {
        return Ok(unicode_name);
    }
    if matches!(creator_os, Some(3 | 7 | 19))
        && let Ok(utf8_name) = str::from_utf8(raw_name)
    {
        return Ok(utf8_name.to_owned());
    }
    Ok(decode_cp850(raw_name))
}

#[expect(
    clippy::missing_errors_doc,
    clippy::missing_inline_in_public_items,
    reason = "internal crate error contract is ZipResult"
)]
pub fn read_zip(data: &[u8]) -> ZipResult<ZipArchive<'_>> {
    ZipArchive::open(data, ZipLimits::default())
}

#[expect(
    clippy::missing_errors_doc,
    clippy::missing_inline_in_public_items,
    reason = "internal crate error contract is ZipResult"
)]
pub fn read_zip_recovering(data: &[u8]) -> ZipResult<ZipArchive<'_>> {
    ZipArchive::open_recovering(data, ZipLimits::default())
}

#[expect(
    clippy::missing_errors_doc,
    clippy::missing_inline_in_public_items,
    reason = "internal crate error contract is ZipResult"
)]
pub fn read_zip_recovering_with_limits(
    data: &[u8],
    limits: ZipLimits,
) -> ZipResult<ZipArchive<'_>> {
    ZipArchive::open_recovering(data, limits)
}

#[expect(
    clippy::missing_errors_doc,
    clippy::missing_inline_in_public_items,
    reason = "internal crate error contract is ZipResult"
)]
pub fn read_zip_with_limits(data: &[u8], limits: ZipLimits) -> ZipResult<ZipArchive<'_>> {
    ZipArchive::open(data, limits)
}

fn resolve_zip64_extra(
    extra: &[u8],
    uncompressed_32: u32,
    compressed_32: u32,
    offset_32: Option<u32>,
    disk_16: Option<u16>,
) -> ZipResult<Zip64ExtraValues> {
    let need_uncomp = uncompressed_32 == ZIP64_U32_SENTINEL;
    let need_comp = compressed_32 == ZIP64_U32_SENTINEL;
    let need_offset = offset_32 == Some(ZIP64_U32_SENTINEL);
    let need_disk = disk_16 == Some(ZIP64_U16_SENTINEL);

    if !need_uncomp && !need_comp && !need_offset && !need_disk {
        return Ok(Zip64ExtraValues {
            compressed_size: u64::from(compressed_32),
            disk_start: u32::from(disk_16.unwrap_or(0)),
            local_header_offset: u64::from(offset_32.unwrap_or(0)),
            uncompressed_size: u64::from(uncompressed_32),
        });
    }

    let mut pos = 0_usize;
    while pos
        .checked_add(4)
        .is_some_and(|hdr_end| hdr_end <= extra.len())
    {
        let header_id = read_u16_le(extra, pos)?;
        let field_size = usize::from(read_u16_le(extra, pos.saturating_add(2))?);
        let field_start = pos.saturating_add(4);
        let field_end = field_start
            .checked_add(field_size)
            .ok_or_else(|| ZipError::new(ZipErrorCode::InvalidZip64, "invalid ZIP64 record"))?;
        if field_end > extra.len() {
            return Err(ZipError::new(
                ZipErrorCode::InvalidZip64,
                "invalid ZIP64 record",
            ));
        }
        if header_id == ZIP64_EXTRA_ID {
            let block = extra
                .get(field_start..field_end)
                .ok_or_else(|| ZipError::new(ZipErrorCode::InvalidZip64, "invalid ZIP64 record"))?;
            let invalid_zip64 =
                |_err| ZipError::new(ZipErrorCode::InvalidZip64, "invalid ZIP64 record");
            let mut cursor = 0_usize;
            let uncompressed_size = if need_uncomp {
                let value = read_u64_le(block, cursor).map_err(invalid_zip64)?;
                cursor = cursor.saturating_add(8);
                value
            } else {
                u64::from(uncompressed_32)
            };
            let compressed_size = if need_comp {
                let value = read_u64_le(block, cursor).map_err(invalid_zip64)?;
                cursor = cursor.saturating_add(8);
                value
            } else {
                u64::from(compressed_32)
            };
            let local_header_offset = if need_offset {
                let value = read_u64_le(block, cursor).map_err(invalid_zip64)?;
                cursor = cursor.saturating_add(8);
                value
            } else {
                u64::from(offset_32.unwrap_or(0))
            };
            let disk_start = if need_disk {
                read_u32_le(block, cursor).map_err(invalid_zip64)?
            } else {
                u32::from(disk_16.unwrap_or(0))
            };
            return Ok(Zip64ExtraValues {
                compressed_size,
                disk_start,
                local_header_offset,
                uncompressed_size,
            });
        }
        pos = field_end;
    }

    Err(ZipError::new(
        ZipErrorCode::InvalidZip64,
        "invalid ZIP64 record",
    ))
}

fn sift_down_spans(spans: &mut [(usize, usize)], mut root: usize, end: usize) {
    loop {
        let left = root.saturating_mul(2).saturating_add(1);
        if left >= end {
            break;
        }
        let right = left.saturating_add(1);
        let mut largest = root;
        if spans.get(left) > spans.get(largest) {
            largest = left;
        }
        if right < end && spans.get(right) > spans.get(largest) {
            largest = right;
        }
        if largest == root {
            break;
        }
        spans.swap(root, largest);
        root = largest;
    }
}

fn sort_spans(spans: &mut [(usize, usize)]) {
    let len = spans.len();
    if len < 2 {
        return;
    }
    let mut start = len >> 1_i32;
    while start > 0 {
        start = start.saturating_sub(1);
        sift_down_spans(spans, start, len);
    }
    let mut end = len;
    while end > 1 {
        end = end.saturating_sub(1);
        spans.swap(0, end);
        sift_down_spans(spans, 0, end);
    }
}

const fn validate_entry_sizes(
    method: CompressionMethod,
    compressed_size: u64,
    uncompressed_size: u64,
    limits: ZipLimits,
) -> ZipResult<()> {
    if uncompressed_size > limits.max_entry_uncompressed_bytes {
        return Err(ZipError::new(
            ZipErrorCode::LimitExceeded,
            "archive limit exceeded",
        ));
    }
    if matches!(method, CompressionMethod::Store) && compressed_size != uncompressed_size {
        return Err(ZipError::new(
            ZipErrorCode::SizeMismatch,
            "entry size mismatch",
        ));
    }
    if matches!(method, CompressionMethod::Deflate) {
        if compressed_size == 0 && uncompressed_size > 0 {
            return Err(ZipError::new(
                ZipErrorCode::CorruptDeflate,
                "corrupt deflate stream",
            ));
        }
        return check_compression_ratio(
            uncompressed_size,
            compressed_size,
            limits.max_compression_ratio,
            limits.compression_ratio_threshold_bytes,
        );
    }
    Ok(())
}

fn validate_local_header<'data>(
    data: &'data [u8],
    cd_offset: usize,
    expected: &LocalHeaderExpected<'_>,
) -> ZipResult<(usize, usize, usize, &'data [u8])> {
    let lfh_start = usize::try_from(expected.offset).map_err(|_overflow| {
        ZipError::new(
            ZipErrorCode::InvalidLocalHeader,
            "invalid local file header",
        )
    })?;
    let lfh_fixed_end = lfh_start.checked_add(LFH_FIXED_SIZE).ok_or_else(|| {
        ZipError::new(
            ZipErrorCode::InvalidLocalHeader,
            "invalid local file header",
        )
    })?;
    if lfh_fixed_end > cd_offset {
        return Err(ZipError::new(
            ZipErrorCode::InvalidLocalHeader,
            "invalid local file header",
        ));
    }
    if read_u32_le(data, lfh_start)? != LFH_SIGNATURE {
        return Err(ZipError::new(
            ZipErrorCode::InvalidLocalHeader,
            "invalid local file header",
        ));
    }

    let lfh_flags = read_u16_le(data, lfh_start.saturating_add(6))?;
    if (lfh_flags & (FLAG_ENCRYPTED | FLAG_STRONG_ENCRYPTED)) != 0 {
        return Err(ZipError::new(
            ZipErrorCode::EncryptedEntry,
            "encrypted entry unsupported",
        ));
    }
    let lfh_method_id = read_u16_le(data, lfh_start.saturating_add(8))?;
    if CompressionMethod::from_method_id(lfh_method_id) != Some(expected.method) {
        return Err(ZipError::new(
            ZipErrorCode::InvalidLocalHeader,
            "invalid local file header",
        ));
    }

    let lfh_name_len = usize::from(read_u16_le(data, lfh_start.saturating_add(26))?);
    let lfh_extra_len = usize::from(read_u16_le(data, lfh_start.saturating_add(28))?);
    let lfh_name_end = lfh_fixed_end.checked_add(lfh_name_len).ok_or_else(|| {
        ZipError::new(
            ZipErrorCode::InvalidLocalHeader,
            "invalid local file header",
        )
    })?;
    let data_start = lfh_name_end.checked_add(lfh_extra_len).ok_or_else(|| {
        ZipError::new(
            ZipErrorCode::InvalidLocalHeader,
            "invalid local file header",
        )
    })?;
    if data_start > cd_offset {
        return Err(ZipError::new(
            ZipErrorCode::InvalidLocalHeader,
            "invalid local file header",
        ));
    }

    let lfh_name = data.get(lfh_fixed_end..lfh_name_end).ok_or_else(|| {
        ZipError::new(
            ZipErrorCode::InvalidLocalHeader,
            "invalid local file header",
        )
    })?;
    if lfh_name != expected.name {
        return Err(ZipError::new(
            ZipErrorCode::InvalidLocalHeader,
            "invalid local file header",
        ));
    }

    let lfh_extra = data.get(lfh_name_end..data_start).ok_or_else(|| {
        ZipError::new(
            ZipErrorCode::InvalidLocalHeader,
            "invalid local file header",
        )
    })?;
    verify_lfh_sizes(data, lfh_start, lfh_flags, lfh_extra, expected)?;

    let comp_usize = usize::try_from(expected.compressed_size).map_err(|_overflow| {
        ZipError::new(ZipErrorCode::LimitExceeded, "archive limit exceeded")
    })?;
    let data_end = data_start.checked_add(comp_usize).ok_or_else(|| {
        ZipError::new(
            ZipErrorCode::InvalidLocalHeader,
            "invalid local file header",
        )
    })?;
    if data_end > cd_offset {
        return Err(ZipError::new(
            ZipErrorCode::TruncatedArchive,
            "truncated archive",
        ));
    }

    Ok((data_start, data_end, lfh_start, lfh_extra))
}

fn verify_lfh_sizes(
    data: &[u8],
    lfh_start: usize,
    lfh_flags: u16,
    lfh_extra: &[u8],
    expected: &LocalHeaderExpected<'_>,
) -> ZipResult<()> {
    let lfh_crc = read_u32_le(data, lfh_start.saturating_add(14))?;
    let lfh_comp_32 = read_u32_le(data, lfh_start.saturating_add(18))?;
    let lfh_uncomp_32 = read_u32_le(data, lfh_start.saturating_add(22))?;

    if (lfh_flags & FLAG_DATA_DESCRIPTOR) != 0 {
        if lfh_crc != 0 && lfh_crc != expected.crc {
            return Err(ZipError::new(
                ZipErrorCode::InvalidLocalHeader,
                "invalid local file header",
            ));
        }
        if lfh_comp_32 != 0
            && lfh_comp_32 != ZIP64_U32_SENTINEL
            && u64::from(lfh_comp_32) != expected.compressed_size
        {
            return Err(ZipError::new(
                ZipErrorCode::SizeMismatch,
                "entry size mismatch",
            ));
        }
        if lfh_uncomp_32 != 0
            && lfh_uncomp_32 != ZIP64_U32_SENTINEL
            && u64::from(lfh_uncomp_32) != expected.uncompressed_size
        {
            return Err(ZipError::new(
                ZipErrorCode::SizeMismatch,
                "entry size mismatch",
            ));
        }
        return Ok(());
    }

    let lfh_sizes = resolve_zip64_extra(lfh_extra, lfh_uncomp_32, lfh_comp_32, None, None)?;
    if lfh_crc != expected.crc {
        return Err(ZipError::new(
            ZipErrorCode::InvalidLocalHeader,
            "invalid local file header",
        ));
    }
    if lfh_sizes.compressed_size != expected.compressed_size
        || lfh_sizes.uncompressed_size != expected.uncompressed_size
    {
        return Err(ZipError::new(
            ZipErrorCode::SizeMismatch,
            "entry size mismatch",
        ));
    }
    Ok(())
}

fn verify_non_overlapping_spans(spans: &mut [(usize, usize)]) -> ZipResult<()> {
    sort_spans(spans);
    let mut index = 1_usize;
    while index < spans.len() {
        let Some(&(prev_start, prev_end)) = spans.get(index.saturating_sub(1)) else {
            break;
        };
        let Some(&(curr_start, _)) = spans.get(index) else {
            break;
        };
        if curr_start < prev_end || curr_start == prev_start {
            return Err(ZipError::new(
                ZipErrorCode::OverlappingEntries,
                "overlapping archive entries",
            ));
        }
        index = index.saturating_add(1);
    }
    Ok(())
}

fn find_data_descriptor(data: &[u8], data_start: usize) -> Option<RecoveredBounds> {
    let mut pos = data_start;
    while pos
        .checked_add(DATA_DESCRIPTOR_SIZE)
        .is_some_and(|end| end <= data.len())
    {
        if read_u32_le(data, pos).ok() == Some(DATA_DESCRIPTOR_SIGNATURE) {
            let crc = read_u32_le(data, pos.saturating_add(4)).ok()?;
            let comp_32 = read_u32_le(data, pos.saturating_add(8)).ok()?;
            let uncomp_32 = read_u32_le(data, pos.saturating_add(12)).ok()?;
            if u64::try_from(pos.saturating_sub(data_start)).ok() == Some(u64::from(comp_32)) {
                return Some(RecoveredBounds {
                    compressed_size: u64::from(comp_32),
                    crc,
                    data_end: pos,
                    is_zip64: false,
                    next_cursor: pos.saturating_add(DATA_DESCRIPTOR_SIZE),
                    uncompressed_size: u64::from(uncomp_32),
                });
            }
        }
        pos = pos.saturating_add(1);
    }
    None
}

fn resolve_recovered_bounds(
    data: &[u8],
    cursor: usize,
    flags: u16,
    extra_bytes: &[u8],
    data_start: usize,
) -> Option<RecoveredBounds> {
    if (flags & FLAG_DATA_DESCRIPTOR) != 0 {
        return find_data_descriptor(data, data_start);
    }
    let crc = read_u32_le(data, cursor.saturating_add(14)).ok()?;
    let comp_32 = read_u32_le(data, cursor.saturating_add(18)).ok()?;
    let uncomp_32 = read_u32_le(data, cursor.saturating_add(22)).ok()?;
    let sizes = resolve_zip64_extra(extra_bytes, uncomp_32, comp_32, None, None).ok()?;
    let comp_usize = usize::try_from(sizes.compressed_size).ok()?;
    let data_end = data_start.checked_add(comp_usize)?;
    if data_end > data.len() {
        return None;
    }
    Some(RecoveredBounds {
        compressed_size: sizes.compressed_size,
        crc,
        data_end,
        is_zip64: comp_32 == ZIP64_U32_SENTINEL || uncomp_32 == ZIP64_U32_SENTINEL,
        next_cursor: data_end,
        uncompressed_size: sizes.uncompressed_size,
    })
}

fn verify_recovered_entry(data: &[u8], meta: &ZipEntryMeta, limits: ZipLimits) -> ZipResult<bool> {
    let Some(payload) = data.get(meta.data_start..meta.data_end) else {
        return Ok(false);
    };
    let decoded = match meta.method {
        CompressionMethod::Store => {
            if u64::try_from(payload.len()).ok() != Some(meta.uncompressed_size) {
                return Ok(false);
            }
            return Ok(crc32(payload) == meta.crc32);
        }
        CompressionMethod::Deflate => {
            let max_output = usize::try_from(
                meta.uncompressed_size
                    .min(limits.max_entry_uncompressed_bytes),
            )
            .map_err(|_overflow| {
                ZipError::new(ZipErrorCode::LimitExceeded, "archive limit exceeded")
            })?;
            let effective_cap = ratio_capped_output(
                max_output,
                meta.compressed_size,
                limits.max_compression_ratio,
                limits.compression_ratio_threshold_bytes,
            );
            let inflated = match inflate_raw(payload, effective_cap) {
                Ok(bytes) => bytes,
                Err(error) if error.code() == ZipErrorCode::LimitExceeded => return Err(error),
                Err(_) => return Ok(false),
            };
            let inflated_u64 = u64::try_from(inflated.len()).map_err(|_overflow| {
                ZipError::new(ZipErrorCode::LimitExceeded, "archive limit exceeded")
            })?;
            check_compression_ratio(
                inflated_u64,
                meta.compressed_size,
                limits.max_compression_ratio,
                limits.compression_ratio_threshold_bytes,
            )?;
            if inflated_u64 != meta.uncompressed_size {
                return Ok(false);
            }
            inflated
        }
    };
    Ok(crc32(&decoded) == meta.crc32)
}

fn scan_local_header(data: &[u8], cursor: usize, limits: ZipLimits) -> ZipResult<LocalScanStep> {
    let Some(lfh_fixed_end) = cursor.checked_add(LFH_FIXED_SIZE) else {
        return Ok(LocalScanStep::Stop);
    };
    if lfh_fixed_end > data.len() || read_u32_le(data, cursor)? != LFH_SIGNATURE {
        return Ok(LocalScanStep::Stop);
    }

    let flags = read_u16_le(data, cursor.saturating_add(6))?;
    let method_id = read_u16_le(data, cursor.saturating_add(8))?;
    let dos_time = read_u16_le(data, cursor.saturating_add(10))?;
    let dos_date = read_u16_le(data, cursor.saturating_add(12))?;
    let name_len = usize::from(read_u16_le(data, cursor.saturating_add(26))?);
    let extra_len = usize::from(read_u16_le(data, cursor.saturating_add(28))?);

    let Some(name_end) = lfh_fixed_end.checked_add(name_len) else {
        return Ok(LocalScanStep::Stop);
    };
    let Some(data_start) = name_end.checked_add(extra_len) else {
        return Ok(LocalScanStep::Stop);
    };
    if data_start > data.len() {
        return Ok(LocalScanStep::Stop);
    }

    let Some(name_bytes) = data.get(lfh_fixed_end..name_end) else {
        return Ok(LocalScanStep::Stop);
    };
    let Some(extra_bytes) = data.get(name_end..data_start) else {
        return Ok(LocalScanStep::Stop);
    };
    let Some(bounds) = resolve_recovered_bounds(data, cursor, flags, extra_bytes, data_start)
    else {
        return Ok(LocalScanStep::Stop);
    };

    if (flags & (FLAG_ENCRYPTED | FLAG_STRONG_ENCRYPTED)) != 0 {
        return Ok(LocalScanStep::Skip(bounds.next_cursor));
    }
    let Some(method) = CompressionMethod::from_method_id(method_id) else {
        return Ok(LocalScanStep::Skip(bounds.next_cursor));
    };

    let name = decode_entry_name(name_bytes, &[], extra_bytes, flags, None)?;
    validate_archive_path(&name, limits.max_path_bytes)?;
    validate_entry_sizes(
        method,
        bounds.compressed_size,
        bounds.uncompressed_size,
        limits,
    )?;

    let local_header_offset = u64::try_from(cursor).map_err(|_overflow| {
        ZipError::new(ZipErrorCode::LimitExceeded, "archive limit exceeded")
    })?;
    let meta = ZipEntryMeta {
        compressed_size: bounds.compressed_size,
        crc32: bounds.crc,
        data_end: bounds.data_end,
        data_start,
        is_utf8: (flags & FLAG_UTF8) != 0,
        local_header_offset,
        method,
        modified: DosDateTime::from_dos_parts(dos_date, dos_time),
        name,
        uncompressed_size: bounds.uncompressed_size,
    };

    if !verify_recovered_entry(data, &meta, limits)? {
        return Ok(LocalScanStep::Stop);
    }

    Ok(LocalScanStep::Recovered {
        is_zip64: bounds.is_zip64,
        meta,
        next_cursor: bounds.next_cursor,
        span: (cursor, bounds.data_end),
    })
}

fn recover_from_local_headers(
    data: &[u8],
    limits: ZipLimits,
    original_error: ZipError,
) -> ZipResult<ZipArchive<'_>> {
    let mut entries = Vec::new();
    let mut seen_names: Vec<String> = Vec::new();
    let mut spans: Vec<(usize, usize)> = Vec::new();
    let mut total_uncompressed = 0_u64;
    let mut is_zip64 = false;
    let mut cursor = 0_usize;

    loop {
        match scan_local_header(data, cursor, limits)? {
            LocalScanStep::Stop => break,
            LocalScanStep::Skip(next_cursor) => {
                if next_cursor <= cursor {
                    break;
                }
                cursor = next_cursor;
            }
            LocalScanStep::Recovered {
                is_zip64: entry_zip64,
                meta,
                next_cursor,
                span,
            } => {
                if entries.len() >= limits.max_entries {
                    return Err(ZipError::new(
                        ZipErrorCode::LimitExceeded,
                        "archive limit exceeded",
                    ));
                }
                if limits.reject_duplicate_names {
                    let key = fold_entry_key(&meta.name);
                    if !insert_sorted_unique(&mut seen_names, key) {
                        return Err(ZipError::new(
                            ZipErrorCode::DuplicateEntry,
                            "duplicate archive entry",
                        ));
                    }
                }
                total_uncompressed = total_uncompressed
                    .checked_add(meta.uncompressed_size)
                    .ok_or_else(|| {
                        ZipError::new(ZipErrorCode::LimitExceeded, "archive limit exceeded")
                    })?;
                if total_uncompressed > limits.max_total_uncompressed_bytes {
                    return Err(ZipError::new(
                        ZipErrorCode::LimitExceeded,
                        "archive limit exceeded",
                    ));
                }
                is_zip64 = is_zip64 || entry_zip64;
                spans.push(span);
                entries.push(meta);
                if next_cursor <= cursor {
                    break;
                }
                cursor = next_cursor;
            }
        }
    }

    if entries.is_empty() {
        return Err(original_error);
    }

    verify_non_overlapping_spans(&mut spans)?;

    Ok(ZipArchive {
        data,
        entries,
        is_zip64,
        limits,
        recovered: true,
    })
}

#[cfg(kani)]
mod proofs {
    use super::*;

    #[kani::proof]
    #[kani::unwind(5)]
    fn local_spans_are_pairwise_disjoint() {
        let mut spans: [(usize, usize); 3] = kani::any();
        let [a, b, c] = spans;
        kani::assume(a.0 < a.1 && b.0 < b.1 && c.0 < c.1);
        let disjoint = |x: (usize, usize), y: (usize, usize)| x.1 <= y.0 || y.1 <= x.0;
        let accepted = verify_non_overlapping_spans(&mut spans).is_ok();
        assert_eq!(accepted, disjoint(a, b) && disjoint(b, c) && disjoint(a, c));
        kani::cover!(accepted && c.1 == b.0 && b.1 == a.0);
        kani::cover!(!accepted && a.0 < c.0 && a.1 > c.1);
    }

    #[kani::proof]
    #[kani::unwind(3)]
    fn local_data_stays_before_the_central_directory() {
        let mut data = [0_u8; 64];
        data[..4].copy_from_slice(&LFH_SIGNATURE.to_le_bytes());
        data[6..8].copy_from_slice(&FLAG_DATA_DESCRIPTOR.to_le_bytes());
        data[26] = 1;
        data[30] = b'x';
        let cd: usize = kani::any();
        kani::assume(cd <= data.len());
        let size: u64 = kani::any();
        let expected = LocalHeaderExpected {
            compressed_size: size,
            uncompressed_size: size,
            crc: 0,
            method: CompressionMethod::Store,
            name: b"x",
            offset: 0,
        };
        let result = validate_local_header(&data, cd, &expected);
        assert_eq!(result.is_ok(), 31 + u128::from(size) <= cd as u128);
        if let Ok((start, end, _, _)) = result {
            assert_eq!(start, 31);
            assert!(end <= cd);
            assert_eq!((end - start) as u64, size);
        }
        kani::cover!(result.is_ok() && size > 0);
        kani::cover!(result.is_err() && cd >= 31 && size == u64::MAX);
    }
}
