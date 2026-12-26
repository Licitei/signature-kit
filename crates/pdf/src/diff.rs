use alloc::borrow::Cow;
use alloc::rc::Rc;
use core::cmp::Ordering;
use core::mem;
use core::ops::Range;
use core::slice;
use core::str;
use std::collections::HashMap;

use crate::display::{
    DisplayList, Matrix, NO_BLOB, OP_BLEND, OP_CLIP, OP_DASH, OP_FILL, OP_FILL_COLOR,
    OP_FILL_GRADIENT, OP_GLYPH, OP_GLYPH_DEFINE, OP_IMAGE, OP_LINE_CAP, OP_LINE_JOIN,
    OP_LINE_WIDTH, OP_MITER, OP_PATH, OP_RESTORE, OP_SAVE, OP_SHADE, OP_STROKE, OP_STROKE_COLOR,
    OP_STROKE_GRADIENT, OP_TEXT, OP_TEXT_CLIP, OP_TRANSFORM, PaintOp, PathData, VERB_CLOSE,
    VERB_CUBIC, VERB_LINE, VERB_MOVE, VERB_QUAD, inverted, multiply,
};
use crate::document::{Document, Page, borrow_pages};
use crate::failure::{Failure, Outcome};
use crate::fingerprint::{Digest, Fingerprints, SharedStreams, StreamBytes};
use crate::gaps::{IncompleteReason, IncompleteReasons};
use crate::image::unmatte;
use crate::inspection::Limits;
use crate::layout::{TextOptions, opened_text};
use crate::num::{bounded, f64_to_usize, sort_total, unit_to_u8, usize_to_f64, widen};
use crate::photo::jpeg_pixels;
use crate::render::{RenderSession, RenderedPage, opened_render};
use crate::text::{apply, rows, spans, transformed_bounds};

const CAP_ROUND: u8 = 1;
const CAP_SQUARE: u8 = 2;
const CELL_SHIFT: u32 = 3;
const CELL_SIZE: usize = 1 << CELL_SHIFT;
const CURVE_STEPS: usize = 8;
const DISC: [(f64, f64); 12] = [
    (1.0, 0.0),
    (0.866, 0.5),
    (0.5, 0.866),
    (0.0, 1.0),
    (-0.5, 0.866),
    (-0.866, 0.5),
    (-1.0, 0.0),
    (-0.866, -0.5),
    (-0.5, -0.866),
    (0.0, -1.0),
    (0.5, -0.866),
    (0.866, -0.5),
];
const FLAT: f64 = 1e-9;
const GLYPH_CLIP: u8 = 4;
const GLYPH_FILL: u8 = 1;
const GLYPH_STROKE: u8 = 2;
const IDENTITY: Matrix = [1.0, 0.0, 0.0, 1.0, 0.0, 0.0];
const IMAGE_FLIP: Matrix = [1.0, 0.0, 0.0, -1.0, 0.0, 1.0];
const JOIN_MITER: u8 = 0;
const JOIN_ROUND: u8 = 1;
const MAX_RASTER_PIXELS: usize = 0x0100_0000;
const MAX_RENDER_SCALE: f64 = 16.0;
const MAX_SPLIT_EDITS: usize = 512;
const MAX_THIN_WORK: usize = 1 << 20;
const MIN_JOIN_GAP: f64 = 0.5;
const MIN_THICKNESS: f64 = 1e-4;
const RULE_EVENODD: u8 = 1;
const RULE_NONZERO: u8 = 0;
const TEXT_FILL: u8 = 16;

#[derive(Clone, Copy, Debug, PartialEq)]
#[expect(
    clippy::module_name_repetitions,
    reason = "the public diff API names its options struct explicitly"
)]
pub struct DiffOptions {
    pub check_visual: bool,
    pub pixel_tolerance: u8,
    pub render_scale: f64,
}

impl Default for DiffOptions {
    fn default() -> Self {
        Self {
            check_visual: true,
            pixel_tolerance: 12,
            render_scale: 1.0,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[expect(
    clippy::exhaustive_enums,
    reason = "the public diff API defines the closed set of text diff change kinds"
)]
#[expect(
    clippy::module_name_repetitions,
    reason = "the public diff API names its change kind explicitly"
)]
pub enum DiffChangeKind {
    Added,
    Modified,
    Removed,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TextDiffChange {
    pub has_numeric_change: bool,
    pub kind: DiffChangeKind,
    pub left_text: Option<String>,
    pub right_text: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[expect(
    clippy::exhaustive_enums,
    reason = "the public diff API defines the closed set of page diff statuses"
)]
pub enum PageDiffStatus {
    AddedPage,
    Identical,
    Incomplete,
    RemovedPage,
    TextAndVisualChanged,
    TextChanged,
    VisualOnlyChanged,
}

#[derive(Clone, Debug, PartialEq)]
#[expect(
    clippy::module_name_repetitions,
    reason = "the public diff API names its page diff struct explicitly"
)]
pub struct PageDiff {
    pub changed_regions: Vec<[f64; 4]>,
    pub incomplete_reasons: IncompleteReasons,
    pub page_index: u32,
    pub status: PageDiffStatus,
    pub text_changes: Vec<TextDiffChange>,
    pub visual_diff_ratio: f64,
}

#[derive(Clone, Debug, PartialEq)]
pub struct PdfDiffReport {
    pub identical: bool,
    pub incomplete_reasons: IncompleteReasons,
    pub left_pages: u32,
    pub pages: Vec<PageDiff>,
    pub right_pages: u32,
}

type NumericToken<'text> = (usize, &'static str, &'text str);
type Polyline = Vec<(f64, f64)>;

struct Subpath {
    closed: bool,
    points: Polyline,
}

impl Subpath {
    fn edges(&self) -> impl Iterator<Item = ((f64, f64), (f64, f64))> {
        let ends = self.points.iter().skip(1).chain(self.points.first());
        self.points.iter().copied().zip(ends.copied())
    }

    fn turning_levels(&self, levels: &mut Vec<f64>) {
        let mut heading = Ordering::Equal;
        for (start, end) in self.edges() {
            let ahead = end.1.total_cmp(&start.1);
            if (end.0 - start.0).abs() > 1.0_f64 && sample_row(start.1) == sample_row(end.1) {
                levels.extend([start.1, end.1]);
            }
            if ahead != Ordering::Equal && ahead != heading {
                levels.push(start.1);
                heading = ahead;
            }
        }
    }
}

#[derive(Clone, Copy)]
enum Detail {
    Contours,
    Edges,
}

#[derive(Clone, Copy)]
enum GradientLayout {
    Pattern,
    Shading,
}

#[derive(Clone, Copy)]
struct CellBox {
    max_x: usize,
    max_y: usize,
    min_x: usize,
    min_y: usize,
}

impl CellBox {
    fn join(self, other: Self) -> Self {
        Self {
            max_x: self.max_x.max(other.max_x),
            max_y: self.max_y.max(other.max_y),
            min_x: self.min_x.min(other.min_x),
            min_y: self.min_y.min(other.min_y),
        }
    }
}

#[derive(Default)]
struct Comparison {
    ratio: f64,
    reasons: IncompleteReasons,
    regions: Vec<[f64; 4]>,
    text_changes: Vec<TextDiffChange>,
}

struct Side<'side, 'data> {
    decoded: Fingerprints<'side, 'data>,
    document: &'side Document<'data>,
    encoded: Fingerprints<'side, 'data>,
    pages: &'side [(usize, &'side Page)],
    session: RenderSession,
}

struct Edge {
    bottom: (f64, f64),
    dir: i32,
    first: usize,
    last: usize,
    next: usize,
    top: (f64, f64),
}

impl Edge {
    fn at(&self, y: f64) -> f64 {
        let along = (y - self.top.1) / (self.bottom.1 - self.top.1);
        self.top.0 + (self.bottom.0 - self.top.0) * along
    }
}

struct Rows<'paint> {
    bounds: [usize; 4],
    crossings: Vec<(f64, i32)>,
    paint: &'paint mut dyn FnMut(usize, Range<usize>),
    row: usize,
    rule: u8,
    spans: Vec<(f64, i32)>,
}

impl Rows<'_> {
    fn cover(&mut self, active: &[&Edge], level: f64) {
        let row = f64_to_usize(level);
        if row != self.row {
            self.flush();
            self.row = row;
        }
        self.crossings.clear();
        self.crossings.extend(
            active
                .iter()
                .filter(|edge| edge.top.1 <= level && level < edge.bottom.1)
                .map(|edge| (edge.at(level), edge.dir)),
        );
        sort_total(&mut self.crossings, &|one, other| one.0.total_cmp(&other.0));
        let mut winding = 0_i32;
        for pair in self.crossings.windows(2) {
            let [from, to] = pair else {
                continue;
            };
            winding = if self.rule == RULE_EVENODD {
                winding ^ 1_i32
            } else {
                winding.saturating_add(from.1)
            };
            if winding != 0_i32 && to.0 - from.0 > MIN_THICKNESS {
                let end = f64_to_usize(to.0.ceil()).min(self.bounds[2]);
                self.spans
                    .push((from.0, i32::try_from(end).unwrap_or(i32::MAX)));
            }
        }
    }

    fn flush(&mut self) {
        sort_total(&mut self.spans, &|one, other| one.0.total_cmp(&other.0));
        let mut painted = self.bounds[0];
        for (left, right) in self.spans.drain(..) {
            let start = f64_to_usize(left.floor()).max(painted);
            let end = usize::try_from(right).unwrap_or(0);
            if start < end {
                (self.paint)(self.row, start..end);
                painted = end;
            }
        }
    }
}

struct ImageDraw {
    alpha: u8,
    blob: u32,
    height: u32,
    jpeg: bool,
    mask: u32,
    mask_height: u32,
    mask_jpeg: bool,
    mask_width: u32,
    matte: Option<[u8; 3]>,
    width: u32,
}

struct Texture<'blobs> {
    channels: usize,
    height: usize,
    samples: Cow<'blobs, [u8]>,
    width: usize,
}

impl Texture<'_> {
    fn texel(&self, (across, down): (f64, f64)) -> Option<[u8; 4]> {
        let column =
            f64_to_usize(across * usize_to_f64(self.width)).min(self.width.checked_sub(1)?);
        let row = f64_to_usize(down * usize_to_f64(self.height)).min(self.height.checked_sub(1)?);
        let start = row
            .checked_mul(self.width)?
            .checked_add(column)?
            .checked_mul(self.channels)?;
        match *self.samples.get(start..start.checked_add(self.channels)?)? {
            [gray] => Some([gray, gray, gray, 255]),
            [red, green, blue] => Some([red, green, blue, 255]),
            [red, green, blue, alpha] => Some([red, green, blue, alpha]),
            _ => None,
        }
    }
}

struct Viewport {
    height: usize,
    inverse: Matrix,
    transform: Matrix,
    width: usize,
}

struct Canvas {
    height: usize,
    pixels: Vec<[u8; 4]>,
    width: usize,
}

impl Canvas {
    fn new(width: usize, height: usize) -> Self {
        Self {
            height,
            pixels: vec![[255_u8; 4]; width.saturating_mul(height)],
            width,
        }
    }

    fn paint(&mut self, px: usize, py: usize, color: [u8; 4], brush: &Brush<'_>) {
        if color[3] == 0 || !brush.clip.covers(px, py) {
            return;
        }
        let offset = py.saturating_mul(self.width).saturating_add(px);
        let Some(target) = self.pixels.get_mut(offset) else {
            return;
        };
        if color[3] == 255 {
            *target = color;
            return;
        }
        let cover = u16::from(color[3]);
        for (below, above) in target.iter_mut().zip(color).take(3) {
            *below =
                div_255(u16::from(above).saturating_mul(cover).saturating_add(
                    u16::from(*below).saturating_mul(255_u16.saturating_sub(cover)),
                ));
        }
    }

    fn row(&self, py: usize) -> &[[u8; 4]] {
        let start = py.saturating_mul(self.width);
        self.pixels
            .get(start..start.saturating_add(self.width))
            .unwrap_or_default()
    }
}

struct GradientPaint {
    coords: [f64; 6],
    extend_end: bool,
    extend_start: bool,
    matrix: Matrix,
    radial: bool,
    stops: Vec<(f64, [u8; 4])>,
}

impl GradientPaint {
    fn axial_position(&self, x: f64, y: f64) -> Option<f64> {
        let [x0, y0, x1, y1, ..] = self.coords;
        let (dx, dy) = (x1 - x0, y1 - y0);
        let length_squared = dx * dx + dy * dy;
        let position = ((x - x0) * dx + (y - y0) * dy) / length_squared;
        (length_squared > 0.0_f64 && self.extends_to(position)).then_some(position)
    }

    fn extends_to(&self, position: f64) -> bool {
        (position >= 0.0_f64 || self.extend_start) && (position <= 1.0_f64 || self.extend_end)
    }

    fn radial_position(&self, x: f64, y: f64) -> Option<f64> {
        let [x0, y0, r0, x1, y1, r1] = self.coords;
        let (dx, dy, dr) = (x1 - x0, y1 - y0, r1 - r0);
        let (px, py) = (x - x0, y - y0);
        let square = dx * dx + dy * dy - dr * dr;
        let half_linear = px * dx + py * dy + r0 * dr;
        let constant = px * px + py * py - r0 * r0;
        let roots = if square.abs() <= FLAT {
            [constant / (2.0_f64 * half_linear), f64::NAN]
        } else {
            let product = square * constant;
            let root = (half_linear * half_linear - product).sqrt();
            [(half_linear + root) / square, (half_linear - root) / square]
        };
        roots
            .into_iter()
            .filter(|&position| r0 + position * dr >= 0.0_f64 && self.extends_to(position))
            .reduce(f64::max)
    }

