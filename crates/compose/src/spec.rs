use alloc::rc::Rc;
#[cfg(not(feature = "typography"))]
use core::convert::Infallible;
use core::hash::{Hash, Hasher};
use core::{mem, str};
use signature_kit_pdf_core::failure::{Failure, Outcome};

use crate::dither::{Held, parse as art};
use crate::graphic::{self, Graphic};
use crate::photo::Index as PhotoIndex;
#[cfg(feature = "photo")]
use crate::photo::{self, Photo};
use crate::vector::{Drawing, Segment, drawing, segments};

pub(crate) const FEATURE_LIGATURES: u8 = 1;
pub(crate) const FEATURE_NO_KERNING: u8 = 128;

pub(crate) const LANGUAGE_PORTUGUESE: u8 = 1;
pub(crate) const LANGUAGE_ENGLISH: u8 = 2;

#[cfg(feature = "typography")]
pub(crate) const AVAILABLE: Option<Available> = Some(Available(()));
#[cfg(not(feature = "typography"))]
pub(crate) const AVAILABLE: Option<Available> = None;

#[derive(Debug)]
pub(crate) struct Document<'data> {
    pub(crate) extension: Extension<'data>,
    pub(crate) fonts: Vec<u32>,
    pub(crate) images: Vec<u32>,
    pub(crate) links: Vec<&'data str>,
    pub(crate) metadata: [&'data str; 3],
    #[cfg(feature = "photo")]
    pub(crate) photo_nodes: Vec<Photo>,
    #[cfg(feature = "photo")]
    pub(crate) photos: Vec<u32>,
    pub(crate) references: Vec<&'data str>,
    pub(crate) sections: Vec<Section<'data>>,
}

impl Document<'_> {
    pub(crate) fn validate_metadata(&self) -> Outcome<()> {
        if !valid_date(self.metadata[2])
            || self
                .extension
                .attachments
                .iter()
                .any(|file| !valid_date(file.modified))
        {
            return Err(Failure::request("Invalid PDF date"));
        }
        #[cfg(feature = "typography")]
        if self.extension.conformance == Conformance::PdfA3b
            && [self.metadata[0], self.metadata[1], self.extension.subject, self.extension.keywords]
                .iter()
                .any(|value| value.chars().any(|ch| matches!(ch,
                    '\0'..='\u{8}' | '\u{b}' | '\u{c}' | '\u{e}'..='\u{1f}' | '\u{fffe}' | '\u{ffff}'
                ))) {
            return Err(Failure::request("Invalid XML character in PDF/A metadata"));
        }
        Ok(())
    }
}

#[derive(Debug, Default)]
pub(crate) struct Extension<'data> {
    pub(crate) attachments: Vec<Attachment<'data>>,
    #[cfg(feature = "typography")]
    pub(crate) conformance: Conformance,
    pub(crate) keywords: &'data str,
    pub(crate) language: &'data str,
    pub(crate) notes: Vec<Node<'data>>,
    pub(crate) subject: &'data str,
}

#[derive(Debug)]
pub(crate) struct Attachment<'data> {
    pub(crate) bytes: &'data [u8],
    pub(crate) description: &'data str,
    pub(crate) media_type: &'data str,
    pub(crate) modified: &'data str,
    pub(crate) name: &'data str,
    pub(crate) relationship: Relationship,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum Relationship {
    Alternative,
    Data,
    Source,
    Supplement,
    Unspecified,
}

impl Relationship {
    pub(crate) const fn name(self) -> &'static str {
        match self {
            Self::Alternative => "Alternative",
            Self::Data => "Data",
            Self::Source => "Source",
            Self::Supplement => "Supplement",
            Self::Unspecified => "Unspecified",
        }
    }

    const fn parse(byte: u8) -> Option<Self> {
        match byte {
            0 => Some(Self::Source),
            1 => Some(Self::Data),
            2 => Some(Self::Alternative),
            3 => Some(Self::Supplement),
            4 => Some(Self::Unspecified),
            _ => None,
        }
    }
}

