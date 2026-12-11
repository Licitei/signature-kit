use core::f64::consts::PI;
use core::fmt::{Result as FmtResult, Write as _};
use core::iter::repeat_with;
use std::collections::HashMap;

use signature_kit_pdf_core::{
    deflate::zlib_compress,
    failure::{Failure, Outcome},
    num::fixed,
    write::Composition,
};

use crate::dither::{Grid, Scene, Source, count, float, source, tone, tones};
use crate::guard::{Survey, pale};
use crate::layout::Area;
use crate::noise::blue;
use crate::outline::form;
use crate::spec::Reader;

const KAPPA: f64 = 0.552_284_75;
const MAX_CELLS: usize = 60_000;
const SHAPE_LEVELS: u8 = 8;
const BRAILLE_BASE: u32 = 0x2800;
const BRAILLE_BITS: [[u8; 2]; 4] = [[0x01, 0x08], [0x02, 0x10], [0x04, 0x20], [0x40, 0x80]];
const SAMPLE_RADIUS: f64 = 0.24;

pub const STAGGERED_CENTERS: [[f64; 2]; 6] = [
    [0.25, 0.16],
    [0.75, 0.24],
    [0.25, 0.48],
    [0.75, 0.56],
    [0.25, 0.80],
    [0.75, 0.88],
];

const EXTERNAL_CENTERS: [[f64; 2]; 10] = [
    [0.25, -0.18],
    [0.75, -0.10],
    [-0.18, 0.16],
    [1.18, 0.24],
    [-0.18, 0.48],
    [1.18, 0.56],
    [-0.18, 0.80],
    [1.18, 0.88],
    [0.25, 1.14],
    [0.75, 1.22],
];

const AFFECTING_EXTERNALS: [[usize; 3]; 6] = [
    [0, 1, 2],
    [0, 1, 3],
    [2, 4, 6],
    [3, 5, 7],
    [4, 6, 8],
    [5, 7, 9],
];

const BITMAP_GLYPHS: [(char, [u8; 7]); 30] = [
    (' ', [0, 0, 0, 0, 0, 0, 0]),
    ('.', [0, 0, 0, 0, 0, 0b00110, 0b00110]),
    (',', [0, 0, 0, 0, 0, 0b00110, 0b00100]),
    (':', [0, 0b00110, 0b00110, 0, 0b00110, 0b00110, 0]),
    ('-', [0, 0, 0, 0b11111, 0, 0, 0]),
    ('_', [0, 0, 0, 0, 0, 0, 0b11111]),
    ('=', [0, 0, 0b11111, 0, 0b11111, 0, 0]),
    ('+', [0, 0b00100, 0b00100, 0b11111, 0b00100, 0b00100, 0]),
    ('*', [0, 0b10101, 0b01110, 0b11111, 0b01110, 0b10101, 0]),
    (
        '#',
        [0b01010, 0b11111, 0b01010, 0b01010, 0b11111, 0b01010, 0],
    ),
    (
        '@',
        [
            0b01110, 0b10001, 0b10111, 0b10101, 0b10111, 0b10000, 0b01110,
        ],
    ),
    (
        '/',
        [
            0b00001, 0b00010, 0b00100, 0b00100, 0b01000, 0b10000, 0b10000,
        ],
    ),
    (
        '\\',
        [
            0b10000, 0b01000, 0b00100, 0b00100, 0b00010, 0b00001, 0b00001,
        ],
    ),
    (
        '|',
        [
            0b00100, 0b00100, 0b00100, 0b00100, 0b00100, 0b00100, 0b00100,
        ],
    ),
    ('^', [0b00100, 0b01010, 0b10001, 0, 0, 0, 0]),
    ('"', [0b01010, 0b01010, 0, 0, 0, 0, 0]),
    ('\'', [0b00100, 0b00100, 0, 0, 0, 0, 0]),
    ('~', [0, 0b01101, 0b10010, 0, 0, 0, 0]),
    ('<', [0, 0b00010, 0b00100, 0b01000, 0b00100, 0b00010, 0]),
    ('>', [0, 0b01000, 0b00100, 0b00010, 0b00100, 0b01000, 0]),
    (
        '(',
        [
            0b00010, 0b00100, 0b01000, 0b01000, 0b01000, 0b00100, 0b00010,
        ],
    ),
    (
        ')',
        [
            0b01000, 0b00100, 0b00010, 0b00010, 0b00010, 0b00100, 0b01000,
        ],
    ),
    (
        '[',
        [
            0b11100, 0b10000, 0b10000, 0b10000, 0b10000, 0b10000, 0b11100,
        ],
    ),
    (
        ']',
        [
            0b00111, 0b00001, 0b00001, 0b00001, 0b00001, 0b00001, 0b00111,
        ],
    ),
    ('v', [0, 0, 0, 0b10001, 0b10001, 0b01010, 0b00100]),
    ('o', [0, 0, 0b01110, 0b10001, 0b10001, 0b01110, 0]),
    (
        'O',
        [
            0b01110, 0b10001, 0b10001, 0b10001, 0b10001, 0b10001, 0b01110,
        ],
    ),
    (
        'M',
        [
            0b10001, 0b11011, 0b10101, 0b10101, 0b10001, 0b10001, 0b10001,
        ],
    ),
    (
        'W',
        [
            0b10001, 0b10001, 0b10001, 0b10101, 0b10101, 0b11011, 0b10001,
        ],
    ),
    (
        '%',
        [0b11001, 0b11010, 0b00100, 0b00100, 0b01011, 0b10011, 0],
    ),
];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[expect(
    clippy::exhaustive_enums,
    reason = "Braille dot polarity has exactly two modes"
)]
pub enum BraillePolarity {
    DarkInk,
    LightInk,
}

