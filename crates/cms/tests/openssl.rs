use signature_kit_crypto as _;

#[cfg(test)]
mod tests {
    use core::str::from_utf8;
    use std::env;
    use std::fs;
    use std::path::PathBuf;
    use std::process::{self, Command};
    use std::time::{SystemTime, UNIX_EPOCH};

    use signature_kit_cms::{
        DetachedRequest, ErrorCode, HashAlgorithm, ICP_BRASIL_AD_RB_V11, Policy,
        SignatureAlgorithm, SignedData, SignerIdentifier, attach_signature_timestamp,
        build_detached, finish, matches_template, parse_signed_data, parse_timestamp_response,
        parse_timestamp_token, parse_tst_info, timestamp_request, unpad,
    };
    use signature_kit_der::{
        ErrorCode as Asn1Code, Form, Mode, Oid, Reader, Tag, boolean, integer, octets, oid, parse,
    };

    const CONFIG: &str = "[req]
distinguished_name = dn
[dn]
[ca]
basicConstraints = critical,CA:TRUE
keyUsage = critical,keyCertSign,cRLSign,digitalSignature
subjectKeyIdentifier = hash
[leaf]
basicConstraints = critical,CA:FALSE
keyUsage = critical,digitalSignature,nonRepudiation
subjectKeyIdentifier = hash
authorityKeyIdentifier = keyid
[tsa]
basicConstraints = critical,CA:FALSE
keyUsage = critical,digitalSignature
extendedKeyUsage = critical,timeStamping
subjectKeyIdentifier = hash
authorityKeyIdentifier = keyid
";
    const CONTENT: &[u8] = b"SignatureKit detached CMS content\n";
    const DATA_OID: &str = "1.2.840.113549.1.7.1";
    const TSA_CONFIG: &str = "[tsa]
default_tsa = tsa_config
[tsa_config]
dir = .
serial = ./tsaserial
signer_cert = ./tsa.pem
certs = ./ca.pem
signer_key = ./tsa.key
signer_digest = sha256
default_policy = 1.3.6.1.4.1.55555.1.1
other_policies = 1.3.6.1.4.1.55555.1.2
digests = sha256, sha384, sha512
accuracy = secs:1, millisecs:500, microsecs:100
ordering = yes
tsa_name = yes
ess_cert_id_chain = no
ess_cert_id_alg = ESS_ALG
";

    struct Scratch {
        path: PathBuf,
    }

    impl Scratch {
        fn file(&self, name: &str) -> PathBuf {
            self.path.join(name)
        }

        fn new(name: &str) -> Self {
            let path = env::temp_dir().join(format!("signature-kit-cms-{name}-{}", process::id()));
            if path.exists() {
                fs::remove_dir_all(&path).unwrap();
            }
            fs::create_dir_all(&path).unwrap();
            Self { path }
        }

        fn output(&self, command: &str) -> String {
            let args: Vec<&str> = command.split_whitespace().collect();
            let output = Command::new("openssl")
                .args(&args)
                .current_dir(&self.path)
                .output()
                .unwrap_or_else(|error| panic!("the host openssl binary is required: {error}"));
            assert!(
                output.status.success(),
                "openssl {command} failed: {}",
                String::from_utf8_lossy(&output.stderr)
            );
            String::from_utf8_lossy(&output.stdout).into_owned()
        }

        fn read(&self, name: &str) -> Vec<u8> {
            fs::read(self.file(name)).unwrap()
        }

        fn run(&self, command: &str) {
            let _stdout = self.output(command);
        }

        fn succeeds(&self, command: &str) -> bool {
            Command::new("openssl")
                .args(command.split_whitespace())
                .current_dir(&self.path)
                .output()
                .unwrap()
                .status
                .success()
        }

        fn write(&self, name: &str, bytes: &[u8]) {
            fs::write(self.file(name), bytes).unwrap();
        }
    }

    impl Drop for Scratch {
        fn drop(&mut self) {
            fs::remove_dir_all(&self.path).unwrap_or_default();
        }
    }

