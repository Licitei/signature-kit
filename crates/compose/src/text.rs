use alloc::rc::Rc;
use core::cell::RefCell;
#[cfg(feature = "typography")]
use core::cell::{Cell, OnceCell};
#[cfg(feature = "typography")]
use signature_kit_font::gsub::Substitutions;
use signature_kit_font::sfnt::Face;
use signature_kit_pdf_core::failure::{Failure, Outcome};
use std::collections::HashMap;

use crate::hyphen::Hyphenator;
#[cfg(feature = "typography")]
use crate::spec::DropCap;
use crate::spec::{
    AVAILABLE, Available, FEATURE_LIGATURES, FEATURE_NO_KERNING, Run, Style, TextStyle, Wrap,
};
use crate::typography;

const KERN_CACHE_MASK: usize = KERN_CACHE_SIZE - 1;
const KERN_CACHE_SIZE: usize = 2_048;
const SHRINK: f64 = 0.2_f64;
const STRETCH: f64 = 0.6_f64;

#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) enum Symbol {
    Character(char),
    Cluster([char; 4], u8, Available),
    Counter(u32),
    Hyphen(Available),
    Leader(char, Available),
    Reference(u32, Available),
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
    ascii: RefCell<[Option<(u16, f64)>; 128]>,
    pub(crate) face: &'face Face<'data>,
    glyphs: RefCell<HashMap<char, (u16, f64)>>,
    #[cfg(feature = "typography")]
    pub(crate) gsub: OnceCell<Substitutions>,
    #[cfg(feature = "typography")]
    pub(crate) heads: RefCell<Vec<u8>>,
    #[cfg(feature = "typography")]
    pub(crate) ligatures: Cell<Option<bool>>,
    pairs: RefCell<Vec<(u64, f64)>>,
    #[cfg(feature = "typography")]
    pub(crate) substituted: RefCell<HashMap<(u16, u8), u16>>,
}

#[derive(Clone, Copy, Debug)]
pub(crate) struct Piece {
    pub(crate) opportunity: Opportunity,
    pub(crate) style: TextStyle,
    pub(crate) symbol: Symbol,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum Case {
    Lower,
    Upper,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Decoration {
    Decorated,
    Plain,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum Ending {
    After,
    Emergency,
    Final,
    Glue,
    Hyphen,
}

#[derive(Clone, Copy, Debug)]
pub(crate) struct Cut {
    pub(crate) end: usize,
    pub(crate) ending: Ending,
}

#[cfg(feature = "typography")]
#[derive(Debug)]
pub(crate) struct DropCapLayout {
    pub(crate) cap: Rc<Line>,
    pub(crate) cap_y: f64,
    pub(crate) lines: Vec<Rc<Line>>,
    pub(crate) span: usize,
}

#[derive(Debug)]
pub(crate) struct Measure {
    pub(crate) first: f64,
    #[cfg(feature = "typography")]
    pub(crate) first_indent: f64,
    #[cfg(feature = "typography")]
    pub(crate) hanging: bool,
    #[cfg(feature = "typography")]
    pub(crate) narrow: f64,
    #[cfg(feature = "typography")]
    pub(crate) narrow_lines: usize,
    pub(crate) rest: f64,
}

#[derive(Debug)]
pub(crate) struct Sums {
    pub(crate) shrink: Vec<f64>,
    pub(crate) stretch: Vec<f64>,
    pub(crate) width: Vec<f64>,
}

#[derive(Debug)]
pub(crate) struct Typesetter<'fonts, 'face, 'data> {
    pub(crate) fonts: &'fonts [FontMetrics<'face, 'data>],
    #[cfg_attr(
        not(feature = "typography"),
        expect(dead_code, reason = "plain builds do not hyphenate")
    )]
    pub(crate) hyphenator: &'fonts Hyphenator,
}

