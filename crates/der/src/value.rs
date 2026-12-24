use alloc::borrow::Cow;

use crate::decode::{Class, Form, Mode, Reader, Tlv, is_string_type};
use crate::error::{Error, Reason};

#[derive(Clone, Debug, Eq, Hash, PartialEq)]
pub struct BitString<'data> {
    bytes: Cow<'data, [u8]>,
    unused_bits: u8,
}

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub struct Integer<'data> {
    bytes: &'data [u8],
}

impl BitString<'_> {
    #[inline]
    #[must_use]
    pub fn bytes(&self) -> &[u8] {
        &self.bytes
    }

    #[inline]
    #[must_use]
    pub const fn unused_bits(&self) -> u8 {
        self.unused_bits
    }
}

impl<'data> Integer<'data> {
    #[inline]
    #[must_use]
    pub const fn bytes(self) -> &'data [u8] {
        self.bytes
    }

    #[inline]
    #[must_use]
    pub fn is_negative(self) -> bool {
        self.bytes.first().is_some_and(|byte| byte & 0x80 != 0)
    }

    /// # Errors
    ///
    /// Returns a structure error for negative values and values above `u64::MAX`.
    #[inline]
    pub fn to_u64(self) -> Result<u64, Error> {
        if self.is_negative() {
            return Err(Error::new(Reason::IntegerOutOfRange));
        }
        let start = self
            .bytes
            .iter()
            .position(|byte| *byte != 0)
            .unwrap_or(self.bytes.len());
        let magnitude = self.bytes.get(start..).unwrap_or_default();
        if magnitude.len() > 8 {
            return Err(Error::new(Reason::IntegerOutOfRange));
        }
        Ok(magnitude.iter().fold(0_u64, |value, byte| {
            value.checked_shl(8).unwrap_or_default() | u64::from(*byte)
        }))
    }
}

