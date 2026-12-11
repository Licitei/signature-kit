use signature_kit_pdf_core::{
    failure::{Failure, FailureCode, Outcome},
    num::fixed,
};

use crate::draw::{IDENTITY, Matrix, Trace, concat};
use crate::layout::{Area, Decoration, NO_COLOR};
use crate::spec::PathCommand;
use crate::vector::{Drawing, Paint, Segment, Shape, Source, Tint};

const EVERYWHERE: Rect = [
    f64::NEG_INFINITY,
    f64::NEG_INFINITY,
    f64::INFINITY,
    f64::INFINITY,
];
const NOWHERE: Rect = [
    f64::INFINITY,
    f64::INFINITY,
    f64::NEG_INFINITY,
    f64::NEG_INFINITY,
];
const PALE: u8 = 0xf0;
const SLACK: f64 = 0.05;

pub(crate) type Rect = [f64; 4];

#[derive(Clone, Copy, Debug)]
pub(crate) struct Guard {
    pub(crate) backdrop: usize,
    pub(crate) body: Rect,
    pub(crate) coverage: f64,
    pub(crate) edge: f64,
}

#[derive(Debug)]
pub(crate) struct Probe {
    clip: Rect,
    guard: Guard,
    ink: f64,
    size: [f64; 2],
}

#[derive(Clone, Copy, Debug)]
pub(crate) struct Survey {
    pub(crate) bounds: Rect,
    pub(crate) inside: f64,
    pub(crate) total: f64,
    pub(crate) window: Option<Rect>,
}

impl Probe {
    pub(crate) fn absorb(&mut self, matrix: Matrix, survey: &Survey, opacity: f64) -> Outcome<()> {
        if survey.total <= 0.0_f64 {
            return Ok(());
        }
        if survey.window.is_none() {
            return self.paint(matrix, survey.bounds, survey.total * opacity);
        }
        self.bound(meet(survey.bounds, self.clip))?;
        self.ink += survey.inside * opacity;
        Ok(())
    }

    fn bound(&self, visible: Rect) -> Outcome<()> {
        if surface(visible) <= 0.0_f64 {
            return Ok(());
        }
        let [left, top, right, bottom] = visible;
        let [width, height] = self.size;
        let edge = self.guard.edge;
        let over = (edge - left)
            .max(edge - top)
            .max(right - (width - edge))
            .max(bottom - (height - edge));
        if over > SLACK {
            return Err(Failure {
                code: FailureCode::PrintEdgeExceeded,
                reason: format!(
                    "Background art extends {} pt beyond the {} pt print-safe edge",
                    fixed(over, 2),
                    fixed(edge, 2),
                ),
            });
        }
        Ok(())
    }

    fn cast(&self, matrix: Matrix, [left, top, right, bottom]: Rect) -> Rect {
        let [a, b, c, d, e, f] = matrix;
        let [_, height] = self.size;
        let mut bounds = NOWHERE;
        for (x, y) in [(left, top), (right, top), (right, bottom), (left, bottom)] {
            let up = height - y;
            let across = a * x + c * up + e;
            let down = height - (b * x + d * up + f);
            bounds = join(bounds, [across, down, across, down]);
        }
        bounds
    }

    pub(crate) fn narrow(&mut self, matrix: Matrix, rect: Rect) -> Rect {
        let previous = self.clip;
        self.clip = meet(previous, self.cast(matrix, rect));
        previous
    }

    pub(crate) const fn new(guard: Guard, size: [f64; 2]) -> Self {
        Self {
            clip: EVERYWHERE,
            guard,
            ink: 0.0_f64,
            size,
        }
    }

    pub(crate) fn paint(&mut self, matrix: Matrix, rect: Rect, ink: f64) -> Outcome<()> {
        let turned = self.cast(matrix, rect);
        let visible = meet(turned, self.clip);
        self.bound(visible)?;
        let whole = surface(turned);
        if whole > 0.0_f64 {
            self.ink += ink * surface(meet(visible, self.guard.body)) / whole;
        }
        Ok(())
    }

    pub(crate) const fn restore(&mut self, clip: Rect) {
        self.clip = clip;
    }

