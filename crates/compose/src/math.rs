use core::fmt::{Result as FmtResult, Write as _};

use signature_kit_font::{sfnt::Face, subset::GlyphSet};
use signature_kit_pdf_core::{
    deflate::zlib_compress,
    failure::{Failure, Outcome},
    write::Composition,
};

const MAX_DEPTH: usize = 32;
const MAX_NODES: usize = 1_024;
const MAX_MATRIX_CELLS: usize = 256;
const MIN_SCRIPT_SIZE: f64 = 5.0_f64;
const AXIS_RATIO: f64 = 0.27_f64;
const RULE_RATIO: f64 = 0.055_f64;
const INK_COLOR: [f64; 3] = [0.08_f64, 0.10_f64, 0.14_f64];

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[expect(
    clippy::exhaustive_enums,
    reason = "TeX math atom spacing classes are a fixed closed catalog"
)]
pub enum AtomKind {
    Binary,
    Close,
    Open,
    Ordinary,
    Punctuation,
    Relation,
    Text,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[expect(
    clippy::exhaustive_enums,
    reason = "TeX matrix delimiter environments are a fixed closed catalog"
)]
pub enum MatrixKind {
    Brace,
    Bracket,
    Paren,
    Pipe,
    Plain,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[expect(
    clippy::exhaustive_enums,
    reason = "TeX math presentation styles are display or inline"
)]
pub enum Style {
    Display,
    Inline,
}

#[derive(Clone, Debug, PartialEq, Eq)]
#[expect(
    clippy::exhaustive_enums,
    reason = "the 8-node TeX math box model is a fixed closed AST"
)]
pub enum Node {
    Atom(AtomKind, String),
    BigOp {
        lower: Option<Box<Self>>,
        symbol: String,
        upper: Option<Box<Self>>,
    },
    Delimiter {
        body: Box<Self>,
        left: String,
        right: String,
    },
    Fraction {
        denominator: Box<Self>,
        numerator: Box<Self>,
    },
    Matrix {
        kind: MatrixKind,
        rows: Vec<Vec<Self>>,
    },
    Radical {
        index: Option<Box<Self>>,
        radicand: Box<Self>,
    },
    Row(Vec<Self>),
    Scripts {
        base: Box<Self>,
        subscript: Option<Box<Self>>,
        superscript: Option<Box<Self>>,
    },
}

#[derive(Clone, Debug, PartialEq)]
#[expect(
    clippy::exhaustive_enums,
    reason = "math vector primitives are lines, polylines, or cubic curves"
)]
pub enum Stroke {
    Cubic {
        c1: [f64; 2],
        c2: [f64; 2],
        color: [f64; 3],
        end: [f64; 2],
        start: [f64; 2],
        width: f64,
    },
    Line {
        color: [f64; 3],
        end: [f64; 2],
        start: [f64; 2],
        width: f64,
    },
    Polyline {
        color: [f64; 3],
        points: Vec<[f64; 2]>,
        width: f64,
    },
}

#[derive(Clone, Debug, PartialEq)]
#[expect(
    clippy::exhaustive_structs,
    reason = "placed math glyph record has a fixed coordinate contract"
)]
pub struct Glyph {
    pub color: [f64; 3],
    pub font_size: f64,
    pub text: String,
    pub x: f64,
    pub y: f64,
}

#[derive(Clone, Debug, PartialEq)]
#[expect(
    clippy::exhaustive_structs,
    reason = "laid-out math box has fixed metrics and vector/glyph lists"
)]
pub struct Layout {
    pub ascent: f64,
    pub descent: f64,
    pub glyphs: Vec<Glyph>,
    pub strokes: Vec<Stroke>,
    pub width: f64,
}

pub(crate) struct TextRun<'text> {
    pub(crate) color: [f64; 3],
    pub(crate) font_size: f64,
    pub(crate) text: &'text str,
    pub(crate) x: f64,
    pub(crate) y: f64,
}

#[derive(Clone, Copy, Debug)]
struct StyleMetrics {
    depth: usize,
    font_size: f64,
    style: Style,
}

#[derive(Clone, Debug)]
enum Token {
    Amp,
    Backslash,
    Caret,
    Command(String),
    LBrace,
    LBracket,
    Newline,
    RBrace,
    RBracket,
    Symbol(char),
    Underscore,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum StopAt {
    End,
    MatrixCell,
    RBrace,
    RBracket,
    Right,
}

struct Parser {
    nodes: usize,
    pos: usize,
    tokens: Vec<Token>,
}

impl Layout {
    #[must_use]
    #[inline]
    pub fn height(&self) -> f64 {
        self.ascent + self.descent
    }

    fn shift(&mut self, dx: f64, dy: f64) {
        for glyph in &mut self.glyphs {
            glyph.x += dx;
            glyph.y += dy;
        }
        for stroke in &mut self.strokes {
            match stroke {
                Stroke::Line { start, end, .. } => {
                    start[0] += dx;
                    start[1] += dy;
                    end[0] += dx;
                    end[1] += dy;
                }
                Stroke::Cubic {
                    start, c1, c2, end, ..
                } => {
                    start[0] += dx;
                    start[1] += dy;
                    c1[0] += dx;
                    c1[1] += dy;
                    c2[0] += dx;
                    c2[1] += dy;
                    end[0] += dx;
                    end[1] += dy;
                }
                Stroke::Polyline { points, .. } => {
                    for point in points {
                        point[0] += dx;
                        point[1] += dy;
                    }
                }
            }
        }
    }

    #[expect(
        clippy::missing_errors_doc,
        reason = "errors are returned through the crate Outcome contract"
    )]
    #[expect(
        clippy::missing_inline_in_public_items,
        reason = "release LTO chooses inlining across crate boundaries"
    )]
    pub fn to_pdf_document(&self, face: Option<&Face<'_>>, padding: f64) -> Outcome<Vec<u8>> {
        if !padding.is_finite() || padding < 0.0_f64 {
            return Err(Failure::request("Math PDF padding must be non-negative"));
        }
        let page_w = (self.width + padding * 2.0_f64).max(16.0_f64);
        let page_h = (self.height() + padding * 2.0_f64).max(16.0_f64);
        let origin_x = padding;
        let baseline_y = padding + self.descent;
        let mut strokes_ops = String::new();
        emit_strokes(&self.strokes, origin_x, baseline_y, &mut strokes_ops);
        let items: Vec<TextRun<'_>> = self
            .glyphs
            .iter()
            .map(|glyph| TextRun {
                color: glyph.color,
                font_size: glyph.font_size,
                text: glyph.text.as_str(),
                x: origin_x + glyph.x,
                y: baseline_y + glyph.y,
            })
            .collect();
        build_single_page_pdf(page_w, page_h, &strokes_ops, &items, face)
    }

    #[must_use]
    #[expect(
        clippy::missing_inline_in_public_items,
        reason = "release LTO chooses inlining across crate boundaries"
    )]
    pub fn to_pdf_ops(&self, origin_x: f64, baseline_y: f64, font_name: &str) -> String {
        let mut out = String::new();
        out.push_str("q\n");
        emit_strokes(&self.strokes, origin_x, baseline_y, &mut out);
        emit_winansi_glyphs(&self.glyphs, origin_x, baseline_y, font_name, &mut out);
        out.push_str("Q\n");
        out
    }
}

impl StyleMetrics {
    fn fraction_child(self) -> Self {
        let factor = match self.style {
            Style::Display => 0.92_f64,
            Style::Inline => 0.74_f64,
        };
        Self {
            depth: self.depth.saturating_add(1),
            font_size: (self.font_size * factor).max(MIN_SCRIPT_SIZE),
            style: Style::Inline,
        }
    }

    fn script(self) -> Self {
        let factor = if self.depth == 0 { 0.70_f64 } else { 0.78_f64 };
        Self {
            depth: self.depth.saturating_add(1),
            font_size: (self.font_size * factor).max(MIN_SCRIPT_SIZE),
            style: Style::Inline,
        }
    }
}

