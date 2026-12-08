use alloc::rc::Rc;
use core::hash::{Hash, Hasher};
use core::{iter::repeat_with, mem, str};
use signature_kit_pdf_core::failure::{Failure, Outcome};

use crate::dither::{Art, parse as art};
use crate::graphic::{self, Graphic};
use crate::photo::Index as PhotoIndex;
#[cfg(feature = "photo")]
use crate::photo::{self, Photo};
use crate::vector::{Drawing, Segment, drawing, segments};

#[derive(Debug)]
pub(crate) struct Document<'data> {
    pub(crate) fonts: Vec<u32>,
    pub(crate) images: Vec<u32>,
    pub(crate) links: Vec<&'data str>,
    pub(crate) metadata: [&'data str; 3],
    #[cfg(feature = "photo")]
    pub(crate) photo_nodes: Vec<Photo>,
    #[cfg(feature = "photo")]
    pub(crate) photos: Vec<u32>,
    pub(crate) sections: Vec<Section<'data>>,
}

#[derive(Debug)]
pub(crate) struct First<'data> {
    pub(crate) background: Option<Node<'data>>,
    pub(crate) footer: Option<Node<'data>>,
    pub(crate) header: Option<Node<'data>>,
    pub(crate) margins: Option<[f64; 4]>,
}

#[derive(Debug)]
pub(crate) struct Section<'data> {
    pub(crate) background: Option<Node<'data>>,
    pub(crate) body: Node<'data>,
    pub(crate) first: Option<First<'data>>,
    pub(crate) footer: Node<'data>,
    #[cfg(feature = "graphics")]
    pub(crate) guard: Option<[f64; 2]>,
    pub(crate) header: Node<'data>,
    pub(crate) margins: [f64; 4],
    pub(crate) size: [f64; 2],
}

#[derive(Debug)]
pub(crate) struct Node<'data> {
    pub(crate) kind: Kind<'data>,
    pub(crate) style: Style,
}

