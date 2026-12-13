use crate::error::{Error, Reason};

pub const MAX_DEPTH: u8 = 64;

const MAX_LENGTH_OCTETS: u8 = 4;
const MAX_TAG_NUMBER: u32 = 0x7fff_ffff;

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
#[non_exhaustive]
pub enum Class {
    Application,
    Context,
    Private,
    Universal,
}

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
#[non_exhaustive]
pub enum Form {
    Constructed,
    Primitive,
}

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
#[non_exhaustive]
pub enum Mode {
    Ber,
    Der,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Length {
    Definite(usize),
    Indefinite,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Scope {
    Header,
    Tree,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Reader<'data> {
    depth: u8,
    mode: Mode,
    rest: &'data [u8],
    scope: Scope,
}

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
#[non_exhaustive]
pub struct Tag {
    pub class: Class,
    pub form: Form,
    pub number: u32,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Tlv<'data> {
    content: &'data [u8],
    depth: u8,
    header_len: u8,
    mode: Mode,
    raw: &'data [u8],
    tag: Tag,
}

impl<'data> Reader<'data> {
    /// # Errors
    ///
    /// Returns a structure error when `tlv` is primitive.
    #[inline]
    pub fn children(tlv: Tlv<'data>) -> Result<Self, Error> {
        if tlv.tag.form != Form::Constructed {
            return Err(Error::new(Reason::ExpectedConstructed));
        }
        Ok(Self {
            depth: tlv.depth.saturating_add(1),
            mode: tlv.mode,
            rest: tlv.content,
            scope: Scope::Header,
        })
    }

    /// # Errors
    ///
    /// Returns a decode error for a malformed element and a structure error when it is missing or has another tag.
    #[inline]
    pub fn expect(&mut self, tag: Tag) -> Result<Tlv<'data>, Error> {
        let tlv = self.next()?.ok_or(Error::new(Reason::MissingElement))?;
        if tag.matches(tlv) {
            Ok(tlv)
        } else {
            Err(Error::new(Reason::UnexpectedTag))
        }
    }

    /// # Errors
    ///
    /// Returns a structure error when elements remain.
    #[inline]
    pub const fn finish(&self) -> Result<(), Error> {
        if self.rest.is_empty() {
            Ok(())
        } else {
            Err(Error::new(Reason::TrailingElements))
        }
    }

    #[inline]
    #[must_use]
    pub const fn is_empty(&self) -> bool {
        self.rest.is_empty()
    }

    #[inline]
    #[must_use]
    pub const fn new(bytes: &'data [u8], mode: Mode) -> Self {
        Self {
            depth: 0,
            mode,
            rest: bytes,
            scope: Scope::Tree,
        }
    }

    /// # Errors
    ///
    /// Returns a decode error when the next element is malformed.
    #[inline]
    #[expect(
        clippy::should_implement_trait,
        reason = "a decode failure must stay distinct from the end of the elements"
    )]
    pub fn next(&mut self) -> Result<Option<Tlv<'data>>, Error> {
        if self.rest.is_empty() {
            return Ok(None);
        }
        let tlv = decode(self.rest, self.mode, self.depth, self.scope)?;
        self.rest = self.rest.get(tlv.raw.len()..).unwrap_or_default();
        Ok(Some(tlv))
    }

    /// # Errors
    ///
    /// Returns a decode error when the next element is malformed.
    #[inline]
    pub fn optional(&mut self, tag: Tag) -> Result<Option<Tlv<'data>>, Error> {
        if self.rest.is_empty() {
            return Ok(None);
        }
        let tlv = decode(self.rest, self.mode, self.depth, self.scope)?;
        if !tag.matches(tlv) {
            return Ok(None);
        }
        self.rest = self.rest.get(tlv.raw.len()..).unwrap_or_default();
        Ok(Some(tlv))
    }
}