impl Parser {
    fn bump_nodes(&mut self) -> Outcome<()> {
        self.nodes = self.nodes.saturating_add(1);
        if self.nodes > MAX_NODES {
            return Err(Failure::limit("Math expression exceeds node limit"));
        }
        Ok(())
    }

    fn next(&mut self) -> Option<Token> {
        let token = self.tokens.get(self.pos).cloned();
        if token.is_some() {
            self.pos = self.pos.saturating_add(1);
        }
        token
    }

    fn parse_arg(&mut self, depth: usize) -> Outcome<Node> {
        if depth > MAX_DEPTH {
            return Err(Failure::limit("Math nesting exceeds maximum depth"));
        }
        if matches!(self.peek(), Some(Token::LBrace)) {
            let _open = self.next();
            let inner = self.parse_sequence(depth.saturating_add(1), StopAt::RBrace)?;
            if !matches!(self.next(), Some(Token::RBrace)) {
                return Err(Failure::request("Missing closing '}' in math expression"));
            }
            return Ok(inner);
        }
        self.parse_atom(depth)
    }

    fn parse_atom(&mut self, depth: usize) -> Outcome<Node> {
        if depth > MAX_DEPTH {
            return Err(Failure::limit("Math nesting exceeds maximum depth"));
        }
        let Some(token) = self.next() else {
            return Err(Failure::request("Unexpected end of math expression"));
        };
        match token {
            Token::LBrace => {
                let inner = self.parse_sequence(depth.saturating_add(1), StopAt::RBrace)?;
                if !matches!(self.next(), Some(Token::RBrace)) {
                    return Err(Failure::request("Unclosed '{' in math expression"));
                }
                Ok(inner)
            }
            Token::RBrace => Err(Failure::request("Unexpected '}' in math expression")),
            Token::LBracket => {
                self.bump_nodes()?;
                Ok(Node::Atom(AtomKind::Open, String::from("[")))
            }
            Token::RBracket => {
                self.bump_nodes()?;
                Ok(Node::Atom(AtomKind::Close, String::from("]")))
            }
            Token::Symbol(ch) => {
                self.bump_nodes()?;
                Ok(classify_char(ch))
            }
            Token::Command(cmd) => self.parse_command(&cmd, depth),
            Token::Underscore | Token::Caret => Err(Failure::request(
                "Subscript or superscript requires a base atom",
            )),
            Token::Amp | Token::Newline => Err(Failure::request(
                "Matrix separator '&' or '\\\\' outside matrix environment",
            )),
            Token::Backslash => Err(Failure::request("Trailing backslash in math expression")),
        }
    }

    fn parse_command(&mut self, cmd: &str, depth: usize) -> Outcome<Node> {
        if let Some(raw_text) = cmd.strip_prefix("__text:") {
            self.bump_nodes()?;
            return Ok(Node::Atom(AtomKind::Text, raw_text.to_owned()));
        }
        match cmd {
            "frac" | "dfrac" | "tfrac" => {
                let numerator = Box::new(self.parse_arg(depth.saturating_add(1))?);
                let denominator = Box::new(self.parse_arg(depth.saturating_add(1))?);
                self.bump_nodes()?;
                Ok(Node::Fraction {
                    denominator,
                    numerator,
                })
            }
            "sqrt" => {
                let index = if matches!(self.peek(), Some(Token::LBracket)) {
                    let _open = self.next();
                    let idx = self.parse_sequence(depth.saturating_add(1), StopAt::RBracket)?;
                    if !matches!(self.next(), Some(Token::RBracket)) {
                        return Err(Failure::request("Missing ']' in \\sqrt optional index"));
                    }
                    Some(Box::new(idx))
                } else {
                    None
                };
                let radicand = Box::new(self.parse_arg(depth.saturating_add(1))?);
                self.bump_nodes()?;
                Ok(Node::Radical { index, radicand })
            }
            "left" => {
                let left = self.read_delimiter()?;
                let body = Box::new(self.parse_sequence(depth.saturating_add(1), StopAt::Right)?);
                if !matches!(self.next(), Some(Token::Command(name)) if name == "right") {
                    return Err(Failure::request("Missing matching \\right delimiter"));
                }
                let right = self.read_delimiter()?;
                self.bump_nodes()?;
                Ok(Node::Delimiter { body, left, right })
            }
            "right" => Err(Failure::request(
                "Unexpected \\right without matching \\left",
            )),
            "begin" => self.parse_matrix(depth),
            "end" => Err(Failure::request(
                "Unexpected \\end without matching \\begin",
            )),
            "sum" | "int" | "prod" | "bigcup" | "bigcap" | "lim" => {
                let symbol = match cmd {
                    "sum" => "\u{2211}",
                    "int" => "\u{222b}",
                    "prod" => "\u{220f}",
                    "bigcup" => "\u{22c3}",
                    "bigcap" => "\u{22c2}",
                    _ => "lim",
                };
                self.bump_nodes()?;
                Ok(Node::BigOp {
                    lower: None,
                    symbol: symbol.to_owned(),
                    upper: None,
                })
            }
            _ => {
                self.bump_nodes()?;
                command_atom(cmd)
            }
        }
    }

    fn parse_matrix(&mut self, depth: usize) -> Outcome<Node> {
        let env = self.read_env_name()?;
        let kind = match env.as_str() {
            "matrix" => MatrixKind::Plain,
            "pmatrix" => MatrixKind::Paren,
            "bmatrix" => MatrixKind::Bracket,
            "vmatrix" => MatrixKind::Pipe,
            "Bmatrix" => MatrixKind::Brace,
            _ => {
                return Err(Failure::request(format!(
                    "Unsupported math environment: {env}"
                )));
            }
        };
        let mut rows: Vec<Vec<Node>> = Vec::new();
        let mut current: Vec<Node> = Vec::new();
        let mut cells = 0_usize;
        loop {
            let cell = self.parse_sequence(depth.saturating_add(1), StopAt::MatrixCell)?;
            current.push(cell);
            cells = cells.saturating_add(1);
            if cells > MAX_MATRIX_CELLS {
                return Err(Failure::limit("Math matrix exceeds cell limit"));
            }
            match self.peek() {
                Some(Token::Amp) => {
                    let _amp = self.next();
                }
                Some(Token::Newline) => {
                    let _nl = self.next();
                    rows.push(current);
                    current = Vec::new();
                }
                Some(Token::Command(cmd)) if cmd == "end" => {
                    let _end = self.next();
                    let closing = self.read_env_name()?;
                    if closing != env {
                        return Err(Failure::request(
                            "Mismatched \\begin/\\end math environment",
                        ));
                    }
                    if !current.is_empty() {
                        rows.push(current);
                    }
                    break;
                }
                _ => {
                    return Err(Failure::request("Unclosed math matrix environment"));
                }
            }
        }
        self.bump_nodes()?;
        Ok(Node::Matrix { kind, rows })
    }

    fn parse_scripted(&mut self, depth: usize) -> Outcome<Node> {
        let base = self.parse_atom(depth)?;
        let mut subscript: Option<Box<Node>> = None;
        let mut superscript: Option<Box<Node>> = None;
        loop {
            match self.peek() {
                Some(Token::Underscore) => {
                    let _tok = self.next();
                    if subscript.is_some() {
                        return Err(Failure::request("Duplicate subscript in math expression"));
                    }
                    subscript = Some(Box::new(self.parse_arg(depth.saturating_add(1))?));
                }
                Some(Token::Caret) => {
                    let _tok = self.next();
                    if superscript.is_some() {
                        return Err(Failure::request("Duplicate superscript in math expression"));
                    }
                    superscript = Some(Box::new(self.parse_arg(depth.saturating_add(1))?));
                }
                _ => break,
            }
        }
        if subscript.is_none() && superscript.is_none() {
            return Ok(base);
        }
        self.bump_nodes()?;
        if let Node::BigOp {
            symbol,
            lower: None,
            upper: None,
        } = base
        {
            return Ok(Node::BigOp {
                lower: subscript,
                symbol,
                upper: superscript,
            });
        }
        Ok(Node::Scripts {
            base: Box::new(base),
            subscript,
            superscript,
        })
    }

