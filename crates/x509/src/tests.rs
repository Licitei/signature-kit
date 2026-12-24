use core::{iter, mem, slice, str};

use signature_kit_crypto::hash::Hash;
use signature_kit_der::{self as der, Form, Mode, Tag, Writer};

use super::*;
use crate::path::{LeafUsage, Link, MAX_CANDIDATES, MAX_LENGTH, Path, PathError, Paths, paths};

const COSIGN_ECNPJ: &[u8] = include_bytes!("../tests/fixtures/cosign-ecnpj.der");
const COSIGN_ECPF: &[u8] = include_bytes!("../tests/fixtures/cosign-ecpf.der");
const COSIGN_INTERMEDIATE: &[u8] =
    include_bytes!("../../../tooling/testing/fixtures/cosign/intermediate.der");
const COSIGN_ROOT: &[u8] = include_bytes!("../../../tooling/testing/fixtures/cosign/root.der");
const COSIGN_UNRELATED: &[u8] =
    include_bytes!("../../../tooling/testing/fixtures/cosign/unrelated-root.der");
const LACUNA_FERMAT: &[u8] = include_bytes!("../tests/fixtures/lacuna-fermat.der");
const LACUNA_FROBENIUS: &[u8] = include_bytes!("../tests/fixtures/lacuna-frobenius.der");
const LACUNA_TURING: &[u8] = include_bytes!("../tests/fixtures/lacuna-turing.der");
const LACUNA_WAYNE: &[u8] = include_bytes!("../tests/fixtures/lacuna-wayne.der");
const LOCAL_ECNPJ: &[u8] = include_bytes!("../tests/fixtures/local-ecnpj.der");
const LOCAL_ECPF: &[u8] = include_bytes!("../tests/fixtures/local-ecpf.der");
const SIGNING_TEST: &[u8] = include_bytes!("../tests/fixtures/signing-test.der");
const TEST_CERTIFICATE: &[u8] = include_bytes!("../tests/fixtures/test-certificate.der");
const VALIDATION_CA: &[u8] = include_bytes!("../../../tooling/testing/fixtures/validation/ca.der");
const VALIDATION_CRL: &[u8] =
    include_bytes!("../../../tooling/testing/fixtures/validation/revoked-crl.der");
const VALIDATION_EXPIRED: &[u8] =
    include_bytes!("../../../tooling/testing/fixtures/validation/expired.der");
const VALIDATION_GOOD: &[u8] =
    include_bytes!("../../../tooling/testing/fixtures/validation/good.der");
const VALIDATION_REVOKED: &[u8] =
    include_bytes!("../../../tooling/testing/fixtures/validation/revoked.der");
const VALIDATION_SIGNER: &[u8] =
    include_bytes!("../../../tooling/testing/fixtures/validation/signer.der");
const VALIDATION_TSA: &[u8] =
    include_bytes!("../../../tooling/testing/fixtures/validation/tsa.der");
const VALIDATION_TSA_GOOD: &[u8] =
    include_bytes!("../../../tooling/testing/fixtures/validation/tsa-good.der");
const VALIDATION_UNRELATED: &[u8] =
    include_bytes!("../../../tooling/testing/fixtures/validation/unrelated-root.der");
const VALIDATION_WRONG: &[u8] =
    include_bytes!("../../../tooling/testing/fixtures/validation/wrong-responder.der");

const CERTIFICATES: [&[u8]; 18] = [
    COSIGN_ECNPJ,
    COSIGN_ECPF,
    COSIGN_INTERMEDIATE,
    COSIGN_ROOT,
    COSIGN_UNRELATED,
    LACUNA_FERMAT,
    LACUNA_FROBENIUS,
    LACUNA_TURING,
    LACUNA_WAYNE,
    LOCAL_ECNPJ,
    LOCAL_ECPF,
    SIGNING_TEST,
    TEST_CERTIFICATE,
    VALIDATION_CA,
    VALIDATION_SIGNER,
    VALIDATION_TSA,
    VALIDATION_UNRELATED,
    COSIGN_ROOT,
];
const COSIGN_AT: i64 = 1_893_456_000;
const VALIDATION_AT: i64 = 1_893_456_000;

struct Expected {
    bytes: &'static [u8],
    cnpj: Option<&'static str>,
    cpf: Option<&'static str>,
    holder: HolderKind,
    issuer: &'static str,
    not_after: i64,
    not_before: i64,
    serial: &'static str,
    subject: &'static str,
    subject_alt_name: Option<&'static str>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum SelfIssued {
    No,
    Yes,
}

fn build<'data>(
    leaf: &Certificate<'data>,
    candidates: &[Certificate<'data>],
    roots: &[Certificate<'data>],
    at: i64,
) -> Result<Path<'data>, PathError> {
    build_millis(leaf, candidates, roots, at.saturating_mul(1_000))
}

fn build_millis<'data>(
    leaf: &Certificate<'data>,
    candidates: &[Certificate<'data>],
    roots: &[Certificate<'data>],
    at_millis: i64,
) -> Result<Path<'data>, PathError> {
    paths(leaf, candidates, roots, at_millis, LeafUsage::Any)
        .map(|mut paths| paths.found.swap_remove(0))
}

fn concat(parts: &[&[u8]]) -> Vec<u8> {
    parts.concat()
}

fn context(number: u8, children: &[&[u8]]) -> Vec<u8> {
    tlv(0xa0 | number, &concat(children))
}

fn distinguished_name(value: &[u8], oid: &[u8]) -> Vec<u8> {
    sequence(&[&set(&[&sequence(&[&tlv(0x06, oid), value])])])
}

fn identifier(bytes: &[u8]) -> AlgorithmIdentifier<'_> {
    AlgorithmIdentifier::parse(der::parse(bytes, Mode::Der).unwrap()).unwrap()
}

fn length(len: usize) -> Vec<u8> {
    match u8::try_from(len) {
        Ok(short) if short < 0x80 => vec![short],
        Ok(byte) => vec![0x81, byte],
        Err(_) => {
            let [_, _, _, _, _, _, high, low] = len.to_be_bytes();
            vec![0x82, high, low]
        }
    }
}

fn algorithm() -> Vec<u8> {
    sequence(&[&tlv(0x06, &oids::ECDSA_SHA256)])
}

fn public_key() -> &'static [u8] {
    Certificate::parse(TEST_CERTIFICATE).unwrap().spki.raw
}

fn minimal(validity: &[u8], issuer: &[u8], subject: &[u8], names: Option<&[u8]>) -> Vec<u8> {
    let mut tbs = vec![
        context(0, &[&tlv(0x02, &[0x02])]),
        tlv(0x02, &[0x01]),
        algorithm(),
        issuer.to_vec(),
        validity.to_vec(),
        subject.to_vec(),
        public_key().to_vec(),
    ];
    if let Some(general_names) = names {
        tbs.push(san_extension(general_names));
    }
    let parts: Vec<&[u8]> = tbs.iter().map(Vec::as_slice).collect();
    sequence(&[&sequence(&parts), &algorithm(), &tlv(0x03, &[0x00])])
}

fn minimal_with_tags(
    certificate: u8,
    tbs_tag: u8,
    serial: u8,
    issuer_tag: u8,
    spki: u8,
) -> Vec<u8> {
    let issuer = tlv(
        issuer_tag,
        &set(&[&sequence(&[
            &tlv(0x06, &[0x55, 0x04, 0x03]),
            &tlv(0x0c, b"Issuer"),
        ])]),
    );
    let tbs = tlv(
        tbs_tag,
        &concat(&[
            &tlv(serial, &[0x01]),
            &algorithm(),
            &issuer,
            &utc_validity("240101000000Z", "250101000000Z"),
            &utf8_name("Subject"),
            &concat(&[&[spki], &public_key()[1..]]),
        ]),
    );
    tlv(
        certificate,
        &concat(&[&tbs, &algorithm(), &tlv(0x03, &[0x00])]),
    )
}

fn minimal_with_version(version: &[u8]) -> Vec<u8> {
    let tbs = sequence(&[
        version,
        &tlv(0x02, &[0x01]),
        &algorithm(),
        &utf8_name("Issuer"),
        &utc_validity("240101000000Z", "250101000000Z"),
        &utf8_name("Subject"),
        public_key(),
    ]);
    sequence(&[&tbs, &algorithm(), &tlv(0x03, &[0x00])])
}

fn rebuild<F>(source: &[u8], edit: F) -> Vec<u8>
where
    F: FnOnce(&mut Vec<Vec<u8>>),
{
    let certificate = Certificate::parse(source).unwrap();
    let root = der::parse(source, Mode::Der).unwrap();
    let mut outer = der::Reader::children(root).unwrap();
    let tbs = outer.next().unwrap().unwrap();
    let mut fields = Vec::new();
    let mut reader = der::Reader::children(tbs).unwrap();
    while let Some(field) = reader.next().unwrap() {
        fields.push(field.raw().to_vec());
    }
    edit(&mut fields);
    let parts: Vec<&[u8]> = fields.iter().map(Vec::as_slice).collect();
    let mut signature = vec![0x00];
    signature.extend_from_slice(certificate.signature);
    sequence(&[
        &sequence(&parts),
        certificate.signature_algorithm_id.raw,
        &tlv(0x03, &signature),
    ])
}

fn san_extension(names: &[u8]) -> Vec<u8> {
    context(
        3,
        &[&sequence(&[&sequence(&[
            &tlv(0x06, &[0x55, 0x1d, 0x11]),
            &tlv(0x04, names),
        ])])],
    )
}

fn sequence(children: &[&[u8]]) -> Vec<u8> {
    tlv(0x30, &concat(children))
}

fn set(children: &[&[u8]]) -> Vec<u8> {
    tlv(0x31, &concat(children))
}

fn tlv(tag: u8, content: &[u8]) -> Vec<u8> {
    concat(&[&[tag], &length(content.len()), content])
}

fn utc_validity(before: &str, after: &str) -> Vec<u8> {
    sequence(&[&tlv(23, before.as_bytes()), &tlv(23, after.as_bytes())])
}

fn utf8_name(value: &str) -> Vec<u8> {
    distinguished_name(&tlv(0x0c, value.as_bytes()), &[0x55, 0x04, 0x03])
}

fn with_extensions(source: &[u8], extensions: &[&[u8]]) -> Vec<u8> {
    let list = context(3, &[&sequence(extensions)]);
    rebuild(source, |fields| {
        fields.retain(|field| field.first() != Some(&0xa3));
        fields.push(list);
    })
}

fn written<F>(build_value: F) -> Vec<u8>
where
    F: FnOnce(&mut Writer),
{
    let mut writer = Writer::new();
    build_value(&mut writer);
    writer.finish()
}

#[test]
fn accepts_every_repository_certificate() {
    for bytes in CERTIFICATES {
        let certificate = Certificate::parse(bytes).unwrap();
        assert_eq!(certificate.raw, bytes);
        assert_eq!(certificate.version, Version::V3);
        assert!(matches!(
            certificate.signature_algorithm,
            SignatureAlgorithm::RsaPkcs1(_)
        ));
        assert!(matches!(
            certificate.spki.key,
            PublicKey::Rsa { modulus_bits: 2048 }
        ));
        assert_eq!(certificate.spki.algorithm.oid, oids::RSA_ENCRYPTION);
        assert!(certificate.spki.algorithm.parameters.is_some());
        assert!(certificate.spki.algorithm.hash().is_none());
        assert!(!certificate.extensions.unknown_critical);
        let info = Info::parse(bytes).unwrap();
        assert_eq!(info.public_key_der, certificate.spki.raw);
        assert_eq!(info.validity, certificate.validity);
        assert_eq!(info.subject.raw, certificate.subject.display());
        assert_eq!(info.issuer.raw, certificate.issuer.display());
        assert!(certificate.tbs.len() < certificate.raw.len());
        fuzzing::x509(bytes);
    }
}