    fn digest_name(hash: HashAlgorithm) -> &'static str {
        match hash.output_len() {
            20 => "sha1",
            48 => "sha384",
            64 => "sha512",
            _ => "sha256",
        }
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
        let _algorithm = tbs.expect(Tag::SEQUENCE).unwrap();
        (tbs.expect(Tag::SEQUENCE).unwrap().raw(), serial)
    }

    fn issued(scratch: &Scratch, name: &str, section: &str) {
        scratch.run(&format!(
            "req -new -newkey rsa:2048 -nodes -keyout {name}.key -out {name}.csr -subj /CN=SignatureKit-CMS-{name}/O=Licitei -config ext.cnf"
        ));
        scratch.run(&format!(
            "x509 -req -in {name}.csr -CA ca.pem -CAkey ca.key -set_serial 0x00c0ffee -days 30 -extfile ext.cnf -extensions {section} -out {name}.pem"
        ));
        scratch.run(&format!("x509 -in {name}.pem -outform DER -out {name}.der"));
    }

    fn pki(name: &str) -> Scratch {
        let scratch = Scratch::new(name);
        scratch.write("ext.cnf", CONFIG.as_bytes());
        scratch.write("data", CONTENT);
        scratch.run(
            "req -x509 -newkey rsa:2048 -nodes -keyout ca.key -out ca.pem -subj /CN=SignatureKit-CMS-CA/O=Licitei -days 30 -config ext.cnf -extensions ca",
        );
        scratch.run("x509 -in ca.pem -outform DER -out ca.der");
        issued(&scratch, "signer", "leaf");
        issued(&scratch, "tsa", "tsa");
        scratch
    }

    fn reply_text(scratch: &Scratch, field: &str) -> String {
        let text = scratch.output("ts -reply -in reply.tsr -text");
        text.lines()
            .find_map(|line| line.strip_prefix(field))
            .map_or_else(
                || panic!("{field} missing from\n{text}"),
                |value| value.trim().to_owned(),
            )
    }

    fn sign_template(
        scratch: &Scratch,
        hash: HashAlgorithm,
        policy: Option<Policy<'_>>,
    ) -> Vec<u8> {
        let signer = scratch.read("signer.der");
        let ca = scratch.read("ca.der");
        let (issuer, serial) = identity(&signer);
        let digest = hash.digest(CONTENT);
        let chain = [ca.as_slice()];
        let mut request =
            DetachedRequest::new(&signer, issuer, serial, hash, digest.as_bytes(), 256)
                .with_chain(&chain)
                .with_signing_time(1_796_646_896_789);
        if let Some(value) = policy {
            request = request.with_policy(value);
        }
        let built = build_detached(&request).unwrap();
        scratch.write("attrs.der", &built.signed_attributes);
        scratch.run(&format!(
            "dgst -{} -sign signer.key -out sig.bin attrs.der",
            digest_name(hash)
        ));
        let cms = finish(&built.template, &scratch.read("sig.bin")).unwrap();
        assert!(matches_template(&built.template, &cms).unwrap());
        cms
    }

    #[test]
    fn openssl_verifies_our_detached_signatures() {
        let scratch = pki("detached");
        let verify = "cms -verify -binary -inform DER -in cms.der -content data -out verified";
        for (hash, policy) in [
            (HashAlgorithm::Sha256, Some(ICP_BRASIL_AD_RB_V11)),
            (HashAlgorithm::Sha384, None),
            (HashAlgorithm::Sha512, Some(ICP_BRASIL_AD_RB_V11)),
        ] {
            let cms = sign_template(&scratch, hash, policy);
            scratch.write("cms.der", &cms);
            scratch.run(&format!("{verify} -CAfile ca.pem -purpose any"));
            assert_eq!(scratch.read("verified"), CONTENT);
            scratch.run(&format!("{verify} -noverify"));
            let printed = scratch.output("cms -cmsout -print -inform DER -in cms.der");
            for name in [
                "contentType",
                "messageDigest",
                "signingTime",
                "id-smime-aa-signingCertificateV2",
                "UTCTIME:Dec  7 12:34:56 2026 GMT",
            ] {
                assert!(printed.contains(name), "{name} missing from\n{printed}");
            }
            assert_eq!(
                printed.contains("id-smime-aa-ets-sigPolicyId"),
                policy.is_some()
            );
            assert_eq!(printed.contains("2.16.76.1.7.1.11.1.1"), policy.is_some());
            let mut tampered = cms;
            let last = tampered.len().saturating_sub(1);
            tampered[last] ^= 1;
            scratch.write("cms.der", &tampered);
            assert!(!scratch.succeeds(&format!("{verify} -noverify")));
        }
    }

    fn issued_ec(scratch: &Scratch, name: &str, curve: &str, section: &str) {
        scratch.run(&format!(
            "ecparam -name {curve} -genkey -noout -out {name}.key"
        ));
        scratch.run(&format!(
            "req -new -key {name}.key -out {name}.csr -subj /CN=SignatureKit-CMS-{name}/O=Licitei -config ext.cnf"
        ));
        scratch.run(&format!(
            "x509 -req -in {name}.csr -CA ca.pem -CAkey ca.key -set_serial 0x00ec0001 -days 30 -extfile ext.cnf -extensions {section} -out {name}.pem"
        ));
        scratch.run(&format!("x509 -in {name}.pem -outform DER -out {name}.der"));
    }

    #[test]
    fn openssl_verifies_our_ecdsa_detached_signatures() {
        let scratch = pki("ecdsa");
        let ca = scratch.read("ca.der");
        let verify = "cms -verify -binary -inform DER -in cms.der -content data -out verified";
        for (name, curve, hash, sig_alg, max_len, expected_oid_name) in [
            (
                "ec256",
                "prime256v1",
                HashAlgorithm::Sha256,
                SignatureAlgorithm::EcdsaSha256,
                72_usize,
                "ecdsa-with-SHA256",
            ),
            (
                "ec384",
                "secp384r1",
                HashAlgorithm::Sha384,
                SignatureAlgorithm::EcdsaSha384,
                104_usize,
                "ecdsa-with-SHA384",
            ),
        ] {
            issued_ec(&scratch, name, curve, "leaf");
            let signer = scratch.read(&format!("{name}.der"));
            let (issuer, serial) = identity(&signer);
            let digest = hash.digest(CONTENT);
            let chain = [ca.as_slice()];
            let request =
                DetachedRequest::new(&signer, issuer, serial, hash, digest.as_bytes(), max_len)
                    .with_signature_algorithm(sig_alg)
                    .with_chain(&chain)
                    .with_policy(ICP_BRASIL_AD_RB_V11)
                    .with_signing_time(1_796_646_896_789);
            let built = build_detached(&request).unwrap();
            scratch.write("attrs.der", &built.signed_attributes);
            scratch.run(&format!(
                "dgst -{} -sign {name}.key -out sig.bin attrs.der",
                digest_name(hash)
            ));
            let sig = scratch.read("sig.bin");
            let cms = finish(&built.template, &sig).unwrap();
            assert!(matches_template(&built.template, &cms).unwrap());
            let mut padded = cms.clone();
            padded.extend_from_slice(&[0; 32]);
            assert!(matches_template(&built.template, &padded).unwrap());
            scratch.write("cms.der", &cms);
            scratch.run(&format!("{verify} -CAfile ca.pem -purpose any"));
            assert_eq!(scratch.read("verified"), CONTENT);
            let printed = scratch.output("cms -cmsout -print -inform DER -in cms.der");
            assert!(
                printed.contains(expected_oid_name),
                "{expected_oid_name} missing from\n{printed}"
            );
            let mut tampered = cms;
            let last = tampered.len().saturating_sub(1);
            tampered[last] ^= 1;
            scratch.write("cms.der", &tampered);
            assert!(!scratch.succeeds(&format!("{verify} -noverify")));
        }
    }

    #[test]
    fn openssl_verifies_our_cades_bt_signature_timestamp() {
        let scratch = pki("cades-bt");
        scratch.write("tsaserial", b"01\n");
        scratch.write(
            "tsa.cnf",
            TSA_CONFIG.replace("ESS_ALG", "sha256").as_bytes(),
        );
        let rsa_cms = sign_template(&scratch, HashAlgorithm::Sha256, Some(ICP_BRASIL_AD_RB_V11));
        issued_ec(&scratch, "ec256", "prime256v1", "leaf");
        let ec_signer = scratch.read("ec256.der");
        let ca = scratch.read("ca.der");
        let (issuer, serial) = identity(&ec_signer);
        let digest = HashAlgorithm::Sha256.digest(CONTENT);
        let chain = [ca.as_slice()];
        let ec_built = build_detached(
            &DetachedRequest::new(
                &ec_signer,
                issuer,
                serial,
                HashAlgorithm::Sha256,
                digest.as_bytes(),
                72,
            )
            .with_signature_algorithm(SignatureAlgorithm::EcdsaSha256)
            .with_chain(&chain),
        )
        .unwrap();
        scratch.write("ec-attrs.der", &ec_built.signed_attributes);
        scratch.run("dgst -sha256 -sign ec256.key -out ec-sig.bin ec-attrs.der");
        let ec_cms = finish(&ec_built.template, &scratch.read("ec-sig.bin")).unwrap();

        for (label, cms) in [("rsa", rsa_cms), ("ec256", ec_cms)] {
            let parsed = parse_signed_data(&cms).unwrap();
            let sig_bytes = parsed.single_signer().unwrap().signature.to_vec();
            let sig_digest = HashAlgorithm::Sha256.digest(&sig_bytes);
            let tsq = timestamp_request(HashAlgorithm::Sha256, sig_digest.as_bytes(), [0x42; 16])
                .unwrap();
            scratch.write("sig.tsq", &tsq.der);
            scratch.run("ts -reply -config tsa.cnf -queryfile sig.tsq -out sig.tsr");
            let tsr_bytes = scratch.read("sig.tsr");
            let tsr = parse_timestamp_response(&tsr_bytes).unwrap();
            let token = tsr.granted_token().unwrap().to_vec();

            let bt_cms = attach_signature_timestamp(&cms, &token).unwrap();
            scratch.write("bt.der", &bt_cms);
            scratch.run(
                "cms -verify -binary -inform DER -in bt.der -content data -CAfile ca.pem -purpose any -out verified",
            );
            assert_eq!(scratch.read("verified"), CONTENT, "{label}");
            let printed = scratch.output("cms -cmsout -print -inform DER -in bt.der");
            assert!(
                printed.contains("id-smime-aa-timeStampToken")
                    || printed.contains("1.2.840.113549.1.9.16.2.14"),
                "{label}: timestamp attr missing from\n{printed}"
            );
            let parsed_bt = parse_signed_data(&bt_cms).unwrap();
            let tokens = parsed_bt.single_signer().unwrap().timestamp_tokens();
            assert_eq!(tokens, vec![token.as_slice()], "{label}");
            scratch.write("token.der", &token);
            scratch.write("sigval.bin", &sig_bytes);
            let ts_verify = scratch
                .output("ts -verify -token_in -in token.der -data sigval.bin -CAfile ca.pem");
            assert!(
                ts_verify.contains("Verification: OK"),
                "{label}: {ts_verify}"
            );
        }
    }

    fn check_openssl_signer(
        scratch: &Scratch,
        name: &str,
        signed: &SignedData<'_>,
        hash: HashAlgorithm,
    ) {
        let certificate = scratch.read("signer.der");
        let (issuer, serial) = identity(&certificate);
        let info = signed.single_signer().unwrap();
        assert_eq!(info.digest_algorithm, *hash.oid());
        match &info.sid {
            SignerIdentifier::IssuerAndSerial {
                issuer: found,
                serial: number,
            } => {
                assert_ne!(name, "keyid");
                assert_eq!(*found, issuer);
                assert_eq!(number.bytes(), &serial[2..]);
            }
            SignerIdentifier::SubjectKeyIdentifier(found) => {
                assert_eq!(name, "keyid");
                let text = scratch.output("x509 -in signer.pem -noout -ext subjectKeyIdentifier");
                let line = text.lines().nth(1).unwrap().trim().replace(':', "");
                assert_eq!(found.as_ref(), hex(&line).as_slice());
            }
            _ => panic!("unknown signer identifier"),
        }
        let Some(attributes) = info.signed_attributes.as_ref() else {
            assert_eq!(name, "plain");
            assert_eq!(info.message_digest(), None);
            return;
        };
        assert_eq!(attributes.der.first(), Some(&0x31));
        assert_eq!(
            info.message_digest().unwrap().as_ref(),
            hash.digest(CONTENT).as_bytes()
        );
        assert_eq!(info.content_type().unwrap().to_string(), DATA_OID);
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_secs();
        let signed_at = u64::try_from(info.signing_time().unwrap().div_euclid(1_000)).unwrap();
        assert!(signed_at.abs_diff(now) < 600);
        scratch.write("sig.bin", &info.signature);
        scratch.write("attrs.der", &attributes.der);
        scratch.run("x509 -in signer.pem -pubkey -noout -out pub.pem");
        scratch.run(&format!(
            "dgst -{} -verify pub.pem -signature sig.bin attrs.der",
            digest_name(hash)
        ));
        let printed = scratch.output(&format!("cms -cmsout -print -inform DER -in {name}.der"));
        for attribute in &attributes.attributes {
            let label = match attribute.oid.to_string().as_str() {
                "1.2.840.113549.1.9.3" => "contentType",
                "1.2.840.113549.1.9.4" => "messageDigest",
                "1.2.840.113549.1.9.5" => "signingTime",
                "1.2.840.113549.1.9.15" => "S/MIME Capabilities",
                "1.2.840.113549.1.9.16.2.47" => "id-smime-aa-signingCertificateV2",
                other => panic!("unexpected attribute {other}"),
            };
            assert!(printed.contains(label), "{label}");
        }
    }

    #[test]
    fn parses_openssl_signed_data_variants() {
        let scratch = pki("parse");
        let signer = scratch.read("signer.der");
        let ca = scratch.read("ca.der");
        let variants = [
            ("detached", "", HashAlgorithm::Sha256),
            ("attached", "-nodetach", HashAlgorithm::Sha256),
            ("plain", "-noattr", HashAlgorithm::Sha256),
            ("keyid", "-keyid", HashAlgorithm::Sha384),
            ("sha512", "", HashAlgorithm::Sha512),
            ("chain", "-certfile ca.pem", HashAlgorithm::Sha384),
        ];
        for (name, extra, hash) in variants {
            scratch.run(&format!(
                "cms -sign -binary -outform DER -in data -signer signer.pem -inkey signer.key -md {} -out {name}.der {extra}",
                digest_name(hash)
            ));
            let bytes = scratch.read(&format!("{name}.der"));
            let parsed = parse_signed_data(&bytes).unwrap();
            assert_eq!(parsed.content_type.to_string(), DATA_OID, "{name}");
            assert_eq!(
                parsed.content.as_deref(),
                (name == "attached").then_some(CONTENT)
            );
            assert!(parsed.certificates.contains(&signer.as_slice()), "{name}");
            assert_eq!(
                parsed.certificates.contains(&ca.as_slice()),
                name == "chain"
            );
            assert_eq!(
                parsed.digest_algorithms,
                vec![Oid::new(hash.oid()).unwrap()]
            );
            check_openssl_signer(&scratch, name, &parsed, hash);
        }
        scratch.run(
            "smime -sign -binary -outform DER -in data -signer signer.pem -inkey signer.key -certfile ca.pem -out smime.der",
        );
        let bytes = scratch.read("smime.der");
        let smime = parse_signed_data(&bytes).unwrap();
        assert_eq!(smime.version, 1);
        assert_eq!(smime.certificates.len(), 2);
        assert!(smime.certificates.contains(&ca.as_slice()));
        assert_eq!(smime.content, None);
        check_openssl_signer(&scratch, "smime", &smime, HashAlgorithm::Sha256);
    }

    #[test]
    fn handles_ber_and_malformed_openssl_outputs() {
        let scratch = pki("malformed");
        scratch.run(
            "cms -sign -binary -stream -nodetach -outform DER -in data -signer signer.pem -inkey signer.key -out stream.der",
        );
        let stream = scratch.read("stream.der");
        assert_eq!(stream.get(1), Some(&0x80));
        assert_eq!(
            parse(&stream, Mode::Der).unwrap_err().code,
            Asn1Code::Decode
        );
        let streamed = parse_signed_data(&stream).unwrap();
        assert_eq!(streamed.content.as_deref(), Some(CONTENT));
        assert_eq!(
            streamed
                .single_signer()
                .unwrap()
                .message_digest()
                .unwrap()
                .as_ref(),
            HashAlgorithm::Sha256.digest(CONTENT).as_bytes()
        );
        let error = finish(&stream, &[0; 256]).unwrap_err();
        assert_eq!(
            (error.code, error.asn1),
            (ErrorCode::Decode, Some(Asn1Code::Decode))
        );
        let mut padded = stream.clone();
        padded.extend_from_slice(&[0; 100]);
        assert_eq!(unpad(&padded).unwrap(), stream.as_slice());
        padded.push(7);
        assert_eq!(
            unpad(&padded).unwrap_err().reason,
            "The CMS contents or zero padding are malformed."
        );
        let mut trailing = stream.clone();
        trailing.push(0);
        assert_eq!(
            parse_signed_data(&trailing).unwrap_err().reason,
            "CMS ContentInfo contains trailing bytes."
        );
        for end in (0..stream.len()).step_by(7) {
            assert_eq!(
                parse_signed_data(&stream[..end]).unwrap_err().code,
                ErrorCode::Decode
            );
        }
        scratch.run("cms -data_create -binary -in data -outform DER -out data.der");
        assert_eq!(
            parse_signed_data(&scratch.read("data.der"))
                .unwrap_err()
                .reason,
            "CMS ContentInfo is not signedData."
        );
        scratch.run(
            "cms -sign -binary -outform DER -in data -signer signer.pem -inkey signer.key -signer tsa.pem -inkey tsa.key -out two.der",
        );
        let two = scratch.read("two.der");
        let signed_twice = parse_signed_data(&two).unwrap();
        assert_eq!(signed_twice.signer_infos.len(), 2);
        assert_eq!(
            signed_twice.single_signer().unwrap_err().reason,
            "CMS SignedData must contain exactly one SignerInfo."
        );
    }

    #[test]
    fn our_timestamp_request_matches_the_openssl_query_structure() {
        let scratch = pki("query");
        scratch.run("ts -query -data data -sha256 -cert -out openssl.tsq");
        let reference = scratch.read("openssl.tsq");
        let imprint = HashAlgorithm::Sha256.digest(CONTENT);
        let ours =
            timestamp_request(HashAlgorithm::Sha256, imprint.as_bytes(), [0x5a; 16]).unwrap();
        for request in [&reference, &ours.der] {
            let mut fields = Reader::children(parse(request, Mode::Der).unwrap()).unwrap();
            let version = integer(fields.expect(Tag::INTEGER).unwrap()).unwrap();
            assert_eq!(version.to_u64().unwrap(), 1);
            let mut message = Reader::children(fields.expect(Tag::SEQUENCE).unwrap()).unwrap();
            let mut algorithm = Reader::children(message.expect(Tag::SEQUENCE).unwrap()).unwrap();
            assert_eq!(
                oid(algorithm.expect(Tag::OID).unwrap()).unwrap(),
                *HashAlgorithm::Sha256.oid()
            );
            let hashed = octets(message.expect(Tag::OCTET_STRING).unwrap()).unwrap();
            assert_eq!(hashed.as_ref(), imprint.as_bytes());
            let _nonce = fields.expect(Tag::INTEGER).unwrap();
            assert!(boolean(fields.expect(Tag::BOOLEAN).unwrap()).unwrap());
            fields.finish().unwrap();
        }
        let printed = scratch.output("ts -query -in openssl.tsq -text");
        assert!(printed.contains("Certificate required: yes"), "{printed}");
        scratch.write("ours.tsq", &ours.der);
        let ours_printed = scratch.output("ts -query -in ours.tsq -text");
        assert!(
            ours_printed.contains("Certificate required: yes"),
            "{ours_printed}"
        );
        assert!(
            ours_printed.contains("Hash Algorithm: sha256"),
            "{ours_printed}"
        );
    }

    fn check_reply(scratch: &Scratch, token: &[u8], essential: HashAlgorithm, nonce: &[u8]) {
        let signed = parse_timestamp_token(token).unwrap();
        let hash = signed
            .single_signer()
            .unwrap()
            .timestamp_signing_certificate()
            .unwrap()
            .unwrap();
        assert_eq!(hash.algorithm, essential);
        assert!(hash.matches(&scratch.read("tsa.der")));
        assert!(!hash.matches(&scratch.read("ca.der")));
        let info = parse_tst_info(signed.content.as_deref().unwrap()).unwrap();
        assert_eq!(info.version, 1);
        assert_eq!(info.policy.to_string(), reply_text(scratch, "Policy OID:"));
        assert_eq!(info.hash_algorithm, *HashAlgorithm::Sha256.oid());
        assert_eq!(
            info.hashed_message.as_ref(),
            HashAlgorithm::Sha256.digest(CONTENT).as_bytes()
        );
        assert_eq!(info.nonce.unwrap().bytes(), nonce);
        let printed = reply_text(scratch, "Nonce:")
            .trim_start_matches("0x")
            .to_lowercase();
        assert_eq!(hex(&format!("{printed:0>32}")), nonce);
        let serial = reply_text(scratch, "Serial number:");
        assert_eq!(
            info.serial.to_u64().unwrap(),
            u64::from_str_radix(serial.trim_start_matches("0x"), 16).unwrap()
        );
        let accuracy = info.accuracy.unwrap();
        assert_eq!(
            (accuracy.seconds, accuracy.millis, accuracy.micros),
            (Some(1), Some(500), Some(100))
        );
        assert_eq!(
            reply_text(scratch, "Accuracy:"),
            "0x01 seconds, 0x01F4 millis, 0x64 micros"
        );
        assert!(info.ordering);
        assert_eq!(reply_text(scratch, "Ordering:"), "yes");
        assert_ne!(info.tsa, None);
        assert_eq!(info.extensions, Vec::new());
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_secs();
        let generated = u64::try_from(info.gen_time.div_euclid(1_000)).unwrap();
        assert!(generated.abs_diff(now) < 600);
    }

    #[test]
    fn parses_openssl_timestamp_replies() {
        let scratch = pki("timestamp");
        let imprint = HashAlgorithm::Sha256.digest(CONTENT);
        let ours =
            timestamp_request(HashAlgorithm::Sha256, imprint.as_bytes(), [0x5a; 16]).unwrap();
        scratch.write("ours.tsq", &ours.der);
        scratch.write("tsaserial", b"01\n");
        for (algorithm, essential) in [
            ("sha256", HashAlgorithm::Sha256),
            ("sha1", HashAlgorithm::Sha1),
        ] {
            scratch.write(
                "tsa.cnf",
                TSA_CONFIG.replace("ESS_ALG", algorithm).as_bytes(),
            );
            scratch.run("ts -reply -config tsa.cnf -queryfile ours.tsq -out reply.tsr");
            let bytes = scratch.read("reply.tsr");
            let response = parse_timestamp_response(&bytes).unwrap();
            assert_eq!(response.status, 0);
            assert_eq!(reply_text(&scratch, "Status:"), "Granted.");
            check_reply(
                &scratch,
                response.granted_token().unwrap(),
                essential,
                &ours.nonce,
            );
        }
        let rejected = timestamp_request(
            HashAlgorithm::Sha1,
            HashAlgorithm::Sha1.digest(CONTENT).as_bytes(),
            [1; 16],
        )
        .unwrap();
        scratch.write("sha1.tsq", &rejected.der);
        scratch.run("ts -reply -config tsa.cnf -queryfile sha1.tsq -out reply.tsr");
        let bytes = scratch.read("reply.tsr");
        let response = parse_timestamp_response(&bytes).unwrap();
        assert_eq!(response.status, 2);
        assert_eq!(response.token, None);
        assert_ne!(response.fail_info, None);
        assert_ne!(response.status_strings, Vec::<String>::new());
        assert_eq!(
            response.granted_token().unwrap_err().reason,
            "TSA did not grant a timestamp token."
        );
    }
}
