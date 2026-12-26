use core::str::from_utf8;
use std::fs;
use std::path::PathBuf;

use signature_kit_crypto::hash::Hash;
use signature_kit_der::{ErrorCode as Asn1Code, Form, Mode, Oid, Reader, Tag, Writer, parse};

use super::*;
use crate::oids::{
    CONTENT_TIMESTAMP, CONTENT_TYPE, DATA, MESSAGE_DIGEST, OCSP_BASIC, REVOCATION_ARCHIVAL,
    RSA_ENCRYPTION, SIGNATURE_POLICY, SIGNED_DATA, SIGNING_CERTIFICATE, SIGNING_CERTIFICATE_V2,
    SIGNING_TIME, TIMESTAMP_TOKEN, TST_INFO,
};

const AD_RB: Policy<'static> = Policy::new(
    "2.16.76.1.7.1.11.1.1",
    Hash::Sha256,
    &[
        0x44, 0xfc, 0x58, 0x16, 0xeb, 0x2d, 0x70, 0x5d, 0x8c, 0x8f, 0x02, 0x2a, 0x7f, 0x93, 0xb3,
        0xfb, 0x49, 0xed, 0xfa, 0xe1, 0xa7, 0xb9, 0x14, 0x9e, 0xf6, 0xfa, 0xb8, 0x33, 0xe9, 0xbb,
        0x63, 0xf8,
    ],
    "http://politicas.icpbrasil.gov.br/PA_PAdES_AD_RB_v1_1.der",
);
const CA: &[u8] = include_bytes!("../tests/fixtures/ca.der");
const CRL: &[u8] = include_bytes!("../tests/fixtures/revoked-crl.der");
const OCSP: &[u8] = include_bytes!("../tests/fixtures/good.der");
const SIGNER: &[u8] = include_bytes!("../tests/fixtures/signer.der");
const TOKEN: &[u8] = include_bytes!("../tests/fixtures/timestamp-token.der");
const TSA: &[u8] = include_bytes!("../tests/fixtures/tsa.der");

struct Case {
    chain: Vec<&'static [u8]>,
    digest: Vec<u8>,
    hash: Hash,
    name: String,
    policy: Option<Policy<'static>>,
    signing_time: Option<i64>,
}

struct Synthetic<'data> {
    certificates: Vec<&'data [u8]>,
    content: Option<&'data [u8]>,
    content_type: &'data [u8],
    revocations: Vec<Vec<u8>>,
    sid: Vec<u8>,
    signed: Option<Vec<Vec<u8>>>,
    signers: usize,
    unsigned: Vec<Vec<u8>>,
}

impl Default for Synthetic<'_> {
    fn default() -> Self {
        Self {
            certificates: Vec::new(),
            content: None,
            content_type: &DATA,
            revocations: Vec::new(),
            sid: identity_sid(SIGNER),
            signed: Some(vec![written(|writer| {
                attribute(writer, &CONTENT_TYPE, &[&oid_value(&DATA)]);
            })]),
            signers: 1,
            unsigned: Vec::new(),
        }
    }
}

fn algorithm(name: &str) -> Hash {
    match name {
        "sha1" => Hash::Sha1,
        "sha256" => Hash::Sha256,
        "sha384" => Hash::Sha384,
        "sha512" => Hash::Sha512,
        other => panic!("unknown hash {other}"),
    }
}

fn attribute(writer: &mut Writer, kind: &[u8], values: &[&[u8]]) {
    writer.sequence(|entry| {
        entry.oid(kind);
        entry.set(|set| {
            for value in values {
                set.raw(value);
            }
        });
    });
}

fn cases() -> Vec<Case> {
    include_str!("../tests/fixtures/detached.manifest")
        .lines()
        .map(|line| {
            let fields: Vec<&str> = line.split(' ').collect();
            let policy = match fields[4] {
                "adrb" => Some(AD_RB),
                "custom" => Some(Policy::new(
                    "2.16.76.1.7.1.11.1.2",
                    Hash::Sha512,
                    custom_policy_hash(),
                    "http://example.test/policy.der",
                )),
                _ => None,
            };
            let chain = match fields[5] {
                "-" => Vec::new(),
                list => list
                    .split(',')
                    .map(|name| if name == "ca" { CA } else { SIGNER })
                    .collect(),
            };
            Case {
                chain,
                digest: hex(fields[2]),
                hash: algorithm(fields[1]),
                name: fields[0].to_owned(),
                policy,
                signing_time: fields[3].parse().ok(),
            }
        })
        .collect()
}

fn content_info(signed_data: &[u8]) -> Vec<u8> {
    written(|writer| {
        writer.sequence(|info| {
            info.oid(&SIGNED_DATA);
            info.context(0, Form::Constructed, |explicit| explicit.raw(signed_data));
        });
    })
}

fn custom_policy_hash() -> &'static [u8] {
    static HASH: [u8; 64] = {
        let mut bytes = [0_u8; 64];
        let mut index = 0_usize;
        let mut value = 0xff_u8;
        while index < 64 {
            bytes[index] = value;
            value = value.wrapping_sub(1);
            index = index.wrapping_add(1);
        }
        bytes
    };
    &HASH
}

fn fixture(name: &str) -> Vec<u8> {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("tests/fixtures")
        .join(name);
    fs::read(&path).unwrap_or_else(|error| panic!("{}: {error}", path.display()))
}

fn hex(text: &str) -> Vec<u8> {
    text.as_bytes()
        .chunks(2)
        .map(|pair| u8::from_str_radix(from_utf8(pair).unwrap(), 16).unwrap())
        .collect()
}

fn identity(certificate: &[u8]) -> (&[u8], &[u8]) {
    let mut fields = Reader::children(parse(certificate, Mode::Der).unwrap()).unwrap();
    let mut tbs = Reader::children(fields.expect(Tag::SEQUENCE).unwrap()).unwrap();
    let _version = tbs.optional(Tag::context(0, Form::Constructed)).unwrap();
    let serial = tbs.expect(Tag::INTEGER).unwrap().raw();
    let _signature = tbs.expect(Tag::SEQUENCE).unwrap();
    let issuer = tbs.expect(Tag::SEQUENCE).unwrap().raw();
    (issuer, serial)
}

fn oid_text(oid: Oid<'_>) -> String {
    oid.to_string()
}

fn identity_sid(certificate: &[u8]) -> Vec<u8> {
    let (issuer, serial) = identity(certificate);
    written(|writer| {
        writer.sequence(|sid| {
            sid.raw(issuer);
            sid.raw(serial);
        });
    })
}

