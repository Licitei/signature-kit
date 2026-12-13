use crate::error::{CsvError, CsvErrorCode, CsvResult};
use crate::write::{CsvWriteFormat, write_csv};
use core::str;

const UTF8_BOM_BYTES: [u8; 3] = [0xEF, 0xBB, 0xBF];

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[non_exhaustive]
pub enum CsvCellLookup<'cell> {
    Blank,
    MissingCell,
    MissingHeader,
    Value(&'cell str),
}

#[derive(Clone, Copy, Debug, Default, Eq, Hash, PartialEq)]
#[non_exhaustive]
pub enum CsvDelimiter {
    #[default]
    Auto,
    Comma,
    Custom(u8),
    Semicolon,
    Tab,
}

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
#[non_exhaustive]
pub enum CsvDiagnosticCode {
    MalformedQuote,
    UnterminatedQuote,
}

#[derive(Clone, Debug, Eq, PartialEq)]
#[expect(
    clippy::exhaustive_structs,
    reason = "plain CSV diagnostic record with code and 0-based coordinates"
)]
pub struct CsvDiagnostic {
    pub code: CsvDiagnosticCode,
    pub column: usize,
    pub row: usize,
}

#[derive(Clone, Debug, Eq, PartialEq)]
#[expect(
    clippy::exhaustive_structs,
    reason = "plain parsed CSV document holding headers, rows, delimiter, and diagnostics"
)]
pub struct CsvDocument {
    pub delimiter: u8,
    pub diagnostics: Vec<CsvDiagnostic>,
    pub had_bom: bool,
    pub headers: Option<Vec<String>>,
    pub rows: Vec<CsvRow>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[expect(
    clippy::exhaustive_structs,
    reason = "plain CSV parser options struct with explicit fields and Default"
)]
pub struct CsvOptions {
    pub delimiter: CsvDelimiter,
    pub has_header: bool,
    pub max_bytes: usize,
    pub max_columns: usize,
    pub max_rows: usize,
    pub unwrap_whole_line_quotes: bool,
}

#[derive(Clone, Debug, Eq, PartialEq)]
#[expect(
    clippy::exhaustive_structs,
    reason = "plain CSV row holding ordered field strings"
)]
pub struct CsvRow {
    pub fields: Vec<String>,
}

struct ParsedRecord {
    fields: Vec<String>,
    had_doubled_quote: bool,
    single_quoted_line: bool,
}

struct RecordParser<'data> {
    bytes: &'data [u8],
    cursor: usize,
    delimiter: u8,
    diagnostics: Vec<CsvDiagnostic>,
    input: &'data str,
    max_columns: usize,
    row_index: usize,
}

impl Default for CsvOptions {
    #[inline]
    fn default() -> Self {
        Self {
            delimiter: CsvDelimiter::Auto,
            has_header: true,
            max_bytes: 64_usize.saturating_mul(1024).saturating_mul(1024),
            max_columns: 4_096,
            max_rows: 1_000_000,
            unwrap_whole_line_quotes: false,
        }
    }
}

impl CsvDocument {
    #[must_use]
    #[expect(
        clippy::missing_inline_in_public_items,
        reason = "resolves four-state column lookup distinguishing missing header, missing cell, blank, and value"
    )]
    pub fn cell_by_header(&self, row_index: usize, header_name: &str) -> CsvCellLookup<'_> {
        let Some(col_idx) = self.header_index(header_name) else {
            return CsvCellLookup::MissingHeader;
        };
        let Some(row) = self.rows.get(row_index) else {
            return CsvCellLookup::MissingCell;
        };
        let Some(val) = row.field(col_idx) else {
            return CsvCellLookup::MissingCell;
        };
        if val.is_empty() {
            CsvCellLookup::Blank
        } else {
            CsvCellLookup::Value(val)
        }
    }

    #[inline]
    #[must_use]
    pub fn header_index(&self, header_name: &str) -> Option<usize> {
        let headers = self.headers.as_ref()?;
        headers.iter().position(|name| name == header_name)
    }

    #[must_use]
    #[expect(
        clippy::missing_inline_in_public_items,
        reason = "serializes parsed document back into RFC 4180 or Excel BR CSV"
    )]
    pub fn to_csv(&self, format: CsvWriteFormat) -> String {
        let mut all_rows: Vec<&[String]> = Vec::with_capacity(
            self.rows
                .len()
                .saturating_add(usize::from(self.headers.is_some())),
        );
        if let Some(headers) = &self.headers {
            all_rows.push(headers.as_slice());
        }
        for row in &self.rows {
            all_rows.push(row.fields.as_slice());
        }
        write_csv(&all_rows, format)
    }
}

