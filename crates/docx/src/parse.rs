use crate::error::{DocxError, DocxErrorCode, DocxResult};
use crate::model::{
    DocxBlock, DocxDocument, DocxHyperlink, DocxParagraph, DocxTable, DocxTableCell, DocxTableRow,
};
use alloc::borrow::Cow;
use core::mem;
use signature_kit_xml::{
    OpcPackage, OpcRelationship, XmlAttribute, XmlEvent, XmlLimits, XmlScanner, attr_value,
    attr_value_with_prefix, decode_entities,
};
use signature_kit_zip::ZipLimits;

#[derive(Clone, Copy, Eq, PartialEq)]
enum VMergeKind {
    Continue,
    None,
    Restart,
}

struct ActiveHyperlink {
    text: String,
    url: String,
}

struct CellBuilder {
    col_span: usize,
    hyperlinks: Vec<DocxHyperlink>,
    paragraphs: Vec<String>,
    vmerge: VMergeKind,
}

struct NumberingMap {
    abstract_ordered: Vec<(String, u8, bool)>,
    num_to_abstract: Vec<(String, String)>,
}

struct ParagraphBuilder {
    active_link: Option<ActiveHyperlink>,
    hyperlinks: Vec<DocxHyperlink>,
    in_num_pr: bool,
    in_p_pr: bool,
    list_level: u8,
    num_id: Option<String>,
    outline_lvl: Option<u8>,
    style: Option<String>,
    text: String,
}

struct ParserState<'rels> {
    all_hyperlinks: Vec<DocxHyperlink>,
    blocks: Vec<DocxBlock>,
    body_depth: usize,
    cell: Option<CellBuilder>,
    in_body: bool,
    in_tc_pr: bool,
    in_text: bool,
    nested_table_depth: usize,
    numbering: &'rels NumberingMap,
    paragraph: Option<ParagraphBuilder>,
    rels: &'rels [OpcRelationship],
    skip_depth: usize,
    table: Option<TableBuilder>,
}

struct TableBuilder {
    active_vmerge: Vec<Option<(usize, usize)>>,
    current_col: usize,
    current_row_cells: Vec<DocxTableCell>,
    in_row: bool,
    rows: Vec<DocxTableRow>,
}

impl CellBuilder {
    const fn new() -> Self {
        Self {
            col_span: 1,
            hyperlinks: Vec::new(),
            paragraphs: Vec::new(),
            vmerge: VMergeKind::None,
        }
    }
}

impl NumberingMap {
    const fn empty() -> Self {
        Self {
            abstract_ordered: Vec::new(),
            num_to_abstract: Vec::new(),
        }
    }

    fn is_ordered(&self, num_id: &str, level: u8) -> bool {
        let Some((_, abstract_id)) = self.num_to_abstract.iter().find(|(id, _)| id == num_id)
        else {
            return false;
        };
        if let Some((_, _, ordered)) = self
            .abstract_ordered
            .iter()
            .find(|(abs_id, lvl, _)| abs_id == abstract_id && *lvl == level)
        {
            return *ordered;
        }
        self.abstract_ordered
            .iter()
            .find(|(abs_id, _, _)| abs_id == abstract_id)
            .is_some_and(|(_, _, ordered)| *ordered)
    }
}

impl ParagraphBuilder {
    const fn new() -> Self {
        Self {
            active_link: None,
            hyperlinks: Vec::new(),
            in_num_pr: false,
            in_p_pr: false,
            list_level: 0,
            num_id: None,
            outline_lvl: None,
            style: None,
            text: String::new(),
        }
    }

    fn push_str(&mut self, value: &str) {
        self.text.push_str(value);
        if let Some(link) = &mut self.active_link {
            link.text.push_str(value);
        }
    }
}

impl TableBuilder {
    fn ensure_vmerge_len(&mut self, required: usize) {
        while self.active_vmerge.len() < required {
            self.active_vmerge.push(None);
        }
    }

