use crate::path::{Point, Step, apply, curve_point, path_bounds};
use signature_kit_pdf_core::display::Matrix;

const ANY_SHARE: f64 = 1e-3;
const FLAT_PIECES: u32 = 32;
const MAX_CORNERS: usize = 512;
const MIN_TURN: f64 = 1e-9;
const REACH: f64 = 1e7;

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) enum Sight {
    Hidden,
    Unclear,
    Visible,
}

#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Window {
    inner: Vec<Point>,
    outer: Vec<Point>,
}

impl Window {
    pub(crate) fn blur(&mut self) {
        self.inner.clear();
    }

    pub(crate) fn cut(&self, shape: &[Point]) -> Self {
        Self {
            inner: cut(&self.inner, shape),
            outer: cut(&self.outer, shape),
        }
    }

    pub(crate) fn everything() -> Self {
        Self::exactly(corners([-REACH, -REACH, REACH, REACH]))
    }

    pub(crate) fn exactly(shape: Vec<Point>) -> Self {
        Self {
            inner: shape.clone(),
            outer: shape,
        }
    }

    pub(crate) fn is_empty(&self) -> bool {
        area(&self.outer) <= 0.0_f64
    }

    pub(crate) fn mapped(&self, matrix: &Matrix) -> Self {
        Self {
            inner: mapped(matrix, &self.inner),
            outer: mapped(matrix, &self.outer),
        }
    }

    pub(crate) fn narrow(&self, matrix: &Matrix, steps: &[Step]) -> Self {
        outline(matrix, steps)
            .filter(|shape| is_convex(shape))
            .map_or_else(
                || Self {
                    inner: Vec::new(),
                    outer: cut(&self.outer, &corners(path_bounds(matrix, steps))),
                },
                |shape| self.cut(&shape),
            )
    }

    pub(crate) const fn nothing() -> Self {
        Self {
            inner: Vec::new(),
            outer: Vec::new(),
        }
    }

    pub(crate) fn sees(&self, region: &Self, share: f64) -> Sight {
        let least = area(&region.outer) * share;
        let is_enough = |shown: f64| shown > 0.0_f64 && shown >= least;
        if is_enough(area(&cut(&region.inner, &self.inner))) {
            Sight::Visible
        } else if is_enough(area(&cut(&region.outer, &self.outer))) {
            Sight::Unclear
        } else {
            Sight::Hidden
        }
    }

    pub(crate) fn shapes(&self) -> [&[Point]; 2] {
        [&self.outer, &self.inner]
    }

    pub(crate) fn sight(&self, region: &Self) -> Sight {
        self.sees(region, ANY_SHARE)
    }

    pub(crate) fn sight_of_all(&self, region: &Self) -> Sight {
        let whole = area(&region.inner);
        if whole > 0.0_f64 && area(&cut(&region.inner, &self.inner)) >= whole * 0.999_f64 {
            return Sight::Visible;
        }
        self.sight(region).min(Sight::Unclear)
    }

    pub(crate) fn unclear() -> Self {
        let mut window = Self::everything();
        window.blur();
        window
    }
}

fn area(shape: &[Point]) -> f64 {
    signed_area(shape).abs()
}

pub(crate) fn corners([x0, y0, x1, y1]: [f64; 4]) -> Vec<Point> {
    if x0 > x1 || y0 > y1 {
        return Vec::new();
    }
    vec![[x0, y0], [x1, y0], [x1, y1], [x0, y1]]
}

pub(crate) fn cut(subject: &[Point], clipper: &[Point]) -> Vec<Point> {
    let turn = signed_area(clipper);
    if subject.len() < 3 || turn.abs() <= 0.0_f64 {
        return Vec::new();
    }
    let mut kept = subject.to_vec();
    for (from, to) in edges(clipper) {
        let side = |point: Point| turn_of(from, to, point) * turn.signum();
        let mut next = Vec::with_capacity(kept.len().saturating_add(1));
        for (first, second) in edges(&kept) {
            let (here, there) = (side(first), side(second));
            if here >= 0.0_f64 {
                next.push(first);
            }
            if (here > 0.0_f64 && there < 0.0_f64) || (here < 0.0_f64 && there > 0.0_f64) {
                let at = here / (here - there);
                next.push([
                    first[0] + (second[0] - first[0]) * at,
                    first[1] + (second[1] - first[1]) * at,
                ]);
            }
        }
        kept = next;
    }
    kept
}

