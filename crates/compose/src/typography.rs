use core::mem;

use signature_kit_font::gsub::Substitutions;

use crate::hyphen::{Language, protected};
use crate::spec::{Hyphens, LANGUAGE_ENGLISH, LANGUAGE_PORTUGUESE};
use crate::text::{
    Case, Cut, Ending, FontMetrics, Letter, Measure, Opportunity, Piece, Sums, Symbol, Typesetter,
    legal, natural, start_after, sums,
};

const CAPITALS_TO_SMALL_CAPS: u8 = 64;
const DOUBLE_HYPHEN_DEMERITS: f64 = 3_000.0_f64;
const FINAL_HYPHEN_DEMERITS: f64 = 5_000.0_f64;
const FITNESS_DEMERITS: f64 = 3_000.0_f64;
const HEAD_NO: u8 = 1;
const HEAD_UNKNOWN: u8 = 0;
const HEAD_YES: u8 = 2;
const HYPHEN_PENALTY: f64 = 50.0_f64;
const LINE_PENALTY: f64 = 10.0_f64;
const LINING: u8 = 16;
const OLDSTYLE: u8 = 8;
const PROPORTIONAL: u8 = 4;
const RUNT_DEMERITS: f64 = 4_000.0_f64;
const SMALL_CAPS: u8 = 32;
const TABULAR: u8 = 2;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Hyphenation {
    Allowed,
    Forbidden,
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

pub(crate) fn starts_ligature(font: &FontMetrics<'_, '_>, glyph: u16) -> bool {
    let available = font.ligatures.get().unwrap_or_else(|| {
        let present = font.face.has_feature(gsub(font), *b"liga");
        font.ligatures.set(Some(present));
        present
    });
    if !available {
        return false;
    }
    let slot = usize::from(glyph);
    let mut heads = font.heads.borrow_mut();
    match heads.get(slot) {
        Some(&HEAD_YES) => return true,
        Some(&HEAD_NO) => return false,
        Some(_) | None => {}
    }
    let starts = font.face.starts_ligature(gsub(font), *b"liga", glyph);
    if heads.len() <= slot {
        heads.resize(slot.saturating_add(1), HEAD_UNKNOWN);
    }
    if let Some(state) = heads.get_mut(slot) {
        *state = if starts { HEAD_YES } else { HEAD_NO };
    }
    starts
}

pub(crate) fn substitute(font: &FontMetrics<'_, '_>, glyph: u16, features: u8, case: Case) -> u16 {
    let wanted = features
        & (TABULAR | PROPORTIONAL | OLDSTYLE | LINING | SMALL_CAPS | CAPITALS_TO_SMALL_CAPS);
    if wanted == 0 {
        return glyph;
    }
    let key = (glyph, wanted | if case == Case::Upper { 0 } else { 0x80 });
    if let Some(&cached) = font.substituted.borrow().get(&key) {
        return cached;
    }
    let mut current = glyph;
    for (flag, tag) in [
        (CAPITALS_TO_SMALL_CAPS, *b"c2sc"),
        (SMALL_CAPS, *b"smcp"),
        (OLDSTYLE, *b"onum"),
        (LINING, *b"lnum"),
        (TABULAR, *b"tnum"),
        (PROPORTIONAL, *b"pnum"),
    ] {
        if wanted & flag != 0
            && (flag != CAPITALS_TO_SMALL_CAPS || case == Case::Upper)
            && let Some(next) = font.face.single(gsub(font), tag, current)
        {
            current = next;
        }
    }
    let mut cache = font.substituted.borrow_mut();
    if cache.len() < 8_192 {
        let _previous = cache.insert(key, current);
    }
    current
}

pub(crate) fn ligature(font: &FontMetrics<'_, '_>, glyphs: &[u16]) -> Option<(u16, usize)> {
    let available = font.ligatures.get().unwrap_or_else(|| {
        let present = font.face.has_feature(gsub(font), *b"liga");
        font.ligatures.set(Some(present));
        present
    });
    if !available {
        return None;
    }
    font.face.ligature(gsub(font), *b"liga", glyphs)
}

pub(crate) fn hyphenate(
    typesetter: &Typesetter<'_, '_, '_>,
    pieces: &mut [Piece],
    hyphens: Hyphens,
) {
    let mut start = 0_usize;
    while start < pieces.len() {
        let token_end = pieces
            .iter()
            .skip(start)
            .position(|piece| piece.opportunity == Opportunity::Glue)
            .map_or(pieces.len(), |offset| start.saturating_add(offset));
        if hyphens == Hyphens::Automatic
            && let Some(token) = pieces.get_mut(start..token_end)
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
            } else {
                hyphenate_token(typesetter, token);
            }
        }
        start = token_end.saturating_add(1);
    }
}

