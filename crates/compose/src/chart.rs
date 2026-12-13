use alloc::rc::Rc;
use core::f64::consts::{FRAC_PI_2, TAU};
use core::slice;
use signature_kit_pdf_core::failure::Outcome;

use crate::graphic::{Axis, Chart, Curve, Label, Line as Series, Mark, canvas, path, tint};
use crate::layout::{Area, Item, NO_COLOR, Paint};
use crate::spec::{DropCap, Hyphens, Run, Style, Wrap};
use crate::text::{Line, Typesetter};
use crate::vector::{Group, Outline, Segment, Shape, Stroke};

const HATCH_SPACING: f64 = 3.6_f64;
const LABEL_GAP: f64 = 3.0_f64;
const OPEN: f64 = 10_000.0_f64;
const TICK_GAP: f64 = 6.0_f64;

#[derive(Debug)]
struct Gutters {
    bottom: Vec<(f64, Text)>,
    ends: Vec<(f64, Text)>,
    left: Vec<(f64, Text)>,
    stride: usize,
}

#[derive(Debug)]
struct Measure<'fonts, 'face, 'data> {
    typesetter: Typesetter<'fonts, 'face, 'data>,
}

#[derive(Clone, Copy, Debug)]
struct Plot {
    height: f64,
    width: f64,
    x: f64,
    y: f64,
}

#[derive(Clone, Copy, Debug)]
struct Polar {
    cx: f64,
    cy: f64,
    radius: f64,
}

#[derive(Clone, Copy, Debug)]
struct Rect {
    bottom: f64,
    left: f64,
    right: f64,
    top: f64,
}

#[derive(Debug)]
struct Text {
    height: f64,
    lines: Vec<Rc<Line>>,
    width: f64,
}

