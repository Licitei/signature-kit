use crate::spec::Hyphens;
use crate::text::{Case, Cut, FontMetrics, Letter, Measure, Piece, Typesetter};

#[derive(Debug)]
pub(crate) struct Hyphenator;

impl Hyphenator {
    pub(crate) const fn new() -> Self {
        Self
    }
}

pub(crate) const fn hang_left_letter(_letter: Option<&Letter>) -> f64 {
    0.0_f64
}

pub(crate) const fn hang_right_letter(_letter: Option<&Letter>) -> f64 {
    0.0_f64
}

pub(crate) const fn hyphenate(
    _typesetter: &Typesetter<'_, '_, '_>,
    _pieces: &mut [Piece],
    _hyphens: Hyphens,
) {
}

pub(crate) const fn ligature(_font: &FontMetrics<'_, '_>, _glyphs: &[u16]) -> Option<(u16, usize)> {
    None
}

pub(crate) const fn optimal(
    _letters: &[Letter],
    _hyphens: &[f64],
    _measure: &Measure,
) -> Option<Vec<Cut>> {
    None
}

pub(crate) const fn starts_ligature(_font: &FontMetrics<'_, '_>, _glyph: u16) -> bool {
    false
}

pub(crate) const fn substitute(
    _font: &FontMetrics<'_, '_>,
    glyph: u16,
    _features: u8,
    _case: Case,
) -> u16 {
    glyph
}
