use signature_kit_crypto::hash::{Digest, Hash};
use signature_kit_der::Oid;

use crate::oids::{SHA1, SHA256, SHA384, SHA512};

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
#[non_exhaustive]
pub enum HashAlgorithm {
    Sha1,
    Sha256,
    Sha384,
    Sha512,
}

impl HashAlgorithm {
    #[inline]
    #[must_use]
    pub fn digest(self, data: &[u8]) -> Digest {
        self.engine().digest(data)
    }

    const fn engine(self) -> Hash {
        match self {
            Self::Sha1 => Hash::Sha1,
            Self::Sha256 => Hash::Sha256,
            Self::Sha384 => Hash::Sha384,
            Self::Sha512 => Hash::Sha512,
        }
    }

    #[inline]
    #[must_use]
    pub fn from_oid(oid: Oid<'_>) -> Option<Self> {
        [Self::Sha1, Self::Sha256, Self::Sha384, Self::Sha512]
            .into_iter()
            .find(|candidate| oid == *candidate.oid())
    }

    #[inline]
    #[must_use]
    pub const fn oid(self) -> &'static [u8] {
        match self {
            Self::Sha1 => &SHA1,
            Self::Sha256 => &SHA256,
            Self::Sha384 => &SHA384,
            Self::Sha512 => &SHA512,
        }
    }

    #[inline]
    #[must_use]
    pub const fn output_len(self) -> usize {
        self.engine().output_len()
    }
}

#[cfg(test)]
mod tests {
    use signature_kit_der::Oid;

    use super::HashAlgorithm;

    #[test]
    fn maps_oids_and_lengths() {
        for (algorithm, length) in [
            (HashAlgorithm::Sha1, 20),
            (HashAlgorithm::Sha256, 32),
            (HashAlgorithm::Sha384, 48),
            (HashAlgorithm::Sha512, 64),
        ] {
            assert_eq!(algorithm.output_len(), length);
            assert_eq!(algorithm.digest(b"abc").as_bytes().len(), length);
            let oid = Oid::new(algorithm.oid()).unwrap();
            assert_eq!(HashAlgorithm::from_oid(oid), Some(algorithm));
        }
        let md5 = Oid::new(&[0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x02, 0x05]).unwrap();
        assert_eq!(HashAlgorithm::from_oid(md5), None);
    }
}
