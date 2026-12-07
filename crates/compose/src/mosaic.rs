use core::fmt::{Result as FmtResult, Write as _};
use core::iter::repeat_with;
use std::collections::HashMap;

use signature_kit_pdf_core::{
    deflate::zlib_compress,
    failure::{Failure, Outcome},
    write::Composition,
};

use crate::dither::{Grid, Scene, Source, count, float, source, tone, tones};
use crate::layout::Area;
use crate::noise::blue;
use crate::outline::form;
use crate::spec::Reader;

const KAPPA: f64 = 0.552_284_75;
const MAX_CELLS: usize = 60_000;
const SHAPE_LEVELS: u8 = 8;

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
            "g|{font}|{}|{wide:.3}|{:.3}",
            u32::from(character),
            self.size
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
    ) -> Option<u32> {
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
        match &self.marks {
            Marks::Characters(font, ramp) => {
                let top = float(ramp.len().saturating_sub(1));
                let character = *ramp.get(count(jitter(top).clamp(0.0_f64, top)))?;
                self.glyph(sheet, scene, *font, character)
            }
            Marks::Sequence(font, text) => {
                if value >= self.cutoff {
                    return None;
                }
                let character = *text.get(cell.checked_rem(text.len())?)?;
                self.glyph(sheet, scene, *font, character)
            }
            Marks::Dots | Marks::Squares => {
                let top = f64::from(SHAPE_LEVELS);
                let level = count((top - jitter(top)).clamp(0.0_f64, top));
                if level == 0 {
                    return None;
                }
                let round = matches!(self.marks, Marks::Dots);
                let key = format!("s|{round}|{level}|{wide:.3}|{tall:.3}|{:.3}", self.size);
                if let Some(&(known, _)) = sheet.forms.get(&key) {
                    return Some(known);
                }
                let reach = (float(level) / top).sqrt() * self.size * 0.5_f64;
                let mut body = String::new();
                let _path: FmtResult = if round {
                    let bend = reach * KAPPA;
                    writeln!(
                        body,
                        "{reach:.3} 0 m {reach:.3} {bend:.3} {bend:.3} {reach:.3} 0 {reach:.3} c -{bend:.3} {reach:.3} -{reach:.3} {bend:.3} -{reach:.3} 0 c -{reach:.3} -{bend:.3} -{bend:.3} -{reach:.3} 0 -{reach:.3} c {bend:.3} -{reach:.3} {reach:.3} -{bend:.3} {reach:.3} 0 c f"
                    )
                } else {
                    writeln!(
                        body,
                        "-{reach:.3} -{reach:.3} {:.3} {:.3} re f",
                        reach * 2.0_f64,
                        reach * 2.0_f64
                    )
                };
                let pad = reach + 1.0_f64;
                let reference = sheet.pdf.stream(
                    &format!(
                        "/Type /XObject /Subtype /Form /BBox [-{pad:.3} -{pad:.3} {pad:.3} {pad:.3}] /Matrix [1 0 0 1 {:.4} {:.4}] /Filter /FlateDecode",
                        wide * 0.5_f64,
                        self.size * 0.35_f64
                    ),
                    &zlib_compress(body.as_bytes()),
                );
                Some(self.keep(sheet, key, reference))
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
                let Some(reference) = self.mark(sheet, scene, cell, value) else {
                    continue;
                };
                let shade =
                    count((value * shades).floor()).min(self.palette.len().saturating_sub(1));
                let color = self.palette.get(shade).copied().unwrap_or_default();
                if inked != Some(color) {
                    let [_, red, green, blue] =
                        color.to_be_bytes().map(|part| f64::from(part) / 255.0_f64);
                    let _fill: FmtResult = writeln!(out, "{red:.3} {green:.3} {blue:.3} rg");
                    inked = Some(color);
                }
                let _move: FmtResult = match cursor {
                    None => writeln!(
                        out,
                        "q 1 0 0 1 {:.3} {base:.3} cm",
                        area.x + float(column) * wide
                    ),
                    Some(previous) => writeln!(
                        out,
                        "1 0 0 1 {:.3} 0 cm",
                        float(column.saturating_sub(previous)) * wide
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