impl Tag {
    pub const BIT_STRING: Self = Self::new(Class::Universal, Form::Primitive, 3);
    pub const BMP_STRING: Self = Self::new(Class::Universal, Form::Primitive, 30);
    pub const BOOLEAN: Self = Self::new(Class::Universal, Form::Primitive, 1);
    pub const ENUMERATED: Self = Self::new(Class::Universal, Form::Primitive, 10);
    pub const GENERALIZED_TIME: Self = Self::new(Class::Universal, Form::Primitive, 24);
    pub const IA5_STRING: Self = Self::new(Class::Universal, Form::Primitive, 22);
    pub const INTEGER: Self = Self::new(Class::Universal, Form::Primitive, 2);
    pub const NULL: Self = Self::new(Class::Universal, Form::Primitive, 5);
    pub const OCTET_STRING: Self = Self::new(Class::Universal, Form::Primitive, 4);
    pub const OID: Self = Self::new(Class::Universal, Form::Primitive, 6);
    pub const PRINTABLE_STRING: Self = Self::new(Class::Universal, Form::Primitive, 19);
    pub const SEQUENCE: Self = Self::new(Class::Universal, Form::Constructed, 16);
    pub const SET: Self = Self::new(Class::Universal, Form::Constructed, 17);
    pub const UTC_TIME: Self = Self::new(Class::Universal, Form::Primitive, 23);
    pub const UTF8_STRING: Self = Self::new(Class::Universal, Form::Primitive, 12);

    #[inline]
    #[must_use]
    pub const fn context(number: u32, form: Form) -> Self {
        Self::new(Class::Context, form, number)
    }

    #[inline]
    #[must_use]
    pub fn matches(self, tlv: Tlv<'_>) -> bool {
        let found = tlv.tag;
        found.class == self.class
            && found.number == self.number
            && (found.form == self.form
                || (self.class == Class::Universal
                    && self.form == Form::Primitive
                    && is_string_type(self.number)))
    }

    #[inline]
    #[must_use]
    pub const fn new(class: Class, form: Form, number: u32) -> Self {
        Self {
            class,
            form,
            number,
        }
    }
}

impl<'data> Tlv<'data> {
    #[inline]
    #[must_use]
    pub const fn class(self) -> Class {
        self.tag.class
    }

    #[inline]
    #[must_use]
    pub const fn content(self) -> &'data [u8] {
        self.content
    }

    #[inline]
    #[must_use]
    pub const fn form(self) -> Form {
        self.tag.form
    }

    #[inline]
    #[must_use]
    pub fn header_len(self) -> usize {
        usize::from(self.header_len)
    }

    #[inline]
    #[must_use]
    pub const fn mode(self) -> Mode {
        self.mode
    }

    #[inline]
    #[must_use]
    pub const fn number(self) -> u32 {
        self.tag.number
    }

    #[inline]
    #[must_use]
    pub const fn raw(self) -> &'data [u8] {
        self.raw
    }

    #[inline]
    #[must_use]
    pub const fn tag(self) -> Tag {
        self.tag
    }
}

/// # Errors
///
/// Returns a decode error for malformed input or trailing bytes.
#[inline]
pub fn parse(bytes: &[u8], mode: Mode) -> Result<Tlv<'_>, Error> {
    let tlv = parse_prefix(bytes, mode)?;
    if tlv.raw.len() == bytes.len() {
        Ok(tlv)
    } else {
        Err(Error::new(Reason::TrailingBytes))
    }
}

/// # Errors
///
/// Returns a decode error for malformed input.
#[inline]
pub fn parse_prefix(bytes: &[u8], mode: Mode) -> Result<Tlv<'_>, Error> {
    if bytes.is_empty() {
        return Err(Error::new(Reason::EmptyInput));
    }
    decode(bytes, mode, 0, Scope::Tree)
}

pub(crate) fn split_elements(content: &[u8]) -> Option<Vec<&[u8]>> {
    let mut elements = Vec::new();
    let mut rest = content;
    while !rest.is_empty() {
        let tlv = decode(rest, Mode::Ber, 0, Scope::Header).ok()?;
        let (element, tail) = rest.split_at_checked(tlv.raw.len())?;
        elements.push(element);
        rest = tail;
    }
    Some(elements)
}

