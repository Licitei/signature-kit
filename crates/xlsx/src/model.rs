#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[non_exhaustive]
pub enum XlsxCellLookup<'cell> {
    Blank,
    MissingCell,
    MissingHeader,
    Value(&'cell XlsxCell),
}

#[derive(Clone, Debug, Eq, PartialEq)]
#[non_exhaustive]
pub enum XlsxCellValue {
    Blank,
    Bool(bool),
    Date(String),
    Error(String),
    Number(String),
    Text(String),
}

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
#[non_exhaustive]
pub enum XlsxDiagnosticCode {
    MissingWorksheetPart,
    SharedStringOutOfBounds,
    TruncatedPart,
}

#[derive(Clone, Debug, Eq, PartialEq)]
#[expect(
    clippy::exhaustive_structs,
    reason = "plain parsed XLSX cell record with value and optional formula"
)]
pub struct XlsxCell {
    pub column: u32,
    pub formula: Option<String>,
    pub reference: String,
    pub value: XlsxCellValue,
}

#[derive(Clone, Debug, Eq, PartialEq)]
#[expect(
    clippy::exhaustive_structs,
    reason = "plain diagnostic record for non-fatal XLSX anomalies"
)]
pub struct XlsxDiagnostic {
    pub cell_ref: Option<String>,
    pub code: XlsxDiagnosticCode,
    pub detail: String,
    pub sheet: Option<String>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
#[expect(
    clippy::exhaustive_structs,
    reason = "plain merged cell coordinate range"
)]
pub struct XlsxMergedRange {
    pub end_col: u32,
    pub end_row: u32,
    pub reference: String,
    pub start_col: u32,
    pub start_row: u32,
}

#[derive(Clone, Debug, Eq, PartialEq)]
#[expect(
    clippy::exhaustive_structs,
    reason = "plain worksheet row holding 1-based row number and cells"
)]
pub struct XlsxRow {
    pub cells: Vec<XlsxCell>,
    pub row_number: u32,
}

#[derive(Clone, Debug, Eq, PartialEq)]
#[expect(
    clippy::exhaustive_structs,
    reason = "plain parsed worksheet with rows and merged ranges"
)]
pub struct XlsxSheet {
    pub merged_ranges: Vec<XlsxMergedRange>,
    pub name: String,
    pub rows: Vec<XlsxRow>,
    pub truncated: bool,
}

#[derive(Clone, Debug, Eq, PartialEq)]
#[expect(
    clippy::exhaustive_structs,
    reason = "plain parsed workbook holding sheets and non-fatal diagnostics"
)]
pub struct XlsxWorkbook {
    pub diagnostics: Vec<XlsxDiagnostic>,
    pub sheets: Vec<XlsxSheet>,
    pub truncated: bool,
}

impl XlsxCell {
    #[inline]
    #[must_use]
    pub const fn display_value(&self) -> &str {
        self.value.as_display_str()
    }
}

impl XlsxCellValue {
    #[inline]
    #[must_use]
    pub const fn as_display_str(&self) -> &str {
        match self {
            Self::Blank => "",
            Self::Bool(true) => "TRUE",
            Self::Bool(false) => "FALSE",
            Self::Date(val) | Self::Error(val) | Self::Number(val) | Self::Text(val) => {
                val.as_str()
            }
        }
    }

    #[inline]
    #[must_use]
    pub const fn is_blank(&self) -> bool {
        match self {
            Self::Blank => true,
            Self::Text(val) | Self::Number(val) | Self::Date(val) | Self::Error(val) => {
                val.is_empty()
            }
            Self::Bool(_) => false,
        }
    }
}

impl XlsxRow {
    #[inline]
    #[must_use]
    pub fn cell_at(&self, column: u32) -> Option<&XlsxCell> {
        self.cells.iter().find(|cell| cell.column == column)
    }

    #[inline]
    #[must_use]
    pub fn max_column(&self) -> Option<u32> {
        self.cells.iter().map(|cell| cell.column).max()
    }
}

impl XlsxSheet {
    #[must_use]
    #[expect(
        clippy::missing_inline_in_public_items,
        reason = "resolves column header lookup on the first row and returns four-state result"
    )]
    pub fn lookup_by_header(&self, data_row_index: usize, header_name: &str) -> XlsxCellLookup<'_> {
        let Some(header_row) = self.rows.first() else {
            return XlsxCellLookup::MissingHeader;
        };
        let Some(header_col) = header_row
            .cells
            .iter()
            .find_map(|cell| (cell.display_value() == header_name).then_some(cell.column))
        else {
            return XlsxCellLookup::MissingHeader;
        };
        let Some(row) = self.rows.get(data_row_index.saturating_add(1)) else {
            return XlsxCellLookup::MissingCell;
        };
        let Some(cell) = row.cell_at(header_col) else {
            return XlsxCellLookup::MissingCell;
        };
        if cell.value.is_blank() {
            XlsxCellLookup::Blank
        } else {
            XlsxCellLookup::Value(cell)
        }
    }

    #[inline]
    #[must_use]
    pub fn row_by_number(&self, row_number: u32) -> Option<&XlsxRow> {
        self.rows.iter().find(|row| row.row_number == row_number)
    }

    #[must_use]
    #[expect(
        clippy::missing_inline_in_public_items,
        reason = "formats worksheet rows into RFC 4180 CSV"
    )]
    pub fn to_csv(&self) -> String {
        let mut out = String::new();
        let max_col = self.rows.iter().filter_map(XlsxRow::max_column).max();
        let Some(last_col) = max_col else {
            return out;
        };

        for (row_idx, row) in self.rows.iter().enumerate() {
            if row_idx > 0 {
                out.push_str("\r\n");
            }
            for col in 0..=last_col {
                if col > 0 {
                    out.push(',');
                }
                let text = row.cell_at(col).map_or("", XlsxCell::display_value);
                push_rfc4180_field(&mut out, text);
            }
        }
        out
    }
}

impl XlsxWorkbook {
    #[inline]
    #[must_use]
    pub fn sheet_by_name(&self, name: &str) -> Option<&XlsxSheet> {
        self.sheets.iter().find(|sheet| sheet.name == name)
    }

    #[must_use]
    #[expect(
        clippy::missing_inline_in_public_items,
        reason = "formats all worksheets into sectioned RFC 4180 CSV"
    )]
    pub fn to_csv(&self) -> String {
        let mut out = String::new();
        for (index, sheet) in self.sheets.iter().enumerate() {
            if index > 0 {
                out.push_str("\r\n\r\n");
            }
            out.push_str("# ");
            out.push_str(&sheet.name);
            let body = sheet.to_csv();
            if !body.is_empty() {
                out.push_str("\r\n");
                out.push_str(&body);
            }
        }
        out
    }
}

fn push_rfc4180_field(out: &mut String, field: &str) {
    let needs_quote = field
        .bytes()
        .any(|byte| matches!(byte, b',' | b'"' | b'\r' | b'\n'));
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