fn synthetic(spec: &Synthetic<'_>) -> Vec<u8> {
    let signer_info = written(|writer| {
        writer.sequence(|info| {
            info.integer_u64(1);
            info.raw(&spec.sid);
            info.sequence(|digest| digest.oid(Hash::Sha256.oid()));
            if let Some(signed) = &spec.signed {
                let mut entries = signed.clone();
                entries.sort();
                info.primitive(Tag::context(0, Form::Constructed), &entries.concat());
            }
            info.sequence(|algorithm| {
                algorithm.oid(&RSA_ENCRYPTION);
                algorithm.null();
            });
            info.octet_string(&[7; 4]);
            if !spec.unsigned.is_empty() {
                info.context(1, Form::Constructed, |set| {
                    for entry in &spec.unsigned {
                        set.raw(entry);
                    }
                });
            }
        });
    });
    let signed_data = written(|writer| {
        writer.sequence(|signed| {
            signed.integer_u64(3);
            signed.set(|digests| digests.sequence(|digest| digest.oid(Hash::Sha256.oid())));
            signed.sequence(|encapsulated| {
                encapsulated.oid(spec.content_type);
                if let Some(content) = spec.content {
                    encapsulated.context(0, Form::Constructed, |explicit| {
                        explicit.octet_string(content);
                    });
                }
            });
            if !spec.certificates.is_empty() {
                signed.context(0, Form::Constructed, |set| {
                    for certificate in &spec.certificates {
                        set.raw(certificate);
                    }
                });
            }
            if !spec.revocations.is_empty() {
                signed.context(1, Form::Constructed, |set| {
                    for revocation in &spec.revocations {
                        set.raw(revocation);
                    }
                });
            }
            signed.constructed(Tag::SET, |signers| {
                for _ in 0..spec.signers {
                    signers.raw(&signer_info);
                }
            });
        });
    });
    content_info(&signed_data)
}

fn timestamp_attributes(certificate_attribute: &[u8]) -> Vec<Vec<u8>> {
    vec![
        written(|writer| attribute(writer, &CONTENT_TYPE, &[&oid_value(&TST_INFO)])),
        written(|writer| attribute(writer, &MESSAGE_DIGEST, &[&octet_value(&[1, 2, 3])])),
        certificate_attribute.to_vec(),
    ]
}

fn octet_value(bytes: &[u8]) -> Vec<u8> {
    written(|writer| writer.octet_string(bytes))
}

fn oid_value(encoded: &[u8]) -> Vec<u8> {
    written(|writer| writer.oid(encoded))
}

fn written<F>(build: F) -> Vec<u8>
where
    F: FnOnce(&mut Writer),
{
    let mut writer = Writer::new();
    build(&mut writer);
    writer.finish()
}

fn failure<T>(result: Result<T, Error>) -> (ErrorCode, &'static str, Option<Asn1Code>) {
    let error = result.err().expect("expected a failure");
    (error.code, error.reason, error.asn1)
}

fn request_for<'data>(
    case: &'data Case,
    issuer: &'data [u8],
    serial: &'data [u8],
) -> DetachedRequest<'data> {
    let mut request = DetachedRequest::new(SIGNER, issuer, serial, case.hash, &case.digest, 256)
        .with_chain(&case.chain);
    if let Some(policy) = case.policy {
        request = request.with_policy(policy);
    }
    if let Some(unix_millis) = case.signing_time {
        request = request.with_signing_time(unix_millis);
    }
    request
}

fn check_parsed_template(case: &Case, certificates: usize, template: &[u8], attributes: &[u8]) {
    let (issuer, serial) = identity(SIGNER);
    let parsed = parse_signed_data(template).unwrap();
    assert_eq!(parsed.version, 1);
    assert_eq!(parsed.digest_algorithms.len(), 1);
    assert_eq!(parsed.digest_algorithms[0], *case.hash.oid());
    assert_eq!(parsed.content_type, DATA);
    assert_eq!(parsed.content, None);
    assert_eq!(parsed.certificates.len(), certificates);
    assert!(parsed.certificates.contains(&SIGNER));
    assert_eq!(parsed.other_certificates, 0);
    assert_eq!(parsed.embedded_revocation(), Revocation::default());
    let info = &parsed.signer_infos[0];
    assert_eq!(info.version, 1);
    let SignerIdentifier::IssuerAndSerial(IssuerSerial {
        issuer: found,
        serial: number,
    }) = &info.sid
    else {
        panic!("expected issuer and serial");
    };
    assert_eq!(*found, issuer);
    assert_eq!(number.bytes(), &serial[2..]);
    assert_eq!(info.digest_algorithm, *case.hash.oid());
    assert_eq!(info.signature_algorithm, RSA_ENCRYPTION);
    assert_eq!(info.signature_parameters, Some([5_u8, 0].as_slice()));
    assert_eq!(info.signature.len(), 256);
    assert_eq!(info.unsigned_attributes, Vec::new());
    assert_eq!(info.timestamp_tokens(), Vec::<&[u8]>::new());
    assert_eq!(
        info.message_digest().unwrap().as_ref(),
        case.digest.as_slice()
    );
    assert_eq!(info.content_type(), Some(Oid::new(&DATA).unwrap()));
    check_template_attributes(case, info, attributes);
}

fn check_template_attributes(case: &Case, info: &SignerInfo<'_>, attributes: &[u8]) {
    let expected_time = case.signing_time.map(|millis| {
        if (-631_152_000_000..2_524_608_000_000).contains(&millis) {
            millis.div_euclid(1_000).saturating_mul(1_000)
        } else {
            millis
        }
    });
    assert_eq!(info.signing_time(), expected_time, "{}", case.name);
    let signed_attributes = info.signed_attributes.as_ref().unwrap();
    assert_eq!(signed_attributes.der, attributes);
    assert_eq!(signed_attributes.raw[0], 0xa0);
    assert_eq!(signed_attributes.raw[1..], attributes[1..]);
    let policy = signed_attributes
        .attributes
        .iter()
        .find(|attribute| attribute.oid == SIGNATURE_POLICY);
    assert_eq!(
        policy.map(|attribute| oid_text(attribute.signature_policy_id().unwrap().unwrap())),
        case.policy.map(|value| value.oid.to_owned())
    );
    let certificate = signed_attributes
        .attributes
        .iter()
        .find(|attribute| attribute.oid == SIGNING_CERTIFICATE_V2)
        .unwrap();
    if let SigningCertificate::Present(binding) = info.signing_certificate() {
        assert!(binding.matches(SIGNER), "{}", case.name);
    } else {
        panic!("missing ESSCertIDv2 in {}", case.name);
    }
    assert_eq!(certificate.values.len(), 1);
}

