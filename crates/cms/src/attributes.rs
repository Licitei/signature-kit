use alloc::borrow::Cow;

use signature_kit_der::{Class, Form, Oid, Reader, Tag, Tlv, generalized_time, null, utc_time};

use crate::algorithm::HashAlgorithm;
use crate::error::{Error, ErrorCode};
use crate::oids::{
    CONTENT_TYPE, MESSAGE_DIGEST, REVOCATION_ARCHIVAL, SIGNATURE_POLICY, SIGNING_CERTIFICATE,
    SIGNING_CERTIFICATE_V2, SIGNING_TIME, TIMESTAMP_TOKEN, TST_INFO,
};
use crate::signed_data::{SignerInfo, children, der_octets, der_oid, next_child, sequence};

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

#[derive(Clone, Debug, Eq, PartialEq)]
#[non_exhaustive]
pub struct SignaturePolicy<'data> {
    pub hash: Option<Cow<'data, [u8]>>,
    pub hash_algorithm: Option<HashAlgorithm>,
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
    /// Returns a decode error when an OBJECT IDENTIFIER or hash value inside a policy attribute is
    /// invalid.
    #[expect(
        clippy::missing_inline_in_public_items,
        reason = "avoid cross-crate duplication in the size-budgeted codecs WASM build"
    )]
    pub fn signature_policy(&self) -> Result<Option<SignaturePolicy<'data>>, Error> {
        for value in &self.values {
            if let Some(found) = parse_signature_policy(*value)
                .map_err(|source| Error::asn1(ErrorCode::Decode, ATTRIBUTE_VALUE, source))?
            {
                return Ok(Some(found));
            }
        }
        Ok(None)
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
    /// Returns a decode error when the signed signature policy attribute contains an invalid OID.
    #[expect(
        clippy::missing_inline_in_public_items,
        reason = "avoid cross-crate duplication in the size-budgeted codecs WASM build"
    )]
    pub fn signature_policy(&self) -> Result<Option<SignaturePolicy<'data>>, Error> {
        let Some(attribute) = self
            .signed()
            .iter()
            .find(|attribute| attribute.oid == SIGNATURE_POLICY)
        else {
            return Ok(None);
        };
        attribute.signature_policy()
    }

    fn signed(&self) -> &[Attribute<'data>] {
        self.signed_attributes
            .as_ref()
            .map_or(&[], |signed| signed.attributes.as_slice())
    }

    #[expect(
        clippy::missing_inline_in_public_items,
        reason = "avoid cross-crate duplication in the size-budgeted codecs WASM build"
    )]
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
    #[expect(
        clippy::missing_inline_in_public_items,
        reason = "avoid cross-crate duplication in the size-budgeted codecs WASM build"
    )]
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
                    .and_then(|value| ess_certificate_hash(attribute.oid, *value)))
            }
            _ => Err(Error::new(
                ErrorCode::Timestamp,
                "TSA timestamp token is missing required signed attributes.",
            )),
        }
    }

    #[expect(
        clippy::missing_inline_in_public_items,
        reason = "avoid cross-crate duplication in the size-budgeted codecs WASM build"
    )]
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

