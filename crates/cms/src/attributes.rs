use alloc::borrow::Cow;

use signature_kit_crypto::hash::Hash;
use signature_kit_der::{Class, Form, Oid, Reason, Tag, Tlv, generalized_time, null, utc_time};

use crate::error::{Error, ErrorCode};
use crate::oids::{
    CONTENT_TYPE, MESSAGE_DIGEST, REVOCATION_ARCHIVAL, SIGNATURE_POLICY, SIGNING_CERTIFICATE,
    SIGNING_CERTIFICATE_V2, SIGNING_TIME, TIMESTAMP_TOKEN, TST_INFO,
};
use crate::signed_data::{
    DerResult, IssuerSerial, SignerInfo, children, der_integer, der_octets, der_oid,
    digest_algorithm, expect, next_child, optional, sequence,
};

const ATTRIBUTE_VALUE: &str = "Invalid CMS signed attribute value.";

#[derive(Clone, Debug, Eq, PartialEq)]
#[non_exhaustive]
pub struct Attribute<'data> {
    pub oid: Oid<'data>,
    pub values: Vec<Tlv<'data>>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
#[non_exhaustive]
pub struct EssCertificateHash<'data> {
    pub algorithm: Hash,
    pub hash: Cow<'data, [u8]>,
    pub issuer_serial: Option<IssuerSerial<'data>>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
#[non_exhaustive]
pub struct SignaturePolicy<'data> {
    pub hash: Option<Cow<'data, [u8]>>,
    pub hash_algorithm: Option<Hash>,
    pub oid: Oid<'data>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
#[non_exhaustive]
pub enum SigningCertificate<'data> {
    Absent,
    Invalid,
    Present(EssCertificateHash<'data>),
}

#[derive(Clone, Debug, Default, Eq, PartialEq)]
#[non_exhaustive]
pub struct Revocation<'data> {
    pub crls: Vec<&'data [u8]>,
    pub ocsps: Vec<&'data [u8]>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
#[non_exhaustive]
pub struct SignedAttributes<'data> {
    pub attributes: Vec<Attribute<'data>>,
    pub der: Vec<u8>,
    pub raw: &'data [u8],
}

impl<'data> Attribute<'data> {
    /// # Errors
    ///
    /// Returns a decode error unless the attribute holds one well-formed `SignaturePolicyIdentifier`
    /// (RFC 5126 section 5.8.1).
    pub fn signature_policy(&self) -> Result<Option<SignaturePolicy<'data>>, Error> {
        let [value] = self.values.as_slice() else {
            return Err(Error::new(ErrorCode::Decode, ATTRIBUTE_VALUE));
        };
        parse_signature_policy(*value)
            .map_err(|source| Error::asn1(ErrorCode::Decode, ATTRIBUTE_VALUE, source))
    }

    /// # Errors
    ///
    /// Returns a decode error when an OBJECT IDENTIFIER inside a value is invalid.
    #[inline]
    pub fn signature_policy_id(&self) -> Result<Option<Oid<'data>>, Error> {
        self.signature_policy()
            .map(|found| found.map(|policy| policy.oid))
    }

    /// # Errors
    ///
    /// Returns a decode error when an OBJECT IDENTIFIER inside a value is invalid.
    #[inline]
    pub fn value_oids(&self) -> Result<Vec<Oid<'data>>, Error> {
        let mut found = Vec::new();
        for value in &self.values {
            collect_oids(*value, &mut found)
                .map_err(|source| Error::asn1(ErrorCode::Decode, ATTRIBUTE_VALUE, source))?;
        }
        Ok(found)
    }
}

impl EssCertificateHash<'_> {
    #[inline]
    #[must_use]
    pub fn matches(&self, certificate: &[u8]) -> bool {
        self.algorithm.digest(certificate).as_bytes() == self.hash.as_ref()
    }
}

