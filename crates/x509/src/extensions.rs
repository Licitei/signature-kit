use signature_kit_der::{self as der, Class, Form, Mode, Oid, Reader, Tag, Tlv};

use crate::error::Error;
use crate::name::Name;
use crate::oids;

#[derive(Clone, Debug, Default, Eq, PartialEq)]
#[non_exhaustive]
pub struct AuthorityInfoAccess<'data> {
    pub ca_issuers: Vec<&'data [u8]>,
    pub ocsp: Vec<&'data [u8]>,
}

#[derive(Clone, Copy, Debug, Default, Eq, Hash, PartialEq)]
#[non_exhaustive]
pub struct BasicConstraints {
    pub ca: bool,
    pub path_len: Option<u32>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[non_exhaustive]
pub struct Extension<'data> {
    pub critical: bool,
    pub oid: Oid<'data>,
    pub value: &'data [u8],
}

#[derive(Clone, Debug, Default, Eq, PartialEq)]
#[non_exhaustive]
pub struct Extensions<'data> {
    pub all: Vec<Extension<'data>>,
    pub authority_info_access: AuthorityInfoAccess<'data>,
    pub authority_key_identifier: Option<&'data [u8]>,
    pub basic_constraints: Option<BasicConstraints>,
    pub certificate_policies: Vec<Oid<'data>>,
    pub crl_distribution_points: Vec<&'data [u8]>,
    pub extended_key_usage: Option<Vec<Oid<'data>>>,
    pub key_usage: Option<KeyUsage>,
    pub subject_alt_name: Option<Vec<GeneralName<'data>>>,
    pub subject_key_identifier: Option<&'data [u8]>,
    pub unknown_critical: bool,
}

