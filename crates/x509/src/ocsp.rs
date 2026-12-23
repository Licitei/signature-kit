use signature_kit_crypto::hash::Hash;
use signature_kit_der::{self as der, Form, Integer, Mode, Oid, Reader, Tag, Tlv};

use crate::algorithm::{AlgorithmIdentifier, SignatureAlgorithm, aligned_bits};
use crate::certificate::Certificate;
use crate::crl::enumerated;
use crate::error::Error;
use crate::extensions::{Extension, extension_list, octet_content};
use crate::name::Name;
use crate::oids;

#[derive(Clone, Debug, Eq, PartialEq)]
#[non_exhaustive]
pub struct BasicOcspResponse<'data> {
    pub certs: Vec<&'data [u8]>,
    pub produced_at: i64,
    pub raw: &'data [u8],
    pub responder_id: ResponderId<'data>,
    pub response_extensions: Vec<Extension<'data>>,
    pub responses: Vec<SingleResponse<'data>>,
    pub signature: &'data [u8],
    pub signature_algorithm: SignatureAlgorithm,
    pub signature_algorithm_id: AlgorithmIdentifier<'data>,
    pub tbs_response_data: &'data [u8],
    pub version: u64,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[non_exhaustive]
pub struct CertId<'data> {
    pub hash: Option<Hash>,
    pub hash_algorithm: AlgorithmIdentifier<'data>,
    pub issuer_key_hash: &'data [u8],
    pub issuer_name_hash: &'data [u8],
    pub serial: Integer<'data>,
}

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
#[non_exhaustive]
pub enum CertStatus {
    Good,
    Revoked { reason: Option<u64>, time: i64 },
    Unknown,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[non_exhaustive]
pub struct OcspResponse<'data> {
    pub raw: &'data [u8],
    pub response_bytes: Option<ResponseBytes<'data>>,
    pub status: u64,
}

#[derive(Clone, Debug, Eq, PartialEq)]
#[non_exhaustive]
pub enum ResponderId<'data> {
    ByKey(&'data [u8]),
    ByName(Name<'data>),
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[non_exhaustive]
pub struct ResponseBytes<'data> {
    pub response: &'data [u8],
    pub response_type: Oid<'data>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
#[non_exhaustive]
pub struct SingleResponse<'data> {
    pub cert_id: CertId<'data>,
    pub extensions: Vec<Extension<'data>>,
    pub next_update: Option<i64>,
    pub status: CertStatus,
    pub this_update: i64,
}

impl<'data> BasicOcspResponse<'data> {
    #[inline]
    #[must_use]
    pub fn has_critical_response_extension(&self) -> bool {
        self.response_extensions
            .iter()
            .any(|extension| extension.critical)
    }

    /// # Errors
    ///
    /// Returns `malformedEvidence`, carrying the ASN.1 code when the BER layer failed, unless `bytes` is
    /// exactly one RFC 6960 `BasicOCSPResponse`.
    #[inline]
    pub fn parse(bytes: &'data [u8]) -> Result<Self, Error> {
        der::parse(bytes, Mode::Ber)
            .map_err(Error::from)
            .and_then(parse_basic)
            .map_err(Error::evidence)
    }

    #[inline]
    #[must_use]
    pub fn responder_matches(&self, candidate: &Certificate<'_>) -> bool {
        match &self.responder_id {
            ResponderId::ByName(name) => candidate.subject.matches(name),
            ResponderId::ByKey(hash) => candidate.key_hash(Hash::Sha1).as_bytes() == *hash,
        }
    }
}

impl CertId<'_> {
    #[inline]
    #[must_use]
    pub fn matches(&self, certificate: &Certificate<'_>, issuer: &Certificate<'_>) -> bool {
        let Some(hash) = self.hash else {
            return false;
        };
        self.serial == certificate.serial
            && hash.digest(certificate.issuer.raw).as_bytes() == self.issuer_name_hash
            && issuer.key_hash(hash).as_bytes() == self.issuer_key_hash
    }
}

impl<'data> OcspResponse<'data> {
    /// # Errors
    ///
    /// Returns `malformedEvidence` unless `bytes` is exactly one RFC 6960 `OCSPResponse` envelope.
    #[inline]
    pub fn parse(bytes: &'data [u8]) -> Result<Self, Error> {
        der::parse(bytes, Mode::Ber)
            .map_err(Error::from)
            .and_then(parse_envelope)
            .map_err(Error::evidence)
    }
}

