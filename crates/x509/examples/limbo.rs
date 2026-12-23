#![forbid(unsafe_code)]
#![expect(
    unused_crate_dependencies,
    reason = "the conformance runner exercises only the public x509 API"
)]
#![expect(
    clippy::print_stdout,
    reason = "CLI conformance runner reports results to stdout"
)]

extern crate alloc;

use alloc::collections::BTreeMap;
use core::str;
use signature_kit_x509::oids;
use signature_kit_x509::path::{LeafUsage, Link, Path, PathError, paths};
use signature_kit_x509::{
    Certificate, CertificateList, KeyUsageBit, PublicKey, SignatureAlgorithm,
};
use std::env;
use std::fs;
use std::io;

const DEFAULT_TIME_MILLIS: i64 = 1_709_251_200_000;

#[derive(Debug)]
enum Json {
    Array(Vec<Self>),
    Object(Vec<(String, Self)>),
    Other,
    String(String),
}

struct JsonParser<'input> {
    bytes: &'input [u8],
    pos: usize,
}

struct PrintOpts {
    list_bettertls: bool,
    list_rejects: bool,
}

#[derive(Default)]
struct Stats {
    conservative_reject: usize,
    expected_fail: usize,
    expected_pass: usize,
    fail_as_expected: usize,
    false_accept: usize,
    pass_as_expected: usize,
    total: usize,
}

impl Json {
    fn as_array(&self) -> Option<&[Self]> {
        match self {
            Self::Array(items) => Some(items),
            Self::Object(_) | Self::Other | Self::String(_) => None,
        }
    }

    fn as_str(&self) -> Option<&str> {
        match self {
            Self::String(value) => Some(value),
            Self::Array(_) | Self::Object(_) | Self::Other => None,
        }
    }

    fn get(&self, key: &str) -> Option<&Self> {
        match self {
            Self::Object(entries) => entries
                .iter()
                .find_map(|(entry_key, entry_val)| (entry_key == key).then_some(entry_val)),
            Self::Array(_) | Self::Other | Self::String(_) => None,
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
                _ => return Err(io::Error::other("expected ',' or ']' in JSON array")),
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
                _ => return Err(io::Error::other("invalid hex escape in JSON")),
            };
            value = (value << 4_u32) | digit;
        }
        Ok(value)
    }

    fn parse_number(&mut self) -> Json {
        while matches!(
            self.peek(),
            Some(b'-' | b'+' | b'.' | b'e' | b'E' | b'0'..=b'9')
        ) {
            self.pos = self.pos.saturating_add(1);
        }
        Json::Other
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
                _ => return Err(io::Error::other("expected ',' or '}' in JSON object")),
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
                        } else if (0xD800..=0xDBFF).contains(&code) {
                            self.expect(b'\\')?;
                            self.expect(b'u')?;
                            let low = self.parse_hex4()?;
                            let high_bits = u32::from(code.saturating_sub(0xD800)) << 10_u32;
                            let low_bits = u32::from(low.saturating_sub(0xDC00));
                            let combined = 0x10000_u32
                                .saturating_add(high_bits)
                                .saturating_add(low_bits);
                            if let Some(ch) = char::from_u32(combined) {
                                out.push(ch);
                            }
                        }
                    }
                    _ => return Err(io::Error::other("invalid JSON string escape")),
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
                    .ok_or_else(|| io::Error::other("truncated UTF-8 in JSON string"))?;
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
            Some(b'-' | b'0'..=b'9') => Ok(self.parse_number()),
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

