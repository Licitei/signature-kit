#[cfg(feature = "trace")]
use signature_kit_trace as _;

#[cfg(test)]
mod tests {
    use core::fmt::Write as _;
    use core::iter;
    use core::str;
    use std::env;
    use std::fs;
    use std::path::{Path, PathBuf};
    use std::process::{self, Command};
    use std::time::{SystemTime, UNIX_EPOCH};

    use signature_kit_crypto::aes::{Direction, aes_cbc, aes_cbc_decrypt};
    use signature_kit_crypto::des::{des_ede3_cbc_decrypt, des_ede3_cbc_decrypt_in_place};
    use signature_kit_crypto::hash::Hash;
    use signature_kit_crypto::hmac::hmac;
    use signature_kit_crypto::kdf::{KdfBudget, Pkcs12Purpose, bmp_password, pbkdf2, pkcs12_kdf};
    use signature_kit_crypto::md5::md5;
    use signature_kit_crypto::rc2::{rc2_cbc_decrypt, rc2_cbc_decrypt_in_place};
    use signature_kit_crypto::sha1::sha1;

    const CASES: usize = 6;
    const HASHES: [(Hash, &str); 4] = [
        (Hash::Sha1, "SHA1"),
        (Hash::Sha256, "SHA256"),
        (Hash::Sha384, "SHA384"),
        (Hash::Sha512, "SHA512"),
    ];

    #[derive(Clone, Copy)]
    enum Padding {
        None,
        Pkcs7,
    }

    struct TempDir {
        path: PathBuf,
    }

    impl TempDir {
        fn file(&self, name: &str, contents: &[u8]) -> PathBuf {
            let path = self.path.join(name);
            fs::write(&path, contents).unwrap();
            path
        }

        fn new(label: &str) -> Self {
            let nanos = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos();
            let path = env::temp_dir().join(format!(
                "signature-kit-crypto-{label}-{}-{nanos}",
                process::id()
            ));
            fs::create_dir_all(&path).unwrap();
            Self { path }
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            drop(fs::remove_dir_all(&self.path));
        }
    }

    struct Rng {
        seed: u64,
        state: u64,
    }

    impl Rng {
        fn below(&mut self, bound: usize) -> usize {
            let modulus = u64::try_from(bound).unwrap();
            usize::try_from(self.next().checked_rem(modulus).unwrap()).unwrap()
        }

        fn bytes(&mut self, len: usize) -> Vec<u8> {
            iter::repeat_with(|| self.next().to_le_bytes()[0])
                .take(len)
                .collect()
        }

        fn new() -> Self {
            let nanos = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .subsec_nanos();
            let seed = u64::from(nanos) | 1;
            Self { seed, state: seed }
        }

        fn next(&mut self) -> u64 {
            self.state ^= self.state << 13_u32;
            self.state ^= self.state >> 7_u32;
            self.state ^= self.state << 17_u32;
            self.state
        }
    }

    fn encrypt(
        dir: &TempDir,
        cipher: &str,
        key: &[u8],
        iv: &[u8],
        plaintext: &[u8],
        padding: Padding,
    ) -> Vec<u8> {
        let input = dir.file("plain", plaintext);
        let key_hex = hex(key);
        let iv_hex = hex(iv);
        let mut args = vec![
            "enc",
            cipher,
            "-e",
            "-K",
            &key_hex,
            "-iv",
            &iv_hex,
            "-in",
            path(&input),
        ];
        if matches!(padding, Padding::None) {
            args.push("-nopad");
        }
        if cipher.starts_with("-rc2") {
            args.extend(["-provider", "legacy", "-provider", "default"]);
        }
        openssl(&args)
    }

    fn hex(bytes: &[u8]) -> String {
        bytes.iter().fold(String::new(), |mut output, byte| {
            write!(output, "{byte:02x}").unwrap();
            output
        })
    }