impl Case {
    pub(crate) const fn of(character: char) -> Self {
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

impl Measure {
    pub(crate) const fn for_line(&self, line: usize) -> f64 {
        if line == 0 {
            self.first
        } else {
            #[cfg(feature = "typography")]
            if line < self.narrow_lines {
                return self.narrow;
            }
            self.rest
        }
    }

    #[cfg(feature = "typography")]
    pub(crate) const fn indented(&self, line: usize) -> bool {
        if line == 0 {
            self.first_indent > 0.0_f64
        } else {
            line < self.narrow_lines
        }
    }
}

#[cfg(feature = "typography")]
impl Symbol {
    pub(crate) fn push_text(self, out: &mut String) {
        match self {
            Self::Character(character) | Self::Leader(character, _) => out.push(character),
            Self::Cluster(characters, length, _) => {
                out.extend(characters.iter().take(usize::from(length)));
            }
            Self::Hyphen(_) => out.push('-'),
            Self::Counter(_) | Self::Reference(..) => {}
        }
    }
}

impl<'face, 'data> FontMetrics<'face, 'data> {
    fn character(&self, character: char) -> Outcome<(u16, f64)> {
        self.lookup(character)?
            .ok_or_else(|| missing_glyph(character))
    }

    fn kern(&self, left: u16, right: u16) -> f64 {
        let key = ((u64::from(left) << 16_i32) | u64::from(right)).wrapping_add(1);
        let hash = u32::try_from(key & 0xffff_ffff)
            .unwrap_or(0)
            .wrapping_mul(0x9E37_79B1)
            >> 21_i32;
        let slot = usize::try_from(hash).unwrap_or(0) & KERN_CACHE_MASK;
        let mut pairs = self.pairs.borrow_mut();
        if let Some(&(cached_key, cached_val)) = pairs.get(slot)
            && cached_key == key
        {
            return cached_val;
        }
        let kern = self.face.kern(left, right);
        if pairs.is_empty() {
            pairs.resize(KERN_CACHE_SIZE, (0, 0.0_f64));
        }
        if let Some(cell) = pairs.get_mut(slot) {
            *cell = (key, kern);
        }
        kern
    }

    fn lookup(&self, character: char) -> Outcome<Option<(u16, f64)>> {
        if character.is_ascii() {
            let slot = usize::from(u8::try_from(u32::from(character)).unwrap_or(0));
            let mut ascii = self.ascii.borrow_mut();
            if let Some(&Some(metrics)) = ascii.get(slot) {
                return Ok(Some(metrics));
            }
            let Some(index) = self.face.glyph(character) else {
                return Ok(None);
            };
            let width = self.width(index)?;
            if let Some(cell) = ascii.get_mut(slot) {
                *cell = Some((index, width));
            }
            return Ok(Some((index, width)));
        }
        let mut glyphs = self.glyphs.borrow_mut();
        if let Some(&metrics) = glyphs.get(&character) {
            return Ok(Some(metrics));
        }
        let Some(index) = self.face.glyph(character) else {
            return Ok(None);
        };
        let width = self.width(index)?;
        if glyphs.len() < 8_192 {
            let _previous = glyphs.insert(character, (index, width));
        }
        Ok(Some((index, width)))
    }

    pub(crate) fn new(face: &'face Face<'data>) -> Self {
        Self {
            ascii: RefCell::new([None; 128]),
            face,
            glyphs: RefCell::default(),
            #[cfg(feature = "typography")]
            gsub: OnceCell::new(),
            #[cfg(feature = "typography")]
            heads: RefCell::default(),
            #[cfg(feature = "typography")]
            ligatures: Cell::new(None),
            pairs: RefCell::default(),
            #[cfg(feature = "typography")]
            substituted: RefCell::default(),
        }
    }

    fn width(&self, glyph: u16) -> Outcome<f64> {
        self.face
            .width(glyph)
            .ok_or_else(|| Failure::request("Missing glyph width"))
    }
}

impl Typesetter<'_, '_, '_> {
    fn covering(&self, requested: usize, character: char) -> Outcome<(usize, (u16, f64))> {
        let font = self
            .fonts
            .get(requested)
            .ok_or_else(|| Failure::request("Unknown font face"))?;
        if let Some(metrics) = font.lookup(character)? {
            return Ok((requested, metrics));
        }
        for (index, fallback) in self.fonts.iter().enumerate() {
            if index != requested
                && let Some(metrics) = fallback.lookup(character)?
            {
                return Ok((index, metrics));
            }
        }
        Err(missing_glyph(character))
    }

    #[cfg(feature = "typography")]
    #[inline(never)]
    pub(crate) fn drop_cap_lines(
        &self,
        runs: &[Run<'_>],
        style: &Style,
        width: f64,
        drop_cap: DropCap,
    ) -> Outcome<Option<DropCapLayout>> {
        if drop_cap.lines < 2 {
            return Ok(None);
        }
        let decoration = if runs.iter().any(|run| run.style.decoration() != 0) {
            Decoration::Decorated
        } else {
            Decoration::Plain
        };
        let mut paragraphs = pieces(runs);
        let Some(first_paragraph) = paragraphs.first_mut() else {
            return Ok(None);
        };
        let Some(cap_index) = first_paragraph
            .iter()
            .position(|piece| !matches!(piece.symbol, Symbol::Character(' ')))
        else {
            return Ok(None);
        };
        let Some(cap_piece) = first_paragraph.get(cap_index).copied() else {
            return Ok(None);
        };
        let Symbol::Character(character) = cap_piece.symbol else {
            return Ok(None);
        };
        drop(first_paragraph.drain(..=cap_index));
        let body_size = cap_piece.style.size;
        let leading = body_size.max(11.0_f64) * style.line_height;
        let span = usize::from(drop_cap.lines);
        let cap_target =
            f64::from(drop_cap.lines.saturating_sub(1)) * leading + body_size * 0.72_f64;
        let cap_size = cap_target / 0.72_f64;
        let (face, (cap_glyph, unit_width)) = self.covering(cap_piece.style.face, character)?;
        let cap_width = unit_width * cap_size / 1_000.0_f64;
        let inset = (cap_width + drop_cap.standoff()).min(width * 0.5_f64);
        let cap_style = TextStyle {
            face,
            size: cap_size,
            tracking: 0.0_f64,
            ..cap_piece.style
        };
        let cap_line = Line {
            height: cap_size,
            letters: vec![Letter {
                advance: cap_width,
                glyph: cap_glyph,
                kern: 0.0_f64,
                opportunity: Opportunity::None,
                style: cap_style,
                symbol: Symbol::Character(character),
            }],
            size: cap_size,
            width: cap_width,
            ..Line::default()
        };
        let lines = self.set_paragraphs(paragraphs, style, width, inset, span, decoration)?;
        let first_baseline = lines.first().map_or_else(
            || (leading - body_size) * 0.5_f64 + body_size * 0.81_f64,
            |line| line.baseline(),
        );
        let target_baseline =
            f64::from(drop_cap.lines.saturating_sub(1)) * leading + first_baseline;
        let cap_y = target_baseline - cap_line.baseline();
        Ok(Some(DropCapLayout {
            cap: Rc::new(cap_line),
            cap_y,
            lines,
            span,
        }))
    }

    fn fit_line(&self, letters: Vec<Letter>, width: f64, floor: f64) -> Outcome<Line> {
        let mut line = Line::default();
        for letter in letters {
            push(&mut line, &letter);
        }
        let factor = (width / line.width).max(floor).min(1.0_f64);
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

    pub(crate) fn font(&self, style: TextStyle) -> Outcome<&FontMetrics<'_, '_>> {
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
            symbol: Symbol::Hyphen(
                AVAILABLE.ok_or_else(|| {
                    Failure::request("Hyphenation is not part of this engine build")
                })?,
            ),
        })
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
        if head.style.features & FEATURE_LIGATURES == 0 || head.opportunity != Opportunity::None {
            return Ok(None);
        }
        let font = self.font(head.style)?;
        if !typography::starts_ligature(font, first) {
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
                    *target = typography::substitute(
                        font,
                        base,
                        piece.style.features,
                        Case::of(character),
                    );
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
        let Some((glyph, consumed)) = glyphs
            .get(..length)
            .and_then(|run| typography::ligature(font, run))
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
        let Some(available) = AVAILABLE else {
            return Ok(None);
        };
        Ok(Some((
            glyph,
            Symbol::Cluster(text, count, available),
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
        let indent = style.indent.max(0.0_f64).min(width);
        let paragraphs = pieces(runs);
        if style.fit_single_line() {
            let first = paragraphs.into_iter().next().unwrap_or_default();
            let letters = self.shape(&first)?;
            let line = self.fit_line(letters, width - indent, style.fit)?;
            return Ok(vec![Rc::new(finish(
                line,
                style,
                width,
                indent,
                Ending::Final,
                decoration,
            ))]);
        }
        self.set_paragraphs(paragraphs, style, width, indent, 0, decoration)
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
        self.set(letters, style, width, 0.0_f64, 0, decoration)
    }

    #[inline(never)]
    fn set(
        &self,
        letters: &[Letter],
        style: &Style,
        width: f64,
        indent: f64,
        #[cfg_attr(
            not(feature = "typography"),
            expect(
                unused_variables,
                reason = "only typography builds support drop-cap line narrowing"
            )
        )]
        narrow_lines: usize,
        decoration: Decoration,
    ) -> Outcome<Vec<Line>> {
        let narrowed = (width - indent).max(0.0_f64);
        let measure = Measure {
            first: narrowed,
            #[cfg(feature = "typography")]
            first_indent: indent,
            #[cfg(feature = "typography")]
            hanging: style.hanging_punctuation,
            #[cfg(feature = "typography")]
            narrow: if narrow_lines > 1 { narrowed } else { width },
            #[cfg(feature = "typography")]
            narrow_lines,
            rest: width,
        };
        let hyphens: Vec<f64> = letters
            .iter()
            .map(|letter| {
                if cfg!(feature = "typography") && letter.opportunity == Opportunity::Hyphen {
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
        } else if style.text_align == 3 && style.wrap == Wrap::Pretty {
            typography::optimal(letters, &hyphens, &measure)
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
            if cfg!(feature = "typography")
                && cut.ending == Ending::Hyphen
                && let Some(previous) = line.letters.last().copied()
            {
                push(&mut line, &self.hyphen(&previous)?);
            }
            if cut.ending == Ending::Glue {
                line.joint = letters.get(cut.end).copied();
            }
            let line_indent = if lines.is_empty() {
                indent
            } else {
                #[cfg(feature = "typography")]
                if lines.len() < narrow_lines {
                    indent
                } else {
                    0.0_f64
                }
                #[cfg(not(feature = "typography"))]
                0.0_f64
            };
            lines.push(finish(
                line,
                style,
                width,
                line_indent,
                cut.ending,
                decoration,
            ));
            start = if cut.ending == Ending::Glue {
                cut.end.saturating_add(1)
            } else {
                cut.end
            };
        }
        Ok(lines)
    }

    fn set_paragraphs(
        &self,
        paragraphs: Vec<Vec<Piece>>,
        style: &Style,
        width: f64,
        indent: f64,
        narrow_lines: usize,
        decoration: Decoration,
    ) -> Outcome<Vec<Rc<Line>>> {
        let mut lines = Vec::new();
        for mut paragraph in paragraphs {
            typography::hyphenate(self, &mut paragraph, style.hyphens);
            let letters = self.shape(&paragraph)?;
            let (first, span) = if lines.is_empty() {
                (indent, narrow_lines)
            } else {
                (0.0_f64, 0)
            };
            let built = self.set(&letters, style, width, first, span, decoration)?;
            lines.extend(built.into_iter().map(Rc::new));
        }
        Ok(lines)
    }

    #[inline(never)]
    fn shape(&self, pieces: &[Piece]) -> Outcome<Vec<Letter>> {
        let mut letters: Vec<Letter> = Vec::with_capacity(pieces.len());
        let mut index = 0_usize;
        while let Some(piece) = pieces.get(index) {
            let mut style = piece.style;
            let covered = match piece.symbol {
                Symbol::Character(character) => {
                    let (face, metrics) = self.covering(piece.style.face, character)?;
                    style.face = face;
                    Some(metrics)
                }
                Symbol::Cluster(..)
                | Symbol::Counter(_)
                | Symbol::Hyphen(_)
                | Symbol::Leader(..)
                | Symbol::Reference(..) => None,
            };
            let font = self.font(style)?;
            let size = style.size / 1_000.0_f64;
            let (glyph, width, symbol, consumed, opportunity) = match (piece.symbol, covered) {
                (Symbol::Character(character), Some((base, base_width))) => {
                    let glyph =
                        typography::substitute(font, base, style.features, Case::of(character));
                    let joined = if style.face == piece.style.face {
                        self.ligature(pieces, index, glyph)?
                    } else {
                        None
                    };
                    match joined {
                        Some((ligature, symbol, count, opportunity)) => {
                            (ligature, font.width(ligature)?, symbol, count, opportunity)
                        }
                        None => (
                            glyph,
                            if glyph == base {
                                base_width
                            } else {
                                font.width(glyph)?
                            },
                            piece.symbol,
                            1,
                            piece.opportunity,
                        ),
                    }
                }
                (Symbol::Counter(_) | Symbol::Reference(..), _) => {
                    let (glyph, width) = font.character('0')?;
                    let digits = if matches!(piece.symbol, Symbol::Counter(_)) {
                        4.0_f64
                    } else {
                        3.0_f64
                    };
                    (glyph, width * digits, piece.symbol, 1, piece.opportunity)
                }
                (Symbol::Leader(character, _), _) => {
                    let (glyph, _) = font.character(character)?;
                    (glyph, 0.0_f64, piece.symbol, 1, piece.opportunity)
                }
                (Symbol::Character(_), None) | (Symbol::Cluster(..) | Symbol::Hyphen(_), _) => {
                    return Err(Failure::request("Unexpected shaped symbol"));
                }
            };
            let kern = letters.last().map_or(0.0_f64, |previous| {
                if matches!(previous.symbol, Symbol::Character(_) | Symbol::Cluster(..))
                    && matches!(symbol, Symbol::Character(_) | Symbol::Cluster(..))
                    && style.features & FEATURE_NO_KERNING == 0
                    && previous.style.face == style.face
                    && previous.style.size.to_bits() == style.size.to_bits()
                    && previous.style.features == style.features
                    && previous.style.rise.to_bits() == style.rise.to_bits()
                {
                    font.kern(previous.glyph, glyph) * size
                } else {
                    0.0_f64
                }
            });
            letters.push(Letter {
                advance: if matches!(symbol, Symbol::Leader(..)) {
                    0.0_f64
                } else {
                    width * size + style.tracking
                },
                glyph,
                kern,
                opportunity,
                style,
                symbol,
            });
            index = index.saturating_add(consumed);
        }
        Ok(letters)
    }
}

pub(crate) fn glyph(face: &Face<'_>, character: char) -> Outcome<u16> {
    face.glyph(character)
        .ok_or_else(|| missing_glyph(character))
}

fn missing_glyph(character: char) -> Failure {
    Failure::request(format!(
        "Font has no glyph for U+{:04X}",
        u32::from(character)
    ))
}

pub(crate) fn pieces(runs: &[Run<'_>]) -> Vec<Vec<Piece>> {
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
            5 => AVAILABLE.map(|available| Symbol::Reference(run.reference, available)),
            6 => AVAILABLE.and_then(|available| {
                run.text
                    .chars()
                    .next()
                    .map(|character| Symbol::Leader(character, available))
            }),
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
                '\u{00AD}' if cfg!(feature = "typography") => {
                    mark(&mut paragraphs, Opportunity::Hyphen);
                }
                '\u{200B}' | '\u{00AD}' => mark(&mut paragraphs, Opportunity::After),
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
    #[cfg(feature = "typography")]
    let hanging = style.hanging_punctuation;
    #[cfg(not(feature = "typography"))]
    let hanging = false;
    let left_hang = if hanging && indent <= 0.0_f64 && matches!(style.text_align, 0 | 3) {
        typography::hang_left_letter(line.letters.first())
    } else {
        0.0_f64
    };
    let right_hang = if hanging && matches!(style.text_align, 2 | 3) {
        typography::hang_right_letter(line.letters.last())
    } else {
        0.0_f64
    };
    line.offset = indent - left_hang;
    let room = width - indent - (line.width - left_hang - right_hang);
    let free = room.max(0.0);
    if cfg!(feature = "typography")
        && let Some(leader) = line
            .letters
            .iter_mut()
            .find(|letter| matches!(letter.symbol, Symbol::Leader(..)))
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

pub(crate) fn sums(letters: &[Letter]) -> Sums {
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

pub(crate) fn start_after(letters: &[Letter], cut: Cut) -> usize {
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

pub(crate) fn natural(letters: &[Letter], totals: &Sums, start: usize, end: usize) -> [f64; 3] {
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

pub(crate) fn legal(letters: &[Letter]) -> Vec<Cut> {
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
        let limit = measure.for_line(result.len());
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

pub(crate) fn rejoin<'line>(lines: impl Iterator<Item = &'line Line>) -> Vec<Letter> {
    let mut letters = Vec::new();
    for line in lines {
        letters.extend(
            line.letters
                .iter()
                .filter(|letter| !matches!(letter.symbol, Symbol::Hyphen(_)))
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
    use crate::spec::LANGUAGE_PORTUGUESE;

    const BRAND: &[u8] =
        include_bytes!("../../../packages/engine/assets/fonts/Sacramento-Regular.ttf");
    const SANS: &[u8] =
        include_bytes!("../../../packages/engine/assets/fonts/IBMPlexSans-Regular.ttf");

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
        let soft = if cfg!(feature = "typography") {
            Opportunity::Hyphen
        } else {
            Opportunity::After
        };
        assert_eq!(first.get(2).map(|piece| piece.opportunity), Some(soft));
    }

    fn shaped(faces: &[Face<'_>], text: &str) -> Outcome<Vec<Letter>> {
        let fonts: Vec<FontMetrics<'_, '_>> = faces.iter().map(FontMetrics::new).collect();
        let hyphenator = Hyphenator::new();
        let typesetter = Typesetter {
            fonts: &fonts,
            hyphenator: &hyphenator,
        };
        let runs = [Run {
            kind: 0,
            reference: 0,
            style: style(),
            text,
        }];
        let paragraph = pieces(&runs).into_iter().next().unwrap_or_default();
        typesetter.shape(&paragraph)
    }

    #[test]
    fn missing_glyphs_fall_back_to_the_first_covering_face() {
        let brand = Face::parse(BRAND).expect("brand face");
        let sans = Face::parse(SANS).expect("sans face");
        assert!(brand.glyph('\u{2211}').is_none());
        assert!(brand.glyph('\u{3B1}').is_none());
        let letters = shaped(&[brand, sans], "x \u{2211}\u{3B1}\u{2264}\u{2265}").expect("shaped");
        let faces: Vec<(char, usize)> = letters
            .iter()
            .filter_map(|letter| match letter.symbol {
                Symbol::Character(character) => Some((character, letter.style.face)),
                Symbol::Cluster(..)
                | Symbol::Counter(_)
                | Symbol::Hyphen(_)
                | Symbol::Leader(..)
                | Symbol::Reference(..) => None,
            })
            .collect();
        assert_eq!(
            faces,
            [
                ('x', 0),
                (' ', 0),
                ('\u{2211}', 1),
                ('\u{3B1}', 1),
                ('\u{2264}', 0),
                ('\u{2265}', 0)
            ]
        );
        let sum = letters.get(2).expect("sum letter");
        assert_eq!(
            Some(sum.glyph),
            Face::parse(SANS).and_then(|face| face.glyph('\u{2211}'))
        );
        assert!(sum.advance > 0.0_f64);
        assert!(letters.get(3).is_some_and(|letter| letter.kern == 0.0_f64));
    }

    #[test]
    fn glyphs_missing_from_every_face_still_fail() {
        let brand = Face::parse(BRAND).expect("brand face");
        let failure = shaped(&[brand], "\u{2211}").expect_err("no face covers U+2211");
        assert!(format!("{failure:?}").contains("Font has no glyph for U+2211"));
    }
}