#[cfg(feature = "typography")]
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub(crate) enum Conformance {
    PdfA3b,
    #[default]
    Plain,
}

#[cfg(feature = "typography")]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum Balance {
    Balanced,
    Filled,
}

#[cfg(feature = "typography")]
#[derive(Debug)]
pub(crate) struct Columns<'data> {
    pub(crate) balance: Balance,
    pub(crate) children: Vec<Node<'data>>,
    pub(crate) count: usize,
    pub(crate) gap: f64,
}

#[cfg(feature = "typography")]
type Gate = ();
#[cfg(not(feature = "typography"))]
type Gate = Infallible;

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub(crate) struct Available(pub(crate) Gate);

#[derive(Debug)]
pub(crate) struct Mark<'data> {
    pub(crate) _available: Available,
    pub(crate) id: &'data str,
    pub(crate) level: u8,
    pub(crate) title: &'data str,
}

#[cfg_attr(
    not(feature = "typography"),
    expect(
        dead_code,
        reason = "only the typography build parses outline marks and form fields"
    )
)]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum FieldKind {
    Checkbox,
    Text,
}

#[derive(Debug)]
pub(crate) struct Field<'data> {
    pub(crate) _available: Available,
    pub(crate) checked: bool,
    pub(crate) kind: FieldKind,
    pub(crate) lines: Lines,
    pub(crate) name: &'data str,
    pub(crate) size: f64,
    pub(crate) value: &'data str,
}

#[cfg_attr(
    not(feature = "typography"),
    expect(
        dead_code,
        reason = "only the typography build parses outline marks and form fields"
    )
)]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum Lines {
    Multiple,
    Single,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum Anchor<'data> {
    Rubric,
    SignatureField(&'data str),
    Text,
}

#[derive(Debug)]
pub(crate) struct First<'data> {
    pub(crate) background: Option<Node<'data>>,
    pub(crate) footer: Option<Node<'data>>,
    pub(crate) header: Option<Node<'data>>,
    pub(crate) margins: Option<[f64; 4]>,
}

#[cfg(feature = "typography")]
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub(crate) enum Binding {
    #[default]
    Left,
    Right,
}

#[cfg(feature = "typography")]
#[derive(Debug)]
pub(crate) struct BookMaster<'data> {
    pub(crate) binding: Binding,
    pub(crate) inside: f64,
    pub(crate) outside: f64,
    pub(crate) page_break: PageBreak,
    pub(crate) recto_header: Option<Node<'data>>,
    pub(crate) suppress_opener_header: bool,
    pub(crate) verso_header: Option<Node<'data>>,
}

#[cfg(feature = "typography")]
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub(crate) struct DropCap {
    pub(crate) lines: u8,
    pub(crate) standoff_tenths: u16,
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub(crate) enum PageBreak {
    #[default]
    Any,
    #[cfg(feature = "typography")]
    Even,
    #[cfg(feature = "typography")]
    Odd,
}

#[cfg(feature = "typography")]
#[derive(Debug)]
pub(crate) enum SceneBreakKind<'data> {
    Asterism {
        style: TextStyle,
        text: &'data str,
    },
    Rule {
        color: u32,
        thickness: f64,
        width: f64,
    },
}

#[cfg(feature = "typography")]
#[derive(Debug)]
pub(crate) struct SceneBreak<'data> {
    pub(crate) kind: SceneBreakKind<'data>,
    pub(crate) space_after: f64,
    pub(crate) space_before: f64,
}