    pub(crate) const fn spent(&mut self) -> bool {
        let done = self.guard.backdrop == 0;
        self.guard.backdrop = self.guard.backdrop.saturating_sub(1);
        done
    }

    pub(crate) fn verdict(&self) -> Outcome<()> {
        let Guard { body, coverage, .. } = self.guard;
        let room = surface(body);
        if coverage < 0.0_f64 || room <= 0.0_f64 {
            return Ok(());
        }
        let share = self.ink / room;
        if share > coverage + 0.000_5_f64 {
            return Err(Failure {
                code: FailureCode::PrintCoverageExceeded,
                reason: format!(
                    "Background art inks {}% of the page body; the print-safe limit is {}%",
                    fixed(share * 100.0_f64, 1),
                    fixed(coverage * 100.0_f64, 1),
                ),
            });
        }
        Ok(())
    }

    pub(crate) fn window(&self, matrix: Matrix) -> Option<Rect> {
        let straight = matrix
            .iter()
            .zip(IDENTITY)
            .all(|(value, unit)| (value - unit).abs() < 0.000_001_f64);
        straight.then(|| meet(self.guard.body, self.clip))
    }
}

impl Survey {
    pub(crate) const fn new(window: Option<Rect>) -> Self {
        Self {
            bounds: NOWHERE,
            inside: 0.0_f64,
            total: 0.0_f64,
            window,
        }
    }

    pub(crate) fn note(&mut self, mark: Rect, ink: f64) {
        let whole = surface(mark);
        if whole <= 0.0_f64 {
            return;
        }
        self.bounds = join(self.bounds, mark);
        self.total += ink;
        if let Some(window) = self.window {
            self.inside += ink * surface(meet(mark, window)) / whole;
        }
    }
}

pub(crate) fn drawing(survey: &mut Survey, area: Area, drawing: &Drawing) {
    let frame = frame(area);
    let (base, clip) = drawing.view.map_or(
        (
            [1.0_f64, 0.0_f64, 0.0_f64, 1.0_f64, area.x, area.y],
            EVERYWHERE,
        ),
        |[left, top, width, height]| {
            let horizontal = area.width / width;
            let vertical = area.height / height;
            let (sx, sy) = match drawing.fit {
                0 => (horizontal.min(vertical), horizontal.min(vertical)),
                1 => (horizontal.max(vertical), horizontal.max(vertical)),
                _ => (horizontal, vertical),
            };
            let dx = (area.width - width * sx) * 0.5_f64;
            let dy = (area.height - height * sy) * 0.5_f64;
            (
                [
                    sx,
                    0.0_f64,
                    0.0_f64,
                    sy,
                    area.x + dx - left * sx,
                    area.y + dy - top * sy,
                ],
                if drawing.fit == 1 { frame } else { EVERYWHERE },
            )
        },
    );
    shapes(survey, &drawing.shapes, base, clip, 1.0_f64);
}

pub(crate) const fn frame(area: Area) -> Rect {
    [area.x, area.y, area.x + area.width, area.y + area.height]
}

pub(crate) fn image(area: Area, pixels: [u32; 2]) -> Rect {
    let [wide, tall] = pixels.map(f64::from);
    if wide <= 0.0_f64 || tall <= 0.0_f64 {
        return frame(area);
    }
    let factor = (area.width / wide).min(area.height / tall);
    let left = area.x + (area.width - wide * factor) * 0.5_f64;
    let top = area.y + (area.height - tall * factor) * 0.5_f64;
    [left, top, left + wide * factor, top + tall * factor]
}

const fn join(
    [left, top, right, bottom]: Rect,
    [other_left, other_top, other_right, other_bottom]: Rect,
) -> Rect {
    [
        left.min(other_left),
        top.min(other_top),
        right.max(other_right),
        bottom.max(other_bottom),
    ]
}

const fn meet(
    [left, top, right, bottom]: Rect,
    [other_left, other_top, other_right, other_bottom]: Rect,
) -> Rect {
    [
        left.max(other_left),
        top.max(other_top),
        right.min(other_right),
        bottom.min(other_bottom),
    ]
}

