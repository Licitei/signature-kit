use crate::write::{
    CDFH_SIGNATURE, EOCD_SIGNATURE, FLAG_UTF8, LFH_SIGNATURE, ZIP64_EOCD_SIGNATURE, ZIP64_EXTRA_ID,
    ZIP64_LOCATOR_SIGNATURE, Zip64Policy, needs_zip64_eocd, needs_zip64_u32,
};
use crate::{
    CompressionMethod, CompressionMode, Crc32Hasher, DosDateTime, EntryNameDeduplicator,
    ZipArchive, ZipEntryInput, ZipErrorCode, ZipLimits, ZipWriteOptions, ZipWriter, crc32,
    inflate_raw, is_archive_junk_path, read_zip, read_zip_recovering,
    read_zip_recovering_with_limits, read_zip_with_limits, sanitize_entry_name,
    sanitize_entry_name_with_max_bytes, write_zip, write_zip_with_options,
};
use alloc::format;
use core::iter;
use signature_kit_flate::{deflate_raw, deflate_raw_best};

const PT_DECLARACAO_PDF: &str = "Declara\u{e7}\u{e3}o_Habilita\u{e7}\u{e3}o_N\u{ba}01.pdf";
const PT_RELATORIO_ZIP64_PDF: &str = "Relat\u{f3}rio_ZIP64.pdf";
const PT_ZIP64_PDF: &str = "Declara\u{e7}\u{e3}o_ZIP64_N\u{ba}01.pdf";
const PT_PYTHON_PDF: &str = "Declara\u{e7}\u{e3}o_Python_N\u{ba}02.pdf";

struct RawEntrySpec<'data> {
    compressed_size: u32,
    crc: u32,
    flags: u16,
    lfh_compressed_size: Option<u32>,
    lfh_crc: Option<u32>,
    lfh_name: Option<&'data [u8]>,
    lfh_uncompressed_size: Option<u32>,
    local_offset_override: Option<u32>,
    method: u16,
    name: &'data [u8],
    payload: &'data [u8],
    uncompressed_size: u32,
}

struct XorShift(u64);

impl<'data> RawEntrySpec<'data> {
    fn stored(name: &'data [u8], payload: &'data [u8]) -> Self {
        let size = u32::try_from(payload.len()).unwrap();
        Self {
            compressed_size: size,
            crc: crc32(payload),
            flags: FLAG_UTF8,
            lfh_compressed_size: None,
            lfh_crc: None,
            lfh_name: None,
            lfh_uncompressed_size: None,
            local_offset_override: None,
            method: 0,
            name,
            payload,
            uncompressed_size: size,
        }
    }
}

impl XorShift {
    fn bytes(&mut self, len: usize) -> Vec<u8> {
        iter::repeat_with(|| self.next().to_le_bytes()[0])
            .take(len)
            .collect()
    }

    fn next(&mut self) -> u64 {
        self.0 ^= self.0 << 13_i32;
        self.0 ^= self.0 >> 7_i32;
        self.0 ^= self.0 << 17_i32;
        self.0
    }
}