#[derive(Debug)]
pub(crate) enum Kind<'data> {
    Anchor(&'data str, bool),
    Break,
    Clip(Vec<Segment>, Vec<Node<'data>>),
    Dither(Box<Art>),
    Drawing(Rc<Drawing>),
    Graphic(Graphic<'data>),
    Image(u32, bool),
    Layer(Vec<Node<'data>>),
    Link(&'data str, Vec<Node<'data>>),
    List(f64, Vec<(Node<'data>, Node<'data>)>),
    #[cfg_attr(
        not(feature = "photo"),
        expect(dead_code, reason = "photo nodes need the photo feature")
    )]
    Photo(PhotoIndex),
    Shape(Vec<PathCommand>),
    Table(usize, Vec<Node<'data>>),
    Text(Vec<Run<'data>>),
    View(Vec<Node<'data>>),
}

#[derive(Debug)]
pub(crate) enum PathCommand {
    Close,
    Curve([f64; 6]),
    Line([f64; 2]),
    Move([f64; 2]),
}

#[derive(Clone, Copy, Debug)]
pub(crate) struct TextStyle {
    pub(crate) color: u32,
    pub(crate) face: usize,
    pub(crate) link: u32,
    pub(crate) size: f64,
    pub(crate) tracking: f64,
}

impl TextStyle {
    pub(crate) const fn decoration(self) -> u8 {
        match self.color >> 24_i32 {
            1 => 1,
            2 => 2,
            _ => 0,
        }
    }
}

impl Eq for TextStyle {}

impl Hash for TextStyle {
    fn hash<H>(&self, state: &mut H)
    where
        H: Hasher,
    {
        let Self {
            color,
            face,
            link,
            size,
            tracking,
        } = *self;
        color.hash(state);
        face.hash(state);
        link.hash(state);
        size.to_bits().hash(state);
        tracking.to_bits().hash(state);
    }
}

impl PartialEq for TextStyle {
    fn eq(&self, other: &Self) -> bool {
        let Self {
            color,
            face,
            link,
            size,
            tracking,
        } = *self;
        let Self {
            color: other_color,
            face: other_face,
            link: other_link,
            size: other_size,
            tracking: other_tracking,
        } = *other;
        color == other_color
            && face == other_face
            && link == other_link
            && size.to_bits() == other_size.to_bits()
            && tracking.to_bits() == other_tracking.to_bits()
    }
}

#[derive(Debug)]
pub(crate) struct Run<'data> {
    pub(crate) kind: u8,
    pub(crate) style: TextStyle,
    pub(crate) text: &'data str,
}

#[derive(Debug)]
pub(crate) struct Style {
    pub(crate) align: u8,
    pub(crate) background: u32,
    pub(crate) basis: f64,
    pub(crate) border: u32,
    pub(crate) border_width: f64,
    pub(crate) fit: f64,
    pub(crate) flags: u8,
    pub(crate) gap: f64,
    pub(crate) grow: f64,
    pub(crate) height: f64,
    pub(crate) indent: f64,
    pub(crate) justify: u8,
    pub(crate) line_height: f64,
    pub(crate) margin: [f64; 4],
    pub(crate) max_height: f64,
    pub(crate) max_width: f64,
    pub(crate) min_height: f64,
    pub(crate) min_width: f64,
    pub(crate) opacity: f64,
    pub(crate) padding: [f64; 4],
    pub(crate) radius: f64,
    pub(crate) rotate: f64,
    pub(crate) shrink: f64,
    pub(crate) sides: [f64; 4],
    pub(crate) text_align: u8,
    pub(crate) width: f64,
}

#[derive(Debug)]
pub(crate) struct Reader<'data> {
    bytes: &'data [u8],
    links: Vec<&'data str>,
    nodes: usize,
    #[cfg(feature = "photo")]
    photos: Vec<Photo>,
    shapes: usize,
}

impl Style {
    pub(crate) const fn column(&self) -> bool {
        self.flags & 1 != 0
    }
    pub(crate) const fn fit_single_line(&self) -> bool {
        self.flags & 32 != 0
    }

    pub(crate) const fn keep(&self) -> bool {
        self.flags & 4 != 0
    }
    pub(crate) const fn keep_with_next(&self) -> bool {
        self.flags & 128 != 0
    }
    pub(crate) fn sided(&self) -> bool {
        self.sides.iter().any(|side| *side > 0.0_f64)
    }
    pub(crate) const fn widow(&self) -> bool {
        self.flags & 8 != 0
    }
    pub(crate) const fn wrap(&self) -> bool {
        self.flags & 2 != 0
    }
}

impl<'data> Reader<'data> {
    fn blob(&mut self) -> Option<&'data [u8]> {
        let length = self.count(64 * 1024 * 1024)?;
        self.take(length)
    }

    pub(crate) fn byte(&mut self) -> Option<u8> {
        self.take(1)?.first().copied()
    }

    fn children(&mut self, depth: usize) -> Option<Vec<Node<'data>>> {
        {
            let count = self.count(10_000)?;
            repeat_with(|| self.node(depth)).take(count)
        }
        .collect()
    }

    pub(crate) fn count(&mut self, maximum: usize) -> Option<usize> {
        let count = usize::try_from(self.word()?).ok()?;
        (count <= maximum).then_some(count)
    }

    fn document(&mut self) -> Option<Document<'data>> {
        if self.take(4)? != b"SKC2" {
            return None;
        }
        let font_count = self.count(64)?;
        let image_count = self.count(256)?;
        #[cfg_attr(
            not(feature = "photo"),
            expect(unused_variables, reason = "photo ids need the photo feature")
        )]
        let photo_count = self.count(if cfg!(feature = "photo") { 64 } else { 0 })?;
        let fonts = repeat_with(|| self.word())
            .take(font_count)
            .collect::<Option<_>>()?;
        let images = repeat_with(|| self.word())
            .take(image_count)
            .collect::<Option<_>>()?;
        #[cfg(feature = "photo")]
        let photos = repeat_with(|| self.word())
            .take(photo_count)
            .collect::<Option<_>>()?;
        let metadata = [self.string()?, self.string()?, self.string()?];
        let sections = {
            let count = self.count(1000)?;
            repeat_with(|| self.section()).take(count)
        }
        .collect::<Option<Vec<_>>>()?;
        (!sections.is_empty() && self.bytes.is_empty()).then_some(Document {
            fonts,
            images,
            links: mem::take(&mut self.links),
            metadata,
            #[cfg(feature = "photo")]
            photo_nodes: mem::take(&mut self.photos),
            #[cfg(feature = "photo")]
            photos,
            sections,
        })
    }

    fn edges(&mut self) -> Option<[f64; 4]> {
        Some([
            self.number()?,
            self.number()?,
            self.number()?,
            self.number()?,
        ])
    }

    fn first(&mut self) -> Option<First<'data>> {
        let flags = self.byte()?;
        if flags & !0b1111 != 0 {
            return None;
        }
        let margins = if flags & 1 == 0 {
            None
        } else {
            Some(self.edges()?)
        };
        let header = if flags & 2 == 0 {
            None
        } else {
            Some(self.node(0)?)
        };
        let footer = if flags & 4 == 0 {
            None
        } else {
            Some(self.node(0)?)
        };
        let background = if flags & 8 == 0 {
            None
        } else {
            Some(self.node(0)?)
        };
        Some(First {
            background,
            footer,
            header,
            margins,
        })
    }

    pub(crate) const fn new(bytes: &'data [u8]) -> Self {
        Self {
            bytes,
            links: Vec::new(),
            nodes: 0,
            #[cfg(feature = "photo")]
            photos: Vec::new(),
            shapes: 0,
        }
    }

    fn node(&mut self, depth: usize) -> Option<Node<'data>> {
        self.nodes = self.nodes.checked_add(1)?;
        if depth > 48 || self.nodes > 50_000 {
            return None;
        }
        let next = depth.saturating_add(1);
        let tag = self.byte()?;
        let style = self.style()?;
        let kind = match tag {
            0 => Kind::View(self.children(next)?),
            1 => Kind::Text(
                {
                    let count = self.count(10_000)?;
                    repeat_with(|| self.run()).take(count)
                }
                .collect::<Option<_>>()?,
            ),
            2 => Kind::Image(self.word()?, self.byte()? != 0),
            3 => Kind::Shape(
                {
                    let count = self.count(10_000)?;
                    repeat_with(|| self.path_command()).take(count)
                }
                .collect::<Option<_>>()?,
            ),
            4 => Kind::Anchor(self.string()?, self.byte()? != 0),
            5 => Kind::Break,
            6 => Kind::Table(self.count(128)?, self.children(next)?),
            7 => Kind::Link(self.string()?, self.children(next)?),
            32 => Kind::Layer(self.children(next)?),
            33 => Kind::Clip(segments(self)?, self.children(next)?),
            34 => Kind::Drawing(Rc::new(drawing(self)?)),
            35 | 36 => Kind::Dither(Box::new(art(self, tag)?)),
            #[cfg(feature = "photo")]
            37 => {
                let parsed = photo::parse(self)?;
                if self.photos.len() >= 256 {
                    return None;
                }
                self.photos.push(parsed);
                Kind::Photo(PhotoIndex(self.photos.len().saturating_sub(1)))
            }
            8 => {
                let marker = self.number()?;
                let count = self.count(10_000)?;
                Kind::List(
                    marker,
                    repeat_with(|| Some((self.node(next)?, self.node(next)?)))
                        .take(count)
                        .collect::<Option<_>>()?,
                )
            }
            20 => Kind::Graphic(graphic::parse(self.blob()?)?),
            _ => return None,
        };
        Some(Node { kind, style })
    }

    pub(crate) fn number(&mut self) -> Option<f64> {
        let value = f64::from_le_bytes(self.take(8)?.try_into().ok()?);
        (value.is_finite() && value.abs() <= 14400.0).then_some(value)
    }

    fn path_command(&mut self) -> Option<PathCommand> {
        match self.byte()? {
            0 => Some(PathCommand::Move(self.point()?)),
            1 => Some(PathCommand::Line(self.point()?)),
            2 => Some(PathCommand::Curve([
                self.number()?,
                self.number()?,
                self.number()?,
                self.number()?,
                self.number()?,
                self.number()?,
            ])),
            3 => Some(PathCommand::Close),
            _ => None,
        }
    }

    fn point(&mut self) -> Option<[f64; 2]> {
        Some([self.number()?, self.number()?])
    }

    fn run(&mut self) -> Option<Run<'data>> {
        let packed = self.byte()?;
        let kind = packed & 0x3f;
        if kind > 4 {
            return None;
        }
        let decoration = if packed & 0x80 == 0 {
            0
        } else {
            let value = self.byte()?;
            if value == 0 || value > 2 {
                return None;
            }
            value
        };
        let link = if packed & 0x40 == 0 {
            0
        } else {
            let uri = self.string()?;
            if !link_allowed(uri) {
                return None;
            }
            self.links.push(uri);
            u32::try_from(self.links.len()).ok()?
        };
        let face = self.count(63)?;
        let size = self.number()?;
        let tracking = self.number()?;
        let color = self.word()? & 0x00ff_ffff;
        Some(Run {
            kind,
            style: TextStyle {
                color: color | (u32::from(decoration) << 24_i32),
                face,
                link,
                size,
                tracking,
            },
            text: self.string()?,
        })
    }

    fn section(&mut self) -> Option<Section<'data>> {
        let size = self.point()?;
        let margins = self.edges()?;
        let header = self.node(0)?;
        let footer = self.node(0)?;
        let body = self.node(0)?;
        let flags = self.byte()?;
        if flags & !0b111 != 0 {
            return None;
        }
        let background = if flags & 1 == 0 {
            None
        } else {
            Some(self.node(0)?)
        };
        let first = if flags & 2 == 0 {
            None
        } else {
            Some(self.first()?)
        };
        #[cfg(feature = "graphics")]
        let guard = if flags & 4 == 0 {
            None
        } else {
            let edge = self.number()?;
            let coverage = self.number()?;
            if coverage > 1.0_f64 {
                return None;
            }
            Some([edge, coverage])
        };
        #[cfg(not(feature = "graphics"))]
        if flags & 4 != 0 {
            let _guard: &[u8] = self.take(16)?;
        }
        Some(Section {
            background,
            body,
            first,
            footer,
            #[cfg(feature = "graphics")]
            guard,
            header,
            margins,
            size,
        })
    }

    pub(crate) fn shape(&mut self, count: usize) -> Option<()> {
        self.shapes = self.shapes.checked_add(count)?;
        (self.shapes <= 400_000).then_some(())
    }

    pub(crate) fn string(&mut self) -> Option<&'data str> {
        str::from_utf8(self.blob()?).ok()
    }

    fn style(&mut self) -> Option<Style> {
        let flags = self.byte()?;
        Some(Style {
            flags,
            justify: self.byte()?,
            align: self.byte()?,
            text_align: self.byte()?,
            background: self.word()?,
            border: self.word()?,
            width: self.number()?,
            height: self.number()?,
            min_width: self.number()?,
            max_width: self.number()?,
            min_height: self.number()?,
            max_height: self.number()?,
            margin: self.edges()?,
            padding: self.edges()?,
            gap: self.number()?,
            radius: self.number()?,
            border_width: self.number()?,
            opacity: self.number()?,
            grow: self.number()?,
            shrink: self.number()?,
            basis: self.number()?,
            line_height: self.number()?,
            rotate: if flags & 16 == 0 {
                0.0
            } else {
                let value = self.number()?;
                if !(-360.0..=360.0).contains(&value) {
                    return None;
                }
                value
            },
            fit: if flags & 32 == 0 {
                0.8
            } else {
                let value = self.number()?;
                if !(0.05..=1.0).contains(&value) {
                    return None;
                }
                value
            },
            sides: if flags & 64 == 0 {
                [0.0; 4]
            } else {
                let sides = self.edges()?;
                if sides.iter().any(|side| *side < 0.0_f64) {
                    return None;
                }
                sides
            },
            indent: if flags & 64 == 0 { 0.0 } else { self.number()? },
        })
    }

    fn take(&mut self, size: usize) -> Option<&'data [u8]> {
        let (head, tail) = self.bytes.split_at_checked(size)?;
        self.bytes = tail;
        Some(head)
    }

    pub(crate) fn word(&mut self) -> Option<u32> {
        Some(u32::from_le_bytes(self.take(4)?.try_into().ok()?))
    }
}

