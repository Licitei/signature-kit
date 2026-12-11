use core::cmp::Ordering;

use signature_kit_der::{Form, Mode, Reason, Tag, Tlv, Writer, parse};

use crate::algorithm::{HashAlgorithm, SignatureAlgorithm};
use crate::error::{Error, ErrorCode};
use crate::oids::{
    CONTENT_TYPE, DATA, ECDSA_SHA256, ECDSA_SHA384, MESSAGE_DIGEST, SIGNATURE_POLICY, SIGNED_DATA,
    SIGNING_CERTIFICATE_V2, SIGNING_TIME, SPURI, TIMESTAMP_TOKEN,
};
use crate::signed_data::{
    children, content_info_fields, der_integer, der_oid, expect, next_child, sequence, unpad,
};
use crate::timestamp::parse_timestamp_token;

const CERTIFICATES: &str = "Failed to read the CMS certificates and signer identity.";
const MALFORMED_CMS: &str = "Failed to parse the CMS SignedData.";
const MALFORMED_TEMPLATE: &str = "The CMS template is malformed.";
const MAX_SIGNATURE_LEN: usize = 0x2000;
const SIGNED_ATTRIBUTES: &str = "Failed to encode the CMS signed attributes.";
const UTC_TIME_END: i64 = 2_524_608_000;
const UTC_TIME_START: i64 = -631_152_000;

pub const ICP_BRASIL_AD_RB_V11: Policy<'static> = Policy {
    hash: &[
        0x44, 0xfc, 0x58, 0x16, 0xeb, 0x2d, 0x70, 0x5d, 0x8c, 0x8f, 0x02, 0x2a, 0x7f, 0x93, 0xb3,
        0xfb, 0x49, 0xed, 0xfa, 0xe1, 0xa7, 0xb9, 0x14, 0x9e, 0xf6, 0xfa, 0xb8, 0x33, 0xe9, 0xbb,
        0x63, 0xf8,
    ],
    hash_algorithm: HashAlgorithm::Sha256,
    oid: "2.16.76.1.7.1.11.1.1",
    uri: "http://politicas.icpbrasil.gov.br/PA_PAdES_AD_RB_v1_1.der",
};

type DerResult<T> = Result<T, signature_kit_der::Error>;

#[derive(Clone, Debug, Eq, PartialEq)]
#[non_exhaustive]
pub struct DetachedRequest<'data> {
    pub certificate: &'data [u8],
    pub chain: &'data [&'data [u8]],
    pub hash: HashAlgorithm,
    pub issuer: &'data [u8],
    pub message_digest: &'data [u8],
    pub policy: Option<Policy<'data>>,
    pub serial: &'data [u8],
    pub signature_algorithm: SignatureAlgorithm,
    pub signature_len: usize,
    pub signing_time: Option<i64>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
#[non_exhaustive]
pub struct DetachedTemplate {
    pub signature_offset: usize,
    pub signed_attributes: Vec<u8>,
    pub template: Vec<u8>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[non_exhaustive]
pub struct Policy<'data> {
    pub hash: &'data [u8],
    pub hash_algorithm: HashAlgorithm,
    pub oid: &'data str,
    pub uri: &'data str,
}

#[derive(Clone, Copy)]
enum Parameters {
    Absent,
    Null,
}

struct SingleSignerParts<'data> {
    is_ecdsa: bool,
    sd_prefix: &'data [u8],
    sig: Tlv<'data>,
    signer_prefix: &'data [u8],
    unsigned: Option<Tlv<'data>>,
}

impl<'data> DetachedRequest<'data> {
    #[inline]
    #[must_use]
    pub const fn new(
        certificate: &'data [u8],
        issuer: &'data [u8],
        serial: &'data [u8],
        hash: HashAlgorithm,
        message_digest: &'data [u8],
        signature_len: usize,
    ) -> Self {
        Self {
            certificate,
            chain: &[],
            hash,
            issuer,
            message_digest,
            policy: None,
            serial,
            signature_algorithm: SignatureAlgorithm::RsaPkcs1v15,
            signature_len,
            signing_time: None,
        }
    }