impl Measure<'_, '_, '_> {
    fn cartesian<'doc>(
        &self,
        chart: &'doc Chart<'doc>,
        width: f64,
        height: f64,
        ops: &mut Vec<Shape>,
        texts: &mut Vec<Item<'doc>>,
    ) -> Outcome<()> {
        let gutters = self.gutters(chart, width)?;
        let left_gutter = gutters.left.iter().fold(0.0_f64, |widest, (_, text)| {
            widest.max(text.width + TICK_GAP)
        });
        let right_gutter = gutters.ends.iter().fold(2.0_f64, |widest, (_, text)| {
            widest.max(text.width + TICK_GAP + 2.0_f64)
        });
        let top_pad = gutters
            .left
            .iter()
            .fold(2.0_f64, |pad, (_, text)| pad.max(text.height * 0.5_f64));
        let bottom_gutter = gutters
            .bottom
            .iter()
            .step_by(gutters.stride)
            .fold(1.0_f64, |tallest, (_, text)| {
                tallest.max(text.height + TICK_GAP)
            });
        let plot = Plot {
            x: left_gutter,
            y: top_pad,
            width: (width - left_gutter - right_gutter).max(1.0_f64),
            height: (height - top_pad - bottom_gutter).max(1.0_f64),
        };
        grid(chart, &gutters, plot, ops);
        for mark in &chart.marks {
            mark_ops(mark, plot, chart.surface, ops);
        }
        let mut placed = Vec::new();
        for (position, text) in &gutters.left {
            let [_, middle] = plot.at([0.0_f64, *position]);
            let edge = left_gutter - TICK_GAP;
            let rect = Rect {
                left: edge - text.width,
                right: edge,
                top: middle - text.height * 0.5_f64,
                bottom: middle + text.height * 0.5_f64,
            };
            push_text(texts, text, rect, 2);
            placed.push(rect);
        }
        for (position, text) in gutters.bottom.iter().step_by(gutters.stride) {
            let [center, _] = plot.at([*position, 0.0_f64]);
            let half = text.width * 0.5_f64;
            let middle = center.max(half).min((width - half).max(half));
            let top = plot.y + plot.height + TICK_GAP;
            let rect = Rect {
                left: middle - half,
                right: middle + half,
                top,
                bottom: top + text.height,
            };
            push_text(texts, text, rect, 1);
            placed.push(rect);
        }
        for (middle, text) in stack_ends(gutters.ends, plot, height) {
            let start = plot.x + plot.width + TICK_GAP;
            let rect = Rect {
                left: start,
                right: start + text.width,
                top: middle - text.height * 0.5_f64,
                bottom: middle + text.height * 0.5_f64,
            };
            push_text(texts, &text, rect, 0);
            placed.push(rect);
        }
        let bounds = Rect {
            left: 0.0_f64,
            top: 0.0_f64,
            right: width,
            bottom: height,
        };
        for label in chart.labels.iter().filter(|label| label.placement != 5) {
            self.data_label(label, plot, bounds, &mut placed, texts)?;
        }
        Ok(())
    }

    fn chart<'doc>(
        &self,
        chart: &'doc Chart<'doc>,
        width: f64,
        fixed: f64,
    ) -> Outcome<(f64, Vec<Item<'doc>>)> {
        let height = if fixed > 0.0_f64 {
            fixed
        } else {
            width * chart.aspect
        };
        let mut ops = Vec::new();
        let mut texts = Vec::new();
        if chart.polar {
            self.polar(chart, width, height, &mut ops, &mut texts)?;
        } else {
            self.cartesian(chart, width, height, &mut ops, &mut texts)?;
        }
        let mut drawing = canvas(width, height, ops);
        drawing.fit = 1;
        let mut items = vec![Item {
            area: Area {
                height,
                width,
                x: 0.0_f64,
                y: 0.0_f64,
            },
            opacity: 1.0_f64,
            paint: Paint::Drawing(Rc::new(drawing)),
        }];
        items.append(&mut texts);
        Ok((height, items))
    }

    fn data_label<'doc>(
        &self,
        label: &'doc Label<'doc>,
        plot: Plot,
        bounds: Rect,
        placed: &mut Vec<Rect>,
        texts: &mut Vec<Item<'doc>>,
    ) -> Outcome<()> {
        let measured = self.measure(&label.run, OPEN)?;
        let [ax, ay] = plot.at(label.anchor);
        let [u0, v0, u1, v1] = label.bounds;
        let [bx0, by1] = plot.at([u0.min(u1), v0.min(v1)]);
        let [bx1, by0] = plot.at([u0.max(u1), v0.max(v1)]);
        let boxed = u0 < u1;
        let fits = boxed
            && measured.width + 6.0_f64 <= bx1 - bx0
            && measured.height + 3.0_f64 <= by1 - by0;
        let half_width = measured.width * 0.5_f64;
        let half_height = measured.height * 0.5_f64;
        let (rect, inside) = match label.placement {
            6 if fits => (
                Rect::centered(ax, by0 + 2.0_f64 + half_height, &measured),
                true,
            ),
            7 if fits => (
                Rect::centered(bx1 - 4.0_f64 - half_width, ay, &measured),
                true,
            ),
            0 | 6 => (
                Rect::centered(ax, ay - LABEL_GAP - half_height, &measured),
                false,
            ),
            1 | 7 => (
                Rect::centered(ax + LABEL_GAP + 1.0_f64 + half_width, ay, &measured),
                false,
            ),
            3 => (
                Rect::centered(ax, ay + LABEL_GAP + half_height, &measured),
                false,
            ),
            4 => (
                Rect::centered(ax - LABEL_GAP - 1.0_f64 - half_width, ay, &measured),
                false,
            ),
            2 if boxed && !fits => return Ok(()),
            _ => (Rect::centered(ax, ay, &measured), boxed),
        };
        if label.placement != 8
            && (!rect.within(bounds) || placed.iter().any(|other| rect.overlaps(*other, 1.5_f64)))
        {
            return Ok(());
        }
        let shown = if inside && label.inside != NO_COLOR {
            self.recolor(&label.run, label.inside)?
        } else {
            measured
        };
        push_text(texts, &shown, rect, 1);
        placed.push(rect);
        Ok(())
    }

    fn gutters(&self, chart: &Chart<'_>, width: f64) -> Outcome<Gutters> {
        let left_wrap = if chart.left.wrap() {
            (width * 0.32_f64).max(self.widest_word(&chart.left)? + 0.5_f64)
        } else {
            OPEN
        };
        let left = self.texts(&chart.left, left_wrap, 1.0_f64)?;
        let mut ends = Vec::new();
        for label in chart.labels.iter().filter(|label| label.placement == 5) {
            ends.push((label.anchor[1], self.measure(&label.run, OPEN)?));
        }
        let left_width = left.iter().fold(0.0_f64, |widest, (_, text)| {
            widest.max(text.width + TICK_GAP)
        });
        let right_width = ends.iter().fold(2.0_f64, |widest, (_, text)| {
            widest.max(text.width + TICK_GAP + 2.0_f64)
        });
        let plot_width = (width - left_width - right_width).max(1.0_f64);
        let step = chart
            .bottom
            .ticks
            .windows(2)
            .map(|pair| match pair {
                [first, second] => (second.position - first.position).abs(),
                _ => 1.0_f64,
            })
            .fold(1.0_f64, f64::min)
            * plot_width;
        let (bottom_wrap, scale) = if chart.bottom.wrap() {
            let room = (step - 4.0_f64).max(24.0_f64);
            let widest = self.widest_word(&chart.bottom)?;
            let scale = if widest > room {
                (room / widest).max(0.75_f64)
            } else {
                1.0_f64
            };
            (room.max(widest * scale + 0.5_f64), scale)
        } else {
            (OPEN, 1.0_f64)
        };
        let bottom = self.texts(&chart.bottom, bottom_wrap, scale)?;
        let stride = thinning(&bottom, left_width, plot_width);
        Ok(Gutters {
            bottom,
            ends,
            left,
            stride,
        })
    }

    fn measure(&self, run: &Run<'_>, wrap: f64) -> Outcome<Text> {
        let style = label_style(0);
        let shaped = self.typesetter.lines(slice::from_ref(run), &style, wrap)?;
        let width = shaped
            .iter()
            .fold(0.0_f64, |widest, line| widest.max(line.width));
        let height = count(shaped.len()) * run.style.size * 1.2_f64;
        Ok(Text {
            height,
            lines: shaped,
            width,
        })
    }

    fn polar<'doc>(
        &self,
        chart: &'doc Chart<'doc>,
        width: f64,
        height: f64,
        ops: &mut Vec<Shape>,
        texts: &mut Vec<Item<'doc>>,
    ) -> Outcome<()> {
        let polar = Polar {
            cx: width * 0.5_f64,
            cy: height * 0.5_f64,
            radius: (width.min(height) * 0.5_f64 - 1.0_f64).max(1.0_f64),
        };
        for mark in &chart.marks {
            if let Mark::Wedge {
                end,
                fill,
                hatch: kind,
                inner,
                start,
            } = *mark
            {
                let path = wedge_path(polar, start, end, inner);
                let mut op = solid_path(path.clone(), fill, 1.0_f64);
                surface_gap(&mut op, chart.surface, 1.5_f64);
                ops.push(op);
                if kind > 0 {
                    hatch(
                        ops,
                        path,
                        [
                            polar.cx - polar.radius,
                            polar.cy - polar.radius,
                            polar.cx + polar.radius,
                            polar.cy + polar.radius,
                        ],
                        kind,
                        darker(fill),
                    );
                }
            }
        }
        let bounds = Rect {
            left: 0.0_f64,
            top: 0.0_f64,
            right: width,
            bottom: height,
        };
        let mut placed = Vec::new();
        for label in &chart.labels {
            self.polar_label(label, polar, bounds, &mut placed, texts)?;
        }
        Ok(())
    }

    fn polar_label<'doc>(
        &self,
        label: &'doc Label<'doc>,
        polar: Polar,
        bounds: Rect,
        placed: &mut Vec<Rect>,
        texts: &mut Vec<Item<'doc>>,
    ) -> Outcome<()> {
        let measured = self.measure(&label.run, OPEN)?;
        let [x, y] = polar.square(label.anchor);
        let rect = Rect::centered(x, y, &measured);
        if label.placement == 8 {
            push_text(texts, &measured, rect, 1);
            return Ok(());
        }
        let [start, end, inner, _] = label.bounds;
        let corners = [
            [rect.left, rect.top],
            [rect.right, rect.top],
            [rect.left, rect.bottom],
            [rect.right, rect.bottom],
        ];
        let inside = corners.iter().all(|&[px, py]| {
            let dx = px - polar.cx;
            let dy = polar.cy - py;
            let distance = (dx * dx + dy * dy).sqrt();
            let offset = (dx.atan2(dy) - start).rem_euclid(TAU);
            distance >= polar.radius * inner + 2.0_f64
                && distance <= polar.radius - 2.0_f64
                && offset <= end - start
        });
        if !inside
            || !rect.within(bounds)
            || placed.iter().any(|other| rect.overlaps(*other, 1.0_f64))
        {
            return Ok(());
        }
        let shown = if label.inside == NO_COLOR {
            measured
        } else {
            self.recolor(&label.run, label.inside)?
        };
        push_text(texts, &shown, rect, 1);
        placed.push(rect);
        Ok(())
    }

    fn recolor(&self, run: &Run<'_>, color: u32) -> Outcome<Text> {
        let mut style = run.style;
        style.color = color;
        self.measure(
            &Run {
                kind: run.kind,
                reference: 0,
                style,
                text: run.text,
            },
            OPEN,
        )
    }

    fn texts(&self, axis: &Axis<'_>, wrap: f64, scale: f64) -> Outcome<Vec<(f64, Text)>> {
        axis.ticks
            .iter()
            .map(|tick| {
                let mut style = tick.label.style;
                style.size *= scale;
                let run = Run {
                    kind: tick.label.kind,
                    reference: 0,
                    style,
                    text: tick.label.text,
                };
                Ok((tick.position, self.measure(&run, wrap)?))
            })
            .collect()
    }

    fn widest_word(&self, axis: &Axis<'_>) -> Outcome<f64> {
        let mut widest = 0.0_f64;
        for tick in &axis.ticks {
            for word in tick.label.text.split_whitespace() {
                let run = Run {
                    kind: tick.label.kind,
                    reference: 0,
                    style: tick.label.style,
                    text: word,
                };
                widest = widest.max(self.measure(&run, OPEN)?.width);
            }
        }
        Ok(widest)
    }
}