#[test]
#[expect(
    clippy::too_many_lines,
    reason = "one test walks one fixture table end to end"
)]
fn info_and_identity_match_the_typescript_outputs() {
    let expected = [
        Expected {
            bytes: LACUNA_TURING,
            cnpj: None,
            cpf: Some("56072386105"),
            holder: HolderKind::ECpf,
            issuer: "CN=Lacuna CA Test v7, OU=IT, O=Lacuna Software, C=BR",
            not_after: 3_313_750_874,
            not_before: 1_735_913_817,
            serial: "4a52ed61fe9f3247ba780ab86ad72bf9",
            subject: "CN=Alan Mathison Turing, O=Lacuna Software, C=BR",
            subject_alt_name: Some(
                "CPF=56072386105, ICP-Brasil-INSS=000000000000, ICP-Brasil-Voter=0000000000000000000, email=testturing@lacunasoftware.com",
            ),
        },
        Expected {
            bytes: LACUNA_FROBENIUS,
            cnpj: None,
            cpf: Some("87378011126"),
            holder: HolderKind::ECpf,
            issuer: "CN=Lacuna CA Test v7, OU=IT, O=Lacuna Software, C=BR",
            not_after: 3_313_751_705,
            not_before: 1_735_914_660,
            serial: "009ef7927b7a6b6e4c94c39b33d86513cf",
            subject: "CN=Ferdinand Georg Frobenius, O=Lacuna Software, C=BR",
            subject_alt_name: Some(
                "CPF=87378011126, ICP-Brasil-INSS=000000000000, ICP-Brasil-Voter=0000000000000000000, email=testfrobenius@lacunasoftware.com",
            ),
        },
        Expected {
            bytes: LACUNA_FERMAT,
            cnpj: None,
            cpf: Some("47363361886"),
            holder: HolderKind::ECpf,
            issuer: "CN=Lacuna CA Test v7, OU=IT, O=Lacuna Software, C=BR",
            not_after: 3_313_751_853,
            not_before: 1_735_914_798,
            serial: "612ac6cfa833a84387ec5b508e63acc9",
            subject: "CN=Pierre de Fermat, O=Lacuna Software, C=BR",
            subject_alt_name: Some(
                "CPF=47363361886, ICP-Brasil-INSS=000000000000, ICP-Brasil-Voter=0000000000000000000, email=test@lacunasoftware.com",
            ),
        },
        Expected {
            bytes: LACUNA_WAYNE,
            cnpj: Some("34785515000166"),
            cpf: None,
            holder: HolderKind::ECnpj,
            issuer: "CN=Lacuna CA Test v7, OU=IT, O=Lacuna Software, C=BR",
            not_after: 3_314_094_260,
            not_before: 1_736_257_460,
            serial: "0097f038478f9675b04e6ef125ef000b11",
            subject: "CN=WAYNE ENTERPRISES INC.:34785515000166, C=BR",
            subject_alt_name: Some(
                "ICP-Brasil-Responsible=010120004789117863100000000000000000289616852TESTESSPAC, ICP-Brasil-Name=BRUCE WAYNE, CNPJ=34785515000166, ICP-Brasil-CEI=000000000000, email=danilob@lacunasoftware.com",
            ),
        },
        Expected {
            bytes: TEST_CERTIFICATE,
            cnpj: None,
            cpf: None,
            holder: HolderKind::Other,
            issuer: "CN=Test Company LTDA, OU=CNPJ:12345678000190, O=Test Org, C=BR",
            not_after: 2_085_095_461,
            not_before: 1_769_735_461,
            serial: "14f1b404a5e5fd9e67a28a9d7197b7d73098fcf8",
            subject: "CN=Test Company LTDA, OU=CNPJ:12345678000190, O=Test Org, C=BR",
            subject_alt_name: None,
        },
        Expected {
            bytes: COSIGN_ECPF,
            cnpj: None,
            cpf: Some("00000000001"),
            holder: HolderKind::ECpf,
            issuer: "CN=SignatureKit Test Intermediate",
            not_after: 2_080_743_635,
            not_before: 1_795_623_635,
            serial: "03",
            subject: "CN=SignatureKit Test Person",
            subject_alt_name: Some("CPF=00000000001"),
        },
        Expected {
            bytes: COSIGN_ECNPJ,
            cnpj: Some("00000000000002"),
            cpf: None,
            holder: HolderKind::ECnpj,
            issuer: "CN=SignatureKit Test Intermediate",
            not_after: 2_080_743_635,
            not_before: 1_795_623_635,
            serial: "04",
            subject: "CN=SignatureKit Test Company",
            subject_alt_name: Some("CNPJ=00000000000002"),
        },
        Expected {
            bytes: LOCAL_ECPF,
            cnpj: None,
            cpf: Some("00000000000"),
            holder: HolderKind::ECpf,
            issuer: "CN=SignatureKit synthetic e-CPF",
            not_after: 2_110_975_432,
            not_before: 1_795_615_432,
            serial: "4573fab2deda54892907623aba75e1dd5439b3a8",
            subject: "CN=SignatureKit synthetic e-CPF",
            subject_alt_name: Some("CPF=00000000000"),
        },
        Expected {
            bytes: LOCAL_ECNPJ,
            cnpj: Some("00000000000000"),
            cpf: None,
            holder: HolderKind::ECnpj,
            issuer: "CN=SignatureKit synthetic e-CNPJ",
            not_after: 2_110_975_432,
            not_before: 1_795_615_432,
            serial: "6ae4448d45e01811107cecd29a1da943221adf44",
            subject: "CN=SignatureKit synthetic e-CNPJ",
            subject_alt_name: Some("CNPJ=00000000000000"),
        },
        Expected {
            bytes: SIGNING_TEST,
            cnpj: None,
            cpf: None,
            holder: HolderKind::Other,
            issuer: "CN=Maria CPF:12345678901, O=TrustSign Tests, C=BR",
            not_after: 2_097_437_704,
            not_before: 1_782_077_704,
            serial: "5a023685fe98007d94ba5c0ae49c32647204942a",
            subject: "CN=Maria CPF:12345678901, O=TrustSign Tests, C=BR",
            subject_alt_name: None,
        },
        Expected {
            bytes: VALIDATION_SIGNER,
            cnpj: None,
            cpf: None,
            holder: HolderKind::Other,
            issuer: "CN=Validation Test CA",
            not_after: 2_110_993_468,
            not_before: 1_795_633_468,
            serial: "1000",
            subject: "CN=Validation Test signer",
            subject_alt_name: None,
        },
    ];
    for case in expected {
        let info = Info::parse(case.bytes).unwrap();
        assert_eq!(info.serial_number, case.serial);
        assert_eq!(info.subject.raw, case.subject);
        assert_eq!(info.issuer.raw, case.issuer);
        assert_eq!(info.subject_alt_name.as_deref(), case.subject_alt_name);
        assert_eq!(info.validity.not_before, case.not_before);
        assert_eq!(info.validity.not_after, case.not_after);
        let identity = info.identity;
        assert_eq!(identity.holder_kind, case.holder);
        assert_eq!(identity.cpf.as_deref(), case.cpf);
        assert_eq!(identity.cnpj.as_deref(), case.cnpj);
    }
    let summary = Info::parse(TEST_CERTIFICATE).unwrap();
    assert_eq!(
        summary.subject.common_name.as_deref(),
        Some("Test Company LTDA")
    );
    assert_eq!(summary.subject.organization.as_deref(), Some("Test Org"));
    assert_eq!(
        summary.subject.organizational_unit.as_deref(),
        Some("CNPJ:12345678000190")
    );
    assert_eq!(summary.subject.country.as_deref(), Some("BR"));
    assert_eq!(summary.subject.state, None);
    assert_eq!(summary.subject.locality, None);
    assert_eq!(
        summary.issuer.common_name.as_deref(),
        Some("Test Company LTDA")
    );
    assert_eq!(HolderKind::ECpf.as_str(), "e-cpf");
    assert_eq!(HolderKind::ECnpj.as_str(), "e-cnpj");
    assert_eq!(HolderKind::Other.as_str(), "other");
}

#[test]
fn info_reproduces_typescript_validity_rules() {
    let issuer = utf8_name("Issuer");
    let subject = utf8_name("Subject");
    let without_seconds_bytes = minimal(
        &utc_validity("2401010000Z", "250101000000Z"),
        &issuer,
        &subject,
        None,
    );
    assert_eq!(
        Info::parse(&without_seconds_bytes).unwrap_err().code,
        ErrorCode::X509ParseFailed
    );
    assert_eq!(
        Certificate::parse(&without_seconds_bytes).unwrap_err().code,
        ErrorCode::X509ParseFailed
    );
    let utc_fraction_bytes = minimal(
        &utc_validity("240101000000.5Z", "250101000000Z"),
        &issuer,
        &subject,
        None,
    );
    assert_eq!(
        Certificate::parse(&utc_fraction_bytes).unwrap_err().code,
        ErrorCode::X509ParseFailed
    );
    let generalized_without_seconds = minimal(
        &sequence(&[&tlv(24, b"205002280102Z"), &tlv(24, b"20510228010203Z")]),
        &issuer,
        &subject,
        None,
    );
    assert_eq!(
        Certificate::parse(&generalized_without_seconds)
            .unwrap_err()
            .code,
        ErrorCode::X509ParseFailed
    );
    let generalized_fraction = minimal(
        &sequence(&[
            &tlv(24, b"20500228010203.25Z"),
            &tlv(24, b"20510228010203Z"),
        ]),
        &issuer,
        &subject,
        None,
    );
    assert_eq!(
        Certificate::parse(&generalized_fraction).unwrap_err().code,
        ErrorCode::X509ParseFailed
    );
    let generalized_bytes = minimal(
        &sequence(&[&tlv(24, b"20500228010203Z"), &tlv(24, b"20510228010203Z")]),
        &issuer,
        &subject,
        None,
    );
    let generalized = Info::parse(&generalized_bytes).unwrap();
    assert_eq!(generalized.validity.not_before, 2_529_622_923);
    for malformed in [
        "241301000000Z",
        "240231000000Z",
        "240101240000Z",
        "240101006000Z",
        "240101000060Z",
        "240101000000",
        "240101000000Z ",
        "240101000000+0000",
        "240101000000+2460",
    ] {
        let error_bytes = minimal(
            &utc_validity(malformed, "250101000000Z"),
            &issuer,
            &subject,
            None,
        );
        let error = Info::parse(&error_bytes).unwrap_err();
        assert_eq!(error.code, ErrorCode::X509ParseFailed, "{malformed}");
    }
    let early_generalized = minimal(
        &sequence(&[&tlv(24, b"20490101000000Z"), &tlv(24, b"20500101000000Z")]),
        &issuer,
        &subject,
        None,
    );
    assert_eq!(
        Info::parse(&early_generalized).unwrap_err().code,
        ErrorCode::X509ParseFailed
    );
    let extra = sequence(&[
        &tlv(23, b"240101000000Z"),
        &tlv(23, b"250101000000Z"),
        &tlv(23, b"250201000000Z"),
    ]);
    assert!(
        Info::parse(&minimal(&extra, &issuer, &subject, None))
            .err()
            .is_some()
    );
    assert!(
        Info::parse(&minimal(
            &utc_validity("250101000000Z", "240101000000Z"),
            &issuer,
            &subject,
            None
        ))
        .err()
        .is_some()
    );
    let parsed = Validity::parse(
        der::parse(&utc_validity("240101000000Z", "250101000000Z"), Mode::Der).unwrap(),
    )
    .unwrap();
    assert!(parsed.contains(1_704_067_200));
    assert!(!parsed.contains(1_704_067_199));
}

