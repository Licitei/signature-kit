use core::str;

use crate::spec::{Run, TextStyle};
use crate::vector::{Drawing, Paint, Segment, Shape, Source, Stroke, Tint};

const MARKS: usize = 20_000;
const POINTS: usize = 100_000;
const NO_COLOR: u32 = u32::MAX;

#[derive(Debug)]
pub(crate) struct Axis<'data> {
    pub(crate) flags: u8,
    pub(crate) ticks: Vec<Tick<'data>>,
}

#[derive(Debug)]
pub(crate) struct Chart<'data> {
    pub(crate) aspect: f64,
    pub(crate) bottom: Axis<'data>,
    pub(crate) grid: u32,
    pub(crate) labels: Vec<Label<'data>>,
    pub(crate) left: Axis<'data>,
    pub(crate) marks: Vec<Mark>,
    pub(crate) polar: bool,
    pub(crate) surface: u32,
}

#[derive(Debug)]
pub(crate) struct Code<'data> {
    pub(crate) color: u32,
    pub(crate) data: &'data str,
    pub(crate) level: u8,
    pub(crate) symbology: Symbology,
}

#[derive(Debug)]
struct Cursor<'data> {
    bytes: &'data [u8],
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum Curve {
    Smooth,
    Straight,
}

#[derive(Debug)]
pub(crate) enum Graphic<'data> {
    Chart(Chart<'data>),
    Code(Code<'data>),
    #[cfg(feature = "art")]
    Diagram(Run<'data>),
    #[cfg(feature = "art")]
    Math(Run<'data>),
    Svg(&'data [u8]),
}

#[derive(Debug)]
pub(crate) struct Label<'data> {
    pub(crate) anchor: [f64; 2],
    pub(crate) bounds: [f64; 4],
    pub(crate) inside: u32,
    pub(crate) placement: u8,
    pub(crate) run: Run<'data>,
}

#[derive(Debug)]
pub(crate) struct Line {
    pub(crate) color: u32,
    pub(crate) dash: Vec<f64>,
    pub(crate) points: Vec<[f64; 2]>,
    pub(crate) smooth: Curve,
    pub(crate) width: f64,
}

#[derive(Debug)]
pub(crate) enum Mark {
    Area {
        alpha: f64,
        fill: u32,
        lower: Vec<[f64; 2]>,
        smooth: Curve,
        upper: Vec<[f64; 2]>,
    },
    Bar {
        bounds: [f64; 4],
        end: u8,
        fill: u32,
        hatch: u8,
        thickness: f64,
    },
    Dot {
        center: [f64; 2],
        fill: u32,
        radius: f64,
        shape: u8,
    },
    Line(Line),
    Rule {
        color: u32,
        dash: Vec<f64>,
        position: f64,
        vertical: bool,
        width: f64,
    },
    Wedge {
        end: f64,
        fill: u32,
        hatch: u8,
        inner: f64,
        start: f64,
    },
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum Symbology {
    Code128,
    Ean13,
    Itf,
    Qr,
}

#[derive(Debug)]
pub(crate) struct Tick<'data> {
    pub(crate) label: Run<'data>,
    pub(crate) position: f64,
}

impl Axis<'_> {
    pub(crate) const fn grid(&self) -> bool {
        self.flags & 1 != 0
    }

    pub(crate) const fn wrap(&self) -> bool {
        self.flags & 8 != 0
    }
}

impl<'data> Cursor<'data> {
    fn axis(&mut self) -> Option<Axis<'data>> {
        let flags = self.byte()?;
        let ticks = self.collect(512, |cursor| {
            Some(Tick {
                position: cursor.unit()?,
                label: cursor.run()?,
            })
        })?;
        Some(Axis { flags, ticks })
    }

    fn byte(&mut self) -> Option<u8> {
        self.take(1)?.first().copied()
    }

    fn chart(&mut self) -> Option<Chart<'data>> {
        let polar = self.byte()? != 0;
        let aspect = self.number()?;
        if !(0.05_f64..=4.0_f64).contains(&aspect) {
            return None;
        }
        let surface = self.color()?;
        let grid = self.color()?;
        let left = self.axis()?;
        let bottom = self.axis()?;
        let marks = self.collect(MARKS, Self::mark)?;
        let labels = self.collect(MARKS, Self::label)?;
        Some(Chart {
            aspect,
            bottom,
            grid,
            labels,
            left,
            marks,
            polar,
            surface,
        })
    }

    fn code(&mut self) -> Option<Code<'data>> {
        let symbology = match self.byte()? {
            0 => Symbology::Qr,
            1 => Symbology::Code128,
            2 => Symbology::Ean13,
            3 => Symbology::Itf,
            _ => return None,
        };
        let level = self.byte()?;
        let color = self.color()?;
        let data = self.string()?;
        (level < 4 && color != NO_COLOR && !data.is_empty() && data.len() <= 4096).then_some(Code {
            color,
            data,
            level,
            symbology,
        })
    }

    fn collect<T>(
        &mut self,
        maximum: usize,
        mut read: impl FnMut(&mut Self) -> Option<T>,
    ) -> Option<Vec<T>> {
        let count = self.count(maximum)?;
        let mut items = Vec::with_capacity(count.min(64));
        for _ in 0..count {
            items.push(read(self)?);
        }
        Some(items)
    }

    fn color(&mut self) -> Option<u32> {
        let value = self.word()?;
        (value == NO_COLOR || value <= 0x00ff_ffff).then_some(value)
    }

    fn count(&mut self, maximum: usize) -> Option<usize> {
        let count = usize::try_from(self.word()?).ok()?;
        (count <= maximum).then_some(count)
    }

    fn dash(&mut self) -> Option<Vec<f64>> {
        self.collect(8, Self::number)
    }

    fn label(&mut self) -> Option<Label<'data>> {
        let anchor = self.units()?;
        let bounds = [self.unit()?, self.unit()?, self.unit()?, self.unit()?];
        let placement = self.byte()?;
        let inside = self.color()?;
        let run = self.run()?;
        (placement <= 8).then_some(Label {
            anchor,
            bounds,
            inside,
            placement,
            run,
        })
    }

    fn mark(&mut self) -> Option<Mark> {
        Some(match self.byte()? {
            0 => Mark::Bar {
                bounds: [self.unit()?, self.unit()?, self.unit()?, self.unit()?],
                fill: self.paint()?,
                hatch: self.byte()?,
                end: self.byte()?,
                thickness: self.number()?,
            },
            1 => Mark::Line(Line {
                points: self.points()?,
                color: self.paint()?,
                width: self.number()?.min(12.0_f64),
                dash: self.dash()?,
                smooth: if self.byte()? == 0 {
                    Curve::Straight
                } else {
                    Curve::Smooth
                },
            }),
            2 => Mark::Area {
                upper: self.points()?,
                lower: self.points()?,
                fill: self.paint()?,
                alpha: self.number()?.clamp(0.0_f64, 1.0_f64),
                smooth: if self.byte()? == 0 {
                    Curve::Straight
                } else {
                    Curve::Smooth
                },
            },
            3 => Mark::Dot {
                center: self.units()?,
                radius: self.number()?.min(48.0_f64),
                fill: self.paint()?,
                shape: self.byte()?,
            },
            4 => Mark::Rule {
                vertical: self.byte()? != 0,
                position: self.unit()?,
                color: self.paint()?,
                width: self.number()?.min(12.0_f64),
                dash: self.dash()?,
            },
            5 => Mark::Wedge {
                start: self.unit()?,
                end: self.unit()?,
                inner: self.number()?.clamp(0.0_f64, 0.95_f64),
                fill: self.paint()?,
                hatch: self.byte()?,
            },
            _ => return None,
        })
    }

    fn number(&mut self) -> Option<f64> {
        let value = f64::from_le_bytes(self.take(8)?.try_into().ok()?);
        (value.is_finite() && value.abs() <= 14_400.0_f64).then_some(value)
    }

    fn paint(&mut self) -> Option<u32> {
        let value = self.color()?;
        (value != NO_COLOR).then_some(value)
    }

    fn points(&mut self) -> Option<Vec<[f64; 2]>> {
        self.collect(POINTS, Self::units)
    }

    fn run(&mut self) -> Option<Run<'data>> {
        let face = self.count(63)?;
        let size = self.number()?;
        let tracking = self.number()?;
        let color = self.paint()?;
        let text = self.string()?;
        (size > 0.0_f64 && size <= 200.0_f64).then_some(Run {
            kind: 0,
            reference: 0,
            style: TextStyle {
                color,
                face,
                features: 0,
                language: 0,
                link: 0,
                note: 0,
                rise: 0.0_f64,
                size,
                tracking,
            },
            text,
        })
    }

    fn string(&mut self) -> Option<&'data str> {
        let length = self.count(64 * 1024)?;
        str::from_utf8(self.take(length)?).ok()
    }

    fn take(&mut self, size: usize) -> Option<&'data [u8]> {
        let (head, tail) = self.bytes.split_at_checked(size)?;
        self.bytes = tail;
        Some(head)
    }

    fn unit(&mut self) -> Option<f64> {
        let value = f64::from_le_bytes(self.take(8)?.try_into().ok()?);
        (value.is_finite() && value.abs() <= 1_000.0_f64).then_some(value)
    }

    fn units(&mut self) -> Option<[f64; 2]> {
        Some([self.unit()?, self.unit()?])
    }

    fn word(&mut self) -> Option<u32> {
        Some(u32::from_le_bytes(self.take(4)?.try_into().ok()?))
    }
}