impl Plot {
    fn at(self, [across, up]: [f64; 2]) -> [f64; 2] {
        [
            self.x + across * self.width,
            self.y + (1.0_f64 - up) * self.height,
        ]
    }
}

impl Polar {
    fn at(self, angle: f64, radius: f64) -> [f64; 2] {
        [
            self.cx + radius * angle.sin(),
            self.cy - radius * angle.cos(),
        ]
    }

    fn square(self, [across, up]: [f64; 2]) -> [f64; 2] {
        [
            self.cx - self.radius + across * 2.0_f64 * self.radius,
            self.cy + self.radius - up * 2.0_f64 * self.radius,
        ]
    }
}

impl Rect {
    fn centered(cx: f64, cy: f64, text: &Text) -> Self {
        Self {
            left: cx - text.width * 0.5_f64,
            right: cx + text.width * 0.5_f64,
            top: cy - text.height * 0.5_f64,
            bottom: cy + text.height * 0.5_f64,
        }
    }

    fn overlaps(self, other: Self, pad: f64) -> bool {
        self.left < other.right + pad
            && other.left < self.right + pad
            && self.top < other.bottom + pad
            && other.top < self.bottom + pad
    }

    fn within(self, outer: Self) -> bool {
        self.left >= outer.left - 0.01_f64
            && self.right <= outer.right + 0.01_f64
            && self.top >= outer.top - 0.01_f64
            && self.bottom <= outer.bottom + 0.01_f64
    }
}

