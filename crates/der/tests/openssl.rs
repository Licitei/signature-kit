use proptest as _;

#[cfg(test)]
mod tests {
    use std::env;
    use std::fs;
    use std::path::{Path, PathBuf};
    use std::process::{self, Command};

    use signature_kit_der::{
        Class, Form, Mode, Reader, Tag, Tlv, Writer, generalized_time, integer, oid, parse, string,
        utc_time,
    };

    const GENCONF: &str = "asn1 = SEQUENCE:root
[root]
utc = UTCTIME:261207120000Z
gen = GENERALIZEDTIME:20501231235959Z
genfrac = GENERALIZEDTIME:20261207120000.125Z
bmp = FORMAT:UTF8,BMPSTRING:S\u{e3}o
utf8 = FORMAT:UTF8,UTF8STRING:S\u{e3}o Paulo
oid1 = OID:1.2.840.113549.1.1.11
oid2 = OID:2.999.18446744073709551615
oid3 = OID:2.16.76.1.3.1
oid4 = OID:1.3.6.1.4.1.99999.4294967296.1
int0 = INTEGER:0
int127 = INTEGER:127
int128 = INTEGER:128
intneg = INTEGER:-1
intneg129 = INTEGER:-129
intneg128 = INTEGER:-128
big = INTEGER:0x00FFFFFFFFFFFFFFFFFF
bool = BOOLEAN:TRUE
null = NULL
octet = FORMAT:HEX,OCTETSTRING:DEADBEEF
bits = FORMAT:BITLIST,BITSTRING:1,3,5
ia5 = IA5STRING:a@b.c
printable = PRINTABLESTRING:Brasil
univ = FORMAT:UTF8,UNIVERSALSTRING:S\u{e3}o
explicit = EXPLICIT:0,INTEGER:5
implicit = IMPLICIT:1,OCTETSTRING:abc
set = SET:setsec
[setsec]
b = INTEGER:2
a = INTEGER:1
";

    struct Scratch {
        path: PathBuf,
    }

    struct Line {
        depth: usize,
        header_len: usize,
        kind: String,
        length: Option<usize>,
        offset: usize,
        value: String,
    }

