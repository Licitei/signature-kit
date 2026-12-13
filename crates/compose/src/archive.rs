use core::fmt::{Result as FmtResult, Write as _};

use signature_kit_pdf_core::write::Composition;

use crate::spec::Document;

const HEADER: usize = 128;
const DESCRIPTION: &[u8] = b"sRGB IEC61966-2.1";
const COPYRIGHT: &[u8] = b"No copyright, use freely";
const D50: [u32; 3] = [0xF6D6, 0x1_0000, 0xD32D];
const RED: [u32; 3] = [0x6FA2, 0x38F5, 0x0390];
const GREEN: [u32; 3] = [0x6299, 0xB785, 0x18DA];
const BLUE: [u32; 3] = [0x24A0, 0x0F84, 0xB6CF];
const TRC: [u16; 64] = [
    0, 81, 161, 244, 345, 466, 609, 776, 965, 1180, 1420, 1687, 1980, 2301, 2651, 3030, 3439, 3879,
    4349, 4851, 5386, 5953, 6554, 7189, 7858, 8562, 9302, 10078, 10890, 11739, 12626, 13551, 14513,
    15515, 16556, 17636, 18757, 19918, 21120, 22363, 23648, 24974, 26344, 27756, 29211, 30710,
    32253, 33840, 35471, 37148, 38870, 40638, 42452, 44312, 46219, 48173, 50174, 52223, 54320,
    56465, 58659, 60901, 63193, 0xFFFF,
];
const TAGS: [(&[u8; 4], usize); 9] = [
    (b"desc", 0),
    (b"cprt", 1),
    (b"wtpt", 2),
    (b"rXYZ", 3),
    (b"gXYZ", 4),
    (b"bXYZ", 5),
    (b"rTRC", 6),
    (b"gTRC", 6),
    (b"bTRC", 6),
];
const START: usize = HEADER + 4 + TAGS.len() * 12;

fn word(value: usize) -> [u8; 4] {
    u32::try_from(value).unwrap_or(u32::MAX).to_be_bytes()
}

fn typed(signature: [u8; 4]) -> Vec<u8> {
    let mut tag = signature.to_vec();
    tag.extend_from_slice(&[0; 4]);
    tag
}

fn xyz(values: [u32; 3]) -> Vec<u8> {
    let mut tag = typed(*b"XYZ ");
    for value in values {
        tag.extend_from_slice(&value.to_be_bytes());
    }
    tag
}

fn description() -> Vec<u8> {
    let mut tag = typed(*b"desc");
    tag.extend_from_slice(&word(DESCRIPTION.len().saturating_add(1)));
    tag.extend_from_slice(DESCRIPTION);
    tag.extend_from_slice(&[0; 1 + 8 + 3 + 67]);
    tag
}

fn copyright() -> Vec<u8> {
    let mut tag = typed(*b"text");
    tag.extend_from_slice(COPYRIGHT);
    tag.push(0);
    tag
}

fn curve() -> Vec<u8> {
    let mut tag = typed(*b"curv");
    tag.extend_from_slice(&word(TRC.len()));
    for entry in TRC {
        tag.extend_from_slice(&entry.to_be_bytes());
    }
    tag
}

pub(crate) fn srgb_profile() -> Vec<u8> {
    let blobs = [
        description(),
        copyright(),
        xyz(D50),
        xyz(RED),
        xyz(GREEN),
        xyz(BLUE),
        curve(),
    ];
    let mut data = Vec::new();
    let mut places = Vec::with_capacity(blobs.len());
    for blob in &blobs {
        places.push((START.saturating_add(data.len()), blob.len()));
        data.extend_from_slice(blob);
        data.resize(data.len().next_multiple_of(4), 0);
    }
    let mut profile = Vec::with_capacity(START.saturating_add(data.len()));
    profile.extend_from_slice(&word(START.saturating_add(data.len())));
    profile.extend_from_slice(&[0; 4]);
    profile.extend_from_slice(&0x0210_0000_u32.to_be_bytes());
    profile.extend_from_slice(b"mntrRGB XYZ ");
    for part in [2026_u16, 12, 13, 0, 0, 0] {
        profile.extend_from_slice(&part.to_be_bytes());
    }
    profile.extend_from_slice(b"acsp");
    profile.extend_from_slice(&[0; 28]);
    for value in D50 {
        profile.extend_from_slice(&value.to_be_bytes());
    }
    profile.resize(HEADER, 0);
    profile.extend_from_slice(&word(TAGS.len()));
    for (signature, index) in TAGS {
        let (offset, length) = places.get(index).copied().unwrap_or_default();
        profile.extend_from_slice(signature);
        profile.extend_from_slice(&word(offset));
        profile.extend_from_slice(&word(length));
    }
    profile.extend_from_slice(&data);
    profile
}

