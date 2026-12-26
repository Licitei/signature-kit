use signature_kit_der::{self as der, Form, Integer, Mode, Reader, Tag, Tlv};

use crate::algorithm::{AlgorithmIdentifier, SignatureAlgorithm, aligned_bits};
use crate::error::Error;
use crate::extensions::{Extension, extension_list};
use crate::name::Name;
use crate::oids;

const IDP_NON_URI: u8 = 1 << 0;
const IDP_USER_CERTS: u8 = 1 << 1;
const IDP_CA_CERTS: u8 = 1 << 2;
const IDP_SOME_REASONS: u8 = 1 << 3;
const IDP_INDIRECT: u8 = 1 << 4;
const IDP_ATTRIBUTE_CERTS: u8 = 1 << 5;

#[derive(Clone, Debug, Default, Eq, PartialEq)]
#[non_exhaustive]
pub struct IssuingDistributionPoint<'data> {
    distribution_point_uris: Option<Vec<&'data [u8]>>,
    flags: u8,
}

impl<'data> IssuingDistributionPoint<'data> {
    #[inline]
    #[must_use]
    pub fn distribution_point_uris(&self) -> Option<&[&'data [u8]]> {
        self.distribution_point_uris.as_deref()
    }

    #[inline]
    #[must_use]
    pub const fn has_non_uri_distribution_point(&self) -> bool {
        self.flags & IDP_NON_URI != 0
    }

    #[inline]
    #[must_use]
    pub const fn is_indirect_crl(&self) -> bool {
        self.flags & IDP_INDIRECT != 0
    }

    #[inline]
    #[must_use]
    pub const fn only_contains_attribute_certs(&self) -> bool {
        self.flags & IDP_ATTRIBUTE_CERTS != 0
    }

    #[inline]
    #[must_use]
    pub const fn only_contains_ca_certs(&self) -> bool {
        self.flags & IDP_CA_CERTS != 0
    }

    #[inline]
    #[must_use]
    pub const fn only_contains_user_certs(&self) -> bool {
        self.flags & IDP_USER_CERTS != 0
    }

    #[inline]
    #[must_use]
    pub const fn only_some_reasons(&self) -> bool {
        self.flags & IDP_SOME_REASONS != 0
    }

