use crate::date::leap_day_serial;
use crate::parse::format_cell_ref;
use crate::{
    XlsxCell, XlsxCellValue, XlsxError, XlsxErrorCode, XlsxResult, XlsxSheet, XlsxWorkbook,
};
use alloc::collections::BTreeSet;
use alloc::format;
use core::fmt::Write as _;
use signature_kit_zip::ZipWriter;

const MAIN: &str = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const REL: &str = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const REL_ROOT: &str =
    r#"<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">"#;
const CONTENT: &str = "application/vnd.openxmlformats-officedocument.spreadsheetml";
const INVALID: XlsxError = XlsxError::new(XlsxErrorCode::InvalidPackage, "Invalid worksheet data");

fn escape(out: &mut String, value: &str) -> XlsxResult<()> {
    for ch in value.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            '\r' => out.push_str("&#13;"),
            '\t' | '\n' => out.push(ch),
            '\0'..='\u{1f}' | '\u{fffe}' | '\u{ffff}' => return Err(INVALID),
            _ => out.push(ch),
        }
    }
    Ok(())
}

fn push_cell(xml: &mut String, row: u32, cell: &XlsxCell) -> XlsxResult<()> {
    if cell.column >= 0x4000 {
        return Err(INVALID);
    }
    let reference = format_cell_ref(cell.column, row);
    let serial = if let XlsxCellValue::Date(value) = &cell.value
        && value.starts_with("1900-02-29")
    {
        Some(leap_day_serial(value).ok_or(INVALID)?)
    } else {
        None
    };
    let kind = match &cell.value {
        XlsxCellValue::Blank | XlsxCellValue::Number(_) => "",
        XlsxCellValue::Bool(_) => " t=\"b\"",
        XlsxCellValue::Date(_) if serial.is_some() => " s=\"1\"",
        XlsxCellValue::Date(value) if value.contains('T') => " t=\"d\" s=\"2\"",
        XlsxCellValue::Date(_) => " t=\"d\" s=\"1\"",
        XlsxCellValue::Error(_) => " t=\"e\"",
        XlsxCellValue::Text(_) if cell.formula.is_some() => " t=\"str\"",
        XlsxCellValue::Text(_) => " t=\"inlineStr\"",
    };
    write!(xml, "<c r=\"{reference}\"{kind}>").map_err(|_error| INVALID)?;
    if let Some(formula) = &cell.formula {
        xml.push_str("<f>");
        escape(xml, formula)?;
        xml.push_str("</f>");
    }
    match &cell.value {
        XlsxCellValue::Blank => {}
        XlsxCellValue::Text(text) if cell.formula.is_none() => {
            xml.push_str("<is><t xml:space=\"preserve\">");
            escape(xml, text)?;
            xml.push_str("</t></is>");
        }
        XlsxCellValue::Bool(flag) => xml.push_str(if *flag { "<v>1</v>" } else { "<v>0</v>" }),
        XlsxCellValue::Number(_)
        | XlsxCellValue::Error(_)
        | XlsxCellValue::Text(_)
        | XlsxCellValue::Date(_) => {
            xml.push_str("<v>");
            escape(
                xml,
                serial.as_deref().unwrap_or_else(|| cell.display_value()),
            )?;
            xml.push_str("</v>");
        }
    }
    xml.push_str("</c>");
    Ok(())
}

