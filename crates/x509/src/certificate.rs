use signature_kit_crypto::hash::{Digest, Hash};
use signature_kit_der::{self as der, Class, Form, Integer, Mode, Reader, Tag, Tlv};

use crate::algorithm::{
    AlgorithmIdentifier, SignatureAlgorithm, SubjectPublicKeyInfo, aligned_bits,
};
use crate::error::Error;
use crate::extensions::{Extensions, KeyUsageBit};
use crate::name::Name;
use crate::oids;

const GENERALIZED_TIME_FLOOR: i64 = 2_524_608_000;

#[derive(Clone, Debug, Eq, PartialEq)]
#[non_exhaustive]
pub struct Certificate<'data> {
    pub extensions: Extensions<'data>,
    pub issuer: Name<'data>,
    pub raw: &'data [u8],
    pub serial: Integer<'data>,
    pub signature: &'data [u8],
    pub signature_algorithm: SignatureAlgorithm,
    pub signature_algorithm_id: AlgorithmIdentifier<'data>,
    pub spki: SubjectPublicKeyInfo<'data>,
    pub subject: Name<'data>,
    pub tbs: &'data [u8],
    pub validity: Validity,
    pub version: Version,
}

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
#[non_exhaustive]
pub struct Validity {
    pub not_after: i64,
    pub not_before: i64,
}

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
#[non_exhaustive]
pub enum Version {
    V1,
    V2,
    V3,
}

impl<'data> Certificate<'data> {
    #[inline]
    #[must_use]
    pub fn is_ocsp_signer(&self) -> bool {
        self.extensions
            .extended_key_usage
            .as_ref()
            .is_some_and(|purposes| {
                purposes
                    .iter()
                    .any(|purpose| *purpose == oids::KEY_PURPOSE_OCSP_SIGNING)
            })
    }

    #[inline]
    #[must_use]
    pub fn is_self_issued(&self) -> bool {
        self.issuer.raw == self.subject.raw
    }

    #[inline]
    #[must_use]
    pub fn is_timestamp_authority(&self) -> bool {
        let usage_extension = self.extensions.find(&oids::EXTENDED_KEY_USAGE);
        let purposes = self
            .extensions
            .extended_key_usage
            .as_deref()
            .unwrap_or_default();
        let key_usage_permits = self.extensions.key_usage.is_none_or(|usage| {
            usage.contains(KeyUsageBit::DigitalSignature)
                || usage.contains(KeyUsageBit::ContentCommitment)
        });
        usage_extension.is_some_and(|extension| extension.critical)
            && matches!(purposes, [only] if *only == oids::KEY_PURPOSE_TIME_STAMPING)
            && key_usage_permits
    }

    #[inline]
    #[must_use]
    pub fn key_hash(&self, hash: Hash) -> Digest {
        hash.digest(self.spki.key_bits)
    }

    #[inline]
    #[must_use]
    pub fn name_hash(&self, hash: Hash) -> Digest {
        hash.digest(self.subject.raw)
    }

    /// # Errors
    ///
    /// Returns `X509_PARSE_FAILED`, carrying the ASN.1 code when the DER layer failed, for any structural
    /// violation of RFC 5280 `Certificate` accepted by this crate.
    #[inline]
    pub fn parse(bytes: &'data [u8]) -> Result<Self, Error> {
        let root = der::parse(bytes, Mode::Der)?;
        if !Tag::SEQUENCE.matches(root) {
            return Err(Error::x509("Invalid X.509 certificate: expected SEQUENCE."));
        }
        let mut outer = Reader::children(root)?;
        let tbs = outer.expect(Tag::SEQUENCE)?;
        let signature_algorithm_id = AlgorithmIdentifier::parse(outer.expect(Tag::SEQUENCE)?)?;
        let signature = aligned_bits(outer.expect(Tag::BIT_STRING)?)?;
        outer.finish()?;
        let mut fields = Reader::children(tbs)?;
        let version = match fields.optional(Tag::context(0, Form::Constructed))? {
            Some(wrapper) => version(wrapper)?,
            None => Version::V1,
        };
        let serial = der::integer(fields.expect(Tag::INTEGER)?)?;
        let inner_algorithm = fields.expect(Tag::SEQUENCE)?;
        if inner_algorithm.raw() != signature_algorithm_id.raw {
            return Err(Error::x509(
                "TBSCertificate signature algorithm differs from the outer algorithm",
            ));
        }
        let issuer = Name::parse(fields.expect(Tag::SEQUENCE)?)?;
        if issuer.is_empty() {
            return Err(Error::x509("Missing or invalid issuer."));
        }
        let validity = Validity::parse(fields.expect(Tag::SEQUENCE)?)?;
        let subject = Name::parse(fields.expect(Tag::SEQUENCE)?)?;
        let spki = SubjectPublicKeyInfo::parse(fields.expect(Tag::SEQUENCE)?)?;
        for number in [1, 2] {
            if let Some(unique) = fields.optional(Tag::context(number, Form::Primitive))? {
                if version == Version::V1 {
                    return Err(Error::x509("Unique identifiers require version 2 or 3"));
                }
                drop(der::bit_string(unique)?);
            }
        }
        let extensions = match fields.optional(Tag::context(3, Form::Constructed))? {
            Some(wrapper) => {
                if version != Version::V3 {
                    return Err(Error::x509("Extensions require version 3"));
                }
                let mut inner = Reader::children(wrapper)?;
                let list = inner.expect(Tag::SEQUENCE)?;
                inner.finish()?;
                Extensions::parse(list)?
            }
            None => Extensions::default(),
        };
        fields.finish()?;
        let is_ca = extensions
            .basic_constraints
            .is_some_and(|constraints| constraints.ca);
        if subject.is_empty()
            && extensions
                .find(&oids::SUBJECT_ALT_NAME)
                .is_none_or(|extension| !extension.critical)
        {
            return Err(Error::x509(
                "Empty subject requires a critical SubjectAltName extension",
            ));
        }
        if !is_ca
            && extensions
                .key_usage
                .is_some_and(|usage| usage.contains(KeyUsageBit::KeyCertSign))
        {
            return Err(Error::x509("keyCertSign requires BasicConstraints cA=TRUE"));
        }
        if !is_ca && extensions.find(&oids::NAME_CONSTRAINTS).is_some() {
            return Err(Error::x509(
                "NameConstraints is only permitted in CA certificates",
            ));
        }
        Ok(Self {
            extensions,
            issuer,
            raw: bytes,
            serial,
            signature,
            signature_algorithm: SignatureAlgorithm::from_identifier(&signature_algorithm_id)?,
            signature_algorithm_id,
            spki,
            subject,
            tbs: tbs.raw(),
            validity,
            version,
        })
    }
}

