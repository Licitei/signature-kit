use crate::date::{Epoch, custom_date, serial_date};
use crate::error::{XlsxError, XlsxErrorCode, XlsxResult};
use crate::model::{
    XlsxCell, XlsxCellValue, XlsxDiagnostic, XlsxDiagnosticCode, XlsxMergedRange, XlsxRow,
    XlsxSheet, XlsxWorkbook,
};
use alloc::{format, vec};
use core::mem;
use signature_kit_xml::{
    OpcPackage, OpcRelationship, XmlAttribute, XmlEvent, XmlHandler, XmlLimits, XmlScanner,
    attr_value, attr_value_with_prefix, decode_entities,
};
use signature_kit_zip::ZipLimits;

#[derive(Clone, Copy, Eq, PartialEq)]
enum CellTextTarget {
    Formula,
    InlineContainer,
    InlineText,
    None,
    Value,
}

#[derive(Clone, Copy, Eq, PartialEq)]
enum CellTypeTag {
    Bool,
    Date,
    Error,
    InlineStr,
    Number,
    Serial,
    SharedString,
    Str,
}

struct CellBuilder {
    cell_type: CellTypeTag,
    column: u32,
    formula: String,
    has_formula: bool,
    has_inline_str: bool,
    has_value: bool,
    inline_str: String,
    reference: String,
    value_raw: String,
}

struct DateStyles {
    epoch: Epoch,
    formats: Vec<bool>,
}

struct SheetEntry {
    name: String,
    rel_id: String,
}

struct SheetParserState<'ctx> {
    cell: Option<CellBuilder>,
    col_cursor: u32,
    dates: &'ctx DateStyles,
    diagnostics: &'ctx mut Vec<XlsxDiagnostic>,
    in_row: bool,
    merged_ranges: Vec<XlsxMergedRange>,
    phonetic_depth: usize,
    row_cells: Vec<XlsxCell>,
    row_cursor: u32,
    rows: Vec<XlsxRow>,
    shared_strings: &'ctx [String],
    sheet_name: &'ctx str,
    text_target: CellTextTarget,
}

impl CellTypeTag {
    fn from_attr(raw: Option<&str>) -> Self {
        match raw {
            Some("b") => Self::Bool,
            Some("d") => Self::Date,
            Some("e") => Self::Error,
            Some("inlineStr") => Self::InlineStr,
            Some("s") => Self::SharedString,
            Some("str") => Self::Str,
            _ => Self::Number,
        }
    }
}

