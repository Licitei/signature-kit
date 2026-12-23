use signature_kit_crypto::hash::Hash;
use signature_kit_der::{self as der, Form, Integer, Mode, Oid, Reader, Tag, Tlv};

use crate::error::Error;
use crate::oids;

const DEFAULT_PSS_SALT: u16 = 20;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[non_exhaustive]
pub struct AlgorithmIdentifier<'data> {
    pub oid: Oid<'data>,
    pub parameters: Option<Tlv<'data>>,
    pub raw: &'data [u8],
}

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
#[non_exhaustive]
pub enum Curve {
    P256,
    P384,
    P521,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[non_exhaustive]
#[expect(
    variant_size_differences,
    reason = "the RSA modulus size is a plain integer and boxing it would only add an allocation"
)]
pub enum PublicKey {
    Ec { curve: Curve },
    Rsa { modulus_bits: u32 },
    Unsupported,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[non_exhaustive]
pub enum SignatureAlgorithm {
    Ecdsa(Hash),
    RsaPkcs1(Hash),
    RsaPss {
        hash: Hash,
        mgf_hash: Hash,
        salt_len: u16,
    },
    Unsupported,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[non_exhaustive]
pub struct SubjectPublicKeyInfo<'data> {
    pub algorithm: AlgorithmIdentifier<'data>,
    pub key: PublicKey,
    pub key_bits: &'data [u8],
    pub raw: &'data [u8],
}

impl<'data> AlgorithmIdentifier<'data> {
    #[inline]
    #[must_use]
    pub fn hash(&self) -> Option<Hash> {
        digest(self.oid).filter(|_| {
            self.parameters
                .is_none_or(|parameters| der::null(parameters).is_ok())
        })
    }

