use alloc::borrow::Cow;

use signature_kit_cms::{
    self as cms, EssCertificateHash, IssuerSerial, SignedData, SignerIdentifier, SignerInfo,
    SigningCertificate,
};
use signature_kit_crypto::encode_hex;
use signature_kit_crypto::hash::Hash;
use signature_kit_der::{self as der, Mode};
use signature_kit_x509::path::{self, Link, Path};
use signature_kit_x509::{
    AlgorithmIdentifier, Certificate, Curve, Name, PublicKey, SignatureAlgorithm,
    SubjectPublicKeyInfo, ecdsa_signature_to_raw, oids,
};

use crate::codecs::{Fail, Input, Output, hash_code};

const FLAG_INSPECT: u32 = 1;
const MAX_MATCHING_SIGNERS: usize = 32;
const FLAG_TIMESTAMP: u32 = 2;
const PATH_FAILED: u32 = 2;
const PATH_SKIPPED: u32 = 0;
const PATH_VALID: u32 = 1;
const SCHEME_ECDSA: u32 = 3;
const SCHEME_PSS: u32 = 2;
const SCHEME_RSA: u32 = 1;
const SCHEME_UNSUPPORTED: u32 = 0;
const SIGNATURE_POLICY: [u8; 11] = [
    0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x09, 0x10, 0x02, 0x0f,
];

#[derive(Debug)]
struct Request<'data> {
    at: i64,
    flags: u32,
    roots: Vec<&'data [u8]>,
    signer: usize,
}

pub(crate) fn signature_check(
    out: &mut Output,
    algorithm: SignatureAlgorithm,
    spki: &[u8],
    signature: &[u8],
    data: Option<&[u8]>,
) {
    let key = der::parse(spki, Mode::Der)
        .ok()
        .and_then(|tlv| SubjectPublicKeyInfo::parse(tlv).ok())
        .map(|parsed| parsed.key);
    let (mut kind, hash, parameter, salt) = scheme(algorithm, key);
    let converted = match key {
        Some(PublicKey::Ec { curve }) if kind == SCHEME_ECDSA => {
            ecdsa_signature_to_raw(signature, curve).map_or(Cow::Borrowed(signature), Cow::Owned)
        }
        Some(_) | None => Cow::Borrowed(signature),
    };
    if kind == SCHEME_ECDSA && matches!(converted, Cow::Borrowed(_)) {
        kind = SCHEME_UNSUPPORTED;
    }
    out.u32(kind);
    out.u32(hash);
    out.u32(parameter);
    out.u32(salt);
    out.bytes(spki);
    out.bytes(&converted);
    out.optional_bytes(data);
}

fn scheme(algorithm: SignatureAlgorithm, key: Option<PublicKey>) -> (u32, u32, u32, u32) {
    match (algorithm, key) {
        (SignatureAlgorithm::RsaPkcs1(hash), Some(PublicKey::Rsa { modulus_bits })) => {
            (SCHEME_RSA, hash_code(hash), modulus_bits, 0)
        }
        (
            SignatureAlgorithm::RsaPss {
                hash,
                mgf_hash,
                salt_len,
            },
            Some(PublicKey::Rsa { modulus_bits }),
        ) if hash == mgf_hash => (
            SCHEME_PSS,
            hash_code(hash),
            modulus_bits,
            u32::from(salt_len),
        ),
        (SignatureAlgorithm::Ecdsa(hash), Some(PublicKey::Ec { curve })) => {
            (SCHEME_ECDSA, hash_code(hash), curve_code(curve), 0)
        }
        _ => (SCHEME_UNSUPPORTED, 0, 0, 0),
    }
}

const fn curve_code(curve: Curve) -> u32 {
    match curve {
        Curve::P256 => 1,
        Curve::P384 => 2,
        Curve::P521 => 3,
        _ => 0,
    }
}