    fn sample_at(&self, position: f64) -> [u8; 4] {
        let mut previous: Option<(f64, [u8; 4])> = None;
        for &(offset, color) in &self.stops {
            if position <= offset {
                let Some((start, from)) = previous else {
                    return color;
                };
                let span = offset - start;
                if span <= 0.0_f64 {
                    return color;
                }
                let along = (position - start) / span;
                return [
                    mix(from[0], color[0], along),
                    mix(from[1], color[1], along),
                    mix(from[2], color[2], along),
                    mix(from[3], color[3], along),
                ];
            }
            previous = Some((offset, color));
        }
        previous.map_or([0, 0, 0, 255], |(_, color)| color)
    }

    fn sample_device(&self, px: f64, py: f64, inverse: &Matrix) -> [u8; 4] {
        let (x, y) = apply(inverse, px, py);
        let position = if self.radial {
            self.radial_position(x, y)
        } else {
            self.axial_position(x, y)
        };
        position.map_or([0; 4], |found| self.sample_at(found))
    }
}

#[derive(Clone)]
struct Clip {
    bounds: [usize; 4],
    shape: Option<Rc<ClipShape>>,
}

struct ClipShape {
    bounds: [usize; 4],
    inside: Vec<u8>,
}

impl Clip {
    fn covers(&self, px: usize, py: usize) -> bool {
        let [x0, y0, x1, y1] = self.bounds;
        (x0..x1).contains(&px)
            && (y0..y1).contains(&py)
            && self.shape.as_ref().is_none_or(|shape| shape.covers(px, py))
    }

    fn intersect(&self, subpaths: &[Subpath], rule: u8) -> (Self, bool) {
        let covered = extent(subpaths);
        let bounds = device_bounds(covered, self.bounds);
        let thinnest = (covered[2] - covered[0]).min(covered[3] - covered[1]);
        if self.shape.is_none() && thinnest > MIN_THICKNESS && is_axis_aligned(subpaths) {
            let clip = Self {
                bounds,
                shape: None,
            };
            return (clip, true);
        }
        let [x0, y0, x1, y1] = bounds;
        let stride = x1.saturating_sub(x0).div_ceil(8);
        let mut shape = ClipShape {
            bounds,
            inside: vec![0; stride.saturating_mul(y1.saturating_sub(y0))],
        };
        let resolved = scan_fill(subpaths, rule, bounds, Detail::Edges, &mut |py, span| {
            for px in span.filter(|&px| self.covers(px, py)) {
                let (index, bit) = shape.locate(px, py);
                if let Some(cell) = shape.inside.get_mut(index) {
                    *cell |= bit;
                }
            }
        });
        let clip = Self {
            bounds,
            shape: Some(Rc::new(shape)),
        };
        (clip, resolved)
    }
}

impl ClipShape {
    fn covers(&self, px: usize, py: usize) -> bool {
        let (index, bit) = self.locate(px, py);
        self.inside.get(index).is_some_and(|cell| cell & bit != 0)
    }

    const fn locate(&self, px: usize, py: usize) -> (usize, u8) {
        let [x0, y0, x1, _] = self.bounds;
        let column = px.saturating_sub(x0);
        let index = py
            .saturating_sub(y0)
            .saturating_mul(x1.saturating_sub(x0).div_ceil(8))
            .saturating_add(column >> 3_u32);
        (index, 1_u8 << (column & 7))
    }
}

struct Brush<'paint> {
    clip: &'paint Clip,
    color: [u8; 4],
    gradient: Option<(&'paint GradientPaint, Matrix)>,
}

impl Brush<'_> {
    fn color_at(&self, px: usize, py: usize) -> [u8; 4] {
        self.gradient
            .as_ref()
            .map_or(self.color, |(paint, inverse)| {
                paint.sample_device(
                    usize_to_f64(px) + 0.5_f64,
                    usize_to_f64(py) + 0.5_f64,
                    inverse,
                )
            })
    }
}

#[derive(Clone, Copy)]
struct StrokeStyle {
    cap: u8,
    join: u8,
    miter: f64,
    width: f64,
}

struct Stroker<'style> {
    device: &'style Matrix,
    half: f64,
    shapes: Vec<Subpath>,
    style: &'style StrokeStyle,
}

impl StrokeStyle {
    fn outline(&self, subpaths: &[Subpath], device: &Matrix) -> Vec<Subpath> {
        let mut stroker = Stroker {
            device,
            half: self.width * 0.5_f64,
            shapes: Vec::new(),
            style: self,
        };
        for subpath in subpaths {
            stroker.stroke(subpath);
        }
        stroker.shapes
    }
}

impl Stroker<'_> {
    fn dot(&mut self, (x, y): (f64, f64)) {
        let half = self.half;
        self.shape(&DISC.map(|(across, up)| (x + across * half, y + up * half)));
    }

    #[inline(never)]
    fn shape(&mut self, points: &[(f64, f64)]) {
        self.shapes.push(Subpath {
            closed: true,
            points: points
                .iter()
                .map(|&(x, y)| apply(self.device, x, y))
                .collect(),
        });
    }

    fn stroke(&mut self, subpath: &Subpath) {
        let (half, style) = (self.half, self.style);
        let mut segments: Vec<Segment> = subpath
            .points
            .windows(2)
            .filter_map(|pair| Segment::new(pair, half, self.device))
            .collect();
        if segments.is_empty() {
            if let Some(&(x, y)) = subpath.points.get(1) {
                match style.cap {
                    CAP_ROUND if half <= 0.0_f64 => {
                        let (px, py) = apply(self.device, x, y);
                        self.shapes.push(Subpath {
                            closed: true,
                            points: DISC
                                .map(|(across, up)| (px + across * 0.5_f64, py + up * 0.5_f64))
                                .to_vec(),
                        });
                    }
                    CAP_ROUND => self.dot((x, y)),
                    CAP_SQUARE => self.shape(&[
                        (x - half, y - half),
                        (x + half, y - half),
                        (x + half, y + half),
                        (x - half, y + half),
                    ]),
                    _ => {}
                }
            }
            return;
        }
        let next = segments
            .iter()
            .skip(1)
            .chain(segments.first().filter(|_| subpath.closed));
        for (from, to) in segments.iter().zip(next) {
            let turn = (from.normal.0 - to.normal.0, from.normal.1 - to.normal.1);
            let gap = device_length(self.device, turn);
            if gap < MIN_JOIN_GAP {
                continue;
            }
            if style.join == JOIN_ROUND {
                self.dot(from.end);
            } else {
                self.shape(&from.join(to, half, style.miter, style.join));
            }
        }
        if !subpath.closed && style.cap == CAP_ROUND {
            let ends = [
                segments.first().map(|segment| segment.start),
                segments.last().map(|segment| segment.end),
            ];
            for at in ends.into_iter().flatten() {
                self.dot(at);
            }
        }
        if !subpath.closed && style.cap == CAP_SQUARE {
            if let Some(segment) = segments.first_mut() {
                segment.start.0 -= segment.normal.1;
                segment.start.1 += segment.normal.0;
            }
            if let Some(segment) = segments.last_mut() {
                segment.end.0 += segment.normal.1;
                segment.end.1 -= segment.normal.0;
            }
        }
        for segment in &segments {
            self.shape(&segment.body());
        }
    }
}

struct Segment {
    edge: (f64, f64),
    end: (f64, f64),
    normal: (f64, f64),
    start: (f64, f64),
}

impl Segment {
    const fn body(&self) -> [(f64, f64); 4] {
        let (nx, ny) = self.edge;
        [
            (self.start.0 - nx, self.start.1 - ny),
            (self.end.0 - nx, self.end.1 - ny),
            (self.end.0 + nx, self.end.1 + ny),
            (self.start.0 + nx, self.start.1 + ny),
        ]
    }

    fn join(&self, next: &Self, half: f64, miter: f64, join: u8) -> [(f64, f64); 4] {
        let (x, y) = self.end;
        let turn = self.normal.0 * next.normal.1 - self.normal.1 * next.normal.0;
        let (first, second, side) = if turn > 0.0_f64 {
            (self.normal, next.normal, -1.0_f64)
        } else {
            (next.normal, self.normal, 1.0_f64)
        };
        let corner = |(nx, ny): (f64, f64)| (x + side * nx, y + side * ny);
        let area = half * half;
        let reach = 1.0_f64 + (first.0 * second.0 + first.1 * second.1) / area;
        let tip = if join == JOIN_MITER && reach * miter * miter >= 2.0_f64 {
            ((first.0 + second.0) / reach, (first.1 + second.1) / reach)
        } else {
            second
        };
        [(x, y), corner(first), corner(tip), corner(second)]
    }

    fn new(pair: &[(f64, f64)], half: f64, device: &Matrix) -> Option<Self> {
        let &[start, end] = pair else {
            return None;
        };
        let along = (end.0 - start.0, end.1 - start.1);
        let length = device_length(&IDENTITY, along);
        let [a, b, c, d, _, _] = *device;
        let thinnest = 0.5_f64 * device_length(device, along) / (length * (a * d - b * c).abs());
        let across = |reach: f64| (-along.1 * reach / length, along.0 * reach / length);
        (length > 1e-6_f64).then(|| Self {
            edge: across(half.max(thinnest)),
            end,
            normal: across(half),
            start,
        })
    }
}

#[derive(Clone)]
struct PaintState {
    clip: Clip,
    ctm: Matrix,
    fill_color: [u8; 4],
    fill_gradient: Option<Rc<GradientPaint>>,
    stroke: StrokeStyle,
    stroke_color: [u8; 4],
    stroke_gradient: Option<Rc<GradientPaint>>,
}

impl PaintState {
    fn brush(&self, op: PaintOp, base: &Matrix) -> Brush<'_> {
        let (color, gradient) = match op {
            PaintOp::Fill => (self.fill_color, &self.fill_gradient),
            PaintOp::Stroke => (self.stroke_color, &self.stroke_gradient),
        };
        Brush {
            clip: &self.clip,
            color,
            gradient: gradient.as_deref().and_then(|paint| {
                inverted(&multiply(&paint.matrix, base), 0.0_f64).map(|inverse| (paint, inverse))
            }),
        }
    }
}

impl<'side, 'data> Side<'side, 'data> {
    fn draw(
        &mut self,
        index: usize,
        options: DiffOptions,
        limits: &Limits,
    ) -> Outcome<Option<RenderedPage>> {
        let rendered = opened_render(
            self.document,
            self.selected(index),
            options.render_scale,
            limits,
            &mut self.session,
        )?;
        Ok(rendered.into_iter().next())
    }

    fn lines(&self, index: usize, limits: &Limits) -> Outcome<Vec<String>> {
        let options = TextOptions {
            drop_running: false,
            markdown: false,
            merge_across_pages: false,
        };
        let texts = opened_text(self.document, self.selected(index), limits, options)?;
        Ok(normalized_lines(texts.first()))
    }

    fn new(
        document: &'side Document<'data>,
        pages: &'side [(usize, &'side Page)],
        shared: &'side SharedStreams<'data>,
    ) -> Self {
        Self {
            decoded: Fingerprints::new(document, shared, StreamBytes::Decoded),
            document,
            encoded: Fingerprints::new(document, shared, StreamBytes::Encoded),
            pages,
            session: RenderSession::default(),
        }
    }

    fn selected(&self, index: usize) -> &'side [(usize, &'side Page)] {
        self.pages.get(index..=index).unwrap_or_default()
    }

    fn take_marks(&mut self) -> IncompleteReasons {
        let marks = self.document.take_marks();
        if !marks.is_empty() {
            self.session.clear();
        }
        marks
    }
}

struct OpReader<'ops> {
    data: &'ops [u8],
    pos: usize,
}

impl<'ops> OpReader<'ops> {
    fn f32(&mut self) -> Option<f64> {
        let bytes: [u8; 4] = self.take(4)?.try_into().ok()?;
        Some(f64::from(f32::from_le_bytes(bytes)))
    }

    fn gradient(&mut self, layout: GradientLayout) -> Option<GradientPaint> {
        let flags = self.u8()?;
        let coords = self.matrix()?;
        let matrix = match layout {
            GradientLayout::Pattern => self.matrix()?,
            GradientLayout::Shading => IDENTITY,
        };
        let count = widen(self.u32()?);
        let mut stops = Vec::with_capacity(count.min(256));
        for _ in 0..count {
            let offset = self.f32()?;
            let color: [u8; 4] = self.take(4)?.try_into().ok()?;
            stops.push((
                if offset.is_finite() {
                    bounded(offset, 0.0_f64, 1.0_f64)
                } else {
                    0.0_f64
                },
                color,
            ));
        }
        Some(GradientPaint {
            coords,
            extend_end: (flags & 4) != 0,
            extend_start: (flags & 2) != 0,
            matrix,
            radial: (flags & 1) != 0,
            stops,
        })
    }

    fn image(&mut self) -> Option<ImageDraw> {
        let flags = self.u8()?;
        Some(ImageDraw {
            jpeg: (flags & 1) != 0,
            mask_jpeg: (flags & 2) != 0,
            alpha: self.u8()?,
            blob: self.u32()?,
            width: self.u32()?,
            height: self.u32()?,
            mask: self.u32()?,
            mask_width: self.u32()?,
            mask_height: self.u32()?,
            matte: {
                let [red, green, blue, _] = self.rgba()?;
                (flags & 4 != 0).then_some([red, green, blue])
            },
        })
    }

