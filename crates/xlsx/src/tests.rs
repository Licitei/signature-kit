use crate::date::custom_date;
use crate::{XlsxCellLookup, XlsxCellValue, XlsxDiagnosticCode, parse_xlsx};
use signature_kit_zip::{ZipEntryInput, write_zip};

const STANDARD_ROOT_RELS: &str = concat!(
    "<?xml version=\"1.0\" encoding=\"UTF-8\"?>",
    "<Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\">",
    "<Relationship Id=\"rId1\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument\" Target=\"xl/workbook.xml\"/>",
    "</Relationships>"
);

const STANDARD_WB_RELS: &str = concat!(
    "<Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\">",
    "<Relationship Id=\"rId1\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet\" Target=\"worksheets/sheet1.xml\"/>",
    "<Relationship Id=\"rIdSst\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings\" Target=\"sharedStrings.xml\"/>",
    "</Relationships>"
);

fn build_xlsx(entries: &[(&str, &str)]) -> Vec<u8> {
    let inputs: Vec<ZipEntryInput<'_>> = entries
        .iter()
        .map(|&(name, body)| ZipEntryInput::new(name, body.as_bytes()))
        .collect();
    write_zip(&inputs).unwrap()
}

#[test]
fn handles_missing_drawings_and_default_namespaced_drawing_refs() {
    let wb = concat!(
        "<workbook xmlns=\"http://schemas.openxmlformats.org/spreadsheetml/2006/main\" xmlns:r=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships\">",
        "<sheets><sheet name=\"Itens\" sheetId=\"1\" r:id=\"rId1\"/></sheets>",
        "</workbook>"
    );
    let sheet1 = concat!(
        "<worksheet xmlns=\"http://schemas.openxmlformats.org/spreadsheetml/2006/main\" xmlns:r=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships\">",
        "<sheetData>",
        "<row r=\"1\"><c r=\"A1\" t=\"inlineStr\"><is><t>Item</t></is></c><c r=\"B1\" t=\"inlineStr\"><is><t>Valor</t></is></c></row>",
        "<row r=\"2\"><c r=\"A2\" t=\"inlineStr\"><is><t>Caneta</t></is></c><c r=\"B2\"><v>12.50</v></c></row>",
        "</sheetData>",
        "<drawing r:id=\"rIdDrawingMissing\"/>",
        "<drawing r:id=\"rIdDrawingDefaultNs\"/>",
        "</worksheet>"
    );
    let sheet1_rels = concat!(
        "<Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\">",
        "<Relationship Id=\"rIdDrawingMissing\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/drawing\" Target=\"../drawings/drawing1.xml\"/>",
        "<Relationship Id=\"rIdDrawingDefaultNs\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/drawing\" Target=\"../drawings/drawing2.xml\"/>",
        "</Relationships>"
    );
    let default_ns_drawing = "<wsDr xmlns=\"http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing\"><twoCellAnchor/></wsDr>";

    let bytes = build_xlsx(&[
        ("_rels/.rels", STANDARD_ROOT_RELS),
        ("xl/workbook.xml", wb),
        ("xl/_rels/workbook.xml.rels", STANDARD_WB_RELS),
        ("xl/worksheets/sheet1.xml", sheet1),
        ("xl/worksheets/_rels/sheet1.xml.rels", sheet1_rels),
        ("xl/drawings/drawing2.xml", default_ns_drawing),
    ]);

    let workbook = parse_xlsx(&bytes).unwrap();
    assert_eq!(workbook.sheets.len(), 1);
    assert_eq!(workbook.sheets[0].rows.len(), 2);
    assert_eq!(
        workbook.sheets[0].rows[1]
            .cell_at(0)
            .unwrap()
            .display_value(),
        "Caneta"
    );
    assert_eq!(
        workbook.sheets[0].rows[1]
            .cell_at(1)
            .unwrap()
            .display_value(),
        "12.50"
    );
}