impl XmlHandler for SheetParserState<'_> {
    fn handle_empty_element(&mut self, local: &str, attrs: &[XmlAttribute<'_>]) {
        if self.phonetic_depth > 0 {
            return;
        }
        match local {
            "row" => {
                self.start_row(attrs);
                self.finalize_row();
            }
            "c" => {
                if self.in_row {
                    self.start_cell(attrs);
                    self.finalize_cell();
                }
            }
            "mergeCell" => {
                self.record_merge_cell(attrs);
            }
            "v" => {
                if let Some(cell) = &mut self.cell {
                    cell.has_value = true;
                }
            }
            "is" => {
                if let Some(cell) = &mut self.cell {
                    cell.has_inline_str = true;
                }
            }
            _ => {}
        }
    }

    fn handle_end_element(&mut self, local: &str) {
        if self.phonetic_depth > 0 {
            self.phonetic_depth = self.phonetic_depth.saturating_sub(1);
            return;
        }
        match local {
            "v" | "f" | "is" => {
                self.text_target = CellTextTarget::None;
            }
            "t" => {
                if self.text_target == CellTextTarget::InlineText {
                    self.text_target = CellTextTarget::InlineContainer;
                }
            }
            "c" => {
                self.text_target = CellTextTarget::None;
                self.finalize_cell();
            }
            "row" => {
                self.finalize_row();
            }
            _ => {}
        }
    }

    fn handle_start_element(&mut self, local: &str, attrs: &[XmlAttribute<'_>]) {
        if self.phonetic_depth > 0 {
            self.phonetic_depth = self.phonetic_depth.saturating_add(1);
            return;
        }
        if local == "rPh" {
            self.phonetic_depth = 1;
            return;
        }
        match local {
            "row" => {
                self.start_row(attrs);
            }
            "c" => {
                if self.in_row {
                    self.start_cell(attrs);
                }
            }
            "v" => {
                if let Some(cell) = &mut self.cell {
                    cell.has_value = true;
                    self.text_target = CellTextTarget::Value;
                }
            }
            "f" => {
                if let Some(cell) = &mut self.cell {
                    cell.has_formula = true;
                    self.text_target = CellTextTarget::Formula;
                }
            }
            "is" => {
                if let Some(cell) = &mut self.cell {
                    cell.has_inline_str = true;
                    self.text_target = CellTextTarget::InlineContainer;
                }
            }
            "t" => {
                if self.text_target == CellTextTarget::InlineContainer {
                    self.text_target = CellTextTarget::InlineText;
                }
            }
            "mergeCell" => {
                self.record_merge_cell(attrs);
            }
            _ => {}
        }
    }

    fn handle_text(&mut self, text: &str) {
        if self.phonetic_depth > 0 {
            return;
        }
        let Some(cell) = &mut self.cell else {
            return;
        };
        match self.text_target {
            CellTextTarget::Value => cell.value_raw.push_str(text),
            CellTextTarget::Formula => cell.formula.push_str(text),
            CellTextTarget::InlineText => cell.inline_str.push_str(text),
            CellTextTarget::InlineContainer | CellTextTarget::None => {}
        }
    }
}

impl<'ctx> SheetParserState<'ctx> {
    fn finalize_cell(&mut self) {
        let Some(builder) = self.cell.take() else {
            return;
        };
        let formula = builder.has_formula.then_some(builder.formula);
        let value = match builder.cell_type {
            CellTypeTag::SharedString => {
                if !builder.has_value {
                    XlsxCellValue::Blank
                } else if let Ok(index) = builder.value_raw.trim().parse::<usize>()
                    && let Some(text) = self.shared_strings.get(index)
                {
                    if text.is_empty() {
                        XlsxCellValue::Blank
                    } else {
                        XlsxCellValue::Text(text.clone())
                    }
                } else {
                    self.diagnostics.push(XlsxDiagnostic {
                        cell_ref: Some(builder.reference.clone()),
                        code: XlsxDiagnosticCode::SharedStringOutOfBounds,
                        detail: format!(
                            "shared string index '{}' out of bounds (table len {})",
                            builder.value_raw.trim(),
                            self.shared_strings.len()
                        ),
                        sheet: Some(self.sheet_name.to_owned()),
                    });
                    XlsxCellValue::Blank
                }
            }
            CellTypeTag::InlineStr => {
                if builder.has_inline_str {
                    XlsxCellValue::Text(builder.inline_str)
                } else {
                    XlsxCellValue::Blank
                }
            }
            CellTypeTag::Str => {
                if builder.has_value {
                    XlsxCellValue::Text(builder.value_raw)
                } else {
                    XlsxCellValue::Blank
                }
            }
            CellTypeTag::Bool => {
                if builder.has_value {
                    let trimmed = builder.value_raw.trim();
                    let flag = trimmed == "1" || trimmed.eq_ignore_ascii_case("true");
                    XlsxCellValue::Bool(flag)
                } else {
                    XlsxCellValue::Blank
                }
            }
            CellTypeTag::Error => {
                if !builder.has_value || builder.value_raw.is_empty() {
                    XlsxCellValue::Blank
                } else {
                    XlsxCellValue::Error(builder.value_raw)
                }
            }
            CellTypeTag::Date => {
                if !builder.has_value || builder.value_raw.is_empty() {
                    XlsxCellValue::Blank
                } else {
                    XlsxCellValue::Date(builder.value_raw)
                }
            }
            CellTypeTag::Number | CellTypeTag::Serial => {
                if !builder.has_value || builder.value_raw.is_empty() {
                    XlsxCellValue::Blank
                } else if builder.cell_type == CellTypeTag::Serial
                    && let Some(iso) = serial_date(&builder.value_raw, self.dates.epoch)
                {
                    XlsxCellValue::Date(iso)
                } else {
                    XlsxCellValue::Number(builder.value_raw)
                }
            }
        };

        self.row_cells.push(XlsxCell {
            column: builder.column,
            formula,
            reference: builder.reference,
            value,
        });
    }

    fn finalize_row(&mut self) {
        if !self.in_row {
            return;
        }
        self.finalize_cell();
        let mut cells = mem::take(&mut self.row_cells);
        cells.sort_by_key(|cell| cell.column);
        self.rows.push(XlsxRow {
            cells,
            row_number: self.row_cursor,
        });
        self.in_row = false;
        self.col_cursor = 0;
    }

    const fn new(
        sheet_name: &'ctx str,
        shared_strings: &'ctx [String],
        dates: &'ctx DateStyles,
        diagnostics: &'ctx mut Vec<XlsxDiagnostic>,
    ) -> Self {
        Self {
            cell: None,
            col_cursor: 0,
            dates,
            diagnostics,
            in_row: false,
            merged_ranges: Vec::new(),
            phonetic_depth: 0,
            row_cells: Vec::new(),
            row_cursor: 0,
            rows: Vec::new(),
            shared_strings,
            sheet_name,
            text_target: CellTextTarget::None,
        }
    }

    fn record_merge_cell(&mut self, attrs: &[XmlAttribute<'_>]) {
        if let Some(ref_val) = attr_value(attrs, "ref")
            && let Some(range) = XlsxMergedRange::parse(ref_val.as_ref())
        {
            self.merged_ranges.push(range);
        }
    }

    fn start_cell(&mut self, attrs: &[XmlAttribute<'_>]) {
        let raw_ref = attr_value(attrs, "r");
        let (column, reference) = if let Some(ref_str) = raw_ref
            && let Some((parsed_col, _parsed_row)) = parse_cell_coord(ref_str.as_ref())
        {
            self.col_cursor = parsed_col.saturating_add(1);
            (parsed_col, ref_str.into_owned())
        } else {
            let inferred_col = self.col_cursor;
            self.col_cursor = self.col_cursor.saturating_add(1);
            (inferred_col, format_cell_ref(inferred_col, self.row_cursor))
        };

        let cell_type = match attr_value(attrs, "t").as_deref() {
            None | Some("n")
                if attr_value(attrs, "s")
                    .and_then(|style| style.parse::<usize>().ok())
                    .and_then(|index| self.dates.formats.get(index))
                    .copied()
                    == Some(true) =>
            {
                CellTypeTag::Serial
            }
            tag => CellTypeTag::from_attr(tag),
        };
        self.cell = Some(CellBuilder {
            cell_type,
            column,
            formula: String::new(),
            has_formula: false,
            has_inline_str: false,
            has_value: false,
            inline_str: String::new(),
            reference,
            value_raw: String::new(),
        });
    }

    fn start_row(&mut self, attrs: &[XmlAttribute<'_>]) {
        if self.in_row {
            self.finalize_row();
        }
        let next_row = attr_value(attrs, "r")
            .and_then(|val| val.trim().parse::<u32>().ok())
            .filter(|&num| num > 0)
            .unwrap_or_else(|| self.row_cursor.saturating_add(1));
        self.row_cursor = next_row;
        self.col_cursor = 0;
        self.row_cells.clear();
        self.in_row = true;
    }
}

impl XlsxMergedRange {
    #[inline]
    #[must_use]
    pub fn parse(reference: &str) -> Option<Self> {
        let trimmed = reference.trim();
        let (start_str, end_str) = trimmed.split_once(':').unwrap_or((trimmed, trimmed));
        let (start_col, start_row) = parse_cell_coord(start_str)?;
        let (end_col, end_row) = parse_cell_coord(end_str)?;
        Some(Self {
            end_col: end_col.max(start_col),
            end_row: end_row.max(start_row),
            reference: trimmed.to_owned(),
            start_col: start_col.min(end_col),
            start_row: start_row.min(end_row),
        })
    }
}

fn column_index_to_letters(mut col: u32) -> String {
    let mut rev_bytes = Vec::with_capacity(6);
    loop {
        let rem = u8::try_from(col.rem_euclid(26)).unwrap_or(0);
        rev_bytes.push(b'A'.saturating_add(rem));
        if col < 26 {
            break;
        }
        col = col.div_euclid(26).saturating_sub(1);
    }
    let mut out = String::with_capacity(rev_bytes.len());
    while let Some(byte) = rev_bytes.pop() {
        out.push(char::from(byte));
    }
    out
}

pub(super) fn format_cell_ref(col: u32, row: u32) -> String {
    let letters = column_index_to_letters(col);
    format!("{letters}{row}")
}

fn load_date_formats(
    pkg: &OpcPackage<'_>,
    rels: &[OpcRelationship],
    limits: XmlLimits,
) -> XlsxResult<(Vec<bool>, bool)> {
    let path = rels
        .iter()
        .find(|rel| !rel.is_external && rel.rel_type_local() == "styles")
        .and_then(|rel| rel.target_path.as_deref())
        .unwrap_or("xl/styles.xml");
    let Some(bytes) = pkg.try_read_part(path)? else {
        return Ok((Vec::new(), false));
    };
    let mut scanner = XmlScanner::from_bytes(&bytes, limits)?;
    let mut custom = Vec::new();
    let mut formats = Vec::new();
    let mut section = None;
    while let Some(event) = scanner.next_event()? {
        match event {
            XmlEvent::StartElement { name, .. } if matches!(name.local, "numFmts" | "cellXfs") => {
                section = Some(name.local);
            }
            XmlEvent::EndElement { name } if section == Some(name.local) => section = None,
            XmlEvent::StartElement { name, attributes }
            | XmlEvent::EmptyElement { name, attributes } => {
                let id =
                    attr_value(&attributes, "numFmtId").and_then(|num| num.parse::<u32>().ok());
                match (section, name.local) {
                    (Some("numFmts"), "numFmt") => {
                        if let Some(num) = id
                            && attr_value(&attributes, "formatCode")
                                .is_some_and(|code| custom_date(&code))
                        {
                            custom.push(num);
                        }
                    }
                    (Some("cellXfs"), "xf") => formats.push(id),
                    _ => {}
                }
            }
            XmlEvent::Text(_) | XmlEvent::EndElement { .. } | XmlEvent::CData(_) => {}
        }
    }
    custom.sort_unstable();
    let dates = formats
        .into_iter()
        .map(|id| {
            id.is_some_and(|num| {
                matches!(num, 14..=22 | 27..=36 | 50..=58)
                    || (!(45..=47).contains(&num) && custom.binary_search(&num).is_ok())
            })
        })
        .collect();
    Ok((dates, scanner.is_truncated()))
}

fn load_shared_strings(
    pkg: &OpcPackage<'_>,
    wb_rels: &[OpcRelationship],
    xml_limits: XmlLimits,
    diagnostics: &mut Vec<XlsxDiagnostic>,
) -> XlsxResult<(Vec<String>, bool)> {
    let sst_path = wb_rels
        .iter()
        .find_map(|rel| {
            if !rel.is_external && rel.rel_type_local() == "sharedStrings" {
                rel.target_path.clone()
            } else {
                None
            }
        })
        .or_else(|| {
            pkg.has_part("xl/sharedStrings.xml")
                .then(|| "xl/sharedStrings.xml".to_owned())
        });

    let Some(path) = sst_path else {
        return Ok((Vec::new(), false));
    };
    let Some(raw) = pkg.try_read_part(&path)? else {
        return Ok((Vec::new(), false));
    };

    let mut scanner = XmlScanner::from_bytes(&raw, xml_limits)?;
    let mut table = Vec::new();
    let mut in_si = false;
    let mut in_t = false;
    let mut phonetic_depth = 0_usize;
    let mut current = String::new();

    while let Some(event) = scanner.next_event()? {
        match event {
            XmlEvent::StartElement { name, .. } => {
                if phonetic_depth > 0 {
                    phonetic_depth = phonetic_depth.saturating_add(1);
                    continue;
                }
                match name.local {
                    "rPh" => {
                        phonetic_depth = 1;
                    }
                    "si" => {
                        in_si = true;
                        current.clear();
                    }
                    "t" if in_si => {
                        in_t = true;
                    }
                    _ => {}
                }
            }
            XmlEvent::EmptyElement { name, .. } => {
                if phonetic_depth == 0 && name.local == "si" {
                    table.push(String::new());
                }
            }
            XmlEvent::EndElement { name } => {
                if phonetic_depth > 0 {
                    phonetic_depth = phonetic_depth.saturating_sub(1);
                    continue;
                }
                match name.local {
                    "t" => {
                        in_t = false;
                    }
                    "si" if in_si => {
                        table.push(mem::take(&mut current));
                        in_si = false;
                        in_t = false;
                    }
                    _ => {}
                }
            }
            XmlEvent::Text(raw_text) => {
                if phonetic_depth == 0 && in_si && in_t {
                    let decoded = decode_entities(raw_text);
                    current.push_str(decoded.as_ref());
                }
            }
            XmlEvent::CData(raw_text) => {
                if phonetic_depth == 0 && in_si && in_t {
                    current.push_str(raw_text);
                }
            }
        }
    }

    if in_si {
        table.push(current);
    }
    let truncated = scanner.is_truncated();
    if truncated {
        diagnostics.push(XlsxDiagnostic {
            cell_ref: None,
            code: XlsxDiagnosticCode::TruncatedPart,
            detail: format!("truncated shared strings part '{path}'"),
            sheet: None,
        });
    }
    Ok((table, truncated))
}

fn materialize_empty_merged_masters(rows: &mut Vec<XlsxRow>, merged_ranges: &[XlsxMergedRange]) {
    for range in merged_ranges {
        let row_pos = rows
            .iter()
            .position(|row| row.row_number == range.start_row);
        if let Some(idx) = row_pos {
            if let Some(row) = rows.get_mut(idx)
                && row.cell_at(range.start_col).is_none()
            {
                row.cells.push(XlsxCell {
                    column: range.start_col,
                    formula: None,
                    reference: format_cell_ref(range.start_col, range.start_row),
                    value: XlsxCellValue::Blank,
                });
                row.cells.sort_by_key(|cell| cell.column);
            }
        } else {
            let insert_at = rows
                .iter()
                .position(|row| row.row_number > range.start_row)
                .unwrap_or(rows.len());
            rows.insert(
                insert_at,
                XlsxRow {
                    cells: vec![XlsxCell {
                        column: range.start_col,
                        formula: None,
                        reference: format_cell_ref(range.start_col, range.start_row),
                        value: XlsxCellValue::Blank,
                    }],
                    row_number: range.start_row,
                },
            );
        }
    }
}

fn parse_cell_coord(reference: &str) -> Option<(u32, u32)> {
    let trimmed = reference.trim();
    let bytes = trimmed.as_bytes();
    let mut index = 0_usize;
    let mut col_one_based = 0_u32;
    let mut saw_letter = false;

    while let Some(&byte) = bytes.get(index) {
        if byte == b'$' {
            index = index.saturating_add(1);
            continue;
        }
        if byte.is_ascii_alphabetic() {
            let letter_val =
                u32::from(byte.to_ascii_uppercase().saturating_sub(b'A')).saturating_add(1);
            col_one_based = col_one_based.checked_mul(26)?.checked_add(letter_val)?;
            saw_letter = true;
            index = index.saturating_add(1);
        } else {
            break;
        }
    }
    if !saw_letter || col_one_based == 0 {
        return None;
    }

    if bytes.get(index).copied() == Some(b'$') {
        index = index.saturating_add(1);
    }
    let row_str = trimmed.get(index..)?;
    if row_str.is_empty() {
        return None;
    }
    let row_num = row_str.parse::<u32>().ok()?;
    if row_num == 0 {
        return None;
    }
    Some((col_one_based.saturating_sub(1), row_num))
}

fn parse_sheet_xml(
    sheet_name: &str,
    raw: &[u8],
    shared_strings: &[String],
    dates: &DateStyles,
    xml_limits: XmlLimits,
    diagnostics: &mut Vec<XlsxDiagnostic>,
) -> XlsxResult<XlsxSheet> {
    let mut scanner = XmlScanner::from_bytes(raw, xml_limits)?;
    let mut state = SheetParserState::new(sheet_name, shared_strings, dates, diagnostics);

    while let Some(event) = scanner.next_event()? {
        state.on_event(event);
    }

    state.finalize_row();
    state.rows.sort_by_key(|row| row.row_number);
    materialize_empty_merged_masters(&mut state.rows, &state.merged_ranges);

    let truncated = scanner.is_truncated();
    if truncated {
        state.diagnostics.push(XlsxDiagnostic {
            cell_ref: None,
            code: XlsxDiagnosticCode::TruncatedPart,
            detail: format!("truncated worksheet XML for '{sheet_name}'"),
            sheet: Some(sheet_name.to_owned()),
        });
    }

    Ok(XlsxSheet {
        merged_ranges: state.merged_ranges,
        name: sheet_name.to_owned(),
        rows: state.rows,
        truncated,
    })
}

fn parse_workbook_sheets(
    raw: &[u8],
    xml_limits: XmlLimits,
) -> XlsxResult<(Vec<SheetEntry>, Epoch, bool)> {
    let mut scanner = XmlScanner::from_bytes(raw, xml_limits)?;
    let mut entries = Vec::new();
    let mut epoch = Epoch::Excel1900;

    while let Some(event) = scanner.next_event()? {
        let (name, attrs) = match event {
            XmlEvent::StartElement { attributes, name }
            | XmlEvent::EmptyElement { attributes, name } => (name, attributes),
            XmlEvent::CData(_) | XmlEvent::EndElement { .. } | XmlEvent::Text(_) => continue,
        };
        if name.local == "workbookPr" {
            epoch = if matches!(
                attr_value(&attrs, "date1904").as_deref(),
                Some("1" | "true")
            ) {
                Epoch::Excel1904
            } else {
                Epoch::Excel1900
            };
        }
        if name.local != "sheet" {
            continue;
        }
        let Some(sheet_name) = attr_value(&attrs, "name") else {
            continue;
        };
        let Some(rel_id) =
            attr_value_with_prefix(&attrs, "r", "id").or_else(|| attr_value(&attrs, "id"))
        else {
            continue;
        };
        entries.push(SheetEntry {
            name: sheet_name.into_owned(),
            rel_id: rel_id.into_owned(),
        });
    }

    Ok((entries, epoch, scanner.is_truncated()))
}

#[expect(
    clippy::missing_errors_doc,
    clippy::missing_inline_in_public_items,
    reason = "internal crate error contract is XlsxResult"
)]
pub fn parse_xlsx(bytes: &[u8]) -> XlsxResult<XlsxWorkbook> {
    parse_xlsx_with_limits(bytes, ZipLimits::default(), XmlLimits::default())
}

#[expect(
    clippy::missing_errors_doc,
    clippy::missing_inline_in_public_items,
    reason = "internal crate error contract is XlsxResult"
)]
pub fn parse_xlsx_with_limits(
    bytes: &[u8],
    zip_limits: ZipLimits,
    xml_limits: XmlLimits,
) -> XlsxResult<XlsxWorkbook> {
    let pkg = OpcPackage::open_with_limits(bytes, zip_limits, xml_limits)?;
    let wb_part = pkg.main_document_part()?;
    let wb_rels = pkg.part_relationships(&wb_part)?;
    let raw_wb = pkg.read_part(&wb_part)?;

    let mut diagnostics = Vec::new();
    let (sheet_entries, epoch, wb_truncated) = parse_workbook_sheets(&raw_wb, xml_limits)?;
    if sheet_entries.is_empty() {
        return Err(XlsxError::new(
            XlsxErrorCode::EmptyWorkbook,
            "XLSX workbook declares no worksheets",
        ));
    }

    let (shared_strings, sst_truncated) =
        load_shared_strings(&pkg, &wb_rels, xml_limits, &mut diagnostics)?;
    let (formats, styles_truncated) = load_date_formats(&pkg, &wb_rels, xml_limits)?;
    let dates = DateStyles { epoch, formats };
    let mut any_truncated = wb_truncated || sst_truncated || styles_truncated;
    let mut sheets = Vec::with_capacity(sheet_entries.len());

    for entry in sheet_entries {
        let target_path = wb_rels.iter().find_map(|rel| {
            if rel.id == entry.rel_id && !rel.is_external {
                rel.target_path.as_deref()
            } else {
                None
            }
        });
        let Some(sheet_path) = target_path else {
            diagnostics.push(XlsxDiagnostic {
                cell_ref: None,
                code: XlsxDiagnosticCode::MissingWorksheetPart,
                detail: format!(
                    "missing relationship '{}' for sheet '{}'",
                    entry.rel_id, entry.name
                ),
                sheet: Some(entry.name),
            });
            continue;
        };
        let Some(raw_sheet) = pkg.try_read_part(sheet_path)? else {
            diagnostics.push(XlsxDiagnostic {
                cell_ref: None,
                code: XlsxDiagnosticCode::MissingWorksheetPart,
                detail: format!("missing worksheet part '{sheet_path}'"),
                sheet: Some(entry.name),
            });
            continue;
        };
        let sheet = parse_sheet_xml(
            &entry.name,
            &raw_sheet,
            &shared_strings,
            &dates,
            xml_limits,
            &mut diagnostics,
        )?;
        if sheet.truncated {
            any_truncated = true;
        }
        sheets.push(sheet);
    }

    if sheets.is_empty() {
        return Err(XlsxError::new(
            XlsxErrorCode::EmptyWorkbook,
            "XLSX workbook contains no readable worksheets",
        ));
    }

    Ok(XlsxWorkbook {
        diagnostics,
        sheets,
        truncated: any_truncated,
    })
}