#[test]
fn info_reproduces_typescript_structure_rules() {
    for version in [0, 1, 2] {
        assert!(
            Info::parse(&minimal_with_version(&context(
                0,
                &[&tlv(0x02, &[version])]
            )))
            .ok()
            .is_some()
        );
    }
    for malformed in [
        minimal_with_version(&tlv(0x80, &[0x00])),
        minimal_with_version(&context(0, &[&tlv(0x04, &[0x00])])),
        minimal_with_version(&context(0, &[&tlv(0x02, &[0x03])])),
        minimal_with_tags(0x31, 0x30, 0x02, 0x30, 0x30),
        minimal_with_tags(0xa0, 0x30, 0x02, 0x30, 0x30),
        minimal_with_tags(0x30, 0x31, 0x02, 0x30, 0x30),
        minimal_with_tags(0x30, 0xa0, 0x02, 0x30, 0x30),
        minimal_with_tags(0x30, 0x30, 0x04, 0x30, 0x30),
        minimal_with_tags(0x30, 0x30, 0x02, 0x31, 0x30),
        minimal_with_tags(0x30, 0x30, 0x02, 0x30, 0x31),
    ] {
        assert_eq!(
            Info::parse(&malformed).unwrap_err().code,
            ErrorCode::X509ParseFailed
        );
    }
    assert!(
        Info::parse(&minimal_with_tags(0x30, 0x30, 0x02, 0x30, 0x30))
            .ok()
            .is_some()
    );
    let validity = utc_validity("240101000000Z", "250101000000Z");
    let subject = utf8_name("Subject");
    assert!(
        Info::parse(&minimal(&validity, &sequence(&[]), &subject, None))
            .err()
            .is_some()
    );
    assert!(
        Info::parse(&minimal(&validity, &sequence(&[&set(&[])]), &subject, None))
            .err()
            .is_some()
    );
    let custom = minimal(
        &validity,
        &distinguished_name(&tlv(0x0c, b"Custom Issuer"), &[0x2a, 0x03, 0x04]),
        &subject,
        None,
    );
    assert_eq!(
        Info::parse(&custom).unwrap().issuer.raw,
        "1.2.3.4=Custom Issuer"
    );
    let universal = distinguished_name(
        &tlv(0x1c, &[0, 0, 0, 0x4f, 0, 0, 0, 0x6c, 0, 0, 0, 0xe1]),
        &[0x55, 0x04, 0x03],
    );
    let parsed_bytes = minimal(&validity, &utf8_name("Issuer"), &universal, None);
    let parsed = Info::parse(&parsed_bytes).unwrap();
    assert_eq!(parsed.subject.common_name.as_deref(), Some("Ol\u{e1}"));
    assert_eq!(parsed.subject.raw, "CN=Ol\u{e1}");
    let bmp = distinguished_name(
        &tlv(0x1e, &[0xfe, 0xff, 0, 0x4f, 0, 0x6b, 0xd8]),
        &[0x55, 0x04, 0x0a],
    );
    let parsed_bmp_bytes = minimal(&validity, &utf8_name("Issuer"), &bmp, None);
    let parsed_bmp = Info::parse(&parsed_bmp_bytes).unwrap();
    assert_eq!(
        parsed_bmp.subject.organization.as_deref(),
        Some("Ok\u{fffd}")
    );
    let truncated = Info::parse(&[0x30, 0x82, 0x01]).unwrap_err();
    assert_eq!(truncated.code, ErrorCode::X509ParseFailed);
    assert_eq!(truncated.asn1, Some(der::ErrorCode::Decode));
    let empty_serial = rebuild(TEST_CERTIFICATE, |fields| fields[1] = tlv(0x02, &[]));
    assert_eq!(
        Info::parse(&empty_serial).unwrap_err().asn1,
        Some(der::ErrorCode::Decode)
    );
    let blank_issuer = minimal(&validity, &utf8_name(""), &subject, None);
    assert_eq!(
        Info::parse(&blank_issuer).unwrap_err().reason,
        "Missing or invalid issuer."
    );
    for incomplete in [
        rebuild(TEST_CERTIFICATE, |fields| fields[2] = sequence(&[])),
        rebuild(TEST_CERTIFICATE, |fields| fields[6] = sequence(&[])),
        rebuild(TEST_CERTIFICATE, |fields| drop(fields.remove(6))),
    ] {
        assert_eq!(
            Info::parse(&incomplete).unwrap_err().code,
            ErrorCode::X509ParseFailed
        );
    }
    let wrong_oid_class = minimal(
        &validity,
        &sequence(&[&set(&[&sequence(&[
            &tlv(0x86, &[0x55, 0x04, 0x03]),
            &tlv(0x0c, b"x"),
        ])])]),
        &subject,
        None,
    );
    assert_eq!(
        Info::parse(&wrong_oid_class).unwrap_err().asn1,
        Some(der::ErrorCode::Structure)
    );
}

#[test]
fn info_renders_subject_alternative_names_like_typescript() {
    let validity = utc_validity("240101000000Z", "250101000000Z");
    let issuer = utf8_name("Issuer");
    let subject = utf8_name("Subject");
    let render = |names: &[u8]| {
        Info::parse(&minimal(&validity, &issuer, &subject, Some(names)))
            .unwrap()
            .subject_alt_name
    };
    assert_eq!(
        render(&sequence(&[&context(4, &[&utf8_name("Alt Name")])])).as_deref(),
        Some("CN=Alt Name")
    );
    let addresses = sequence(&[
        &tlv(0x87, &[127, 0, 0, 1]),
        &tlv(
            0x87,
            &[0x20, 0x01, 0x0d, 0xb8, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1],
        ),
        &tlv(0x88, &[0x2a, 0x03, 0x04]),
        &tlv(0x87, &[255, 10, 0, 199]),
        &tlv(
            0x87,
            &[
                0xfe, 0x80, 0, 0, 0, 0, 0x0a, 0xbc, 0xff, 0xff, 0, 0, 0, 0, 0x10, 0x00,
            ],
        ),
    ]);
    assert_eq!(
        render(&addresses).as_deref(),
        Some("127.0.0.1, 2001:db8::1, 1.2.3.4, 255.10.0.199, fe80::abc:ffff:0:0:1000")
    );
    let mixed = sequence(&[
        &tlv(0x81, b"a@b.c"),
        &tlv(0x82, b"example.com"),
        &tlv(0x86, b"https://x"),
        &tlv(0x87, &[0; 16]),
        &tlv(0x87, &[0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0]),
        &tlv(0x87, &[1, 2, 3]),
        &tlv(0x82, b""),
        &context(3, &[]),
        &context(5, &[]),
        &context(4, &[&sequence(&[])]),
    ]);
    assert_eq!(
        render(&mixed).as_deref(),
        Some("email=a@b.c, DNS=example.com, URI=https://x, ::, 1:0:1:0:1:0:1:0")
    );
    let icp = sequence(&[
        &context(
            0,
            &[
                &tlv(0x06, &oids::ICP_BRASIL_CPF),
                &context(0, &[&tlv(0x04, b"01011990123456789010000")]),
            ],
        ),
        &context(
            0,
            &[
                &tlv(0x06, &oids::ICP_BRASIL_CNPJ),
                &context(0, &[&tlv(0x0c, b"12.345.678/0001-90")]),
            ],
        ),
        &context(
            0,
            &[
                &tlv(0x06, &[0x60, 0x4c, 0x01, 0x03, 0x08]),
                &context(0, &[&tlv(0x0c, b"OAB")]),
            ],
        ),
        &context(
            0,
            &[&tlv(0x06, &[0x2a, 0x03]), &context(0, &[&sequence(&[])])],
        ),
    ]);
    assert_eq!(
        render(&icp).as_deref(),
        Some("CPF=12345678901, CNPJ=12345678000190, ICP-Brasil-OAB=OAB, 1.2.3=")
    );
    assert_eq!(render(&sequence(&[])).as_deref(), Some(""));
    let unwrapped = context(0, &[&tlv(0x06, &[0x2a, 0x03]), &tlv(0x0c, b"x")]);
    for malformed in [
        tlv(0x04, b"x"),
        sequence(&[&tlv(0x83, b"raw")]),
        sequence(&[&tlv(0x0c, b"")]),
        sequence(&[&tlv(0x30, &[])]),
        sequence(&[&context(4, &[])]),
        sequence(&[&tlv(0x80, b"x")]),
        sequence(&[&context(0, &[&tlv(0x06, &[0x2a, 0x03])])]),
        sequence(&[&unwrapped]),
    ] {
        assert_eq!(
            Info::parse(&minimal(&validity, &issuer, &subject, Some(&malformed)))
                .unwrap_err()
                .code,
            ErrorCode::X509ParseFailed
        );
    }
    let bad_registered = minimal(
        &validity,
        &issuer,
        &subject,
        Some(&sequence(&[&tlv(0x88, &[0x80, 0x01])])),
    );
    assert_eq!(
        Info::parse(&bad_registered).unwrap_err().asn1,
        Some(der::ErrorCode::Oid)
    );
}

#[test]
fn rejects_conflicting_icp_brasil_identifiers() {
    let read = |values: &[(&[u8], &[u8])]| {
        let entries: Vec<Vec<u8>> = values
            .iter()
            .map(|(oid, text)| context(0, &[&tlv(0x06, oid), &context(0, &[&tlv(0x0c, text)])]))
            .collect();
        let names = tlv(0x30, &entries.concat());
        let san = sequence(&[&tlv(0x06, &oids::SUBJECT_ALT_NAME), &tlv(0x04, &names)]);
        Info::parse(&with_extensions(COSIGN_ECPF, &[&san])).map(|info| info.identity.cpf)
    };
    let first: (&[u8], &[u8]) = (&oids::ICP_BRASIL_CPF, b"0101199011111111111");
    let second: (&[u8], &[u8]) = (&oids::ICP_BRASIL_CPF, b"0101199022222222222");
    let unreadable: (&[u8], &[u8]) = (&oids::ICP_BRASIL_CPF, b"unreadable");
    assert_eq!(read(&[first]).unwrap().as_deref(), Some("11111111111"));
    assert_eq!(
        read(&[first, first]).unwrap().as_deref(),
        Some("11111111111")
    );
    for pair in [[first, second], [second, first], [first, unreadable]] {
        assert_eq!(
            read(&pair).unwrap_err().reason,
            "Conflicting ICP-Brasil identifiers in subjectAltName."
        );
    }
}

#[test]
fn identity_reproduces_typescript_regexes() {
    let leaf = |text: &[u8], oid: &[u8]| {
        let names = sequence(&[&context(
            0,
            &[&tlv(0x06, oid), &context(0, &[&tlv(0x0c, text)])],
        )]);
        let san = sequence(&[&tlv(0x06, &oids::SUBJECT_ALT_NAME), &tlv(0x04, &names)]);
        Info::parse(&with_extensions(COSIGN_ECPF, &[&san]))
            .unwrap()
            .identity
    };
    assert_eq!(
        leaf(b"12345678901", &oids::ICP_BRASIL_CPF).cpf.as_deref(),
        Some("12345678901")
    );
    assert_eq!(
        leaf(b"0101199012345678901", &oids::ICP_BRASIL_CPF)
            .cpf
            .as_deref(),
        Some("12345678901")
    );
    assert_eq!(
        leaf(b"01011990123456789019999", &oids::ICP_BRASIL_CPF)
            .cpf
            .as_deref(),
        Some("12345678901")
    );
    assert_eq!(leaf(b"123456789012", &oids::ICP_BRASIL_CPF).cpf, None);
    assert_eq!(
        leaf(b"1234567890a", &oids::ICP_BRASIL_CPF).holder_kind,
        HolderKind::ECpf
    );
    assert_eq!(
        leaf(b"12345678000190", &oids::ICP_BRASIL_CNPJ)
            .cnpj
            .as_deref(),
        Some("12345678000190")
    );
    assert_eq!(
        leaf(b"12.345.678/0001-90", &oids::ICP_BRASIL_CNPJ).cnpj,
        None
    );
    assert_eq!(
        leaf(b"12.345.678/0001-90", &oids::ICP_BRASIL_CNPJ).holder_kind,
        HolderKind::ECnpj
    );
    assert_eq!(
        leaf(b"\xef\xbb\xbf12345678901", &oids::ICP_BRASIL_CPF)
            .cpf
            .as_deref(),
        Some("12345678901")
    );
    assert_eq!(leaf(b"x", &[0x2a, 0x03]).holder_kind, HolderKind::Other);
}