#[test]
fn handles_openxml_sdk_x_prefixed_elements_and_missing_row_r_attr() {
    let wb = concat!(
        "<x:workbook xmlns:x=\"http://schemas.openxmlformats.org/spreadsheetml/2006/main\" xmlns:r=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships\">",
        "<x:sheets><x:sheet name=\"Proposta\" sheetId=\"1\" r:id=\"rId1\"/></x:sheets>",
        "</x:workbook>"
    );
    let sst = concat!(
        "<x:sst xmlns:x=\"http://schemas.openxmlformats.org/spreadsheetml/2006/main\">",
        "<x:si><x:t>Lote</x:t></x:si>",
        "<x:si><x:r><x:t>Caneta </x:t></x:r><x:r><x:t>Azul</x:t></x:r><x:rPh sb=\"0\" eb=\"1\"><x:t>IGNORED_PHONETIC</x:t></x:rPh></x:si>",
        "</x:sst>"
    );
    let sheet1 = concat!(
        "<x:worksheet xmlns:x=\"http://schemas.openxmlformats.org/spreadsheetml/2006/main\">",
        "<x:sheetData>",
        "<x:row><x:c t=\"s\"><x:v>0</x:v></x:c><x:c t=\"inlineStr\"><x:is><x:t>Produto</x:t></x:is></x:c></x:row>",
        "<x:row><x:c><x:v>1</x:v></x:c><x:c t=\"s\"><x:v>1</x:v></x:c></x:row>",
        "<x:row r=\"5\"><x:c r=\"A5\"><x:v>2</x:v></x:c></x:row>",
        "<x:row><x:c><x:v>3</x:v></x:c></x:row>",
        "</x:sheetData>",
        "</x:worksheet>"
    );

    let bytes = build_xlsx(&[
        ("_rels/.rels", STANDARD_ROOT_RELS),
        ("xl/workbook.xml", wb),
        ("xl/_rels/workbook.xml.rels", STANDARD_WB_RELS),
        ("xl/sharedStrings.xml", sst),
        ("xl/worksheets/sheet1.xml", sheet1),
    ]);

    let workbook = parse_xlsx(&bytes).unwrap();
    let sheet = &workbook.sheets[0];
    assert_eq!(sheet.name, "Proposta");
    let row_nums: Vec<u32> = sheet.rows.iter().map(|row| row.row_number).collect();
    assert_eq!(row_nums, [1, 2, 5, 6]);
    assert_eq!(sheet.rows[0].cell_at(0).unwrap().display_value(), "Lote");
    assert_eq!(
        sheet.rows[1].cell_at(1).unwrap().display_value(),
        "Caneta Azul"
    );
    assert_eq!(sheet.rows[3].cell_at(0).unwrap().reference, "A6");
}

#[test]
fn handles_empty_merged_range_without_panicking_or_dropping_row() {
    let wb = "<workbook xmlns:r=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships\"><sheets><sheet name=\"Planilha\" sheetId=\"1\" r:id=\"rId1\"/></sheets></workbook>";
    let sheet1 = concat!(
        "<worksheet>",
        "<sheetData>",
        "<row r=\"1\"><c r=\"A1\" t=\"inlineStr\"><is><t>Cabecalho</t></is></c></row>",
        "<row r=\"4\"><c r=\"A4\" t=\"inlineStr\"><is><t>Rodape</t></is></c></row>",
        "</sheetData>",
        "<mergeCells count=\"1\"><mergeCell ref=\"B3:C3\"/></mergeCells>",
        "</worksheet>"
    );

    let bytes = build_xlsx(&[
        ("_rels/.rels", STANDARD_ROOT_RELS),
        ("xl/workbook.xml", wb),
        ("xl/_rels/workbook.xml.rels", STANDARD_WB_RELS),
        ("xl/worksheets/sheet1.xml", sheet1),
    ]);

    let workbook = parse_xlsx(&bytes).unwrap();
    let sheet = &workbook.sheets[0];
    assert_eq!(sheet.merged_ranges.len(), 1);
    assert_eq!(sheet.merged_ranges[0].reference, "B3:C3");

    let row3 = sheet.row_by_number(3).unwrap();
    let master = row3.cell_at(1).unwrap();
    assert_eq!(master.reference, "B3");
    assert_eq!(master.value, XlsxCellValue::Blank);
    assert_eq!(master.display_value(), "");
}

