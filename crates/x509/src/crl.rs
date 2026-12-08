use signature_kit_der::{self as der, Form, Integer, Mode, Reader, Tag, Tlv};

use crate::algorithm::{AlgorithmIdentifier, SignatureAlgorithm, aligned_bits};
use crate::error::Error;
use crate::extensions::{Extension, extension_list};
use crate::name::Name;
use crate::oids;

#[derive(Clone, Debug, Eq, PartialEq)]
#[non_exhaustive]
pub struct CertificateList<'data> {
    pub extensions: Vec<Extension<'data>>,
    pub issuer: Name<'data>,
    pub next_update: Option<i64>,
    pub raw: &'data [u8],
    pub revoked: Vec<RevokedCertificate<'data>>,
    pub signature: &'data [u8],
    pub signature_algorithm: SignatureAlgorithm,
    pub signature_algorithm_id: AlgorithmIdentifier<'data>,
    pub tbs: &'data [u8],
    pub this_update: i64,
    pub version: Option<u64>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
#[non_exhaustive]
pub struct RevokedCertificate<'data> {
    pub extensions: Vec<Extension<'data>>,
    pub reason: Option<u64>,
    pub revocation_date: i64,
    pub serial: Integer<'data>,
}

impl<'data> CertificateList<'data> {
    #[inline]
    #[must_use]
    pub fn find(&self, serial: Integer<'_>) -> Option<&RevokedCertificate<'data>> {
        self.revoked
            .iter()
            .find(|entry| entry.serial.bytes() == serial.bytes())
    }

    #[inline]
    #[must_use]
    pub fn has_certificate_issuer_entries(&self) -> bool {
        self.revoked.iter().any(|entry| {
            entry
                .extensions
                .iter()
                .any(|extension| extension.oid == oids::CERTIFICATE_ISSUER)
        })
    }

    #[inline]
    #[must_use]
    pub fn has_critical_entry_extension(&self) -> bool {
        self.revoked
            .iter()
            .any(|entry| entry.extensions.iter().any(|extension| extension.critical))
    }

    #[inline]
    #[must_use]
    pub fn has_critical_extension(&self) -> bool {
        self.extensions.iter().any(|extension| extension.critical)
    }

    #[inline]
    #[must_use]
    pub fn has_issuing_distribution_point(&self) -> bool {
        self.extensions
            .iter()
            .any(|extension| extension.oid == oids::ISSUING_DISTRIBUTION_POINT)
    }

    #[inline]
    #[must_use]
    pub fn is_delta(&self) -> bool {
        self.extensions
            .iter()
            .any(|extension| extension.oid == oids::DELTA_CRL_INDICATOR)
    }

    /// # Errors
    ///
    /// Returns `malformedEvidence`, carrying the ASN.1 code when the BER layer failed, unless `bytes` is
    /// exactly one RFC 5280 `CertificateList`.
    #[inline]
    pub fn parse(bytes: &'data [u8]) -> Result<Self, Error> {
        parse_list(bytes).map_err(Error::evidence)
    }
}

fn parse_entry(tlv: Tlv<'_>) -> Result<RevokedCertificate<'_>, Error> {
    if !Tag::SEQUENCE.matches(tlv) {
        return Err(Error::x509("Revoked certificate entry is not a SEQUENCE"));
    }
    let mut fields = Reader::children(tlv)?;
    let serial = der::integer(fields.expect(Tag::INTEGER)?)?;
    let revocation_date = der::time(
        fields
            .next()?
            .ok_or(Error::x509("Missing revocationDate"))?,
    )?;
    let extensions = match fields.next()? {
        Some(list) => extension_list(list)?,
        None => Vec::new(),
    };
    fields.finish()?;
    let reason = extensions
        .iter()
        .find(|extension| extension.oid == oids::CRL_REASON)
        .and_then(|extension| reason_code(extension.value));
    Ok(RevokedCertificate {
        extensions,
        reason,
        revocation_date,
        serial,
    })
}

fn parse_list(bytes: &[u8]) -> Result<CertificateList<'_>, Error> {
    let root = der::parse(bytes, Mode::Ber)?;
    if !Tag::SEQUENCE.matches(root) {
        return Err(Error::x509("CertificateList is not a SEQUENCE"));
    }
    let mut outer = Reader::children(root)?;
    let tbs = outer.expect(Tag::SEQUENCE)?;
    let signature_algorithm_id = AlgorithmIdentifier::parse(outer.expect(Tag::SEQUENCE)?)?;
    let signature = aligned_bits(outer.expect(Tag::BIT_STRING)?)?;
    outer.finish()?;
    let mut fields = Reader::children(tbs)?;
    let version = match fields.optional(Tag::INTEGER)? {
        Some(number) => Some(der::integer(number)?.to_u64()?),
        None => None,
    };
    let inner_algorithm = fields.expect(Tag::SEQUENCE)?;
    if inner_algorithm.raw() != signature_algorithm_id.raw {
        return Err(Error::x509(
            "TBSCertList signature algorithm differs from the outer algorithm",
        ));
    }
    let issuer = Name::parse(fields.expect(Tag::SEQUENCE)?)?;
    let this_update = der::time(fields.next()?.ok_or(Error::x509("Missing thisUpdate"))?)?;
    let mut next = fields.next()?;
    let next_update = match next {
        Some(time) if Tag::UTC_TIME.matches(time) || Tag::GENERALIZED_TIME.matches(time) => {
            next = fields.next()?;
            Some(der::time(time)?)
        }
        Some(_) | None => None,
    };
    let mut revoked = Vec::new();
    if let Some(list) = next.filter(|field| Tag::SEQUENCE.matches(*field)) {
        let mut entries = Reader::children(list)?;
        while let Some(entry) = entries.next()? {
            revoked.push(parse_entry(entry)?);
        }
        next = fields.next()?;
    }
    let mut extensions = Vec::new();
    if let Some(wrapper) = next.filter(|field| Tag::context(0, Form::Constructed).matches(*field)) {
        let mut inner = Reader::children(wrapper)?;
        extensions = extension_list(inner.expect(Tag::SEQUENCE)?)?;
        inner.finish()?;
        next = fields.next()?;
    }
    if next.is_some() {
        return Err(Error::x509("Unexpected TBSCertList field"));
    }
    Ok(CertificateList {
        extensions,
        issuer,
        next_update,
        raw: bytes,
        revoked,
        signature,
        signature_algorithm: SignatureAlgorithm::from_identifier(&signature_algorithm_id)?,
        signature_algorithm_id,
        tbs: tbs.raw(),
        this_update,
        version,
    })
}

pub(crate) fn enumerated(tlv: Tlv<'_>) -> Option<u64> {
    if !Tag::ENUMERATED.matches(tlv) || tlv.form() != Form::Primitive {
        return None;
    }
    match tlv.content() {
        [] => None,
        [first, ..] if first & 0x80 != 0 => None,
        content => content.iter().try_fold(0_u64, |value, byte| {
            value.checked_mul(256)?.checked_add(u64::from(*byte))
        }),
    }
}

fn reason_code(value: &[u8]) -> Option<u64> {
    enumerated(der::parse(value, Mode::Ber).ok()?)
}
