use crate::crc32::crc32;
use crate::error::{ZipError, ZipErrorCode, ZipResult};
use crate::flate::deflate_raw;
use crate::path::{DEFAULT_MAX_SANITIZED_NAME_BYTES, EntryNameDeduplicator};
use crate::time::DosDateTime;
use alloc::borrow::Cow;

pub(crate) const LFH_SIGNATURE: u32 = 0x0403_4B50;
pub(crate) const CDFH_SIGNATURE: u32 = 0x0201_4B50;
pub(crate) const ZIP64_EOCD_SIGNATURE: u32 = 0x0606_4B50;
pub(crate) const ZIP64_LOCATOR_SIGNATURE: u32 = 0x0706_4B50;
pub(crate) const EOCD_SIGNATURE: u32 = 0x0605_4B50;
pub(crate) const ZIP64_EXTRA_ID: u16 = 0x0001;

pub(crate) const FLAG_UTF8: u16 = 1 << 11;
const VERSION_DEFAULT: u16 = 20;
const VERSION_ZIP64: u16 = 45;
const UNIX_HOST_OS: u16 = 3 << 8;
const EXTERNAL_FILE_ATTRS: u32 = 0x81A4_0000;

pub(crate) const LFH_FIXED_SIZE: usize = 30;
pub(crate) const CDFH_FIXED_SIZE: usize = 46;
pub(crate) const ZIP64_EOCD_SIZE: usize = 56;
pub(crate) const ZIP64_EOCD_BODY_SIZE: u64 = 44;
pub(crate) const ZIP64_LOCATOR_SIZE: usize = 20;
pub(crate) const EOCD_FIXED_SIZE: usize = 22;

const ZIP64_U32_SENTINEL: u32 = u32::MAX;
const ZIP64_U16_SENTINEL: u16 = u16::MAX;
const ZIP64_U32_THRESHOLD: u64 = 0xFFFF_FFFF;
const ZIP64_U16_THRESHOLD: u64 = 0xFFFF;

const Z64_LFH: u8 = 1 << 0;
const Z64_CD_UNCOMP: u8 = 1 << 1;
const Z64_CD_COMP: u8 = 1 << 2;
const Z64_CD_OFFSET: u8 = 1 << 3;

const ALREADY_COMPRESSED_EXTENSIONS: &[&str] = &[
    "pdf", "jpg", "jpeg", "png", "webp", "gif", "zip", "gz", "bz2", "xz", "zst", "7z", "rar",
    "mp4", "mp3", "woff", "woff2", "p12", "pfx",
];

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
#[non_exhaustive]
pub enum CompressionMethod {
    Deflate,
    Store,
}

#[derive(Clone, Copy, Debug, Default, Eq, Hash, PartialEq)]
#[non_exhaustive]
pub enum CompressionMode {
    #[default]
    Auto,
    Deflate,
    Store,
}

enum EntryPayload<'data> {
    Borrowed(&'data [u8]),
    Owned(Vec<u8>),
}

#[derive(Clone, Copy)]
pub(crate) enum Zip64Policy {
    Auto,
    Force,
}

struct PreparedEntry<'data> {
    compressed_size: u64,
    crc32: u32,
    local_header_offset: u64,
    method: CompressionMethod,
    modified: DosDateTime,
    name: String,
    payload: EntryPayload<'data>,
    uncompressed_size: u64,
    zip64_mask: u8,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ZipEntryInput<'data> {
    compression: Option<CompressionMode>,
    data: Cow<'data, [u8]>,
    modified: Option<DosDateTime>,
    name: Cow<'data, str>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[expect(
    clippy::exhaustive_structs,
    reason = "plain configuration struct with explicit fields and Default"
)]
pub struct ZipWriteOptions {
    pub default_compression: CompressionMode,
    pub force_zip64: bool,
    pub max_name_bytes: usize,
    pub modified: DosDateTime,
}

#[derive(Clone, Debug, Default)]
pub struct ZipWriter<'data> {
    entries: Vec<ZipEntryInput<'data>>,
    options: ZipWriteOptions,
}