fn arc(segments: &mut Vec<Segment>, polar: Polar, radius: f64, start: f64, end: f64) {
    let sweep = end - start;
    let pieces = (1_u32..=64)
        .find(|pieces| sweep.abs() <= f64::from(*pieces) * FRAC_PI_2 + 1e-9_f64)
        .unwrap_or(64);
    let step = sweep / f64::from(pieces);
    let handle = 4.0_f64 / 3.0_f64 * (step / 4.0_f64).tan() * radius;
    for index in 0..pieces {
        let angle = start + step * f64::from(index);
        let next = angle + step;
        let [x0, y0] = polar.at(angle, radius);
        let [x1, y1] = polar.at(next, radius);
        segments.push(Segment::Cubic([
            x0 + handle * angle.cos(),
            y0 + handle * angle.sin(),
            x1 - handle * next.cos(),
            y1 - handle * next.sin(),
            x1,
            y1,
        ]));
    }
}

fn bar_path(rect: [f64; 4], end: u8, radius: f64) -> Vec<Segment> {
    let [x0, y0, x1, y1] = rect;
    let round = radius
        .min((x1 - x0) * 0.5_f64)
        .min((y1 - y0) * 0.5_f64)
        .max(0.0_f64);
    let [tl, tr, br, bl] = match end {
        1 => [round, round, 0.0_f64, 0.0_f64],
        2 => [0.0_f64, round, round, 0.0_f64],
        3 => [0.0_f64, 0.0_f64, round, round],
        4 => [round, 0.0_f64, 0.0_f64, round],
        _ => [0.0_f64; 4],
    };
    let handle = |value: f64| value * (1.0_f64 - 0.552_284_75_f64);
    let mut segments = vec![Segment::Move([x0 + tl, y0]), Segment::Line([x1 - tr, y0])];
    if tr > 0.0_f64 {
        segments.push(Segment::Cubic([
            x1 - handle(tr),
            y0,
            x1,
            y0 + handle(tr),
            x1,
            y0 + tr,
        ]));
    }
    segments.push(Segment::Line([x1, y1 - br]));
    if br > 0.0_f64 {
        segments.push(Segment::Cubic([
            x1,
            y1 - handle(br),
            x1 - handle(br),
            y1,
            x1 - br,
            y1,
        ]));
    }
    segments.push(Segment::Line([x0 + bl, y1]));
    if bl > 0.0_f64 {
        segments.push(Segment::Cubic([
            x0 + handle(bl),
            y1,
            x0,
            y1 - handle(bl),
            x0,
            y1 - bl,
        ]));
    }
    segments.push(Segment::Line([x0, y0 + tl]));
    if tl > 0.0_f64 {
        segments.push(Segment::Cubic([
            x0,
            y0 + handle(tl),
            x0 + handle(tl),
            y0,
            x0 + tl,
            y0,
        ]));
    }
    segments.push(Segment::Close);
    segments
}