pub(crate) const fn is_string_type(number: u32) -> bool {
    matches!(number, 3 | 4 | 7 | 12 | 18..=28 | 30)
}

fn check_form(tag: Tag, mode: Mode) -> Result<(), Error> {
    if tag.class != Class::Universal {
        return Ok(());
    }
    match (tag.number, tag.form) {
        (0, _) => Err(Error::new(Reason::UnexpectedEndOfContent)),
        (1 | 2 | 5 | 6 | 9 | 10 | 13, Form::Constructed) | (16 | 17, Form::Primitive) => {
            Err(Error::new(Reason::InvalidForm))
        }
        (number, Form::Constructed) if mode == Mode::Der && is_string_type(number) => {
            Err(Error::new(Reason::ConstructedStringInDer))
        }
        _ => Ok(()),
    }
}

fn decode(input: &[u8], mode: Mode, depth: u8, scope: Scope) -> Result<Tlv<'_>, Error> {
    if depth >= MAX_DEPTH {
        return Err(Error::new(Reason::DepthExceeded));
    }
    if u32::try_from(input.len()).is_err() {
        return Err(Error::new(Reason::InputTooLarge));
    }
    let (tag, tag_len) = read_tag(input)?;
    let (length, header_len) = read_length(input, tag_len, mode)?;
    check_form(tag, mode)?;
    let child_depth = depth.saturating_add(1);
    let (content, raw) = match length {
        Length::Definite(size) => {
            let end = usize::from(header_len)
                .checked_add(size)
                .ok_or(Error::new(Reason::TruncatedValue))?;
            let raw = input.get(..end).ok_or(Error::new(Reason::TruncatedValue))?;
            let content = raw
                .get(usize::from(header_len)..)
                .ok_or(Error::new(Reason::TruncatedValue))?;
            if tag.form == Form::Constructed && scope == Scope::Tree {
                let mut children = Reader {
                    depth: child_depth,
                    mode,
                    rest: content,
                    scope,
                };
                while children.next()?.is_some() {}
            }
            (content, raw)
        }
        Length::Indefinite => {
            if tag.form == Form::Primitive {
                return Err(Error::new(Reason::IndefinitePrimitive));
            }
            if mode == Mode::Der {
                return Err(Error::new(Reason::IndefiniteInDer));
            }
            let body = input.get(usize::from(header_len)..).unwrap_or_default();
            let mut offset = 0_usize;
            loop {
                match body.get(offset..).unwrap_or_default() {
                    [0, 0, ..] => break,
                    [] | [_] => return Err(Error::new(Reason::MissingEndOfContent)),
                    rest => {
                        let child = decode(rest, mode, child_depth, scope)?;
                        offset = offset
                            .checked_add(child.raw.len())
                            .ok_or(Error::new(Reason::TruncatedValue))?;
                    }
                }
            }
            let end = usize::from(header_len)
                .checked_add(offset)
                .and_then(|value| value.checked_add(2))
                .ok_or(Error::new(Reason::TruncatedValue))?;
            let content = body
                .get(..offset)
                .ok_or(Error::new(Reason::TruncatedValue))?;
            let raw = input.get(..end).ok_or(Error::new(Reason::TruncatedValue))?;
            (content, raw)
        }
    };
    Ok(Tlv {
        content,
        depth,
        header_len,
        mode,
        raw,
        tag,
    })
}