fn assert_ess_issuer_serial(info: &SignerInfo<'_>, expected_issuer: &[u8], expected_serial: &[u8]) {
    let signed_attributes = info.signed_attributes.as_ref().unwrap();
    let certificate = signed_attributes
        .attributes
        .iter()
        .find(|attribute| attribute.oid == SIGNING_CERTIFICATE_V2)
        .unwrap();
    let mut outer = Reader::children(certificate.values[0]).unwrap();
    let mut certs = Reader::children(outer.expect(Tag::SEQUENCE).unwrap()).unwrap();
    let mut entry = Reader::children(certs.expect(Tag::SEQUENCE).unwrap()).unwrap();
    let hash_tlv = entry.expect(Tag::OCTET_STRING).unwrap();
    assert_eq!(hash_tlv.content(), Hash::Sha256.digest(SIGNER).as_bytes());
    let mut issuer_serial = Reader::children(entry.expect(Tag::SEQUENCE).unwrap()).unwrap();
    let mut general_names = Reader::children(issuer_serial.expect(Tag::SEQUENCE).unwrap()).unwrap();
    let mut dir_name = Reader::children(
        general_names
            .expect(Tag::context(4, Form::Constructed))
            .unwrap(),
    )
    .unwrap();
    let issuer_tlv = dir_name.expect(Tag::SEQUENCE).unwrap();
    assert_eq!(issuer_tlv.raw(), expected_issuer);
    dir_name.finish().unwrap();
    general_names.finish().unwrap();
    let serial_tlv = issuer_serial.expect(Tag::INTEGER).unwrap();
    assert_eq!(serial_tlv.raw(), expected_serial);
    issuer_serial.finish().unwrap();
    entry.finish().unwrap();
}

#[test]
fn detached_templates_match_typescript_goldens() {
    let (issuer, serial) = identity(SIGNER);
    for case in cases() {
        let built = build_detached(&request_for(&case, issuer, serial)).unwrap();
        assert_eq!(
            built.signature_offset,
            built.template.len().saturating_sub(256)
        );
        let embedded = case.chain.len().saturating_add(1);
        let unique = embedded.saturating_sub(usize::from(case.chain.contains(&SIGNER)));
        check_parsed_template(&case, unique, &built.template, &built.signed_attributes);
        let parsed = parse_signed_data(&built.template).unwrap();
        let info = &parsed.signer_infos[0];
        assert_ess_issuer_serial(info, issuer, serial);
        if let Some(expected_policy) = case.policy {
            let parsed_policy = info.signature_policy().unwrap().unwrap();
            assert_eq!(oid_text(parsed_policy.oid), expected_policy.oid);
            assert_eq!(
                parsed_policy.hash_algorithm,
                Some(expected_policy.hash_algorithm)
            );
            assert_eq!(parsed_policy.hash.as_deref(), Some(expected_policy.hash));
        } else {
            assert_eq!(info.signature_policy().unwrap(), None);
        }
        let legacy_attributes = fixture(&format!("{}.attrs.der", case.name));
        let legacy_template = fixture(&format!("{}.template.der", case.name));
        check_parsed_template(&case, embedded, &legacy_template, &legacy_attributes);
    }
}

#[test]
fn finishes_and_matches_templates() {
    let (issuer, serial) = identity(SIGNER);
    let digest = [9_u8; 32];
    let built = build_detached(&DetachedRequest::new(
        SIGNER,
        issuer,
        serial,
        Hash::Sha256,
        &digest,
        256,
    ))
    .unwrap();
    let signature = [0xab_u8; 256];
    let cms = finish(&built.template, &signature).unwrap();
    assert_eq!(cms.len(), built.template.len());
    assert_eq!(&cms[built.signature_offset..], signature.as_slice());
    assert_eq!(
        parse_signed_data(&cms).unwrap().signer_infos[0]
            .signature
            .as_ref(),
        signature.as_slice()
    );
    let mut padded = cms.clone();
    padded.extend_from_slice(&[0; 64]);
    assert_eq!(unpad(&padded).unwrap(), cms.as_slice());
    assert_eq!(
        failure(finish(&built.template, &signature[..255])),
        (
            ErrorCode::Sign,
            "The signature length does not match the CMS signer key.",
            None
        )
    );
    assert_eq!(
        failure(finish(&cms, &signature)),
        (ErrorCode::Decode, "The CMS template is malformed.", None)
    );
    let mut indefinite = vec![0x30, 0x80];
    indefinite.extend_from_slice(parse(&built.template, Mode::Der).unwrap().content());
    indefinite.extend_from_slice(&[0, 0]);
    assert_eq!(
        parse_signed_data(&indefinite).unwrap().signer_infos.len(),
        1
    );
    assert_eq!(
        failure(finish(&indefinite, &signature)),
        (
            ErrorCode::Decode,
            "The CMS template is malformed.",
            Some(Asn1Code::Decode)
        )
    );
}

#[test]
fn builder_embeds_certificates_unchanged_and_once() {
    let (issuer, serial) = identity(SIGNER);
    let digest = [3_u8; 48];
    let unsorted = [0x30, 8, 0x31, 6, 2, 1, 2, 2, 1, 1];
    let request = |chain: &[&[u8]]| {
        build_detached(
            &DetachedRequest::new(SIGNER, issuer, serial, Hash::Sha384, &digest, 512)
                .with_chain(chain),
        )
    };
    let built = request(&[CA, &unsorted, SIGNER, CA]).unwrap();
    let parsed = parse_signed_data(&built.template).unwrap();
    let mut expected = vec![SIGNER, CA, unsorted.as_slice()];
    expected.sort();
    assert_eq!(parsed.certificates, expected);
    let mut indefinite = vec![0x30, 0x80];
    indefinite.extend_from_slice(parse(CA, Mode::Der).unwrap().content());
    indefinite.extend_from_slice(&[0, 0]);
    assert_eq!(
        failure(request(&[&indefinite])),
        (
            ErrorCode::Decode,
            "Failed to read the CMS certificates and signer identity.",
            Some(Asn1Code::Decode)
        )
    );
}

#[test]
fn builder_rejects_invalid_requests() {
    let (issuer, serial) = identity(SIGNER);
    let digest = [1_u8; 32];
    let base = DetachedRequest::new(SIGNER, issuer, serial, Hash::Sha256, &digest, 256);
    let certificates = "Failed to read the CMS certificates and signer identity.";
    let attributes = "Failed to encode the CMS signed attributes.";
    let with = |certificate, issuer_name, serial_number, hash, message_digest, length| {
        failure(build_detached(&DetachedRequest::new(
            certificate,
            issuer_name,
            serial_number,
            hash,
            message_digest,
            length,
        )))
    };
    assert_eq!(
        with(SIGNER, issuer, serial, Hash::Sha1, &[0; 20], 256).0,
        ErrorCode::UnsupportedAlgorithm
    );
    assert_eq!(
        with(SIGNER, issuer, serial, Hash::Sha512, &digest, 256),
        (
            ErrorCode::Sign,
            "The message digest has the wrong length for the selected algorithm.",
            None
        )
    );
    assert_eq!(
        with(SIGNER, issuer, serial, Hash::Sha256, &digest, 0x2001).0,
        ErrorCode::Sign
    );
    assert_eq!(
        with(&SIGNER[..100], issuer, serial, Hash::Sha256, &digest, 256),
        (ErrorCode::Decode, certificates, Some(Asn1Code::Decode))
    );
    assert_eq!(
        with(SIGNER, serial, serial, Hash::Sha256, &digest, 256),
        (ErrorCode::Decode, certificates, Some(Asn1Code::Structure))
    );
    let chain = [serial];
    assert_eq!(
        failure(build_detached(&base.clone().with_chain(&chain))),
        (ErrorCode::Decode, certificates, Some(Asn1Code::Structure))
    );
    let invalid = Policy::new("3.1", Hash::Sha256, &digest, "http://example.test");
    assert_eq!(
        failure(build_detached(&base.clone().with_policy(invalid))),
        (ErrorCode::Encode, attributes, Some(Asn1Code::Oid))
    );
    assert_eq!(
        failure(build_detached(&base.with_signing_time(253_402_300_800_000))),
        (ErrorCode::Encode, attributes, Some(Asn1Code::Structure))
    );
}