#[derive(Debug)]
pub(crate) struct Section<'data> {
    pub(crate) background: Option<Node<'data>>,
    pub(crate) body: Node<'data>,
    #[cfg(feature = "typography")]
    pub(crate) book: Option<Box<BookMaster<'data>>>,
    pub(crate) first: Option<First<'data>>,
    pub(crate) footer: Node<'data>,
    #[cfg(feature = "art")]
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
    Anchor(&'data str, Anchor<'data>),
    Break(PageBreak),
    Clip(Vec<Segment>, Vec<Node<'data>>),
    #[cfg(feature = "typography")]
    Columns(Columns<'data>),
    Dither(Held),
    Drawing(Rc<Drawing>),
    #[cfg_attr(
        not(feature = "typography"),
        expect(
            dead_code,
            reason = "only the typography build parses outline marks and form fields"
        )
    )]
    Field(Field<'data>),
    Graphic(Graphic<'data>),
    Image(u32, bool),
    Layer(Vec<Node<'data>>),
    Link(&'data str, Vec<Node<'data>>),
    List(f64, Vec<(Node<'data>, Node<'data>)>),
    #[cfg_attr(
        not(feature = "typography"),
        expect(
            dead_code,
            reason = "only the typography build parses outline marks and form fields"
        )
    )]
    Mark(Mark<'data>),
    #[cfg_attr(
        not(feature = "photo"),
        expect(dead_code, reason = "photo nodes need the photo feature")
    )]
    Photo(PhotoIndex),
    #[cfg(feature = "typography")]
    SceneBreak(Box<SceneBreak<'data>>),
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

#[derive(Clone, Copy, Debug, Default)]
pub(crate) struct TextStyle {
    pub(crate) color: u32,
    pub(crate) face: usize,
    pub(crate) features: u8,
    pub(crate) language: u8,
    pub(crate) link: u32,
    pub(crate) note: u32,
    pub(crate) rise: f64,
    pub(crate) size: f64,
    pub(crate) tracking: f64,
}

#[cfg(feature = "typography")]
impl DropCap {
    pub(crate) const NONE: Self = Self {
        lines: 0,
        standoff_tenths: 0,
    };

    pub(crate) fn standoff(self) -> f64 {
        f64::from(self.standoff_tenths) * 0.1_f64
    }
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
            features,
            language,
            link,
            note,
            rise,
            size,
            tracking,
        } = *self;
        color.hash(state);
        face.hash(state);
        features.hash(state);
        language.hash(state);
        link.hash(state);
        note.hash(state);
        rise.to_bits().hash(state);
        size.to_bits().hash(state);
        tracking.to_bits().hash(state);
    }
}

impl PartialEq for TextStyle {
    fn eq(&self, other: &Self) -> bool {
        let Self {
            color,
            face,
            features,
            language,
            link,
            note,
            rise,
            size,
            tracking,
        } = *self;
        let Self {
            color: other_color,
            face: other_face,
            features: other_features,
            language: other_language,
            link: other_link,
            note: other_note,
            rise: other_rise,
            size: other_size,
            tracking: other_tracking,
        } = *other;
        color == other_color
            && face == other_face
            && features == other_features
            && language == other_language
            && link == other_link
            && note == other_note
            && rise.to_bits() == other_rise.to_bits()
            && size.to_bits() == other_size.to_bits()
            && tracking.to_bits() == other_tracking.to_bits()
    }
}

#[derive(Debug)]
pub(crate) struct Run<'data> {
    pub(crate) kind: u8,
    pub(crate) reference: u32,
    pub(crate) style: TextStyle,
    pub(crate) text: &'data str,
}

