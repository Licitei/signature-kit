use core::fmt::Write as _;

use super::*;
use crate::fuzzing::reencode;

const POLICY: &[u8] =
    include_bytes!("../../../packages/engine/__tests__/cms/fixtures/PA_PAdES_AD_RB_v1_1.der");
const LACUNA: [&[u8]; 4] = [
    include_bytes!("../../../packages/engine/__tests__/certificates/fixtures/lacuna-fermat.pfx"),
    include_bytes!("../../../packages/engine/__tests__/certificates/fixtures/lacuna-frobenius.pfx"),
    include_bytes!("../../../packages/engine/__tests__/certificates/fixtures/lacuna-turing.pfx"),
    include_bytes!("../../../packages/engine/__tests__/certificates/fixtures/lacuna-wayne.pfx"),
];
const TEST_PFX: &[u8] =
    include_bytes!("../../../packages/engine/__tests__/certificates/fixtures/test-certificate.pfx");

pub(crate) fn ber(bytes: &[u8]) -> Tlv<'_> {
    parse(bytes, Mode::Ber).unwrap()
}

pub(crate) fn der(bytes: &[u8]) -> Tlv<'_> {
    parse(bytes, Mode::Der).unwrap()
}

fn failure<T>(result: Result<T, Error>) -> Option<Reason> {
    result.err().map(|error| error.reason)
}

fn nested(levels: usize) -> Vec<u8> {
    fn wrap(writer: &mut Writer, remaining: usize) {
        if remaining > 0 {
            writer.sequence(|inner| wrap(inner, remaining.saturating_sub(1)));
        }
    }
    let mut writer = Writer::new();
    wrap(&mut writer, levels);
    writer.finish()
}

pub(crate) fn written<F>(build: F) -> Vec<u8>
where
    F: FnOnce(&mut Writer),
{
    let mut writer = Writer::new();
    build(&mut writer);
    writer.finish()
}

#[test]
fn accessors_describe_the_encoding() {
    let bytes = [0x30, 0x03, 0x02, 0x01, 0x07];
    let tlv = der(&bytes);
    assert_eq!(tlv.class(), Class::Universal);
    assert_eq!(tlv.form(), Form::Constructed);
    assert_eq!(tlv.number(), 16);
    assert_eq!(tlv.tag(), Tag::SEQUENCE);
    assert_eq!(tlv.header_len(), 2);
    assert_eq!(tlv.raw(), &bytes);
    assert_eq!(tlv.content(), &[0x02, 0x01, 0x07]);
    assert_eq!(tlv.mode(), Mode::Der);
    let mut children = Reader::children(tlv).unwrap();
    let value = children.expect(Tag::INTEGER).unwrap();
    assert_eq!(integer(value).unwrap().to_u64().unwrap(), 7);
    children.finish().unwrap();
}

#[test]
fn decoder_rejects_the_typescript_hardening_cases() {
    assert_eq!(
        failure(parse(
            &[0x30, 0x06, 0x30, 0x02, 0x04, 0x02, 0x05, 0x00],
            Mode::Der
        )),
        Some(Reason::TruncatedValue)
    );
    assert_eq!(
        failure(parse(
            &[0x1f, 0x88, 0x80, 0x80, 0x80, 0x00, 0x00],
            Mode::Der
        )),
        Some(Reason::TagTooLarge)
    );
    assert_eq!(
        failure(parse(&[0x02, 0x81, 0x01, 0x00], Mode::Der)),
        Some(Reason::NonMinimalLength)
    );
    let mut padded = vec![0x04, 0x82, 0x00, 0x80];
    padded.extend([0_u8; 128]);
    assert_eq!(
        failure(parse(&padded, Mode::Der)),
        Some(Reason::NonMinimalLength)
    );
    assert_eq!(
        failure(parse(&[0x1f, 0x1e, 0x00], Mode::Der)),
        Some(Reason::NonMinimalTag)
    );
    assert_eq!(
        failure(parse(&[0x1f, 0x80, 0x1f, 0x00], Mode::Der)),
        Some(Reason::NonMinimalTag)
    );
}

#[test]
fn ber_accepts_non_minimal_lengths() {
    let tlv = ber(&[0x02, 0x81, 0x01, 0x00]);
    assert_eq!(tlv.header_len(), 3);
    assert_eq!(tlv.content(), &[0x00]);
    let mut padded = vec![0x04, 0x84, 0x00, 0x00, 0x00, 0x02];
    padded.extend([0xaa_u8, 0xbb]);
    assert_eq!(octets(ber(&padded)).unwrap().as_ref(), &[0xaa, 0xbb]);
}

