#[cfg(test)]
mod tests {
    use core::fmt::Write as _;
    use core::ops::Range;
    use core::{slice, str};
    use std::env;
    use std::fs;
    use std::path::PathBuf;
    use std::process::{self, Command};
    use std::time::{SystemTime, UNIX_EPOCH};

    use signature_kit_crypto::hash::Hash;
    use signature_kit_der as _;
    use signature_kit_x509::path::{LeafUsage, Link, Path, PathError, SignatureCheck, paths};
    use signature_kit_x509::{
        BasicConstraints, CertStatus, Certificate, CertificateList, Curve, GeneralName, HolderKind,
        Info, KeyUsageBit, PublicKey, ResponderId, SignatureAlgorithm, basic_ocsp_evidence,
        ecdsa_signature_to_raw,
    };

    const AT: i64 = 1_893_456_000;
    const VALIDITY: [&str; 4] = [
        "-not_before",
        "20250101000000Z",
        "-not_after",
        "20400101000000Z",
    ];

    const LEAF_EXTENSIONS: &str = "[leaf]
basicConstraints=critical,CA:FALSE
keyUsage=critical,digitalSignature,nonRepudiation
extendedKeyUsage=clientAuth,emailProtection
subjectKeyIdentifier=hash
authorityKeyIdentifier=keyid
subjectAltName=@san
authorityInfoAccess=OCSP;URI:http://ocsp.example.test,caIssuers;URI:http://ca.example.test/int.cer
crlDistributionPoints=URI:http://crl.example.test/int.crl
certificatePolicies=2.16.76.1.2.1.10,1.2.3.4
[san]
otherName.1=2.16.76.1.3.1;UTF8:0101199012345678901
otherName.2=2.16.76.1.3.3;UTF8:12345678000190
email.1=person@example.test
DNS.1=example.test
URI.1=https://example.test/id
IP.1=192.0.2.1
IP.2=2001:db8::5
RID.1=1.2.3.4.5
dirName.1=dir_sect
[dir_sect]
CN=Alt Directory
";

    const INTERMEDIATE_EXTENSIONS: &str = "[ca]
basicConstraints=critical,CA:TRUE,pathlen:0
keyUsage=critical,keyCertSign,cRLSign
subjectKeyIdentifier=hash
authorityKeyIdentifier=keyid
";

    const CA_CONFIG: &str = "[ca]
default_ca=local
[local]
database=index.txt
new_certs_dir=.
certificate=ca.pem
private_key=ca.key
serial=serial
crlnumber=crlnumber
default_md=sha256
default_days=3650
default_crl_days=30
policy=policy
x509_extensions=leaf
[policy]
commonName=supplied
[leaf]
basicConstraints=critical,CA:FALSE
keyUsage=critical,digitalSignature
subjectKeyIdentifier=hash
authorityKeyIdentifier=keyid
[responder]
basicConstraints=critical,CA:FALSE
keyUsage=critical,digitalSignature
extendedKeyUsage=OCSPSigning
subjectKeyIdentifier=hash
authorityKeyIdentifier=keyid
";

