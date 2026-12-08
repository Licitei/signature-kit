use signature_kit_der::{Form, Tlv};

const BMP_STRING: u32 = 0x1e;
const UNIVERSAL_STRING: u32 = 0x1c;

pub(crate) fn directory_text(value: Tlv<'_>) -> String {
    if value.form() != Form::Primitive {
        return String::new();
    }
    match value.number() {
        BMP_STRING => utf16be_text(value.content()),
        UNIVERSAL_STRING => utf32be_text(value.content()),
        _ => utf8_text(value.content()),
    }
}

pub(crate) fn utf8_text(bytes: &[u8]) -> String {
    let body = bytes.strip_prefix(&[0xef, 0xbb, 0xbf]).unwrap_or(bytes);
    String::from_utf8_lossy(body).into_owned()
}

fn utf16be_text(bytes: &[u8]) -> String {
    let body = bytes.strip_prefix(&[0xfe, 0xff]).unwrap_or(bytes);
    let (units, rest) = body.as_chunks::<2>();
    let mut text: String = char::decode_utf16(units.iter().map(|unit| u16::from_be_bytes(*unit)))
        .map(|decoded| decoded.unwrap_or(char::REPLACEMENT_CHARACTER))
        .collect();
    if !rest.is_empty() {
        text.push(char::REPLACEMENT_CHARACTER);
    }
    text
}

fn utf32be_text(bytes: &[u8]) -> String {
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
