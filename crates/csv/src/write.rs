#[derive(Clone, Copy, Debug, Default, Eq, Hash, PartialEq)]
#[non_exhaustive]
pub enum CsvWriteFormat {
    ExcelBr,
    #[default]
    Rfc4180,
}

impl CsvWriteFormat {
    #[inline]
    #[must_use]
    pub const fn delimiter(self) -> u8 {
        match self {
            Self::ExcelBr => b';',
            Self::Rfc4180 => b',',
        }
    }

    #[inline]
    #[must_use]
    pub const fn include_bom(self) -> bool {
        matches!(self, Self::ExcelBr)
    }
}

#[inline]
pub fn push_escaped_field(out: &mut String, field: &str, delimiter: u8) {
    let needs_quote = field
        .bytes()
        .any(|byte| byte == delimiter || matches!(byte, b',' | b';' | b'"' | b'\r' | b'\n'));
    if !needs_quote {
        out.push_str(field);
        return;
    }
    out.push('"');
    for ch in field.chars() {
        if ch == '"' {
            out.push_str("\"\"");
        } else {
            out.push(ch);
        }
    }
    out.push('"');
}

#[must_use]
#[expect(
    clippy::missing_inline_in_public_items,
    reason = "serializes rows into RFC 4180 or Excel BR CSV string"
)]
pub fn write_csv<R, S>(rows: &[R], format: CsvWriteFormat) -> String
where
    R: AsRef<[S]>,
    S: AsRef<str>,
{
    let delimiter = format.delimiter();
    let delimiter_char = char::from(delimiter);
    let mut out = String::new();
    if format.include_bom() {
        out.push('\u{FEFF}');
    }
    for (row_idx, row) in rows.iter().enumerate() {
        if row_idx > 0 {
            out.push_str("\r\n");
        }
        if let [only] = row.as_ref()
            && only.as_ref().is_empty()
        {
            out.push_str("\"\"");
            continue;
        }
        for (col_idx, field) in row.as_ref().iter().enumerate() {
            if col_idx > 0 {
                out.push(delimiter_char);
            }
            push_escaped_field(&mut out, field.as_ref(), delimiter);
        }
    }
    out
}

#[must_use]
#[expect(
    clippy::missing_inline_in_public_items,
    reason = "serializes rows into UTF-8 CSV bytes"
)]
pub fn write_csv_bytes<R, S>(rows: &[R], format: CsvWriteFormat) -> Vec<u8>
where
    R: AsRef<[S]>,
    S: AsRef<str>,
{
    write_csv(rows, format).into_bytes()
}