#[derive(Clone, Copy, Debug, PartialEq)]
#[expect(
    clippy::exhaustive_structs,
    reason = "6D ASCII glyph shape vector is a fixed data record"
)]
pub struct AsciiGlyphShape {
    pub ch: char,
    pub vector: [f64; 6],
}

#[derive(Clone, Copy, Debug, PartialEq)]
#[expect(
    clippy::exhaustive_structs,
    reason = "Alex Harri 6D ASCII rendering configuration has fixed fields"
)]
pub struct ShapeAsciiConfig {
    pub contrast_power: f64,
    pub directional_power: f64,
}

impl Default for ShapeAsciiConfig {
    #[inline]
    fn default() -> Self {
        Self {
            contrast_power: 2.0_f64,
            directional_power: 2.0_f64,
        }
    }
}

#[derive(Clone, Debug)]
pub struct ShapeAsciiMatcher {
    glyphs: Vec<AsciiGlyphShape>,
}

#[derive(Debug)]
pub(crate) enum Marks {
    Characters(u32, Vec<char>),
    Dots,
    Sequence(u32, Vec<char>),
    Squares,
}

#[derive(Debug)]
pub(crate) struct Mosaic {
    pub(crate) blend: u8,
    cutoff: f64,
    marks: Marks,
    mixed: bool,
    palette: Vec<u32>,
    pitch: [f64; 2],
    size: f64,
    source: Source,
    tone: [f64; 3],
}

#[derive(Debug)]
pub(crate) struct Sheet<'run> {
    pub(crate) forms: &'run mut HashMap<String, (u32, [f64; 2])>,
    pub(crate) names: &'run mut String,
    pub(crate) pdf: &'run mut Composition,
}

impl Mosaic {
    fn glyph(
        &self,
        sheet: &mut Sheet<'_>,
        scene: Scene<'_, '_>,
        font: u32,
        character: char,
    ) -> Option<u32> {
        if character == ' ' {
            return None;
        }
        let [wide, _] = self.pitch;
        let key = format!(
            "g|{font}|{}|{}|{}",
            u32::from(character),
            fixed(wide, 3),
            fixed(self.size, 3),
        );
        if let Some(&(known, _)) = sheet.forms.get(&key) {
            return (known != 0).then_some(known);
        }
        let face = scene.faces.get(usize::try_from(font).ok()?)?;
        let drawn = face
            .glyph(character)
            .and_then(|glyph| form(sheet.pdf, face, glyph, self.size, wide));
        let Some(reference) = drawn else {
            let _known: Option<(u32, [f64; 2])> = sheet.forms.insert(key, (0, [0.0_f64; 2]));
            return None;
        };
        Some(self.keep(sheet, key, reference))
    }

