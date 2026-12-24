use signature_kit_pdf_core::display::Matrix;

const CURVE_PIECES: u32 = 16;
const MIN_RUN: f64 = 1e-9;

pub(crate) type Point = [f64; 2];

#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) enum Step {
    Close,
    Curve([f64; 6]),
    Line(Point),
    Move(Point),
    Rect([f64; 4]),
}

#[derive(Clone, Copy)]
enum Edge {
    Curve([f64; 6]),
    Line(Point),
}

impl Edge {
    const fn end(self) -> Point {
        match self {
            Self::Curve([_, _, _, _, x, y]) => [x, y],
            Self::Line(point) => point,
        }
    }
}

struct Outline {
    changed: bool,
    pending: bool,
    steps: Vec<Step>,
}

impl Outline {
    fn line(&mut self, matrix: &Matrix, target: [f64; 4], from: Point, to: Point) {
        let Some((enter, leave)) = covered_run(matrix, target, from, to) else {
            self.resume(from);
            self.steps.push(Step::Line(to));
            return;
        };
        if enter > 0.0_f64 && leave < 1.0_f64 {
            self.resume(from);
            self.steps.push(Step::Line(to));
            return;
        }
        self.changed = true;
        if enter > 0.0_f64 {
            self.resume(from);
            self.steps.push(Step::Line(between(from, to, enter)));
        }
        self.pending = true;
        if leave < 1.0_f64 {
            self.resume(between(from, to, leave));
            self.steps.push(Step::Line(to));
        }
    }

    fn resume(&mut self, point: Point) {
        if self.steps.is_empty() {
            self.steps.push(Step::Move(point));
        } else if self.pending {
            self.steps.push(Step::Line(point));
        }
        self.pending = false;
    }
}

fn between([x0, y0]: Point, [x1, y1]: Point, at: f64) -> Point {
    [x0 + (x1 - x0) * at, y0 + (y1 - y0) * at]
}

fn covered_run(matrix: &Matrix, target: [f64; 4], from: Point, to: Point) -> Option<(f64, f64)> {
    let [x0, y0] = apply(matrix, from);
    let [x1, y1] = apply(matrix, to);
    let [left, bottom, right, top] = target;
    let mut enter = 0.0_f64;
    let mut leave = 1.0_f64;
    for (start, delta, low, high) in [(x0, x1 - x0, left, right), (y0, y1 - y0, bottom, top)] {
        if delta.abs() <= MIN_RUN {
            if start <= low || start >= high {
                return None;
            }
            continue;
        }
        let first = (low - start) / delta;
        let second = (high - start) / delta;
        enter = enter.max(first.min(second));
        leave = leave.min(first.max(second));
    }
    (leave - enter > MIN_RUN || (enter <= 0.0_f64 && leave >= 1.0_f64)).then_some((enter, leave))
}

pub(crate) fn apply(matrix: &Matrix, [x, y]: Point) -> Point {
    let [a, b, c, d, e, f] = *matrix;
    [x * a + y * c + e, x * b + y * d + f]
}

pub(crate) fn curve_point(from: Point, [x1, y1, x2, y2, x3, y3]: [f64; 6], at: f64) -> Point {
    let first = between(from, [x1, y1], at);
    let middle = between([x1, y1], [x2, y2], at);
    let last = between([x2, y2], [x3, y3], at);
    between(between(first, middle, at), between(middle, last, at), at)
}

fn overlaps(bounds: [f64; 4], target: [f64; 4]) -> bool {
    bounds[0] < target[2] && bounds[2] > target[0] && bounds[1] < target[3] && bounds[3] > target[1]
}

pub(crate) fn hull(points: &[Point]) -> [f64; 4] {
    points.iter().fold(
        [
            f64::INFINITY,
            f64::INFINITY,
            f64::NEG_INFINITY,
            f64::NEG_INFINITY,
        ],
        |[x0, y0, x1, y1], &[x, y]| [x0.min(x), y0.min(y), x1.max(x), y1.max(y)],
    )
}