#[derive(Clone, Debug)]
pub(crate) struct Style {
    pub(crate) align: u8,
    pub(crate) background: u32,
    pub(crate) basis: f64,
    pub(crate) border: u32,
    pub(crate) border_width: f64,
    #[cfg(feature = "typography")]
    pub(crate) drop_cap: DropCap,
    pub(crate) fit: f64,
    pub(crate) flags: u8,
    pub(crate) gap: f64,
    pub(crate) grow: f64,
    #[cfg(feature = "typography")]
    pub(crate) hanging_punctuation: bool,
    pub(crate) height: f64,
    pub(crate) hyphens: Hyphens,
    pub(crate) indent: f64,
    pub(crate) justify: u8,
    pub(crate) line_height: f64,
    pub(crate) margin: [f64; 4],
    pub(crate) max_height: f64,
    pub(crate) max_width: f64,
    pub(crate) min_height: f64,
    pub(crate) min_width: f64,
    pub(crate) opacity: f64,
    #[cfg(feature = "typography")]
    pub(crate) orphans: u8,
    pub(crate) padding: [f64; 4],
    pub(crate) radius: f64,
    pub(crate) rotate: f64,
    pub(crate) shrink: f64,
    pub(crate) sides: [f64; 4],
    pub(crate) text_align: u8,
    #[cfg(feature = "typography")]
    pub(crate) widows: u8,
    pub(crate) width: f64,
    pub(crate) wrap: Wrap,
}

#[derive(Clone, Copy, Debug, Default, Eq, Hash, PartialEq)]
pub(crate) enum Wrap {
    #[default]
    Greedy,
    Pretty,
}

#[derive(Clone, Copy, Debug, Default, Eq, Hash, PartialEq)]
pub(crate) enum Hyphens {
    Automatic,
    #[default]
    Manual,
}