fn circle(segments: &mut Vec<Segment>, [cx, cy]: [f64; 2], radius: f64) {
    let polar = Polar { cx, cy, radius };
    segments.push(Segment::Move(polar.at(0.0_f64, radius)));
    arc(segments, polar, radius, 0.0_f64, TAU);
    segments.push(Segment::Close);
}

fn count(value: usize) -> f64 {
    f64::from(u32::try_from(value).unwrap_or(u32::MAX))
}

fn darker(color: u32) -> u32 {
    let channel = |shift: u32| {
        ((color >> shift) & 0xff)
            .checked_mul(55)
            .and_then(|value| value.checked_div(100))
            .unwrap_or(0)
            << shift
    };
    channel(16) | channel(8) | channel(0)
}

fn grid(chart: &Chart<'_>, gutters: &Gutters, plot: Plot, ops: &mut Vec<Shape>) {
    if chart.grid == NO_COLOR {
        return;
    }
    if chart.left.grid() {
        for (position, _) in &gutters.left {
            ops.push(stroked(
                vec![
                    Segment::Move(plot.at([0.0_f64, *position])),
                    Segment::Line(plot.at([1.0_f64, *position])),
                ],
                chart.grid,
                0.5_f64,
                Vec::new(),
            ));
        }
    }
    if chart.bottom.grid() {
        for (position, _) in &gutters.bottom {
            ops.push(stroked(
                vec![
                    Segment::Move(plot.at([*position, 0.0_f64])),
                    Segment::Line(plot.at([*position, 1.0_f64])),
                ],
                chart.grid,
                0.5_f64,
                Vec::new(),
            ));
        }
    }
}

fn hatch(ops: &mut Vec<Shape>, clip: Vec<Segment>, bounds: [f64; 4], kind: u8, color: u32) {
    let [x0, y0, x1, y1] = bounds;
    let span = (x1 - x0) + (y1 - y0);
    let tall = y1 - y0;
    let offsets: Vec<f64> = (0_u32..2_000)
        .map(|step| f64::from(step) * HATCH_SPACING)
        .take_while(|offset| *offset <= span)
        .collect();
    let mut strokes = Vec::new();
    if matches!(kind, 1 | 3) {
        for offset in &offsets {
            strokes.push(Segment::Move([x0 - tall + offset, y1]));
            strokes.push(Segment::Line([x0 + offset, y0]));
        }
    }
    if matches!(kind, 2 | 3) {
        for offset in &offsets {
            strokes.push(Segment::Move([x1 + tall - offset, y1]));
            strokes.push(Segment::Line([x1 - offset, y0]));
        }
    }
    if kind >= 4 {
        for offset in offsets.iter().filter(|offset| **offset < tall) {
            let level = y0 + offset + HATCH_SPACING * 0.5_f64;
            strokes.push(Segment::Move([x0, level]));
            strokes.push(Segment::Line([x1, level]));
        }
    }
    ops.push(Shape::Group(Box::new(Group {
        clip: Some(Outline {
            even_odd: false,
            segments: clip,
        }),
        matrix: None,
        opacity: 1.0_f64,
        shapes: vec![path(
            None,
            Some(Stroke {
                cap: 0,
                join: 1,
                miter: 4.0_f64,
                tint: tint(color, 1.0_f64),
                width: 0.6_f64,
            }),
            Vec::new(),
            strokes,
        )],
    })));
}