impl Validity {
    #[inline]
    #[must_use]
    pub const fn contains(self, at: i64) -> bool {
        self.not_before <= at && at <= self.not_after
    }

    /// Like [`Validity::contains`] for an instant in Unix milliseconds, so a moment one
    /// millisecond after `notAfter` is outside the period.
    #[inline]
    #[must_use]
    pub const fn contains_millis(self, at: i64) -> bool {
        self.not_before.saturating_mul(1_000) <= at && at <= self.not_after.saturating_mul(1_000)
    }

    /// # Errors
    ///
    /// Returns `X509_PARSE_FAILED` unless `tlv` is `SEQUENCE { Time, Time }` with `notBefore <= notAfter`,
    /// `UTCTime` for years before 2050 and `GeneralizedTime` from 2050.
    #[inline]
    pub fn parse(tlv: Tlv<'_>) -> Result<Self, Error> {
        if !Tag::SEQUENCE.matches(tlv) {
            return Err(Error::x509("Invalid Validity structure."));
        }
        let mut fields = Reader::children(tlv)?;
        let not_before = certificate_time(
            fields
                .next()?
                .ok_or(Error::x509("Missing validity dates."))?,
        )?;
        let not_after = certificate_time(
            fields
                .next()?
                .ok_or(Error::x509("Missing validity dates."))?,
        )?;
        if !fields.is_empty() {
            return Err(Error::x509("Invalid Validity structure."));
        }
        if not_before > not_after {
            return Err(Error::x509("Invalid Validity interval."));
        }
        Ok(Self {
            not_after,
            not_before,
        })
    }
}

pub(crate) fn certificate_time(tlv: Tlv<'_>) -> Result<i64, Error> {
    const UNSUPPORTED: &str = "Unsupported time format.";
    if tlv.class() != Class::Universal || tlv.form() != Form::Primitive {
        return Err(Error::x509("Expected a primitive time node."));
    }
    match tlv.number() {
        23 => der::utc_time(tlv).map_err(|_invalid| Error::x509(UNSUPPORTED)),
        24 => der::strict_generalized_time(tlv)
            .ok()
            .filter(|seconds| *seconds >= GENERALIZED_TIME_FLOOR)
            .ok_or(Error::x509(UNSUPPORTED)),
        _ => Err(Error::x509(UNSUPPORTED)),
    }
}

fn version(wrapper: Tlv<'_>) -> Result<Version, Error> {
    const INVALID: &str = "Invalid TBSCertificate version.";
    let mut inner = Reader::children(wrapper)?;
    let number = inner.next()?.ok_or(Error::x509(INVALID))?;
    if !inner.is_empty() || !Tag::INTEGER.matches(number) {
        return Err(Error::x509(INVALID));
    }
    match number.content() {
        [0] => Ok(Version::V1),
        [1] => Ok(Version::V2),
        [2] => Ok(Version::V3),
        _ => Err(Error::x509(INVALID)),
    }
}

#[cfg(kani)]
mod proofs {
    use super::Validity;

    #[kani::proof]
    fn validity_includes_only_the_closed_millisecond_window() {
        let validity = Validity {
            not_before: kani::any(),
            not_after: kani::any(),
        };
        kani::assume(validity.not_before >= -62_167_219_200);
        kani::assume(validity.not_after <= 253_402_300_799);
        kani::assume(validity.not_before <= validity.not_after);
        let at: i64 = kani::any();
        let start = validity.not_before * 1000;
        let end = validity.not_after * 1000;
        let valid = validity.contains_millis(at);
        assert_eq!(valid, (start..=end).contains(&at));
        kani::cover!(valid && at == start);
        kani::cover!(valid && at == end);
        kani::cover!(!valid && at == start - 1);
        kani::cover!(!valid && at == end + 1);
    }
}