#[test]
fn canonical_encodings_round_trip() {
    let mut long = vec![0x04, 0x81, 0x80];
    long.extend([0_u8; 128]);
    let high = [0x1f, 0x1f, 0x00];
    let largest = [0x9f, 0x87, 0xff, 0xff, 0xff, 0x7f, 0x00];
    for bytes in [&[0x02_u8, 0x01, 0x00][..], &long, &high, &largest, POLICY] {
        assert_eq!(reencode(der(bytes)).unwrap(), bytes);
    }
    assert_eq!(der(&largest).number(), 0x7fff_ffff);
    assert_eq!(der(&largest).class(), Class::Context);
}

#[test]
fn lengths_are_bounded() {
    assert_eq!(
        failure(parse(
            &[0x04, 0x85, 0x01, 0x00, 0x00, 0x00, 0x00],
            Mode::Ber
        )),
        Some(Reason::LengthTooLong)
    );
    assert_eq!(
        failure(parse(&[0x04, 0xff], Mode::Ber)),
        Some(Reason::LengthTooLong)
    );
    assert_eq!(
        failure(parse(&[0x04, 0x05, 0x01], Mode::Der)),
        Some(Reason::TruncatedValue)
    );
    assert_eq!(
        failure(parse(
            &[0x04, 0x84, 0xff, 0xff, 0xff, 0xff, 0x00],
            Mode::Ber
        )),
        Some(Reason::TruncatedValue)
    );
    assert_eq!(
        failure(parse(&[0x04, 0x82, 0x01], Mode::Der)),
        Some(Reason::TruncatedLength)
    );
    assert_eq!(
        failure(parse(&[0x04], Mode::Der)),
        Some(Reason::TruncatedLength)
    );
}

#[test]
fn truncated_tags_and_empty_input_fail() {
    assert_eq!(failure(parse(&[], Mode::Der)), Some(Reason::EmptyInput));
    assert_eq!(
        failure(parse(&[0x1f], Mode::Der)),
        Some(Reason::TruncatedTag)
    );
    assert_eq!(
        failure(parse(&[0x1f, 0x81], Mode::Ber)),
        Some(Reason::TruncatedTag)
    );
    let mut reader = Reader::new(&[0x05, 0x00, 0x1f], Mode::Der);
    assert!(reader.next().unwrap().is_some());
    assert_eq!(failure(reader.next()), Some(Reason::TruncatedTag));
}

#[test]
fn trailing_bytes_fail_parse_but_not_parse_prefix() {
    let bytes = [0x05, 0x00, 0x00];
    assert_eq!(
        failure(parse(&bytes, Mode::Der)),
        Some(Reason::TrailingBytes)
    );
    assert_eq!(
        parse_prefix(&bytes, Mode::Der).unwrap().raw(),
        &[0x05, 0x00]
    );
    assert_eq!(
        failure(parse(&bytes, Mode::Der)).map(Reason::code),
        Some(ErrorCode::Decode)
    );
}

#[test]
fn depth_is_limited_to_sixty_four_levels() {
    let deepest = nested(usize::from(MAX_DEPTH));
    assert_eq!(
        parse(&deepest, Mode::Der).unwrap().raw(),
        deepest.as_slice()
    );
    let bomb = nested(usize::from(MAX_DEPTH).saturating_add(1));
    assert_eq!(
        failure(parse(&bomb, Mode::Der)),
        Some(Reason::DepthExceeded)
    );
    assert_eq!(
        failure(parse(&bomb, Mode::Ber)),
        Some(Reason::DepthExceeded)
    );
    let mut indefinite = [0x30_u8, 0x80].repeat(10_000);
    indefinite.extend([0x05_u8, 0x00]);
    indefinite.extend([0x00_u8, 0x00].repeat(10_000));
    assert_eq!(
        failure(parse(&indefinite, Mode::Ber)),
        Some(Reason::DepthExceeded)
    );
    assert_eq!(
        failure(parse(&indefinite, Mode::Der)),
        Some(Reason::IndefiniteInDer)
    );
}

#[test]
fn indefinite_lengths_follow_the_mode() {
    let bytes = [0x30, 0x80, 0x02, 0x01, 0x01, 0x00, 0x00];
    assert_eq!(
        failure(parse(&bytes, Mode::Der)),
        Some(Reason::IndefiniteInDer)
    );
    let tlv = ber(&bytes);
    assert_eq!(tlv.raw(), &bytes);
    assert_eq!(tlv.content(), &[0x02, 0x01, 0x01]);
    let mut children = Reader::children(tlv).unwrap();
    assert_eq!(
        integer(children.expect(Tag::INTEGER).unwrap())
            .unwrap()
            .bytes(),
        &[1]
    );
    assert!(children.next().unwrap().is_none());
    assert_eq!(reencode(tlv).unwrap(), &[0x30, 0x03, 0x02, 0x01, 0x01]);
}