    fn parse_sequence(&mut self, depth: usize, stop: StopAt) -> Outcome<Node> {
        if depth > MAX_DEPTH {
            return Err(Failure::limit("Math nesting exceeds maximum depth"));
        }
        let mut items = Vec::new();
        while let Some(token) = self.peek() {
            match (stop, token) {
                (StopAt::RBrace, Token::RBrace)
                | (StopAt::RBracket, Token::RBracket)
                | (StopAt::MatrixCell, Token::Amp | Token::Newline) => break,
                (StopAt::Right, Token::Command(cmd)) if cmd == "right" => break,
                (StopAt::MatrixCell, Token::Command(cmd)) if cmd == "end" => break,
                _ => {}
            }
            let item = self.parse_scripted(depth)?;
            items.push(item);
        }
        self.bump_nodes()?;
        Ok(match items.len() {
            0 => Node::Atom(AtomKind::Ordinary, String::new()),
            1 => items
                .into_iter()
                .next()
                .unwrap_or_else(|| Node::Atom(AtomKind::Ordinary, String::new())),
            _ => Node::Row(items),
        })
    }

    fn peek(&self) -> Option<&Token> {
        self.tokens.get(self.pos)
    }

    fn read_delimiter(&mut self) -> Outcome<String> {
        let Some(token) = self.next() else {
            return Err(Failure::request("Expected delimiter after \\left/\\right"));
        };
        match token {
            Token::Symbol(ch @ ('(' | ')' | '|' | '.' | '/')) => Ok(ch.to_string()),
            Token::LBracket => Ok(String::from("[")),
            Token::RBracket => Ok(String::from("]")),
            Token::Command(cmd)
                if matches!(cmd.as_str(), "{" | "}" | "|" | "lbrace" | "rbrace") =>
            {
                Ok(match cmd.as_str() {
                    "{" | "lbrace" => String::from("{"),
                    "}" | "rbrace" => String::from("}"),
                    _ => String::from("\u{2016}"),
                })
            }
            Token::Amp
            | Token::Backslash
            | Token::Caret
            | Token::Command(_)
            | Token::LBrace
            | Token::Newline
            | Token::RBrace
            | Token::Symbol(_)
            | Token::Underscore => Err(Failure::request("Unsupported \\left/\\right delimiter")),
        }
    }

    fn read_env_name(&mut self) -> Outcome<String> {
        if !matches!(self.next(), Some(Token::LBrace)) {
            return Err(Failure::request("Expected '{' around environment name"));
        }
        let mut name = String::new();
        while let Some(token) = self.next() {
            match token {
                Token::RBrace => {
                    if name.is_empty() {
                        return Err(Failure::request("Empty math environment name"));
                    }
                    return Ok(name);
                }
                Token::Symbol(ch) => name.push(ch),
                Token::Amp
                | Token::Backslash
                | Token::Caret
                | Token::Command(_)
                | Token::LBrace
                | Token::LBracket
                | Token::Newline
                | Token::RBracket
                | Token::Underscore => {
                    return Err(Failure::request("Invalid token in math environment name"));
                }
            }
        }
        Err(Failure::request("Unclosed environment name"))
    }
}

#[expect(
    clippy::missing_errors_doc,
    reason = "errors are returned through the crate Outcome contract"
)]
#[expect(
    clippy::missing_inline_in_public_items,
    reason = "release LTO chooses inlining across crate boundaries"
)]
pub fn parse(source: &str) -> Outcome<Node> {
    let trimmed = strip_delimiters(source);
    if trimmed.is_empty() {
        return Err(Failure::request("Math expression cannot be empty"));
    }
    let tokens = tokenize(trimmed)?;
    let mut parser = Parser {
        nodes: 0,
        pos: 0,
        tokens,
    };
    let node = parser.parse_sequence(0, StopAt::End)?;
    if parser.pos < parser.tokens.len() {
        return Err(Failure::request("Unexpected trailing token in math TeX"));
    }
    Ok(node)
}

#[expect(
    clippy::missing_errors_doc,
    reason = "errors are returned through the crate Outcome contract"
)]
#[expect(
    clippy::missing_inline_in_public_items,
    reason = "release LTO chooses inlining across crate boundaries"
)]
pub fn layout(
    node: &Node,
    style: Style,
    font_size: f64,
    face: Option<&Face<'_>>,
) -> Outcome<Layout> {
    if !font_size.is_finite() || font_size <= 0.0_f64 || font_size > 512.0_f64 {
        return Err(Failure::request("Math font size must be in (0, 512] pt"));
    }
    let metrics = StyleMetrics {
        depth: 0,
        font_size,
        style,
    };
    Ok(layout_node(node, metrics, face))
}

#[expect(
    clippy::missing_errors_doc,
    reason = "errors are returned through the crate Outcome contract"
)]
#[expect(
    clippy::missing_inline_in_public_items,
    reason = "release LTO chooses inlining across crate boundaries"
)]
pub fn render_pdf(
    source: &str,
    style: Style,
    font_size: f64,
    face: Option<&Face<'_>>,
    padding: f64,
) -> Outcome<Vec<u8>> {
    let ast = parse(source)?;
    let laid = layout(&ast, style, font_size, face)?;
    laid.to_pdf_document(face, padding)
}

fn strip_delimiters(source: &str) -> &str {
    let trimmed = source.trim();
    if let Some(inner) = trimmed
        .strip_prefix("$$")
        .and_then(|rest| rest.strip_suffix("$$"))
    {
        return inner.trim();
    }
    if let Some(inner) = trimmed
        .strip_prefix('$')
        .and_then(|rest| rest.strip_suffix('$'))
    {
        return inner.trim();
    }
    trimmed
}

fn tokenize(source: &str) -> Outcome<Vec<Token>> {
    let chars: Vec<char> = source.chars().collect();
    let mut tokens = Vec::new();
    let mut index = 0_usize;
    while let Some(&ch) = chars.get(index) {
        if ch.is_whitespace() {
            index = index.saturating_add(1);
            continue;
        }
        match ch {
            '{' => {
                tokens.push(Token::LBrace);
                index = index.saturating_add(1);
            }
            '}' => {
                tokens.push(Token::RBrace);
                index = index.saturating_add(1);
            }
            '[' => {
                tokens.push(Token::LBracket);
                index = index.saturating_add(1);
            }
            ']' => {
                tokens.push(Token::RBracket);
                index = index.saturating_add(1);
            }
            '_' => {
                tokens.push(Token::Underscore);
                index = index.saturating_add(1);
            }
            '^' => {
                tokens.push(Token::Caret);
                index = index.saturating_add(1);
            }
            '&' => {
                tokens.push(Token::Amp);
                index = index.saturating_add(1);
            }
            '\\' => {
                index = index.saturating_add(1);
                let Some(&next) = chars.get(index) else {
                    tokens.push(Token::Backslash);
                    break;
                };
                if next == '\\' {
                    tokens.push(Token::Newline);
                    index = index.saturating_add(1);
                } else if next.is_ascii_alphabetic() {
                    let start = index;
                    while chars.get(index).is_some_and(char::is_ascii_alphabetic) {
                        index = index.saturating_add(1);
                    }
                    let name: String = chars.get(start..index).unwrap_or_default().iter().collect();
                    if matches!(name.as_str(), "text" | "mathrm" | "mathbf") {
                        let text = read_braced_raw(&chars, &mut index)?;
                        tokens.push(Token::Command(format!("__text:{text}")));
                    } else {
                        tokens.push(Token::Command(name));
                    }
                } else {
                    tokens.push(Token::Command(next.to_string()));
                    index = index.saturating_add(1);
                }
            }
            other => {
                tokens.push(Token::Symbol(other));
                index = index.saturating_add(1);
            }
        }
        if tokens.len() > MAX_NODES.saturating_mul(4) {
            return Err(Failure::limit("Math expression exceeds token budget"));
        }
    }
    Ok(tokens)
}

