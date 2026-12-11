use core::fmt::{Result as FmtResult, Write as _};

use signature_kit_font::sfnt::Face;
use signature_kit_pdf_core::{
    deflate::zlib_compress,
    failure::{Failure, Outcome},
    glyph_path::{Step, truetype},
    num::{fixed, sort_total},
    write::Composition,
};

use crate::dither::{Grid, count, float};

const CURVE_PARTS: u8 = 8;
const MAX_EDGES: usize = 200_000;
const SCANS: usize = 4;

type Edge = [f64; 4];

pub(crate) fn coverage(face: &Face<'_>, text: &str, align: u8, grid: Grid) -> Outcome<Vec<f64>> {
    let mut edges: Vec<Edge> = Vec::new();
    let mut pen = 0.0_f64;
    let mut previous: Option<u16> = None;
    let unit = 1.0_f64 / f64::from(face.units());
    for character in text.chars() {
        let Some(glyph) = face.glyph(character) else {
            continue;
        };
        if let Some(left) = previous {
            pen += face.kern(left, glyph) / 1_000.0_f64;
        }
        if let Some(steps) = truetype(face.bytes(), glyph) {
            trace(&steps, pen, unit, &mut edges);
        }
        pen += face.width(glyph).unwrap_or_default() / 1_000.0_f64;
        previous = Some(glyph);
        if edges.len() > MAX_EDGES {
            return Err(Failure::limit("Text art has too many outline segments"));
        }
    }
    let mut cells = vec![0.0_f64; grid.columns.saturating_mul(grid.rows)];
    let Some(bounds) = extent(&edges) else {
        return Ok(cells);
    };
    let [left, bottom, right, top] = bounds;
    let wide = (right - left).max(0.000_1_f64);
    let tall = (top - bottom).max(0.000_1_f64);
    let scale = (grid.width / wide).min(grid.height / tall);
    let free = grid.width - wide * scale;
    let shift = match align {
        1 => free * 0.5_f64,
        2 => free,
        _ => 0.0_f64,
    };
    let drop = (grid.height - tall * scale) * 0.5_f64;
    let place = |x: f64, y: f64| {
        [
            ((x - left) * scale + shift) / grid.cell,
            ((top - y) * scale + drop) / grid.rise,
        ]
    };
    let lines = grid.rows.saturating_mul(SCANS);
    let mut crossings: Vec<Vec<(f64, i32)>> = vec![Vec::new(); lines];
    for [ax, ay, bx, by] in edges {
        let ([from_x, from_y], [to_x, to_y]) = (place(ax, ay), place(bx, by));
        if (from_y - to_y).abs() < 1.0e-9_f64 {
            continue;
        }
        let turn = if to_y > from_y { 1_i32 } else { -1_i32 };
        let (upper, lower) = (from_y.min(to_y), from_y.max(to_y));
        let first = count((upper * float(SCANS) - 0.5_f64).ceil().max(0.0_f64));
        let last = count((lower * float(SCANS) - 0.5_f64).ceil().max(0.0_f64)).min(lines);
        for (line, slot) in crossings.iter_mut().enumerate().take(last).skip(first) {
            let level = (float(line) + 0.5_f64) / float(SCANS);
            let along = (level - from_y) / (to_y - from_y);
            slot.push((from_x + (to_x - from_x) * along, turn));
        }
    }
    let share = 1.0_f64 / float(SCANS);
    for (line, slot) in crossings.iter_mut().enumerate() {
        sort_total(slot, &|one, other| one.0.total_cmp(&other.0));
        let row = line.checked_div(SCANS).unwrap_or_default();
        let mut winding = 0_i32;
        let mut entered = 0.0_f64;
        for &(at, turn) in slot.iter() {
            let before = winding;
            winding = winding.saturating_add(turn);
            if before == 0_i32 && winding != 0_i32 {
                entered = at;
            } else if before != 0_i32 && winding == 0_i32 {
                fill(&mut cells, grid, row, [entered, at], share);
            }
        }
    }
    Ok(cells)
}

fn extent(edges: &[Edge]) -> Option<[f64; 4]> {
    let &[x, y, ..] = edges.first()?;
    Some(edges.iter().fold([x, y, x, y], |bounds, edge| {
        let [left, bottom, right, top] = bounds;
        let [ax, ay, bx, by] = *edge;
        [
            left.min(ax).min(bx),
            bottom.min(ay).min(by),
            right.max(ax).max(bx),
            top.max(ay).max(by),
        ]
    }))
}

