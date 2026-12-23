use crate::alloc_abi::Writer;
use crate::{Codes, Cursor, malformed, put_text, put_u32};
use signature_kit_der::{
    self as der, Class, Error, Form, Mode, Reader, Tag, Tlv, Writer as DerWriter,
};

fn refused(error: Error) -> Codes {
    vec![error.code.as_str(), error.reason.as_str()]
}

pub(crate) fn run(operation: u32, mut input: Cursor<'_>, out: &mut Writer) -> Result<(), Codes> {
    match operation {
        3 => {
            let text = core::str::from_utf8(input.bytes()?).map_err(|_utf8| malformed())?;
            input.finish()?;
            let mut writer = DerWriter::new();
            writer.oid_str(text).map_err(refused)?;
            out.bytes(&writer.finish());
        }
        4 => {
            let seconds = input.i64()?;
            let millis = input.u32()?;
            let kind = input.u32()?;
            input.finish()?;
            let mut writer = DerWriter::new();
            match kind {
                0 => writer.generalized_time(seconds, u16::try_from(millis).unwrap_or(u16::MAX)),
                1 => writer.utc_time(seconds),
                _ => return Err(malformed()),
            }
            .map_err(refused)?;
            out.bytes(&writer.finish());
        }
        1 | 2 | 5 | 6 => {
            let mode = match input.u32()? {
                0 => Mode::Der,
                1 => Mode::Ber,
                _ => return Err(malformed()),
            };
            let prefix = input.u32()? != 0;
            let data = input.rest()?;
            let root = if prefix {
                der::parse_prefix(data, mode)
            } else {
                der::parse(data, mode)
            }
            .map_err(refused)?;
            match operation {
                1 => dump(out, root).map_err(refused)?,
                5 => {
                    let total = count(root).map_err(refused)?;
                    put_u32(out, total);
                }
                _ => {
                    let mut writer = DerWriter::new();
                    if operation == 2 {
                        reencode(&mut writer, root).map_err(refused)?;
                    } else {
                        sink(&mut writer, root);
                    }
                    out.bytes(&writer.finish());
                }
            }
        }
        _ => return Err(malformed()),
    }
    Ok(())
}

fn count(tlv: Tlv<'_>) -> Result<u32, Error> {
    let mut total = 1;
    if tlv.form() == Form::Constructed {
        let mut children = Reader::children(tlv)?;
        while let Some(child) = children.next()? {
            total += count(child)?;
        }
    }
    Ok(total)
}

fn answer<T>(out: &mut Writer, value: Result<T, Error>, write: impl FnOnce(&mut Writer, T)) {
    match value {
        Ok(found) => {
            put_u32(out, 0);
            write(out, found);
        }
        Err(error) => {
            put_u32(out, 1);
            put_text(out, error.reason.as_str().as_bytes());
        }
    }
}

fn number(out: &mut Writer, value: Result<i64, Error>) {
    answer(out, value, |inner, found| inner.bytes(&found.to_le_bytes()));
}

fn dump(out: &mut Writer, tlv: Tlv<'_>) -> Result<(), Error> {
    put_u32(
        out,
        match tlv.class() {
            Class::Universal => 0,
            Class::Application => 1,
            Class::Context => 2,
            _ => 3,
        },
    );
    put_u32(out, u32::from(tlv.form() == Form::Constructed));
    put_u32(out, tlv.number());
    put_u32(out, tlv.header_len() as u32);
    put_text(out, tlv.raw());
    answer(out, der::octets(tlv), |inner, bytes| put_text(inner, &bytes));
    answer(out, der::oid(tlv), |inner, id| {
        put_text(inner, id.as_bytes());
        put_text(inner, id.to_string().as_bytes());
    });
    answer(out, der::integer(tlv), |inner, value| {
        put_text(inner, value.bytes());
        answer(inner, value.to_u64(), |last, found| last.bytes(&found.to_le_bytes()));
    });
    number(out, der::boolean(tlv).map(i64::from));
    answer(out, der::bit_string(tlv), |inner, bits| {
        put_text(inner, bits.bytes());
        put_u32(inner, u32::from(bits.unused_bits()));
    });
    answer(out, der::null(tlv), |_, ()| {});
    number(out, der::time(tlv));
    number(out, der::utc_time(tlv));
    number(out, der::strict_generalized_time(tlv));
    answer(out, der::generalized_time(tlv), |inner, value| {
        inner.bytes(&value.seconds.to_le_bytes());
        put_u32(inner, u32::from(value.millis));
    });
    answer(out, der::string(tlv), |inner, text| put_text(inner, text.as_bytes()));
    if tlv.form() == Form::Constructed {
        let mut children = Reader::children(tlv)?;
        while let Some(child) = children.next()? {
            dump(out, child)?;
        }
    }
    put_u32(out, u32::MAX);
    Ok(())
}

fn reencode(writer: &mut DerWriter, tlv: Tlv<'_>) -> Result<(), Error> {
    if tlv.form() == Form::Primitive {
        writer.primitive(tlv.tag(), tlv.content());
        return Ok(());
    }
    let mut children = Reader::children(tlv)?;
    writer.constructed(tlv.tag(), |inner| {
        while let Some(child) = children.next()? {
            reencode(inner, child)?;
        }
        Ok(())
    })
}

fn sink(writer: &mut DerWriter, tlv: Tlv<'_>) {
    if let Ok(bytes) = der::octets(tlv) {
        writer.octet_string(&bytes);
    }
    if let Ok(value) = der::oid(tlv) {
        writer.oid_str(&value.to_string()).unwrap_or_default();
    }
    if let Ok(value) = der::integer(tlv) {
        writer.integer_bytes(value.bytes());
        if let Ok(found) = value.to_u64() {
            writer.integer_u64(found);
        }
    }
    if let Ok(seconds) = der::time(tlv) {
        writer.utc_time(seconds).unwrap_or_default();
    }
    if let Ok(value) = der::generalized_time(tlv) {
        writer.generalized_time(value.seconds, value.millis).unwrap_or_default();
    }
    if let Ok(text) = der::string(tlv) {
        writer.primitive(Tag::UTF8_STRING, text.as_bytes());
    }
    if let Ok(mut children) = Reader::children(tlv) {
        writer.set(|inner| {
            while let Ok(Some(child)) = children.next() {
                sink(inner, child);
            }
        });
    }
}
