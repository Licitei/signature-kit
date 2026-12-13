use alloc::vec;

#[derive(Clone, Debug, Eq, PartialEq)]
#[non_exhaustive]
pub enum DocxBlock {
    Heading {
        hyperlinks: Vec<DocxHyperlink>,
        level: u8,
        text: String,
    },
    ListItem {
        hyperlinks: Vec<DocxHyperlink>,
        level: u8,
        ordered: bool,
        text: String,
    },
    Paragraph(DocxParagraph),
    Table(DocxTable),
}

#[derive(Clone, Debug, Eq, PartialEq)]
#[expect(
    clippy::exhaustive_structs,
    reason = "plain parsed DOCX document representation with public fields"
)]
pub struct DocxDocument {
    pub blocks: Vec<DocxBlock>,
    pub hyperlinks: Vec<DocxHyperlink>,
    pub truncated: bool,
}

#[derive(Clone, Debug, Eq, PartialEq)]
#[expect(
    clippy::exhaustive_structs,
    reason = "plain hyperlink record with display text and URL"
)]
pub struct DocxHyperlink {
    pub text: String,
    pub url: String,
}

#[derive(Clone, Debug, Eq, PartialEq)]
#[expect(
    clippy::exhaustive_structs,
    reason = "plain DOCX paragraph record with text, hyperlinks, and optional style"
)]
pub struct DocxParagraph {
    pub hyperlinks: Vec<DocxHyperlink>,
    pub style: Option<String>,
    pub text: String,
}

#[derive(Clone, Debug, Eq, PartialEq)]
#[expect(
    clippy::exhaustive_structs,
    reason = "plain DOCX table representation with rows"
)]
pub struct DocxTable {
    pub rows: Vec<DocxTableRow>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
#[expect(
    clippy::exhaustive_structs,
    reason = "plain DOCX table cell with grid index and spans"
)]
pub struct DocxTableCell {
    pub col_index: usize,
    pub col_span: usize,
    pub hyperlinks: Vec<DocxHyperlink>,
    pub row_span: usize,
    pub text: String,
}

#[derive(Clone, Debug, Eq, PartialEq)]
#[expect(
    clippy::exhaustive_structs,
    reason = "plain DOCX table row holding cells"
)]
pub struct DocxTableRow {
    pub cells: Vec<DocxTableCell>,
}

impl DocxDocument {
    #[must_use]
    #[expect(
        clippy::missing_inline_in_public_items,
        reason = "formats full document blocks into Markdown"
    )]
    pub fn to_markdown(&self) -> String {
        let mut out = String::new();
        let mut ordered_counter = 0_usize;

        for (index, block) in self.blocks.iter().enumerate() {
            if !matches!(block, DocxBlock::ListItem { ordered: true, .. }) {
                ordered_counter = 0;
            }
            if index > 0 {
                let prev_is_list = matches!(
                    self.blocks.get(index.saturating_sub(1)),
                    Some(DocxBlock::ListItem { .. })
                );
                let curr_is_list = matches!(block, DocxBlock::ListItem { .. });
                if prev_is_list && curr_is_list {
                    out.push('\n');
                } else {
                    out.push_str("\n\n");
                }
            }
            match block {
                DocxBlock::Heading {
                    hyperlinks,
                    level,
                    text,
                } => {
                    let hashes = usize::from((*level).clamp(1, 6));
                    for _ in 0..hashes {
                        out.push('#');
                    }
                    out.push(' ');
                    push_inline_markdown(&mut out, text, hyperlinks);
                }
                DocxBlock::ListItem {
                    hyperlinks,
                    level,
                    ordered,
                    text,
                } => {
                    for _ in 0..usize::from(*level) {
                        out.push_str("  ");
                    }
                    if *ordered {
                        ordered_counter = ordered_counter.saturating_add(1);
                        push_usize(&mut out, ordered_counter);
                        out.push_str(". ");
                    } else {
                        out.push_str("- ");
                    }
                    push_inline_markdown(&mut out, text, hyperlinks);
                }
                DocxBlock::Paragraph(para) => {
                    push_inline_markdown(&mut out, &para.text, &para.hyperlinks);
                }
                DocxBlock::Table(table) => {
                    render_table_markdown(&mut out, table);
                }
            }
        }
        out
    }

    #[must_use]
    #[expect(
        clippy::missing_inline_in_public_items,
        reason = "formats full document blocks into plain text"
    )]
    pub fn to_plain_text(&self) -> String {
        let mut out = String::new();
        for (index, block) in self.blocks.iter().enumerate() {
            if index > 0 {
                out.push_str("\n\n");
            }
            match block {
                DocxBlock::Heading { text, .. } | DocxBlock::ListItem { text, .. } => {
                    out.push_str(text);
                }
                DocxBlock::Paragraph(para) => {
                    out.push_str(&para.text);
                }
                DocxBlock::Table(table) => {
                    render_table_plain_text(&mut out, table);
                }
            }
        }
        out
    }
}