#[test]
fn indefinite_length_errors() {
    for mode in [Mode::Ber, Mode::Der] {
        assert_eq!(
            failure(parse(&[0x04, 0x80, 0x00, 0x00], mode)),
            Some(Reason::IndefinitePrimitive)
        );
    }
    assert_eq!(
        failure(parse(&[0x30, 0x80, 0x02, 0x01, 0x01], Mode::Ber)),
        Some(Reason::MissingEndOfContent)
    );
    assert_eq!(
        failure(parse(&[0x30, 0x80, 0x02, 0x01, 0x01, 0x00], Mode::Ber)),
        Some(Reason::MissingEndOfContent)
    );
    assert_eq!(
        failure(parse(
            &[0x30, 0x80, 0x00, 0x01, 0x00, 0x00, 0x00],
            Mode::Ber
        )),
        Some(Reason::UnexpectedEndOfContent)
    );
    assert_eq!(
        failure(parse(&[0x30, 0x02, 0x00, 0x00], Mode::Ber)),
        Some(Reason::UnexpectedEndOfContent)
    );
    assert_eq!(
        failure(parse(&[0x00, 0x00], Mode::Ber)),
        Some(Reason::UnexpectedEndOfContent)
    );
}

#[test]
fn universal_forms_are_enforced() {
    assert_eq!(
        failure(parse(&[0x22, 0x03, 0x02, 0x01, 0x00], Mode::Ber)),
        Some(Reason::InvalidForm)
    );
    assert_eq!(
        failure(parse(&[0x10, 0x00], Mode::Ber)),
        Some(Reason::InvalidForm)
    );
    assert_eq!(
        failure(parse(&[0x24, 0x03, 0x04, 0x01, 0xaa], Mode::Der)),
        Some(Reason::ConstructedStringInDer)
    );
}

#[test]
fn ber_constructed_octet_strings_concatenate() {
    let nested_chunks = [
        0x24, 0x80, 0x04, 0x02, 0x01, 0x02, 0x24, 0x80, 0x04, 0x01, 0x03, 0x00, 0x00, 0x00, 0x00,
    ];
    assert_eq!(octets(ber(&nested_chunks)).unwrap().as_ref(), &[1, 2, 3]);
    let definite = [0x24, 0x06, 0x04, 0x01, 0xaa, 0x04, 0x01, 0xbb];
    assert_eq!(octets(ber(&definite)).unwrap().as_ref(), &[0xaa, 0xbb]);
    assert_eq!(
        failure(octets(ber(&[0x24, 0x03, 0x02, 0x01, 0x00]))),
        Some(Reason::UnexpectedTag)
    );
    let wrapped = [
        0x30, 0x80, 0x24, 0x80, 0x04, 0x01, 0x09, 0x00, 0x00, 0x00, 0x00,
    ];
    let mut reader = Reader::children(ber(&wrapped)).unwrap();
    let chunked = reader.expect(Tag::OCTET_STRING).unwrap();
    assert_eq!(octets(chunked).unwrap().as_ref(), &[9]);
    let implicit = [0x80, 0x02, 0x01, 0x02];
    assert_eq!(octets(der(&implicit)).unwrap().as_ref(), &[1, 2]);
    assert_eq!(
        failure(octets(der(&[0x05, 0x00]))),
        Some(Reason::UnexpectedTag)
    );
}

#[test]
fn reader_navigation() {
    let bytes = [0x30, 0x05, 0x02, 0x01, 0x01, 0x80, 0x00];
    let tlv = der(&bytes);
    let mut reader = Reader::children(tlv).unwrap();
    assert!(!reader.is_empty());
    assert_eq!(
        failure(reader.clone().expect(Tag::NULL)),
        Some(Reason::UnexpectedTag)
    );
    assert!(reader.optional(Tag::NULL).unwrap().is_none());
    assert_eq!(reader.expect(Tag::INTEGER).unwrap().content(), &[1]);
    assert_eq!(failure(reader.finish()), Some(Reason::TrailingElements));
    assert!(
        reader
            .optional(Tag::context(1, Form::Primitive))
            .unwrap()
            .is_none()
    );
    let context = reader.optional(Tag::context(0, Form::Primitive)).unwrap();
    assert_eq!(context.map(Tlv::content), Some(&[][..]));
    assert!(reader.optional(Tag::INTEGER).unwrap().is_none());
    assert_eq!(
        failure(reader.expect(Tag::INTEGER)),
        Some(Reason::MissingElement)
    );
    reader.finish().unwrap();
    assert_eq!(
        failure(Reader::children(der(&[0x05, 0x00]))),
        Some(Reason::ExpectedConstructed)
    );
}