impl SingleResponse<'_> {
    #[inline]
    #[must_use]
    pub fn has_critical_extension(&self) -> bool {
        self.extensions.iter().any(|extension| extension.critical)
    }
}

/// # Errors
///
/// Returns `malformedEvidence` when `bytes` is neither a successful `OCSPResponse` carrying an
/// `id-pkix-ocsp-basic` response nor a bare `BasicOCSPResponse`.
#[inline]
pub fn basic_ocsp_evidence(bytes: &[u8]) -> Result<BasicOcspResponse<'_>, Error> {
    let root = der::parse(bytes, Mode::Ber).map_err(|error| Error::from(error).evidence())?;
    let first = Reader::children(root)
        .and_then(|mut fields| fields.next())
        .map_err(|error| Error::from(error).evidence())?;
    if first.is_some_and(|field| Tag::ENUMERATED.matches(field)) {
        let envelope = parse_envelope(root).map_err(Error::evidence)?;
        let body = envelope
            .response_bytes
            .filter(|body| envelope.status == 0 && body.response_type == oids::OCSP_BASIC)
            .ok_or(Error::x509("OCSP response is not a successful basic response").evidence())?;
        return BasicOcspResponse::parse(body.response);
    }
    parse_basic(root).map_err(Error::evidence)
}

