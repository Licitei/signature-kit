use signature_kit_der::{self as der, Class, Form, Mode, Oid, Reader, Reason, Tag, Tlv};

use crate::certificate::{Validity, certificate_time};
use crate::error::Error;
use crate::name::{Fields, label};
use crate::oids;
use crate::text::{directory_text, utf8_text};

const ICP_BRASIL_LABELS: [&str; 8] = [
    "CPF",
    "ICP-Brasil-Name",
    "CNPJ",
    "ICP-Brasil-Responsible",
    "ICP-Brasil-Voter",
    "ICP-Brasil-INSS",
    "ICP-Brasil-CEI",
    "ICP-Brasil-OAB",
];
const INVALID_CERTIFICATE: &str = "Invalid X.509 certificate: expected SEQUENCE.";
const INVALID_ISSUER: &str = "Missing or invalid issuer.";
const INVALID_VALIDITY: &str = "Invalid Validity structure.";

#[derive(Clone, Debug, Eq, Hash, PartialEq)]
#[non_exhaustive]
pub struct BrazilianIdentity {
    pub cnpj: Option<String>,
    pub cpf: Option<String>,
    pub holder_kind: HolderKind,
}

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
#[non_exhaustive]
pub enum HolderKind {
    ECnpj,
    ECpf,
    Other,
}

#[derive(Clone, Debug, Eq, Hash, PartialEq)]
#[non_exhaustive]
pub struct Info<'data> {
    pub issuer: NameSummary,
    pub public_key_der: &'data [u8],
    pub serial_number: String,
    pub subject: NameSummary,
    pub subject_alt_name: Option<String>,
    pub validity: Validity,
}

#[derive(Clone, Debug, Eq, Hash, PartialEq)]
#[non_exhaustive]
pub struct NameSummary {
    pub common_name: Option<String>,
    pub country: Option<String>,
    pub locality: Option<String>,
    pub organization: Option<String>,
    pub organizational_unit: Option<String>,
    pub raw: String,
    pub state: Option<String>,
}

impl BrazilianIdentity {
    /// # Errors
    ///
    /// Returns `X509_PARSE_FAILED` with the ASN.1 code when the certificate, an extension OID or the
    /// subjectAltName value cannot be decoded.
    #[inline]
    pub fn parse(bytes: &[u8]) -> Result<Self, Error> {
        let certificate = der::parse(bytes, Mode::Der)?;
        let tbs = if Tag::SEQUENCE.matches(certificate) {
            children(certificate)?.first().copied()
        } else {
            None
        };
        let wrapper = match tbs {
            Some(node) if Tag::SEQUENCE.matches(node) => children(node)?
                .into_iter()
                .find(|child| child.class() == Class::Context && child.number() == 3),
            Some(_) | None => None,
        };
        let extensions = match wrapper {
            Some(node) if node.form() == Form::Constructed => children(node)?.first().copied(),
            Some(_) | None => None,
        };
        let mut identity = Self {
            cnpj: None,
            cpf: None,
            holder_kind: HolderKind::Other,
        };
        let mut person = false;
        let mut company = false;
        let entries = match extensions {
            Some(node) if Tag::SEQUENCE.matches(node) => children(node)?,
            Some(_) | None => Vec::new(),
        };
        for extension in entries {
            if !Tag::SEQUENCE.matches(extension) {
                continue;
            }
            let parts = children(extension)?;
            let (Some(oid), Some(value)) = (parts.first(), parts.last()) else {
                continue;
            };
            if !is_universal_primitive(*oid, 6) || universal_oid(*oid)? != oids::SUBJECT_ALT_NAME {
                continue;
            }
            if !is_universal_primitive(*value, 4) {
                continue;
            }
            let names = der::parse(value.content(), Mode::Der)?;
            if !Tag::SEQUENCE.matches(names) {
                continue;
            }
            for name in children(names)? {
                if name.form() != Form::Constructed
                    || name.class() != Class::Context
                    || name.number() != 0
                {
                    continue;
                }
                let members = children(name)?;
                let (Some(type_id), Some(other)) = (members.first(), members.get(1)) else {
                    continue;
                };
                if !is_universal_primitive(*type_id, 6)
                    || other.form() != Form::Constructed
                    || other.class() != Class::Context
                    || other.number() != 0
                {
                    continue;
                }
                let id = universal_oid(*type_id)?;
                let Some(inner) = children(*other)?.first().copied() else {
                    continue;
                };
                if inner.form() != Form::Primitive || inner.class() != Class::Universal {
                    continue;
                }
                let text = utf8_text(inner.content());
                if id == oids::ICP_BRASIL_CNPJ {
                    company = true;
                    identity.cnpj = cnpj(&text);
                }
                if id == oids::ICP_BRASIL_CPF {
                    person = true;
                    identity.cpf = cpf(&text);
                }
            }
        }
        identity.holder_kind = if company {
            HolderKind::ECnpj
        } else if person {
            HolderKind::ECpf
        } else {
            HolderKind::Other
        };
        Ok(identity)
    }
}

