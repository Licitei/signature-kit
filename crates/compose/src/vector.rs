use crate::spec::Reader;

#[derive(Debug, PartialEq)]
pub(crate) struct Drawing {
    pub(crate) fit: u8,
    pub(crate) shapes: Vec<Shape>,
    pub(crate) view: Option<[f64; 4]>,
}

#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Gradient {
    pub(crate) coords: [f64; 6],
    pub(crate) matrix: Option<[f64; 6]>,
    pub(crate) radial: bool,
    pub(crate) stops: Vec<Stop>,
    pub(crate) user: bool,
}

#[derive(Debug, PartialEq)]
pub(crate) struct Group {
    pub(crate) clip: Option<Outline>,
    pub(crate) matrix: Option<[f64; 6]>,
    pub(crate) opacity: f64,
    pub(crate) shapes: Vec<Shape>,
}

#[derive(Debug, PartialEq)]
pub(crate) struct Outline {
    pub(crate) even_odd: bool,
    pub(crate) segments: Vec<Segment>,
}

#[derive(Debug, PartialEq)]
pub(crate) struct Paint {
    pub(crate) blend: u8,
    pub(crate) dash: Vec<f64>,
    pub(crate) even_odd: bool,
    pub(crate) fill: Option<Tint>,
    pub(crate) phase: f64,
    pub(crate) stroke: Option<Stroke>,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) enum Segment {
    Arc([f64; 5], u8),
    Close,
    Cubic([f64; 6]),
    Line([f64; 2]),
    Move([f64; 2]),
    Quad([f64; 4]),
}

#[derive(Debug, PartialEq)]
pub(crate) enum Shape {
    Ellipse(Box<Paint>, [f64; 4]),
    Group(Box<Group>),
    Path(Box<Paint>, Vec<Segment>),
    Rect(Box<Paint>, [f64; 6]),
}