#[test]
fn handles_missing_shared_strings_and_out_of_bounds_index_with_diagnostic() {
    let wb = "<workbook xmlns:r=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships\"><sheets><sheet name=\"Dados\" sheetId=\"1\" r:id=\"rId1\"/></sheets></workbook>";
    let wb_rels_no_sst = concat!(
        "<Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\">",
        "<Relationship Id=\"rId1\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet\" Target=\"worksheets/sheet1.xml\"/>",
        "</Relationships>"
    );
    let sheet1 = concat!(
        "<worksheet><sheetData>",
        "<row r=\"1\"><c r=\"A1\" t=\"s\"><v>42</v></c><c r=\"B1\"><v>100</v></c></row>",
        "</sheetData></worksheet>"
    );

    let bytes = build_xlsx(&[
        ("_rels/.rels", STANDARD_ROOT_RELS),
        ("xl/workbook.xml", wb),
        ("xl/_rels/workbook.xml.rels", wb_rels_no_sst),
        ("xl/worksheets/sheet1.xml", sheet1),
    ]);

    let workbook = parse_xlsx(&bytes).unwrap();
    let sheet = &workbook.sheets[0];
    assert_eq!(
        sheet.rows[0].cell_at(0).unwrap().value,
        XlsxCellValue::Blank
    );
    assert_eq!(sheet.rows[0].cell_at(1).unwrap().display_value(), "100");
    assert_eq!(workbook.diagnostics.len(), 1);
    assert_eq!(
        workbook.diagnostics[0].code,
        XlsxDiagnosticCode::SharedStringOutOfBounds
    );
    assert_eq!(workbook.diagnostics[0].cell_ref.as_deref(), Some("A1"));
}

#[test]
fn preserves_formula_with_cached_value_distinguishes_missing_vs_blank_and_emits_sectioned_csv() {
    let wb = concat!(
        "<workbook xmlns:r=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships\">",
        "<sheets>",
        "<sheet name=\"Resumo\" sheetId=\"1\" r:id=\"rId1\"/>",
        "<sheet name=\"Notas\" sheetId=\"2\" r:id=\"rId2\"/>",
        "</sheets>",
        "</workbook>"
    );
    let wb_rels = concat!(
        "<Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\">",
        "<Relationship Id=\"rId1\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet\" Target=\"worksheets/sheet1.xml\"/>",
        "<Relationship Id=\"rId2\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet\" Target=\"worksheets/sheet2.xml\"/>",
        "</Relationships>"
    );
    let sheet1 = concat!(
        "<worksheet><sheetData>",
        "<row r=\"1\"><c r=\"A1\" t=\"inlineStr\"><is><t>Item</t></is></c><c r=\"B1\" t=\"inlineStr\"><is><t>Obs</t></is></c><c r=\"C1\" t=\"inlineStr\"><is><t>Total</t></is></c></row>",
        "<row r=\"2\"><c r=\"A2\" t=\"inlineStr\"><is><t>Papel, \"A4\"</t></is></c><c r=\"B2\" t=\"inlineStr\"><is><t></t></is></c><c r=\"C2\"><f>SUM(D2:E2)</f><v>250.75</v></c></row>",
        "<row r=\"3\"><c r=\"A3\" t=\"inlineStr\"><is><t>Lapis</t></is></c></row>",
        "</sheetData></worksheet>"
    );
    let sheet2 = concat!(
        "<worksheet><sheetData>",
        "<row r=\"1\"><c r=\"A1\" t=\"inlineStr\"><is><t>Aprovado</t></is></c><c r=\"B1\" t=\"b\"><v>1</v></c></row>",
        "</sheetData></worksheet>"
    );

    let bytes = build_xlsx(&[
        ("_rels/.rels", STANDARD_ROOT_RELS),
        ("xl/workbook.xml", wb),
        ("xl/_rels/workbook.xml.rels", wb_rels),
        ("xl/worksheets/sheet1.xml", sheet1),
        ("xl/worksheets/sheet2.xml", sheet2),
    ]);

    let workbook = parse_xlsx(&bytes).unwrap();
    let resumo = workbook.sheet_by_name("Resumo").unwrap();

    let total_cell = resumo.rows[1].cell_at(2).unwrap();
    assert_eq!(total_cell.display_value(), "250.75");
    assert_eq!(total_cell.formula.as_deref(), Some("SUM(D2:E2)"));

    assert_eq!(resumo.lookup_by_header(0, "Obs"), XlsxCellLookup::Blank);
    assert_eq!(
        resumo.lookup_by_header(1, "Obs"),
        XlsxCellLookup::MissingCell
    );
    assert_eq!(
        resumo.lookup_by_header(0, "CNPJ"),
        XlsxCellLookup::MissingHeader
    );
    assert!(matches!(
        resumo.lookup_by_header(0, "Total"),
        XlsxCellLookup::Value(cell) if cell.display_value() == "250.75"
    ));

    let csv = workbook.to_csv();
    let expected = concat!(
        "# Resumo\r\n",
        "Item,Obs,Total\r\n",
        "\"Papel, \"\"A4\"\"\",,250.75\r\n",
        "Lapis,,\r\n\r\n",
        "# Notas\r\n",
        "Aprovado,TRUE"
    );
    assert_eq!(csv, expected);
}

