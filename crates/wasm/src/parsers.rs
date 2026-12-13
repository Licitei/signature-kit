#![expect(
    unsafe_code,
    reason = "the parser C ABI exchanges owned buffers with the host"
)]

use crate::zip::{
    self, Cursor, ZIP_CREATE_MAGIC, ZIP_CREATE_VERSION, ZIP_EXTRACT_MAGIC, ZIP_EXTRACT_VERSION,
    ZipCreateOutput, ZipExtractOutput,
};
use core::{ptr, slice};
use signature_kit_csv::{
    CsvDelimiter, CsvDiagnosticCode, CsvOptions, CsvWriteFormat, parse_csv_bytes_with_options,
    write_csv_bytes,
};
use signature_kit_docx::{DocxBlock, DocxHyperlink, parse_docx_with_limits};
#[cfg(feature = "pdf-abi")]
use signature_kit_pdf_core::failure::Failure as PdfFailure;
use signature_kit_rtf::{RtfLimits, parse_rtf_with_limits};
use signature_kit_xlsx::{
    XlsxCell, XlsxCellValue, XlsxDiagnosticCode, XlsxMergedRange, XlsxRow, XlsxSheet, XlsxWorkbook,
    XmlLimits, parse_xlsx_with_limits, write_xlsx,
};
use signature_kit_xml::{XmlEvent, XmlScanner, decode_entities};

const HEADER_LEN: usize = 8;
const STATUS_OK: u32 = 0;
const STATUS_FAILED: u32 = 1;
const CSV: u32 = 1;
const XLSX: u32 = 2;
const DOCX: u32 = 3;
const RTF: u32 = 4;
const ZIP_CREATE: u32 = 5;
const ZIP_EXTRACT: u32 = 6;
const WRITE_CSV: u32 = 7;
const WRITE_XLSX: u32 = 8;
const SCAN_XML: u32 = 9;
const ZIP_LIST: u32 = 10;
const ZIP_READ_ENTRY: u32 = 11;
const XML_START: u32 = 0;
const XML_EMPTY: u32 = 1;
const XML_END: u32 = 2;
const XML_TEXT: u32 = 3;
const XML_CDATA: u32 = 4;
const CELL_BLANK: u32 = 0;
const CELL_BOOL: u32 = 1;
const CELL_DATE: u32 = 2;
const CELL_ERROR: u32 = 3;
const CELL_NUMBER: u32 = 4;
const CELL_TEXT: u32 = 5;
const PARAGRAPH: u32 = 0;
const HEADING: u32 = 1;
const LIST_ITEM: u32 = 2;
const TABLE: u32 = 3;

pub(crate) type Outcome<T> = Result<T, Failure>;

#[derive(Debug)]
pub(crate) struct Failure(String);

#[derive(Debug)]
struct Writer(Vec<u8>);

#[cfg(feature = "pdf-abi")]
impl From<PdfFailure> for Failure {
    fn from(_failure: PdfFailure) -> Self {
        invalid()
    }
}

impl Failure {
    pub(crate) fn request(code: &str) -> Self {
        Self(String::from(code))
    }
}

impl Writer {
    fn done(self) -> Outcome<Self> {
        let _: u32 = len32(self.0.len())?;
        Ok(self)
    }

    fn links(&mut self, links: &[DocxHyperlink]) -> Outcome<()> {
        self.u32(len32(links.len())?);
        for link in links {
            self.text(&link.text)?;
            self.text(&link.url)?;
        }
        Ok(())
    }

    fn optional_text(&mut self, text: Option<&str>) -> Outcome<()> {
        self.u32(u32::from(text.is_some()));
        if let Some(value) = text {
            self.text(value)?;
        }
        Ok(())
    }

    fn publish(mut self, status: u32) -> *mut u8 {
        let Ok(total) = len32(self.0.len()) else {
            return ptr::null_mut();
        };
        let Some(header) = self.0.get_mut(..HEADER_LEN) else {
            return ptr::null_mut();
        };
        let (size, code) = header.split_at_mut(4);
        size.copy_from_slice(&total.to_le_bytes());
        code.copy_from_slice(&status.to_le_bytes());
        Box::into_raw(self.0.into_boxed_slice()).cast::<u8>()
    }

