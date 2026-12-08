use alloc::collections::BTreeMap;
use core::f64::consts::{FRAC_PI_2, TAU};
use core::fmt::{Result as FmtResult, Write as _};
use core::mem;

use signature_kit_pdf_core::num::sort_total;
use signature_kit_pdf_core::write::Composition;

use crate::layout::Area;
use crate::vector::{Drawing, Gradient, Group, Paint, Segment, Shape, Source, Stop, Stroke, Tint};

pub(crate) const BLENDS: [&str; 6] = [
    "Normal", "Multiply", "Screen", "Overlay", "Darken", "Lighten",
];
pub(crate) const IDENTITY: Matrix = [1.0, 0.0, 0.0, 1.0, 0.0, 0.0];
const KAPPA: f64 = 0.552_284_75;

pub(crate) type Matrix = [f64; 6];

#[derive(Debug)]
pub(crate) struct Canvas<'out> {
    pub(crate) matrix: Matrix,
    pub(crate) opacity: f64,
    pub(crate) out: &'out mut String,
    pub(crate) pdf: &'out mut Composition,
    pub(crate) resources: &'out mut Resources,
    pub(crate) state: State,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Channel {
    Alpha,
    Color,
}

#[derive(Debug, Default)]
pub(crate) struct Resources {
    patterns: BTreeMap<String, usize>,
    shadings: BTreeMap<String, u32>,
    states: BTreeMap<String, usize>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Stage {
    Fill,
    Stroke,
}

#[derive(Clone, Debug, Default)]
pub(crate) struct State {
    fill: String,
    graphics: Option<usize>,
    line: String,
    stroke: String,
}

#[derive(Debug)]
pub(crate) struct Trace {
    pub(crate) bounds: [f64; 4],
    #[cfg(feature = "art")]
    length: f64,
    pub(crate) ops: String,
    pen: [f64; 2],
    start: [f64; 2],
    #[cfg(feature = "art")]
    twice: f64,
}

impl Canvas<'_> {
    fn color(&mut self, tint: &Tint, bounds: [f64; 4], stage: Stage) -> String {
        let stroking = stage == Stage::Stroke;
        match &tint.source {
            Source::Solid(color) => {
                let mut op = String::new();
                for channel in rgb(*color) {
                    number(&mut op, channel);
                }
                op.push_str(if stroking { "RG\n" } else { "rg\n" });
                op
            }
            Source::Gradient(gradient) => {
                let local = gradient_matrix(gradient, bounds);
                let shading = self.resources.shading(self.pdf, gradient, Channel::Color);
                let mut body =
                    format!("<< /Type /Pattern /PatternType 2 /Shading {shading} 0 R /Matrix [");
                for value in concat(local, self.matrix) {
                    precise(&mut body, value);
                }
                body.push_str("] >>");
                let index = self.resources.pattern(self.pdf, body);
                if stroking {
                    format!("/Pattern CS /P{index} SCN\n")
                } else {
                    format!("/Pattern cs /P{index} scn\n")
                }
            }
        }
    }

