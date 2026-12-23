use core::fmt;

use crate::secret::wipe;
use crate::sha1::{Sha1, sha1_iterate};
use crate::sha2::{Sha256, Sha512, Sha512Variant, sha256_iterate, sha512_iterate};

pub const MAX_OUTPUT_LEN: usize = 64;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[non_exhaustive]
pub enum Hash {
    Sha1,
    Sha256,
    Sha384,
    Sha512,
}

impl Hash {
    #[inline]
    #[must_use]
    pub const fn block_len(self) -> usize {
        match self {
            Self::Sha1 | Self::Sha256 => 64,
            Self::Sha384 | Self::Sha512 => 128,
        }
    }

    #[inline]
    #[must_use]
    pub fn digest(self, data: &[u8]) -> Digest {
        let mut hasher = Hasher::new(self);
        hasher.update(data);
        hasher.finish()
    }

    #[inline]
    #[must_use]
    pub fn from_oid(encoded: &[u8]) -> Option<Self> {
        [Self::Sha1, Self::Sha256, Self::Sha384, Self::Sha512]
            .into_iter()
            .find(|candidate| candidate.oid() == encoded)
    }

    #[inline]
    #[must_use]
    pub fn iterate(self, digest: &Digest, count: u64) -> Digest {
        let mut next = digest.clone();
        let output = next.bytes.get_mut(..self.output_len()).unwrap_or_default();
        match self {
            Self::Sha1 => {
                if let Some(slot) = output.first_chunk_mut::<20>() {
                    *slot = sha1_iterate(*slot, count);
                }
            }
            Self::Sha256 => sha256_iterate(output, count),
            Self::Sha384 => sha512_iterate(output, Sha512Variant::Sha384, count),
            Self::Sha512 => sha512_iterate(output, Sha512Variant::Sha512, count),
        }
        next.len = self.output_len();
        next
    }

    #[inline]
    #[must_use]
    pub const fn oid(self) -> &'static [u8] {
        match self {
            Self::Sha1 => &[0x2b, 0x0e, 0x03, 0x02, 0x1a],
            Self::Sha256 => &[0x60, 0x86, 0x48, 0x01, 0x65, 0x03, 0x04, 0x02, 0x01],
            Self::Sha384 => &[0x60, 0x86, 0x48, 0x01, 0x65, 0x03, 0x04, 0x02, 0x02],
            Self::Sha512 => &[0x60, 0x86, 0x48, 0x01, 0x65, 0x03, 0x04, 0x02, 0x03],
        }
    }

    #[inline]
    #[must_use]
    pub const fn output_len(self) -> usize {
        match self {
            Self::Sha1 => 20,
            Self::Sha256 => 32,
            Self::Sha384 => 48,
            Self::Sha512 => 64,
        }
    }
}

#[derive(Clone, PartialEq, Eq)]
#[non_exhaustive]
pub struct Digest {
    bytes: [u8; MAX_OUTPUT_LEN],
    len: usize,
}

impl Digest {
    #[inline]
    #[must_use]
    pub fn as_bytes(&self) -> &[u8] {
        self.bytes.get(..self.len).unwrap_or_default()
    }
}

impl fmt::Debug for Digest {
    #[inline]
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Digest")
            .field("len", &self.len)
            .finish_non_exhaustive()
    }
}

impl Drop for Digest {
    #[inline]
    fn drop(&mut self) {
        wipe(&mut self.bytes);
    }
}

#[derive(Clone, Debug)]
#[non_exhaustive]
pub struct Hasher {
    engine: Engine,
    hash: Hash,
}

impl Hasher {
    #[inline]
    #[must_use]
    pub fn finish(&mut self) -> Digest {
        let mut digest = Digest {
            bytes: [0; MAX_OUTPUT_LEN],
            len: self.hash.output_len(),
        };
        let output = digest
            .bytes
            .get_mut(..self.hash.output_len())
            .unwrap_or_default();
        match &mut self.engine {
            Engine::Sha1(engine) => {
                if let Some(slot) = output.first_chunk_mut::<20>() {
                    *slot = engine.finish();
                }
            }
            Engine::Sha256(engine) => engine.finish(output),
            Engine::Sha512(engine) => engine.finish(output),
        }
        *self = Self::new(self.hash);
        digest
    }