impl CsvRow {
    #[inline]
    #[must_use]
    pub fn field(&self, index: usize) -> Option<&str> {
        self.fields.get(index).map(String::as_str)
    }

    #[inline]
    #[must_use]
    pub const fn is_empty(&self) -> bool {
        self.fields.is_empty()
    }

    #[inline]
    #[must_use]
    pub const fn len(&self) -> usize {
        self.fields.len()
    }
}

impl<'data> RecordParser<'data> {
    const fn new(input: &'data str, delimiter: u8, max_columns: usize) -> Self {
        Self {
            bytes: input.as_bytes(),
            cursor: 0,
            delimiter,
            diagnostics: Vec::new(),
            input,
            max_columns,
            row_index: 0,
        }
    }

    fn next_record(&mut self) -> CsvResult<Option<ParsedRecord>> {
        if self.cursor >= self.bytes.len() {
            return Ok(None);
        }

        let mut fields = Vec::new();
        let mut first_was_quoted = false;
        let mut had_doubled_quote = false;
        let mut col_index = 0_usize;

        loop {
            if fields.len() >= self.max_columns {
                return Err(CsvError::new(
                    CsvErrorCode::TooManyColumns,
                    "CSV row exceeds maximum column limit",
                ));
            }

            let is_quoted = self.bytes.get(self.cursor).copied() == Some(b'"');
            if col_index == 0 {
                first_was_quoted = is_quoted;
            }

            let (field_value, doubled) = if is_quoted {
                self.read_quoted_field(col_index)
            } else {
                (self.read_unquoted_field(col_index), false)
            };
            if doubled {
                had_doubled_quote = true;
            }
            fields.push(field_value);
            col_index = col_index.saturating_add(1);

            match self.bytes.get(self.cursor).copied() {
                Some(byte) if byte == self.delimiter => {
                    self.cursor = self.cursor.saturating_add(1);
                }
                Some(b'\r') => {
                    self.cursor = self.cursor.saturating_add(1);
                    if self.bytes.get(self.cursor).copied() == Some(b'\n') {
                        self.cursor = self.cursor.saturating_add(1);
                    }
                    break;
                }
                Some(b'\n') => {
                    self.cursor = self.cursor.saturating_add(1);
                    break;
                }
                None | Some(_) => {
                    break;
                }
            }
        }

        self.row_index = self.row_index.saturating_add(1);
        let single_quoted_line = fields.len() == 1 && first_was_quoted;
        Ok(Some(ParsedRecord {
            fields,
            had_doubled_quote,
            single_quoted_line,
        }))
    }

