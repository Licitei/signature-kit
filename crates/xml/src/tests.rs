use crate::{
    OOXML_STRICT_OFFICE_DOCUMENT_REL, OOXML_TRANSITIONAL_OFFICE_DOCUMENT_REL, OpcPackage,
    QualifiedName, XmlErrorCode, XmlEvent, XmlLimits, XmlScanner, attr_value,
    attr_value_with_prefix, decode_entities, normalize_part_path, rels_path_for,
    resolve_relative_target, scan_all,
};
use alloc::borrow::Cow;
use alloc::format;
use signature_kit_zip::{ZipEntryInput, write_zip};

fn build_zip(entries: &[(&str, &str)]) -> Vec<u8> {
    let inputs: Vec<ZipEntryInput<'_>> = entries
        .iter()
        .map(|&(name, body)| ZipEntryInput::new(name, body.as_bytes()))
        .collect();
    write_zip(&inputs).unwrap()
}

#[test]
fn decodes_standard_and_numeric_entities() {
    assert!(matches!(
        decode_entities("plain text"),
        Cow::Borrowed("plain text")
    ));
    assert_eq!(
        decode_entities("A &amp; B &lt; C &gt; &quot;D&quot; &apos;E&apos;"),
        "A & B < C > \"D\" 'E'"
    );
    assert_eq!(
        decode_entities("Declara&#231;&#xE3;o &#X20AC;"),
        "Declara\u{e7}\u{e3}o \u{20ac}"
    );
    assert_eq!(
        decode_entities("&#0; &unknown; &unclosed"),
        "&#0; &unknown; &unclosed"
    );
}

#[test]
fn rejects_dtd_and_xxe_declarations() {
    let xxe = r#"<?xml version="1.0"?><!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><root>&xxe;</root>"#;
    let err = scan_all(xxe, XmlLimits::default()).unwrap_err();
    assert_eq!(err.code(), XmlErrorCode::DtdForbidden);

    let entity_only = "<!ENTITY bomb \"aaaa\"><root/>";
    let err2 = scan_all(entity_only, XmlLimits::default()).unwrap_err();
    assert_eq!(err2.code(), XmlErrorCode::DtdForbidden);
}

#[test]
fn rejects_excessive_depth_and_size_and_attributes() {
    let deep = "<a><b><c><d/></c></b></a>";
    let limits = XmlLimits {
        max_depth: 3,
        ..XmlLimits::default()
    };
    let err = scan_all(deep, limits).unwrap_err();
    assert_eq!(err.code(), XmlErrorCode::MaxDepthExceeded);

    let size_limits = XmlLimits {
        max_bytes: 10,
        ..XmlLimits::default()
    };
    let err_size = scan_all("<root>0123456789</root>", size_limits).unwrap_err();
    assert_eq!(err_size.code(), XmlErrorCode::DocumentTooLarge);

    let attr_limits = XmlLimits {
        max_attributes_per_tag: 1,
        ..XmlLimits::default()
    };
    let err_attr = scan_all("<row a=\"1\" b=\"2\"/>", attr_limits).unwrap_err();
    assert_eq!(err_attr.code(), XmlErrorCode::MaxAttributesExceeded);
}

#[test]
fn strips_namespace_prefixes_and_preserves_cdata() {
    let xml = concat!(
        "\u{FEFF}<?xml version=\"1.0\" encoding=\"UTF-8\"?>",
        "<!-- comment ignored -->",
        "<x:workbook xmlns:x=\"http://schemas.openxmlformats.org/spreadsheetml/2006/main\">",
        "<x:sheet name=\"Itens &amp; Pre&#231;os\" r:id=\"rId1\"/>",
        "<x:note><![CDATA[<raw & literal>]]></x:note>",
        "</x:workbook>"
    );
    let scanned = scan_all(xml, XmlLimits::default()).unwrap();
    assert!(!scanned.truncated);

    let start_names: Vec<&str> = scanned
        .events
        .iter()
        .filter_map(|ev| match ev {
            XmlEvent::StartElement { name, .. } | XmlEvent::EmptyElement { name, .. } => {
                Some(name.local)
            }
            XmlEvent::CData(_) | XmlEvent::EndElement { .. } | XmlEvent::Text(_) => None,
        })
        .collect();
    assert_eq!(start_names, ["workbook", "sheet", "note"]);

    let sheet_attrs = scanned
        .events
        .iter()
        .find_map(|ev| match ev {
            XmlEvent::EmptyElement { attributes, name } if name.local == "sheet" => {
                Some(attributes.as_slice())
            }
            XmlEvent::CData(_)
            | XmlEvent::EmptyElement { .. }
            | XmlEvent::EndElement { .. }
            | XmlEvent::StartElement { .. }
            | XmlEvent::Text(_) => None,
        })
        .unwrap();
    assert_eq!(
        attr_value(sheet_attrs, "name").as_deref(),
        Some("Itens & Pre\u{e7}os")
    );
    assert_eq!(
        attr_value_with_prefix(sheet_attrs, "r", "id").as_deref(),
        Some("rId1")
    );

    let cdata = scanned.events.iter().find_map(|ev| match ev {
        XmlEvent::CData(text) => Some(*text),
        XmlEvent::EmptyElement { .. }
        | XmlEvent::EndElement { .. }
        | XmlEvent::StartElement { .. }
        | XmlEvent::Text(_) => None,
    });
    assert_eq!(cdata, Some("<raw & literal>"));
}