    fn matrix(&mut self) -> Option<Matrix> {
        let mut out = [0.0_f64; 6];
        for slot in &mut out {
            *slot = self.f32()?;
        }
        Some(out)
    }

    fn path(&mut self) -> Option<PathData> {
        let verb_count = widen(self.u32()?);
        let verbs = self.take(verb_count)?.to_vec();
        let coord_count = widen(self.u32()?);
        let coord_bytes = self.take(coord_count.checked_mul(4)?)?;
        let mut coords = Vec::with_capacity(coord_count);
        for &chunk in coord_bytes.as_chunks::<4>().0 {
            coords.push(f32::from_le_bytes(chunk));
        }
        Some(PathData { coords, verbs })
    }

    fn rgba(&mut self) -> Option<[u8; 4]> {
        self.take(4)?.try_into().ok()
    }

    fn take(&mut self, len: usize) -> Option<&'ops [u8]> {
        let end = self.pos.checked_add(len)?;
        let slice = self.data.get(self.pos..end)?;
        self.pos = end;
        Some(slice)
    }

    fn u32(&mut self) -> Option<u32> {
        let bytes: [u8; 4] = self.take(4)?.try_into().ok()?;
        Some(u32::from_le_bytes(bytes))
    }

    fn u8(&mut self) -> Option<u8> {
        let byte = self.data.get(self.pos).copied()?;
        self.pos = self.pos.saturating_add(1);
        Some(byte)
    }
}

struct Rasterizer<'blobs> {
    blobs: &'blobs [Vec<u8>],
    canvas: Canvas,
    current_path: PathData,
    glyphs: HashMap<u32, PathData>,
    last_jpeg: Option<(u32, Rc<Texture<'blobs>>)>,
    marks: IncompleteReasons,
    pending_text_clip: Option<Vec<Subpath>>,
    stack: Vec<PaintState>,
    state: PaintState,
    transform: Matrix,
}

impl<'blobs> Rasterizer<'blobs> {
    fn clip(&mut self, subpaths: &[Subpath], rule: u8) {
        let (clip, resolved) = self.state.clip.intersect(subpaths, rule);
        self.state.clip = clip;
        if !resolved {
            self.mark(IncompleteReason::Resolution);
        }
    }

    fn execute_op(&mut self, code: u8, reader: &mut OpReader<'_>) -> Option<()> {
        let device = multiply(&self.state.ctm, &self.transform);
        match code {
            OP_SAVE => self.stack.push(self.state.clone()),
            OP_RESTORE => {
                if let Some(previous) = self.stack.pop() {
                    self.state = previous;
                }
            }
            OP_TRANSFORM => self.state.ctm = reader.matrix()?,
            OP_PATH => self.current_path = reader.path()?,
            OP_FILL => {
                let outline = flatten_path(&self.current_path, &device);
                self.fill(&outline, reader.u8()?, PaintOp::Fill, Detail::Edges);
            }
            OP_STROKE => {
                let line = flatten_path(&self.current_path, &IDENTITY);
                let outline = self.state.stroke.outline(&line, &device);
                self.fill(&outline, RULE_NONZERO, PaintOp::Stroke, Detail::Contours);
            }
            OP_CLIP => {
                let outline = flatten_path(&self.current_path, &device);
                self.clip(&outline, reader.u8()?);
            }
            OP_FILL_COLOR => {
                self.state.fill_color = reader.rgba()?;
                self.state.fill_gradient = None;
            }
            OP_STROKE_COLOR => {
                self.state.stroke_color = reader.rgba()?;
                self.state.stroke_gradient = None;
            }
            OP_LINE_WIDTH => {
                let width = reader.f32()?;
                if width.is_finite() && width >= 0.0_f64 {
                    self.state.stroke.width = width;
                }
            }
            OP_LINE_CAP => self.state.stroke.cap = reader.u8()?,
            OP_LINE_JOIN => self.state.stroke.join = reader.u8()?,
            OP_BLEND => {
                let _: u8 = reader.u8()?;
            }
            OP_MITER => self.state.stroke.miter = reader.f32()?.max(1.0_f64),
            OP_DASH => {
                let lengths = widen(reader.u32()?);
                let _: &[u8] = reader.take(lengths.checked_add(1)?.checked_mul(4)?)?;
            }
            OP_GLYPH_DEFINE => {
                let id = reader.u32()?;
                drop(self.glyphs.insert(id, reader.path()?));
            }
            OP_GLYPH => self.paint_glyph(reader, &device)?,
            OP_TEXT_CLIP => {
                if let Some(outlines) = self.pending_text_clip.take() {
                    self.clip(&outlines, RULE_NONZERO);
                }
            }
            OP_TEXT => self.paint_text(reader, &device)?,
            OP_IMAGE => {
                let image = reader.image()?;
                self.paint_image(&image, &device);
            }
            OP_SHADE => {
                let shading = reader.gradient(GradientLayout::Shading)?;
                self.paint_shade(&shading, &device);
            }
            OP_FILL_GRADIENT => {
                self.state.fill_gradient = Some(Rc::new(reader.gradient(GradientLayout::Pattern)?));
            }
            OP_STROKE_GRADIENT => {
                self.state.stroke_gradient =
                    Some(Rc::new(reader.gradient(GradientLayout::Pattern)?));
            }
            _ => return None,
        }
        Some(())
    }

    fn fill(&mut self, subpaths: &[Subpath], rule: u8, op: PaintOp, detail: Detail) {
        let brush = self.state.brush(op, &self.transform);
        let canvas = &mut self.canvas;
        let resolved = scan_fill(
            subpaths,
            rule,
            brush.clip.bounds,
            detail,
            &mut |py, span| {
                for px in span {
                    canvas.paint(px, py, brush.color_at(px, py), &brush);
                }
            },
        );
        if !resolved {
            self.mark(IncompleteReason::Resolution);
        }
    }

    fn jpeg(&mut self, id: u32) -> Option<Rc<Texture<'blobs>>> {
        if let Some((cached, texture)) = &self.last_jpeg
            && *cached == id
        {
            return Some(Rc::clone(texture));
        }
        let encoded = self.blobs.get(widen(id))?;
        let Ok(decoded) = jpeg_pixels(encoded, [0, 0], [0, u32::MAX]) else {
            self.mark(IncompleteReason::Image);
            return None;
        };
        let texture = Rc::new(Texture {
            channels: usize::from(decoded.channels),
            height: widen(decoded.height),
            samples: Cow::Owned(decoded.samples),
            width: widen(decoded.width),
        });
        self.last_jpeg = Some((id, Rc::clone(&texture)));
        Some(texture)
    }

    const fn mark(&mut self, reason: IncompleteReason) {
        self.marks = self.marks.union(IncompleteReasons::of(reason));
    }

    fn new(blobs: &'blobs [Vec<u8>], viewport: &Viewport) -> Self {
        Self {
            blobs,
            canvas: Canvas::new(viewport.width, viewport.height),
            current_path: PathData::default(),
            glyphs: HashMap::new(),
            last_jpeg: None,
            marks: IncompleteReasons::default(),
            pending_text_clip: None,
            stack: Vec::new(),
            state: PaintState {
                clip: Clip {
                    bounds: [0, 0, viewport.width, viewport.height],
                    shape: None,
                },
                ctm: IDENTITY,
                fill_color: [0, 0, 0, 255],
                fill_gradient: None,
                stroke: StrokeStyle {
                    cap: 0,
                    join: JOIN_MITER,
                    miter: 10.0,
                    width: 1.0,
                },
                stroke_color: [0, 0, 0, 255],
                stroke_gradient: None,
            },
            transform: viewport.transform,
        }
    }

    fn paint_glyph(&mut self, reader: &mut OpReader<'_>, device: &Matrix) -> Option<()> {
        let (modes, id, local) = (reader.u8()?, reader.u32()?, reader.matrix()?);
        let Some(path) = self.glyphs.get(&id) else {
            return Some(());
        };
        let outline = flatten_path(path, &multiply(&local, device));
        let line = ((modes & GLYPH_STROKE) != 0).then(|| flatten_path(path, &local));
        if (modes & GLYPH_FILL) != 0 {
            self.fill(&outline, RULE_NONZERO, PaintOp::Fill, Detail::Contours);
        }
        if let Some(stroke) = line {
            let stroked = self.state.stroke.outline(&stroke, device);
            self.fill(&stroked, RULE_NONZERO, PaintOp::Stroke, Detail::Contours);
        }
        if (modes & GLYPH_CLIP) != 0 {
            self.pending_text_clip
                .get_or_insert_default()
                .extend(outline);
        }
        Some(())
    }

    fn paint_image(&mut self, image: &ImageDraw, device: &Matrix) {
        let texture = if image.jpeg {
            self.jpeg(image.blob)
        } else {
            raw_texture(self.blobs, image.blob, 4, image.width, image.height)
        };
        let Some(pixels) = texture else {
            return;
        };
        let mask = if image.mask_jpeg {
            self.jpeg(image.mask)
        } else {
            raw_texture(
                self.blobs,
                image.mask,
                1,
                image.mask_width,
                image.mask_height,
            )
        };
        let placement = multiply(&IMAGE_FLIP, device);
        let Some(inverse) = inverted(&placement, 0.0_f64) else {
            return;
        };
        let [x0, y0, x1, y1] = device_bounds(
            transformed_bounds(&placement, 0.0_f64, 0.0_f64, 1.0_f64, 1.0_f64),
            self.state.clip.bounds,
        );
        let brush = Brush {
            clip: &self.state.clip,
            color: [0; 4],
            gradient: None,
        };
        let [a, b, c, d, _, _] = inverse;
        let [across, down] = [a.abs() + c.abs(), b.abs() + d.abs()].map(|step| {
            let reach = 0.5_f64 * step.max(1.0_f64);
            0.5_f64 - reach..0.5_f64 + reach
        });
        for py in y0..y1 {
            for px in x0..x1 {
                let at = apply(
                    &inverse,
                    usize_to_f64(px) + 0.5_f64,
                    usize_to_f64(py) + 0.5_f64,
                );
                if !across.contains(&at.0) || !down.contains(&at.1) {
                    continue;
                }
                let Some(mut color) = pixels.texel(at) else {
                    continue;
                };
                let cover = mask
                    .as_ref()
                    .and_then(|found| found.texel(at))
                    .map_or(255, |[level, ..]| level);
                if [cover, image.alpha] != [255; 2] {
                    if let Some(matte) = image.matte {
                        unmatte(&mut color, matte, u32::from(cover));
                    }
                    for level in [cover, image.alpha] {
                        color[3] = div_255(u16::from(color[3]).saturating_mul(u16::from(level)));
                    }
                }
                self.canvas.paint(px, py, color, &brush);
            }
        }
    }

    fn paint_shade(&mut self, shading: &GradientPaint, device: &Matrix) {
        let Some(inverse) = inverted(device, 0.0_f64) else {
            return;
        };
        let brush = Brush {
            clip: &self.state.clip,
            color: [0; 4],
            gradient: Some((shading, inverse)),
        };
        let [x0, y0, x1, y1] = brush.clip.bounds;
        for py in y0..y1 {
            for px in x0..x1 {
                self.canvas.paint(px, py, brush.color_at(px, py), &brush);
            }
        }
    }

    fn paint_text(&mut self, reader: &mut OpReader<'_>, device: &Matrix) -> Option<()> {
        let (flags, local, width) = (reader.u8()?, reader.matrix()?, reader.f32()?);
        let len = widen(reader.u32()?);
        let text = str::from_utf8(reader.take(len)?).unwrap_or_default();
        let op = if flags & TEXT_FILL == 0 {
            PaintOp::Stroke
        } else {
            PaintOp::Fill
        };
        let brush = self.state.brush(op, &self.transform);
        draw_fallback_text(
            &mut self.canvas,
            text,
            width,
            &multiply(&local, device),
            &brush,
        );
        Some(())
    }
}

fn is_axis_aligned(subpaths: &[Subpath]) -> bool {
    let [subpath] = subpaths else {
        return false;
    };
    let corners = match subpath.points.as_slice() {
        [corners @ .., last] if corners.len() == 4 && corners.first() == Some(last) => corners,
        corners => corners,
    };
    let [p0, p1, p2, p3] = corners else {
        return false;
    };
    let level = |a: &(f64, f64), b: &(f64, f64)| (a.1 - b.1).abs() <= FLAT;
    let upright = |a: &(f64, f64), b: &(f64, f64)| (a.0 - b.0).abs() <= FLAT;
    (level(p0, p1) && upright(p1, p2) && level(p2, p3) && upright(p3, p0))
        || (upright(p0, p1) && level(p1, p2) && upright(p2, p3) && level(p3, p0))
}

fn sample_row(y: f64) -> usize {
    f64_to_usize((y - 0.5_f64).ceil())
}