#[test]
#[expect(
    clippy::cognitive_complexity,
    reason = "one test walks one fixture table end to end"
)]
fn parses_extensions_of_an_icp_brasil_leaf() {
    let turing = Certificate::parse(LACUNA_TURING).unwrap();
    let extensions = &turing.extensions;
    assert_eq!(
        extensions.basic_constraints,
        Some(BasicConstraints {
            ca: false,
            path_len: None
        })
    );
    let usage = extensions.key_usage.unwrap();
    assert!(usage.contains(KeyUsageBit::DigitalSignature));
    assert!(usage.contains(KeyUsageBit::ContentCommitment));
    assert!(usage.contains(KeyUsageBit::KeyEncipherment));
    for absent in [
        KeyUsageBit::DataEncipherment,
        KeyUsageBit::KeyAgreement,
        KeyUsageBit::KeyCertSign,
        KeyUsageBit::CrlSign,
        KeyUsageBit::EncipherOnly,
        KeyUsageBit::DecipherOnly,
    ] {
        assert!(!usage.contains(absent));
    }
    assert_eq!(usage.bits(), 0xe000);
    assert!(extensions.find(&oids::KEY_USAGE).unwrap().critical);
    assert!(extensions.all.iter().any(|extension| extension.critical));
    assert_eq!(
        extensions.authority_key_identifier,
        Some(
            [
                0xb3, 0xba, 0xa8, 0x2a, 0x89, 0xbd, 0x5b, 0xe2, 0xf4, 0xff, 0x8e, 0x5a, 0x82, 0x69,
                0x60, 0xf8, 0x59, 0xe9, 0xac, 0x50
            ]
            .as_slice()
        )
    );
    let names = extensions.subject_alt_name.as_ref().unwrap();
    assert_eq!(names.len(), 4);
    assert!(
        matches!(names.first(), Some(GeneralName::OtherName { type_id, .. }) if *type_id == oids::ICP_BRASIL_CPF)
    );
    assert_eq!(
        names.get(3),
        Some(&GeneralName::Rfc822Name(b"testturing@lacunasoftware.com"))
    );
    assert_eq!(
        extensions
            .certificate_policies
            .iter()
            .map(ToString::to_string)
            .collect::<Vec<_>>(),
        ["2.16.76.1.2.1.0"]
    );
    assert_eq!(
        extensions.crl_distribution_points,
        [
            b"http://ca.lacunasoftware.com/crls/lacuna-ca-test-v7.crl".as_slice(),
            b"http://ca.lacunasoftware.com.br/crls/lacuna-ca-test-v7.crl"
        ]
    );
    assert_eq!(
        extensions.authority_info_access.ca_issuers,
        [
            b"http://ca.lacunasoftware.com/certs/lacuna-ca-test-v7.cer".as_slice(),
            b"http://ca.lacunasoftware.com.br/certs/lacuna-ca-test-v7.cer"
        ]
    );
    assert_eq!(extensions.authority_info_access.ocsp.len(), 0);
    assert_eq!(
        extensions.extended_key_usage.as_ref().map(Vec::len),
        Some(2)
    );
    assert_eq!(extensions.all.len(), 8);
    assert_eq!(
        turing.subject.get(&oids::COMMON_NAME),
        Some("Alan Mathison Turing")
    );
    assert_eq!(
        turing
            .subject
            .attributes
            .first()
            .map(|attribute| attribute.text.as_str()),
        Some("BR")
    );
    assert!(
        turing
            .subject
            .attributes
            .iter()
            .all(|attribute| attribute.value.raw().len() > 2)
    );
    assert_eq!(turing.serial.bytes().first(), Some(&0x4a));
    assert!(matches!(
        turing.signature_algorithm,
        SignatureAlgorithm::RsaPkcs1(Hash::Sha512)
    ));
    assert!(!turing.is_self_issued());
    assert!(!turing.is_timestamp_authority());
    assert!(!turing.is_ocsp_signer());
}

#[test]
fn parses_ca_and_timestamp_certificates() {
    let intermediate = Certificate::parse(COSIGN_INTERMEDIATE).unwrap();
    assert_eq!(
        intermediate.extensions.basic_constraints,
        Some(BasicConstraints {
            ca: true,
            path_len: Some(0)
        })
    );
    assert!(
        intermediate
            .extensions
            .key_usage
            .unwrap()
            .contains(KeyUsageBit::KeyCertSign)
    );
    assert_eq!(
        intermediate
            .extensions
            .subject_key_identifier
            .map(<[u8]>::len),
        Some(20)
    );
    let root = Certificate::parse(COSIGN_ROOT).unwrap();
    assert!(root.is_self_issued());
    assert_eq!(root.extensions.basic_constraints.unwrap().path_len, Some(1));
    let tsa = Certificate::parse(VALIDATION_TSA).unwrap();
    assert!(tsa.is_timestamp_authority());
    assert!(
        !Certificate::parse(VALIDATION_SIGNER)
            .unwrap()
            .is_timestamp_authority()
    );
    let non_critical = with_extensions(
        VALIDATION_TSA,
        &[&sequence(&[
            &tlv(0x06, &oids::EXTENDED_KEY_USAGE),
            &tlv(
                0x04,
                &sequence(&[&tlv(0x06, &oids::KEY_PURPOSE_TIME_STAMPING)]),
            ),
        ])],
    );
    assert!(
        !Certificate::parse(&non_critical)
            .unwrap()
            .is_timestamp_authority()
    );
    let ocsp_signer = with_extensions(
        VALIDATION_TSA,
        &[&sequence(&[
            &tlv(0x06, &oids::EXTENDED_KEY_USAGE),
            &tlv(
                0x04,
                &sequence(&[&tlv(0x06, &oids::KEY_PURPOSE_OCSP_SIGNING)]),
            ),
        ])],
    );
    assert!(Certificate::parse(&ocsp_signer).unwrap().is_ocsp_signer());
}

#[test]
fn rejects_structural_certificate_violations() {
    let duplicate_extension = sequence(&[
        &tlv(0x06, &oids::BASIC_CONSTRAINTS),
        &tlv(0x04, &sequence(&[])),
    ]);
    let duplicate = with_extensions(
        VALIDATION_SIGNER,
        &[&duplicate_extension, &duplicate_extension],
    );
    assert_eq!(
        Certificate::parse(&duplicate).unwrap_err().reason,
        "Duplicate extension"
    );
    let unknown_critical = with_extensions(
        VALIDATION_SIGNER,
        &[&sequence(&[
            &tlv(0x06, &[0x2a, 0x03]),
            &tlv(0x01, &[0xff]),
            &tlv(0x04, &[0x05, 0x00]),
        ])],
    );
    let flagged = Certificate::parse(&unknown_critical).unwrap();
    assert!(flagged.extensions.unknown_critical);
    let explicit_false = with_extensions(
        VALIDATION_SIGNER,
        &[&sequence(&[
            &tlv(0x06, &[0x2a, 0x03]),
            &tlv(0x01, &[0x00]),
            &tlv(0x04, &[0x05, 0x00]),
        ])],
    );
    assert!(
        !Certificate::parse(&explicit_false)
            .unwrap()
            .extensions
            .unknown_critical
    );
    let bad_key_usage = with_extensions(
        VALIDATION_SIGNER,
        &[&sequence(&[
            &tlv(0x06, &oids::KEY_USAGE),
            &tlv(0x04, &[0x04, 0x00]),
        ])],
    );
    assert!(Certificate::parse(&bad_key_usage).err().is_some());
    let v1_with_extensions = rebuild(VALIDATION_SIGNER, |fields| {
        drop(fields.remove(0));
    });
    assert_eq!(
        Certificate::parse(&v1_with_extensions).unwrap_err().reason,
        "Extensions require version 3"
    );
    let v1 = rebuild(VALIDATION_SIGNER, |fields| {
        drop(fields.remove(0));
        fields.retain(|field| field.first() != Some(&0xa3));
    });
    let parsed_v1 = Certificate::parse(&v1).unwrap();
    assert_eq!(parsed_v1.version, Version::V1);
    assert_eq!(parsed_v1.extensions, Extensions::default());
    let v2_unique = rebuild(VALIDATION_SIGNER, |fields| {
        fields[0] = context(0, &[&tlv(0x02, &[0x01])]);
        fields.retain(|field| field.first() != Some(&0xa3));
        fields.push(tlv(0x81, &[0x00, 0x01]));
        fields.push(tlv(0x82, &[0x00, 0x02]));
    });
    assert_eq!(Certificate::parse(&v2_unique).unwrap().version, Version::V2);
    let v1_unique = rebuild(&v1, |fields| fields.push(tlv(0x81, &[0x00, 0x01])));
    assert!(Certificate::parse(&v1_unique).err().is_some());
    let mismatched = rebuild(VALIDATION_SIGNER, |fields| {
        fields[2] = sequence(&[&tlv(0x06, &oids::SHA1_RSA), &tlv(0x05, &[])]);
    });
    assert!(Certificate::parse(&mismatched).err().is_some());
    let empty_issuer = rebuild(VALIDATION_SIGNER, |fields| fields[3] = sequence(&[]));
    assert!(Certificate::parse(&empty_issuer).err().is_some());
    let bad_version = rebuild(VALIDATION_SIGNER, |fields| {
        fields[0] = context(0, &[&tlv(0x02, &[0x05])]);
    });
    assert!(Certificate::parse(&bad_version).err().is_some());
    let early_generalized = rebuild(VALIDATION_SIGNER, |fields| {
        fields[4] = sequence(&[&tlv(24, b"20300101000000Z"), &tlv(24, b"20500101000000Z")]);
    });
    assert_eq!(
        Certificate::parse(&early_generalized).unwrap_err().reason,
        "Unsupported time format."
    );
    let mut indefinite = VALIDATION_SIGNER.to_vec();
    indefinite[1] = 0x80;
    assert_eq!(
        Certificate::parse(&indefinite).unwrap_err().asn1,
        Some(der::ErrorCode::Decode)
    );
    let mut trailing = VALIDATION_SIGNER.to_vec();
    trailing.push(0);
    assert!(Certificate::parse(&trailing).err().is_some());
    for cut in [1, 4, 100, VALIDATION_SIGNER.len().saturating_sub(1)] {
        let error = Certificate::parse(&VALIDATION_SIGNER[..cut]).unwrap_err();
        assert_eq!(error.code, ErrorCode::X509ParseFailed);
        assert_eq!(error.code.as_str(), "certificates.X509_PARSE_FAILED");
        assert_ne!(error.to_string().len(), 0);
    }
    let unchanged = rebuild(VALIDATION_SIGNER, |_| {});
    assert_eq!(unchanged, VALIDATION_SIGNER);
    let mut unaligned = unchanged;
    let unused = unaligned.len().saturating_sub(257);
    unaligned[unused] = 0x01;
    assert!(Certificate::parse(&unaligned).err().is_some());
}

#[test]
fn parses_general_names_and_extension_values() {
    let name_der = utf8_name("Dir");
    let other = context(
        0,
        &[&tlv(0x06, &[0x2a, 0x03]), &context(0, &[&tlv(0x0c, b"v")])],
    );
    let other_tlv = der::parse(&other, Mode::Der).unwrap();
    assert!(matches!(
        GeneralName::parse(other_tlv).unwrap(),
        GeneralName::OtherName { .. }
    ));
    let directory = context(4, &[&name_der]);
    let parsed = GeneralName::parse(der::parse(&directory, Mode::Der).unwrap()).unwrap();
    assert!(matches!(&parsed, GeneralName::DirectoryName(name) if name.display() == "CN=Dir"));
    for (bytes, expected) in [
        (tlv(0x81, b"m"), GeneralName::Rfc822Name(b"m")),
        (tlv(0x82, b"d"), GeneralName::DnsName(b"d")),
        (tlv(0x86, b"u"), GeneralName::Uri(b"u")),
        (
            tlv(0x87, &[1, 2, 3, 4]),
            GeneralName::IpAddress(&[1, 2, 3, 4]),
        ),
    ] {
        let tlv_value = der::parse(&bytes, Mode::Der).unwrap();
        let general = GeneralName::parse(tlv_value).unwrap();
        assert_eq!(mem::discriminant(&general), mem::discriminant(&expected));
    }
    let registered = tlv(0x88, &[0x2a, 0x03]);
    assert!(matches!(
        GeneralName::parse(der::parse(&registered, Mode::Der).unwrap()).unwrap(),
        GeneralName::RegisteredId(_)
    ));
    let x400 = context(3, &[]);
    assert!(matches!(
        GeneralName::parse(der::parse(&x400, Mode::Der).unwrap()).unwrap(),
        GeneralName::X400Address(_)
    ));
    let edi = context(5, &[]);
    assert!(matches!(
        GeneralName::parse(der::parse(&edi, Mode::Der).unwrap()).unwrap(),
        GeneralName::EdiPartyName(_)
    ));
    for invalid in [
        tlv(0x0c, b"x"),
        tlv(0x89, b"x"),
        context(1, &[]),
        context(0, &[&tlv(0x06, &[0x2a])]),
    ] {
        assert!(
            GeneralName::parse(der::parse(&invalid, Mode::Der).unwrap())
                .err()
                .is_some()
        );
    }
    let extension = sequence(&[
        &tlv(0x06, &oids::KEY_USAGE),
        &tlv(0x01, &[0xff]),
        &tlv(0x04, &tlv(0x03, &[0x07, 0x80])),
    ]);
    let parsed_extension = Extension::parse(der::parse(&extension, Mode::Der).unwrap()).unwrap();
    assert!(parsed_extension.critical);
    assert_eq!(
        KeyUsage::parse(parsed_extension.value).unwrap().bits(),
        0x8000
    );
    let aia = sequence(&[
        &tlv(0x06, &oids::AUTHORITY_INFO_ACCESS),
        &tlv(
            0x04,
            &sequence(&[
                &sequence(&[&tlv(0x06, &oids::OCSP), &tlv(0x86, b"http://ocsp")]),
                &sequence(&[&tlv(0x06, &oids::CA_ISSUERS), &tlv(0x86, b"http://ca")]),
                &sequence(&[&tlv(0x06, &[0x2a, 0x03]), &tlv(0x86, b"http://other")]),
                &sequence(&[&tlv(0x06, &oids::OCSP), &tlv(0x82, b"dns")]),
            ]),
        ),
    ]);
    let points = sequence(&[
        &tlv(0x06, &oids::CRL_DISTRIBUTION_POINTS),
        &tlv(
            0x04,
            &sequence(&[
                &sequence(&[&context(0, &[&context(0, &[&tlv(0x86, b"http://crl")])])]),
                &sequence(&[
                    &context(0, &[&context(1, &[])]),
                    &tlv(0x81, &[0x00]),
                    &context(2, &[]),
                ]),
            ]),
        ),
    ]);
    let access_bytes = with_extensions(VALIDATION_SIGNER, &[&aia, &points]);
    let access = Certificate::parse(&access_bytes).unwrap();
    assert_eq!(
        access.extensions.authority_info_access.ocsp,
        [b"http://ocsp".as_slice()]
    );
    assert_eq!(
        access.extensions.authority_info_access.ca_issuers,
        [b"http://ca".as_slice()]
    );
    assert_eq!(
        access.extensions.crl_distribution_points,
        [b"http://crl".as_slice()]
    );
    let section_bytes = sequence(&[&aia]);
    let section = Extensions::parse(der::parse(&section_bytes, Mode::Der).unwrap()).unwrap();
    assert_eq!(section.all.len(), 1);
    assert!(!section.all.iter().any(|entry| entry.critical));
}