    fn keep(&self, sheet: &mut Sheet<'_>, key: String, reference: u32) -> u32 {
        let _name: FmtResult = write!(sheet.names, "/D{reference} {reference} 0 R ");
        let _known: Option<(u32, [f64; 2])> = sheet.forms.insert(key, (reference, self.pitch));
        reference
    }

    fn mark(
        &self,
        sheet: &mut Sheet<'_>,
        scene: Scene<'_, '_>,
        cell: usize,
        value: f64,
    ) -> Option<(u32, f64)> {
        let jitter = |levels: f64| {
            let scaled = value * levels;
            let base = scaled.floor();
            let column = cell & 63;
            let row = cell.wrapping_shr(6);
            if self.mixed && scaled - base > blue(column, row) {
                base + 1.0_f64
            } else if self.mixed {
                base
            } else {
                scaled.round()
            }
        };
        let [wide, tall] = self.pitch;
        let stamp = wide * self.size * 0.25_f64;
        match &self.marks {
            Marks::Characters(font, ramp) => {
                let top = float(ramp.len().saturating_sub(1));
                let character = *ramp.get(count(jitter(top).max(0.0_f64).min(top)))?;
                self.glyph(sheet, scene, *font, character)
                    .map(|reference| (reference, stamp))
            }
            Marks::Sequence(font, text) => {
                if value >= self.cutoff {
                    return None;
                }
                let character = *text.get(cell.checked_rem(text.len())?)?;
                self.glyph(sheet, scene, *font, character)
                    .map(|reference| (reference, stamp))
            }
            Marks::Dots | Marks::Squares => {
                let top = f64::from(SHAPE_LEVELS);
                let level = count((top - jitter(top)).max(0.0_f64).min(top));
                if level == 0 {
                    return None;
                }
                let f3 = |amount: f64| fixed(amount, 3);
                let f4 = |amount: f64| fixed(amount, 4);
                let round = matches!(self.marks, Marks::Dots);
                let key = format!(
                    "s|{round}|{level}|{}|{}|{}",
                    f3(wide),
                    f3(tall),
                    f3(self.size),
                );
                let reach = (float(level) / top).sqrt() * self.size * 0.5_f64;
                let spot = reach * reach * if round { PI } else { 4.0_f64 };
                if let Some(&(known, _)) = sheet.forms.get(&key) {
                    return Some((known, spot));
                }
                let mut body = String::new();
                let _path: FmtResult = if round {
                    let bend = reach * KAPPA;
                    let rad = f3(reach);
                    let curve = f3(bend);
                    writeln!(
                        body,
                        "{rad} 0 m {rad} {curve} {curve} {rad} 0 {rad} c -{curve} {rad} -{rad} {curve} -{rad} 0 c -{rad} -{curve} -{curve} -{rad} 0 -{rad} c {curve} -{rad} {rad} -{curve} {rad} 0 c f"
                    )
                } else {
                    let rad = f3(reach);
                    let span = f3(reach * 2.0_f64);
                    writeln!(body, "-{rad} -{rad} {span} {span} re f")
                };
                let pad = f3(reach + 1.0_f64);
                let reference = sheet.pdf.stream(
                    &format!(
                        "/Type /XObject /Subtype /Form /BBox [-{pad} -{pad} {pad} {pad}] /Matrix [1 0 0 1 {} {}] /Filter /FlateDecode",
                        f4(wide * 0.5_f64),
                        f4(self.size * 0.35_f64),
                    ),
                    &zlib_compress(body.as_bytes()),
                );
                Some((self.keep(sheet, key, reference), spot))
            }
        }
    }