#[test]
fn integers() {
    assert_eq!(
        failure(integer(der(&[0x02, 0x00]))),
        Some(Reason::EmptyInteger)
    );
    assert_eq!(
        failure(integer(der(&[0x02, 0x02, 0x00, 0x7f]))),
        Some(Reason::NonMinimalInteger)
    );
    assert_eq!(
        failure(integer(der(&[0x02, 0x02, 0xff, 0x80]))),
        Some(Reason::NonMinimalInteger)
    );
    assert_eq!(
        integer(ber(&[0x02, 0x02, 0x00, 0x7f]))
            .unwrap()
            .to_u64()
            .unwrap(),
        127
    );
    assert_eq!(
        integer(der(&[0x02, 0x02, 0x00, 0x80]))
            .unwrap()
            .to_u64()
            .unwrap(),
        128
    );
    let negative = integer(der(&[0x02, 0x01, 0xff])).unwrap();
    assert!(negative.is_negative());
    assert_eq!(negative.bytes(), &[0xff]);
    assert_eq!(failure(negative.to_u64()), Some(Reason::IntegerOutOfRange));
    let mut largest = vec![0x02, 0x09, 0x00];
    largest.extend([0xff_u8; 8]);
    assert_eq!(integer(der(&largest)).unwrap().to_u64().unwrap(), u64::MAX);
    let mut too_large = vec![0x02, 0x09, 0x01];
    too_large.extend([0x00_u8; 8]);
    assert_eq!(
        failure(integer(der(&too_large)).unwrap().to_u64()),
        Some(Reason::IntegerOutOfRange)
    );
    assert_eq!(
        failure(integer(der(&[0x04, 0x01, 0x2a]))),
        Some(Reason::UnexpectedTag)
    );
    assert_eq!(
        integer(der(&[0x80, 0x01, 0x2a])).unwrap().to_u64().unwrap(),
        42
    );
    assert_eq!(
        failure(integer(der(&[0xa0, 0x03, 0x02, 0x01, 0x2a]))),
        Some(Reason::ExpectedPrimitive)
    );
}

#[test]
fn booleans_and_nulls() {
    assert!(boolean(der(&[0x01, 0x01, 0xff])).unwrap());
    assert!(!boolean(der(&[0x01, 0x01, 0x00])).unwrap());
    assert_eq!(
        failure(boolean(der(&[0x01, 0x01, 0x01]))),
        Some(Reason::InvalidBoolean)
    );
    assert!(boolean(ber(&[0x01, 0x01, 0x01])).unwrap());
    assert_eq!(
        failure(boolean(der(&[0x01, 0x02, 0x00, 0x00]))),
        Some(Reason::InvalidBoolean)
    );
    assert_eq!(
        failure(boolean(der(&[0x01, 0x00]))),
        Some(Reason::InvalidBoolean)
    );
    null(der(&[0x05, 0x00])).unwrap();
    assert_eq!(
        failure(null(der(&[0x05, 0x01, 0x00]))),
        Some(Reason::InvalidNull)
    );
    assert_eq!(
        failure(null(der(&[0x02, 0x01, 0x00]))),
        Some(Reason::UnexpectedTag)
    );
}

#[test]
fn bit_strings() {
    let padded = bit_string(der(&[0x03, 0x02, 0x07, 0x80])).unwrap();
    assert_eq!(padded.unused_bits(), 7);
    assert_eq!(padded.bytes(), &[0x80]);
    assert_eq!(bit_string(der(&[0x03, 0x01, 0x00])).unwrap().bytes(), b"");
    for invalid in [
        &[0x03_u8, 0x00][..],
        &[0x03, 0x01, 0x01],
        &[0x03, 0x02, 0x08, 0x00],
        &[0x03, 0x02, 0x07, 0x81],
    ] {
        assert_eq!(
            failure(bit_string(der(invalid))),
            Some(Reason::InvalidBitString)
        );
    }
    assert_eq!(
        bit_string(ber(&[0x03, 0x02, 0x07, 0x81])).unwrap().bytes(),
        &[0x81]
    );
    let chunked = [
        0x23, 0x80, 0x03, 0x02, 0x00, 0x0a, 0x03, 0x02, 0x04, 0xb0, 0x00, 0x00,
    ];
    let joined = bit_string(ber(&chunked)).unwrap();
    assert_eq!(joined.bytes(), &[0x0a, 0xb0]);
    assert_eq!(joined.unused_bits(), 4);
    let misplaced = [
        0x23, 0x80, 0x03, 0x02, 0x04, 0xb0, 0x03, 0x02, 0x00, 0x0a, 0x00, 0x00,
    ];
    assert_eq!(
        failure(bit_string(ber(&misplaced))),
        Some(Reason::InvalidBitString)
    );
}