fn read_braced_raw(chars: &[char], index: &mut usize) -> Outcome<String> {
    while chars.get(*index).is_some_and(|ch| ch.is_whitespace()) {
        *index = index.saturating_add(1);
    }
    if chars.get(*index) != Some(&'{') {
        return Err(Failure::request("Expected '{' after \\text command"));
    }
    *index = index.saturating_add(1);
    let mut out = String::new();
    let mut depth = 1_usize;
    while let Some(&ch) = chars.get(*index) {
        *index = index.saturating_add(1);
        if ch == '{' {
            depth = depth.saturating_add(1);
        } else if ch == '}' {
            depth = depth.saturating_sub(1);
            if depth == 0 {
                return Ok(out);
            }
        }
        out.push(ch);
    }
    Err(Failure::request("Unclosed '{' in \\text command"))
}

fn classify_char(ch: char) -> Node {
    match ch {
        '+' => Node::Atom(AtomKind::Binary, String::from("+")),
        '-' => Node::Atom(AtomKind::Binary, String::from("\u{2212}")),
        '*' => Node::Atom(AtomKind::Binary, String::from("\u{b7}")),
        '=' | '<' | '>' => Node::Atom(AtomKind::Relation, ch.to_string()),
        ',' | ';' | ':' => Node::Atom(AtomKind::Punctuation, ch.to_string()),
        '(' => Node::Atom(AtomKind::Open, String::from("(")),
        ')' => Node::Atom(AtomKind::Close, String::from(")")),
        other => Node::Atom(AtomKind::Ordinary, other.to_string()),
    }
}

fn command_atom(cmd: &str) -> Outcome<Node> {
    if let Some((kind, symbol)) = lookup_symbol(cmd) {
        return Ok(Node::Atom(kind, symbol.to_owned()));
    }
    if matches!(
        cmd,
        "sin" | "cos" | "tan" | "log" | "ln" | "exp" | "min" | "max" | "det" | "mod"
    ) {
        return Ok(Node::Atom(AtomKind::Text, cmd.to_owned()));
    }
    Err(Failure::request(format!(
        "Unsupported TeX command: \\{cmd}"
    )))
}

fn lookup_symbol(cmd: &str) -> Option<(AtomKind, &'static str)> {
    let pair = match cmd {
        "alpha" => (AtomKind::Ordinary, "\u{3b1}"),
        "beta" => (AtomKind::Ordinary, "\u{3b2}"),
        "gamma" => (AtomKind::Ordinary, "\u{3b3}"),
        "delta" => (AtomKind::Ordinary, "\u{3b4}"),
        "epsilon" | "varepsilon" => (AtomKind::Ordinary, "\u{3b5}"),
        "zeta" => (AtomKind::Ordinary, "\u{3b6}"),
        "eta" => (AtomKind::Ordinary, "\u{3b7}"),
        "theta" | "vartheta" => (AtomKind::Ordinary, "\u{3b8}"),
        "iota" => (AtomKind::Ordinary, "\u{3b9}"),
        "kappa" => (AtomKind::Ordinary, "\u{3ba}"),
        "lambda" => (AtomKind::Ordinary, "\u{3bb}"),
        "mu" => (AtomKind::Ordinary, "\u{3bc}"),
        "nu" => (AtomKind::Ordinary, "\u{3bd}"),
        "xi" => (AtomKind::Ordinary, "\u{3be}"),
        "pi" | "varpi" => (AtomKind::Ordinary, "\u{3c0}"),
        "rho" | "varrho" => (AtomKind::Ordinary, "\u{3c1}"),
        "sigma" | "varsigma" => (AtomKind::Ordinary, "\u{3c3}"),
        "tau" => (AtomKind::Ordinary, "\u{3c4}"),
        "upsilon" => (AtomKind::Ordinary, "\u{3c5}"),
        "phi" | "varphi" => (AtomKind::Ordinary, "\u{3c6}"),
        "chi" => (AtomKind::Ordinary, "\u{3c7}"),
        "psi" => (AtomKind::Ordinary, "\u{3c8}"),
        "omega" => (AtomKind::Ordinary, "\u{3c9}"),
        "Gamma" => (AtomKind::Ordinary, "\u{393}"),
        "Delta" => (AtomKind::Ordinary, "\u{394}"),
        "Theta" => (AtomKind::Ordinary, "\u{398}"),
        "Lambda" => (AtomKind::Ordinary, "\u{39b}"),
        "Xi" => (AtomKind::Ordinary, "\u{39e}"),
        "Pi" => (AtomKind::Ordinary, "\u{3a0}"),
        "Sigma" => (AtomKind::Ordinary, "\u{3a3}"),
        "Upsilon" => (AtomKind::Ordinary, "\u{3a5}"),
        "Phi" => (AtomKind::Ordinary, "\u{3a6}"),
        "Psi" => (AtomKind::Ordinary, "\u{3a8}"),
        "Omega" => (AtomKind::Ordinary, "\u{3a9}"),
        "pm" => (AtomKind::Binary, "\u{b1}"),
        "mp" => (AtomKind::Binary, "\u{2213}"),
        "times" => (AtomKind::Binary, "\u{d7}"),
        "div" => (AtomKind::Binary, "\u{f7}"),
        "cdot" => (AtomKind::Binary, "\u{b7}"),
        "cup" => (AtomKind::Binary, "\u{222a}"),
        "cap" => (AtomKind::Binary, "\u{2229}"),
        "le" | "leq" => (AtomKind::Relation, "\u{2264}"),
        "ge" | "geq" => (AtomKind::Relation, "\u{2265}"),
        "ne" | "neq" => (AtomKind::Relation, "\u{2260}"),
        "approx" => (AtomKind::Relation, "\u{2248}"),
        "equiv" => (AtomKind::Relation, "\u{2261}"),
        "sim" => (AtomKind::Relation, "\u{223c}"),
        "to" | "rightarrow" => (AtomKind::Relation, "\u{2192}"),
        "leftarrow" => (AtomKind::Relation, "\u{2190}"),
        "leftrightarrow" => (AtomKind::Relation, "\u{2194}"),
        "Rightarrow" => (AtomKind::Relation, "\u{21d2}"),
        "in" => (AtomKind::Relation, "\u{2208}"),
        "notin" => (AtomKind::Relation, "\u{2209}"),
        "subset" => (AtomKind::Relation, "\u{2282}"),
        "subseteq" => (AtomKind::Relation, "\u{2286}"),
        "infty" => (AtomKind::Ordinary, "\u{221e}"),
        "partial" => (AtomKind::Ordinary, "\u{2202}"),
        "nabla" => (AtomKind::Ordinary, "\u{2207}"),
        "forall" => (AtomKind::Ordinary, "\u{2200}"),
        "exists" => (AtomKind::Ordinary, "\u{2203}"),
        "dots" | "ldots" => (AtomKind::Ordinary, "\u{2026}"),
        "cdots" => (AtomKind::Ordinary, "\u{22ef}"),
        "circ" | "degree" => (AtomKind::Ordinary, "\u{b0}"),
        "%" => (AtomKind::Ordinary, "%"),
        "_" => (AtomKind::Ordinary, "_"),
        "&" => (AtomKind::Ordinary, "&"),
        "#" => (AtomKind::Ordinary, "#"),
        "$" => (AtomKind::Ordinary, "$"),
        "{" => (AtomKind::Open, "{"),
        "}" => (AtomKind::Close, "}"),
        "," | ":" | ";" | " " => (AtomKind::Text, " "),
        "quad" => (AtomKind::Text, "  "),
        "qquad" => (AtomKind::Text, "    "),
        "!" => (AtomKind::Ordinary, ""),
        _ => return None,
    };
    Some(pair)
}