    pub(crate) fn place(
        &self,
        out: &mut String,
        sheet: &mut Sheet<'_>,
        scene: Scene<'_, '_>,
        height: f64,
        area: Area,
        mut survey: Option<&mut Survey>,
    ) -> Outcome<()> {
        let [wide, tall] = self.pitch;
        let columns = count((area.width / wide + 0.001_f64).floor()).max(1);
        let rows = count((area.height / tall + 0.001_f64).floor()).max(1);
        if columns.saturating_mul(rows) > MAX_CELLS {
            return Err(Failure::limit("Glyph art has too many cells"));
        }
        let grid = Grid {
            cell: wide,
            columns,
            height: float(rows) * tall,
            rise: tall,
            rows,
            width: float(columns) * wide,
        };
        let values = tones(&self.source, self.tone, grid, scene)?;
        let shades = float(self.palette.len());
        let mut inked: Option<u32> = None;
        for row in 0..rows {
            let base = height - area.y - float(row) * tall - tall * 0.5_f64 - self.size * 0.35_f64;
            let mut cursor: Option<usize> = None;
            for column in 0..columns {
                let cell = row.saturating_mul(columns).saturating_add(column);
                let value = values.get(cell).copied().unwrap_or(1.0_f64);
                let Some((reference, spot)) = self.mark(sheet, scene, cell, value) else {
                    continue;
                };
                let shade =
                    count((value * shades).floor()).min(self.palette.len().saturating_sub(1));
                let color = self.palette.get(shade).copied().unwrap_or_default();
                if let Some(tally) = survey.as_mut()
                    && !pale(color)
                {
                    let left = area.x + float(column) * wide;
                    let top = area.y + float(row) * tall;
                    tally.note([left, top, left + wide, top + tall], spot);
                }
                if inked != Some(color) {
                    let [_, red, green, blue] =
                        color.to_be_bytes().map(|part| f64::from(part) / 255.0_f64);
                    let _fill: FmtResult = writeln!(
                        out,
                        "{} {} {} rg",
                        fixed(red, 3),
                        fixed(green, 3),
                        fixed(blue, 3),
                    );
                    inked = Some(color);
                }
                let _move: FmtResult = match cursor {
                    None => writeln!(
                        out,
                        "q 1 0 0 1 {} {} cm",
                        fixed(area.x + float(column) * wide, 3),
                        fixed(base, 3),
                    ),
                    Some(previous) => writeln!(
                        out,
                        "1 0 0 1 {} 0 cm",
                        fixed(float(column.saturating_sub(previous)) * wide, 3,),
                    ),
                };
                cursor = Some(column);
                let _show: FmtResult = writeln!(out, "/D{reference} Do");
            }
            if cursor.is_some() {
                out.push_str("Q\n");
                inked = None;
            }
        }
        Ok(())
    }
}

