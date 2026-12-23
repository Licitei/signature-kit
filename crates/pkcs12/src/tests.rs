use core::iter;
use core::time::Duration;
use std::time::Instant;

use signature_kit_crypto::aes::{Direction, aes_cbc};
use signature_kit_crypto::hash::Hash;
use signature_kit_crypto::hmac::hmac;
use signature_kit_crypto::kdf::{KdfBudget, Pkcs12Purpose, bmp_password, pbkdf2, pkcs12_kdf};
use signature_kit_der::{Class, ErrorCode as DerErrorCode, Form, Mode, Tag, Tlv, Writer, parse};

use crate::error::{Error, ErrorCode, Operation};
use crate::fuzzing;
use crate::node::children;
use crate::oid::{
    AES_128_CBC, AES_192_CBC, AES_256_CBC, CERT_BAG, DATA, DES_EDE3_CBC, ENCRYPTED_DATA, HMAC_SHA1,
    HMAC_SHA256, HMAC_SHA384, HMAC_SHA512, LOCAL_KEY_ID, PBE_SHA_2DES, PBE_SHA_3DES,
    PBE_SHA_RC2_40, PBE_SHA_RC2_128, PBES2, PBKDF2, SHROUDED_KEY_BAG, X509_CERTIFICATE,
};
use crate::pfx::open_with_budget;
use crate::pkcs8::validate;
use crate::{MacMetadata, Opened, Password, open};

const SIGNING: &[u8] = include_bytes!("../../../tooling/testing/fixtures/signing-test.p12");
const ECPF: &[u8] = include_bytes!("../../../tooling/testing/fixtures/local/ecpf.p12");
const TEST_CERTIFICATE: &[u8] =
    include_bytes!("../../../packages/engine/__tests__/certificates/fixtures/test-certificate.pfx");
const LACUNA: [&[u8]; 4] = [
    include_bytes!("../../../packages/engine/__tests__/certificates/fixtures/lacuna-fermat.pfx"),
    include_bytes!("../../../packages/engine/__tests__/certificates/fixtures/lacuna-frobenius.pfx"),
    include_bytes!("../../../packages/engine/__tests__/certificates/fixtures/lacuna-turing.pfx"),
    include_bytes!("../../../packages/engine/__tests__/certificates/fixtures/lacuna-wayne.pfx"),
];
const LIMIT: u64 = 1_000_000;
const PBES2_DOTTED: &str = "1.2.840.113549.1.5.13";
const SALT: [u8; 8] = [1, 2, 3, 4, 5, 6, 7, 8];
const IV: [u8; 16] = [
    0x10, 0x11, 0x12, 0x13, 0x14, 0x15, 0x16, 0x17, 0x18, 0x19, 0x1a, 0x1b, 0x1c, 0x1d, 0x1e, 0x1f,
];

const PBKDF2_PATH: [Step; 12] = [
    Step::Child(1),
    Step::Child(1),
    Step::Child(0),
    Step::Inner,
    Step::Child(0),
    Step::Child(1),
    Step::Child(0),
    Step::Child(1),
    Step::Child(1),
    Step::Child(1),
    Step::Child(0),
    Step::Child(1),
];

#[derive(Clone, Copy)]
enum Step {
    Child(usize),
    Inner,
}

#[derive(Clone, Copy)]
enum Prf {
    Keep,
    Sha1,
}

struct KeyBag<'spec> {
    cipher: &'spec [u8],
    ciphertext: Vec<u8>,
    iv: &'spec [u8],
    local_key_ids: &'spec [&'spec [u8]],
}

impl KeyBag<'_> {
    fn write(&self, writer: &mut Writer) {
        writer.sequence(|bag| {
            bag.oid(&SHROUDED_KEY_BAG);
            bag.context(0, Form::Constructed, |value| {
                value.sequence(|info| {
                    info.sequence(|algorithm| {
                        algorithm.oid(&PBES2);
                        algorithm.sequence(|params| {
                            params.sequence(|kdf| {
                                kdf.oid(&PBKDF2);
                                kdf.sequence(|kdf_params| {
                                    kdf_params.octet_string(&SALT);
                                    kdf_params.integer_u64(2);
                                    kdf_params.sequence(|prf| prf.oid(&HMAC_SHA256));
                                });
                            });
                            params.sequence(|scheme| {
                                scheme.oid(self.cipher);
                                scheme.octet_string(self.iv);
                            });
                        });
                    });
                    info.octet_string(&self.ciphertext);
                });
            });
            if !self.local_key_ids.is_empty() {
                local_key_id_attributes(bag, self.local_key_ids);
            }
        });
    }
}