fn gsub<'font>(font: &'font FontMetrics<'_, '_>) -> &'font Substitutions {
    font.gsub.get_or_init(|| font.face.substitutions())
}

fn hyphenate_token(typesetter: &Typesetter<'_, '_, '_>, token: &mut [Piece]) {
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
            for offset in typesetter.hyphenator.points(&letters, language) {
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

pub(crate) fn hang_left_letter(letter: Option<&Letter>) -> f64 {
    letter.map_or(0.0_f64, |item| match item.symbol {
        Symbol::Character(character) => item.advance * left_protrusion(character),
        Symbol::Cluster(..)
        | Symbol::Counter(_)
        | Symbol::Hyphen(_)
        | Symbol::Leader(..)
        | Symbol::Reference(..) => 0.0_f64,
    })
}

pub(crate) fn hang_right_letter(letter: Option<&Letter>) -> f64 {
    letter.map_or(0.0_f64, |item| match item.symbol {
        Symbol::Hyphen(_) => item.advance * right_protrusion('-'),
        Symbol::Character(character) => item.advance * right_protrusion(character),
        Symbol::Cluster(..) | Symbol::Counter(_) | Symbol::Leader(..) | Symbol::Reference(..) => {
            0.0_f64
        }
    })
}

const fn left_protrusion(character: char) -> f64 {
    match character {
        '"' | '\'' | '\u{2018}' | '\u{201C}' | '\u{00AB}' | '\u{2039}' => 0.5_f64,
        '\u{2014}' => 0.3_f64,
        _ => 0.0_f64,
    }
}

const fn right_protrusion(character: char) -> f64 {
    match character {
        '-' | '\u{2010}' | '.' | ',' => 0.7_f64,
        '"' | '\'' | '\u{2019}' | '\u{201D}' | '\u{00BB}' | '\u{203A}' | ':' | ';' => 0.5_f64,
        '\u{2013}' | '\u{2014}' => 0.3_f64,
        _ => 0.0_f64,
    }
}

fn hang_right(
    letters: &[Letter],
    start: usize,
    end: usize,
    ending: Ending,
    hyphen_width: f64,
) -> f64 {
    if ending == Ending::Hyphen {
        return hyphen_width * right_protrusion('-');
    }
    let mut index = end;
    while index > start {
        index = index.saturating_sub(1);
        if let Some(letter) = letters.get(index)
            && !matches!(letter.symbol, Symbol::Character(' '))
        {
            return hang_right_letter(Some(letter));
        }
    }
    0.0_f64
}

pub(crate) fn optimal(letters: &[Letter], hyphens: &[f64], measure: &Measure) -> Option<Vec<Cut>> {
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
            let limit = measure.for_line(node.line);
            let [mut width, stretch, shrink] = natural(letters, totals, start, cut.end);
            let hyphen_width = if cut.ending == Ending::Hyphen {
                hyphens
                    .get(cut.end.saturating_sub(1))
                    .copied()
                    .unwrap_or_default()
            } else {
                0.0_f64
            };
            width += hyphen_width;
            if measure.hanging {
                let left = if measure.indented(node.line) {
                    0.0_f64
                } else {
                    hang_left_letter(letters.get(start))
                };
                width -= left + hang_right(letters, start, cut.end, cut.ending, hyphen_width);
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::hyphen::Hyphenator;
    use crate::spec::{Run, TextStyle};
    use crate::text::pieces;

    fn style() -> TextStyle {
        TextStyle {
            size: 11.0,
            language: LANGUAGE_PORTUGUESE,
            ..TextStyle::default()
        }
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
        hyphenate(&typesetter, &mut paragraph, Hyphens::Automatic);
        let after: String = paragraph
            .iter()
            .filter(|piece| piece.opportunity == Opportunity::After)
            .filter_map(|piece| match piece.symbol {
                Symbol::Character(character) => Some(character),
                Symbol::Cluster(..)
                | Symbol::Counter(_)
                | Symbol::Hyphen(_)
                | Symbol::Leader(..)
                | Symbol::Reference(..) => None,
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