fn worksheet(sheet: &XlsxSheet) -> XlsxResult<Vec<u8>> {
    let mut xml = format!("<worksheet xmlns=\"{MAIN}\"><sheetData>");
    let mut rows = BTreeSet::new();
    let mut columns = BTreeSet::new();
    for row in &sheet.rows {
        let number = row.row_number;
        if !(1..=0x0010_0000).contains(&number) || !rows.insert(number) {
            return Err(INVALID);
        }
        write!(xml, "<row r=\"{number}\">").map_err(|_error| INVALID)?;
        columns.clear();
        for cell in &row.cells {
            if !columns.insert(cell.column) {
                return Err(INVALID);
            }
            push_cell(&mut xml, number, cell)?;
        }
        xml.push_str("</row>");
    }
    xml.push_str("</sheetData>");
    if !sheet.merged_ranges.is_empty() {
        xml.push_str("<mergeCells>");
        for range in &sheet.merged_ranges {
            xml.push_str("<mergeCell ref=\"");
            escape(&mut xml, &range.reference)?;
            xml.push_str("\"/>");
        }
        xml.push_str("</mergeCells>");
    }
    xml.push_str("</worksheet>");
    Ok(xml.into_bytes())
}

#[expect(
    clippy::missing_errors_doc,
    clippy::missing_inline_in_public_items,
    reason = "internal XLSX package serialization"
)]
pub fn write_xlsx(workbook: &XlsxWorkbook) -> XlsxResult<Vec<u8>> {
    if workbook.sheets.is_empty() {
        return Err(XlsxError::new(
            XlsxErrorCode::EmptyWorkbook,
            "No worksheets",
        ));
    }
    let mut zip = ZipWriter::new();
    zip.add_entry_owned("_rels/.rels".to_owned(),format!(r#"{REL_ROOT}<Relationship Id="rId1" Type="{REL}/officeDocument" Target="xl/workbook.xml"/></Relationships>"#).into_bytes());
    zip.add_entry_owned("xl/styles.xml".to_owned(),format!(r#"<styleSheet xmlns="{MAIN}"><fonts count="1"><font/></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border/></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="3"><xf numFmtId="0" xfId="0"/><xf numFmtId="14" xfId="0" applyNumberFormat="1"/><xf numFmtId="22" xfId="0" applyNumberFormat="1"/></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>"#).into_bytes());
    let mut content = format!(
        r#"<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="{CONTENT}.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="{CONTENT}.styles+xml"/>"#
    );
    let mut book = format!(r#"<workbook xmlns="{MAIN}" xmlns:r="{REL}"><sheets>"#);
    let mut rels =
        format!(r#"{REL_ROOT}<Relationship Id="styles" Type="{REL}/styles" Target="styles.xml"/>"#);
    let mut names = BTreeSet::new();
    for (index, sheet) in workbook.sheets.iter().enumerate() {
        if sheet.name.trim().is_empty()
            || sheet.name.starts_with('\'')
            || sheet.name.ends_with('\'')
            || sheet.name.chars().any(char::is_control)
            || sheet.name.chars().count() > 31
            || !names.insert(sheet.name.to_lowercase())
            || sheet.name.contains(['[', ']', ':', '*', '?', '/', '\\'])
        {
            return Err(INVALID);
        }
        let id = index.saturating_add(1);
        let path = format!("worksheets/sheet{id}.xml");
        zip.add_entry_owned(format!("xl/{path}"), worksheet(sheet)?);
        book.push_str("<sheet name=\"");
        escape(&mut book, &sheet.name)?;
        write!(book, r#"" sheetId="{id}" r:id="rId{id}"/>"#).map_err(|_error| INVALID)?;
        write!(
            rels,
            r#"<Relationship Id="rId{id}" Type="{REL}/worksheet" Target="{path}"/>"#
        )
        .map_err(|_error| INVALID)?;
        write!(
            content,
            r#"<Override PartName="/xl/{path}" ContentType="{CONTENT}.worksheet+xml"/>"#
        )
        .map_err(|_error| INVALID)?;
    }
    book.push_str("</sheets></workbook>");
    rels.push_str("</Relationships>");
    content.push_str("</Types>");
    zip.add_entry_owned("xl/workbook.xml".to_owned(), book.into_bytes());
    zip.add_entry_owned("xl/_rels/workbook.xml.rels".to_owned(), rels.into_bytes());
    zip.add_entry_owned("[Content_Types].xml".to_owned(), content.into_bytes());
    zip.finish().map_err(|_error| INVALID)
}