#[derive(Debug, PartialEq)]
pub(crate) enum Source {
    Gradient(Box<Gradient>),
    Solid(u32),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Spread {
    Linear,
    Radial,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct Stop {
    pub(crate) color: u32,
    pub(crate) offset: f64,
    pub(crate) opacity: f64,
}

#[derive(Debug, PartialEq)]
pub(crate) struct Stroke {
    pub(crate) cap: u8,
    pub(crate) join: u8,
    pub(crate) miter: f64,
    pub(crate) tint: Tint,
    pub(crate) width: f64,
}

#[derive(Debug, PartialEq)]
pub(crate) struct Tint {
    pub(crate) opacity: f64,
    pub(crate) source: Source,
}

pub(crate) fn drawing(reader: &mut Reader<'_>) -> Option<Drawing> {
    let flags = reader.byte()?;
    let fit = flags >> 1_i32;
    if fit > 2 {
        return None;
    }
    let view = if flags & 1 == 0 {
        None
    } else {
        let frame = numbers::<4>(reader)?;
        let [_, _, width, height] = frame;
        if width <= 0.0_f64 || height <= 0.0_f64 {
            return None;
        }
        Some(frame)
    };
    Some(Drawing {
        fit,
        shapes: shapes(reader, 0)?,
        view,
    })
}

fn gradient(reader: &mut Reader<'_>, spread: Spread) -> Option<Gradient> {
    let radial = spread == Spread::Radial;
    let flags = reader.byte()?;
    if flags > 3 {
        return None;
    }
    let matrix = if flags & 2 == 0 {
        None
    } else {
        Some(numbers::<6>(reader)?)
    };
    let coords = numbers::<6>(reader)?;
    let count = reader.count(32)?;
    if count < 2 {
        return None;
    }
    let mut stops = Vec::with_capacity(count);
    for _ in 0..count {
        let offset = unit(reader)?;
        let color = reader.word()? & 0x00ff_ffff;
        stops.push(Stop {
            color,
            offset,
            opacity: unit(reader)?,
        });
    }
    Some(Gradient {
        coords,
        matrix,
        radial,
        stops,
        user: flags & 1 != 0,
    })
}

fn group(reader: &mut Reader<'_>, depth: usize) -> Option<Group> {
    let flags = reader.byte()?;
    if flags > 7 {
        return None;
    }
    let matrix = if flags & 1 == 0 {
        None
    } else {
        Some(numbers::<6>(reader)?)
    };
    let clip = if flags & 2 == 0 {
        None
    } else {
        let even_odd = reader.byte()? != 0;
        Some(Outline {
            even_odd,
            segments: segments(reader)?,
        })
    };
    let opacity = if flags & 4 == 0 {
        1.0_f64
    } else {
        unit(reader)?
    };
    Some(Group {
        clip,
        matrix,
        opacity,
        shapes: shapes(reader, depth.saturating_add(1))?,
    })
}

fn numbers<const COUNT: usize>(reader: &mut Reader<'_>) -> Option<[f64; COUNT]> {
    let mut values = [0.0_f64; COUNT];
    for value in &mut values {
        *value = reader.number()?;
    }
    Some(values)
}

fn paint(reader: &mut Reader<'_>) -> Option<Paint> {
    let flags = reader.byte()?;
    if flags > 31 {
        return None;
    }
    let fill = if flags & 1 == 0 {
        None
    } else {
        Some(tint(reader)?)
    };
    let stroke = if flags & 2 == 0 {
        None
    } else {
        let ink = tint(reader)?;
        let width = reader.number()?;
        let cap = reader.byte()?;
        let join = reader.byte()?;
        let miter = reader.number()?;
        if width < 0.0_f64 || cap > 2 || join > 2 || miter < 1.0_f64 {
            return None;
        }
        Some(Stroke {
            cap,
            join,
            miter,
            tint: ink,
            width,
        })
    };
    let (dash, phase) = if flags & 8 == 0 {
        (Vec::new(), 0.0_f64)
    } else {
        let count = reader.count(16)?;
        let mut pattern = Vec::with_capacity(count);
        for _ in 0..count {
            pattern.push(reader.number().filter(|value| *value >= 0.0_f64)?);
        }
        if pattern.iter().sum::<f64>() <= 0.0_f64 {
            return None;
        }
        (pattern, reader.number()?)
    };
    let blend = if flags & 16 == 0 { 0 } else { reader.byte()? };
    if blend > 5 {
        return None;
    }
    Some(Paint {
        blend,
        dash,
        even_odd: flags & 4 != 0,
        fill,
        phase,
        stroke,
    })
}

fn segment(reader: &mut Reader<'_>) -> Option<Segment> {
    match reader.byte()? {
        0 => Some(Segment::Move(numbers::<2>(reader)?)),
        1 => Some(Segment::Line(numbers::<2>(reader)?)),
        2 => Some(Segment::Cubic(numbers::<6>(reader)?)),
        3 => Some(Segment::Close),
        4 => Some(Segment::Quad(numbers::<4>(reader)?)),
        5 => {
            let values = numbers::<5>(reader)?;
            let flags = reader.byte()?;
            (flags < 4).then_some(Segment::Arc(values, flags))
        }
        _ => None,
    }
}

pub(crate) fn segments(reader: &mut Reader<'_>) -> Option<Vec<Segment>> {
    let count = reader.count(100_000)?;
    reader.shape(count)?;
    let mut items = Vec::with_capacity(count.min(64));
    for _ in 0..count {
        items.push(segment(reader)?);
    }
    Some(items)
}

fn shape(reader: &mut Reader<'_>, depth: usize) -> Option<Shape> {
    match reader.byte()? {
        0 => {
            let ink = paint(reader)?;
            Some(Shape::Path(Box::new(ink), segments(reader)?))
        }
        1 => {
            let ink = paint(reader)?;
            let frame = numbers::<6>(reader)?;
            let [_, _, width, height, rx, ry] = frame;
            (width >= 0.0_f64 && height >= 0.0_f64 && rx >= 0.0_f64 && ry >= 0.0_f64)
                .then(|| Shape::Rect(Box::new(ink), frame))
        }
        2 => {
            let ink = paint(reader)?;
            let frame = numbers::<4>(reader)?;
            let [_, _, rx, ry] = frame;
            (rx >= 0.0_f64 && ry >= 0.0_f64).then(|| Shape::Ellipse(Box::new(ink), frame))
        }
        3 => Some(Shape::Group(Box::new(group(reader, depth)?))),
        _ => None,
    }
}

fn shapes(reader: &mut Reader<'_>, depth: usize) -> Option<Vec<Shape>> {
    if depth > 24 {
        return None;
    }
    let count = reader.count(200_000)?;
    reader.shape(count)?;
    let mut items = Vec::with_capacity(count.min(64));
    for _ in 0..count {
        items.push(shape(reader, depth)?);
    }
    Some(items)
}

fn tint(reader: &mut Reader<'_>) -> Option<Tint> {
    let source = match reader.byte()? {
        0 => Source::Solid(reader.word()? & 0x00ff_ffff),
        1 => Source::Gradient(Box::new(gradient(reader, Spread::Linear)?)),
        2 => Source::Gradient(Box::new(gradient(reader, Spread::Radial)?)),
        _ => return None,
    };
    Some(Tint {
        opacity: unit(reader)?,
        source,
    })
}

fn unit(reader: &mut Reader<'_>) -> Option<f64> {
    reader
        .number()
        .filter(|value| (0.0_f64..=1.0_f64).contains(value))
}

#[cfg(test)]
mod tests {
    #![allow(
        clippy::default_numeric_fallback,
        reason = "wire fixtures keep their numbers next to the assertion they describe"
    )]