fn signer_algorithm(signer: &SignerInfo<'_>, digest: Option<Hash>) -> SignatureAlgorithm {
    let oid = signer.signature_algorithm;
    let Some(hash) = digest else {
        return SignatureAlgorithm::Unsupported;
    };
    if oid == oids::RSA_ENCRYPTION {
        return SignatureAlgorithm::RsaPkcs1(hash);
    }
    if oid == oids::EC_PUBLIC_KEY {
        return SignatureAlgorithm::Ecdsa(hash);
    }
    let mut inner = der::Writer::new();
    inner.oid(oid.as_bytes());
    if let Some(parameters) = signer.signature_parameters {
        inner.raw(parameters);
    }
    let mut writer = der::Writer::new();
    writer.primitive(der::Tag::SEQUENCE, &inner.finish());
    let encoded = writer.finish();
    der::parse(&encoded, Mode::Der)
        .ok()
        .and_then(|tlv| AlgorithmIdentifier::parse(tlv).ok())
        .and_then(|identifier| SignatureAlgorithm::from_identifier(&identifier).ok())
        .filter(|algorithm| {
            matches!(*algorithm, SignatureAlgorithm::RsaPkcs1(own)
                | SignatureAlgorithm::Ecdsa(own)
                | SignatureAlgorithm::RsaPss { hash: own, .. } if own == hash)
        })
        .unwrap_or(SignatureAlgorithm::Unsupported)
}

fn identifies(identity: IssuerSerial<'_>, certificate: &Certificate<'_>) -> bool {
    certificate.serial == identity.serial
        && (certificate.issuer.raw == identity.issuer
            || der::parse(identity.issuer, Mode::Ber)
                .ok()
                .and_then(|tlv| Name::parse(tlv).ok())
                .is_some_and(|name| certificate.issuer.matches(&name)))
}

fn binds(binding: &EssCertificateHash<'_>, certificate: &Certificate<'_>) -> bool {
    binding.matches(certificate.raw)
        && binding
            .issuer_serial
            .is_none_or(|identity| identifies(identity, certificate))
}

fn matches_sid(signer: &SignerInfo<'_>, certificate: &Certificate<'_>) -> bool {
    match &signer.sid {
        SignerIdentifier::IssuerAndSerial(identity) => identifies(*identity, certificate),
        SignerIdentifier::SubjectKeyIdentifier(identifier) => {
            certificate.extensions.subject_key_identifier.map_or_else(
                || Hash::Sha1.digest(certificate.spki.key_bits).as_bytes() == identifier.as_ref(),
                |own| own == identifier.as_ref(),
            )
        }
        _ => false,
    }
}

fn find_signers<'set, 'data>(
    signer: &SignerInfo<'_>,
    certificates: &'set [Certificate<'data>],
    ess: Option<&EssCertificateHash<'_>>,
) -> Vec<&'set Certificate<'data>> {
    let mut exact: Vec<&'set Certificate<'data>> = Vec::new();
    let mut folded = Vec::new();
    for certificate in certificates {
        if !matches_sid(signer, certificate) {
            continue;
        }
        if ess.is_some_and(|binding| binds(binding, certificate)) {
            return vec![certificate];
        }
        let recased = matches!(&signer.sid, SignerIdentifier::IssuerAndSerial(identity)
            if certificate.issuer.raw != identity.issuer);
        let group = if recased { &mut folded } else { &mut exact };
        if group.len() <= MAX_MATCHING_SIGNERS
            && !group.iter().any(|known| known.raw == certificate.raw)
        {
            group.push(certificate);
        }
    }
    exact.append(&mut folded);
    exact
}

fn attributes(out: &mut Output, signer: &SignerInfo<'_>) -> Result<(), Fail> {
    let list = signer
        .signed_attributes
        .as_ref()
        .map_or(&[][..], |signed| signed.attributes.as_slice());
    out.u32(u32::try_from(list.len()).unwrap_or(u32::MAX));
    for attribute in list {
        let found = attribute.value_oids()?;
        let policy = if attribute.oid == SIGNATURE_POLICY {
            attribute.signature_policy_id()?.map(|oid| oid.to_string())
        } else {
            None
        };
        out.text(&attribute.oid.to_string());
        out.u32(u32::try_from(found.len()).unwrap_or(u32::MAX));
        for oid in &found {
            out.text(&oid.to_string());
        }
        out.optional_text(policy.as_deref());
    }
    Ok(())
}