fn check_crls(
    leaf: &Certificate<'_>,
    intermediates: &[Certificate<'_>],
    roots: &[Certificate<'_>],
    path: &Path<'_>,
    crl_ders: &[Vec<u8>],
    at_millis: i64,
) -> Result<(), &'static str> {
    if crl_ders.is_empty() {
        return Ok(());
    }
    let at_secs = at_millis.div_euclid(1_000);
    let issuer = path.chain.get(1).and_then(|link| match *link {
        Link::Leaf => Some(leaf),
        Link::Candidate(idx) => intermediates.get(idx),
        Link::Root(idx) => roots.get(idx),
        _ => None,
    });
    for der in crl_ders {
        let crl = CertificateList::parse(der).map_err(|_err| "crlParseFailed")?;
        if crl.is_delta()
            || crl.has_critical_entry_extension()
            || crl.has_certificate_issuer_entries()
            || crl
                .extensions
                .iter()
                .any(|ext| ext.critical && ext.oid != oids::ISSUING_DISTRIBUTION_POINT)
        {
            return Err("crlUnsupportedScope");
        }
        if crl.issuer.raw == leaf.issuer.raw {
            if let Some(iss) = issuer
                && iss
                    .extensions
                    .key_usage
                    .is_some_and(|usage| !usage.contains(KeyUsageBit::CrlSign))
            {
                return Err("crlIssuerMissingCrlSign");
            }
            if at_secs < crl.this_update {
                return Err("crlNotYetValid");
            }
            if crl.next_update.is_some_and(|next| at_secs > next) {
                return Err("crlExpired");
            }
            if crl.find(leaf.serial).is_some() {
                return Err("certificateRevoked");
            }
        }
    }
    Ok(())
}

const fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let adjusted_year = if month <= 2 {
        year.saturating_sub(1)
    } else {
        year
    };
    let era = if adjusted_year >= 0 {
        adjusted_year
    } else {
        adjusted_year.saturating_sub(399)
    }
    .saturating_div(400);
    let yoe = adjusted_year.saturating_sub(era.saturating_mul(400));
    let adjusted_month = if month > 2 {
        month.saturating_sub(3)
    } else {
        month.saturating_add(9)
    };
    let doy = adjusted_month
        .saturating_mul(153)
        .saturating_add(2)
        .saturating_div(5)
        .saturating_add(day)
        .saturating_sub(1);
    let doe = yoe
        .saturating_mul(365)
        .saturating_add(yoe.saturating_div(4))
        .saturating_sub(yoe.saturating_div(100))
        .saturating_add(doy);
    era.saturating_mul(146_097)
        .saturating_add(doe)
        .saturating_sub(719_468)
}

fn decode_base64(input: &[u8]) -> Option<Vec<u8>> {
    let mut out = Vec::with_capacity(input.len().saturating_div(4).saturating_mul(3));
    let mut buf = 0_u32;
    let mut bits = 0_u8;
    for &byte in input {
        if byte.is_ascii_whitespace() {
            continue;
        }
        if byte == b'=' {
            break;
        }
        let val = match byte {
            b'A'..=b'Z' => byte.saturating_sub(b'A'),
            b'a'..=b'z' => byte.saturating_sub(b'a').saturating_add(26),
            b'0'..=b'9' => byte.saturating_sub(b'0').saturating_add(52),
            b'+' => 62,
            b'/' => 63,
            _ => return None,
        };
        buf = (buf << 6_u32) | u32::from(val);
        bits = bits.saturating_add(6);
        if bits >= 8 {
            bits = bits.saturating_sub(8);
            let shifted = (buf >> u32::from(bits)) & 0xFF;
            out.push(u8::try_from(shifted).ok()?);
        }
    }
    Some(out)
}

fn decode_pem(pem: &str) -> Option<Vec<u8>> {
    let mut b64 = Vec::new();
    let mut inside = false;
    for line in pem.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with("-----BEGIN ") {
            inside = true;
            continue;
        }
        if trimmed.starts_with("-----END ") {
            break;
        }
        if inside {
            b64.extend_from_slice(trimmed.as_bytes());
        }
    }
    decode_base64(&b64)
}

