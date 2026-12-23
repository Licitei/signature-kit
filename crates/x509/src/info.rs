use signature_kit_crypto::encode_hex;
use signature_kit_der::{self as der, Class, Form, Mode, Oid, Reader, Reason, Tag, Tlv};

use crate::certificate::{Validity, certificate_time};
use crate::error::Error;
use crate::name::{Fields, joined, label};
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
    pub identity: BrazilianIdentity,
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
    fn from_alternative_names(names: &[Tlv<'_>]) -> Result<Self, Error> {
        let mut company = Vec::new();
        let mut person = Vec::new();
        for name in names {
            let Some((id, text)) = other_name_value(*name)? else {
                continue;
            };
            if id == oids::ICP_BRASIL_CNPJ {
                hold(&mut company, cnpj(&text))?;
            }
            if id == oids::ICP_BRASIL_CPF {
                hold(&mut person, cpf(&text))?;
            }
        }
        let holder_kind = if !company.is_empty() {
            HolderKind::ECnpj
        } else if !person.is_empty() {
            HolderKind::ECpf
        } else {
            HolderKind::Other
        };
        Ok(Self {
            cnpj: company.pop().flatten(),
            cpf: person.pop().flatten(),
            holder_kind,
        })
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
        let serial_number = encode_hex(serial.content());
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
        let mut names = None;
        for node in extensions {
            if node.class() == Class::Context && node.number() == 3 {
                names = alternative_names(*node)?;
            }
        }
        let subject_alt_name = names.as_deref().map(alternative_names_text).transpose()?;
        let identity =
            BrazilianIdentity::from_alternative_names(names.as_deref().unwrap_or_default())?;
        if serial_number.is_empty() {
            return Err(Error::x509("Invalid parsed X.509 certificate."));
        }
        Ok(Self {
            identity,
            issuer: summary(&issuer),
            public_key_der: spki_node.raw(),
            serial_number,
            subject: summary(&subject),
            subject_alt_name,
            validity,
        })
    }
}

fn alternative_names(wrapper: Tlv<'_>) -> Result<Option<Vec<Tlv<'_>>>, Error> {
    if wrapper.form() != Form::Constructed {
        return Ok(None);
    }
    let Some(list) = children(wrapper)?.first().copied() else {
        return Ok(None);
    };
    if !Tag::SEQUENCE.matches(list) {
        return Ok(None);
    }
    for extension in children(list)? {
        let parts = children(extension)?;
        let [oid, .., value] = parts.as_slice() else {
            continue;
        };
        if oid.form() != Form::Primitive
            || universal_oid(*oid)? != oids::SUBJECT_ALT_NAME
            || !is_universal_primitive(*value, 4)
        {
            continue;
        }
        let names = der::parse(value.content(), Mode::Der)?;
        if !Tag::SEQUENCE.matches(names) {
            return Ok(None);
        }
        return children(names).map(Some);
    }
    Ok(None)
}

fn alternative_names_text(names: &[Tlv<'_>]) -> Result<String, Error> {
    let mut rendered = Vec::new();
    for name in names {
        if let Some(text) = general_name_text(*name)? {
            rendered.push(text);
        }
    }
    Ok(joined(&rendered, ", "))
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
        return Some(joined(
            &[a, b, c, d].map(|octet| radix_text(u16::from(*octet), 10)),
            ".",
        ));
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
        return Some(joined(&formatted, ":"));
    }
    let before = joined(formatted.get(..best_start).unwrap_or_default(), ":");
    let after = joined(
        formatted
            .get(best_start.saturating_add(best_len)..)
            .unwrap_or_default(),
        ":",
    );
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

fn hold(found: &mut Vec<Option<String>>, value: Option<String>) -> Result<(), Error> {
    if found.iter().any(|known| *known != value) {
        return Err(Error::x509(
            "Conflicting ICP-Brasil identifiers in subjectAltName.",
        ));
    }
    found.push(value);
    Ok(())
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

fn other_name_value(name: Tlv<'_>) -> Result<Option<(Oid<'_>, String)>, Error> {
    let explicit = Tag::context(0, Form::Constructed);
    if name.tag() != explicit {
        return Ok(None);
    }
    let members = children(name)?;
    let (Some(type_id), Some(other)) = (members.first(), members.get(1)) else {
        return Ok(None);
    };
    if !is_universal_primitive(*type_id, 6) || other.tag() != explicit {
        return Ok(None);
    }
    let id = universal_oid(*type_id)?;
    Ok(children(*other)?
        .first()
        .filter(|inner| inner.form() == Form::Primitive && inner.class() == Class::Universal)
        .map(|inner| (id, utf8_text(inner.content()))))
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