impl ShapeAsciiMatcher {
    #[must_use]
    #[expect(
        clippy::missing_inline_in_public_items,
        reason = "release LTO chooses inlining across crate boundaries"
    )]
    pub fn builtin() -> Self {
        let raw: Vec<(char, [f64; 6])> = BITMAP_GLYPHS
            .iter()
            .map(|&(ch, rows)| (ch, bitmap_shape_vector(rows)))
            .collect();
        let mut max_per_dim = [0.0_f64; 6];
        for (_, vector) in &raw {
            for (slot, &val) in max_per_dim.iter_mut().zip(vector.iter()) {
                *slot = slot.max(val);
            }
        }
        let glyphs = raw
            .into_iter()
            .map(|(ch, mut vector)| {
                for (slot, &max_dim) in vector.iter_mut().zip(max_per_dim.iter()) {
                    if max_dim > 1e-6_f64 {
                        *slot = (*slot / max_dim).clamp(0.0_f64, 1.0_f64);
                    }
                }
                AsciiGlyphShape { ch, vector }
            })
            .collect();
        Self { glyphs }
    }

    #[must_use]
    #[inline]
    pub fn glyphs(&self) -> &[AsciiGlyphShape] {
        &self.glyphs
    }

    #[must_use]
    #[expect(
        clippy::missing_inline_in_public_items,
        reason = "release LTO chooses inlining across crate boundaries"
    )]
    pub fn match_vector(&self, target: [f64; 6]) -> char {
        let mut best_char = ' ';
        let mut best_dist = f64::MAX;
        for glyph in &self.glyphs {
            let mut dist = 0.0_f64;
            for (&left, &right) in target.iter().zip(glyph.vector.iter()) {
                let diff = left - right;
                dist += diff * diff;
            }
            if dist < best_dist {
                best_dist = dist;
                best_char = glyph.ch;
            }
        }
        best_char
    }

    #[must_use]
    #[expect(
        clippy::missing_inline_in_public_items,
        reason = "release LTO chooses inlining across crate boundaries"
    )]
    pub fn render(
        &self,
        luma: &[f64],
        width: usize,
        height: usize,
        cell_width: usize,
        cell_height: usize,
        config: &ShapeAsciiConfig,
    ) -> Vec<String> {
        if width == 0 || height == 0 || cell_width == 0 || cell_height == 0 {
            return Vec::new();
        }
        let cols = width.div_ceil(cell_width);
        let rows = height.div_ceil(cell_height);
        let cw = float(cell_width);
        let ch_f = float(cell_height);
        let rx = cw * SAMPLE_RADIUS;
        let ry = ch_f * SAMPLE_RADIUS;
        let mut lines = Vec::with_capacity(rows);

        for cell_row in 0..rows {
            let origin_y = float(cell_row.saturating_mul(cell_height));
            let mut line = String::with_capacity(cols);
            for cell_col in 0..cols {
                let origin_x = float(cell_col.saturating_mul(cell_width));
                let mut internal = [0.0_f64; 6];
                for (slot, &[fx, fy]) in internal.iter_mut().zip(STAGGERED_CENTERS.iter()) {
                    *slot = sample_circle_ink(
                        luma,
                        width,
                        height,
                        origin_x + fx * cw,
                        origin_y + fy * ch_f,
                        rx,
                        ry,
                    );
                }
                let mut external = [0.0_f64; 10];
                for (slot, &[fx, fy]) in external.iter_mut().zip(EXTERNAL_CENTERS.iter()) {
                    *slot = sample_circle_ink(
                        luma,
                        width,
                        height,
                        origin_x + fx * cw,
                        origin_y + fy * ch_f,
                        rx,
                        ry,
                    );
                }
                let crunched =
                    apply_directional_crunch(internal, external, config.directional_power);
                let enhanced = apply_contrast(crunched, config.contrast_power);
                line.push(self.match_vector(enhanced));
            }
            lines.push(line);
        }
        lines
    }
}

pub(crate) fn parse(reader: &mut Reader<'_>) -> Option<Mosaic> {
    let source = source(reader)?;
    let tone = tone(reader)?;
    let letters = |wire: &mut Reader<'_>| {
        let font = wire.word()?;
        let text: Vec<char> = wire.string()?.chars().collect();
        (!text.is_empty() && text.len() <= 512).then_some((font, text))
    };
    let marks = match reader.byte()? {
        0 => {
            let (font, ramp) = letters(reader)?;
            Marks::Characters(font, ramp)
        }
        1 => {
            let (font, text) = letters(reader)?;
            Marks::Sequence(font, text)
        }
        2 => Marks::Dots,
        3 => Marks::Squares,
        _ => return None,
    };
    let size = reader.number()?;
    let pitch = [reader.number()?, reader.number()?];
    let cutoff = reader.number()?;
    let mixed = reader.byte()? != 0;
    let blend = reader.byte()?;
    let colors = reader.count(16)?;
    let palette = repeat_with(|| reader.word().map(|color| color & 0x00ff_ffff))
        .take(colors)
        .collect::<Option<Vec<_>>>()?;
    let valid = blend <= 5
        && (1.0_f64..=400.0_f64).contains(&size)
        && pitch
            .iter()
            .all(|step| (1.0_f64..=400.0_f64).contains(step))
        && (0.0_f64..=1.0_f64).contains(&cutoff)
        && !palette.is_empty();
    valid.then_some(Mosaic {
        blend,
        cutoff,
        marks,
        mixed,
        palette,
        pitch,
        size,
        source,
        tone,
    })
}

#[must_use]
#[inline]
pub fn braille_char(dots: [[bool; 2]; 4]) -> char {
    let mut mask = 0_u8;
    for (row_dots, row_bits) in dots.iter().zip(BRAILLE_BITS.iter()) {
        for (&set, &bit) in row_dots.iter().zip(row_bits.iter()) {
            if set {
                mask |= bit;
            }
        }
    }
    char::from_u32(BRAILLE_BASE | u32::from(mask)).unwrap_or('\u{2800}')
}