#[expect(
    clippy::missing_inline_in_public_items,
    reason = "avoid cross-crate duplication in the size-budgeted codecs WASM build"
)]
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
    let Some(mut fields) = sequence_children(value) else {
        return;
    };
    while let Ok(Some(field)) = next_child(&mut fields) {
        if field.class() != Class::Context || field.form() != Form::Constructed {
            continue;
        }
        let Some(mut entries) = children(field)
            .ok()
            .and_then(|mut inner| next_child(&mut inner).ok().flatten())
            .and_then(sequence_children)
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

fn collect_oids<'data>(
    value: Tlv<'data>,
    found: &mut Vec<Oid<'data>>,
) -> Result<(), signature_kit_der::Error> {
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
) -> Option<EssCertificateHash<'data>> {
    let certificates = next_child(&mut sequence_children(value)?).ok()??;
    let entry = next_child(&mut sequence_children(certificates)?).ok()??;
    let mut fields = sequence_children(entry)?;
    let first = next_child(&mut fields).ok()??;
    if kind == SIGNING_CERTIFICATE {
        let second = next_child(&mut fields).ok()?;
        if second.is_some_and(|issuer_serial| !Tag::SEQUENCE.matches(issuer_serial))
            || !fields.is_empty()
        {
            return None;
        }
        return Some(EssCertificateHash {
            algorithm: HashAlgorithm::Sha1,
            hash: universal_octets(first)?,
        });
    }
    let second = next_child(&mut fields).ok()?;
    let third = next_child(&mut fields).ok()?;
    if !fields.is_empty() {
        return None;
    }
    if let Some(hash) = universal_octets(first) {
        if third.is_some()
            || second.is_some_and(|issuer_serial| !Tag::SEQUENCE.matches(issuer_serial))
        {
            return None;
        }
        return Some(EssCertificateHash {
            algorithm: HashAlgorithm::Sha256,
            hash,
        });
    }
    if third.is_some_and(|issuer_serial| !Tag::SEQUENCE.matches(issuer_serial)) {
        return None;
    }
    let mut identifier = sequence_children(first)?;
    let algorithm = next_child(&mut identifier).ok()??;
    let parameters = next_child(&mut identifier).ok()?;
    if !identifier.is_empty() || parameters.is_some_and(|parameter| null(parameter).is_err()) {
        return None;
    }
    if !Tag::OID.matches(algorithm) {
        return None;
    }
    Some(EssCertificateHash {
        algorithm: HashAlgorithm::from_oid(der_oid(algorithm).ok()?)?,
        hash: universal_octets(second?)?,
    })
}

fn parse_signature_policy(
    value: Tlv<'_>,
) -> Result<Option<SignaturePolicy<'_>>, signature_kit_der::Error> {
    if !Tag::SEQUENCE.matches(value) {
        return first_oid(value).map(|found| {
            found.map(|oid_value| SignaturePolicy {
                hash: None,
                hash_algorithm: None,
                oid: oid_value,
            })
        });
    }
    let mut fields = children(value)?;
    let Some(first) = next_child(&mut fields)? else {
        return Ok(None);
    };
    if !Tag::OID.matches(first) {
        return first_oid(first).map(|found| {
            found.map(|oid_value| SignaturePolicy {
                hash: None,
                hash_algorithm: None,
                oid: oid_value,
            })
        });
    }
    let policy_oid = der_oid(first)?;
    let (hash_algorithm, hash) = if let Some(hash_node) = next_child(&mut fields)?
        && let Some(mut hash_fields) = sequence_children(hash_node)
        && let (Ok(Some(alg_node)), Ok(Some(digest_node))) =
            (next_child(&mut hash_fields), next_child(&mut hash_fields))
        && hash_fields.is_empty()
        && let Some(mut alg_fields) = sequence_children(alg_node)
        && let (Ok(Some(alg_oid)), Ok(parameters)) =
            (next_child(&mut alg_fields), next_child(&mut alg_fields))
        && alg_fields.is_empty()
        && parameters.is_none_or(|parameter| null(parameter).is_ok())
        && Tag::OID.matches(alg_oid)
        && let Some(digest_bytes) = universal_octets(digest_node)
    {
        (
            der_oid(alg_oid).ok().and_then(HashAlgorithm::from_oid),
            Some(digest_bytes),
        )
    } else {
        (None, None)
    };
    Ok(Some(SignaturePolicy {
        hash,
        hash_algorithm,
        oid: policy_oid,
    }))
}

fn first_oid(value: Tlv<'_>) -> Result<Option<Oid<'_>>, signature_kit_der::Error> {
    if value.form() == Form::Constructed {
        return next_child(&mut children(value)?)?.map_or(Ok(None), first_oid);
    }
    if value.class() == Class::Universal && value.number() == 6 {
        return der_oid(value).map(Some);
    }
    Ok(None)
}

fn sequence_children(value: Tlv<'_>) -> Option<Reader<'_>> {
    sequence(value).ok()
}

fn universal_octets(value: Tlv<'_>) -> Option<Cow<'_, [u8]>> {
    if Tag::OCTET_STRING.matches(value) {
        der_octets(value).ok()
    } else {
        None
    }
}
