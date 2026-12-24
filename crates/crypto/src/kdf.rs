use crate::error::{Error, ErrorCode};
use crate::hash::{Hash, Hasher, MAX_OUTPUT_LEN};
use crate::hmac::Hmac;
use crate::secret::{SecretBytes, wipe};
use crate::sha2::sha256_hmac_iterate;

pub const MAX_DERIVED_KEY_LEN: usize = 1024;
pub const MAX_KDF_ITERATIONS: u64 = 1_000_000;
/// Hash compressions one PKCS#12 file may cost, enough for the MAC, certificate
/// and key derivations of files written with [`MAX_KDF_ITERATIONS`].
pub const MAX_KDF_WORK: u64 = 6_000_000;

const PBKDF2_COMPRESSIONS: u64 = 2;
const PKCS12_COMPRESSIONS: u64 = 1;

#[derive(Debug, PartialEq, Eq)]
#[non_exhaustive]
pub struct KdfBudget {
    remaining: u64,
}

impl KdfBudget {
    fn consume(
        &mut self,
        iterations: u64,
        compressions: u64,
        key_len: usize,
        hash: Hash,
    ) -> Result<(), Error> {
        if iterations == 0 || key_len > MAX_DERIVED_KEY_LEN {
            return Err(Error::new(
                ErrorCode::CorruptedFile,
                "Unreasonable KDF parameters.",
            ));
        }
        let blocks = u64::try_from(key_len.div_ceil(hash.output_len())).unwrap_or(u64::MAX);
        let work = iterations
            .checked_mul(compressions)
            .and_then(|work| work.checked_mul(blocks))
            .filter(|&work| iterations <= MAX_KDF_ITERATIONS && work <= self.remaining)
            .ok_or(Error::new(
                ErrorCode::LimitExceeded,
                "KDF work exceeds the limit.",
            ))?;
        self.remaining = self.remaining.saturating_sub(work);
        Ok(())
    }

    #[inline]
    #[must_use]
    pub const fn new(work: u64) -> Self {
        Self { remaining: work }
    }

    #[inline]
    #[must_use]
    pub const fn remaining(&self) -> u64 {
        self.remaining
    }
}