    pub(crate) fn drawing(&mut self, page_height: f64, area: Area, drawing: &Drawing) {
        let upper = page_height - area.y;
        let base = drawing.view.map_or(
            [1.0_f64, 0.0_f64, 0.0_f64, -1.0_f64, area.x, upper],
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
                [
                    sx,
                    0.0_f64,
                    0.0_f64,
                    -sy,
                    area.x + dx - left * sx,
                    upper - dy + top * sy,
                ]
            },
        );
        if drawing.view.is_some() && drawing.fit == 1 {
            for value in [area.x, upper - area.height, area.width, area.height] {
                number(self.out, value);
            }
            self.out.push_str("re W n\n");
        }
        self.transform(base);
        self.shapes(&drawing.shapes);
    }

    fn graphics(
        &mut self,
        fill: Option<&Tint>,
        stroke: Option<&Stroke>,
        paint: &Paint,
        trace: &Trace,
    ) {
        let fill_alpha = fill.map_or(1.0_f64, |tint| tint.opacity * self.opacity);
        let stroke_alpha = stroke.map_or(1.0_f64, |line| line.tint.opacity * self.opacity);
        let pad = stroke.map_or(0.0_f64, |line| line.width * line.miter.max(1.0_f64)) + 1.0_f64;
        let masked = fill
            .and_then(translucent)
            .or_else(|| translucent(&stroke?.tint));
        let mask = masked.map(|gradient| self.mask(gradient, trace.bounds, pad));
        let plain = mask.is_none()
            && paint.blend == 0
            && fill_alpha >= 0.999_5_f64
            && stroke_alpha >= 0.999_5_f64;
        if plain && self.state.graphics.is_none() {
            return;
        }
        let mut body = String::from("<< /Type /ExtGState /ca ");
        number(&mut body, fill_alpha);
        body.push_str("/CA ");
        number(&mut body, stroke_alpha);
        let blend = BLENDS
            .get(usize::from(paint.blend))
            .copied()
            .unwrap_or("Normal");
        let _blend: FmtResult = write!(body, "/BM /{blend} /SMask ");
        match mask {
            Some(form) => {
                let _mask: FmtResult =
                    write!(body, "<< /Type /Mask /S /Luminosity /G {form} 0 R >> >>");
            }
            None => body.push_str("/None >>"),
        }
        let index = self.resources.state(self.pdf, body);
        if self.state.graphics != Some(index) {
            let _state: FmtResult = writeln!(self.out, "/E{index} gs");
            self.state.graphics = Some(index);
        }
    }

    fn group(&mut self, group: &Group) {
        let matrix = self.matrix;
        let opacity = self.opacity;
        let state = self.state.clone();
        self.out.push_str("q\n");
        if let Some(local) = group.matrix {
            self.transform(local);
        }
        if let Some(outline) = &group.clip {
            let mut trace = Trace::default();
            trace.segments(&outline.segments);
            self.out.push_str(&trace.ops);
            self.out
                .push_str(if outline.even_odd { "W* n\n" } else { "W n\n" });
        }
        self.opacity *= group.opacity;
        self.shapes(&group.shapes);
        self.out.push_str("Q\n");
        self.matrix = matrix;
        self.opacity = opacity;
        self.state = state;
    }

    fn mask(&mut self, gradient: &Gradient, bounds: [f64; 4], pad: f64) -> u32 {
        let shading = self.resources.shading(self.pdf, gradient, Channel::Alpha);
        let mut content = String::new();
        for value in gradient_matrix(gradient, bounds) {
            precise(&mut content, value);
        }
        content.push_str("cm /S0 sh");
        let [left, top, right, bottom] = bounds;
        let mut entries = String::from("/Type /XObject /Subtype /Form /BBox [");
        for value in [left - pad, top - pad, right + pad, bottom + pad] {
            number(&mut entries, value);
        }
        let _entries: FmtResult = write!(
            entries,
            "] /Group << /S /Transparency /CS /DeviceGray >> /Resources << /Shading << /S0 {shading} 0 R >> >>"
        );
        self.pdf.stream(&entries, content.as_bytes())
    }

    fn pass(&mut self, paint: &Paint, trace: &Trace, fill: Option<&Tint>, stroke: Option<&Stroke>) {
        self.graphics(fill, stroke, paint, trace);
        if let Some(tint) = fill {
            let op = self.color(tint, trace.bounds, Stage::Fill);
            if op != self.state.fill {
                self.out.push_str(&op);
                self.state.fill = op;
            }
        }
        if let Some(line) = stroke {
            let op = self.color(&line.tint, trace.bounds, Stage::Stroke);
            if op != self.state.stroke {
                self.out.push_str(&op);
                self.state.stroke = op;
            }
            let mut style = String::new();
            number(&mut style, line.width);
            let _style: FmtResult = write!(style, "w {} J {} j ", line.cap, line.join);
            number(&mut style, line.miter);
            style.push_str("M [");
            for length in &paint.dash {
                number(&mut style, *length);
            }
            style.push_str("] ");
            number(&mut style, paint.phase);
            style.push_str("d\n");
            if style != self.state.line {
                self.out.push_str(&style);
                self.state.line = style;
            }
        }
        self.out.push_str(&trace.ops);
        self.out
            .push_str(match (fill.is_some(), stroke.is_some(), paint.even_odd) {
                (true, true, false) => "B\n",
                (true, true, true) => "B*\n",
                (true, false, false) => "f\n",
                (true, false, true) => "f*\n",
                (false, true, _) => "S\n",
                (false, false, _) => "n\n",
            });
    }

    fn shape(&mut self, paint: &Paint, trace: &Trace) {
        let fill = paint.fill.as_ref();
        let stroke = paint.stroke.as_ref().filter(|line| line.width > 0.0_f64);
        let split = fill.is_some()
            && stroke.is_some()
            && (fill.and_then(translucent).is_some()
                || stroke.is_some_and(|line| translucent(&line.tint).is_some()));
        if split {
            self.pass(paint, trace, fill, None);
            self.pass(paint, trace, None, stroke);
        } else if fill.is_some() || stroke.is_some() {
            self.pass(paint, trace, fill, stroke);
        }
    }

    fn shapes(&mut self, shapes: &[Shape]) {
        for shape in shapes {
            let mut trace = Trace::default();
            match shape {
                Shape::Group(group) => self.group(group),
                Shape::Path(paint, segments) => {
                    trace.segments(segments);
                    self.shape(paint, &trace);
                }
                Shape::Rect(paint, frame) => {
                    trace.rect(*frame);
                    self.shape(paint, &trace);
                }
                Shape::Ellipse(paint, [cx, cy, rx, ry]) => {
                    trace.ellipse(*cx, *cy, *rx, *ry);
                    self.shape(paint, &trace);
                }
            }
        }
    }

    fn transform(&mut self, matrix: Matrix) {
        for value in matrix {
            precise(self.out, value);
        }
        self.out.push_str("cm\n");
        self.matrix = concat(matrix, self.matrix);
    }
}