fn layout_node(node: &Node, metrics: StyleMetrics, face: Option<&Face<'_>>) -> Layout {
    match node {
        Node::Atom(_, text) => layout_atom(text, metrics.font_size, face),
        Node::Row(items) => layout_row(items, metrics, face),
        Node::Fraction {
            numerator,
            denominator,
        } => layout_fraction(numerator, denominator, metrics, face),
        Node::Scripts {
            base,
            subscript,
            superscript,
        } => layout_scripts(
            base,
            subscript.as_deref(),
            superscript.as_deref(),
            metrics,
            face,
        ),
        Node::Radical { index, radicand } => {
            layout_radical(index.as_deref(), radicand, metrics, face)
        }
        Node::BigOp {
            symbol,
            lower,
            upper,
        } => layout_big_op(symbol, lower.as_deref(), upper.as_deref(), metrics, face),
        Node::Matrix { kind, rows } => layout_matrix(*kind, rows, metrics, face),
        Node::Delimiter { left, right, body } => layout_delimiter(left, right, body, metrics, face),
    }
}

fn layout_atom(text: &str, font_size: f64, face: Option<&Face<'_>>) -> Layout {
    if text.is_empty() {
        return Layout {
            ascent: font_size * 0.72_f64,
            descent: font_size * 0.18_f64,
            glyphs: Vec::new(),
            strokes: Vec::new(),
            width: 0.0_f64,
        };
    }
    let width = measure_text(text, font_size, face);
    Layout {
        ascent: font_size * 0.76_f64,
        descent: font_size * 0.22_f64,
        glyphs: vec![Glyph {
            color: INK_COLOR,
            font_size,
            text: text.to_owned(),
            x: 0.0_f64,
            y: 0.0_f64,
        }],
        strokes: Vec::new(),
        width,
    }
}

const fn node_atom_kind(node: &Node) -> AtomKind {
    match node {
        Node::Atom(kind, _) => *kind,
        Node::BigOp { .. }
        | Node::Delimiter { .. }
        | Node::Fraction { .. }
        | Node::Matrix { .. }
        | Node::Radical { .. }
        | Node::Row(_)
        | Node::Scripts { .. } => AtomKind::Ordinary,
    }
}

fn inter_atom_gap(prev: Option<AtomKind>, next: AtomKind, font_size: f64) -> f64 {
    let Some(left) = prev else {
        return 0.0_f64;
    };
    if matches!(left, AtomKind::Open) || matches!(next, AtomKind::Close) {
        return 0.0_f64;
    }
    if matches!(left, AtomKind::Relation) || matches!(next, AtomKind::Relation) {
        return font_size * 0.26_f64;
    }
    if matches!(left, AtomKind::Binary) || matches!(next, AtomKind::Binary) {
        return font_size * 0.20_f64;
    }
    if matches!(left, AtomKind::Punctuation) {
        return font_size * 0.16_f64;
    }
    if matches!(left, AtomKind::Text) || matches!(next, AtomKind::Text) {
        return font_size * 0.14_f64;
    }
    0.0_f64
}

fn layout_row(items: &[Node], metrics: StyleMetrics, face: Option<&Face<'_>>) -> Layout {
    let mut cursor = 0.0_f64;
    let mut ascent = metrics.font_size * 0.72_f64;
    let mut descent = metrics.font_size * 0.20_f64;
    let mut glyphs = Vec::new();
    let mut strokes = Vec::new();
    let mut prev_kind: Option<AtomKind> = None;

    for item in items {
        let kind = node_atom_kind(item);
        cursor += inter_atom_gap(prev_kind, kind, metrics.font_size);
        let mut child = layout_node(item, metrics, face);
        child.shift(cursor, 0.0_f64);
        cursor += child.width;
        ascent = ascent.max(child.ascent);
        descent = descent.max(child.descent);
        glyphs.extend(child.glyphs);
        strokes.extend(child.strokes);
        prev_kind = Some(kind);
    }

    Layout {
        ascent,
        descent,
        glyphs,
        strokes,
        width: cursor,
    }
}

fn layout_fraction(
    numerator: &Node,
    denominator: &Node,
    metrics: StyleMetrics,
    face: Option<&Face<'_>>,
) -> Layout {
    let child_metrics = metrics.fraction_child();
    let mut num = layout_node(numerator, child_metrics, face);
    let mut den = layout_node(denominator, child_metrics, face);
    let pad = metrics.font_size * 0.16_f64;
    let bar_width = num.width.max(den.width) + pad * 2.0_f64;
    let axis = metrics.font_size * AXIS_RATIO;
    let rule_thickness = (metrics.font_size * RULE_RATIO).max(0.5_f64);
    let clearance = metrics.font_size * 0.18_f64;

    let num_y = axis + rule_thickness * 0.5_f64 + clearance + num.descent;
    let den_y = axis - rule_thickness * 0.5_f64 - clearance - den.ascent;
    num.shift((bar_width - num.width) * 0.5_f64, num_y);
    den.shift((bar_width - den.width) * 0.5_f64, den_y);

    let mut glyphs = num.glyphs;
    glyphs.extend(den.glyphs);
    let mut strokes = num.strokes;
    strokes.extend(den.strokes);
    strokes.push(Stroke::Line {
        color: INK_COLOR,
        end: [bar_width, axis],
        start: [0.0_f64, axis],
        width: rule_thickness,
    });

    Layout {
        ascent: (num_y + num.ascent).max(axis + rule_thickness),
        descent: (den.descent - den_y).max(metrics.font_size * 0.20_f64),
        glyphs,
        strokes,
        width: bar_width,
    }
}

fn layout_scripts(
    base: &Node,
    subscript: Option<&Node>,
    superscript: Option<&Node>,
    metrics: StyleMetrics,
    face: Option<&Face<'_>>,
) -> Layout {
    let mut out = layout_node(base, metrics, face);
    let script_metrics = metrics.script();
    let script_x = out.width + metrics.font_size * 0.04_f64;
    let mut extra_w = 0.0_f64;

    if let Some(sup_node) = superscript {
        let mut sup = layout_node(sup_node, script_metrics, face);
        let sup_y = (out.ascent - metrics.font_size * 0.30_f64).max(metrics.font_size * 0.38_f64);
        sup.shift(script_x, sup_y);
        extra_w = extra_w.max(sup.width);
        out.ascent = out.ascent.max(sup_y + sup.ascent);
        out.glyphs.extend(sup.glyphs);
        out.strokes.extend(sup.strokes);
    }

    if let Some(sub_node) = subscript {
        let mut sub = layout_node(sub_node, script_metrics, face);
        let sub_y = -(out.descent.max(metrics.font_size * 0.22_f64));
        sub.shift(script_x, sub_y);
        extra_w = extra_w.max(sub.width);
        out.descent = out.descent.max(sub.descent - sub_y);
        out.glyphs.extend(sub.glyphs);
        out.strokes.extend(sub.strokes);
    }

    out.width = script_x + extra_w;
    out
}

