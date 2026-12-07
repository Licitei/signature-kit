use alloc::rc::Rc;
use core::{cell::RefCell, iter::from_fn, mem};
use signature_kit_font::sfnt::Face;
use signature_kit_pdf_core::failure::{Failure, Outcome};
use std::collections::HashMap;

use crate::spec::{Run, Style, TextStyle};

#[derive(Clone, Copy)]
enum LineDecoration {
    Decorated,
    Plain,
}

#[derive(Clone, Copy)]
enum LineEnd {
    Break,
    Wrap,
}

#[derive(Clone, Copy, Debug)]
pub(crate) enum Symbol {
    Character(char),
    Counter(u32),
}

#[derive(Clone, Copy, Debug)]
pub(crate) struct Letter {
    pub(crate) advance: f64,
    pub(crate) glyph: u16,
    pub(crate) kern: f64,
    pub(crate) style: TextStyle,
    pub(crate) symbol: Symbol,
}

#[derive(Debug, Default)]
pub(crate) struct Line {
    pub(crate) alignment: u8,
    pub(crate) decorated: bool,
    pub(crate) fitted: bool,
    pub(crate) height: f64,
    pub(crate) letters: Vec<Letter>,
    pub(crate) offset: f64,
    pub(crate) size: f64,
    pub(crate) stretch: f64,
    pub(crate) width: f64,
}

impl Line {
    pub(crate) fn baseline(&self) -> f64 {
        (self.height - self.size) * 0.5_f64 + self.size * 0.81_f64
    }
}

#[derive(Debug)]
pub(crate) struct FontMetrics<'face, 'data> {
    face: &'face Face<'data>,
    glyphs: RefCell<HashMap<char, (u16, f64)>>,
    pairs: RefCell<HashMap<(u16, u16), f64>>,
}

impl<'face, 'data> FontMetrics<'face, 'data> {
    fn character(&self, character: char) -> Outcome<(u16, f64)> {
        let mut glyphs = self.glyphs.borrow_mut();
        if let Some(&metrics) = glyphs.get(&character) {
            return Ok(metrics);
        }
        let index = glyph(self.face, character)?;
        let width = self
            .face
            .width(index)
            .ok_or_else(|| Failure::request("Missing glyph width"))?;
        if glyphs.len() < 8_192 {
            let _previous = glyphs.insert(character, (index, width));
        }
        Ok((index, width))
    }

    fn kern(&self, left: u16, right: u16) -> f64 {
        let mut pairs = self.pairs.borrow_mut();
        if let Some(&kern) = pairs.get(&(left, right)) {
            return kern;
        }
        let kern = self.face.kern(left, right);
        if pairs.len() < 8_192 {
            let _previous = pairs.insert((left, right), kern);
        }
        kern
    }

    pub(crate) fn new(face: &'face Face<'data>) -> Self {
        Self {
            face,
            glyphs: RefCell::default(),
            pairs: RefCell::default(),
        }
    }
}

#[derive(Clone, Copy, Debug)]
enum Token {
    Break,
    Letter(TextStyle, Symbol),
    Soft,
}

