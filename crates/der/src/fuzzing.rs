use crate::decode::{Form, Mode, Reader, Tag, Tlv, parse, parse_prefix};
use crate::error::Error;
use crate::oid::oid;
use crate::time::{generalized_time, time, utc_time};
use crate::value::{bit_string, boolean, integer, null, octets, string};
use crate::write::Writer;

#[inline]
pub fn der(data: &[u8]) {
    let mut sink = Writer::new();
    for mode in [Mode::Der, Mode::Ber] {
        if let Ok(tlv) = parse(data, mode) {
            walk(tlv, &mut sink);
            if let Ok(encoded) = reencode(tlv)
                && let Ok(again) = parse(&encoded, Mode::Ber)
            {
                walk(again, &mut sink);
            }
        }
        if let Ok(tlv) = parse_prefix(data, mode) {
            sink.raw(tlv.raw());
        }
        let mut reader = Reader::new(data, mode);
        while let Ok(Some(tlv)) = reader.next() {
            walk(tlv, &mut sink);
        }
    }
    drop(sink.finish());
}

pub(crate) fn reencode(tlv: Tlv<'_>) -> Result<Vec<u8>, Error> {
    let mut writer = Writer::new();
    write_tlv(&mut writer, tlv)?;
    Ok(writer.finish())
}

fn walk(tlv: Tlv<'_>, sink: &mut Writer) {
    if let Ok(bytes) = octets(tlv) {
        sink.octet_string(&bytes);
    }
    if let Ok(value) = oid(tlv) {
        sink.oid(value.as_bytes());
        sink.oid_str(&value.to_string()).unwrap_or_default();
    }
    if let Ok(value) = integer(tlv) {
        sink.integer_bytes(value.bytes());
        if let Ok(number) = value.to_u64() {
            sink.integer_u64(number);
        }
    }
    if let Ok(value) = boolean(tlv) {
        sink.primitive(Tag::BOOLEAN, &[u8::from(value)]);
    }
    if let Ok(value) = bit_string(tlv) {
        sink.primitive(Tag::BIT_STRING, value.bytes());
    }
    if null(tlv).is_ok() {
        sink.null();
    }
    if let Ok(seconds) = time(tlv) {
        sink.utc_time(seconds).unwrap_or_default();
    }
    if let Ok(seconds) = utc_time(tlv) {
        sink.utc_time(seconds).unwrap_or_default();
    }
    if let Ok(value) = generalized_time(tlv) {
        sink.generalized_time(value.seconds, value.millis)
            .unwrap_or_default();
    }
    if let Ok(text) = string(tlv) {
        sink.primitive(Tag::UTF8_STRING, text.as_bytes());
    }
    if let Ok(mut children) = Reader::children(tlv) {
        sink.set(|inner| {
            while let Ok(Some(child)) = children.next() {
                walk(child, inner);
            }
        });
    }
}

fn write_tlv(writer: &mut Writer, tlv: Tlv<'_>) -> Result<(), Error> {
    if tlv.form() == Form::Primitive {
        writer.primitive(tlv.tag(), tlv.content());
        return Ok(());
    }
    let mut children = Reader::children(tlv)?;
    writer.constructed(tlv.tag(), |inner| {
        while let Some(child) = children.next()? {
            write_tlv(inner, child)?;
        }
        Ok(())
    })
}