fn scan_fill(
    subpaths: &[Subpath],
    rule: u8,
    bounds: [usize; 4],
    detail: Detail,
    paint: &mut dyn FnMut(usize, Range<usize>),
) -> bool {
    let levels = thin_levels(subpaths, bounds, detail);
    let banded = |row: usize| {
        let found = levels.partition_point(|level| sample_row(*level) < row);
        levels.get(found).map(|level| sample_row(*level)) == Some(row)
    };
    let mut edges: Vec<Edge> = Vec::new();
    let mut rows = bounds[3]..bounds[1];
    for subpath in subpaths {
        for (start, end) in subpath.edges() {
            let (dir, top, bottom) = if start.1 < end.1 {
                (1_i32, start, end)
            } else {
                (-1_i32, end, start)
            };
            let (from, to) = (sample_row(top.1), sample_row(bottom.1));
            let seen = from != to || (top.1 < bottom.1 && banded(from));
            let (first, last) = (from.max(bounds[1]), to.min(bounds[3]));
            if seen && first <= last && (top.0 + bottom.0 + top.1 + bottom.1).is_finite() {
                rows = rows.start.min(first)..rows.end.max(last.saturating_add(1));
                edges.push(Edge {
                    bottom,
                    dir,
                    first,
                    last,
                    next: usize::MAX,
                    top,
                });
            }
        }
    }
    let mut heads = vec![usize::MAX; rows.len()];
    for (index, edge) in edges.iter_mut().enumerate() {
        if let Some(head) = heads.get_mut(edge.first.saturating_sub(rows.start)) {
            edge.next = mem::replace(head, index);
        }
    }
    let mut output = Rows {
        bounds,
        crossings: Vec::new(),
        paint,
        row: 0,
        rule,
        spans: Vec::new(),
    };
    let mut work = MAX_THIN_WORK;
    let mut thin = levels.iter().peekable();
    let mut active: Vec<&Edge> = Vec::new();
    for (row, head) in rows.zip(heads) {
        active.retain(|edge| row <= edge.last);
        let mut arriving = edges.get(head);
        while let Some(edge) = arriving {
            active.push(edge);
            arriving = edges.get(edge.next);
        }
        while let Some(&level) = thin.next_if(|level| sample_row(**level) <= row) {
            work = work.saturating_sub(active.len());
            if work > 0 {
                output.cover(&active, level);
            }
        }
        if row < bounds[3] {
            output.cover(&active, usize_to_f64(row) + 0.5_f64);
        }
    }
    output.flush();
    work > 0
}

fn thin_levels(subpaths: &[Subpath], bounds: [usize; 4], detail: Detail) -> Vec<f64> {
    let mut turns: Vec<f64> = Vec::new();
    for subpath in subpaths {
        match detail {
            Detail::Contours => {
                let [_, above, _, below] = extent(slice::from_ref(subpath));
                if sample_row(above) == sample_row(below) {
                    turns.extend([above, below]);
                }
            }
            Detail::Edges => subpath.turning_levels(&mut turns),
        }
    }
    let (top, bottom) = (usize_to_f64(bounds[1]), usize_to_f64(bounds[3]));
    for turn in &mut turns {
        *turn = turn.max(top).min(bottom);
    }
    sort_total(&mut turns, &f64::total_cmp);
    let mut levels = Vec::new();
    for pair in turns.windows(2) {
        if let &[above, below] = pair
            && below - above > MIN_THICKNESS
            && sample_row(above) == sample_row(below)
        {
            levels.push(f64::midpoint(above, below));
        }
    }
    levels
}

fn device_length(matrix: &Matrix, (dx, dy): (f64, f64)) -> f64 {
    let [a, b, c, d, _, _] = *matrix;
    let (x, y) = (a * dx + c * dy, b * dx + d * dy);
    (x * x + y * y).sqrt()
}

fn device_bounds([min_x, min_y, max_x, max_y]: [f64; 4], clip: [usize; 4]) -> [usize; 4] {
    let x0 = f64_to_usize(min_x.floor()).clamp(clip[0], clip[2]);
    let y0 = f64_to_usize(min_y.floor()).clamp(clip[1], clip[3]);
    [
        x0,
        y0,
        f64_to_usize(max_x.ceil()).clamp(x0, clip[2]),
        f64_to_usize(max_y.ceil()).clamp(y0, clip[3]),
    ]
}

fn extent(subpaths: &[Subpath]) -> [f64; 4] {
    subpaths.iter().flat_map(|subpath| &subpath.points).fold(
        [
            f64::INFINITY,
            f64::INFINITY,
            f64::NEG_INFINITY,
            f64::NEG_INFINITY,
        ],
        |[x0, y0, x1, y1], &(x, y)| [x0.min(x), y0.min(y), x1.max(x), y1.max(y)],
    )
}

#[expect(
    clippy::module_name_repetitions,
    reason = "diff_pdfs is the explicit top-level public API"
)]
pub fn diff_pdfs(
    left: &[u8],
    right: &[u8],
    options: &DiffOptions,
    limits: &Limits,
) -> Outcome<PdfDiffReport> {
    if options.check_visual
        && (!options.render_scale.is_finite()
            || options.render_scale <= 0.0_f64
            || options.render_scale > MAX_RENDER_SCALE)
    {
        return Err(Failure::request("diff render_scale out of range"));
    }
    let left_doc = Document::open(left, limits)?;
    let right_doc = Document::open(right, limits)?;
    let left_entries: Vec<(usize, Page)> = left_doc.pages()?.into_iter().enumerate().collect();
    let right_entries: Vec<(usize, Page)> = right_doc.pages()?.into_iter().enumerate().collect();
    let left_borrowed = borrow_pages(&left_entries);
    let right_borrowed = borrow_pages(&right_entries);
    let total = left_entries.len().max(right_entries.len());
    let shared = SharedStreams::default();
    let mut left_side = Side::new(&left_doc, &left_borrowed, &shared);
    let mut right_side = Side::new(&right_doc, &right_borrowed, &shared);
    let mut incomplete_reasons = IncompleteReasons::default();
    let mut pages = Vec::with_capacity(total);
    let same_file = left == right;
    for index in 0..total {
        let compared = if same_file {
            Comparison::default()
        } else {
            compare_pages(&mut left_side, &mut right_side, index, *options, limits)?
        };
        let same = (
            compared.text_changes.is_empty(),
            compared.regions.is_empty(),
            compared.reasons.is_empty(),
        );
        incomplete_reasons = incomplete_reasons.union(compared.reasons);
        pages.push(PageDiff {
            changed_regions: compared.regions,
            incomplete_reasons: compared.reasons,
            page_index: u32::try_from(index).map_err(|_err| Failure::page_out_of_range())?,
            status: match same {
                _ if index >= left_entries.len() => PageDiffStatus::AddedPage,
                _ if index >= right_entries.len() => PageDiffStatus::RemovedPage,
                (true, true, true) => PageDiffStatus::Identical,
                (true, true, false) => PageDiffStatus::Incomplete,
                (false, true, _) => PageDiffStatus::TextChanged,
                (true, false, _) => PageDiffStatus::VisualOnlyChanged,
                (false, false, _) => PageDiffStatus::TextAndVisualChanged,
            },
            text_changes: compared.text_changes,
            visual_diff_ratio: compared.ratio,
        });
    }

    Ok(PdfDiffReport {
        identical: pages
            .iter()
            .all(|page| page.status == PageDiffStatus::Identical),
        incomplete_reasons,
        left_pages: u32::try_from(left_entries.len())
            .map_err(|_err| Failure::page_out_of_range())?,
        pages,
        right_pages: u32::try_from(right_entries.len())
            .map_err(|_err| Failure::page_out_of_range())?,
    })
}

fn compare_pages(
    left: &mut Side<'_, '_>,
    right: &mut Side<'_, '_>,
    index: usize,
    options: DiffOptions,
    limits: &Limits,
) -> Outcome<Comparison> {
    let only = match (left.pages.get(index), right.pages.get(index)) {
        (Some(&(_, before)), Some(&(_, after))) => {
            if same_print(left.encoded.page(before), right.encoded.page(after)) {
                return Ok(Comparison::default());
            }
            None
        }
        (one, other) => one.or(other),
    };
    let mut compared = Comparison::default();
    let _: [IncompleteReasons; 2] = [left.take_marks(), right.take_marks()];
    let text_changes = diff_lines(&left.lines(index, limits)?, &right.lines(index, limits)?);
    if let Some((_, page)) = only {
        if options.check_visual {
            compared.ratio = 1.0_f64;
            compared.regions = vec![page.info().crop_box];
        }
    } else {
        if options.check_visual
            && let Some(before) = left.draw(index, options, limits)?
            && let Some(after) = right.draw(index, options, limits)?
        {
            compared = compare_drawings(&before, &after, options);
        }
        let marks = left.take_marks().union(right.take_marks());
        compared.reasons = compared.reasons.union(marks);
        if text_changes.is_empty()
            && compared.regions.is_empty()
            && !compared.reasons.is_empty()
            && let (Some(&(_, before)), Some(&(_, after))) =
                (left.pages.get(index), right.pages.get(index))
            && same_print(left.decoded.page(before), right.decoded.page(after))
        {
            return Ok(Comparison::default());
        }
    }
    compared.text_changes = text_changes;
    Ok(compared)
}

fn same_print(left: Option<Digest>, right: Option<Digest>) -> bool {
    left.is_some() && left == right
}

fn normalized_lines(text: Option<&String>) -> Vec<String> {
    let mut lines = Vec::new();
    for line in text.into_iter().flat_map(|page| page.lines()) {
        let words: Vec<&str> = line.split_whitespace().collect();
        if !words.is_empty() {
            lines.push(words.join(" "));
        }
    }
    lines
}

fn diff_lines(left: &[String], right: &[String]) -> Vec<TextDiffChange> {
    let (left_kept, right_kept) = kept_lines(left, right);
    let mut changes = Vec::new();
    let mut left_lines = left.iter().zip(left_kept);
    let mut right_lines = right.iter().zip(right_kept);
    loop {
        let removed: Vec<&str> = changed_run(&mut left_lines);
        let added: Vec<&str> = changed_run(&mut right_lines);
        push_hunk(&removed, &added, &mut changes);
        if left_lines.len() == 0 && right_lines.len() == 0 {
            return changes;
        }
    }
}

fn changed_run<'line, I>(lines: &mut I) -> Vec<&'line str>
where
    I: Iterator<Item = (&'line String, bool)>,
{
    lines
        .take_while(|&(_, kept)| !kept)
        .map(|(line, _)| line.as_str())
        .collect()
}

fn kept_lines(left: &[String], right: &[String]) -> (Vec<bool>, Vec<bool>) {
    let lines: Vec<&String> = left.iter().chain(right).collect();
    let mut kept = vec![false; lines.len()];
    let mut order: Vec<usize> = (0..lines.len()).collect();
    sort_total(&mut order, &|&one, &other| {
        lines.get(one).cmp(&lines.get(other))
    });
    let mut kinds: Vec<Option<usize>> = vec![None; lines.len()];
    for alike in order.chunk_by(|&one, &other| lines.get(one) == lines.get(other)) {
        let on_left = alike.iter().filter(|&&index| index < left.len()).count();
        if on_left == 0 || on_left == alike.len() {
            continue;
        }
        for &index in alike {
            if let Some(kind) = kinds.get_mut(index) {
                *kind = alike.first().copied();
            }
        }
    }
    let shared = |range: Range<usize>| -> Vec<(usize, usize)> {
        range
            .filter_map(|index| Some((index, (*kinds.get(index)?)?)))
            .collect()
    };
    let rows = shared(0..left.len());
    let cols = shared(left.len()..lines.len());
    let same = |row: usize, col: usize| -> bool {
        rows.get(row).map(|&(_, kind)| kind) == cols.get(col).map(|&(_, kind)| kind)
    };
    let mut keep = |row: usize, col: usize| {
        for &(index, _) in [rows.get(row), cols.get(col)].into_iter().flatten() {
            if let Some(flag) = kept.get_mut(index) {
                *flag = true;
            }
        }
    };
    let mut boxes = vec![(0..rows.len(), 0..cols.len())];
    while let Some((mut across, mut down)) = boxes.pop() {
        while !across.is_empty() && !down.is_empty() && same(across.start, down.start) {
            keep(across.start, down.start);
            across.start = across.start.saturating_add(1);
            down.start = down.start.saturating_add(1);
        }
        while !across.is_empty()
            && !down.is_empty()
            && same(across.end.saturating_sub(1), down.end.saturating_sub(1))
        {
            across.end = across.end.saturating_sub(1);
            down.end = down.end.saturating_sub(1);
            keep(across.end, down.end);
        }
        if across.is_empty() || down.is_empty() {
            continue;
        }
        let (row, col) = split_box(across.len(), down.len(), &|x, y| {
            same(across.start.saturating_add(x), down.start.saturating_add(y))
        });
        let middle_row = across.start.saturating_add(row);
        let middle_col = down.start.saturating_add(col);
        boxes.push((across.start..middle_row, down.start..middle_col));
        boxes.push((middle_row..across.end, middle_col..down.end));
    }
    let right_kept = kept.split_off(left.len());
    (kept, right_kept)
}

fn split_box(width: usize, height: usize, same: &dyn Fn(usize, usize) -> bool) -> (usize, usize) {
    let last = width.saturating_add(height);
    let inside = |x: usize, diagonal: usize| -> Option<usize> {
        let y = x.saturating_add(height).checked_sub(diagonal)?;
        (x <= width && y <= height).then_some(y)
    };
    let reach = |from: usize, edits: usize| {
        let low = from
            .checked_sub(edits)
            .unwrap_or_else(|| edits.saturating_sub(from) & 1);
        let over = from.saturating_add(edits).saturating_sub(last);
        let high = if over == 0 {
            from.saturating_add(edits)
        } else {
            last.saturating_sub(over & 1)
        };
        (low..=high).step_by(2)
    };
    let mut start: Vec<Option<usize>> = vec![None; last.saturating_add(1)];
    if let Some(slot) = start.get_mut(height) {
        *slot = Some(0);
    }
    let mut reached = [start.clone(), start];
    let at = |found: &[Option<usize>], diagonal: Option<usize>| -> Option<usize> {
        found.get(diagonal?).copied().flatten()
    };
    let mirrored = |x: usize, y: usize| (width.saturating_sub(x), height.saturating_sub(y));
    for (edits, backwards) in
        (1..=MAX_SPLIT_EDITS).flat_map(|edits| [(edits, false), (edits, true)])
    {
        let [forward, backward] = &mut reached;
        let (own, other) = if backwards {
            (backward, forward)
        } else {
            (forward, backward)
        };
        for diagonal in reach(height, edits) {
            let inserted = at(own, diagonal.checked_add(1));
            let deleted = at(own, diagonal.checked_sub(1)).and_then(|x| x.checked_add(1));
            let Some((mut x, mut y)) = [inserted, deleted]
                .into_iter()
                .flatten()
                .filter_map(|x| Some((x, inside(x, diagonal)?)))
                .max()
            else {
                continue;
            };
            while x < width && y < height {
                let (row, col) = if backwards {
                    mirrored(x.saturating_add(1), y.saturating_add(1))
                } else {
                    (x, y)
                };
                if !same(row, col) {
                    break;
                }
                x = x.saturating_add(1);
                y = y.saturating_add(1);
            }
            let facing = at(other, last.checked_sub(diagonal));
            if facing.is_some_and(|far| far.saturating_add(x) >= width) {
                return if backwards { mirrored(x, y) } else { (x, y) };
            }
            if let Some(slot) = own.get_mut(diagonal) {
                *slot = Some(x);
            }
        }
    }
    let [forward, _] = &reached;
    forward
        .iter()
        .enumerate()
        .filter_map(|(diagonal, x)| Some(((*x)?, inside((*x)?, diagonal)?)))
        .max_by_key(|&(x, y)| x.saturating_add(y))
        .unwrap_or((width, 0))
}

fn push_hunk(removed: &[&str], added: &[&str], output: &mut Vec<TextDiffChange>) {
    for index in 0..removed.len().max(added.len()) {
        let left = removed.get(index).copied();
        let right = added.get(index).copied();
        if left == right {
            continue;
        }
        output.push(TextDiffChange {
            has_numeric_change: has_numeric_delta(left, right),
            kind: match (left, right) {
                (Some(_), Some(_)) => DiffChangeKind::Modified,
                (Some(_), None) => DiffChangeKind::Removed,
                (None, _) => DiffChangeKind::Added,
            },
            left_text: left.map(str::to_owned),
            right_text: right.map(str::to_owned),
        });
    }
}

fn has_numeric_delta(left: Option<&str>, right: Option<&str>) -> bool {
    left.map_or_else(Vec::new, numeric_tokens) != right.map_or_else(Vec::new, numeric_tokens)
}

fn currency(text: &str) -> Option<&'static str> {
    [
        "US$", "USD", "BRL", "EUR", "R$", "U$", "$", "\u{20ac}", "\u{00a3}",
    ]
    .into_iter()
    .find(|symbol| text.starts_with(symbol))
}