impl CompressionMethod {
    #[inline]
    #[must_use]
    pub const fn from_method_id(id: u16) -> Option<Self> {
        match id {
            0 => Some(Self::Store),
            8 => Some(Self::Deflate),
            _ => None,
        }
    }

    #[inline]
    #[must_use]
    pub const fn method_id(self) -> u16 {
        match self {
            Self::Store => 0,
            Self::Deflate => 8,
        }
    }
}

impl EntryPayload<'_> {
    const fn as_slice(&self) -> &[u8] {
        match self {
            Self::Borrowed(slice) => slice,
            Self::Owned(vec) => vec.as_slice(),
        }
    }
}

impl PreparedEntry<'_> {
    const fn cd_extra_len(&self) -> usize {
        let mut fields = 0_usize;
        if self.has_flag(Z64_CD_UNCOMP) {
            fields = fields.saturating_add(1);
        }
        if self.has_flag(Z64_CD_COMP) {
            fields = fields.saturating_add(1);
        }
        if self.has_flag(Z64_CD_OFFSET) {
            fields = fields.saturating_add(1);
        }
        if fields == 0 {
            0
        } else {
            4_usize.saturating_add(fields.saturating_mul(8))
        }
    }

    const fn cd_uses_zip64(&self) -> bool {
        (self.zip64_mask & (Z64_CD_UNCOMP | Z64_CD_COMP | Z64_CD_OFFSET)) != 0
    }

    const fn has_flag(&self, flag: u8) -> bool {
        (self.zip64_mask & flag) != 0
    }

    const fn lfh_extra_len(&self) -> usize {
        if self.has_flag(Z64_LFH) { 20 } else { 0 }
    }
}

impl<'data> ZipEntryInput<'data> {
    #[inline]
    #[must_use]
    pub fn data(&self) -> &[u8] {
        self.data.as_ref()
    }

    #[inline]
    #[must_use]
    pub fn name(&self) -> &str {
        self.name.as_ref()
    }

    #[inline]
    #[must_use]
    pub const fn new(name: &'data str, data: &'data [u8]) -> Self {
        Self {
            compression: None,
            data: Cow::Borrowed(data),
            modified: None,
            name: Cow::Borrowed(name),
        }
    }

    #[inline]
    #[must_use]
    pub const fn owned(name: String, data: Vec<u8>) -> Self {
        Self {
            compression: None,
            data: Cow::Owned(data),
            modified: None,
            name: Cow::Owned(name),
        }
    }

    #[inline]
    #[must_use]
    pub const fn with_compression(mut self, mode: CompressionMode) -> Self {
        self.compression = Some(mode);
        self
    }

    #[inline]
    #[must_use]
    pub const fn with_modified(mut self, modified: DosDateTime) -> Self {
        self.modified = Some(modified);
        self
    }
}

impl Default for ZipWriteOptions {
    #[inline]
    fn default() -> Self {
        Self {
            default_compression: CompressionMode::Auto,
            force_zip64: false,
            max_name_bytes: DEFAULT_MAX_SANITIZED_NAME_BYTES,
            modified: DosDateTime::EPOCH,
        }
    }
}

impl<'data> ZipWriter<'data> {
    #[inline]
    pub fn add_deflated(&mut self, name: &'data str, data: &'data [u8]) {
        self.entries
            .push(ZipEntryInput::new(name, data).with_compression(CompressionMode::Deflate));
    }

    #[inline]
    pub fn add_entry(&mut self, name: &'data str, data: &'data [u8]) {
        self.entries.push(ZipEntryInput::new(name, data));
    }

    #[inline]
    pub fn add_entry_owned(&mut self, name: String, data: Vec<u8>) {
        self.entries.push(ZipEntryInput::owned(name, data));
    }

    #[inline]
    pub fn add_input(&mut self, input: ZipEntryInput<'data>) {
        self.entries.push(input);
    }

    #[inline]
    pub fn add_stored(&mut self, name: &'data str, data: &'data [u8]) {
        self.entries
            .push(ZipEntryInput::new(name, data).with_compression(CompressionMode::Store));
    }

