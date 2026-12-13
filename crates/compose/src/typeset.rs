use signature_kit_pdf_core::failure::Outcome;

use crate::chart;
use crate::diagram::{self, DrawPrimitive};
use crate::figure::drawing_block;
use crate::graphic::{Curve, canvas, tint};
use crate::layout::{Area, Item, Paint};
use crate::math::{self, Stroke};
use crate::spec::{Run, TextStyle};
use crate::text::Typesetter;
use crate::vector::{self, Segment, Shape};

struct Panel<'doc> {
    height: f64,
    items: Vec<Item<'doc>>,
    scale: f64,
    x: f64,
}

impl Panel<'_> {
    fn label(
        &mut self,
        typesetter: &Typesetter<'_, '_, '_>,
        style: TextStyle,
        text: &str,
        [x, y]: [f64; 2],
    ) -> Outcome<()> {
        let run = Run {
            kind: 0,
            reference: 0,
            text,
            style: TextStyle {
                size: style.size * self.scale,
                tracking: 0.0,
                ..style
            },
        };
        let lines = typesetter.lines(&[run], &chart::label_style(0), 1_000_000.0)?;
        for line in lines {
            self.items.push(Item {
                area: Area {
                    x: self.x + x * self.scale,
                    y: y * self.scale - line.baseline(),
                    width: line.width,
                    height: line.height,
                },
                opacity: 1.0,
                paint: Paint::Text(line),
            });
        }
        Ok(())
    }

    fn new([wide, tall]: [f64; 2], width: f64, fixed: f64, shapes: Vec<Shape>) -> Self {
        let scale = (width / wide.max(1.0)).min(if fixed > 0.0 {
            fixed / tall.max(1.0)
        } else {
            1.0
        });
        let x = (width - wide * scale) * 0.5_f64;
        let (_, mut items) = drawing_block(wide * scale, tall * scale, canvas(wide, tall, shapes));
        if let Some(drawing) = items.first_mut() {
            drawing.area.x = x;
        }
        Self {
            items,
            height: if fixed > 0.0 { fixed } else { tall * scale },
            scale,
            x,
        }
    }
}

#[expect(
    clippy::as_conversions,
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss,
    reason = "diagram palette channels are unit RGB values"
)]
fn color(rgb: [f64; 3]) -> u32 {
    let [red, green, blue] = rgb.map(|channel| (channel * 255.0_f64).round() as u8);
    u32::from_be_bytes([0, red, green, blue])
}

pub(crate) fn diagram<'doc>(
    typesetter: &Typesetter<'_, '_, '_>,
    run: &Run<'_>,
    width: f64,
    fixed: f64,
) -> Outcome<(f64, Vec<Item<'doc>>)> {
    let face = Some(typesetter.font(run.style)?.face);
    let layout = diagram::layout(
        &diagram::parse(run.text)?,
        face,
        diagram::Style {
            font_size: run.style.size,
            ..diagram::Style::default()
        },
    )?;
    let mut panel = Panel::new(
        [layout.width, layout.height],
        width,
        fixed,
        layout.primitives.into_iter().map(shape).collect(),
    );
    for label in layout.labels {
        panel.label(
            typesetter,
            TextStyle {
                size: label.font_size,
                color: color(label.color),
                ..run.style
            },
            &label.text,
            [diagram::label_left_x(&label, face), label.y],
        )?;
    }
    Ok((panel.height, panel.items))
}

pub(crate) fn formula<'doc>(
    typesetter: &Typesetter<'_, '_, '_>,
    run: &Run<'_>,
    available: f64,
    fixed: f64,
) -> Outcome<(f64, Vec<Item<'doc>>)> {
    let face = typesetter.font(run.style)?.face;
    let layout = math::layout(
        &math::parse(run.text)?,
        math::Style::Display,
        run.style.size,
        Some(face),
    )?;
    let flip = |[x, y]: [f64; 2]| [x, layout.ascent - y];
    let shapes = layout
        .strokes
        .into_iter()
        .map(|stroke| {
            let (segments, weight) = match stroke {
                Stroke::Line {
                    start, end, width, ..
                } => (
                    vec![Segment::Move(flip(start)), Segment::Line(flip(end))],
                    width,
                ),
                Stroke::Cubic {
                    start,
                    c1,
                    c2,
                    end,
                    width,
                    ..
                } => {
                    let [[a, b], [c, d], [e, f]] = [c1, c2, end].map(flip);
                    (
                        vec![
                            Segment::Move(flip(start)),
                            Segment::Cubic([a, b, c, d, e, f]),
                        ],
                        width,
                    )
                }
                Stroke::Polyline {
                    mut points, width, ..
                } => {
                    for point in &mut points {
                        *point = flip(*point);
                    }
                    (chart::trace(&points, Curve::Straight), width)
                }
            };
            chart::stroked(segments, run.style.color, weight, Vec::new())
        })
        .collect();
    let mut panel = Panel::new(
        [layout.width, layout.ascent + layout.descent],
        available,
        fixed,
        shapes,
    );
    for glyph in layout.glyphs {
        panel.label(
            typesetter,
            TextStyle {
                size: glyph.font_size,
                ..run.style
            },
            &glyph.text,
            flip([glyph.x, glyph.y]),
        )?;
    }
    Ok((panel.height, panel.items))
}

fn shape(primitive: DrawPrimitive) -> Shape {
    let paint = |fill: Option<[f64; 3]>, stroke: Option<[f64; 3]>, width| {
        Box::new(vector::Paint {
            blend: 0,
            dash: Vec::new(),
            even_odd: false,
            phase: 0.0,
            fill: fill.map(|rgb| tint(color(rgb), 1.0)),
            stroke: stroke.map(|rgb| vector::Stroke {
                cap: 1,
                join: 1,
                miter: 4.0,
                tint: tint(color(rgb), 1.0),
                width,
            }),
        })
    };
    match primitive {
        DrawPrimitive::Rect {
            x,
            y,
            width,
            height,
            radius,
            fill,
            stroke,
            stroke_width,
        } => Shape::Rect(
            paint(fill, stroke, stroke_width),
            [x, y, width, height, radius, radius],
        ),
        DrawPrimitive::Polygon {
            points,
            fill,
            stroke,
            stroke_width,
        } => {
            let mut segments = chart::trace(&points, Curve::Straight);
            segments.push(Segment::Close);
            Shape::Path(paint(fill, stroke, stroke_width), segments)
        }
        DrawPrimitive::Polyline {
            points,
            stroke,
            stroke_width,
            dashed,
        } => chart::stroked(
            chart::trace(&points, Curve::Straight),
            color(stroke),
            stroke_width,
            if dashed { vec![4.0, 3.0] } else { Vec::new() },
        ),
    }
}