fn moved(matrix: Matrix, [left, top, right, bottom]: Rect) -> Rect {
    let [a, b, c, d, e, f] = matrix;
    let mut bounds = NOWHERE;
    for (x, y) in [(left, top), (right, top), (right, bottom), (left, bottom)] {
        let across = a * x + c * y + e;
        let down = b * x + d * y + f;
        bounds = join(bounds, [across, down, across, down]);
    }
    bounds
}

pub(crate) fn outline(area: Area, segments: &[Segment]) -> Rect {
    if segments.is_empty() {
        return frame(area);
    }
    let mut trace = Trace::default();
    trace.segments(segments);
    let [left, top, right, bottom] = trace.bounds;
    [area.x + left, area.y + top, area.x + right, area.y + bottom]
}

pub(crate) const fn pale(color: u32) -> bool {
    let [_, red, green, blue] = color.to_be_bytes();
    red >= PALE && green >= PALE && blue >= PALE
}

pub(crate) fn shape(area: Area, fill: Decoration, path: &[PathCommand]) -> Option<(Rect, f64)> {
    let filled = fill.fill != NO_COLOR && !pale(fill.fill);
    let stroked = fill.stroke != NO_COLOR && fill.thickness > 0.0_f64 && !pale(fill.stroke);
    if !filled && !stroked {
        return None;
    }
    let mut trace = Trace::default();
    if path.is_empty() {
        trace.rect([0.0_f64, 0.0_f64, area.width, area.height, 0.0_f64, 0.0_f64]);
    }
    for command in path {
        match *command {
            PathCommand::Close => trace.close(),
            PathCommand::Curve(points) => trace.cubic(points),
            PathCommand::Line([x, y]) => trace.line(x, y),
            PathCommand::Move([x, y]) => trace.start(x, y),
        }
    }
    let [length, inner] = trace.measure();
    let [left, top, right, bottom] = trace.bounds;
    let pad = if stroked {
        fill.thickness * 0.5_f64
    } else {
        0.0_f64
    };
    let bounds = [
        area.x + left - pad,
        area.y + top - pad,
        area.x + right + pad,
        area.y + bottom + pad,
    ];
    let ink = if filled { inner } else { 0.0_f64 }
        + if stroked {
            length * fill.thickness
        } else {
            0.0_f64
        };
    Some((bounds, ink.min(surface(bounds))))
}

fn shapes(survey: &mut Survey, list: &[Shape], matrix: Matrix, clip: Rect, opacity: f64) {
    for shape in list {
        let mut trace = Trace::default();
        let paint = match shape {
            Shape::Ellipse(paint, [cx, cy, rx, ry]) => {
                trace.ellipse(*cx, *cy, *rx, *ry);
                paint
            }
            Shape::Group(group) => {
                let local = group.matrix.map_or(matrix, |inner| concat(inner, matrix));
                let window = group.clip.as_ref().map_or(clip, |outline| {
                    trace.segments(&outline.segments);
                    meet(clip, moved(local, trace.bounds))
                });
                shapes(
                    survey,
                    &group.shapes,
                    local,
                    window,
                    opacity * group.opacity,
                );
                continue;
            }
            Shape::Path(paint, segments) => {
                trace.segments(segments);
                paint
            }
            Shape::Rect(paint, frame) => {
                trace.rect(*frame);
                paint
            }
        };
        stain(survey, paint, &trace, matrix, clip, opacity);
    }
}

fn stain(
    survey: &mut Survey,
    paint: &Paint,
    trace: &Trace,
    matrix: Matrix,
    clip: Rect,
    opacity: f64,
) {
    let [length, inner] = trace.measure();
    let fill = paint.fill.as_ref().map_or(0.0_f64, strength);
    let (stroke, width) = paint.stroke.as_ref().map_or((0.0_f64, 0.0_f64), |line| {
        (strength(&line.tint), line.width)
    });
    let line = if stroke > 0.0_f64 { width } else { 0.0_f64 };
    if fill <= 0.0_f64 && line <= 0.0_f64 {
        return;
    }
    let [a, b, c, d, ..] = matrix;
    let scale = (a * d - b * c).abs();
    let pad = line * 0.5_f64;
    let [left, top, right, bottom] = trace.bounds;
    let whole = moved(matrix, [left - pad, top - pad, right + pad, bottom + pad]);
    let visible = meet(whole, clip);
    let room = surface(whole);
    if room <= 0.0_f64 {
        return;
    }
    let ink = (inner * fill + length * line * stroke) * scale * opacity;
    survey.note(visible, ink.min(room) * surface(visible) / room);
}