fn explicit(tlv: Tlv<'_>) -> Result<Tlv<'_>, Error> {
    let mut inner = Reader::children(tlv)?;
    let value = inner
        .next()?
        .ok_or(Error::x509("Explicit tag has no content"))?;
    inner.finish()?;
    Ok(value)
}

fn generalized(tlv: Tlv<'_>) -> Result<i64, Error> {
    Ok(der::generalized_time(tlv)?.seconds)
}

fn parse_basic(root: Tlv<'_>) -> Result<BasicOcspResponse<'_>, Error> {
    if !Tag::SEQUENCE.matches(root) {
        return Err(Error::x509("BasicOCSPResponse is not a SEQUENCE"));
    }
    let mut outer = Reader::children(root)?;
    let tbs = outer.expect(Tag::SEQUENCE)?;
    let signature_algorithm_id = AlgorithmIdentifier::parse(outer.expect(Tag::SEQUENCE)?)?;
    let signature = aligned_bits(outer.expect(Tag::BIT_STRING)?)?;
    let mut certs = Vec::new();
    if let Some(wrapper) = outer.optional(Tag::context(0, Form::Constructed))? {
        let list = explicit(wrapper)?;
        if !Tag::SEQUENCE.matches(list) {
            return Err(Error::x509("OCSP certs is not a SEQUENCE"));
        }
        let mut entries = Reader::children(list)?;
        while let Some(entry) = entries.next()? {
            certs.push(entry.raw());
        }
    }
    outer.finish()?;
    let mut fields = Reader::children(tbs)?;
    let version = match fields.optional(Tag::context(0, Form::Constructed))? {
        Some(wrapper) => der::integer(explicit(wrapper)?)?.to_u64()?,
        None => 0,
    };
    if version != 0 {
        return Err(Error::x509("OCSP response version must be v1"));
    }
    let responder = fields.next()?.ok_or(Error::x509("Missing ResponderID"))?;
    let responder_id = if Tag::context(1, Form::Constructed).matches(responder) {
        ResponderId::ByName(Name::parse(explicit(responder)?)?)
    } else if Tag::context(2, Form::Constructed).matches(responder) {
        ResponderId::ByKey(octet_content(explicit(responder)?)?)
    } else {
        return Err(Error::x509("Unsupported ResponderID alternative"));
    };
    let produced_at = generalized(fields.expect(Tag::GENERALIZED_TIME)?)?;
    let list = fields.expect(Tag::SEQUENCE)?;
    let mut responses = Vec::new();
    let mut entries = Reader::children(list)?;
    while let Some(entry) = entries.next()? {
        responses.push(parse_single(entry)?);
    }
    let response_extensions = match fields.optional(Tag::context(1, Form::Constructed))? {
        Some(wrapper) => extension_list(explicit(wrapper)?)?,
        None => Vec::new(),
    };
    fields.finish()?;
    Ok(BasicOcspResponse {
        certs,
        produced_at,
        raw: root.raw(),
        responder_id,
        response_extensions,
        responses,
        signature,
        signature_algorithm: SignatureAlgorithm::from_identifier(&signature_algorithm_id)?,
        signature_algorithm_id,
        tbs_response_data: tbs.raw(),
        version,
    })
}

fn parse_cert_id(tlv: Tlv<'_>) -> Result<CertId<'_>, Error> {
    if !Tag::SEQUENCE.matches(tlv) {
        return Err(Error::x509("CertID is not a SEQUENCE"));
    }
    let mut fields = Reader::children(tlv)?;
    let hash_algorithm = AlgorithmIdentifier::parse(fields.expect(Tag::SEQUENCE)?)?;
    let issuer_name_hash = octet_content(fields.expect(Tag::OCTET_STRING)?)?;
    let issuer_key_hash = octet_content(fields.expect(Tag::OCTET_STRING)?)?;
    let serial = der::integer(fields.expect(Tag::INTEGER)?)?;
    fields.finish()?;
    Ok(CertId {
        hash: hash_algorithm.hash(),
        hash_algorithm,
        issuer_key_hash,
        issuer_name_hash,
        serial,
    })
}

fn parse_envelope(root: Tlv<'_>) -> Result<OcspResponse<'_>, Error> {
    if !Tag::SEQUENCE.matches(root) {
        return Err(Error::x509("OCSPResponse is not a SEQUENCE"));
    }
    let mut fields = Reader::children(root)?;
    let status = enumerated(fields.expect(Tag::ENUMERATED)?)
        .ok_or(Error::x509("Invalid OCSPResponseStatus"))?;
    let response_bytes = match fields.optional(Tag::context(0, Form::Constructed))? {
        Some(wrapper) => {
            let body = explicit(wrapper)?;
            if !Tag::SEQUENCE.matches(body) {
                return Err(Error::x509("ResponseBytes is not a SEQUENCE"));
            }
            let mut parts = Reader::children(body)?;
            let response_type = der::oid(parts.expect(Tag::OID)?)?;
            let response = octet_content(parts.expect(Tag::OCTET_STRING)?)?;
            parts.finish()?;
            Some(ResponseBytes {
                response,
                response_type,
            })
        }
        None => None,
    };
    fields.finish()?;
    Ok(OcspResponse {
        raw: root.raw(),
        response_bytes,
        status,
    })
}

fn parse_single(tlv: Tlv<'_>) -> Result<SingleResponse<'_>, Error> {
    if !Tag::SEQUENCE.matches(tlv) {
        return Err(Error::x509("SingleResponse is not a SEQUENCE"));
    }
    let mut fields = Reader::children(tlv)?;
    let cert_id = parse_cert_id(fields.expect(Tag::SEQUENCE)?)?;
    let status = parse_status(fields.next()?.ok_or(Error::x509("Missing certStatus"))?)?;
    let this_update = generalized(fields.expect(Tag::GENERALIZED_TIME)?)?;
    let next_update = match fields.optional(Tag::context(0, Form::Constructed))? {
        Some(wrapper) => Some(generalized(explicit(wrapper)?)?),
        None => None,
    };
    let extensions = match fields.optional(Tag::context(1, Form::Constructed))? {
        Some(wrapper) => extension_list(explicit(wrapper)?)?,
        None => Vec::new(),
    };
    fields.finish()?;
    Ok(SingleResponse {
        cert_id,
        extensions,
        next_update,
        status,
        this_update,
    })
}

fn parse_status(tlv: Tlv<'_>) -> Result<CertStatus, Error> {
    if Tag::context(0, Form::Primitive).matches(tlv) && tlv.content().is_empty() {
        return Ok(CertStatus::Good);
    }
    if Tag::context(2, Form::Primitive).matches(tlv) && tlv.content().is_empty() {
        return Ok(CertStatus::Unknown);
    }
    if Tag::context(1, Form::Constructed).matches(tlv) {
        let mut fields = Reader::children(tlv)?;
        let time = generalized(fields.expect(Tag::GENERALIZED_TIME)?)?;
        let reason = match fields.optional(Tag::context(0, Form::Constructed))? {
            Some(wrapper) => Some(
                enumerated(explicit(wrapper)?).ok_or(Error::x509("Invalid revocationReason"))?,
            ),
            None => None,
        };
        fields.finish()?;
        return Ok(CertStatus::Revoked { reason, time });
    }
    Err(Error::x509("Unsupported CertStatus alternative"))
}
