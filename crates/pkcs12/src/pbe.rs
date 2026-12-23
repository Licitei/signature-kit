use signature_kit_crypto::aes::aes_cbc_decrypt;
use signature_kit_crypto::des::des_ede3_cbc_decrypt;
use signature_kit_crypto::hash::Hash;
use signature_kit_crypto::kdf::{KdfBudget, Pkcs12Purpose, pbkdf2, pkcs12_kdf};
use signature_kit_crypto::rc2::rc2_cbc_decrypt;
use signature_kit_crypto::secret::{SecretBytes, wipe};
use signature_kit_der::{Oid, Tag, Tlv, integer, oid};

use crate::error::Error;
use crate::node::{digest_parameters, element, iterations, octet_string, sequence, sequence_of};
use crate::oid::{
    AES_128_CBC, AES_192_CBC, AES_256_CBC, DES_EDE3_CBC, PBE_SHA_2DES, PBE_SHA_3DES,
    PBE_SHA_RC2_40, PBE_SHA_RC2_128, PBES2, PBKDF2, hmac_hash, lookup,
};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Cipher {
    Aes128,
    Aes192,
    Aes256,
    DesEde3,
}

#[derive(Debug)]
pub(crate) struct Credentials<'password> {
    pub(crate) bmp: SecretBytes,
    pub(crate) budget: KdfBudget,
    pub(crate) utf8: &'password [u8],
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Legacy {
    Rc2Bits128,
    Rc2Bits40,
    TripleDesKeys2,
    TripleDesKeys3,
}

impl Cipher {
    const fn block_len(self) -> usize {
        match self {
            Self::Aes128 | Self::Aes192 | Self::Aes256 => 16,
            Self::DesEde3 => 8,
        }
    }

    fn decrypt(self, key: &[u8], iv: &[u8], ciphertext: &[u8]) -> Result<SecretBytes, Error> {
        match self {
            Self::Aes128 | Self::Aes192 | Self::Aes256 => aes_cbc_decrypt(key, iv, ciphertext),
            Self::DesEde3 => des_ede3_cbc_decrypt(key, iv, ciphertext),
        }
        .map_err(Error::from_crypto)
    }

    const fn invalid_ciphertext(self) -> &'static str {
        match self {
            Self::Aes128 | Self::Aes192 | Self::Aes256 => "Invalid AES-CBC ciphertext length.",
            Self::DesEde3 => "Invalid 3DES-CBC ciphertext length.",
        }
    }

    const fn invalid_iv(self) -> &'static str {
        match self {
            Self::Aes128 | Self::Aes192 | Self::Aes256 => "Invalid AES-CBC IV length.",
            Self::DesEde3 => "Invalid 3DES-CBC IV length.",
        }
    }

    const fn key_len(self) -> usize {
        match self {
            Self::Aes128 => 16,
            Self::Aes192 | Self::DesEde3 => 24,
            Self::Aes256 => 32,
        }
    }
}

impl Legacy {
    fn decrypt(
        self,
        credentials: &mut Credentials<'_>,
        salt: &[u8],
        iterations: u64,
        ciphertext: &[u8],
    ) -> Result<SecretBytes, Error> {
        let key = derive(
            credentials,
            salt,
            iterations,
            Pkcs12Purpose::Key,
            self.key_len(),
        )?;
        let iv = derive(credentials, salt, iterations, Pkcs12Purpose::Iv, 8)?;
        let key_bytes = key.expose();
        match self {
            Self::Rc2Bits128 => rc2_cbc_decrypt(key_bytes, 128, iv.expose(), ciphertext),
            Self::Rc2Bits40 => rc2_cbc_decrypt(key_bytes, 40, iv.expose(), ciphertext),
            Self::TripleDesKeys2 => {
                let mut expanded = [0_u8; 24];
                for (slot, byte) in expanded
                    .iter_mut()
                    .zip(key_bytes.iter().chain(key_bytes.iter().take(8)))
                {
                    *slot = *byte;
                }
                let plaintext = des_ede3_cbc_decrypt(&expanded, iv.expose(), ciphertext);
                wipe(&mut expanded);
                plaintext
            }
            Self::TripleDesKeys3 => des_ede3_cbc_decrypt(key_bytes, iv.expose(), ciphertext),
        }
        .map_err(Error::from_crypto)
    }

    const fn invalid_ciphertext(self) -> &'static str {
        match self {
            Self::Rc2Bits128 | Self::Rc2Bits40 => "Invalid RC2-CBC ciphertext length.",
            Self::TripleDesKeys2 | Self::TripleDesKeys3 => "Invalid 3DES-CBC ciphertext length.",
        }
    }

    const fn key_len(self) -> usize {
        match self {
            Self::Rc2Bits128 | Self::TripleDesKeys2 => 16,
            Self::Rc2Bits40 => 5,
            Self::TripleDesKeys3 => 24,
        }
    }
}

const fn check_ciphertext(
    ciphertext: &[u8],
    block_len: usize,
    invalid: &'static str,
) -> Result<(), Error> {
    if ciphertext.is_empty() || !ciphertext.len().is_multiple_of(block_len) {
        return Err(Error::corrupted(invalid));
    }
    Ok(())
}

