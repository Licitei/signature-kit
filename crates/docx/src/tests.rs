use crate::{DocxBlock, DocxErrorCode, parse_docx};
use alloc::format;
use signature_kit_xml::OOXML_STRICT_OFFICE_DOCUMENT_REL;
use signature_kit_zip::{ZipEntryInput, write_zip};

fn build_docx(doc_xml: &str, extra_parts: &[(&str, &str)]) -> Vec<u8> {
    let rels_root = concat!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>",
        "<Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\">",
        "<Relationship Id=\"rId1\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument\" Target=\"word/document.xml\"/>",
        "</Relationships>"
    );
    let content_types = concat!(
        "<Types xmlns=\"http://schemas.openxmlformats.org/package/2006/content-types\">",
        "<Default Extension=\"rels\" ContentType=\"application/vnd.openxmlformats-package.relationships+xml\"/>",
        "<Default Extension=\"xml\" ContentType=\"application/xml\"/>",
        "</Types>"
    );
    let mut entries: Vec<ZipEntryInput<'_>> = Vec::new();
    entries.push(ZipEntryInput::new(
        "[Content_Types].xml",
        content_types.as_bytes(),
    ));
    entries.push(ZipEntryInput::new("_rels/.rels", rels_root.as_bytes()));
    entries.push(ZipEntryInput::new("word/document.xml", doc_xml.as_bytes()));
    for &(path, body) in extra_parts {
        entries.push(ZipEntryInput::new(path, body.as_bytes()));
    }
    write_zip(&entries).unwrap()
}

#[test]
fn extracts_headings_lists_hyperlinks_and_markdown() {
    let doc_xml = concat!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>",
        "<w:document xmlns:w=\"http://schemas.openxmlformats.org/wordprocessingml/2006/main\" xmlns:r=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships\">",
        "<w:body>",
        "<w:p><w:pPr><w:pStyle w:val=\"Heading1\"/></w:pPr><w:r><w:t>Edital 01/2026</w:t></w:r></w:p>",
        "<w:p><w:pPr><w:pStyle w:val=\"Titulo2\"/></w:pPr><w:r><w:t>Objeto</w:t></w:r></w:p>",
        "<w:p><w:r><w:t>Consulte o </w:t></w:r><w:hyperlink r:id=\"rIdLink\"><w:r><w:t>Portal Nacional</w:t></w:r></w:hyperlink><w:r><w:t> para anexos.</w:t></w:r></w:p>",
        "<w:p><w:pPr><w:numPr><w:ilvl w:val=\"0\"/><w:numId w:val=\"1\"/></w:numPr></w:pPr><w:r><w:t>Primeiro item</w:t></w:r></w:p>",
        "<w:p><w:pPr><w:numPr><w:ilvl w:val=\"0\"/><w:numId w:val=\"1\"/></w:numPr></w:pPr><w:r><w:t>Segundo item</w:t></w:r></w:p>",
        "<w:p><w:pPr><w:numPr><w:ilvl w:val=\"1\"/><w:numId w:val=\"2\"/></w:numPr></w:pPr><w:r><w:t>Subitem com marcador</w:t></w:r></w:p>",
        "</w:body></w:document>"
    );
    let doc_rels = concat!(
        "<Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\">",
        "<Relationship Id=\"rIdLink\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink\" Target=\"https://pncp.gov.br/edital\" TargetMode=\"External\"/>",
        "<Relationship Id=\"rIdNum\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/numbering\" Target=\"numbering.xml\"/>",
        "</Relationships>"
    );
    let numbering_xml = concat!(
        "<w:numbering xmlns:w=\"http://schemas.openxmlformats.org/wordprocessingml/2006/main\">",
        "<w:abstractNum w:abstractNumId=\"10\"><w:lvl w:ilvl=\"0\"><w:numFmt w:val=\"decimal\"/></w:lvl></w:abstractNum>",
        "<w:abstractNum w:abstractNumId=\"20\"><w:lvl w:ilvl=\"1\"><w:numFmt w:val=\"bullet\"/></w:lvl></w:abstractNum>",
        "<w:num w:numId=\"1\"><w:abstractNumId w:val=\"10\"/></w:num>",
        "<w:num w:numId=\"2\"><w:abstractNumId w:val=\"20\"/></w:num>",
        "</w:numbering>"
    );

    let bytes = build_docx(
        doc_xml,
        &[
            ("word/_rels/document.xml.rels", doc_rels),
            ("word/numbering.xml", numbering_xml),
        ],
    );
    let doc = parse_docx(&bytes).unwrap();
    assert!(!doc.truncated);
    assert_eq!(doc.blocks.len(), 6);
    assert_eq!(doc.hyperlinks.len(), 1);
    assert_eq!(doc.hyperlinks[0].text, "Portal Nacional");
    assert_eq!(doc.hyperlinks[0].url, "https://pncp.gov.br/edital");

    assert!(matches!(
        &doc.blocks[0],
        DocxBlock::Heading { level: 1, text, .. } if text == "Edital 01/2026"
    ));
    assert!(matches!(
        &doc.blocks[1],
        DocxBlock::Heading { level: 2, text, .. } if text == "Objeto"
    ));
    assert!(matches!(
        &doc.blocks[3],
        DocxBlock::ListItem { level: 0, ordered: true, text, .. } if text == "Primeiro item"
    ));
    assert!(matches!(
        &doc.blocks[5],
        DocxBlock::ListItem { level: 1, ordered: false, text, .. } if text == "Subitem com marcador"
    ));

    let md = doc.to_markdown();
    assert!(md.contains("# Edital 01/2026"));
    assert!(md.contains("## Objeto"));
    assert!(md.contains("[Portal Nacional](https://pncp.gov.br/edital)"));
    assert!(md.contains("1. Primeiro item\n2. Segundo item\n  - Subitem com marcador"));
}