impl HolderKind {
    #[inline]
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::ECnpj => "e-cnpj",
            Self::ECpf => "e-cpf",
            Self::Other => "other",
        }
    }
}

impl<'data> Info<'data> {
    /// # Errors
    ///
    /// Returns `X509_PARSE_FAILED` for the same inputs the TypeScript `parseX509` rejected, carrying the ASN.1
    /// code when the DER layer failed.
    #[inline]
    pub fn parse(bytes: &'data [u8]) -> Result<Self, Error> {
        let certificate = der::parse(bytes, Mode::Der)?;
        if !Tag::SEQUENCE.matches(certificate) || children(certificate)?.len() < 3 {
            return Err(Error::x509(INVALID_CERTIFICATE));
        }
        let tbs = children(certificate)?
            .first()
            .copied()
            .filter(|node| Tag::SEQUENCE.matches(*node))
            .ok_or(Error::x509("Invalid TBSCertificate."))?;
        let fields = children(tbs)?;
        let mut rest = fields.as_slice();
        if let [version, tail @ ..] = rest
            && version.class() == Class::Context
            && version.number() == 0
        {
            check_version(*version)?;
            rest = tail;
        }
        let serial = rest
            .first()
            .copied()
            .filter(|node| is_universal_primitive(*node, 2))
            .ok_or(Error::x509("Missing or invalid serial number."))?;
        let tail = rest.get(2..).unwrap_or_default();
        let serial_number = hex(serial.content());
        let [
            issuer_node,
            validity_node,
            subject_node,
            spki_node,
            extensions @ ..,
        ] = tail
        else {
            return Err(Error::x509(missing(tail.len())));
        };
        if !Tag::SEQUENCE.matches(*issuer_node) || children(*issuer_node)?.is_empty() {
            return Err(Error::x509(INVALID_ISSUER));
        }
        let issuer = name_fields(*issuer_node)?;
        if issuer.display().is_empty() {
            return Err(Error::x509(INVALID_ISSUER));
        }
        let validity = validity(*validity_node)?;
        let subject = name_fields(*subject_node)?;
        if !Tag::SEQUENCE.matches(*spki_node) {
            return Err(Error::x509("Missing SubjectPublicKeyInfo."));
        }
        let mut subject_alt_name = None;
        for node in extensions {
            if node.class() == Class::Context && node.number() == 3 {
                subject_alt_name = subject_alt_name_text(*node)?;
            }
        }
        if serial_number.is_empty() {
            return Err(Error::x509("Invalid parsed X.509 certificate."));
        }
        Ok(Self {
            issuer: summary(&issuer),
            public_key_der: spki_node.raw(),
            serial_number,
            subject: summary(&subject),
            subject_alt_name,
            validity,
        })
    }
}

fn check_version(version: Tlv<'_>) -> Result<(), Error> {
    let only = if version.form() == Form::Constructed {
        match children(version)?.as_slice() {
            [single] => Some(*single),
            _ => None,
        }
    } else {
        None
    };
    match only {
        Some(number)
            if is_universal_primitive(number, 2) && matches!(number.content(), [0..=2]) =>
        {
            Ok(())
        }
        Some(_) | None => Err(Error::x509("Invalid TBSCertificate version.")),
    }
}