fn escaped(text: &str) -> String {
    let mut output = String::with_capacity(text.len());
    for character in text.chars() {
        match character {
            '&' => output.push_str("&amp;"),
            '<' => output.push_str("&lt;"),
            '>' => output.push_str("&gt;"),
            '"' => output.push_str("&quot;"),
            '\'' => output.push_str("&apos;"),
            '\t' | '\n' | '\r' => output.push(character),
            control if control < ' ' => output.push(' '),
            other => output.push(other),
        }
    }
    output
}

fn iso_date(value: &str) -> Option<String> {
    let digits = value.strip_prefix("D:")?.strip_suffix('Z')?;
    if digits.len() != 14 || !digits.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    Some(format!(
        "{}-{}-{}T{}:{}:{}Z",
        digits.get(0..4)?,
        digits.get(4..6)?,
        digits.get(6..8)?,
        digits.get(8..10)?,
        digits.get(10..12)?,
        digits.get(12..14)?
    ))
}

pub(crate) fn metadata(document: &Document<'_>) -> String {
    let [title, author, created] = document.metadata;
    let mut packet = format!(
        "<?xpacket begin=\"\u{feff}\" id=\"W5M0MpCehiHzreSzNTczkc9d\"?>\n<x:xmpmeta xmlns:x=\"adobe:ns:meta/\">\n<rdf:RDF xmlns:rdf=\"http://www.w3.org/1999/02/22-rdf-syntax-ns#\">\n<rdf:Description rdf:about=\"\" xmlns:pdfaid=\"http://www.aiim.org/pdfa/ns/id/\" xmlns:dc=\"http://purl.org/dc/elements/1.1/\" xmlns:xmp=\"http://ns.adobe.com/xap/1.0/\" xmlns:pdf=\"http://ns.adobe.com/pdf/1.3/\">\n<pdfaid:part>3</pdfaid:part>\n<pdfaid:conformance>B</pdfaid:conformance>\n<dc:format>application/pdf</dc:format>\n<dc:title><rdf:Alt><rdf:li xml:lang=\"x-default\">{}</rdf:li></rdf:Alt></dc:title>\n<dc:creator><rdf:Seq><rdf:li>{}</rdf:li></rdf:Seq></dc:creator>\n",
        escaped(title),
        escaped(author)
    );
    let subject = document.extension.subject;
    if !subject.is_empty() {
        let _written: FmtResult = writeln!(
            packet,
            "<dc:description><rdf:Alt><rdf:li xml:lang=\"x-default\">{}</rdf:li></rdf:Alt></dc:description>",
            escaped(subject)
        );
    }
    let keywords = document.extension.keywords;
    if !keywords.is_empty() {
        let _written: FmtResult =
            writeln!(packet, "<pdf:Keywords>{}</pdf:Keywords>", escaped(keywords));
    }
    packet.push_str(
        "<pdf:Producer>SignatureKit</pdf:Producer>\n<xmp:CreatorTool>SignatureKit</xmp:CreatorTool>\n",
    );
    if let Some(date) = iso_date(created) {
        let _written: FmtResult = writeln!(packet, "<xmp:CreateDate>{date}</xmp:CreateDate>");
    }
    packet.push_str("</rdf:Description>\n</rdf:RDF>\n</x:xmpmeta>\n<?xpacket end=\"w\"?>");
    packet
}

pub(crate) fn catalog_entries(pdf: &mut Composition, document: &Document<'_>) -> String {
    let profile = pdf.stream("/N 3", &srgb_profile());
    let intent = pdf.add(format!(
        "<< /Type /OutputIntent /S /GTS_PDFA1 /OutputConditionIdentifier (sRGB IEC61966-2.1) /RegistryName (http://www.color.org) /Info (sRGB IEC61966-2.1) /DestOutputProfile {profile} 0 R >>"
    ));
    let packet = pdf.stream(
        "/Type /Metadata /Subtype /XML",
        metadata(document).as_bytes(),
    );
    format!(" /OutputIntents [{intent} 0 R] /Metadata {packet} 0 R")
}

