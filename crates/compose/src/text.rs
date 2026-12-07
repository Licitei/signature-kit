use alloc::rc::Rc;
use core::cell::{Cell, RefCell};
use core::mem;
use signature_kit_font::sfnt::Face;
use signature_kit_pdf_core::failure::{Failure, Outcome};
use std::collections::HashMap;

use crate::hyphen::{Hyphenator, Language, protected};
use crate::spec::{
    FEATURE_CAPITALS_TO_SMALL_CAPS, FEATURE_LINING, FEATURE_NO_KERNING, FEATURE_NO_LIGATURES,
    FEATURE_OLDSTYLE, FEATURE_PROPORTIONAL, FEATURE_SMALL_CAPS, FEATURE_TABULAR, Hyphens,
    LANGUAGE_ENGLISH, LANGUAGE_PORTUGUESE, Run, Style, TextStyle,
};

const DOUBLE_HYPHEN_DEMERITS: f64 = 3_000.0_f64;
const FINAL_HYPHEN_DEMERITS: f64 = 5_000.0_f64;
const FITNESS_DEMERITS: f64 = 3_000.0_f64;
const HEAD_NO: u8 = 1;
const HEAD_UNKNOWN: u8 = 0;
const HEAD_YES: u8 = 2;
const HYPHEN_PENALTY: f64 = 50.0_f64;
const LINE_PENALTY: f64 = 10.0_f64;
const RUNT_DEMERITS: f64 = 4_000.0_f64;
const SHRINK: f64 = 0.33_f64;
const STRETCH: f64 = 0.6_f64;

#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) enum Symbol {
    Character(char),
    Cluster([char; 4], u8),
    Counter(u32),
    Hyphen,
    Leader(char),
    Reference(u32),
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub(crate) enum Opportunity {
    After,
    Glue,
    Hyphen,
    #[default]
    None,
}

#[derive(Clone, Copy, Debug)]
pub(crate) struct Letter {
    pub(crate) advance: f64,
    pub(crate) glyph: u16,
    pub(crate) kern: f64,
    pub(crate) opportunity: Opportunity,
    pub(crate) style: TextStyle,
    pub(crate) symbol: Symbol,
}

#[derive(Debug, Default)]
pub(crate) struct Line {
    pub(crate) alignment: u8,
    pub(crate) decorated: bool,
    pub(crate) fitted: bool,
    pub(crate) height: f64,
    pub(crate) joint: Option<Letter>,
    pub(crate) letters: Vec<Letter>,
    pub(crate) offset: f64,
    pub(crate) size: f64,
    pub(crate) stretch: f64,
    pub(crate) width: f64,
}

#[derive(Debug)]
pub(crate) struct FontMetrics<'face, 'data> {
    face: &'face Face<'data>,
    glyphs: RefCell<HashMap<char, (u16, f64)>>,
    heads: RefCell<Vec<u8>>,
    ligatures: Cell<Option<bool>>,
    pairs: RefCell<HashMap<(u16, u16), f64>>,
    substitutions: RefCell<HashMap<(u16, u8), u16>>,
}