fn chain(
    out: &mut Output,
    leaf: Option<&Certificate<'_>>,
    candidates: &[Certificate<'_>],
    request: &Request<'_>,
) -> Result<(), Fail> {
    let (code, reason) = if request.flags & FLAG_TIMESTAMP != 0 {
        (
            "cms.TIMESTAMP_ERROR",
            "Failed to parse a TSA trusted root DER.",
        )
    } else {
        ("cms.DECODE_ERROR", "Failed to parse a trusted root DER.")
    };
    let mut roots = Vec::with_capacity(request.roots.len());
    for root in &request.roots {
        roots.push(
            Certificate::parse(root)
                .map_err(|error| Fail::new(code, reason).with_asn1(error.asn1))?,
        );
    }
    let Some(certificate) = leaf.filter(|_| !roots.is_empty()) else {
        out.u32(PATH_SKIPPED);
        return Ok(());
    };
    let usage = if request.flags & FLAG_TIMESTAMP != 0 {
        path::LeafUsage::TimeStamping
    } else {
        path::LeafUsage::DocumentSigning
    };
    match path::paths(certificate, candidates, &roots, request.at, usage) {
        Ok(paths) => {
            out.u32(PATH_VALID);
            out.u32(u32::from(paths.complete));
            out.list(&paths.found, |writer, path| {
                path_section(writer, path, certificate, candidates, &roots);
            });
        }
        Err(error) => {
            out.u32(PATH_FAILED);
            out.text(error.code());
        }
    }
    Ok(())
}

fn path_section(
    out: &mut Output,
    path: &Path<'_>,
    leaf: &Certificate<'_>,
    candidates: &[Certificate<'_>],
    roots: &[Certificate<'_>],
) {
    let links: Vec<&[u8]> = path
        .chain
        .iter()
        .filter_map(|link| match *link {
            Link::Leaf => Some(leaf.raw),
            Link::Candidate(index) => candidates.get(index).map(|entry| entry.raw),
            Link::Root(index) => roots.get(index).map(|entry| entry.raw),
            _ => None,
        })
        .collect();
    out.bytes_list(&links);
    out.list(&path.checks, |writer, check| {
        signature_check(
            writer,
            check.algorithm,
            check.issuer_spki,
            check.signature,
            Some(check.tbs),
        );
    });
}

fn signer_section(
    out: &mut Output,
    envelope: &SignedData<'_>,
    signer: &SignerInfo<'_>,
    certificates: &[Certificate<'_>],
    request: &Request<'_>,
) -> Result<(), Fail> {
    if request.flags & FLAG_INSPECT == 0
        && signer.signed_attributes.is_some()
        && signer.content_type() != Some(envelope.content_type)
    {
        let code = if request.flags & FLAG_TIMESTAMP == 0 {
            "cms.DECODE_ERROR"
        } else {
            "cms.TIMESTAMP_ERROR"
        };
        return Err(Fail::new(
            code,
            "CMS signed contentType attribute does not match the encapsulated content type.",
        ));
    }
    let content = envelope.content.as_deref();
    let hash = Hash::from_oid(signer.digest_algorithm.as_bytes());
    out.u32(hash.map_or(0, hash_code));
    let signed_attributes = signer
        .signed_attributes
        .as_ref()
        .map(|attributes| attributes.der.as_slice());
    out.optional_bytes(signed_attributes);
    let message_digest = signer.message_digest();
    out.optional_bytes(message_digest.as_deref());
    out.optional_i64(signer.signing_time());
    let serial = match &signer.sid {
        SignerIdentifier::IssuerAndSerial(identity) => Some(encode_hex(identity.serial.bytes())),
        SignerIdentifier::SubjectKeyIdentifier(_) | _ => None,
    };
    out.optional_text(serial.as_deref());
    out.bytes(&signer.signature);
    out.bytes_list(&signer.timestamp_tokens());
    out.bytes_list(&signer.content_timestamp_tokens());
    let timestamp = request.flags & FLAG_TIMESTAMP != 0;
    let ts_ess = timestamp.then(|| signer.timestamp_signing_certificate());
    let doc_ess = (!timestamp).then(|| signer.signing_certificate());
    let ess_hash = match (&ts_ess, &doc_ess) {
        (Some(Ok(Some(binding))), _) | (_, Some(SigningCertificate::Present(binding))) => {
            Some(binding)
        }
        _ => None,
    };
    let matching = find_signers(signer, certificates, ess_hash);
    let found = matching.get(request.signer).copied();
    out.u32(u32::try_from(matching.len()).unwrap_or(u32::MAX));
    out.optional_bytes(found.map(|certificate| certificate.raw));
    out.optional_text(found.and_then(|certificate| certificate.subject.get(&oids::COMMON_NAME)));
    out.flag(found.is_some_and(Certificate::is_timestamp_authority));
    out.flag(found.is_some());
    if let Some(certificate) = found {
        let algorithm = signer_algorithm(signer, hash);
        signature_check(
            out,
            algorithm,
            certificate.spki.raw,
            &signer.signature,
            signed_attributes,
        );
    }
    let digest_match = match (content, hash, message_digest.as_deref()) {
        (Some(embedded), Some(algorithm), Some(expected)) => {
            if algorithm.digest(embedded).as_bytes() == expected {
                1
            } else {
                2
            }
        }
        _ => 0,
    };
    out.u32(digest_match);
    let ess = match (ts_ess, doc_ess) {
        (Some(Err(_)), _) | (_, Some(SigningCertificate::Absent)) | (None, None) => 0,
        (Some(Ok(Some(binding))), _) | (_, Some(SigningCertificate::Present(binding)))
            if found.is_some_and(|certificate| binds(&binding, certificate)) =>
        {
            1
        }
        _ => 2,
    };
    out.u32(ess);
    let policy = signer.signature_policy()?;
    out.flag(policy.is_some());
    if let Some(found_policy) = policy {
        out.text(&found_policy.oid.to_string());
        out.u32(found_policy.hash_algorithm.map_or(0, hash_code));
        out.optional_bytes(found_policy.hash.as_deref());
    }
    if request.flags & FLAG_INSPECT != 0 {
        attributes(out, signer)?;
    }
    chain(out, found, certificates, request)
}

pub(crate) fn signed_data(input: &[u8]) -> Result<Output, Fail> {
    let mut fields = Input::new(input);
    let bytes = fields.bytes()?;
    let extra = fields.list()?;
    let roots = fields.list()?;
    let at = fields.i64()?;
    let flags = fields.u32()?;
    let candidate = usize::try_from(fields.u32()?).unwrap_or(usize::MAX);
    let timestamp = flags & FLAG_TIMESTAMP != 0;
    let signed = if timestamp {
        cms::parse_timestamp_token(bytes)?
    } else {
        cms::parse_signed_data(bytes)?
    };
    let mut out = Output::new();
    out.text(&signed.content_type.to_string());
    out.optional_bytes(signed.content.as_deref());
    let mut evaluation = at;
    out.flag(timestamp);
    if timestamp {
        let content = signed.content.as_deref().unwrap_or_default();
        let info = cms::parse_tst_info(content)?;
        evaluation = info.gen_time;
        out.i64(info.gen_time);
        out.u32(Hash::from_oid(info.hash_algorithm.as_bytes()).map_or(0, hash_code));
        out.bytes(&info.hashed_message);
        out.optional_bytes(info.nonce.map(der::Integer::bytes));
    }
    let mut raw: Vec<&[u8]> = signed.certificates.clone();
    raw.extend(extra);
    let mut certificates = Vec::with_capacity(raw.len());
    for der in &raw {
        if let Ok(certificate) = Certificate::parse(der) {
            certificates.push(certificate);
        }
    }
    out.bytes_list(&raw);
    let revocation = signed.embedded_revocation();
    out.bytes_list(&revocation.crls);
    out.bytes_list(&revocation.ocsps);
    out.u32(u32::try_from(signed.signer_infos.len()).unwrap_or(u32::MAX));
    let request = Request {
        at: evaluation,
        flags,
        roots,
        signer: candidate,
    };
    if let Some(info) = signed.signer_infos.first() {
        out.flag(true);
        signer_section(&mut out, &signed, info, &certificates, &request)?;
    } else {
        out.flag(false);
    }
    Ok(out)
}