#[cfg(test)]
mod tests {
    #![allow(
        clippy::arithmetic_side_effects,
        clippy::cast_precision_loss,
        clippy::default_numeric_fallback,
        clippy::indexing_slicing,
        clippy::integer_division,
        clippy::integer_division_remainder_used,
        clippy::missing_asserts_for_indexing,
        clippy::modulo_arithmetic,
        reason = "ICC fixture offsets are spelled out next to the assertions that read them"
    )]

    use super::{TAGS, escaped, iso_date, srgb_profile};

    fn be_u32(data: &[u8], offset: usize) -> usize {
        usize::try_from(u32::from_be_bytes(
            data[offset..offset + 4].try_into().unwrap(),
        ))
        .unwrap()
    }

    fn check_curve(data: &[u8], size: usize) {
        let entries = be_u32(data, 8);
        assert_eq!(size, 12 + entries * 2);
        let curve: Vec<u16> = data[12..]
            .chunks(2)
            .map(|pair| u16::from_be_bytes([pair[0], pair[1]]))
            .collect();
        assert_eq!(curve.first(), Some(&0));
        assert_eq!(curve.last(), Some(&0xFFFF));
        assert!(curve.windows(2).all(|pair| pair[0] < pair[1]));
        let middle = f64::from(curve[curve.len() / 2]) / 65535.0;
        assert!((middle - 0.2232).abs() < 0.01, "{middle}");
    }

    fn check_tag(signature: &[u8], data: &[u8], size: usize) {
        let kind: &[u8] = match signature {
            b"desc" => b"desc",
            b"cprt" => b"text",
            b"wtpt" | b"rXYZ" | b"gXYZ" | b"bXYZ" => b"XYZ ",
            _ => b"curv",
        };
        assert_eq!(&data[..4], kind);
        assert_eq!(&data[4..8], &[0; 4]);
        match kind {
            b"XYZ " => assert_eq!(size, 20),
            b"desc" => {
                let length = be_u32(data, 8);
                assert_eq!(&data[12..12 + length], b"sRGB IEC61966-2.1\0");
                assert_eq!(size, 12 + length + 8 + 3 + 67);
            }
            b"curv" => check_curve(data, size),
            _ => {}
        }
    }

    #[test]
    fn srgb_profile_is_a_complete_icc_v2_display_profile() {
        let profile = srgb_profile();
        assert_eq!(be_u32(&profile, 0), profile.len());
        assert_eq!(profile.len() % 4, 0);
        assert_eq!(be_u32(&profile, 8), 0x0210_0000);
        assert_eq!(&profile[12..24], b"mntrRGB XYZ ");
        assert_eq!(&profile[36..40], b"acsp");
        assert_eq!(be_u32(&profile, 68), 0xF6D6);
        assert_eq!(be_u32(&profile, 72), 0x1_0000);
        assert_eq!(be_u32(&profile, 76), 0xD32D);
        assert!(profile[84..128].iter().all(|byte| *byte == 0));
        let count = be_u32(&profile, 128);
        assert_eq!(count, TAGS.len());
        let mut found = Vec::new();
        for index in 0..count {
            let entry = 132 + index * 12;
            let offset = be_u32(&profile, entry + 4);
            let size = be_u32(&profile, entry + 8);
            assert_eq!(offset % 4, 0);
            assert!(offset >= 132 + count * 12 && offset + size <= profile.len());
            let signature = &profile[entry..entry + 4];
            check_tag(signature, &profile[offset..offset + size], size);
            found.push(signature.to_vec());
        }
        let wanted: [&[u8]; 9] = [
            b"desc", b"cprt", b"wtpt", b"rXYZ", b"gXYZ", b"bXYZ", b"rTRC", b"gTRC", b"bTRC",
        ];
        for tag in wanted {
            assert!(found.iter().any(|signature| signature == tag), "{tag:?}");
        }
        let column = |row: usize| -> [usize; 3] {
            ["rXYZ", "gXYZ", "bXYZ"].map(|name| {
                let index = found
                    .iter()
                    .position(|signature| signature == name.as_bytes());
                let entry = 132 + index.unwrap() * 12;
                be_u32(&profile, be_u32(&profile, entry + 4) + 8 + row * 4)
            })
        };
        for (row, white) in [0xF6D6_usize, 0x1_0000, 0xD32D].into_iter().enumerate() {
            let sum: usize = column(row).iter().sum();
            assert!(sum.abs_diff(white) < 16, "row {row}: {sum} vs {white}");
        }
    }

    #[test]
    fn dates_and_text_follow_xmp_rules() {
        assert_eq!(
            iso_date("D:20261213093015Z").as_deref(),
            Some("2026-12-13T09:30:15Z")
        );
        assert_eq!(iso_date("D:2026121309Z"), None);
        assert_eq!(iso_date(""), None);
        assert_eq!(
            escaped("A & B <c> \"d\" 'e'\u{1}"),
            "A &amp; B &lt;c&gt; &quot;d&quot; &apos;e&apos; "
        );
    }
}