#[derive(Debug)]
pub(crate) struct Reader<'data> {
    bytes: &'data [u8],
    links: Vec<&'data str>,
    nodes: usize,
    #[cfg(feature = "photo")]
    photos: Vec<Photo>,
    references: Vec<&'data str>,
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

    #[cfg(feature = "typography")]
    #[inline(never)]
    fn book(&mut self) -> Option<BookMaster<'data>> {
        let binding = match self.byte()? {
            0 => Binding::Left,
            1 => Binding::Right,
            _ => return None,
        };
        let page_break = self.page_break()?;
        let inside = self.number()?;
        let outside = self.number()?;
        if inside < 0.0_f64 || outside < 0.0_f64 {
            return None;
        }
        let flags = self.byte()?;
        if flags & !0b111 != 0 {
            return None;
        }
        let verso_header = if flags & 2 == 0 {
            None
        } else {
            Some(self.node(0)?)
        };
        let recto_header = if flags & 4 == 0 {
            None
        } else {
            Some(self.node(0)?)
        };
        Some(BookMaster {
            binding,
            inside,
            outside,
            page_break,
            recto_header,
            suppress_opener_header: flags & 1 != 0,
            verso_header,
        })
    }

    pub(crate) fn byte(&mut self) -> Option<u8> {
        self.take(1)?.first().copied()
    }

    fn children(&mut self, depth: usize) -> Option<Vec<Node<'data>>> {
        self.collect(100_000, |reader| reader.node(depth))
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
        let fonts = self.words(font_count)?;
        let images = self.words(image_count)?;
        #[cfg(feature = "photo")]
        let photos = self.words(photo_count)?;
        let metadata = [self.string()?, self.string()?, self.string()?];
        let sections = self.collect(10_000, Self::section)?;
        let extension = if self.bytes.is_empty() {
            Extension::default()
        } else {
            self.extension()?
        };
        (!sections.is_empty() && self.bytes.is_empty()).then_some(Document {
            extension,
            fonts,
            images,
            links: mem::take(&mut self.links),
            metadata,
            #[cfg(feature = "photo")]
            photo_nodes: mem::take(&mut self.photos),
            #[cfg(feature = "photo")]
            photos,
            references: mem::take(&mut self.references),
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

    fn extension(&mut self) -> Option<Extension<'data>> {
        if self.take(4)? != b"SKX1" {
            return None;
        }
        let subject = self.string()?;
        let keywords = self.string()?;
        let language = self.string()?;
        if language.len() > 35
            || !language
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
        {
            return None;
        }
        if cfg!(not(feature = "typography")) {
            return (self.word()? == 0 && self.word()? == 0).then(|| Extension {
                keywords,
                language,
                subject,
                ..Extension::default()
            });
        }
        let notes = self.children(1)?;
        let attachments = self.collect(64, |reader| {
            Some(Attachment {
                bytes: reader.blob()?,
                name: reader.string()?,
                media_type: reader.string()?,
                description: reader.string()?,
                modified: reader.string()?,
                relationship: Relationship::parse(reader.byte()?)?,
            })
        })?;
        if attachments.iter().any(|attachment| {
            attachment.name.is_empty()
                || attachment.name.chars().any(char::is_control)
                || !attachment.media_type.bytes().all(|byte| {
                    byte.is_ascii_alphanumeric() || matches!(byte, b'/' | b'.' | b'+' | b'-')
                })
        }) {
            return None;
        }
        #[cfg(feature = "typography")]
        let conformance = if self.bytes.is_empty() {
            Conformance::Plain
        } else {
            match self.byte()? {
                1 => Conformance::PdfA3b,
                _ => return None,
            }
        };
        Some(Extension {
            attachments,
            #[cfg(feature = "typography")]
            conformance,
            keywords,
            language,
            notes,
            subject,
        })
    }

    #[cfg(feature = "typography")]
    fn field(&mut self) -> Option<Kind<'data>> {
        let kind = match self.byte()? {
            0 => FieldKind::Text,
            1 => FieldKind::Checkbox,
            _ => return None,
        };
        let flags = self.byte()?;
        if flags & !0b11 != 0 {
            return None;
        }
        let name = self.string()?;
        let value = self.string()?;
        let size = self.number()?;
        if name.is_empty() || name.contains('.') || name.chars().any(char::is_control) {
            return None;
        }
        Some(Kind::Field(Field {
            _available: Available(()),
            checked: flags & 2 != 0,
            kind,
            lines: if flags & 1 == 0 {
                Lines::Single
            } else {
                Lines::Multiple
            },
            name,
            size,
            value,
        }))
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

    #[cfg(feature = "typography")]
    fn mark(&mut self) -> Option<Kind<'data>> {
        let id = self.string()?;
        let level = self.byte()?;
        let title = self.string()?;
        if !reference_allowed(id) || level > 6 {
            return None;
        }
        Some(Kind::Mark(Mark {
            _available: Available(()),
            id,
            level,
            title,
        }))
    }

    pub(crate) const fn new(bytes: &'data [u8]) -> Self {
        Self {
            bytes,
            links: Vec::new(),
            nodes: 0,
            #[cfg(feature = "photo")]
            photos: Vec::new(),
            references: Vec::new(),
            shapes: 0,
        }
    }

    fn node(&mut self, depth: usize) -> Option<Node<'data>> {
        self.nodes = self.nodes.checked_add(1)?;
        if depth > 48 || self.nodes > 500_000 {
            return None;
        }
        let next = depth.saturating_add(1);
        let tag = self.byte()?;
        let style = self.style()?;
        let kind = match tag {
            0 => Kind::View(self.children(next)?),
            1 => Kind::Text(self.collect(10_000, Self::run)?),
            2 => Kind::Image(self.word()?, self.byte()? != 0),
            3 => Kind::Shape(self.collect(10_000, Self::path_command)?),
            4 => Kind::Anchor(
                self.string()?,
                match self.byte()? {
                    0 => Anchor::Text,
                    1 => Anchor::SignatureField(""),
                    2 => Anchor::Rubric,
                    3 => Anchor::SignatureField(self.string()?),
                    _ => return None,
                },
            ),
            5 => Kind::Break(PageBreak::Any),
            6 => Kind::Table(self.count(128)?, self.children(next)?),
            7 => Kind::Link(self.string()?, self.children(next)?),
            32 => Kind::Layer(self.children(next)?),
            33 => Kind::Clip(segments(self)?, self.children(next)?),
            34 => Kind::Drawing(Rc::new(drawing(self)?)),
            35 | 36 => art(self, tag).map(Kind::Dither)?,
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
                Kind::List(
                    marker,
                    self.collect(10_000, |reader| {
                        Some((reader.node(next)?, reader.node(next)?))
                    })?,
                )
            }
            48..=52 if cfg!(not(feature = "typography")) => return None,
            #[cfg(feature = "typography")]
            48 => {
                let count = usize::from(self.byte()?);
                if !(1..=6).contains(&count) {
                    return None;
                }
                let gap = self.number()?;
                let balance = match self.byte()? {
                    0 => Balance::Filled,
                    1 => Balance::Balanced,
                    _ => return None,
                };
                Kind::Columns(Columns {
                    balance,
                    children: self.children(next)?,
                    count,
                    gap,
                })
            }
            #[cfg(feature = "typography")]
            49 => self.mark()?,
            #[cfg(feature = "typography")]
            50 => self.field()?,
            #[cfg(feature = "typography")]
            51 => Kind::Break(self.page_break()?),
            #[cfg(feature = "typography")]
            52 => self.scene_break()?,
            20 => Kind::Graphic(graphic::parse(self.blob()?)?),
            _ => return None,
        };
        Some(Node { kind, style })
    }

    pub(crate) fn number(&mut self) -> Option<f64> {
        let value = f64::from_le_bytes(self.take(8)?.try_into().ok()?);
        (value.is_finite() && value.abs() <= 14400.0).then_some(value)
    }

    #[cfg(feature = "typography")]
    fn page_break(&mut self) -> Option<PageBreak> {
        match self.byte()? {
            0 => Some(PageBreak::Any),
            1 => Some(PageBreak::Odd),
            2 => Some(PageBreak::Even),
            _ => None,
        }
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
        let kind = packed & 0x1f;
        if kind > 7 || (cfg!(not(feature = "typography")) && kind > 4) {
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
        let (features, language, rise, note) = if packed & 0x20 == 0 {
            (0, 0, 0.0_f64, 0)
        } else {
            (self.byte()?, self.byte()?, self.number()?, self.word()?)
        };
        if language > LANGUAGE_ENGLISH.saturating_add(1)
            || (cfg!(not(feature = "typography"))
                && (features != 0 || note != 0 || rise.to_bits() != 0))
        {
            return None;
        }
        let face = self.count(63)?;
        let size = self.number()?;
        let tracking = self.number()?;
        let color = self.word()? & 0x00ff_ffff;
        let text = self.string()?;
        if cfg!(not(feature = "typography"))
            && text.as_bytes().windows(2).any(|pair| pair == [0xc2, 0xad])
        {
            return None;
        }
        let reference = if kind == 5 {
            if !reference_allowed(text) {
                return None;
            }
            self.references.push(text);
            u32::try_from(self.references.len()).ok()?
        } else if kind == 7 {
            let level = text.as_bytes().first().copied()?;
            if text.len() != 1 || !(b'0'..=b'6').contains(&level) {
                return None;
            }
            u32::from(level.saturating_sub(b'0'))
        } else {
            0
        };
        if kind == 6 && text.chars().count() != 1 {
            return None;
        }
        Some(Run {
            kind,
            reference,
            style: TextStyle {
                color: color | (u32::from(decoration) << 24_i32),
                face,
                features,
                language,
                link,
                note,
                rise,
                size,
                tracking,
            },
            text,
        })
    }

    #[cfg(feature = "typography")]
    #[inline(never)]
    fn scene_break(&mut self) -> Option<Kind<'data>> {
        let kind = match self.byte()? {
            0 => {
                let face = self.count(63)?;
                let size = self.number()?;
                let tracking = self.number()?;
                let color = self.word()? & 0x00ff_ffff;
                let text = self.string()?;
                if size <= 0.0_f64 || text.is_empty() {
                    return None;
                }
                SceneBreakKind::Asterism {
                    style: TextStyle {
                        color,
                        face,
                        size,
                        tracking,
                        ..TextStyle::default()
                    },
                    text,
                }
            }
            1 => {
                let width = self.number()?;
                let thickness = self.number()?;
                let color = self.word()? & 0x00ff_ffff;
                if width <= 0.0_f64 || thickness <= 0.0_f64 {
                    return None;
                }
                SceneBreakKind::Rule {
                    color,
                    thickness,
                    width,
                }
            }
            _ => return None,
        };
        let space_before = self.number()?;
        let space_after = self.number()?;
        if space_before < 0.0_f64 || space_after < 0.0_f64 {
            return None;
        }
        Some(Kind::SceneBreak(Box::new(SceneBreak {
            kind,
            space_after,
            space_before,
        })))
    }

    fn section(&mut self) -> Option<Section<'data>> {
        let size = self.point()?;
        let margins = self.edges()?;
        let header = self.node(0)?;
        let footer = self.node(0)?;
        let body = self.node(0)?;
        let flags = self.byte()?;
        if flags & !0b1111 != 0 {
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
        #[cfg(feature = "art")]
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
        #[cfg(not(feature = "art"))]
        if flags & 4 != 0 {
            return None;
        }
        #[cfg(feature = "typography")]
        let book = if flags & 8 == 0 {
            None
        } else {
            Some(Box::new(self.book()?))
        };
        #[cfg(not(feature = "typography"))]
        if flags & 8 != 0 {
            return None;
        }
        Some(Section {
            background,
            body,
            #[cfg(feature = "typography")]
            book,
            first,
            footer,
            #[cfg(feature = "art")]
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
        let mut style = Style {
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
                if !(-360.0_f64..=360.0_f64).contains(&value) {
                    return None;
                }
                value
            },
            fit: if flags & 32 == 0 {
                0.8_f64
            } else {
                let value = self.number()?;
                if !(0.05_f64..=1.0_f64).contains(&value) {
                    return None;
                }
                value
            },
            sides: if flags & 64 == 0 {
                [0.0_f64; 4]
            } else {
                let sides = self.edges()?;
                if sides.iter().any(|side| *side < 0.0_f64) {
                    return None;
                }
                sides
            },
            indent: if flags & 64 == 0 { 0.0 } else { self.number()? },
            #[cfg(feature = "typography")]
            drop_cap: DropCap::default(),
            #[cfg(feature = "typography")]
            hanging_punctuation: false,
            hyphens: Hyphens::Manual,
            #[cfg(feature = "typography")]
            orphans: 0,
            #[cfg(feature = "typography")]
            widows: 0,
            wrap: Wrap::Greedy,
        };
        if flags & 64 != 0 {
            self.style_typography(&mut style)?;
        }
        Some(style)
    }

    #[inline(never)]
    fn style_typography(&mut self, style: &mut Style) -> Option<()> {
        let typography = self.byte()?;
        if typography & !0b1_1111 != 0 || (cfg!(not(feature = "typography")) && typography != 0) {
            return None;
        }
        if typography & 1 != 0 {
            style.hyphens = Hyphens::Automatic;
        }
        if typography & 2 != 0 {
            style.wrap = Wrap::Pretty;
        }
        #[cfg(feature = "typography")]
        {
            if typography & 4 != 0 {
                style.hanging_punctuation = true;
            }
            if typography & 8 != 0 {
                style.widows = self.byte()?;
                style.orphans = self.byte()?;
            }
            if typography & 16 != 0 {
                let lines = self.byte()?;
                let standoff = self.number()?;
                if !(2..=12).contains(&lines) || !(0.0_f64..=144.0_f64).contains(&standoff) {
                    return None;
                }
                let scaled = (standoff * 10.0_f64).round();
                let mut low = 0_u16;
                let mut high = 1_440_u16;
                while low < high {
                    let mid = low.saturating_add(high.saturating_sub(low) >> 1_u32);
                    if f64::from(mid) < scaled {
                        low = mid.saturating_add(1);
                    } else {
                        high = mid;
                    }
                }
                style.drop_cap = DropCap {
                    lines,
                    standoff_tenths: low,
                };
            }
        }
        Some(())
    }

    fn take(&mut self, size: usize) -> Option<&'data [u8]> {
        let (head, tail) = self.bytes.split_at_checked(size)?;
        self.bytes = tail;
        Some(head)
    }

    pub(crate) fn word(&mut self) -> Option<u32> {
        Some(u32::from_le_bytes(self.take(4)?.try_into().ok()?))
    }

    fn words(&mut self, count: usize) -> Option<Vec<u32>> {
        let mut items = Vec::with_capacity(count);
        for _ in 0..count {
            items.push(self.word()?);
        }
        Some(items)
    }
}