    use super::{Segment, Shape, Source, drawing, segments};
    use crate::spec::Reader;

    #[derive(Default)]
    struct Wire(Vec<u8>);

    impl Wire {
        fn byte(mut self, value: u8) -> Self {
            self.0.push(value);
            self
        }

        fn numbers(mut self, values: &[f64]) -> Self {
            for value in values {
                self.0.extend_from_slice(&value.to_le_bytes());
            }
            self
        }

        fn word(mut self, value: u32) -> Self {
            self.0.extend_from_slice(&value.to_le_bytes());
            self
        }
    }

    fn solid(wire: Wire, color: u32) -> Wire {
        wire.byte(1).byte(0).word(color).numbers(&[1.0])
    }

    #[test]
    fn reads_a_view_box_with_a_rounded_rectangle_and_a_gradient_stroke() {
        let wire = Wire::default()
            .byte(0b101)
            .numbers(&[0.0, 0.0, 24.0, 12.0])
            .word(1)
            .byte(1)
            .byte(0b10)
            .byte(1)
            .byte(1)
            .numbers(&[0.0, 0.0, 24.0, 0.0, 0.0, 0.0])
            .word(2)
            .numbers(&[0.0])
            .word(0xffaa_bbcc)
            .numbers(&[1.0, 1.0])
            .word(0x0011_2233)
            .numbers(&[0.25, 0.8, 2.0])
            .byte(1)
            .byte(2)
            .numbers(&[4.0])
            .numbers(&[1.0, 2.0, 20.0, 8.0, 3.0, 3.0]);
        let mut reader = Reader::new(&wire.0);
        let parsed = drawing(&mut reader).expect("drawing");
        assert_eq!(parsed.fit, 2);
        assert_eq!(parsed.view, Some([0.0, 0.0, 24.0, 12.0]));
        let [Shape::Rect(paint, frame)] = parsed.shapes.as_slice() else {
            panic!("expected one rectangle");
        };
        assert_eq!(frame, &[1.0, 2.0, 20.0, 8.0, 3.0, 3.0]);
        assert!(paint.fill.is_none());
        let stroke = paint.stroke.as_ref().expect("stroke");
        assert_eq!((stroke.cap, stroke.join), (1, 2));
        assert!((stroke.tint.opacity - 0.8).abs() < 1e-9);
        let Source::Gradient(gradient) = &stroke.tint.source else {
            panic!("expected a gradient");
        };
        assert!(gradient.user && !gradient.radial);
        assert_eq!(gradient.stops[0].color, 0x00aa_bbcc);
        assert!((gradient.stops[1].opacity - 0.25).abs() < 1e-9);
    }