    /// # Errors
    ///
    /// Returns `X509_PARSE_FAILED` when `value` is not a valid RFC 5280 `IssuingDistributionPoint`.
    pub fn parse(value: &'data [u8]) -> Result<Self, Error> {
        const INVALID: &str = "Invalid IssuingDistributionPoint";
        let tlv = der::parse(value, Mode::Ber)?;
        if !Tag::SEQUENCE.matches(tlv) {
            return Err(Error::x509(INVALID));
        }
        let mut fields = Reader::children(tlv)?;
        let mut parsed = Self::default();
        if let Some(point) = fields.optional(Tag::context(0, Form::Constructed))? {
            let mut choice = Reader::children(point)?;
            let chosen = choice.next()?.ok_or(Error::x509(INVALID))?;
            choice.finish()?;
            if Tag::context(0, Form::Constructed).matches(chosen) {
                let mut uris = Vec::new();
                let mut names = Reader::children(chosen)?;
                while let Some(general) = names.next()? {
                    if Tag::context(6, Form::Primitive).matches(general) {
                        uris.push(general.content());
                    } else {
                        parsed.flags |= IDP_NON_URI;
                    }
                }
                if uris.is_empty() {
                    parsed.flags |= IDP_NON_URI;
                }
                parsed.distribution_point_uris = Some(uris);
            } else {
                parsed.flags |= IDP_NON_URI;
            }
        }
        for (tag, bit) in [
            (1, IDP_USER_CERTS),
            (2, IDP_CA_CERTS),
            (3, IDP_SOME_REASONS),
            (4, IDP_INDIRECT),
            (5, IDP_ATTRIBUTE_CERTS),
        ] {
            if let Some(field) = fields.optional(Tag::context(tag, Form::Primitive))?
                && (bit == IDP_SOME_REASONS || implicit_boolean(field)?)
            {
                parsed.flags |= bit;
            }
        }
        fields.finish()?;
        Ok(parsed)
    }
}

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
    /// The `cRLNumber` of RFC 5280 §5.2.3, or `None` when it is absent, malformed or negative.
    #[must_use]
    pub fn crl_number(&self) -> Option<Integer<'data>> {
        let extension = self
            .extensions
            .iter()
            .find(|extension| extension.oid == oids::CRL_NUMBER)?;
        let value = der::parse(extension.value, Mode::Ber).ok()?;
        if !Tag::INTEGER.matches(value) {
            return None;
        }
        der::integer(value)
            .ok()
            .filter(|number| !number.is_negative())
    }

    #[inline]
    #[must_use]
    pub fn find(&self, serial: Integer<'_>) -> Option<&RevokedCertificate<'data>> {
        self.revoked.iter().find(|entry| entry.serial == serial)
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
    pub fn is_delta(&self) -> bool {
        self.extensions
            .iter()
            .any(|extension| extension.oid == oids::DELTA_CRL_INDICATOR)
    }

    /// # Errors
    ///
    /// Returns `X509_PARSE_FAILED` when an `IssuingDistributionPoint` extension is present but
    /// malformed.
    pub fn issuing_distribution_point(
        &self,
    ) -> Result<Option<IssuingDistributionPoint<'data>>, Error> {
        self.extensions
            .iter()
            .find(|extension| extension.oid == oids::ISSUING_DISTRIBUTION_POINT)
            .map(|extension| IssuingDistributionPoint::parse(extension.value))
            .transpose()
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

fn crl_time(tlv: Tlv<'_>) -> Result<i64, Error> {
    match (tlv.class(), tlv.number()) {
        (der::Class::Universal, 23) => Ok(der::utc_time(tlv)?),
        (der::Class::Universal, 24) => Ok(der::strict_generalized_time(tlv)?),
        _ => Err(Error::x509("Unsupported time format.")),
    }
}

fn parse_entry(tlv: Tlv<'_>) -> Result<RevokedCertificate<'_>, Error> {
    if !Tag::SEQUENCE.matches(tlv) {
        return Err(Error::x509("Revoked certificate entry is not a SEQUENCE"));
    }
    let mut fields = Reader::children(tlv)?;
    let serial = der::integer(fields.expect(Tag::INTEGER)?)?;
    let revocation_date = crl_time(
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
    if version.is_some_and(|value| value != 1) {
        return Err(Error::x509("CRL version must be absent or v2"));
    }
    let inner_algorithm = fields.expect(Tag::SEQUENCE)?;
    if inner_algorithm.raw() != signature_algorithm_id.raw {
        return Err(Error::x509(
            "TBSCertList signature algorithm differs from the outer algorithm",
        ));
    }
    let issuer = Name::parse(fields.expect(Tag::SEQUENCE)?)?;
    if issuer.is_empty() {
        return Err(Error::x509("Missing or invalid issuer."));
    }
    let this_update = crl_time(fields.next()?.ok_or(Error::x509("Missing thisUpdate"))?)?;
    let mut next = fields.next()?;
    let next_update = match next {
        Some(time) if Tag::UTC_TIME.matches(time) || Tag::GENERALIZED_TIME.matches(time) => {
            next = fields.next()?;
            Some(crl_time(time)?)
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
        if extensions
            .iter()
            .any(|extension| extension.oid == oids::CRL_NUMBER && extension.critical)
        {
            return Err(Error::x509("CRLNumber must not be critical"));
        }
        next = fields.next()?;
    }
    if next.is_some() {
        return Err(Error::x509("Unexpected TBSCertList field"));
    }
    if version.is_none()
        && (!extensions.is_empty() || revoked.iter().any(|entry| !entry.extensions.is_empty()))
    {
        return Err(Error::x509("CRL extensions require version 2"));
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

const fn implicit_boolean(tlv: Tlv<'_>) -> Result<bool, Error> {
    match (tlv.content(), tlv.mode()) {
        ([0x00], _) => Ok(false),
        ([0xff], _) | ([_], Mode::Ber) => Ok(true),
        _ => Err(Error::x509("Invalid implicit BOOLEAN in CRL extension")),
    }
}

fn reason_code(value: &[u8]) -> Option<u64> {
    enumerated(der::parse(value, Mode::Ber).ok()?)
}
