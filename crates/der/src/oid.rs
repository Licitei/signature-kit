use core::fmt;

use crate::decode::Tlv;
use crate::error::{Error, Reason};
use crate::value::primitive_content;

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub struct Oid<'data> {
    bytes: &'data [u8],
}

impl<'data> Oid<'data> {
    #[inline]
    #[must_use]
    pub const fn as_bytes(self) -> &'data [u8] {
        self.bytes
    }

    /// # Errors
    ///
    /// Returns an OID error when the content is empty, truncated, non-minimal or has an arc above 64 bits.
    #[inline]
    pub fn new(bytes: &'data [u8]) -> Result<Self, Error> {
        if bytes.is_empty() {
            return Err(Error::new(Reason::EmptyOid));
        }
        let mut rest = bytes;
        while !rest.is_empty() {
            let (_, tail) = subidentifier(rest)?;
            rest = tail;
        }
        Ok(Self { bytes })
    }
}

impl fmt::Display for Oid<'_> {
    #[inline]
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let mut text = String::new();
        let mut rest = self.bytes;
        let mut first = true;
        while let Ok((value, tail)) = subidentifier(rest) {
            if first {
                let (root, second) = match value {
                    0..40 => (0_u64, value),
                    40..80 => (1, value.saturating_sub(40)),
                    _ => (2, value.saturating_sub(80)),
                };
                push_decimal(&mut text, root, 1);
                text.push('.');
                push_decimal(&mut text, second, 1);
                first = false;
            } else {
                text.push('.');
                push_decimal(&mut text, value, 1);
            }
            rest = tail;
        }
        f.write_str(&text)
    }
}

impl PartialEq<[u8]> for Oid<'_> {
    #[inline]
    fn eq(&self, other: &[u8]) -> bool {
        self.bytes == other
    }
}

impl<const N: usize> PartialEq<[u8; N]> for Oid<'_> {
    #[inline]
    fn eq(&self, other: &[u8; N]) -> bool {
        self.bytes == other.as_slice()
    }
}

/// # Errors
///
/// Returns a structure error for another tag and an OID error for invalid content.
#[inline]
pub fn oid(tlv: Tlv<'_>) -> Result<Oid<'_>, Error> {
    Oid::new(primitive_content(tlv, 6)?)
}

pub(crate) fn encode_oid(dotted: &str) -> Result<Vec<u8>, Error> {
    let mut arcs = dotted.split('.').map(parse_arc);
    let root = arcs.next().ok_or(Error::new(Reason::InvalidOidText))??;
    let second = arcs.next().ok_or(Error::new(Reason::InvalidOidText))??;
    if root > 2 || (root < 2 && second >= 40) {
        return Err(Error::new(Reason::InvalidOidText));
    }
    let first = root
        .checked_mul(40)
        .and_then(|value| value.checked_add(second))
        .ok_or(Error::new(Reason::InvalidOidText))?;
    let mut out = Vec::new();
    push_base128(&mut out, first);
    for arc in arcs {
        push_base128(&mut out, arc?);
    }
    Ok(out)
}

pub(crate) fn push_decimal(text: &mut String, value: u64, width: usize) {
    let high = value.checked_div(10).unwrap_or_default();
    if high != 0 || width > 1 {
        push_decimal(text, high, width.saturating_sub(1));
    }
    let digit = u8::try_from(value.checked_rem(10).unwrap_or_default()).unwrap_or_default();
    text.push(char::from(b'0'.saturating_add(digit)));
}

pub(crate) fn push_base128(out: &mut Vec<u8>, value: u64) {
    let bits = u64::BITS.saturating_sub(value.leading_zeros()).max(1);
    let groups = bits.div_ceil(7);
    for group in (0..groups).rev() {
        let shifted = value
            .checked_shr(group.saturating_mul(7))
            .unwrap_or_default();
        let septet = u8::try_from(shifted & 0x7f).unwrap_or_default();
        out.push(if group == 0 { septet } else { septet | 0x80 });
    }
}

fn parse_arc(text: &str) -> Result<u64, Error> {
    let valid = match text.as_bytes() {
        [] | [b'0', _, ..] => false,
        digits => digits.iter().all(u8::is_ascii_digit),
    };
    if !valid {
        return Err(Error::new(Reason::InvalidOidText));
    }
    text.parse::<u64>()
        .map_err(|_overflow| Error::new(Reason::InvalidOidText))
}

fn subidentifier(bytes: &[u8]) -> Result<(u64, &[u8]), Error> {
    if bytes.first() == Some(&0x80) {
        return Err(Error::new(Reason::NonMinimalOid));
    }
    let mut value = 0_u64;
    for (index, byte) in bytes.iter().enumerate() {
        value = value
            .checked_mul(0x80)
            .and_then(|shifted| shifted.checked_add(u64::from(byte & 0x7f)))
            .ok_or(Error::new(Reason::OidArcOverflow))?;
        if byte & 0x80 == 0 {
            let tail = bytes.get(index.saturating_add(1)..).unwrap_or_default();
            return Ok((value, tail));
        }
    }
    Err(Error::new(Reason::TruncatedOid))
}

#[cfg(kani)]
mod proofs {
    use super::{push_base128, subidentifier};

    #[kani::proof]
    #[kani::unwind(12)]
    fn oid_arcs_round_trip_and_reject_nonminimal_prefixes() {
        let value: u64 = kani::any();
        let mut encoded = Vec::with_capacity(10);
        push_base128(&mut encoded, value);
        assert_eq!(subidentifier(&encoded).unwrap(), (value, &[][..]));
        kani::cover!(encoded.len() == 1);
        kani::cover!(encoded.len() == 10);

        let bytes: [u8; 10] = kani::any();
        let len: usize = kani::any();
        kani::assume(len <= bytes.len());
        let input = &bytes[..len];
        let result = subidentifier(input);
        if input.first() == Some(&0x80) || input.iter().all(|byte| byte & 0x80 != 0) {
            assert!(result.is_err());
        }
        if len == 10 && input[..9].iter().all(|byte| byte & 0x80 != 0) && bytes[0] > 0x81 {
            assert!(result.is_err());
        }
        kani::cover!(len > 1 && bytes[0] == 0x80 && result.is_err());
    }
}