pub(crate) const fn label_style(text_align: u8) -> Style {
    Style {
        align: 0,
        background: NO_COLOR,
        basis: 0.0_f64,
        border: NO_COLOR,
        border_width: 0.0_f64,
        drop_cap: DropCap::NONE,
        fit: 0.8_f64,
        flags: 1,
        gap: 0.0_f64,
        grow: 0.0_f64,
        hanging_punctuation: false,
        height: 0.0_f64,
        hyphens: Hyphens::Manual,
        indent: 0.0_f64,
        justify: 0,
        line_height: 1.2_f64,
        margin: [0.0_f64; 4],
        max_height: 0.0_f64,
        max_width: 0.0_f64,
        min_height: 0.0_f64,
        min_width: 0.0_f64,
        opacity: 1.0_f64,
        orphans: 0,
        padding: [0.0_f64; 4],
        radius: 0.0_f64,
        rotate: 0.0_f64,
        shrink: 1.0_f64,
        sides: [0.0_f64; 4],
        text_align,
        widows: 0,
        width: 0.0_f64,
        wrap: Wrap::Greedy,
    }
}

pub(crate) fn layout<'doc>(
    typesetter: Typesetter<'_, '_, '_>,
    chart: &'doc Chart<'doc>,
    width: f64,
    fixed: f64,
) -> Outcome<(f64, Vec<Item<'doc>>)> {
    Measure { typesetter }.chart(chart, width, fixed)
}

fn line_op(series: &Series, plot: Plot, surface: u32, ops: &mut Vec<Shape>) {
    let points: Vec<_> = series.points.iter().map(|&point| plot.at(point)).collect();
    if points.len() < 2 {
        return;
    }
    if surface != NO_COLOR {
        ops.push(stroked(
            trace(&points, series.smooth),
            surface,
            series.width + 2.0_f64,
            series.dash.clone(),
        ));
    }
    ops.push(stroked(
        trace(&points, series.smooth),
        series.color,
        series.width,
        series.dash.clone(),
    ));
}

fn mark_ops(mark: &Mark, plot: Plot, surface: u32, ops: &mut Vec<Shape>) {
    match mark {
        Mark::Bar {
            bounds: [u0, v0, u1, v1],
            end,
            fill,
            hatch: kind,
            thickness,
        } => {
            let [x0, y1] = plot.at([u0.min(*u1), v0.min(*v1)]);
            let [x1, y0] = plot.at([u0.max(*u1), v0.max(*v1)]);
            let mut rect = [x0, y0, x1, y1];
            if *thickness > 0.0_f64 {
                if matches!(end, 2 | 4) {
                    let excess = (y1 - y0 - thickness).max(0.0_f64) * 0.5_f64;
                    rect = [x0, y0 + excess, x1, y1 - excess];
                } else {
                    let excess = (x1 - x0 - thickness).max(0.0_f64) * 0.5_f64;
                    rect = [x0 + excess, y0, x1 - excess, y1];
                }
            }
            let path = bar_path(rect, *end, 3.0_f64);
            let mut op = solid_path(path.clone(), *fill, 1.0_f64);
            surface_gap(&mut op, surface, 1.0_f64);
            ops.push(op);
            if *kind > 0 {
                hatch(ops, path, rect, *kind, darker(*fill));
            }
        }
        Mark::Line(series) => line_op(series, plot, surface, ops),
        Mark::Area {
            alpha,
            fill,
            lower,
            smooth,
            upper,
        } => {
            let top: Vec<_> = upper.iter().map(|&point| plot.at(point)).collect();
            let base: Vec<_> = lower.iter().rev().map(|&point| plot.at(point)).collect();
            let mut segments = trace(&top, *smooth);
            let mut tail = trace(&base, *smooth);
            if let Some(first) = tail.first_mut()
                && let Segment::Move(point) = *first
            {
                *first = Segment::Line(point);
            }
            segments.append(&mut tail);
            segments.push(Segment::Close);
            ops.push(solid_path(segments, *fill, *alpha));
        }
        Mark::Dot {
            center,
            fill,
            radius,
            shape,
        } => {
            let at = plot.at(*center);
            if surface != NO_COLOR {
                ops.push(solid_path(
                    symbol(*shape, at, radius + 1.5_f64),
                    surface,
                    1.0_f64,
                ));
            }
            ops.push(solid_path(symbol(*shape, at, *radius), *fill, 1.0_f64));
        }
        Mark::Rule {
            color,
            dash,
            position,
            vertical,
            width,
        } => {
            let (from, to) = if *vertical {
                (plot.at([*position, 0.0_f64]), plot.at([*position, 1.0_f64]))
            } else {
                (plot.at([0.0_f64, *position]), plot.at([1.0_f64, *position]))
            };
            ops.push(stroked(
                vec![Segment::Move(from), Segment::Line(to)],
                *color,
                *width,
                dash.clone(),
            ));
        }
        Mark::Wedge { .. } => {}
    }
}