    #[derive(Clone, Copy)]
    struct Signed<'data> {
        algorithm: SignatureAlgorithm,
        issuer_spki: &'data [u8],
        signature: &'data [u8],
        tbs: &'data [u8],
    }

    struct TempDir {
        path: PathBuf,
    }

    impl<'data> From<&SignatureCheck<'data>> for Signed<'data> {
        fn from(check: &SignatureCheck<'data>) -> Self {
            Self {
                algorithm: check.algorithm,
                issuer_spki: check.issuer_spki,
                signature: check.signature,
                tbs: check.tbs,
            }
        }
    }

    impl TempDir {
        fn capture(&self, args: &[&str]) -> String {
            let output = Command::new("openssl")
                .args(args)
                .current_dir(&self.path)
                .output()
                .unwrap_or_else(|error| {
                    panic!("the host `openssl` binary is required for these tests: {error}")
                });
            assert!(
                output.status.success(),
                "openssl {args:?} failed: {}",
                String::from_utf8_lossy(&output.stderr)
            );
            String::from_utf8(output.stdout).unwrap()
        }

        fn new(label: &str) -> Self {
            let nanos = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos();
            let path = env::temp_dir().join(format!(
                "signature-kit-x509-{label}-{}-{nanos}",
                process::id()
            ));
            fs::create_dir_all(&path).unwrap();
            Self { path }
        }

        fn read(&self, name: &str) -> Vec<u8> {
            fs::read(self.path.join(name)).unwrap()
        }

        fn run(&self, args: &[&str]) {
            drop(self.capture(args));
        }

        fn succeeds(&self, args: &[&str]) -> bool {
            Command::new("openssl")
                .args(args)
                .current_dir(&self.path)
                .output()
                .unwrap()
                .status
                .success()
        }

        fn write(&self, name: &str, contents: &[u8]) {
            fs::write(self.path.join(name), contents).unwrap();
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            drop(fs::remove_dir_all(&self.path));
        }
    }

    struct Chain {
        dir: TempDir,
        expired: Vec<u8>,
        intermediate: Vec<u8>,
        leaf: Vec<u8>,
        pending: Vec<u8>,
        root: Vec<u8>,
    }

    #[expect(
        clippy::too_many_lines,
        reason = "one scenario drives one OpenSSL fixture set end to end"
    )]
    fn chain() -> Chain {
        let dir = TempDir::new("chain");
        dir.run(&[
            "req",
            "-x509",
            "-newkey",
            "rsa:2048",
            "-nodes",
            "-sha256",
            "-not_before",
            "20250101000000Z",
            "-not_after",
            "20550101000000Z",
            "-subj",
            "/CN=Codec Root/O=SignatureKit/C=BR",
            "-set_serial",
            "1",
            "-addext",
            "basicConstraints=critical,CA:TRUE,pathlen:1",
            "-addext",
            "keyUsage=critical,keyCertSign,cRLSign",
            "-keyout",
            "root.key",
            "-out",
            "root.pem",
        ]);
        dir.write("int.ext", INTERMEDIATE_EXTENSIONS.as_bytes());
        dir.write("leaf.ext", LEAF_EXTENSIONS.as_bytes());
        dir.run(&[
            "genpkey",
            "-algorithm",
            "EC",
            "-pkeyopt",
            "ec_paramgen_curve:P-384",
            "-out",
            "int.key",
        ]);
        dir.run(&[
            "req",
            "-new",
            "-key",
            "int.key",
            "-subj",
            "/CN=Codec Intermediate",
            "-out",
            "int.csr",
        ]);
        let mut issue_int = vec![
            "x509",
            "-req",
            "-in",
            "int.csr",
            "-CA",
            "root.pem",
            "-CAkey",
            "root.key",
            "-set_serial",
            "2",
            "-sha256",
            "-extfile",
            "int.ext",
            "-extensions",
            "ca",
            "-out",
            "int.pem",
        ];
        issue_int.extend(VALIDITY);
        dir.run(&issue_int);
        dir.run(&[
            "genpkey",
            "-algorithm",
            "EC",
            "-pkeyopt",
            "ec_paramgen_curve:P-256",
            "-out",
            "leaf.key",
        ]);
        dir.run(&[
            "req", "-new", "-utf8", "-key", "leaf.key", "-subj",
            "/CN=Jos\u{e9} da Silva/OU=Pessoa F\u{ed}sica/O=Empresa A\u{e7}\u{e3}o/L=Bras\u{ed}lia/ST=DF/C=BR",
            "-out", "leaf.csr",
        ]);
        let issue = |serial: &str, out: &str, before: &str, after: &str| {
            dir.run(&[
                "x509",
                "-req",
                "-in",
                "leaf.csr",
                "-CA",
                "int.pem",
                "-CAkey",
                "int.key",
                "-set_serial",
                serial,
                "-sha384",
                "-extfile",
                "leaf.ext",
                "-extensions",
                "leaf",
                "-not_before",
                before,
                "-not_after",
                after,
                "-out",
                out,
            ]);
        };
        issue("0x00ff3a", "leaf.pem", "20250101000000Z", "20400101000000Z");
        issue("4", "expired.pem", "20200101000000Z", "20210101000000Z");
        issue("5", "pending.pem", "20450101000000Z", "20460101000000Z");
        let der = |name: &str| {
            let out = format!("{name}.der");
            dir.run(&[
                "x509",
                "-in",
                &format!("{name}.pem"),
                "-outform",
                "DER",
                "-out",
                &out,
            ]);
            dir.read(&out)
        };
        Chain {
            expired: der("expired"),
            intermediate: der("int"),
            leaf: der("leaf"),
            pending: der("pending"),
            root: der("root"),
            dir,
        }
    }

    fn build<'data>(
        leaf: &Certificate<'data>,
        candidates: &[Certificate<'data>],
        roots: &[Certificate<'data>],
        at: i64,
    ) -> Result<Path<'data>, PathError> {
        paths(
            leaf,
            candidates,
            roots,
            at.saturating_mul(1_000),
            LeafUsage::Any,
        )
        .map(|mut paths| paths.found.swap_remove(0))
    }

    fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
        let adjusted = if month <= 2 {
            year.checked_sub(1).unwrap()
        } else {
            year
        };
        let era = adjusted.div_euclid(400);
        let year_of_era = adjusted.rem_euclid(400);
        let shifted = month.checked_add(9).unwrap().rem_euclid(12);
        let day_of_year = shifted
            .checked_mul(153)
            .unwrap()
            .checked_add(2)
            .unwrap()
            .checked_div(5)
            .unwrap()
            .checked_add(day)
            .unwrap()
            .checked_sub(1)
            .unwrap();
        let day_of_era = year_of_era
            .checked_mul(365)
            .unwrap()
            .checked_add(year_of_era.checked_div(4).unwrap())
            .unwrap()
            .checked_sub(year_of_era.checked_div(100).unwrap())
            .unwrap()
            .checked_add(day_of_year)
            .unwrap();
        era.checked_mul(146_097)
            .unwrap()
            .checked_add(day_of_era)
            .unwrap()
            .checked_sub(719_468)
            .unwrap()
    }

    fn hex(bytes: &[u8]) -> String {
        let mut text = String::new();
        for byte in bytes {
            write!(text, "{byte:02X}").unwrap();
        }
        text
    }

    fn iso_seconds(text: &str) -> i64 {
        let number = |range: Range<usize>| text.get(range).unwrap().parse::<i64>().unwrap();
        let days = days_from_civil(number(0..4), number(5..7), number(8..10));
        days.checked_mul(86_400)
            .unwrap()
            .checked_add(number(11..13).checked_mul(3_600).unwrap())
            .unwrap()
            .checked_add(number(14..16).checked_mul(60).unwrap())
            .unwrap()
            .checked_add(number(17..19))
            .unwrap()
    }

    fn openssl_dates(dir: &TempDir, pem: &str) -> (i64, i64) {
        let output = dir.capture(&[
            "x509", "-in", pem, "-noout", "-dates", "-dateopt", "iso_8601",
        ]);
        let mut lines = output.lines();
        let before = lines.next().unwrap().strip_prefix("notBefore=").unwrap();
        let after = lines.next().unwrap().strip_prefix("notAfter=").unwrap();
        (iso_seconds(before), iso_seconds(after))
    }

    fn digest_name(hash: Hash) -> &'static str {
        match hash {
            Hash::Sha1 => "-sha1",
            Hash::Sha256 => "-sha256",
            Hash::Sha384 => "-sha384",
            Hash::Sha512 => "-sha512",
            _ => panic!("unexpected hash"),
        }
    }

    fn verify(dir: &TempDir, check: Signed<'_>, label: &str) {
        let tbs = format!("{label}.tbs");
        let signature = format!("{label}.sig");
        let spki = format!("{label}.spki");
        let public = format!("{label}.pub");
        dir.write(&tbs, check.tbs);
        dir.write(&signature, check.signature);
        dir.write(&spki, check.issuer_spki);
        dir.run(&[
            "pkey", "-pubin", "-inform", "DER", "-in", &spki, "-out", &public,
        ]);
        let mut args = vec!["dgst"];
        let salt;
        match check.algorithm {
            SignatureAlgorithm::RsaPkcs1(hash) | SignatureAlgorithm::Ecdsa(hash) => {
                args.push(digest_name(hash));
            }
            SignatureAlgorithm::RsaPss { hash, salt_len, .. } => {
                salt = format!("rsa_pss_saltlen:{salt_len}");
                args.extend([
                    digest_name(hash),
                    "-sigopt",
                    "rsa_padding_mode:pss",
                    "-sigopt",
                    &salt,
                ]);
            }
            SignatureAlgorithm::Unsupported | _ => panic!("unsupported signature algorithm"),
        }
        args.extend(["-verify", &public, "-signature", &signature, &tbs]);
        assert!(dir.capture(&args).contains("Verified OK"));
        let mut tampered = check.tbs.to_vec();
        if let Some(last) = tampered.last_mut() {
            *last ^= 1;
        }
        dir.write(&tbs, &tampered);
        let status = Command::new("openssl")
            .args(&args)
            .current_dir(&dir.path)
            .output()
            .unwrap()
            .status;
        assert!(!status.success());
    }

    fn spki_der(dir: &TempDir, pem: &str) -> Vec<u8> {
        let key = format!("{pem}.key.pem");
        let out = format!("{pem}.spki.der");
        dir.run(&["x509", "-in", pem, "-noout", "-pubkey", "-out", &key]);
        dir.run(&[
            "pkey", "-pubin", "-in", &key, "-outform", "DER", "-out", &out,
        ]);
        dir.read(&out)
    }

    #[test]
    #[expect(
        clippy::cognitive_complexity,
        reason = "one scenario drives one OpenSSL fixture set end to end"
    )]
    fn parses_openssl_certificates_with_every_extension() {
        let pki = chain();
        let dir = &pki.dir;
        let leaf = Certificate::parse(&pki.leaf).unwrap();
        let intermediate = Certificate::parse(&pki.intermediate).unwrap();
        let root = Certificate::parse(&pki.root).unwrap();
        assert_eq!(leaf.spki.raw, spki_der(dir, "leaf.pem").as_slice());
        assert_eq!(intermediate.spki.raw, spki_der(dir, "int.pem").as_slice());
        assert_eq!(leaf.spki.key, PublicKey::Ec { curve: Curve::P256 });
        assert_eq!(intermediate.spki.key, PublicKey::Ec { curve: Curve::P384 });
        assert_eq!(root.spki.key, PublicKey::Rsa { modulus_bits: 2048 });
        assert_eq!(
            leaf.signature_algorithm,
            SignatureAlgorithm::Ecdsa(Hash::Sha384)
        );
        assert_eq!(
            intermediate.signature_algorithm,
            SignatureAlgorithm::RsaPkcs1(Hash::Sha256)
        );
        let serial = dir.capture(&["x509", "-in", "leaf.pem", "-noout", "-serial"]);
        let expected_serial = serial
            .trim()
            .strip_prefix("serial=")
            .unwrap()
            .trim_start_matches('0');
        assert_eq!(
            hex(leaf.serial.bytes()).trim_start_matches('0'),
            expected_serial
        );
        assert_eq!(Info::parse(&pki.leaf).unwrap().serial_number, "00ff3a");
        for (pem, certificate) in [
            ("leaf.pem", &leaf),
            ("int.pem", &intermediate),
            ("root.pem", &root),
        ] {
            let (before, after) = openssl_dates(dir, pem);
            assert_eq!(certificate.validity.not_before, before, "{pem}");
            assert_eq!(certificate.validity.not_after, after, "{pem}");
        }
        assert_eq!(root.validity.not_after, iso_seconds("2055-01-01 00:00:00Z"));
        let subject = dir.capture(&[
            "x509",
            "-in",
            "leaf.pem",
            "-noout",
            "-subject",
            "-nameopt",
            "utf8,sep_comma_plus_space",
        ]);
        assert!(subject.contains("CN=Jos\u{e9} da Silva"));
        assert_eq!(
            Info::parse(&pki.leaf).unwrap().subject.raw,
            "CN=Jos\u{e9} da Silva, OU=Pessoa F\u{ed}sica, O=Empresa A\u{e7}\u{e3}o, L=Bras\u{ed}lia, ST=DF, C=BR"
        );
        let extensions = &leaf.extensions;
        assert_eq!(
            extensions.basic_constraints,
            Some(BasicConstraints::default())
        );
        let usage = extensions.key_usage.unwrap();
        assert!(
            usage.contains(KeyUsageBit::DigitalSignature)
                && usage.contains(KeyUsageBit::ContentCommitment)
        );
        assert!(!usage.contains(KeyUsageBit::KeyCertSign));
        assert_eq!(extensions.extended_key_usage.as_ref().unwrap().len(), 2);
        assert_eq!(
            extensions.authority_info_access.ocsp,
            [b"http://ocsp.example.test".as_slice()]
        );
        assert_eq!(
            extensions.authority_info_access.ca_issuers,
            [b"http://ca.example.test/int.cer".as_slice()]
        );
        assert_eq!(
            extensions.crl_distribution_points,
            [b"http://crl.example.test/int.crl".as_slice()]
        );
        let policies: Vec<String> = extensions
            .certificate_policies
            .iter()
            .map(ToString::to_string)
            .collect();
        assert_eq!(policies, ["2.16.76.1.2.1.10", "1.2.3.4"]);
        assert_eq!(
            extensions.authority_key_identifier,
            intermediate.extensions.subject_key_identifier
        );
        let ski_text = dir.capture(&[
            "x509",
            "-in",
            "leaf.pem",
            "-noout",
            "-ext",
            "subjectKeyIdentifier",
        ]);
        let ski_hex: String = ski_text.lines().nth(1).unwrap().trim().replace(':', "");
        assert_eq!(hex(extensions.subject_key_identifier.unwrap()), ski_hex);
        let names = extensions.subject_alt_name.as_ref().unwrap();
        assert_eq!(names.len(), 9);
        assert!(names.contains(&GeneralName::IpAddress(&[192, 0, 2, 1])));
        assert!(names.contains(&GeneralName::DnsName(b"example.test")));
        assert_eq!(
            Info::parse(&pki.leaf).unwrap().subject_alt_name.as_deref(),
            Some(
                "CPF=12345678901, CNPJ=12345678000190, email=person@example.test, DNS=example.test, URI=https://example.test/id, 192.0.2.1, 2001:db8::5, 1.2.3.4.5, CN=Alt Directory"
            )
        );
        let identity = Info::parse(&pki.leaf).unwrap().identity;
        assert_eq!(identity.holder_kind, HolderKind::ECnpj);
        assert_eq!(identity.cpf.as_deref(), Some("12345678901"));
        assert_eq!(identity.cnpj.as_deref(), Some("12345678000190"));
        let text = dir.capture(&["x509", "-in", "int.pem", "-noout", "-text"]);
        assert!(text.contains("CA:TRUE, pathlen:0"));
        let constraints = intermediate.extensions.basic_constraints.unwrap();
        assert!(constraints.ca);
        assert_eq!(constraints.path_len, Some(0));
        let raw = ecdsa_signature_to_raw(leaf.signature, Curve::P384).unwrap();
        assert_eq!(raw.len(), 96);
    }

    #[test]
    #[expect(
        clippy::too_many_lines,
        reason = "one scenario drives one OpenSSL fixture set end to end"
    )]
    fn builds_and_verifies_a_three_level_path() {
        let pki = chain();
        let leaf = Certificate::parse(&pki.leaf).unwrap();
        let intermediate = Certificate::parse(&pki.intermediate).unwrap();
        let root = Certificate::parse(&pki.root).unwrap();
        let roots = [root.clone()];
        let candidates = [intermediate.clone()];
        let path = build(&leaf, &candidates, &roots, AT).unwrap();
        assert_eq!(path.chain, [Link::Leaf, Link::Candidate(0), Link::Root(0)]);
        for (index, check) in path.checks.iter().enumerate() {
            verify(&pki.dir, check.into(), &format!("check{index}"));
        }
        assert_eq!(
            build(&leaf, &[], &roots, AT).unwrap_err(),
            PathError::IssuerNotFound
        );
        let expired = Certificate::parse(&pki.expired).unwrap();
        assert_eq!(
            build(&expired, &candidates, &roots, AT).unwrap_err(),
            PathError::OutsideValidity
        );
        let pending = Certificate::parse(&pki.pending).unwrap();
        assert_eq!(
            build(&pending, &candidates, &roots, AT).unwrap_err(),
            PathError::OutsideValidity
        );
        assert_eq!(
            build(&leaf, &candidates, slice::from_ref(&leaf), AT)
                .unwrap()
                .chain,
            [Link::Leaf]
        );
        assert_eq!(
            build(
                &intermediate,
                slice::from_ref(&leaf),
                slice::from_ref(&leaf),
                AT
            )
            .unwrap_err(),
            PathError::IssuerNotFound
        );
        pki.dir.write(
            "other.ext",
            INTERMEDIATE_EXTENSIONS
                .replace("pathlen:0", "pathlen:0\n")
                .as_bytes(),
        );
        pki.dir.run(&[
            "genpkey",
            "-algorithm",
            "EC",
            "-pkeyopt",
            "ec_paramgen_curve:P-256",
            "-out",
            "sub.key",
        ]);
        pki.dir.run(&[
            "req",
            "-new",
            "-key",
            "sub.key",
            "-subj",
            "/CN=Codec Sub",
            "-out",
            "sub.csr",
        ]);
        let mut issue_sub = vec![
            "x509",
            "-req",
            "-in",
            "sub.csr",
            "-CA",
            "int.pem",
            "-CAkey",
            "int.key",
            "-set_serial",
            "9",
            "-sha256",
            "-extfile",
            "other.ext",
            "-extensions",
            "ca",
            "-outform",
            "DER",
            "-out",
            "sub.der",
        ];
        issue_sub.extend(VALIDITY);
        pki.dir.run(&issue_sub);
        let sub_bytes = pki.dir.read("sub.der");
        let sub = Certificate::parse(&sub_bytes).unwrap();
        pki.dir.run(&[
            "x509", "-inform", "DER", "-in", "sub.der", "-out", "sub.pem",
        ]);
        pki.dir.run(&[
            "req",
            "-new",
            "-key",
            "leaf.key",
            "-subj",
            "/CN=Deep Leaf",
            "-out",
            "deep.csr",
        ]);
        let mut issue_deep = vec![
            "x509",
            "-req",
            "-in",
            "deep.csr",
            "-CA",
            "sub.pem",
            "-CAkey",
            "sub.key",
            "-set_serial",
            "10",
            "-sha256",
            "-outform",
            "DER",
            "-out",
            "deep.der",
        ];
        issue_deep.extend(VALIDITY);
        pki.dir.run(&issue_deep);
        let deep_bytes = pki.dir.read("deep.der");
        let deep = Certificate::parse(&deep_bytes).unwrap();
        assert_eq!(
            build(&deep, &[sub, intermediate], &roots, AT).unwrap_err(),
            PathError::PathLengthExceeded
        );
    }

    #[test]
    fn parses_rsa_pss_and_bmp_certificates() {
        let dir = TempDir::new("pss");
        dir.write(
            "bmp.cnf",
            b"[req]\nprompt=no\nutf8=yes\nstring_mask=MASK:0x800\ndistinguished_name=dn\n[dn]\nCN=Ol\xc3\xa1 BMP\nO=Org\n",
        );
        dir.run(&[
            "req",
            "-x509",
            "-newkey",
            "rsa-pss",
            "-pkeyopt",
            "rsa_keygen_bits:2048",
            "-nodes",
            "-sha256",
            "-sigopt",
            "rsa_padding_mode:pss",
            "-sigopt",
            "rsa_pss_saltlen:32",
            "-config",
            "bmp.cnf",
            "-days",
            "30",
            "-keyout",
            "pss.key",
            "-outform",
            "DER",
            "-out",
            "pss.der",
        ]);
        let bytes = dir.read("pss.der");
        let certificate = Certificate::parse(&bytes).unwrap();
        assert_eq!(
            certificate.signature_algorithm,
            SignatureAlgorithm::RsaPss {
                hash: Hash::Sha256,
                mgf_hash: Hash::Sha256,
                salt_len: 32
            }
        );
        assert!(matches!(
            certificate.spki.key,
            PublicKey::Rsa { modulus_bits: 2048 }
        ));
        assert_eq!(
            certificate
                .subject
                .attributes
                .first()
                .unwrap()
                .value
                .number(),
            30
        );
        assert_eq!(
            Info::parse(&bytes).unwrap().subject.raw,
            "CN=Ol\u{e1} BMP, O=Org"
        );
        let path = build(&certificate, &[], &[], certificate.validity.not_before);
        assert_eq!(path.unwrap_err(), PathError::IssuerNotFound);
        let roots = [certificate.clone()];
        let anchored = build(&certificate, &[], &roots, certificate.validity.not_before).unwrap();
        assert_eq!(anchored.checks.len(), 0);
        verify(
            &dir,
            Signed {
                algorithm: certificate.signature_algorithm,
                issuer_spki: certificate.spki.raw,
                signature: certificate.signature,
                tbs: certificate.tbs,
            },
            "pss",
        );
    }

    #[test]
    #[expect(
        clippy::too_many_lines,
        reason = "one scenario drives one OpenSSL fixture set end to end"
    )]
    fn parses_openssl_crls_and_ocsp_responses() {
        let dir = TempDir::new("revocation");
        dir.write("ca.cnf", CA_CONFIG.as_bytes());
        dir.write("index.txt", b"");
        dir.write("serial", b"1000\n");
        dir.write("crlnumber", b"01\n");
        dir.run(&[
            "req",
            "-x509",
            "-newkey",
            "rsa:2048",
            "-nodes",
            "-sha256",
            "-days",
            "3650",
            "-subj",
            "/CN=Revocation CA",
            "-addext",
            "basicConstraints=critical,CA:TRUE",
            "-addext",
            "keyUsage=critical,keyCertSign,cRLSign,digitalSignature",
            "-keyout",
            "ca.key",
            "-out",
            "ca.pem",
        ]);
        for (name, extension) in [
            ("good", "leaf"),
            ("revoked", "leaf"),
            ("responder", "responder"),
        ] {
            dir.run(&[
                "req",
                "-new",
                "-newkey",
                "rsa:2048",
                "-nodes",
                "-subj",
                &format!("/CN=Revocation {name}"),
                "-keyout",
                &format!("{name}.key"),
                "-out",
                &format!("{name}.csr"),
            ]);
            dir.run(&[
                "ca",
                "-config",
                "ca.cnf",
                "-batch",
                "-notext",
                "-extensions",
                extension,
                "-in",
                &format!("{name}.csr"),
                "-out",
                &format!("{name}.pem"),
            ]);
        }
        dir.run(&[
            "req",
            "-new",
            "-newkey",
            "rsa:2048",
            "-nodes",
            "-subj",
            "/CN=Revocation stranger",
            "-keyout",
            "stranger.key",
            "-out",
            "stranger.csr",
        ]);
        dir.run(&[
            "x509",
            "-req",
            "-in",
            "stranger.csr",
            "-CA",
            "ca.pem",
            "-CAkey",
            "ca.key",
            "-set_serial",
            "77",
            "-days",
            "30",
            "-out",
            "stranger.pem",
        ]);
        dir.run(&[
            "ca",
            "-config",
            "ca.cnf",
            "-batch",
            "-revoke",
            "revoked.pem",
            "-crl_reason",
            "keyCompromise",
        ]);
        dir.run(&["ca", "-config", "ca.cnf", "-gencrl", "-out", "crl.pem"]);
        dir.run(&[
            "crl", "-in", "crl.pem", "-outform", "DER", "-out", "crl.der",
        ]);
        let load = |name: &str| {
            let out = format!("{name}.der");
            dir.run(&[
                "x509",
                "-in",
                &format!("{name}.pem"),
                "-outform",
                "DER",
                "-out",
                &out,
            ]);
            dir.read(&out)
        };
        let ca_bytes = load("ca");
        let good_bytes = load("good");
        let revoked_bytes = load("revoked");
        let responder_bytes = load("responder");
        let stranger_bytes = load("stranger");
        let ca = Certificate::parse(&ca_bytes).unwrap();
        let good = Certificate::parse(&good_bytes).unwrap();
        let revoked = Certificate::parse(&revoked_bytes).unwrap();
        let responder = Certificate::parse(&responder_bytes).unwrap();
        let stranger = Certificate::parse(&stranger_bytes).unwrap();
        let crl_bytes = dir.read("crl.der");
        let crl = CertificateList::parse(&crl_bytes).unwrap();
        assert_eq!(crl.issuer.raw, ca.subject.raw);
        assert_eq!(crl.revoked.len(), 1);
        let entry = crl.find(revoked.serial).unwrap();
        assert_eq!(entry.reason, Some(1));
        assert!(crl.find(good.serial).is_none());
        let crl_text = dir.capture(&["crl", "-in", "crl.pem", "-noout", "-text"]);
        assert!(crl_text.contains("Key Compromise"));
        verify(
            &dir,
            Signed {
                algorithm: crl.signature_algorithm,
                issuer_spki: ca.spki.raw,
                signature: crl.signature,
                tbs: crl.tbs,
            },
            "crl",
        );
        assert!(responder.is_ocsp_signer());
        assert_eq!(responder.issuer.raw, ca.subject.raw);
        let respond = |subject: &str, out: &str, signer: &str, extra: &[&str]| {
            let key = signer.replace(".pem", ".key");
            let mut args = vec![
                "ocsp",
                "-index",
                "index.txt",
                "-CA",
                "ca.pem",
                "-issuer",
                "ca.pem",
                "-cert",
                subject,
                "-rsigner",
                signer,
                "-rkey",
                &key,
                "-ndays",
                "1",
                "-no_nonce",
                "-respout",
                out,
            ];
            args.extend(extra);
            dir.run(&args);
            dir.read(out)
        };
        let cases = [
            (
                "good.pem",
                "good.der.ocsp",
                "ca.pem",
                CertStatus::Good,
                &good,
            ),
            (
                "revoked.pem",
                "revoked.der.ocsp",
                "ca.pem",
                CertStatus::Revoked {
                    reason: Some(1),
                    time: entry.revocation_date,
                },
                &revoked,
            ),
            (
                "stranger.pem",
                "stranger.der.ocsp",
                "ca.pem",
                CertStatus::Unknown,
                &stranger,
            ),
            (
                "good.pem",
                "delegated.der.ocsp",
                "responder.pem",
                CertStatus::Good,
                &good,
            ),
        ];
        for (subject, out, signer, status, certificate) in cases {
            let bytes = respond(subject, out, signer, &[]);
            let basic = basic_ocsp_evidence(&bytes).unwrap();
            let single = basic.responses.first().unwrap();
            assert_eq!(single.status, status, "{out}");
            assert!(single.cert_id.matches(certificate, &ca));
            let signer_certificate = if signer == "ca.pem" { &ca } else { &responder };
            assert!(matches!(
                &basic.responder_id,
                ResponderId::ByName(name) if name.raw == signer_certificate.subject.raw
            ));
            assert!(basic.responder_matches(signer_certificate));
            assert_eq!(basic.certs.first().copied(), Some(signer_certificate.raw));
            verify(
                &dir,
                Signed {
                    algorithm: basic.signature_algorithm,
                    issuer_spki: signer_certificate.spki.raw,
                    signature: basic.signature,
                    tbs: basic.tbs_response_data,
                },
                out,
            );
        }
        let by_key = respond(
            "good.pem",
            "bykey.der.ocsp",
            "responder.pem",
            &["-resp_key_id"],
        );
        let basic = basic_ocsp_evidence(&by_key).unwrap();
        assert!(matches!(basic.responder_id, ResponderId::ByKey(_)));
        assert!(basic.responder_matches(&responder));
        assert!(!basic.responder_matches(&ca));
    }

    #[test]
    fn pki_manifest_path_verdicts_match_openssl() {
        let manifest = include_str!("fixtures/pki/cases.manifest");
        let rows: Vec<Vec<&str>> = manifest
            .lines()
            .map(|line| line.split(' ').collect())
            .collect();
        let dir = TempDir::new("pki-manifest");
        let at = rows[0][1];
        let mut readable = Vec::new();
        for row in rows.iter().filter(|row| row[0] == "certificate") {
            let bytes: Vec<u8> = row[2]
                .as_bytes()
                .chunks(2)
                .map(|pair| u8::from_str_radix(str::from_utf8(pair).unwrap(), 16).unwrap())
                .collect();
            fs::write(dir.path.join(row[1]), &bytes).unwrap();
            let pem = format!("{}.pem", row[1]);
            if dir.succeeds(&["x509", "-inform", "DER", "-in", row[1], "-out", &pem]) {
                readable.push(row[1]);
            }
        }
        let mut mismatches = Vec::new();
        for row in rows.iter().filter(|row| row[0] == "path") {
            let bundle: Vec<u8> = row[4]
                .split(',')
                .filter(|name| readable.contains(name))
                .flat_map(|name| dir.read(&format!("{name}.pem")))
                .collect();
            dir.write("untrusted.pem", &bundle);
            let purpose = if row[2] == "timestamp" {
                "timestampsign"
            } else {
                "smimesign"
            };
            let status = dir.succeeds(&[
                "verify",
                "-attime",
                at,
                "-purpose",
                purpose,
                "-no-CApath",
                "-no-CAstore",
                "-CAfile",
                &format!("{}.pem", row[5]),
                "-untrusted",
                "untrusted.pem",
                &format!("{}.pem", row[3]),
            ]);
            let found = if status { "ok" } else { "fail" };
            if found != row[7] {
                mismatches.push(format!("{} -> {found}", row[1]));
            }
        }
        assert_eq!(mismatches, Vec::<String>::new());
    }
}
