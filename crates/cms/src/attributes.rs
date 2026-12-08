use alloc::borrow::Cow;

use signature_kit_der::{
    Class, Form, Oid, Reader, Tag, Tlv, generalized_time, null, octets, oid, utc_time,
};

use crate::algorithm::HashAlgorithm;
use crate::error::{Error, ErrorCode};
use crate::oids::{
    CONTENT_TYPE, MESSAGE_DIGEST, REVOCATION_ARCHIVAL, SIGNING_CERTIFICATE, SIGNING_CERTIFICATE_V2,
    SIGNING_TIME, TIMESTAMP_TOKEN, TST_INFO,
};
use crate::signed_data::SignerInfo;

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
    pub algorithm: HashAlgorithm,
    pub hash: Cow<'data, [u8]>,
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
    /// Returns a decode error when an OBJECT IDENTIFIER inside a value is invalid.
    #[inline]
    pub fn signature_policy_id(&self) -> Result<Option<Oid<'data>>, Error> {
        for value in &self.values {
            let found = first_oid(*value)
                .map_err(|source| Error::asn1(ErrorCode::Decode, ATTRIBUTE_VALUE, source))?;
            if found.is_some() {
                return Ok(found);
            }
        }
        Ok(None)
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
        oid(single_value(self.signed(), &CONTENT_TYPE)?).ok()
    }

    #[inline]
    #[must_use]
    pub fn message_digest(&self) -> Option<Cow<'data, [u8]>> {
        octets(single_value(self.signed(), &MESSAGE_DIGEST)?).ok()
    }

    pub(crate) fn revocation_archival(&self, revocation: &mut Revocation<'data>) {
        for attribute in self.signed().iter().chain(&self.unsigned_attributes) {
            if attribute.oid == REVOCATION_ARCHIVAL {
                for value in &attribute.values {
                    archival_entries(*value, revocation);
                }
            }
        }
    }

    fn signed(&self) -> &[Attribute<'data>] {
        self.signed_attributes
            .as_ref()
            .map_or(&[], |signed| signed.attributes.as_slice())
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
    #[inline]
    pub fn timestamp_signing_certificate(
        &self,
    ) -> Result<Option<EssCertificateHash<'data>>, Error> {
        let signed = self.signed();
        let content_type = single_value(signed, &CONTENT_TYPE).and_then(|value| oid(value).ok());
        let digest = single_value(signed, &MESSAGE_DIGEST).and_then(|value| octets(value).ok());
        let mut certificates = signed.iter().filter(|attribute| {
            attribute.oid == SIGNING_CERTIFICATE || attribute.oid == SIGNING_CERTIFICATE_V2
        });
        let certificate = match (certificates.next(), certificates.next()) {
            (Some(attribute), None) if attribute.values.len() == 1 => Some(attribute),
            _ => None,
        };
        match (content_type, digest, certificate) {
            (Some(kind), Some(bytes), Some(attribute)) if kind == TST_INFO && !bytes.is_empty() => {
                Ok(attribute
                    .values
                    .first()
                    .and_then(|value| ess_certificate_hash(attribute.oid, *value)))
            }
            _ => Err(Error::new(
                ErrorCode::Timestamp,
                "TSA timestamp token is missing required signed attributes.",
            )),
        }
    }

    #[inline]
    #[must_use]
    pub fn timestamp_tokens(&self) -> Vec<&'data [u8]> {
        self.unsigned_attributes
            .iter()
            .filter(|attribute| attribute.oid == TIMESTAMP_TOKEN)
            .flat_map(|attribute| attribute.values.iter().map(|value| value.raw()))
            .collect()
    }
}

#[inline]
#[must_use]
pub fn single_value<'data>(attributes: &[Attribute<'data>], kind: &[u8]) -> Option<Tlv<'data>> {
    let mut matching = attributes.iter().filter(|attribute| attribute.oid == *kind);
    match (matching.next(), matching.next()) {
        (Some(attribute), None) => match attribute.values.as_slice() {
            [value] => Some(*value),
            _ => None,
        },
        _ => None,
    }
}

fn archival_entries<'data>(value: Tlv<'data>, revocation: &mut Revocation<'data>) {
    let Some(mut fields) = sequence_children(value) else {
        return;
    };
    while let Ok(Some(field)) = fields.next() {
        if field.class() != Class::Context || field.form() != Form::Constructed {
            continue;
        }
        let Some(mut entries) = Reader::children(field)
            .ok()
            .and_then(|mut inner| inner.next().ok().flatten())
            .and_then(sequence_children)
        else {
            continue;
        };
        while let Ok(Some(entry)) = entries.next() {
            match field.number() {
                0 => revocation.crls.push(entry.raw()),
                1 => revocation.ocsps.push(entry.raw()),
                _ => {}
            }
        }
    }
}

fn collect_oids<'data>(
    value: Tlv<'data>,
    found: &mut Vec<Oid<'data>>,
) -> Result<(), signature_kit_der::Error> {
    if value.form() == Form::Constructed {
        let mut children = Reader::children(value)?;
        while let Some(child) = children.next()? {
            collect_oids(child, found)?;
        }
    } else if value.class() == Class::Universal && value.number() == 6 {
        found.push(oid(value)?);
    }
    Ok(())
}

fn ess_certificate_hash<'data>(
    kind: Oid<'data>,
    value: Tlv<'data>,
) -> Option<EssCertificateHash<'data>> {
    let certificates = sequence_children(value)?.next().ok()??;
    let entry = sequence_children(certificates)?.next().ok()??;
    let mut fields = sequence_children(entry)?;
    let first = fields.next().ok()??;
    if kind == SIGNING_CERTIFICATE {
        return Some(EssCertificateHash {
            algorithm: HashAlgorithm::Sha1,
            hash: universal_octets(first)?,
        });
    }
    let second = fields.next().ok()?;
    let third = fields.next().ok()?;
    if third.is_some() && !fields.is_empty() {
        return None;
    }
    if let Some(hash) = universal_octets(first) {
        return Some(EssCertificateHash {
            algorithm: HashAlgorithm::Sha256,
            hash,
        });
    }
    let mut identifier = sequence_children(first)?;
    let algorithm = identifier.next().ok()??;
    let parameters = identifier.next().ok()?;
    if !identifier.is_empty() || parameters.is_some_and(|parameter| null(parameter).is_err()) {
        return None;
    }
    if !Tag::OID.matches(algorithm) {
        return None;
    }
    Some(EssCertificateHash {
        algorithm: HashAlgorithm::from_oid(oid(algorithm).ok()?)?,
        hash: universal_octets(second?)?,
    })
}

fn first_oid(value: Tlv<'_>) -> Result<Option<Oid<'_>>, signature_kit_der::Error> {
    if value.form() == Form::Constructed {
        return Reader::children(value)?.next()?.map_or(Ok(None), first_oid);
    }
    if value.class() == Class::Universal && value.number() == 6 {
        return oid(value).map(Some);
    }
    Ok(None)
}

fn sequence_children(value: Tlv<'_>) -> Option<Reader<'_>> {
    if Tag::SEQUENCE.matches(value) {
        Reader::children(value).ok()
    } else {
        None
    }
}

fn universal_octets(value: Tlv<'_>) -> Option<Cow<'_, [u8]>> {
    if Tag::OCTET_STRING.matches(value) {
        octets(value).ok()
    } else {
        None
    }
}