fn monotone(points: &[[f64; 2]]) -> Vec<Segment> {
    let mut segments = Vec::new();
    let Some(&first) = points.first() else {
        return segments;
    };
    segments.push(Segment::Move(first));
    if points.len() < 3 {
        segments.extend(points.iter().skip(1).map(|&point| Segment::Line(point)));
        return segments;
    }
    let slopes: Vec<f64> = points
        .windows(2)
        .map(|pair| match pair {
            [[x0, y0], [x1, y1]] if (x1 - x0).abs() > f64::EPSILON => (y1 - y0) / (x1 - x0),
            _ => 0.0_f64,
        })
        .collect();
    let mut tangents = Vec::with_capacity(points.len());
    tangents.push(slopes.first().copied().unwrap_or_default());
    for pair in slopes.windows(2) {
        if let [left, right] = *pair {
            tangents.push(if left * right <= 0.0_f64 {
                0.0_f64
            } else {
                f64::midpoint(left, right)
            });
        }
    }
    tangents.push(slopes.last().copied().unwrap_or_default());
    for (index, &slope) in slopes.iter().enumerate() {
        let next = index.saturating_add(1);
        let (start, end) = (
            tangents.get(index).copied().unwrap_or_default(),
            tangents.get(next).copied().unwrap_or_default(),
        );
        let (scaled_start, scaled_end) = if slope.abs() < f64::EPSILON {
            (0.0_f64, 0.0_f64)
        } else {
            let alpha = start / slope;
            let beta = end / slope;
            let norm = (alpha * alpha + beta * beta).sqrt();
            if norm > 3.0_f64 {
                let factor = 3.0_f64 / norm;
                (factor * alpha * slope, factor * beta * slope)
            } else {
                (start, end)
            }
        };
        if let Some(value) = tangents.get_mut(index) {
            *value = scaled_start;
        }
        if let Some(value) = tangents.get_mut(next) {
            *value = scaled_end;
        }
    }
    for (index, pair) in points.windows(2).enumerate() {
        if let [[x0, y0], [x1, y1]] = *pair {
            let step = (x1 - x0) / 3.0_f64;
            let start = tangents.get(index).copied().unwrap_or_default();
            let end = tangents
                .get(index.saturating_add(1))
                .copied()
                .unwrap_or_default();
            segments.push(Segment::Cubic([
                x0 + step,
                y0 + start * step,
                x1 - step,
                y1 - end * step,
                x1,
                y1,
            ]));
        }
    }
    segments
}

fn push_text(texts: &mut Vec<Item<'_>>, text: &Text, rect: Rect, align: u8) {
    let row = text.height / count(text.lines.len()).max(1.0_f64);
    for (index, line) in text.lines.iter().enumerate() {
        let x = match align {
            1 => rect.left + (text.width - line.width) * 0.5_f64,
            2 => rect.right - line.width,
            _ => rect.left,
        };
        let center = rect.top + row * (count(index) + 0.5_f64);
        texts.push(Item {
            area: Area {
                height: line.height,
                width: line.width + 1.0_f64,
                x,
                y: center - line.height * 0.5_f64,
            },
            opacity: 1.0_f64,
            paint: Paint::Text(Rc::clone(line)),
        });
    }
}

fn solid_path(segments: Vec<Segment>, fill: u32, alpha: f64) -> Shape {
    path(Some(tint(fill, alpha)), None, Vec::new(), segments)
}