fn eval_case(tc: &Json) -> Result<usize, String> {
    let at_millis = tc
        .get("validation_time")
        .and_then(Json::as_str)
        .and_then(parse_rfc3339_millis)
        .unwrap_or(DEFAULT_TIME_MILLIS);

    let leaf_pem = tc
        .get("peer_certificate")
        .and_then(Json::as_str)
        .ok_or_else(|| "missingPeerCert".to_owned())?;
    let leaf_der = decode_pem(leaf_pem).ok_or_else(|| "invalidLeafPem".to_owned())?;
    let leaf = Certificate::parse(&leaf_der).map_err(|_err| "leafParseFailed".to_owned())?;

    let mut root_ders = Vec::new();
    if let Some(arr) = tc.get("trusted_certs").and_then(Json::as_array) {
        for item in arr {
            if let Some(pem) = item.as_str()
                && let Some(der) = decode_pem(pem)
            {
                root_ders.push(der);
            }
        }
    }
    let mut roots = Vec::new();
    for der in &root_ders {
        if let Ok(cert) = Certificate::parse(der) {
            roots.push(cert);
        }
    }

    let mut inter_ders = Vec::new();
    if let Some(arr) = tc.get("untrusted_intermediates").and_then(Json::as_array) {
        for item in arr {
            if let Some(pem) = item.as_str()
                && let Some(der) = decode_pem(pem)
            {
                inter_ders.push(der);
            }
        }
    }
    let mut intermediates = Vec::new();
    for der in &inter_ders {
        if let Ok(cert) = Certificate::parse(der) {
            intermediates.push(cert);
        }
    }

    let path = paths(&leaf, &intermediates, &roots, at_millis, LeafUsage::Any)
        .map_err(|err: PathError| format!("path:{}", err.code()))?
        .found
        .into_iter()
        .next()
        .ok_or("path:issuerNotFound")?;

    for check in &path.checks {
        if matches!(check.algorithm, SignatureAlgorithm::Unsupported) {
            return Err("unsupportedSignatureAlgorithm".to_owned());
        }
    }
    for link in &path.chain {
        let cert = match *link {
            Link::Leaf => Some(&leaf),
            Link::Candidate(idx) => intermediates.get(idx),
            Link::Root(idx) => roots.get(idx),
            _ => None,
        };
        if cert.is_some_and(|item| matches!(item.spki.key, PublicKey::Unsupported)) {
            return Err("unsupportedPublicKey".to_owned());
        }
    }

    let mut crl_ders = Vec::new();
    if let Some(arr) = tc.get("crls").and_then(Json::as_array) {
        for item in arr {
            if let Some(pem) = item.as_str()
                && let Some(der) = decode_pem(pem)
            {
                crl_ders.push(der);
            }
        }
    }
    check_crls(&leaf, &intermediates, &roots, &path, &crl_ders, at_millis)
        .map_err(str::to_owned)?;

    Ok(path.checks.len())
}

fn parse_rfc3339_millis(text: &str) -> Option<i64> {
    let bytes = text.as_bytes();
    if bytes.len() < 19 {
        return None;
    }
    let year: i64 = text.get(0..4)?.parse().ok()?;
    let month: i64 = text.get(5..7)?.parse().ok()?;
    let day: i64 = text.get(8..10)?.parse().ok()?;
    let hour: i64 = text.get(11..13)?.parse().ok()?;
    let minute: i64 = text.get(14..16)?.parse().ok()?;
    let second: i64 = text.get(17..19)?.parse().ok()?;
    let mut frac_millis = 0_i64;
    let rest = text.get(19..)?;
    if let Some(after_dot) = rest.strip_prefix('.') {
        let mut padded: String = after_dot.chars().take_while(char::is_ascii_digit).collect();
        while padded.len() < 3 {
            padded.push('0');
        }
        frac_millis = padded.get(0..3)?.parse().ok()?;
    }
    let days = days_from_civil(year, month, day);
    let secs = days
        .saturating_mul(86_400)
        .saturating_add(hour.saturating_mul(3_600))
        .saturating_add(minute.saturating_mul(60))
        .saturating_add(second);
    Some(secs.saturating_mul(1_000).saturating_add(frac_millis))
}

fn print_summary(
    by_ns: &BTreeMap<String, Stats>,
    false_accepts: &[(String, String)],
    conservative_rejects: &[(String, String)],
    opts: &PrintOpts,
) {
    println!("=== C2SP/x509-limbo summary ===");
    let mut totals = Stats::default();
    for (ns, st) in by_ns {
        println!(
            "{ns:14} total={:4} exp_ok={:4} exp_fail={:4} | ok={:4} rej={:4} | FALSE_ACCEPT={:4} cons_rej={:4}",
            st.total,
            st.expected_pass,
            st.expected_fail,
            st.pass_as_expected,
            st.fail_as_expected,
            st.false_accept,
            st.conservative_reject
        );
        totals.total = totals.total.saturating_add(st.total);
        totals.expected_pass = totals.expected_pass.saturating_add(st.expected_pass);
        totals.expected_fail = totals.expected_fail.saturating_add(st.expected_fail);
        totals.pass_as_expected = totals.pass_as_expected.saturating_add(st.pass_as_expected);
        totals.fail_as_expected = totals.fail_as_expected.saturating_add(st.fail_as_expected);
        totals.false_accept = totals.false_accept.saturating_add(st.false_accept);
        totals.conservative_reject = totals
            .conservative_reject
            .saturating_add(st.conservative_reject);
    }
    println!(
        "{:14} total={:4} exp_ok={:4} exp_fail={:4} | ok={:4} rej={:4} | FALSE_ACCEPT={:4} cons_rej={:4}",
        "TOTAL",
        totals.total,
        totals.expected_pass,
        totals.expected_fail,
        totals.pass_as_expected,
        totals.fail_as_expected,
        totals.false_accept,
        totals.conservative_reject
    );

    println!("\n=== Non-bettertls FALSE_ACCEPTS ===");
    let mut bettertls_fa = 0_usize;
    for (id, info) in false_accepts {
        if id.starts_with("bettertls::") {
            bettertls_fa = bettertls_fa.saturating_add(1);
            if opts.list_bettertls {
                println!("  FA  {id}  ({info})");
            }
        } else {
            println!("  FA  {id}  ({info})");
        }
    }
    if bettertls_fa > 0 {
        println!("  (+ {bettertls_fa} bettertls false-accepts)");
    }

    if opts.list_rejects {
        println!("\n=== Non-bettertls CONSERVATIVE_REJECTS ===");
        for (id, reason) in conservative_rejects {
            if !id.starts_with("bettertls::") {
                println!("  CR  {id}  ({reason})");
            }
        }
    }
}