#[test]
fn parses_tables_with_grid_span_and_vmerge_and_ignores_drawings_and_fallback() {
    let doc_xml = concat!(
        "<w:document xmlns:w=\"http://schemas.openxmlformats.org/wordprocessingml/2006/main\" xmlns:mc=\"http://schemas.openxmlformats.org/markup-compatibility/2006\">",
        "<w:body>",
        "<w:p>",
        "<w:r><w:t>Resumo</w:t></w:r>",
        "<w:r><w:drawing><wp:inline><a:t>SHOULD_NOT_APPEAR_DRAWING</a:t><w:t>NO_DRAWING_TEXT</w:t></wp:inline></w:drawing></w:r>",
        "<mc:AlternateContent><mc:Choice><w:r><w:t> oficial</w:t></w:r></mc:Choice><mc:Fallback><w:r><w:t>FALLBACK_DUPLICATE</w:t></w:r></mc:Fallback></mc:AlternateContent>",
        "</w:p>",
        "<w:tbl>",
        "<w:tr>",
        "<w:tc><w:tcPr><w:vMerge w:val=\"restart\"/></w:tcPr><w:p><w:r><w:t>Lote 1</w:t></w:r></w:p></w:tc>",
        "<w:tc><w:tcPr><w:gridSpan w:val=\"2\"/></w:tcPr><w:p><w:r><w:t>Especifica\u{e7}\u{e3}o &amp; Valor</w:t></w:r></w:p></w:tc>",
        "</w:tr>",
        "<w:tr>",
        "<w:tc><w:tcPr><w:vMerge/></w:tcPr><w:p/></w:tc>",
        "<w:tc><w:p><w:r><w:t>Caneta</w:t></w:r></w:p></w:tc>",
        "<w:tc><w:p><w:r><w:t>R$ 2,50</w:t></w:r></w:p></w:tc>",
        "</w:tr>",
        "<w:tr>",
        "<w:tc><w:tcPr><w:vMerge w:val=\"continue\"/></w:tcPr><w:p/></w:tc>",
        "<w:tc><w:p><w:r><w:t>Caderno</w:t></w:r></w:p></w:tc>",
        "<w:tc><w:p><w:r><w:t>R$ 15,00</w:t></w:r></w:p></w:tc>",
        "</w:tr>",
        "</w:tbl>",
        "</w:body></w:document>"
    );

    let bytes = build_docx(doc_xml, &[]);
    let doc = parse_docx(&bytes).unwrap();
    let plain = doc.to_plain_text();
    assert!(plain.contains("Resumo oficial"));
    assert!(!plain.contains("SHOULD_NOT_APPEAR_DRAWING"));
    assert!(!plain.contains("NO_DRAWING_TEXT"));
    assert!(!plain.contains("FALLBACK_DUPLICATE"));

    let DocxBlock::Table(table) = &doc.blocks[1] else {
        panic!("expected table block, got {:?}", doc.blocks[1]);
    };
    assert_eq!(table.rows.len(), 3);
    assert_eq!(table.rows[0].cells.len(), 2);
    assert_eq!(table.rows[0].cells[0].text, "Lote 1");
    assert_eq!(table.rows[0].cells[0].col_index, 0);
    assert_eq!(table.rows[0].cells[0].col_span, 1);
    assert_eq!(table.rows[0].cells[0].row_span, 3);

    assert_eq!(
        table.rows[0].cells[1].text,
        "Especifica\u{e7}\u{e3}o & Valor"
    );
    assert_eq!(table.rows[0].cells[1].col_index, 1);
    assert_eq!(table.rows[0].cells[1].col_span, 2);
    assert_eq!(table.rows[0].cells[1].row_span, 1);

    assert_eq!(table.rows[1].cells.len(), 2);
    assert_eq!(table.rows[1].cells[0].col_index, 1);
    assert_eq!(table.rows[1].cells[0].text, "Caneta");
    assert_eq!(table.rows[1].cells[1].col_index, 2);
    assert_eq!(table.rows[1].cells[1].text, "R$ 2,50");
}