#[test]
fn object_identifiers() {
    let rsa = der(&[0x06, 0x03, 0x2a, 0x86, 0x48]);
    let value = oid(rsa).unwrap();
    assert_eq!(value.to_string(), "1.2.840");
    assert_eq!(value, [0x2a, 0x86, 0x48]);
    assert_eq!(value, *[0x2a_u8, 0x86, 0x48].as_slice());
    assert_eq!(value.as_bytes(), &[0x2a, 0x86, 0x48]);
    let largest = [
        0x06, 0x0c, 0x88, 0x37, 0x81, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x7f,
    ];
    assert_eq!(
        oid(der(&largest)).unwrap().to_string(),
        "2.999.18446744073709551615"
    );
    assert_eq!(oid(der(&[0x06, 0x01, 0x00])).unwrap().to_string(), "0.0");
    assert_eq!(oid(der(&[0x06, 0x01, 0x4f])).unwrap().to_string(), "1.39");
    assert_eq!(
        failure(oid(der(&[0x06, 0x02, 0x80, 0x2a]))),
        Some(Reason::NonMinimalOid)
    );
    assert_eq!(failure(oid(der(&[0x06, 0x00]))), Some(Reason::EmptyOid));
    assert_eq!(
        failure(oid(der(&[0x06, 0x01, 0x86]))),
        Some(Reason::TruncatedOid)
    );
    let mut overflow = vec![0x06, 0x13, 0x84];
    overflow.extend([0x80_u8; 17]);
    overflow.push(0x00);
    assert_eq!(failure(oid(der(&overflow))), Some(Reason::OidArcOverflow));
    assert_eq!(
        failure(oid(der(&overflow))).map(Reason::code),
        Some(ErrorCode::Oid)
    );
    assert_eq!(
        failure(oid(der(&[0x04, 0x01, 0x2a]))),
        Some(Reason::UnexpectedTag)
    );
    assert_eq!(oid(der(&[0x88, 0x01, 0x2a])).unwrap().to_string(), "1.2");
    assert_eq!(failure(Oid::new(&[])), Some(Reason::EmptyOid));
}

#[test]
fn object_identifier_text() {
    let encoded = written(|writer| writer.oid_str("1.2.840.113549.1.1.11").unwrap());
    assert_eq!(
        encoded,
        [
            0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x0b
        ]
    );
    let largest = written(|writer| writer.oid_str("2.999.18446744073709551615").unwrap());
    assert_eq!(
        oid(der(&largest)).unwrap().to_string(),
        "2.999.18446744073709551615"
    );
    for invalid in [
        "",
        "1",
        "3.1",
        "1.40",
        "1.02",
        "1..2",
        "1.2.",
        "1.2.18446744073709551616",
        "2.18446744073709551600",
        "a.b",
        "+1.2",
    ] {
        let mut writer = Writer::new();
        assert_eq!(
            failure(writer.oid_str(invalid)),
            Some(Reason::InvalidOidText)
        );
        assert_eq!(writer.finish(), Vec::<u8>::new());
    }
}

#[test]
fn character_strings() {
    let utf8 = [0x0c, 0x04, 0x53, 0xc3, 0xa3, 0x6f];
    assert_eq!(string(der(&utf8)).unwrap(), "S\u{e3}o");
    assert_eq!(string(der(&[0x0c, 0x02, 0x53, 0xff])).unwrap(), "S\u{fffd}");
    assert_eq!(string(der(&[0x13, 0x02, 0x42, 0x52])).unwrap(), "BR");
    assert_eq!(string(der(&[0x16, 0x03, 0x61, 0x40, 0x62])).unwrap(), "a@b");
    assert_eq!(string(der(&[0x1a, 0x01, 0x7e])).unwrap(), "~");
    assert_eq!(string(der(&[0x14, 0x02, 0x53, 0xe3])).unwrap(), "S\u{e3}");
    let bmp = [0x1e, 0x06, 0x00, 0x53, 0x00, 0xe3, 0x00, 0x6f];
    assert_eq!(string(der(&bmp)).unwrap(), "S\u{e3}o");
    assert_eq!(
        string(der(&[0x1e, 0x03, 0x00, 0x53, 0x00])).unwrap(),
        "S\u{fffd}"
    );
    assert_eq!(string(der(&[0x1e, 0x02, 0xd8, 0x00])).unwrap(), "\u{fffd}");
    let pair = [0x1e, 0x04, 0xd8, 0x3d, 0xde, 0x00];
    assert_eq!(string(der(&pair)).unwrap(), "\u{1f600}");
    let universal = [0x1c, 0x08, 0x00, 0x00, 0x00, 0x53, 0x00, 0x11, 0x00, 0x00];
    assert_eq!(string(der(&universal)).unwrap(), "S\u{fffd}");
    let surrogate = [0x1c, 0x06, 0x00, 0x00, 0xd8, 0x00, 0x00, 0x41];
    assert_eq!(string(der(&surrogate)).unwrap(), "\u{fffd}\u{fffd}");
    assert_eq!(string(der(&[0x1e, 0x00])).unwrap(), "");
    assert_eq!(
        failure(string(der(&[0x02, 0x01, 0x00]))),
        Some(Reason::UnexpectedTag)
    );
    assert_eq!(
        failure(string(der(&[0x04, 0x01, 0x41]))),
        Some(Reason::UnexpectedTag)
    );
    assert_eq!(
        failure(string(der(&[0x80, 0x01, 0x41]))),
        Some(Reason::UnexpectedTag)
    );
    let chunked = [0x2c, 0x80, 0x04, 0x01, 0x53, 0x0c, 0x01, 0x6f, 0x00, 0x00];
    assert_eq!(string(ber(&chunked)).unwrap(), "So");
}