#[must_use]
#[expect(
    clippy::missing_inline_in_public_items,
    reason = "release LTO chooses inlining across crate boundaries"
)]
pub fn render_braille(
    luma: &[f64],
    width: usize,
    height: usize,
    threshold: f64,
    polarity: BraillePolarity,
) -> Vec<String> {
    if width == 0 || height == 0 {
        return Vec::new();
    }
    let cols = width.div_ceil(2);
    let rows = height.div_ceil(4);
    let mut lines = Vec::with_capacity(rows);
    for cell_row in 0..rows {
        let mut line = String::with_capacity(cols.saturating_mul(3));
        for cell_col in 0..cols {
            let mut dots = [[false; 2]; 4];
            for (dy, dot_row) in dots.iter_mut().enumerate() {
                let py = cell_row.saturating_mul(4).saturating_add(dy);
                if py >= height {
                    continue;
                }
                for (dx, slot) in dot_row.iter_mut().enumerate() {
                    let px = cell_col.saturating_mul(2).saturating_add(dx);
                    if px >= width {
                        continue;
                    }
                    let value = luma
                        .get(py.saturating_mul(width).saturating_add(px))
                        .copied()
                        .unwrap_or(1.0_f64);
                    *slot = match polarity {
                        BraillePolarity::DarkInk => value < threshold,
                        BraillePolarity::LightInk => value >= threshold,
                    };
                }
            }
            line.push(braille_char(dots));
        }
        lines.push(line);
    }
    lines
}

fn bitmap_shape_vector(rows: [u8; 7]) -> [f64; 6] {
    let radius_sq = SAMPLE_RADIUS * SAMPLE_RADIUS;
    let mut vector = [0.0_f64; 6];
    for (slot, &[cx, cy]) in vector.iter_mut().zip(STAGGERED_CENTERS.iter()) {
        let mut hits = 0_u32;
        let mut samples = 0_u32;
        for py in 0_usize..7 {
            let ny = (float(py) + 0.5_f64) / 7.0_f64;
            let row_bits = rows.get(py).copied().unwrap_or(0);
            for px in 0_usize..5 {
                let nx = (float(px) + 0.5_f64) / 5.0_f64;
                let dx = nx - cx;
                let dy = ny - cy;
                if dx * dx + dy * dy <= radius_sq {
                    samples = samples.saturating_add(1);
                    let shift = 4_usize.saturating_sub(px);
                    if (row_bits >> shift) & 1 == 1 {
                        hits = hits.saturating_add(1);
                    }
                }
            }
        }
        *slot = if samples > 0 {
            f64::from(hits) / f64::from(samples)
        } else {
            0.0_f64
        };
    }
    vector
}

#[must_use]
#[expect(
    clippy::missing_inline_in_public_items,
    reason = "release LTO chooses inlining across crate boundaries"
)]
pub fn apply_directional_crunch(internal: [f64; 6], external: [f64; 10], power: f64) -> [f64; 6] {
    let exponent = power.max(1.0_f64);
    let mut out = internal;
    for (index, slot) in out.iter_mut().enumerate() {
        let mut max_ext = *slot;
        if let Some(neighbors) = AFFECTING_EXTERNALS.get(index) {
            for &ext_index in neighbors {
                if let Some(&ext_val) = external.get(ext_index) {
                    max_ext = max_ext.max(ext_val);
                }
            }
        }
        if max_ext > *slot && max_ext > 1e-6_f64 {
            let ratio = (*slot / max_ext).clamp(0.0_f64, 1.0_f64);
            *slot = ratio.powf(exponent) * max_ext;
        }
    }
    out
}

fn apply_contrast(vector: [f64; 6], power: f64) -> [f64; 6] {
    let exponent = power.max(1.0_f64);
    let max_val = vector.iter().copied().fold(0.0_f64, f64::max);
    if max_val <= 1e-6_f64 {
        return [0.0_f64; 6];
    }
    let mut out = [0.0_f64; 6];
    for (slot, &val) in out.iter_mut().zip(vector.iter()) {
        let ratio = (val / max_val).clamp(0.0_f64, 1.0_f64);
        *slot = ratio.powf(exponent) * max_val;
    }
    out
}