    #[inline]
    #[must_use]
    pub const fn with_chain(mut self, chain: &'data [&'data [u8]]) -> Self {
        self.chain = chain;
        self
    }

    #[inline]
    #[must_use]
    pub const fn with_policy(mut self, policy: Policy<'data>) -> Self {
        self.policy = Some(policy);
        self
    }

    #[inline]
    #[must_use]
    pub const fn with_signature_algorithm(
        mut self,
        signature_algorithm: SignatureAlgorithm,
    ) -> Self {
        self.signature_algorithm = signature_algorithm;
        self
    }

    #[inline]
    #[must_use]
    pub const fn with_signing_time(mut self, unix_millis: i64) -> Self {
        self.signing_time = Some(unix_millis);
        self
    }
}

impl<'data> Policy<'data> {
    #[inline]
    #[must_use]
    pub const fn new(
        oid: &'data str,
        hash_algorithm: HashAlgorithm,
        hash: &'data [u8],
        uri: &'data str,
    ) -> Self {
        Self {
            hash,
            hash_algorithm,
            oid,
            uri,
        }
    }
}

/// # Errors
///
/// Returns a timestamp error when `tst_token_der` is not a valid RFC 3161 timestamp token, a
/// decode error when `cms_der` is not a single-signer DER CMS `SignedData`, or an encode error
/// when the unsigned attributes cannot be re-encoded.
#[expect(
    clippy::missing_inline_in_public_items,
    reason = "avoid cross-crate duplication in the size-budgeted codecs WASM build"
)]
pub fn attach_signature_timestamp(cms_der: &[u8], tst_token_der: &[u8]) -> Result<Vec<u8>, Error> {
    let _token = parse_timestamp_token(tst_token_der)?;
    let mut attr = Writer::new();
    write_attribute(&mut attr, &TIMESTAMP_TOKEN, tst_token_der);
    let attr_der = attr.finish();
    let parts = split_single_signer(cms_der)
        .map_err(|source| Error::asn1(ErrorCode::Decode, MALFORMED_CMS, source))?;
    reassemble_single_signer(&parts, None, Some(&attr_der))
        .map_err(|source| Error::asn1(ErrorCode::Encode, MALFORMED_CMS, source))
}