#[derive(Clone, Debug, Eq, PartialEq)]
#[non_exhaustive]
pub enum GeneralName<'data> {
    DirectoryName(Name<'data>),
    DnsName(&'data [u8]),
    EdiPartyName(Tlv<'data>),
    IpAddress(&'data [u8]),
    OtherName {
        type_id: Oid<'data>,
        value: Tlv<'data>,
    },
    RegisteredId(Oid<'data>),
    Rfc822Name(&'data [u8]),
    Uri(&'data [u8]),
    X400Address(Tlv<'data>),
}

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
#[non_exhaustive]
pub struct KeyUsage {
    bits: u16,
}

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
#[non_exhaustive]
pub enum KeyUsageBit {
    ContentCommitment,
    CrlSign,
    DataEncipherment,
    DecipherOnly,
    DigitalSignature,
    EncipherOnly,
    KeyAgreement,
    KeyCertSign,
    KeyEncipherment,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Support {
    Complete,
    Partial,
}

impl<'data> Extension<'data> {
    /// # Errors
    ///
    /// Returns `X509_PARSE_FAILED` when `tlv` is not `SEQUENCE { OID, BOOLEAN OPTIONAL, OCTET STRING }`.
    #[inline]
    pub fn parse(tlv: Tlv<'data>) -> Result<Self, Error> {
        if !Tag::SEQUENCE.matches(tlv) {
            return Err(Error::x509("Extension is not a SEQUENCE"));
        }
        let mut fields = Reader::children(tlv)?;
        let oid = der::oid(fields.expect(Tag::OID)?)?;
        let critical = match fields.optional(Tag::BOOLEAN)? {
            Some(flag) => der::boolean(flag)?,
            None => false,
        };
        let value = fields.expect(Tag::OCTET_STRING)?;
        fields.finish()?;
        if value.form() != Form::Primitive {
            return Err(Error::x509(
                "Extension value is not a primitive OCTET STRING",
            ));
        }
        Ok(Self {
            critical,
            oid,
            value: value.content(),
        })
    }
}

impl<'data> Extensions<'data> {
    #[inline]
    #[must_use]
    pub fn find(&self, oid: &[u8]) -> Option<&Extension<'data>> {
        self.all.iter().find(|extension| extension.oid == *oid)
    }

    /// # Errors
    ///
    /// Returns `X509_PARSE_FAILED` for a malformed list, a duplicate extension or a malformed recognised
    /// extension value.
    #[inline]
    pub fn parse(tlv: Tlv<'data>) -> Result<Self, Error> {
        let all = extension_list(tlv)?;
        let mut parsed = Self::default();
        for extension in &all {
            let value = extension.value;
            let oid = extension.oid;
            let known = if oid == oids::KEY_USAGE {
                parsed.key_usage = Some(KeyUsage::parse(value)?);
                true
            } else if oid == oids::EXTENDED_KEY_USAGE {
                let list = oid_list(value)?;
                if list.is_empty() {
                    return Err(Error::x509("ExtendedKeyUsage must not be empty"));
                }
                parsed.extended_key_usage = Some(list);
                true
            } else if oid == oids::BASIC_CONSTRAINTS {
                parsed.basic_constraints = Some(basic_constraints(value)?);
                true
            } else if oid == oids::SUBJECT_ALT_NAME {
                parsed.subject_alt_name = Some(general_names(value)?);
                true
            } else if oid == oids::AUTHORITY_KEY_IDENTIFIER {
                if extension.critical {
                    return Err(Error::x509("AuthorityKeyIdentifier must not be critical"));
                }
                parsed.authority_key_identifier = authority_key_identifier(value)?;
                true
            } else if oid == oids::SUBJECT_KEY_IDENTIFIER {
                if extension.critical {
                    return Err(Error::x509("SubjectKeyIdentifier must not be critical"));
                }
                let tlv_value = der::parse(value, Mode::Der)?;
                parsed.subject_key_identifier = Some(octet_content(tlv_value)?);
                true
            } else if oid == oids::AUTHORITY_INFO_ACCESS {
                if extension.critical {
                    return Err(Error::x509("AuthorityInfoAccess must not be critical"));
                }
                parsed.authority_info_access = authority_info_access(value)?;
                true
            } else if oid == oids::CRL_DISTRIBUTION_POINTS {
                let (uris, support) = distribution_points(value)?;
                parsed.crl_distribution_points = uris;
                support == Support::Complete
            } else if oid == oids::CERTIFICATE_POLICIES {
                let (found, support) = policies(value)?;
                parsed.certificate_policies = found;
                support == Support::Complete
            } else if oid == oids::POLICY_CONSTRAINTS {
                if !extension.critical {
                    return Err(Error::x509("PolicyConstraints must be critical"));
                }
                false
            } else {
                false
            };
            if !known && extension.critical {
                parsed.unknown_critical = true;
            }
        }
        parsed.all = all;
        Ok(parsed)
    }
}

impl<'data> GeneralName<'data> {
    /// # Errors
    ///
    /// Returns `X509_PARSE_FAILED` when `tlv` is not a valid `GeneralName` alternative.
    #[inline]
    pub fn parse(tlv: Tlv<'data>) -> Result<Self, Error> {
        if tlv.class() != Class::Context {
            return Err(Error::x509("GeneralName is not context tagged"));
        }
        let primitive = tlv.form() == Form::Primitive;
        match (tlv.number(), primitive) {
            (0, false) => {
                let mut fields = Reader::children(tlv)?;
                let type_id = der::oid(fields.expect(Tag::OID)?)?;
                let wrapper = fields.expect(Tag::context(0, Form::Constructed))?;
                fields.finish()?;
                let mut inner = Reader::children(wrapper)?;
                let value = inner.next()?.ok_or(Error::x509("otherName has no value"))?;
                inner.finish()?;
                Ok(Self::OtherName { type_id, value })
            }
            (1, true) => Ok(Self::Rfc822Name(tlv.content())),
            (2, true) => Ok(Self::DnsName(tlv.content())),
            (3, false) => Ok(Self::X400Address(tlv)),
            (4, false) => {
                let mut inner = Reader::children(tlv)?;
                let name = Name::parse(inner.expect(Tag::SEQUENCE)?)?;
                inner.finish()?;
                Ok(Self::DirectoryName(name))
            }
            (5, false) => Ok(Self::EdiPartyName(tlv)),
            (6, true) => Ok(Self::Uri(tlv.content())),
            (7, true) => Ok(Self::IpAddress(tlv.content())),
            (8, true) => Ok(Self::RegisteredId(der::oid(tlv)?)),
            _ => Err(Error::x509("Unsupported GeneralName alternative")),
        }
    }
}

impl KeyUsage {
    #[inline]
    #[must_use]
    pub const fn bits(self) -> u16 {
        self.bits
    }

    #[inline]
    #[must_use]
    pub const fn contains(self, bit: KeyUsageBit) -> bool {
        let mask: u16 = match bit {
            KeyUsageBit::DigitalSignature => 0x8000,
            KeyUsageBit::ContentCommitment => 0x4000,
            KeyUsageBit::KeyEncipherment => 0x2000,
            KeyUsageBit::DataEncipherment => 0x1000,
            KeyUsageBit::KeyAgreement => 0x0800,
            KeyUsageBit::KeyCertSign => 0x0400,
            KeyUsageBit::CrlSign => 0x0200,
            KeyUsageBit::EncipherOnly => 0x0100,
            KeyUsageBit::DecipherOnly => 0x0080,
        };
        self.bits & mask != 0
    }

    /// # Errors
    ///
    /// Returns `X509_PARSE_FAILED` when `value` is not a DER BIT STRING.
    #[inline]
    pub fn parse(value: &[u8]) -> Result<Self, Error> {
        let tlv = der::parse(value, Mode::Der)?;
        let bits = der::bit_string(tlv)?;
        let first = bits.bytes().first().copied().unwrap_or_default();
        let second = bits.bytes().get(1).copied().unwrap_or_default();
        Ok(Self {
            bits: u16::from_be_bytes([first, second]),
        })
    }
}

pub(crate) fn extension_list(tlv: Tlv<'_>) -> Result<Vec<Extension<'_>>, Error> {
    if !Tag::SEQUENCE.matches(tlv) {
        return Err(Error::x509("Extensions is not a SEQUENCE"));
    }
    let mut all: Vec<Extension<'_>> = Vec::new();
    let mut entries = Reader::children(tlv)?;
    while let Some(entry) = entries.next()? {
        let extension = Extension::parse(entry)?;
        if all.iter().any(|known| known.oid == extension.oid) {
            return Err(Error::x509("Duplicate extension"));
        }
        all.push(extension);
    }
    Ok(all)
}

pub(crate) fn octet_content(tlv: Tlv<'_>) -> Result<&[u8], Error> {
    if !Tag::OCTET_STRING.matches(tlv) || tlv.form() != Form::Primitive {
        return Err(Error::x509("Expected a primitive OCTET STRING"));
    }
    Ok(tlv.content())
}

fn authority_info_access(value: &[u8]) -> Result<AuthorityInfoAccess<'_>, Error> {
    let mut access = AuthorityInfoAccess::default();
    for description in sequence_items(value)? {
        if !Tag::SEQUENCE.matches(description) {
            return Err(Error::x509("AccessDescription is not a SEQUENCE"));
        }
        let mut fields = Reader::children(description)?;
        let method = der::oid(fields.expect(Tag::OID)?)?;
        let location = GeneralName::parse(
            fields
                .next()?
                .ok_or(Error::x509("AccessDescription has no location"))?,
        )?;
        fields.finish()?;
        if let GeneralName::Uri(uri) = location {
            if method == oids::OCSP {
                access.ocsp.push(uri);
            } else if method == oids::CA_ISSUERS {
                access.ca_issuers.push(uri);
            }
        }
    }
    Ok(access)
}

fn authority_key_identifier(value: &[u8]) -> Result<Option<&[u8]>, Error> {
    let tlv = der::parse(value, Mode::Der)?;
    if !Tag::SEQUENCE.matches(tlv) {
        return Err(Error::x509("AuthorityKeyIdentifier is not a SEQUENCE"));
    }
    let mut fields = Reader::children(tlv)?;
    let key = fields
        .optional(Tag::context(0, Form::Primitive))?
        .map(Tlv::content);
    let _: Option<Tlv<'_>> = fields.optional(Tag::context(1, Form::Constructed))?;
    let _: Option<Tlv<'_>> = fields.optional(Tag::context(2, Form::Primitive))?;
    fields.finish()?;
    Ok(key)
}

fn basic_constraints(value: &[u8]) -> Result<BasicConstraints, Error> {
    let tlv = der::parse(value, Mode::Der)?;
    if !Tag::SEQUENCE.matches(tlv) {
        return Err(Error::x509("BasicConstraints is not a SEQUENCE"));
    }
    let mut fields = Reader::children(tlv)?;
    let ca = match fields.optional(Tag::BOOLEAN)? {
        Some(flag) => der::boolean(flag)?,
        None => false,
    };
    let path_len = match fields.optional(Tag::INTEGER)? {
        Some(number) => Some(
            u32::try_from(der::integer(number)?.to_u64()?)
                .map_err(|_overflow| Error::x509("pathLenConstraint is too large"))?,
        ),
        None => None,
    };
    fields.finish()?;
    Ok(BasicConstraints { ca, path_len })
}

fn distribution_points(value: &[u8]) -> Result<(Vec<&[u8]>, Support), Error> {
    let mut uris = Vec::new();
    let mut support = Support::Complete;
    for point in sequence_items(value)? {
        if !Tag::SEQUENCE.matches(point) {
            return Err(Error::x509("DistributionPoint is not a SEQUENCE"));
        }
        let mut fields = Reader::children(point)?;
        if let Some(name) = fields.optional(Tag::context(0, Form::Constructed))? {
            let mut choice = Reader::children(name)?;
            let chosen = choice
                .next()?
                .ok_or(Error::x509("DistributionPointName is empty"))?;
            choice.finish()?;
            if Tag::context(0, Form::Constructed).matches(chosen) {
                let mut names = Reader::children(chosen)?;
                while let Some(general) = names.next()? {
                    if let GeneralName::Uri(uri) = GeneralName::parse(general)? {
                        uris.push(uri);
                    } else {
                        support = Support::Partial;
                    }
                }
            } else if Tag::context(1, Form::Constructed).matches(chosen) {
                support = Support::Partial;
            } else {
                return Err(Error::x509("Unsupported DistributionPointName alternative"));
            }
        }
        let reasons = fields.optional(Tag::context(1, Form::Primitive))?;
        let issuer = fields.optional(Tag::context(2, Form::Constructed))?;
        if reasons.or(issuer).is_some() {
            support = Support::Partial;
        }
        fields.finish()?;
    }
    Ok((uris, support))
}

fn general_names(value: &[u8]) -> Result<Vec<GeneralName<'_>>, Error> {
    sequence_items(value)?
        .into_iter()
        .map(GeneralName::parse)
        .collect()
}

fn oid_list(value: &[u8]) -> Result<Vec<Oid<'_>>, Error> {
    sequence_items(value)?
        .into_iter()
        .map(|item| der::oid(item).map_err(Error::from))
        .collect()
}

fn policies(value: &[u8]) -> Result<(Vec<Oid<'_>>, Support), Error> {
    let mut found = Vec::new();
    let mut support = Support::Complete;
    for information in sequence_items(value)? {
        if !Tag::SEQUENCE.matches(information) {
            return Err(Error::x509("PolicyInformation is not a SEQUENCE"));
        }
        let mut fields = Reader::children(information)?;
        found.push(der::oid(fields.expect(Tag::OID)?)?);
        if let Some(qualifiers) = fields.optional(Tag::SEQUENCE)? {
            let mut entries = Reader::children(qualifiers)?;
            while let Some(entry) = entries.next()? {
                if !Tag::SEQUENCE.matches(entry) {
                    return Err(Error::x509("PolicyQualifierInfo is not a SEQUENCE"));
                }
                let kind = der::oid(Reader::children(entry)?.expect(Tag::OID)?)?;
                if kind != oids::POLICY_QUALIFIER_CPS && kind != oids::POLICY_QUALIFIER_NOTICE {
                    support = Support::Partial;
                }
            }
        }
        fields.finish()?;
    }
    Ok((found, support))
}

fn sequence_items(value: &[u8]) -> Result<Vec<Tlv<'_>>, Error> {
    let tlv = der::parse(value, Mode::Der)?;
    if !Tag::SEQUENCE.matches(tlv) {
        return Err(Error::x509("Extension value is not a SEQUENCE"));
    }
    let mut items = Vec::new();
    let mut reader = Reader::children(tlv)?;
    while let Some(item) = reader.next()? {
        items.push(item);
    }
    Ok(items)
}