fn valid_date(value: &str) -> bool {
    if value.is_empty() {
        return true;
    }
    let Some(digits) = value
        .strip_prefix("D:")
        .and_then(|part| part.strip_suffix('Z'))
    else {
        return false;
    };
    if digits.len() != 14 || !digits.bytes().all(|byte| byte.is_ascii_digit()) {
        return false;
    }
    let part = |range| {
        digits
            .get(range)
            .and_then(|part: &str| part.parse::<u16>().ok())
            .unwrap_or(0)
    };
    let year = part(0..4);
    let max_day = match part(4..6) {
        2 if year.is_multiple_of(4) && (!year.is_multiple_of(100) || year.is_multiple_of(400)) => {
            29
        }
        2 => 28,
        4 | 6 | 9 | 11 => 30,
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        _ => return false,
    };
    year > 0
        && (1..=max_day).contains(&part(6..8))
        && part(8..10) < 24
        && part(10..12) < 60
        && part(12..14) < 60
}

pub(crate) fn link_allowed(uri: &str) -> bool {
    uri.strip_prefix('#').map_or_else(
        || {
            ["https://", "http://", "mailto:", "tel:"]
                .iter()
                .any(|prefix| uri.starts_with(prefix))
                && !uri.chars().any(char::is_control)
        },
        reference_allowed,
    )
}

