#[cfg(feature = "graphics")]
use alloc::rc::Rc;
use signature_kit_pdf_core::failure::{Failure, Outcome};

#[cfg(feature = "graphics")]
use crate::chart;
#[cfg(feature = "graphics")]
use crate::codes::{self, Level, Matrix};
use crate::graphic::Graphic;
#[cfg(feature = "graphics")]
use crate::graphic::{Code, Symbology};
#[cfg(feature = "graphics")]
use crate::layout::{Area, Paint};
use crate::layout::{Item, Layout};
#[cfg(feature = "graphics")]
use crate::svg;
#[cfg(feature = "graphics")]
use crate::vector::{Fill, Op, Segment, Vector};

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
                let vector = svg::parse(source).map_err(|error| {
                    Failure::request(format!("Invalid SVG: {}", error.message()))
                })?;
                let height = if fixed > 0.0_f64 {
                    fixed
                } else if vector.width > 0.0_f64 {
                    width * vector.height / vector.width
                } else {
                    0.0_f64
                };
                Ok(vector_block(width, height, vector))
            }
            Graphic::Code(code) => code_block(code, width, fixed),
            Graphic::Chart(spec) => chart::layout(layout.fonts, spec, width, fixed),
        }
    }
}

#[cfg(feature = "graphics")]
fn vector_block<'doc>(width: f64, height: f64, vector: Vector) -> (f64, Vec<Item<'doc>>) {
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
            paint: Paint::Vector(Rc::new(vector)),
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
const fn solid(color: u32, segments: Vec<Segment>) -> Op {
    Op::Path {
        even_odd: false,
        fill: Some(Fill::Solid(color)),
        fill_alpha: 1.0_f64,
        segments,
        stroke: None,
        stroke_alpha: 1.0_f64,
    }
}

#[cfg(feature = "graphics")]
fn count(value: usize) -> f64 {
    f64::from(u32::try_from(value).unwrap_or(u32::MAX))
}

#[cfg(feature = "graphics")]
fn matrix_vector(matrix: &Matrix, side: f64, color: u32) -> Vector {
    let module = side / count(matrix.size).max(1.0_f64);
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
                    count(start) * module,
                    count(row) * module,
                    count(column.saturating_sub(start)) * module,
                    module,
                );
            } else {
                column = column.saturating_add(1);
            }
        }
    }
    Vector {
        gradients: Vec::new(),
        height: side,
        ops: vec![solid(color, segments)],
        width: side,
    }
}

#[cfg(feature = "graphics")]
fn bars_vector(widths: &[u8], width: f64, height: f64, color: u32) -> Vector {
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
    Vector {
        gradients: Vec::new(),
        height,
        ops: vec![solid(color, segments)],
        width,
    }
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
        let mut block = vector_block(width, side, matrix_vector(&matrix, side, code.color));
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
    Ok(vector_block(
        width,
        height,
        bars_vector(&widths, width, height, code.color),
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