#[test]
fn handles_strict_ooxml_multi_letter_columns_all_cell_types_and_truncated_sheet() {
    let strict_root_rels = concat!(
        "<Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\">",
        "<Relationship Id=\"rId1\" Type=\"http://purl.oclc.org/ooxml/officeDocument/relationships/officeDocument\" Target=\"custom/book.xml\"/>",
        "</Relationships>"
    );
    let wb = "<workbook xmlns:r=\"http://purl.oclc.org/ooxml/officeDocument/relationships\"><sheets><sheet name=\"Strict\" sheetId=\"1\" r:id=\"rId1\"/></sheets></workbook>";
    let wb_rels = concat!(
        "<Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\">",
        "<Relationship Id=\"rId1\" Type=\"http://purl.oclc.org/ooxml/officeDocument/relationships/worksheet\" Target=\"sheets/s1.xml\"/>",
        "</Relationships>"
    );
    let truncated_sheet = concat!(
        "<worksheet><sheetData>",
        "<row r=\"1\">",
        "<c r=\"A1\" t=\"b\"><v>0</v></c>",
        "<c r=\"B1\" t=\"e\"><v>#DIV/0!</v></c>",
        "<c r=\"C1\" t=\"d\"><v>2026-12-11</v></c>",
        "<c r=\"D1\" t=\"str\"><f>CONCAT(A1,B1)</f><v>resultado</v></c>",
        "<c r=\"E1\"><f>NOW()</f></c>",
        "<c r=\"AA1\" t=\"inlineStr\"><is><r><t>Col </t></r><r><t>27</t></r></is></c>",
        "</row>",
        "<row r=\"2\"><c r=\"A2\"><v>99</v></c><c r=\"B2\"><v>cut_off"
    );

    let bytes = build_xlsx(&[
        ("_rels/.rels", strict_root_rels),
        ("custom/book.xml", wb),
        ("custom/_rels/book.xml.rels", wb_rels),
        ("custom/sheets/s1.xml", truncated_sheet),
    ]);

    let workbook = parse_xlsx(&bytes).unwrap();
    assert!(workbook.truncated);
    assert!(
        workbook
            .diagnostics
            .iter()
            .any(|diag| diag.code == XlsxDiagnosticCode::TruncatedPart)
    );
    let sheet = &workbook.sheets[0];
    assert!(sheet.truncated);
    assert_eq!(
        sheet.rows[0].cell_at(0).unwrap().value,
        XlsxCellValue::Bool(false)
    );
    assert_eq!(
        sheet.rows[0].cell_at(1).unwrap().value,
        XlsxCellValue::Error(String::from("#DIV/0!"))
    );
    assert_eq!(
        sheet.rows[0].cell_at(2).unwrap().value,
        XlsxCellValue::Date(String::from("2026-12-11"))
    );
    assert_eq!(
        sheet.rows[0].cell_at(3).unwrap().display_value(),
        "resultado"
    );
    assert_eq!(
        sheet.rows[0].cell_at(3).unwrap().formula.as_deref(),
        Some("CONCAT(A1,B1)")
    );
    assert_eq!(
        sheet.rows[0].cell_at(4).unwrap().value,
        XlsxCellValue::Blank
    );
    assert_eq!(
        sheet.rows[0].cell_at(4).unwrap().formula.as_deref(),
        Some("NOW()")
    );
    assert_eq!(sheet.rows[0].cell_at(26).unwrap().display_value(), "Col 27");
}