    fn finish_cell(&mut self, cell: CellBuilder) {
        let col_index = self.current_col;
        let col_span = cell.col_span.max(1);
        let col_end = col_index.saturating_add(col_span);
        self.ensure_vmerge_len(col_end);
        let cell_text = join_paragraphs(&cell.paragraphs);

        match cell.vmerge {
            VMergeKind::Continue => {
                if let Some(Some((orig_row_idx, orig_cell_idx))) =
                    self.active_vmerge.get(col_index).copied()
                    && let Some(orig_row) = self.rows.get_mut(orig_row_idx)
                    && let Some(orig_cell) = orig_row.cells.get_mut(orig_cell_idx)
                {
                    orig_cell.row_span = orig_cell.row_span.saturating_add(1);
                    if !cell_text.is_empty() {
                        if !orig_cell.text.is_empty() {
                            orig_cell.text.push('\n');
                        }
                        orig_cell.text.push_str(&cell_text);
                    }
                    orig_cell.hyperlinks.extend(cell.hyperlinks);
                }
            }
            VMergeKind::Restart => {
                let row_idx = self.rows.len();
                let cell_idx = self.current_row_cells.len();
                self.current_row_cells.push(DocxTableCell {
                    col_index,
                    col_span,
                    hyperlinks: cell.hyperlinks,
                    row_span: 1,
                    text: cell_text,
                });
                for slot in col_index..col_end {
                    if let Some(entry) = self.active_vmerge.get_mut(slot) {
                        *entry = Some((row_idx, cell_idx));
                    }
                }
            }
            VMergeKind::None => {
                for slot in col_index..col_end {
                    if let Some(entry) = self.active_vmerge.get_mut(slot) {
                        *entry = None;
                    }
                }
                self.current_row_cells.push(DocxTableCell {
                    col_index,
                    col_span,
                    hyperlinks: cell.hyperlinks,
                    row_span: 1,
                    text: cell_text,
                });
            }
        }

        self.current_col = col_end;
    }

    fn finish_row(&mut self) {
        if self.in_row {
            let cells = mem::take(&mut self.current_row_cells);
            self.rows.push(DocxTableRow { cells });
            self.current_col = 0;
            self.in_row = false;
        }
    }

    const fn new() -> Self {
        Self {
            active_vmerge: Vec::new(),
            current_col: 0,
            current_row_cells: Vec::new(),
            in_row: false,
            rows: Vec::new(),
        }
    }
}

impl<'rels> ParserState<'rels> {
    fn finalize_paragraph(&mut self) {
        let Some(mut para) = self.paragraph.take() else {
            return;
        };
        if let Some(active) = para.active_link.take() {
            let trimmed = active.text.trim();
            if !trimmed.is_empty() {
                para.hyperlinks.push(DocxHyperlink {
                    text: trimmed.to_owned(),
                    url: active.url,
                });
            }
        }
        let trimmed = para.text.trim().to_owned();
        if let Some(cell) = &mut self.cell {
            if !trimmed.is_empty() {
                cell.paragraphs.push(trimmed);
            }
            for link in para.hyperlinks {
                self.all_hyperlinks.push(link.clone());
                cell.hyperlinks.push(link);
            }
            return;
        }
        if trimmed.is_empty() {
            return;
        }
        self.all_hyperlinks.extend(para.hyperlinks.iter().cloned());

        if let Some(level) = detect_heading_level(para.style.as_deref(), para.outline_lvl) {
            self.blocks.push(DocxBlock::Heading {
                hyperlinks: para.hyperlinks,
                level,
                text: trimmed,
            });
            return;
        }
        if let Some(num_id) = para.num_id.as_deref()
            && num_id != "0"
        {
            let ordered = self.numbering.is_ordered(num_id, para.list_level);
            self.blocks.push(DocxBlock::ListItem {
                hyperlinks: para.hyperlinks,
                level: para.list_level,
                ordered,
                text: trimmed,
            });
            return;
        }
        self.blocks.push(DocxBlock::Paragraph(DocxParagraph {
            hyperlinks: para.hyperlinks,
            style: para.style,
            text: trimmed,
        }));
    }