#[test]
fn returns_empty_document_error_for_whitespace_or_drawing_only_body() {
    let whitespace_doc = "<w:document><w:body><w:p><w:r><w:t>   \t  </w:t></w:r></w:p><w:p><w:r><w:drawing><w:t>ignored</w:t></w:drawing></w:r></w:p></w:body></w:document>";
    let bytes = build_docx(whitespace_doc, &[]);
    let err = parse_docx(&bytes).unwrap_err();
    assert_eq!(err.code(), DocxErrorCode::EmptyDocument);
}

#[test]
fn resolves_strict_ooxml_custom_path_and_recovers_truncated_body() {
    let rels_root = format!(
        "<Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\"><Relationship Id=\"rId1\" Type=\"{OOXML_STRICT_OFFICE_DOCUMENT_REL}\" Target=\"custom/doc_strict.xml\"/></Relationships>"
    );
    let truncated_xml =
        "<document><body><p><r><t>Primeiro par\u{e1}grafo</t></r></p><p><r><t>Corte abru";
    let bytes = write_zip(&[
        ZipEntryInput::new("_rels/.rels", rels_root.as_bytes()),
        ZipEntryInput::new("custom/doc_strict.xml", truncated_xml.as_bytes()),
    ])
    .unwrap();
    let doc = parse_docx(&bytes).unwrap();
    assert!(doc.truncated);
    assert!(doc.to_plain_text().contains("Primeiro par\u{e1}grafo"));
}

#[test]
fn handles_inline_controls_anchor_links_deleted_runs_and_nested_tables() {
    let doc_xml = concat!(
        "<w:document xmlns:w=\"http://schemas.openxmlformats.org/wordprocessingml/2006/main\">",
        "<w:body>",
        "<w:p><w:pPr><w:outlineLvl w:val=\"2\"/></w:pPr><w:r><w:t>Se\u{e7}\u{e3}o 3</w:t></w:r></w:p>",
        "<w:p>",
        "<w:r><w:t>DECLA</w:t><w:softHyphen/><w:t>RA\u{c7}\u{c3}O</w:t><w:noBreakHyphen/><w:t>01</w:t><w:tab/><w:t>ok</w:t><w:br/><w:t>linha 2</w:t></w:r>",
        "<w:del><w:r><w:t>TEXTO_DELETADO</w:t></w:r></w:del>",
        "<w:r><w:instrText>HYPERLINK \"ignored\"</w:instrText></w:r>",
        "<w:hyperlink w:anchor=\"clausula1\"><w:r><w:t>Ver Cl\u{e1}usula</w:t></w:r></w:hyperlink>",
        "</w:p>",
        "<w:tbl>",
        "<w:tr>",
        "<w:tc><w:tcPr><w:gridSpan w:val=\"2\"/><w:vMerge w:val=\"restart\"/></w:tcPr><w:p><w:r><w:t>A|B</w:t></w:r></w:p><w:tbl><w:tr><w:tc><w:p><w:r><w:t>Interno</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:tc>",
        "<w:tc><w:p><w:r><w:t>Direita</w:t></w:r></w:p></w:tc>",
        "</w:tr>",
        "<w:tr>",
        "<w:tc><w:tcPr><w:gridSpan w:val=\"2\"/><w:vMerge/></w:tcPr><w:p/></w:tc>",
        "<w:tc><w:p><w:r><w:t>Direita 2</w:t></w:r></w:p></w:tc>",
        "</w:tr>",
        "</w:tbl>",
        "</w:body></w:document>"
    );

    let bytes = build_docx(doc_xml, &[]);
    let doc = parse_docx(&bytes).unwrap();
    assert!(matches!(
        &doc.blocks[0],
        DocxBlock::Heading { level: 3, text, .. } if text == "Se\u{e7}\u{e3}o 3"
    ));

    let plain = doc.to_plain_text();
    assert!(plain.contains("DECLARA\u{c7}\u{c3}O-01\tok\nlinha 2"));
    assert!(!plain.contains("TEXTO_DELETADO"));
    assert!(!plain.contains("HYPERLINK"));
    assert_eq!(doc.hyperlinks.len(), 1);
    assert_eq!(doc.hyperlinks[0].url, "#clausula1");

    let DocxBlock::Table(table) = &doc.blocks[2] else {
        panic!("expected table block");
    };
    assert_eq!(table.rows.len(), 2);
    assert_eq!(table.rows[0].cells[0].col_span, 2);
    assert_eq!(table.rows[0].cells[0].row_span, 2);
    assert_eq!(table.rows[0].cells[0].text, "A|B\nInterno");
    assert_eq!(table.rows[1].cells[0].col_index, 2);
    assert_eq!(table.rows[1].cells[0].text, "Direita 2");

    let md = doc.to_markdown();
    assert!(md.contains("A\\|B<br>Interno"));
}