    #[inline]
    #[must_use]
    pub const fn entry_count(&self) -> usize {
        self.entries.len()
    }

    #[expect(
        clippy::missing_errors_doc,
        clippy::missing_inline_in_public_items,
        reason = "internal crate error contract is ZipResult"
    )]
    pub fn finish(self) -> ZipResult<Vec<u8>> {
        write_zip_with_options(&self.entries, self.options)
    }

    #[inline]
    #[must_use]
    pub fn new() -> Self {
        Self::with_options(ZipWriteOptions::default())
    }

    #[inline]
    #[must_use]
    pub const fn with_options(options: ZipWriteOptions) -> Self {
        Self {
            entries: Vec::new(),
            options,
        }
    }
}

fn checked_add_u64(left: u64, right: u64) -> ZipResult<u64> {
    left.checked_add(right).ok_or_else(|| {
        ZipError::new(
            ZipErrorCode::ArchiveTooLarge,
            "archive byte size overflows u64",
        )
    })
}

fn is_already_compressed_name(name: &str) -> bool {
    let file_name = name.rfind('/').map_or(name, |index| {
        name.get(index.saturating_add(1)..).unwrap_or(name)
    });
    let Some(dot_index) = file_name.rfind('.') else {
        return false;
    };
    let ext = file_name
        .get(dot_index.saturating_add(1)..)
        .unwrap_or_default();
    ALREADY_COMPRESSED_EXTENSIONS
        .iter()
        .any(|known| ext.eq_ignore_ascii_case(known))
}

pub(crate) const fn needs_zip64_eocd(
    entry_count: u64,
    cd_size: u64,
    cd_offset: u64,
    policy: Zip64Policy,
) -> bool {
    matches!(policy, Zip64Policy::Force)
        || entry_count >= ZIP64_U16_THRESHOLD
        || cd_size >= ZIP64_U32_THRESHOLD
        || cd_offset >= ZIP64_U32_THRESHOLD
}

pub(crate) const fn needs_zip64_u32(value: u64, policy: Zip64Policy) -> bool {
    matches!(policy, Zip64Policy::Force) || value >= ZIP64_U32_THRESHOLD
}

fn select_payload<'data>(
    name: &str,
    raw: &'data [u8],
    mode: CompressionMode,
) -> (CompressionMethod, EntryPayload<'data>) {
    let try_deflate = match mode {
        CompressionMode::Store => false,
        CompressionMode::Deflate => true,
        CompressionMode::Auto => !is_already_compressed_name(name),
    };
    if !try_deflate || raw.is_empty() {
        return (CompressionMethod::Store, EntryPayload::Borrowed(raw));
    }
    let compressed = deflate_raw(raw);
    if compressed.len() < raw.len() {
        (CompressionMethod::Deflate, EntryPayload::Owned(compressed))
    } else {
        (CompressionMethod::Store, EntryPayload::Borrowed(raw))
    }
}

fn u16_from_usize(value: usize) -> ZipResult<u16> {
    u16::try_from(value).map_err(|_overflow| {
        ZipError::new(
            ZipErrorCode::ArchiveTooLarge,
            "header field length exceeds u16::MAX",
        )
    })
}

fn u64_from_usize(value: usize) -> ZipResult<u64> {
    u64::try_from(value).map_err(|_overflow| {
        ZipError::new(
            ZipErrorCode::ArchiveTooLarge,
            "archive byte size overflows u64",
        )
    })
}

fn usize_from_u64(value: u64) -> ZipResult<usize> {
    usize::try_from(value).map_err(|_overflow| {
        ZipError::new(
            ZipErrorCode::ArchiveTooLarge,
            "archive byte size overflows addressable memory",
        )
    })
}