#[test]
fn timestamp_requests_match_pkijs_goldens() {
    for line in include_str!("../tests/fixtures/timestamp.manifest").lines() {
        let fields: Vec<&str> = line.split(' ').collect();
        let random: [u8; 16] = hex(fields[3]).try_into().unwrap();
        let request = timestamp_request(algorithm(fields[1]), &hex(fields[2]), random).unwrap();
        assert_eq!(
            request.der,
            fixture(&format!("{}.der", fields[0])),
            "{}",
            fields[0]
        );
        let mut elements = Reader::children(parse(&request.der, Mode::Der).unwrap()).unwrap();
        let _version = elements.expect(Tag::INTEGER).unwrap();
        let _imprint = elements.expect(Tag::SEQUENCE).unwrap();
        assert_eq!(
            elements.expect(Tag::INTEGER).unwrap().content(),
            request.nonce.as_slice()
        );
    }
    assert_eq!(
        failure(timestamp_request(Hash::Sha256, &[0; 20], [0; 16])),
        (
            ErrorCode::Timestamp,
            "The imprint length does not match its hash algorithm.",
            None
        )
    );
    let sha1 = timestamp_request(Hash::Sha1, &[0; 20], [0xff; 16]).unwrap();
    assert_eq!(sha1.nonce[0], 0x7f);
}

#[test]
fn parses_the_openssl_timestamp_token_fixture() {
    let token = parse_timestamp_token(TOKEN).unwrap();
    assert_eq!(token.version, 3);
    assert_eq!(token.content_type, TST_INFO);
    let hash = token.signer_infos[0]
        .timestamp_signing_certificate()
        .unwrap()
        .unwrap();
    assert!(hash.matches(TSA));
    assert!(!hash.matches(CA));
    let info = parse_tst_info(token.content.as_deref().unwrap()).unwrap();
    assert_eq!(info.version, 1);
    assert_eq!(oid_text(info.policy), "1.3.6.1.4.1.12345.1");
    assert_eq!(info.hash_algorithm, *Hash::Sha256.oid());
    assert_eq!(
        info.hashed_message.as_ref(),
        hex("0f234662d7e0ba09506c47a82d9b8b41c44ef5090e200640bb901be9b15eebfa").as_slice()
    );
    assert_eq!(info.serial.bytes(), &[2]);
    assert_eq!(info.gen_time, 1_795_633_468_000);
    assert_eq!(
        info.nonce.unwrap().bytes(),
        hex("00cfc3724024a46695").as_slice()
    );
    assert_eq!(info.accuracy, None);
    assert!(!info.ordering);
    assert_eq!(info.tsa, None);
    assert_eq!(info.extensions, Vec::new());
    assert_eq!(
        failure(parse_timestamp_token(&fixture("sha256-plain.template.der"))),
        (
            ErrorCode::Timestamp,
            "Expected a single RFC 3161 timestamp token with TSTInfo.",
            None
        )
    );
    let (code, reason, asn1) = failure(parse_timestamp_token(&TOKEN[..200]));
    assert_eq!(code, ErrorCode::Timestamp);
    assert_eq!(reason, "Failed to parse the RFC 3161 timestamp token.");
    assert_eq!(asn1, Some(Asn1Code::Decode));
}

#[test]
fn parses_timestamp_responses() {
    let granted = written(|writer| {
        writer.sequence(|response| {
            response.sequence(|status| status.integer_u64(0));
            response.raw(TOKEN);
        });
    });
    let parsed = parse_timestamp_response(&granted).unwrap();
    assert_eq!(parsed.status, 0);
    assert_eq!(parsed.granted_token().unwrap(), TOKEN);
    let rejected = written(|writer| {
        writer.sequence(|response| {
            response.sequence(|status| {
                status.integer_u64(2);
                status.sequence(|text| text.primitive(Tag::UTF8_STRING, b"bad request"));
                status.primitive(Tag::BIT_STRING, &[0x07, 0x80]);
            });
        });
    });
    let refusal = parse_timestamp_response(&rejected).unwrap();
    assert_eq!(refusal.status, 2);
    assert_eq!(refusal.status_strings, vec!["bad request".to_owned()]);
    assert_eq!(refusal.fail_info.as_ref().unwrap().bytes(), &[0x80]);
    assert_eq!(refusal.token, None);
    assert_eq!(
        failure(refusal.granted_token()).1,
        "TSA did not grant a timestamp token."
    );
    let empty = written(|writer| {
        writer.sequence(|response| response.sequence(|status| status.integer_u64(1)));
    });
    assert_eq!(
        failure(parse_timestamp_response(&empty).unwrap().granted_token()).1,
        "TSA response contains no timestamp token."
    );
    let mut trailing = granted;
    trailing.push(0);
    assert_eq!(
        failure(parse_timestamp_response(&trailing)),
        (
            ErrorCode::Timestamp,
            "TSA response contains trailing bytes or malformed DER.",
            None
        )
    );
    assert_eq!(
        failure(parse_timestamp_response(&[0x30, 0x03, 0x02, 0x01, 0x00])),
        (
            ErrorCode::Timestamp,
            "Failed to parse the TSA response.",
            Some(Asn1Code::Structure)
        )
    );
}