impl Resources {
    pub(crate) fn entries(&self) -> [String; 2] {
        let mut states = String::new();
        let mut ordered: Vec<_> = self.states.values().collect();
        sort_total(&mut ordered, &Ord::cmp);
        for index in ordered {
            let _state: FmtResult = write!(states, "/E{index} {index} 0 R ");
        }
        let mut patterns = String::new();
        let mut painted: Vec<_> = self.patterns.values().collect();
        sort_total(&mut painted, &Ord::cmp);
        if !painted.is_empty() {
            patterns.push_str(" /Pattern << ");
            for index in painted {
                let _pattern: FmtResult = write!(patterns, "/P{index} {index} 0 R ");
            }
            patterns.push_str(">>");
        }
        [states, patterns]
    }

    fn pattern(&mut self, pdf: &mut Composition, body: String) -> usize {
        if let Some(index) = self.patterns.get(&body) {
            return *index;
        }
        let index = usize::try_from(pdf.add(body.clone())).unwrap_or(usize::MAX);
        let _previous = self.patterns.insert(body, index);
        index
    }

    fn shading(&mut self, pdf: &mut Composition, gradient: &Gradient, channel: Channel) -> u32 {
        let alpha = channel == Channel::Alpha;
        let [first, second, third, fourth, fifth, sixth] = gradient.coords;
        let mut body = String::from("<< /ShadingType ");
        body.push_str(if gradient.radial { "3" } else { "2" });
        body.push_str(if alpha {
            " /ColorSpace /DeviceGray /Coords ["
        } else {
            " /ColorSpace /DeviceRGB /Coords ["
        });
        if gradient.radial {
            for value in [fourth, fifth, sixth, first, second, third] {
                precise(&mut body, value);
            }
        } else {
            for value in [first, second, third, fourth] {
                precise(&mut body, value);
            }
        }
        body.push_str("] /Function ");
        ramp(&mut body, &gradient.stops, channel);
        body.push_str(" /Extend [true true] >>");
        if let Some(reference) = self.shadings.get(&body) {
            return *reference;
        }
        let reference = pdf.add(body.clone());
        let _previous = self.shadings.insert(body, reference);
        reference
    }

    fn state(&mut self, pdf: &mut Composition, body: String) -> usize {
        if let Some(index) = self.states.get(&body) {
            return *index;
        }
        let index = usize::try_from(pdf.add(body.clone())).unwrap_or(usize::MAX);
        let _previous = self.states.insert(body, index);
        index
    }
}

impl Default for Trace {
    fn default() -> Self {
        Self {
            bounds: [
                f64::INFINITY,
                f64::INFINITY,
                f64::NEG_INFINITY,
                f64::NEG_INFINITY,
            ],
            #[cfg(feature = "art")]
            length: 0.0_f64,
            ops: String::new(),
            pen: [0.0_f64; 2],
            start: [0.0_f64; 2],
            #[cfg(feature = "art")]
            twice: 0.0_f64,
        }
    }
}