    fn handle_empty_element(&mut self, local: &str, attrs: &[XmlAttribute<'_>]) {
        if !self.in_body || self.skip_depth > 0 {
            return;
        }
        if self.in_tc_pr {
            self.handle_tc_pr_child(local, attrs);
            return;
        }
        if let Some(para) = &mut self.paragraph {
            if para.in_p_pr {
                handle_p_pr_child(para, local, attrs);
                return;
            }
            match local {
                "tab" => para.push_str("\t"),
                "br" | "cr" => para.push_str("\n"),
                "noBreakHyphen" => para.push_str("-"),
                _ => {}
            }
        }
    }

    fn handle_end_element(&mut self, local: &str) {
        if self.skip_depth > 0 {
            self.skip_depth = self.skip_depth.saturating_sub(1);
            return;
        }
        if !self.in_body {
            return;
        }
        self.body_depth = self.body_depth.saturating_sub(1);
        if local == "body" && self.body_depth == 0 {
            self.in_body = false;
            return;
        }
        match local {
            "t" => {
                self.in_text = false;
            }
            "pPr" => {
                if let Some(para) = &mut self.paragraph {
                    para.in_p_pr = false;
                    para.in_num_pr = false;
                }
            }
            "numPr" => {
                if let Some(para) = &mut self.paragraph {
                    para.in_num_pr = false;
                }
            }
            "hyperlink" => {
                if let Some(para) = &mut self.paragraph
                    && let Some(active) = para.active_link.take()
                {
                    let trimmed = active.text.trim();
                    if !trimmed.is_empty() {
                        para.hyperlinks.push(DocxHyperlink {
                            text: trimmed.to_owned(),
                            url: active.url,
                        });
                    }
                }
            }
            "p" => {
                self.finalize_paragraph();
            }
            "tcPr" => {
                self.in_tc_pr = false;
            }
            "tc" => {
                if self.nested_table_depth == 0
                    && let Some(cell) = self.cell.take()
                    && let Some(table) = &mut self.table
                {
                    table.finish_cell(cell);
                }
            }
            "tr" => {
                if self.nested_table_depth == 0
                    && let Some(table) = &mut self.table
                {
                    table.finish_row();
                }
            }
            "tbl" => {
                if self.nested_table_depth > 0 {
                    self.nested_table_depth = self.nested_table_depth.saturating_sub(1);
                } else if let Some(mut table) = self.table.take() {
                    table.finish_row();
                    if !table.rows.is_empty() {
                        self.blocks
                            .push(DocxBlock::Table(DocxTable { rows: table.rows }));
                    }
                }
            }
            _ => {}
        }
    }

    fn handle_start_element(&mut self, local: &str, attrs: &[XmlAttribute<'_>]) {
        if self.skip_depth > 0 {
            self.skip_depth = self.skip_depth.saturating_add(1);
            return;
        }
        if !self.in_body {
            if local == "body" {
                self.in_body = true;
                self.body_depth = 1;
            }
            return;
        }
        if is_ignored_subtree(local) {
            self.skip_depth = 1;
            return;
        }
        self.body_depth = self.body_depth.saturating_add(1);

        if self.in_tc_pr {
            self.handle_tc_pr_child(local, attrs);
            return;
        }

        match local {
            "tbl" => {
                if self.table.is_some() {
                    self.nested_table_depth = self.nested_table_depth.saturating_add(1);
                } else {
                    self.table = Some(TableBuilder::new());
                }
            }
            "tr" => {
                if self.nested_table_depth == 0
                    && let Some(table) = &mut self.table
                {
                    table.in_row = true;
                    table.current_col = 0;
                    table.current_row_cells.clear();
                }
            }
            "tc" => {
                if self.nested_table_depth == 0 {
                    self.cell = Some(CellBuilder::new());
                }
            }
            "tcPr" => {
                if self.nested_table_depth == 0 && self.cell.is_some() {
                    self.in_tc_pr = true;
                }
            }
            "p" => {
                self.paragraph = Some(ParagraphBuilder::new());
            }
            "pPr" => {
                if let Some(para) = &mut self.paragraph {
                    para.in_p_pr = true;
                }
            }
            "numPr" => {
                if let Some(para) = &mut self.paragraph
                    && para.in_p_pr
                {
                    para.in_num_pr = true;
                }
            }
            "hyperlink" => {
                if let Some(para) = &mut self.paragraph
                    && let Some(url) = resolve_hyperlink_url(attrs, self.rels)
                {
                    para.active_link = Some(ActiveHyperlink {
                        text: String::new(),
                        url,
                    });
                }
            }
            "t" => {
                self.in_text = true;
            }
            "tab" => {
                if let Some(para) = &mut self.paragraph {
                    para.push_str("\t");
                }
            }
            "br" | "cr" => {
                if let Some(para) = &mut self.paragraph {
                    para.push_str("\n");
                }
            }
            "noBreakHyphen" => {
                if let Some(para) = &mut self.paragraph {
                    para.push_str("-");
                }
            }
            _ => {
                if let Some(para) = &mut self.paragraph
                    && para.in_p_pr
                {
                    handle_p_pr_child(para, local, attrs);
                }
            }
        }
    }

    fn handle_tc_pr_child(&mut self, local: &str, attrs: &[XmlAttribute<'_>]) {
        let Some(cell) = &mut self.cell else {
            return;
        };
        if local == "gridSpan" {
            if let Some(val) = attr_value(attrs, "val")
                && let Ok(span) = val.trim().parse::<usize>()
            {
                cell.col_span = span.max(1);
            }
        } else if local == "vMerge" {
            let val = attr_value(attrs, "val");
            cell.vmerge = if val
                .as_deref()
                .is_some_and(|text| text.eq_ignore_ascii_case("restart"))
            {
                VMergeKind::Restart
            } else {
                VMergeKind::Continue
            };
        }
    }

    fn handle_text(&mut self, text: &str) {
        if !self.in_body || self.skip_depth > 0 || !self.in_text {
            return;
        }
        if let Some(para) = &mut self.paragraph {
            para.push_str(text);
        }
    }

    const fn new(rels: &'rels [OpcRelationship], numbering: &'rels NumberingMap) -> Self {
        Self {
            all_hyperlinks: Vec::new(),
            blocks: Vec::new(),
            body_depth: 0,
            cell: None,
            in_body: false,
            in_tc_pr: false,
            in_text: false,
            nested_table_depth: 0,
            numbering,
            paragraph: None,
            rels,
            skip_depth: 0,
            table: None,
        }
    }
}

fn detect_heading_level(style: Option<&str>, outline_lvl: Option<u8>) -> Option<u8> {
    if let Some(style_name) = style {
        let trimmed = style_name.trim();
        let lowered = trimmed.to_ascii_lowercase();
        if lowered == "title" {
            return Some(1);
        }
        if lowered == "subtitle" {
            return Some(2);
        }
        for prefix in [
            "heading",
            "titulo",
            "t\u{ed}tulo",
            "cabecalho",
            "cabe\u{e7}alho",
        ] {
            if let Some(rest) = lowered.strip_prefix(prefix) {
                let digits = rest.trim();
                if let Ok(level) = digits.parse::<u8>()
                    && (1..=6).contains(&level)
                {
                    return Some(level);
                }
            }
        }
    }
    let lvl = outline_lvl?;
    (lvl < 6).then(|| lvl.saturating_add(1))
}

fn document_has_text(blocks: &[DocxBlock]) -> bool {
    for block in blocks {
        match block {
            DocxBlock::Heading { text, .. } | DocxBlock::ListItem { text, .. } => {
                if !text.trim().is_empty() {
                    return true;
                }
            }
            DocxBlock::Paragraph(para) => {
                if !para.text.trim().is_empty() {
                    return true;
                }
            }
            DocxBlock::Table(table) => {
                for row in &table.rows {
                    for cell in &row.cells {
                        if !cell.text.trim().is_empty() {
                            return true;
                        }
                    }
                }
            }
        }
    }
    false
}

fn handle_p_pr_child(para: &mut ParagraphBuilder, local: &str, attrs: &[XmlAttribute<'_>]) {
    if local == "pStyle" {
        if let Some(val) = attr_value(attrs, "val") {
            para.style = Some(val.into_owned());
        }
    } else if local == "outlineLvl" {
        if let Some(val) = attr_value(attrs, "val")
            && let Ok(level) = val.trim().parse::<u8>()
        {
            para.outline_lvl = Some(level);
        }
    } else if para.in_num_pr && local == "ilvl" {
        if let Some(val) = attr_value(attrs, "val")
            && let Ok(level) = val.trim().parse::<u8>()
        {
            para.list_level = level;
        }
    } else if para.in_num_pr
        && local == "numId"
        && let Some(val) = attr_value(attrs, "val")
    {
        para.num_id = Some(val.into_owned());
    }
}

fn is_ignored_subtree(local: &str) -> bool {
    matches!(
        local,
        "drawing" | "Fallback" | "pict" | "del" | "instrText" | "fldData"
    )
}

fn is_ordered_num_fmt(fmt_name: &str) -> bool {
    matches!(
        fmt_name,
        "decimal" | "lowerLetter" | "upperLetter" | "lowerRoman" | "upperRoman" | "decimalZero"
    )
}

fn join_paragraphs(paragraphs: &[String]) -> String {
    let mut out = String::new();
    for (index, para) in paragraphs.iter().enumerate() {
        if index > 0 {
            out.push('\n');
        }
        out.push_str(para);
    }
    out
}

fn load_numbering(
    pkg: &OpcPackage<'_>,
    rels: &[OpcRelationship],
    xml_limits: XmlLimits,
) -> DocxResult<NumberingMap> {
    let Some(num_path) = rels.iter().find_map(|rel| {
        if !rel.is_external && rel.rel_type_local() == "numbering" {
            rel.target_path.as_deref()
        } else {
            None
        }
    }) else {
        return Ok(NumberingMap::empty());
    };
    let Some(raw) = pkg.try_read_part(num_path)? else {
        return Ok(NumberingMap::empty());
    };
    parse_numbering_xml(&raw, xml_limits)
}

#[expect(
    clippy::missing_errors_doc,
    clippy::missing_inline_in_public_items,
    reason = "internal crate error contract is DocxResult"
)]
pub fn parse_docx(bytes: &[u8]) -> DocxResult<DocxDocument> {
    parse_docx_with_limits(bytes, ZipLimits::default(), XmlLimits::default())
}

#[expect(
    clippy::missing_errors_doc,
    clippy::missing_inline_in_public_items,
    reason = "internal crate error contract is DocxResult"
)]
pub fn parse_docx_with_limits(
    bytes: &[u8],
    zip_limits: ZipLimits,
    xml_limits: XmlLimits,
) -> DocxResult<DocxDocument> {
    let pkg = OpcPackage::open_with_limits(bytes, zip_limits, xml_limits)?;
    let main_part = pkg.main_document_part()?;
    let rels = pkg.part_relationships(&main_part)?;
    let numbering = load_numbering(&pkg, &rels, xml_limits)?;
    let raw_doc = pkg.read_part(&main_part)?;

    let mut scanner = XmlScanner::from_bytes(&raw_doc, xml_limits)?;
    let mut state = ParserState::new(&rels, &numbering);

    while let Some(event) = scanner.next_event()? {
        match event {
            XmlEvent::StartElement { attributes, name } => {
                state.handle_start_element(name.local, &attributes);
            }
            XmlEvent::EmptyElement { attributes, name } => {
                state.handle_empty_element(name.local, &attributes);
            }
            XmlEvent::EndElement { name } => {
                state.handle_end_element(name.local);
            }
            XmlEvent::Text(raw_text) => {
                let decoded = decode_entities(raw_text);
                state.handle_text(decoded.as_ref());
            }
            XmlEvent::CData(raw_text) => {
                state.handle_text(raw_text);
            }
        }
    }

    if state.paragraph.is_some() {
        state.finalize_paragraph();
    }
    if let Some(mut table) = state.table.take() {
        if let Some(cell) = state.cell.take() {
            table.finish_cell(cell);
        }
        table.finish_row();
        if !table.rows.is_empty() {
            state
                .blocks
                .push(DocxBlock::Table(DocxTable { rows: table.rows }));
        }
    }

    if !document_has_text(&state.blocks) {
        return Err(DocxError::new(
            DocxErrorCode::EmptyDocument,
            "DOCX document contains no readable text",
        ));
    }

    Ok(DocxDocument {
        blocks: state.blocks,
        hyperlinks: state.all_hyperlinks,
        truncated: scanner.is_truncated(),
    })
}