pub(crate) fn mapped(matrix: &Matrix, shape: &[Point]) -> Vec<Point> {
    shape.iter().map(|point| apply(matrix, *point)).collect()
}

pub(crate) fn path_bounds(matrix: &Matrix, steps: &[Step]) -> [f64; 4] {
    let mut points: Vec<Point> = Vec::with_capacity(steps.len());
    for step in steps {
        match *step {
            Step::Close => {}
            Step::Curve([x1, y1, x2, y2, x3, y3]) => {
                points.extend([[x1, y1], [x2, y2], [x3, y3]]);
            }
            Step::Line(point) | Step::Move(point) => points.push(point),
            Step::Rect([x, y, width, height]) => points.extend([
                [x, y],
                [x + width, y],
                [x, y + height],
                [x + width, y + height],
            ]),
        }
    }
    hull(&mapped(matrix, &points))
}

fn exclude_outline(
    matrix: &Matrix,
    target: [f64; 4],
    start: Point,
    edges: &[Edge],
    closing: Option<Step>,
) -> Option<Vec<Step>> {
    let mut outline = Outline {
        changed: false,
        pending: false,
        steps: Vec::new(),
    };
    let mut from = start;
    for edge in edges {
        match *edge {
            Edge::Curve(controls) => {
                let [x1, y1, x2, y2, x3, y3] = controls;
                let mut flat: Vec<Point> = vec![from];
                if overlaps(
                    hull(&mapped(matrix, &[from, [x1, y1], [x2, y2], [x3, y3]])),
                    target,
                ) {
                    flat.extend((1..=CURVE_PIECES).map(|piece| {
                        curve_point(from, controls, f64::from(piece) / f64::from(CURVE_PIECES))
                    }));
                }
                if flat
                    .iter()
                    .zip(flat.iter().skip(1))
                    .any(|(first, second)| covered_run(matrix, target, *first, *second).is_some())
                {
                    outline.changed = true;
                    for (first, second) in flat.iter().zip(flat.iter().skip(1)) {
                        outline.line(matrix, target, *first, *second);
                    }
                } else {
                    outline.resume(from);
                    outline.steps.push(Step::Curve(controls));
                }
            }
            Edge::Line(to) => outline.line(matrix, target, from, to),
        }
        from = edge.end();
    }
    if edges.is_empty() {
        let [x, y] = apply(matrix, start);
        outline.changed = overlaps([x, y, x, y], target);
        if !outline.changed {
            outline.resume(start);
        }
    }
    if !outline.steps.is_empty() {
        outline.steps.extend(closing);
    }
    outline.changed.then_some(outline.steps)
}

pub(crate) fn exclude(matrix: &Matrix, subpath: &[Step], target: [f64; 4]) -> Option<Vec<Step>> {
    let mut steps = subpath.iter();
    let mut edges: Vec<Edge> = Vec::new();
    let mut closed = false;
    let start = match *steps.next()? {
        Step::Rect([x, y, width, height]) => {
            closed = true;
            edges.extend([
                Edge::Line([x + width, y]),
                Edge::Line([x + width, y + height]),
                Edge::Line([x, y + height]),
                Edge::Line([x, y]),
            ]);
            [x, y]
        }
        Step::Move(point) => point,
        Step::Close | Step::Curve(_) | Step::Line(_) => return None,
    };
    for step in steps {
        match *step {
            Step::Close => {
                closed = true;
                if edges
                    .last()
                    .is_some_and(|edge| !same_numbers(&edge.end(), &start))
                {
                    edges.push(Edge::Line(start));
                }
            }
            Step::Curve(controls) => edges.push(Edge::Curve(controls)),
            Step::Line(point) => edges.push(Edge::Line(point)),
            Step::Move(_) | Step::Rect(_) => {}
        }
    }
    exclude_outline(matrix, target, start, &edges, closed.then_some(Step::Close))
}

pub(crate) fn same_numbers(first: &[f64], second: &[f64]) -> bool {
    first
        .iter()
        .zip(second)
        .all(|(a, b)| a.to_bits() == b.to_bits())
}