pub(crate) fn link_allowed(uri: &str) -> bool {
    ["https://", "http://", "mailto:", "tel:"]
        .iter()
        .any(|prefix| uri.starts_with(prefix))
        && !uri.chars().any(char::is_control)
}

pub(crate) fn parse(bytes: &[u8]) -> Outcome<Document<'_>> {
    Reader::new(bytes)
        .document()
        .ok_or_else(|| Failure::request("Invalid compose request"))
}

#[cfg(test)]
mod tests {
    use super::parse;

    fn request(flags: u8, tail: &[f64]) -> Vec<u8> {
        let mut bytes = b"SKC2".to_vec();
        let word = |out: &mut Vec<u8>, value: u32| out.extend_from_slice(&value.to_le_bytes());
        let number = |out: &mut Vec<u8>, value: f64| out.extend_from_slice(&value.to_le_bytes());
        for value in [0, 0, 0, 0, 0, 0, 1] {
            word(&mut bytes, value);
        }
        for value in [600.0_f64, 800.0_f64, 50.0_f64, 50.0_f64, 50.0_f64, 50.0_f64] {
            number(&mut bytes, value);
        }
        for _band in 0..3_u8 {
            bytes.extend_from_slice(&[0, 1, 0, 0, 0]);
            word(&mut bytes, u32::MAX);
            word(&mut bytes, u32::MAX);
            for _measure in 0..22_u8 {
                number(&mut bytes, 0.0_f64);
            }
            word(&mut bytes, 0);
        }
        bytes.push(flags);
        for value in tail {
            number(&mut bytes, *value);
        }
        bytes
    }