/// # Errors
///
/// Returns an unsupported-algorithm error for SHA-1 or mismatched ECDSA hash, a sign error for a
/// message digest of the wrong length or an out-of-range signature length, a decode error for
/// malformed certificate inputs and an encode error when the signed attributes cannot be encoded.
#[expect(
    clippy::missing_inline_in_public_items,
    reason = "avoid cross-crate duplication in the size-budgeted codecs WASM build"
)]
pub fn build_detached(request: &DetachedRequest<'_>) -> Result<DetachedTemplate, Error> {
    if request.hash == HashAlgorithm::Sha1
        || (request.signature_algorithm == SignatureAlgorithm::EcdsaSha256
            && request.hash != HashAlgorithm::Sha256)
        || (request.signature_algorithm == SignatureAlgorithm::EcdsaSha384
            && request.hash != HashAlgorithm::Sha384)
    {
        return Err(Error::new(
            ErrorCode::UnsupportedAlgorithm,
            "The detached CMS signer supports SHA-256, SHA-384 and SHA-512.",
        ));
    }
    if request.message_digest.len() != request.hash.output_len() {
        return Err(Error::new(
            ErrorCode::Sign,
            "The message digest has the wrong length for the selected algorithm.",
        ));
    }
    if request.signature_len > MAX_SIGNATURE_LEN {
        return Err(Error::new(
            ErrorCode::Sign,
            "The signature length is out of range.",
        ));
    }
    let signer = canonical(request.certificate, Tag::SEQUENCE)
        .map_err(|source| Error::asn1(ErrorCode::Decode, CERTIFICATES, source))?;
    let issuer = canonical(request.issuer, Tag::SEQUENCE)
        .map_err(|source| Error::asn1(ErrorCode::Decode, CERTIFICATES, source))?;
    let serial = canonical(request.serial, Tag::INTEGER)
        .map_err(|source| Error::asn1(ErrorCode::Decode, CERTIFICATES, source))?;
    let mut certificates = Vec::with_capacity(request.chain.len().saturating_add(1));
    certificates.push(signer.clone());
    for certificate in request.chain {
        let encoded = canonical(certificate, Tag::SEQUENCE)
            .map_err(|source| Error::asn1(ErrorCode::Decode, CERTIFICATES, source))?;
        let index = certificates
            .partition_point(|existing: &Vec<u8>| compare_der(existing, &encoded).is_le());
        certificates.insert(index, encoded);
    }
    let certificate_hash = HashAlgorithm::Sha256.digest(&signer);
    let signed_attributes =
        signed_attributes(request, certificate_hash.as_bytes(), &issuer, &serial)
            .map_err(|source| Error::asn1(ErrorCode::Encode, SIGNED_ATTRIBUTES, source))?;
    let attributes_content = parse(&signed_attributes, Mode::Der)
        .map_err(|source| Error::asn1(ErrorCode::Encode, SIGNED_ATTRIBUTES, source))?
        .content();
    let mut digest_writer = Writer::new();
    write_oid_sequence(&mut digest_writer, request.hash.oid(), Parameters::Absent);
    let digest_alg = digest_writer.finish();
    let mut sid_body = Vec::with_capacity(issuer.len().saturating_add(serial.len()));
    sid_body.extend_from_slice(&issuer);
    sid_body.extend_from_slice(&serial);

    let mut signer_body = Writer::new();
    signer_body.integer_u64(1);
    signer_body.primitive(Tag::SEQUENCE, &sid_body);
    signer_body.raw(&digest_alg);
    signer_body.primitive(Tag::context(0, Form::Constructed), attributes_content);
    write_oid_sequence(
        &mut signer_body,
        request.signature_algorithm.oid(),
        if request.signature_algorithm == SignatureAlgorithm::RsaPkcs1v15 {
            Parameters::Null
        } else {
            Parameters::Absent
        },
    );
    signer_body.octet_string(&vec![0; request.signature_len]);
    let signer_info = wrap(Tag::SEQUENCE, &signer_body.finish());

    let mut certs_body = Vec::new();
    for certificate in &certificates {
        certs_body.extend_from_slice(certificate);
    }
    let mut envelope_body = Writer::new();
    envelope_body.integer_u64(1);
    envelope_body.primitive(Tag::SET, &digest_alg);
    write_oid_sequence(&mut envelope_body, &DATA, Parameters::Absent);
    envelope_body.primitive(Tag::context(0, Form::Constructed), &certs_body);
    envelope_body.primitive(Tag::SET, &signer_info);

    let template = wrap_content_info(&wrap(Tag::SEQUENCE, &envelope_body.finish()));
    let signature_offset = template
        .len()
        .checked_sub(request.signature_len)
        .ok_or(Error::new(
            ErrorCode::Encode,
            "Failed to encode CMS SignedData.",
        ))?;
    Ok(DetachedTemplate {
        signature_offset,
        signed_attributes,
        template,
    })
}

/// # Errors
///
/// Returns a decode error when `template` is not a detached template and a sign error when the
/// signature length differs from the reserved RSA signature or the ECDSA signature is invalid DER.
#[expect(
    clippy::missing_inline_in_public_items,
    reason = "avoid cross-crate duplication in the size-budgeted codecs WASM build"
)]
pub fn finish(template: &[u8], signature: &[u8]) -> Result<Vec<u8>, Error> {
    let parts = template_parts(template)?;
    let reserved_len = parts.sig.content().len();
    if parts.is_ecdsa {
        if signature.is_empty() || signature.len() > MAX_SIGNATURE_LEN {
            return Err(Error::new(
                ErrorCode::Sign,
                "The signature length is out of range.",
            ));
        }
        validate_ecdsa_der_signature(signature)?;
        if signature.len() != reserved_len {
            return reassemble_single_signer(&parts, Some(signature), None)
                .map_err(|source| Error::asn1(ErrorCode::Encode, MALFORMED_CMS, source));
        }
    }
    let offset = template
        .len()
        .checked_sub(reserved_len)
        .ok_or(Error::new(ErrorCode::Decode, MALFORMED_TEMPLATE))?;
    let mut cms = template.to_vec();
    match cms.get_mut(offset..) {
        Some(slot) if slot.len() == signature.len() => {
            slot.copy_from_slice(signature);
            Ok(cms)
        }
        _ => Err(Error::new(
            ErrorCode::Sign,
            "The signature length does not match the CMS signer key.",
        )),
    }
}