    fn read_quoted_field(&mut self, col_index: usize) -> (String, bool) {
        self.cursor = self.cursor.saturating_add(1);
        let mut out = String::new();
        let mut seg_start = self.cursor;
        let mut had_doubled = false;
        let mut closed = false;

        while let Some(&byte) = self.bytes.get(self.cursor) {
            if byte == b'"' {
                if let Some(chunk) = self.input.get(seg_start..self.cursor) {
                    out.push_str(chunk);
                }
                let next_pos = self.cursor.saturating_add(1);
                if self.bytes.get(next_pos).copied() == Some(b'"') {
                    out.push('"');
                    had_doubled = true;
                    self.cursor = next_pos.saturating_add(1);
                    seg_start = self.cursor;
                    continue;
                }
                self.cursor = next_pos;
                closed = true;
                break;
            }
            self.cursor = self.cursor.saturating_add(1);
        }

        if !closed {
            if let Some(tail) = self.input.get(seg_start..self.cursor) {
                out.push_str(tail);
            }
            self.diagnostics.push(CsvDiagnostic {
                code: CsvDiagnosticCode::UnterminatedQuote,
                column: col_index,
                row: self.row_index,
            });
            return (out, had_doubled);
        }

        if let Some(&after) = self.bytes.get(self.cursor)
            && after != self.delimiter
            && after != b'\r'
            && after != b'\n'
        {
            self.diagnostics.push(CsvDiagnostic {
                code: CsvDiagnosticCode::MalformedQuote,
                column: col_index,
                row: self.row_index,
            });
            let trail_start = self.cursor;
            while let Some(&byte) = self.bytes.get(self.cursor) {
                if byte == self.delimiter || byte == b'\r' || byte == b'\n' {
                    break;
                }
                self.cursor = self.cursor.saturating_add(1);
            }
            if let Some(trailing) = self.input.get(trail_start..self.cursor) {
                out.push_str(trailing);
            }
        }

        (out, had_doubled)
    }

    fn read_unquoted_field(&mut self, col_index: usize) -> String {
        let start = self.cursor;
        let mut saw_stray_quote = false;
        while let Some(&byte) = self.bytes.get(self.cursor) {
            if byte == self.delimiter || byte == b'\r' || byte == b'\n' {
                break;
            }
            if byte == b'"' && !saw_stray_quote {
                saw_stray_quote = true;
                self.diagnostics.push(CsvDiagnostic {
                    code: CsvDiagnosticCode::MalformedQuote,
                    column: col_index,
                    row: self.row_index,
                });
            }
            self.cursor = self.cursor.saturating_add(1);
        }
        String::from(self.input.get(start..self.cursor).unwrap_or_default())
    }
}

fn count_unquoted_delimiter(line: &str, delimiter: u8) -> usize {
    let bytes = line.as_bytes();
    let mut in_quotes = false;
    let mut count = 0_usize;
    let mut index = 0_usize;
    while let Some(&byte) = bytes.get(index) {
        if byte == b'"' {
            if in_quotes && bytes.get(index.saturating_add(1)).copied() == Some(b'"') {
                index = index.saturating_add(2);
                continue;
            }
            in_quotes = !in_quotes;
        } else if !in_quotes && byte == delimiter {
            count = count.saturating_add(1);
        }
        index = index.saturating_add(1);
    }
    count
}

fn extract_sample_lines(input: &str, sample: fn(&str) -> String) -> Vec<String> {
    let mut samples = Vec::new();
    let bytes = input.as_bytes();
    let mut start = 0_usize;
    let mut index = 0_usize;
    let mut in_quotes = false;

    while index <= bytes.len() && samples.len() < 20 {
        let at_end = index == bytes.len();
        let byte = bytes.get(index).copied();
        if !at_end && byte == Some(b'"') {
            if in_quotes && bytes.get(index.saturating_add(1)).copied() == Some(b'"') {
                index = index.saturating_add(2);
                continue;
            }
            in_quotes = !in_quotes;
            index = index.saturating_add(1);
            continue;
        }
        if at_end || (!in_quotes && matches!(byte, Some(b'\n' | b'\r'))) {
            let line = input.get(start..index).unwrap_or_default();
            if !line.trim().is_empty() {
                samples.push(sample(line));
            }
            if byte == Some(b'\r') && bytes.get(index.saturating_add(1)).copied() == Some(b'\n') {
                index = index.saturating_add(2);
            } else {
                index = index.saturating_add(1);
            }
            start = index;
            continue;
        }
        index = index.saturating_add(1);
    }

    samples
}