/// # Errors
///
/// Returns a structure error for another tag and a decode error for invalid content.
#[inline]
pub fn bit_string(tlv: Tlv<'_>) -> Result<BitString<'_>, Error> {
    check_string_tag(tlv, 3)?;
    let mut leaves = Vec::new();
    collect_leaves(tlv, 3, &mut leaves)?;
    let last = leaves.len().saturating_sub(1);
    let mut unused_bits = 0_u8;
    let mut payloads = Vec::with_capacity(leaves.len());
    for (index, leaf) in leaves.iter().enumerate() {
        let (&unused, payload) = leaf
            .split_first()
            .ok_or(Error::new(Reason::InvalidBitString))?;
        if unused > 7 || (unused != 0 && (index != last || payload.is_empty())) {
            return Err(Error::new(Reason::InvalidBitString));
        }
        if tlv.mode() == Mode::Der
            && unused != 0
            && payload.last().is_some_and(|byte| {
                byte & !u8::MAX.checked_shl(u32::from(unused)).unwrap_or_default() != 0
            })
        {
            return Err(Error::new(Reason::InvalidBitString));
        }
        unused_bits = unused;
        payloads.push(payload);
    }
    let bytes = match payloads.as_slice() {
        [single] => Cow::Borrowed(*single),
        many => Cow::Owned(many.concat()),
    };
    Ok(BitString { bytes, unused_bits })
}

/// # Errors
///
/// Returns a structure error for another tag and a decode error for invalid content.
#[inline]
pub fn boolean(tlv: Tlv<'_>) -> Result<bool, Error> {
    match (primitive_content(tlv, 1)?, tlv.mode()) {
        ([0], _) => Ok(false),
        ([0xff], _) | ([_], Mode::Ber) => Ok(true),
        _ => Err(Error::new(Reason::InvalidBoolean)),
    }
}

/// # Errors
///
/// Returns a structure error for another tag and a decode error for invalid content.
#[inline]
pub fn integer(tlv: Tlv<'_>) -> Result<Integer<'_>, Error> {
    let encoded = primitive_content(tlv, 2)?;
    if encoded.is_empty() {
        return Err(Error::new(Reason::EmptyInteger));
    }
    let bytes = minimal_integer(encoded);
    if tlv.mode() == Mode::Der && bytes.len() != encoded.len() {
        return Err(Error::new(Reason::NonMinimalInteger));
    }
    Ok(Integer { bytes })
}

/// # Errors
///
/// Returns a structure error for another tag and a decode error for invalid content.
#[inline]
pub fn null(tlv: Tlv<'_>) -> Result<(), Error> {
    if primitive_content(tlv, 5)?.is_empty() {
        Ok(())
    } else {
        Err(Error::new(Reason::InvalidNull))
    }
}

/// # Errors
///
/// Returns a structure error for another tag and a decode error for invalid content.
#[inline]
pub fn octets(tlv: Tlv<'_>) -> Result<Cow<'_, [u8]>, Error> {
    string_content(tlv, 4)
}

/// # Errors
///
/// Returns a structure error for another tag and a decode error for invalid content.
#[inline]
pub fn string(tlv: Tlv<'_>) -> Result<String, Error> {
    let number = tlv.number();
    if tlv.class() != Class::Universal || !is_string_type(number) {
        return Err(Error::new(Reason::UnexpectedTag));
    }
    let bytes = string_content(tlv, number)?;
    match number {
        12 | 18 | 19 | 21 | 22 | 25 | 26 | 27 => Ok(String::from_utf8_lossy(&bytes).into_owned()),
        20 => Ok(bytes.iter().copied().map(char::from).collect()),
        28 => Ok(utf32be_text(&bytes)),
        30 => Ok(utf16be_text(&bytes)),
        _ => Err(Error::new(Reason::UnexpectedTag)),
    }
}

#[inline]
#[must_use]
pub fn utf16be_text(bytes: &[u8]) -> String {
    let (units, rest) = bytes.as_chunks::<2>();
    let mut text: String = char::decode_utf16(units.iter().map(|unit| u16::from_be_bytes(*unit)))
        .map(|decoded| decoded.unwrap_or(char::REPLACEMENT_CHARACTER))
        .collect();
    if !rest.is_empty() {
        text.push(char::REPLACEMENT_CHARACTER);
    }
    text
}

#[inline]
#[must_use]
pub fn utf32be_text(bytes: &[u8]) -> String {
    let (units, rest) = bytes.as_chunks::<4>();
    let mut text: String = units
        .iter()
        .map(|unit| {
            char::from_u32(u32::from_be_bytes(*unit)).unwrap_or(char::REPLACEMENT_CHARACTER)
        })
        .collect();
    if !rest.is_empty() {
        text.push(char::REPLACEMENT_CHARACTER);
    }
    text
}

pub(crate) fn minimal_integer(bytes: &[u8]) -> &[u8] {
    let mut content = bytes;
    while let [first, second, ..] = content
        && ((*first == 0 && *second < 0x80) || (*first == 0xff && *second >= 0x80))
    {
        content = content.get(1..).unwrap_or_default();
    }
    content
}

pub(crate) fn primitive_content(tlv: Tlv<'_>, number: u32) -> Result<&[u8], Error> {
    if tlv.class() == Class::Universal && tlv.number() != number {
        return Err(Error::new(Reason::UnexpectedTag));
    }
    if tlv.form() != Form::Primitive {
        return Err(Error::new(Reason::ExpectedPrimitive));
    }
    Ok(tlv.content())
}

pub(crate) fn string_content(tlv: Tlv<'_>, number: u32) -> Result<Cow<'_, [u8]>, Error> {
    check_string_tag(tlv, number)?;
    if tlv.form() == Form::Primitive {
        return Ok(Cow::Borrowed(tlv.content()));
    }
    let mut leaves = Vec::new();
    collect_leaves(tlv, number, &mut leaves)?;
    Ok(Cow::Owned(leaves.concat()))
}

fn check_string_tag(tlv: Tlv<'_>, number: u32) -> Result<(), Error> {
    if tlv.class() == Class::Universal && tlv.number() != number {
        Err(Error::new(Reason::UnexpectedTag))
    } else if tlv.mode() == Mode::Der && tlv.form() == Form::Constructed {
        Err(Error::new(Reason::ConstructedStringInDer))
    } else {
        Ok(())
    }
}

fn collect_leaves<'data>(
    tlv: Tlv<'data>,
    number: u32,
    leaves: &mut Vec<&'data [u8]>,
) -> Result<(), Error> {
    if tlv.form() == Form::Primitive {
        leaves.push(tlv.content());
        return Ok(());
    }
    let mut children = Reader::children(tlv)?;
    while let Some(child) = children.next()? {
        let segment = child.number() == number || (number != 3 && child.number() == 4);
        if child.class() != Class::Universal || !segment {
            return Err(Error::new(Reason::UnexpectedTag));
        }
        collect_leaves(child, number, leaves)?;
    }
    Ok(())
}

#[cfg(kani)]
mod proofs {
    use super::integer;
    use crate::{Mode, Writer, parse};

    #[kani::proof]
    #[kani::unwind(6)]
    fn der_integers_round_trip_without_redundant_sign_bytes() {
        let [first, second, third]: [u8; 3] = kani::any();
        assert!(integer(parse(&[2, 0], Mode::Der).unwrap()).is_err());
        assert_eq!(
            integer(parse(&[2, 1, first], Mode::Der).unwrap())
                .unwrap()
                .bytes(),
            &[first]
        );
        let redundant = matches!((first, second), (0, 0..=127) | (255, 128..=255));
        let short = [2, 2, first, second];
        assert_eq!(
            integer(parse(&short, Mode::Der).unwrap()).is_err(),
            redundant
        );
        let input = [2, 3, first, second, third];
        let result = integer(parse(&input, Mode::Der).unwrap());
        assert_eq!(result.is_err(), redundant);
        if let Ok(number) = result {
            let mut writer = Writer::new();
            writer.integer_bytes(number.bytes());
            assert_eq!(writer.finish(), input);
            kani::cover!(number.is_negative());
            kani::cover!(first == 0);
        }
        kani::cover!(redundant && result.is_err());
    }
}