fn read_length(input: &[u8], start: u8, mode: Mode) -> Result<(Length, u8), Error> {
    let first = *input
        .get(usize::from(start))
        .ok_or(Error::new(Reason::TruncatedLength))?;
    let after = start.saturating_add(1);
    if first == 0x80 {
        return Ok((Length::Indefinite, after));
    }
    if first < 0x80 {
        return Ok((Length::Definite(usize::from(first)), after));
    }
    let count = first & 0x7f;
    if count > MAX_LENGTH_OCTETS {
        return Err(Error::new(Reason::LengthTooLong));
    }
    let end = after.saturating_add(count);
    let octets = input
        .get(usize::from(after)..usize::from(end))
        .ok_or(Error::new(Reason::TruncatedLength))?;
    let mut value = 0_u32;
    for octet in octets {
        value = value.checked_shl(8).unwrap_or_default() | u32::from(*octet);
    }
    if mode == Mode::Der && (octets.first() == Some(&0) || value < 0x80) {
        return Err(Error::new(Reason::NonMinimalLength));
    }
    let size = usize::try_from(value).map_err(|_overflow| Error::new(Reason::TruncatedValue))?;
    Ok((Length::Definite(size), end))
}

fn read_tag(input: &[u8]) -> Result<(Tag, u8), Error> {
    let first = *input.first().ok_or(Error::new(Reason::TruncatedTag))?;
    let class = match first >> 6_u32 {
        0 => Class::Universal,
        1 => Class::Application,
        2 => Class::Context,
        _ => Class::Private,
    };
    let form = if first & 0x20 == 0 {
        Form::Primitive
    } else {
        Form::Constructed
    };
    if first & 0x1f != 0x1f {
        return Ok((Tag::new(class, form, u32::from(first & 0x1f)), 1));
    }
    let mut number = 0_u32;
    let mut index = 1_u8;
    loop {
        let byte = *input
            .get(usize::from(index))
            .ok_or(Error::new(Reason::TruncatedTag))?;
        if index == 1 && byte == 0x80 {
            return Err(Error::new(Reason::NonMinimalTag));
        }
        number = number
            .checked_mul(0x80)
            .and_then(|value| value.checked_add(u32::from(byte & 0x7f)))
            .filter(|value| *value <= MAX_TAG_NUMBER)
            .ok_or(Error::new(Reason::TagTooLarge))?;
        index = index.saturating_add(1);
        if byte & 0x80 == 0 {
            break;
        }
    }
    if number < 0x1f {
        return Err(Error::new(Reason::NonMinimalTag));
    }
    Ok((Tag::new(class, form, number), index))
}

#[cfg(kani)]
mod proofs {
    use super::{Length, Mode, parse, read_length};

    #[kani::proof]
    #[kani::unwind(6)]
    fn der_lengths_are_minimal_and_definite() {
        let bytes: [u8; 5] = kani::any();
        let len: usize = kani::any();
        kani::assume(len <= bytes.len());
        let input = &bytes[..len];
        let result = read_length(input, 0, Mode::Der);
        match input {
            [0x80, ..] => {
                assert_eq!(result.unwrap(), (Length::Indefinite, 1));
                assert!(parse(&[0x30, bytes[0], 0, 0], Mode::Der).is_err());
                kani::cover!(true);
            }
            [short @ 0..=127, ..] => {
                assert_eq!(result.unwrap(), (Length::Definite(usize::from(*short)), 1));
                kani::cover!(true);
            }
            [count @ 0x81..=0x84, first, ..]
                if len > usize::from(count & 0x7f)
                    && *first != 0
                    && (*count != 0x81 || *first >= 128) =>
            {
                let (Length::Definite(size), end) = result.unwrap() else {
                    panic!()
                };
                let n = usize::from(count & 0x7f);
                assert_eq!(usize::from(end), n + 1);
                assert!(size <= u32::MAX as usize);
                let encoded = (size as u32).to_be_bytes();
                assert!(encoded[..4 - n].iter().all(|b| *b == 0));
                assert_eq!(&encoded[4 - n..], &input[1..=n]);
                kani::cover!(n == 4);
            }
            _ => {
                assert!(result.is_err());
                kani::cover!(len == 5 && bytes[0] == 0x82 && bytes[1] == 0);
                kani::cover!(len == 5 && bytes[0] == 0x81 && bytes[1] == 127);
            }
        }
    }
}
