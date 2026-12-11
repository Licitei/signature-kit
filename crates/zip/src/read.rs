use crate::crc32::crc32;
use crate::error::{ZipError, ZipErrorCode, ZipResult};
use crate::flate::inflate_raw;
use crate::path::{fold_entry_key, validate_archive_path};
use crate::time::DosDateTime;
use crate::write::{
    CDFH_FIXED_SIZE, CDFH_SIGNATURE, CompressionMethod, EOCD_FIXED_SIZE, EOCD_SIGNATURE, FLAG_UTF8,
    LFH_FIXED_SIZE, LFH_SIGNATURE, ZIP64_EOCD_BODY_SIZE, ZIP64_EOCD_SIGNATURE, ZIP64_EOCD_SIZE,
    ZIP64_EXTRA_ID, ZIP64_LOCATOR_SIGNATURE, ZIP64_LOCATOR_SIZE,
};
use alloc::collections::BTreeSet;
use core::str;

const MAX_EOCD_COMMENT_LEN: usize = 0xFFFF;
const FLAG_ENCRYPTED: u16 = 0x0001;
const FLAG_DATA_DESCRIPTOR: u16 = 0x0008;
const FLAG_STRONG_ENCRYPTED: u16 = 0x0040;
const ZIP64_U16_SENTINEL: u16 = u16::MAX;
const ZIP64_U32_SENTINEL: u32 = u32::MAX;

struct CentralFixed {
    comment_len: usize,
    comp_32: u32,
    crc: u32,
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
            .ok_or_else(|| {
                ZipError::new(
                    ZipErrorCode::TruncatedArchive,
                    "entry payload extends past archive bounds",
                )
            })?;
        let allowed_u64 = entry
            .uncompressed_size
            .min(self.limits.max_entry_uncompressed_bytes)
            .min(remaining_budget);
        if entry.uncompressed_size > allowed_u64 {
            return Err(ZipError::new(
                ZipErrorCode::LimitExceeded,
                "entry uncompressed size exceeds configured limit",
            ));
        }
        let max_output = usize::try_from(allowed_u64).map_err(|_overflow| {
            ZipError::new(
                ZipErrorCode::LimitExceeded,
                "entry uncompressed size exceeds addressable memory",
            )
        })?;

        let decoded = match entry.method {
            CompressionMethod::Store => {
                if u64::try_from(payload.len()).ok() != Some(entry.uncompressed_size) {
                    return Err(ZipError::new(
                        ZipErrorCode::SizeMismatch,
                        "stored entry byte length does not match header size",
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
                    ZipError::new(ZipErrorCode::LimitExceeded, "inflated output overflows u64")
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
                        "inflated byte length does not match declared uncompressed size",
                    ));
                }
                inflated
            }
        };