/// # Errors
///
/// Returns a decode error when `template` is not a detached template.
#[expect(
    clippy::missing_inline_in_public_items,
    reason = "avoid cross-crate duplication in the size-budgeted codecs WASM build"
)]
pub fn matches_template(template: &[u8], cms: &[u8]) -> Result<bool, Error> {
    let parts = template_parts(template)?;
    let offset = template
        .len()
        .checked_sub(parts.sig.content().len())
        .ok_or(Error::new(ErrorCode::Decode, MALFORMED_TEMPLATE))?;
    if cms.len() >= template.len()
        && cms.get(..offset) == template.get(..offset)
        && cms
            .get(template.len()..)
            .is_some_and(|tail| tail.iter().all(|byte| *byte == 0))
    {
        return Ok(true);
    }
    if !parts.is_ecdsa {
        return Ok(false);
    }
    let Ok(unpadded) = unpad(cms) else {
        return Ok(false);
    };
    let Ok(actual) = split_single_signer(unpadded) else {
        return Ok(false);
    };
    let signature = actual.sig.content();
    if actual.unsigned.is_some() || signature.is_empty() || signature.len() > MAX_SIGNATURE_LEN {
        return Ok(false);
    }
    let Ok(rebuilt) = reassemble_single_signer(&parts, Some(signature), None) else {
        return Ok(false);
    };
    Ok(rebuilt.as_slice() == unpadded)
}

fn canonical(bytes: &[u8], tag: Tag) -> DerResult<Vec<u8>> {
    let tlv = parse(bytes, Mode::Ber)?;
    if !tag.matches(tlv) {
        return Err(Reason::UnexpectedTag.into());
    }
    let mut writer = Writer::new();
    write_canonical(&mut writer, tlv)?;
    Ok(writer.finish())
}

fn check_ecdsa_der(signature: &[u8]) -> DerResult<bool> {
    let tlv = parse(signature, Mode::Der)?;
    let mut fields = sequence(tlv)?;
    let first = der_integer(expect(&mut fields, Tag::INTEGER)?)?;
    let second = der_integer(expect(&mut fields, Tag::INTEGER)?)?;
    fields.finish()?;
    Ok(!first.is_negative()
        && !second.is_negative()
        && first.bytes().iter().any(|byte| *byte != 0)
        && second.bytes().iter().any(|byte| *byte != 0))
}

fn compare_der(left: &[u8], right: &[u8]) -> Ordering {
    let length = left.len().max(right.len());
    for index in 0..length {
        let byte_left = left.get(index).copied().unwrap_or_default();
        let byte_right = right.get(index).copied().unwrap_or_default();
        let ordering = byte_left.cmp(&byte_right);
        if ordering.is_ne() {
            return ordering;
        }
    }
    Ordering::Equal
}

fn policy_value(policy: Policy<'_>) -> DerResult<Vec<u8>> {
    let mut hash_body = Writer::new();
    write_oid_sequence(
        &mut hash_body,
        policy.hash_algorithm.oid(),
        Parameters::Absent,
    );
    hash_body.octet_string(policy.hash);

    let mut qual_body = Writer::new();
    qual_body.oid(&SPURI);
    qual_body.primitive(Tag::IA5_STRING, policy.uri.as_bytes());
    let qualifier = wrap(Tag::SEQUENCE, &qual_body.finish());

    let mut value = Writer::new();
    value.oid_str(policy.oid)?;
    value.primitive(Tag::SEQUENCE, &hash_body.finish());
    value.primitive(Tag::SEQUENCE, &qualifier);
    Ok(wrap(Tag::SEQUENCE, &value.finish()))
}

#[inline(never)]
fn reassemble_single_signer(
    parts: &SingleSignerParts<'_>,
    new_signature: Option<&[u8]>,
    append_unsigned: Option<&[u8]>,
) -> DerResult<Vec<u8>> {
    let mut signer_body = Writer::new();
    signer_body.raw(parts.signer_prefix);
    if let Some(replacement) = new_signature {
        signer_body.octet_string(replacement);
    } else {
        signer_body.raw(parts.sig.raw());
    }
    if let Some(extra) = append_unsigned {
        let mut combined = Vec::new();
        if let Some(existing) = parts.unsigned {
            combined.extend_from_slice(existing.content());
        }
        combined.extend_from_slice(extra);
        let set_der = wrap_set(&combined);
        let sorted = parse(&set_der, Mode::Der)?.content();
        signer_body.primitive(Tag::context(1, Form::Constructed), sorted);
    } else if let Some(existing) = parts.unsigned {
        signer_body.raw(existing.raw());
    }

    let mut envelope_body = Writer::new();
    envelope_body.raw(parts.sd_prefix);
    envelope_body.primitive(Tag::SET, &wrap(Tag::SEQUENCE, &signer_body.finish()));
    Ok(wrap_content_info(&wrap(
        Tag::SEQUENCE,
        &envelope_body.finish(),
    )))
}