fn tst_info_bytes(version: u64, first_extension_critical: u8) -> Vec<u8> {
    written(|writer| {
        writer.sequence(|info| {
            info.integer_u64(version);
            info.oid(&DATA);
            info.sequence(|imprint| {
                imprint.sequence(|identifier| identifier.oid(Hash::Sha1.oid()));
                imprint.octet_string(&[4; 20]);
            });
            info.integer_u64(77);
            info.primitive(Tag::GENERALIZED_TIME, b"20261207120000.5Z");
            info.sequence(|accuracy| {
                accuracy.integer_u64(1);
                accuracy.primitive(Tag::context(0, Form::Primitive), &[10]);
                accuracy.primitive(Tag::context(1, Form::Primitive), &[20]);
            });
            info.primitive(Tag::BOOLEAN, &[0xff]);
            info.integer_u64(5);
            info.context(0, Form::Constructed, |tsa| {
                tsa.primitive(Tag::context(2, Form::Primitive), b"tsa.example");
            });
            info.context(1, Form::Constructed, |extensions| {
                extensions.sequence(|extension| {
                    extension.oid(&OCSP_BASIC);
                    extension.primitive(Tag::BOOLEAN, &[first_extension_critical]);
                    extension.octet_string(&[5, 0]);
                });
                extensions.sequence(|extension| {
                    extension.oid(&DATA);
                    extension.octet_string(&[]);
                });
            });
        });
    })
}

#[test]
fn parses_tst_info_optional_fields() {
    let bytes = tst_info_bytes(1, 0x00);
    let info = parse_tst_info(&bytes).unwrap();
    assert_eq!(info.serial.bytes(), &[77]);
    assert_eq!(info.gen_time, 1_796_644_800_500);
    let accuracy = info.accuracy.unwrap();
    assert_eq!(
        (accuracy.seconds, accuracy.millis, accuracy.micros),
        (Some(1), Some(10), Some(20))
    );
    assert!(info.ordering);
    assert_eq!(info.nonce.unwrap().bytes(), &[5]);
    assert_eq!(info.tsa, Some(b"\x82\x0btsa.example".as_slice()));
    assert_eq!(info.extensions.len(), 2);
    assert!(!info.extensions[0].critical);
    assert_eq!(info.extensions[0].oid, OCSP_BASIC);
    assert_eq!(info.extensions[0].value.as_ref(), &[5, 0]);
    assert!(!info.extensions[1].critical);
    assert_eq!(
        failure(parse_tst_info(&tst_info_bytes(2, 0x00))).1,
        "The RFC 3161 TSTInfo version must be 1."
    );
    assert_eq!(
        failure(parse_tst_info(&tst_info_bytes(1, 0xff))),
        (
            ErrorCode::Timestamp,
            "The RFC 3161 TSTInfo carries an unsupported critical extension.",
            None
        )
    );
    let mut trailing = bytes.clone();
    trailing.push(0);
    assert_eq!(
        failure(parse_tst_info(&trailing)).1,
        "Expected a single RFC 3161 timestamp token with TSTInfo."
    );
    assert_eq!(
        failure(parse_tst_info(&bytes[..bytes.len().saturating_sub(3)])),
        (
            ErrorCode::Timestamp,
            "Failed to parse the RFC 3161 TSTInfo.",
            Some(Asn1Code::Decode)
        )
    );
}

#[test]
fn reads_certificates_revocations_and_unsigned_attributes() {
    let other_ocsp = written(|writer| {
        writer.context(1, Form::Constructed, |other| {
            other.oid(&OCSP_BASIC);
            other.raw(OCSP);
        });
    });
    let other_format = written(|writer| {
        writer.context(1, Form::Constructed, |other| {
            other.oid(&DATA);
            other.null();
        });
    });
    let archival = written(|writer| {
        writer.sequence(|values| {
            values.context(0, Form::Constructed, |crls| {
                crls.sequence(|list| list.raw(CRL));
            });
            values.context(1, Form::Constructed, |ocsps| {
                ocsps.sequence(|list| list.raw(OCSP));
            });
            values.context(2, Form::Constructed, |other| other.sequence(Writer::null));
        });
    });
    let signed_archival =
        written(|writer| attribute(writer, &REVOCATION_ARCHIVAL, &[&archival, &[5, 0]]));
    let unsigned_archival = written(|writer| attribute(writer, &REVOCATION_ARCHIVAL, &[&archival]));
    let token = written(|writer| attribute(writer, &TIMESTAMP_TOKEN, &[TOKEN, TOKEN]));
    let other_certificate = written(|writer| writer.context(3, Form::Constructed, Writer::null));
    let bytes = synthetic(&Synthetic {
        certificates: vec![SIGNER, &other_certificate, CA],
        content: Some(b"attached"),
        revocations: vec![CRL.to_vec(), other_ocsp, other_format],
        sid: written(|writer| writer.primitive(Tag::context(0, Form::Primitive), &[1, 2, 3])),
        signed: Some(vec![signed_archival]),
        unsigned: vec![unsigned_archival, token],
        ..Synthetic::default()
    });
    let parsed = parse_signed_data(&bytes).unwrap();
    assert_eq!(parsed.version, 3);
    assert_eq!(parsed.content.as_deref(), Some(b"attached".as_slice()));
    assert_eq!(parsed.certificates, vec![SIGNER, CA]);
    assert_eq!(parsed.other_certificates, 1);
    assert_eq!(parsed.crls, vec![CRL]);
    assert_eq!(parsed.other_revocations.len(), 2);
    assert_eq!(parsed.other_revocations[0].format, OCSP_BASIC);
    assert_eq!(parsed.other_revocations[0].info, OCSP);
    assert_eq!(parsed.other_revocations[1].info, &[5, 0]);
    let revocation = parsed.embedded_revocation();
    assert_eq!(revocation.crls, vec![CRL, CRL, CRL]);
    assert_eq!(revocation.ocsps, vec![OCSP, OCSP, OCSP]);
    let info = &parsed.signer_infos[0];
    assert_eq!(
        info.sid,
        SignerIdentifier::SubjectKeyIdentifier(vec![1, 2, 3].into())
    );
    assert_eq!(info.timestamp_tokens(), vec![TOKEN, TOKEN]);
    assert_eq!(info.signing_time(), None);
    assert_eq!(info.message_digest(), None);
}

#[test]
fn reads_content_timestamps_only_from_the_signed_attributes() {
    let content = written(|writer| attribute(writer, &CONTENT_TIMESTAMP, &[TOKEN]));
    let signature = written(|writer| attribute(writer, &TIMESTAMP_TOKEN, &[TOKEN, TOKEN]));
    for (signed, unsigned, content_tokens, signature_tokens) in [
        (content.clone(), signature.clone(), 1, 2),
        (signature, content, 0, 0),
    ] {
        let bytes = synthetic(&Synthetic {
            signed: Some(vec![signed]),
            unsigned: vec![unsigned],
            ..Synthetic::default()
        });
        let parsed = parse_signed_data(&bytes).unwrap();
        let info = &parsed.signer_infos[0];
        assert_eq!(info.content_timestamp_tokens(), vec![TOKEN; content_tokens]);
        assert_eq!(info.timestamp_tokens(), vec![TOKEN; signature_tokens]);
    }
}