#[derive(Clone, Copy, Debug)]
struct Piece {
    opportunity: Opportunity,
    style: TextStyle,
    symbol: Symbol,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Case {
    Lower,
    Upper,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Decoration {
    Decorated,
    Plain,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Hyphenation {
    Allowed,
    Forbidden,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Ending {
    After,
    Emergency,
    Final,
    Glue,
    Hyphen,
}

#[derive(Clone, Copy, Debug)]
struct Cut {
    end: usize,
    ending: Ending,
}

#[derive(Clone, Copy, Debug)]
struct Candidate {
    demerits: f64,
    fitness: u8,
    flagged: bool,
    line: usize,
    position: usize,
    previous: Option<usize>,
}

#[derive(Clone, Copy, Debug)]
struct Breaks<'set> {
    cuts: &'set [Cut],
    hyphens: &'set [f64],
    letters: &'set [Letter],
    measure: &'set Measure,
    totals: &'set Sums,
}

#[derive(Debug)]
struct Measure {
    first: f64,
    rest: f64,
}

#[derive(Debug)]
struct Sums {
    shrink: Vec<f64>,
    stretch: Vec<f64>,
    width: Vec<f64>,
}

#[derive(Debug)]
pub(crate) struct Typesetter<'fonts, 'face, 'data> {
    pub(crate) fonts: &'fonts [FontMetrics<'face, 'data>],
    pub(crate) hyphenator: &'fonts Hyphenator,
}

impl Case {
    const fn of(character: char) -> Self {
        if character.is_uppercase() {
            Self::Upper
        } else {
            Self::Lower
        }
    }
}

impl Line {
    pub(crate) fn baseline(&self) -> f64 {
        (self.height - self.size) * 0.5_f64 + self.size * 0.81_f64
    }
}

impl Symbol {
    pub(crate) fn push_text(self, out: &mut String) {
        match self {
            Self::Character(character) | Self::Leader(character) => out.push(character),
            Self::Cluster(characters, length) => {
                out.extend(characters.iter().take(usize::from(length)));
            }
            Self::Hyphen => out.push('-'),
            Self::Counter(_) | Self::Reference(_) => {}
        }
    }
}

impl<'face, 'data> FontMetrics<'face, 'data> {
    fn character(&self, character: char) -> Outcome<(u16, f64)> {
        let mut glyphs = self.glyphs.borrow_mut();
        if let Some(&metrics) = glyphs.get(&character) {
            return Ok(metrics);
        }
        let index = glyph(self.face, character)?;
        let width = self.width(index)?;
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

    fn ligature(&self, glyphs: &[u16]) -> Option<(u16, usize)> {
        let available = self.ligatures.get().unwrap_or_else(|| {
            let present = self.face.has_feature(*b"liga");
            self.ligatures.set(Some(present));
            present
        });
        if !available {
            return None;
        }
        self.face.ligature(*b"liga", glyphs)
    }

    pub(crate) fn new(face: &'face Face<'data>) -> Self {
        Self {
            face,
            glyphs: RefCell::default(),
            heads: RefCell::default(),
            ligatures: Cell::new(None),
            pairs: RefCell::default(),
            substitutions: RefCell::default(),
        }
    }

    fn starts_ligature(&self, glyph: u16) -> bool {
        let available = self.ligatures.get().unwrap_or_else(|| {
            let present = self.face.has_feature(*b"liga");
            self.ligatures.set(Some(present));
            present
        });
        if !available {
            return false;
        }
        let slot = usize::from(glyph);
        let mut heads = self.heads.borrow_mut();
        match heads.get(slot) {
            Some(&HEAD_YES) => return true,
            Some(&HEAD_NO) => return false,
            Some(_) | None => {}
        }
        let starts = self.face.starts_ligature(*b"liga", glyph);
        if heads.len() <= slot {
            heads.resize(slot.saturating_add(1), HEAD_UNKNOWN);
        }
        if let Some(state) = heads.get_mut(slot) {
            *state = if starts { HEAD_YES } else { HEAD_NO };
        }
        starts
    }

    fn substitute(&self, glyph: u16, features: u8, case: Case) -> u16 {
        let wanted = features
            & (FEATURE_TABULAR
                | FEATURE_PROPORTIONAL
                | FEATURE_OLDSTYLE
                | FEATURE_LINING
                | FEATURE_SMALL_CAPS
                | FEATURE_CAPITALS_TO_SMALL_CAPS);
        if wanted == 0 {
            return glyph;
        }
        let key = (glyph, wanted | if case == Case::Upper { 0 } else { 0x80 });
        if let Some(&cached) = self.substitutions.borrow().get(&key) {
            return cached;
        }
        let mut current = glyph;
        for (flag, tag) in [
            (FEATURE_CAPITALS_TO_SMALL_CAPS, *b"c2sc"),
            (FEATURE_SMALL_CAPS, *b"smcp"),
            (FEATURE_OLDSTYLE, *b"onum"),
            (FEATURE_LINING, *b"lnum"),
            (FEATURE_TABULAR, *b"tnum"),
            (FEATURE_PROPORTIONAL, *b"pnum"),
        ] {
            if wanted & flag != 0
                && (flag != FEATURE_CAPITALS_TO_SMALL_CAPS || case == Case::Upper)
                && let Some(next) = self.face.single(tag, current)
            {
                current = next;
            }
        }
        let mut cache = self.substitutions.borrow_mut();
        if cache.len() < 8_192 {
            let _previous = cache.insert(key, current);
        }
        current
    }

    fn width(&self, glyph: u16) -> Outcome<f64> {
        self.face
            .width(glyph)
            .ok_or_else(|| Failure::request("Missing glyph width"))
    }
}

impl Typesetter<'_, '_, '_> {
    fn fit_line(&self, letters: Vec<Letter>, width: f64) -> Outcome<Line> {
        let mut line = Line::default();
        for letter in letters {
            push(&mut line, &letter);
        }
        let factor = (width / line.width).clamp(0.8_f64, 1.0_f64);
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
        if line.width > width
            && let Some(last) = line.letters.last().copied()
        {
            let font = self.font(last.style)?;
            let (glyph, advance) = font.character('\u{2026}')?;
            let ellipsis = Letter {
                advance: advance * last.style.size / 1_000.0_f64 + last.style.tracking,
                glyph,
                kern: 0.0_f64,
                opportunity: Opportunity::None,
                style: last.style,
                symbol: Symbol::Character('\u{2026}'),
            };
            while let Some(letter) = line.letters.pop() {
                line.width -= letter.advance + letter.kern;
                if line.width + ellipsis.advance <= width {
                    push(&mut line, &ellipsis);
                    return Ok(line);
                }
            }
        }
        Ok(line)
    }

    fn font(&self, style: TextStyle) -> Outcome<&FontMetrics<'_, '_>> {
        self.fonts
            .get(style.face)
            .ok_or_else(|| Failure::request("Unknown font face"))
    }

    fn hyphen(&self, previous: &Letter) -> Outcome<Letter> {
        let font = self.font(previous.style)?;
        let (glyph, width) = font.character('-')?;
        let kern = if matches!(previous.symbol, Symbol::Character(_) | Symbol::Cluster(..))
            && previous.style.features & FEATURE_NO_KERNING == 0
        {
            font.kern(previous.glyph, glyph) * previous.style.size / 1_000.0_f64
        } else {
            0.0_f64
        };
        Ok(Letter {
            advance: width * previous.style.size / 1_000.0_f64 + previous.style.tracking,
            glyph,
            kern,
            opportunity: Opportunity::None,
            style: previous.style,
            symbol: Symbol::Hyphen,
        })
    }

    fn hyphenate(&self, pieces: &mut [Piece], hyphens: Hyphens) {
        let mut start = 0_usize;
        while start < pieces.len() {
            let token_end = pieces
                .iter()
                .skip(start)
                .position(|piece| piece.opportunity == Opportunity::Glue)
                .map_or(pieces.len(), |offset| start.saturating_add(offset));
            if let Some(token) = pieces.get_mut(start..token_end)
                && (hyphens == Hyphens::Automatic
                    || token
                        .iter()
                        .rev()
                        .skip(1)
                        .any(|piece| piece.opportunity == Opportunity::After))
            {
                let mut text = String::new();
                for piece in token.iter() {
                    piece.symbol.push_text(&mut text);
                }
                if protected(&text) {
                    let path = text.find("://").map(|at| {
                        text.get(..at.saturating_add(3))
                            .map_or(0, |scheme| scheme.chars().count())
                    });
                    if let Some((_, interior)) = token.split_last_mut() {
                        for (position, piece) in interior.iter_mut().enumerate() {
                            let slash = piece.symbol == Symbol::Character('/')
                                && path.is_some_and(|first| position >= first);
                            if piece.opportunity == Opportunity::After && !slash {
                                piece.opportunity = Opportunity::None;
                            }
                        }
                    }
                } else if hyphens == Hyphens::Automatic {
                    self.hyphenate_token(token);
                }
            }
            start = token_end.saturating_add(1);
        }
    }

    fn hyphenate_token(&self, token: &mut [Piece]) {
        let mut index = 0_usize;
        while index < token.len() {
            let Some(first) = token.get(index) else {
                break;
            };
            let tagged = match first.style.language {
                LANGUAGE_PORTUGUESE => Some(Language::Portuguese),
                LANGUAGE_ENGLISH => Some(Language::English),
                _ => None,
            };
            let end = token
                .iter()
                .skip(index)
                .position(|piece| !matches!(piece.symbol, Symbol::Character(character) if character.is_alphabetic()))
                .map_or(token.len(), |offset| index.saturating_add(offset));
            if end == index {
                index = index.saturating_add(1);
                continue;
            }
            if let Some(language) = tagged
                && let Some(word) = token.get_mut(index..end)
            {
                let mut letters = String::new();
                for piece in word.iter() {
                    piece.symbol.push_text(&mut letters);
                }
                for offset in self.hyphenator.points(&letters, language) {
                    let before = letters
                        .char_indices()
                        .position(|(at, _)| at == offset)
                        .and_then(|found| found.checked_sub(1));
                    if let Some(piece) = before.and_then(|at| word.get_mut(at))
                        && piece.opportunity == Opportunity::None
                    {
                        piece.opportunity = Opportunity::Hyphen;
                    }
                }
            }
            index = end;
        }
    }

    fn ligature(
        &self,
        pieces: &[Piece],
        index: usize,
        first: u16,
    ) -> Outcome<Option<(u16, Symbol, usize, Opportunity)>> {
        let Some(head) = pieces.get(index) else {
            return Ok(None);
        };
        if head.style.features & FEATURE_NO_LIGATURES != 0 || head.opportunity != Opportunity::None
        {
            return Ok(None);
        }
        let font = self.font(head.style)?;
        if !font.starts_ligature(first) {
            return Ok(None);
        }
        let mut glyphs = [first, 0, 0, 0];
        let mut characters = ['\0'; 4];
        let mut length = 0_usize;
        for (slot, piece) in pieces.iter().skip(index).take(4).enumerate() {
            let Symbol::Character(character) = piece.symbol else {
                break;
            };
            if piece.style != head.style || !character.is_alphabetic() {
                break;
            }
            if slot > 0 {
                let (base, _) = font.character(character)?;
                if let Some(target) = glyphs.get_mut(slot) {
                    *target = font.substitute(base, piece.style.features, Case::of(character));
                }
            }
            if let Some(target) = characters.get_mut(slot) {
                *target = character;
            }
            length = slot.saturating_add(1);
            if piece.opportunity != Opportunity::None {
                break;
            }
        }
        if length < 2 {
            return Ok(None);
        }
        let Some((glyph, consumed)) = glyphs.get(..length).and_then(|run| font.ligature(run))
        else {
            return Ok(None);
        };
        let opportunity = pieces
            .get(index.saturating_add(consumed).saturating_sub(1))
            .map_or(Opportunity::None, |piece| piece.opportunity);
        let count = u8::try_from(consumed).unwrap_or(4);
        let mut text = ['\0'; 4];
        for (target, character) in text.iter_mut().zip(characters).take(consumed) {
            *target = character;
        }
        Ok(Some((
            glyph,
            Symbol::Cluster(text, count),
            consumed,
            opportunity,
        )))
    }

    pub(crate) fn lines(
        &self,
        runs: &[Run<'_>],
        style: &Style,
        width: f64,
    ) -> Outcome<Vec<Rc<Line>>> {
        let decoration = if runs.iter().any(|run| run.style.decoration() != 0) {
            Decoration::Decorated
        } else {
            Decoration::Plain
        };
        let indent = style.indent.clamp(0.0, width);
        let paragraphs = pieces(runs);
        if style.fit_single_line() {
            let first = paragraphs.into_iter().next().unwrap_or_default();
            let letters = self.shape(&first)?;
            let line = self.fit_line(letters, width - indent)?;
            return Ok(vec![Rc::new(finish(
                line,
                style,
                width,
                indent,
                Ending::Final,
                decoration,
            ))]);
        }
        let mut lines = Vec::new();
        for mut paragraph in paragraphs {
            self.hyphenate(&mut paragraph, style.hyphens);
            let letters = self.shape(&paragraph)?;
            let first = if lines.is_empty() { indent } else { 0.0_f64 };
            let built = self.set(&letters, style, width, first, decoration)?;
            lines.extend(built.into_iter().map(Rc::new));
        }
        Ok(lines)
    }

    pub(crate) fn reflow(
        &self,
        letters: &[Letter],
        style: &Style,
        width: f64,
    ) -> Outcome<Vec<Line>> {
        if letters.is_empty() {
            return Ok(Vec::new());
        }
        let decoration = if letters.iter().any(|letter| letter.style.decoration() != 0) {
            Decoration::Decorated
        } else {
            Decoration::Plain
        };
        self.set(letters, style, width, 0.0_f64, decoration)
    }

    fn set(
        &self,
        letters: &[Letter],
        style: &Style,
        width: f64,
        indent: f64,
        decoration: Decoration,
    ) -> Outcome<Vec<Line>> {
        let measure = Measure {
            first: (width - indent).max(0.0_f64),
            rest: width,
        };
        let hyphens: Vec<f64> = letters
            .iter()
            .map(|letter| {
                if letter.opportunity == Opportunity::Hyphen {
                    self.hyphen(letter)
                        .map(|hyphen| hyphen.advance + hyphen.kern)
                } else {
                    Ok(0.0_f64)
                }
            })
            .collect::<Outcome<_>>()?;
        let natural: f64 = letters
            .iter()
            .map(|letter| letter.advance + letter.kern)
            .sum();
        let cuts = if natural <= measure.first + 0.001_f64 {
            vec![Cut {
                end: letters.len(),
                ending: Ending::Final,
            }]
        } else if style.text_align == 3 {
            optimal(letters, &hyphens, &measure)
                .unwrap_or_else(|| greedy(letters, &hyphens, &measure))
        } else {
            greedy(letters, &hyphens, &measure)
        };
        let mut lines = Vec::with_capacity(cuts.len());
        let mut start = 0_usize;
        for cut in cuts {
            let mut line = Line {
                letters: Vec::with_capacity(cut.end.saturating_sub(start).saturating_add(1)),
                ..Line::default()
            };
            for letter in letters.get(start..cut.end).unwrap_or_default() {
                if line.letters.is_empty() && letter.opportunity == Opportunity::Glue {
                    continue;
                }
                let mut copy = *letter;
                if line.letters.is_empty() {
                    copy.kern = 0.0_f64;
                }
                push(&mut line, &copy);
            }
            trim(&mut line);
            if cut.ending == Ending::Hyphen
                && let Some(previous) = line.letters.last().copied()
            {
                push(&mut line, &self.hyphen(&previous)?);
            }
            if cut.ending == Ending::Glue {
                line.joint = letters.get(cut.end).copied();
            }
            let first = if lines.is_empty() { indent } else { 0.0_f64 };
            lines.push(finish(line, style, width, first, cut.ending, decoration));
            start = if cut.ending == Ending::Glue {
                cut.end.saturating_add(1)
            } else {
                cut.end
            };
        }
        Ok(lines)
    }

    fn shape(&self, pieces: &[Piece]) -> Outcome<Vec<Letter>> {
        let mut letters: Vec<Letter> = Vec::with_capacity(pieces.len());
        let mut index = 0_usize;
        while let Some(piece) = pieces.get(index) {
            let font = self.font(piece.style)?;
            let size = piece.style.size / 1_000.0_f64;
            let (glyph, width, symbol, consumed, opportunity) = match piece.symbol {
                Symbol::Character(character) => {
                    let (base, _) = font.character(character)?;
                    let glyph = font.substitute(base, piece.style.features, Case::of(character));
                    match self.ligature(pieces, index, glyph)? {
                        Some((ligature, symbol, count, opportunity)) => {
                            (ligature, font.width(ligature)?, symbol, count, opportunity)
                        }
                        None => (
                            glyph,
                            font.width(glyph)?,
                            piece.symbol,
                            1,
                            piece.opportunity,
                        ),
                    }
                }
                Symbol::Counter(_) | Symbol::Reference(_) => {
                    let (glyph, width) = font.character('0')?;
                    let digits = if matches!(piece.symbol, Symbol::Counter(_)) {
                        4.0_f64
                    } else {
                        3.0_f64
                    };
                    (glyph, width * digits, piece.symbol, 1, piece.opportunity)
                }
                Symbol::Leader(character) => {
                    let (glyph, _) = font.character(character)?;
                    (glyph, 0.0_f64, piece.symbol, 1, piece.opportunity)
                }
                Symbol::Cluster(..) | Symbol::Hyphen => {
                    return Err(Failure::request("Unexpected shaped symbol"));
                }
            };
            let kern = letters.last().map_or(0.0_f64, |previous| {
                if matches!(previous.symbol, Symbol::Character(_) | Symbol::Cluster(..))
                    && matches!(symbol, Symbol::Character(_) | Symbol::Cluster(..))
                    && piece.style.features & FEATURE_NO_KERNING == 0
                    && previous.style.face == piece.style.face
                    && previous.style.size.to_bits() == piece.style.size.to_bits()
                    && previous.style.features == piece.style.features
                    && previous.style.rise.to_bits() == piece.style.rise.to_bits()
                {
                    font.kern(previous.glyph, glyph) * size
                } else {
                    0.0_f64
                }
            });
            letters.push(Letter {
                advance: if matches!(symbol, Symbol::Leader(_)) {
                    0.0_f64
                } else {
                    width * size + piece.style.tracking
                },
                glyph,
                kern,
                opportunity,
                style: piece.style,
                symbol,
            });
            index = index.saturating_add(consumed);
        }
        Ok(letters)
    }
}

pub(crate) fn glyph(face: &Face<'_>, character: char) -> Outcome<u16> {
    face.glyph(character).ok_or_else(|| {
        Failure::request(format!(
            "Font has no glyph for U+{:04X}",
            u32::from(character)
        ))
    })
}

fn pieces(runs: &[Run<'_>]) -> Vec<Vec<Piece>> {
    let length: usize = runs.iter().map(|run| run.text.len()).sum();
    let mut paragraphs = vec![Vec::with_capacity(length)];
    let mark = |list: &mut Vec<Vec<Piece>>, opportunity: Opportunity| {
        if let Some(last) = list.last_mut().and_then(|paragraph| paragraph.last_mut())
            && last.opportunity == Opportunity::None
        {
            last.opportunity = opportunity;
        }
    };
    for run in runs {
        let style = run.style;
        let special = match run.kind {
            1 => {
                paragraphs.push(Vec::new());
                continue;
            }
            2 => {
                mark(&mut paragraphs, Opportunity::After);
                continue;
            }
            3 | 4 => Some(Symbol::Counter(u32::from(run.kind))),
            5 => Some(Symbol::Reference(run.reference)),
            6 => run.text.chars().next().map(Symbol::Leader),
            _ => None,
        };
        if let Some(symbol) = special {
            if let Some(paragraph) = paragraphs.last_mut() {
                paragraph.push(Piece {
                    opportunity: Opportunity::None,
                    style,
                    symbol,
                });
            }
            continue;
        }
        let mut characters = run.text.chars().peekable();
        while let Some(character) = characters.next() {
            match character {
                '\r' | '\n' => {
                    if character == '\r' && characters.peek() == Some(&'\n') {
                        let _next: Option<char> = characters.next();
                    }
                    paragraphs.push(Vec::new());
                }
                '\u{200B}' => mark(&mut paragraphs, Opportunity::After),
                '\u{00AD}' => mark(&mut paragraphs, Opportunity::Hyphen),
                _ => {
                    let opportunity = match character {
                        ' ' => Opportunity::Glue,
                        '-' | '\u{2010}' | '\u{2013}' | '\u{2014}' | '/' => Opportunity::After,
                        _ => Opportunity::None,
                    };
                    if let Some(paragraph) = paragraphs.last_mut() {
                        paragraph.push(Piece {
                            opportunity,
                            style,
                            symbol: Symbol::Character(character),
                        });
                    }
                }
            }
        }
    }
    paragraphs
}

fn push(line: &mut Line, letter: &Letter) {
    line.width += letter.advance + letter.kern;
    line.size = line.size.max(letter.style.size);
    line.letters.push(*letter);
}

fn trim(line: &mut Line) {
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
}

fn finish(
    mut line: Line,
    style: &Style,
    width: f64,
    indent: f64,
    ending: Ending,
    decoration: Decoration,
) -> Line {
    line.alignment = style.text_align;
    line.decorated = decoration == Decoration::Decorated;
    line.fitted = style.fit_single_line();
    let minimum = if line.fitted { 0.0_f64 } else { 11.0_f64 };
    line.height = line.size.max(minimum) * style.line_height;
    line.offset = indent;
    let room = width - indent - line.width;
    let free = room.max(0.0);
    if let Some(leader) = line
        .letters
        .iter_mut()
        .find(|letter| matches!(letter.symbol, Symbol::Leader(_)))
    {
        leader.advance = free;
        line.width += free;
        return line;
    }
    match style.text_align {
        1 => line.offset += free * 0.5_f64,
        2 => line.offset += free,
        3 if !matches!(ending, Ending::Final | Ending::Emergency) => {
            let spaces = line
                .letters
                .iter()
                .filter(|letter| matches!(letter.symbol, Symbol::Character(' ')))
                .count();
            if let Ok(count) = u32::try_from(spaces)
                && count > 0
            {
                let limit = -line
                    .letters
                    .iter()
                    .filter(|letter| matches!(letter.symbol, Symbol::Character(' ')))
                    .map(|letter| letter.advance * SHRINK)
                    .sum::<f64>();
                line.stretch = room.max(limit) / f64::from(count);
            }
        }
        _ => {}
    }
    line
}

fn sums(letters: &[Letter]) -> Sums {
    let mut result = Sums {
        shrink: Vec::with_capacity(letters.len().saturating_add(1)),
        stretch: Vec::with_capacity(letters.len().saturating_add(1)),
        width: Vec::with_capacity(letters.len().saturating_add(1)),
    };
    let (mut width, mut stretch, mut shrink) = (0.0_f64, 0.0_f64, 0.0_f64);
    result.width.push(width);
    result.stretch.push(stretch);
    result.shrink.push(shrink);
    for letter in letters {
        width += letter.advance + letter.kern;
        if letter.opportunity == Opportunity::Glue {
            stretch += letter.advance * STRETCH;
            shrink += letter.advance * SHRINK;
        }
        result.width.push(width);
        result.stretch.push(stretch);
        result.shrink.push(shrink);
    }
    result
}

fn start_after(letters: &[Letter], cut: Cut) -> usize {
    let mut start = if cut.ending == Ending::Glue {
        cut.end.saturating_add(1)
    } else {
        cut.end
    };
    while letters
        .get(start)
        .is_some_and(|letter| letter.opportunity == Opportunity::Glue)
    {
        start = start.saturating_add(1);
    }
    start
}

fn natural(letters: &[Letter], totals: &Sums, start: usize, end: usize) -> [f64; 3] {
    let at = |values: &[f64], index: usize| values.get(index).copied().unwrap_or_default();
    let lead = letters.get(start).map_or(0.0_f64, |letter| letter.kern);
    let mut width = at(&totals.width, end) - at(&totals.width, start) - lead;
    let mut stretch = at(&totals.stretch, end) - at(&totals.stretch, start);
    let mut shrink = at(&totals.shrink, end) - at(&totals.shrink, start);
    let mut index = end;
    while index > start
        && letters
            .get(index.saturating_sub(1))
            .is_some_and(|letter| matches!(letter.symbol, Symbol::Character(' ')))
    {
        index = index.saturating_sub(1);
        if let Some(letter) = letters.get(index) {
            width -= letter.advance + letter.kern;
            if letter.opportunity == Opportunity::Glue {
                stretch -= letter.advance * STRETCH;
                shrink -= letter.advance * SHRINK;
            }
        }
    }
    [width, stretch, shrink]
}

fn legal(letters: &[Letter]) -> Vec<Cut> {
    let mut cuts = Vec::new();
    for (index, letter) in letters.iter().enumerate() {
        let previous_glue = index
            .checked_sub(1)
            .and_then(|previous| letters.get(previous))
            .is_some_and(|previous| previous.opportunity == Opportunity::Glue);
        match letter.opportunity {
            Opportunity::Glue if index > 0 && !previous_glue => cuts.push(Cut {
                ending: Ending::Glue,
                end: index,
            }),
            Opportunity::After | Opportunity::Hyphen
                if letters
                    .get(index.saturating_add(1))
                    .is_some_and(|next| next.opportunity != Opportunity::Glue) =>
            {
                cuts.push(Cut {
                    ending: if letter.opportunity == Opportunity::Hyphen {
                        Ending::Hyphen
                    } else {
                        Ending::After
                    },
                    end: index.saturating_add(1),
                });
            }
            Opportunity::After | Opportunity::Glue | Opportunity::Hyphen | Opportunity::None => {}
        }
    }
    cuts.push(Cut {
        ending: Ending::Final,
        end: letters.len(),
    });
    cuts
}

fn greedy(letters: &[Letter], hyphens: &[f64], measure: &Measure) -> Vec<Cut> {
    let totals = sums(letters);
    let cuts = legal(letters);
    let mut result = Vec::new();
    let mut start = 0_usize;
    let mut best: Option<Cut> = None;
    let mut index = 0_usize;
    while let Some(&cut) = cuts.get(index) {
        let limit = if result.is_empty() {
            measure.first
        } else {
            measure.rest
        };
        let [width, _, _] = natural(letters, &totals, start, cut.end);
        let extra = if cut.ending == Ending::Hyphen {
            hyphens
                .get(cut.end.saturating_sub(1))
                .copied()
                .unwrap_or_default()
        } else {
            0.0_f64
        };
        if width + extra <= limit + 0.001_f64 || cut.end <= start {
            best = Some(cut);
            if cut.ending == Ending::Final {
                result.push(cut);
                return result;
            }
            index = index.saturating_add(1);
            continue;
        }
        let chosen = best
            .take()
            .filter(|chosen| chosen.end > start)
            .unwrap_or_else(|| emergency(letters, &totals, start, limit));
        result.push(chosen);
        start = start_after(letters, chosen);
        while cuts.get(index).is_some_and(|next| next.end <= chosen.end) {
            index = index.saturating_add(1);
        }
    }
    result
}

fn emergency(letters: &[Letter], totals: &Sums, start: usize, limit: f64) -> Cut {
    let mut end = start.saturating_add(1);
    while end < letters.len() {
        let [width, _, _] = natural(letters, totals, start, end.saturating_add(1));
        if width > limit {
            break;
        }
        end = end.saturating_add(1);
    }
    Cut {
        ending: Ending::Emergency,
        end: end.min(letters.len()),
    }
}

fn badness(ratio: f64) -> f64 {
    let magnitude = ratio.abs();
    (100.0_f64 * magnitude * magnitude * magnitude).min(10_000.0_f64)
}

const fn fitness(ratio: f64) -> u8 {
    if ratio < -0.5_f64 {
        0
    } else if ratio <= 0.5_f64 {
        1
    } else if ratio <= 1.0_f64 {
        2
    } else {
        3
    }
}

fn optimal(letters: &[Letter], hyphens: &[f64], measure: &Measure) -> Option<Vec<Cut>> {
    if letters.len() > 20_000 {
        return None;
    }
    let hyphenated = letters
        .iter()
        .any(|letter| letter.opportunity == Opportunity::Hyphen);
    let passes: &[(f64, Hyphenation)] = if hyphenated {
        &[
            (100.0_f64, Hyphenation::Forbidden),
            (200.0_f64, Hyphenation::Allowed),
            (f64::INFINITY, Hyphenation::Allowed),
        ]
    } else {
        &[
            (200.0_f64, Hyphenation::Forbidden),
            (f64::INFINITY, Hyphenation::Forbidden),
        ]
    };
    let totals = sums(letters);
    let cuts = legal(letters);
    let breaks = Breaks {
        cuts: &cuts,
        hyphens,
        letters,
        measure,
        totals: &totals,
    };
    passes
        .iter()
        .find_map(|&(tolerance, hyphenation)| breakpoints(&breaks, tolerance, hyphenation))
}

fn adjustment(width: f64, stretch: f64, shrink: f64, limit: f64, ending: Ending) -> f64 {
    if ending == Ending::Final && width <= limit {
        0.0_f64
    } else if width < limit {
        if stretch > 0.0_f64 {
            (limit - width) / stretch
        } else {
            f64::INFINITY
        }
    } else if width > limit {
        if shrink > 0.0_f64 {
            (limit - width) / shrink
        } else {
            f64::NEG_INFINITY
        }
    } else {
        0.0_f64
    }
}

fn demerits(node: &Candidate, ending: Ending, bad: f64, class: u8) -> f64 {
    let flagged = matches!(ending, Ending::Hyphen | Ending::After);
    let penalty = if ending == Ending::Hyphen {
        HYPHEN_PENALTY
    } else {
        0.0_f64
    };
    let base = LINE_PENALTY + bad;
    let mut total = base * base + penalty * penalty;
    if flagged && node.flagged {
        total += DOUBLE_HYPHEN_DEMERITS;
    }
    if ending == Ending::Final && node.flagged {
        total += FINAL_HYPHEN_DEMERITS;
    }
    if class.abs_diff(node.fitness) > 1 {
        total += FITNESS_DEMERITS;
    }
    node.demerits + total
}

fn trace(nodes: &[Candidate], active: &[usize], cuts: &[Cut]) -> Option<Vec<Cut>> {
    let last = cuts.len().checked_sub(1)?;
    let winner = active
        .iter()
        .filter_map(|&index| nodes.get(index).map(|node| (index, node)))
        .filter(|(_, node)| node.position == last)
        .min_by(|left, right| left.1.demerits.total_cmp(&right.1.demerits))?
        .0;
    let mut chosen = Vec::new();
    let mut cursor = Some(winner);
    while let Some(index) = cursor {
        let node = nodes.get(index)?;
        if node.position == usize::MAX {
            break;
        }
        chosen.push(*cuts.get(node.position)?);
        cursor = node.previous;
    }
    chosen.reverse();
    Some(chosen)
}

fn breakpoints(breaks: &Breaks<'_>, tolerance: f64, hyphenation: Hyphenation) -> Option<Vec<Cut>> {
    let Breaks {
        cuts: all,
        hyphens,
        letters,
        measure,
        totals,
    } = *breaks;
    let filtered: Vec<Cut>;
    let cuts: &[Cut] = if hyphenation == Hyphenation::Allowed
        || all.iter().all(|cut| cut.ending != Ending::Hyphen)
    {
        all
    } else {
        filtered = all
            .iter()
            .copied()
            .filter(|cut| cut.ending != Ending::Hyphen)
            .collect();
        &filtered
    };
    let mut nodes = vec![Candidate {
        demerits: 0.0_f64,
        fitness: 1,
        flagged: false,
        line: 0,
        position: usize::MAX,
        previous: None,
    }];
    let mut active = vec![0_usize];
    let mut keep: Vec<usize> = Vec::with_capacity(16);
    for (position, cut) in cuts.iter().enumerate() {
        let mut best: [Option<Candidate>; 4] = [None; 4];
        keep.clear();
        for &node_index in &active {
            let Some(node) = nodes.get(node_index).copied() else {
                continue;
            };
            let start = if node.position == usize::MAX {
                0
            } else {
                cuts.get(node.position)
                    .map_or(0, |previous| start_after(letters, *previous))
            };
            if start > cut.end {
                keep.push(node_index);
                continue;
            }
            let limit = if node.line == 0 {
                measure.first
            } else {
                measure.rest
            };
            let [mut width, stretch, shrink] = natural(letters, totals, start, cut.end);
            if cut.ending == Ending::Hyphen {
                width += hyphens
                    .get(cut.end.saturating_sub(1))
                    .copied()
                    .unwrap_or_default();
            }
            let ratio = adjustment(width, stretch, shrink, limit, cut.ending);
            if ratio < -1.0_f64 {
                continue;
            }
            keep.push(node_index);
            let bad = badness(ratio);
            if bad > tolerance {
                continue;
            }
            let class = if cut.ending == Ending::Final {
                1
            } else {
                fitness(ratio)
            };
            let runt = if cut.ending == Ending::Final && width < limit * 0.12_f64 && node.line > 0 {
                RUNT_DEMERITS
            } else {
                0.0_f64
            };
            let total = demerits(&node, cut.ending, bad, class) + runt;
            if let Some(slot) = best.get_mut(usize::from(class))
                && slot.is_none_or(|current| total < current.demerits)
            {
                *slot = Some(Candidate {
                    demerits: total,
                    fitness: class,
                    flagged: matches!(cut.ending, Ending::Hyphen | Ending::After),
                    line: node.line.saturating_add(1),
                    position,
                    previous: Some(node_index),
                });
            }
        }
        mem::swap(&mut active, &mut keep);
        for candidate in best.into_iter().flatten() {
            active.push(nodes.len());
            nodes.push(candidate);
        }
        if active.is_empty() {
            return None;
        }
    }
    trace(&nodes, &active, cuts)
}

pub(crate) fn rejoin<'line>(lines: impl Iterator<Item = &'line Line>) -> Vec<Letter> {
    let mut letters = Vec::new();
    for line in lines {
        letters.extend(
            line.letters
                .iter()
                .filter(|letter| letter.symbol != Symbol::Hyphen)
                .copied(),
        );
        if let Some(joint) = line.joint {
            letters.push(joint);
        }
    }
    letters
}

#[cfg(test)]
mod tests {
    use super::*;

    fn style() -> TextStyle {
        TextStyle {
            size: 11.0,
            language: LANGUAGE_PORTUGUESE,
            ..TextStyle::default()
        }
    }

    #[test]
    fn pieces_preserve_nonbreaking_spaces_and_explicit_breaks() {
        let runs = [Run {
            kind: 0,
            reference: 0,
            style: style(),
            text: "a\u{A0}b\u{AD}c\nd",
        }];
        let paragraphs = pieces(&runs);
        assert_eq!(paragraphs.len(), 2);
        let first = paragraphs.first().expect("first paragraph");
        assert!(matches!(
            first.get(1).map(|piece| piece.symbol),
            Some(Symbol::Character('\u{A0}'))
        ));
        assert_eq!(
            first.get(2).map(|piece| piece.opportunity),
            Some(Opportunity::Hyphen)
        );
    }

    #[test]
    fn protected_tokens_lose_their_interior_breaks() {
        let runs = [Run {
            kind: 0,
            reference: 0,
            style: style(),
            text: "em https://compras.example.gov.br/pregao-12, guarda-chuva",
        }];
        let hyphenator = Hyphenator::new();
        let typesetter = Typesetter {
            fonts: &[],
            hyphenator: &hyphenator,
        };
        let mut paragraph = pieces(&runs).into_iter().next().expect("paragraph");
        typesetter.hyphenate(&mut paragraph, Hyphens::Manual);
        let after: String = paragraph
            .iter()
            .filter(|piece| piece.opportunity == Opportunity::After)
            .filter_map(|piece| match piece.symbol {
                Symbol::Character(character) => Some(character),
                Symbol::Cluster(..)
                | Symbol::Counter(_)
                | Symbol::Hyphen
                | Symbol::Leader(_)
                | Symbol::Reference(_) => None,
            })
            .collect();
        assert_eq!(after, "/-");
        let dash = paragraph
            .iter()
            .rposition(|piece| piece.symbol == Symbol::Character('-'))
            .expect("compound dash");
        assert!(
            paragraph
                .get(dash)
                .is_some_and(|piece| piece.opportunity == Opportunity::After)
        );
    }
}