fn stack_ends(ends: Vec<(f64, Text)>, plot: Plot, height: f64) -> Vec<(f64, Text)> {
    let mut stacked: Vec<(f64, Text)> = Vec::with_capacity(ends.len());
    for (up, text) in ends {
        let middle = plot.at([1.0_f64, up])[1];
        let at = stacked
            .iter()
            .rposition(|(placed, _)| placed.total_cmp(&middle).is_le())
            .map_or(0, |found| found.saturating_add(1));
        stacked.insert(at, (middle, text));
    }
    let mut floor = 0.0_f64;
    for (middle, text) in &mut stacked {
        let top = (*middle - text.height * 0.5_f64).max(floor);
        *middle = top + text.height * 0.5_f64;
        floor = top + text.height + 1.0_f64;
    }
    let mut ceiling = height;
    for (middle, text) in stacked.iter_mut().rev() {
        let lowest = (*middle + text.height * 0.5_f64).min(ceiling);
        *middle = lowest - text.height * 0.5_f64;
        ceiling = lowest - text.height - 1.0_f64;
    }
    stacked
}

pub(crate) fn stroked(segments: Vec<Segment>, color: u32, width: f64, dash: Vec<f64>) -> Shape {
    path(
        None,
        Some(Stroke {
            cap: 1,
            join: 1,
            miter: 4.0_f64,
            tint: tint(color, 1.0_f64),
            width,
        }),
        dash,
        segments,
    )
}

fn surface_gap(shape: &mut Shape, surface: u32, width: f64) {
    if surface == NO_COLOR {
        return;
    }
    if let Shape::Path(paint, _) = shape {
        paint.stroke = Some(Stroke {
            cap: 0,
            join: 1,
            miter: 4.0_f64,
            tint: tint(surface, 1.0_f64),
            width,
        });
    }
}

fn symbol(shape: u8, center: [f64; 2], radius: f64) -> Vec<Segment> {
    let [x, y] = center;
    let mut segments = Vec::new();
    match shape {
        1 => {
            let side = radius * 0.9_f64;
            segments.extend([
                Segment::Move([x - side, y - side]),
                Segment::Line([x + side, y - side]),
                Segment::Line([x + side, y + side]),
                Segment::Line([x - side, y + side]),
                Segment::Close,
            ]);
        }
        2 => {
            let side = radius * 1.2_f64;
            segments.extend([
                Segment::Move([x, y - side]),
                Segment::Line([x + side, y]),
                Segment::Line([x, y + side]),
                Segment::Line([x - side, y]),
                Segment::Close,
            ]);
        }
        3 => {
            let side = radius * 1.25_f64;
            segments.extend([
                Segment::Move([x, y - side]),
                Segment::Line([x + side * 0.866_f64, y + side * 0.5_f64]),
                Segment::Line([x - side * 0.866_f64, y + side * 0.5_f64]),
                Segment::Close,
            ]);
        }
        _ => circle(&mut segments, center, radius),
    }
    segments
}

fn thinning(bottom: &[(f64, Text)], offset: f64, width: f64) -> usize {
    let centers: Vec<(f64, f64)> = bottom
        .iter()
        .map(|(position, text)| (offset + position * width, text.width))
        .collect();
    (1..centers.len().max(2))
        .find(|stride| {
            centers
                .iter()
                .step_by(*stride)
                .collect::<Vec<_>>()
                .windows(2)
                .all(|pair| match pair {
                    [(x0, w0), (x1, w1)] => x0 + w0 * 0.5_f64 + 6.0_f64 <= x1 - w1 * 0.5_f64,
                    _ => true,
                })
        })
        .unwrap_or_else(|| centers.len().max(1))
}

pub(crate) fn trace(points: &[[f64; 2]], curve: Curve) -> Vec<Segment> {
    if curve == Curve::Smooth {
        return monotone(points);
    }
    points
        .iter()
        .enumerate()
        .map(|(index, &point)| {
            if index == 0 {
                Segment::Move(point)
            } else {
                Segment::Line(point)
            }
        })
        .collect()
}

fn wedge_path(polar: Polar, start: f64, end: f64, inner: f64) -> Vec<Segment> {
    let mut segments = vec![Segment::Move(polar.at(start, polar.radius))];
    arc(&mut segments, polar, polar.radius, start, end);
    if inner > 0.0_f64 {
        segments.push(Segment::Line(polar.at(end, polar.radius * inner)));
        arc(&mut segments, polar, polar.radius * inner, end, start);
    } else {
        segments.push(Segment::Line([polar.cx, polar.cy]));
    }
    segments.push(Segment::Close);
    segments
}