impl Trace {
    fn arc(&mut self, [rx, ry, rotation, x, y]: [f64; 5], flags: u8) {
        let [from_x, from_y] = self.pen;
        let (sin, cos) = rotation.to_radians().sin_cos();
        let half_x = (from_x - x) * 0.5_f64;
        let half_y = (from_y - y) * 0.5_f64;
        let px = cos * half_x + sin * half_y;
        let py = cos * half_y - sin * half_x;
        let spread = (px * px) / (rx * rx) + (py * py) / (ry * ry);
        if rx <= 0.0_f64 || ry <= 0.0_f64 || !spread.is_finite() || spread <= 0.0_f64 {
            self.line(x, y);
            return;
        }
        let grow = spread.max(1.0_f64).sqrt();
        let (major, minor) = (rx * grow, ry * grow);
        let below = major * major * py * py + minor * minor * px * px;
        let above = major * major * minor * minor - below;
        let direction = if (flags & 1 != 0) == (flags & 2 != 0) {
            -1.0_f64
        } else {
            1.0_f64
        };
        let factor = direction * (above / below).max(0.0_f64).sqrt();
        let local_x = factor * major * py / minor;
        let local_y = -factor * minor * px / major;
        let cx = cos * local_x - sin * local_y + f64::midpoint(from_x, x);
        let cy = sin * local_x + cos * local_y + f64::midpoint(from_y, y);
        let begin = ((py - local_y) / minor).atan2((px - local_x) / major);
        let end = ((-py - local_y) / minor).atan2((-px - local_x) / major);
        let mut sweep = end - begin;
        if flags & 2 == 0 && sweep > 0.0_f64 {
            sweep -= TAU;
        } else if flags & 2 != 0 && sweep < 0.0_f64 {
            sweep += TAU;
        }
        let count = (sweep.abs() / FRAC_PI_2).ceil().max(1.0_f64);
        let step = sweep / count;
        let handle = 4.0_f64 / 3.0_f64 * (step * 0.25_f64).tan();
        let at = |angle: f64| {
            let (sine, cosine) = angle.sin_cos();
            (
                [
                    cx + major * cosine * cos - minor * sine * sin,
                    cy + major * cosine * sin + minor * sine * cos,
                ],
                [
                    -major * sine * cos - minor * cosine * sin,
                    -major * sine * sin + minor * cosine * cos,
                ],
            )
        };
        for index in 0_u8..4 {
            let done = f64::from(index);
            if done >= count {
                break;
            }
            let ([ax, ay], [adx, ady]) = at(begin + step * done);
            let ([bx, by], [bdx, bdy]) = at(begin + step * (done + 1.0_f64));
            let last = done + 1.0_f64 >= count;
            self.cubic([
                ax + handle * adx,
                ay + handle * ady,
                bx - handle * bdx,
                by - handle * bdy,
                if last { x } else { bx },
                if last { y } else { by },
            ]);
        }
    }

    pub(crate) fn close(&mut self) {
        self.ops.push_str("h\n");
        #[cfg(feature = "art")]
        self.stride(self.start);
        self.pen = self.start;
    }

    pub(crate) fn cubic(&mut self, [ax, ay, bx, by, x, y]: [f64; 6]) {
        self.reach(ax, ay);
        self.reach(bx, by);
        self.reach(x, y);
        #[cfg(feature = "art")]
        {
            let [from_x, from_y] = self.pen;
            for step in [0.25_f64, 0.5_f64, 0.75_f64, 1.0_f64] {
                let rest = 1.0_f64 - step;
                let weights = [
                    rest * rest * rest,
                    3.0_f64 * rest * rest * step,
                    3.0_f64 * rest * step * step,
                    step * step * step,
                ];
                let [first, second, third, fourth] = weights;
                self.stride([
                    first * from_x + second * ax + third * bx + fourth * x,
                    first * from_y + second * ay + third * by + fourth * y,
                ]);
            }
        }
        for value in [ax, ay, bx, by, x, y] {
            number(&mut self.ops, value);
        }
        self.ops.push_str("c\n");
        self.pen = [x, y];
    }

    pub(crate) fn ellipse(&mut self, cx: f64, cy: f64, rx: f64, ry: f64) {
        let (kx, ky) = (rx * KAPPA, ry * KAPPA);
        self.start(cx + rx, cy);
        self.cubic([cx + rx, cy + ky, cx + kx, cy + ry, cx, cy + ry]);
        self.cubic([cx - kx, cy + ry, cx - rx, cy + ky, cx - rx, cy]);
        self.cubic([cx - rx, cy - ky, cx - kx, cy - ry, cx, cy - ry]);
        self.cubic([cx + kx, cy - ry, cx + rx, cy - ky, cx + rx, cy]);
        self.close();
    }

    pub(crate) fn line(&mut self, x: f64, y: f64) {
        self.reach(x, y);
        #[cfg(feature = "art")]
        self.stride([x, y]);
        number(&mut self.ops, x);
        number(&mut self.ops, y);
        self.ops.push_str("l\n");
        self.pen = [x, y];
    }

    #[cfg(feature = "art")]
    pub(crate) fn measure(&self) -> [f64; 2] {
        [
            self.length,
            (self.twice + cross(self.pen, self.start)).abs() * 0.5_f64,
        ]
    }

    const fn reach(&mut self, x: f64, y: f64) {
        let [left, top, right, bottom] = self.bounds;
        self.bounds = [left.min(x), top.min(y), right.max(x), bottom.max(y)];
    }

