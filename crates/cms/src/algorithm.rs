use crate::oids::{ECDSA_SHA256, ECDSA_SHA384, RSA_ENCRYPTION};

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
#[non_exhaustive]
pub enum SignatureAlgorithm {
    EcdsaSha256,
    EcdsaSha384,
    RsaPkcs1v15,
}

impl SignatureAlgorithm {
    #[inline]
    #[must_use]
    pub const fn oid(self) -> &'static [u8] {
        match self {
            Self::EcdsaSha256 => &ECDSA_SHA256,
            Self::EcdsaSha384 => &ECDSA_SHA384,
            Self::RsaPkcs1v15 => &RSA_ENCRYPTION,
        }
    }
}

#[cfg(test)]
mod tests {
    use signature_kit_der::Oid;

    use super::SignatureAlgorithm;

    #[test]
    fn maps_oids() {
        assert_eq!(
            Oid::new(SignatureAlgorithm::RsaPkcs1v15.oid())
                .unwrap()
                .to_string(),
            "1.2.840.113549.1.1.1"
        );
        assert_eq!(
            Oid::new(SignatureAlgorithm::EcdsaSha256.oid())
                .unwrap()
                .to_string(),
            "1.2.840.10045.4.3.2"
        );
        assert_eq!(
            Oid::new(SignatureAlgorithm::EcdsaSha384.oid())
                .unwrap()
                .to_string(),
            "1.2.840.10045.4.3.3"
        );
    }
}