fn split_sign(text: &str) -> (&'static str, &str) {
    text.strip_prefix(['-', '\u{2212}']).map_or_else(
        || ("", text.strip_prefix('+').unwrap_or(text)),
        |rest| ("-", rest),
    )
}

fn starts_with_digit(text: &str) -> bool {
    text.starts_with(|ch: char| ch.is_ascii_digit())
}

const fn is_numeric_separator(ch: char) -> bool {
    matches!(ch, '.' | ',' | '/' | '-' | ':')
}

fn numeric_token(text: &str, previous: char) -> Option<(NumericToken<'_>, &str)> {
    let inside_word = previous.is_alphanumeric();
    let (outer_sign, unsigned) = if inside_word {
        ("", text)
    } else {
        split_sign(text)
    };
    let leading = currency(unsigned)
        .filter(|symbol| !(inside_word && symbol.starts_with(char::is_alphabetic)));
    let (inner_sign, digits) = leading.map_or(("", unsigned), |symbol| {
        split_sign(
            unsigned
                .get(symbol.len()..)
                .unwrap_or_default()
                .trim_start(),
        )
    });
    if !starts_with_digit(digits) {
        return None;
    }
    let (number, rest) = scan_numeric_run(digits);
    let trailing = leading
        .is_none()
        .then(|| {
            let unit = rest.trim_start();
            let symbol = currency(unit)?;
            let after = unit.get(symbol.len()..)?;
            (!after.starts_with(char::is_alphanumeric)
                && !starts_with_digit(split_sign(after.trim_start()).1))
            .then_some((symbol, after))
        })
        .flatten();
    let unit = leading.or_else(|| trailing.map(|(symbol, _)| symbol));
    Some((
        (
            outer_sign.len().saturating_add(inner_sign.len()),
            unit.unwrap_or_default(),
            number,
        ),
        trailing.map_or(rest, |(_, after)| after),
    ))
}

fn numeric_tokens(text: &str) -> Vec<NumericToken<'_>> {
    let mut tokens = Vec::new();
    let mut rest = text;
    let mut previous = ' ';
    while let Some(first) = rest.chars().next() {
        if let Some((token, after)) = numeric_token(rest, previous) {
            tokens.push(token);
            rest = after;
            previous = '0';
        } else {
            rest = rest.get(first.len_utf8()..).unwrap_or_default();
            previous = first;
        }
    }
    tokens
}

fn scan_numeric_run(text: &str) -> (&str, &str) {
    let mut end = 0_usize;
    let mut iter = text.char_indices().peekable();
    while let Some((index, ch)) = iter.next() {
        let continues = ch.is_ascii_digit()
            || (is_numeric_separator(ch)
                && iter
                    .peek()
                    .is_some_and(|&(_, next_ch)| next_ch.is_ascii_digit()));
        if continues || ch == '%' {
            end = index.saturating_add(ch.len_utf8());
        }
        if !continues {
            break;
        }
    }
    text.split_at_checked(end).unwrap_or((text, ""))
}

#[inline(never)]
fn mix(from: u8, to: u8, along: f64) -> u8 {
    let (low, high) = (f64::from(from), f64::from(to));
    unit_to_u8((low + (high - low) * along) / 255.0_f64)
}

fn div_255(value: u16) -> u8 {
    let biased = u32::from(value).saturating_add(128);
    let rounded = biased.saturating_add(biased >> 8_u32) >> 8_u32;
    u8::try_from(rounded.min(255)).unwrap_or(255)
}

fn displayed_size(page: &RenderedPage) -> (f64, f64) {
    let [x0, y0, x1, y1] = page.view;
    let width = (x1 - x0).abs().max(1.0_f64);
    let height = (y1 - y0).abs().max(1.0_f64);
    if page.rotate.rem_euclid(180) == 0_i32 {
        (width, height)
    } else {
        (height, width)
    }
}

fn compute_viewport(page: &RenderedPage, scale: f64) -> Viewport {
    let [x0, y0, x1, y1] = page.view;
    let (width, height) = displayed_size(page);
    let transform: Matrix = match page.rotate.rem_euclid(360) {
        90_i32 => [0.0, scale, scale, 0.0, -y0 * scale, -x0 * scale],
        180_i32 => [-scale, 0.0, 0.0, scale, x1 * scale, -y0 * scale],
        270_i32 => [0.0, -scale, -scale, 0.0, y1 * scale, x1 * scale],
        _ => [scale, 0.0, 0.0, -scale, -x0 * scale, y1 * scale],
    };
    Viewport {
        height: f64_to_usize((height * scale).ceil()).max(1),
        inverse: inverted(&transform, 0.0_f64).unwrap_or(IDENTITY),
        transform,
        width: f64_to_usize((width * scale).ceil()).max(1),
    }
}

fn raw_texture(
    blobs: &[Vec<u8>],
    id: u32,
    channels: usize,
    width: u32,
    height: u32,
) -> Option<Rc<Texture<'_>>> {
    Some(Rc::new(Texture {
        channels,
        height: widen(height),
        samples: Cow::Borrowed(blobs.get(widen(id)).filter(|_| id != NO_BLOB)?),
        width: widen(width),
    }))
}

fn flatten_path(path: &PathData, matrix: &Matrix) -> Vec<Subpath> {
    let mut subpaths: Vec<Subpath> = Vec::new();
    let mut current: Polyline = Vec::with_capacity(path.coords.len().saturating_mul(2));
    let mut cursor = 0_usize;
    let mut pen = (0.0_f64, 0.0_f64);
    let mut start = (0.0_f64, 0.0_f64);
    let mut next_coord = || -> Option<f64> {
        let value = path.coords.get(cursor).copied()?;
        cursor = cursor.saturating_add(1);
        Some(f64::from(value))
    };

    for &verb in &path.verbs {
        match verb {
            VERB_MOVE => {
                if !current.is_empty() {
                    subpaths.push(Subpath {
                        closed: false,
                        points: current.clone(),
                    });
                    current.clear();
                }
                let (Some(x), Some(y)) = (next_coord(), next_coord()) else {
                    break;
                };
                pen = apply(matrix, x, y);
                start = pen;
                current.push(pen);
            }
            VERB_LINE => {
                let (Some(x), Some(y)) = (next_coord(), next_coord()) else {
                    break;
                };
                pen = apply(matrix, x, y);
                current.push(pen);
            }
            VERB_QUAD | VERB_CUBIC => {
                let (Some(x1), Some(y1), Some(x2), Some(y2)) =
                    (next_coord(), next_coord(), next_coord(), next_coord())
                else {
                    break;
                };
                let p0 = pen;
                let mut p1 = apply(matrix, x1, y1);
                let mut p2 = apply(matrix, x2, y2);
                if verb == VERB_CUBIC {
                    let (Some(x3), Some(y3)) = (next_coord(), next_coord()) else {
                        break;
                    };
                    pen = apply(matrix, x3, y3);
                } else {
                    let control = p1;
                    let toward = |end: f64, middle: f64| (end + 2.0_f64 * middle) / 3.0_f64;
                    pen = p2;
                    p1 = (toward(p0.0, control.0), toward(p0.1, control.1));
                    p2 = (toward(pen.0, control.0), toward(pen.1, control.1));
                }
                for step in 1..=CURVE_STEPS {
                    let frac = usize_to_f64(step) / usize_to_f64(CURVE_STEPS);
                    let inv = 1.0_f64 - frac;
                    let weights = [
                        inv * inv * inv,
                        3.0_f64 * inv * inv * frac,
                        3.0_f64 * inv * frac * frac,
                        frac * frac * frac,
                    ];
                    let at = |points: [f64; 4]| -> f64 {
                        weights
                            .iter()
                            .zip(points)
                            .map(|(weight, point)| weight * point)
                            .sum()
                    };
                    current.push((at([p0.0, p1.0, p2.0, pen.0]), at([p0.1, p1.1, p2.1, pen.1])));
                }
            }
            VERB_CLOSE => {
                if !current.is_empty() {
                    current.push(start);
                    subpaths.push(Subpath {
                        closed: true,
                        points: current.clone(),
                    });
                    current.clear();
                }
                pen = start;
            }
            _ => break,
        }
    }
    if !current.is_empty() {
        subpaths.push(Subpath {
            closed: false,
            points: current,
        });
    }
    subpaths
}

fn glyph_bitmap(ch: char) -> [u8; 7] {
    let code = u32::from(ch).wrapping_mul(0x9e37_79b1);
    [0_u32, 5, 10, 15, 20, 25, 30]
        .map(|shift| u8::try_from((code >> shift) & 0x1f).unwrap_or_default())
}

fn draw_fallback_text(
    canvas: &mut Canvas,
    text: &str,
    width: f64,
    matrix: &Matrix,
    brush: &Brush<'_>,
) {
    let count = text.chars().count();
    if count == 0 {
        return;
    }
    let total_w = if width.is_finite() && width > 0.0_f64 {
        width
    } else {
        usize_to_f64(count) * 0.55_f64
    };
    let cell_w = total_w / usize_to_f64(count);
    let glyph_w = cell_w * 0.84_f64;
    let dot_w = glyph_w / 5.0_f64;
    let dot_h = 0.72_f64 / 7.0_f64;
    let upright = matrix[0] * matrix[1] == 0.0_f64 && matrix[2] * matrix[3] == 0.0_f64;
    let longest_run = if upright { 5 } else { 1 };

    for (char_idx, ch) in text.chars().enumerate() {
        if ch.is_whitespace() {
            continue;
        }
        let bitmap = glyph_bitmap(ch);
        let base_u = usize_to_f64(char_idx) * cell_w;
        for (row_idx, &row_bits) in bitmap.iter().enumerate() {
            if row_bits == 0 {
                continue;
            }
            let v_top = 0.72_f64 - usize_to_f64(row_idx) * dot_h;
            let row = rows(matrix, v_top - dot_h, v_top);
            let mut dots = row_bits << 3_u32;
            while dots != 0 {
                let col = dots.leading_zeros();
                let run = dots.unbounded_shl(col).leading_ones().min(longest_run);
                dots &= u8::MAX.unbounded_shr(col.saturating_add(run));
                let u0 = base_u + f64::from(col) * dot_w;
                let u1 = u0 + f64::from(run) * dot_w;
                let dot = spans(matrix, u0, u1, row);
                let [_, _, max_x, max_y] = dot;
                let clip = brush.clip.bounds;
                if max_x <= usize_to_f64(clip[0]) || max_y <= usize_to_f64(clip[1]) {
                    continue;
                }
                let [x0, y0, x1, y1] = device_bounds(dot, clip);
                for py in y0..y1.max(y0.saturating_add(1)) {
                    for px in x0..x1.max(x0.saturating_add(1)) {
                        canvas.paint(px, py, brush.color_at(px, py), brush);
                    }
                }
            }
        }
    }
}