    struct Node<'data> {
        depth: usize,
        offset: usize,
        tlv: Tlv<'data>,
    }

    impl Scratch {
        fn file(&self, name: &str) -> PathBuf {
            self.path.join(name)
        }

        fn new(name: &str) -> Self {
            let path = env::temp_dir().join(format!("signature-kit-der-{name}-{}", process::id()));
            if path.exists() {
                fs::remove_dir_all(&path).unwrap();
            }
            fs::create_dir_all(&path).unwrap();
            Self { path }
        }
    }

    impl Drop for Scratch {
        fn drop(&mut self) {
            fs::remove_dir_all(&self.path).unwrap_or_default();
        }
    }

    fn openssl(dir: &Path, args: &[&str]) -> String {
        let output = Command::new("openssl")
            .args(args)
            .current_dir(dir)
            .output()
            .unwrap_or_else(|error| panic!("the host openssl binary is required: {error}"));
        assert!(
            output.status.success(),
            "openssl {args:?} failed: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        String::from_utf8(output.stdout).unwrap()
    }

    fn seconds(tlv: Tlv<'_>) -> i64 {
        utc_time(tlv)
            .or_else(|_other| generalized_time(tlv).map(|value| value.seconds))
            .unwrap()
    }

    fn epoch(iso: &str) -> i64 {
        let output = Command::new("date")
            .args(["-u", "-d", iso, "+%s"])
            .output()
            .unwrap();
        assert!(output.status.success(), "date rejected {iso}");
        String::from_utf8(output.stdout)
            .unwrap()
            .trim()
            .parse()
            .unwrap()
    }

    fn iso_from_asn1(kind: &str, text: &str) -> String {
        let full = if kind == "UTCTIME" {
            let century = if text.get(..2).unwrap() >= "50" {
                "19"
            } else {
                "20"
            };
            format!("{century}{text}")
        } else {
            text.to_owned()
        };
        let field = |start: usize, end: usize| full.get(start..end).unwrap();
        format!(
            "{}-{}-{} {}:{}:{}",
            field(0, 4),
            field(4, 6),
            field(6, 8),
            field(8, 10),
            field(10, 12),
            field(12, 14)
        )
    }

    fn parse_line(line: &str) -> Option<Line> {
        let (offset, after_offset) = line.trim_start().split_once(':')?;
        let (depth, after_depth) = after_offset.strip_prefix("d=")?.split_once(' ')?;
        let (header_len, after_header) = after_depth
            .trim_start()
            .strip_prefix("hl=")?
            .split_once(' ')?;
        let (length, after_length) = after_header
            .trim_start()
            .strip_prefix("l=")?
            .trim_start()
            .split_once(' ')?;
        let (_, described) = after_length.split_once(':')?;
        let (kind, value) = described.split_once(':').unwrap_or((described, ""));
        Some(Line {
            depth: depth.parse().ok()?,
            header_len: header_len.parse().ok()?,
            kind: kind.trim().to_owned(),
            length: length.parse().ok(),
            offset: offset.parse().ok()?,
            value: value.trim_end().to_owned(),
        })
    }

    fn listing(dir: &Path, file: &str) -> Vec<Line> {
        openssl(dir, &["asn1parse", "-inform", "DER", "-in", file])
            .lines()
            .map(|line| parse_line(line).unwrap_or_else(|| panic!("unparsed line {line}")))
            .collect()
    }

    fn collect<'data>(tlv: Tlv<'data>, offset: usize, depth: usize, nodes: &mut Vec<Node<'data>>) {
        nodes.push(Node { depth, offset, tlv });
        if tlv.form() == Form::Constructed {
            let mut child_offset = offset.saturating_add(tlv.header_len());
            let mut children = Reader::children(tlv).unwrap();
            while let Some(child) = children.next().unwrap() {
                collect(child, child_offset, depth.saturating_add(1), nodes);
                child_offset = child_offset.saturating_add(child.raw().len());
            }
        }
    }

    fn signed(bytes: &[u8]) -> i128 {
        let negative = bytes.first().is_some_and(|byte| byte & 0x80 != 0);
        bytes
            .iter()
            .fold(if negative { -1 } else { 0 }, |value, byte| {
                value.wrapping_shl(8) | i128::from(*byte)
            })
    }

    fn printed_integer(value: &str) -> i128 {
        value.strip_prefix('-').map_or_else(
            || i128::from_str_radix(value, 16).unwrap(),
            |magnitude| i128::from_str_radix(magnitude, 16).unwrap().wrapping_neg(),
        )
    }

    fn compare_with_asn1parse(dir: &Path, file: &str, bytes: &[u8]) -> usize {
        let lines = listing(dir, file);
        let mut nodes = Vec::new();
        collect(parse(bytes, Mode::Der).unwrap(), 0, 0, &mut nodes);
        assert_eq!(lines.len(), nodes.len());
        let mut dotted = 0_usize;
        for (line, node) in lines.iter().zip(&nodes) {
            assert_eq!((line.offset, line.depth), (node.offset, node.depth));
            assert_eq!(line.header_len, node.tlv.header_len());
            assert_eq!(line.length, Some(node.tlv.content().len()));
            match line.kind.as_str() {
                "OBJECT" if line.value.starts_with(|first: char| first.is_ascii_digit()) => {
                    assert_eq!(oid(node.tlv).unwrap().to_string(), line.value);
                    dotted = dotted.saturating_add(1);
                }
                "INTEGER" if node.tlv.content().len() <= 16 => {
                    let decoded = integer(node.tlv).unwrap();
                    assert_eq!(signed(decoded.bytes()), printed_integer(&line.value));
                }
                "UTF8STRING" | "PRINTABLESTRING" | "IA5STRING" => {
                    assert_eq!(string(node.tlv).unwrap(), line.value);
                }
                "UTCTIME" | "GENERALIZEDTIME" => {
                    assert_eq!(node.tlv.content(), line.value.as_bytes());
                    assert_eq!(
                        seconds(node.tlv),
                        epoch(&iso_from_asn1(&line.kind, &line.value))
                    );
                }
                _ => {}
            }
        }
        dotted
    }

    fn utf16(text: &str) -> Vec<u8> {
        text.encode_utf16().flat_map(u16::to_be_bytes).collect()
    }

    fn utf32(text: &str) -> Vec<u8> {
        text.chars()
            .flat_map(|character| u32::from(character).to_be_bytes())
            .collect()
    }

    fn expected_genconf() -> Vec<u8> {
        let moment = epoch("2026-12-07 12:00:00");
        let mut writer = Writer::new();
        writer.sequence(|inner| {
            inner.utc_time(moment).unwrap();
            inner
                .generalized_time(epoch("2050-12-31 23:59:59"), 0)
                .unwrap();
            inner.generalized_time(moment, 125).unwrap();
            inner.primitive(Tag::BMP_STRING, &utf16("S\u{e3}o"));
            inner.primitive(Tag::UTF8_STRING, "S\u{e3}o Paulo".as_bytes());
            for dotted in [
                "1.2.840.113549.1.1.11",
                "2.999.18446744073709551615",
                "2.16.76.1.3.1",
                "1.3.6.1.4.1.99999.4294967296.1",
            ] {
                inner.oid_str(dotted).unwrap();
            }
            inner.integer_u64(0);
            inner.integer_u64(127);
            inner.integer_u64(128);
            inner.integer_bytes(&[0xff, 0xff]);
            inner.integer_bytes(&[0xff, 0x7f]);
            inner.integer_bytes(&[0xff, 0x80]);
            inner.integer_bytes(&[0x00, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);
            inner.primitive(Tag::BOOLEAN, &[0xff]);
            inner.null();
            inner.octet_string(&[0xde, 0xad, 0xbe, 0xef]);
            inner.primitive(Tag::BIT_STRING, &[0x02, 0x54]);
            inner.primitive(Tag::IA5_STRING, b"a@b.c");
            inner.primitive(Tag::PRINTABLE_STRING, b"Brasil");
            inner.primitive(
                Tag::new(Class::Universal, Form::Primitive, 28),
                &utf32("S\u{e3}o"),
            );
            inner.context(0, Form::Constructed, |explicit| explicit.integer_u64(5));
            inner.context(1, Form::Primitive, |implicit| implicit.raw(b"abc"));
            inner.set(|set| {
                set.integer_u64(2);
                set.integer_u64(1);
            });
        });
        writer.finish()
    }

    fn reencoded(bytes: &[u8]) -> Vec<u8> {
        fn write(writer: &mut Writer, tlv: Tlv<'_>) {
            if tlv.form() == Form::Primitive {
                writer.primitive(tlv.tag(), tlv.content());
                return;
            }
            let mut children = Reader::children(tlv).unwrap();
            writer.constructed(tlv.tag(), |inner| {
                while let Some(child) = children.next().unwrap() {
                    write(inner, child);
                }
            });
        }
        let mut writer = Writer::new();
        write(&mut writer, parse(bytes, Mode::Der).unwrap());
        writer.finish()
    }

    #[test]
    fn asn1parse_genconf_values_match_the_writer_and_readers() {
        let scratch = Scratch::new("genconf");
        fs::write(scratch.file("gen.cnf"), GENCONF).unwrap();
        assert_eq!(
            openssl(
                &scratch.path,
                &[
                    "asn1parse",
                    "-genconf",
                    "gen.cnf",
                    "-out",
                    "gen.der",
                    "-noout",
                ],
            ),
            ""
        );
        let bytes = fs::read(scratch.file("gen.der")).unwrap();
        assert_eq!(reencoded(&bytes), bytes);
        assert_eq!(expected_genconf(), bytes);
        assert_eq!(compare_with_asn1parse(&scratch.path, "gen.der", &bytes), 3);
        let mut root = Reader::children(parse(&bytes, Mode::Der).unwrap()).unwrap();
        let mut texts = Vec::new();
        let mut millis = Vec::new();
        while let Some(child) = root.next().unwrap() {
            if let Ok(text) = string(child) {
                texts.push(text);
            }
            if let Ok(value) = generalized_time(child) {
                millis.push(value.millis);
            }
        }
        assert_eq!(
            texts,
            ["S\u{e3}o", "S\u{e3}o Paulo", "a@b.c", "Brasil", "S\u{e3}o"]
        );
        assert_eq!(millis, [0, 125]);
    }

    #[test]
    fn uuid_oids_render_like_openssl_and_round_trip() {
        let scratch = Scratch::new("uuid-oid");
        fs::write(
            scratch.file("uuid.cnf"),
            "asn1 = OID:2.25.329800735698586629295641978511506172918\n",
        )
        .unwrap();
        assert_eq!(
            openssl(
                &scratch.path,
                &[
                    "asn1parse",
                    "-genconf",
                    "uuid.cnf",
                    "-out",
                    "uuid.der",
                    "-noout",
                ],
            ),
            ""
        );
        let bytes = fs::read(scratch.file("uuid.der")).unwrap();
        let tlv = parse(&bytes, Mode::Der).unwrap();
        assert_eq!(
            oid(tlv).unwrap().to_string(),
            "2.25.329800735698586629295641978511506172918"
        );
        assert_eq!(reencoded(&bytes), bytes);
    }

    #[test]
    fn openssl_certificates_round_trip_byte_for_byte() {
        let scratch = Scratch::new("certificate");
        assert_eq!(
            openssl(
                &scratch.path,
                &[
                    "req",
                    "-x509",
                    "-newkey",
                    "ec",
                    "-pkeyopt",
                    "ec_paramgen_curve:prime256v1",
                    "-nodes",
                    "-keyout",
                    "key.pem",
                    "-outform",
                    "DER",
                    "-out",
                    "cert.der",
                    "-utf8",
                    "-subj",
                    "/C=BR/O=ICP-Brasil/CN=S\u{e3}o Paulo:12345678900",
                    "-not_before",
                    "20250101000000Z",
                    "-not_after",
                    "20991231235959Z",
                    "-set_serial",
                    "0x00f1e2d3c4b5a69788",
                    "-addext",
                    "subjectAltName=email:a@b.c,URI:https://example.com",
                ],
            ),
            ""
        );
        let bytes = fs::read(scratch.file("cert.der")).unwrap();
        assert_eq!(reencoded(&bytes), bytes);
        assert_eq!(
            openssl(
                &scratch.path,
                &[
                    "x509",
                    "-inform",
                    "DER",
                    "-in",
                    "cert.der",
                    "-outform",
                    "DER",
                    "-out",
                    "again.der",
                ],
            ),
            ""
        );
        assert_eq!(fs::read(scratch.file("again.der")).unwrap(), bytes);
        assert_eq!(compare_with_asn1parse(&scratch.path, "cert.der", &bytes), 0);

        let mut certificate = Reader::children(parse(&bytes, Mode::Der).unwrap()).unwrap();
        let mut tbs = Reader::children(certificate.expect(Tag::SEQUENCE).unwrap()).unwrap();
        let version = tbs.expect(Tag::context(0, Form::Constructed)).unwrap();
        let mut version_body = Reader::children(version).unwrap();
        assert_eq!(
            integer(version_body.expect(Tag::INTEGER).unwrap())
                .unwrap()
                .to_u64()
                .unwrap(),
            2
        );
        let serial = integer(tbs.expect(Tag::INTEGER).unwrap()).unwrap();
        assert_eq!(
            serial.bytes(),
            &[0x00, 0xf1, 0xe2, 0xd3, 0xc4, 0xb5, 0xa6, 0x97, 0x88]
        );
        assert_eq!(
            openssl(
                &scratch.path,
                &[
                    "x509", "-inform", "DER", "-in", "cert.der", "-noout", "-serial"
                ]
            )
            .trim(),
            "serial=F1E2D3C4B5A69788"
        );
        assert_eq!(tbs.expect(Tag::SEQUENCE).unwrap().tag(), Tag::SEQUENCE);
        assert_eq!(tbs.expect(Tag::SEQUENCE).unwrap().tag(), Tag::SEQUENCE);
        let mut validity = Reader::children(tbs.expect(Tag::SEQUENCE).unwrap()).unwrap();
        let not_before = validity.expect(Tag::UTC_TIME).unwrap();
        let not_after = validity.expect(Tag::GENERALIZED_TIME).unwrap();
        assert_eq!(seconds(not_before), epoch("2025-01-01 00:00:00"));
        assert_eq!(seconds(not_after), epoch("2099-12-31 23:59:59"));
        validity.finish().unwrap();
    }
}
