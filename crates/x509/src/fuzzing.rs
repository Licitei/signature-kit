use signature_kit_crypto::hash::Hash;

use crate::algorithm::{Curve, PublicKey, ecdsa_signature_to_raw};
use crate::certificate::Certificate;
use crate::crl::CertificateList;
use crate::info::{BrazilianIdentity, Info};
use crate::ocsp::{BasicOcspResponse, OcspResponse, SingleResponse, basic_ocsp_evidence};
use crate::path::build;

#[inline]
pub fn revocation(data: &[u8]) {
    if let Ok(list) = CertificateList::parse(data) {
        drop((
            list.is_delta(),
            list.has_critical_extension(),
            list.has_critical_entry_extension(),
            list.has_certificate_issuer_entries(),
            list.has_issuing_distribution_point(),
            list.revoked.first().map(|entry| list.find(entry.serial)),
            list.issuer.display(),
        ));
    }
    if let Ok(envelope) = OcspResponse::parse(data)
        && let Some(body) = envelope.response_bytes
    {
        inspect_basic(BasicOcspResponse::parse(body.response).ok());
    }
    inspect_basic(BasicOcspResponse::parse(data).ok());
    inspect_basic(basic_ocsp_evidence(data).ok());
}

#[inline]
pub fn x509(data: &[u8]) {
    drop(Info::parse(data));
    drop(BrazilianIdentity::parse(data));
    let Ok(certificate) = Certificate::parse(data) else {
        return;
    };
    drop((
        certificate.subject.display(),
        certificate.issuer.display(),
        certificate.is_timestamp_authority(),
        certificate.is_ocsp_signer(),
        certificate.key_hash(Hash::Sha1),
        certificate.name_hash(Hash::Sha256),
        certificate.extensions.icp_brasil_policies().count(),
    ));
    let curve = match certificate.spki.key {
        PublicKey::Ec { curve } => curve,
        PublicKey::Rsa { .. } | PublicKey::Unsupported => Curve::P256,
    };
    drop(ecdsa_signature_to_raw(certificate.signature, curve));
    let roots = [certificate.clone()];
    for at in [
        certificate.validity.not_before,
        certificate.validity.not_after,
        certificate.validity.not_after.saturating_add(1),
    ] {
        drop(build(&certificate, &[], &roots, at));
        drop(build(&certificate, &roots, &[], at));
    }
}

fn inspect_basic(response: Option<BasicOcspResponse<'_>>) {
    let Some(basic) = response else {
        return;
    };
    let mut flags = vec![basic.has_critical_response_extension()];
    flags.extend(
        basic
            .responses
            .iter()
            .map(SingleResponse::has_critical_extension),
    );
    for raw in &basic.certs {
        if let Ok(certificate) = Certificate::parse(raw) {
            flags.push(basic.responder_matches(&certificate));
            flags.extend(
                basic
                    .responses
                    .iter()
                    .map(|single| single.cert_id.matches(&certificate, &certificate)),
            );
        }
    }
    drop(flags);
}
