use signature_kit_crypto::encode_hex;
use signature_kit_der::{Class, Form, Oid, Tlv};

use crate::certificate::{Certificate, Validity};
use crate::error::Error;
use crate::extensions::GeneralName;
use crate::name::{Name, joined, pair};
use crate::oids;
use crate::text::utf8_text;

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
    fn from_alternative_names(names: &[GeneralName<'_>]) -> Result<Self, Error> {
        let mut company = Vec::new();
        let mut person = Vec::new();
        for name in names {
            let GeneralName::OtherName { type_id, value } = name else {
                continue;
            };
            if value.form() != Form::Primitive || value.class() != Class::Universal {
                continue;
            }
            let text = utf8_text(value.content());
            if *type_id == oids::ICP_BRASIL_CNPJ {
                hold(&mut company, cnpj(&text))?;
            }
            if *type_id == oids::ICP_BRASIL_CPF {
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
    /// Returns `X509_PARSE_FAILED` when the issuer has no readable attribute or the subject alternative
    /// name carries conflicting ICP-Brasil identifiers.
    #[inline]
    pub fn from_certificate(certificate: &Certificate<'data>) -> Result<Self, Error> {
        let issuer = summary(&certificate.issuer);
        if issuer.raw.is_empty() {
            return Err(Error::x509("Missing or invalid issuer."));
        }
        let names = certificate.extensions.subject_alt_name.as_deref();
        Ok(Self {
            identity: BrazilianIdentity::from_alternative_names(names.unwrap_or_default())?,
            issuer,
            public_key_der: certificate.spki.raw,
            serial_number: encode_hex(certificate.serial.bytes()),
            subject: summary(&certificate.subject),
            subject_alt_name: names.map(alternative_names_text),
            validity: certificate.validity,
        })
    }

    /// # Errors
    ///
    /// Returns `X509_PARSE_FAILED` for the inputs [`Certificate::parse`] and [`Info::from_certificate`]
    /// reject.
    #[inline]
    pub fn parse(bytes: &'data [u8]) -> Result<Self, Error> {
        Self::from_certificate(&Certificate::parse(bytes)?)
    }
}

fn alternative_names_text(names: &[GeneralName<'_>]) -> String {
    let rendered: Vec<String> = names.iter().filter_map(general_name_text).collect();
    joined(&rendered, ", ")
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
    Some(pair(&before, "::", &after))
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

fn general_name_text(name: &GeneralName<'_>) -> Option<String> {
    let (prefix, value) = match name {
        GeneralName::DirectoryName(directory) => ("", directory.display()),
        GeneralName::DnsName(value) => ("DNS=", utf8_text(value)),
        GeneralName::EdiPartyName(_) | GeneralName::X400Address(_) => return None,
        GeneralName::IpAddress(address) => return format_ip(address),
        GeneralName::OtherName { type_id, value } => {
            return Some(other_name_text(*type_id, *value));
        }
        GeneralName::RegisteredId(oid) => ("", oid.to_string()),
        GeneralName::Rfc822Name(value) => ("email=", utf8_text(value)),
        GeneralName::Uri(value) => ("URI=", utf8_text(value)),
    };
    (!value.is_empty()).then(|| pair(prefix, "", &value))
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

fn other_name_text(type_id: Oid<'_>, inner: Tlv<'_>) -> String {
    let value = if inner.form() == Form::Primitive {
        utf8_text(inner.content())
    } else {
        String::new()
    };
    let normalized = normalize_other_name(type_id, &value);
    let shown = if normalized.is_empty() {
        value
    } else {
        normalized
    };
    let label = icp_label(type_id).map_or_else(|| type_id.to_string(), str::to_owned);
    pair(&label, "=", &shown)
}

fn summary(name: &Name<'_>) -> NameSummary {
    let fields = name.fields();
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