fn signed_attributes(
    request: &DetachedRequest<'_>,
    certificate_hash: &[u8],
    issuer: &[u8],
    serial: &[u8],
) -> DerResult<Vec<u8>> {
    let mut data_oid = Writer::new();
    data_oid.oid(&DATA);
    let mut digest_octets = Writer::new();
    digest_octets.octet_string(request.message_digest);

    let dir_name = wrap(Tag::context(4, Form::Constructed), issuer);
    let general_names = wrap(Tag::SEQUENCE, &dir_name);
    let mut issuer_serial = Writer::new();
    issuer_serial.raw(&general_names);
    issuer_serial.raw(serial);
    let mut cert_id = Writer::new();
    cert_id.octet_string(certificate_hash);
    cert_id.primitive(Tag::SEQUENCE, &issuer_serial.finish());
    let ess_value = wrap(
        Tag::SEQUENCE,
        &wrap(Tag::SEQUENCE, &wrap(Tag::SEQUENCE, &cert_id.finish())),
    );

    let mut items = Writer::new();
    write_attribute(&mut items, &CONTENT_TYPE, &data_oid.finish());
    write_attribute(&mut items, &MESSAGE_DIGEST, &digest_octets.finish());
    write_attribute(&mut items, &SIGNING_CERTIFICATE_V2, &ess_value);
    if let Some(policy) = request.policy {
        write_attribute(&mut items, &SIGNATURE_POLICY, &policy_value(policy)?);
    }
    if let Some(unix_millis) = request.signing_time {
        let mut time_writer = Writer::new();
        signing_time(&mut time_writer, unix_millis)?;
        write_attribute(&mut items, &SIGNING_TIME, &time_writer.finish());
    }
    Ok(wrap_set(&items.finish()))
}

fn signing_time(writer: &mut Writer, unix_millis: i64) -> DerResult<()> {
    let seconds = unix_millis.div_euclid(1_000);
    if (UTC_TIME_START..UTC_TIME_END).contains(&seconds) {
        writer.utc_time(seconds)
    } else {
        let millis = u16::try_from(unix_millis.rem_euclid(1_000))
            .map_err(|_overflow| Reason::TimeOutOfRange)?;
        writer.generalized_time(seconds, millis)
    }
}

#[inline(never)]
fn split_single_signer(cms_der: &[u8]) -> DerResult<SingleSignerParts<'_>> {
    let (content_type, signed_data_tlv) = content_info_fields(parse(cms_der, Mode::Der)?)?;
    if content_type != SIGNED_DATA || !Tag::SEQUENCE.matches(signed_data_tlv) {
        return Err(Reason::UnexpectedTag.into());
    }
    let sd_content = signed_data_tlv.content();
    let mut sd_fields = children(signed_data_tlv)?;
    let mut signers_tlv = None;
    let mut count = 0_usize;
    while let Some(child) = next_child(&mut sd_fields)? {
        signers_tlv = Some(child);
        count = count.saturating_add(1);
    }
    let signers_elem = signers_tlv.ok_or(Reason::MissingElement)?;
    if !Tag::SET.matches(signers_elem) || count < 4 {
        return Err(Reason::UnexpectedTag.into());
    }
    let sd_prefix_len = sd_content
        .len()
        .checked_sub(signers_elem.raw().len())
        .ok_or(Reason::UnexpectedTag)?;
    let sd_prefix = sd_content
        .get(..sd_prefix_len)
        .ok_or(Reason::UnexpectedTag)?;

    let mut signers = children(signers_elem)?;
    let single_signer = next_child(&mut signers)?.ok_or(Reason::MissingElement)?;
    signers.finish()?;
    let signer_content = single_signer.content();
    let mut fields = sequence(single_signer)?;
    let mut sig_tlv = None;
    let mut prev_tlv = None;
    let mut unsigned_tlv = None;
    let mut signer_prefix_len = 0_usize;
    while let Some(field) = next_child(&mut fields)? {
        if sig_tlv.is_none() {
            if Tag::OCTET_STRING.matches(field) {
                sig_tlv = Some(field);
            } else {
                prev_tlv = Some(field);
                signer_prefix_len = signer_prefix_len.saturating_add(field.raw().len());
            }
        } else if unsigned_tlv.is_none() && Tag::context(1, Form::Constructed).matches(field) {
            unsigned_tlv = Some(field);
        } else {
            return Err(Reason::UnexpectedTag.into());
        }
    }
    let sig = sig_tlv.ok_or(Reason::MissingElement)?;
    let sig_alg_oid = der_oid(expect(
        &mut sequence(prev_tlv.ok_or(Reason::MissingElement)?)?,
        Tag::OID,
    )?)?;
    let is_ecdsa = sig_alg_oid == ECDSA_SHA256 || sig_alg_oid == ECDSA_SHA384;
    let signer_prefix = signer_content
        .get(..signer_prefix_len)
        .ok_or(Reason::UnexpectedTag)?;
    Ok(SingleSignerParts {
        is_ecdsa,
        sd_prefix,
        sig,
        signer_prefix,
        unsigned: unsigned_tlv,
    })
}