fn rasterize_display_list(list: &DisplayList, viewport: &Viewport) -> (Canvas, IncompleteReasons) {
    let mut raster = Rasterizer::new(&list.blobs, viewport);
    let mut reader = OpReader {
        data: &list.ops,
        pos: 0,
    };
    while let Some(code) = reader.u8() {
        if raster.execute_op(code, &mut reader).is_none() {
            raster.mark(IncompleteReason::Content);
            break;
        }
    }
    (raster.canvas, raster.marks)
}

fn exact_rect(left: [f64; 4], right: [f64; 4]) -> bool {
    left.iter()
        .zip(right.iter())
        .all(|(lhs, rhs)| lhs.to_bits() == rhs.to_bits())
}

fn compare_drawings(left: &RenderedPage, right: &RenderedPage, options: DiffOptions) -> Comparison {
    if exact_rect(left.view, right.view)
        && left.rotate == right.rotate
        && left.list.ops == right.list.ops
        && left.list.blobs == right.list.blobs
    {
        return Comparison::default();
    }
    let (left_width, left_height) = displayed_size(left);
    let (right_width, right_height) = displayed_size(right);
    let width = left_width.max(right_width);
    let height = left_height.max(right_height);
    let most = (usize_to_f64(MAX_RASTER_PIXELS) / (width * height)).sqrt();
    let scale = options.render_scale.min(most);
    let left_viewport = compute_viewport(left, scale);
    let right_viewport = compute_viewport(right, scale);
    let limits = transformed_bounds(
        &left_viewport.inverse,
        0.0_f64,
        0.0_f64,
        width * scale,
        height * scale,
    );
    let (left_canvas, left_marks) = rasterize_display_list(&left.list, &left_viewport);
    let (right_canvas, right_marks) = rasterize_display_list(&right.list, &right_viewport);
    let mut reasons = left_marks.union(right_marks);
    if most < options.render_scale {
        reasons = reasons.union(IncompleteReasons::of(IncompleteReason::Resolution));
    }
    let (ratio, regions) = diff_canvases(
        &left_canvas,
        &right_canvas,
        &|cluster| pixel_box_to_pdf_rect(cluster, &left_viewport.inverse, limits),
        options.pixel_tolerance,
    );
    Comparison {
        ratio,
        reasons,
        regions,
        text_changes: Vec::new(),
    }
}

fn diff_canvases(
    left: &Canvas,
    right: &Canvas,
    to_region: &dyn Fn(CellBox) -> [f64; 4],
    tolerance: u8,
) -> (f64, Vec<[f64; 4]>) {
    let width = left.width.max(right.width);
    let height = left.height.max(right.height);
    let area = |across: usize, down: usize| across.saturating_mul(down);
    let shared = area(left.width.min(right.width), left.height.min(right.height));
    let total_pixels = area(left.width, left.height)
        .saturating_add(area(right.width, right.height))
        .saturating_sub(shared);
    let grid_w = width.div_ceil(CELL_SIZE);
    let grid_h = height.div_ceil(CELL_SIZE);
    let mut cells: Vec<Option<CellBox>> = vec![None; grid_w.saturating_mul(grid_h)];
    let mut changed_pixels = 0_usize;

    for py in 0..height {
        let (before, after) = (left.row(py), right.row(py));
        if before == after {
            continue;
        }
        let cy = py >> CELL_SHIFT;
        for px in 0..width {
            let changed = match (before.get(px), after.get(px)) {
                (Some(lpx), Some(rpx)) => {
                    let delta = lpx[0]
                        .abs_diff(rpx[0])
                        .max(lpx[1].abs_diff(rpx[1]))
                        .max(lpx[2].abs_diff(rpx[2]))
                        .max(lpx[3].abs_diff(rpx[3]));
                    delta > tolerance
                }
                (None, None) => false,
                _ => true,
            };
            if !changed {
                continue;
            }
            changed_pixels = changed_pixels.saturating_add(1);
            let cx = px >> CELL_SHIFT;
            let cell_idx = cy.saturating_mul(grid_w).saturating_add(cx);
            if let Some(slot) = cells.get_mut(cell_idx) {
                let pixel = CellBox {
                    max_x: px,
                    max_y: py,
                    min_x: px,
                    min_y: py,
                };
                *slot = Some(slot.map_or(pixel, |known| known.join(pixel)));
            }
        }
    }

    if changed_pixels == 0 {
        return (0.0_f64, Vec::new());
    }

    let ratio = usize_to_f64(changed_pixels) / usize_to_f64(total_pixels);
    let mut regions = cluster_changed_cells(&mut cells, grid_w, to_region);
    sort_total(&mut regions, &|lhs, rhs| {
        let by_y = rhs[3].total_cmp(&lhs[3]);
        if by_y == Ordering::Equal {
            lhs[0].total_cmp(&rhs[0])
        } else {
            by_y
        }
    });
    (ratio, regions)
}

fn cluster_changed_cells(
    cells: &mut [Option<CellBox>],
    grid_w: usize,
    to_region: &dyn Fn(CellBox) -> [f64; 4],
) -> Vec<[f64; 4]> {
    let mut regions: Vec<[f64; 4]> = Vec::new();
    let mut waiting: Vec<usize> = Vec::new();
    for start in 0..cells.len() {
        let mut cluster: Option<CellBox> = None;
        waiting.push(start);
        while let Some(index) = waiting.pop() {
            let Some(found) = cells.get_mut(index).and_then(Option::take) else {
                continue;
            };
            cluster = Some(cluster.map_or(found, |known| known.join(found)));
            let column = index.checked_rem(grid_w).unwrap_or(0);
            let columns = column.saturating_sub(1)..column.saturating_add(2).min(grid_w);
            let row = index.saturating_sub(column);
            let near = [row.checked_sub(grid_w), Some(row), row.checked_add(grid_w)];
            for first in near.into_iter().flatten() {
                waiting.extend(columns.clone().map(|across| first.saturating_add(across)));
            }
        }
        regions.extend(cluster.map(to_region));
    }
    regions
}

fn pixel_box_to_pdf_rect(cluster: CellBox, inverse: &Matrix, limits: [f64; 4]) -> [f64; 4] {
    let [left, top, right, bottom] = [
        usize_to_f64(cluster.min_x),
        usize_to_f64(cluster.min_y),
        usize_to_f64(cluster.max_x.saturating_add(1)),
        usize_to_f64(cluster.max_y.saturating_add(1)),
    ];
    let [x0, y0, x1, y1] = transformed_bounds(inverse, left, top, right, bottom);
    [
        x0.max(limits[0]),
        y0.max(limits[1]),
        x1.min(limits[2]),
        y1.min(limits[3]),
    ]
}

#[cfg(test)]
mod tests {
    use core::fmt::Write as _;
    use core::iter;
    use std::fs;

    use super::*;
    use crate::display::ImageRef;
    use crate::test_pdf::{Shuffle, build, document, page, stream_object, text};

    const GRAY_JPEG: &[u8] = include_bytes!("../tests/fixtures/jpeg/gray_baseline.jpg");
    const NUMERIC_DELTA: &str = include_str!("../tests/fixtures/diff/numeric-delta.tsv");
    const PAIRS: &str = include_str!("../tests/fixtures/diff/pairs.tsv");
    const REASONS: [IncompleteReason; 10] = [
        IncompleteReason::Annotation,
        IncompleteReason::Color,
        IncompleteReason::Content,
        IncompleteReason::Font,
        IncompleteReason::Image,
        IncompleteReason::Pattern,
        IncompleteReason::Resolution,
        IncompleteReason::Stroke,
        IncompleteReason::SubstitutedFont,
        IncompleteReason::Transparency,
    ];
    const SCENES: &str = include_str!("../tests/fixtures/diff/scenes.tsv");
    const THIN: &str = include_str!("../tests/fixtures/diff/thin.tsv");
    const VISUAL: &str = include_str!("../tests/fixtures/diff/visual.tsv");

    fn hex(bytes: &[u8]) -> String {
        bytes.iter().fold(String::new(), |mut out, byte| {
            write!(out, "{byte:02x}").expect("write hex");
            out
        })
    }