fn tokens<'run>(runs: &'run [Run<'run>]) -> impl Iterator<Item = Token> + 'run {
    runs.iter().flat_map(|run| {
        let mut chars = run.text.chars().peekable();
        let mut control = (run.kind != 0).then_some(run.kind);
        from_fn(move || {
            if let Some(kind) = control.take() {
                return Some(match kind {
                    1 => Token::Break,
                    2 => Token::Soft,
                    _ => Token::Letter(run.style, Symbol::Counter(u32::from(kind))),
                });
            }
            chars.next().map(|character| match character {
                '\r' => {
                    if chars.peek() == Some(&'\n') {
                        let _next: Option<char> = chars.next();
                    }
                    Token::Break
                }
                '\n' => Token::Break,
                '\u{200B}' | '\u{00AD}' => Token::Soft,
                _ => Token::Letter(run.style, Symbol::Character(character)),
            })
        })
    })
}

pub(crate) fn glyph(face: &Face<'_>, character: char) -> Outcome<u16> {
    face.glyph(character).ok_or_else(|| {
        Failure::request(format!(
            "Font has no glyph for U+{:04X}",
            u32::from(character)
        ))
    })
}

fn add_letter(
    line: &mut Line,
    fonts: &[FontMetrics<'_, '_>],
    style: TextStyle,
    symbol: Symbol,
) -> Outcome<()> {
    let font = fonts
        .get(style.face)
        .ok_or_else(|| Failure::request("Unknown font face"))?;
    let (glyph, width) = match symbol {
        Symbol::Character(character) => font.character(character)?,
        Symbol::Counter(_) => {
            let (glyph, width) = font.character('0')?;
            (glyph, width * 4.0_f64)
        }
    };
    let kern = line.letters.last().map_or(0.0_f64, |previous| {
        if previous.style == style
            && matches!(previous.symbol, Symbol::Character(_))
            && matches!(symbol, Symbol::Character(_))
        {
            font.kern(previous.glyph, glyph) * style.size / 1_000.0_f64
        } else {
            0.0_f64
        }
    });
    let advance = width * style.size / 1_000.0_f64 + style.tracking;
    line.width += advance + kern;
    line.size = line.size.max(style.size);
    line.letters.push(Letter {
        advance,
        glyph,
        kern,
        style,
        symbol,
    });
    Ok(())
}

fn split_at(line: &mut Line, index: usize) -> Vec<Letter> {
    let rest = line.letters.split_off(index.min(line.letters.len()));
    while line
        .letters
        .last()
        .is_some_and(|letter| matches!(letter.symbol, Symbol::Character(' ')))
    {
        let _removed: Option<Letter> = line.letters.pop();
    }
    line.width = line
        .letters
        .iter()
        .map(|letter| letter.advance + letter.kern)
        .sum();
    line.size = line
        .letters
        .iter()
        .fold(0.0_f64, |size, letter| size.max(letter.style.size));
    rest
}

fn finish(
    mut line: Line,
    style: &Style,
    width: f64,
    indent: f64,
    end: LineEnd,
    decoration: LineDecoration,
) -> Line {
    line.alignment = style.text_align;
    line.decorated = matches!(decoration, LineDecoration::Decorated);
    line.fitted = style.fit_single_line();
    let minimum = if line.fitted { 0.0_f64 } else { 11.0_f64 };
    line.height = line.size.max(minimum) * style.line_height;
    line.offset = indent;
    let free = (width - indent - line.width).max(0.0);
    match style.text_align {
        1 => line.offset += free * 0.5_f64,
        2 => line.offset += free,
        3 if matches!(end, LineEnd::Wrap) => {
            let spaces = line
                .letters
                .iter()
                .filter(|letter| matches!(letter.symbol, Symbol::Character(' ')))
                .count();
            if let Ok(count) = u32::try_from(spaces)
                && count > 0
            {
                line.stretch = free / f64::from(count);
            }
        }
        _ => {}
    }
    line
}

fn fit_line(
    mut line: Line,
    fonts: &[FontMetrics<'_, '_>],
    width: f64,
    floor: f64,
) -> Outcome<Line> {
    let factor = (width / line.width).clamp(floor, 1.0_f64);
    if factor < 1.0_f64 {
        line.width *= factor;
        line.size *= factor;
        for letter in &mut line.letters {
            letter.advance *= factor;
            letter.kern *= factor;
            letter.style.size *= factor;
            letter.style.tracking *= factor;
        }
    }
    if line.width > width + 0.01_f64
        && let Some(last) = line.letters.last()
    {
        let style = last.style;
        let mut ellipsis = Line::default();
        add_letter(&mut ellipsis, fonts, style, Symbol::Character('\u{2026}'))?;
        while let Some(letter) = line.letters.pop() {
            line.width -= letter.advance + letter.kern;
            if line.width + ellipsis.width > width {
                continue;
            }
            add_letter(&mut line, fonts, style, Symbol::Character('\u{2026}'))?;
            if line.width <= width {
                return Ok(line);
            }
            let Some(removed) = line.letters.pop() else {
                break;
            };
            line.width -= removed.advance + removed.kern;
        }
    }
    Ok(line)
}

pub(crate) fn lines(
    fonts: &[FontMetrics<'_, '_>],
    runs: &[Run<'_>],
    style: &Style,
    width: f64,
) -> Outcome<Vec<Rc<Line>>> {
    let decoration = if runs.iter().any(|run| run.style.decoration() != 0) {
        LineDecoration::Decorated
    } else {
        LineDecoration::Plain
    };
    let mut lines: Vec<Rc<Line>> = Vec::new();
    let mut line = Line::default();
    let indent = style.indent.clamp(0.0, width);
    if style.fit_single_line() {
        for token in tokens(runs) {
            match token {
                Token::Break => break,
                Token::Soft => (),
                Token::Letter(appearance, symbol) => {
                    add_letter(&mut line, fonts, appearance, symbol)?;
                }
            }
        }
        let fitted = fit_line(line, fonts, width - indent, style.fit)?;
        return Ok(vec![Rc::new(finish(
            fitted,
            style,
            width,
            indent,
            LineEnd::Break,
            decoration,
        ))]);
    }
    let mut edge = 0_usize;
    for token in tokens(runs) {
        match token {
            Token::Break => {
                drop(split_at(&mut line, usize::MAX));
                let first = if lines.is_empty() { indent } else { 0.0_f64 };
                lines.push(Rc::new(finish(
                    mem::take(&mut line),
                    style,
                    width,
                    first,
                    LineEnd::Break,
                    decoration,
                )));
                edge = 0;
            }
            Token::Soft => edge = line.letters.len(),
            Token::Letter(text_style, symbol) => {
                if line.letters.is_empty() && matches!(symbol, Symbol::Character(' ')) {
                    continue;
                }
                add_letter(&mut line, fonts, text_style, symbol)?;
                if matches!(symbol, Symbol::Character(' ' | '-' | '\u{2010}' | '/')) {
                    edge = line.letters.len();
                }
                let first = if lines.is_empty() { indent } else { 0.0_f64 };
                if line.width > width - first && line.letters.len() > 1 {
                    if edge == 0 {
                        edge = line.letters.len().saturating_sub(1);
                    }
                    let rest = split_at(&mut line, edge);
                    lines.push(Rc::new(finish(
                        mem::take(&mut line),
                        style,
                        width,
                        first,
                        LineEnd::Wrap,
                        decoration,
                    )));
                    edge = 0;
                    for letter in rest {
                        add_letter(&mut line, fonts, letter.style, letter.symbol)?;
                    }
                }
            }
        }
    }
    if !line.letters.is_empty()
        || lines.is_empty()
        || runs
            .last()
            .is_some_and(|run| run.kind == 1 || run.text.ends_with('\n'))
    {
        drop(split_at(&mut line, usize::MAX));
        let first = if lines.is_empty() { indent } else { 0.0_f64 };
        lines.push(Rc::new(finish(
            line,
            style,
            width,
            first,
            LineEnd::Break,
            decoration,
        )));
    }
    Ok(lines)
}

pub(crate) fn reflow(
    fonts: &[FontMetrics<'_, '_>],
    letters: &[Letter],
    style: &Style,
    width: f64,
) -> Outcome<Vec<Line>> {
    if letters.is_empty() {
        return Ok(Vec::new());
    }
    let decoration = if letters.iter().any(|letter| letter.style.decoration() != 0) {
        LineDecoration::Decorated
    } else {
        LineDecoration::Plain
    };
    let mut lines = Vec::new();
    let mut line = Line::default();
    let mut edge = 0_usize;
    for letter in letters {
        if line.letters.is_empty() && matches!(letter.symbol, Symbol::Character(' ')) {
            continue;
        }
        add_letter(&mut line, fonts, letter.style, letter.symbol)?;
        if matches!(
            letter.symbol,
            Symbol::Character(' ' | '-' | '\u{2010}' | '/')
        ) {
            edge = line.letters.len();
        }
        if line.width > width && line.letters.len() > 1 {
            if edge == 0 {
                edge = line.letters.len().saturating_sub(1);
            }
            let rest = split_at(&mut line, edge);
            lines.push(finish(
                mem::take(&mut line),
                style,
                width,
                0.0,
                LineEnd::Wrap,
                decoration,
            ));
            edge = 0;
            for item in rest {
                add_letter(&mut line, fonts, item.style, item.symbol)?;
            }
        }
    }
    if !line.letters.is_empty() {
        drop(split_at(&mut line, usize::MAX));
        lines.push(finish(line, style, width, 0.0, LineEnd::Break, decoration));
    }
    Ok(lines)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tokens_preserve_nonbreaking_spaces_and_explicit_breaks() {
        let style = TextStyle {
            color: 0,
            face: 0,
            link: 0,
            size: 11.0,
            tracking: 0.0,
        };
        let runs = [Run {
            kind: 0,
            style,
            text: "a\u{A0}b\u{AD}c\nd",
        }];
        assert!(matches!(
            tokens(&runs).nth(1),
            Some(Token::Letter(_, Symbol::Character('\u{A0}')))
        ));
        assert!(matches!(tokens(&runs).nth(3), Some(Token::Soft)));
        assert!(matches!(tokens(&runs).nth(5), Some(Token::Break)));
    }
}