fn children(tlv: Tlv<'_>) -> Result<Vec<Tlv<'_>>, Error> {
    let mut items = Vec::new();
    if tlv.form() != Form::Constructed {
        return Ok(items);
    }
    let mut reader = Reader::children(tlv)?;
    while let Some(item) = reader.next()? {
        items.push(item);
    }
    Ok(items)
}

fn cnpj(text: &str) -> Option<String> {
    (text.len() == 14 && text.bytes().all(|byte| byte.is_ascii_digit())).then(|| text.to_owned())
}

fn cpf(text: &str) -> Option<String> {
    if text.is_empty() || !text.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    match text.len() {
        11 => Some(text.to_owned()),
        19.. => text.get(8..19).map(str::to_owned),
        _ => None,
    }
}

fn format_ip(bytes: &[u8]) -> Option<String> {
    if let [a, b, c, d] = bytes {
        return Some(
            [a, b, c, d]
                .map(|octet| radix_text(u16::from(*octet), 10))
                .join("."),
        );
    }
    let (groups, rest) = bytes.as_chunks::<2>();
    if groups.len() != 8 || !rest.is_empty() {
        return None;
    }
    let values: Vec<u16> = groups
        .iter()
        .map(|group| u16::from_be_bytes(*group))
        .collect();
    let mut best_start = 0_usize;
    let mut best_len = 0_usize;
    let mut run_start = None;
    for (index, value) in values.iter().enumerate() {
        if *value == 0 {
            let start = *run_start.get_or_insert(index);
            let len = index.saturating_sub(start).saturating_add(1);
            if len > best_len {
                best_start = start;
                best_len = len;
            }
        } else {
            run_start = None;
        }
    }
    let formatted: Vec<String> = values.iter().map(|value| radix_text(*value, 16)).collect();
    if best_len < 2 {
        return Some(formatted.join(":"));
    }
    let before = formatted.get(..best_start).unwrap_or_default().join(":");
    let after = formatted
        .get(best_start.saturating_add(best_len)..)
        .unwrap_or_default()
        .join(":");
    Some([before.as_str(), "::", after.as_str()].concat())
}

fn radix_text(value: u16, radix: u16) -> String {
    let mut text = String::new();
    let high = value.checked_div(radix).unwrap_or_default();
    if high != 0 {
        text = radix_text(high, radix);
    }
    let digit = value.checked_rem(radix).unwrap_or_default();
    text.extend(char::from_digit(u32::from(digit), u32::from(radix)));
    text
}

fn general_name_text(node: Tlv<'_>) -> Result<Option<String>, Error> {
    let primitive = node.form() == Form::Primitive;
    if node.class() != Class::Context {
        return Ok(primitive.then(|| utf8_text(node.content())));
    }
    if node.number() == 0 {
        return other_name_text(node);
    }
    if primitive {
        return match node.number() {
            7 => Ok(format_ip(node.content())),
            8 => Ok(Some(Oid::new(node.content())?.to_string())),
            number => {
                let value = utf8_text(node.content());
                if value.is_empty() {
                    return Ok(None);
                }
                Ok(Some(match number {
                    1 => ["email=", value.as_str()].concat(),
                    2 => ["DNS=", value.as_str()].concat(),
                    6 => ["URI=", value.as_str()].concat(),
                    _ => value,
                }))
            }
        };
    }
    if node.number() == 4 {
        let Some(name) = children(node)?.first().copied() else {
            return Ok(None);
        };
        let raw = name_fields(name)?.display();
        return Ok((!raw.is_empty()).then_some(raw));
    }
    Ok(None)
}

fn hex(bytes: &[u8]) -> String {
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    let mut text = String::with_capacity(bytes.len().saturating_mul(2));
    for byte in bytes {
        for nibble in [byte >> 4_u32, byte & 0x0f] {
            text.push(char::from(
                DIGITS.get(usize::from(nibble)).copied().unwrap_or(b'0'),
            ));
        }
    }
    text
}

fn icp_label(oid: Oid<'_>) -> Option<&'static str> {
    let (last, prefix) = oid.as_bytes().split_last()?;
    if prefix != oids::ICP_BRASIL_OTHER_NAME {
        return None;
    }
    let index = usize::from(*last).checked_sub(1)?;
    ICP_BRASIL_LABELS.get(index).copied()
}

const fn is_universal_primitive(tlv: Tlv<'_>, number: u32) -> bool {
    matches!(tlv.class(), Class::Universal)
        && matches!(tlv.form(), Form::Primitive)
        && tlv.number() == number
}

const fn missing(available: usize) -> &'static str {
    match available {
        0 => INVALID_ISSUER,
        1 => "Missing validity.",
        2 => "Missing subject.",
        _ => "Missing SubjectPublicKeyInfo.",
    }
}

fn name_fields(node: Tlv<'_>) -> Result<Fields, Error> {
    let mut fields = Fields::default();
    if node.form() != Form::Constructed {
        return Ok(fields);
    }
    for rdn in children(node)? {
        if rdn.form() != Form::Constructed {
            continue;
        }
        for pair in children(rdn)? {
            if pair.form() != Form::Constructed {
                continue;
            }
            let parts = children(pair)?;
            let (Some(oid), Some(value)) = (parts.first(), parts.get(1)) else {
                continue;
            };
            if oid.form() != Form::Primitive || oid.number() != 6 {
                continue;
            }
            fields.insert(label(universal_oid(*oid)?), directory_text(*value));
        }
    }
    Ok(fields)
}

fn normalize_other_name(oid: Oid<'_>, value: &str) -> String {
    let digits: String = value.chars().filter(char::is_ascii_digit).collect();
    if oid == oids::ICP_BRASIL_CPF && digits.len() >= 19 {
        return digits.get(8..19).unwrap_or_default().to_owned();
    }
    if oid == oids::ICP_BRASIL_CNPJ && digits.len() >= 14 {
        return digits.get(..14).unwrap_or_default().to_owned();
    }
    value.to_owned()
}

fn other_name_text(node: Tlv<'_>) -> Result<Option<String>, Error> {
    if node.form() != Form::Constructed {
        return Ok(None);
    }
    let parts = children(node)?;
    let (Some(oid_node), Some(wrapper)) = (parts.first(), parts.get(1)) else {
        return Ok(None);
    };
    if oid_node.form() != Form::Primitive {
        return Ok(None);
    }
    let oid = universal_oid(*oid_node)?;
    let inner = if wrapper.form() == Form::Constructed {
        children(*wrapper)?.first().copied()
    } else {
        Some(*wrapper)
    };
    let value = match inner {
        Some(primitive) if primitive.form() == Form::Primitive => utf8_text(primitive.content()),
        Some(_) | None => String::new(),
    };
    let normalized = normalize_other_name(oid, &value);
    let shown = if normalized.is_empty() {
        value
    } else {
        normalized
    };
    let label_text = icp_label(oid).map_or_else(|| oid.to_string(), str::to_owned);
    Ok(Some([label_text.as_str(), "=", shown.as_str()].concat()))
}

fn subject_alt_name_text(wrapper: Tlv<'_>) -> Result<Option<String>, Error> {
    if wrapper.form() != Form::Constructed {
        return Ok(None);
    }
    let Some(list) = children(wrapper)?.first().copied() else {
        return Ok(None);
    };
    if list.form() != Form::Constructed {
        return Ok(None);
    }
    for extension in children(list)? {
        if extension.form() != Form::Constructed {
            continue;
        }
        let parts = children(extension)?;
        let (Some(oid), Some(value)) = (parts.first(), parts.last()) else {
            continue;
        };
        if parts.len() < 2 || oid.form() != Form::Primitive {
            continue;
        }
        if universal_oid(*oid)? != oids::SUBJECT_ALT_NAME || value.form() != Form::Primitive {
            continue;
        }
        let names = der::parse(value.content(), Mode::Der)?;
        if names.form() != Form::Constructed {
            return Ok(None);
        }
        let mut rendered = Vec::new();
        for name in children(names)? {
            if let Some(text) = general_name_text(name)? {
                rendered.push(text);
            }
        }
        return Ok(Some(rendered.join(", ")));
    }
    Ok(None)
}

fn summary(fields: &Fields) -> NameSummary {
    let get = |key: &str| fields.value(key).map(str::to_owned);
    NameSummary {
        common_name: get("CN"),
        country: get("C"),
        locality: get("L"),
        organization: get("O"),
        organizational_unit: get("OU"),
        raw: fields.display(),
        state: get("ST"),
    }
}

fn universal_oid(tlv: Tlv<'_>) -> Result<Oid<'_>, Error> {
    if !is_universal_primitive(tlv, 6) {
        return Err(der::Error::from(Reason::UnexpectedTag).into());
    }
    Ok(der::oid(tlv)?)
}

fn validity(node: Tlv<'_>) -> Result<Validity, Error> {
    if !Tag::SEQUENCE.matches(node) {
        return Err(Error::x509(INVALID_VALIDITY));
    }
    let parts = children(node)?;
    let [before, after] = parts.as_slice() else {
        return Err(Error::x509(INVALID_VALIDITY));
    };
    let not_before = certificate_time(*before)?;
    let not_after = certificate_time(*after)?;
    if not_before > not_after {
        return Err(Error::x509("Invalid Validity interval."));
    }
    Ok(Validity {
        not_after,
        not_before,
    })
}