pub(crate) fn decrypt(
    credentials: &mut Credentials<'_>,
    algorithm: Oid<'_>,
    parameters: Tlv<'_>,
    ciphertext: &[u8],
) -> Result<SecretBytes, Error> {
    if algorithm == PBES2 {
        return pbes2(credentials, parameters, ciphertext);
    }
    let legacy = lookup(
        algorithm,
        &[
            (&PBE_SHA_3DES, Legacy::TripleDesKeys3),
            (&PBE_SHA_2DES, Legacy::TripleDesKeys2),
            (&PBE_SHA_RC2_128, Legacy::Rc2Bits128),
            (&PBE_SHA_RC2_40, Legacy::Rc2Bits40),
        ],
    )
    .ok_or(Error::unsupported("Unsupported PBE algorithm."))?;
    let fields = sequence(parameters, 2)?;
    let salt = octet_string(element(&fields, 0, "Missing PBE salt.")?)?;
    let count = iterations(
        element(&fields, 1, "Missing PBE iterations.")?,
        "Unreasonable PBE iteration count.",
    )?;
    check_ciphertext(ciphertext, 8, legacy.invalid_ciphertext())?;
    legacy.decrypt(credentials, &salt, count, ciphertext)
}

fn derive(
    credentials: &mut Credentials<'_>,
    salt: &[u8],
    iterations: u64,
    purpose: Pkcs12Purpose,
    len: usize,
) -> Result<SecretBytes, Error> {
    pkcs12_kdf(
        Hash::Sha1,
        credentials.bmp.expose(),
        salt,
        iterations,
        purpose,
        len,
        &mut credentials.budget,
    )
    .map_err(Error::from_crypto)
}

fn pbes2(
    credentials: &mut Credentials<'_>,
    parameters: Tlv<'_>,
    ciphertext: &[u8],
) -> Result<SecretBytes, Error> {
    let fields = sequence(parameters, 2)?;
    let kdf = sequence(element(&fields, 0, "Missing PBES2 KeyDerivationFunc.")?, 2)?;
    let scheme = sequence(element(&fields, 1, "Missing PBES2 EncryptionScheme.")?, 2)?;
    if oid(element(&kdf, 0, "Missing PBES2 KDF OID.")?)? != PBKDF2 {
        return Err(Error::unsupported(
            "Unsupported PBES2 key derivation function.",
        ));
    }
    let params = sequence_of(element(&kdf, 1, "Missing PBKDF2 parameters.")?)?;
    let salt = octet_string(element(&params, 0, "Missing PBKDF2 salt.")?)?;
    let count = iterations(
        element(&params, 1, "Missing PBKDF2 iterations.")?,
        "Unreasonable PBKDF2 iteration count.",
    )?;
    let (key_len, prf_identifier) = match params.get(2..).unwrap_or_default() {
        [] => (None, None),
        [length] if length.tag() == Tag::INTEGER => (Some(*length), None),
        [identifier] => (None, Some(*identifier)),
        [length, identifier] if length.tag() == Tag::INTEGER => (Some(*length), Some(*identifier)),
        _ => return Err(Error::corrupted("Unexpected PBKDF2 parameters.")),
    };
    let prf = match prf_identifier {
        Some(identifier) => {
            let prf_fields = sequence(identifier, 2)?;
            let hash = hmac_hash(oid(element(&prf_fields, 0, "Missing PBKDF2 PRF OID.")?)?)
                .ok_or(Error::unsupported("Unsupported PBKDF2 PRF."))?;
            digest_parameters(&prf_fields)?;
            hash
        }
        None => Hash::Sha1,
    };
    let cipher_oid = oid(element(&scheme, 0, "Missing PBES2 encryption OID.")?)?;
    let iv = octet_string(element(&scheme, 1, "Missing PBES2 encryption IV.")?)?;
    let cipher = lookup(
        cipher_oid,
        &[
            (&AES_128_CBC, Cipher::Aes128),
            (&AES_192_CBC, Cipher::Aes192),
            (&AES_256_CBC, Cipher::Aes256),
            (&DES_EDE3_CBC, Cipher::DesEde3),
        ],
    )
    .ok_or(Error::unsupported("Unsupported PBES2 encryption scheme."))?;
    if let Some(length) = key_len
        && integer(length)?.to_u64().ok() != u64::try_from(cipher.key_len()).ok()
    {
        return Err(Error::corrupted(
            "PBKDF2 key length does not match the cipher.",
        ));
    }
    if iv.len() != cipher.block_len() {
        return Err(Error::corrupted(cipher.invalid_iv()));
    }
    check_ciphertext(ciphertext, cipher.block_len(), cipher.invalid_ciphertext())?;
    let key = pbkdf2(
        prf,
        credentials.utf8,
        &salt,
        count,
        cipher.key_len(),
        &mut credentials.budget,
    )
    .map_err(Error::from_crypto)?;
    cipher.decrypt(key.expose(), &iv, ciphertext)
}