fn parse_numbering_xml(raw: &[u8], xml_limits: XmlLimits) -> DocxResult<NumberingMap> {
    let mut scanner = XmlScanner::from_bytes(raw, xml_limits)?;
    let mut map = NumberingMap::empty();
    let mut cur_abstract: Option<String> = None;
    let mut cur_lvl: Option<u8> = None;
    let mut cur_num: Option<String> = None;

    while let Some(event) = scanner.next_event()? {
        match event {
            XmlEvent::StartElement { attributes, name } => match name.local {
                "abstractNum" => {
                    cur_abstract = attr_value(&attributes, "abstractNumId").map(Cow::into_owned);
                }
                "lvl" => {
                    cur_lvl = attr_value(&attributes, "ilvl")
                        .and_then(|val| val.trim().parse::<u8>().ok());
                }
                "num" => {
                    cur_num = attr_value(&attributes, "numId").map(Cow::into_owned);
                }
                "numFmt" => {
                    if let (Some(abs_id), Some(lvl), Some(fmt_val)) =
                        (&cur_abstract, cur_lvl, attr_value(&attributes, "val"))
                    {
                        map.abstract_ordered.push((
                            abs_id.clone(),
                            lvl,
                            is_ordered_num_fmt(fmt_val.as_ref()),
                        ));
                    }
                }
                "abstractNumId" => {
                    if let (Some(num_id), Some(abs_val)) =
                        (&cur_num, attr_value(&attributes, "val"))
                    {
                        map.num_to_abstract
                            .push((num_id.clone(), abs_val.into_owned()));
                    }
                }
                _ => {}
            },
            XmlEvent::EmptyElement { attributes, name } => {
                if name.local == "numFmt" {
                    if let (Some(abs_id), Some(lvl), Some(fmt_val)) =
                        (&cur_abstract, cur_lvl, attr_value(&attributes, "val"))
                    {
                        map.abstract_ordered.push((
                            abs_id.clone(),
                            lvl,
                            is_ordered_num_fmt(fmt_val.as_ref()),
                        ));
                    }
                } else if name.local == "abstractNumId"
                    && let (Some(num_id), Some(abs_val)) =
                        (&cur_num, attr_value(&attributes, "val"))
                {
                    map.num_to_abstract
                        .push((num_id.clone(), abs_val.into_owned()));
                }
            }
            XmlEvent::EndElement { name } => match name.local {
                "abstractNum" => {
                    cur_abstract = None;
                    cur_lvl = None;
                }
                "lvl" => {
                    cur_lvl = None;
                }
                "num" => {
                    cur_num = None;
                }
                _ => {}
            },
            XmlEvent::CData(_) | XmlEvent::Text(_) => {}
        }
    }
    Ok(map)
}

fn resolve_hyperlink_url(attrs: &[XmlAttribute<'_>], rels: &[OpcRelationship]) -> Option<String> {
    if let Some(rel_id) =
        attr_value_with_prefix(attrs, "r", "id").or_else(|| attr_value(attrs, "id"))
        && let Some(rel) = rels.iter().find(|entry| entry.id == rel_id.as_ref())
    {
        return Some(rel.target.clone());
    }
    attr_value(attrs, "anchor").map(|anchor| {
        let mut url = String::with_capacity(anchor.len().saturating_add(1));
        url.push('#');
        url.push_str(anchor.as_ref());
        url
    })
}