#[test]
fn utc_times_follow_the_typescript_rules() {
    let utc = |text: &[u8]| {
        let mut bytes = vec![0x17, u8::try_from(text.len()).unwrap()];
        bytes.extend_from_slice(text);
        utc_time(der(&bytes))
    };
    assert_eq!(utc(b"261207120000Z").unwrap(), 1_796_644_800);
    assert_eq!(utc(b"500101000000Z").unwrap(), -631_152_000);
    assert_eq!(utc(b"491231235959Z").unwrap(), 2_524_607_999);
    assert_eq!(utc(b"240229000000Z").unwrap(), 1_709_164_800);
    for invalid in [
        &b"261207120000"[..],
        b"2612071200Z",
        b"261207120000.5Z",
        b"261207120000+0300",
        b"261307120000Z",
        b"260007120000Z",
        b"261232120000Z",
        b"250229000000Z",
        b"260431000000Z",
        b"261207240000Z",
        b"261207126000Z",
        b"261207120060Z",
        b"261207120000.Z",
        b"2612071200001Z",
        b"26120712000aZ",
        b"26120712Z",
        b"Z",
    ] {
        assert_eq!(failure(utc(invalid)), Some(Reason::InvalidTime));
    }
}

#[test]
fn generalized_times_keep_milliseconds() {
    let generalized = |text: &[u8]| {
        let mut bytes = vec![0x18, u8::try_from(text.len()).unwrap()];
        bytes.extend_from_slice(text);
        generalized_time(der(&bytes))
    };
    let plain = generalized(b"20501231235959Z").unwrap();
    assert_eq!((plain.seconds, plain.millis), (2_556_143_999, 0));
    let fraction = generalized(b"20261207120000.125Z").unwrap();
    assert_eq!((fraction.seconds, fraction.millis), (1_796_644_800, 125));
    assert_eq!(generalized(b"20261207120000.1Z").unwrap().millis, 100);
    assert_eq!(generalized(b"20261207120000.123456Z").unwrap().millis, 123);
    assert_eq!(
        generalized(b"20000229000000Z").unwrap().seconds,
        951_782_400
    );
    assert_eq!(
        generalized(b"00000101000000Z").unwrap().seconds,
        -62_167_219_200
    );
    assert_eq!(
        failure(generalized(b"21000229000000Z")),
        Some(Reason::InvalidTime)
    );
    assert_eq!(
        failure(generalized(b"2026120712Z")),
        Some(Reason::InvalidTime)
    );
    assert_eq!(
        failure(generalized(b"202612071200Z")),
        Some(Reason::InvalidTime)
    );
    let strict_generalized = |text: &[u8]| {
        let mut bytes = vec![0x18, u8::try_from(text.len()).unwrap()];
        bytes.extend_from_slice(text);
        strict_generalized_time(der(&bytes))
    };
    assert_eq!(
        strict_generalized(b"20501231235959Z").unwrap(),
        2_556_143_999
    );
    assert_eq!(
        failure(strict_generalized(b"205012312359Z")),
        Some(Reason::InvalidTime)
    );
    assert_eq!(
        failure(strict_generalized(b"20501231235959.5Z")),
        Some(Reason::InvalidTime)
    );
    let utc = [
        0x17, 0x0d, 0x32, 0x36, 0x31, 0x32, 0x30, 0x37, 0x31, 0x32, 0x30, 0x30, 0x30, 0x30, 0x5a,
    ];
    assert_eq!(utc_time(der(&utc)).unwrap(), 1_796_644_800);
    assert_eq!(
        failure(generalized_time(der(&utc))),
        Some(Reason::UnexpectedTag)
    );
    let general = written(|writer| writer.generalized_time(1_796_644_800, 0).unwrap());
    assert_eq!(
        generalized_time(der(&general)).unwrap().seconds,
        1_796_644_800
    );
    assert_eq!(
        failure(utc_time(der(&[0x02, 0x01, 0x00]))),
        Some(Reason::UnexpectedTag)
    );
}

#[test]
fn writer_encodes_integers_minimally() {
    let cases: [(u64, &[u8]); 5] = [
        (0, &[0x02, 0x01, 0x00]),
        (127, &[0x02, 0x01, 0x7f]),
        (128, &[0x02, 0x02, 0x00, 0x80]),
        (256, &[0x02, 0x02, 0x01, 0x00]),
        (
            u64::MAX,
            &[
                0x02, 0x09, 0x00, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
            ],
        ),
    ];
    for (value, expected) in cases {
        assert_eq!(written(|writer| writer.integer_u64(value)), expected);
    }
    assert_eq!(
        written(|writer| writer.integer_bytes(&[0, 0, 0x7f])),
        [0x02, 0x01, 0x7f]
    );
    assert_eq!(
        written(|writer| writer.integer_bytes(&[0xff, 0xff, 0x80])),
        [0x02, 0x01, 0x80]
    );
    assert_eq!(
        written(|writer| writer.integer_bytes(&[])),
        [0x02, 0x01, 0x00]
    );
    assert_eq!(
        written(|writer| writer.integer_bytes(&[0x00, 0x80])),
        [0x02, 0x02, 0x00, 0x80]
    );
}