    fn openssl(args: &[&str]) -> Vec<u8> {
        let output = Command::new("openssl")
            .args(args)
            .output()
            .unwrap_or_else(|error| {
                panic!("the host `openssl` binary is required for these tests: {error}")
            });
        assert!(
            output.status.success(),
            "openssl {args:?} failed: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        output.stdout
    }

    fn path(path: &Path) -> &str {
        path.to_str().unwrap()
    }

    fn unhex_openssl(output: &[u8]) -> Vec<u8> {
        let digits: Vec<u8> = output
            .iter()
            .copied()
            .filter(u8::is_ascii_hexdigit)
            .collect();
        digits
            .chunks(2)
            .map(|pair| u8::from_str_radix(str::from_utf8(pair).unwrap(), 16).unwrap())
            .collect()
    }

    #[test]
    fn digests_match_openssl_dgst() {
        let dir = TempDir::new("dgst");
        let mut rng = Rng::new();
        for case in 0..CASES {
            let len = rng.below(600);
            let data = rng.bytes(len);
            let file = dir.file(&format!("input-{case}"), &data);
            let input = path(&file);
            let seed = rng.seed;
            assert_eq!(
                openssl(&["dgst", "-md5", "-binary", input]),
                md5(&data),
                "seed {seed}"
            );
            assert_eq!(
                openssl(&["dgst", "-sha1", "-binary", input]),
                sha1(&data),
                "seed {seed}"
            );
            for (hash, name) in HASHES {
                let flag = format!("-{}", name.to_ascii_lowercase());
                assert_eq!(
                    openssl(&["dgst", &flag, "-binary", input]),
                    hash.digest(&data).as_bytes(),
                    "{name} seed {seed}"
                );
            }
        }
    }

    #[test]
    fn hmac_matches_openssl_mac() {
        let dir = TempDir::new("hmac");
        let mut rng = Rng::new();
        for case in 0..CASES {
            for (hash, name) in HASHES {
                let key_len = 1 + rng.below(200);
                let key = rng.bytes(key_len);
                let data_len = rng.below(400);
                let data = rng.bytes(data_len);
                let input = dir.file(&format!("input-{case}-{name}"), &data);
                let expected = openssl(&[
                    "mac",
                    "-digest",
                    name,
                    "-macopt",
                    &format!("hexkey:{}", hex(&key)),
                    "-in",
                    path(&input),
                    "HMAC",
                ]);
                assert_eq!(
                    unhex_openssl(&expected),
                    hmac(hash, &key, &data).as_bytes(),
                    "{name} seed {}",
                    rng.seed
                );
            }
        }
    }

    #[test]
    fn pbkdf2_matches_openssl_kdf() {
        let mut rng = Rng::new();
        for _ in 0..CASES {
            for (hash, name) in HASHES {
                let password_len = rng.below(80);
                let password = rng.bytes(password_len);
                let salt_len = rng.below(40);
                let salt = rng.bytes(salt_len);
                let iterations = 1 + rng.below(3000);
                let key_len = 1 + rng.below(150);
                let expected = openssl(&[
                    "kdf",
                    "-binary",
                    "-keylen",
                    &key_len.to_string(),
                    "-kdfopt",
                    &format!("digest:{name}"),
                    "-kdfopt",
                    &format!("hexpass:{}", hex(&password)),
                    "-kdfopt",
                    &format!("hexsalt:{}", hex(&salt)),
                    "-kdfopt",
                    &format!("iter:{iterations}"),
                    "PBKDF2",
                ]);
                let mut budget = KdfBudget::default();
                let derived = pbkdf2(
                    hash,
                    &password,
                    &salt,
                    u64::try_from(iterations).unwrap(),
                    key_len,
                    &mut budget,
                )
                .unwrap();
                assert_eq!(derived.expose(), expected, "{name} seed {}", rng.seed);
            }
        }
    }

    #[test]
    fn pkcs12_kdf_matches_openssl_kdf() {
        let mut rng = Rng::new();
        let purposes = [Pkcs12Purpose::Key, Pkcs12Purpose::Iv, Pkcs12Purpose::Mac];
        for _ in 0..CASES {
            for (hash, name) in HASHES {
                let password_len = rng.below(12);
                let password: String = iter::repeat_with(|| {
                    let code = u32::try_from(rng.below(0x3000)).unwrap();
                    char::from_u32(0x20 + code).unwrap_or('x')
                })
                .take(password_len)
                .collect();
                let encoded = bmp_password(&password);
                let salt_len = rng.below(24);
                let salt = rng.bytes(salt_len);
                let iterations = 1 + rng.below(2500);
                let key_len = 1 + rng.below(140);
                let purpose = purposes[rng.below(purposes.len())];
                let expected = openssl(&[
                    "kdf",
                    "-binary",
                    "-keylen",
                    &key_len.to_string(),
                    "-kdfopt",
                    &format!("digest:{name}"),
                    "-kdfopt",
                    &format!("hexpass:{}", hex(encoded.expose())),
                    "-kdfopt",
                    &format!("hexsalt:{}", hex(&salt)),
                    "-kdfopt",
                    &format!("iter:{iterations}"),
                    "-kdfopt",
                    &format!("id:{}", purpose.id()),
                    "PKCS12KDF",
                ]);
                let mut budget = KdfBudget::default();
                let derived = pkcs12_kdf(
                    hash,
                    encoded.expose(),
                    &salt,
                    u64::try_from(iterations).unwrap(),
                    purpose,
                    key_len,
                    &mut budget,
                )
                .unwrap();
                assert_eq!(derived.expose(), expected, "{name} seed {}", rng.seed);
            }
        }
    }

    #[test]
    fn aes_cbc_matches_openssl_enc() {
        let dir = TempDir::new("aes");
        let mut rng = Rng::new();
        for _ in 0..CASES {
            for (cipher, key_len) in [
                ("-aes-128-cbc", 16),
                ("-aes-192-cbc", 24),
                ("-aes-256-cbc", 32),
            ] {
                let key = rng.bytes(key_len);
                let iv = rng.bytes(16);
                let len = rng.below(300);
                let plaintext = rng.bytes(len);
                let ciphertext = encrypt(&dir, cipher, &key, &iv, &plaintext, Padding::Pkcs7);
                let decrypted = aes_cbc_decrypt(&key, &iv, &ciphertext).unwrap();
                assert_eq!(decrypted.expose(), plaintext, "{cipher} seed {}", rng.seed);
                let block_count = rng.below(8);
                let blocks = rng.bytes(16 * block_count);
                let expected = encrypt(&dir, cipher, &key, &iv, &blocks, Padding::None);
                let mut ours = blocks.clone();
                aes_cbc(
                    &mut ours,
                    &key,
                    iv.clone().try_into().unwrap(),
                    Direction::Encrypt,
                )
                .unwrap();
                assert_eq!(ours, expected, "{cipher} seed {}", rng.seed);
            }
        }
    }

    #[test]
    fn des_ede3_cbc_matches_openssl_enc() {
        let dir = TempDir::new("des");
        let mut rng = Rng::new();
        for _ in 0..CASES {
            let key = rng.bytes(24);
            let iv = rng.bytes(8);
            let len = rng.below(300);
            let plaintext = rng.bytes(len);
            let ciphertext = encrypt(&dir, "-des-ede3-cbc", &key, &iv, &plaintext, Padding::Pkcs7);
            let decrypted = des_ede3_cbc_decrypt(&key, &iv, &ciphertext).unwrap();
            assert_eq!(decrypted.expose(), plaintext, "seed {}", rng.seed);
            let block_count = rng.below(10);
            let blocks = rng.bytes(8 * block_count);
            let mut data = encrypt(&dir, "-des-ede3-cbc", &key, &iv, &blocks, Padding::None);
            des_ede3_cbc_decrypt_in_place(&mut data, &key, &iv).unwrap();
            assert_eq!(data, blocks, "seed {}", rng.seed);
        }
    }

    #[test]
    fn rc2_cbc_matches_openssl_enc() {
        let dir = TempDir::new("rc2");
        let mut rng = Rng::new();
        for _ in 0..CASES {
            for (cipher, key_len, bits) in [
                ("-rc2-40-cbc", 5, 40),
                ("-rc2-64-cbc", 8, 64),
                ("-rc2-cbc", 16, 128),
            ] {
                let key = rng.bytes(key_len);
                let iv = rng.bytes(8);
                let len = rng.below(300);
                let plaintext = rng.bytes(len);
                let ciphertext = encrypt(&dir, cipher, &key, &iv, &plaintext, Padding::Pkcs7);
                let decrypted = rc2_cbc_decrypt(&key, bits, &iv, &ciphertext).unwrap();
                assert_eq!(decrypted.expose(), plaintext, "{cipher} seed {}", rng.seed);
                let block_count = rng.below(10);
                let blocks = rng.bytes(8 * block_count);
                let mut data = encrypt(&dir, cipher, &key, &iv, &blocks, Padding::None);
                rc2_cbc_decrypt_in_place(&mut data, &key, bits, &iv).unwrap();
                assert_eq!(data, blocks, "{cipher} seed {}", rng.seed);
            }
        }
    }
}
