use crate::algorithm::HashAlgorithm;
use crate::builder::{
    DetachedRequest, ICP_BRASIL_AD_RB_V11, Policy, build_detached, finish, matches_template,
};
use crate::signed_data::{SignedData, parse_signed_data, unpad};
use crate::timestamp::{
    parse_timestamp_response, parse_timestamp_token, parse_tst_info, timestamp_request,
};

const HASHES: [HashAlgorithm; 4] = [
    HashAlgorithm::Sha1,
    HashAlgorithm::Sha256,
    HashAlgorithm::Sha384,
    HashAlgorithm::Sha512,
];

#[inline]
#[must_use]
pub fn cms(data: &[u8]) -> usize {
    let mut seen = unpad(data).map_or(0, <[u8]>::len);
    if let Ok(signed) = parse_signed_data(data) {
        seen = seen.saturating_add(inspect(&signed, data));
    }
    seen = seen.saturating_add(matches_template(data, data).map_or(0, usize::from));
    seen = seen.saturating_add(finish(data, &[]).map_or(0, |cms| cms.len()));
    seen.saturating_add(build(data))
}

#[inline]
#[must_use]
pub fn timestamp(data: &[u8]) -> usize {
    let mut seen = 0_usize;
    if let Ok(response) = parse_timestamp_response(data) {
        seen = seen.saturating_add(response.status_strings.len());
        if let Ok(token) = response.granted_token() {
            seen = seen.saturating_add(
                parse_timestamp_token(token).map_or(0, |signed| inspect(&signed, token)),
            );
        }
    }
    if let Ok(signed) = parse_timestamp_token(data) {
        seen = seen.saturating_add(inspect(&signed, data));
    }
    if let Ok(info) = parse_tst_info(data) {
        seen = seen.saturating_add(info.extensions.len());
        seen = seen.saturating_add(info.hashed_message.len());
    }
    let (selector, rest) = data
        .split_first()
        .map_or((0, data), |(first, tail)| (*first, tail));
    let hash = HASHES
        .get(usize::from(selector & 3))
        .copied()
        .unwrap_or(HashAlgorithm::Sha256);
    let random = rest.first_chunk::<16>().copied().unwrap_or_default();
    let imprint = rest.get(16..).unwrap_or_default();
    if let Ok(request) = timestamp_request(hash, imprint, random) {
        seen = seen.saturating_add(request.der.len());
    }
    seen
}

fn build(data: &[u8]) -> usize {
    let Some((&selector, rest)) = data.split_first() else {
        return 0;
    };
    let mut pieces = rest.split(|byte| *byte == 0xfe);
    let certificate = pieces.next().unwrap_or_default();
    let issuer = pieces.next().unwrap_or_default();
    let serial = pieces.next().unwrap_or_default();
    let digest = pieces.next().unwrap_or_default();
    let chain: Vec<&[u8]> = pieces.collect();
    let hash = HASHES
        .get(usize::from(selector & 3))
        .copied()
        .unwrap_or(HashAlgorithm::Sha256);
    let custom = Policy::new("2.16.76.1.7.1.11.1.2", hash, digest, "http://example.test");
    let mut request = DetachedRequest::new(
        certificate,
        issuer,
        serial,
        hash,
        digest,
        usize::from(selector),
    )
    .with_chain(&chain)
    .with_signing_time(i64::from_be_bytes(
        *data.first_chunk::<8>().unwrap_or(&[0; 8]),
    ));
    if selector & 4 != 0 {
        request = request.with_policy(ICP_BRASIL_AD_RB_V11);
    }
    if selector & 8 != 0 {
        request = request.with_policy(custom);
    }
    let Ok(built) = build_detached(&request) else {
        return 0;
    };
    let signature = vec![0xa5; usize::from(selector)];
    let finished = finish(&built.template, &signature).unwrap_or_default();
    let matched = matches_template(&built.template, &finished).unwrap_or_default();
    parse_signed_data(&finished)
        .map_or(0, |signed| inspect(&signed, &built.template))
        .saturating_add(usize::from(matched))
}

fn inspect(signed: &SignedData<'_>, certificate: &[u8]) -> usize {
    let revocation = signed.embedded_revocation();
    let mut seen = revocation.crls.len().saturating_add(revocation.ocsps.len());
    seen = seen.saturating_add(usize::from(signed.single_signer().is_ok()));
    for signer in &signed.signer_infos {
        seen = seen.saturating_add(signer.timestamp_tokens().len());
        seen = seen.saturating_add(usize::from(signer.signing_time().is_some()));
        seen = seen.saturating_add(signer.message_digest().map_or(0, |digest| digest.len()));
        seen = seen.saturating_add(usize::from(signer.content_type().is_some()));
        if let Ok(Some(hash)) = signer.timestamp_signing_certificate() {
            seen = seen.saturating_add(usize::from(hash.matches(certificate)));
        }
        let attributes = signer
            .signed_attributes
            .iter()
            .flat_map(|signed_attributes| signed_attributes.attributes.iter())
            .chain(&signer.unsigned_attributes);
        for attribute in attributes {
            seen = seen.saturating_add(attribute.value_oids().map_or(0, |oids| oids.len()));
            seen = seen.saturating_add(
                attribute
                    .signature_policy_id()
                    .map_or(0, |policy| usize::from(policy.is_some())),
            );
        }
    }
    seen
}