impl Default for KdfBudget {
    #[inline]
    fn default() -> Self {
        Self::new(MAX_KDF_WORK)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[non_exhaustive]
pub enum Pkcs12Purpose {
    Iv,
    Key,
    Mac,
}

impl Pkcs12Purpose {
    #[inline]
    #[must_use]
    pub const fn id(self) -> u8 {
        match self {
            Self::Key => 1,
            Self::Iv => 2,
            Self::Mac => 3,
        }
    }
}

#[inline]
#[must_use]
pub fn bmp_password(password: &str) -> SecretBytes {
    let mut bytes = Vec::with_capacity(password.len().saturating_add(1).saturating_mul(4));
    for unit in password.encode_utf16() {
        bytes.extend_from_slice(&unit.to_be_bytes());
    }
    bytes.extend_from_slice(&[0, 0]);
    SecretBytes::from_vec(bytes)
}

const fn padded_len(data: &[u8], block: usize) -> usize {
    data.len().div_ceil(block).saturating_mul(block)
}

fn fill_repeated(target: &mut [u8], data: &[u8]) {
    for chunk in target.chunks_mut(data.len().max(1)) {
        for (slot, &byte) in chunk.iter_mut().zip(data) {
            *slot = byte;
        }
    }
}

/// # Errors
///
/// Returns [`ErrorCode::CorruptedFile`] when `iterations` is zero or `key_len` is
/// above [`MAX_DERIVED_KEY_LEN`], and [`ErrorCode::LimitExceeded`] when
/// `iterations` is above [`MAX_KDF_ITERATIONS`] or the work would exceed what
/// remains in `budget`. Both are checked before any hashing.
#[inline]
pub fn pbkdf2(
    hash: Hash,
    password: &[u8],
    salt: &[u8],
    iterations: u64,
    key_len: usize,
    budget: &mut KdfBudget,
) -> Result<SecretBytes, Error> {
    budget.consume(iterations, PBKDF2_COMPRESSIONS, key_len, hash)?;
    let prf = Hmac::new(hash, password);
    let mut states = prf.sha256_states();
    let mut output = SecretBytes::from_vec(vec![0; key_len]);
    let mut block = [0_u8; MAX_OUTPUT_LEN];
    for (index, chunk) in (1_u32..).zip(output.expose_mut().chunks_mut(hash.output_len())) {
        let mut chain = prf.compute(&[salt, &index.to_be_bytes()]);
        for (slot, &byte) in block.iter_mut().zip(chain.as_bytes()) {
            *slot = byte;
        }
        if let Some((inner, outer)) = &states {
            sha256_hmac_iterate(inner, outer, &mut block, iterations.saturating_sub(1));
        } else {
            for _ in 1..iterations {
                chain = prf.compute(&[chain.as_bytes()]);
                for (slot, &byte) in block.iter_mut().zip(chain.as_bytes()) {
                    *slot ^= byte;
                }
            }
        }
        for (slot, &byte) in chunk.iter_mut().zip(&block) {
            *slot = byte;
        }
    }
    if let Some((inner, outer)) = &mut states {
        wipe(inner);
        wipe(outer);
    }
    wipe(&mut block);
    Ok(output)
}

/// # Errors
///
/// Returns [`ErrorCode::CorruptedFile`] when `iterations` is zero or `key_len` is
/// above [`MAX_DERIVED_KEY_LEN`], and [`ErrorCode::LimitExceeded`] when
/// `iterations` is above [`MAX_KDF_ITERATIONS`] or the work would exceed what
/// remains in `budget`. Both are checked before any hashing.
#[inline]
pub fn pkcs12_kdf(
    hash: Hash,
    bmp_password: &[u8],
    salt: &[u8],
    iterations: u64,
    purpose: Pkcs12Purpose,
    key_len: usize,
    budget: &mut KdfBudget,
) -> Result<SecretBytes, Error> {
    budget.consume(iterations, PKCS12_COMPRESSIONS, key_len, hash)?;
    let block_len = hash.block_len();
    let diversifier = vec![purpose.id(); block_len];
    let salt_len = padded_len(salt, block_len);
    let password_len = padded_len(bmp_password, block_len);
    let mut input = vec![0; salt_len.saturating_add(password_len)];
    let (salt_blocks, password_blocks) = input.split_at_mut(salt_len);
    fill_repeated(salt_blocks, salt);
    fill_repeated(password_blocks, bmp_password);
    let mut addend = vec![0; block_len];
    let mut output = SecretBytes::from_vec(vec![0; key_len]);
    let mut hasher = Hasher::new(hash);
    for block in output.expose_mut().chunks_mut(hash.output_len()) {
        hasher.update(&diversifier);
        hasher.update(&input);
        let first = hasher.finish();
        let digest = hash.iterate(&first, iterations.saturating_sub(1));
        for (slot, &byte) in block.iter_mut().zip(digest.as_bytes()) {
            *slot = byte;
        }
        fill_repeated(&mut addend, digest.as_bytes());
        for chunk in input.chunks_exact_mut(block_len) {
            let mut carry = 1_u16;
            for (byte, &add) in chunk.iter_mut().rev().zip(addend.iter().rev()) {
                let sum = u16::from(*byte)
                    .wrapping_add(u16::from(add))
                    .wrapping_add(carry);
                let [high, low] = sum.to_be_bytes();
                *byte = low;
                carry = u16::from(high);
            }
        }
    }
    wipe(&mut addend);
    wipe(&mut input);
    Ok(output)
}

#[cfg(test)]
mod tests {
    use super::{
        KdfBudget, MAX_KDF_ITERATIONS, MAX_KDF_WORK, Pkcs12Purpose, bmp_password, pbkdf2,
        pkcs12_kdf,
    };
    use crate::error::ErrorCode;
    use crate::hash::Hash;
    use crate::hmac::Hmac;
    use crate::test_support::{hex, unhex};

    fn derive(hash: Hash, password: &[u8], salt: &[u8], iterations: u64, len: usize) -> String {
        let mut budget = KdfBudget::default();
        hex(pbkdf2(hash, password, salt, iterations, len, &mut budget)
            .unwrap()
            .expose())
    }

    #[test]
    fn rfc_6070_pbkdf2_sha1_vectors() {
        assert_eq!(
            derive(Hash::Sha1, b"password", b"salt", 1, 20),
            "0c60c80f961f0e71f3a9b524af6012062fe037a6"
        );
        assert_eq!(
            derive(Hash::Sha1, b"password", b"salt", 2, 20),
            "ea6c014dc72d6f8ccd1ed92ace1d41f0d8de8957"
        );
        assert_eq!(
            derive(Hash::Sha1, b"password", b"salt", 4096, 20),
            "4b007901b765489abead49d926f721d065a429c1"
        );
        assert_eq!(
            derive(
                Hash::Sha1,
                b"passwordPASSWORDpassword",
                b"saltSALTsaltSALTsaltSALTsaltSALTsalt",
                4096,
                25
            ),
            "3d2eec4fe41c849b80c8d83662c0e44a8b291a964cf2f07038"
        );
        assert_eq!(
            derive(Hash::Sha1, b"pass\0word", b"sa\0lt", 4096, 16),
            "56fa6aa75548099dcc37d7f03425e0c3"
        );
    }

    #[test]
    fn pbkdf2_sha256_vectors() {
        assert_eq!(
            derive(Hash::Sha256, b"password", b"salt", 1, 32),
            "120fb6cffcf8b32c43e7225256c4f837a86548c92ccc35480805987cb70be17b"
        );
        assert_eq!(
            derive(Hash::Sha256, b"password", b"salt", 4096, 32),
            "c5e478d59288c841aa530db6845c4c8d962893a001ce4e11a4963873aa98134a"
        );
        assert_eq!(
            derive(Hash::Sha256, b"passwd", b"salt", 1, 64),
            "55ac046e56e3089fec1691c22544b605f94185216dde0465e68b9d57c20dacbc49ca9cccf179b645991664b39d77ef317c71b845b1e30bd509112041d3a19783"
        );
    }

    #[test]
    fn pbkdf2_sha256_matches_the_hmac_chain() {
        let password = [0x5a_u8; 80];
        let prf = Hmac::new(Hash::Sha256, &password);
        let mut expected = Vec::new();
        for index in 1_u32..=2 {
            let mut chain = prf.compute(&[b"salt", &index.to_be_bytes()]);
            let mut block = chain.as_bytes().to_vec();
            for _ in 1_u32..3 {
                chain = prf.compute(&[chain.as_bytes()]);
                for (slot, byte) in block.iter_mut().zip(chain.as_bytes()) {
                    *slot ^= byte;
                }
            }
            expected.extend(block);
        }
        let mut budget = KdfBudget::default();
        let derived = pbkdf2(Hash::Sha256, &password, b"salt", 3, 50, &mut budget).unwrap();
        assert_eq!(derived.expose(), &expected[..50]);
    }

    fn pkcs12(
        text: &str,
        salt: &str,
        iterations: u64,
        purpose: Pkcs12Purpose,
        len: usize,
    ) -> String {
        let mut budget = KdfBudget::default();
        let password = bmp_password(text);
        hex(pkcs12_kdf(
            Hash::Sha1,
            password.expose(),
            &unhex(salt),
            iterations,
            purpose,
            len,
            &mut budget,
        )
        .unwrap()
        .expose())
    }

    #[test]
    fn bouncy_castle_pkcs12_sha1_vectors() {
        assert_eq!(
            pkcs12("smeg", "0a58cf64530d823f", 1, Pkcs12Purpose::Key, 24),
            "8aaae6297b6cb04642ab5b077851284eb7128f1a2a7fbca3"
        );
        assert_eq!(
            pkcs12("smeg", "0a58cf64530d823f", 1, Pkcs12Purpose::Iv, 8),
            "79993dfe048d3b76"
        );
        assert_eq!(
            pkcs12("smeg", "3d83c0e4546ac140", 1, Pkcs12Purpose::Mac, 20),
            "8d967d88f6caa9d714800ab3d48051d63f73a312"
        );
        assert_eq!(
            pkcs12("queeg", "1682c0fc5b3f7ec5", 1000, Pkcs12Purpose::Key, 24),
            "483dd6e919d7de2e8e648ba8f862f3fbfbdc2bcb2c02957f"
        );
        assert_eq!(
            pkcs12("queeg", "1682c0fc5b3f7ec5", 1000, Pkcs12Purpose::Iv, 8),
            "9d461d1b00355c50"
        );
        assert_eq!(
            pkcs12("queeg", "263216fcc2fab31c", 1000, Pkcs12Purpose::Mac, 20),
            "5ec4c7a80df652294c3925b6489a7ab857c83476"
        );
    }

    #[test]
    fn bmp_password_encodes_utf16_with_terminator() {
        assert_eq!(bmp_password("").expose(), [0, 0]);
        assert_eq!(bmp_password("a\u{e9}").expose(), [0, 0x61, 0, 0xe9, 0, 0]);
        assert_eq!(
            bmp_password("\u{1f600}").expose(),
            [0xd8, 0x3d, 0xde, 0x00, 0, 0]
        );
    }

    #[test]
    fn budget_is_consumed_and_enforced() {
        let mut budget = KdfBudget::new(3_000);
        let key = pkcs12_kdf(
            Hash::Sha1,
            &[0, 0],
            b"salt",
            1_000,
            Pkcs12Purpose::Key,
            24,
            &mut budget,
        );
        assert_eq!(key.unwrap().len(), 24);
        assert_eq!(budget.remaining(), 1_000);
        let exhausted = pbkdf2(Hash::Sha256, b"pw", b"salt", 501, 16, &mut budget).unwrap_err();
        assert_eq!(exhausted.code(), ErrorCode::LimitExceeded);
        assert_eq!(budget.remaining(), 1_000);
        assert_eq!(
            pbkdf2(Hash::Sha256, b"pw", b"salt", 500, 16, &mut budget)
                .unwrap()
                .len(),
            16
        );
        assert_eq!(budget.remaining(), 0);
        assert_eq!(KdfBudget::default().remaining(), MAX_KDF_WORK);
    }

    #[test]
    fn iteration_bounds_are_enforced() {
        let mut budget = KdfBudget::new(u64::MAX);
        for (iterations, expected) in [
            (0, ErrorCode::CorruptedFile),
            (MAX_KDF_ITERATIONS + 1, ErrorCode::LimitExceeded),
            (u64::MAX, ErrorCode::LimitExceeded),
        ] {
            let first =
                pbkdf2(Hash::Sha1, b"pw", b"salt", iterations, 20, &mut budget).unwrap_err();
            assert_eq!(first.code(), expected);
            let second = pkcs12_kdf(
                Hash::Sha1,
                b"pw",
                b"salt",
                iterations,
                Pkcs12Purpose::Mac,
                20,
                &mut budget,
            )
            .unwrap_err();
            assert_eq!(second.code(), expected);
        }
        let error = pbkdf2(Hash::Sha1, b"pw", b"salt", 1, 4096, &mut budget).unwrap_err();
        assert_eq!(error.code(), ErrorCode::CorruptedFile);
    }

    #[test]
    fn empty_outputs_run_no_iterations() {
        let mut budget = KdfBudget::new(0);
        for purpose in [Pkcs12Purpose::Iv, Pkcs12Purpose::Key, Pkcs12Purpose::Mac] {
            let key = pkcs12_kdf(
                Hash::Sha1,
                &[0, 0],
                b"salt",
                MAX_KDF_ITERATIONS,
                purpose,
                0,
                &mut budget,
            );
            assert!(key.unwrap().is_empty());
        }
    }

    #[test]
    fn empty_outputs_and_inputs_are_total() {
        let mut budget = KdfBudget::default();
        assert!(
            pbkdf2(Hash::Sha512, b"", b"", 1, 0, &mut budget)
                .unwrap()
                .is_empty()
        );
        let key = pkcs12_kdf(
            Hash::Sha512,
            b"",
            b"",
            2,
            Pkcs12Purpose::Key,
            130,
            &mut budget,
        )
        .unwrap();
        assert_eq!(key.len(), 130);
    }
}