#[test]
fn classifies_signature_algorithms_and_keys() {
    let classify = |bytes: &[u8]| SignatureAlgorithm::from_identifier(&identifier(bytes));
    let null = tlv(0x05, &[]);
    assert_eq!(
        classify(&sequence(&[&tlv(0x06, &oids::SHA256_RSA), &null])).unwrap(),
        SignatureAlgorithm::RsaPkcs1(Hash::Sha256)
    );
    assert_eq!(
        classify(&sequence(&[&tlv(0x06, &oids::SHA1_RSA)])).unwrap(),
        SignatureAlgorithm::RsaPkcs1(Hash::Sha1)
    );
    assert_eq!(
        classify(&sequence(&[
            &tlv(0x06, &oids::SHA384_RSA),
            &tlv(0x02, &[1])
        ]))
        .unwrap(),
        SignatureAlgorithm::Unsupported
    );
    assert_eq!(
        classify(&sequence(&[&tlv(0x06, &oids::ECDSA_SHA384)])).unwrap(),
        SignatureAlgorithm::Ecdsa(Hash::Sha384)
    );
    assert_eq!(
        classify(&sequence(&[&tlv(0x06, &oids::ECDSA_SHA256), &null])).unwrap(),
        SignatureAlgorithm::Unsupported
    );
    assert_eq!(
        classify(&sequence(&[&tlv(0x06, &[0x2a, 0x03])])).unwrap(),
        SignatureAlgorithm::Unsupported
    );
    assert_eq!(
        classify(&sequence(&[&tlv(0x06, &oids::RSA_PSS)])).unwrap(),
        SignatureAlgorithm::RsaPss {
            hash: Hash::Sha1,
            mgf_hash: Hash::Sha1,
            salt_len: 20
        }
    );
    let sha256 = sequence(&[&tlv(0x06, Hash::Sha256.oid()), &null]);
    let pss = sequence(&[
        &tlv(0x06, &oids::RSA_PSS),
        &sequence(&[
            &context(0, &[&sha256]),
            &context(1, &[&sequence(&[&tlv(0x06, &oids::MGF1), &sha256])]),
            &context(2, &[&tlv(0x02, &[0x20])]),
            &context(3, &[&tlv(0x02, &[0x01])]),
        ]),
    ]);
    assert_eq!(
        classify(&pss).unwrap(),
        SignatureAlgorithm::RsaPss {
            hash: Hash::Sha256,
            mgf_hash: Hash::Sha256,
            salt_len: 32
        }
    );
    let odd_trailer = sequence(&[
        &tlv(0x06, &oids::RSA_PSS),
        &sequence(&[&context(3, &[&tlv(0x02, &[0x02])])]),
    ]);
    assert_eq!(
        classify(&odd_trailer).unwrap(),
        SignatureAlgorithm::Unsupported
    );
    assert!(
        classify(&sequence(&[&tlv(0x06, &oids::RSA_PSS), &null]))
            .err()
            .is_some()
    );
    assert_eq!(identifier(&sha256).hash(), Some(Hash::Sha256));
    assert!(
        AlgorithmIdentifier::parse(der::parse(&tlv(0x05, &[]), Mode::Der).unwrap())
            .err()
            .is_some()
    );
    let ec_key = |curve: &[u8], width: usize| {
        let mut point = vec![0x01; width * 2 + 2];
        point[..2].copy_from_slice(&[0x00, 0x04]);
        let spki = sequence(&[
            &sequence(&[&tlv(0x06, &oids::EC_PUBLIC_KEY), &tlv(0x06, curve)]),
            &tlv(0x03, &point),
        ]);
        SubjectPublicKeyInfo::parse(der::parse(&spki, Mode::Der).unwrap())
            .unwrap()
            .key
    };
    assert_eq!(
        ec_key(&oids::P256, 32),
        PublicKey::Ec { curve: Curve::P256 }
    );
    assert_eq!(
        ec_key(&oids::P384, 48),
        PublicKey::Ec { curve: Curve::P384 }
    );
    assert_eq!(
        ec_key(&oids::P521, 66),
        PublicKey::Ec { curve: Curve::P521 }
    );
    assert_eq!(ec_key(&[0x2a, 0x03], 32), PublicKey::Unsupported);
    let malformed_rsa = sequence(&[
        &sequence(&[&tlv(0x06, &oids::RSA_ENCRYPTION), &null]),
        &tlv(0x03, &[0x00, 0x05, 0x00]),
    ]);
    assert!(
        SubjectPublicKeyInfo::parse(der::parse(&malformed_rsa, Mode::Der).unwrap())
            .err()
            .is_some()
    );
    assert_eq!(
        [Curve::P256, Curve::P384, Curve::P521].map(Curve::coordinate_len),
        [32, 48, 66]
    );
}

#[test]
fn converts_ecdsa_signatures_to_fixed_width() {
    let signature = sequence(&[&tlv(0x02, &[0x00, 0x80, 0x01]), &tlv(0x02, &[0x05])]);
    let raw = ecdsa_signature_to_raw(&signature, Curve::P256).unwrap();
    assert_eq!(raw.len(), 64);
    assert_eq!(raw.get(30..32), Some([0x80, 0x01].as_slice()));
    assert_eq!(raw.last(), Some(&0x05));
    assert_eq!(
        ecdsa_signature_to_raw(&signature, Curve::P521)
            .unwrap()
            .len(),
        132
    );
    let too_wide = sequence(&[&tlv(0x02, &[0x01; 33]), &tlv(0x02, &[0x01])]);
    assert!(
        ecdsa_signature_to_raw(&too_wide, Curve::P256)
            .err()
            .is_some()
    );
    let negative = sequence(&[&tlv(0x02, &[0x80]), &tlv(0x02, &[0x01])]);
    assert!(
        ecdsa_signature_to_raw(&negative, Curve::P256)
            .err()
            .is_some()
    );
    let zero = sequence(&[&tlv(0x02, &[0x00]), &tlv(0x02, &[0x01])]);
    assert!(ecdsa_signature_to_raw(&zero, Curve::P256).err().is_some());
    assert!(
        ecdsa_signature_to_raw(&tlv(0x02, &[0x01]), Curve::P256)
            .err()
            .is_some()
    );
    assert!(
        ecdsa_signature_to_raw(&[0x30, 0x80, 0x00, 0x00], Curve::P256)
            .err()
            .is_some()
    );
}

#[test]
#[expect(
    clippy::too_many_lines,
    reason = "one test walks one fixture table end to end"
)]
#[expect(
    clippy::cognitive_complexity,
    reason = "one test walks one fixture table end to end"
)]
fn builds_paths_like_the_cms_verifier() {
    let leaf = Certificate::parse(COSIGN_ECPF).unwrap();
    let intermediate = Certificate::parse(COSIGN_INTERMEDIATE).unwrap();
    let root = Certificate::parse(COSIGN_ROOT).unwrap();
    let unrelated = Certificate::parse(COSIGN_UNRELATED).unwrap();
    let candidates = [unrelated.clone(), intermediate.clone()];
    let path = build(
        &leaf,
        &candidates,
        &[unrelated.clone(), root.clone()],
        COSIGN_AT,
    )
    .unwrap();
    assert_eq!(path.chain, [Link::Leaf, Link::Candidate(1), Link::Root(1)]);
    assert_eq!(path.anchor, 1);
    assert_eq!(path.checks.len(), 2);
    let first = path.checks.first().unwrap();
    assert_eq!(first.tbs, leaf.tbs);
    assert_eq!(first.signature, leaf.signature);
    assert_eq!(first.issuer_spki, intermediate.spki.raw);
    assert_eq!(first.algorithm, SignatureAlgorithm::RsaPkcs1(Hash::Sha256));
    assert_eq!(path.checks[1].issuer_spki, root.spki.raw);
    assert_eq!(
        build(&leaf, &[], slice::from_ref(&root), COSIGN_AT).unwrap_err(),
        PathError::IssuerNotFound
    );
    assert_eq!(
        build(
            &leaf,
            slice::from_ref(&intermediate),
            slice::from_ref(&unrelated),
            COSIGN_AT
        )
        .unwrap_err(),
        PathError::IssuerNotFound
    );
    assert_eq!(
        build(
            &leaf,
            slice::from_ref(&intermediate),
            slice::from_ref(&root),
            2_208_988_800
        )
        .unwrap_err(),
        PathError::OutsideValidity
    );
    assert_eq!(
        build(
            &leaf,
            slice::from_ref(&intermediate),
            slice::from_ref(&root),
            1_700_000_000
        )
        .unwrap_err(),
        PathError::OutsideValidity
    );
    let anchored = build(
        &intermediate,
        &[],
        slice::from_ref(&intermediate),
        COSIGN_AT,
    )
    .unwrap();
    assert_eq!(anchored.chain, [Link::Leaf]);
    assert_eq!(anchored.checks.len(), 0);
    let reissued = build(
        &leaf,
        &[intermediate.clone(), root.clone()],
        slice::from_ref(&root),
        COSIGN_AT,
    )
    .unwrap();
    assert_eq!(reissued.chain.last(), Some(&Link::Root(0)));
    let signer = Certificate::parse(VALIDATION_SIGNER).unwrap();
    let ca = Certificate::parse(VALIDATION_CA).unwrap();
    let validation = build(&signer, &[], slice::from_ref(&ca), VALIDATION_AT).unwrap();
    assert_eq!(validation.chain, [Link::Leaf, Link::Root(0)]);
    let last_millis = signer.validity.not_after.saturating_mul(1_000);
    assert!(signer.validity.contains_millis(last_millis));
    assert!(
        !signer
            .validity
            .contains_millis(last_millis.saturating_add(1))
    );
    drop(build_millis(&signer, &[], slice::from_ref(&signer), last_millis).unwrap());
    assert_eq!(
        build_millis(
            &signer,
            &[],
            slice::from_ref(&signer),
            last_millis.saturating_add(1)
        )
        .unwrap_err(),
        PathError::OutsideValidity
    );
    assert_eq!(
        build(
            &signer,
            &[],
            &[Certificate::parse(VALIDATION_UNRELATED).unwrap()],
            VALIDATION_AT
        )
        .unwrap_err(),
        PathError::IssuerNotFound
    );
    assert_eq!(
        build(&signer, &[], slice::from_ref(&signer), VALIDATION_AT)
            .unwrap()
            .chain,
        [Link::Leaf]
    );
    let not_ca_bytes = with_extensions(
        VALIDATION_CA,
        &[&sequence(&[
            &tlv(0x06, &oids::BASIC_CONSTRAINTS),
            &tlv(0x04, &sequence(&[])),
        ])],
    );
    let not_ca = Certificate::parse(&not_ca_bytes).unwrap();
    assert_eq!(
        build(&signer, &[], &[not_ca], VALIDATION_AT).unwrap_err(),
        PathError::NotCertificateAuthority
    );
    let no_cert_sign_bytes = with_extensions(
        VALIDATION_CA,
        &[
            &sequence(&[
                &tlv(0x06, &oids::BASIC_CONSTRAINTS),
                &tlv(0x04, &sequence(&[&tlv(0x01, &[0xff])])),
            ]),
            &sequence(&[
                &tlv(0x06, &oids::KEY_USAGE),
                &tlv(0x04, &tlv(0x03, &[0x07, 0x80])),
            ]),
        ],
    );
    let no_cert_sign = Certificate::parse(&no_cert_sign_bytes).unwrap();
    assert_eq!(
        build(&signer, &[], &[no_cert_sign], VALIDATION_AT).unwrap_err(),
        PathError::KeyCertSignMissing
    );
    let zero_path_bytes = with_extensions(
        COSIGN_ROOT,
        &[&sequence(&[
            &tlv(0x06, &oids::BASIC_CONSTRAINTS),
            &tlv(0x04, &sequence(&[&tlv(0x01, &[0xff]), &tlv(0x02, &[0x00])])),
        ])],
    );
    let zero_path = Certificate::parse(&zero_path_bytes).unwrap();
    assert_eq!(
        build(
            &leaf,
            slice::from_ref(&intermediate),
            &[zero_path],
            COSIGN_AT
        )
        .unwrap_err(),
        PathError::PathLengthExceeded
    );
    let v1_root_bytes = rebuild(VALIDATION_CA, |fields| {
        drop(fields.remove(0));
        fields.retain(|field| field.first() != Some(&0xa3));
    });
    let v1_root = Certificate::parse(&v1_root_bytes).unwrap();
    assert_eq!(
        build(&signer, &[], &[v1_root], VALIDATION_AT)
            .unwrap()
            .chain,
        [Link::Leaf, Link::Root(0)]
    );
    let loops = [leaf.clone(), leaf.clone(), intermediate.clone()];
    assert_eq!(
        build(&intermediate, &loops, &[], COSIGN_AT).unwrap_err(),
        PathError::IssuerNotFound
    );
    assert_eq!(MAX_LENGTH, 10);
    for error in [
        PathError::IssuerNotFound,
        PathError::KeyCertSignMissing,
        PathError::NotCertificateAuthority,
        PathError::OutsideValidity,
        PathError::PathLengthExceeded,
        PathError::TooLong,
    ] {
        assert_eq!(error.to_string(), error.as_str());
    }
}