#[test]
fn writer_builds_structures() {
    let set = written(|writer| {
        writer.set(|inner| {
            inner.integer_u64(2);
            inner.integer_u64(1);
            inner.null();
        });
    });
    assert_eq!(
        set,
        [0x31, 0x08, 0x02, 0x01, 0x01, 0x02, 0x01, 0x02, 0x05, 0x00]
    );
    let explicit =
        written(|writer| writer.context(0, Form::Constructed, |inner| inner.integer_u64(5)));
    assert_eq!(explicit, [0xa0, 0x03, 0x02, 0x01, 0x05]);
    let implicit = written(|writer| writer.context(1, Form::Primitive, |inner| inner.raw(b"abc")));
    assert_eq!(implicit, [0x81, 0x03, 0x61, 0x62, 0x63]);
    let long = written(|writer| writer.octet_string(&[0x55; 200]));
    assert_eq!(long.get(..3), Some(&[0x04, 0x81, 0xc8][..]));
    let huge = written(|writer| writer.octet_string(&vec![0x55; 70_000]));
    assert_eq!(huge.get(..5), Some(&[0x04, 0x83, 0x01, 0x11, 0x70][..]));
    let high = written(|writer| {
        writer.primitive(Tag::new(Class::Private, Form::Primitive, 0x7fff_ffff), &[1]);
    });
    assert_eq!(high, [0xdf, 0x87, 0xff, 0xff, 0xff, 0x7f, 0x01, 0x01]);
    let application = written(|writer| {
        writer.constructed(
            Tag::new(Class::Application, Form::Constructed, 31),
            |inner| {
                inner.null();
            },
        );
    });
    assert_eq!(application, [0x7f, 0x1f, 0x02, 0x05, 0x00]);
    let propagated: Result<(), Error> = Writer::new().sequence(|inner| inner.oid_str("9"));
    assert_eq!(failure(propagated), Some(Reason::InvalidOidText));
    let mut writer = Writer::default();
    writer.raw(&[0x05, 0x00]);
    writer.oid(&[0x2a]);
    assert_eq!(writer.finish(), [0x05, 0x00, 0x06, 0x01, 0x2a]);
}

#[test]
fn writer_encodes_times() {
    let utc = written(|writer| writer.utc_time(1_796_644_800).unwrap());
    assert_eq!(utc.get(2..), Some(&b"261207120000Z"[..]));
    let early = written(|writer| writer.utc_time(-631_152_000).unwrap());
    assert_eq!(early.get(2..), Some(&b"500101000000Z"[..]));
    for out_of_range in [-631_152_001, 2_524_608_000] {
        assert_eq!(
            failure(Writer::new().utc_time(out_of_range)),
            Some(Reason::TimeOutOfRange)
        );
    }
    let millis = written(|writer| writer.generalized_time(1_796_644_800, 125).unwrap());
    assert_eq!(millis.get(2..), Some(&b"20261207120000.125Z"[..]));
    let tenth = written(|writer| writer.generalized_time(1_796_644_800, 100).unwrap());
    assert_eq!(tenth.get(2..), Some(&b"20261207120000.1Z"[..]));
    let whole = written(|writer| writer.generalized_time(-62_167_219_200, 0).unwrap());
    assert_eq!(whole.get(2..), Some(&b"00000101000000Z"[..]));
    let last = written(|writer| writer.generalized_time(253_402_300_799, 999).unwrap());
    assert_eq!(last.get(2..), Some(&b"99991231235959.999Z"[..]));
    for (seconds, extra) in [
        (1_796_644_800, 1000),
        (253_402_300_800, 0),
        (-62_167_219_201, 0),
        (i64::MAX, 0),
        (i64::MIN, 0),
    ] {
        assert_eq!(
            failure(Writer::new().generalized_time(seconds, extra)),
            Some(Reason::TimeOutOfRange)
        );
    }
}

#[test]
fn errors_are_small_and_stable() {
    assert!(size_of::<Error>() <= 16);
    let error = parse(&[], Mode::Der).unwrap_err();
    assert_eq!(error.code, ErrorCode::Decode);
    assert_eq!(error.code.as_str(), "asn1.DECODE_ERROR");
    assert_eq!(error.to_string(), "Cannot decode empty data");
    assert_eq!(
        Error::from(Reason::UnexpectedTag).code,
        ErrorCode::Structure
    );
    assert_eq!(ErrorCode::Structure.as_str(), "asn1.STRUCTURE_ERROR");
    assert_eq!(ErrorCode::Oid.as_str(), "asn1.OID_ERROR");
    assert_eq!(
        Reason::IndefinitePrimitive.as_str(),
        "Indefinite length on primitive encoding is invalid"
    );
}

