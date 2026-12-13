#![forbid(unsafe_code)]
#![expect(
    clippy::print_stdout,
    reason = "CLI conformance runner reports results to stdout"
)]

use core::str;
use signature_kit_crypto::aes::aes_cbc_decrypt;
use signature_kit_der::{self as der, Mode};
use signature_kit_x509::{Curve, PublicKey, SubjectPublicKeyInfo, ecdsa_signature_to_raw};
use std::env;
use std::fs;
use std::io;
use std::path::Path;

#[derive(Debug)]
enum Json {
    Array(Vec<Self>),
    Number(String),
    Object(Vec<(String, Self)>),
    Other,
    String(String),
}

struct JsonParser<'input> {
    bytes: &'input [u8],
    pos: usize,
}

impl Json {
    fn as_array(&self) -> Option<&[Self]> {
        match self {
            Self::Array(items) => Some(items),
            Self::Number(_) | Self::Object(_) | Self::Other | Self::String(_) => None,
        }
    }

    fn as_str(&self) -> Option<&str> {
        match self {
            Self::String(value) => Some(value),
            Self::Array(_) | Self::Number(_) | Self::Object(_) | Self::Other => None,
        }
    }

    fn as_u32(&self) -> Option<u32> {
        match self {
            Self::Number(value) => value.parse().ok(),
            Self::Array(_) | Self::Object(_) | Self::Other | Self::String(_) => None,
        }
    }

    fn get(&self, key: &str) -> Option<&Self> {
        match self {
            Self::Object(entries) => entries
                .iter()
                .find_map(|(entry_key, entry_val)| (entry_key == key).then_some(entry_val)),
            Self::Array(_) | Self::Number(_) | Self::Other | Self::String(_) => None,
        }
    }
}

impl<'input> JsonParser<'input> {
    fn consume_literal(&mut self, lit: &[u8]) -> io::Result<()> {
        for &byte in lit {
            self.expect(byte)?;
        }
        Ok(())
    }

    fn expect(&mut self, expected: u8) -> io::Result<()> {
        let actual = self.next_byte()?;
        if actual != expected {
            return Err(io::Error::other(format!(
                "JSON syntax error at byte {}",
                self.pos
            )));
        }
        Ok(())
    }

    const fn new(bytes: &'input [u8]) -> Self {
        Self { bytes, pos: 0 }
    }

    fn next_byte(&mut self) -> io::Result<u8> {
        let byte = self
            .peek()
            .ok_or_else(|| io::Error::other("unexpected EOF in JSON"))?;
        self.pos = self.pos.saturating_add(1);
        Ok(byte)
    }

    fn parse_array(&mut self) -> io::Result<Json> {
        self.expect(b'[')?;
        let mut items = Vec::new();
        self.skip_ws();
        if self.peek() == Some(b']') {
            self.pos = self.pos.saturating_add(1);
            return Ok(Json::Array(items));
        }
        loop {
            items.push(self.parse_value()?);
            self.skip_ws();
            match self.next_byte()? {
                b',' => {}
                b']' => return Ok(Json::Array(items)),
                _ => return Err(io::Error::other("expected ',' or ']'")),
            }
        }
    }

    fn parse_hex4(&mut self) -> io::Result<u16> {
        let mut value = 0_u16;
        for _ in 0..4_u8 {
            let byte = self.next_byte()?;
            let digit = match byte {
                b'0'..=b'9' => u16::from(byte.saturating_sub(b'0')),
                b'a'..=b'f' => u16::from(byte.saturating_sub(b'a')).saturating_add(10),
                b'A'..=b'F' => u16::from(byte.saturating_sub(b'A')).saturating_add(10),
                _ => return Err(io::Error::other("invalid hex escape")),
            };
            value = (value << 4_u32) | digit;
        }
        Ok(value)
    }

    fn parse_number(&mut self) -> io::Result<Json> {
        let start = self.pos;
        while matches!(
            self.peek(),
            Some(b'-' | b'+' | b'.' | b'e' | b'E' | b'0'..=b'9')
        ) {
            self.pos = self.pos.saturating_add(1);
        }
        let slice = self
            .bytes
            .get(start..self.pos)
            .ok_or_else(|| io::Error::other("number slice out of bounds"))?;
        let text = str::from_utf8(slice).map_err(io::Error::other)?;
        Ok(Json::Number(text.to_owned()))
    }