fn sample_circle_ink(
    luma: &[f64],
    width: usize,
    height: usize,
    center_x: f64,
    center_y: f64,
    radius_x: f64,
    radius_y: f64,
) -> f64 {
    let min_x = count((center_x - radius_x).floor().max(0.0_f64));
    let max_x = count((center_x + radius_x).ceil().max(0.0_f64)).min(width.saturating_sub(1));
    let min_y = count((center_y - radius_y).floor().max(0.0_f64));
    let max_y = count((center_y + radius_y).ceil().max(0.0_f64)).min(height.saturating_sub(1));
    let scale_x = 1.0_f64 / radius_x.max(0.5_f64);
    let scale_y = 1.0_f64 / radius_y.max(0.5_f64);
    let mut sum = 0.0_f64;
    let mut samples = 0_u32;
    for py in min_y..=max_y {
        let dy = (float(py) + 0.5_f64 - center_y) * scale_y;
        for px in min_x..=max_x {
            let dx = (float(px) + 0.5_f64 - center_x) * scale_x;
            if dx * dx + dy * dy <= 1.0_f64 {
                let value = luma
                    .get(py.saturating_mul(width).saturating_add(px))
                    .copied()
                    .unwrap_or(1.0_f64);
                sum += (1.0_f64 - value).clamp(0.0_f64, 1.0_f64);
                samples = samples.saturating_add(1);
            }
        }
    }
    if samples > 0 {
        sum / f64::from(samples)
    } else {
        0.0_f64
    }
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;

    use signature_kit_pdf_core::write::Composition;

    use super::{Marks, Mosaic, Sheet};
    use crate::dither::{Scene, Source};
    use crate::guard::Survey;
    use crate::layout::Area;

    fn marks(mosaic: &Mosaic, window: Option<[f64; 4]>) -> (Survey, String) {
        let mut forms = HashMap::new();
        let mut names = String::new();
        let mut pdf = Composition::default();
        let mut sheet = Sheet {
            forms: &mut forms,
            names: &mut names,
            pdf: &mut pdf,
        };
        let mut survey = Survey::new(window);
        let mut out = String::new();
        mosaic
            .place(
                &mut out,
                &mut sheet,
                Scene {
                    faces: &[],
                    images: &[],
                },
                400.0_f64,
                Area {
                    height: 100.0_f64,
                    width: 200.0_f64,
                    x: 40.0_f64,
                    y: 60.0_f64,
                },
                Some(&mut survey),
            )
            .unwrap();
        (survey, out)
    }

    fn squares(color: u32) -> Mosaic {
        Mosaic {
            blend: 0,
            cutoff: 0.5_f64,
            marks: Marks::Squares,
            mixed: false,
            palette: vec![color],
            pitch: [10.0_f64, 10.0_f64],
            size: 8.0_f64,
            source: Source::Linear(0.0_f64),
            tone: [0.0_f64, 0.0_f64, 1.0_f64],
        }
    }

    #[test]
    fn surveys_sum_the_placed_marks_and_ignore_paper_marks() {
        let whole = [40.0_f64, 60.0_f64, 240.0_f64, 160.0_f64];
        let (all, out) = marks(&squares(0), Some(whole));
        let placed = f64::from(u32::try_from(out.matches(" Do").count()).unwrap());
        assert!(placed > 100.0_f64 && placed <= 200.0_f64, "{placed}");
        assert!(all.total > placed * 4.0_f64 && all.total <= placed * 64.0_f64);
        assert!((all.total - all.inside).abs() < 1e-6_f64);
        assert!(all.bounds[0] >= 40.0_f64 && all.bounds[2] <= 240.0_f64);
        assert!(all.bounds[1] >= 60.0_f64 && all.bounds[3] <= 160.0_f64);
        let (left, _) = marks(
            &squares(0),
            Some([40.0_f64, 60.0_f64, 140.0_f64, 160.0_f64]),
        );
        assert!(left.inside > all.total * 0.5_f64 && left.inside < all.total);
        let (turned, _) = marks(&squares(0), None);
        assert!((turned.total - all.total).abs() < 1e-6_f64);
        assert!(turned.inside.abs() < 1e-9_f64);
        let (paper, blank) = marks(&squares(0x00ff_ffff), Some(whole));
        assert!(paper.total.abs() < 1e-9_f64);
        assert_eq!(blank.matches(" Do").count(), out.matches(" Do").count());
    }

    #[test]
    fn braille_char_follows_traditional_dot_bit_order() {
        assert_eq!(super::braille_char([[false; 2]; 4]), '\u{2800}');
        assert_eq!(super::braille_char([[true; 2]; 4]), '\u{28FF}');
        let expected_bits: [((usize, usize), u32); 8] = [
            ((0, 0), 0x01),
            ((1, 0), 0x02),
            ((2, 0), 0x04),
            ((0, 1), 0x08),
            ((1, 1), 0x10),
            ((2, 1), 0x20),
            ((3, 0), 0x40),
            ((3, 1), 0x80),
        ];
        for ((row, col), bit) in expected_bits {
            let mut dots = [[false; 2]; 4];
            dots[row][col] = true;
            assert_eq!(
                u32::from(super::braille_char(dots)),
                0x2800 | bit,
                "dot ({row}, {col})"
            );
        }

        let mut img = vec![1.0_f64; 4 * 4];
        img[0] = 0.0_f64;
        img[3 * 4 + 1] = 0.0_f64;
        let lines = super::render_braille(&img, 4, 4, 0.5_f64, super::BraillePolarity::DarkInk);
        assert_eq!(lines.len(), 1);
        let chars: Vec<char> = lines[0].chars().collect();
        assert_eq!(chars, vec!['\u{2881}', '\u{2800}']);
    }

    #[test]
    fn shape_matched_6d_ascii_distinguishes_geometry_and_directional_crunch() {
        let matcher = super::ShapeAsciiMatcher::builtin();
        assert_eq!(matcher.match_vector([0.0_f64; 6]), ' ');
        let bottom_char =
            matcher.match_vector([0.0_f64, 0.0_f64, 0.0_f64, 0.0_f64, 1.0_f64, 1.0_f64]);
        assert!(matches!(bottom_char, '_' | '.' | ','), "{bottom_char}");
        let top_char = matcher.match_vector([1.0_f64, 1.0_f64, 0.0_f64, 0.0_f64, 0.0_f64, 0.0_f64]);
        assert!(matches!(top_char, '^' | '"' | '\'' | '~'), "{top_char}");
        let slash_char =
            matcher.match_vector([0.0_f64, 1.0_f64, 0.4_f64, 0.4_f64, 1.0_f64, 0.0_f64]);
        assert_eq!(slash_char, '/');
        let backslash_char =
            matcher.match_vector([1.0_f64, 0.0_f64, 0.4_f64, 0.4_f64, 0.0_f64, 1.0_f64]);
        assert_eq!(backslash_char, '\\');

        let crunched = super::apply_directional_crunch(
            [0.4_f64; 6],
            [
                1.0_f64, 1.0_f64, 1.0_f64, 0.0_f64, 0.0_f64, 0.0_f64, 0.0_f64, 0.0_f64, 0.0_f64,
                0.0_f64,
            ],
            2.0_f64,
        );
        assert!(crunched[0] < 0.2_f64);
        assert!((crunched[5] - 0.4_f64).abs() < 1e-9_f64);

        let mut img = vec![1.0_f64; 16 * 16];
        for row in 0..16_usize {
            for col in 0..8_usize {
                img[row * 16 + col] = 0.0_f64;
            }
        }
        let lines = matcher.render(&img, 16, 16, 8, 8, &super::ShapeAsciiConfig::default());
        assert_eq!(lines.len(), 2);
        for line in &lines {
            let chars: Vec<char> = line.chars().collect();
            assert_eq!(chars.len(), 2);
            assert_ne!(chars[0], ' ');
            assert_eq!(chars[1], ' ');
        }
    }
}