fn password(text: &str) -> Password {
    Password::new(text)
}

fn changeit() -> Password {
    password("changeit")
}

fn failure(pfx: &[u8], secret: &Password) -> Error {
    open(pfx, secret).unwrap_err()
}

fn rewrite(tlv: Tlv<'_>, path: &[Step], replace: &dyn Fn(Tlv<'_>) -> Vec<u8>) -> Vec<u8> {
    let mut writer = Writer::new();
    match path.split_first() {
        None => return replace(tlv),
        Some((Step::Inner, rest)) => {
            let inner = parse(tlv.content(), Mode::Ber).unwrap();
            writer.primitive(tlv.tag(), &rewrite(inner, rest, replace));
        }
        Some((Step::Child(index), rest)) => {
            let nodes = children(tlv).unwrap();
            writer.constructed(tlv.tag(), |inner| {
                for (position, node) in nodes.iter().enumerate() {
                    if position == *index {
                        inner.raw(&rewrite(*node, rest, replace));
                    } else {
                        inner.raw(node.raw());
                    }
                }
            });
        }
    }
    writer.finish()
}

fn patch(pfx: &[u8], path: &[Step], replace: &dyn Fn(Tlv<'_>) -> Vec<u8>) -> Vec<u8> {
    rewrite(parse(pfx, Mode::Ber).unwrap(), path, replace)
}

fn without_mac(pfx: &[u8]) -> Vec<u8> {
    let nodes = children(parse(pfx, Mode::Ber).unwrap()).unwrap();
    let mut writer = Writer::new();
    writer.sequence(|inner| {
        inner.raw(nodes[0].raw());
        inner.raw(nodes[1].raw());
    });
    writer.finish()
}

fn with_mac_iterations(pfx: &[u8], iterations: u64) -> Vec<u8> {
    patch(pfx, &[Step::Child(2)], &|mac| {
        let fields = children(mac).unwrap();
        let mut writer = Writer::new();
        writer.sequence(|inner| {
            inner.raw(fields[0].raw());
            inner.raw(fields[1].raw());
            inner.integer_u64(iterations);
        });
        writer.finish()
    })
}

fn with_pbkdf2(pfx: &[u8], iterations: u64, prf: Prf) -> Vec<u8> {
    patch(&without_mac(pfx), &PBKDF2_PATH, &|params| {
        let fields = children(params).unwrap();
        let mut writer = Writer::new();
        writer.sequence(|inner| {
            inner.raw(fields[0].raw());
            inner.integer_u64(iterations);
            for field in &fields[2..] {
                if matches!(prf, Prf::Sha1) && field.tag() == Tag::SEQUENCE {
                    inner.sequence(|algorithm| algorithm.oid(&HMAC_SHA1));
                } else {
                    inner.raw(field.raw());
                }
            }
        });
        writer.finish()
    })
}

fn retag(pfx: &[u8], path: &[Step], tag: Tag) -> Vec<u8> {
    patch(pfx, path, &|node| {
        let mut writer = Writer::new();
        writer.primitive(tag, node.content());
        writer.finish()
    })
}

fn content_info_data(writer: &mut Writer, data: &[u8]) {
    writer.sequence(|info| {
        info.oid(&DATA);
        info.context(0, Form::Constructed, |content| content.octet_string(data));
    });
}

fn local_key_id_attributes(writer: &mut Writer, ids: &[&[u8]]) {
    writer.set(|attributes| {
        for id in ids {
            attributes.sequence(|attribute| {
                attribute.oid(&LOCAL_KEY_ID);
                attribute.set(|values| values.octet_string(id));
            });
        }
    });
}

fn certificate_bag(writer: &mut Writer, local_key_id: Option<&[u8]>, certificate: &[u8]) {
    writer.sequence(|bag| {
        bag.oid(&CERT_BAG);
        bag.context(0, Form::Constructed, |value| {
            value.sequence(|cert| {
                cert.oid(&X509_CERTIFICATE);
                cert.context(0, Form::Constructed, |inner| {
                    inner.octet_string(certificate);
                });
            });
        });
        if let Some(id) = local_key_id {
            local_key_id_attributes(bag, &[id]);
        }
    });
}

fn encrypt(plaintext: &[u8]) -> Vec<u8> {
    let mut budget = KdfBudget::default();
    let key = pbkdf2(Hash::Sha256, b"changeit", &SALT, 2, 16, &mut budget).unwrap();
    let pad = plaintext
        .len()
        .saturating_add(1)
        .next_multiple_of(16)
        .saturating_sub(plaintext.len());
    let mut data = plaintext.to_vec();
    data.extend(iter::repeat_n(u8::try_from(pad).unwrap(), pad));
    aes_cbc(&mut data, key.expose(), IV, Direction::Encrypt).unwrap();
    data
}

fn key_bag<'spec>(plaintext: &[u8], local_key_ids: &'spec [&'spec [u8]]) -> KeyBag<'spec> {
    KeyBag {
        cipher: &AES_128_CBC,
        ciphertext: encrypt(plaintext),
        iv: &IV,
        local_key_ids,
    }
}

fn custom_pfx(write_bags: &dyn Fn(&mut Writer)) -> Vec<u8> {
    let mut safe = Writer::new();
    safe.sequence(write_bags);
    let safe_contents = safe.finish();
    let mut authenticated = Writer::new();
    authenticated.sequence(|infos| content_info_data(infos, &safe_contents));
    let authenticated_safe = authenticated.finish();
    let mut writer = Writer::new();
    writer.sequence(|pfx| {
        pfx.integer_u64(3);
        content_info_data(pfx, &authenticated_safe);
    });
    writer.finish()
}

fn valid_private_key_info() -> Vec<u8> {
    let mut writer = Writer::new();
    writer.sequence(|info| {
        info.integer_u64(0);
        info.sequence(|algorithm| algorithm.oid_str("1.2.3").unwrap());
        info.octet_string(&[0]);
    });
    writer.finish()
}

fn simple_pfx(plaintext: &[u8], certificate_id: &[u8], key_ids: &[&[u8]]) -> Vec<u8> {
    let bag = key_bag(plaintext, key_ids);
    custom_pfx(&|bags| {
        certificate_bag(bags, Some(certificate_id), &[0x30, 0x00]);
        bag.write(bags);
    })
}

fn mac_only_pfx(mac_oid: &[u8]) -> Vec<u8> {
    let data = [0x30, 0x00];
    let mut budget = KdfBudget::default();
    let bmp = bmp_password("changeit");
    let key = pkcs12_kdf(
        Hash::Sha1,
        bmp.expose(),
        &[],
        1,
        Pkcs12Purpose::Mac,
        20,
        &mut budget,
    )
    .unwrap();
    let digest = hmac(Hash::Sha1, key.expose(), &data);
    let mut writer = Writer::new();
    writer.sequence(|pfx| {
        pfx.integer_u64(3);
        content_info_data(pfx, &data);
        pfx.sequence(|mac| {
            mac.sequence(|info| {
                info.sequence(|algorithm| algorithm.oid(mac_oid));
                info.octet_string(digest.as_bytes());
            });
            mac.octet_string(&[]);
        });
    });
    writer.finish()
}

fn encoded(dotted: &str) -> Vec<u8> {
    let mut writer = Writer::new();
    writer.oid_str(dotted).unwrap();
    writer.finish()[2..].to_vec()
}

fn coded(pfx: &[u8], secret: &Password, code: ErrorCode) -> Error {
    let error = failure(pfx, secret);
    assert_eq!(error.code, code, "{error:?}");
    error
}

fn assert_code(pfx: &[u8], secret: &Password, code: ErrorCode) {
    assert_eq!(coded(pfx, secret, code).code, code);
}

fn assert_valid_key(opened: &Opened) {
    let key = opened.private_key.expose();
    assert_eq!(key.first(), Some(&0x30));
    validate(key).unwrap();
}

#[test]
fn oid_constants_match_their_dotted_names() {
    let cases: [(&[u8], &str); 24] = [
        (&AES_128_CBC, "2.16.840.1.101.3.4.1.2"),
        (&AES_192_CBC, "2.16.840.1.101.3.4.1.22"),
        (&AES_256_CBC, "2.16.840.1.101.3.4.1.42"),
        (&CERT_BAG, "1.2.840.113549.1.12.10.1.3"),
        (&DATA, "1.2.840.113549.1.7.1"),
        (&DES_EDE3_CBC, "1.2.840.113549.3.7"),
        (&ENCRYPTED_DATA, "1.2.840.113549.1.7.6"),
        (&HMAC_SHA1, "1.2.840.113549.2.7"),
        (&HMAC_SHA256, "1.2.840.113549.2.9"),
        (&HMAC_SHA384, "1.2.840.113549.2.10"),
        (&HMAC_SHA512, "1.2.840.113549.2.11"),
        (&LOCAL_KEY_ID, "1.2.840.113549.1.9.21"),
        (&PBES2, PBES2_DOTTED),
        (&PBE_SHA_2DES, "1.2.840.113549.1.12.1.4"),
        (&PBE_SHA_3DES, "1.2.840.113549.1.12.1.3"),
        (&PBE_SHA_RC2_128, "1.2.840.113549.1.12.1.5"),
        (&PBE_SHA_RC2_40, "1.2.840.113549.1.12.1.6"),
        (&PBKDF2, "1.2.840.113549.1.5.12"),
        (Hash::Sha1.oid(), "1.3.14.3.2.26"),
        (Hash::Sha256.oid(), "2.16.840.1.101.3.4.2.1"),
        (Hash::Sha384.oid(), "2.16.840.1.101.3.4.2.2"),
        (Hash::Sha512.oid(), "2.16.840.1.101.3.4.2.3"),
        (&SHROUDED_KEY_BAG, "1.2.840.113549.1.12.10.1.2"),
        (&X509_CERTIFICATE, "1.2.840.113549.1.9.22.1"),
    ];
    for (bytes, dotted) in cases {
        assert_eq!(bytes, encoded(dotted).as_slice(), "{dotted}");
    }
}

#[test]
fn error_catalog_matches_the_typescript_literals() {
    let codes = [
        (ErrorCode::DecodeError, "crypto.DECODE_ERROR"),
        (ErrorCode::InvalidFormat, "crypto.INVALID_FORMAT"),
        (
            ErrorCode::UnsupportedAlgorithm,
            "crypto.UNSUPPORTED_ALGORITHM",
        ),
        (ErrorCode::WrongPassword, "crypto.WRONG_PASSWORD"),
        (ErrorCode::NoCertificate, "crypto.NO_CERTIFICATE"),
        (ErrorCode::NoPrivateKey, "crypto.NO_PRIVATE_KEY"),
        (ErrorCode::CorruptedFile, "crypto.CORRUPTED_FILE"),
        (ErrorCode::LimitExceeded, "crypto.LIMIT_EXCEEDED"),
    ];
    for (code, text) in codes {
        assert_eq!(code.as_str(), text);
    }
    let operations = [
        (Operation::Decode, "pkcs12.decode"),
        (Operation::Mac, "pkcs12.mac"),
        (Operation::Decrypt, "pkcs12.decrypt"),
    ];
    for (operation, text) in operations {
        assert_eq!(operation.as_str(), text);
    }
}

#[test]
fn parses_supported_sha256_mac_pbkdf2_and_aes256_fixture_paths() {
    let opened = open(SIGNING, &changeit()).unwrap();
    assert_eq!(opened.certificate.first(), Some(&0x30));
    assert_eq!(opened.chain.len(), 0);
    assert_valid_key(&opened);
    assert_eq!(
        opened.metadata.mac,
        Some(MacMetadata {
            algorithm: Hash::Sha256,
            iterations: 2048
        })
    );
    assert_eq!(opened.metadata.pbe_algorithms, [PBES2_DOTTED, PBES2_DOTTED]);
    assert_eq!(opened.metadata.certificate_count, 1);
    let ecpf = open(ECPF, &changeit()).unwrap();
    assert_valid_key(&ecpf);
    let test_certificate = open(TEST_CERTIFICATE, &password("test1234")).unwrap();
    assert_valid_key(&test_certificate);
}

#[test]
fn parses_legacy_rc2_and_triple_des_fixtures() {
    for pfx in LACUNA {
        let opened = open(pfx, &password("1234")).unwrap();
        assert_eq!(opened.certificate.first(), Some(&0x30));
        assert_valid_key(&opened);
        assert_eq!(
            opened.metadata.mac,
            Some(MacMetadata {
                algorithm: Hash::Sha1,
                iterations: 1024
            })
        );
        assert_eq!(
            opened.metadata.pbe_algorithms,
            ["1.2.840.113549.1.12.1.6", "1.2.840.113549.1.12.1.3"]
        );
        let error = coded(pfx, &password("wrong-password"), ErrorCode::WrongPassword);
        assert_eq!(error.operation, Operation::Mac);
    }
}

#[test]
fn preserves_wrong_password_classification_for_authenticated_files() {
    let error = coded(
        SIGNING,
        &password("wrong-password"),
        ErrorCode::WrongPassword,
    );
    assert_eq!(error.operation, Operation::Mac);
    assert_eq!(error.asn1, None);
}

#[test]
fn rejects_mac_iteration_counts_above_the_kdf_limit_before_hashing() {
    let malicious = with_mac_iterations(SIGNING, LIMIT.saturating_add(1));
    let started = Instant::now();
    assert_code(&malicious, &changeit(), ErrorCode::LimitExceeded);
    let endless = with_mac_iterations(SIGNING, u64::MAX);
    assert_code(&endless, &changeit(), ErrorCode::LimitExceeded);
    assert!(started.elapsed() < Duration::from_secs(1));
    let zero = with_mac_iterations(SIGNING, 0);
    let zero_error = coded(&zero, &changeit(), ErrorCode::CorruptedFile);
    assert!(zero_error.reason.contains("MAC"), "{}", zero_error.reason);
}

#[test]
fn rejects_pbkdf2_iteration_counts_above_the_kdf_limit_before_hashing() {
    let malicious = with_pbkdf2(SIGNING, LIMIT.saturating_add(1), Prf::Keep);
    let started = Instant::now();
    assert_code(&malicious, &changeit(), ErrorCode::LimitExceeded);
    assert!(started.elapsed() < Duration::from_secs(1));
    let zero = with_pbkdf2(SIGNING, 0, Prf::Keep);
    let zero_error = coded(&zero, &changeit(), ErrorCode::CorruptedFile);
    assert!(
        zero_error.reason.contains("PBKDF2"),
        "{}",
        zero_error.reason
    );
}

#[test]
fn rejects_supported_pbkdf2_work_that_exceeds_the_total_per_file_budget() {
    let malicious = with_pbkdf2(SIGNING, LIMIT, Prf::Sha1);
    let budget = KdfBudget::new(LIMIT.saturating_mul(4).saturating_sub(1));
    let started = Instant::now();
    let error = open_with_budget(&malicious, &changeit(), budget).unwrap_err();
    assert_eq!(error.code, ErrorCode::LimitExceeded);
    assert!(started.elapsed() < Duration::from_secs(1));
    assert_eq!(error.reason, "KDF work exceeds the limit.");
}

#[test]
fn rewritten_fixture_without_mac_still_opens() {
    let opened = open(&with_pbkdf2(SIGNING, 2048, Prf::Keep), &changeit()).unwrap();
    assert_eq!(opened.metadata.mac, None);
    assert_valid_key(&opened);
}

#[test]
fn rejects_a_non_integer_pfx_version() {
    let octet = Tag::new(Class::Universal, Form::Primitive, 4);
    let malformed = retag(SIGNING, &[Step::Child(0)], octet);
    assert_code(&malformed, &changeit(), ErrorCode::InvalidFormat);
    let version_two = patch(SIGNING, &[Step::Child(0)], &|_| vec![0x02, 0x01, 0x02]);
    assert_code(&version_two, &changeit(), ErrorCode::InvalidFormat);
}

#[test]
fn rejects_an_application_tagged_auth_safe_octet_string() {
    let application = Tag::new(Class::Application, Form::Primitive, 4);
    let path = [Step::Child(1), Step::Child(1), Step::Child(0)];
    let malformed = retag(SIGNING, &path, application);
    assert_code(&malformed, &changeit(), ErrorCode::CorruptedFile);
}

#[test]
fn rejects_a_non_data_auth_safe() {
    let malformed = patch(SIGNING, &[Step::Child(1), Step::Child(0)], &|_| {
        let mut writer = Writer::new();
        writer.oid(&ENCRYPTED_DATA);
        writer.finish()
    });
    assert_code(&malformed, &changeit(), ErrorCode::InvalidFormat);
}

#[test]
fn accepts_sha1_macs_and_rejects_unknown_mac_oids_before_verification() {
    assert_code(
        &mac_only_pfx(Hash::Sha1.oid()),
        &changeit(),
        ErrorCode::NoCertificate,
    );
    let bogus = encoded("1.2.3.4.5.6.7.8");
    assert_code(
        &mac_only_pfx(&bogus),
        &changeit(),
        ErrorCode::UnsupportedAlgorithm,
    );
}

#[test]
fn rejects_mac_data_with_missing_fields() {
    let malformed = patch(SIGNING, &[Step::Child(2)], &|mac| {
        let fields = children(mac).unwrap();
        let mut writer = Writer::new();
        writer.sequence(|inner| inner.raw(fields[0].raw()));
        writer.finish()
    });
    let error = coded(&malformed, &changeit(), ErrorCode::CorruptedFile);
    assert_eq!(error.reason, "Missing MAC salt.");
}

#[test]
fn parses_a_structurally_valid_decrypted_pkcs8_through_the_aes_path() {
    let key = valid_private_key_info();
    let opened = open(&simple_pfx(&key, &[1], &[&[1]]), &changeit()).unwrap();
    assert_eq!(opened.private_key.expose(), key.as_slice());
    assert_eq!(opened.certificate, [0x30, 0x00]);
    assert_eq!(opened.metadata.mac, None);
}

#[test]
fn classifies_a_malformed_aes_iv_as_corrupted_input() {
    let bag = KeyBag {
        iv: &[0],
        ..key_bag(&valid_private_key_info(), &[&[1]])
    };
    let pfx = custom_pfx(&|bags| {
        certificate_bag(bags, Some(&[1]), &[0x30, 0x00]);
        bag.write(bags);
    });
    let error = coded(&pfx, &changeit(), ErrorCode::CorruptedFile);
    assert_eq!(error.reason, "Invalid AES-CBC IV length.");
}

#[test]
fn classifies_bad_ciphertext_lengths_as_corrupted_input() {
    for ciphertext in [Vec::new(), vec![0; 15], vec![0; 33]] {
        let bag = KeyBag {
            ciphertext,
            ..key_bag(&valid_private_key_info(), &[])
        };
        let pfx = custom_pfx(&|bags| {
            certificate_bag(bags, None, &[0x30, 0x00]);
            bag.write(bags);
        });
        let error = coded(&pfx, &changeit(), ErrorCode::CorruptedFile);
        assert_eq!(error.reason, "Invalid AES-CBC ciphertext length.");
    }
}

#[test]
fn rejects_unsupported_pbes2_ciphers() {
    let camellia = encoded("1.2.392.200011.61.1.1.1.4");
    let bag = KeyBag {
        cipher: &camellia,
        ..key_bag(&valid_private_key_info(), &[])
    };
    let pfx = custom_pfx(&|bags| {
        certificate_bag(bags, None, &[0x30, 0x00]);
        bag.write(bags);
    });
    let error = coded(&pfx, &changeit(), ErrorCode::UnsupportedAlgorithm);
    assert_eq!(error.operation, Operation::Decode);
}

#[test]
fn classifies_a_wrong_password_without_mac_as_a_decrypt_failure() {
    let pfx = simple_pfx(&valid_private_key_info(), &[1], &[&[1]]);
    let error = failure(&pfx, &password("wrong-password"));
    assert_eq!(error.code, ErrorCode::WrongPassword, "{error:?}");
}

#[test]
fn rejects_decrypted_asn1_that_is_not_a_complete_private_key_info() {
    let pfx = simple_pfx(&[0x30, 0x00], &[1], &[&[1]]);
    let error = coded(&pfx, &changeit(), ErrorCode::CorruptedFile);
    assert_eq!(
        error.reason,
        "Decrypted private key has an invalid PKCS#8 field count."
    );
    let trailing = simple_pfx(&[0x30, 0x00, 0x00], &[1], &[&[1]]);
    let trailing_error = coded(&trailing, &changeit(), ErrorCode::CorruptedFile);
    assert_eq!(trailing_error.asn1, Some(DerErrorCode::Decode));
    let not_sequence = simple_pfx(&[0x31, 0x00], &[1], &[&[1]]);
    let sequence_error = coded(&not_sequence, &changeit(), ErrorCode::WrongPassword);
    assert_eq!(sequence_error.operation, Operation::Decode);
}

#[test]
fn rejects_a_present_local_key_id_that_does_not_identify_any_certificate() {
    let pfx = simple_pfx(&valid_private_key_info(), &[1], &[&[2]]);
    assert_code(&pfx, &changeit(), ErrorCode::CorruptedFile);
}

#[test]
fn rejects_multiple_local_key_id_attributes() {
    let pfx = simple_pfx(&valid_private_key_info(), &[1], &[&[1], &[1]]);
    let error = coded(&pfx, &changeit(), ErrorCode::CorruptedFile);
    assert_eq!(
        error.reason,
        "PKCS#12 bag contains multiple localKeyId attributes."
    );
}

#[test]
fn selects_the_local_key_id_certificate_and_preserves_the_remaining_chain() {
    let chain_certificate = [0x30, 0x01, 0xa1];
    let end_entity = [0x30, 0x01, 0xb2];
    let bag = key_bag(&valid_private_key_info(), &[&[1]]);
    let pfx = custom_pfx(&|bags| {
        certificate_bag(bags, Some(&[2]), &chain_certificate);
        certificate_bag(bags, Some(&[1]), &end_entity);
        bag.write(bags);
    });
    let opened = open(&pfx, &changeit()).unwrap();
    assert_eq!(opened.certificate, end_entity);
    assert_eq!(opened.chain, [chain_certificate]);
    assert_eq!(opened.metadata.certificate_count, 2);
}

#[test]
fn rejects_ambiguous_certificate_selection() {
    let bag = key_bag(&valid_private_key_info(), &[]);
    let without_ids = custom_pfx(&|bags| {
        certificate_bag(bags, None, &[0x30, 0x01, 0xa1]);
        certificate_bag(bags, None, &[0x30, 0x00]);
        bag.write(bags);
    });
    assert_code(&without_ids, &changeit(), ErrorCode::CorruptedFile);
    let keyed = key_bag(&valid_private_key_info(), &[&[1]]);
    let duplicate_ids = custom_pfx(&|bags| {
        certificate_bag(bags, Some(&[1]), &[0x30, 0x01, 0xa1]);
        certificate_bag(bags, Some(&[1]), &[0x30, 0x00]);
        keyed.write(bags);
    });
    let error = coded(&duplicate_ids, &changeit(), ErrorCode::CorruptedFile);
    assert_eq!(
        error.reason,
        "PKCS#12 has no unambiguous private-key/certificate pairing."
    );
}

#[test]
fn reports_missing_certificates_and_keys() {
    let bag = key_bag(&valid_private_key_info(), &[]);
    let keys_only = custom_pfx(&|bags| bag.write(bags));
    assert_code(&keys_only, &changeit(), ErrorCode::NoCertificate);
    let certificates_only = custom_pfx(&|bags| certificate_bag(bags, None, &[0x30, 0x00]));
    assert_code(&certificates_only, &changeit(), ErrorCode::NoPrivateKey);
}

#[test]
fn classifies_malformed_asn1_as_decode_errors() {
    let secret = changeit();
    for pfx in [
        &[0_u8][..],
        &[],
        &SIGNING[..SIGNING.len().saturating_sub(1)],
    ] {
        let error = coded(pfx, &secret, ErrorCode::DecodeError);
        assert_eq!(error.operation, Operation::Decode);
        assert!(error.asn1.is_some());
    }
    let mut trailing = SIGNING.to_vec();
    trailing.push(0);
    let trailing_error = coded(&trailing, &secret, ErrorCode::DecodeError);
    assert_eq!(trailing_error.reason, "Extra trailing bytes");
}

#[test]
fn opens_indefinite_length_ber_encodings() {
    let key = valid_private_key_info();
    let pfx = simple_pfx(&key, &[1], &[&[1]]);
    let ber = to_indefinite(parse(&pfx, Mode::Der).unwrap());
    assert_ne!(ber, pfx);
    let opened = open(&ber, &changeit()).unwrap();
    assert_eq!(opened.private_key.expose(), key.as_slice());
}

fn to_indefinite(tlv: Tlv<'_>) -> Vec<u8> {
    if tlv.form() == Form::Primitive {
        return tlv.raw().to_vec();
    }
    let mut bytes = tlv.raw()[..tlv.header_len()].to_vec();
    bytes.truncate(1);
    bytes.push(0x80);
    for child in children(tlv).unwrap() {
        bytes.extend(to_indefinite(child));
    }
    bytes.extend([0, 0]);
    bytes
}

#[test]
fn strictness_manifest() {
    let manifest = include_str!("../tests/fixtures/strictness.manifest");
    let mut mismatches = Vec::new();
    for row in manifest.lines().filter(|row| row.starts_with("case ")) {
        let fields: Vec<&str> = row.split(' ').collect();
        let pfx: Vec<u8> = fields[3]
            .as_bytes()
            .chunks(2)
            .map(|pair| u8::from_str_radix(str::from_utf8(pair).unwrap(), 16).unwrap())
            .collect();
        let found = match open(&pfx, &password(fields[2])) {
            Ok(_) => "ok",
            Err(error) => error.code.as_str(),
        };
        if found != fields[4] {
            mismatches.push(format!("{} -> {found}", fields[1]));
        }
    }
    assert_eq!(mismatches, Vec::<String>::new());
}

#[test]
fn password_debug_is_redacted() {
    let rendered = format!("{:?}", password("hunter2"));
    assert!(!rendered.contains("hunter2"));
}

#[test]
fn fuzzing_entry_point_is_total() {
    let mut input = vec![8];
    input.extend_from_slice(b"changeit");
    input.extend_from_slice(SIGNING);
    fuzzing::pkcs12(&input);
    fuzzing::pkcs12(&[]);
    fuzzing::pkcs12(&[200, 1, 2]);
    for end in (0..SIGNING.len()).step_by(97) {
        fuzzing::pkcs12(&SIGNING[..end]);
    }
    for index in (0..SIGNING.len()).step_by(31) {
        let mut mutated = input.clone();
        mutated[index] ^= 0x5a;
        fuzzing::pkcs12(&mutated);
    }
}

#[test]
#[ignore = "timing report: cargo test --release -p signature-kit-pkcs12 reports_open_timings -- --ignored --nocapture"]
#[expect(
    clippy::print_stderr,
    reason = "the timing report is the output of this ignored test"
)]
fn reports_open_timings() {
    const RUNS: u32 = 50;
    let average_micros = |pfx: &[u8], text: &str| {
        let secret = password(text);
        drop(open(pfx, &secret).unwrap());
        let started = Instant::now();
        for _ in 0..RUNS {
            drop(open(pfx, &secret).unwrap());
        }
        started
            .elapsed()
            .as_micros()
            .checked_div(u128::from(RUNS))
            .unwrap()
    };
    let ecpf = average_micros(ECPF, "changeit");
    let fermat = average_micros(LACUNA[0], "1234");
    eprintln!("ecpf.p12 open: {ecpf} us (mean of {RUNS})");
    eprintln!("lacuna-fermat.pfx open: {fermat} us (mean of {RUNS})");
}
