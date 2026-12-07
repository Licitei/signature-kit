use alloc::rc::Rc;

pub(crate) const IDENTITY: [f64; 6] = [1.0, 0.0, 0.0, 1.0, 0.0, 0.0];

#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) enum Segment {
    Close,
    Cubic([f64; 6]),
    Line([f64; 2]),
    Move([f64; 2]),
}

#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Stop {
    pub(crate) color: u32,
    pub(crate) offset: f64,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) enum Geometry {
    Linear([f64; 4]),
    Radial([f64; 6]),
}

#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Gradient {
    pub(crate) geometry: Geometry,
    pub(crate) stops: Vec<Stop>,
    pub(crate) transform: [f64; 6],
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) enum Fill {
    Gradient(usize),
    Solid(u32),
}

#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Stroke {
    pub(crate) cap: u8,
    pub(crate) color: Fill,
    pub(crate) dash: Vec<f64>,
    pub(crate) join: u8,
    pub(crate) miter: f64,
    pub(crate) width: f64,
}

#[derive(Clone, Debug, PartialEq)]
pub(crate) enum Op {
    Path {
        even_odd: bool,
        fill: Option<Fill>,
        fill_alpha: f64,
        segments: Vec<Segment>,
        stroke: Option<Stroke>,
        stroke_alpha: f64,
    },
    Pop,
    Push {
        alpha: f64,
        clip: Option<(Vec<Segment>, bool)>,
        transform: [f64; 6],
    },
}

#[derive(Clone, Debug, Default, PartialEq)]
pub(crate) struct Vector {
    pub(crate) gradients: Vec<Gradient>,
    pub(crate) height: f64,
    pub(crate) ops: Vec<Op>,
    pub(crate) width: f64,
}

pub(crate) type SharedVector = Rc<Vector>;

pub(crate) fn key(vector: &SharedVector) -> usize {
    Rc::as_ptr(vector).addr()
}