    fn parse_object(&mut self) -> io::Result<Json> {
        self.expect(b'{')?;
        let mut entries = Vec::new();
        self.skip_ws();
        if self.peek() == Some(b'}') {
            self.pos = self.pos.saturating_add(1);
            return Ok(Json::Object(entries));
        }
        loop {
            self.skip_ws();
            let key = self.parse_string()?;
            self.skip_ws();
            self.expect(b':')?;
            let value = self.parse_value()?;
            entries.push((key, value));
            self.skip_ws();
            match self.next_byte()? {
                b',' => {}
                b'}' => return Ok(Json::Object(entries)),
                _ => return Err(io::Error::other("expected ',' or '}'")),
            }
        }
    }

    fn parse_string(&mut self) -> io::Result<String> {
        self.expect(b'"')?;
        let mut out = String::new();
        loop {
            let byte = self.next_byte()?;
            if byte == b'"' {
                return Ok(out);
            }
            if byte == b'\\' {
                let esc = self.next_byte()?;
                match esc {
                    b'"' => out.push('"'),
                    b'\\' => out.push('\\'),
                    b'/' => out.push('/'),
                    b'b' => out.push('\u{0008}'),
                    b'f' => out.push('\u{000C}'),
                    b'n' => out.push('\n'),
                    b'r' => out.push('\r'),
                    b't' => out.push('\t'),
                    b'u' => {
                        let code = self.parse_hex4()?;
                        if let Some(ch) = char::from_u32(u32::from(code)) {
                            out.push(ch);
                        }
                    }
                    _ => return Err(io::Error::other("invalid JSON escape")),
                }
            } else if byte < 0x80 {
                out.push(char::from(byte));
            } else {
                let start = self.pos.saturating_sub(1);
                let width = if byte & 0xE0 == 0xC0 {
                    2
                } else if byte & 0xF0 == 0xE0 {
                    3
                } else {
                    4
                };
                let end = start.saturating_add(width);
                let chunk = self
                    .bytes
                    .get(start..end)
                    .ok_or_else(|| io::Error::other("truncated UTF-8"))?;
                let text = str::from_utf8(chunk).map_err(io::Error::other)?;
                out.push_str(text);
                self.pos = end;
            }
        }
    }

    fn parse_value(&mut self) -> io::Result<Json> {
        self.skip_ws();
        match self.peek() {
            Some(b'{') => self.parse_object(),
            Some(b'[') => self.parse_array(),
            Some(b'"') => self.parse_string().map(Json::String),
            Some(b't') => {
                self.consume_literal(b"true")?;
                Ok(Json::Other)
            }
            Some(b'f') => {
                self.consume_literal(b"false")?;
                Ok(Json::Other)
            }
            Some(b'n') => {
                self.consume_literal(b"null")?;
                Ok(Json::Other)
            }
            Some(b'-' | b'0'..=b'9') => self.parse_number(),
            _ => Err(io::Error::other(format!(
                "unexpected JSON token at byte {}",
                self.pos
            ))),
        }
    }

    fn peek(&self) -> Option<u8> {
        self.bytes.get(self.pos).copied()
    }

    fn skip_ws(&mut self) {
        while matches!(self.peek(), Some(b' ' | b'\n' | b'\r' | b'\t')) {
            self.pos = self.pos.saturating_add(1);
        }
    }
}

fn decode_hex(hex: &str) -> Option<Vec<u8>> {
    let bytes = hex.as_bytes();
    if !bytes.len().is_multiple_of(2) {
        return None;
    }
    let mut out = Vec::with_capacity(bytes.len().saturating_div(2));
    for &[first, second] in bytes.as_chunks::<2>().0 {
        let hi = hex_nibble(first)?;
        let lo = hex_nibble(second)?;
        out.push((hi << 4_u32) | lo);
    }
    Some(out)
}

const fn hex_nibble(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte.saturating_sub(b'0')),
        b'a'..=b'f' => Some(byte.saturating_sub(b'a').saturating_add(10)),
        b'A'..=b'F' => Some(byte.saturating_sub(b'A').saturating_add(10)),
        _ => None,
    }
}

fn is_der_encoding_flag(flag: &str) -> bool {
    matches!(
        flag,
        "BerEncodedSignature"
            | "InvalidEncoding"
            | "InvalidTypesInSignature"
            | "MissingZero"
            | "IntegerOverflow"
    )
}

fn load_json(path: &Path) -> io::Result<Json> {
    let raw = fs::read(path)?;
    let mut parser = JsonParser::new(&raw);
    parser.parse_value()
}