fn maybe_unwrap_whole_line(
    record: ParsedRecord,
    delimiter: u8,
    max_columns: usize,
    expected_columns: usize,
    is_first_row: usize,
) -> CsvResult<Vec<String>> {
    if !record.single_quoted_line {
        return Ok(record.fields);
    }
    let Some(inner) = record.fields.first() else {
        return Ok(record.fields);
    };
    if !inner.as_bytes().contains(&delimiter) {
        return Ok(record.fields);
    }
    let allow_unwrap = expected_columns >= 2 || record.had_doubled_quote || is_first_row == 0;
    if !allow_unwrap {
        return Ok(record.fields);
    }

    let mut inner_parser = RecordParser::new(inner, delimiter, max_columns);
    let Some(reparsed) = inner_parser.next_record()? else {
        return Ok(record.fields);
    };
    if reparsed.fields.len() >= 2 && inner_parser.cursor >= inner.len() {
        Ok(reparsed.fields)
    } else {
        Ok(record.fields)
    }
}

#[expect(
    clippy::missing_errors_doc,
    clippy::missing_inline_in_public_items,
    reason = "internal crate error contract is CsvResult"
)]
pub fn parse_csv(input: &str) -> CsvResult<CsvDocument> {
    parse_csv_with_options(input, CsvOptions::default())
}

#[expect(
    clippy::missing_errors_doc,
    clippy::missing_inline_in_public_items,
    reason = "internal crate error contract is CsvResult"
)]
pub fn parse_csv_bytes(bytes: &[u8]) -> CsvResult<CsvDocument> {
    parse_csv_bytes_with_options(bytes, CsvOptions::default())
}

#[expect(
    clippy::missing_errors_doc,
    clippy::missing_inline_in_public_items,
    reason = "internal crate error contract is CsvResult"
)]
pub fn parse_csv_bytes_with_options(bytes: &[u8], options: CsvOptions) -> CsvResult<CsvDocument> {
    if bytes.len() > options.max_bytes {
        return Err(CsvError::new(
            CsvErrorCode::DocumentTooLarge,
            "CSV document exceeds size limit",
        ));
    }
    let (had_bom, body) = bytes
        .strip_prefix(&UTF8_BOM_BYTES)
        .map_or((false, bytes), |stripped| (true, stripped));
    let text = str::from_utf8(body)
        .map_err(|_utf8| CsvError::new(CsvErrorCode::InvalidUtf8, "invalid UTF-8 in CSV"))?;
    let mut doc = parse_csv_str_inner(text, options)?;
    if had_bom {
        doc.had_bom = true;
    }
    Ok(doc)
}

fn parse_csv_str_inner(input: &str, options: CsvOptions) -> CsvResult<CsvDocument> {
    if input.len() > options.max_bytes {
        return Err(CsvError::new(
            CsvErrorCode::DocumentTooLarge,
            "CSV document exceeds size limit",
        ));
    }
    let (had_bom, cleaned) = input
        .strip_prefix('\u{FEFF}')
        .map_or((false, input), |stripped| (true, stripped));

    let delimiter = match options.delimiter {
        CsvDelimiter::Auto if options.unwrap_whole_line_quotes => {
            detect(cleaned, unwrap_sample_candidate)
        }
        CsvDelimiter::Auto => sniff_delimiter(cleaned),
        CsvDelimiter::Comma => b',',
        CsvDelimiter::Semicolon => b';',
        CsvDelimiter::Tab => b'\t',
        CsvDelimiter::Custom(byte) => byte,
    };

    let mut parser = RecordParser::new(cleaned, delimiter, options.max_columns);
    let mut all_rows: Vec<Vec<String>> = Vec::new();
    let mut expected_columns = 0_usize;

    while let Some(record) = parser.next_record()? {
        if all_rows.len() >= options.max_rows {
            return Err(CsvError::new(
                CsvErrorCode::TooManyRows,
                "CSV exceeds maximum row limit",
            ));
        }
        let row_num = all_rows.len();
        let fields = if options.unwrap_whole_line_quotes {
            maybe_unwrap_whole_line(
                record,
                delimiter,
                options.max_columns,
                expected_columns,
                row_num,
            )?
        } else {
            record.fields
        };
        if row_num == 0 {
            expected_columns = fields.len();
        }
        all_rows.push(fields);
    }

    let (headers, data_rows) = if options.has_header {
        let mut iter = all_rows.into_iter();
        let first = iter.next();
        let rows: Vec<CsvRow> = iter.map(|fields| CsvRow { fields }).collect();
        (first, rows)
    } else {
        let rows: Vec<CsvRow> = all_rows
            .into_iter()
            .map(|fields| CsvRow { fields })
            .collect();
        (None, rows)
    };

    Ok(CsvDocument {
        delimiter,
        diagnostics: parser.diagnostics,
        had_bom,
        headers,
        rows: data_rows,
    })
}

