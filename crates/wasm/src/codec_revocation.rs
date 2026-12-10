use core::iter;

use signature_kit_crypto::hash::Hash;
use signature_kit_der::{Tag, Writer};
use signature_kit_x509::{
    BasicOcspResponse, CertStatus, Certificate, CertificateList, KeyUsageBit, SingleResponse,
    basic_ocsp_evidence,
};

use crate::codec_report::signature_check;
use crate::codecs::{Fail, Input, Output};

const CERTIFICATE_MISMATCH: &str = "certificateMismatch";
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
        None => false,
    }
}

const fn covers(at: i64, start: i64, end: Option<i64>) -> bool {
    at <= millis(start) || within(at, start, end)
}

fn subject(input: &[u8]) -> Result<(&[u8], Subject<'_>), Fail> {
    let mut fields = Input::new(input);
    let evidence = fields.bytes()?;
    let signer = Certificate::parse(fields.bytes()?).map_err(|_error| reject(MALFORMED))?;
    let issuer = Certificate::parse(fields.bytes()?).map_err(|_error| reject(MALFORMED))?;
    let at = fields.i64()?;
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
        CertStatus::Revoked { time, .. } if millis(time) > at => {
            verdict(out, VERDICT_UNKNOWN, 0, None);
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
                        && candidate.issuer.raw == subject.issuer.subject.raw))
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
    ocsp_verdict(&mut out, found, basic.produced_at, subject.at);
    Ok(out)
}

fn crl_scope(list: &CertificateList<'_>) -> bool {
    list.has_critical_extension()
        || list.has_issuing_distribution_point()
        || list.is_delta()
        || list.has_critical_entry_extension()
        || list.has_certificate_issuer_entries()
}

pub(crate) fn crl(input: &[u8]) -> Result<Output, Fail> {
    let (evidence, subject) = subject(input)?;
    let list = CertificateList::parse(evidence).map_err(|_error| reject(MALFORMED))?;
    if list.issuer.raw != subject.issuer.subject.raw {
        return Err(reject(CERTIFICATE_MISMATCH));
    }
    if !covers(subject.at, list.this_update, list.next_update) {
        return Err(reject(OUTSIDE_VALIDITY));
    }
    if crl_scope(&list) {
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
    match list.find(subject.signer.serial) {
        None => verdict(&mut out, VERDICT_GOOD, 0, None),
        Some(entry) if entry.revocation_date > list.this_update => {
            verdict(&mut out, VERDICT_ERROR, 0, None);
        }
        Some(entry)
            if millis(entry.revocation_date) > subject.at
                || entry.reason == Some(REMOVE_FROM_CRL) =>
        {
            verdict(&mut out, VERDICT_UNKNOWN, 0, None);
        }
        Some(entry) => verdict(
            &mut out,
            VERDICT_REVOKED,
            millis(entry.revocation_date),
            entry.reason,
        ),
    }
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