    pub(crate) fn rect(&mut self, [x, y, width, height, rx, ry]: [f64; 6]) {
        let horizontal = rx.min(width * 0.5_f64);
        let vertical = ry.min(height * 0.5_f64);
        if horizontal <= 0.0_f64 || vertical <= 0.0_f64 {
            self.reach(x, y);
            self.reach(x + width, y + height);
            for value in [x, y, width, height] {
                number(&mut self.ops, value);
            }
            self.ops.push_str("re\n");
            self.pen = [x, y];
            self.start = [x, y];
            #[cfg(feature = "art")]
            self.tally(
                (width.abs() + height.abs()) * 2.0_f64,
                width * height * 2.0_f64,
            );
            return;
        }
        let (right, bottom) = (x + width, y + height);
        let (kx, ky) = (horizontal * (1.0_f64 - KAPPA), vertical * (1.0_f64 - KAPPA));
        self.start(x + horizontal, y);
        self.line(right - horizontal, y);
        self.cubic([right - kx, y, right, y + ky, right, y + vertical]);
        self.line(right, bottom - vertical);
        self.cubic([
            right,
            bottom - ky,
            right - kx,
            bottom,
            right - horizontal,
            bottom,
        ]);
        self.line(x + horizontal, bottom);
        self.cubic([x + kx, bottom, x, bottom - ky, x, bottom - vertical]);
        self.line(x, y + vertical);
        self.cubic([x, y + ky, x + kx, y, x + horizontal, y]);
        self.close();
    }

    pub(crate) fn segments(&mut self, segments: &[Segment]) {
        for segment in segments {
            match *segment {
                Segment::Move([x, y]) => self.start(x, y),
                Segment::Line([x, y]) => self.line(x, y),
                Segment::Cubic(points) => self.cubic(points),
                Segment::Quad([qx, qy, x, y]) => {
                    let [from_x, from_y] = self.pen;
                    let third = 2.0_f64 / 3.0_f64;
                    self.cubic([
                        from_x + (qx - from_x) * third,
                        from_y + (qy - from_y) * third,
                        x + (qx - x) * third,
                        y + (qy - y) * third,
                        x,
                        y,
                    ]);
                }
                Segment::Arc(values, flags) => self.arc(values, flags),
                Segment::Close => self.close(),
            }
        }
    }

    pub(crate) fn start(&mut self, x: f64, y: f64) {
        self.reach(x, y);
        #[cfg(feature = "art")]
        self.tally(0.0_f64, cross(self.pen, self.start));
        number(&mut self.ops, x);
        number(&mut self.ops, y);
        self.ops.push_str("m\n");
        self.pen = [x, y];
        self.start = [x, y];
    }

    #[cfg(feature = "art")]
    fn stride(&mut self, to: [f64; 2]) {
        let [from_x, from_y] = self.pen;
        let [to_x, to_y] = to;
        let (across, down) = (to_x - from_x, to_y - from_y);
        self.tally((across * across + down * down).sqrt(), cross(self.pen, to));
        self.pen = to;
    }

    #[cfg(feature = "art")]
    fn tally(&mut self, length: f64, twice: f64) {
        self.length += length;
        self.twice += twice;
    }
}

#[cfg(feature = "art")]
fn cross([from_x, from_y]: [f64; 2], [to_x, to_y]: [f64; 2]) -> f64 {
    from_x * to_y - to_x * from_y
}

pub(crate) fn concat(first: Matrix, then: Matrix) -> Matrix {
    let [a, b, c, d, e, f] = first;
    let [ta, tb, tc, td, te, tf] = then;
    [
        a * ta + b * tc,
        a * tb + b * td,
        c * ta + d * tc,
        c * tb + d * td,
        e * ta + f * tc + te,
        e * tb + f * td + tf,
    ]
}

fn gradient_matrix(gradient: &Gradient, bounds: [f64; 4]) -> Matrix {
    let [left, top, right, bottom] = bounds;
    let frame = if gradient.user || !left.is_finite() {
        IDENTITY
    } else {
        [
            (right - left).max(0.000_001_f64),
            0.0_f64,
            0.0_f64,
            (bottom - top).max(0.000_001_f64),
            left,
            top,
        ]
    };
    gradient
        .matrix
        .map_or(frame, |matrix| concat(matrix, frame))
}

pub(crate) fn number(out: &mut String, value: f64) {
    let start = out.len();
    let _written: FmtResult = write!(out, "{value:.3}");
    let trimmed = out.trim_end_matches('0').trim_end_matches('.').len();
    out.truncate(trimmed.max(start.saturating_add(1)));
    if out.get(start..) == Some("-0") {
        out.truncate(start);
        out.push('0');
    }
    out.push(' ');
}

fn precise(out: &mut String, value: f64) {
    let start = out.len();
    let _written: FmtResult = write!(out, "{value:.6}");
    let trimmed = out.trim_end_matches('0').trim_end_matches('.').len();
    out.truncate(trimmed.max(start.saturating_add(1)));
    if out.get(start..) == Some("-0") {
        out.truncate(start);
        out.push('0');
    }
    out.push(' ');
}

