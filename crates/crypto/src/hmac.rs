use crate::hash::{Digest, Hash, Hasher};
use crate::secret::wipe;

const MAX_BLOCK_LEN: usize = 128;

#[derive(Debug)]
#[non_exhaustive]
pub struct Hmac {
    inner: Hasher,
    outer: Hasher,
}

impl Hmac {
    #[inline]
    #[must_use]
    pub fn compute(&self, parts: &[&[u8]]) -> Digest {
        let mut inner = self.inner.clone();
        for part in parts {
            inner.update(part);
        }
        let inner_digest = inner.finish();
        let mut outer = self.outer.clone();
        outer.update(inner_digest.as_bytes());
        outer.finish()
    }

    #[inline]
    #[must_use]
    pub const fn hash(&self) -> Hash {
        self.inner.hash()
    }

    #[inline]
    #[must_use]
    pub fn new(hash: Hash, key: &[u8]) -> Self {
        let block_len = hash.block_len();
        let mut block = [0_u8; MAX_BLOCK_LEN];
        if key.len() > block_len {
            let digest = hash.digest(key);
            for (slot, &byte) in block.iter_mut().zip(digest.as_bytes()) {
                *slot = byte;
            }
        } else {
            for (slot, &byte) in block.iter_mut().zip(key) {
                *slot = byte;
            }
        }
        let key_block = block.get_mut(..block_len).unwrap_or_default();
        let mut inner = Hasher::new(hash);
        let mut outer = Hasher::new(hash);
        for byte in key_block.iter_mut() {
            *byte ^= 0x36;
        }
        inner.update(key_block);
        for byte in key_block.iter_mut() {
            *byte ^= 0x36 ^ 0x5c;
        }
        outer.update(key_block);
        wipe(&mut block);
        Self { inner, outer }
    }

    pub(crate) fn sha256_states(&self) -> Option<([u32; 8], [u32; 8])> {
        self.inner.sha256_state().zip(self.outer.sha256_state())
    }
}

impl Drop for Hmac {
    #[inline]
    fn drop(&mut self) {
        self.inner.wipe();
        self.outer.wipe();
    }
}

#[inline]
#[must_use]
pub fn hmac(hash: Hash, key: &[u8], data: &[u8]) -> Digest {
    Hmac::new(hash, key).compute(&[data])
}

#[cfg(test)]
mod tests {
    use super::{Hmac, hmac};
    use crate::hash::Hash;
    use crate::test_support::hex;

    #[test]
    fn rfc_2202_sha1_vectors() {
        assert_eq!(
            hex(hmac(Hash::Sha1, &[0x0b; 20], b"Hi There").as_bytes()),
            "b617318655057264e28bc0b6fb378c8ef146be00"
        );
        assert_eq!(
            hex(hmac(Hash::Sha1, b"Jefe", b"what do ya want for nothing?").as_bytes()),
            "effcdf6ae5eb2fa2d27416d5f184df9c259a7c79"
        );
        assert_eq!(
            hex(hmac(
                Hash::Sha1,
                &[0xaa; 80],
                b"Test Using Larger Than Block-Size Key - Hash Key First"
            )
            .as_bytes()),
            "aa4ae5e15272d00e95705637ce8a3b55ed402112"
        );
    }

    #[test]
    fn rfc_4231_vectors() {
        let cases: [(Hash, &str, &str, &str); 3] = [
            (
                Hash::Sha256,
                "b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7",
                "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843",
                "60e431591ee0b67f0d8a26aacbf5b77f8e0bc6213728c5140546040f0ee37f54",
            ),
            (
                Hash::Sha384,
                "afd03944d84895626b0825f4ab46907f15f9dadbe4101ec682aa034c7cebc59cfaea9ea9076ede7f4af152e8b2fa9cb6",
                "af45d2e376484031617f78d2b58a6b1b9c7ef464f5a01b47e42ec3736322445e8e2240ca5e69e2c78b3239ecfab21649",
                "4ece084485813e9088d2c63a041bc5b44f9ef1012a2b588f3cd11f05033ac4c60c2ef6ab4030fe8296248df163f44952",
            ),
            (
                Hash::Sha512,
                "87aa7cdea5ef619d4ff0b4241a1d6cb02379f4e2ce4ec2787ad0b30545e17cdedaa833b7d6b8a702038b274eaea3f4e4be9d914eeb61f1702e696c203a126854",
                "164b7a7bfcf819e2e395fbe73b56e0a387bd64222e831fd610270cd7ea2505549758bf75c05a994a6d034f65f8f0e6fdcaeab1a34d4a6b4b636e070a38bce737",
                "80b24263c7c1a3ebb71493c1dd7be8b49b46d1f41b4aeec1121b013783f8f3526b56d037e05f2598bd0fd2215d6a1e5295e64f73f63f0aec8b915a985d786598",
            ),
        ];
        for (hash, first, second, sixth) in cases {
            assert_eq!(hex(hmac(hash, &[0x0b; 20], b"Hi There").as_bytes()), first);
            assert_eq!(
                hex(hmac(hash, b"Jefe", b"what do ya want for nothing?").as_bytes()),
                second
            );
            assert_eq!(
                hex(hmac(
                    hash,
                    &[0xaa; 131],
                    b"Test Using Larger Than Block-Size Key - Hash Key First"
                )
                .as_bytes()),
                sixth
            );
        }
    }

    #[test]
    fn keyed_instance_is_reusable() {
        let mac = Hmac::new(Hash::Sha256, b"key");
        assert_eq!(mac.hash(), Hash::Sha256);
        let first = mac.compute(&[b"one", b"two"]);
        let second = mac.compute(&[b"onetwo"]);
        assert_eq!(first, second);
        assert_eq!(first, hmac(Hash::Sha256, b"key", b"onetwo"));
    }
}