impl<'data> SignerInfo<'data> {
    #[inline]
    #[must_use]
    pub fn content_type(&self) -> Option<Oid<'data>> {
        der_oid(single_value(self.signed(), &CONTENT_TYPE)?).ok()
    }

    #[inline]
    #[must_use]
    pub fn message_digest(&self) -> Option<Cow<'data, [u8]>> {
        der_octets(single_value(self.signed(), &MESSAGE_DIGEST)?).ok()
    }

    pub(crate) fn revocation_archival(&self, revocation: &mut Revocation<'data>) {
        for list in [self.signed(), self.unsigned_attributes.as_slice()] {
            for attribute in list {
                if attribute.oid == REVOCATION_ARCHIVAL {
                    for value in &attribute.values {
                        archival_entries(*value, revocation);
                    }
                }
            }
        }
    }

    /// # Errors
    ///
    /// Returns a decode error when the signed signature policy attribute repeats or is malformed.
    pub fn signature_policy(&self) -> Result<Option<SignaturePolicy<'data>>, Error> {
        let mut found = self
            .signed()
            .iter()
            .filter(|attribute| attribute.oid == SIGNATURE_POLICY);
        match (found.next(), found.next()) {
            (None, _) => Ok(None),
            (Some(attribute), None) => attribute.signature_policy(),
            _ => Err(Error::new(ErrorCode::Decode, ATTRIBUTE_VALUE)),
        }
    }

    fn signed(&self) -> &[Attribute<'data>] {
        self.signed_attributes
            .as_ref()
            .map_or(&[], |signed| signed.attributes.as_slice())
    }

    #[must_use]
    pub fn signing_certificate(&self) -> SigningCertificate<'data> {
        let mut found = None;
        for attribute in self.signed() {
            if attribute.oid == SIGNING_CERTIFICATE || attribute.oid == SIGNING_CERTIFICATE_V2 {
                if found.is_some() {
                    return SigningCertificate::Invalid;
                }
                found = Some(attribute);
            }
        }
        found.map_or(SigningCertificate::Absent, |attribute| {
            match attribute.values.as_slice() {
                [value] => ess_certificate_hash(attribute.oid, *value)
                    .map_or(SigningCertificate::Invalid, SigningCertificate::Present),
                _ => SigningCertificate::Invalid,
            }
        })
    }

    #[inline]
    #[must_use]
    pub fn signing_time(&self) -> Option<i64> {
        let value = single_value(self.signed(), &SIGNING_TIME)?;
        if Tag::UTC_TIME.matches(value) {
            return utc_time(value).ok()?.checked_mul(1_000);
        }
        if Tag::GENERALIZED_TIME.matches(value) {
            let time = generalized_time(value).ok()?;
            return time
                .seconds
                .checked_mul(1_000)?
                .checked_add(i64::from(time.millis));
        }
        None
    }

    /// # Errors
    ///
    /// Returns a timestamp error when the token lacks exactly one `id-ct-TSTInfo` content type,
    /// one non-empty message digest and one ESS signing-certificate attribute with one value.
    /// Returns `Ok(None)` when that attribute value does not hold a supported certificate hash.
    pub fn timestamp_signing_certificate(
        &self,
    ) -> Result<Option<EssCertificateHash<'data>>, Error> {
        let signed = self.signed();
        let content_type =
            single_value(signed, &CONTENT_TYPE).and_then(|value| der_oid(value).ok());
        let digest = single_value(signed, &MESSAGE_DIGEST).and_then(|value| der_octets(value).ok());
        let mut found = None;
        let mut duplicate = false;
        for attribute in signed {
            if attribute.oid == SIGNING_CERTIFICATE || attribute.oid == SIGNING_CERTIFICATE_V2 {
                if found.is_some() {
                    duplicate = true;
                }
                found = Some(attribute);
            }
        }
        let certificate = found.filter(|attribute| !duplicate && attribute.values.len() == 1);
        match (content_type, digest, certificate) {
            (Some(kind), Some(bytes), Some(attribute)) if kind == TST_INFO && !bytes.is_empty() => {
                Ok(attribute
                    .values
                    .first()
                    .and_then(|value| ess_certificate_hash(attribute.oid, *value).ok()))
            }
            _ => Err(Error::new(
                ErrorCode::Timestamp,
                "TSA timestamp token is missing required signed attributes.",
            )),
        }
    }

    #[must_use]
    pub fn timestamp_tokens(&self) -> Vec<&'data [u8]> {
        let mut tokens = Vec::new();
        for attribute in &self.unsigned_attributes {
            if attribute.oid == TIMESTAMP_TOKEN {
                for value in &attribute.values {
                    tokens.push(value.raw());
                }
            }
        }
        tokens
    }
}