#[test]
fn bounds_path_search_length() {
    let root = Certificate::parse(COSIGN_ROOT).unwrap();
    let self_issued: Vec<Certificate<'_>> =
        iter::repeat_with(|| Certificate::parse(COSIGN_UNRELATED).unwrap())
            .take(12)
            .collect();
    assert_eq!(
        build(&self_issued[0], &self_issued, &[root], COSIGN_AT).unwrap_err(),
        PathError::IssuerNotFound
    );
}

#[test]
#[expect(
    clippy::cognitive_complexity,
    reason = "one test walks one fixture table end to end"
)]
fn parses_the_revocation_fixtures() {
    let ca = Certificate::parse(VALIDATION_CA).unwrap();
    let signer = Certificate::parse(VALIDATION_SIGNER).unwrap();
    let tsa = Certificate::parse(VALIDATION_TSA).unwrap();
    let crl = CertificateList::parse(VALIDATION_CRL).unwrap();
    assert_eq!(crl.issuer.raw, ca.subject.raw);
    assert_eq!(crl.version, Some(1));
    assert_eq!(crl.this_update, 1_795_633_468);
    assert_eq!(crl.next_update, Some(2_110_993_468));
    assert_eq!(
        crl.signature_algorithm,
        SignatureAlgorithm::RsaPkcs1(Hash::Sha256)
    );
    assert_eq!(crl.signature_algorithm_id.oid, oids::SHA256_RSA);
    assert_eq!(crl.signature.len(), 256);
    assert!(crl.tbs.len() < crl.raw.len());
    assert_eq!(crl.revoked.len(), 1);
    let entry = crl.find(signer.serial).unwrap();
    assert_eq!(entry.reason, Some(1));
    assert_eq!(entry.revocation_date, 1_795_633_468);
    assert_eq!(entry.extensions.len(), 1);
    assert!(crl.find(tsa.serial).is_none());
    assert!(!crl.is_delta());
    assert!(!crl.extensions.iter().any(|extension| extension.critical));
    assert!(!crl.has_critical_entry_extension());
    assert!(!crl.has_certificate_issuer_entries());
    assert_eq!(crl.issuing_distribution_point().unwrap(), None);
    assert_eq!(crl.extensions.len(), 1);
    fuzzing::revocation(VALIDATION_CRL);
    for (bytes, expected, responder) in [
        (VALIDATION_GOOD, CertStatus::Good, &ca),
        (VALIDATION_EXPIRED, CertStatus::Good, &ca),
        (
            VALIDATION_REVOKED,
            CertStatus::Revoked {
                reason: Some(1),
                time: 1_795_633_468,
            },
            &ca,
        ),
    ] {
        let envelope = OcspResponse::parse(bytes).unwrap();
        assert_eq!(envelope.status, 0);
        assert_eq!(envelope.raw, bytes);
        assert_eq!(
            envelope.response_bytes.unwrap().response_type,
            oids::OCSP_BASIC
        );
        let basic = basic_ocsp_evidence(bytes).unwrap();
        assert_eq!(
            basic,
            BasicOcspResponse::parse(envelope.response_bytes.unwrap().response).unwrap()
        );
        assert_eq!(basic.version, 0);
        assert_eq!(basic.produced_at, 1_795_633_468);
        assert!(
            matches!(&basic.responder_id, ResponderId::ByName(name) if name.raw == ca.subject.raw)
        );
        assert!(basic.responder_matches(responder));
        assert!(!basic.responder_matches(&signer));
        assert!(!basic.has_critical_response_extension());
        assert_eq!(basic.certs.len(), 1);
        assert_eq!(
            basic.signature_algorithm,
            SignatureAlgorithm::RsaPkcs1(Hash::Sha256)
        );
        assert!(basic.tbs_response_data.len() < basic.raw.len());
        assert_eq!(basic.signature.len(), 256);
        let single = basic.responses.first().unwrap();
        assert_eq!(single.status, expected);
        assert_eq!(single.this_update, 1_795_633_468);
        assert!(single.next_update.is_some());
        assert!(!single.has_critical_extension());
        assert_eq!(single.cert_id.hash, Some(Hash::Sha1));
        assert!(single.cert_id.matches(&signer, &ca));
        assert!(!single.cert_id.matches(&tsa, &ca));
        assert!(!single.cert_id.matches(&signer, &signer));
        assert_eq!(
            single.cert_id.issuer_name_hash,
            Hash::Sha1.digest(ca.subject.raw).as_bytes()
        );
        assert_eq!(
            single.cert_id.issuer_key_hash,
            ca.key_hash(Hash::Sha1).as_bytes()
        );
        assert_eq!(single.cert_id.serial.bytes(), signer.serial.bytes());
        assert_eq!(single.cert_id.hash_algorithm.oid, *Hash::Sha1.oid());
        assert_eq!(single.extensions.len(), 0);
        fuzzing::revocation(bytes);
    }
    let expired = basic_ocsp_evidence(VALIDATION_EXPIRED).unwrap();
    assert_eq!(
        expired.responses.first().unwrap().next_update,
        Some(1_795_719_868)
    );
    let wrong = basic_ocsp_evidence(VALIDATION_WRONG).unwrap();
    assert!(!wrong.responder_matches(&ca));
    let wrong_certificate = Certificate::parse(wrong.certs.first().unwrap()).unwrap();
    assert!(wrong.responder_matches(&wrong_certificate));
    assert!(!wrong_certificate.is_ocsp_signer());
    let tsa_good = basic_ocsp_evidence(VALIDATION_TSA_GOOD).unwrap();
    assert!(
        tsa_good
            .responses
            .first()
            .unwrap()
            .cert_id
            .matches(&tsa, &ca)
    );
}

#[test]
fn rejects_malformed_revocation_evidence() {
    for bytes in [
        &VALIDATION_GOOD[..VALIDATION_GOOD.len().saturating_sub(1)],
        &[0x30, 0x00][..],
        &[0x05, 0x00][..],
        &VALIDATION_CRL[..10],
    ] {
        assert_eq!(
            basic_ocsp_evidence(bytes).unwrap_err().code,
            ErrorCode::MalformedEvidence
        );
        assert_eq!(
            CertificateList::parse(bytes).unwrap_err().code,
            ErrorCode::MalformedEvidence
        );
        assert!(OcspResponse::parse(bytes).err().is_some());
        fuzzing::revocation(bytes);
    }
    let unsuccessful = sequence(&[&tlv(0x0a, &[0x01])]);
    let envelope = OcspResponse::parse(&unsuccessful).unwrap();
    assert_eq!(envelope.status, 1);
    assert!(envelope.response_bytes.is_none());
    let error = basic_ocsp_evidence(&unsuccessful).unwrap_err();
    assert_eq!(error.code.as_str(), "malformedEvidence");
    assert!(basic_ocsp_evidence(VALIDATION_CA).err().is_some());
    let basic = BasicOcspResponse::parse(
        OcspResponse::parse(VALIDATION_REVOKED)
            .unwrap()
            .response_bytes
            .unwrap()
            .response,
    )
    .unwrap();
    assert_eq!(basic_ocsp_evidence(basic.raw).unwrap(), basic);
}

#[test]
#[expect(
    clippy::too_many_lines,
    reason = "one test walks one fixture table end to end"
)]
fn builds_synthetic_revocation_structures() {
    let ca = Certificate::parse(VALIDATION_CA).unwrap();
    let algorithm = ca.signature_algorithm_id.raw;
    let extension = |oid: &[u8], critical: bool| {
        let flag = if critical {
            tlv(0x01, &[0xff])
        } else {
            Vec::new()
        };
        sequence(&[&tlv(0x06, oid), &flag, &tlv(0x04, &[0x05, 0x00])])
    };
    let entry = sequence(&[
        &tlv(0x02, &[0x10]),
        &tlv(0x17, b"260101000000Z"),
        &sequence(&[&extension(&oids::CERTIFICATE_ISSUER, true)]),
    ]);
    let tbs = sequence(&[
        &tlv(0x02, &[0x01]),
        algorithm,
        ca.subject.raw,
        &tlv(0x17, b"260101000000Z"),
        &sequence(&[&entry]),
        &context(
            0,
            &[&sequence(&[
                &extension(&oids::DELTA_CRL_INDICATOR, true),
                &extension(&oids::ISSUING_DISTRIBUTION_POINT, false),
            ])],
        ),
    ]);
    let list = sequence(&[&tbs, algorithm, &tlv(0x03, &[0x00, 0x01])]);
    let parsed = CertificateList::parse(&list).unwrap();
    assert_eq!(parsed.version, Some(1));
    assert_eq!(parsed.next_update, None);
    assert!(parsed.is_delta());
    assert_eq!(parsed.extensions.len(), 2);
    assert!(parsed.extensions[0].critical);
    assert!(!parsed.extensions[1].critical);
    assert!(parsed.has_critical_entry_extension());
    assert!(parsed.has_certificate_issuer_entries());
    assert_eq!(parsed.revoked.first().unwrap().reason, None);
    let trailing = sequence(&[
        &sequence(&[
            algorithm,
            ca.subject.raw,
            &tlv(0x17, b"260101000000Z"),
            &tlv(0x05, &[]),
        ]),
        algorithm,
        &tlv(0x03, &[0x00]),
    ]);
    assert!(CertificateList::parse(&trailing).err().is_some());
    let cert_id = sequence(&[
        &sequence(&[&tlv(0x06, Hash::Sha256.oid())]),
        &tlv(0x04, &[1]),
        &tlv(0x04, &[2]),
        &tlv(0x02, &[3]),
    ]);
    let unknown = sequence(&[
        &cert_id,
        &tlv(0x82, &[]),
        &tlv(0x18, b"20260101000000Z"),
        &context(1, &[&sequence(&[&extension(&[0x2a, 0x03], true)])]),
    ]);
    let revoked = sequence(&[
        &cert_id,
        &context(1, &[&tlv(0x18, b"20260101000000Z")]),
        &tlv(0x18, b"20260101000000Z"),
    ]);
    let data = sequence(&[
        &context(0, &[&tlv(0x02, &[0x00])]),
        &context(2, &[&tlv(0x04, &[0xaa; 20])]),
        &tlv(0x18, b"20260101000000Z"),
        &sequence(&[&unknown, &revoked]),
        &context(1, &[&sequence(&[&extension(&[0x2a, 0x04], true)])]),
    ]);
    let response = sequence(&[&data, algorithm, &tlv(0x03, &[0x00, 0x01])]);
    let basic = BasicOcspResponse::parse(&response).unwrap();
    assert_eq!(basic.responder_id, ResponderId::ByKey(&[0xaa; 20]));
    assert!(!basic.responder_matches(&ca));
    assert!(basic.has_critical_response_extension());
    assert_eq!(basic.certs.len(), 0);
    let first = basic.responses.first().unwrap();
    assert_eq!(first.status, CertStatus::Unknown);
    assert!(first.has_critical_extension());
    assert_eq!(first.cert_id.hash, Some(Hash::Sha256));
    assert!(!first.cert_id.matches(&ca, &ca));
    assert_eq!(
        basic.responses[1].status,
        CertStatus::Revoked {
            reason: None,
            time: 1_767_225_600
        }
    );
    let unknown_hash = sequence(&[
        &sequence(&[&tlv(0x06, &[0x2a, 0x03])]),
        &tlv(0x04, &[1]),
        &tlv(0x04, &[2]),
        &tlv(0x02, &[3]),
    ]);
    let unsupported = sequence(&[
        &sequence(&[
            &context(2, &[&tlv(0x04, &[0])]),
            &tlv(0x18, b"20260101000000Z"),
            &sequence(&[&sequence(&[
                &unknown_hash,
                &tlv(0x80, &[]),
                &tlv(0x18, b"20260101000000Z"),
            ])]),
        ]),
        algorithm,
        &tlv(0x03, &[0x00]),
    ]);
    let unsupported_parsed = BasicOcspResponse::parse(&unsupported).unwrap();
    assert!(
        !unsupported_parsed
            .responses
            .first()
            .unwrap()
            .cert_id
            .matches(&ca, &ca)
    );
    let bad_status = sequence(&[
        &sequence(&[
            &context(2, &[&tlv(0x04, &[0])]),
            &tlv(0x18, b"20260101000000Z"),
            &sequence(&[&sequence(&[
                &cert_id,
                &tlv(0x83, &[]),
                &tlv(0x18, b"20260101000000Z"),
            ])]),
        ]),
        algorithm,
        &tlv(0x03, &[0x00]),
    ]);
    assert!(BasicOcspResponse::parse(&bad_status).err().is_some());
    let bad_responder = sequence(&[
        &sequence(&[
            &context(3, &[&tlv(0x04, &[0])]),
            &tlv(0x18, b"20260101000000Z"),
            &sequence(&[]),
        ]),
        algorithm,
        &tlv(0x03, &[0x00]),
    ]);
    assert!(BasicOcspResponse::parse(&bad_responder).err().is_some());
}