fn layout_radical(
    index: Option<&Node>,
    radicand: &Node,
    metrics: StyleMetrics,
    face: Option<&Face<'_>>,
) -> Layout {
    let mut body = layout_node(radicand, metrics, face);
    let rule_w = (metrics.font_size * RULE_RATIO).max(0.55_f64);
    let top_y = body.ascent + metrics.font_size * 0.16_f64;
    let bottom_y = -body.descent;
    let hook_w = metrics.font_size * 0.58_f64;
    let body_pad = metrics.font_size * 0.10_f64;

    let mut glyphs = Vec::new();
    let mut strokes = Vec::new();
    let mut index_offset = 0.0_f64;
    let mut ascent = top_y + rule_w;

    if let Some(idx_node) = index {
        let idx_metrics = metrics.script().script();
        let mut idx = layout_node(idx_node, idx_metrics, face);
        let idx_y = metrics.font_size * 0.36_f64;
        if idx.width > hook_w * 0.45_f64 {
            index_offset = idx.width - hook_w * 0.45_f64;
        }
        idx.shift(0.0_f64, idx_y);
        ascent = ascent.max(idx_y + idx.ascent);
        glyphs.extend(idx.glyphs);
        strokes.extend(idx.strokes);
    }

    let rad_x = index_offset;
    let body_x = rad_x + hook_w + body_pad;
    let end_x = body_x + body.width + body_pad;
    let mid_y = (top_y + bottom_y) * 0.42_f64;
    strokes.push(Stroke::Polyline {
        color: INK_COLOR,
        points: vec![
            [rad_x, mid_y],
            [
                rad_x + hook_w * 0.24_f64,
                mid_y + metrics.font_size * 0.06_f64,
            ],
            [rad_x + hook_w * 0.50_f64, bottom_y],
            [rad_x + hook_w, top_y],
            [end_x, top_y],
        ],
        width: rule_w,
    });

    body.shift(body_x, 0.0_f64);
    glyphs.extend(body.glyphs);
    strokes.extend(body.strokes);

    Layout {
        ascent,
        descent: body.descent + rule_w,
        glyphs,
        strokes,
        width: end_x,
    }
}

fn layout_big_op(
    symbol: &str,
    lower: Option<&Node>,
    upper: Option<&Node>,
    metrics: StyleMetrics,
    face: Option<&Face<'_>>,
) -> Layout {
    let op_scale = match (metrics.style, symbol == "lim") {
        (Style::Display, false) => 1.45_f64,
        (Style::Inline, false) => 1.15_f64,
        (Style::Display | Style::Inline, true) => 1.0_f64,
    };
    let op_size = metrics.font_size * op_scale;
    let op_w = measure_text(symbol, op_size, face);
    let op_ascent = op_size * 0.68_f64;
    let op_descent = op_size * 0.26_f64;
    let op_shift = (metrics.font_size * AXIS_RATIO) - (op_ascent - op_descent) * 0.5_f64;
    let script_metrics = metrics.script();

    if matches!(metrics.style, Style::Display) && symbol != "\u{222b}" {
        let lower_box = lower.map(|node| layout_node(node, script_metrics, face));
        let upper_box = upper.map(|node| layout_node(node, script_metrics, face));
        let total_w = op_w
            .max(lower_box.as_ref().map_or(0.0_f64, |item| item.width))
            .max(upper_box.as_ref().map_or(0.0_f64, |item| item.width));
        let mut glyphs = vec![Glyph {
            color: INK_COLOR,
            font_size: op_size,
            text: symbol.to_owned(),
            x: (total_w - op_w) * 0.5_f64,
            y: op_shift,
        }];
        let mut strokes = Vec::new();
        let mut ascent = op_shift + op_ascent;
        let mut descent = op_descent - op_shift;
        let gap = metrics.font_size * 0.14_f64;

        if let Some(mut up) = upper_box {
            let up_y = ascent + gap + up.descent;
            up.shift((total_w - up.width) * 0.5_f64, up_y);
            ascent = up_y + up.ascent;
            glyphs.extend(up.glyphs);
            strokes.extend(up.strokes);
        }
        if let Some(mut lo) = lower_box {
            let lo_y = -(descent + gap + lo.ascent);
            lo.shift((total_w - lo.width) * 0.5_f64, lo_y);
            descent = lo.descent - lo_y;
            glyphs.extend(lo.glyphs);
            strokes.extend(lo.strokes);
        }
        return Layout {
            ascent,
            descent,
            glyphs,
            strokes,
            width: total_w + metrics.font_size * 0.16_f64,
        };
    }

    let mut out = Layout {
        ascent: op_shift + op_ascent,
        descent: op_descent - op_shift,
        glyphs: vec![Glyph {
            color: INK_COLOR,
            font_size: op_size,
            text: symbol.to_owned(),
            x: 0.0_f64,
            y: op_shift,
        }],
        strokes: Vec::new(),
        width: op_w,
    };
    let script_x = op_w + metrics.font_size * 0.06_f64;
    let mut extra_w = 0.0_f64;
    if let Some(up_node) = upper {
        let mut up = layout_node(up_node, script_metrics, face);
        let up_y = out.ascent - metrics.font_size * 0.24_f64;
        up.shift(script_x, up_y);
        extra_w = extra_w.max(up.width);
        out.ascent = out.ascent.max(up_y + up.ascent);
        out.glyphs.extend(up.glyphs);
        out.strokes.extend(up.strokes);
    }
    if let Some(lo_node) = lower {
        let mut lo = layout_node(lo_node, script_metrics, face);
        let lo_y = -(out.descent + metrics.font_size * 0.04_f64);
        lo.shift(script_x, lo_y);
        extra_w = extra_w.max(lo.width);
        out.descent = out.descent.max(lo.descent - lo_y);
        out.glyphs.extend(lo.glyphs);
        out.strokes.extend(lo.strokes);
    }
    out.width = script_x + extra_w + metrics.font_size * 0.14_f64;
    out
}

fn layout_matrix(
    kind: MatrixKind,
    rows: &[Vec<Node>],
    metrics: StyleMetrics,
    face: Option<&Face<'_>>,
) -> Layout {
    let cell_metrics = StyleMetrics {
        depth: metrics.depth.saturating_add(1),
        font_size: metrics.font_size * 0.92_f64,
        style: Style::Inline,
    };
    let mut laid_rows: Vec<Vec<Layout>> = Vec::with_capacity(rows.len());
    let mut col_widths: Vec<f64> = Vec::new();
    let mut row_heights: Vec<(f64, f64)> = Vec::with_capacity(rows.len());

    for row in rows {
        let mut laid = Vec::with_capacity(row.len());
        let mut max_asc = cell_metrics.font_size * 0.72_f64;
        let mut max_desc = cell_metrics.font_size * 0.22_f64;
        for (col_idx, cell) in row.iter().enumerate() {
            let box_layout = layout_node(cell, cell_metrics, face);
            if col_idx >= col_widths.len() {
                col_widths.push(box_layout.width);
            } else if let Some(slot) = col_widths.get_mut(col_idx) {
                *slot = slot.max(box_layout.width);
            }
            max_asc = max_asc.max(box_layout.ascent);
            max_desc = max_desc.max(box_layout.descent);
            laid.push(box_layout);
        }
        row_heights.push((max_asc, max_desc));
        laid_rows.push(laid);
    }

    let col_gap = metrics.font_size * 0.72_f64;
    let row_gap = metrics.font_size * 0.36_f64;
    let total_w: f64 =
        col_widths.iter().sum::<f64>() + col_gap * float_usize(col_widths.len().saturating_sub(1));
    let total_h: f64 = row_heights
        .iter()
        .map(|(asc, desc)| asc + desc)
        .sum::<f64>()
        + row_gap * float_usize(row_heights.len().saturating_sub(1));

    let axis = metrics.font_size * AXIS_RATIO;
    let mut y_cursor = axis + total_h * 0.5_f64;
    let mut glyphs = Vec::new();
    let mut strokes = Vec::new();

    for (row_idx, row) in laid_rows.into_iter().enumerate() {
        let (asc, desc) = row_heights
            .get(row_idx)
            .copied()
            .unwrap_or((0.0_f64, 0.0_f64));
        let baseline = y_cursor - asc;
        let mut x_cursor = 0.0_f64;
        for (col_idx, mut cell) in row.into_iter().enumerate() {
            let col_w = col_widths.get(col_idx).copied().unwrap_or(cell.width);
            cell.shift(x_cursor + (col_w - cell.width) * 0.5_f64, baseline);
            glyphs.extend(cell.glyphs);
            strokes.extend(cell.strokes);
            x_cursor += col_w + col_gap;
        }
        y_cursor -= asc + desc + row_gap;
    }

    let body = Layout {
        ascent: axis + total_h * 0.5_f64,
        descent: (total_h * 0.5_f64 - axis).max(metrics.font_size * 0.22_f64),
        glyphs,
        strokes,
        width: total_w,
    };

    let (left, right) = match kind {
        MatrixKind::Plain => return body,
        MatrixKind::Paren => ("(", ")"),
        MatrixKind::Bracket => ("[", "]"),
        MatrixKind::Pipe => ("|", "|"),
        MatrixKind::Brace => ("{", "}"),
    };
    wrap_delimiters(left, right, body, metrics.font_size)
}