#[test]
fn recovers_gracefully_from_truncated_xml() {
    let mid_tag = "<root><item>one</item><item>two</item><item attr=\"unterm";
    let scanned = scan_all(mid_tag, XmlLimits::default()).unwrap();
    assert!(scanned.truncated);
    let texts: Vec<&str> = scanned
        .events
        .iter()
        .filter_map(|ev| match ev {
            XmlEvent::Text(text) => Some(*text),
            XmlEvent::CData(_)
            | XmlEvent::EmptyElement { .. }
            | XmlEvent::EndElement { .. }
            | XmlEvent::StartElement { .. } => None,
        })
        .collect();
    assert_eq!(texts, ["one", "two"]);

    let unclosed_root = "<root><child>ok</child>";
    let scanned_unclosed = scan_all(unclosed_root, XmlLimits::default()).unwrap();
    assert!(scanned_unclosed.truncated);
    assert_eq!(scanned_unclosed.events.len(), 4);

    let unclosed_comment = "<root>ok<!-- cut off";
    let scanned_comment = scan_all(unclosed_comment, XmlLimits::default()).unwrap();
    assert!(scanned_comment.truncated);

    let mut pull_reader =
        XmlScanner::from_bytes(b"\xEF\xBB\xBF<a>hello", XmlLimits::default()).unwrap();
    let first = pull_reader.next_event().unwrap();
    assert!(matches!(
        first,
        Some(XmlEvent::StartElement {
            name: QualifiedName { local: "a", .. },
            ..
        })
    ));
    assert_eq!(
        pull_reader.next_event().unwrap(),
        Some(XmlEvent::Text("hello"))
    );
    assert_eq!(pull_reader.next_event().unwrap(), None);
    assert!(pull_reader.is_truncated());
}

#[test]
fn resolves_opc_main_document_for_transitional_and_strict_non_default_paths() {
    for rel_type in [
        OOXML_TRANSITIONAL_OFFICE_DOCUMENT_REL,
        OOXML_STRICT_OFFICE_DOCUMENT_REL,
    ] {
        let rels_xml = format!(
            "<?xml version=\"1.0\" encoding=\"UTF-8\"?><Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\"><Relationship Id=\"rId1\" Type=\"{rel_type}\" Target=\"custom/body_main.xml\"/></Relationships>"
        );
        let content_types = concat!(
            "<Types xmlns=\"http://schemas.openxmlformats.org/package/2006/content-types\">",
            "<Default Extension=\"xml\" ContentType=\"application/xml\"/>",
            "<Override PartName=\"/custom/body_main.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml\"/>",
            "</Types>"
        );
        let part_rels = concat!(
            "<Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\">",
            "<Relationship Id=\"rIdExt\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink\" Target=\"https://licitei.com.br\" TargetMode=\"External\"/>",
            "<Relationship Id=\"rIdSub\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles\" Target=\"../shared/styles.xml\"/>",
            "</Relationships>"
        );
        let archive = build_zip(&[
            ("[Content_Types].xml", content_types),
            ("_rels/.rels", &rels_xml),
            ("custom/body_main.xml", "<doc/>"),
            ("custom/_rels/body_main.xml.rels", part_rels),
            ("shared/styles.xml", "<styles/>"),
        ]);

        let pkg = OpcPackage::open(&archive).unwrap();
        let main = pkg.main_document_part().unwrap();
        assert_eq!(main, "custom/body_main.xml");
        assert_eq!(
            pkg.content_type(&main),
            Some(
                "application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"
            )
        );
        assert_eq!(
            pkg.content_type("shared/styles.xml"),
            Some("application/xml")
        );

        let sub_rels = pkg.part_relationships(&main).unwrap();
        assert_eq!(sub_rels.len(), 2);
        assert!(sub_rels[0].is_external);
        assert_eq!(sub_rels[0].target, "https://licitei.com.br");
        assert_eq!(sub_rels[0].target_path, None);
        assert!(!sub_rels[1].is_external);
        assert_eq!(
            sub_rels[1].target_path.as_deref(),
            Some("shared/styles.xml")
        );
        assert_eq!(
            pkg.read_part_utf8("SHARED/STYLES.XML").unwrap(),
            String::from("<styles/>")
        );
    }

    assert_eq!(
        normalize_part_path("/xl\\worksheets/../sharedStrings.xml"),
        "xl/sharedStrings.xml"
    );
    assert_eq!(
        rels_path_for("word/document.xml"),
        "word/_rels/document.xml.rels"
    );
    assert_eq!(
        resolve_relative_target("xl/worksheets/sheet1.xml", "../drawings/drawing1.xml"),
        "xl/drawings/drawing1.xml"
    );
}

