#[cfg(feature = "graphics")]
use alloc::rc::Rc;
use signature_kit_pdf_core::failure::{Failure, Outcome};

#[cfg(feature = "graphics")]
use crate::chart;
#[cfg(feature = "graphics")]
use crate::codes::{self, Level, Matrix};
use crate::graphic::Graphic;
#[cfg(feature = "graphics")]
use crate::graphic::{Code, Symbology, canvas, path, tint};
#[cfg(feature = "graphics")]
use crate::layout::{Area, Paint};
use crate::layout::{Item, Layout};
#[cfg(feature = "graphics")]
use crate::svg;
#[cfg(feature = "art")]
use crate::typeset;
#[cfg(feature = "graphics")]
use crate::vector::{Drawing, Segment};

#[cfg(feature = "graphics")]
pub(crate) fn layout<'doc>(
    layout: &Layout<'_, '_>,
    graphic: &'doc Graphic<'doc>,
    width: f64,
    fixed: f64,
) -> Outcome<(f64, Vec<Item<'doc>>)> {
    {
        match graphic {
            Graphic::Svg(source) => {
                let drawing = svg::parse(source)
                    .map_err(|error| Failure::request(format!("Invalid SVG: {error}")))?;
                let Some([_, _, wide, tall]) = drawing.view else {
                    return Ok((0.0_f64, Vec::new()));
                };
                if wide <= 0.0_f64 || tall <= 0.0_f64 {
                    return Ok((0.0_f64, Vec::new()));
                }
                let height = if fixed > 0.0_f64 {
                    fixed
                } else {
                    width * tall / wide
                };
                Ok(drawing_block(width, height, drawing))
            }
            #[cfg(feature = "art")]
            Graphic::Math(run) => typeset::formula(&layout.typesetter(), run, width, fixed),
            #[cfg(feature = "art")]
            Graphic::Diagram(run) => typeset::diagram(&layout.typesetter(), run, width, fixed),
            Graphic::Code(code) => code_block(code, width, fixed),
            Graphic::Chart(spec) => chart::layout(layout.typesetter(), spec, width, fixed),
        }
    }
}

#[cfg(feature = "graphics")]
pub(crate) fn drawing_block<'doc>(
    width: f64,
    height: f64,
    drawing: Drawing,
) -> (f64, Vec<Item<'doc>>) {
    (
        height,
        vec![Item {
            area: Area {
                height,
                width,
                x: 0.0_f64,
                y: 0.0_f64,
            },
            opacity: 1.0_f64,
            paint: Paint::Drawing(Rc::new(drawing)),
        }],
    )
}

#[cfg(feature = "graphics")]
fn rectangle(segments: &mut Vec<Segment>, x: f64, y: f64, width: f64, height: f64) {
    segments.extend([
        Segment::Move([x, y]),
        Segment::Line([x + width, y]),
        Segment::Line([x + width, y + height]),
        Segment::Line([x, y + height]),
        Segment::Close,
    ]);
}

#[cfg(feature = "graphics")]
fn count(value: usize) -> f64 {
    f64::from(u32::try_from(value).unwrap_or(u32::MAX))
}

#[cfg(feature = "graphics")]
fn matrix_drawing(matrix: &Matrix, side: f64, color: u32) -> Drawing {
    let module = side / (count(matrix.size) + 8.0_f64);
    let mut paper = Vec::new();
    rectangle(&mut paper, 0.0_f64, 0.0_f64, side, side);
    let mut segments = Vec::new();
    for (row, cells) in matrix.modules.chunks(matrix.size.max(1)).enumerate() {
        let mut column = 0_usize;
        while column < cells.len() {
            if cells.get(column) == Some(&true) {
                let start = column;
                while cells.get(column) == Some(&true) {
                    column = column.saturating_add(1);
                }
                rectangle(
                    &mut segments,
                    (count(start) + 4.0_f64) * module,
                    (count(row) + 4.0_f64) * module,
                    count(column.saturating_sub(start)) * module,
                    module,
                );
            } else {
                column = column.saturating_add(1);
            }
        }
    }
    canvas(
        side,
        side,
        vec![
            path(Some(tint(0xff_ffff, 1.0_f64)), None, Vec::new(), paper),
            path(Some(tint(color, 1.0_f64)), None, Vec::new(), segments),
        ],
    )
}

#[cfg(feature = "graphics")]
fn bars_drawing(widths: &[u8], width: f64, height: f64, color: u32) -> Drawing {
    let total: u32 = widths.iter().map(|&value| u32::from(value)).sum();
    let module = width / f64::from(total.max(1));
    let mut segments = Vec::new();
    let mut x = 0.0_f64;
    let mut ink = true;
    for &bar in widths {
        let span = f64::from(bar) * module;
        let painted = ink;
        ink = !ink;
        if painted {
            rectangle(&mut segments, x, 0.0_f64, span, height);
        }
        x += span;
    }
    canvas(
        width,
        height,
        vec![path(Some(tint(color, 1.0_f64)), None, Vec::new(), segments)],
    )
}

#[cfg(feature = "graphics")]
fn code_block<'doc>(code: &Code<'_>, width: f64, fixed: f64) -> Outcome<(f64, Vec<Item<'doc>>)> {
    let failure = |error: codes::CodeError| Failure::request(error.message());
    if code.symbology == Symbology::Qr {
        let level = match code.level {
            0 => Level::Low,
            1 => Level::Medium,
            2 => Level::Quartile,
            _ => Level::High,
        };
        let matrix = codes::qr(code.data.as_bytes(), level).map_err(failure)?;
        let side = if fixed > 0.0_f64 {
            width.min(fixed)
        } else {
            width
        };
        let mut block = drawing_block(width, side, matrix_drawing(&matrix, side, code.color));
        if let Some(item) = block.1.first_mut() {
            item.area.width = side;
        }
        return Ok(block);
    }
    let widths = match code.symbology {
        Symbology::Code128 => codes::code128(code.data),
        Symbology::Ean13 => codes::ean13(code.data),
        Symbology::Itf | Symbology::Qr => codes::itf(code.data),
    }
    .map_err(failure)?;
    let height = if fixed > 0.0_f64 {
        fixed
    } else {
        width * 0.28_f64
    };
    Ok(drawing_block(
        width,
        height,
        bars_drawing(&widths, width, height, code.color),
    ))
}

#[cfg(not(feature = "graphics"))]
pub(crate) fn layout<'doc>(
    _layout: &Layout<'_, '_>,
    _graphic: &'doc Graphic<'doc>,
    _width: f64,
    _fixed: f64,
) -> Outcome<(f64, Vec<Item<'doc>>)> {
    Err(Failure::request(
        "Charts, SVG and codes are not part of this engine build".to_owned(),
    ))
}
