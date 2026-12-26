use core::iter;

use signature_kit_crypto::hash::Hash;
use signature_kit_der::{Integer, Tag, Writer};
use signature_kit_x509::{
    BasicOcspResponse, CertStatus, Certificate, CertificateList, KeyUsageBit, SingleResponse,
    basic_ocsp_evidence, oids,
};

use crate::codec_report::signature_check;
use crate::codecs::{Fail, Input, Output};

const CERTIFICATE_MISMATCH: &str = "certificateMismatch";
/// RFC 6960 §2.4 and §3.2: without `nextUpdate` newer information is always available, so
/// `thisUpdate` itself must be sufficiently recent.
const MAX_OPEN_ENDED_AGE: i64 = 7 * 86_400;
const MALFORMED: &str = "malformedEvidence";
const OUTSIDE_VALIDITY: &str = "outsideValidity";
const REASON: &str = "The revocation evidence was rejected.";
const REMOVE_FROM_CRL: u64 = 8;
const UNAUTHORIZED: &str = "unauthorizedResponder";
const UNSUPPORTED_SCOPE: &str = "unsupportedScope";
const VERDICT_ERROR: u32 = 3;
const VERDICT_GOOD: u32 = 0;
const VERDICT_REVOKED: u32 = 2;
const VERDICT_UNKNOWN: u32 = 1;

#[derive(Debug)]
struct Subject<'data> {
    at: i64,
    issuer: Certificate<'data>,
    signer: Certificate<'data>,
}

const fn reject(code: &'static str) -> Fail {
    Fail::new(code, REASON)
}

const fn millis(seconds: i64) -> i64 {
    seconds.saturating_mul(1_000)
}

const fn within(at: i64, start: i64, end: Option<i64>) -> bool {
    match end {
        Some(last) => millis(start) <= at && at <= millis(last),
        None => millis(start) <= at,
    }
}

const fn covers(at: i64, start: i64, end: Option<i64>) -> bool {
    let last = match end {
        Some(last) => last,
        None => start.saturating_add(MAX_OPEN_ENDED_AGE),
    };
    start <= last && (at <= millis(start) || within(at, start, Some(last)))
}

fn subject(input: &[u8]) -> Result<(&[u8], Subject<'_>), Fail> {
    let mut fields = Input::new(input);
    let evidence = fields.bytes()?;
    let signer = Certificate::parse(fields.bytes()?).map_err(|_error| reject(MALFORMED))?;
    let issuer = Certificate::parse(fields.bytes()?).map_err(|_error| reject(MALFORMED))?;
    let at = fields.i64()?;
    if !issuer.subject.matches(&signer.issuer) {
        return Err(reject(CERTIFICATE_MISMATCH));
    }
    Ok((evidence, Subject { at, issuer, signer }))
}

fn verdict(out: &mut Output, kind: u32, at: i64, reason: Option<u64>) {
    out.u32(kind);
    out.i64(at);
    out.flag(reason.is_some());
    out.u32(
        reason
            .and_then(|value| u32::try_from(value).ok())
            .unwrap_or_default(),
    );
}

fn single<'set, 'data>(
    basic: &'set BasicOcspResponse<'data>,
    subject: &Subject<'_>,
) -> Result<&'set SingleResponse<'data>, Fail> {
    let mut matching = basic
        .responses
        .iter()
        .filter(|entry| entry.cert_id.matches(&subject.signer, &subject.issuer));
    match (matching.next(), matching.next()) {
        (None, _) => Err(reject(CERTIFICATE_MISMATCH)),
        (Some(found), None) if !found.has_critical_extension() => Ok(found),
        (Some(_), _) => Err(reject(UNSUPPORTED_SCOPE)),
    }
}

fn ocsp_verdict(out: &mut Output, found: &SingleResponse<'_>, produced: i64, at: i64) {
    match found.status {
        CertStatus::Good => verdict(out, VERDICT_GOOD, 0, None),
        CertStatus::Revoked { time, .. } if time > produced => {
            verdict(out, VERDICT_ERROR, 0, None);
        }
        CertStatus::Revoked { reason, time } if millis(time) > at => {
            verdict(out, VERDICT_UNKNOWN, millis(time), reason);
        }
        CertStatus::Revoked { reason, time } => {
            verdict(out, VERDICT_REVOKED, millis(time), reason);
        }
        CertStatus::Unknown | _ => verdict(out, VERDICT_UNKNOWN, 0, None),
    }
}