fn main() -> io::Result<()> {
    let args: Vec<String> = env::args().skip(1).collect();
    let mut path_arg: Option<String> = None;
    let mut filter_ns: Option<String> = None;
    let mut list_rejects = false;
    let mut list_bettertls = false;
    let mut index = 0_usize;
    while let Some(arg) = args.get(index) {
        if arg == "--ns" {
            index = index.saturating_add(1);
            filter_ns = args.get(index).cloned();
        } else if arg == "--list-rejects" {
            list_rejects = true;
        } else if arg == "--list-bettertls" {
            list_bettertls = true;
        } else if !arg.starts_with("--") {
            path_arg = Some(arg.clone());
        }
        index = index.saturating_add(1);
    }

    let limbo_path = path_arg.unwrap_or_else(|| {
        "/home/yorizel/.cache/signature-kit-bench/x509-limbo/limbo.json".to_owned()
    });
    let raw = fs::read(&limbo_path)?;
    let mut parser = JsonParser::new(&raw);
    let root = parser.parse_value()?;
    let cases = root
        .get("testcases")
        .and_then(Json::as_array)
        .ok_or_else(|| io::Error::other("missing testcases array"))?;

    let mut by_ns: BTreeMap<String, Stats> = BTreeMap::new();
    let mut false_accepts: Vec<(String, String)> = Vec::new();
    let mut conservative_rejects: Vec<(String, String)> = Vec::new();

    for tc in cases {
        let Some(id) = tc.get("id").and_then(Json::as_str) else {
            continue;
        };
        let ns = id.split("::").next().unwrap_or("unknown");
        if filter_ns.as_deref().is_some_and(|wanted| ns != wanted) {
            continue;
        }
        let expected_pass = tc.get("expected_result").and_then(Json::as_str) == Some("SUCCESS");
        let entry = by_ns.entry(ns.to_owned()).or_default();
        entry.total = entry.total.saturating_add(1);
        if expected_pass {
            entry.expected_pass = entry.expected_pass.saturating_add(1);
        } else {
            entry.expected_fail = entry.expected_fail.saturating_add(1);
        }

        let outcome = eval_case(tc);
        match (expected_pass, outcome) {
            (true, Ok(_)) => {
                entry.pass_as_expected = entry.pass_as_expected.saturating_add(1);
            }
            (false, Err(_)) => {
                entry.fail_as_expected = entry.fail_as_expected.saturating_add(1);
            }
            (false, Ok(checks)) => {
                entry.false_accept = entry.false_accept.saturating_add(1);
                let features = tc
                    .get("features")
                    .and_then(Json::as_array)
                    .map(|arr| {
                        arr.iter()
                            .filter_map(Json::as_str)
                            .collect::<Vec<_>>()
                            .join(",")
                    })
                    .unwrap_or_default();
                false_accepts.push((
                    id.to_owned(),
                    format!("checks={checks} features=[{features}]"),
                ));
            }
            (true, Err(reason)) => {
                entry.conservative_reject = entry.conservative_reject.saturating_add(1);
                conservative_rejects.push((id.to_owned(), reason));
            }
        }
    }

    print_summary(
        &by_ns,
        &false_accepts,
        &conservative_rejects,
        &PrintOpts {
            list_bettertls,
            list_rejects,
        },
    );
    Ok(())
}