pub(crate) fn subpaths(steps: &[Step]) -> Vec<Vec<Step>> {
    let mut parts: Vec<Vec<Step>> = Vec::new();
    let mut start = [0.0_f64; 2];
    let mut finished = true;
    for &step in steps {
        if let Step::Move([x, y]) | Step::Rect([x, y, _, _]) = step {
            start = [x, y];
            parts.push(vec![step]);
        } else {
            if finished {
                parts.push(vec![Step::Move(start)]);
            }
            if let Some(part) = parts.last_mut() {
                part.push(step);
            }
        }
        finished = matches!(step, Step::Close | Step::Rect(_));
    }
    parts
}

#[cfg(test)]
mod tests {
    use super::{Step, path_bounds, subpaths};

    const IDENTITY: [f64; 6] = [1.0, 0.0, 0.0, 1.0, 0.0, 0.0];
    const TARGET: [f64; 4] = [10.0, 10.0, 20.0, 20.0];

    fn exclude(matrix: &[f64; 6], steps: &[Step], target: [f64; 4]) -> Option<Vec<Step>> {
        let parts = subpaths(steps);
        let cut: Vec<Option<Vec<Step>>> = parts
            .iter()
            .map(|part| super::exclude(matrix, part, target))
            .collect();
        cut.iter().any(Option::is_some).then(|| {
            cut.into_iter()
                .zip(parts)
                .flat_map(|(rewritten, part)| rewritten.unwrap_or(part))
                .collect()
        })
    }

    #[test]
    fn keeps_paths_without_a_point_inside_the_target() {
        let around = [Step::Rect([0.0_f64, 0.0_f64, 100.0_f64, 100.0_f64])];
        let across = [
            Step::Move([0.0_f64, 15.0_f64]),
            Step::Line([40.0_f64, 15.0_f64]),
        ];
        let edge = [Step::Rect([10.0_f64, 10.0_f64, 10.0_f64, 10.0_f64])];
        for steps in [&around[..], &across, &edge] {
            assert_eq!(exclude(&IDENTITY, steps, TARGET), None);
        }
    }

    #[test]
    fn drops_a_subpath_inside_the_target_and_keeps_its_neighbour() {
        let outside = Step::Rect([30.0_f64, 30.0_f64, 5.0_f64, 5.0_f64]);
        let steps = [
            Step::Move([12.0_f64, 12.0_f64]),
            Step::Curve([13.0_f64, 19.0_f64, 17.0_f64, 19.0_f64, 18.0_f64, 12.0_f64]),
            Step::Close,
            outside,
        ];
        assert_eq!(exclude(&IDENTITY, &steps, TARGET), Some(vec![outside]));
    }

    #[test]
    fn cuts_a_shape_where_it_enters_the_target() {
        let steps = [
            Step::Move([0.0_f64, 15.0_f64]),
            Step::Line([13.0_f64, 15.0_f64]),
            Step::Line([13.0_f64, 40.0_f64]),
            Step::Close,
        ];
        let cut = exclude(&IDENTITY, &steps, TARGET).expect("altered path");
        assert_eq!(
            cut,
            vec![
                Step::Move([0.0_f64, 15.0_f64]),
                Step::Line([10.0_f64, 15.0_f64]),
                Step::Line([13.0_f64, 20.0_f64]),
                Step::Line([13.0_f64, 40.0_f64]),
                Step::Line([0.0_f64, 15.0_f64]),
                Step::Close,
            ]
        );
    }

    #[test]
    fn measures_curves_by_their_control_points() {
        let steps = [
            Step::Move([0.0_f64, 0.0_f64]),
            Step::Curve([5.0_f64, 30.0_f64, 15.0_f64, 30.0_f64, 20.0_f64, 0.0_f64]),
        ];
        assert_eq!(
            path_bounds(&IDENTITY, &steps),
            [0.0_f64, 0.0_f64, 20.0_f64, 30.0_f64]
        );
    }
}