fn push_escaped_md_cell(out: &mut String, text: &str) {
    let mut first_line = true;
    for line in text.split('\n') {
        if !first_line {
            out.push_str("<br>");
        }
        first_line = false;
        for ch in line.chars() {
            if ch == '|' {
                out.push_str("\\|");
            } else {
                out.push(ch);
            }
        }
    }
}

fn push_inline_markdown(out: &mut String, text: &str, hyperlinks: &[DocxHyperlink]) {
    if hyperlinks.is_empty() {
        out.push_str(text);
        return;
    }
    let mut cursor = 0_usize;
    for link in hyperlinks {
        if link.text.is_empty() || link.url.is_empty() {
            continue;
        }
        let Some(rest) = text.get(cursor..) else {
            break;
        };
        if let Some(rel_pos) = rest.find(link.text.as_str()) {
            let match_start = cursor.saturating_add(rel_pos);
            if let Some(before) = text.get(cursor..match_start) {
                out.push_str(before);
            }
            out.push('[');
            out.push_str(&link.text);
            out.push_str("](");
            out.push_str(&link.url);
            out.push(')');
            cursor = match_start.saturating_add(link.text.len());
        }
    }
    if let Some(tail) = text.get(cursor..) {
        out.push_str(tail);
    }
}

fn push_usize(out: &mut String, mut value: usize) {
    let mut digits = [0_u8; 20];
    let mut index = digits.len();
    loop {
        index = index.saturating_sub(1);
        let digit = u8::try_from(value.rem_euclid(10)).unwrap_or(0);
        if let Some(slot) = digits.get_mut(index) {
            *slot = b'0'.saturating_add(digit);
        }
        value = value.div_euclid(10);
        if value == 0 {
            break;
        }
    }
    if let Some(slice) = digits.get(index..) {
        for &byte in slice {
            out.push(char::from(byte));
        }
    }
}

fn render_table_markdown(out: &mut String, table: &DocxTable) {
    let col_count = table_column_count(table);
    if col_count == 0 || table.rows.is_empty() {
        return;
    }
    let row_count = table.rows.len();
    let mut grid: Vec<Vec<String>> = vec![vec![String::new(); col_count]; row_count];

    for (row_idx, row) in table.rows.iter().enumerate() {
        for cell in &row.cells {
            if let Some(grid_row) = grid.get_mut(row_idx)
                && let Some(slot) = grid_row.get_mut(cell.col_index)
            {
                let mut rendered = String::new();
                push_inline_markdown(&mut rendered, &cell.text, &cell.hyperlinks);
                *slot = rendered;
            }
        }
    }

    for (row_idx, grid_row) in grid.iter().enumerate() {
        if row_idx > 0 {
            out.push('\n');
        }
        out.push('|');
        for cell_text in grid_row {
            out.push(' ');
            push_escaped_md_cell(out, cell_text);
            out.push_str(" |");
        }
        if row_idx == 0 {
            out.push('\n');
            out.push('|');
            for _ in 0..col_count {
                out.push_str(" --- |");
            }
        }
    }
}

fn render_table_plain_text(out: &mut String, table: &DocxTable) {
    for (row_idx, row) in table.rows.iter().enumerate() {
        if row_idx > 0 {
            out.push('\n');
        }
        for (cell_idx, cell) in row.cells.iter().enumerate() {
            if cell_idx > 0 {
                out.push('\t');
            }
            out.push_str(&cell.text);
        }
    }
}

fn table_column_count(table: &DocxTable) -> usize {
    let mut max_cols = 0_usize;
    for row in &table.rows {
        for cell in &row.cells {
            let end_col = cell.col_index.saturating_add(cell.col_span.max(1));
            if end_col > max_cols {
                max_cols = end_col;
            }
        }
    }
    max_cols
}