#[test]
fn names_expose_attributes_and_ts_display() {
    let bytes = sequence(&[
        &set(&[&sequence(&[&tlv(0x06, &oids::COUNTRY), &tlv(0x13, b"BR")])]),
        &set(&[
            &sequence(&[&tlv(0x06, &[0x2a, 0x03]), &tlv(0x0c, b"one")]),
            &sequence(&[&tlv(0x06, &oids::COMMON_NAME), &tlv(0x0c, b"first")]),
        ]),
        &set(&[&sequence(&[
            &tlv(0x06, &oids::COMMON_NAME),
            &tlv(0x0c, b"second"),
        ])]),
        &set(&[&sequence(&[&tlv(0x06, &oids::STATE), &tlv(0x0c, b"")])]),
        &set(&[&sequence(&[
            &tlv(0x06, &oids::LOCALITY),
            &tlv(0x0c, b"City"),
        ])]),
    ]);
    let name = Name::parse(der::parse(&bytes, Mode::Der).unwrap()).unwrap();
    assert_eq!(name.attributes.len(), 6);
    assert_eq!(name.get(&oids::COMMON_NAME), Some("second"));
    assert_eq!(name.display(), "CN=second, L=City, C=BR, 1.2.3=one");
    assert_eq!(name.raw, bytes.as_slice());
    let first: &Attribute<'_> = name.attributes.first().unwrap();
    assert_eq!(first.oid, oids::COUNTRY);
    for invalid in [
        tlv(0x31, &[]),
        sequence(&[&tlv(0x30, &[])]),
        sequence(&[&set(&[])]),
        sequence(&[&set(&[&tlv(0x04, &[])])]),
        sequence(&[&set(&[&sequence(&[&tlv(0x06, &oids::COMMON_NAME)])])]),
    ] {
        assert!(
            Name::parse(der::parse(&invalid, Mode::Der).unwrap())
                .err()
                .is_some()
        );
    }
}

#[test]
fn fuzz_entry_points_survive_mutations() {
    let mut state = 0x2545_f491_4f6c_dd1d_u64;
    let mut next = || {
        state ^= state << 13_u32;
        state ^= state >> 7_u32;
        state ^= state << 17_u32;
        state
    };
    for source in [
        COSIGN_ECPF,
        LACUNA_WAYNE,
        VALIDATION_CRL,
        VALIDATION_REVOKED,
    ] {
        for _ in 0..200_u32 {
            let mut mutated = source.to_vec();
            for _ in 0..4_u32 {
                let len = u64::try_from(mutated.len()).unwrap();
                let index = usize::try_from(next().checked_rem(len).unwrap()).unwrap();
                mutated[index] = next().to_le_bytes()[0];
            }
            fuzzing::x509(&mutated);
            fuzzing::revocation(&mutated);
            let cut = usize::try_from(
                next()
                    .checked_rem(u64::try_from(source.len()).unwrap())
                    .unwrap(),
            )
            .unwrap();
            fuzzing::x509(&source[..cut]);
            fuzzing::revocation(&source[..cut]);
        }
    }
    let nested = written(|writer| {
        writer.sequence(|first| {
            first.sequence(|second| {
                second.context(0, Form::Constructed, Writer::null);
            });
        });
    });
    fuzzing::x509(&nested);
    fuzzing::revocation(&nested);
    assert_eq!(Tag::SEQUENCE.number, 16);
}

fn ca_extension() -> Vec<u8> {
    sequence(&[
        &tlv(0x06, &oids::BASIC_CONSTRAINTS),
        &tlv(0x04, &sequence(&[&tlv(0x01, &[0xff])])),
    ])
}

fn exclude_every_directory_name(critical: u8) -> Vec<u8> {
    let subtrees = sequence(&[&context(1, &[&sequence(&[&context(4, &[&sequence(&[])])])])]);
    let flag = tlv(0x01, &[critical]);
    sequence(&[
        &tlv(0x06, &oids::NAME_CONSTRAINTS),
        &flag,
        &tlv(0x04, &subtrees),
    ])
}

fn unknown_critical_extension() -> Vec<u8> {
    sequence(&[
        &tlv(0x06, &[0x2a, 0x03]),
        &tlv(0x01, &[0xff]),
        &tlv(0x04, &[0x05, 0x00]),
    ])
}

#[test]
fn path_anchors_on_the_trusted_root_not_on_a_lookalike_candidate() {
    let leaf = Certificate::parse(COSIGN_ECPF).unwrap();
    let intermediate = Certificate::parse(COSIGN_INTERMEDIATE).unwrap();
    let unconstrained_copy = Certificate::parse(COSIGN_ROOT).unwrap();
    let zero_path_bytes = with_extensions(
        COSIGN_ROOT,
        &[&sequence(&[
            &tlv(0x06, &oids::BASIC_CONSTRAINTS),
            &tlv(0x04, &sequence(&[&tlv(0x01, &[0xff]), &tlv(0x02, &[0x00])])),
        ])],
    );
    let zero_path = Certificate::parse(&zero_path_bytes).unwrap();
    assert_eq!(
        build(
            &leaf,
            slice::from_ref(&intermediate),
            slice::from_ref(&zero_path),
            COSIGN_AT
        )
        .unwrap_err(),
        PathError::PathLengthExceeded
    );
    assert_eq!(
        build(
            &leaf,
            &[intermediate.clone(), unconstrained_copy],
            slice::from_ref(&zero_path),
            COSIGN_AT,
        )
        .unwrap_err(),
        PathError::PathLengthExceeded
    );
    let root = Certificate::parse(COSIGN_ROOT).unwrap();
    let with_copy = build(
        &leaf,
        &[intermediate, root.clone()],
        slice::from_ref(&root),
        COSIGN_AT,
    )
    .unwrap();
    assert_eq!(
        with_copy.chain,
        vec![Link::Leaf, Link::Candidate(0), Link::Root(0)]
    );
}

#[test]
fn path_rejects_an_issuer_with_an_unknown_critical_extension() {
    let leaf = Certificate::parse(COSIGN_ECPF).unwrap();
    let root = Certificate::parse(COSIGN_ROOT).unwrap();
    let flagged_bytes = with_extensions(
        COSIGN_INTERMEDIATE,
        &[&ca_extension(), &unknown_critical_extension()],
    );
    let flagged = Certificate::parse(&flagged_bytes).unwrap();
    assert!(flagged.extensions.unknown_critical);
    assert_eq!(
        build(
            &leaf,
            slice::from_ref(&flagged),
            slice::from_ref(&root),
            COSIGN_AT
        )
        .unwrap_err(),
        PathError::UnsupportedExtension
    );
}

#[test]
fn path_rejects_a_leaf_with_an_unknown_critical_extension() {
    let leaf_bytes = with_extensions(COSIGN_ECPF, &[&unknown_critical_extension()]);
    let leaf = Certificate::parse(&leaf_bytes).unwrap();
    let intermediate = Certificate::parse(COSIGN_INTERMEDIATE).unwrap();
    let root = Certificate::parse(COSIGN_ROOT).unwrap();
    assert_eq!(
        build(
            &leaf,
            slice::from_ref(&intermediate),
            slice::from_ref(&root),
            COSIGN_AT
        )
        .unwrap_err(),
        PathError::UnsupportedExtension
    );
}

#[test]
fn path_fails_closed_on_issuer_name_constraints() {
    let leaf = Certificate::parse(COSIGN_ECPF).unwrap();
    let root = Certificate::parse(COSIGN_ROOT).unwrap();
    for critical in [0xff, 0x00] {
        let constrained_bytes = with_extensions(
            COSIGN_INTERMEDIATE,
            &[&ca_extension(), &exclude_every_directory_name(critical)],
        );
        let constrained = Certificate::parse(&constrained_bytes).unwrap();
        assert_eq!(
            build(
                &leaf,
                slice::from_ref(&constrained),
                slice::from_ref(&root),
                COSIGN_AT
            )
            .unwrap_err(),
            PathError::UnsupportedExtension
        );
    }
}

fn serial_variant(source: &[u8], serial: usize, self_issued: SelfIssued) -> Vec<u8> {
    let [high, low] = u16::try_from(serial).unwrap().to_be_bytes();
    rebuild(source, |fields| {
        fields[1] = tlv(0x02, &[0x01, high, low]);
        if self_issued == SelfIssued::Yes {
            fields[3] = fields[5].clone();
        }
    })
}

fn self_issued_intermediates(count: usize) -> Vec<Vec<u8>> {
    let ca = with_extensions(COSIGN_INTERMEDIATE, &[&ca_extension()]);
    (0..count)
        .map(|serial| serial_variant(&ca, serial, SelfIssued::Yes))
        .collect()
}

#[test]
fn path_caps_distinct_relevant_candidates() {
    let leaf = Certificate::parse(COSIGN_ECPF).unwrap();
    let root = Certificate::parse(COSIGN_ROOT).unwrap();
    let at_limit_bytes = self_issued_intermediates(MAX_CANDIDATES);
    let at_limit: Vec<Certificate<'_>> = at_limit_bytes
        .iter()
        .map(|der| Certificate::parse(der).unwrap())
        .collect();
    assert_ne!(
        build(&leaf, &at_limit, slice::from_ref(&root), COSIGN_AT).unwrap_err(),
        PathError::TooManyCandidates
    );
    let over_limit_bytes = self_issued_intermediates(MAX_CANDIDATES.saturating_add(1));
    let over_limit: Vec<Certificate<'_>> = over_limit_bytes
        .iter()
        .map(|der| Certificate::parse(der).unwrap())
        .collect();
    assert_eq!(
        build(&leaf, &over_limit, slice::from_ref(&root), COSIGN_AT).unwrap_err(),
        PathError::TooManyCandidates
    );
}

#[test]
fn path_ignores_duplicate_and_unrelated_candidates() {
    let leaf = Certificate::parse(COSIGN_ECPF).unwrap();
    let intermediate = Certificate::parse(COSIGN_INTERMEDIATE).unwrap();
    let root = Certificate::parse(COSIGN_ROOT).unwrap();
    let signers: Vec<Vec<u8>> = (0_usize..400)
        .map(|serial| serial_variant(COSIGN_ECPF, serial, SelfIssued::No))
        .collect();
    let mut candidates: Vec<Certificate<'_>> = signers
        .iter()
        .map(|der| Certificate::parse(der).unwrap())
        .collect();
    for _ in 0_u16..300 {
        candidates.push(intermediate.clone());
        candidates.push(root.clone());
    }
    let path = build(&leaf, &candidates, slice::from_ref(&root), COSIGN_AT).unwrap();
    assert_eq!(
        path.chain,
        vec![Link::Leaf, Link::Candidate(400), Link::Root(0)]
    );
}