#[test]
#[ignore = "timing report: cargo test --release -p signature-kit-docx reports_timings -- --ignored --nocapture"]
#[expect(
    clippy::print_stderr,
    reason = "the timing report is the output of this ignored test"
)]
fn reports_timings() {
    use core::fmt::Write as _;
    use std::time::Instant;

    const RUNS: u32 = 30;
    let mut xml = String::from("<w:document><w:body>");
    for idx in 1_u32..=200 {
        write!(
            xml,
            "<w:p><w:r><w:t>Cl\u{e1}usula {idx}: fornecimento de equipamentos conforme edital &amp; termo de refer\u{ea}ncia.</w:t></w:r></w:p>"
        )
        .unwrap();
    }
    xml.push_str("<w:tbl>");
    for row in 1_u32..=100 {
        write!(
            xml,
            "<w:tr><w:tc><w:p><w:r><w:t>Item {row}</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Caneta Azul</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>R$ 12,50</w:t></w:r></w:p></w:tc></w:tr>"
        )
        .unwrap();
    }
    xml.push_str("</w:tbl></w:body></w:document>");
    let archive = build_docx(&xml, &[]);

    drop(parse_docx(&archive).unwrap());
    let started = Instant::now();
    for _ in 0..RUNS {
        drop(parse_docx(&archive).unwrap());
    }
    let avg_us = started
        .elapsed()
        .as_micros()
        .checked_div(u128::from(RUNS))
        .unwrap();
    eprintln!(
        "docx parse_docx ({} zip bytes, {} xml bytes, 200 paras + 100-row table): {avg_us} us (mean of {RUNS})",
        archive.len(),
        xml.len()
    );
}

#[test]
fn nested_list_and_merged_table_retain_hyperlink_text_and_target() {
    let xml = r#"<w:document><w:body>
    <w:p><w:pPr><w:numPr><w:ilvl w:val="3"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>Se&#231;&#227;o</w:t></w:r></w:p>
    <w:tbl><w:tr><w:tc><w:tcPr><w:gridSpan w:val="2"/><w:vMerge w:val="restart"/></w:tcPr>
    <w:p><w:hyperlink r:id="link"><w:r><w:t>A &amp; </w:t></w:r><w:r><w:t>B</w:t></w:r></w:hyperlink></w:p></w:tc></w:tr>
    <w:tr><w:tc><w:tcPr><w:gridSpan w:val="2"/><w:vMerge/></w:tcPr><w:p/></w:tc></w:tr></w:tbl></w:body></w:document>"#;
    let rels = r#"<Relationships><Relationship Id="link" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://example.org/?a=1&amp;b=2" TargetMode="External"/></Relationships>"#;
    let doc = parse_docx(&build_docx(xml, &[("word/_rels/document.xml.rels", rels)])).unwrap();
    assert!(
        matches!(&doc.blocks[0],DocxBlock::ListItem{level:3,text,..} if text=="Se\u{e7}\u{e3}o")
    );
    let DocxBlock::Table(table) = &doc.blocks[1] else {
        panic!()
    };
    let cell = &table.rows[0].cells[0];
    assert_eq!((cell.col_span, cell.row_span), (2, 2));
    assert_eq!(cell.text, "A & B");
    assert_eq!(cell.hyperlinks[0].url, "https://example.org/?a=1&b=2");
}