#[test]
fn reads_constructed_subject_key_identifiers_and_rejects_unknown_revocations() {
    let constructed_key = written(|writer| {
        writer.context(0, Form::Constructed, |key| {
            key.octet_string(&[1]);
            key.octet_string(&[2]);
        });
    });
    let bytes = synthetic(&Synthetic {
        sid: constructed_key,
        signed: None,
        ..Synthetic::default()
    });
    let parsed = parse_signed_data(&bytes).unwrap();
    let info = &parsed.signer_infos[0];
    assert_eq!(
        info.sid,
        SignerIdentifier::SubjectKeyIdentifier(vec![1, 2].into())
    );
    assert_eq!(info.signed_attributes, None);
    assert_eq!(
        failure(info.timestamp_signing_certificate()).0,
        ErrorCode::Timestamp
    );
    let unknown_choice = written(|writer| writer.context(2, Form::Constructed, Writer::null));
    let rejected = synthetic(&Synthetic {
        revocations: vec![unknown_choice],
        ..Synthetic::default()
    });
    assert_eq!(
        failure(parse_signed_data(&rejected)),
        (
            ErrorCode::Decode,
            "Failed to parse the CMS SignedData.",
            Some(Asn1Code::Structure)
        )
    );
}

#[test]
fn signed_attributes_must_be_der() {
    let sorted = synthetic(&Synthetic::default());
    let parsed = parse_signed_data(&sorted).unwrap();
    let attributes = parsed.signer_infos[0].signed_attributes.as_ref().unwrap();
    assert_eq!(attributes.der[0], 0x31);
    assert_eq!(attributes.der[1..], attributes.raw[1..]);
    assert_eq!(
        failure(parse_signed_data(&signed_attribute_list(Vec::new()))).2,
        Some(Asn1Code::Structure)
    );
    let unsorted = written(|writer| {
        writer.sequence(|entry| {
            entry.oid(&DATA);
            entry.primitive(Tag::SET, &[2, 1, 2, 2, 1, 1]);
        });
    });
    let mut long = attributes.attributes.first().map_or_else(Vec::new, |_| {
        written(|writer| attribute(writer, &CONTENT_TYPE, &[&oid_value(&DATA)]))
    });
    long.insert(1, 0x81);
    for entry in [unsorted, long] {
        assert_eq!(
            failure(parse_signed_data(&signed_attribute_list(vec![entry]))),
            (
                ErrorCode::Decode,
                "Failed to parse the CMS SignedData.",
                Some(Asn1Code::Decode)
            )
        );
    }
}

fn signed_attribute_list(attributes: Vec<Vec<u8>>) -> Vec<u8> {
    synthetic(&Synthetic {
        signed: Some(attributes),
        ..Synthetic::default()
    })
}

fn signing_time_of(attributes: Vec<Vec<u8>>) -> Option<i64> {
    let bytes = signed_attribute_list(attributes);
    parse_signed_data(&bytes).unwrap().signer_infos[0].signing_time()
}

#[test]
fn reads_signing_times_with_typescript_semantics() {
    let utc = written(|writer| attribute(writer, &SIGNING_TIME, &[b"\x17\x0d261207120000Z"]));
    let generalized =
        written(|writer| attribute(writer, &SIGNING_TIME, &[b"\x18\x1220261207120000.25Z"]));
    let not_time = written(|writer| attribute(writer, &SIGNING_TIME, &[&[2, 1, 1]]));
    assert_eq!(signing_time_of(vec![utc.clone()]), Some(1_796_644_800_000));
    assert_eq!(signing_time_of(vec![generalized]), Some(1_796_644_800_250));
    assert_eq!(signing_time_of(vec![not_time]), None);
    assert_eq!(signing_time_of(vec![utc.clone(), utc]), None);
}

#[test]
fn reads_signature_policy_identifiers() {
    let policy_of = |values: &[&[u8]], copies: usize| {
        let entry = written(|writer| attribute(writer, &SIGNATURE_POLICY, values));
        let mut entries = vec![entry; copies];
        entries.push(written(|writer| {
            attribute(writer, &CONTENT_TYPE, &[&oid_value(&DATA)]);
        }));
        let bytes = signed_attribute_list(entries);
        let parsed = parse_signed_data(&bytes).unwrap();
        parsed.signer_infos[0]
            .signature_policy()
            .map(|found| found.map(|policy| (oid_text(policy.oid), policy.hash.is_some())))
    };
    let identifier = |body: &dyn Fn(&mut Writer)| written(|writer| writer.sequence(body));
    let hashed = identifier(&|fields| {
        fields.oid(&DATA);
        fields.sequence(|hash| {
            hash.sequence(|algorithm| algorithm.oid(Hash::Sha256.oid()));
            hash.octet_string(&[1; 32]);
        });
    });
    let bare = identifier(&|fields| fields.oid(&DATA));
    let id = "1.2.840.113549.1.7.1".to_owned();
    assert_eq!(policy_of(&[&hashed], 1).unwrap(), Some((id.clone(), true)));
    assert_eq!(policy_of(&[&bare], 1).unwrap(), Some((id, false)));
    assert_eq!(policy_of(&[&[5, 0]], 1).unwrap(), None);
    assert_eq!(policy_of(&[], 0).unwrap(), None);
    let nested = identifier(&|fields| fields.sequence(|inner| inner.oid(&DATA)));
    let short_hash = identifier(&|fields| {
        fields.oid(&DATA);
        fields.sequence(|hash| hash.octet_string(&[1; 32]));
    });
    let trailing = identifier(&|fields| {
        fields.oid(&DATA);
        fields.null();
    });
    for value in [&nested, &short_hash, &trailing, &vec![2, 1, 1]] {
        let (code, reason, asn1) = failure(policy_of(&[value], 1));
        assert_eq!(
            (code, reason),
            (ErrorCode::Decode, "Invalid CMS signed attribute value.")
        );
        assert_eq!(asn1, Some(Asn1Code::Structure));
    }
    assert_eq!(
        failure(policy_of(&[&[6, 1, 0x80]], 1)).2,
        Some(Asn1Code::Structure)
    );
    assert_eq!(failure(policy_of(&[&bare, &hashed], 1)).2, None);
    assert_eq!(failure(policy_of(&[&bare], 2)).2, None);
}