    #[inline]
    #[must_use]
    pub const fn hash(&self) -> Hash {
        self.hash
    }

    #[inline]
    #[must_use]
    pub const fn new(hash: Hash) -> Self {
        let engine = match hash {
            Hash::Sha1 => Engine::Sha1(Sha1::new()),
            Hash::Sha256 => Engine::Sha256(Sha256::new()),
            Hash::Sha384 => Engine::Sha512(Sha512::new(Sha512Variant::Sha384)),
            Hash::Sha512 => Engine::Sha512(Sha512::new(Sha512Variant::Sha512)),
        };
        Self { engine, hash }
    }

    pub(crate) const fn sha256_state(&self) -> Option<[u32; 8]> {
        match &self.engine {
            Engine::Sha256(engine) => Some(engine.state()),
            Engine::Sha1(_) | Engine::Sha512(_) => None,
        }
    }

    #[inline]
    pub fn update(&mut self, data: &[u8]) {
        match &mut self.engine {
            Engine::Sha1(engine) => engine.update(data),
            Engine::Sha256(engine) => engine.update(data),
            Engine::Sha512(engine) => engine.update(data),
        }
    }

    pub(crate) fn wipe(&mut self) {
        match &mut self.engine {
            Engine::Sha1(engine) => engine.wipe(),
            Engine::Sha256(engine) => engine.wipe(),
            Engine::Sha512(engine) => engine.wipe(),
        }
    }
}

#[derive(Clone, Debug)]
enum Engine {
    Sha1(Sha1),
    Sha256(Sha256),
    Sha512(Sha512),
}

#[cfg(test)]
mod tests {
    use super::{Hash, Hasher};
    use crate::test_support::hex;

    const ALL: [Hash; 4] = [Hash::Sha1, Hash::Sha256, Hash::Sha384, Hash::Sha512];

    #[test]
    fn lengths_match_the_algorithms() {
        let lengths: Vec<(usize, usize)> = ALL
            .iter()
            .map(|hash| (hash.output_len(), hash.block_len()))
            .collect();
        assert_eq!(lengths, [(20, 64), (32, 64), (48, 128), (64, 128)]);
    }

    #[test]
    fn digests_match_fips_180_abc() {
        let digests = [
            "a9993e364706816aba3e25717850c26c9cd0d89d",
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
            "cb00753f45a35e8bb5a03d699ac65007272c32ab0eded1631a8b605a43ff5bed8086072ba1e7cc2358baeca134c825a7",
            "ddaf35a193617abacc417349ae20413112e6fa4e89a97ea20a9eeee64b55d39a2192992a274fc1a836ba3c23a3feebbd454d4423643ce80e2a9ac94fa54ca49f",
        ];
        for (hash, expected) in ALL.into_iter().zip(digests) {
            assert_eq!(hex(hash.digest(b"abc").as_bytes()), expected);
        }
    }

    #[test]
    fn incremental_matches_one_shot_across_block_boundaries() {
        let data: Vec<u8> = (0..400_u32)
            .map(|value| u8::try_from(value & 0xff).unwrap())
            .collect();
        for hash in ALL {
            for length in [0, 1, 55, 56, 63, 64, 111, 112, 127, 128, 129, 400] {
                let input = &data[..length];
                let expected = hash.digest(input);
                for split in [0, length.min(1), length >> 1_u32, length] {
                    let mut hasher = Hasher::new(hash);
                    hasher.update(&input[..split]);
                    hasher.update(&input[split..]);
                    assert_eq!(hasher.finish(), expected, "{hash:?} {length} {split}");
                }
            }
        }
    }

    #[test]
    fn iterate_matches_repeated_hashing() {
        for hash in ALL {
            let start = hash.digest(b"iterate");
            let mut expected = start.clone();
            for _ in 0_u32..5 {
                expected = hash.digest(expected.as_bytes());
            }
            assert_eq!(hash.iterate(&start, 5), expected, "{hash:?}");
            assert_eq!(hash.iterate(&start, 0), start, "{hash:?}");
        }
    }

    #[test]
    fn hasher_resets_after_finish() {
        let mut hasher = Hasher::new(Hash::Sha256);
        hasher.update(b"first");
        let _first = hasher.finish();
        hasher.update(b"abc");
        assert_eq!(hasher.finish(), Hash::Sha256.digest(b"abc"));
    }
}