    #[test]
    fn reads_every_segment_kind() {
        let wire = Wire::default()
            .word(6)
            .byte(0)
            .numbers(&[1.0, 2.0])
            .byte(1)
            .numbers(&[3.0, 4.0])
            .byte(2)
            .numbers(&[1.0, 1.0, 2.0, 2.0, 3.0, 3.0])
            .byte(4)
            .numbers(&[5.0, 5.0, 6.0, 6.0])
            .byte(5)
            .numbers(&[7.0, 8.0, 30.0, 9.0, 10.0])
            .byte(3)
            .byte(3);
        let parsed = segments(&mut Reader::new(&wire.0)).expect("segments");
        assert!(matches!(parsed[0], Segment::Move([1.0, 2.0])));
        assert!(matches!(parsed[3], Segment::Quad([5.0, 5.0, 6.0, 6.0])));
        assert!(matches!(
            parsed[4],
            Segment::Arc([7.0, 8.0, 30.0, 9.0, 10.0], 3)
        ));
        assert!(matches!(parsed[5], Segment::Close));
    }

    #[test]
    fn rejects_malformed_shapes() {
        let rejected = |wire: Wire| drawing(&mut Reader::new(&wire.0)).is_none();
        assert!(rejected(Wire::default().byte(0b110).word(0)));
        assert!(rejected(
            Wire::default()
                .byte(1)
                .numbers(&[0.0, 0.0, 0.0, 10.0])
                .word(0)
        ));
        assert!(rejected(Wire::default().byte(0).word(1).byte(9)));
        assert!(rejected(
            solid(Wire::default().byte(0).word(1).byte(1), 0)
                .numbers(&[0.0, 0.0, -1.0, 4.0, 0.0, 0.0])
        ));
        assert!(rejected(
            Wire::default()
                .byte(0)
                .word(1)
                .byte(2)
                .byte(1)
                .byte(0)
                .word(0)
                .numbers(&[1.5])
                .numbers(&[0.0, 0.0, 1.0, 1.0])
        ));
        assert!(rejected(
            Wire::default()
                .byte(0)
                .word(1)
                .byte(1)
                .byte(1)
                .byte(1)
                .byte(0)
                .numbers(&[0.0, 0.0, 1.0, 0.0, 0.0, 0.0])
                .word(1)
                .numbers(&[0.0])
                .word(0)
                .numbers(&[1.0, 1.0])
                .numbers(&[0.0, 0.0, 1.0, 1.0, 0.0, 0.0])
        ));
        assert!(rejected(
            Wire::default()
                .byte(0)
                .word(1)
                .byte(0)
                .byte(0b1010)
                .byte(0)
                .word(0)
                .numbers(&[1.0, 1.0])
                .byte(0)
                .byte(0)
                .numbers(&[10.0])
                .word(2)
                .numbers(&[0.0, 0.0, 0.0])
                .word(0)
        ));
        assert!(rejected(
            solid(Wire::default().byte(0).word(1).byte(2), 0).numbers(&[0.0, 0.0, 1.0])
        ));
    }

    #[test]
    fn rejects_groups_nested_beyond_the_depth_limit() {
        let mut wire = Wire::default().byte(0);
        for _ in 0..26 {
            wire = wire.word(1).byte(3).byte(0);
        }
        wire = wire.word(0);
        assert!(drawing(&mut Reader::new(&wire.0)).is_none());
        let mut shallow = Wire::default().byte(0);
        for _ in 0..24 {
            shallow = shallow.word(1).byte(3).byte(0);
        }
        shallow = shallow.word(0);
        assert!(drawing(&mut Reader::new(&shallow.0)).is_some());
    }
}