        let computed_crc = crc32(&decoded);
        if computed_crc != entry.crc32 {
            return Err(ZipError::new(
                ZipErrorCode::CrcMismatch,
                "entry CRC-32 verification failed",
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
            ZipError::new(
                ZipErrorCode::LimitExceeded,
                "archive entry count exceeds addressable memory",
            )
        })?;
        if entry_count > limits.max_entries {
            return Err(ZipError::new(
                ZipErrorCode::LimitExceeded,
                "archive entry count exceeds max_entries",
            ));
        }

        let cd_offset = usize::try_from(eocd.cd_offset).map_err(|_overflow| {
            ZipError::new(
                ZipErrorCode::InvalidCentralDirectory,
                "central directory offset exceeds addressable memory",
            )
        })?;
        let cd_size = usize::try_from(eocd.cd_size).map_err(|_overflow| {
            ZipError::new(
                ZipErrorCode::InvalidCentralDirectory,
                "central directory size exceeds addressable memory",
            )
        })?;
        let cd_end = cd_offset.checked_add(cd_size).ok_or_else(|| {
            ZipError::new(
                ZipErrorCode::InvalidCentralDirectory,
                "central directory range overflow",
            )
        })?;
        if cd_end > eocd.records_end {
            return Err(ZipError::new(
                ZipErrorCode::InvalidCentralDirectory,
                "central directory extends past end-of-central-directory record",
            ));
        }
        let min_cd_bytes = entry_count.checked_mul(CDFH_FIXED_SIZE).ok_or_else(|| {
            ZipError::new(
                ZipErrorCode::InvalidCentralDirectory,
                "central directory minimum size overflow",
            )
        })?;
        if min_cd_bytes > cd_size {
            return Err(ZipError::new(
                ZipErrorCode::InvalidCentralDirectory,
                "central directory size too small for declared entry count",
            ));
        }

        let mut entries = Vec::with_capacity(entry_count);
        let mut seen_names: BTreeSet<String> = BTreeSet::new();
        let mut spans: Vec<(usize, usize)> = Vec::with_capacity(entry_count);
        let mut cursor = cd_offset;
        let mut total_uncompressed = 0_u64;

        for _ in 0..entry_count {
            let (entry, span, next_cursor) =
                parse_central_entry(data, cursor, cd_offset, cd_end, limits)?;
            cursor = next_cursor;

            if limits.reject_duplicate_names {
                let key = fold_entry_key(&entry.name);
                if !seen_names.insert(key) {
                    return Err(ZipError::new(
                        ZipErrorCode::DuplicateEntry,
                        "archive contains duplicate entry path",
                    ));
                }
            }

            total_uncompressed = total_uncompressed
                .checked_add(entry.uncompressed_size)
                .ok_or_else(|| {
                    ZipError::new(
                        ZipErrorCode::LimitExceeded,
                        "cumulative uncompressed size overflow",
                    )
                })?;
            if total_uncompressed > limits.max_total_uncompressed_bytes {
                return Err(ZipError::new(
                    ZipErrorCode::LimitExceeded,
                    "cumulative uncompressed size exceeds max_total_uncompressed_bytes",
                ));
            }

            spans.push(span);
            entries.push(entry);
        }

        if cursor != cd_end {
            return Err(ZipError::new(
                ZipErrorCode::InvalidCentralDirectory,
                "trailing bytes inside central directory",
            ));
        }

        verify_non_overlapping_spans(&mut spans)?;

        Ok(Self {
            data,
            entries,
            is_zip64: eocd.is_zip64,
            limits,
        })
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
                ZipError::new(
                    ZipErrorCode::LimitExceeded,
                    "extracted entry size overflows u64",
                )
            })?;
            remaining_budget = remaining_budget.checked_sub(actual_len).ok_or_else(|| {
                ZipError::new(
                    ZipErrorCode::LimitExceeded,
                    "cumulative extracted bytes exceed max_total_uncompressed_bytes",
                )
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
            "entry compression ratio exceeds configured limit",
        ));
    }
    Ok(())
}