#[test]
fn windows_pfx_files_parse_as_ber() {
    for pfx in LACUNA {
        assert_eq!(
            failure(parse(pfx, Mode::Der)),
            Some(Reason::IndefiniteInDer)
        );
        let mut root = Reader::children(ber(pfx)).unwrap();
        assert_eq!(
            integer(root.expect(Tag::INTEGER).unwrap())
                .unwrap()
                .to_u64()
                .unwrap(),
            3
        );
        let mut content_info = Reader::children(root.expect(Tag::SEQUENCE).unwrap()).unwrap();
        let data_oid = oid(content_info.expect(Tag::OID).unwrap()).unwrap();
        assert_eq!(data_oid.to_string(), "1.2.840.113549.1.7.1");
        let mut explicit = Reader::children(
            content_info
                .expect(Tag::context(0, Form::Constructed))
                .unwrap(),
        )
        .unwrap();
        let auth_safe = octets(explicit.expect(Tag::OCTET_STRING).unwrap()).unwrap();
        assert!(auth_safe.len() > 1000);
        let inner = ber(&auth_safe);
        assert_eq!(inner.tag(), Tag::SEQUENCE);
        assert_eq!(reencode(inner).unwrap().first(), Some(&0x30));
        fuzzing::der(pfx);
        fuzzing::der(&auth_safe);
    }
}

#[test]
fn der_fixtures_round_trip() {
    for bytes in [POLICY, TEST_PFX] {
        let tlv = der(bytes);
        assert_eq!(reencode(tlv).unwrap(), bytes);
        fuzzing::der(bytes);
    }
    let mut policy = Reader::children(der(POLICY)).unwrap();
    let mut digest = Reader::children(policy.expect(Tag::SEQUENCE).unwrap()).unwrap();
    assert_eq!(
        oid(digest.expect(Tag::OID).unwrap()).unwrap().to_string(),
        "2.16.840.1.101.3.4.2.1"
    );
    let mut info = Reader::children(policy.expect(Tag::SEQUENCE).unwrap()).unwrap();
    assert_eq!(
        oid(info.expect(Tag::OID).unwrap()).unwrap().to_string(),
        "2.16.76.1.7.1.11.1.1"
    );
    assert_eq!(
        generalized_time(info.expect(Tag::GENERALIZED_TIME).unwrap())
            .unwrap()
            .seconds,
        1_526_256_000
    );
}

#[test]
fn fuzzing_survives_every_truncation_and_bit_flip() {
    for end in 0..=POLICY.len().min(600) {
        fuzzing::der(&POLICY[..end]);
    }
    let sample = &LACUNA[0][..400];
    for index in 0..sample.len() {
        for bit in 0..8_u32 {
            let mut mutated = sample.to_vec();
            if let Some(byte) = mutated.get_mut(index) {
                *byte ^= 1_u8 << bit;
            }
            fuzzing::der(&mutated);
        }
    }
}

fn strictness(reader: &str, tlv: Tlv<'_>) -> Result<String, Error> {
    let hex = |bytes: &[u8]| {
        bytes.iter().fold(String::new(), |mut text, byte| {
            write!(text, "{byte:02x}").unwrap();
            text
        })
    };
    match reader {
        "integer" => integer(tlv).map(|value| hex(value.bytes())),
        "octets" => octets(tlv).map(|value| hex(&value)),
        "bits" => bit_string(tlv).map(|value| hex(value.bytes())),
        "time" => generalized_time(tlv).map(|value| format!("{}.{}", value.seconds, value.millis)),
        _ => oid(tlv).map(|value| value.to_string()),
    }
}

#[test]
fn strictness_vectors() {
    let mut mismatches = Vec::new();
    for line in include_str!("../tests/fixtures/strictness.manifest").lines() {
        let fields: Vec<&str> = line.split(' ').collect();
        let bytes: Vec<u8> = fields[2]
            .as_bytes()
            .chunks(2)
            .map(|pair| u8::from_str_radix(str::from_utf8(pair).unwrap(), 16).unwrap())
            .collect();
        let mode = if fields[1] == "der" {
            Mode::Der
        } else {
            Mode::Ber
        };
        let found = parse(&bytes, mode)
            .and_then(|tlv| strictness(fields[0], tlv))
            .unwrap_or_else(|error| error.code.as_str().to_owned());
        if found != fields[3] {
            mismatches.push(format!("{line} -> {found}"));
        }
    }
    assert_eq!(mismatches, Vec::<String>::new());
}