#[test]
#[ignore = "timing report: cargo test --release -p signature-kit-xlsx reports_timings -- --ignored --nocapture"]
#[expect(
    clippy::print_stderr,
    reason = "the timing report is the output of this ignored test"
)]
fn reports_timings() {
    use core::fmt::Write as _;
    use std::time::Instant;

    const RUNS: u32 = 30;
    let wb = "<workbook xmlns:r=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships\"><sheets><sheet name=\"Itens\" sheetId=\"1\" r:id=\"rId1\"/></sheets></workbook>";
    let sst = "<sst><si><t>Caneta Esferogr\u{e1}fica Azul</t></si><si><t>UN</t></si></sst>";
    let mut sheet = String::from(
        "<worksheet><sheetData><row r=\"1\"><c r=\"A1\" t=\"inlineStr\"><is><t>Item</t></is></c><c r=\"B1\" t=\"inlineStr\"><is><t>Descricao</t></is></c><c r=\"C1\" t=\"inlineStr\"><is><t>Unid</t></is></c><c r=\"D1\" t=\"inlineStr\"><is><t>Valor</t></is></c></row>",
    );
    for row in 2_u32..=1_001 {
        write!(
            sheet,
            "<row r=\"{row}\"><c r=\"A{row}\"><v>{row}</v></c><c r=\"B{row}\" t=\"s\"><v>0</v></c><c r=\"C{row}\" t=\"s\"><v>1</v></c><c r=\"D{row}\"><v>19.90</v></c></row>"
        )
        .unwrap();
    }
    sheet.push_str("</sheetData></worksheet>");
    let archive = build_xlsx(&[
        ("_rels/.rels", STANDARD_ROOT_RELS),
        ("xl/workbook.xml", wb),
        ("xl/_rels/workbook.xml.rels", STANDARD_WB_RELS),
        ("xl/sharedStrings.xml", sst),
        ("xl/worksheets/sheet1.xml", &sheet),
    ]);

    drop(parse_xlsx(&archive).unwrap());
    let started = Instant::now();
    for _ in 0..RUNS {
        drop(parse_xlsx(&archive).unwrap());
    }
    let avg_us = started
        .elapsed()
        .as_micros()
        .checked_div(u128::from(RUNS))
        .unwrap();
    eprintln!(
        "xlsx parse_xlsx ({} zip bytes, {} xml bytes, 1000 rows x 4 cols): {avg_us} us (mean of {RUNS})",
        archive.len(),
        sheet.len()
    );
}