fn decode_central_fixed(data: &[u8], offset: usize, cd_end: usize) -> ZipResult<CentralFixed> {
    let fixed_end = offset.checked_add(CDFH_FIXED_SIZE).ok_or_else(|| {
        ZipError::new(
            ZipErrorCode::InvalidCentralDirectory,
            "central directory entry offset overflow",
        )
    })?;
    if fixed_end > cd_end {
        return Err(ZipError::new(
            ZipErrorCode::InvalidCentralDirectory,
            "truncated central directory header",
        ));
    }
    if read_u32_le(data, offset)? != CDFH_SIGNATURE {
        return Err(ZipError::new(
            ZipErrorCode::InvalidCentralDirectory,
            "invalid central directory header signature",
        ));
    }
    let flags = read_u16_le(data, offset.saturating_add(8))?;
    if (flags & (FLAG_ENCRYPTED | FLAG_STRONG_ENCRYPTED)) != 0 {
        return Err(ZipError::new(
            ZipErrorCode::EncryptedEntry,
            "encrypted ZIP entries are not supported",
        ));
    }
    let method_id = read_u16_le(data, offset.saturating_add(10))?;
    let method = CompressionMethod::from_method_id(method_id).ok_or_else(|| {
        ZipError::new(
            ZipErrorCode::UnsupportedCompression,
            "unsupported ZIP compression method",
        )
    })?;

    Ok(CentralFixed {
        comment_len: usize::from(read_u16_le(data, offset.saturating_add(32))?),
        comp_32: read_u32_le(data, offset.saturating_add(20))?,
        crc: read_u32_le(data, offset.saturating_add(16))?,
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
            "archive is smaller than minimum EOCD record",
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

    let pos = eocd_pos.ok_or_else(|| {
        ZipError::new(
            ZipErrorCode::InvalidEocd,
            "end-of-central-directory record not found",
        )
    })?;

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
            "ZIP64 sentinel present without ZIP64 EOCD locator",
        ));
    }
    if disk_number != 0 || cd_start_disk != 0 {
        return Err(ZipError::new(
            ZipErrorCode::UnsupportedFeature,
            "multi-disk ZIP archives are not supported",
        ));
    }
    if entries_disk != entries_total {
        return Err(ZipError::new(
            ZipErrorCode::InvalidEocd,
            "EOCD disk entry count does not match total entry count",
        ));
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
            "central directory name length overflow",
        )
    })?;
    let extra_end = name_end.checked_add(fixed.extra_len).ok_or_else(|| {
        ZipError::new(
            ZipErrorCode::InvalidCentralDirectory,
            "central directory extra length overflow",
        )
    })?;
    let next_cursor = extra_end.checked_add(fixed.comment_len).ok_or_else(|| {
        ZipError::new(
            ZipErrorCode::InvalidCentralDirectory,
            "central directory comment length overflow",
        )
    })?;
    if next_cursor > cd_end {
        return Err(ZipError::new(
            ZipErrorCode::InvalidCentralDirectory,
            "central directory variable fields extend past central directory",
        ));
    }

    let name_bytes = data.get(fixed_end..name_end).ok_or_else(|| {
        ZipError::new(
            ZipErrorCode::InvalidCentralDirectory,
            "missing central directory entry name",
        )
    })?;
    let name_str = str::from_utf8(name_bytes).map_err(|_utf8| {
        ZipError::new(
            ZipErrorCode::InvalidPath,
            "archive entry name is not valid UTF-8",
        )
    })?;
    validate_archive_path(name_str, limits.max_path_bytes)?;

    let extra_bytes = data.get(name_end..extra_end).ok_or_else(|| {
        ZipError::new(
            ZipErrorCode::InvalidCentralDirectory,
            "missing central directory extra field",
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
            "multi-disk ZIP entries are not supported",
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
    let (data_start, data_end, span_start) = validate_local_header(data, cd_offset, &expected)?;

    let meta = ZipEntryMeta {
        compressed_size: resolved.compressed_size,
        crc32: fixed.crc,
        data_end,
        data_start,
        is_utf8: (fixed.flags & FLAG_UTF8) != 0,
        local_header_offset: resolved.local_header_offset,
        method: fixed.method,
        modified: DosDateTime::from_dos_parts(fixed.dos_date, fixed.dos_time),
        name: name_str.to_owned(),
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
            "multi-disk ZIP64 archives are not supported",
        ));
    }
    let zip64_pos = usize::try_from(zip64_eocd_offset_u64).map_err(|_overflow| {
        ZipError::new(
            ZipErrorCode::InvalidZip64,
            "ZIP64 EOCD offset exceeds addressable memory",
        )
    })?;
    let zip64_min_end = zip64_pos
        .checked_add(ZIP64_EOCD_SIZE)
        .ok_or_else(|| ZipError::new(ZipErrorCode::InvalidZip64, "ZIP64 EOCD range overflow"))?;
    if zip64_min_end > locator_pos {
        return Err(ZipError::new(
            ZipErrorCode::InvalidZip64,
            "ZIP64 EOCD overlaps locator or exceeds archive bounds",
        ));
    }
    if read_u32_le(data, zip64_pos)? != ZIP64_EOCD_SIGNATURE {
        return Err(ZipError::new(
            ZipErrorCode::InvalidZip64,
            "invalid ZIP64 EOCD signature",
        ));
    }
    let record_size = read_u64_le(data, zip64_pos.saturating_add(4))?;
    if record_size < ZIP64_EOCD_BODY_SIZE {
        return Err(ZipError::new(
            ZipErrorCode::InvalidZip64,
            "ZIP64 EOCD record size is too small",
        ));
    }
    let record_end_u64 = u64::try_from(zip64_pos)
        .ok()
        .and_then(|start| start.checked_add(12))
        .and_then(|after_hdr| after_hdr.checked_add(record_size))
        .ok_or_else(|| ZipError::new(ZipErrorCode::InvalidZip64, "ZIP64 EOCD size overflow"))?;
    if record_end_u64 > u64::try_from(locator_pos).unwrap_or(u64::MAX) {
        return Err(ZipError::new(
            ZipErrorCode::InvalidZip64,
            "ZIP64 EOCD record extends past locator",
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
            "multi-disk ZIP64 archives are not supported",
        ));
    }
    if entries_disk64 != entries_total64 {
        return Err(ZipError::new(
            ZipErrorCode::InvalidZip64,
            "ZIP64 disk entry count does not match total entry count",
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

fn read_u16_le(data: &[u8], offset: usize) -> ZipResult<u16> {
    let end = offset
        .checked_add(2)
        .ok_or_else(|| ZipError::new(ZipErrorCode::TruncatedArchive, "u16 read offset overflow"))?;
    let slice = data.get(offset..end).ok_or_else(|| {
        ZipError::new(ZipErrorCode::TruncatedArchive, "unexpected end of archive")
    })?;
    let bytes = <[u8; 2]>::try_from(slice).map_err(|_len| {
        ZipError::new(ZipErrorCode::TruncatedArchive, "unexpected end of archive")
    })?;
    Ok(u16::from_le_bytes(bytes))
}

fn read_u32_le(data: &[u8], offset: usize) -> ZipResult<u32> {
    let end = offset
        .checked_add(4)
        .ok_or_else(|| ZipError::new(ZipErrorCode::TruncatedArchive, "u32 read offset overflow"))?;
    let slice = data.get(offset..end).ok_or_else(|| {
        ZipError::new(ZipErrorCode::TruncatedArchive, "unexpected end of archive")
    })?;
    let bytes = <[u8; 4]>::try_from(slice).map_err(|_len| {
        ZipError::new(ZipErrorCode::TruncatedArchive, "unexpected end of archive")
    })?;
    Ok(u32::from_le_bytes(bytes))
}

fn read_u64_le(data: &[u8], offset: usize) -> ZipResult<u64> {
    let end = offset
        .checked_add(8)
        .ok_or_else(|| ZipError::new(ZipErrorCode::TruncatedArchive, "u64 read offset overflow"))?;
    let slice = data.get(offset..end).ok_or_else(|| {
        ZipError::new(ZipErrorCode::TruncatedArchive, "unexpected end of archive")
    })?;
    let bytes = <[u8; 8]>::try_from(slice).map_err(|_len| {
        ZipError::new(ZipErrorCode::TruncatedArchive, "unexpected end of archive")
    })?;
    Ok(u64::from_le_bytes(bytes))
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
        let field_end = field_start.checked_add(field_size).ok_or_else(|| {
            ZipError::new(ZipErrorCode::InvalidZip64, "extra field length overflow")
        })?;
        if field_end > extra.len() {
            return Err(ZipError::new(
                ZipErrorCode::InvalidZip64,
                "truncated extra field block",
            ));
        }
        if header_id == ZIP64_EXTRA_ID {
            let block = extra.get(field_start..field_end).ok_or_else(|| {
                ZipError::new(ZipErrorCode::InvalidZip64, "missing ZIP64 extra block")
            })?;
            let mut cursor = 0_usize;
            let uncompressed_size = if need_uncomp {
                let value = read_u64_le(block, cursor)?;
                cursor = cursor.saturating_add(8);
                value
            } else {
                u64::from(uncompressed_32)
            };
            let compressed_size = if need_comp {
                let value = read_u64_le(block, cursor)?;
                cursor = cursor.saturating_add(8);
                value
            } else {
                u64::from(compressed_32)
            };
            let local_header_offset = if need_offset {
                let value = read_u64_le(block, cursor)?;
                cursor = cursor.saturating_add(8);
                value
            } else {
                u64::from(offset_32.unwrap_or(0))
            };
            let disk_start = if need_disk {
                read_u32_le(block, cursor)?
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
        "ZIP64 sentinel requires 0x0001 extra field",
    ))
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
            "entry uncompressed size exceeds max_entry_uncompressed_bytes",
        ));
    }
    if matches!(method, CompressionMethod::Store) && compressed_size != uncompressed_size {
        return Err(ZipError::new(
            ZipErrorCode::SizeMismatch,
            "stored entry compressed size differs from uncompressed size",
        ));
    }
    if matches!(method, CompressionMethod::Deflate) {
        if compressed_size == 0 && uncompressed_size > 0 {
            return Err(ZipError::new(
                ZipErrorCode::CorruptDeflate,
                "deflated entry has zero compressed bytes for non-empty payload",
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

fn validate_local_header(
    data: &[u8],
    cd_offset: usize,
    expected: &LocalHeaderExpected<'_>,
) -> ZipResult<(usize, usize, usize)> {
    let lfh_start = usize::try_from(expected.offset).map_err(|_overflow| {
        ZipError::new(
            ZipErrorCode::InvalidLocalHeader,
            "local file header offset exceeds addressable memory",
        )
    })?;
    let lfh_fixed_end = lfh_start.checked_add(LFH_FIXED_SIZE).ok_or_else(|| {
        ZipError::new(
            ZipErrorCode::InvalidLocalHeader,
            "local file header offset overflow",
        )
    })?;
    if lfh_fixed_end > cd_offset {
        return Err(ZipError::new(
            ZipErrorCode::InvalidLocalHeader,
            "local file header extends into central directory",
        ));
    }
    if read_u32_le(data, lfh_start)? != LFH_SIGNATURE {
        return Err(ZipError::new(
            ZipErrorCode::InvalidLocalHeader,
            "invalid local file header signature",
        ));
    }

    let lfh_flags = read_u16_le(data, lfh_start.saturating_add(6))?;
    if (lfh_flags & (FLAG_ENCRYPTED | FLAG_STRONG_ENCRYPTED)) != 0 {
        return Err(ZipError::new(
            ZipErrorCode::EncryptedEntry,
            "encrypted local file header is not supported",
        ));
    }
    let lfh_method_id = read_u16_le(data, lfh_start.saturating_add(8))?;
    if CompressionMethod::from_method_id(lfh_method_id) != Some(expected.method) {
        return Err(ZipError::new(
            ZipErrorCode::InvalidLocalHeader,
            "local file header compression method disagrees with central directory",
        ));
    }

    let lfh_name_len = usize::from(read_u16_le(data, lfh_start.saturating_add(26))?);
    let lfh_extra_len = usize::from(read_u16_le(data, lfh_start.saturating_add(28))?);
    let lfh_name_end = lfh_fixed_end.checked_add(lfh_name_len).ok_or_else(|| {
        ZipError::new(
            ZipErrorCode::InvalidLocalHeader,
            "local file header name length overflow",
        )
    })?;
    let data_start = lfh_name_end.checked_add(lfh_extra_len).ok_or_else(|| {
        ZipError::new(
            ZipErrorCode::InvalidLocalHeader,
            "local file header extra length overflow",
        )
    })?;
    if data_start > cd_offset {
        return Err(ZipError::new(
            ZipErrorCode::InvalidLocalHeader,
            "local file header variable fields extend into central directory",
        ));
    }

    let lfh_name = data.get(lfh_fixed_end..lfh_name_end).ok_or_else(|| {
        ZipError::new(
            ZipErrorCode::InvalidLocalHeader,
            "missing local file header name",
        )
    })?;
    if lfh_name != expected.name {
        return Err(ZipError::new(
            ZipErrorCode::InvalidLocalHeader,
            "local file header name disagrees with central directory",
        ));
    }

    let lfh_extra = data.get(lfh_name_end..data_start).ok_or_else(|| {
        ZipError::new(
            ZipErrorCode::InvalidLocalHeader,
            "missing local file header extra field",
        )
    })?;
    verify_lfh_sizes(data, lfh_start, lfh_flags, lfh_extra, expected)?;

    let comp_usize = usize::try_from(expected.compressed_size).map_err(|_overflow| {
        ZipError::new(
            ZipErrorCode::LimitExceeded,
            "compressed entry size exceeds addressable memory",
        )
    })?;
    let data_end = data_start.checked_add(comp_usize).ok_or_else(|| {
        ZipError::new(
            ZipErrorCode::InvalidLocalHeader,
            "compressed entry range overflow",
        )
    })?;
    if data_end > cd_offset {
        return Err(ZipError::new(
            ZipErrorCode::TruncatedArchive,
            "compressed entry payload extends into central directory",
        ));
    }

    Ok((data_start, data_end, lfh_start))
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
                "local file header CRC-32 disagrees with central directory",
            ));
        }
        if lfh_comp_32 != 0
            && lfh_comp_32 != ZIP64_U32_SENTINEL
            && u64::from(lfh_comp_32) != expected.compressed_size
        {
            return Err(ZipError::new(
                ZipErrorCode::SizeMismatch,
                "local file header compressed size disagrees with central directory",
            ));
        }
        if lfh_uncomp_32 != 0
            && lfh_uncomp_32 != ZIP64_U32_SENTINEL
            && u64::from(lfh_uncomp_32) != expected.uncompressed_size
        {
            return Err(ZipError::new(
                ZipErrorCode::SizeMismatch,
                "local file header uncompressed size disagrees with central directory",
            ));
        }
        return Ok(());
    }

    let lfh_sizes = resolve_zip64_extra(lfh_extra, lfh_uncomp_32, lfh_comp_32, None, None)?;
    if lfh_crc != expected.crc {
        return Err(ZipError::new(
            ZipErrorCode::InvalidLocalHeader,
            "local file header CRC-32 disagrees with central directory",
        ));
    }
    if lfh_sizes.compressed_size != expected.compressed_size
        || lfh_sizes.uncompressed_size != expected.uncompressed_size
    {
        return Err(ZipError::new(
            ZipErrorCode::SizeMismatch,
            "local file header sizes disagree with central directory",
        ));
    }
    Ok(())
}

fn verify_non_overlapping_spans(spans: &mut [(usize, usize)]) -> ZipResult<()> {
    spans.sort_unstable();
    for pair in spans.windows(2) {
        let Some(&[(prev_start, prev_end), (curr_start, _)]) = pair.first_chunk::<2>() else {
            continue;
        };
        if curr_start < prev_end || curr_start == prev_start {
            return Err(ZipError::new(
                ZipErrorCode::OverlappingEntries,
                "archive contains duplicate or overlapping local file headers",
            ));
        }
    }
    Ok(())
}