#[expect(
    clippy::missing_errors_doc,
    clippy::missing_inline_in_public_items,
    reason = "internal crate error contract is CsvResult"
)]
pub fn parse_csv_with_options(input: &str, options: CsvOptions) -> CsvResult<CsvDocument> {
    parse_csv_str_inner(input, options)
}

fn score_delimiter(samples: &[String], delimiter: u8) -> u64 {
    let mut counts = Vec::with_capacity(samples.len());
    let mut non_zero_lines = 0_u64;
    let mut total = 0_u64;

    for sample in samples {
        let count = count_unquoted_delimiter(sample, delimiter);
        counts.push(count);
        if count > 0 {
            non_zero_lines = non_zero_lines.saturating_add(1);
            total = total.saturating_add(u64::try_from(count).unwrap_or(u64::MAX));
        }
    }
    if non_zero_lines == 0 {
        return 0;
    }

    let first_count = counts.first().copied().unwrap_or(0);
    let mut consistent_with_first = 0_u64;
    for &count in &counts {
        if count == first_count && first_count > 0 {
            consistent_with_first = consistent_with_first.saturating_add(1);
        }
    }
    let header_bonus = if first_count > 0 { 100_u64 } else { 0_u64 };
    consistent_with_first
        .saturating_mul(1_000)
        .saturating_add(non_zero_lines.saturating_mul(50))
        .saturating_add(header_bonus)
        .saturating_add(total)
}

#[must_use]
#[expect(
    clippy::missing_inline_in_public_items,
    reason = "sniffs delimiter across sampled lines between comma and semicolon"
)]
pub fn sniff_delimiter(input: &str) -> u8 {
    detect(input, str::to_owned)
}

fn detect(input: &str, sample: fn(&str) -> String) -> u8 {
    let cleaned = input.strip_prefix('\u{FEFF}').unwrap_or(input);
    let samples = extract_sample_lines(cleaned, sample);
    if samples.is_empty() {
        return b',';
    }
    let comma_score = score_delimiter(&samples, b',');
    let semi_score = score_delimiter(&samples, b';');
    if semi_score > comma_score { b';' } else { b',' }
}

fn unwrap_sample_candidate(line: &str) -> String {
    let trimmed = line.trim();
    if trimmed.len() >= 2
        && trimmed.starts_with('"')
        && trimmed.ends_with('"')
        && count_unquoted_delimiter(trimmed, b',') == 0
        && count_unquoted_delimiter(trimmed, b';') == 0
    {
        let inner = trimmed
            .get(1..trimmed.len().saturating_sub(1))
            .unwrap_or_default();
        return inner.replace("\"\"", "\"");
    }
    String::from(line)
}

#[cfg(kani)]
mod proofs {
    use super::count_unquoted_delimiter;

    #[kani::proof]
    #[kani::unwind(9)]
    fn semicolons_outside_quotes() {
        let bytes: [u8; 6] = kani::any();
        let Ok(line) = core::str::from_utf8(&bytes) else {
            return;
        };
        let count = count_unquoted_delimiter(line, b';');
        let mut quotes = 0;
        let mut expected = 0;
        for byte in bytes {
            if byte == b'"' {
                quotes += 1;
            } else if byte == b';' && quotes % 2 == 0 {
                expected += 1;
            }
        }
        assert_eq!(count, expected);
        kani::cover!(line == "\";\"\";\"" && count == 0);
        kani::cover!(count == 6);
        kani::cover!(quotes == 1 && count == 1);
    }
}