#[test]
fn lists_the_oids_inside_attribute_values() {
    let nested = written(|value| {
        value.sequence(|outer| {
            outer.sequence(|inner| inner.oid(&DATA));
            outer.oid(&TST_INFO);
        });
    });
    let policy = written(|writer| attribute(writer, &SIGNATURE_POLICY, &[&[2, 1, 1], &nested]));
    let bad_oid = written(|writer| attribute(writer, &REVOCATION_ARCHIVAL, &[&[6, 1, 0x80]]));
    let bytes = signed_attribute_list(vec![policy, bad_oid]);
    let parsed = parse_signed_data(&bytes).unwrap();
    let attributes = &parsed.signer_infos[0]
        .signed_attributes
        .as_ref()
        .unwrap()
        .attributes;
    let oids = |index: usize| {
        attributes[index]
            .value_oids()
            .map(|found| found.into_iter().map(oid_text).collect::<Vec<_>>())
    };
    assert_eq!(
        oids(1).unwrap(),
        vec!["1.2.840.113549.1.7.1", "1.2.840.113549.1.9.16.1.4"]
    );
    assert_eq!(failure(oids(0)).2, Some(Asn1Code::Oid));
    assert_eq!(single_value(attributes, &SIGNATURE_POLICY), None);
    assert_eq!(
        single_value(attributes, &REVOCATION_ARCHIVAL)
            .unwrap()
            .raw(),
        &[6, 1, 0x80]
    );
}

fn ess_v1(hash: &[u8]) -> Vec<u8> {
    let value = written(|writer| {
        writer.sequence(|certificate| {
            certificate.sequence(|list| list.sequence(|id| id.octet_string(hash)));
        });
    });
    written(|writer| attribute(writer, &SIGNING_CERTIFICATE, &[&value]))
}

fn ess_v2(identifier: &dyn Fn(&mut Writer)) -> Vec<u8> {
    let value = written(|writer| {
        writer.sequence(|certificate| certificate.sequence(|list| list.sequence(identifier)));
    });
    written(|writer| attribute(writer, &SIGNING_CERTIFICATE_V2, &[&value]))
}

fn ess_hash_of(certificate_attribute: &[u8]) -> Result<Option<(Hash, bool)>, Error> {
    let bytes = signed_attribute_list(timestamp_attributes(certificate_attribute));
    let parsed = parse_signed_data(&bytes)?;
    parsed.signer_infos[0]
        .timestamp_signing_certificate()
        .map(|found| found.map(|hash| (hash.algorithm, hash.matches(TSA))))
}

#[test]
fn reads_ess_signing_certificates() {
    let sha1 = Hash::Sha1.digest(TSA);
    let sha256 = Hash::Sha256.digest(TSA);
    let sha384 = Hash::Sha384.digest(TSA);
    assert_eq!(
        ess_hash_of(&ess_v1(sha1.as_bytes())).unwrap(),
        Some((Hash::Sha1, true))
    );
    let default = ess_v2(&|id| id.octet_string(sha256.as_bytes()));
    assert_eq!(ess_hash_of(&default).unwrap(), Some((Hash::Sha256, true)));
    let explicit = ess_v2(&|id| {
        id.sequence(|identifier| {
            identifier.oid(Hash::Sha384.oid());
            identifier.null();
        });
        id.octet_string(sha384.as_bytes());
        id.sequence(|identity| {
            identity.sequence(|names| {
                names.context(4, Form::Constructed, |name| name.sequence(|_| {}));
            });
            identity.integer_u64(7);
        });
    });
    assert_eq!(ess_hash_of(&explicit).unwrap(), Some((Hash::Sha384, true)));
    let unsupported = ess_v2(&|id| {
        id.sequence(|identifier| identifier.oid(&DATA));
        id.octet_string(sha384.as_bytes());
    });
    assert_eq!(ess_hash_of(&unsupported).unwrap(), None);
    let parameters = ess_v2(&|id| {
        id.sequence(|identifier| {
            identifier.oid(Hash::Sha384.oid());
            identifier.integer_u64(0);
        });
        id.octet_string(sha384.as_bytes());
    });
    assert_eq!(ess_hash_of(&parameters).unwrap(), None);
    let foreign_issuer = ess_v2(&|id| {
        id.octet_string(sha256.as_bytes());
        id.sequence(Writer::null);
    });
    assert_eq!(ess_hash_of(&foreign_issuer).unwrap(), None);
    let too_many = ess_v2(&|id| {
        id.octet_string(sha256.as_bytes());
        id.null();
        id.null();
        id.null();
    });
    assert_eq!(ess_hash_of(&too_many).unwrap(), None);
    let wrong = ess_v2(&|id| id.octet_string(sha1.as_bytes()));
    assert_eq!(ess_hash_of(&wrong).unwrap(), Some((Hash::Sha256, false)));
}

#[test]
fn requires_the_timestamp_signed_attributes() {
    let v1 = ess_v1(Hash::Sha1.digest(TSA).as_bytes());
    let content_type =
        |kind: &[u8]| written(|writer| attribute(writer, &CONTENT_TYPE, &[&oid_value(kind)]));
    let digest =
        |bytes: &[u8]| written(|writer| attribute(writer, &MESSAGE_DIGEST, &[&octet_value(bytes)]));
    let mut duplicated = timestamp_attributes(&v1);
    duplicated.push(ess_v2(&|id| id.octet_string(&[0; 32])));
    let cases = [
        vec![content_type(&TST_INFO), v1.clone()],
        duplicated,
        vec![content_type(&DATA), digest(&[1]), v1.clone()],
        vec![content_type(&TST_INFO), digest(&[]), v1.clone()],
        vec![
            content_type(&TST_INFO),
            content_type(&TST_INFO),
            digest(&[1]),
            v1,
        ],
    ];
    for attributes in cases {
        let bytes = signed_attribute_list(attributes);
        assert_eq!(
            failure(
                parse_signed_data(&bytes).unwrap().signer_infos[0].timestamp_signing_certificate()
            ),
            (
                ErrorCode::Timestamp,
                "TSA timestamp token is missing required signed attributes.",
                None
            )
        );
    }
}

#[test]
fn rejects_malformed_signed_data() {
    let valid = synthetic(&Synthetic::default());
    let mut trailing = valid.clone();
    trailing.push(0);
    assert_eq!(
        failure(parse_signed_data(&trailing)),
        (
            ErrorCode::Decode,
            "CMS ContentInfo contains trailing bytes.",
            None
        )
    );
    let wrong_type = written(|writer| {
        writer.sequence(|info| {
            info.oid(&DATA);
            info.context(0, Form::Constructed, |explicit| explicit.sequence(|_| {}));
        });
    });
    assert_eq!(
        failure(parse_signed_data(&wrong_type)),
        (
            ErrorCode::Decode,
            "CMS ContentInfo is not signedData.",
            None
        )
    );
    for end in 0..valid.len() {
        assert_eq!(
            failure(parse_signed_data(&valid[..end])).0,
            ErrorCode::Decode
        );
    }
    let two = synthetic(&Synthetic {
        signers: 2,
        ..Synthetic::default()
    });
    let parsed = parse_signed_data(&two).unwrap();
    assert_eq!(parsed.signer_infos.len(), 2);
    let none = synthetic(&Synthetic {
        signers: 0,
        ..Synthetic::default()
    });
    assert_eq!(parse_signed_data(&none).unwrap().signer_infos, Vec::new());
    assert_eq!(
        failure(parse_signed_data(&[0x30, 0x80, 0x06, 0x00, 0x00, 0x00])),
        (
            ErrorCode::Decode,
            "Failed to parse the CMS ContentInfo.",
            Some(Asn1Code::Oid)
        )
    );
}