fn layout_delimiter(
    left: &str,
    right: &str,
    body: &Node,
    metrics: StyleMetrics,
    face: Option<&Face<'_>>,
) -> Layout {
    let inner = layout_node(body, metrics, face);
    wrap_delimiters(left, right, inner, metrics.font_size)
}

fn wrap_delimiters(left: &str, right: &str, mut body: Layout, font_size: f64) -> Layout {
    let pad = font_size * 0.14_f64;
    let top = body.ascent + font_size * 0.08_f64;
    let bottom = -(body.descent + font_size * 0.08_f64);
    let rule_w = (font_size * RULE_RATIO).max(0.6_f64);
    let delim_w = delimiter_width(left, font_size);
    let right_w = delimiter_width(right, font_size);

    let mut strokes = Vec::new();
    draw_delimiter(left, 0.0_f64, delim_w, bottom, top, rule_w, &mut strokes);

    let body_x = delim_w + if delim_w > 0.0_f64 { pad } else { 0.0_f64 };
    body.shift(body_x, 0.0_f64);

    let right_x = body_x + body.width + if right_w > 0.0_f64 { pad } else { 0.0_f64 };
    draw_delimiter(right, right_x, right_w, bottom, top, rule_w, &mut strokes);

    strokes.extend(body.strokes);
    Layout {
        ascent: top,
        descent: -bottom,
        glyphs: body.glyphs,
        strokes,
        width: right_x + right_w,
    }
}

fn delimiter_width(delim: &str, font_size: f64) -> f64 {
    match delim {
        "." | "" => 0.0_f64,
        "|" => font_size * 0.22_f64,
        "\u{2016}" => font_size * 0.38_f64,
        _ => font_size * 0.36_f64,
    }
}

fn draw_delimiter(
    delim: &str,
    origin_x: f64,
    width: f64,
    bottom: f64,
    top: f64,
    stroke_w: f64,
    out: &mut Vec<Stroke>,
) {
    let mid_y = f64::midpoint(bottom, top);
    match delim {
        "(" => {
            out.push(Stroke::Cubic {
                color: INK_COLOR,
                start: [origin_x + width, top],
                c1: [origin_x, top - (top - bottom) * 0.24_f64],
                c2: [origin_x, bottom + (top - bottom) * 0.24_f64],
                end: [origin_x + width, bottom],
                width: stroke_w,
            });
        }
        ")" => {
            out.push(Stroke::Cubic {
                color: INK_COLOR,
                start: [origin_x, top],
                c1: [origin_x + width, top - (top - bottom) * 0.24_f64],
                c2: [origin_x + width, bottom + (top - bottom) * 0.24_f64],
                end: [origin_x, bottom],
                width: stroke_w,
            });
        }
        "[" => {
            out.push(Stroke::Polyline {
                color: INK_COLOR,
                points: vec![
                    [origin_x + width, top],
                    [origin_x + width * 0.25_f64, top],
                    [origin_x + width * 0.25_f64, bottom],
                    [origin_x + width, bottom],
                ],
                width: stroke_w,
            });
        }
        "]" => {
            out.push(Stroke::Polyline {
                color: INK_COLOR,
                points: vec![
                    [origin_x, top],
                    [origin_x + width * 0.75_f64, top],
                    [origin_x + width * 0.75_f64, bottom],
                    [origin_x, bottom],
                ],
                width: stroke_w,
            });
        }
        "|" => {
            let center_x = origin_x + width * 0.5_f64;
            out.push(Stroke::Line {
                color: INK_COLOR,
                start: [center_x, bottom],
                end: [center_x, top],
                width: stroke_w,
            });
        }
        "\u{2016}" => {
            out.push(Stroke::Line {
                color: INK_COLOR,
                start: [origin_x + width * 0.30_f64, bottom],
                end: [origin_x + width * 0.30_f64, top],
                width: stroke_w,
            });
            out.push(Stroke::Line {
                color: INK_COLOR,
                start: [origin_x + width * 0.70_f64, bottom],
                end: [origin_x + width * 0.70_f64, top],
                width: stroke_w,
            });
        }
        "{" => {
            let mid_x = origin_x + width * 0.55_f64;
            out.push(Stroke::Cubic {
                color: INK_COLOR,
                start: [origin_x + width, top],
                c1: [mid_x, top],
                c2: [mid_x, mid_y],
                end: [origin_x, mid_y],
                width: stroke_w,
            });
            out.push(Stroke::Cubic {
                color: INK_COLOR,
                start: [origin_x, mid_y],
                c1: [mid_x, mid_y],
                c2: [mid_x, bottom],
                end: [origin_x + width, bottom],
                width: stroke_w,
            });
        }
        "}" => {
            let mid_x = origin_x + width * 0.45_f64;
            out.push(Stroke::Cubic {
                color: INK_COLOR,
                start: [origin_x, top],
                c1: [mid_x, top],
                c2: [mid_x, mid_y],
                end: [origin_x + width, mid_y],
                width: stroke_w,
            });
            out.push(Stroke::Cubic {
                color: INK_COLOR,
                start: [origin_x + width, mid_y],
                c1: [mid_x, mid_y],
                c2: [mid_x, bottom],
                end: [origin_x, bottom],
                width: stroke_w,
            });
        }
        "/" => {
            out.push(Stroke::Line {
                color: INK_COLOR,
                start: [origin_x, bottom],
                end: [origin_x + width, top],
                width: stroke_w,
            });
        }
        _ => {}
    }
}

fn emit_strokes(strokes: &[Stroke], ox: f64, oy: f64, out: &mut String) {
    for stroke in strokes {
        match stroke {
            Stroke::Line {
                color: [red, green, blue],
                start: [x0, y0],
                end: [x1, y1],
                width,
            } => {
                let _written: FmtResult = writeln!(
                    out,
                    "{width:.3} w 1 J 1 j {red:.3} {green:.3} {blue:.3} RG {:.3} {:.3} m {:.3} {:.3} l S",
                    ox + x0,
                    oy + y0,
                    ox + x1,
                    oy + y1
                );
            }
            Stroke::Cubic {
                color: [red, green, blue],
                start: [x0, y0],
                c1: [cx1, cy1],
                c2: [cx2, cy2],
                end: [x1, y1],
                width,
            } => {
                let _written: FmtResult = writeln!(
                    out,
                    "{width:.3} w 1 J 1 j {red:.3} {green:.3} {blue:.3} RG {:.3} {:.3} m {:.3} {:.3} {:.3} {:.3} {:.3} {:.3} c S",
                    ox + x0,
                    oy + y0,
                    ox + cx1,
                    oy + cy1,
                    ox + cx2,
                    oy + cy2,
                    ox + x1,
                    oy + y1
                );
            }
            Stroke::Polyline {
                color: [red, green, blue],
                points,
                width,
            } => {
                let Some(&[sx, sy]) = points.first() else {
                    continue;
                };
                let _head: FmtResult = write!(
                    out,
                    "{width:.3} w 1 J 1 j {red:.3} {green:.3} {blue:.3} RG {:.3} {:.3} m",
                    ox + sx,
                    oy + sy
                );
                for &[px, py] in points.iter().skip(1) {
                    let _seg: FmtResult = write!(out, " {:.3} {:.3} l", ox + px, oy + py);
                }
                out.push_str(" S\n");
            }
        }
    }
}