fn styled_workbook(epoch: &str, cells: &str) -> crate::XlsxWorkbook {
    let book = format!(
        r#"<workbook><workbookPr date1904="{epoch}"/><sheets><sheet name="Datas &amp; valores" r:id="rId1"/></sheets></workbook>"#
    );
    let sheet = format!("<worksheet><sheetData><row>{cells}</row></sheetData></worksheet>");
    let styles = r#"<styleSheet><numFmts>
      <numFmt numFmtId="164" formatCode="[$-416]dd/mm/yyyy &quot;at&quot; hh:mm:ss"/>
      <numFmt numFmtId="165" formatCode="&quot;R$ &quot;#,##0.00"/>
      <numFmt numFmtId="166" formatCode="[Red]#,##0.00"/>
      <numFmt numFmtId="167" formatCode="0.00\m\s &quot;days&quot;"/>
      <numFmt numFmtId="168" formatCode="[h]:mm:ss"/>
      <numFmt numFmtId="169" formatCode="mm:ss;[HH]"/>
      </numFmts><cellStyleXfs><xf numFmtId="14"/></cellStyleXfs>
      <cellXfs><xf/><xf numFmtId="14"/><xf numFmtId="164"></xf><xf numFmtId="165"/>
      <xf numFmtId="166"/><xf numFmtId="167"/><xf numFmtId="36"/><xf numFmtId="50"/>
      <xf numFmtId="46"/><xf numFmtId="45"/><xf numFmtId="47"/><xf numFmtId="168"/><xf numFmtId="169"/></cellXfs></styleSheet>"#;
    parse_xlsx(&build_xlsx(&[
        ("_rels/.rels", STANDARD_ROOT_RELS),
        ("xl/workbook.xml", &book),
        ("xl/_rels/workbook.xml.rels", STANDARD_WB_RELS),
        ("xl/styles.xml", styles),
        ("xl/worksheets/sheet1.xml", &sheet),
    ]))
    .unwrap()
}

#[test]
fn serial_epochs_round_seconds_and_preserve_cached_formulas() {
    let workbook = styled_workbook(
        "0",
        r#"
       <c s="1"><v>0</v></c><c s="1"><v>1</v></c><c s="6"><v>59</v></c>
       <c s="7" t="n"><v>60</v></c><c s="2"><f>A1+61.5</f><v>61.5</v></c>
       <c s="2"><v>2.556925E4</v></c><c s="2"><v>45292.99998842592</v></c>
       <c s="1"><v>2958465</v></c><c s="1"><v>60.999999999</v></c>"#,
    );
    let cells = &workbook.sheets[0].rows[0].cells;
    assert_eq!(cells[4].formula.as_deref(), Some("A1+61.5"));
    let expected = [
        "1899-12-31",
        "1900-01-01",
        "1900-02-28",
        "1900-02-29",
        "1900-03-01T12:00:00",
        "1970-01-01T06:00:00",
        "2024-01-01T23:59:59",
        "9999-12-31",
        "1900-03-01",
    ];
    assert_eq!(cells.len(), expected.len());
    for (cell, iso) in cells.iter().zip(expected) {
        assert_eq!(cell.value, XlsxCellValue::Date(iso.to_owned()));
    }
    for flag in ["1", "true"] {
        let mac = styled_workbook(
            flag,
            r#"<c s="1"><v>0</v></c><c s="2"><v>59.25</v></c><c s="1"><v>2957004</v></c>"#,
        );
        let values = &mac.sheets[0].rows[0].cells;
        assert_eq!(values[0].display_value(), "1904-01-01");
        assert_eq!(values[1].display_value(), "1904-02-29T06:00:00");
        assert_eq!(values[2].value, XlsxCellValue::Number("2957004".to_owned()));
    }
}