    fn strings(&mut self, items: &[String]) -> Outcome<()> {
        self.u32(len32(items.len())?);
        for item in items {
            self.text(item)?;
        }
        Ok(())
    }

    fn text(&mut self, text: &str) -> Outcome<()> {
        sized_bytes(self, text.as_bytes())
    }

    fn u32(&mut self, value: u32) {
        self.0.extend_from_slice(&value.to_le_bytes());
    }

    fn u64(&mut self, value: u64) {
        self.0.extend_from_slice(&value.to_le_bytes());
    }

    fn with_capacity(size: usize) -> Self {
        let mut data = Vec::with_capacity(size.saturating_add(HEADER_LEN));
        data.resize(HEADER_LEN, 0);
        Self(data)
    }
}

include!("zip_payload.rs");

fn len32(len: usize) -> Outcome<u32> {
    u32::try_from(len).map_err(|_overflow| Failure::request("Result too large"))
}

fn sized_bytes(out: &mut Writer, bytes: &[u8]) -> Outcome<()> {
    out.u32(len32(bytes.len())?);
    out.0.extend_from_slice(bytes);
    Ok(())
}

fn invalid() -> Failure {
    Failure::request("Malformed parser request")
}

fn limit(input: &mut Cursor<'_>, default: usize) -> Outcome<usize> {
    match input.u32()? {
        u32::MAX => Ok(default),
        value => usize::try_from(value).map_err(|_overflow| invalid()),
    }
}

fn xml_limits(input: &mut Cursor<'_>) -> Outcome<XmlLimits> {
    let defaults = XmlLimits::default();
    Ok(XmlLimits {
        max_bytes: limit(input, defaults.max_bytes)?,
        max_depth: limit(input, defaults.max_depth)?,
        max_attributes_per_tag: limit(input, defaults.max_attributes_per_tag)?,
        max_token_bytes: limit(input, defaults.max_token_bytes)?,
    })
}

fn data(mut input: Cursor<'_>) -> Outcome<&[u8]> {
    let bytes = input.bytes()?;
    input.finish()?;
    Ok(bytes)
}

fn csv(mut input: Cursor<'_>, out: &mut Writer) -> Outcome<()> {
    let defaults = CsvOptions::default();
    let options = CsvOptions {
        delimiter: match input.u32()? {
            0 => CsvDelimiter::Auto,
            44 => CsvDelimiter::Comma,
            59 => CsvDelimiter::Semicolon,
            9 => CsvDelimiter::Tab,
            _ => return Err(invalid()),
        },
        has_header: input.u32()? != 0,
        max_bytes: limit(&mut input, defaults.max_bytes)?,
        max_rows: limit(&mut input, defaults.max_rows)?,
        max_columns: limit(&mut input, defaults.max_columns)?,
        ..defaults
    };
    let doc = parse_csv_bytes_with_options(data(input)?, options)
        .map_err(|err| Failure::request(err.code().as_str()))?;
    out.u32(u32::from(doc.delimiter));
    out.u32(u32::from(doc.had_bom));
    out.u32(u32::from(doc.headers.is_some()));
    if let Some(headers) = doc.headers {
        out.strings(&headers)?;
    }
    out.u32(len32(doc.rows.len())?);
    for row in doc.rows {
        out.strings(&row.fields)?;
    }
    out.u32(len32(doc.diagnostics.len())?);
    for item in doc.diagnostics {
        out.text(match item.code {
            CsvDiagnosticCode::MalformedQuote => "malformedQuote",
            CsvDiagnosticCode::UnterminatedQuote => "unterminatedQuote",
            _ => return Err(invalid()),
        })?;
        out.u32(len32(item.row)?);
        out.u32(len32(item.column)?);
    }
    Ok(())
}