fn edges(shape: &[Point]) -> impl Iterator<Item = (Point, Point)> + '_ {
    shape
        .iter()
        .copied()
        .zip(shape.iter().copied().cycle().skip(1))
}

fn is_convex(shape: &[Point]) -> bool {
    let turns = shape
        .iter()
        .zip(shape.iter().cycle().skip(1))
        .zip(shape.iter().cycle().skip(2))
        .map(|((first, second), third)| turn_of(*first, *second, *third));
    let (mut left, mut right) = (false, false);
    for turn in turns {
        left |= turn > MIN_TURN;
        right |= turn < -MIN_TURN;
    }
    let reversals = |axis: usize| {
        let signs: Vec<f64> = edges(shape)
            .filter_map(|(from, to)| Some(to.get(axis)? - from.get(axis)?))
            .filter(|step| step.abs() > 0.0_f64)
            .map(f64::signum)
            .collect();
        signs
            .iter()
            .zip(signs.iter().cycle().skip(1))
            .filter(|(first, second)| *first * *second < 0.0_f64)
            .count()
    };
    shape.len() >= 3 && left != right && reversals(0) <= 2 && reversals(1) <= 2
}

pub(crate) fn mapped(matrix: &Matrix, shape: &[Point]) -> Vec<Point> {
    shape.iter().map(|point| apply(matrix, *point)).collect()
}

fn outline(matrix: &Matrix, steps: &[Step]) -> Option<Vec<Point>> {
    let mut shape: Vec<Point> = Vec::new();
    let mut from = [0.0_f64; 2];
    for (index, step) in steps.iter().enumerate() {
        match *step {
            Step::Rect([x, y, width, height]) if steps.len() == 1 => {
                shape.extend([
                    [x, y],
                    [x + width, y],
                    [x + width, y + height],
                    [x, y + height],
                ]);
            }
            Step::Move(point) if index == 0 => {
                shape.push(point);
                from = point;
            }
            Step::Line(point) => {
                shape.push(point);
                from = point;
            }
            Step::Curve(controls) => {
                shape.extend((1..=FLAT_PIECES).map(|piece| {
                    curve_point(from, controls, f64::from(piece) / f64::from(FLAT_PIECES))
                }));
                let [.., x, y] = controls;
                from = [x, y];
            }
            Step::Close if index.saturating_add(1) == steps.len() => {}
            Step::Close | Step::Move(_) | Step::Rect(_) => return None,
        }
        if shape.len() > MAX_CORNERS {
            return None;
        }
    }
    let mut placed = mapped(matrix, &shape);
    placed.dedup_by(|second, first| is_same(*second, *first));
    if let (Some(first), Some(last)) = (placed.first(), placed.last())
        && placed.len() > 1
        && is_same(*first, *last)
    {
        let _: Option<Point> = placed.pop();
    }
    Some(placed)
}

fn is_same([x0, y0]: Point, [x1, y1]: Point) -> bool {
    (x1 - x0).abs() <= 1e-9_f64 && (y1 - y0).abs() <= 1e-9_f64
}

fn signed_area(shape: &[Point]) -> f64 {
    let Some(&origin) = shape.first() else {
        return 0.0_f64;
    };
    edges(shape)
        .map(|(from, to)| turn_of(origin, from, to))
        .sum::<f64>()
        / 2.0_f64
}

fn turn_of([x0, y0]: Point, [x1, y1]: Point, [x2, y2]: Point) -> f64 {
    (x1 - x0) * (y2 - y0) - (y1 - y0) * (x2 - x0)
}

#[cfg(test)]
mod tests {
    use super::{Sight, Window, corners};
    use crate::path::Step;