fn write_central_directory_header(out: &mut Vec<u8>, item: &PreparedEntry<'_>) -> ZipResult<()> {
    let name_len = u16_from_usize(item.name.len())?;
    let extra_len = u16_from_usize(item.cd_extra_len())?;
    let version = if item.cd_uses_zip64() {
        VERSION_ZIP64
    } else {
        VERSION_DEFAULT
    };
    let version_made_by = UNIX_HOST_OS | version;
    let comp_32 = if item.has_flag(Z64_CD_COMP) {
        ZIP64_U32_SENTINEL
    } else {
        u32::try_from(item.compressed_size).unwrap_or(ZIP64_U32_SENTINEL)
    };
    let uncomp_32 = if item.has_flag(Z64_CD_UNCOMP) {
        ZIP64_U32_SENTINEL
    } else {
        u32::try_from(item.uncompressed_size).unwrap_or(ZIP64_U32_SENTINEL)
    };
    let offset_32 = if item.has_flag(Z64_CD_OFFSET) {
        ZIP64_U32_SENTINEL
    } else {
        u32::try_from(item.local_header_offset).unwrap_or(ZIP64_U32_SENTINEL)
    };

    out.extend_from_slice(&CDFH_SIGNATURE.to_le_bytes());
    out.extend_from_slice(&version_made_by.to_le_bytes());
    out.extend_from_slice(&version.to_le_bytes());
    out.extend_from_slice(&FLAG_UTF8.to_le_bytes());
    out.extend_from_slice(&item.method.method_id().to_le_bytes());
    out.extend_from_slice(&item.modified.dos_time().to_le_bytes());
    out.extend_from_slice(&item.modified.dos_date().to_le_bytes());
    out.extend_from_slice(&item.crc32.to_le_bytes());
    out.extend_from_slice(&comp_32.to_le_bytes());
    out.extend_from_slice(&uncomp_32.to_le_bytes());
    out.extend_from_slice(&name_len.to_le_bytes());
    out.extend_from_slice(&extra_len.to_le_bytes());
    out.extend_from_slice(&0_u16.to_le_bytes());
    out.extend_from_slice(&0_u16.to_le_bytes());
    out.extend_from_slice(&0_u16.to_le_bytes());
    out.extend_from_slice(&EXTERNAL_FILE_ATTRS.to_le_bytes());
    out.extend_from_slice(&offset_32.to_le_bytes());
    out.extend_from_slice(item.name.as_bytes());

    if item.cd_uses_zip64() {
        let data_size = extra_len.saturating_sub(4);
        out.extend_from_slice(&ZIP64_EXTRA_ID.to_le_bytes());
        out.extend_from_slice(&data_size.to_le_bytes());
        if item.has_flag(Z64_CD_UNCOMP) {
            out.extend_from_slice(&item.uncompressed_size.to_le_bytes());
        }
        if item.has_flag(Z64_CD_COMP) {
            out.extend_from_slice(&item.compressed_size.to_le_bytes());
        }
        if item.has_flag(Z64_CD_OFFSET) {
            out.extend_from_slice(&item.local_header_offset.to_le_bytes());
        }
    }
    Ok(())
}

fn write_eocd(
    out: &mut Vec<u8>,
    entry_count: u64,
    cd_size: u64,
    cd_offset: u64,
    policy: Zip64Policy,
) {
    let forced = matches!(policy, Zip64Policy::Force);
    let entries_16 = if forced || entry_count >= ZIP64_U16_THRESHOLD {
        ZIP64_U16_SENTINEL
    } else {
        u16::try_from(entry_count).unwrap_or(ZIP64_U16_SENTINEL)
    };
    let cd_size_32 = if forced || cd_size >= ZIP64_U32_THRESHOLD {
        ZIP64_U32_SENTINEL
    } else {
        u32::try_from(cd_size).unwrap_or(ZIP64_U32_SENTINEL)
    };
    let cd_offset_32 = if forced || cd_offset >= ZIP64_U32_THRESHOLD {
        ZIP64_U32_SENTINEL
    } else {
        u32::try_from(cd_offset).unwrap_or(ZIP64_U32_SENTINEL)
    };

    out.extend_from_slice(&EOCD_SIGNATURE.to_le_bytes());
    out.extend_from_slice(&0_u16.to_le_bytes());
    out.extend_from_slice(&0_u16.to_le_bytes());
    out.extend_from_slice(&entries_16.to_le_bytes());
    out.extend_from_slice(&entries_16.to_le_bytes());
    out.extend_from_slice(&cd_size_32.to_le_bytes());
    out.extend_from_slice(&cd_offset_32.to_le_bytes());
    out.extend_from_slice(&0_u16.to_le_bytes());
}