fn xlsx(mut input: Cursor<'_>, out: &mut Writer) -> Outcome<()> {
    let xml = xml_limits(&mut input)?;
    let (bytes, limits) = zip::archive_request(input)?;
    let doc = parse_xlsx_with_limits(bytes, limits, xml)
        .map_err(|err| Failure::request(err.code().as_str()))?;
    out.u32(u32::from(doc.truncated));
    out.u32(len32(doc.sheets.len())?);
    for sheet in doc.sheets {
        out.text(&sheet.name)?;
        out.u32(u32::from(sheet.truncated));
        out.u32(len32(sheet.rows.len())?);
        for row in sheet.rows {
            out.u32(row.row_number);
            out.u32(len32(row.cells.len())?);
            for cell in row.cells {
                out.u32(cell.column);
                out.text(&cell.reference)?;
                out.optional_text(cell.formula.as_deref())?;
                let tag = match cell.value {
                    XlsxCellValue::Blank => CELL_BLANK,
                    XlsxCellValue::Bool(_) => CELL_BOOL,
                    XlsxCellValue::Date(_) => CELL_DATE,
                    XlsxCellValue::Error(_) => CELL_ERROR,
                    XlsxCellValue::Number(_) => CELL_NUMBER,
                    XlsxCellValue::Text(_) => CELL_TEXT,
                    _ => return Err(invalid()),
                };
                out.u32(tag);
                if let XlsxCellValue::Bool(value) = cell.value {
                    out.u32(u32::from(value));
                } else if tag != CELL_BLANK {
                    out.text(cell.value.as_display_str())?;
                }
            }
        }
        out.u32(len32(sheet.merged_ranges.len())?);
        for range in sheet.merged_ranges {
            out.text(&range.reference)?;
            out.u32(range.start_col);
            out.u32(range.start_row);
            out.u32(range.end_col);
            out.u32(range.end_row);
        }
    }
    out.u32(len32(doc.diagnostics.len())?);
    for item in doc.diagnostics {
        out.text(match item.code {
            XlsxDiagnosticCode::MissingWorksheetPart => "missingWorksheetPart",
            XlsxDiagnosticCode::SharedStringOutOfBounds => "sharedStringOutOfBounds",
            XlsxDiagnosticCode::TruncatedPart => "truncatedPart",
            _ => return Err(invalid()),
        })?;
        out.text(&item.detail)?;
        out.optional_text(item.sheet.as_deref())?;
        out.optional_text(item.cell_ref.as_deref())?;
    }
    Ok(())
}

fn docx(mut input: Cursor<'_>, out: &mut Writer) -> Outcome<()> {
    let xml = xml_limits(&mut input)?;
    let (bytes, limits) = zip::archive_request(input)?;
    let doc = parse_docx_with_limits(bytes, limits, xml)
        .map_err(|err| Failure::request(err.code().as_str()))?;
    out.u32(u32::from(doc.truncated));
    out.links(&doc.hyperlinks)?;
    out.u32(len32(doc.blocks.len())?);
    for block in doc.blocks {
        match block {
            DocxBlock::Paragraph(paragraph) => {
                out.u32(PARAGRAPH);
                out.text(&paragraph.text)?;
                out.links(&paragraph.hyperlinks)?;
                out.optional_text(paragraph.style.as_deref())?;
            }
            DocxBlock::Heading {
                hyperlinks,
                level,
                text,
            } => {
                out.u32(HEADING);
                out.text(&text)?;
                out.links(&hyperlinks)?;
                out.u32(u32::from(level));
            }
            DocxBlock::ListItem {
                hyperlinks,
                level,
                ordered,
                text,
            } => {
                out.u32(LIST_ITEM);
                out.text(&text)?;
                out.links(&hyperlinks)?;
                out.u32(u32::from(level));
                out.u32(u32::from(ordered));
            }
            DocxBlock::Table(table) => {
                out.u32(TABLE);
                out.u32(len32(table.rows.len())?);
                for row in table.rows {
                    out.u32(len32(row.cells.len())?);
                    for cell in row.cells {
                        out.text(&cell.text)?;
                        out.links(&cell.hyperlinks)?;
                        out.u32(len32(cell.col_index)?);
                        out.u32(len32(cell.col_span)?);
                        out.u32(len32(cell.row_span)?);
                    }
                }
            }
            _ => return Err(invalid()),
        }
    }
    Ok(())
}