    #[test]
    fn a_print_safe_guard_follows_the_section_flags_in_every_build() {
        let requests = [
            request(0, &[]),
            request(4, &[16.0_f64, 0.08_f64]),
            request(4, &[16.0_f64, -1.0_f64]),
        ];
        let [plain, guarded, open] = requests.each_ref().map(|bytes| parse(bytes).unwrap());
        assert_eq!(plain.sections.len(), 1);
        #[cfg(feature = "graphics")]
        {
            let guards = [&plain, &guarded, &open].map(|document| {
                document
                    .sections
                    .first()
                    .and_then(|section| section.guard)
                    .map(|guard| guard.map(f64::to_bits))
            });
            assert_eq!(
                guards,
                [
                    None,
                    Some([16.0_f64, 0.08_f64].map(f64::to_bits)),
                    Some([16.0_f64, -1.0_f64].map(f64::to_bits)),
                ]
            );
            let open_edge = request(4, &[-14_400.0_f64, 0.08_f64]);
            let bleed = parse(&open_edge).unwrap();
            assert_eq!(
                bleed.sections.first().and_then(|section| section.guard),
                Some([-14_400.0_f64, 0.08_f64])
            );
            let _excess = parse(&request(4, &[16.0_f64, 1.5_f64])).unwrap_err();
        }
        assert_eq!(guarded.sections.len() + open.sections.len(), 2);
        let _truncated = parse(&request(4, &[16.0_f64])).unwrap_err();
        let _trailing = parse(&request(0, &[16.0_f64, 0.08_f64])).unwrap_err();
        let _unknown = parse(&request(8, &[])).unwrap_err();
    }
}
