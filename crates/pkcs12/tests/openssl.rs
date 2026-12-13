use signature_kit_crypto as _;
use signature_kit_der as _;

#[cfg(test)]
mod tests {
    use core::sync::atomic::{AtomicUsize, Ordering};
    use std::env;
    use std::fs;
    use std::path::{Path, PathBuf};
    use std::process::{self, Command};

    use signature_kit_pkcs12::{Error, ErrorCode, Opened, Operation, Password, open};

    const AES: [&str; 3] = ["AES-128-CBC", "AES-192-CBC", "AES-256-CBC"];
    const DEFAULT_PASSWORD: &str = "changeit";
    const LEGACY: [&str; 2] = ["PBE-SHA1-RC2-128", "PBE-SHA1-RC2-40"];
    const LEGACY_OIDS: [(&str, &str); 4] = [
        ("PBE-SHA1-3DES", "1.2.840.113549.1.12.1.3"),
        ("PBE-SHA1-2DES", "1.2.840.113549.1.12.1.4"),
        ("PBE-SHA1-RC2-128", "1.2.840.113549.1.12.1.5"),
        ("PBE-SHA1-RC2-40", "1.2.840.113549.1.12.1.6"),
    ];
    const PBES2: &str = "1.2.840.113549.1.5.13";
    const TRIPLE_DES: [&str; 3] = ["DES-EDE3-CBC", "PBE-SHA1-3DES", "PBE-SHA1-2DES"];

    static COUNTER: AtomicUsize = AtomicUsize::new(0);

    struct Scratch {
        path: PathBuf,
    }

    struct Identity {
        certificate: Vec<u8>,
        chain: Vec<Vec<u8>>,
        name: &'static str,
        private_key: Vec<u8>,
    }

    struct Fixture {
        ec: Identity,
        rsa: Identity,
        scratch: Scratch,
    }

    impl Scratch {
        fn file(&self, name: &str) -> PathBuf {
            self.path.join(name)
        }

        fn new(name: &str) -> Self {
            let unique = COUNTER.fetch_add(1, Ordering::Relaxed);
            let path = env::temp_dir().join(format!(
                "signature-kit-pkcs12-{name}-{}-{unique}",
                process::id()
            ));
            if path.exists() {
                fs::remove_dir_all(&path).unwrap();
            }
            fs::create_dir_all(&path).unwrap();
            Self { path }
        }

        fn read(&self, name: &str) -> Vec<u8> {
            fs::read(self.file(name)).unwrap()
        }
    }

    impl Drop for Scratch {
        fn drop(&mut self) {
            fs::remove_dir_all(&self.path).unwrap_or_default();
        }
    }

    impl Fixture {
        fn export(&self, identity: &Identity, password: &str, extra: &[&str]) -> Vec<u8> {
            let mut flags = vec!["-certfile", "chain.pem"];
            flags.extend_from_slice(extra);
            self.export_alone(identity, password, &flags)
        }

        fn export_alone(&self, identity: &Identity, password: &str, extra: &[&str]) -> Vec<u8> {
            let out = format!("{}-export.p12", identity.name);
            let key = format!("{}.key", identity.name);
            let certificate = format!("{}.pem", identity.name);
            let pass = format!("pass:{password}");
            let mut args = vec![
                "pkcs12",
                "-export",
                "-inkey",
                &key,
                "-in",
                &certificate,
                "-passout",
                &pass,
                "-out",
                &out,
            ];
            args.extend_from_slice(extra);
            openssl(&self.scratch.path, &args);
            self.scratch.read(&out)
        }

        fn identities(&self) -> [&Identity; 2] {
            [&self.ec, &self.rsa]
        }