fn run_aes_cbc(dir: &Path, filename: &str) -> io::Result<usize> {
    let root = load_json(&dir.join(filename))?;
    let groups = root
        .get("testGroups")
        .and_then(Json::as_array)
        .ok_or_else(|| io::Error::other("missing testGroups"))?;
    let mut total = 0_usize;
    let mut valid_ok = 0_usize;
    let mut invalid_rej = 0_usize;
    let mut bugs = 0_usize;

    for group in groups {
        let Some(tests) = group.get("tests").and_then(Json::as_array) else {
            continue;
        };
        for tc in tests {
            total = total.saturating_add(1);
            let tc_id = tc.get("tcId").and_then(Json::as_u32).unwrap_or(0);
            let result = tc.get("result").and_then(Json::as_str).unwrap_or("");
            let comment = tc.get("comment").and_then(Json::as_str).unwrap_or("");
            let (Some(key), Some(iv), Some(ct), Some(msg)) = (
                tc.get("key").and_then(Json::as_str).and_then(decode_hex),
                tc.get("iv").and_then(Json::as_str).and_then(decode_hex),
                tc.get("ct").and_then(Json::as_str).and_then(decode_hex),
                tc.get("msg").and_then(Json::as_str).and_then(decode_hex),
            ) else {
                continue;
            };
            let out = aes_cbc_decrypt(&key, &iv, &ct);
            match result {
                "valid" => match out {
                    Ok(plain) if plain.expose() == msg.as_slice() => {
                        valid_ok = valid_ok.saturating_add(1);
                    }
                    _ => {
                        bugs = bugs.saturating_add(1);
                        println!("  BUG aes-valid-failed tcId={tc_id} ({comment})");
                    }
                },
                "invalid" => {
                    if out.is_err() {
                        invalid_rej = invalid_rej.saturating_add(1);
                    } else {
                        bugs = bugs.saturating_add(1);
                        println!("  BUG aes-invalid-accepted tcId={tc_id} ({comment})");
                    }
                }
                _ => {}
            }
        }
    }
    println!(
        "{filename:38} total={total:4} valid_ok={valid_ok:3} invalid_rej={invalid_rej:3} BUGS={bugs}"
    );
    Ok(bugs)
}

fn run_ecdsa(dir: &Path, filename: &str, curve: Curve) -> io::Result<usize> {
    let root = load_json(&dir.join(filename))?;
    let groups = root
        .get("testGroups")
        .and_then(Json::as_array)
        .ok_or_else(|| io::Error::other("missing testGroups"))?;
    let mut total = 0_usize;
    let mut valid_ok = 0_usize;
    let mut valid_err = 0_usize;
    let mut der_invalid_rejected = 0_usize;
    let mut der_invalid_accepted = 0_usize;
    let mut spki_ok = 0_usize;
    let mut spki_err = 0_usize;

    for group in groups {
        if let Some(pk_hex) = group.get("publicKeyDer").and_then(Json::as_str)
            && let Some(pk_der) = decode_hex(pk_hex)
        {
            match der::parse(&pk_der, Mode::Der)
                .ok()
                .and_then(|tlv| SubjectPublicKeyInfo::parse(tlv).ok())
            {
                Some(spki) if spki.key == PublicKey::Ec { curve } => {
                    spki_ok = spki_ok.saturating_add(1);
                }
                _ => {
                    spki_err = spki_err.saturating_add(1);
                }
            }
        }
        let Some(tests) = group.get("tests").and_then(Json::as_array) else {
            continue;
        };
        for tc in tests {
            total = total.saturating_add(1);
            let tc_id = tc.get("tcId").and_then(Json::as_u32).unwrap_or(0);
            let result = tc.get("result").and_then(Json::as_str).unwrap_or("");
            let comment = tc.get("comment").and_then(Json::as_str).unwrap_or("");
            let flags: Vec<&str> = tc
                .get("flags")
                .and_then(Json::as_array)
                .map(|arr| arr.iter().filter_map(Json::as_str).collect())
                .unwrap_or_default();
            let sig_hex = tc.get("sig").and_then(Json::as_str).unwrap_or("");
            let Some(sig) = decode_hex(sig_hex) else {
                continue;
            };
            let parsed = ecdsa_signature_to_raw(&sig, curve);
            let has_der_flag = flags.iter().any(|flag| is_der_encoding_flag(flag));
            if result == "valid" {
                if parsed.is_ok() {
                    valid_ok = valid_ok.saturating_add(1);
                } else {
                    valid_err = valid_err.saturating_add(1);
                    println!("  BUG valid-rejected {filename} tcId={tc_id} ({comment})");
                }
            } else if result == "invalid" && has_der_flag {
                if parsed.is_err() {
                    der_invalid_rejected = der_invalid_rejected.saturating_add(1);
                } else {
                    der_invalid_accepted = der_invalid_accepted.saturating_add(1);
                    let joined = flags.join(",");
                    println!(
                        "  BUG der-false-accept {filename} tcId={tc_id} flags=[{joined}] ({comment})"
                    );
                }
            }
        }
    }
    println!(
        "{filename:38} total={total:4} spki={spki_ok}/{spki_err} valid_ok={valid_ok:3} valid_err={valid_err} der_rej={der_invalid_rejected:3} DER_FALSE_ACCEPT={der_invalid_accepted}"
    );
    Ok(valid_err
        .saturating_add(der_invalid_accepted)
        .saturating_add(spki_err))
}

