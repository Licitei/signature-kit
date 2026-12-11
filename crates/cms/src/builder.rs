use core::cmp::Ordering;

use signature_kit_der::{Form, Mode, Reader, Tag, Tlv, Writer, parse};

use crate::algorithm::HashAlgorithm;
use crate::error::{Error, ErrorCode};
use crate::oids::{
    CONTENT_TYPE, DATA, MESSAGE_DIGEST, RSA_ENCRYPTION, SIGNATURE_POLICY, SIGNED_DATA,
    SIGNING_CERTIFICATE_V2, SIGNING_TIME, SPURI,
};
use crate::signed_data::parse_content_info;

const CERTIFICATES: &str = "Failed to read the CMS certificates and signer identity.";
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
/// Returns an unsupported-algorithm error for SHA-1, a sign error for a message digest of the wrong
/// length or an out-of-range signature length, a decode error for malformed certificate inputs and
/// an encode error when the signed attributes cannot be encoded.
#[inline]
pub fn build_detached(request: &DetachedRequest<'_>) -> Result<DetachedTemplate, Error> {
    if request.hash == HashAlgorithm::Sha1 {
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
    let mut writer = Writer::new();
    writer.sequence(|content_info| {
        content_info.oid(&SIGNED_DATA);
        content_info.context(0, Form::Constructed, |explicit| {
            explicit.sequence(|signed| {
                signed.integer_u64(1);
                signed.set(|digests| digests.sequence(|digest| digest.oid(request.hash.oid())));
                signed.sequence(|encapsulated| encapsulated.oid(&DATA));
                signed.context(0, Form::Constructed, |set| {
                    for certificate in &certificates {
                        set.raw(certificate);
                    }
                });
                signed.set(|signers| {
                    signers.sequence(|signer_info| {
                        signer_info.integer_u64(1);
                        signer_info.sequence(|sid| {
                            sid.raw(&issuer);
                            sid.raw(&serial);
                        });
                        signer_info.sequence(|digest| digest.oid(request.hash.oid()));
                        signer_info.context(0, Form::Constructed, |attributes| {
                            attributes.raw(attributes_content);
                        });
                        signer_info.sequence(|algorithm| {
                            algorithm.oid(&RSA_ENCRYPTION);
                            algorithm.null();
                        });
                        signer_info.octet_string(&vec![0; request.signature_len]);
                    });
                });
            });
        });
    });
    let template = writer.finish();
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
/// signature length differs from the reserved signature.
#[inline]
pub fn finish(template: &[u8], signature: &[u8]) -> Result<Vec<u8>, Error> {
    let offset = signature_offset(template)?;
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
#[inline]
pub fn matches_template(template: &[u8], cms: &[u8]) -> Result<bool, Error> {
    let offset = signature_offset(template)?;
    Ok(cms.len() >= template.len()
        && cms.get(..offset) == template.get(..offset)
        && cms
            .get(template.len()..)
            .is_some_and(|tail| tail.iter().all(|byte| *byte == 0)))
}

fn attribute<F>(writer: &mut Writer, kind: &[u8], value: F) -> DerResult<()>
where
    F: FnOnce(&mut Writer) -> DerResult<()>,
{
    writer.sequence(|entry| {
        entry.oid(kind);
        entry.set(value)
    })
}

fn canonical(bytes: &[u8], tag: Tag) -> DerResult<Vec<u8>> {
    let tlv = parse(bytes, Mode::Ber)?;
    if !tag.matches(tlv) {
        return Err(signature_kit_der::Reason::UnexpectedTag.into());
    }
    let mut writer = Writer::new();
    write_canonical(&mut writer, tlv)?;
    Ok(writer.finish())
}

fn compare_der(left: &[u8], right: &[u8]) -> Ordering {
    let length = left.len().max(right.len());
    (0..length)
        .map(|index| {
            let byte_left = left.get(index).copied().unwrap_or_default();
            let byte_right = right.get(index).copied().unwrap_or_default();
            byte_left.cmp(&byte_right)
        })
        .find(|ordering| ordering.is_ne())
        .unwrap_or(Ordering::Equal)
}

fn policy_value(writer: &mut Writer, policy: Policy<'_>) -> DerResult<()> {
    writer.sequence(|value| {
        value.oid_str(policy.oid)?;
        value.sequence(|hash| {
            hash.sequence(|algorithm| algorithm.oid(policy.hash_algorithm.oid()));
            hash.octet_string(policy.hash);
        });
        value.sequence(|qualifiers| {
            qualifiers.sequence(|qualifier| {
                qualifier.oid(&SPURI);
                qualifier.primitive(Tag::IA5_STRING, policy.uri.as_bytes());
            });
        });
        Ok(())
    })
}

fn signature_offset(template: &[u8]) -> Result<usize, Error> {
    const MALFORMED: &str = "The CMS template is malformed.";
    let signed = parse_content_info(template, Mode::Der).map_err(|error| Error {
        reason: MALFORMED,
        ..error
    })?;
    let reserved = &signed.single_signer()?.signature;
    let mut writer = Writer::new();
    writer.octet_string(reserved);
    let field = writer.finish();
    if reserved.iter().all(|byte| *byte == 0) && template.ends_with(&field) {
        template
            .len()
            .checked_sub(reserved.len())
            .ok_or(Error::new(ErrorCode::Decode, MALFORMED))
    } else {
        Err(Error::new(ErrorCode::Decode, MALFORMED))
    }
}

fn signed_attributes(
    request: &DetachedRequest<'_>,
    certificate_hash: &[u8],
    issuer: &[u8],
    serial: &[u8],
) -> DerResult<Vec<u8>> {
    let mut writer = Writer::new();
    writer.set(|set| -> DerResult<()> {
        attribute(set, &CONTENT_TYPE, |value| {
            value.oid(&DATA);
            Ok(())
        })?;
        attribute(set, &MESSAGE_DIGEST, |value| {
            value.octet_string(request.message_digest);
            Ok(())
        })?;
        attribute(set, &SIGNING_CERTIFICATE_V2, |value| {
            let mut dir_name = Writer::new();
            dir_name.primitive(Tag::context(4, Form::Constructed), issuer);
            let mut general_names = Writer::new();
            general_names.primitive(Tag::SEQUENCE, &dir_name.finish());
            let mut issuer_serial = Writer::new();
            issuer_serial.raw(&general_names.finish());
            issuer_serial.raw(serial);
            let mut cert_id = Writer::new();
            cert_id.octet_string(certificate_hash);
            cert_id.primitive(Tag::SEQUENCE, &issuer_serial.finish());
            let mut entry = Writer::new();
            entry.primitive(Tag::SEQUENCE, &cert_id.finish());
            let mut certs = Writer::new();
            certs.primitive(Tag::SEQUENCE, &entry.finish());
            value.primitive(Tag::SEQUENCE, &certs.finish());
            Ok(())
        })?;
        if let Some(policy) = request.policy {
            attribute(set, &SIGNATURE_POLICY, |value| policy_value(value, policy))?;
        }
        if let Some(unix_millis) = request.signing_time {
            attribute(set, &SIGNING_TIME, |value| signing_time(value, unix_millis))?;
        }
        Ok(())
    })?;
    Ok(writer.finish())
}

fn signing_time(writer: &mut Writer, unix_millis: i64) -> DerResult<()> {
    let seconds = unix_millis.div_euclid(1_000);
    if (UTC_TIME_START..UTC_TIME_END).contains(&seconds) {
        writer.utc_time(seconds)
    } else {
        let millis = u16::try_from(unix_millis.rem_euclid(1_000))
            .map_err(|_overflow| signature_kit_der::Reason::TimeOutOfRange)?;
        writer.generalized_time(seconds, millis)
    }
}

fn write_canonical(writer: &mut Writer, tlv: Tlv<'_>) -> DerResult<()> {
    if tlv.form() == Form::Primitive {
        writer.primitive(tlv.tag(), tlv.content());
        return Ok(());
    }
    let mut children = Reader::children(tlv)?;
    let body = |inner: &mut Writer| -> DerResult<()> {
        while let Some(child) = children.next()? {
            write_canonical(inner, child)?;
        }
        Ok(())
    };
    if tlv.tag() == Tag::SET {
        writer.set(body)
    } else {
        writer.constructed(tlv.tag(), body)
    }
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