fn write_local_file_header(out: &mut Vec<u8>, item: &PreparedEntry<'_>) -> ZipResult<()> {
    let name_len = u16_from_usize(item.name.len())?;
    let extra_len = u16_from_usize(item.lfh_extra_len())?;
    let lfh_zip64 = item.has_flag(Z64_LFH);
    let version = if lfh_zip64 {
        VERSION_ZIP64
    } else {
        VERSION_DEFAULT
    };
    let comp_32 = if lfh_zip64 {
        ZIP64_U32_SENTINEL
    } else {
        u32::try_from(item.compressed_size).unwrap_or(ZIP64_U32_SENTINEL)
    };
    let uncomp_32 = if lfh_zip64 {
        ZIP64_U32_SENTINEL
    } else {
        u32::try_from(item.uncompressed_size).unwrap_or(ZIP64_U32_SENTINEL)
    };

    out.extend_from_slice(&LFH_SIGNATURE.to_le_bytes());
    out.extend_from_slice(&version.to_le_bytes());
    out.extend_from_slice(&FLAG_UTF8.to_le_bytes());
    out.extend_from_slice(&item.method.method_id().to_le_bytes());
    out.extend_from_slice(&item.modified.dos_time().to_le_bytes());
    out.extend_from_slice(&item.modified.dos_date().to_le_bytes());
    out.extend_from_slice(&item.crc32.to_le_bytes());
    out.extend_from_slice(&comp_32.to_le_bytes());
    out.extend_from_slice(&uncomp_32.to_le_bytes());
    out.extend_from_slice(&name_len.to_le_bytes());
    out.extend_from_slice(&extra_len.to_le_bytes());
    out.extend_from_slice(item.name.as_bytes());

    if lfh_zip64 {
        out.extend_from_slice(&ZIP64_EXTRA_ID.to_le_bytes());
        out.extend_from_slice(&16_u16.to_le_bytes());
        out.extend_from_slice(&item.uncompressed_size.to_le_bytes());
        out.extend_from_slice(&item.compressed_size.to_le_bytes());
    }
    Ok(())
}