#[test]
fn path_enforces_leaf_document_signing_key_usage() {
    let ca = Certificate::parse(VALIDATION_CA).unwrap();
    let key_usage_ext = |bits: &[u8]| {
        let value = tlv(0x03, bits);
        sequence(&[
            &tlv(0x06, &oids::KEY_USAGE),
            &tlv(0x01, &[0xff]),
            &tlv(0x04, &value),
        ])
    };
    let encipherment_only_bytes = with_extensions(VALIDATION_SIGNER, &[&key_usage_ext(&[5, 0x20])]);
    let encipherment_only = Certificate::parse(&encipherment_only_bytes).unwrap();
    assert_eq!(
        paths(
            &encipherment_only,
            &[],
            slice::from_ref(&ca),
            VALIDATION_AT.saturating_mul(1_000),
            LeafUsage::DocumentSigning,
        )
        .unwrap_err(),
        PathError::SigningKeyUsageMissing
    );
    let content_commitment_bytes =
        with_extensions(VALIDATION_SIGNER, &[&key_usage_ext(&[6, 0x40])]);
    let content_commitment = Certificate::parse(&content_commitment_bytes).unwrap();
    assert_eq!(
        paths(
            &content_commitment,
            &[],
            slice::from_ref(&ca),
            VALIDATION_AT.saturating_mul(1_000),
            LeafUsage::DocumentSigning,
        )
        .unwrap()
        .found[0]
            .chain,
        [Link::Leaf, Link::Root(0)]
    );
    let no_key_usage_bytes = with_extensions(VALIDATION_SIGNER, &[]);
    let no_key_usage = Certificate::parse(&no_key_usage_bytes).unwrap();
    assert_eq!(
        paths(
            &no_key_usage,
            &[],
            slice::from_ref(&ca),
            VALIDATION_AT.saturating_mul(1_000),
            LeafUsage::DocumentSigning,
        )
        .unwrap()
        .found[0]
            .chain,
        [Link::Leaf, Link::Root(0)]
    );
}

#[test]
fn parses_issuing_distribution_point_fields() {
    let uri = b"http://ac.example/crl.der";
    let dp_name = context(0, &[&context(0, &[&tlv(0x86, uri)])]);
    let raw = sequence(&[&dp_name, &tlv(0x81, &[0xff])]);
    let parsed = IssuingDistributionPoint::parse(&raw).unwrap();
    assert_eq!(
        parsed.distribution_point_uris(),
        Some(&[uri.as_slice()][..])
    );
    assert!(!parsed.has_non_uri_distribution_point());
    assert!(parsed.only_contains_user_certs());
    assert!(!parsed.only_contains_ca_certs());
    assert!(!parsed.only_some_reasons());
    assert!(!parsed.is_indirect_crl());
    assert!(!parsed.only_contains_attribute_certs());

    let indirect = sequence(&[&tlv(0x84, &[0xff])]);
    assert!(
        IssuingDistributionPoint::parse(&indirect)
            .unwrap()
            .is_indirect_crl()
    );
    let reasons = sequence(&[&tlv(0x83, &[0x01, 0x80])]);
    assert!(
        IssuingDistributionPoint::parse(&reasons)
            .unwrap()
            .only_some_reasons()
    );
}

#[test]
fn rejects_rfc5280_limbo_extension_and_constraint_violations() {
    let authority_key_id_ext = sequence(&[
        &tlv(0x06, &oids::AUTHORITY_KEY_IDENTIFIER),
        &tlv(0x01, &[0xff]),
        &tlv(0x04, &sequence(&[&tlv(0x80, &[1, 2, 3, 4])])),
    ]);
    assert_eq!(
        Certificate::parse(&with_extensions(
            VALIDATION_SIGNER,
            &[&authority_key_id_ext],
        ))
        .unwrap_err()
        .code,
        ErrorCode::X509ParseFailed
    );

    let subject_key_id_ext = sequence(&[
        &tlv(0x06, &oids::SUBJECT_KEY_IDENTIFIER),
        &tlv(0x01, &[0xff]),
        &tlv(0x04, &tlv(0x04, &[1, 2, 3, 4])),
    ]);
    assert_eq!(
        Certificate::parse(&with_extensions(VALIDATION_SIGNER, &[&subject_key_id_ext]))
            .unwrap_err()
            .code,
        ErrorCode::X509ParseFailed
    );

    let authority_info_ext = sequence(&[
        &tlv(0x06, &oids::AUTHORITY_INFO_ACCESS),
        &tlv(0x01, &[0xff]),
        &tlv(
            0x04,
            &sequence(&[&sequence(&[
                &tlv(0x06, &oids::CA_ISSUERS),
                &tlv(0x86, b"http://ca.example/issuer.cer"),
            ])]),
        ),
    ]);
    assert_eq!(
        Certificate::parse(&with_extensions(VALIDATION_SIGNER, &[&authority_info_ext]))
            .unwrap_err()
            .code,
        ErrorCode::X509ParseFailed
    );

    let empty_eku = sequence(&[
        &tlv(0x06, &oids::EXTENDED_KEY_USAGE),
        &tlv(0x04, &sequence(&[])),
    ]);
    assert_eq!(
        Certificate::parse(&with_extensions(VALIDATION_SIGNER, &[&empty_eku]))
            .unwrap_err()
            .code,
        ErrorCode::X509ParseFailed
    );

    let noncritical_pc = sequence(&[
        &tlv(0x06, &oids::POLICY_CONSTRAINTS),
        &tlv(0x04, &sequence(&[&tlv(0x80, &[0])])),
    ]);
    assert_eq!(
        Certificate::parse(&with_extensions(VALIDATION_CA, &[&noncritical_pc]))
            .unwrap_err()
            .code,
        ErrorCode::X509ParseFailed
    );

    let leaf_key_cert_sign = with_extensions(
        VALIDATION_SIGNER,
        &[
            &sequence(&[
                &tlv(0x06, &oids::BASIC_CONSTRAINTS),
                &tlv(0x04, &sequence(&[])),
            ]),
            &sequence(&[
                &tlv(0x06, &oids::KEY_USAGE),
                &tlv(0x04, &tlv(0x03, &[2, 0x04])),
            ]),
        ],
    );
    assert_eq!(
        Certificate::parse(&leaf_key_cert_sign).unwrap_err().code,
        ErrorCode::X509ParseFailed
    );

    let leaf_name_constraints =
        with_extensions(VALIDATION_SIGNER, &[&exclude_every_directory_name(0x00)]);
    assert_eq!(
        Certificate::parse(&leaf_name_constraints).unwrap_err().code,
        ErrorCode::X509ParseFailed
    );

    let san_value = sequence(&[&tlv(0x82, b"example.com")]);
    let noncritical_san = sequence(&[&tlv(0x06, &oids::SUBJECT_ALT_NAME), &tlv(0x04, &san_value)]);
    let critical_san = sequence(&[
        &tlv(0x06, &oids::SUBJECT_ALT_NAME),
        &tlv(0x01, &[0xff]),
        &tlv(0x04, &san_value),
    ]);
    let empty_subject_noncritical_san = rebuild(VALIDATION_SIGNER, |fields| {
        fields[5] = sequence(&[]);
        fields.retain(|field| field.first() != Some(&0xa3));
        fields.push(context(3, &[&sequence(&[&noncritical_san])]));
    });
    assert_eq!(
        Certificate::parse(&empty_subject_noncritical_san)
            .unwrap_err()
            .code,
        ErrorCode::X509ParseFailed
    );

    let empty_subject_critical_san = rebuild(VALIDATION_SIGNER, |fields| {
        fields[5] = sequence(&[]);
        fields.retain(|field| field.first() != Some(&0xa3));
        fields.push(context(3, &[&sequence(&[&critical_san])]));
    });
    drop(Certificate::parse(&empty_subject_critical_san).unwrap());
}

#[test]
fn rejects_critical_crl_number_and_p521_coordinate_overflow() {
    let critical_crl_number = sequence(&[
        &tlv(0x06, &oids::CRL_NUMBER),
        &tlv(0x01, &[0xff]),
        &tlv(0x04, &tlv(0x02, &[1])),
    ]);
    let ca = Certificate::parse(VALIDATION_CA).unwrap();
    let crl_tbs = sequence(&[
        &tlv(0x02, &[1]),
        ca.signature_algorithm_id.raw,
        ca.subject.raw,
        &tlv(0x17, b"240101000000Z"),
        &context(0, &[&sequence(&[&critical_crl_number])]),
    ]);
    let crl_bytes = sequence(&[
        &crl_tbs,
        ca.signature_algorithm_id.raw,
        &tlv(0x03, &[0x00, 0x01]),
    ]);
    assert_eq!(
        CertificateList::parse(&crl_bytes).unwrap_err().code,
        ErrorCode::MalformedEvidence
    );

    let mut overflow_r = vec![0x02_u8];
    overflow_r.resize(66, 0x01);
    let p521_overflow = sequence(&[&tlv(0x02, &overflow_r), &tlv(0x02, &[0x01])]);
    assert_eq!(
        ecdsa_signature_to_raw(&p521_overflow, Curve::P521)
            .unwrap_err()
            .code,
        ErrorCode::X509ParseFailed
    );
}

fn unhex(text: &str) -> Vec<u8> {
    text.as_bytes()
        .chunks(2)
        .map(|pair| u8::from_str_radix(str::from_utf8(pair).unwrap(), 16).unwrap())
        .collect()
}

fn path_verdict(found: &Result<Paths<'_>, PathError>) -> &'static str {
    match found {
        Ok(paths) if paths.complete => "ok",
        Ok(_) => "okIncomplete",
        Err(error) => error.code(),
    }
}

fn key_verdict(bytes: &[u8]) -> String {
    let found = SubjectPublicKeyInfo::parse(der::parse(bytes, Mode::Der).unwrap());
    match found.map(|info| info.key) {
        Ok(PublicKey::Rsa { modulus_bits }) => format!("rsa:{modulus_bits}"),
        Ok(PublicKey::Ec { curve }) => {
            format!("ec:{}", curve.coordinate_len().saturating_mul(8).min(521))
        }
        Ok(PublicKey::Unsupported) => "unsupported".to_owned(),
        Err(error) => error.code.as_str().to_owned(),
    }
}

#[test]
fn pki_manifest_verdicts() {
    let mut at = 0_i64;
    let mut stored: Vec<(&str, Vec<u8>)> = Vec::new();
    let mut mismatches = Vec::new();
    for line in include_str!("../tests/fixtures/pki/cases.manifest").lines() {
        let fields: Vec<&str> = line.split(' ').collect();
        let load = |names: &str| -> Vec<Certificate<'_>> {
            names
                .split(',')
                .map(|name| {
                    let (_, bytes) = stored.iter().find(|(known, _)| *known == name).unwrap();
                    Certificate::parse(bytes).unwrap()
                })
                .collect()
        };
        let found = match fields.as_slice() {
            ["at", seconds] => {
                at = seconds.parse().unwrap();
                continue;
            }
            ["certificate", name, bytes] => {
                stored.push((*name, unhex(bytes)));
                continue;
            }
            ["path", _, usage, leaf, candidates, roots, _, _] => {
                let leaf_usage = if *usage == "timestamp" {
                    LeafUsage::TimeStamping
                } else {
                    LeafUsage::DocumentSigning
                };
                path_verdict(&paths(
                    &load(leaf)[0],
                    &load(candidates),
                    &load(roots),
                    at.saturating_mul(1_000),
                    leaf_usage,
                ))
                .to_owned()
            }
            ["alternatives", _, leaf, candidates, roots, _] => {
                let names: Vec<&str> = candidates.split(',').collect();
                paths(
                    &load(leaf)[0],
                    &load(candidates),
                    &load(roots),
                    at.saturating_mul(1_000),
                    LeafUsage::DocumentSigning,
                )
                .unwrap()
                .found
                .iter()
                .flat_map(|path| &path.chain)
                .filter_map(|link| match link {
                    Link::Candidate(index) => Some(names[*index]),
                    Link::Leaf | Link::Root(_) => None,
                })
                .collect::<Vec<&str>>()
                .join(",")
            }
            ["key", _, bytes, _] => key_verdict(&unhex(bytes)),
            _ => continue,
        };
        let expected = match fields[0] {
            "path" => fields[6],
            "alternatives" => fields[5],
            _ => fields[3],
        };
        if found != expected {
            mismatches.push(format!("{} {} -> {found}", fields[0], fields[1]));
        }
    }
    assert!(at > 0);
    assert_eq!(mismatches, Vec::<String>::new());
}