pub(crate) fn parse(payload: &[u8]) -> Option<Graphic<'_>> {
    let mut cursor = Cursor { bytes: payload };
    let graphic = match cursor.byte()? {
        0 => {
            let source = cursor.bytes;
            cursor.bytes = &[];
            (!source.is_empty() && source.len() <= 2 * 1024 * 1024).then_some(Graphic::Svg(source))
        }
        1 => cursor.code().map(Graphic::Code),
        2 => cursor.chart().map(Graphic::Chart),
        #[cfg(feature = "art")]
        3 => cursor.run().map(Graphic::Math),
        #[cfg(feature = "art")]
        4 => cursor.run().map(Graphic::Diagram),
        _ => None,
    }?;
    cursor.bytes.is_empty().then_some(graphic)
}

pub(crate) const fn canvas(width: f64, height: f64, shapes: Vec<Shape>) -> Drawing {
    Drawing {
        fit: 0,
        shapes,
        view: Some([0.0_f64, 0.0_f64, width, height]),
    }
}

pub(crate) const fn tint(color: u32, opacity: f64) -> Tint {
    Tint {
        opacity,
        source: Source::Solid(color),
    }
}

pub(crate) fn path(
    fill: Option<Tint>,
    stroke: Option<Stroke>,
    dash: Vec<f64>,
    segments: Vec<Segment>,
) -> Shape {
    Shape::Path(
        Box::new(Paint {
            blend: 0,
            dash,
            even_odd: false,
            fill,
            phase: 0.0_f64,
            stroke,
        }),
        segments,
    )
}