#[expect(
    clippy::missing_errors_doc,
    clippy::missing_inline_in_public_items,
    reason = "internal crate error contract is ZipResult"
)]
pub fn write_zip(entries: &[ZipEntryInput<'_>]) -> ZipResult<Vec<u8>> {
    write_zip_with_options(entries, ZipWriteOptions::default())
}

#[expect(
    clippy::missing_errors_doc,
    clippy::missing_inline_in_public_items,
    reason = "internal crate error contract is ZipResult"
)]
pub fn write_zip_with_options(
    entries: &[ZipEntryInput<'_>],
    options: ZipWriteOptions,
) -> ZipResult<Vec<u8>> {
    let policy = if options.force_zip64 {
        Zip64Policy::Force
    } else {
        Zip64Policy::Auto
    };
    let mut deduplicator = EntryNameDeduplicator::with_max_bytes(options.max_name_bytes);
    let mut prepared: Vec<PreparedEntry<'_>> = Vec::with_capacity(entries.len());
    let mut offset = 0_u64;
    let mut cd_size = 0_u64;

    for entry in entries {
        let name = deduplicator.next_name(entry.name());
        let raw = entry.data();
        let mode = entry.compression.unwrap_or(options.default_compression);
        let (method, payload) = select_payload(&name, raw, mode);
        let checksum = crc32(raw);
        let uncompressed_size = u64_from_usize(raw.len())?;
        let compressed_size = u64_from_usize(payload.as_slice().len())?;

        let mut zip64_mask = 0_u8;
        if needs_zip64_u32(uncompressed_size, policy) || needs_zip64_u32(compressed_size, policy) {
            zip64_mask |= Z64_LFH;
        }
        if needs_zip64_u32(uncompressed_size, policy) {
            zip64_mask |= Z64_CD_UNCOMP;
        }
        if needs_zip64_u32(compressed_size, policy) {
            zip64_mask |= Z64_CD_COMP;
        }
        if needs_zip64_u32(offset, policy) {
            zip64_mask |= Z64_CD_OFFSET;
        }

        let item = PreparedEntry {
            compressed_size,
            crc32: checksum,
            local_header_offset: offset,
            method,
            modified: entry.modified.unwrap_or(options.modified),
            name,
            payload,
            uncompressed_size,
            zip64_mask,
        };

        let lfh_len = checked_add_u64(
            u64_from_usize(LFH_FIXED_SIZE)?,
            checked_add_u64(
                u64_from_usize(item.name.len())?,
                u64_from_usize(item.lfh_extra_len())?,
            )?,
        )?;
        offset = checked_add_u64(offset, checked_add_u64(lfh_len, item.compressed_size)?)?;

        let cd_entry_len = checked_add_u64(
            u64_from_usize(CDFH_FIXED_SIZE)?,
            checked_add_u64(
                u64_from_usize(item.name.len())?,
                u64_from_usize(item.cd_extra_len())?,
            )?,
        )?;
        cd_size = checked_add_u64(cd_size, cd_entry_len)?;
        prepared.push(item);
    }

    let cd_offset = offset;
    let entry_count_u64 = u64_from_usize(prepared.len())?;
    let write_zip64_eocd = needs_zip64_eocd(entry_count_u64, cd_size, cd_offset, policy);
    let eocd_overhead = if write_zip64_eocd {
        u64_from_usize(
            ZIP64_EOCD_SIZE
                .saturating_add(ZIP64_LOCATOR_SIZE)
                .saturating_add(EOCD_FIXED_SIZE),
        )?
    } else {
        u64_from_usize(EOCD_FIXED_SIZE)?
    };
    let total_bytes_u64 = checked_add_u64(checked_add_u64(cd_offset, cd_size)?, eocd_overhead)?;
    let total_bytes = usize_from_u64(total_bytes_u64)?;

    let mut out = Vec::with_capacity(total_bytes);

    for item in &prepared {
        write_local_file_header(&mut out, item)?;
        out.extend_from_slice(item.payload.as_slice());
    }

    for item in &prepared {
        write_central_directory_header(&mut out, item)?;
    }

    if write_zip64_eocd {
        let zip64_eocd_offset = checked_add_u64(cd_offset, cd_size)?;
        write_zip64_eocd_and_locator(
            &mut out,
            entry_count_u64,
            cd_size,
            cd_offset,
            zip64_eocd_offset,
        );
    }

    write_eocd(&mut out, entry_count_u64, cd_size, cd_offset, policy);

    Ok(out)
}

fn write_zip64_eocd_and_locator(
    out: &mut Vec<u8>,
    entry_count: u64,
    cd_size: u64,
    cd_offset: u64,
    zip64_eocd_offset: u64,
) {
    let version_made_by = UNIX_HOST_OS | VERSION_ZIP64;
    out.extend_from_slice(&ZIP64_EOCD_SIGNATURE.to_le_bytes());
    out.extend_from_slice(&ZIP64_EOCD_BODY_SIZE.to_le_bytes());
    out.extend_from_slice(&version_made_by.to_le_bytes());
    out.extend_from_slice(&VERSION_ZIP64.to_le_bytes());
    out.extend_from_slice(&0_u32.to_le_bytes());
    out.extend_from_slice(&0_u32.to_le_bytes());
    out.extend_from_slice(&entry_count.to_le_bytes());
    out.extend_from_slice(&entry_count.to_le_bytes());
    out.extend_from_slice(&cd_size.to_le_bytes());
    out.extend_from_slice(&cd_offset.to_le_bytes());

    out.extend_from_slice(&ZIP64_LOCATOR_SIGNATURE.to_le_bytes());
    out.extend_from_slice(&0_u32.to_le_bytes());
    out.extend_from_slice(&zip64_eocd_offset.to_le_bytes());
    out.extend_from_slice(&1_u32.to_le_bytes());
}
