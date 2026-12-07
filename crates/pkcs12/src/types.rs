use core::{fmt, mem};

use signature_kit_crypto::hash::Hash;
use signature_kit_crypto::secret::SecretBytes;

use crate::pbe::wipe;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[non_exhaustive]
pub struct MacMetadata {
    pub algorithm: Hash,
    pub iterations: u64,
}

#[derive(Clone, Debug, Default, Eq, PartialEq)]
#[non_exhaustive]
pub struct Metadata {
    pub certificate_count: usize,
    pub mac: Option<MacMetadata>,
    pub pbe_algorithms: Vec<String>,
}

#[derive(Debug)]
#[non_exhaustive]
pub struct Opened {
    pub certificate: Vec<u8>,
    pub chain: Vec<Vec<u8>>,
    pub metadata: Metadata,
    pub private_key: SecretBytes,
}

#[non_exhaustive]
pub struct Password {
    text: String,
}

impl Password {
    #[inline]
    #[must_use]
    pub fn as_str(&self) -> &str {
        &self.text
    }

    #[inline]
    #[must_use]
    pub fn new(text: &str) -> Self {
        Self {
            text: text.to_owned(),
        }
    }
}

impl fmt::Debug for Password {
    #[inline]
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Password").finish_non_exhaustive()
    }
}

impl Drop for Password {
    #[inline]
    fn drop(&mut self) {
        let mut bytes = mem::take(&mut self.text).into_bytes();
        wipe(&mut bytes);
    }
}