    fn visual_page(media_box: [f64; 4], rotate: i32, content: &str) -> Vec<u8> {
        let [x0, y0, x1, y1] = media_box;
        let mask = |sample: u8| {
            stream_object(
                "/Type /XObject /Subtype /Image /Width 2 /Height 2 /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /ASCIIHexDecode",
                &format!("{}>", hex(&[sample; 4])),
            )
        };
        let masked = |mask_object: u32| {
            stream_object(
                &format!(
                    "/Type /XObject /Subtype /Image /Width 45 /Height 31 /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter [/ASCIIHexDecode /DCTDecode] /SMask {mask_object} 0 R"
                ),
                &format!("{}>", hex(GRAY_JPEG)),
            )
        };
        let blends = [
            "Multiply",
            "Luminosity",
            "Screen",
            "Lighten",
            "ColorDodge",
            "Overlay",
            "SoftLight",
            "Color",
            "Hue",
        ]
        .map(|mode| format!("/{mode} << /BM /{mode} >>"))
        .concat();
        let tile = |drawing: &str| {
            stream_object(
                "/PatternType 1 /PaintType 1 /TilingType 1 /BBox [0 0 20 20] /XStep 20 /YStep 20 /Resources << >>",
                drawing,
            )
        };
        let ramp = "/Function << /FunctionType 2 /Domain [0 1] /C0 [1 0 0] /C1 [0 0 1] /N 1 >>";
        build(&[
            (1, "<< /Type /Catalog /Pages 2 0 R >>".to_owned()),
            (2, "<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_owned()),
            (
                3,
                format!(
                    "<< /Type /Page /Parent 2 0 R /MediaBox [{x0} {y0} {x1} {y1}] /Rotate {rotate} /Contents 4 0 R /Resources 5 0 R >>"
                ),
            ),
            (4, stream_object("", content)),
            (
                5,
                format!(
                    "<< /Font << /F1 << /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >> /F2 << /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Oblique /Encoding /WinAnsiEncoding >> >> /Pattern << /Dots 12 0 R /Lines 13 0 R >> /XObject << /MaskOpaque 6 0 R /MaskHalf 7 0 R /MaskClear 8 0 R >> /ExtGState << /Masked << /SMask << /S /Luminosity /G 14 0 R >> >> {blends} >> /Shading << /RadialCentred << /ShadingType 3 /ColorSpace /DeviceRGB /Coords [300 400 0 300 400 200] {ramp} >> /RadialShifted << /ShadingType 3 /ColorSpace /DeviceRGB /Coords [300 400 0 400 400 200] {ramp} >> /AxialClamped << /ShadingType 2 /ColorSpace /DeviceRGB /Coords [200 0 400 0] {ramp} >> /AxialExtended << /ShadingType 2 /ColorSpace /DeviceRGB /Coords [200 0 400 0] /Extend [true true] {ramp} >> >> >>"
                ),
            ),
            (6, masked(9)),
            (7, masked(10)),
            (8, masked(11)),
            (9, mask(255)),
            (10, mask(128)),
            (11, mask(0)),
            (12, tile("1 0 0 rg 0 0 5 5 re f")),
            (13, tile("1 0 0 rg 0 0 20 5 re f")),
            (
                14,
                stream_object(
                    "/Type /XObject /Subtype /Form /BBox [0 0 600 800] /Group << /S /Transparency /CS /DeviceGray >>",
                    "0.5 g 0 0 600 800 re f",
                ),
            ),
        ])
    }

    fn visual_diff(left: &[u8], right: &[u8]) -> PageDiff {
        diff_pdfs(left, right, &DiffOptions::default(), &Limits::default())
            .expect("visual diff")
            .pages
            .remove(0)
    }

    fn mismatches<F>(table: &str, documents: F) -> Vec<String>
    where
        F: Fn(&[&str]) -> [Vec<u8>; 2],
    {
        let mut wrong = Vec::new();
        for row in table.lines().skip(1) {
            let cells: Vec<&str> = row.split('\t').collect();
            let [name, verdict, reasons, ..] = cells[..] else {
                panic!("malformed fixture row {row:?}");
            };
            let [left, right] = documents(&cells);
            for (first, second, expected) in [
                (&left, &right, format!("{verdict} [{reasons}]")),
                (&right, &left, format!("{verdict} [{reasons}]")),
                (&left, &left, "same []".to_owned()),
                (&right, &right, "same []".to_owned()),
            ] {
                let report =
                    diff_pdfs(first, second, &DiffOptions::default(), &Limits::default()).unwrap();
                for page_diff in &report.pages {
                    let found = match page_diff.status {
                        PageDiffStatus::Identical => "same",
                        PageDiffStatus::Incomplete => "incomplete",
                        PageDiffStatus::AddedPage
                        | PageDiffStatus::RemovedPage
                        | PageDiffStatus::TextAndVisualChanged
                        | PageDiffStatus::TextChanged
                        | PageDiffStatus::VisualOnlyChanged => "changed",
                    };
                    let given: Vec<String> = REASONS
                        .iter()
                        .filter(|&&reason| page_diff.incomplete_reasons.contains(reason))
                        .map(|reason| format!("{reason:?}"))
                        .collect();
                    let result = format!("{found} [{}]", given.join(","));
                    if result != expected {
                        wrong.push(format!("{name}: expected {expected}, got {result}"));
                    }
                    assert_eq!(report.incomplete_reasons, page_diff.incomplete_reasons);
                    assert_eq!(report.identical, found == "same");
                }
            }
        }
        wrong
    }

    fn pair_document(name: &str, side: &str) -> Vec<u8> {
        fs::read(format!(
            "{}/tests/fixtures/diff/pairs/{name}-{side}.pdf",
            env!("CARGO_MANIFEST_DIR")
        ))
        .expect("fixture document")
    }

    fn one_side(template: &str, side: usize) -> String {
        let mut out = String::new();
        let mut rest = template;
        while let Some((before, tail)) = rest.split_once('{') {
            let (choice, after) = tail.split_once('}').expect("closed alternative");
            out.push_str(before);
            out.push_str(choice.split('|').nth(side).expect("two alternatives"));
            rest = after;
        }
        out.push_str(rest);
        out
    }

    fn scene(cells: &[&str]) -> [Vec<u8>; 2] {
        [0, 1].map(|side| {
            let sides: Vec<String> = cells.iter().map(|cell| one_side(cell, side)).collect();
            let [_, _, _, catalog, page_entries, resources, content, extra] = &*sides else {
                panic!("malformed fixture row {cells:?}");
            };
            let contents = if page_entries.contains("/Contents") {
                ""
            } else {
                "/Contents 4 0 R"
            };
            let mut objects = vec![
                (1, format!("<< /Type /Catalog /Pages 2 0 R {catalog} >>")),
                (2, "<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_owned()),
                (3, format!("<< /Type /Page /Parent 2 0 R {page_entries} {contents} /Resources << {resources} >> >>")),
                (4, stream_object("", content)),
            ];
            let bodies = extra.split(" ;; ").filter(|body| !body.is_empty());
            objects.extend(bodies.zip(5_u32..).map(|(body, number)| {
                let parts = body.split_once(" ~ ");
                let stream = parts.map(|(dict, data)| stream_object(dict, data));
                (number, stream.unwrap_or_else(|| body.to_owned()))
            }));
            build(&objects)
        })
    }

    #[test]
    fn scenes_match_their_expected_verdict() {
        assert_eq!(mismatches(SCENES, scene), Vec::<String>::new());
    }

    fn drawings(cells: &[&str]) -> [Vec<u8>; 2] {
        let [.., left, right] = cells else {
            panic!("malformed fixture row {cells:?}");
        };
        [left, right]
            .map(|content| visual_page([0.0_f64, 0.0_f64, 600.0_f64, 800.0_f64], 0, content))
    }

    #[test]
    fn drawings_match_their_expected_verdict() {
        assert_eq!(mismatches(VISUAL, drawings), Vec::<String>::new());
    }

    #[test]
    fn thin_shapes_match_their_expected_verdict() {
        assert_eq!(mismatches(THIN, drawings), Vec::<String>::new());
    }

    #[test]
    fn too_many_thin_shapes_in_one_path_are_not_called_identical() {
        let rules = |last: f64| {
            let shapes = (0_u32..2_000)
                .map(|index| 399.0_f64 - f64::from(index) * 0.000_45_f64)
                .map(|bottom| format!("100 {bottom:.6} 200 .0003 re "))
                .collect::<Vec<_>>()
                .concat();
            let content = format!("{shapes} {last} 398.05 200 .02 re f");
            visual_page([0.0_f64, 0.0_f64, 600.0_f64, 800.0_f64], 0, &content)
        };
        let page = visual_diff(&rules(100.0_f64), &rules(350.0_f64));
        assert_eq!(page.status, PageDiffStatus::Incomplete);
        assert!(
            page.incomplete_reasons
                .contains(IncompleteReason::Resolution)
        );
    }

    #[test]
    fn documents_match_their_expected_verdict() {
        let wrong = mismatches(PAIRS, |cells| {
            ["a", "b"].map(|side| pair_document(cells[0], side))
        });
        assert_eq!(wrong, Vec::<String>::new());
    }

    #[test]
    fn a_text_only_diff_reports_undecodable_content() {
        let options = DiffOptions {
            check_visual: false,
            ..DiffOptions::default()
        };
        let [left, right] = ["a", "b"].map(|side| pair_document("broken-content", side));
        let report = diff_pdfs(&left, &right, &options, &Limits::default()).unwrap();
        assert_eq!(report.pages[0].status, PageDiffStatus::Incomplete);
        assert!(!report.identical);
        let same = diff_pdfs(&left, &left, &options, &Limits::default()).unwrap();
        assert!(same.identical);
        let cut = "BT /F 40 Tf 100 400 Td (Total) Tj ET ({A|B}";
        for (content, objects) in [
            (cut, String::new()),
            (
                "/X Do",
                format!("/Type /XObject /Subtype /Form /BBox [0 0 600 800] ~ {cut}"),
            ),
        ] {
            let page = "/MediaBox [0 0 600 800]";
            let resources = "/XObject << /X 5 0 R >>";
            let [one, other] = scene(&["", "", "", "", page, resources, content, &objects]);
            let cut_page = diff_pdfs(&one, &other, &options, &Limits::default())
                .unwrap()
                .pages
                .remove(0);
            assert_eq!(cut_page.status, PageDiffStatus::Incomplete);
            assert!(
                cut_page
                    .incomplete_reasons
                    .contains(IncompleteReason::Content)
            );
        }
    }

    #[test]
    fn a_page_past_the_depth_limit_does_not_hide_a_change_on_the_next_one() {
        let [left, right] = ["0", "1"].map(|gray| {
            let page = "<< /Type /Page /Parent 2 0 R /Contents";
            let mut objects = vec![
                (1, "<< /Type /Catalog /Pages 2 0 R >>".to_owned()),
                (2, "<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 /MediaBox [0 0 600 800] /Resources 5 0 R >>".to_owned()),
                (3, format!("{page} 6 0 R >>")),
                (4, format!("{page} 7 0 R >>")),
                (5, "<< /Properties 10 0 R /XObject << /Stamp 8 0 R >> >>".to_owned()),
                (6, stream_object("", "")),
                (7, stream_object("", "/Stamp Do")),
                (8, stream_object("/Type /XObject /Subtype /Form /BBox [0 0 600 800]", &format!("{gray} g 100 300 200 200 re f"))),
            ];
            objects.extend((10_u32..100).map(|number| {
                (number, format!("<< /Next {} 0 R >>", number.saturating_add(1)))
            }));
            build(&objects)
        });
        let report = diff_pdfs(&left, &right, &DiffOptions::default(), &Limits::default()).unwrap();
        assert_eq!(report.pages[0].status, PageDiffStatus::Identical);
        assert_eq!(report.pages[1].status, PageDiffStatus::VisualOnlyChanged);
    }

    #[test]
    fn pages_that_share_no_area_outside_both_count_only_covered_pixels() {
        let [left, right] = ["a", "b"].map(|side| pair_document("crossed-page-sizes", side));
        let page_diff = visual_diff(&left, &right);
        assert!((page_diff.visual_diff_ratio - 2.0_f64 / 3.0_f64).abs() < 1e-12_f64);
    }

    #[test]
    fn a_wider_right_page_reports_its_extra_content_where_it_is() {
        let shared = "0 0 1 rg 100 600 80 40 re f";
        let page_diff = visual_diff(
            &visual_page([0.0_f64, 0.0_f64, 600.0_f64, 800.0_f64], 0, shared),
            &visual_page(
                [0.0_f64, 0.0_f64, 700.0_f64, 800.0_f64],
                0,
                &format!("{shared} 1 0 0 rg 640 300 20 20 re f"),
            ),
        );
        assert_eq!(
            page_diff.changed_regions,
            [[600.0_f64, 0.0_f64, 700.0_f64, 800.0_f64]]
        );
    }

    #[test]
    fn pages_of_different_sizes_are_compared_at_one_scale() {
        let shared = "0 0 1 rg 100 100 80 40 re f";
        let left = visual_page([0.0_f64, 0.0_f64, 4000.0_f64, 5000.0_f64], 0, shared);
        let right = visual_page([0.0_f64, 0.0_f64, 4100.0_f64, 5000.0_f64], 0, shared);
        let page_diff = visual_diff(&left, &right);
        assert_eq!(page_diff.changed_regions.len(), 1);
        assert!(
            page_diff.changed_regions[0][0] >= 3_998.0_f64,
            "{:?}",
            page_diff.changed_regions
        );
    }

    #[test]
    fn numeric_changes_match_the_fixture() {
        let mut wrong = Vec::new();
        for row in NUMERIC_DELTA.lines().skip(1) {
            let cells: Vec<&str> = row.split('\t').collect();
            let [left, right, expected] = cells[..] else {
                panic!("malformed fixture row {row:?}");
            };
            if has_numeric_delta(Some(left), Some(right)) != (expected == "1") {
                wrong.push(row);
            }
        }
        assert_eq!(wrong, Vec::<&str>::new());
    }

    fn common_length(left: &[String], right: &[String]) -> usize {
        let mut row = vec![0_usize; right.len().saturating_add(1)];
        for line in left {
            let mut diagonal = 0;
            for (col, other) in right.iter().enumerate() {
                let above = row[col.saturating_add(1)];
                row[col.saturating_add(1)] = if line == other {
                    1_usize.saturating_add(diagonal)
                } else {
                    above.max(row[col])
                };
                diagonal = above;
            }
        }
        row[right.len()]
    }

    fn random_lines(shuffle: &mut Shuffle, count: usize, alphabet: u64) -> Vec<String> {
        iter::repeat_with(|| shuffle.next(alphabet).to_string())
            .take(count)
            .collect()
    }

    fn kept(lines: &[String], flags: &[bool]) -> Vec<String> {
        lines
            .iter()
            .zip(flags)
            .filter(|&(_, &flag)| flag)
            .map(|(line, _)| line.clone())
            .collect()
    }

    fn assert_real_changes(changes: &[TextDiffChange]) {
        for change in changes {
            assert_ne!(change.left_text, change.right_text, "{change:?}");
        }
    }

    #[test]
    fn line_diff_keeps_a_longest_common_subsequence() {
        let mut shuffle = Shuffle(0x9e37_79b9_7f4a_7c15);
        for _ in 0_i32..2_000_i32 {
            let alphabet = shuffle.next(12).saturating_add(1);
            let left_count = usize::try_from(shuffle.next(24)).unwrap();
            let right_count = usize::try_from(shuffle.next(24)).unwrap();
            let left = random_lines(&mut shuffle, left_count, alphabet);
            let right = random_lines(&mut shuffle, right_count, alphabet);
            let (left_kept, right_kept) = kept_lines(&left, &right);
            let common = kept(&left, &left_kept);
            assert_eq!(common, kept(&right, &right_kept));
            assert_eq!(
                common.len(),
                common_length(&left, &right),
                "{left:?} {right:?}"
            );
            assert_real_changes(&diff_lines(&left, &right));
            assert_eq!(diff_lines(&left, &left), []);
        }
    }

    #[test]
    fn line_diff_stays_valid_past_its_work_limit() {
        let mut shuffle = Shuffle(0x0123_4567_89ab_cdef);
        let left = random_lines(&mut shuffle, 6_000, 3_000);
        let right = random_lines(&mut shuffle, 6_000, 3_000);
        let (left_kept, right_kept) = kept_lines(&left, &right);
        let common = kept(&left, &left_kept);
        assert_eq!(common, kept(&right, &right_kept));
        assert!(common.len().saturating_mul(10) >= common_length(&left, &right).saturating_mul(8));
        assert_real_changes(&diff_lines(&left, &right));
        assert_eq!(diff_lines(&left, &left), []);
    }

    fn rasterized(list: &DisplayList) -> Canvas {
        rasterize_display_list(
            list,
            &Viewport {
                height: 40,
                inverse: IDENTITY,
                transform: IDENTITY,
                width: 40,
            },
        )
        .0
    }

    #[test]
    fn an_empty_glyph_does_not_widen_a_text_clip() {
        let mut square = PathData::default();
        square.rect(0.0, 0.0, 10.0, 10.0);
        let mut page_path = PathData::default();
        page_path.rect(0.0, 0.0, 40.0, 40.0);
        let mut list = DisplayList::default();
        list.glyph_define(1, &square);
        list.glyph_define(2, &PathData::default());
        list.glyph(GLYPH_CLIP, 1, &IDENTITY);
        list.glyph(GLYPH_CLIP, 2, &IDENTITY);
        list.op(OP_TEXT_CLIP);
        list.color(PaintOp::Fill, [255, 0, 0, 255]);
        list.path(&page_path);
        list.op_u8(OP_FILL, RULE_NONZERO);
        let canvas = rasterized(&list);
        assert_eq!(canvas.row(5).get(5), Some(&[255, 0, 0, 255]));
        assert_eq!(canvas.row(20).get(20), Some(&[255; 4]));
    }

    #[test]
    fn a_matted_image_is_restored_before_it_is_composited() {
        let mut list = DisplayList::default();
        let blob = list.blob([100, 50, 0, 255].repeat(4));
        let mask = list.blob(vec![128; 4]);
        list.transform(&[40.0_f64, 0.0_f64, 0.0_f64, 40.0_f64, 0.0_f64, 0.0_f64]);
        list.image(
            &ImageRef {
                blob,
                height: 2,
                interpolate: false,
                jpeg: false,
                mask,
                mask_height: 2,
                mask_jpeg: false,
                mask_width: 2,
                matte: Some([0; 3]),
                width: 2,
            },
            255,
        );
        assert_eq!(
            rasterized(&list).row(20).get(20),
            Some(&[227, 177, 127, 255])
        );
    }

    #[test]
    fn long_pages_report_only_the_lines_that_changed() {
        let left: Vec<String> = (0_i32..520_i32)
            .map(|line| format!("linha {line}"))
            .collect();
        let mut right = left.clone();
        "primeira".clone_into(&mut right[0]);
        "ultima".clone_into(&mut right[519]);
        let changes = diff_lines(&left, &right);
        assert_eq!(changes.len(), 2, "{} changes", changes.len());
        assert!(
            changes
                .iter()
                .all(|change| change.left_text != change.right_text)
        );

        right.insert(0, "inserida".to_owned());
        let shifted = diff_lines(&left, &right);
        assert_eq!(shifted.len(), 3, "{} changes", shifted.len());
    }

    fn rects_overlap(lhs: [f64; 4], rhs: [f64; 4]) -> bool {
        lhs[0] <= rhs[2] && lhs[2] >= rhs[0] && lhs[1] <= rhs[3] && lhs[3] >= rhs[1]
    }

    #[test]
    fn identical_pdfs_report_zero_changes_and_zero_visual_diff() {
        let content = [
            text(72.0, 720.0, 12.0, "CONTRATO DE PRESTACAO DE SERVICOS"),
            text(72.0, 690.0, 12.0, "Valor total: R$ 100.000,00"),
            text(72.0, 660.0, 12.0, "Multa rescisoria: 10%"),
        ]
        .concat();
        let pdf = document(&[page(content)], &[]);
        let report = diff_pdfs(&pdf, &pdf, &DiffOptions::default(), &Limits::default())
            .expect("diff identical pdfs");
        assert!(report.identical);
        assert_eq!(report.left_pages, 1);
        assert_eq!(report.right_pages, 1);
        assert_eq!(report.pages.len(), 1);
        assert_eq!(report.pages[0].status, PageDiffStatus::Identical);
        assert_eq!(report.pages[0].text_changes, []);
        assert_eq!(
            report.pages[0].visual_diff_ratio.to_bits(),
            0.0_f64.to_bits()
        );
        assert_eq!(report.pages[0].changed_regions, Vec::<[f64; 4]>::new());
    }

    #[test]
    fn detects_sneaky_monetary_pegadinha_with_overlapping_visual_region() {
        let left = document(
            &[page(
                [
                    text(72.0, 720.0, 12.0, "CONTRATO SOCIAL"),
                    text(72.0, 680.0, 12.0, "Valor acordado: R$ 100.000,00"),
                    text(72.0, 640.0, 12.0, "CNPJ: 12.345.678/0001-90"),
                ]
                .concat(),
            )],
            &[],
        );
        let right = document(
            &[page(
                [
                    text(72.0, 720.0, 12.0, "CONTRATO SOCIAL"),
                    text(72.0, 680.0, 12.0, "Valor acordado: R$ 180.000,00"),
                    text(72.0, 640.0, 12.0, "CNPJ: 12.345.678/0001-90"),
                ]
                .concat(),
            )],
            &[],
        );

        let report = diff_pdfs(&left, &right, &DiffOptions::default(), &Limits::default())
            .expect("diff contract");
        assert!(!report.identical);
        assert_eq!(report.pages.len(), 1);
        let page_diff = &report.pages[0];
        assert_eq!(page_diff.status, PageDiffStatus::TextAndVisualChanged);
        assert_eq!(page_diff.text_changes.len(), 1);
        assert_eq!(page_diff.text_changes[0].kind, DiffChangeKind::Modified);
        assert!(page_diff.text_changes[0].has_numeric_change);
        assert_eq!(
            page_diff.text_changes[0].left_text.as_deref(),
            Some("Valor acordado: R$ 100.000,00")
        );
        assert_eq!(
            page_diff.text_changes[0].right_text.as_deref(),
            Some("Valor acordado: R$ 180.000,00")
        );
        assert!(page_diff.visual_diff_ratio > 0.0_f64);
        assert_ne!(page_diff.changed_regions, Vec::<[f64; 4]>::new());

        let value_line_box = [70.0_f64, 675.0_f64, 320.0_f64, 698.0_f64];
        assert!(
            page_diff
                .changed_regions
                .iter()
                .any(|&region| rects_overlap(region, value_line_box)),
            "expected changed region overlapping {value_line_box:?}, got {:?}",
            page_diff.changed_regions
        );
    }

    #[test]
    fn flags_cpf_cnpj_percentage_and_date_changes_but_not_pure_prose() {
        let left = document(
            &[page(
                [
                    text(72.0, 720.0, 12.0, "Foro da comarca de Sao Paulo"),
                    text(72.0, 690.0, 12.0, "Multa de 2% por atraso"),
                    text(72.0, 660.0, 12.0, "CPF 123.456.789-00"),
                    text(72.0, 630.0, 12.0, "Vencimento em 10/05/2026"),
                ]
                .concat(),
            )],
            &[],
        );
        let right = document(
            &[page(
                [
                    text(72.0, 720.0, 12.0, "Foro da comarca de Campinas"),
                    text(72.0, 690.0, 12.0, "Multa de 15% por atraso"),
                    text(72.0, 660.0, 12.0, "CPF 123.456.789-99"),
                    text(72.0, 630.0, 12.0, "Vencimento em 10/08/2026"),
                ]
                .concat(),
            )],
            &[],
        );
        let options = DiffOptions {
            check_visual: false,
            ..DiffOptions::default()
        };
        let report =
            diff_pdfs(&left, &right, &options, &Limits::default()).expect("text-only diff");
        assert!(!report.identical);
        assert_eq!(report.pages[0].status, PageDiffStatus::TextChanged);
        assert_eq!(
            report.pages[0].visual_diff_ratio.to_bits(),
            0.0_f64.to_bits()
        );
        assert_eq!(report.pages[0].changed_regions, Vec::<[f64; 4]>::new());
        assert_eq!(report.pages[0].text_changes.len(), 4);
        assert!(!report.pages[0].text_changes[0].has_numeric_change);
        assert!(report.pages[0].text_changes[1].has_numeric_change);
        assert!(report.pages[0].text_changes[2].has_numeric_change);
        assert!(report.pages[0].text_changes[3].has_numeric_change);
    }

    #[test]
    fn catches_visual_only_tamper_when_text_is_identical() {
        let base_text = text(72.0, 720.0, 12.0, "Termo de Recebimento Definitivo");
        let left = document(
            &[page(format!("{base_text}0 0 0 rg 100 400 80 40 re f\n"))],
            &[],
        );
        let right = document(
            &[page(format!(
                "{base_text}0 0 0 rg 100 400 80 40 re f\n1 0 0 rg 300 200 60 30 re f\n"
            ))],
            &[],
        );
        let report = diff_pdfs(&left, &right, &DiffOptions::default(), &Limits::default())
            .expect("visual-only diff");
        assert!(!report.identical);
        let page_diff = &report.pages[0];
        assert_eq!(page_diff.status, PageDiffStatus::VisualOnlyChanged);
        assert_eq!(page_diff.text_changes, []);
        assert!(page_diff.visual_diff_ratio > 0.0_f64);
        assert_eq!(page_diff.changed_regions.len(), 1);
        let region = page_diff.changed_regions[0];
        assert!(
            rects_overlap(region, [298.0_f64, 198.0_f64, 362.0_f64, 232.0_f64]),
            "unexpected visual region {region:?}"
        );
        assert!((region[0] - 300.0_f64).abs() <= 2.0_f64, "x0={}", region[0]);
        assert!((region[1] - 200.0_f64).abs() <= 2.0_f64, "y0={}", region[1]);
        assert!((region[2] - 360.0_f64).abs() <= 2.0_f64, "x1={}", region[2]);
        assert!((region[3] - 230.0_f64).abs() <= 2.0_f64, "y1={}", region[3]);
    }

    #[test]
    fn catches_visual_only_tamper_inside_embedded_raster_image() {
        let left_hex = "000000".repeat(16);
        let mut right_hex = "000000".repeat(5);
        right_hex.push_str("ff0000ff0000");
        right_hex.push_str(&"000000".repeat(9));
        let left_img = format!("BI /W 4 /H 4 /CS /RGB /BPC 8 /F /AHx ID {left_hex}> EI");
        let right_img = format!("BI /W 4 /H 4 /CS /RGB /BPC 8 /F /AHx ID {right_hex}> EI");
        let left = document(
            &[page(format!(
                "{}q 40 0 0 40 200 300 cm\n{left_img}\nQ\n",
                text(72.0, 720.0, 12.0, "Scanned page")
            ))],
            &[],
        );
        let right = document(
            &[page(format!(
                "{}q 40 0 0 40 200 300 cm\n{right_img}\nQ\n",
                text(72.0, 720.0, 12.0, "Scanned page")
            ))],
            &[],
        );
        let report = diff_pdfs(&left, &right, &DiffOptions::default(), &Limits::default())
            .expect("scanned image diff");
        assert!(!report.identical);
        assert_eq!(report.pages[0].status, PageDiffStatus::VisualOnlyChanged);
        assert_eq!(report.pages[0].text_changes, []);
        assert!(report.pages[0].visual_diff_ratio > 0.0_f64);
        assert!(
            report.pages[0]
                .changed_regions
                .iter()
                .any(|&region| rects_overlap(region, [200.0_f64, 300.0_f64, 240.0_f64, 340.0_f64])),
            "expected changed region inside image box, got {:?}",
            report.pages[0].changed_regions
        );
    }

    #[test]
    fn reports_added_and_removed_pages_cleanly() {
        let one_page = document(&[page(text(72.0, 720.0, 12.0, "Pagina 1"))], &[]);
        let two_pages = document(
            &[
                page(text(72.0, 720.0, 12.0, "Pagina 1")),
                page(text(72.0, 720.0, 12.0, "Anexo R$ 50.000,00")),
            ],
            &[],
        );

        let added = diff_pdfs(
            &one_page,
            &two_pages,
            &DiffOptions::default(),
            &Limits::default(),
        )
        .expect("diff added page");
        assert!(!added.identical);
        assert_eq!(added.left_pages, 1);
        assert_eq!(added.right_pages, 2);
        assert_eq!(added.pages[0].status, PageDiffStatus::Identical);
        assert_eq!(added.pages[1].status, PageDiffStatus::AddedPage);
        assert_eq!(added.pages[1].text_changes.len(), 1);
        assert_eq!(added.pages[1].text_changes[0].kind, DiffChangeKind::Added);
        assert!(added.pages[1].text_changes[0].has_numeric_change);
        assert_eq!(
            added.pages[1].visual_diff_ratio.to_bits(),
            1.0_f64.to_bits()
        );

        let removed = diff_pdfs(
            &two_pages,
            &one_page,
            &DiffOptions::default(),
            &Limits::default(),
        )
        .expect("diff removed page");
        assert!(!removed.identical);
        assert_eq!(removed.left_pages, 2);
        assert_eq!(removed.right_pages, 1);
        assert_eq!(removed.pages[0].status, PageDiffStatus::Identical);
        assert_eq!(removed.pages[1].status, PageDiffStatus::RemovedPage);
        assert_eq!(removed.pages[1].text_changes.len(), 1);
        assert_eq!(
            removed.pages[1].text_changes[0].kind,
            DiffChangeKind::Removed
        );
        assert!(removed.pages[1].text_changes[0].has_numeric_change);
        assert_eq!(
            removed.pages[1].visual_diff_ratio.to_bits(),
            1.0_f64.to_bits()
        );
    }

    #[test]
    fn diff_pdfs_handles_empty_zero_page_documents_and_invalid_options() {
        let empty_pdf = document(&[], &[]);
        let one_page = document(&[page(text(72.0, 720.0, 12.0, "Only page"))], &[]);

        for check_visual in [false, true] {
            let options = DiffOptions {
                check_visual,
                ..DiffOptions::default()
            };
            let both_empty =
                diff_pdfs(&empty_pdf, &empty_pdf, &options, &Limits::default()).unwrap();
            assert!(both_empty.identical);
            assert_eq!(both_empty.left_pages, 0);
            assert_eq!(both_empty.right_pages, 0);
            assert_eq!(both_empty.pages.len(), 0);

            let added = diff_pdfs(&empty_pdf, &one_page, &options, &Limits::default()).unwrap();
            assert!(!added.identical);
            assert_eq!(added.left_pages, 0);
            assert_eq!(added.right_pages, 1);
            assert_eq!(added.pages[0].status, PageDiffStatus::AddedPage);

            let removed = diff_pdfs(&one_page, &empty_pdf, &options, &Limits::default()).unwrap();
            assert!(!removed.identical);
            assert_eq!(removed.left_pages, 1);
            assert_eq!(removed.right_pages, 0);
            assert_eq!(removed.pages[0].status, PageDiffStatus::RemovedPage);
        }

        for bad_scale in [0.0_f64, -1.0_f64, f64::NAN, f64::INFINITY, 17.0_f64] {
            let options = DiffOptions {
                check_visual: true,
                render_scale: bad_scale,
                ..DiffOptions::default()
            };
            assert!(
                diff_pdfs(&empty_pdf, &empty_pdf, &options, &Limits::default()).is_err(),
                "expected rejection for render_scale={bad_scale}"
            );
        }
    }
}