pub(crate) fn reference_allowed(id: &str) -> bool {
    (1..=128).contains(&id.len())
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b':'))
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
    fn a_print_safe_guard_is_read_by_the_art_engine_and_refused_elsewhere() {
        let bare = request(0, &[]);
        let plain = parse(&bare).unwrap();
        assert_eq!(plain.sections.len(), 1);
        let guarded = request(4, &[16.0_f64, 0.08_f64]);
        let open = request(4, &[-14_400.0_f64, 0.08_f64]);
        #[cfg(feature = "art")]
        {
            let guards = [&guarded, &open].map(|bytes| {
                parse(bytes)
                    .unwrap()
                    .sections
                    .first()
                    .and_then(|section| section.guard)
                    .map(|guard| guard.map(f64::to_bits))
            });
            assert_eq!(
                guards,
                [
                    Some([16.0_f64, 0.08_f64].map(f64::to_bits)),
                    Some([-14_400.0_f64, 0.08_f64].map(f64::to_bits)),
                ]
            );
            assert!(
                plain
                    .sections
                    .first()
                    .is_some_and(|section| section.guard.is_none())
            );
            let _excess = parse(&request(4, &[16.0_f64, 1.5_f64])).unwrap_err();
        }
        #[cfg(not(feature = "art"))]
        {
            let _guarded = parse(&guarded).unwrap_err();
            let _open = parse(&open).unwrap_err();
        }
        let _truncated = parse(&request(4, &[16.0_f64])).unwrap_err();
        let _trailing = parse(&request(0, &[16.0_f64, 0.08_f64])).unwrap_err();
        let _unknown = parse(&request(8, &[])).unwrap_err();
    }
}