fn build_raw_zip(entries: &[RawEntrySpec<'_>]) -> Vec<u8> {
    let mut out = Vec::new();
    let mut offsets: Vec<u32> = Vec::with_capacity(entries.len());

    for entry in entries {
        let offset = u32::try_from(out.len()).unwrap();
        offsets.push(offset);
        let lfh_name = entry.lfh_name.unwrap_or(entry.name);
        out.extend_from_slice(&LFH_SIGNATURE.to_le_bytes());
        out.extend_from_slice(&20_u16.to_le_bytes());
        out.extend_from_slice(&entry.flags.to_le_bytes());
        out.extend_from_slice(&entry.method.to_le_bytes());
        out.extend_from_slice(&0_u16.to_le_bytes());
        out.extend_from_slice(&0x0021_u16.to_le_bytes());
        out.extend_from_slice(&entry.lfh_crc.unwrap_or(entry.crc).to_le_bytes());
        out.extend_from_slice(
            &entry
                .lfh_compressed_size
                .unwrap_or(entry.compressed_size)
                .to_le_bytes(),
        );
        out.extend_from_slice(
            &entry
                .lfh_uncompressed_size
                .unwrap_or(entry.uncompressed_size)
                .to_le_bytes(),
        );
        out.extend_from_slice(&u16::try_from(lfh_name.len()).unwrap().to_le_bytes());
        out.extend_from_slice(&0_u16.to_le_bytes());
        out.extend_from_slice(lfh_name);
        out.extend_from_slice(entry.payload);
    }

    let cd_offset = u32::try_from(out.len()).unwrap();
    for (index, entry) in entries.iter().enumerate() {
        let offset = entry.local_offset_override.unwrap_or(offsets[index]);
        out.extend_from_slice(&CDFH_SIGNATURE.to_le_bytes());
        out.extend_from_slice(&0x0314_u16.to_le_bytes());
        out.extend_from_slice(&20_u16.to_le_bytes());
        out.extend_from_slice(&entry.flags.to_le_bytes());
        out.extend_from_slice(&entry.method.to_le_bytes());
        out.extend_from_slice(&0_u16.to_le_bytes());
        out.extend_from_slice(&0x0021_u16.to_le_bytes());
        out.extend_from_slice(&entry.crc.to_le_bytes());
        out.extend_from_slice(&entry.compressed_size.to_le_bytes());
        out.extend_from_slice(&entry.uncompressed_size.to_le_bytes());
        out.extend_from_slice(&u16::try_from(entry.name.len()).unwrap().to_le_bytes());
        out.extend_from_slice(&0_u16.to_le_bytes());
        out.extend_from_slice(&0_u16.to_le_bytes());
        out.extend_from_slice(&0_u16.to_le_bytes());
        out.extend_from_slice(&0_u16.to_le_bytes());
        out.extend_from_slice(&0x81A4_0000_u32.to_le_bytes());
        out.extend_from_slice(&offset.to_le_bytes());
        out.extend_from_slice(entry.name);
    }
    let cd_size = u32::try_from(out.len()).unwrap().saturating_sub(cd_offset);
    let count = u16::try_from(entries.len()).unwrap();

    out.extend_from_slice(&EOCD_SIGNATURE.to_le_bytes());
    out.extend_from_slice(&0_u16.to_le_bytes());
    out.extend_from_slice(&0_u16.to_le_bytes());
    out.extend_from_slice(&count.to_le_bytes());
    out.extend_from_slice(&count.to_le_bytes());
    out.extend_from_slice(&cd_size.to_le_bytes());
    out.extend_from_slice(&cd_offset.to_le_bytes());
    out.extend_from_slice(&0_u16.to_le_bytes());
    out
}

#[test]
fn crc32_matches_ieee_vectors_and_streams() {
    assert_eq!(crc32(b""), 0x0000_0000);
    assert_eq!(crc32(b"123456789"), 0xCBF4_3926);

    let mut hasher = Crc32Hasher::new();
    hasher.update(b"1234");
    hasher.update(b"56789");
    assert_eq!(hasher.finalize(), 0xCBF4_3926);
}

#[test]
fn dos_datetime_epoch_validation_and_unix_conversion() {
    assert_eq!(DosDateTime::EPOCH.dos_date(), 0x0021);
    assert_eq!(DosDateTime::EPOCH.dos_time(), 0x0000);
    assert_eq!(DosDateTime::from_unix_timestamp(0), DosDateTime::EPOCH);
    assert_eq!(
        DosDateTime::from_unix_timestamp(315_532_800),
        DosDateTime::EPOCH
    );

    let july_2026 = DosDateTime::new(2026, 7, 4, 15, 30, 42).unwrap();
    let unix_july_2026 = DosDateTime::from_unix_timestamp(1_783_179_042);
    assert_eq!(unix_july_2026, july_2026);

    assert!(DosDateTime::new(2024, 2, 29, 0, 0, 0).is_some());
    assert!(DosDateTime::new(2025, 2, 29, 0, 0, 0).is_none());
    assert!(DosDateTime::new(2100, 2, 29, 0, 0, 0).is_none());
    assert!(DosDateTime::new(2000, 2, 29, 0, 0, 0).is_some());
    assert!(DosDateTime::new(1979, 12, 31, 23, 59, 58).is_none());
    assert!(DosDateTime::new(2108, 1, 1, 0, 0, 0).is_none());
    assert!(DosDateTime::new(2026, 13, 1, 0, 0, 0).is_none());
    assert!(DosDateTime::new(2026, 1, 1, 24, 0, 0).is_none());

    let max_dt = DosDateTime::new(2107, 12, 31, 23, 59, 58).unwrap();
    assert_eq!(DosDateTime::from_unix_timestamp(i64::MAX), max_dt);
}

#[test]
fn raw_deflate_and_inflate_round_trip_edge_cases() {
    let empty = deflate_raw(b"");
    assert_eq!(empty, vec![0x03, 0x00]);
    assert_eq!(inflate_raw(&empty, 0).unwrap(), b"");

    let text = b"Declaracao de Habilitacao - Licitei SignatureKit v2\n".repeat(400);
    let compressed = deflate_raw(&text);
    assert!(compressed.len().saturating_mul(10) < text.len());
    assert_eq!(inflate_raw(&compressed, text.len()).unwrap(), text);
    assert_eq!(
        inflate_raw(&compressed, text.len().saturating_sub(1))
            .unwrap_err()
            .code(),
        ZipErrorCode::LimitExceeded
    );

    let best = deflate_raw_best(&text);
    assert_eq!(inflate_raw(&best, text.len()).unwrap(), text);

    let mut rng = XorShift(0x1234_5678_9ABC_DEF0);
    let random = rng.bytes(120_000);
    let random_deflated = deflate_raw(&random);
    assert_eq!(inflate_raw(&random_deflated, random.len()).unwrap(), random);

    let zeros = vec![0_u8; 512_000];
    let zeros_deflated = deflate_raw(&zeros);
    assert!(zeros_deflated.len() < 1_500);
    assert_eq!(inflate_raw(&zeros_deflated, zeros.len()).unwrap(), zeros);
}

#[test]
fn raw_inflate_rejects_corrupt_streams() {
    assert_eq!(
        inflate_raw(b"", 1024).unwrap_err().code(),
        ZipErrorCode::CorruptDeflate
    );
    assert_eq!(
        inflate_raw(&[0b0000_0111], 1024).unwrap_err().code(),
        ZipErrorCode::CorruptDeflate
    );
    assert_eq!(
        inflate_raw(&[0x01, 0x05, 0x00, 0x00, 0x00], 1024)
            .unwrap_err()
            .code(),
        ZipErrorCode::CorruptDeflate
    );
    assert_eq!(
        inflate_raw(&[0x01, 0x05, 0x00, 0xFA, 0xFF, b'a', b'b'], 1024)
            .unwrap_err()
            .code(),
        ZipErrorCode::CorruptDeflate
    );
    let valid = deflate_raw(b"hello world from raw deflate stream!");
    let truncated = &valid[..valid.len().saturating_sub(2)];
    assert_eq!(
        inflate_raw(truncated, 1024).unwrap_err().code(),
        ZipErrorCode::CorruptDeflate
    );
}

#[test]
fn filename_sanitization_and_deduplication() {
    assert_eq!(
        sanitize_entry_name("/leading/slash.pdf"),
        "leading/slash.pdf"
    );
    assert_eq!(
        sanitize_entry_name("\\windows\\path\\doc.pdf"),
        "windows/path/doc.pdf"
    );
    assert_eq!(sanitize_entry_name("../../etc/passwd"), "etc/passwd");
    assert_eq!(sanitize_entry_name("a/../../b/file.txt"), "a/b/file.txt");
    assert_eq!(
        sanitize_entry_name("C:\\Users\\Alice\\doc.pdf"),
        "Users/Alice/doc.pdf"
    );
    assert_eq!(sanitize_entry_name("\\\\?\\D:\\docs\\a.pdf"), "docs/a.pdf");
    assert_eq!(sanitize_entry_name("bad\0name\r\n.pdf"), "badname.pdf");
    assert_eq!(sanitize_entry_name("///../../"), "file");
    assert_eq!(sanitize_entry_name(PT_DECLARACAO_PDF), PT_DECLARACAO_PDF);

    let long_pt = format!("{}.pdf", "\u{e7}\u{e3}o".repeat(120));
    let clamped = sanitize_entry_name_with_max_bytes(&long_pt, 40);
    assert!(clamped.len() <= 40);
    assert!(clamped.as_bytes().ends_with(b".pdf"));

    let mut dedup = EntryNameDeduplicator::new();
    assert_eq!(dedup.next_name("contrato.pdf"), "contrato.pdf");
    assert_eq!(dedup.next_name("contrato.pdf"), "contrato (2).pdf");
    assert_eq!(dedup.next_name("contrato.pdf"), "contrato (3).pdf");
    assert_eq!(dedup.next_name("Contrato.pdf"), "Contrato (4).pdf");

    let mut dedup_pre = EntryNameDeduplicator::new();
    assert_eq!(dedup_pre.next_name("relatorio.pdf"), "relatorio.pdf");
    assert_eq!(
        dedup_pre.next_name("relatorio (2).pdf"),
        "relatorio (2).pdf"
    );
    assert_eq!(dedup_pre.next_name("relatorio.pdf"), "relatorio (3).pdf");
    assert_eq!(
        dedup_pre.next_name("docs/contrato.pdf"),
        "docs/contrato.pdf"
    );
    assert_eq!(
        dedup_pre.next_name("docs/contrato.pdf"),
        "docs/contrato (2).pdf"
    );
}

#[test]
fn round_trip_empty_archive_and_empty_file() {
    let empty_zip = write_zip(&[]).unwrap();
    assert_eq!(empty_zip.len(), 22);
    assert_eq!(empty_zip.capacity(), empty_zip.len());
    let archive = read_zip(&empty_zip).unwrap();
    assert!(archive.is_empty());
    assert_eq!(archive.len(), 0);
    assert_eq!(archive.read_all().unwrap().len(), 0);

    let mut writer = ZipWriter::new();
    writer.add_entry("empty.txt", b"");
    writer.add_deflated("empty_deflate.json", b"");
    let zip_bytes = writer.finish().unwrap();
    let parsed = read_zip(&zip_bytes).unwrap();
    assert_eq!(parsed.len(), 2);
    assert_eq!(parsed.entry(0).unwrap().method(), CompressionMethod::Store);
    assert_eq!(parsed.entry(1).unwrap().method(), CompressionMethod::Store);
    assert_eq!(parsed.read_by_name("empty.txt").unwrap(), b"");
    assert_eq!(parsed.read_by_name("empty_deflate.json").unwrap(), b"");
}

#[test]
fn round_trip_store_deflate_auto_fallback_utf8_and_determinism() {
    let pdf_bytes = b"%PDF-1.7\n1 0 obj << /Type /Catalog >> endobj\n%%EOF\n".repeat(40);
    let json_bytes = br#"{"document":"Declaracao","status":"signed","valid":true}"#.repeat(80);
    let mut rng = XorShift(0xDEAD_BEEF_CAFE_BABE);
    let incompressible_txt = rng.bytes(4_096);

    let build = || {
        let mut writer = ZipWriter::new();
        writer.add_entry(PT_DECLARACAO_PDF, &pdf_bytes);
        writer.add_entry("manifesto.json", &json_bytes);
        writer.add_entry("noise.txt", &incompressible_txt);
        writer.add_entry("contrato.pdf", &pdf_bytes);
        writer.add_entry("contrato.pdf", &pdf_bytes);
        writer.add_entry("contrato.pdf", &pdf_bytes);
        writer.finish().unwrap()
    };

    let first = build();
    let second = build();
    assert_eq!(first, second);
    assert_eq!(first.len(), first.capacity());

    let archive = read_zip(&first).unwrap();
    assert_eq!(archive.len(), 6);

    let pdf_meta = archive.entry(0).unwrap();
    assert_eq!(pdf_meta.name(), PT_DECLARACAO_PDF);
    assert_eq!(pdf_meta.method(), CompressionMethod::Store);
    assert!(pdf_meta.is_utf8());
    assert_eq!(archive.read_entry(0).unwrap(), pdf_bytes);

    let json_meta = archive.entry(1).unwrap();
    assert_eq!(json_meta.name(), "manifesto.json");
    assert_eq!(json_meta.method(), CompressionMethod::Deflate);
    assert!(json_meta.compressed_size() < json_meta.uncompressed_size());
    assert_eq!(archive.read_entry(1).unwrap(), json_bytes);

    let noise_meta = archive.entry(2).unwrap();
    assert_eq!(noise_meta.name(), "noise.txt");
    assert_eq!(noise_meta.method(), CompressionMethod::Store);
    assert_eq!(archive.read_entry(2).unwrap(), incompressible_txt);

    assert_eq!(archive.entry(3).unwrap().name(), "contrato.pdf");
    assert_eq!(archive.entry(4).unwrap().name(), "contrato (2).pdf");
    assert_eq!(archive.entry(5).unwrap().name(), "contrato (3).pdf");
}

#[test]
fn fifty_five_pdf_archive_uses_single_exact_allocation() {
    let mut payloads: Vec<(String, Vec<u8>)> = Vec::with_capacity(55);
    for index in 1..=55_u32 {
        let name = format!("lote/Declara\u{e7}\u{e3}o_Documento_N\u{ba}{index:02}.pdf");
        let content = format!("%PDF-1.7\n% Documento {index}\n%%EOF\n")
            .repeat(64)
            .into_bytes();
        payloads.push((name, content));
    }

    let inputs: Vec<ZipEntryInput<'_>> = payloads
        .iter()
        .map(|(name, bytes)| ZipEntryInput::new(name, bytes))
        .collect();
    let archive_bytes = write_zip(&inputs).unwrap();

    assert_eq!(archive_bytes.len(), archive_bytes.capacity());

    let archive = read_zip(&archive_bytes).unwrap();
    assert_eq!(archive.len(), 55);
    for (index, (expected_name, expected_bytes)) in payloads.iter().enumerate() {
        let meta = archive.entry(index).unwrap();
        assert_eq!(meta.name(), expected_name);
        assert_eq!(meta.method(), CompressionMethod::Store);
        assert_eq!(archive.read_entry(index).unwrap(), *expected_bytes);
    }
}

#[test]
fn zip64_threshold_boundaries_and_binary_layout() {
    assert!(!needs_zip64_u32(
        u64::from(u32::MAX).saturating_sub(1),
        Zip64Policy::Auto
    ));
    assert!(needs_zip64_u32(u64::from(u32::MAX), Zip64Policy::Auto));
    assert!(needs_zip64_u32(0, Zip64Policy::Force));

    assert!(!needs_zip64_eocd(
        u64::from(u16::MAX).saturating_sub(1),
        100,
        100,
        Zip64Policy::Auto
    ));
    assert!(needs_zip64_eocd(
        u64::from(u16::MAX),
        100,
        100,
        Zip64Policy::Auto
    ));
    assert!(needs_zip64_eocd(
        1,
        u64::from(u32::MAX),
        100,
        Zip64Policy::Auto
    ));
    assert!(needs_zip64_eocd(
        1,
        100,
        u64::from(u32::MAX),
        Zip64Policy::Auto
    ));
    assert!(needs_zip64_eocd(0, 0, 0, Zip64Policy::Force));

    let text = b"ZIP64 payload verification content\n".repeat(120);
    let pdf = b"%PDF-1.7\n%%EOF\n".to_vec();
    let entries = [
        ZipEntryInput::new(PT_RELATORIO_ZIP64_PDF, &pdf).with_compression(CompressionMode::Store),
        ZipEntryInput::new("dados.json", &text).with_compression(CompressionMode::Deflate),
    ];
    let options = ZipWriteOptions {
        force_zip64: true,
        ..ZipWriteOptions::default()
    };
    let zip64_bytes = write_zip_with_options(&entries, options).unwrap();
    assert_eq!(zip64_bytes.len(), zip64_bytes.capacity());

    let eocd_start = zip64_bytes.len().saturating_sub(22);
    let locator_start = eocd_start.saturating_sub(20);
    let zip64_eocd_start = locator_start.saturating_sub(56);

    assert_eq!(
        u32::from_le_bytes(
            zip64_bytes[eocd_start..eocd_start.saturating_add(4)]
                .try_into()
                .unwrap()
        ),
        EOCD_SIGNATURE
    );
    assert_eq!(
        u16::from_le_bytes(
            zip64_bytes[eocd_start.saturating_add(10)..eocd_start.saturating_add(12)]
                .try_into()
                .unwrap()
        ),
        u16::MAX
    );
    assert_eq!(
        u32::from_le_bytes(
            zip64_bytes[eocd_start.saturating_add(12)..eocd_start.saturating_add(16)]
                .try_into()
                .unwrap()
        ),
        u32::MAX
    );
    assert_eq!(
        u32::from_le_bytes(
            zip64_bytes[eocd_start.saturating_add(16)..eocd_start.saturating_add(20)]
                .try_into()
                .unwrap()
        ),
        u32::MAX
    );
    assert_eq!(
        u32::from_le_bytes(
            zip64_bytes[locator_start..locator_start.saturating_add(4)]
                .try_into()
                .unwrap()
        ),
        ZIP64_LOCATOR_SIGNATURE
    );
    assert_eq!(
        u32::from_le_bytes(
            zip64_bytes[zip64_eocd_start..zip64_eocd_start.saturating_add(4)]
                .try_into()
                .unwrap()
        ),
        ZIP64_EOCD_SIGNATURE
    );

    let lfh_name_len = usize::from(u16::from_le_bytes(zip64_bytes[26..28].try_into().unwrap()));
    let lfh_extra_len = usize::from(u16::from_le_bytes(zip64_bytes[28..30].try_into().unwrap()));
    assert_eq!(lfh_extra_len, 20);
    let extra_offset = 30_usize.saturating_add(lfh_name_len);
    assert_eq!(
        u16::from_le_bytes(
            zip64_bytes[extra_offset..extra_offset.saturating_add(2)]
                .try_into()
                .unwrap()
        ),
        ZIP64_EXTRA_ID
    );

    let parsed = read_zip(&zip64_bytes).unwrap();
    assert!(parsed.is_zip64());
    assert_eq!(parsed.len(), 2);
    assert_eq!(parsed.read_by_name(PT_RELATORIO_ZIP64_PDF).unwrap(), pdf);
    assert_eq!(parsed.read_by_name("dados.json").unwrap(), text);
}

#[test]
fn reader_rejects_zip_slip_and_unsafe_paths() {
    let malicious_paths: &[&[u8]] = &[
        b"../etc/passwd",
        b"a/../../b",
        b"/abs/path.txt",
        b"C:\\win\\system32\\cmd.exe",
        b"C:/win/file.txt",
        b"dir\\sub\\file.txt",
        b"bad\0name.txt",
        b"ctrl\nname.txt",
        b"./hidden.txt",
        b"dir//double.txt",
        b"/",
    ];

    for &bad_path in malicious_paths {
        let zip = build_raw_zip(&[RawEntrySpec::stored(bad_path, b"payload")]);
        let err = read_zip(&zip).unwrap_err();
        assert_eq!(
            err.code(),
            ZipErrorCode::UnsafePath,
            "path {bad_path:?} returned {err:?}"
        );
    }

    let empty_name_zip = build_raw_zip(&[RawEntrySpec::stored(b"", b"payload")]);
    assert_eq!(
        read_zip(&empty_name_zip).unwrap_err().code(),
        ZipErrorCode::InvalidPath
    );
}

#[test]
fn reader_defeats_zip_bombs_and_enforces_limits() {
    let four_megs = vec![0_u8; 4_usize.saturating_mul(1024).saturating_mul(1024)];
    let bomb_zip = write_zip(&[
        ZipEntryInput::new("bomb.txt", &four_megs).with_compression(CompressionMode::Deflate)
    ])
    .unwrap();
    assert!(bomb_zip.len() < 10_000);

    let ratio_err = read_zip(&bomb_zip).unwrap_err();
    assert_eq!(ratio_err.code(), ZipErrorCode::CompressionRatioExceeded);

    let tight_total = ZipLimits {
        max_compression_ratio: None,
        max_total_uncompressed_bytes: 1_000_000,
        ..ZipLimits::default()
    };
    assert_eq!(
        read_zip_with_limits(&bomb_zip, tight_total)
            .unwrap_err()
            .code(),
        ZipErrorCode::LimitExceeded
    );

    let tight_entry = ZipLimits {
        max_compression_ratio: None,
        max_entry_uncompressed_bytes: 1_000_000,
        ..ZipLimits::default()
    };
    assert_eq!(
        read_zip_with_limits(&bomb_zip, tight_entry)
            .unwrap_err()
            .code(),
        ZipErrorCode::LimitExceeded
    );

    let deflated_big = deflate_raw(&vec![b'A'; 200_000]);
    let forged_small_header = build_raw_zip(&[RawEntrySpec {
        compressed_size: u32::try_from(deflated_big.len()).unwrap(),
        crc: crc32(&vec![b'A'; 200_000]),
        flags: FLAG_UTF8,
        lfh_compressed_size: None,
        lfh_crc: None,
        lfh_name: None,
        lfh_uncompressed_size: None,
        local_offset_override: None,
        method: 8,
        name: b"forged.txt",
        payload: &deflated_big,
        uncompressed_size: 100,
    }]);
    let opened = read_zip(&forged_small_header).unwrap();
    assert_eq!(
        opened.read_entry(0).unwrap_err().code(),
        ZipErrorCode::LimitExceeded
    );

    let chunk = vec![b'x'; 500];
    let multi = write_zip(&[
        ZipEntryInput::new("a.pdf", &chunk),
        ZipEntryInput::new("b.pdf", &chunk),
        ZipEntryInput::new("c.pdf", &chunk),
    ])
    .unwrap();
    let cap_two_entries = ZipLimits {
        max_entries: 2,
        ..ZipLimits::default()
    };
    assert_eq!(
        read_zip_with_limits(&multi, cap_two_entries)
            .unwrap_err()
            .code(),
        ZipErrorCode::LimitExceeded
    );
    let cap_total = ZipLimits {
        max_total_uncompressed_bytes: 1_200,
        ..ZipLimits::default()
    };
    assert_eq!(
        read_zip_with_limits(&multi, cap_total).unwrap_err().code(),
        ZipErrorCode::LimitExceeded
    );
    let cap_path = ZipLimits {
        max_path_bytes: 3,
        ..ZipLimits::default()
    };
    assert_eq!(
        read_zip_with_limits(&multi, cap_path).unwrap_err().code(),
        ZipErrorCode::LimitExceeded
    );
}

#[test]
fn reader_rejects_truncation_crc_and_size_mismatches() {
    assert_eq!(
        read_zip(b"").unwrap_err().code(),
        ZipErrorCode::TruncatedArchive
    );
    assert_eq!(
        read_zip(b"not a zip").unwrap_err().code(),
        ZipErrorCode::TruncatedArchive
    );

    let valid = write_zip(&[ZipEntryInput::new("a.pdf", b"hello world")]).unwrap();
    assert_eq!(
        read_zip(&valid[..valid.len().saturating_sub(5)])
            .unwrap_err()
            .code(),
        ZipErrorCode::InvalidEocd
    );

    let bad_crc_store = build_raw_zip(&[RawEntrySpec {
        crc: 0xDEAD_BEEF,
        ..RawEntrySpec::stored(b"bad.pdf", b"hello world")
    }]);
    let opened_store = read_zip(&bad_crc_store).unwrap();
    assert_eq!(
        opened_store.read_entry(0).unwrap_err().code(),
        ZipErrorCode::CrcMismatch
    );

    let payload = b"compressible hello world ".repeat(20);
    let deflated = deflate_raw(&payload);
    let bad_crc_deflate = build_raw_zip(&[RawEntrySpec {
        compressed_size: u32::try_from(deflated.len()).unwrap(),
        crc: crc32(&payload) ^ 1,
        flags: FLAG_UTF8,
        lfh_compressed_size: None,
        lfh_crc: None,
        lfh_name: None,
        lfh_uncompressed_size: None,
        local_offset_override: None,
        method: 8,
        name: b"bad.txt",
        payload: &deflated,
        uncompressed_size: u32::try_from(payload.len()).unwrap(),
    }]);
    let opened_deflate = read_zip(&bad_crc_deflate).unwrap();
    assert_eq!(
        opened_deflate.read_entry(0).unwrap_err().code(),
        ZipErrorCode::CrcMismatch
    );

    let wrong_uncomp_deflate = build_raw_zip(&[RawEntrySpec {
        compressed_size: u32::try_from(deflated.len()).unwrap(),
        crc: crc32(&payload),
        flags: FLAG_UTF8,
        lfh_compressed_size: None,
        lfh_crc: None,
        lfh_name: None,
        lfh_uncompressed_size: None,
        local_offset_override: None,
        method: 8,
        name: b"short.txt",
        payload: &deflated,
        uncompressed_size: u32::try_from(payload.len().saturating_add(10)).unwrap(),
    }]);
    let opened_short = read_zip(&wrong_uncomp_deflate).unwrap();
    assert_eq!(
        opened_short.read_entry(0).unwrap_err().code(),
        ZipErrorCode::SizeMismatch
    );
}

#[test]
fn reader_rejects_overlaps_encryption_unsupported_methods_and_bad_zip64() {
    let unsupported_method = build_raw_zip(&[RawEntrySpec {
        method: 12,
        ..RawEntrySpec::stored(b"bzip.dat", b"data")
    }]);
    assert_eq!(
        read_zip(&unsupported_method).unwrap_err().code(),
        ZipErrorCode::UnsupportedCompression
    );

    let encrypted = build_raw_zip(&[RawEntrySpec {
        flags: FLAG_UTF8 | 0x0001,
        ..RawEntrySpec::stored(b"secret.pdf", b"data")
    }]);
    assert_eq!(
        read_zip(&encrypted).unwrap_err().code(),
        ZipErrorCode::EncryptedEntry
    );

    let duplicate_names = build_raw_zip(&[
        RawEntrySpec::stored(b"dup.pdf", b"first"),
        RawEntrySpec::stored(b"DUP.PDF", b"second"),
    ]);
    assert_eq!(
        read_zip(&duplicate_names).unwrap_err().code(),
        ZipErrorCode::DuplicateEntry
    );

    let same_name_overlap = build_raw_zip(&[
        RawEntrySpec::stored(b"shared.pdf", b"overlap payload"),
        RawEntrySpec {
            local_offset_override: Some(0),
            ..RawEntrySpec::stored(b"shared.pdf", b"overlap payload")
        },
    ]);
    let allow_dups = ZipLimits {
        reject_duplicate_names: false,
        ..ZipLimits::default()
    };
    assert_eq!(
        read_zip_with_limits(&same_name_overlap, allow_dups)
            .unwrap_err()
            .code(),
        ZipErrorCode::OverlappingEntries
    );

    let lfh_name_mismatch = build_raw_zip(&[RawEntrySpec {
        lfh_name: Some(b"evil.pdf"),
        ..RawEntrySpec::stored(b"innocent.pdf", b"data")
    }]);
    assert_eq!(
        read_zip(&lfh_name_mismatch).unwrap_err().code(),
        ZipErrorCode::InvalidLocalHeader
    );

    let mut missing_zip64 = write_zip(&[]).unwrap();
    let eocd_len = missing_zip64.len();
    missing_zip64[eocd_len.saturating_sub(12)..eocd_len.saturating_sub(10)]
        .copy_from_slice(&u16::MAX.to_le_bytes());
    assert_eq!(
        read_zip(&missing_zip64).unwrap_err().code(),
        ZipErrorCode::InvalidZip64
    );
}

#[cfg(not(target_arch = "wasm32"))]
fn python3_available() -> bool {
    use std::process::Command;

    matches!(
        Command::new("python3").arg("--version").output(),
        Ok(output) if output.status.success()
    )
}

#[cfg(not(target_arch = "wasm32"))]
#[test]
fn python_zipfile_verifies_our_archives() {
    use std::io::Write as _;
    use std::process::{Command, Stdio};

    if !python3_available() {
        return;
    }

    let pdf_bytes = b"%PDF-1.7\n1 0 obj << /Type /Catalog >> endobj\n%%EOF\n".repeat(25);
    let json_bytes = br#"{"titulo":"Declaracao","itens":[1,2,3,4,5]}"#.repeat(60);
    let md_bytes = "# Relat\u{f3}rio T\u{e9}cnico\n\nConte\u{fa}do assinado com ICP-Brasil.\n"
        .repeat(40)
        .into_bytes();

    let mut standard_writer = ZipWriter::with_options(ZipWriteOptions {
        modified: DosDateTime::new(2026, 7, 4, 12, 34, 56).unwrap(),
        ..ZipWriteOptions::default()
    });
    standard_writer.add_entry(PT_DECLARACAO_PDF, &pdf_bytes);
    standard_writer.add_entry("manifesto.json", &json_bytes);
    standard_writer.add_entry("notas/resumo.md", &md_bytes);
    standard_writer.add_entry("contrato.pdf", &pdf_bytes);
    standard_writer.add_entry("contrato.pdf", &pdf_bytes);
    standard_writer.add_entry("vazio.txt", b"");
    let standard_zip = standard_writer.finish().unwrap();

    let mut zip64_writer = ZipWriter::with_options(ZipWriteOptions {
        force_zip64: true,
        modified: DosDateTime::new(2026, 7, 4, 12, 34, 56).unwrap(),
        ..ZipWriteOptions::default()
    });
    zip64_writer.add_entry(PT_ZIP64_PDF, &pdf_bytes);
    zip64_writer.add_entry("relatorio.json", &json_bytes);
    let zip64_archive = zip64_writer.finish().unwrap();

    let empty_zip = write_zip(&[]).unwrap();

    let verify_script = concat!(
        "import io, sys, zipfile\n",
        "def verify(raw, expected):\n",
        "    with zipfile.ZipFile(io.BytesIO(raw), 'r') as zf:\n",
        "        bad = zf.testzip()\n",
        "        assert bad is None, f'testzip failed on {bad}'\n",
        "        names = zf.namelist()\n",
        "        assert names == list(expected.keys()), f'{names} != {list(expected.keys())}'\n",
        "        for name, expected_len in expected.items():\n",
        "            data = zf.read(name)\n",
        "            assert len(data) == expected_len, f'{name}: {len(data)} != {expected_len}'\n",
        "payload = sys.stdin.buffer.read()\n",
        "n1 = int.from_bytes(payload[0:4], 'little')\n",
        "n2 = int.from_bytes(payload[4:8], 'little')\n",
        "n3 = int.from_bytes(payload[8:12], 'little')\n",
        "z1 = payload[12:12+n1]\n",
        "z2 = payload[12+n1:12+n1+n2]\n",
        "z3 = payload[12+n1+n2:12+n1+n2+n3]\n",
        "verify(z1, {\n",
        "    sys.argv[4]: int(sys.argv[1]),\n",
        "    'manifesto.json': int(sys.argv[2]),\n",
        "    'notas/resumo.md': int(sys.argv[3]),\n",
        "    'contrato.pdf': int(sys.argv[1]),\n",
        "    'contrato (2).pdf': int(sys.argv[1]),\n",
        "    'vazio.txt': 0,\n",
        "})\n",
        "verify(z2, {\n",
        "    sys.argv[5]: int(sys.argv[1]),\n",
        "    'relatorio.json': int(sys.argv[2]),\n",
        "})\n",
        "verify(z3, {})\n",
    );

    let mut stdin_buf = Vec::new();
    stdin_buf.extend_from_slice(&u32::try_from(standard_zip.len()).unwrap().to_le_bytes());
    stdin_buf.extend_from_slice(&u32::try_from(zip64_archive.len()).unwrap().to_le_bytes());
    stdin_buf.extend_from_slice(&u32::try_from(empty_zip.len()).unwrap().to_le_bytes());
    stdin_buf.extend_from_slice(&standard_zip);
    stdin_buf.extend_from_slice(&zip64_archive);
    stdin_buf.extend_from_slice(&empty_zip);

    let mut child = Command::new("python3")
        .arg("-c")
        .arg(verify_script)
        .arg(pdf_bytes.len().to_string())
        .arg(json_bytes.len().to_string())
        .arg(md_bytes.len().to_string())
        .arg(PT_DECLARACAO_PDF)
        .arg(PT_ZIP64_PDF)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    child.stdin.as_mut().unwrap().write_all(&stdin_buf).unwrap();
    let output = child.wait_with_output().unwrap();
    assert!(
        output.status.success(),
        "python verify failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
}

#[cfg(not(target_arch = "wasm32"))]
#[test]
fn reader_opens_python_zipfile_archives() {
    use std::process::Command;

    if !python3_available() {
        return;
    }

    let create_script = concat!(
        "import io, sys, zipfile\n",
        "buf = io.BytesIO()\n",
        "with zipfile.ZipFile(buf, 'w', compression=zipfile.ZIP_DEFLATED) as zf:\n",
        "    zf.comment = b'Created by Python zipfile'\n",
        "    zf.writestr('docs/', b'')\n",
        "    zf.writestr(sys.argv[1], b'%PDF-1.7\\nPython PDF\\n%%EOF\\n' * 10, compress_type=zipfile.ZIP_STORED)\n",
        "    zf.writestr('dados/relatorio.json', (b'{\"ok\":true,\"item\":\"assinatura\"}\\n' * 80), compress_type=zipfile.ZIP_DEFLATED)\n",
        "    zf.writestr('empty_deflated.txt', b'', compress_type=zipfile.ZIP_DEFLATED)\n",
        "buf64 = io.BytesIO()\n",
        "with zipfile.ZipFile(buf64, 'w', compression=zipfile.ZIP_DEFLATED) as zf:\n",
        "    with zf.open('zip64_stream.txt', 'w', force_zip64=True) as handle:\n",
        "        handle.write(b'streamed zip64 with data descriptor\\n' * 50)\n",
        "b1 = buf.getvalue()\n",
        "b2 = buf64.getvalue()\n",
        "sys.stdout.buffer.write(len(b1).to_bytes(4, 'little'))\n",
        "sys.stdout.buffer.write(len(b2).to_bytes(4, 'little'))\n",
        "sys.stdout.buffer.write(b1)\n",
        "sys.stdout.buffer.write(b2)\n",
    );

    let created = Command::new("python3")
        .arg("-c")
        .arg(create_script)
        .arg(PT_PYTHON_PDF)
        .output()
        .unwrap();
    assert!(
        created.status.success(),
        "python create failed: {}",
        String::from_utf8_lossy(&created.stderr)
    );

    let raw = created.stdout;
    let len1 = usize::try_from(u32::from_le_bytes(raw[0..4].try_into().unwrap())).unwrap();
    let len2 = usize::try_from(u32::from_le_bytes(raw[4..8].try_into().unwrap())).unwrap();
    let py_std = &raw[8..8_usize.saturating_add(len1)];
    let py_zip64 =
        &raw[8_usize.saturating_add(len1)..8_usize.saturating_add(len1).saturating_add(len2)];

    let parsed_std = ZipArchive::open(py_std, ZipLimits::default()).unwrap();
    assert_eq!(parsed_std.len(), 4);
    assert!(parsed_std.entry(0).unwrap().is_dir());
    assert_eq!(parsed_std.read_by_name("docs/").unwrap(), b"");
    assert_eq!(
        parsed_std.read_by_name(PT_PYTHON_PDF).unwrap(),
        b"%PDF-1.7\nPython PDF\n%%EOF\n".repeat(10)
    );
    assert_eq!(
        parsed_std.read_by_name("dados/relatorio.json").unwrap(),
        b"{\"ok\":true,\"item\":\"assinatura\"}\n".repeat(80)
    );
    assert_eq!(parsed_std.read_by_name("empty_deflated.txt").unwrap(), b"");

    let parsed_zip64 = ZipArchive::open(py_zip64, ZipLimits::default()).unwrap();
    assert_eq!(parsed_zip64.len(), 1);
    assert_eq!(
        parsed_zip64.read_by_name("zip64_stream.txt").unwrap(),
        b"streamed zip64 with data descriptor\n".repeat(50)
    );
}

#[test]
fn reader_rejects_fifield_overlapping_local_header_zip_bomb_before_inflating() {
    let kernel_plain = vec![0x61_u8; 0x0001_0000];
    let kernel_zip = write_zip(&[
        ZipEntryInput::new("k.txt", &kernel_plain).with_compression(CompressionMode::Deflate)
    ])
    .unwrap();
    let kernel_archive = ZipArchive::open(&kernel_zip, ZipLimits::default()).unwrap();
    let kernel_meta = kernel_archive.entry(0).unwrap();
    let kernel_data_start = 30_usize.saturating_add(kernel_meta.name().len());
    let kernel_comp_len = usize::try_from(kernel_meta.compressed_size()).unwrap();
    let kernel_deflate = &kernel_zip[kernel_data_start..kernel_data_start + kernel_comp_len];

    let file_count = 8_usize;
    let names: Vec<String> = (0..file_count)
        .map(|idx| format!("f{idx:02}.txt"))
        .collect();
    let lfh_sizes: Vec<usize> = names
        .iter()
        .map(|name| 30_usize.saturating_add(name.len()))
        .collect();

    let mut offsets = Vec::with_capacity(file_count);
    let mut cursor = 0_usize;
    for (idx, &size) in lfh_sizes.iter().enumerate() {
        offsets.push(cursor);
        cursor = cursor.saturating_add(size);
        if idx + 1 < file_count {
            cursor = cursor.saturating_add(5);
        }
    }
    let kernel_offset = cursor;
    let data_end = kernel_offset.saturating_add(kernel_deflate.len());

    let mut body = Vec::with_capacity(data_end);
    let mut comp_sizes = Vec::with_capacity(file_count);
    let mut uncomp_sizes = Vec::with_capacity(file_count);
    let mut crcs = Vec::with_capacity(file_count);

    for idx in 0..file_count {
        let data_start = offsets[idx].saturating_add(lfh_sizes[idx]);
        let comp_size = data_end.saturating_sub(data_start);
        comp_sizes.push(comp_size);
        let quoted_bytes: usize = ((idx + 1)..file_count)
            .map(|next_idx| lfh_sizes[next_idx])
            .sum();
        uncomp_sizes.push(quoted_bytes.saturating_add(kernel_plain.len()));
        crcs.push(kernel_meta.crc32());
    }

    for idx in 0..file_count {
        let name = names[idx].as_bytes();
        body.extend_from_slice(&0x0403_4b50_u32.to_le_bytes());
        body.extend_from_slice(&20_u16.to_le_bytes());
        body.extend_from_slice(&0_u16.to_le_bytes());
        body.extend_from_slice(&8_u16.to_le_bytes());
        body.extend_from_slice(&0_u16.to_le_bytes());
        body.extend_from_slice(&0_u16.to_le_bytes());
        body.extend_from_slice(&crcs[idx].to_le_bytes());
        body.extend_from_slice(&u32::try_from(comp_sizes[idx]).unwrap().to_le_bytes());
        body.extend_from_slice(&u32::try_from(uncomp_sizes[idx]).unwrap().to_le_bytes());
        body.extend_from_slice(&u16::try_from(name.len()).unwrap().to_le_bytes());
        body.extend_from_slice(&0_u16.to_le_bytes());
        body.extend_from_slice(name);
        if idx + 1 < file_count {
            let quote_len = u16::try_from(lfh_sizes[idx + 1]).unwrap();
            let nlen = !quote_len;
            body.push(0x00);
            body.extend_from_slice(&quote_len.to_le_bytes());
            body.extend_from_slice(&nlen.to_le_bytes());
        }
    }
    body.extend_from_slice(kernel_deflate);
    assert_eq!(body.len(), data_end);

    let cd_offset = body.len();
    for idx in 0..file_count {
        let name = names[idx].as_bytes();
        body.extend_from_slice(&0x0201_4b50_u32.to_le_bytes());
        body.extend_from_slice(&20_u16.to_le_bytes());
        body.extend_from_slice(&20_u16.to_le_bytes());
        body.extend_from_slice(&0_u16.to_le_bytes());
        body.extend_from_slice(&8_u16.to_le_bytes());
        body.extend_from_slice(&0_u16.to_le_bytes());
        body.extend_from_slice(&0_u16.to_le_bytes());
        body.extend_from_slice(&crcs[idx].to_le_bytes());
        body.extend_from_slice(&u32::try_from(comp_sizes[idx]).unwrap().to_le_bytes());
        body.extend_from_slice(&u32::try_from(uncomp_sizes[idx]).unwrap().to_le_bytes());
        body.extend_from_slice(&u16::try_from(name.len()).unwrap().to_le_bytes());
        body.extend_from_slice(&0_u16.to_le_bytes());
        body.extend_from_slice(&0_u16.to_le_bytes());
        body.extend_from_slice(&0_u16.to_le_bytes());
        body.extend_from_slice(&0_u16.to_le_bytes());
        body.extend_from_slice(&0_u32.to_le_bytes());
        body.extend_from_slice(&u32::try_from(offsets[idx]).unwrap().to_le_bytes());
        body.extend_from_slice(name);
    }
    let cd_size = body.len().saturating_sub(cd_offset);
    body.extend_from_slice(&0x0605_4b50_u32.to_le_bytes());
    body.extend_from_slice(&0_u16.to_le_bytes());
    body.extend_from_slice(&0_u16.to_le_bytes());
    body.extend_from_slice(&u16::try_from(file_count).unwrap().to_le_bytes());
    body.extend_from_slice(&u16::try_from(file_count).unwrap().to_le_bytes());
    body.extend_from_slice(&u32::try_from(cd_size).unwrap().to_le_bytes());
    body.extend_from_slice(&u32::try_from(cd_offset).unwrap().to_le_bytes());
    body.extend_from_slice(&0_u16.to_le_bytes());

    let permissive = ZipLimits {
        max_compression_ratio: None,
        max_entry_uncompressed_bytes: u64::MAX,
        max_total_uncompressed_bytes: u64::MAX,
        ..ZipLimits::default()
    };
    let err = ZipArchive::open(&body, permissive).unwrap_err();
    assert_eq!(err.code(), ZipErrorCode::OverlappingEntries);
}

fn build_zip_with_extra(
    raw_name: &[u8],
    payload: &[u8],
    flags: u16,
    version_made_by: u16,
    cd_extra: &[u8],
) -> Vec<u8> {
    let mut out = Vec::new();
    let checksum = crc32(payload);
    let size = u32::try_from(payload.len()).unwrap();
    out.extend_from_slice(&LFH_SIGNATURE.to_le_bytes());
    out.extend_from_slice(&20_u16.to_le_bytes());
    out.extend_from_slice(&flags.to_le_bytes());
    out.extend_from_slice(&0_u16.to_le_bytes());
    out.extend_from_slice(&0_u16.to_le_bytes());
    out.extend_from_slice(&0x0021_u16.to_le_bytes());
    out.extend_from_slice(&checksum.to_le_bytes());
    out.extend_from_slice(&size.to_le_bytes());
    out.extend_from_slice(&size.to_le_bytes());
    out.extend_from_slice(&u16::try_from(raw_name.len()).unwrap().to_le_bytes());
    out.extend_from_slice(&0_u16.to_le_bytes());
    out.extend_from_slice(raw_name);
    out.extend_from_slice(payload);

    let cd_offset = u32::try_from(out.len()).unwrap();
    out.extend_from_slice(&CDFH_SIGNATURE.to_le_bytes());
    out.extend_from_slice(&version_made_by.to_le_bytes());
    out.extend_from_slice(&20_u16.to_le_bytes());
    out.extend_from_slice(&flags.to_le_bytes());
    out.extend_from_slice(&0_u16.to_le_bytes());
    out.extend_from_slice(&0_u16.to_le_bytes());
    out.extend_from_slice(&0x0021_u16.to_le_bytes());
    out.extend_from_slice(&checksum.to_le_bytes());
    out.extend_from_slice(&size.to_le_bytes());
    out.extend_from_slice(&size.to_le_bytes());
    out.extend_from_slice(&u16::try_from(raw_name.len()).unwrap().to_le_bytes());
    out.extend_from_slice(&u16::try_from(cd_extra.len()).unwrap().to_le_bytes());
    out.extend_from_slice(&0_u16.to_le_bytes());
    out.extend_from_slice(&0_u16.to_le_bytes());
    out.extend_from_slice(&0_u16.to_le_bytes());
    out.extend_from_slice(&0_u32.to_le_bytes());
    out.extend_from_slice(&0_u32.to_le_bytes());
    out.extend_from_slice(raw_name);
    out.extend_from_slice(cd_extra);
    let cd_size = u32::try_from(out.len()).unwrap().saturating_sub(cd_offset);

    out.extend_from_slice(&EOCD_SIGNATURE.to_le_bytes());
    out.extend_from_slice(&0_u16.to_le_bytes());
    out.extend_from_slice(&0_u16.to_le_bytes());
    out.extend_from_slice(&1_u16.to_le_bytes());
    out.extend_from_slice(&1_u16.to_le_bytes());
    out.extend_from_slice(&cd_size.to_le_bytes());
    out.extend_from_slice(&cd_offset.to_le_bytes());
    out.extend_from_slice(&0_u16.to_le_bytes());
    out
}

fn build_unicode_path_extra(unicode_name: &str, name_crc: u32) -> Vec<u8> {
    let unicode_bytes = unicode_name.as_bytes();
    let data_size = u16::try_from(5_usize.saturating_add(unicode_bytes.len())).unwrap();
    let mut extra = Vec::with_capacity(4_usize.saturating_add(usize::from(data_size)));
    extra.extend_from_slice(&0x7075_u16.to_le_bytes());
    extra.extend_from_slice(&data_size.to_le_bytes());
    extra.push(1);
    extra.extend_from_slice(&name_crc.to_le_bytes());
    extra.extend_from_slice(unicode_bytes);
    extra
}

#[test]
fn reader_decodes_cp850_windows_filenames_and_prefers_verified_info_zip_unicode_path() {
    let cp850_termo = b"Termo de Refer\x88ncia.pdf";
    let windows_zip = build_zip_with_extra(cp850_termo, b"%PDF-termo", 0, 0x0014, &[]);
    let parsed = read_zip(&windows_zip).unwrap();
    assert!(!parsed.is_recovered());
    assert_eq!(
        parsed.entry(0).unwrap().name(),
        "Termo de Refer\u{ea}ncia.pdf"
    );
    assert_eq!(
        parsed.read_by_name("Termo de Refer\u{ea}ncia.pdf").unwrap(),
        b"%PDF-termo"
    );

    let cp850_pt = b"Declara\x87\xc6o_\xe0rg\xc6o_N\xa701.pdf";
    let ntfs_zip = build_zip_with_extra(cp850_pt, b"%PDF-ntfs", 0, 0x0A14, &[]);
    let parsed_ntfs = read_zip(&ntfs_zip).unwrap();
    assert_eq!(
        parsed_ntfs.entry(0).unwrap().name(),
        "Declara\u{e7}\u{e3}o_\u{d3}rg\u{e3}o_N\u{ba}01.pdf"
    );

    let unix_utf8_name = "Termo de Refer\u{ea}ncia.pdf".as_bytes();
    let unix_zip = build_zip_with_extra(unix_utf8_name, b"%PDF-unix", 0, 0x0314, &[]);
    let parsed_unix = read_zip(&unix_zip).unwrap();
    assert_eq!(
        parsed_unix.entry(0).unwrap().name(),
        "Termo de Refer\u{ea}ncia.pdf"
    );

    let verified_extra = build_unicode_path_extra(
        "Termo de Refer\u{ea}ncia \u{2014} Edital.pdf",
        crc32(cp850_termo),
    );
    let unicode_extra_zip =
        build_zip_with_extra(cp850_termo, b"%PDF-unicode", 0, 0x0014, &verified_extra);
    let parsed_unicode = read_zip(&unicode_extra_zip).unwrap();
    assert_eq!(
        parsed_unicode.entry(0).unwrap().name(),
        "Termo de Refer\u{ea}ncia \u{2014} Edital.pdf"
    );

    let bad_crc_extra =
        build_unicode_path_extra("Ignored Because CRC Mismatch.pdf", crc32(cp850_termo) ^ 1);
    let fallback_zip =
        build_zip_with_extra(cp850_termo, b"%PDF-fallback", 0, 0x0014, &bad_crc_extra);
    let parsed_fallback = read_zip(&fallback_zip).unwrap();
    assert_eq!(
        parsed_fallback.entry(0).unwrap().name(),
        "Termo de Refer\u{ea}ncia.pdf"
    );
}

#[test]
fn junk_path_filter_catches_macos_metadata_without_false_positives() {
    assert!(is_archive_junk_path("__MACOSX/"));
    assert!(is_archive_junk_path("__MACOSX/Termo.pdf"));
    assert!(is_archive_junk_path("anexos/__MACOSX/._Termo.pdf"));
    assert!(is_archive_junk_path("._Termo.pdf"));
    assert!(is_archive_junk_path("anexos/._Termo.pdf"));
    assert!(is_archive_junk_path(".DS_Store"));
    assert!(is_archive_junk_path("anexos/.DS_Store"));
    assert!(is_archive_junk_path("anexos\\.DS_Store"));

    assert!(!is_archive_junk_path("relatorio._final.docx"));
    assert!(!is_archive_junk_path("v1._anexo.pdf"));
    assert!(!is_archive_junk_path("anexos/v1._anexo.pdf"));
    assert!(!is_archive_junk_path("Termo de Refer\u{ea}ncia.pdf"));
    assert!(!is_archive_junk_path("anexos/.DS_Store.bak"));
    assert!(!is_archive_junk_path("my__MACOSX_notes.txt"));
}

#[test]
fn read_zip_recovering_recovers_complete_verified_entries_from_truncated_downloads() {
    let first_payload = b"%PDF-1.7 edital completo\n".repeat(40);
    let second_payload = b"planilha de precos licitei\n".repeat(60);
    let third_payload = b"anexo truncado durante o download do portal\n".repeat(80);
    let intact = write_zip(&[
        ZipEntryInput::new("edital.pdf", &first_payload).with_compression(CompressionMode::Store),
        ZipEntryInput::new("planilha.csv", &second_payload)
            .with_compression(CompressionMode::Deflate),
        ZipEntryInput::new("anexo_truncado.txt", &third_payload)
            .with_compression(CompressionMode::Store),
    ])
    .unwrap();

    let intact_opened = read_zip_recovering(&intact).unwrap();
    assert!(!intact_opened.is_recovered());
    assert_eq!(intact_opened.len(), 3);

    let full_archive = read_zip(&intact).unwrap();
    let third_offset =
        usize::try_from(full_archive.entry(2).unwrap().local_header_offset()).unwrap();
    let cut_mid_third = third_offset.saturating_add(45);
    let truncated = &intact[..cut_mid_third];

    assert_eq!(
        read_zip(truncated).unwrap_err().code(),
        ZipErrorCode::InvalidEocd
    );

    let recovered = read_zip_recovering(truncated).unwrap();
    assert!(recovered.is_recovered());
    assert_eq!(recovered.len(), 2);
    assert_eq!(recovered.read_by_name("edital.pdf").unwrap(), first_payload);
    assert_eq!(
        recovered.read_by_name("planilha.csv").unwrap(),
        second_payload
    );

    let encrypted_spec = RawEntrySpec {
        flags: FLAG_UTF8 | 0x0001,
        ..RawEntrySpec::stored(b"secret.pdf", b"ciphertext")
    };
    let with_encrypted = build_raw_zip(&[
        encrypted_spec,
        RawEntrySpec::stored(b"public.pdf", b"%PDF-public"),
    ]);
    let truncated_encrypted = &with_encrypted[..with_encrypted.len().saturating_sub(25)];
    let recovered_unencrypted = read_zip_recovering(truncated_encrypted).unwrap();
    assert!(recovered_unencrypted.is_recovered());
    assert_eq!(recovered_unencrypted.len(), 1);
    assert_eq!(
        recovered_unencrypted.read_by_name("public.pdf").unwrap(),
        b"%PDF-public"
    );

    let zero_complete = &intact[..20];
    assert_eq!(
        read_zip_recovering(zero_complete).unwrap_err().code(),
        ZipErrorCode::TruncatedArchive
    );

    let traversal_zip = build_raw_zip(&[RawEntrySpec::stored(b"../evil.pdf", b"evil")]);
    let truncated_traversal = &traversal_zip[..traversal_zip.len().saturating_sub(25)];
    assert_eq!(
        read_zip_recovering(truncated_traversal).unwrap_err().code(),
        ZipErrorCode::UnsafePath
    );

    let tight_limits = ZipLimits {
        max_entries: 1,
        ..ZipLimits::default()
    };
    assert_eq!(
        read_zip_recovering_with_limits(truncated, tight_limits)
            .unwrap_err()
            .code(),
        ZipErrorCode::LimitExceeded
    );
}

#[test]
fn reader_rejects_truncated_zip64_extra_as_invalid_zip64() {
    let payload = b"hello";
    let truncated_zip64_extra: [u8; 8] = [0x01, 0x00, 0x04, 0x00, 0x05, 0x00, 0x00, 0x00];
    let mut zip = build_zip_with_extra(
        b"trunc64.txt",
        payload,
        FLAG_UTF8,
        0x0314,
        &truncated_zip64_extra,
    );
    let cd_offset = zip
        .windows(4)
        .position(|window| window == CDFH_SIGNATURE.to_le_bytes())
        .unwrap();
    zip[cd_offset.saturating_add(24)..cd_offset.saturating_add(28)]
        .copy_from_slice(&u32::MAX.to_le_bytes());
    assert_eq!(
        read_zip(&zip).unwrap_err().code(),
        ZipErrorCode::InvalidZip64
    );
}

#[test]
fn reader_adversarial_zip64_unicode_traversal_overlapping_and_lying_sizes() {
    for evil_unicode in [
        "../escape.txt",
        "/etc/passwd",
        "sub/../../x",
        "nul\0byte.txt",
        "C:/win.txt",
    ] {
        let raw_name = b"innocent.txt";
        let extra = build_unicode_path_extra(evil_unicode, crc32(raw_name));
        let zip = build_zip_with_extra(raw_name, b"data", 0, 0x0014, &extra);
        assert_eq!(
            read_zip(&zip).unwrap_err().code(),
            ZipErrorCode::UnsafePath,
            "smuggled unicode path {evil_unicode:?} was not rejected"
        );
    }

    let make_zip64_truncated =
        |extra_body: &[u8], set_uncomp: bool, set_comp: bool, set_off: bool| {
            let mut extra = Vec::new();
            extra.extend_from_slice(&ZIP64_EXTRA_ID.to_le_bytes());
            extra.extend_from_slice(&u16::try_from(extra_body.len()).unwrap().to_le_bytes());
            extra.extend_from_slice(extra_body);
            let mut zip = build_zip_with_extra(b"z64.txt", b"hello", FLAG_UTF8, 0x0314, &extra);
            let cd = zip
                .windows(4)
                .position(|window| window == CDFH_SIGNATURE.to_le_bytes())
                .unwrap();
            if set_comp {
                zip[cd.saturating_add(20)..cd.saturating_add(24)]
                    .copy_from_slice(&u32::MAX.to_le_bytes());
            }
            if set_uncomp {
                zip[cd.saturating_add(24)..cd.saturating_add(28)]
                    .copy_from_slice(&u32::MAX.to_le_bytes());
            }
            if set_off {
                zip[cd.saturating_add(42)..cd.saturating_add(46)]
                    .copy_from_slice(&u32::MAX.to_le_bytes());
            }
            zip
        };

    assert_eq!(
        read_zip(&make_zip64_truncated(&[0_u8; 12], true, true, false))
            .unwrap_err()
            .code(),
        ZipErrorCode::InvalidZip64
    );
    assert_eq!(
        read_zip(&make_zip64_truncated(&[0_u8; 20], true, true, true))
            .unwrap_err()
            .code(),
        ZipErrorCode::InvalidZip64
    );

    let zero_comp_nonzero_uncomp = build_raw_zip(&[RawEntrySpec {
        compressed_size: 0,
        crc: 0,
        flags: FLAG_UTF8,
        lfh_compressed_size: None,
        lfh_crc: None,
        lfh_name: None,
        lfh_uncompressed_size: None,
        local_offset_override: None,
        method: 8,
        name: b"empty-deflate.txt",
        payload: b"",
        uncompressed_size: 16,
    }]);
    assert_eq!(
        read_zip(&zero_comp_nonzero_uncomp).unwrap_err().code(),
        ZipErrorCode::CorruptDeflate
    );

    let store_size_lie = build_raw_zip(&[RawEntrySpec {
        compressed_size: 5,
        uncompressed_size: 10,
        ..RawEntrySpec::stored(b"lie.txt", b"hello")
    }]);
    assert_eq!(
        read_zip(&store_size_lie).unwrap_err().code(),
        ZipErrorCode::SizeMismatch
    );

    let mut inner_lfh = Vec::new();
    inner_lfh.extend_from_slice(&LFH_SIGNATURE.to_le_bytes());
    inner_lfh.extend_from_slice(&20_u16.to_le_bytes());
    inner_lfh.extend_from_slice(&FLAG_UTF8.to_le_bytes());
    inner_lfh.extend_from_slice(&0_u16.to_le_bytes());
    inner_lfh.extend_from_slice(&0_u16.to_le_bytes());
    inner_lfh.extend_from_slice(&0x0021_u16.to_le_bytes());
    inner_lfh.extend_from_slice(&crc32(b"hi").to_le_bytes());
    inner_lfh.extend_from_slice(&2_u32.to_le_bytes());
    inner_lfh.extend_from_slice(&2_u32.to_le_bytes());
    inner_lfh.extend_from_slice(&5_u16.to_le_bytes());
    inner_lfh.extend_from_slice(&0_u16.to_le_bytes());
    inner_lfh.extend_from_slice(b"b.txt");
    inner_lfh.extend_from_slice(b"hi");
    let first_lfh_len = 30_u32.saturating_add(5);
    let nested_overlap = build_raw_zip(&[
        RawEntrySpec::stored(b"a.txt", &inner_lfh),
        RawEntrySpec {
            local_offset_override: Some(first_lfh_len),
            ..RawEntrySpec::stored(b"b.txt", b"hi")
        },
    ]);
    assert_eq!(
        read_zip(&nested_overlap).unwrap_err().code(),
        ZipErrorCode::OverlappingEntries
    );
}

#[test]
fn selective_read_isolates_corrupt_payloads_and_checks_unicode_names() {
    let name = "a\u{e7}\u{e3}o/edi\u{e7}\u{e3}o.txt";
    let mut corrupt = RawEntrySpec::stored(b"damaged.txt", b"bad");
    corrupt.crc = crc32(b"old");
    let raw = build_raw_zip(&[corrupt, RawEntrySpec::stored(name.as_bytes(), b"ok")]);
    let archive = read_zip(&raw).unwrap();
    assert_eq!(archive.entries().len(), 2);
    assert_eq!(archive.read_by_name(name).unwrap(), b"ok");
    assert_eq!(
        archive.read_all().unwrap_err().code(),
        ZipErrorCode::CrcMismatch
    );
    let duplicates = build_raw_zip(&[
        RawEntrySpec::stored(name.as_bytes(), b"1"),
        RawEntrySpec::stored(name.as_bytes(), b"2"),
    ]);
    assert_eq!(
        read_zip(&duplicates).unwrap_err().code(),
        ZipErrorCode::DuplicateEntry
    );
}