        fn new(name: &str) -> Self {
            let scratch = Scratch::new(name);
            let dir = scratch.path.clone();
            let mut chain = Vec::new();
            let mut chain_pem = Vec::new();
            for ca in ["ca-one", "ca-two"] {
                generate(
                    &dir,
                    ca,
                    &["-algorithm", "EC", "-pkeyopt", "ec_paramgen_curve:P-256"],
                );
                chain.push(fs::read(dir.join(format!("{ca}.der"))).unwrap());
                chain_pem.extend(fs::read(dir.join(format!("{ca}.pem"))).unwrap());
            }
            fs::write(dir.join("chain.pem"), chain_pem).unwrap();
            let ec = identity(
                &dir,
                "ec",
                &["-algorithm", "EC", "-pkeyopt", "ec_paramgen_curve:P-256"],
                &chain,
            );
            let rsa = identity(
                &dir,
                "rsa",
                &["-algorithm", "RSA", "-pkeyopt", "rsa_keygen_bits:2048"],
                &chain,
            );
            Self { ec, rsa, scratch }
        }
    }

    fn openssl(dir: &Path, args: &[&str]) {
        let output = Command::new("openssl")
            .args(args)
            .current_dir(dir)
            .output()
            .unwrap_or_else(|error| {
                panic!("the host `openssl` binary is required for these tests: {error}")
            });
        assert!(
            output.status.success(),
            "openssl {args:?} failed: {}",
            String::from_utf8_lossy(&output.stderr)
        );
    }

    fn generate(dir: &Path, name: &str, algorithm: &[&str]) {
        let key = format!("{name}.key");
        let pem = format!("{name}.pem");
        let der = format!("{name}.der");
        let subject = format!("/CN={name}");
        let mut args = vec!["genpkey", "-out", &key];
        args.extend_from_slice(algorithm);
        openssl(dir, &args);
        openssl(
            dir,
            &[
                "req", "-x509", "-new", "-key", &key, "-subj", &subject, "-days", "30", "-out",
                &pem,
            ],
        );
        openssl(dir, &["x509", "-in", &pem, "-outform", "DER", "-out", &der]);
    }

    fn identity(dir: &Path, name: &'static str, algorithm: &[&str], chain: &[Vec<u8>]) -> Identity {
        generate(dir, name, algorithm);
        let pkcs8 = format!("{name}.p8");
        let key = format!("{name}.key");
        openssl(
            dir,
            &[
                "pkcs8", "-topk8", "-nocrypt", "-outform", "DER", "-in", &key, "-out", &pkcs8,
            ],
        );
        Identity {
            certificate: fs::read(dir.join(format!("{name}.der"))).unwrap(),
            chain: chain.to_vec(),
            name,
            private_key: fs::read(dir.join(pkcs8)).unwrap(),
        }
    }

    fn assert_matches(opened: &Opened, identity: &Identity, label: &str) {
        assert_eq!(opened.private_key.expose(), identity.private_key, "{label}");
        assert_eq!(opened.certificate, identity.certificate, "{label}");
        let mut chain = opened.chain.clone();
        chain.sort();
        let mut expected = identity.chain.clone();
        expected.sort();
        assert_eq!(chain, expected, "{label}");
        assert_eq!(opened.metadata.certificate_count, 3, "{label}");
    }

    fn opened(pfx: &[u8], password: &str, label: &str) -> Opened {
        open(pfx, &Password::new(password)).unwrap_or_else(|error| panic!("{label}: {error:?}"))
    }

    fn coded(pfx: &[u8], password: &str, code: ErrorCode, label: &str) -> Error {
        let error = open(pfx, &Password::new(password)).unwrap_err();
        assert_eq!(error.code, code, "{label}: {error:?}");
        error
    }

    fn failed(pfx: &[u8], password: &str, code: ErrorCode, label: &str) {
        assert_eq!(coded(pfx, password, code, label).code, code);
    }