    /// # Errors
    ///
    /// Returns `X509_PARSE_FAILED` when `tlv` is not `SEQUENCE { OBJECT IDENTIFIER, ANY OPTIONAL }`.
    #[inline(never)]
    pub fn parse(tlv: Tlv<'data>) -> Result<Self, Error> {
        if !Tag::SEQUENCE.matches(tlv) {
            return Err(Error::x509("AlgorithmIdentifier is not a SEQUENCE"));
        }
        let mut fields = Reader::children(tlv)?;
        let oid = der::oid(fields.expect(Tag::OID)?)?;
        let parameters = fields.next()?;
        fields.finish()?;
        Ok(Self {
            oid,
            parameters,
            raw: tlv.raw(),
        })
    }
}

impl Curve {
    #[inline]
    #[must_use]
    pub const fn coordinate_len(self) -> usize {
        match self {
            Self::P256 => 32,
            Self::P384 => 48,
            Self::P521 => 66,
        }
    }
}

impl SignatureAlgorithm {
    /// # Errors
    ///
    /// Returns `X509_PARSE_FAILED` when RSASSA-PSS parameters are malformed.
    #[inline(never)]
    pub fn from_identifier(identifier: &AlgorithmIdentifier<'_>) -> Result<Self, Error> {
        let oid = identifier.oid;
        let absent_or_null = identifier
            .parameters
            .is_none_or(|parameters| der::null(parameters).is_ok());
        let rsa = [
            (oids::SHA1_RSA.as_slice(), Hash::Sha1),
            (&oids::SHA256_RSA, Hash::Sha256),
            (&oids::SHA384_RSA, Hash::Sha384),
            (&oids::SHA512_RSA, Hash::Sha512),
        ];
        if let Some((_, hash)) = rsa.iter().find(|(encoded, _)| oid == **encoded) {
            return Ok(if absent_or_null {
                Self::RsaPkcs1(*hash)
            } else {
                Self::Unsupported
            });
        }
        let ecdsa = [
            (oids::ECDSA_SHA1.as_slice(), Hash::Sha1),
            (&oids::ECDSA_SHA256, Hash::Sha256),
            (&oids::ECDSA_SHA384, Hash::Sha384),
            (&oids::ECDSA_SHA512, Hash::Sha512),
        ];
        if let Some((_, hash)) = ecdsa.iter().find(|(encoded, _)| oid == **encoded) {
            return Ok(if identifier.parameters.is_none() {
                Self::Ecdsa(*hash)
            } else {
                Self::Unsupported
            });
        }
        if oid == oids::RSA_PSS {
            return pss(identifier.parameters);
        }
        Ok(Self::Unsupported)
    }
}

impl<'data> SubjectPublicKeyInfo<'data> {
    /// # Errors
    ///
    /// Returns `X509_PARSE_FAILED` when the structure or a recognised key is malformed.
    #[inline]
    pub fn parse(tlv: Tlv<'data>) -> Result<Self, Error> {
        if !Tag::SEQUENCE.matches(tlv) {
            return Err(Error::x509("SubjectPublicKeyInfo is not a SEQUENCE"));
        }
        let mut fields = Reader::children(tlv)?;
        let algorithm = AlgorithmIdentifier::parse(fields.expect(Tag::SEQUENCE)?)?;
        let key_bits = aligned_bits(fields.expect(Tag::BIT_STRING)?)?;
        fields.finish()?;
        let key = public_key(&algorithm, key_bits)?;
        Ok(Self {
            algorithm,
            key,
            key_bits,
            raw: tlv.raw(),
        })
    }
}

/// # Errors
///
/// Returns `X509_PARSE_FAILED` when `signature` is not a DER `SEQUENCE { r INTEGER, s INTEGER }` whose
/// positive values fit the curve coordinate width.
#[inline]
pub fn ecdsa_signature_to_raw(signature: &[u8], curve: Curve) -> Result<Vec<u8>, Error> {
    let tlv = der::parse(signature, Mode::Der)?;
    if !Tag::SEQUENCE.matches(tlv) {
        return Err(Error::x509("ECDSA signature is not a SEQUENCE"));
    }
    let mut fields = Reader::children(tlv)?;
    let first = der::integer(fields.expect(Tag::INTEGER)?)?;
    let second = der::integer(fields.expect(Tag::INTEGER)?)?;
    fields.finish()?;
    let width = curve.coordinate_len();
    let mut raw = Vec::with_capacity(width.saturating_mul(2));
    for value in [first, second] {
        if value.is_negative() {
            return Err(Error::x509("ECDSA signature component is negative"));
        }
        let start = value
            .bytes()
            .iter()
            .position(|byte| *byte != 0)
            .unwrap_or_else(|| value.bytes().len());
        let magnitude = value.bytes().get(start..).unwrap_or_default();
        if magnitude.is_empty() {
            return Err(Error::x509("ECDSA signature component is zero"));
        }
        if matches!(curve, Curve::P521)
            && magnitude.len() == width
            && magnitude.first().is_some_and(|byte| *byte > 0x01)
        {
            return Err(Error::x509(
                "ECDSA signature component exceeds the curve width",
            ));
        }
        let padding = width.checked_sub(magnitude.len()).ok_or(Error::x509(
            "ECDSA signature component exceeds the curve width",
        ))?;
        raw.resize(raw.len().saturating_add(padding), 0);
        raw.extend_from_slice(magnitude);
    }
    Ok(raw)
}

pub(crate) fn aligned_bits(tlv: Tlv<'_>) -> Result<&[u8], Error> {
    let bits = der::bit_string(tlv)?;
    if tlv.form() != Form::Primitive || bits.unused_bits() != 0 {
        return Err(Error::x509("BIT STRING is not octet aligned"));
    }
    Ok(tlv.content().get(1..).unwrap_or_default())
}

fn digest(oid: Oid<'_>) -> Option<Hash> {
    [
        (oids::SHA1.as_slice(), Hash::Sha1),
        (&oids::SHA256, Hash::Sha256),
        (&oids::SHA384, Hash::Sha384),
        (&oids::SHA512, Hash::Sha512),
    ]
    .iter()
    .find(|(encoded, _)| oid == **encoded)
    .map(|(_, hash)| *hash)
}

fn explicit(tlv: Tlv<'_>) -> Result<Tlv<'_>, Error> {
    let mut inner = Reader::children(tlv)?;
    let value = inner
        .next()?
        .ok_or(Error::x509("Explicit tag has no content"))?;
    inner.finish()?;
    Ok(value)
}

fn pss(parameters: Option<Tlv<'_>>) -> Result<SignatureAlgorithm, Error> {
    let Some(sequence) = parameters else {
        return Ok(SignatureAlgorithm::RsaPss {
            hash: Hash::Sha1,
            mgf_hash: Hash::Sha1,
            salt_len: DEFAULT_PSS_SALT,
        });
    };
    if !Tag::SEQUENCE.matches(sequence) {
        return Err(Error::x509("RSASSA-PSS parameters are not a SEQUENCE"));
    }
    let mut fields = Reader::children(sequence)?;
    let hash = match fields.optional(Tag::context(0, Form::Constructed))? {
        Some(wrapper) => AlgorithmIdentifier::parse(explicit(wrapper)?)?.hash(),
        None => Some(Hash::Sha1),
    };
    let mgf_hash = match fields.optional(Tag::context(1, Form::Constructed))? {
        Some(wrapper) => {
            let mgf = AlgorithmIdentifier::parse(explicit(wrapper)?)?;
            match mgf.parameters {
                Some(inner) if mgf.oid == oids::MGF1 => AlgorithmIdentifier::parse(inner)?.hash(),
                Some(_) | None => None,
            }
        }
        None => Some(Hash::Sha1),
    };
    let salt_len = match fields.optional(Tag::context(2, Form::Constructed))? {
        Some(wrapper) => {
            let value = der::integer(explicit(wrapper)?)?.to_u64()?;
            u16::try_from(value)
                .map_err(|_overflow| Error::x509("RSASSA-PSS salt length is too large"))?
        }
        None => DEFAULT_PSS_SALT,
    };
    let trailer = match fields.optional(Tag::context(3, Form::Constructed))? {
        Some(wrapper) => der::integer(explicit(wrapper)?)?.to_u64()?,
        None => 1,
    };
    fields.finish()?;
    Ok(match (hash, mgf_hash, trailer) {
        (Some(message), Some(mask), 1) => SignatureAlgorithm::RsaPss {
            hash: message,
            mgf_hash: mask,
            salt_len,
        },
        _ => SignatureAlgorithm::Unsupported,
    })
}

fn public_key(algorithm: &AlgorithmIdentifier<'_>, key_bits: &[u8]) -> Result<PublicKey, Error> {
    if algorithm.oid == oids::RSA_ENCRYPTION || algorithm.oid == oids::RSA_PSS {
        let key = der::parse(key_bits, Mode::Der)?;
        if !Tag::SEQUENCE.matches(key) {
            return Err(Error::x509("RSAPublicKey is not a SEQUENCE"));
        }
        let mut fields = Reader::children(key)?;
        let modulus = der::integer(fields.expect(Tag::INTEGER)?)?;
        let exponent = der::integer(fields.expect(Tag::INTEGER)?)?;
        fields.finish()?;
        if modulus.is_negative() || exponent.is_negative() {
            return Err(Error::x509("RSAPublicKey has a negative component"));
        }
        let odd = |value: Integer<'_>| value.bytes().last().is_some_and(|byte| byte & 1 == 1);
        if !odd(modulus) || !odd(exponent) || exponent.bytes() == [1] {
            return Ok(PublicKey::Unsupported);
        }
        let magnitude = modulus
            .bytes()
            .strip_prefix(&[0])
            .unwrap_or(modulus.bytes());
        let leading = magnitude.first().map_or(0, |byte| byte.leading_zeros());
        let bytes = u32::try_from(magnitude.len())
            .map_err(|_overflow| Error::x509("RSA modulus is too large"))?;
        let modulus_bits = bytes.saturating_mul(8).saturating_sub(leading);
        return Ok(PublicKey::Rsa { modulus_bits });
    }
    if algorithm.oid == oids::EC_PUBLIC_KEY {
        let curves = [
            (oids::P256.as_slice(), Curve::P256),
            (&oids::P384, Curve::P384),
            (&oids::P521, Curve::P521),
        ];
        let curve = match algorithm.parameters {
            Some(parameters) if Tag::OID.matches(parameters) => {
                let named = der::oid(parameters)?;
                curves
                    .iter()
                    .find(|(encoded, _)| named == **encoded)
                    .map(|(_, curve)| *curve)
            }
            Some(_) | None => None,
        };
        return Ok(curve
            .filter(|found| {
                key_bits.first() == Some(&0x04)
                    && key_bits.len() == found.coordinate_len().saturating_mul(2).saturating_add(1)
            })
            .map_or(PublicKey::Unsupported, |found| PublicKey::Ec {
                curve: found,
            }));
    }
    Ok(PublicKey::Unsupported)
}