#[test]
fn unpads_signed_data() {
    let malformed = "The CMS contents or zero padding are malformed.";
    let valid = synthetic(&Synthetic::default());
    let mut padded = valid.clone();
    padded.extend_from_slice(&[0; 32]);
    assert_eq!(unpad(&padded).unwrap(), valid.as_slice());
    assert_eq!(unpad(&valid).unwrap(), valid.as_slice());
    let mut dirty = padded.clone();
    dirty[valid.len().saturating_add(3)] = 1;
    assert_eq!(failure(unpad(&dirty)), (ErrorCode::Decode, malformed, None));
    assert_eq!(
        failure(unpad(&[0x31, 0x00])),
        (ErrorCode::Decode, malformed, None)
    );
    assert_eq!(failure(unpad(&[])), (ErrorCode::Decode, malformed, None));
    assert_eq!(
        failure(unpad(&padded[..10])),
        (ErrorCode::Decode, malformed, Some(Asn1Code::Decode))
    );
}

#[test]
fn fuzz_entry_points_survive_fixtures_and_truncations() {
    let template = fixture("sha512-custom-policy-utc-1950.template.der");
    let inputs: [&[u8]; 6] = [TOKEN, &template, SIGNER, CRL, OCSP, &[]];
    let mut seen = 0_usize;
    for input in inputs {
        seen = seen.saturating_add(fuzzing::cms(input));
        seen = seen.saturating_add(fuzzing::timestamp(input));
        for end in (0..input.len()).step_by(97) {
            seen = seen.saturating_add(fuzzing::cms(&input[..end]));
            seen = seen.saturating_add(fuzzing::timestamp(&input[end..]));
        }
    }
    let (issuer, serial) = identity(SIGNER);
    let mut crafted = vec![0x0d];
    for piece in [SIGNER, issuer, serial, &[1; 32]] {
        crafted.extend_from_slice(piece);
        crafted.push(0xfe);
    }
    crafted.extend_from_slice(CA);
    seen = seen.saturating_add(fuzzing::cms(&crafted));
    let mut request = vec![1];
    request.extend_from_slice(&[0; 48]);
    assert!(fuzzing::timestamp(&request) > 0);
    assert!(seen > 0);
}

#[test]
fn ecdsa_detached_templates_finish_variable_der_signatures_and_reject_mismatches() {
    let (issuer, serial) = identity(SIGNER);
    let sha256 = [0x11_u8; 32];
    let sha384 = [0x22_u8; 48];
    assert_eq!(
        failure(build_detached(
            &DetachedRequest::new(SIGNER, issuer, serial, Hash::Sha384, &sha384, 72)
                .with_signature_algorithm(SignatureAlgorithm::EcdsaSha256),
        ))
        .0,
        ErrorCode::UnsupportedAlgorithm
    );
    assert_eq!(
        failure(build_detached(
            &DetachedRequest::new(SIGNER, issuer, serial, Hash::Sha256, &sha256, 104)
                .with_signature_algorithm(SignatureAlgorithm::EcdsaSha384),
        ))
        .0,
        ErrorCode::UnsupportedAlgorithm
    );
    let built = build_detached(
        &DetachedRequest::new(SIGNER, issuer, serial, Hash::Sha256, &sha256, 72)
            .with_signature_algorithm(SignatureAlgorithm::EcdsaSha256),
    )
    .unwrap();
    let parsed_template = parse_signed_data(&built.template).unwrap();
    let info = &parsed_template.signer_infos[0];
    assert_eq!(info.signature_algorithm.to_string(), "1.2.840.10045.4.3.2");
    assert_eq!(info.signature_parameters, None);

    let short_der = written(|writer| {
        writer.sequence(|seq| {
            seq.integer_bytes(&[0x01; 32]);
            seq.integer_bytes(&[0x02; 32]);
        });
    });
    assert_eq!(short_der.len(), 70);
    let cms = finish(&built.template, &short_der).unwrap();
    let parsed = parse_signed_data(&cms).unwrap();
    assert_eq!(
        parsed.signer_infos[0].signature.as_ref(),
        short_der.as_slice()
    );

    let negative_r = written(|writer| {
        writer.sequence(|seq| {
            seq.primitive(Tag::INTEGER, &[0x80, 0x01]);
            seq.integer_u64(1);
        });
    });
    let zero_s = written(|writer| {
        writer.sequence(|seq| {
            seq.integer_u64(1);
            seq.integer_u64(0);
        });
    });
    assert_eq!(failure(finish(&built.template, &[])).0, ErrorCode::Sign);
    assert_eq!(
        failure(finish(&built.template, &[1, 2, 3])).0,
        ErrorCode::Sign
    );
    assert_eq!(
        failure(finish(&built.template, &negative_r)).0,
        ErrorCode::Sign
    );
    assert_eq!(failure(finish(&built.template, &zero_s)).0, ErrorCode::Sign);
}

#[test]
fn attaches_signature_timestamp_token_and_preserves_existing_unsigned_attrs() {
    let base = synthetic(&Synthetic::default());
    let with_ts = attach_signature_timestamp(&base, TOKEN).unwrap();
    let parsed = parse_signed_data(&with_ts).unwrap();
    let signer = &parsed.signer_infos[0];
    assert_eq!(signer.timestamp_tokens(), vec![TOKEN]);
    assert_eq!(signer.signature.as_ref(), &[7; 4]);

    let with_two = attach_signature_timestamp(&with_ts, TOKEN).unwrap();
    let parsed_two = parse_signed_data(&with_two).unwrap();
    assert_eq!(
        parsed_two.signer_infos[0].timestamp_tokens(),
        vec![TOKEN, TOKEN]
    );

    let mut ber_token = vec![0x30, 0x80];
    ber_token.extend_from_slice(parse(TOKEN, Mode::Der).unwrap().content());
    ber_token.extend_from_slice(&[0, 0]);
    let with_ber = attach_signature_timestamp(&with_ts, &ber_token).unwrap();
    let with_three = attach_signature_timestamp(&with_ber, TOKEN).unwrap();
    let parsed_three = parse_signed_data(&with_three).unwrap();
    let mut tokens = parsed_three.signer_infos[0].timestamp_tokens();
    tokens.sort();
    assert_eq!(tokens, vec![ber_token.as_slice(), TOKEN, TOKEN]);

    assert_eq!(
        failure(attach_signature_timestamp(&base, &[0x30, 0x00])).0,
        ErrorCode::Timestamp
    );
    assert_eq!(
        failure(attach_signature_timestamp(&[0x30, 0x00], TOKEN)).0,
        ErrorCode::Decode
    );
}