fn run_rsa_spki(dir: &Path, filename: &str) -> io::Result<usize> {
    let root = load_json(&dir.join(filename))?;
    let groups = root
        .get("testGroups")
        .and_then(Json::as_array)
        .ok_or_else(|| io::Error::other("missing testGroups"))?;
    let mut group_count = 0_usize;
    let mut vector_count = 0_usize;
    let mut spki_ok = 0_usize;
    let mut spki_err = 0_usize;

    for group in groups {
        group_count = group_count.saturating_add(1);
        if let Some(tests) = group.get("tests").and_then(Json::as_array) {
            vector_count = vector_count.saturating_add(tests.len());
        }
        let expected_bits = group.get("keySize").and_then(Json::as_u32);
        if let Some(pk_hex) = group.get("publicKeyDer").and_then(Json::as_str)
            && let Some(pk_der) = decode_hex(pk_hex)
        {
            if let Some(spki) = der::parse(&pk_der, Mode::Der)
                .ok()
                .and_then(|tlv| SubjectPublicKeyInfo::parse(tlv).ok())
            {
                match (spki.key, expected_bits) {
                    (PublicKey::Rsa { modulus_bits }, Some(bits)) if modulus_bits == bits => {
                        spki_ok = spki_ok.saturating_add(1);
                    }
                    (PublicKey::Rsa { .. }, None) => {
                        spki_ok = spki_ok.saturating_add(1);
                    }
                    _ => {
                        spki_err = spki_err.saturating_add(1);
                        println!("  BUG rsa-spki-mismatch {filename}");
                    }
                }
            } else {
                spki_err = spki_err.saturating_add(1);
                println!("  BUG rsa-spki-parse-failed {filename}");
            }
        }
    }
    println!(
        "{filename:38} groups={group_count:2} vectors={vector_count:4} spki_ok={spki_ok:2} spki_err={spki_err}"
    );
    Ok(spki_err)
}

fn main() -> io::Result<()> {
    let dir_str = env::args()
        .nth(1)
        .unwrap_or_else(|| "/home/yorizel/.cache/signature-kit-bench/wycheproof".to_owned());
    let dir = Path::new(&dir_str);
    println!("=== C2SP/Wycheproof Rust DER / Crypto / X.509 Harness ===");
    let mut bugs = 0_usize;
    bugs = bugs.saturating_add(run_ecdsa(
        dir,
        "ecdsa_secp256r1_sha256_test.json",
        Curve::P256,
    )?);
    bugs = bugs.saturating_add(run_ecdsa(
        dir,
        "ecdsa_secp384r1_sha384_test.json",
        Curve::P384,
    )?);
    bugs = bugs.saturating_add(run_ecdsa(
        dir,
        "ecdsa_secp521r1_sha512_test.json",
        Curve::P521,
    )?);
    bugs = bugs.saturating_add(run_aes_cbc(dir, "aes_cbc_pkcs5_test.json")?);
    for file in [
        "rsa_signature_2048_sha256_test.json",
        "rsa_signature_2048_sha384_test.json",
        "rsa_signature_2048_sha512_test.json",
        "rsa_pss_2048_sha256_mgf1_32_test.json",
        "rsa_pss_2048_sha384_mgf1_48_test.json",
        "rsa_pss_misc_test.json",
    ] {
        bugs = bugs.saturating_add(run_rsa_spki(dir, file)?);
    }
    println!("TOTAL_RUST_BUGS={bugs}");
    Ok(())
}