fn rtf(mut input: Cursor<'_>, out: &mut Writer) -> Outcome<()> {
    let defaults = RtfLimits::default();
    let limits = RtfLimits {
        max_bytes: limit(&mut input, defaults.max_bytes)?,
        max_depth: limit(&mut input, defaults.max_depth)?,
    };
    let doc = parse_rtf_with_limits(data(input)?, limits)
        .map_err(|err| Failure::request(err.code().as_str()))?;
    out.u32(u32::from(doc.codepage));
    out.text(&doc.text)?;
    out.strings(&doc.paragraphs)
}

fn csv_output(mut input: Cursor<'_>, out: &mut Writer) -> Outcome<()> {
    let format = match input.u32()? {
        0 => CsvWriteFormat::Rfc4180,
        1 => CsvWriteFormat::ExcelBr,
        _ => return Err(invalid()),
    };
    let mut rows = Vec::new();
    for _ in 0..input.u32()? {
        let mut fields = Vec::new();
        for _ in 0..input.u32()? {
            fields.push(input.text()?);
        }
        rows.push(fields);
    }
    input.finish()?;
    out.0.extend_from_slice(&write_csv_bytes(&rows, format));
    Ok(())
}

fn read_cell(input: &mut Cursor<'_>) -> Outcome<XlsxCell> {
    let column = input.u32()?;
    let formula = if input.u32()? == 0 {
        None
    } else {
        Some(input.text()?.to_owned())
    };
    let value = match input.u32()? {
        CELL_BLANK => XlsxCellValue::Blank,
        CELL_BOOL => XlsxCellValue::Bool(input.u32()? != 0),
        CELL_DATE => XlsxCellValue::Date(input.text()?.to_owned()),
        CELL_NUMBER => XlsxCellValue::Number(input.text()?.to_owned()),
        CELL_TEXT => XlsxCellValue::Text(input.text()?.to_owned()),
        CELL_ERROR => XlsxCellValue::Error(input.text()?.to_owned()),
        _ => return Err(invalid()),
    };
    Ok(XlsxCell {
        column,
        formula,
        reference: String::new(),
        value,
    })
}

fn xlsx_output(mut input: Cursor<'_>, out: &mut Writer) -> Outcome<()> {
    let mut sheets = Vec::new();
    for _ in 0..input.u32()? {
        let name = input.text()?.to_owned();
        let mut rows = Vec::new();
        for _ in 0..input.u32()? {
            let row_number = input.u32()?;
            let mut cells = Vec::new();
            for _ in 0..input.u32()? {
                cells.push(read_cell(&mut input)?);
            }
            rows.push(XlsxRow { cells, row_number });
        }
        let mut merged_ranges = Vec::new();
        for _ in 0..input.u32()? {
            merged_ranges.push(
                XlsxMergedRange::parse(input.text()?)
                    .ok_or_else(|| Failure::request("invalidOptions"))?,
            );
        }
        sheets.push(XlsxSheet {
            name,
            rows,
            merged_ranges,
            truncated: false,
        });
    }
    input.finish()?;
    let bytes = write_xlsx(&XlsxWorkbook {
        sheets,
        diagnostics: Vec::new(),
        truncated: false,
    })
    .map_err(|err| Failure::request(err.code().as_str()))?;
    out.0.extend_from_slice(&bytes);
    Ok(())
}

fn scan_xml(mut input: Cursor<'_>, out: &mut Writer) -> Outcome<()> {
    let limits = xml_limits(&mut input)?;
    let mut scanner = XmlScanner::from_bytes(data(input)?, limits)
        .map_err(|err| Failure::request(err.code().as_str()))?;
    let offset = out.0.len();
    let mut count = 0_u32;
    out.u32(0);
    while let Some(event) = scanner
        .next_event()
        .map_err(|err| Failure::request(err.code().as_str()))?
    {
        count = count.checked_add(1).ok_or_else(invalid)?;
        let empty = matches!(event, XmlEvent::EmptyElement { .. });
        match event {
            XmlEvent::StartElement { name, attributes }
            | XmlEvent::EmptyElement { name, attributes } => {
                out.u32(if empty { XML_EMPTY } else { XML_START });
                out.text(name.raw)?;
                out.u32(len32(attributes.len())?);
                for attr in attributes {
                    out.text(attr.name.raw)?;
                    out.text(&attr.decode_value())?;
                }
            }
            XmlEvent::EndElement { name } => {
                out.u32(XML_END);
                out.text(name.raw)?;
            }
            XmlEvent::Text(raw) => {
                out.u32(XML_TEXT);
                out.text(&decode_entities(raw))?;
            }
            XmlEvent::CData(raw) => {
                out.u32(XML_CDATA);
                out.text(raw)?;
            }
        }
    }
    out.0
        .get_mut(offset..offset.saturating_add(4))
        .ok_or_else(invalid)?
        .copy_from_slice(&count.to_le_bytes());
    out.u32(u32::from(scanner.is_truncated()));
    Ok(())
}