#[test]
fn handles_single_quoted_attrs_and_all_truncation_points() {
    let xml = "<root attr='a &apos; b' other=\"c &quot; d\"/>";
    let scanned = scan_all(xml, XmlLimits::default()).unwrap();
    assert!(!scanned.truncated);
    let XmlEvent::EmptyElement {
        attributes: attrs, ..
    } = &scanned.events[0]
    else {
        panic!("expected empty element, got {:?}", scanned.events[0]);
    };
    assert_eq!(attr_value(attrs, "attr").as_deref(), Some("a ' b"));
    assert_eq!(attr_value(attrs, "other").as_deref(), Some("c \" d"));

    for partial in [
        "<?xml version=\"1.0\"",
        "<root><![CDATA[unclosed",
        "<root><child attr=",
        "<root><child attr",
        "<root></roo",
        "<root><",
    ] {
        let res = scan_all(partial, XmlLimits::default()).unwrap();
        assert!(res.truncated, "expected truncated=true for {partial:?}");
    }
}

#[test]
fn rejects_invalid_utf8_and_missing_office_document_relationship() {
    let err_utf8 = XmlScanner::from_bytes(&[0xFF, 0xFE], XmlLimits::default()).unwrap_err();
    assert_eq!(err_utf8.code(), XmlErrorCode::InvalidUtf8);

    let archive = build_zip(&[
        (
            "_rels/.rels",
            "<Relationships><Relationship Id=\"r1\" Type=\"http://example.com/other\" Target=\"a.xml\"/></Relationships>",
        ),
        ("a.xml", "<a/>"),
    ]);
    let pkg = OpcPackage::open(&archive).unwrap();
    let err_rel = pkg.main_document_part().unwrap_err();
    assert_eq!(err_rel.code(), XmlErrorCode::MissingRelationship);
}

#[test]
#[ignore = "timing report: cargo test --release -p signature-kit-xml reports_timings -- --ignored --nocapture"]
#[expect(
    clippy::print_stderr,
    reason = "the timing report is the output of this ignored test"
)]
fn reports_timings() {
    use core::fmt::Write as _;
    use std::time::Instant;

    const RUNS: u32 = 50;
    let mut xml = String::from("<x:worksheet><x:sheetData>");
    for row in 1_u32..=2_000 {
        write!(
            xml,
            "<x:row r=\"{row}\"><x:c r=\"A{row}\" t=\"inlineStr\"><x:is><x:t>Item &amp; Desc {row}</x:t></x:is></x:c><x:c r=\"B{row}\"><x:v>1234.56</x:v></x:c></x:row>"
        )
        .unwrap();
    }
    xml.push_str("</x:sheetData></x:worksheet>");

    drop(scan_all(&xml, XmlLimits::default()).unwrap());
    let started = Instant::now();
    for _ in 0..RUNS {
        drop(scan_all(&xml, XmlLimits::default()).unwrap());
    }
    let avg_us = started
        .elapsed()
        .as_micros()
        .checked_div(u128::from(RUNS))
        .unwrap();
    eprintln!(
        "xml scan_all ({} bytes, 2000 rows): {avg_us} us (mean of {RUNS})",
        xml.len()
    );
}

#[test]
fn cdata_keeps_entity_spelling_and_empty_elements_count_toward_depth() {
    let raw = "\u{feff}<n:doc a='&#231;'><![CDATA[&amp;]]>&amp;&#x1F600;</n:doc>";
    let mut scanner = XmlScanner::from_bytes(raw.as_bytes(), XmlLimits::default()).unwrap();
    assert!(
        matches!(scanner.next_event().unwrap(),Some(XmlEvent::StartElement {attributes,..}) if attributes[0].decode_value()=="\u{e7}")
    );
    assert_eq!(
        scanner.next_event().unwrap(),
        Some(XmlEvent::CData("&amp;"))
    );
    assert!(
        matches!(scanner.next_event().unwrap(), Some(XmlEvent::Text(text)) if decode_entities(text)=="&\u{1f600}")
    );
    let nested = format!("{}<end/>", "<x>".repeat(256));
    assert_eq!(
        scan_all(&nested, XmlLimits::default()).unwrap_err().code(),
        XmlErrorCode::MaxDepthExceeded
    );
    let forbidden = "<?xml version='1.0'?><!--ok--><!DOCTYPE x [<!ENTITY ext SYSTEM 'file:///blocked'>]><x>&ext;</x>";
    assert_eq!(
        scan_all(forbidden, XmlLimits::default())
            .unwrap_err()
            .code(),
        XmlErrorCode::DtdForbidden
    );
}