fn responder(
    out: &mut Output,
    basic: &BasicOcspResponse<'_>,
    candidate: &Certificate<'_>,
    delegator: Option<&Certificate<'_>>,
) {
    out.flag(delegator.is_some());
    if let Some(issuer) = delegator {
        signature_check(
            out,
            candidate.signature_algorithm,
            issuer.spki.raw,
            candidate.signature,
            Some(candidate.tbs),
        );
    }
    signature_check(
        out,
        basic.signature_algorithm,
        candidate.spki.raw,
        basic.signature,
        Some(basic.tbs_response_data),
    );
}

pub(crate) fn ocsp(input: &[u8]) -> Result<Output, Fail> {
    let (evidence, subject) = subject(input)?;
    let basic = basic_ocsp_evidence(evidence).map_err(|_error| reject(MALFORMED))?;
    if basic.has_critical_response_extension() {
        return Err(reject(UNSUPPORTED_SCOPE));
    }
    let found = single(&basic, &subject)?;
    let produced = millis(basic.produced_at);
    if !covers(subject.at, found.this_update, found.next_update)
        || !within(produced, found.this_update, found.next_update)
    {
        return Err(reject(OUTSIDE_VALIDITY));
    }
    let certificates: Vec<Certificate<'_>> = basic
        .certs
        .iter()
        .filter_map(|der| Certificate::parse(der).ok())
        .collect();
    let authorized: Vec<(&Certificate<'_>, bool)> = iter::once((&subject.issuer, false))
        .chain(certificates.iter().map(|candidate| (candidate, true)))
        .filter(|&(candidate, delegated)| {
            basic.responder_matches(candidate)
                && candidate.validity.contains(basic.produced_at)
                && candidate
                    .extensions
                    .key_usage
                    .is_none_or(|usage| usage.contains(KeyUsageBit::DigitalSignature))
                && (!delegated
                    || (candidate.is_ocsp_signer()
                        && !candidate.extensions.unknown_critical
                        && candidate.issuer.matches(&subject.issuer.subject)))
        })
        .collect();
    let mut out = Output::new();
    out.list(&authorized, |writer, &(candidate, delegated)| {
        responder(
            writer,
            &basic,
            candidate,
            delegated.then_some(&subject.issuer),
        );
    });
    out.i64(produced);
    ocsp_verdict(&mut out, found, basic.produced_at, subject.at);
    out.i64(millis(found.this_update));
    Ok(out)
}

fn crl_scope(list: &CertificateList<'_>, target: &Certificate<'_>) -> bool {
    if list.is_delta()
        || list.has_critical_entry_extension()
        || list.has_certificate_issuer_entries()
    {
        return true;
    }
    if list
        .extensions
        .iter()
        .any(|extension| extension.critical && extension.oid != oids::ISSUING_DISTRIBUTION_POINT)
    {
        return true;
    }
    let idp = match list.issuing_distribution_point() {
        Ok(Some(idp)) => idp,
        Ok(None) => return false,
        Err(_) => return true,
    };
    if idp.is_indirect_crl()
        || idp.only_some_reasons()
        || idp.only_contains_attribute_certs()
        || idp.has_non_uri_distribution_point()
    {
        return true;
    }
    let target_is_ca = target
        .extensions
        .basic_constraints
        .is_some_and(|constraints| constraints.ca);
    if (idp.only_contains_user_certs() && target_is_ca)
        || (idp.only_contains_ca_certs() && !target_is_ca)
    {
        return true;
    }
    if let Some(uris) = idp.distribution_point_uris() {
        let matches = uris
            .iter()
            .any(|uri| target.extensions.crl_distribution_points.contains(uri));
        if !matches {
            return true;
        }
    }
    false
}

pub(crate) fn crl(input: &[u8]) -> Result<Output, Fail> {
    let (evidence, subject) = subject(input)?;
    let list = CertificateList::parse(evidence).map_err(|_error| reject(MALFORMED))?;
    if !list.issuer.matches(&subject.issuer.subject) {
        return Err(reject(CERTIFICATE_MISMATCH));
    }
    if !covers(subject.at, list.this_update, list.next_update) {
        return Err(reject(OUTSIDE_VALIDITY));
    }
    if crl_scope(&list, &subject.signer) {
        return Err(reject(UNSUPPORTED_SCOPE));
    }
    if subject
        .issuer
        .extensions
        .key_usage
        .is_some_and(|usage| !usage.contains(KeyUsageBit::CrlSign))
    {
        return Err(reject(UNAUTHORIZED));
    }
    let mut out = Output::new();
    signature_check(
        &mut out,
        list.signature_algorithm,
        subject.issuer.spki.raw,
        list.signature,
        Some(list.tbs),
    );
    out.optional_bytes(list.crl_number().map(Integer::bytes));
    out.optional_bytes(
        list.extensions
            .iter()
            .find(|extension| extension.oid == oids::ISSUING_DISTRIBUTION_POINT)
            .map(|extension| extension.value),
    );
    match list.find(subject.signer.serial) {
        None if list.this_update > subject.signer.validity.not_after => {
            verdict(&mut out, VERDICT_UNKNOWN, 0, None);
        }
        None => verdict(&mut out, VERDICT_GOOD, 0, None),
        Some(entry) if entry.revocation_date > list.this_update => {
            verdict(&mut out, VERDICT_ERROR, 0, None);
        }
        Some(entry) if entry.reason == Some(REMOVE_FROM_CRL) => {
            verdict(&mut out, VERDICT_UNKNOWN, 0, None);
        }
        Some(entry) => {
            let revoked = millis(entry.revocation_date);
            let kind = if revoked > subject.at {
                VERDICT_UNKNOWN
            } else {
                VERDICT_REVOKED
            };
            verdict(&mut out, kind, revoked, entry.reason);
        }
    }
    out.i64(millis(list.this_update));
    Ok(out)
}

pub(crate) fn ocsp_request(input: &[u8]) -> Result<Output, Fail> {
    let mut fields = Input::new(input);
    let parse = |der| {
        Certificate::parse(der).map_err(|error| {
            Fail::new(
                "certificates.X509_PARSE_FAILED",
                "Failed to parse a certificate for the OCSP request.",
            )
            .with_asn1(error.asn1)
        })
    };
    let certificate = parse(fields.bytes()?)?;
    let issuer = parse(fields.bytes()?)?;
    let mut writer = Writer::new();
    writer.sequence(|request| {
        request.sequence(|tbs| {
            tbs.sequence(|list| {
                list.sequence(|entry| {
                    entry.sequence(|id| {
                        id.sequence(|algorithm| {
                            algorithm.oid(&[0x2b, 0x0e, 0x03, 0x02, 0x1a]);
                            algorithm.primitive(Tag::NULL, &[]);
                        });
                        id.primitive(
                            Tag::OCTET_STRING,
                            Hash::Sha1.digest(certificate.issuer.raw).as_bytes(),
                        );
                        id.primitive(Tag::OCTET_STRING, issuer.key_hash(Hash::Sha1).as_bytes());
                        id.primitive(Tag::INTEGER, certificate.serial.bytes());
                    });
                });
            });
        });
    });
    let mut out = Output::new();
    out.bytes(&writer.finish());
    Ok(out)
}

#[cfg(test)]
mod tests {
    use signature_kit_crypto::hash::Hash;
    use signature_kit_der::{Form, Mode, Reader, Tag, Writer, parse};
    use signature_kit_x509::{Certificate, oids};

    use super::{
        OUTSIDE_VALIDITY, UNSUPPORTED_SCOPE, VERDICT_GOOD, VERDICT_REVOKED, VERDICT_UNKNOWN, crl,
        ocsp,
    };
    use crate::codecs::{Fail, Output};

    const CA: &[u8] = include_bytes!("../../../tooling/testing/fixtures/validation/ca.der");
    const SIGNER: &[u8] = include_bytes!("../../../tooling/testing/fixtures/validation/signer.der");
    const COSIGN_ROOT: &[u8] = include_bytes!("../../../tooling/testing/fixtures/cosign/root.der");
    const COSIGN_INTERMEDIATE: &[u8] =
        include_bytes!("../../../tooling/testing/fixtures/cosign/intermediate.der");
    const SHA256_RSA: [u8; 9] = [0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x0b];
    const BASIC_OCSP: [u8; 9] = [0x2b, 0x06, 0x01, 0x05, 0x05, 0x07, 0x30, 0x01, 0x01];
    const SHA1_OID: [u8; 5] = [0x2b, 0x0e, 0x03, 0x02, 0x1a];

    fn encode_request(evidence: &[u8], signer: &[u8], issuer: &[u8], at: i64) -> Vec<u8> {
        let mut out = Vec::new();
        for part in [evidence, signer, issuer] {
            out.extend_from_slice(&u32::try_from(part.len()).unwrap().to_le_bytes());
            out.extend_from_slice(part);
        }
        out.extend_from_slice(&at.to_le_bytes());
        out
    }

    fn build_crl(
        issuer_der: &[u8],
        this_update: i64,
        next_update: Option<i64>,
        extensions: &[(&[u8], bool, Vec<u8>)],
    ) -> Vec<u8> {
        let issuer = Certificate::parse(issuer_der).unwrap();
        let mut writer = Writer::new();
        writer.sequence(|outer| {
            outer.sequence(|tbs| {
                tbs.integer_u64(1);
                tbs.sequence(|alg| {
                    alg.oid(&SHA256_RSA);
                    alg.null();
                });
                tbs.raw(issuer.subject.raw);
                tbs.utc_time(this_update).unwrap();
                if let Some(next) = next_update {
                    tbs.utc_time(next).unwrap();
                }
                if !extensions.is_empty() {
                    tbs.context(0, Form::Constructed, |wrapper| {
                        wrapper.sequence(|list| {
                            for (oid, critical, value) in extensions {
                                list.sequence(|ext| {
                                    ext.oid(oid);
                                    if *critical {
                                        ext.primitive(Tag::BOOLEAN, &[0xff]);
                                    }
                                    ext.octet_string(value);
                                });
                            }
                        });
                    });
                }
            });
            outer.sequence(|alg| {
                alg.oid(&SHA256_RSA);
                alg.null();
            });
            outer.primitive(Tag::BIT_STRING, &[0x00, 0x01, 0x02, 0x03, 0x04]);
        });
        writer.finish()
    }

    fn cert_with_cdp(source: &[u8], uri: &[u8]) -> Vec<u8> {
        let root = parse(source, Mode::Der).unwrap();
        let mut outer = Reader::children(root).unwrap();
        let tbs = outer.expect(Tag::SEQUENCE).unwrap();
        let alg = outer.expect(Tag::SEQUENCE).unwrap();
        let sig = outer.expect(Tag::BIT_STRING).unwrap();
        let mut fields = Reader::children(tbs).unwrap();
        let mut kept = Vec::new();
        let mut existing_exts = Vec::new();
        while let Some(field) = fields.next().unwrap() {
            if Tag::context(3, Form::Constructed).matches(field) {
                let mut wrapper = Reader::children(field).unwrap();
                let mut list = Reader::children(wrapper.expect(Tag::SEQUENCE).unwrap()).unwrap();
                while let Some(ext) = list.next().unwrap() {
                    existing_exts.push(ext.raw().to_vec());
                }
            } else {
                kept.push(field.raw().to_vec());
            }
        }
        let mut cdp_val = Writer::new();
        cdp_val.sequence(|points| {
            points.sequence(|point| {
                point.context(0, Form::Constructed, |dp| {
                    dp.context(0, Form::Constructed, |names| {
                        names.primitive(Tag::context(6, Form::Primitive), uri);
                    });
                });
            });
        });
        let mut cdp_ext = Writer::new();
        cdp_ext.sequence(|ext| {
            ext.oid(&oids::CRL_DISTRIBUTION_POINTS);
            ext.octet_string(&cdp_val.finish());
        });
        existing_exts.push(cdp_ext.finish());
        let mut writer = Writer::new();
        writer.sequence(|cert| {
            cert.sequence(|inner| {
                for field in &kept {
                    inner.raw(field);
                }
                inner.context(3, Form::Constructed, |wrapper| {
                    wrapper.sequence(|list| {
                        for ext in &existing_exts {
                            list.raw(ext);
                        }
                    });
                });
            });
            cert.raw(alg.raw());
            cert.raw(sig.raw());
        });
        writer.finish()
    }

    fn build_ocsp(
        signer_der: &[u8],
        issuer_der: &[u8],
        produced_at: i64,
        this_update: i64,
        next_update: Option<i64>,
    ) -> Vec<u8> {
        let signer = Certificate::parse(signer_der).unwrap();
        let issuer = Certificate::parse(issuer_der).unwrap();
        let name_hash = Hash::Sha1.digest(signer.issuer.raw);
        let key_hash = issuer.key_hash(Hash::Sha1);
        let mut basic = Writer::new();
        basic.sequence(|resp| {
            resp.sequence(|tbs| {
                tbs.context(1, Form::Constructed, |id| id.raw(issuer.subject.raw));
                tbs.generalized_time(produced_at, 0).unwrap();
                tbs.sequence(|responses| {
                    responses.sequence(|single| {
                        single.sequence(|cert_id| {
                            cert_id.sequence(|alg| {
                                alg.oid(&SHA1_OID);
                                alg.null();
                            });
                            cert_id.octet_string(name_hash.as_bytes());
                            cert_id.octet_string(key_hash.as_bytes());
                            cert_id.primitive(Tag::INTEGER, signer.serial.bytes());
                        });
                        single.primitive(Tag::context(0, Form::Primitive), &[]);
                        single.generalized_time(this_update, 0).unwrap();
                        if let Some(next) = next_update {
                            single.context(0, Form::Constructed, |wrapper| {
                                wrapper.generalized_time(next, 0).unwrap();
                            });
                        }
                    });
                });
            });
            resp.sequence(|alg| {
                alg.oid(&SHA256_RSA);
                alg.null();
            });
            resp.primitive(Tag::BIT_STRING, &[0x00, 0x01, 0x02, 0x03, 0x04]);
        });
        let mut envelope = Writer::new();
        envelope.sequence(|ocsp_resp| {
            ocsp_resp.primitive(Tag::ENUMERATED, &[0]);
            ocsp_resp.context(0, Form::Constructed, |bytes| {
                bytes.sequence(|pair| {
                    pair.oid(&BASIC_OCSP);
                    pair.octet_string(&basic.finish());
                });
            });
        });
        envelope.finish()
    }

    #[test]
    fn allows_crl_and_ocsp_without_next_update_when_this_update_covers_time() {
        let this_update = 1_770_000_000_i64;
        let at_millis = (this_update + 60) * 1_000;
        let crl_der = build_crl(CA, this_update, None, &[]);
        drop(crl(&encode_request(&crl_der, SIGNER, CA, at_millis)).unwrap());

        let ocsp_der = build_ocsp(SIGNER, CA, this_update + 30, this_update, None);
        drop(ocsp(&encode_request(&ocsp_der, SIGNER, CA, at_millis)).unwrap());

        let future_this_update = build_ocsp(SIGNER, CA, this_update, this_update + 30, None);
        assert_eq!(
            ocsp(&encode_request(&future_this_update, SIGNER, CA, at_millis))
                .unwrap_err()
                .code(),
            OUTSIDE_VALIDITY
        );
    }

    #[test]
    fn accepts_benign_icp_brasil_idp_and_rejects_partitioned_or_indirect_crls() {
        let this_update = 1_770_000_000_i64;
        let next_update = Some(this_update + 86_400);
        let at_millis = (this_update + 60) * 1_000;

        let mut user_only = Writer::new();
        user_only.sequence(|idp| idp.primitive(Tag::context(1, Form::Primitive), &[0xff]));
        let user_only_crl = build_crl(
            CA,
            this_update,
            next_update,
            &[(&oids::ISSUING_DISTRIBUTION_POINT, true, user_only.finish())],
        );
        drop(crl(&encode_request(&user_only_crl, SIGNER, CA, at_millis)).unwrap());

        let mut ca_only = Writer::new();
        ca_only.sequence(|idp| idp.primitive(Tag::context(2, Form::Primitive), &[0xff]));
        let ca_only_bytes = ca_only.finish();
        let ca_only_for_user = build_crl(
            CA,
            this_update,
            next_update,
            &[(
                &oids::ISSUING_DISTRIBUTION_POINT,
                true,
                ca_only_bytes.clone(),
            )],
        );
        assert_eq!(
            crl(&encode_request(&ca_only_for_user, SIGNER, CA, at_millis))
                .unwrap_err()
                .code(),
            UNSUPPORTED_SCOPE
        );

        let ca_only_for_intermediate = build_crl(
            COSIGN_ROOT,
            this_update,
            next_update,
            &[(&oids::ISSUING_DISTRIBUTION_POINT, true, ca_only_bytes)],
        );
        drop(
            crl(&encode_request(
                &ca_only_for_intermediate,
                COSIGN_INTERMEDIATE,
                COSIGN_ROOT,
                at_millis,
            ))
            .unwrap(),
        );

        let mut user_only_for_ca_writer = Writer::new();
        user_only_for_ca_writer
            .sequence(|idp| idp.primitive(Tag::context(1, Form::Primitive), &[0xff]));
        let user_only_for_ca = build_crl(
            COSIGN_ROOT,
            this_update,
            next_update,
            &[(
                &oids::ISSUING_DISTRIBUTION_POINT,
                true,
                user_only_for_ca_writer.finish(),
            )],
        );
        assert_eq!(
            crl(&encode_request(
                &user_only_for_ca,
                COSIGN_INTERMEDIATE,
                COSIGN_ROOT,
                at_millis,
            ))
            .unwrap_err()
            .code(),
            UNSUPPORTED_SCOPE
        );

        let uri = b"http://ac.icpbrasil.example/lcr.crl";
        let signer_with_cdp = cert_with_cdp(SIGNER, uri);
        let mut dp_idp = Writer::new();
        dp_idp.sequence(|idp| {
            idp.context(0, Form::Constructed, |dp| {
                dp.context(0, Form::Constructed, |names| {
                    names.primitive(Tag::context(6, Form::Primitive), uri);
                });
            });
            idp.primitive(Tag::context(1, Form::Primitive), &[0xff]);
        });
        let matching_dp_crl = build_crl(
            CA,
            this_update,
            next_update,
            &[(&oids::ISSUING_DISTRIBUTION_POINT, true, dp_idp.finish())],
        );
        drop(
            crl(&encode_request(
                &matching_dp_crl,
                &signer_with_cdp,
                CA,
                at_millis,
            ))
            .unwrap(),
        );
        assert_eq!(
            crl(&encode_request(&matching_dp_crl, SIGNER, CA, at_millis))
                .unwrap_err()
                .code(),
            UNSUPPORTED_SCOPE
        );
    }

    #[test]
    fn rejects_indirect_reason_partitioned_and_delta_crls() {
        let this_update = 1_770_000_000_i64;
        let next_update = Some(this_update + 86_400);
        let at_millis = (this_update + 60) * 1_000;

        let mut indirect = Writer::new();
        indirect.sequence(|idp| idp.primitive(Tag::context(4, Form::Primitive), &[0xff]));
        let indirect_crl = build_crl(
            CA,
            this_update,
            next_update,
            &[(&oids::ISSUING_DISTRIBUTION_POINT, true, indirect.finish())],
        );
        assert_eq!(
            crl(&encode_request(&indirect_crl, SIGNER, CA, at_millis))
                .unwrap_err()
                .code(),
            UNSUPPORTED_SCOPE
        );

        let mut reasons = Writer::new();
        reasons.sequence(|idp| idp.primitive(Tag::context(3, Form::Primitive), &[0x01, 0x80]));
        let reasons_crl = build_crl(
            CA,
            this_update,
            next_update,
            &[(&oids::ISSUING_DISTRIBUTION_POINT, true, reasons.finish())],
        );
        assert_eq!(
            crl(&encode_request(&reasons_crl, SIGNER, CA, at_millis))
                .unwrap_err()
                .code(),
            UNSUPPORTED_SCOPE
        );

        let mut delta = Writer::new();
        delta.integer_u64(42);
        let delta_crl = build_crl(
            CA,
            this_update,
            next_update,
            &[(&oids::DELTA_CRL_INDICATOR, true, delta.finish())],
        );
        assert_eq!(
            crl(&encode_request(&delta_crl, SIGNER, CA, at_millis))
                .unwrap_err()
                .code(),
            UNSUPPORTED_SCOPE
        );
    }

    #[test]
    fn crl_reports_its_number_and_scope_before_the_verdict() {
        let this_update = 1_700_000_000;
        let mut number = Writer::new();
        number.integer_u64(300);
        let mut below_zero = Writer::new();
        below_zero.primitive(Tag::INTEGER, &[0xff]);
        let mut point = Writer::new();
        point.sequence(|idp| {
            idp.primitive(Tag::context(1, Form::Primitive), &[0xff]);
        });
        let scope = point.finish();
        let trailer = |extensions: &[(&[u8], bool, Vec<u8>)]| {
            let list = build_crl(CA, this_update, Some(this_update + 86_400), extensions);
            let request = encode_request(&list, SIGNER, CA, this_update * 1_000);
            let payload = crl(&request).unwrap().payload();
            payload[..payload.len() - 28].to_vec()
        };
        let plain = trailer(&[]);
        assert!(plain.ends_with(&[0; 8]));
        let negative = trailer(&[(&oids::CRL_NUMBER, false, below_zero.finish())]);
        assert!(negative.ends_with(&[0; 8]));
        let scoped = trailer(&[
            (&oids::CRL_NUMBER, false, number.finish()),
            (&oids::ISSUING_DISTRIBUTION_POINT, true, scope.clone()),
        ]);
        let mut expected = Vec::new();
        for value in [&[0x01, 0x2c][..], &scope] {
            expected.extend_from_slice(&1_u32.to_le_bytes());
            expected.extend_from_slice(&u32::try_from(value.len()).unwrap().to_le_bytes());
            expected.extend_from_slice(value);
        }
        assert!(scoped.ends_with(&expected));
    }

    #[test]
    fn crl_issued_after_expiry_does_not_vouch_for_an_unlisted_certificate() {
        let not_after = Certificate::parse(SIGNER).unwrap().validity.not_after;
        for (this_update, expected) in [(not_after, "good"), (not_after + 1, "unknown")] {
            let list = build_crl(CA, this_update, Some(this_update + 86_400), &[]);
            let request = encode_request(&list, SIGNER, CA, this_update * 1_000);
            assert_eq!(found(crl(&request), "crl"), expected);
        }
    }

    fn unhex(text: &str) -> Vec<u8> {
        text.as_bytes()
            .chunks(2)
            .map(|pair| u8::from_str_radix(str::from_utf8(pair).unwrap(), 16).unwrap())
            .collect()
    }

    fn found(outcome: Result<Output, Fail>, kind: &str) -> String {
        let payload = match outcome {
            Ok(out) => out.payload(),
            Err(fail) => return fail.code().to_owned(),
        };
        let word = |bytes: &[u8]| u32::from_le_bytes(*bytes.first_chunk().unwrap());
        let verdict = match word(payload.last_chunk::<28>().unwrap()) {
            VERDICT_GOOD => "good",
            VERDICT_REVOKED => "revoked",
            VERDICT_UNKNOWN => "unknown",
            _ => "error",
        };
        if kind == "ocsp" {
            format!("{verdict}:{}", word(&payload))
        } else {
            verdict.to_owned()
        }
    }

    #[test]
    fn pki_manifest_revocation_verdicts() {
        let manifest = include_str!("../../x509/tests/fixtures/pki/cases.manifest");
        let rows: Vec<Vec<&str>> = manifest
            .lines()
            .map(|line| line.split(' ').collect())
            .collect();
        let certificate = |name: &str| {
            let row = rows
                .iter()
                .find(|row| row[0] == "certificate" && row[1] == name)
                .unwrap();
            unhex(row[2])
        };
        let at = rows[0][1].parse::<i64>().unwrap() * 1_000;
        let mut mismatches = Vec::new();
        for row in &rows {
            let [
                kind @ ("crl" | "ocsp"),
                name,
                signer,
                issuer,
                evidence,
                expected,
            ] = row[..]
            else {
                continue;
            };
            let request = encode_request(
                &unhex(evidence),
                &certificate(signer),
                &certificate(issuer),
                at,
            );
            let outcome = if kind == "crl" {
                crl(&request)
            } else {
                ocsp(&request)
            };
            let verdict = found(outcome, kind);
            if verdict != expected {
                mismatches.push(format!("{name} -> {verdict}"));
            }
        }
        assert_eq!(mismatches, Vec::<String>::new());
    }
}
