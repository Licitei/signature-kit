use signature_kit_der::{Form, Tlv, utf16be_text, utf32be_text};

const BMP_STRING: u32 = 0x1e;
const TELETEX_STRING: u32 = 0x14;
const UNIVERSAL_STRING: u32 = 0x1c;

pub(crate) fn directory_text(value: Tlv<'_>) -> String {
    if value.form() != Form::Primitive {
        return String::new();
    }
    match value.number() {
        BMP_STRING => {
            let bytes = value.content();
            utf16be_text(bytes.strip_prefix(&[0xfe, 0xff]).unwrap_or(bytes))
        }
        TELETEX_STRING => value.content().iter().copied().map(char::from).collect(),
        UNIVERSAL_STRING => utf32be_text(value.content()),
        _ => utf8_text(value.content()),
    }
}

pub(crate) fn utf8_text(bytes: &[u8]) -> String {
    let body = bytes.strip_prefix(&[0xef, 0xbb, 0xbf]).unwrap_or(bytes);
    String::from_utf8_lossy(body).into_owned()
}