fn open_archive(input: Cursor<'_>) -> Outcome<signature_kit_zip::ZipArchive<'_>> {
    let (bytes, limits) = zip::archive_request(input)?;
    signature_kit_zip::read_zip_with_limits(bytes, limits)
        .map_err(|error| Failure::request(error.code().as_str()))
}

fn zip_list(input: Cursor<'_>, out: &mut Writer) -> Outcome<()> {
    let archive = open_archive(input)?;
    out.u32(len32(archive.len())?);
    for entry in archive.entries() {
        out.text(entry.name())?;
        out.u32(match entry.method() {
            signature_kit_zip::CompressionMethod::Store => 0,
            signature_kit_zip::CompressionMethod::Deflate => 1,
            _ => return Err(invalid()),
        });
        out.u32(entry.crc32());
        out.u64(entry.compressed_size());
        out.u64(entry.uncompressed_size());
        out.u32(u32::from(entry.is_dir()));
    }
    Ok(())
}

fn parse(operation: u32, request: &[u8]) -> Outcome<Writer> {
    if operation == ZIP_CREATE {
        return encode_zip_create(&zip::create(request)?);
    }
    if operation == ZIP_EXTRACT {
        return encode_zip_extract(&zip::extract(request)?);
    }
    let mut out = Writer::with_capacity(256);
    let input = Cursor::new(request);
    match operation {
        CSV => csv(input, &mut out)?,
        XLSX => xlsx(input, &mut out)?,
        DOCX => docx(input, &mut out)?,
        RTF => rtf(input, &mut out)?,
        WRITE_CSV => csv_output(input, &mut out)?,
        WRITE_XLSX => xlsx_output(input, &mut out)?,
        SCAN_XML => scan_xml(input, &mut out)?,
        ZIP_LIST => zip_list(input, &mut out)?,
        ZIP_READ_ENTRY => {
            let mut cursor = input;
            let name = cursor.text()?;
            let bytes = open_archive(cursor)?
                .read_by_name(name)
                .map_err(|err| Failure::request(err.code().as_str()))?;
            out.0.extend_from_slice(&bytes);
        }
        _ => return Err(invalid()),
    }
    out.done()
}

#[unsafe(no_mangle)]
pub(crate) extern "C" fn parsers_alloc(len: usize) -> *mut u8 {
    Box::into_raw(vec![0_u8; len.max(1)].into_boxed_slice()).cast::<u8>()
}

#[unsafe(no_mangle)]
pub(crate) unsafe extern "C" fn parsers_free(data: *mut u8, len: usize) {
    if !data.is_null() {
        // SAFETY: the host returns an owned allocation with its exact published size.
        drop(unsafe { Box::from_raw(ptr::slice_from_raw_parts_mut(data, len.max(1))) });
    }
}

#[unsafe(no_mangle)]
pub(crate) unsafe extern "C" fn parsers_run(
    operation: u32,
    data: *const u8,
    len: usize,
) -> *mut u8 {
    if data.is_null() {
        return ptr::null_mut();
    }
    // SAFETY: the host keeps this allocation initialized and immutable through the call.
    let request = unsafe { slice::from_raw_parts(data, len) };
    match parse(operation, request) {
        Ok(out) => out.publish(STATUS_OK),
        Err(err) => {
            let code = err.0.as_str();
            let mut out = Writer::with_capacity(code.len().saturating_add(HEADER_LEN));
            if out.text(code).is_err() {
                return ptr::null_mut();
            }
            out.publish(STATUS_FAILED)
        }
    }
}