#[inline(never)]
fn template_parts(template: &[u8]) -> Result<SingleSignerParts<'_>, Error> {
    let parts = split_single_signer(template)
        .map_err(|source| Error::asn1(ErrorCode::Decode, MALFORMED_TEMPLATE, source))?;
    if parts.unsigned.is_none()
        && parts.sig.content().iter().all(|byte| *byte == 0)
        && template.ends_with(parts.sig.raw())
    {
        Ok(parts)
    } else {
        Err(Error::new(ErrorCode::Decode, MALFORMED_TEMPLATE))
    }
}

#[inline(never)]
fn validate_ecdsa_der_signature(signature: &[u8]) -> Result<(), Error> {
    const INVALID: &str = "Invalid ECDSA signature.";
    let valid = check_ecdsa_der(signature)
        .map_err(|source| Error::asn1(ErrorCode::Sign, INVALID, source))?;
    if valid {
        Ok(())
    } else {
        Err(Error::new(ErrorCode::Sign, INVALID))
    }
}

fn wrap(tag: Tag, content: &[u8]) -> Vec<u8> {
    let mut writer = Writer::new();
    writer.primitive(tag, content);
    writer.finish()
}

fn wrap_content_info(signed_data_der: &[u8]) -> Vec<u8> {
    let mut inner = Writer::new();
    inner.oid(&SIGNED_DATA);
    inner.primitive(Tag::context(0, Form::Constructed), signed_data_der);
    wrap(Tag::SEQUENCE, &inner.finish())
}

#[inline(never)]
fn wrap_set(content: &[u8]) -> Vec<u8> {
    let mut writer = Writer::new();
    writer.set(|set| set.raw(content));
    writer.finish()
}

#[inline(never)]
fn write_attribute(writer: &mut Writer, kind: &[u8], value: &[u8]) {
    let mut inner = Writer::new();
    inner.oid(kind);
    inner.primitive(Tag::SET, value);
    writer.primitive(Tag::SEQUENCE, &inner.finish());
}

fn write_canonical(writer: &mut Writer, tlv: Tlv<'_>) -> DerResult<()> {
    if tlv.form() == Form::Primitive {
        writer.primitive(tlv.tag(), tlv.content());
        return Ok(());
    }
    let mut elems = children(tlv)?;
    let mut body = Writer::new();
    while let Some(child) = next_child(&mut elems)? {
        write_canonical(&mut body, child)?;
    }
    let inner = body.finish();
    if tlv.tag() == Tag::SET {
        writer.raw(&wrap_set(&inner));
    } else {
        writer.primitive(tlv.tag(), &inner);
    }
    Ok(())
}

#[inline(never)]
fn write_oid_sequence(writer: &mut Writer, encoded_oid: &[u8], parameters: Parameters) {
    let mut inner = Writer::new();
    inner.oid(encoded_oid);
    if matches!(parameters, Parameters::Null) {
        inner.null();
    }
    writer.primitive(Tag::SEQUENCE, &inner.finish());
}

#[cfg(test)]
mod tests {
    use core::cmp::Ordering;

    use super::compare_der;

    #[test]
    fn compare_der_pads_with_zeros_like_the_typescript_sort() {
        assert_eq!(compare_der(&[1, 2], &[1, 2, 0]), Ordering::Equal);
        assert_eq!(compare_der(&[1, 2], &[1, 2, 1]), Ordering::Less);
        assert_eq!(compare_der(&[2], &[1, 9]), Ordering::Greater);
    }
}