fn ramp(out: &mut String, stops: &[Stop], channel: Channel) {
    let alpha = channel == Channel::Alpha;
    let sample = |stop: &Stop| {
        let mut text = String::new();
        if alpha {
            number(&mut text, stop.opacity);
        } else {
            for level in rgb(stop.color) {
                number(&mut text, level);
            }
        }
        text
    };
    let mut points: Vec<(f64, String)> = Vec::new();
    let mut reached = 0.0_f64;
    for stop in stops {
        reached = reached.max(stop.offset);
        if points.is_empty() && reached > 0.0_f64 {
            points.push((0.0_f64, sample(stop)));
        }
        points.push((reached, sample(stop)));
    }
    if let Some((_, color)) = points.last().filter(|(offset, _)| *offset < 1.0_f64) {
        let closing = color.clone();
        points.push((1.0_f64, closing));
    }
    let mut spans: Vec<(f64, &str, &str)> = Vec::new();
    let mut previous: Option<&(f64, String)> = None;
    for point in &points {
        if let Some((offset, color)) = previous
            && point.0 - offset > 0.000_001_f64
        {
            spans.push((point.0, color, &point.1));
        }
        previous = Some(point);
    }
    let flat = points.last().map_or("0 ", |(_, color)| color.as_str());
    let single = |target: &mut String, from: &str, to: &str| {
        let _span: FmtResult = write!(
            target,
            "<< /FunctionType 2 /Domain [0 1] /C0 [{from}] /C1 [{to}] /N 1 >>"
        );
    };
    match spans.as_slice() {
        [] => single(out, flat, flat),
        [(_, from, to)] => single(out, from, to),
        [.., _] => {
            out.push_str("<< /FunctionType 3 /Domain [0 1] /Functions [");
            for (_, from, to) in &spans {
                single(out, from, to);
            }
            out.push_str("] /Bounds [");
            for (end, _, _) in spans.iter().take(spans.len().saturating_sub(1)) {
                precise(out, *end);
            }
            out.push_str("] /Encode [");
            for _ in &spans {
                out.push_str("0 1 ");
            }
            out.push_str("] >>");
        }
    }
}

fn rgb(color: u32) -> [f64; 3] {
    let [_, red, green, blue] = color.to_be_bytes();
    [red, green, blue].map(|value| f64::from(value) / 255.0_f64)
}

fn translucent(tint: &Tint) -> Option<&Gradient> {
    match &tint.source {
        Source::Gradient(gradient) if gradient.stops.iter().any(|stop| stop.opacity < 1.0_f64) => {
            Some(gradient)
        }
        Source::Gradient(_) | Source::Solid(_) => None,
    }
}

pub(crate) fn clip(out: &mut String, page_height: f64, area: Area, segments: &[Segment]) {
    let upper = page_height - area.y;
    let mut trace = Trace::default();
    trace.segments(segments);
    let _enter: FmtResult = write!(out, "1 0 0 -1 ");
    number(out, area.x);
    number(out, upper);
    out.push_str("cm\n");
    out.push_str(&mem::take(&mut trace.ops));
    out.push_str("W n\n1 0 0 -1 ");
    number(out, -area.x);
    number(out, upper);
    out.push_str("cm\n");
}