    const IDENTITY: [f64; 6] = [1.0, 0.0, 0.0, 1.0, 0.0, 0.0];

    fn clipped(steps: &[Step]) -> Window {
        Window::everything().narrow(&IDENTITY, steps)
    }

    fn region(rect: [f64; 4]) -> Window {
        Window::exactly(corners(rect))
    }

    #[test]
    fn a_rectangular_clip_shows_or_hides_a_region() {
        let window = clipped(&[Step::Rect([0.0_f64, 0.0_f64, 400.0_f64, 100.0_f64])]);
        for (rect, expected) in [
            ([10.0_f64, 10.0_f64, 20.0_f64, 20.0_f64], Sight::Visible),
            ([10.0_f64, 90.0_f64, 20.0_f64, 120.0_f64], Sight::Visible),
            ([10.0_f64, 100.0_f64, 20.0_f64, 120.0_f64], Sight::Hidden),
        ] {
            assert_eq!(window.sight(&region(rect)), expected);
        }
        let straddling = region([10.0_f64, 90.0_f64, 20.0_f64, 120.0_f64]);
        assert_eq!(window.sight_of_all(&straddling), Sight::Unclear);
    }

    #[test]
    fn a_rotated_clip_is_followed_exactly() {
        let diamond = [
            Step::Move([50.0_f64, 0.0_f64]),
            Step::Line([100.0_f64, 50.0_f64]),
            Step::Line([50.0_f64, 100.0_f64]),
            Step::Line([0.0_f64, 50.0_f64]),
            Step::Close,
        ];
        let window = clipped(&diamond);
        assert_eq!(
            window.sight(&region([0.0_f64, 0.0_f64, 20.0_f64, 20.0_f64])),
            Sight::Hidden
        );
        assert_eq!(
            window.sight(&region([40.0_f64, 40.0_f64, 60.0_f64, 60.0_f64])),
            Sight::Visible
        );
    }

    #[test]
    fn a_convex_curved_clip_is_followed() {
        let pull = 27.6_f64;
        let circle = [
            Step::Move([100.0_f64, 50.0_f64]),
            Step::Curve([
                100.0_f64,
                50.0_f64 + pull,
                50.0_f64 + pull,
                100.0_f64,
                50.0_f64,
                100.0_f64,
            ]),
            Step::Curve([
                50.0_f64 - pull,
                100.0_f64,
                0.0_f64,
                50.0_f64 + pull,
                0.0_f64,
                50.0_f64,
            ]),
            Step::Curve([
                0.0_f64,
                50.0_f64 - pull,
                50.0_f64 - pull,
                0.0_f64,
                50.0_f64,
                0.0_f64,
            ]),
            Step::Curve([
                50.0_f64 + pull,
                0.0_f64,
                100.0_f64,
                50.0_f64 - pull,
                100.0_f64,
                50.0_f64,
            ]),
            Step::Close,
        ];
        let window = clipped(&circle);
        for (rect, expected) in [
            ([45.0_f64, 45.0_f64, 55.0_f64, 55.0_f64], Sight::Visible),
            ([0.0_f64, 0.0_f64, 5.0_f64, 5.0_f64], Sight::Hidden),
            ([14.0_f64, 14.0_f64, 14.5_f64, 14.5_f64], Sight::Hidden),
        ] {
            assert_eq!(window.sight(&region(rect)), expected, "{rect:?}");
        }
    }

    #[test]
    fn a_clip_with_several_outlines_is_never_called_visible() {
        let window = clipped(&[
            Step::Rect([0.0_f64, 0.0_f64, 10.0_f64, 10.0_f64]),
            Step::Rect([90.0_f64, 0.0_f64, 10.0_f64, 10.0_f64]),
        ]);
        assert_eq!(
            window.sight(&region([40.0_f64, 2.0_f64, 50.0_f64, 8.0_f64])),
            Sight::Unclear
        );
        assert_eq!(
            window.sight(&region([40.0_f64, 20.0_f64, 50.0_f64, 30.0_f64])),
            Sight::Hidden
        );
    }
}