#[test]
fn currency_escaped_literals_and_invalid_serials_remain_numbers() {
    let workbook = styled_workbook(
        "false",
        r#"
        <c s="0"><v>12</v></c><c s="3"><v>1250.00</v></c><c s="4"><v>1</v></c>
        <c s="5"><v>2</v></c><c s="99"><v>60</v></c><c><v>3</v></c>
        <c s="1"><v>-1</v></c><c s="1"><v>NaN</v></c><c s="2"><v>inf</v></c>
        <c s="1"><v>2958466</v></c><c s="1"><v>1e300</v></c><c s="1"><v>1.2.3</v></c>
        <c s="1" t="str"><v>60</v></c><c s="1" t="b"><v>1</v></c>"#,
    );
    let cells = &workbook.sheets[0].rows[0].cells;
    assert!(
        cells[..12]
            .iter()
            .all(|cell| matches!(cell.value, XlsxCellValue::Number(_)))
    );
    assert_eq!(cells[1].display_value(), "1250.00");
    assert_eq!(cells[12].value, XlsxCellValue::Text("60".to_owned()));
    assert_eq!(cells[13].value, XlsxCellValue::Bool(true));
}

#[test]
fn writer_roundtrips_sparse_sheets_escaping_and_typed_cached_values() {
    let mut workbook = styled_workbook(
        "0",
        r#"
        <c t="inlineStr"><is><t> A &amp; B &lt;C&gt; &quot;D&quot; &#13;&#10;</t></is></c>
        <c s="2"><v>45292.5</v></c><c t="b"><v>0</v></c><c/>
        <c t="str"><f>IF(A1&lt;B1,"x","y")</f><v>x</v></c>
        <c t="e"><v>#N/A</v></c><c r="AA1"><f>1+2</f><v>3.00</v></c><c><f>NOW()</f></c>"#,
    );
    let mut second = workbook.sheets[0].clone();
    second.name = "A & B 'Q' sheet".to_owned();
    workbook.sheets.push(second);
    let bytes = crate::write_xlsx(&workbook).unwrap();
    assert_eq!(parse_xlsx(&bytes).unwrap(), workbook);
    workbook.sheets[0].name = "bad/name".to_owned();
    assert_eq!(
        crate::write_xlsx(&workbook).unwrap_err().code(),
        crate::XlsxErrorCode::InvalidPackage
    );
}

#[test]
fn elapsed_time_is_numeric_and_excel_leap_day_round_trips() {
    for token in ["h", "HH", "M", "mm", "s", "Ss"] {
        assert!(!custom_date(&format!("[{token}]:mm:ss")));
    }
    let book = styled_workbook(
        "0",
        r#"<c s="8"><v>1.5</v></c><c s="9"><v>1.5</v></c><c s="10"><v>1.5</v></c><c s="11"><v>1.5</v></c><c s="12"><v>1.5</v></c><c s="1"><v>60</v></c><c s="2"><v>60.5</v></c><c s="2"><v>60.999988426</v></c>"#,
    );
    let cells = &book.sheets[0].rows[0].cells;
    for cell in &cells[..5] {
        assert_eq!(cell.value, XlsxCellValue::Number("1.5".to_owned()));
    }
    assert_eq!(cells[6].display_value(), "1900-02-29T12:00:00");
    assert_eq!(cells[7].display_value(), "1900-02-29T23:59:59");
    assert_eq!(
        parse_xlsx(&crate::write_xlsx(&book).unwrap()).unwrap(),
        book
    );
}

#[test]
fn writer_rejects_conflicting_coordinates_and_sheet_names() {
    let book = styled_workbook("0", "<c><v>1</v></c>");
    let invalid = |candidate: &crate::XlsxWorkbook| {
        assert_eq!(
            crate::write_xlsx(candidate).unwrap_err().code(),
            crate::XlsxErrorCode::InvalidPackage
        );
    };
    for name in [
        "",
        " ",
        "12345678901234567890123456789012",
        "illegal?",
        "'bad",
        "DATAS & VALORES",
    ] {
        let mut other = book.clone();
        let mut sheet = book.sheets[0].clone();
        sheet.name = name.to_owned();
        other.sheets.push(sheet);
        invalid(&other);
    }
    let mut duplicate = book.clone();
    duplicate.sheets[0].rows[0]
        .cells
        .push(book.sheets[0].rows[0].cells[0].clone());
    invalid(&duplicate);
    let mut repeated = book.clone();
    repeated.sheets[0].rows.push(book.sheets[0].rows[0].clone());
    invalid(&repeated);
}
