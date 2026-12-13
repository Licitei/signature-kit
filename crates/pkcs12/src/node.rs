use alloc::borrow::Cow;

use signature_kit_crypto::kdf::MAX_KDF_ITERATIONS;
use signature_kit_der::{Class, Form, Mode, Reader, Tlv, integer, parse};

use crate::error::Error;

const OCTET_STRING: u32 = 4;

pub(crate) fn check_octet_string(tlv: Tlv<'_>) -> Result<(), Error> {
    expect_octet_string(tlv)?;
    if tlv.form() == Form::Constructed {
        for child in children(tlv)? {
            check_octet_string(child)?;
        }
    }
    Ok(())
}

pub(crate) fn children(tlv: Tlv<'_>) -> Result<Vec<Tlv<'_>>, Error> {
    let mut reader = Reader::children(tlv)?;
    let mut nodes = Vec::new();
    while let Some(node) = reader.next()? {
        nodes.push(node);
    }
    Ok(nodes)
}

pub(crate) fn element<'data>(
    nodes: &[Tlv<'data>],
    index: usize,
    missing: &'static str,
) -> Result<Tlv<'data>, Error> {
    nodes
        .get(index)
        .copied()
        .ok_or_else(|| Error::corrupted(missing))
}

fn expect_octet_string(tlv: Tlv<'_>) -> Result<(), Error> {
    if is(tlv, Class::Universal, OCTET_STRING) {
        Ok(())
    } else {
        Err(Error::corrupted("Expected a universal OCTET STRING."))
    }
}

pub(crate) fn implicit_octets(tlv: Tlv<'_>) -> Result<Cow<'_, [u8]>, Error> {
    if tlv.form() == Form::Primitive {
        return Ok(Cow::Borrowed(tlv.content()));
    }
    let mut bytes = Vec::new();
    for child in children(tlv)? {
        bytes.extend_from_slice(&octet_string(child)?);
    }
    Ok(Cow::Owned(bytes))
}

pub(crate) fn is(tlv: Tlv<'_>, class: Class, number: u32) -> bool {
    tlv.class() == class && tlv.number() == number
}

pub(crate) fn is_constructed(tlv: Tlv<'_>, class: Class, number: u32) -> bool {
    is(tlv, class, number) && tlv.form() == Form::Constructed
}

pub(crate) fn is_primitive(tlv: Tlv<'_>, class: Class, number: u32) -> bool {
    is(tlv, class, number) && tlv.form() == Form::Primitive
}

pub(crate) fn iterations(tlv: Tlv<'_>, unreasonable: &'static str) -> Result<u64, Error> {
    integer(tlv)?
        .to_u64()
        .ok()
        .filter(|count| (1..=MAX_KDF_ITERATIONS).contains(count))
        .ok_or_else(|| Error::corrupted(unreasonable))
}

pub(crate) fn octet_string(tlv: Tlv<'_>) -> Result<Cow<'_, [u8]>, Error> {
    expect_octet_string(tlv)?;
    implicit_octets(tlv)
}

pub(crate) fn unwrap_context(tlv: Tlv<'_>) -> Result<Tlv<'_>, Error> {
    if !is(tlv, Class::Context, 0) {
        return Err(Error::corrupted("Expected a context-specific [0] element."));
    }
    if tlv.form() == Form::Primitive {
        return Ok(parse(tlv.content(), Mode::Ber)?);
    }
    Ok(match children(tlv)?.as_slice() {
        [only] => *only,
        _ => tlv,
    })
}