fn fill(cells: &mut [f64], grid: Grid, row: usize, span: [f64; 2], share: f64) {
    let [from, to] = span;
    let start = from.max(0.0_f64);
    let end = to.min(float(grid.columns));
    if end <= start {
        return;
    }
    let first = count(start.floor());
    let last = count(end.ceil()).min(grid.columns);
    for column in first..last {
        let edge = float(column);
        let overlap = (end.min(edge + 1.0_f64) - start.max(edge)).max(0.0_f64);
        let index = row.saturating_mul(grid.columns).saturating_add(column);
        if let Some(cell) = cells.get_mut(index) {
            *cell = (*cell + overlap * share).min(1.0_f64);
        }
    }
}

pub(crate) fn form(
    pdf: &mut Composition,
    face: &Face<'_>,
    glyph: u16,
    size: f64,
    width: f64,
) -> Option<u32> {
    let steps = truetype(face.bytes(), glyph)?;
    if steps.is_empty() {
        return None;
    }
    let mut body = String::new();
    let mut bounds: Option<[f64; 4]> = None;
    let mut note = |x: f64, y: f64| {
        let [left, bottom, right, top] = bounds.unwrap_or([x, y, x, y]);
        bounds = Some([left.min(x), bottom.min(y), right.max(x), top.max(y)]);
    };
    for step in &steps {
        let _step: FmtResult = match *step {
            Step::Move([x, y]) => {
                note(x, y);
                writeln!(body, "{} {} m", fixed(x, 0), fixed(y, 0))
            }
            Step::Line([x, y]) => {
                note(x, y);
                writeln!(body, "{} {} l", fixed(x, 0), fixed(y, 0))
            }
            Step::Curve([ax, ay, bx, by, x, y]) => {
                note(ax, ay);
                note(bx, by);
                note(x, y);
                writeln!(
                    body,
                    "{} {} {} {} {} {} c",
                    fixed(ax, 0),
                    fixed(ay, 0),
                    fixed(bx, 0),
                    fixed(by, 0),
                    fixed(x, 0),
                    fixed(y, 0),
                )
            }
            Step::Close => writeln!(body, "h"),
            _ => Ok(()),
        };
    }
    body.push_str("f\n");
    let [left, bottom, right, top] = bounds?;
    let scale = size / f64::from(face.units());
    let advance = face.width(glyph).unwrap_or_default() * size / 1_000.0_f64;
    let shift = (width - advance) * 0.5_f64;
    Some(pdf.stream(
        &format!(
            "/Type /XObject /Subtype /Form /BBox [{} {} {} {}] /Matrix [{} 0 0 {} {} 0] /Filter /FlateDecode",
            fixed(left - 1.0_f64, 0),
            fixed(bottom - 1.0_f64, 0),
            fixed(right + 1.0_f64, 0),
            fixed(top + 1.0_f64, 0),
            fixed(scale, 6),
            fixed(scale, 6),
            fixed(shift, 4),
        ),
        &zlib_compress(body.as_bytes()),
    ))
}

fn trace(steps: &[Step], pen: f64, unit: f64, edges: &mut Vec<Edge>) {
    let mut start = [0.0_f64; 2];
    let mut last = [0.0_f64; 2];
    let mut open = false;
    let point = |x: f64, y: f64| [x * unit + pen, y * unit];
    for step in steps {
        match *step {
            Step::Move([x, y]) => {
                if open {
                    edges.push([last[0], last[1], start[0], start[1]]);
                }
                start = point(x, y);
                last = start;
                open = true;
            }
            Step::Line([x, y]) => {
                let next = point(x, y);
                edges.push([last[0], last[1], next[0], next[1]]);
                last = next;
            }
            Step::Curve([ax, ay, bx, by, x, y]) => {
                let (first, second, end) = (point(ax, ay), point(bx, by), point(x, y));
                let from = last;
                for part in 1..=CURVE_PARTS {
                    let along = f64::from(part) / f64::from(CURVE_PARTS);
                    let rest = 1.0_f64 - along;
                    let blend = |index: usize| {
                        let pick = |pair: [f64; 2]| pair.get(index).copied().unwrap_or_default();
                        rest * rest * rest * pick(from)
                            + 3.0_f64 * rest * rest * along * pick(first)
                            + 3.0_f64 * rest * along * along * pick(second)
                            + along * along * along * pick(end)
                    };
                    let next = [blend(0), blend(1)];
                    edges.push([last[0], last[1], next[0], next[1]]);
                    last = next;
                }
            }
            Step::Close if open => {
                edges.push([last[0], last[1], start[0], start[1]]);
                last = start;
                open = false;
            }
            Step::Close | _ => {}
        }
    }
    if open {
        edges.push([last[0], last[1], start[0], start[1]]);
    }
}