#[must_use]
pub fn single_value<'data>(attributes: &[Attribute<'data>], kind: &[u8]) -> Option<Tlv<'data>> {
    let mut found = None;
    for attribute in attributes {
        if attribute.oid == *kind {
            if found.is_some() {
                return None;
            }
            found = Some(attribute);
        }
    }
    match found?.values.as_slice() {
        [value] => Some(*value),
        _ => None,
    }
}

fn archival_entries<'data>(value: Tlv<'data>, revocation: &mut Revocation<'data>) {
    let Ok(mut fields) = sequence(value) else {
        return;
    };
    while let Ok(Some(field)) = next_child(&mut fields) {
        if field.class() != Class::Context || field.form() != Form::Constructed {
            continue;
        }
        let Some(mut entries) = children(field)
            .ok()
            .and_then(|mut inner| next_child(&mut inner).ok().flatten())
            .and_then(|list| sequence(list).ok())
        else {
            continue;
        };
        while let Ok(Some(entry)) = next_child(&mut entries) {
            match field.number() {
                0 => revocation.crls.push(entry.raw()),
                1 => revocation.ocsps.push(entry.raw()),
                _ => {}
            }
        }
    }
}

fn collect_oids<'data>(value: Tlv<'data>, found: &mut Vec<Oid<'data>>) -> DerResult<()> {
    if value.form() == Form::Constructed {
        let mut elems = children(value)?;
        while let Some(child) = next_child(&mut elems)? {
            collect_oids(child, found)?;
        }
    } else if value.class() == Class::Universal && value.number() == 6 {
        found.push(der_oid(value)?);
    }
    Ok(())
}

fn ess_certificate_hash<'data>(
    kind: Oid<'data>,
    value: Tlv<'data>,
) -> DerResult<EssCertificateHash<'data>> {
    let mut fields = sequence(value)?;
    let mut certificates = sequence(expect(&mut fields, Tag::SEQUENCE)?)?;
    let _policies = optional(&mut fields, Tag::SEQUENCE)?;
    fields.finish()?;
    let mut entry = sequence(expect(&mut certificates, Tag::SEQUENCE)?)?;
    let algorithm = if kind == SIGNING_CERTIFICATE {
        Hash::Sha1
    } else if let Some(identifier) = optional(&mut entry, Tag::SEQUENCE)? {
        Hash::from_oid(digest_algorithm(identifier)?.as_bytes()).ok_or(Reason::UnexpectedTag)?
    } else {
        Hash::Sha256
    };
    let hash = der_octets(expect(&mut entry, Tag::OCTET_STRING)?)?;
    let issuer_serial = optional(&mut entry, Tag::SEQUENCE)?
        .map(ess_issuer_serial)
        .transpose()?;
    entry.finish()?;
    Ok(EssCertificateHash {
        algorithm,
        hash,
        issuer_serial,
    })
}

fn ess_issuer_serial(tlv: Tlv<'_>) -> DerResult<IssuerSerial<'_>> {
    let mut fields = children(tlv)?;
    let mut names = sequence(expect(&mut fields, Tag::SEQUENCE)?)?;
    let mut directory = children(expect(&mut names, Tag::context(4, Form::Constructed))?)?;
    names.finish()?;
    let issuer = expect(&mut directory, Tag::SEQUENCE)?.raw();
    directory.finish()?;
    let serial = der_integer(expect(&mut fields, Tag::INTEGER)?)?;
    fields.finish()?;
    Ok(IssuerSerial { issuer, serial })
}

fn parse_signature_policy(value: Tlv<'_>) -> DerResult<Option<SignaturePolicy<'_>>> {
    if Tag::NULL.matches(value) {
        return null(value).map(|()| None);
    }
    let mut fields = sequence(value)?;
    let policy = der_oid(expect(&mut fields, Tag::OID)?)?;
    let (hash_algorithm, hash) = match optional(&mut fields, Tag::SEQUENCE)? {
        Some(node) => {
            let mut entry = children(node)?;
            let algorithm = digest_algorithm(expect(&mut entry, Tag::SEQUENCE)?)?;
            let digest = der_octets(expect(&mut entry, Tag::OCTET_STRING)?)?;
            entry.finish()?;
            (Hash::from_oid(algorithm.as_bytes()), Some(digest))
        }
        None => (None, None),
    };
    let _qualifiers = optional(&mut fields, Tag::SEQUENCE)?;
    fields.finish()?;
    Ok(Some(SignaturePolicy {
        hash,
        hash_algorithm,
        oid: policy,
    }))
}