fn emit_winansi_glyphs(glyphs: &[Glyph], ox: f64, oy: f64, font_name: &str, out: &mut String) {
    for glyph in glyphs {
        let [red, green, blue] = glyph.color;
        let _head: FmtResult = write!(
            out,
            "{red:.3} {green:.3} {blue:.3} rg BT /{font_name} {:.2} Tf 1 0 0 1 {:.3} {:.3} Tm (",
            glyph.font_size,
            ox + glyph.x,
            oy + glyph.y
        );
        for ch in glyph.text.chars() {
            push_pdf_literal_char(out, ch);
        }
        out.push_str(") Tj ET\n");
    }
}

pub(crate) fn measure_text(text: &str, font_size: f64, face: Option<&Face<'_>>) -> f64 {
    if let Some(loaded) = face {
        let mut total_units = 0.0_f64;
        let mut prev_glyph: Option<u16> = None;
        for ch in text.chars() {
            let gid = loaded.glyph(ch).unwrap_or(0);
            if let Some(prev) = prev_glyph {
                total_units += loaded.kern(prev, gid);
            }
            total_units += loaded.width(gid).unwrap_or(560.0_f64);
            prev_glyph = Some(gid);
        }
        return total_units * font_size / 1_000.0_f64;
    }
    let mut total = 0.0_f64;
    for ch in text.chars() {
        let factor = match ch {
            ' ' => 0.28_f64,
            'i' | 'l' | 'I' | '.' | ',' | ':' | ';' | '!' | '|' | '\'' | '\u{b7}' => 0.30_f64,
            'f' | 'j' | 'r' | 't' | '(' | ')' | '[' | ']' => 0.36_f64,
            'm' | 'w' | 'M' | 'W' | '\u{2211}' | '\u{220f}' | '\u{221e}' | '\u{3a9}'
            | '\u{3a6}' | '\u{3a8}' => 0.84_f64,
            'A'..='Z' | '\u{393}'..='\u{3a9}' => 0.66_f64,
            _ => 0.56_f64,
        };
        total += factor * font_size;
    }
    total
}

pub(crate) fn build_single_page_pdf(
    page_w: f64,
    page_h: f64,
    graphics_ops: &str,
    runs: &[TextRun<'_>],
    face: Option<&Face<'_>>,
) -> Outcome<Vec<u8>> {
    let mut pdf = Composition::default();
    let root = pdf.reserve();
    let pages = pdf.reserve();
    let page = pdf.reserve();

    let mut content = String::with_capacity(graphics_ops.len().saturating_add(512));
    content.push_str(graphics_ops);

    let font_ref = if let Some(loaded) = face {
        let mut glyphs = GlyphSet::default();
        for run in runs {
            let [red, green, blue] = run.color;
            let _head: FmtResult = write!(
                content,
                "{red:.3} {green:.3} {blue:.3} rg BT /F1 {:.2} Tf 1 0 0 1 {:.3} {:.3} Tm <",
                run.font_size, run.x, run.y
            );
            let mut buf = [0_u8; 4];
            for ch in run.text.chars() {
                let gid = loaded.glyph(ch).unwrap_or(0);
                let text_slice = ch.encode_utf8(&mut buf);
                let cid = glyphs
                    .cid(text_slice, gid)
                    .ok_or_else(|| Failure::limit("Font glyph set exhausted"))?;
                let _hex: FmtResult = write!(content, "{cid:04X}");
            }
            content.push_str("> Tj ET\n");
        }
        if glyphs.is_empty() {
            let gid = loaded.glyph(' ').unwrap_or(0);
            let _dummy = glyphs.cid(" ", gid);
        }
        embed_cid_font(&mut pdf, loaded, &glyphs)?
    } else {
        for run in runs {
            let [red, green, blue] = run.color;
            let _head: FmtResult = write!(
                content,
                "{red:.3} {green:.3} {blue:.3} rg BT /F1 {:.2} Tf 1 0 0 1 {:.3} {:.3} Tm (",
                run.font_size, run.x, run.y
            );
            for ch in run.text.chars() {
                push_pdf_literal_char(&mut content, ch);
            }
            content.push_str(") Tj ET\n");
        }
        pdf.add(String::from(
            "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
        ))
    };

    let resources = pdf.add(format!("<< /Font << /F1 {font_ref} 0 R >> >>"));
    let stream = pdf.stream("/Filter /FlateDecode", &zlib_compress(content.as_bytes()));
    pdf.set(
        page,
        format!(
            "<< /Type /Page /Parent {pages} 0 R /MediaBox [0 0 {page_w:.3} {page_h:.3}] /Resources {resources} 0 R /Contents {stream} 0 R >>"
        ),
    );
    pdf.set(
        pages,
        format!("<< /Type /Pages /Kids [{page} 0 R] /Count 1 >>"),
    );
    pdf.set(root, format!("<< /Type /Catalog /Pages {pages} 0 R >>"));
    let info = pdf.add(String::from("<< /Producer (SignatureKit Compose) >>"));
    Ok(pdf.finish(root, info))
}

fn embed_cid_font(pdf: &mut Composition, face: &Face<'_>, glyphs: &GlyphSet) -> Outcome<u32> {
    let tag = String::from_utf8_lossy(&glyphs.subset_tag(face)).into_owned();
    let base = format!("{tag}+SignatureKitMath");
    let subset = glyphs
        .subset(face, &base)
        .ok_or_else(|| Failure::request("Font cannot be subset"))?;
    let filters = if subset.cff {
        String::from("/Filter /FlateDecode /Subtype /CIDFontType0C")
    } else {
        format!("/Filter /FlateDecode /Length1 {}", subset.program.len())
    };
    let program = pdf.stream(&filters, &zlib_compress(&subset.program));
    let cmap = pdf.stream("/Filter /FlateDecode", &zlib_compress(&subset.cmap));
    let (subtype, file, gid_map) = if subset.cff {
        ("CIDFontType0", "FontFile3", String::new())
    } else {
        let map = pdf.stream("/Filter /FlateDecode", &zlib_compress(&subset.glyph_map));
        (
            "CIDFontType2",
            "FontFile2",
            format!("/CIDToGIDMap {map} 0 R"),
        )
    };
    let [left, bottom, right, top] = face
        .bounds()
        .ok_or_else(|| Failure::request("Missing font bounds"))?;
    let descriptor = pdf.add(format!(
        "<< /Type /FontDescriptor /FontName /{base} /Flags 32 /FontBBox [{left:.3} {bottom:.3} {right:.3} {top:.3}] /ItalicAngle 0 /Ascent {top:.3} /Descent {bottom:.3} /CapHeight 700 /StemV 80 /{file} {program} 0 R >>"
    ));
    let mut widths = String::new();
    for width in subset.widths {
        let _written: FmtResult = write!(widths, "{width:.5} ");
    }
    let descendant = pdf.add(format!(
        "<< /Type /Font /Subtype /{subtype} /BaseFont /{base} /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> /FontDescriptor {descriptor} 0 R /W [1 [{widths}]] {gid_map} >>"
    ));
    Ok(pdf.add(format!(
        "<< /Type /Font /Subtype /Type0 /BaseFont /{base} /Encoding /Identity-H /DescendantFonts [{descendant} 0 R] /ToUnicode {cmap} 0 R >>"
    )))
}

pub(crate) fn push_pdf_literal_char(out: &mut String, ch: char) {
    match ch {
        '(' => out.push_str("\\("),
        ')' => out.push_str("\\)"),
        '\\' => out.push_str("\\\\"),
        ' '..='~' => out.push(ch),
        _ => {
            let code = u32::from(ch);
            if (0xA0..=0xFF).contains(&code) {
                let _oct: FmtResult = write!(out, "\\{code:03o}");
            } else {
                out.push('?');
            }
        }
    }
}

pub(crate) fn float_usize(value: usize) -> f64 {
    f64::from(u32::try_from(value).unwrap_or(u32::MAX))
}