const fn strength(tint: &Tint) -> f64 {
    match tint.source {
        Source::Solid(color) if pale(color) => 0.0_f64,
        Source::Gradient(_) | Source::Solid(_) => tint.opacity,
    }
}

pub(crate) fn surface([left, top, right, bottom]: Rect) -> f64 {
    (right - left).max(0.0_f64) * (bottom - top).max(0.0_f64)
}

#[cfg(test)]
mod tests {
    #![allow(
        clippy::default_numeric_fallback,
        reason = "guard fixture coordinates stay next to the assertion they describe"
    )]

    use super::*;

    fn probe(coverage: f64) -> Probe {
        Probe::new(
            Guard {
                backdrop: 1,
                body: [50.0, 100.0, 550.0, 700.0],
                coverage,
                edge: 16.0,
            },
            [600.0, 800.0],
        )
    }

    fn quarter(area: Rect) -> Matrix {
        let [left, top, right, bottom] = area;
        let px = f64::midpoint(left, right);
        let py = 800.0 - f64::midpoint(top, bottom);
        [0.0, -1.0, 1.0, 0.0, px - py, py + px]
    }

    #[test]
    fn marks_inside_the_safe_edge_pass_and_marks_past_it_fail_with_the_edge_code() {
        let mut guard = probe(-1.0);
        guard
            .paint(IDENTITY, [16.0, 16.0, 584.0, 784.0], 0.0)
            .unwrap();
        guard
            .paint(IDENTITY, [15.96, 16.0, 100.0, 100.0], 0.0)
            .unwrap();
        for outside in [
            [15.0, 20.0, 100.0, 100.0],
            [20.0, 15.0, 100.0, 100.0],
            [500.0, 20.0, 585.0, 100.0],
            [20.0, 700.0, 100.0, 785.0],
        ] {
            let failure = guard.paint(IDENTITY, outside, 0.0).unwrap_err();
            assert_eq!(failure.code, FailureCode::PrintEdgeExceeded, "{outside:?}");
        }
    }

    #[test]
    fn a_rotated_mark_is_checked_by_its_turned_bounds() {
        let mut guard = probe(-1.0);
        let wide = [20.0, 380.0, 580.0, 420.0];
        guard.paint(IDENTITY, wide, 0.0).unwrap();
        let tall = [280.0, 20.0, 320.0, 780.0];
        guard.paint(IDENTITY, tall, 0.0).unwrap();
        let long = [-100.0, 380.0, 700.0, 420.0];
        let _failure1: Failure = guard.paint(IDENTITY, long, 0.0).unwrap_err();
        let _failure2: Failure = guard.paint(quarter(long), long, 0.0).unwrap_err();
        let short = [0.0, 390.0, 600.0, 410.0];
        let _failure3: Failure = guard.paint(IDENTITY, short, 0.0).unwrap_err();
        guard.paint(quarter(short), short, 0.0).unwrap();
        let failure = guard.paint(quarter(tall), tall, 0.0).unwrap_err();
        assert_eq!(failure.code, FailureCode::PrintEdgeExceeded);
    }

    #[test]
    fn clips_hide_what_lies_beyond_them_and_are_restored() {
        let mut guard = probe(-1.0);
        let previous = guard.narrow(IDENTITY, [100.0, 100.0, 200.0, 200.0]);
        guard
            .paint(IDENTITY, [0.0, 0.0, 600.0, 800.0], 0.0)
            .unwrap();
        guard.restore(previous);
        let _failure4: Failure = guard
            .paint(IDENTITY, [0.0, 0.0, 600.0, 800.0], 0.0)
            .unwrap_err();
    }

    #[test]
    fn coverage_counts_only_the_ink_over_the_body() {
        let mut guard = probe(0.08);
        guard
            .paint(IDENTITY, [16.0, 16.0, 584.0, 100.0], 47_712.0)
            .unwrap();
        assert!((guard.ink - 0.0).abs() < 1e-9);
        guard
            .paint(IDENTITY, [50.0, 100.0, 550.0, 148.0], 24_000.0)
            .unwrap();
        guard.verdict().unwrap();
        guard
            .paint(IDENTITY, [50.0, 600.0, 550.0, 800.0 - 16.0], 9_200.0)
            .unwrap();
        let failure = guard.verdict().unwrap_err();
        assert_eq!(failure.code, FailureCode::PrintCoverageExceeded);
        assert!(failure.reason.contains("9.7%"), "{}", failure.reason);
        let mut open = probe(-1.0);
        open.paint(IDENTITY, [50.0, 100.0, 550.0, 700.0], 300_000.0)
            .unwrap();
        open.verdict().unwrap();
    }

    #[test]
    fn turned_ink_is_shared_by_the_overlap_of_its_bounds() {
        let mut guard = probe(1.0);
        let band = [200.0, 0.0, 400.0, 200.0];
        assert!(guard.window(quarter(band)).is_none());
        assert_eq!(guard.window(IDENTITY), Some([50.0, 100.0, 550.0, 700.0]));
        let turned = [200.0, 20.0, 400.0, 220.0];
        guard.paint(quarter(turned), turned, 40_000.0).unwrap();
        assert!((guard.ink - 24_000.0).abs() < 1e-6, "{}", guard.ink);
    }

    #[test]
    fn surveys_keep_inked_bounds_and_the_share_inside_the_window() {
        let mut survey = Survey::new(Some([0.0, 0.0, 10.0, 10.0]));
        survey.note([5.0, 5.0, 15.0, 15.0], 50.0);
        survey.note([20.0, 20.0, 30.0, 30.0], 100.0);
        survey.note([40.0, 40.0, 40.0, 50.0], 100.0);
        assert!((survey.total - 150.0).abs() < 1e-9);
        assert!((survey.inside - 12.5).abs() < 1e-9);
        assert!((survey.bounds[2] - 30.0).abs() < 1e-9);
        let mut guard = probe(-1.0);
        guard.absorb(IDENTITY, &Survey::new(None), 1.0).unwrap();
        let failure = guard.absorb(IDENTITY, &survey, 1.0).unwrap_err();
        assert_eq!(failure.code, FailureCode::PrintEdgeExceeded);
    }

    #[test]
    fn shapes_count_fill_area_and_stroke_length_and_skip_paper() {
        let area = Area {
            height: 20.0,
            width: 100.0,
            x: 30.0,
            y: 40.0,
        };
        let solid = Decoration {
            fill: 0x0011_2233,
            radius: 0.0,
            stroke: NO_COLOR,
            thickness: 0.0,
        };
        let (bounds, ink) = shape(area, solid, &[]).unwrap();
        assert!((ink - 2_000.0).abs() < 1e-9);
        assert!((bounds[0] - 30.0).abs() < 1e-9 && (bounds[3] - 60.0).abs() < 1e-9);
        let paper = Decoration {
            fill: 0x00ff_ffff,
            ..solid
        };
        assert!(shape(area, paper, &[]).is_none());
        let hairline = Decoration {
            fill: NO_COLOR,
            radius: 0.0,
            stroke: 0,
            thickness: 2.0,
        };
        let (edges, line) = shape(area, hairline, &[]).unwrap();
        assert!((line - 480.0).abs() < 1e-9);
        assert!((edges[0] - 29.0).abs() < 1e-9 && (edges[2] - 131.0).abs() < 1e-9);
        let triangle = [
            PathCommand::Move([0.0, 0.0]),
            PathCommand::Line([100.0, 0.0]),
            PathCommand::Line([0.0, 20.0]),
            PathCommand::Close,
        ];
        let (_, half) = shape(area, solid, &triangle).unwrap();
        assert!((half - 1_000.0).abs() < 1e-9);
    }

    #[test]
    fn images_use_the_fitted_box() {
        let area = Area {
            height: 100.0,
            width: 200.0,
            x: 10.0,
            y: 20.0,
        };
        let contained = image(area, [50, 50]);
        assert!((contained[0] - 60.0).abs() < 1e-9 && (contained[2] - 160.0).abs() < 1e-9);
        let covered = image(area, [0, 50]);
        assert!((covered[0] - 10.0).abs() < 1e-9 && (covered[2] - 210.0).abs() < 1e-9);
    }

    #[test]
    fn drawings_count_stroke_length_fills_scale_and_clips() {
        use crate::vector::{Group, Outline, Stroke};

        let area = Area {
            height: 20.0,
            width: 100.0,
            x: 30.0,
            y: 40.0,
        };
        let ink = |fill: Option<u32>, line: Option<f64>| {
            Box::new(Paint {
                blend: 0,
                dash: Vec::new(),
                even_odd: false,
                fill: fill.map(|color| Tint {
                    opacity: 1.0,
                    source: Source::Solid(color),
                }),
                phase: 0.0,
                stroke: line.map(|width| Stroke {
                    cap: 0,
                    join: 0,
                    miter: 4.0,
                    tint: Tint {
                        opacity: 0.5,
                        source: Source::Solid(0),
                    },
                    width,
                }),
            })
        };
        let rule = |y: f64, length: f64, width: f64| {
            Shape::Path(
                ink(None, Some(width)),
                vec![Segment::Move([0.0, y]), Segment::Line([length, y])],
            )
        };
        let measured = |art: &Drawing, window: Option<Rect>| {
            let mut survey = Survey::new(window);
            drawing(&mut survey, area, art);
            survey
        };
        let plain = measured(
            &Drawing {
                fit: 2,
                shapes: vec![rule(10.0, 100.0, 2.0)],
                view: None,
            },
            None,
        );
        assert!((plain.total - 100.0).abs() < 1e-9, "{}", plain.total);
        for (found, expected) in plain.bounds.iter().zip([29.0, 49.0, 131.0, 51.0]) {
            assert!((found - expected).abs() < 1e-9, "{:?}", plain.bounds);
        }
        let scaled = Drawing {
            fit: 2,
            shapes: vec![
                rule(5.0, 50.0, 1.0),
                Shape::Rect(
                    ink(Some(0x00ff_ffff), None),
                    [0.0, 0.0, 50.0, 10.0, 0.0, 0.0],
                ),
            ],
            view: Some([0.0, 0.0, 50.0, 10.0]),
        };
        let doubled = measured(&scaled, Some([30.0, 40.0, 80.0, 60.0]));
        assert!((doubled.total - 100.0).abs() < 1e-9, "{}", doubled.total);
        assert!((doubled.inside - 50.0).abs() < 1.5, "{}", doubled.inside);
        for (found, expected) in doubled.bounds.iter().zip([29.0, 49.0, 131.0, 51.0]) {
            assert!((found - expected).abs() < 1e-9, "{:?}", doubled.bounds);
        }
        let clipped = measured(
            &Drawing {
                fit: 2,
                shapes: vec![Shape::Group(Box::new(Group {
                    clip: Some(Outline {
                        even_odd: false,
                        segments: vec![
                            Segment::Move([0.0, 0.0]),
                            Segment::Line([25.0, 0.0]),
                            Segment::Line([25.0, 20.0]),
                            Segment::Line([0.0, 20.0]),
                            Segment::Close,
                        ],
                    }),
                    matrix: None,
                    opacity: 0.5,
                    shapes: vec![
                        Shape::Rect(ink(Some(0), None), [-500.0, 0.0, 1_000.0, 20.0, 0.0, 0.0]),
                        Shape::Ellipse(ink(Some(0), None), [200.0, 10.0, 5.0, 5.0]),
                    ],
                }))],
                view: None,
            },
            None,
        );
        assert!((clipped.total - 250.0).abs() < 1e-6, "{}", clipped.total);
        for (found, expected) in clipped.bounds.iter().zip([30.0, 40.0, 55.0, 60.0]) {
            assert!((found - expected).abs() < 1e-9, "{:?}", clipped.bounds);
        }
        let disc = measured(
            &Drawing {
                fit: 2,
                shapes: vec![Shape::Ellipse(ink(Some(0), None), [50.0, 10.0, 10.0, 10.0])],
                view: None,
            },
            None,
        );
        assert!((disc.total - 314.16).abs() < 8.0, "{}", disc.total);
    }
}