    fn pbe_oid(name: &str) -> &'static str {
        LEGACY_OIDS
            .iter()
            .find(|(candidate, _)| *candidate == name)
            .map_or(PBES2, |(_, oid)| oid)
    }

    fn pbe_flags(algorithm: &str) -> Vec<&str> {
        let mut flags = vec!["-keypbe", algorithm, "-certpbe", algorithm];
        if LEGACY.contains(&algorithm) {
            flags.push("-legacy");
        }
        flags
    }

    #[test]
    fn opens_every_supported_pbe_combination() {
        let fixture = Fixture::new("pbe");
        let algorithms = AES.iter().chain(&TRIPLE_DES).chain(&LEGACY);
        for algorithm in algorithms {
            for identity in fixture.identities() {
                let label = format!("{} {algorithm}", identity.name);
                let pfx = fixture.export(identity, DEFAULT_PASSWORD, &pbe_flags(algorithm));
                let result = opened(&pfx, DEFAULT_PASSWORD, &label);
                assert_matches(&result, identity, &label);
                let oid = pbe_oid(algorithm);
                assert_eq!(result.metadata.pbe_algorithms, [oid, oid], "{label}");
                assert!(result.metadata.mac.is_some(), "{label}");
            }
        }
    }

    #[test]
    fn opens_mixed_key_and_certificate_algorithms() {
        let fixture = Fixture::new("mixed");
        let cases: [&[&str]; 4] = [
            &[
                "-keypbe",
                "AES-256-CBC",
                "-certpbe",
                "PBE-SHA1-RC2-40",
                "-legacy",
            ],
            &["-keypbe", "PBE-SHA1-3DES", "-certpbe", "AES-128-CBC"],
            &["-keypbe", "PBE-SHA1-2DES", "-certpbe", "NONE"],
            &["-legacy"],
        ];
        for flags in cases {
            for identity in fixture.identities() {
                let label = format!("{} {flags:?}", identity.name);
                let pfx = fixture.export(identity, DEFAULT_PASSWORD, flags);
                assert_matches(&opened(&pfx, DEFAULT_PASSWORD, &label), identity, &label);
            }
        }
    }

    #[test]
    fn opens_every_mac_and_iteration_variant() {
        let fixture = Fixture::new("mac");
        let cases: [&[&str]; 9] = [
            &["-macalg", "sha1"],
            &["-macalg", "sha256"],
            &["-macalg", "sha384"],
            &["-macalg", "sha512", "-iter", "1"],
            &["-iter", "5000", "-maciter"],
            &["-nomaciter"],
            &["-noiter"],
            &["-nomac"],
            &["-name", "Assinatura A1", "-macsaltlen", "8"],
        ];
        for flags in cases {
            for identity in fixture.identities() {
                let label = format!("{} {flags:?}", identity.name);
                let pfx = fixture.export(identity, DEFAULT_PASSWORD, flags);
                let result = opened(&pfx, DEFAULT_PASSWORD, &label);
                assert_matches(&result, identity, &label);
                let mac = result.metadata.mac;
                if flags.contains(&"-nomac") {
                    assert_eq!(mac, None, "{label}");
                } else if flags.contains(&"-nomaciter") {
                    assert_eq!(mac.map(|info| info.iterations), Some(1), "{label}");
                } else if flags.contains(&"5000") {
                    assert_eq!(mac.map(|info| info.iterations), Some(5000), "{label}");
                } else {
                    assert!(mac.is_some(), "{label}");
                }
            }
        }
    }

    #[test]
    fn opens_empty_and_non_ascii_passwords() {
        let fixture = Fixture::new("passwords");
        for password in ["", "Senha-\u{e7}\u{e3}o-\u{20ac}", "\u{1f512}-cofre"] {
            for flags in [
                &[][..],
                &pbe_flags("PBE-SHA1-3DES"),
                &pbe_flags("PBE-SHA1-RC2-40"),
            ] {
                for identity in fixture.identities() {
                    let label = format!("{} {password:?} {flags:?}", identity.name);
                    let pfx = fixture.export(identity, password, flags);
                    assert_matches(&opened(&pfx, password, &label), identity, &label);
                    let error = coded(&pfx, "wrong", ErrorCode::WrongPassword, &label);
                    assert_eq!(error.operation, Operation::Mac, "{label}");
                }
            }
        }
    }

    #[test]
    fn classifies_wrong_passwords_unsupported_algorithms_and_missing_bags() {
        let fixture = Fixture::new("failures");
        for identity in fixture.identities() {
            let label = identity.name;
            let pfx = fixture.export(identity, DEFAULT_PASSWORD, &[]);
            let error = coded(&pfx, "wrong-password", ErrorCode::WrongPassword, label);
            assert_eq!(error.operation, Operation::Mac);
            let camellia_key =
                fixture.export(identity, DEFAULT_PASSWORD, &["-keypbe", "CAMELLIA-256-CBC"]);
            failed(
                &camellia_key,
                DEFAULT_PASSWORD,
                ErrorCode::UnsupportedAlgorithm,
                label,
            );
            let camellia_certificates = fixture.export(
                identity,
                DEFAULT_PASSWORD,
                &["-certpbe", "CAMELLIA-256-CBC"],
            );
            failed(
                &camellia_certificates,
                DEFAULT_PASSWORD,
                ErrorCode::UnsupportedAlgorithm,
                label,
            );
            let pbmac1 = fixture.export(identity, DEFAULT_PASSWORD, &["-pbmac1_pbkdf2"]);
            failed(
                &pbmac1,
                DEFAULT_PASSWORD,
                ErrorCode::UnsupportedAlgorithm,
                label,
            );
            let plain_key = fixture.export(identity, DEFAULT_PASSWORD, &["-keypbe", "NONE"]);
            failed(&plain_key, DEFAULT_PASSWORD, ErrorCode::NoPrivateKey, label);
            let chain_only = fixture.export(identity, DEFAULT_PASSWORD, &["-nocerts"]);
            let ambiguous = coded(
                &chain_only,
                DEFAULT_PASSWORD,
                ErrorCode::CorruptedFile,
                label,
            );
            assert_eq!(
                ambiguous.reason,
                "PKCS#12 has no unambiguous private-key/certificate pairing."
            );
            let no_certificates = fixture.export_alone(identity, DEFAULT_PASSWORD, &["-nocerts"]);
            failed(
                &no_certificates,
                DEFAULT_PASSWORD,
                ErrorCode::NoCertificate,
                label,
            );
            let single = fixture.export_alone(identity, DEFAULT_PASSWORD, &[]);
            let alone = opened(&single, DEFAULT_PASSWORD, label);
            assert_eq!(alone.certificate, identity.certificate);
            assert_eq!(alone.private_key.expose(), identity.private_key);
            assert_eq!(alone.chain.len(), 0);
        }
    }

    #[test]
    fn classifies_malformed_openssl_output() {
        let fixture = Fixture::new("malformed");
        let pfx = fixture.export(&fixture.ec, DEFAULT_PASSWORD, &[]);
        for end in (0..pfx.len()).step_by(13) {
            failed(
                &pfx[..end],
                DEFAULT_PASSWORD,
                ErrorCode::DecodeError,
                "truncated",
            );
        }
        let mut trailing = pfx.clone();
        trailing.push(0);
        failed(
            &trailing,
            DEFAULT_PASSWORD,
            ErrorCode::DecodeError,
            "trailing",
        );
        let header = usize::from(pfx[1] & 0x7f) + 2;
        assert_eq!(&pfx[header..header + 3], [2, 1, 3]);
        let mut version = pfx.clone();
        version[header + 2] = 2;
        failed(
            &version,
            DEFAULT_PASSWORD,
            ErrorCode::InvalidFormat,
            "version",
        );
        let iterations = pfx.len() - 4;
        assert_eq!(&pfx[iterations..iterations + 2], [2, 2]);
        let mut zero = pfx.clone();
        zero[iterations + 2] = 0;
        zero[iterations + 3] = 0;
        let error = coded(
            &zero,
            DEFAULT_PASSWORD,
            ErrorCode::CorruptedFile,
            "mac iterations",
        );
        assert!(error.reason.contains("MAC"));
        let mut tampered = pfx;
        tampered[header + 40] ^= 1;
        let tampered_error = open(&tampered, &Password::new(DEFAULT_PASSWORD)).unwrap_err();
        assert!(
            matches!(
                tampered_error.code,
                ErrorCode::WrongPassword | ErrorCode::DecodeError
            ),
            "{tampered_error:?}"
        );
    }
}