#[cfg(test)]
mod tests {
    #![allow(
        clippy::default_numeric_fallback,
        reason = "paint fixture coordinates stay next to the assertion they describe"
    )]

    use signature_kit_pdf_core::write::Composition;

    use super::{Canvas, Channel, IDENTITY, Resources, State, Trace, concat, number, ramp};
    use crate::layout::Area;
    use crate::vector::{
        Drawing, Gradient, Group, Paint, Segment, Shape, Source, Stop, Stroke, Tint,
    };

    fn solid(color: u32, opacity: f64) -> Paint {
        Paint {
            blend: 0,
            dash: Vec::new(),
            even_odd: false,
            fill: Some(Tint {
                opacity,
                source: Source::Solid(color),
            }),
            phase: 0.0,
            stroke: None,
        }
    }

    fn stop(offset: f64, color: u32, opacity: f64) -> Stop {
        Stop {
            color,
            offset,
            opacity,
        }
    }

    fn gradient(stops: Vec<Stop>) -> Tint {
        Tint {
            opacity: 1.0,
            source: Source::Gradient(Box::new(Gradient {
                coords: [0.0, 0.0, 1.0, 0.0, 0.0, 0.0],
                matrix: None,
                radial: false,
                stops,
                user: false,
            })),
        }
    }

    fn painted(shapes: Vec<Shape>, opacity: f64) -> (String, Vec<u8>) {
        let mut out = String::new();
        let mut pdf = Composition::default();
        let root = pdf.reserve();
        let mut resources = Resources::default();
        Canvas {
            matrix: IDENTITY,
            opacity,
            out: &mut out,
            pdf: &mut pdf,
            resources: &mut resources,
            state: State::default(),
        }
        .drawing(
            100.0,
            Area {
                height: 40.0,
                width: 50.0,
                x: 10.0,
                y: 20.0,
            },
            &Drawing {
                fit: 0,
                shapes,
                view: None,
            },
        );
        let [states, patterns] = resources.entries();
        pdf.set(root, format!("<< {states} | {patterns} >>"));
        (out, pdf.finish(root, 0))
    }

    #[test]
    fn numbers_are_trimmed_and_never_negative_zero() {
        let mut out = String::new();
        for value in [1.0, 0.123_45, -0.000_1, -2.5, 10.0, 100.0] {
            number(&mut out, value);
        }
        assert_eq!(out, "1 0.123 0 -2.5 10 100 ");
    }

    #[test]
    fn concat_applies_the_first_matrix_before_the_second() {
        let moved = concat(
            [1.0, 0.0, 0.0, 1.0, 5.0, 7.0],
            [2.0, 0.0, 0.0, 3.0, 1.0, 1.0],
        );
        assert_eq!(moved, [2.0, 0.0, 0.0, 3.0, 11.0, 22.0]);
    }

    #[test]
    fn a_half_circle_arc_becomes_two_cubics_that_end_on_the_target() {
        let mut trace = Trace::default();
        trace.segments(&[
            Segment::Move([0.0, 0.0]),
            Segment::Arc([1.0, 1.0, 0.0, 2.0, 0.0], 2),
        ]);
        assert_eq!(trace.ops.matches("c\n").count(), 2, "{}", trace.ops);
        assert!(trace.ops.ends_with("2 0 c\n"), "{}", trace.ops);
        let [left, top, right, bottom] = trace.bounds;
        assert!(left.abs() < 1e-9 && (right - 2.0).abs() < 1e-9);
        assert!(
            (top + 1.0).abs() < 1e-6 && bottom.abs() < 1e-9,
            "{top} {bottom}"
        );
        let mut reverse = Trace::default();
        reverse.segments(&[
            Segment::Move([0.0, 0.0]),
            Segment::Arc([1.0, 1.0, 0.0, 2.0, 0.0], 0),
        ]);
        assert!((reverse.bounds[3] - 1.0).abs() < 1e-6);
    }

    #[test]
    fn an_arc_with_a_small_radius_grows_and_a_zero_radius_is_a_line() {
        let mut grown = Trace::default();
        grown.segments(&[
            Segment::Move([0.0, 0.0]),
            Segment::Arc([1.0, 1.0, 0.0, 10.0, 0.0], 2),
        ]);
        assert!((grown.bounds[1] + 5.0).abs() < 1e-6, "{:?}", grown.bounds);
        let mut flat = Trace::default();
        flat.segments(&[
            Segment::Move([0.0, 0.0]),
            Segment::Arc([0.0, 4.0, 0.0, 10.0, 0.0], 2),
        ]);
        assert_eq!(flat.ops, "0 0 m\n10 0 l\n");
    }

    #[test]
    fn a_quadratic_curve_is_raised_to_a_cubic() {
        let mut trace = Trace::default();
        trace.segments(&[
            Segment::Move([0.0, 0.0]),
            Segment::Quad([3.0, 6.0, 6.0, 0.0]),
        ]);
        assert_eq!(trace.ops, "0 0 m\n2 4 4 4 6 0 c\n");
    }

    #[test]
    fn gradient_ramps_pad_the_edges_and_keep_hard_stops() {
        let mut two = String::new();
        ramp(
            &mut two,
            &[stop(0.0, 0x00ff_0000, 1.0), stop(1.0, 0x0000_00ff, 1.0)],
            Channel::Color,
        );
        assert_eq!(
            two,
            "<< /FunctionType 2 /Domain [0 1] /C0 [1 0 0 ] /C1 [0 0 1 ] /N 1 >>"
        );
        let mut hard = String::new();
        ramp(
            &mut hard,
            &[
                stop(0.25, 0, 1.0),
                stop(0.5, 0, 1.0),
                stop(0.5, 0x00ff_ffff, 1.0),
                stop(0.75, 0x00ff_ffff, 1.0),
            ],
            Channel::Color,
        );
        assert!(hard.contains("/Bounds [0.25 0.5 0.75 ]"), "{hard}");
        assert_eq!(hard.matches("/FunctionType 2").count(), 4, "{hard}");
        assert!(!hard.contains("/C0 [0 0 0 ] /C1 [1 1 1 ]"), "{hard}");
        let mut alpha = String::new();
        ramp(
            &mut alpha,
            &[stop(0.0, 0, 1.0), stop(1.0, 0, 0.0)],
            Channel::Alpha,
        );
        assert!(alpha.contains("/C0 [1 ] /C1 [0 ]"), "{alpha}");
    }

    #[test]
    fn equal_paint_is_set_once_and_the_box_is_flipped_into_page_space() {
        let (out, _) = painted(
            vec![
                Shape::Rect(
                    Box::new(solid(0x00ff_0000, 1.0)),
                    [0.0, 0.0, 5.0, 5.0, 0.0, 0.0],
                ),
                Shape::Ellipse(Box::new(solid(0x00ff_0000, 1.0)), [9.0, 9.0, 2.0, 2.0]),
                Shape::Rect(
                    Box::new(solid(0x0000_00ff, 1.0)),
                    [0.0, 0.0, 5.0, 5.0, 0.0, 0.0],
                ),
            ],
            1.0,
        );
        assert!(out.starts_with("1 0 0 -1 10 80 cm\n"), "{out}");
        assert_eq!(out.matches("1 0 0 rg").count(), 1, "{out}");
        assert_eq!(out.matches("0 0 1 rg").count(), 1, "{out}");
        assert!(!out.contains(" gs"), "{out}");
    }

    #[test]
    fn opacity_multiplies_through_groups_and_resets_for_opaque_shapes() {
        let (out, pdf) = painted(
            vec![
                Shape::Group(Box::new(Group {
                    clip: None,
                    matrix: Some([1.0, 0.0, 0.0, 1.0, 4.0, 4.0]),
                    opacity: 0.5,
                    shapes: vec![Shape::Rect(
                        Box::new(solid(0, 0.5)),
                        [0.0, 0.0, 5.0, 5.0, 0.0, 0.0],
                    )],
                })),
                Shape::Rect(Box::new(solid(0, 0.5)), [0.0, 0.0, 5.0, 5.0, 0.0, 0.0]),
                Shape::Rect(Box::new(solid(0, 1.0)), [0.0, 0.0, 5.0, 5.0, 0.0, 0.0]),
            ],
            0.8,
        );
        let text = String::from_utf8_lossy(&pdf);
        assert!(
            text.contains("/ca 0.2 /CA 1 /BM /Normal /SMask /None"),
            "{text}"
        );
        assert!(text.contains("/ca 0.4 /CA 1"), "{text}");
        assert!(text.contains("/ca 0.8 /CA 1"), "{text}");
        assert_eq!(out.matches(" gs\n").count(), 3, "{out}");
        assert!(out.contains("q\n1 0 0 1 4 4 cm\n"), "{out}");
    }

    #[test]
    fn gradients_share_one_shading_and_bake_the_matrix_into_each_pattern() {
        let ramp = || {
            gradient(vec![
                stop(0.0, 0x00ff_0000, 1.0),
                stop(1.0, 0x0000_00ff, 1.0),
            ])
        };
        let fill = |tint: Tint| Paint {
            fill: Some(tint),
            ..solid(0, 1.0)
        };
        let (out, pdf) = painted(
            vec![
                Shape::Rect(Box::new(fill(ramp())), [0.0, 0.0, 20.0, 10.0, 0.0, 0.0]),
                Shape::Rect(Box::new(fill(ramp())), [0.0, 0.0, 20.0, 10.0, 0.0, 0.0]),
                Shape::Rect(Box::new(fill(ramp())), [5.0, 5.0, 10.0, 10.0, 0.0, 0.0]),
            ],
            1.0,
        );
        let text = String::from_utf8_lossy(&pdf);
        assert_eq!(text.matches("/ShadingType 2").count(), 1, "{text}");
        assert_eq!(text.matches("/PatternType 2").count(), 2, "{text}");
        assert!(text.contains("/Matrix [20 0 0 -10 10 80 ]"), "{text}");
        assert!(text.contains("/Matrix [10 0 0 -10 15 75 ]"), "{text}");
        assert_eq!(out.matches("/Pattern cs").count(), 2, "{out}");
    }

    #[test]
    fn a_translucent_gradient_is_painted_in_its_own_pass_under_a_soft_mask() {
        let paint = Paint {
            fill: Some(gradient(vec![stop(0.0, 0, 1.0), stop(1.0, 0, 0.0)])),
            stroke: Some(Stroke {
                cap: 0,
                join: 0,
                miter: 10.0,
                tint: Tint {
                    opacity: 1.0,
                    source: Source::Solid(0x00ff_0000),
                },
                width: 2.0,
            }),
            ..solid(0, 1.0)
        };
        let (out, pdf) = painted(
            vec![Shape::Rect(
                Box::new(paint),
                [0.0, 0.0, 20.0, 10.0, 0.0, 0.0],
            )],
            1.0,
        );
        let text = String::from_utf8_lossy(&pdf);
        assert!(
            text.contains("/SMask << /Type /Mask /S /Luminosity /G"),
            "{text}"
        );
        assert!(text.contains("/ColorSpace /DeviceGray"), "{text}");
        assert!(text.contains("/BBox [-1 -1 21 11 ]"), "{text}");
        assert!(text.contains("20 0 0 10 0 0 cm /S0 sh"), "{text}");
        assert_eq!(out.matches("0 0 20 10 re").count(), 2, "{out}");
        assert_eq!(out.matches(" gs\n").count(), 2, "{out}");
        assert!(out.contains("f\n") && out.ends_with("S\n"), "{out}");
    }
}
