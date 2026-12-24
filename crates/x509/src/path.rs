use core::{error, fmt};

use crate::algorithm::SignatureAlgorithm;
use crate::certificate::{Certificate, Version};
use crate::extensions::{Extensions, KeyUsageBit};
use crate::oids;

pub const MAX_CANDIDATES: usize = 256;
pub const MAX_LENGTH: usize = 10;
pub const MAX_PATHS: usize = 32;

const SEARCH_BUDGET: u32 = 4_096;

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
#[non_exhaustive]
pub enum LeafUsage {
    Any,
    DocumentSigning,
    TimeStamping,
}

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
#[non_exhaustive]
pub enum Link {
    Candidate(usize),
    Leaf,
    Root(usize),
}

#[derive(Clone, Debug, Eq, PartialEq)]
#[non_exhaustive]
pub struct Path<'data> {
    pub anchor: usize,
    pub chain: Vec<Link>,
    pub checks: Vec<SignatureCheck<'data>>,
}

/// The structurally valid paths that one bounded search found.
#[derive(Clone, Debug, Eq, PartialEq)]
#[non_exhaustive]
pub struct Paths<'data> {
    /// Whether the search tried every branch, so no other path can exist.
    pub complete: bool,
    pub found: Vec<Path<'data>>,
}

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
#[non_exhaustive]
pub enum PathError {
    IssuerNotFound,
    KeyCertSignMissing,
    NotCertificateAuthority,
    OutsideValidity,
    PathLengthExceeded,
    SearchLimitReached,
    SigningKeyUsageMissing,
    TooLong,
    TooManyCandidates,
    UnsupportedExtension,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[non_exhaustive]
pub struct SignatureCheck<'data> {
    pub algorithm: SignatureAlgorithm,
    pub issuer_spki: &'data [u8],
    pub signature: &'data [u8],
    pub tbs: &'data [u8],
}

struct Search<'set, 'data> {
    at_millis: i64,
    budget: u32,
    candidates: &'set [Certificate<'data>],
    complete: bool,
    eligible: Vec<usize>,
    found: Vec<Path<'data>>,
    leaf: &'set Certificate<'data>,
    leaf_usage: LeafUsage,
    roots: &'set [Certificate<'data>],
}

impl LeafUsage {
    fn permits(self, extensions: &Extensions<'_>) -> bool {
        let accepted: &[&[u8]] = match self {
            Self::Any => return true,
            Self::DocumentSigning => &[
                &oids::ANY_EXTENDED_KEY_USAGE,
                &oids::KEY_PURPOSE_ADOBE_PDF_SIGNING,
                &oids::KEY_PURPOSE_CLIENT_AUTH,
                &oids::KEY_PURPOSE_DOCUMENT_SIGNING,
                &oids::KEY_PURPOSE_EMAIL_PROTECTION,
                &oids::KEY_PURPOSE_MICROSOFT_DOCUMENT_SIGNING,
            ],
            Self::TimeStamping => &[
                &oids::ANY_EXTENDED_KEY_USAGE,
                &oids::KEY_PURPOSE_TIME_STAMPING,
            ],
        };
        extensions
            .extended_key_usage
            .as_ref()
            .is_none_or(|purposes| {
                purposes
                    .iter()
                    .any(|purpose| accepted.contains(&purpose.as_bytes()))
            })
    }
}

impl PathError {
    #[inline]
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::IssuerNotFound => "No issuer chain reaches a trusted root",
            Self::KeyCertSignMissing => "Issuer key usage does not permit certificate signing",
            Self::NotCertificateAuthority => "Issuer is not a certificate authority",
            Self::OutsideValidity => "Certificate is outside its validity period",
            Self::PathLengthExceeded => "Issuer path length constraint exceeded",
            Self::SearchLimitReached => "Path search stopped at its limit",
            Self::SigningKeyUsageMissing => "Signer key usage does not permit document signing",
            Self::TooLong => "Certification path exceeds the supported length",
            Self::TooManyCandidates => "Too many candidate certificates for path building",
            Self::UnsupportedExtension => {
                "Certificate carries a critical extension or name constraints that cannot be enforced"
            }
        }
    }

    #[inline]
    #[must_use]
    pub const fn code(self) -> &'static str {
        match self {
            Self::IssuerNotFound => "issuerNotFound",
            Self::KeyCertSignMissing => "keyCertSignMissing",
            Self::NotCertificateAuthority => "notCertificateAuthority",
            Self::OutsideValidity => "outsideValidity",
            Self::PathLengthExceeded => "pathLengthExceeded",
            Self::SearchLimitReached => "searchLimitReached",
            Self::SigningKeyUsageMissing => "signingKeyUsageMissing",
            Self::TooLong => "tooLong",
            Self::TooManyCandidates => "tooManyCandidates",
            Self::UnsupportedExtension => "unsupportedExtension",
        }
    }

    const fn rank(self) -> u8 {
        match self {
            Self::IssuerNotFound => 0,
            Self::TooLong | Self::TooManyCandidates => 1,
            Self::KeyCertSignMissing
            | Self::NotCertificateAuthority
            | Self::OutsideValidity
            | Self::PathLengthExceeded
            | Self::SigningKeyUsageMissing
            | Self::UnsupportedExtension => 2,
            Self::SearchLimitReached => 3,
        }
    }
}

impl fmt::Display for PathError {
    #[inline]
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl error::Error for PathError {}

impl<'set, 'data> Search<'set, 'data> {
    fn admit(&mut self) -> Result<(), PathError> {
        let mut names = vec![&self.leaf.issuer];
        let mut admitted = vec![false; self.candidates.len()];
        let mut taken: Vec<&[u8]> = Vec::new();
        let mut next = 0_usize;
        while let Some(&name) = names.get(next) {
            next = next.saturating_add(1);
            for (candidate, slot) in self.candidates.iter().zip(admitted.iter_mut()) {
                if !candidate.subject.matches(name)
                    || taken.contains(&candidate.raw)
                    || self.aliases_root(candidate)
                {
                    continue;
                }
                if taken.len() >= MAX_CANDIDATES {
                    return Err(PathError::TooManyCandidates);
                }
                taken.push(candidate.raw);
                *slot = true;
                if !names.iter().any(|known| known.matches(&candidate.issuer)) {
                    names.push(&candidate.issuer);
                }
            }
        }
        self.eligible = admitted
            .iter()
            .enumerate()
            .filter_map(|(index, &slot)| slot.then_some(index))
            .collect();
        Ok(())
    }

    fn aliases_root(&self, certificate: &Certificate<'data>) -> bool {
        self.roots.iter().any(|root| {
            root.raw == certificate.raw
                || (root.subject.matches(&certificate.subject)
                    && root.spki.raw == certificate.spki.raw)
        })
    }

    fn anchor(&self, link: Link, certificate: &Certificate<'data>) -> Option<usize> {
        match link {
            Link::Root(index) => Some(index),
            Link::Leaf => self
                .roots
                .iter()
                .position(|root| root.raw == certificate.raw),
            Link::Candidate(_) => None,
        }
    }

    fn certificate(&self, link: Link) -> Option<&'set Certificate<'data>> {
        match link {
            Link::Leaf => Some(self.leaf),
            Link::Candidate(index) => self.candidates.get(index),
            Link::Root(index) => self.roots.get(index),
        }
    }

    fn check_issuer(
        &self,
        chain: &[Link],
        certificate: &Certificate<'data>,
        link: Link,
    ) -> Result<(), PathError> {
        let trust_anchor_v1 = matches!(link, Link::Root(_)) && certificate.version == Version::V1;
        if trust_anchor_v1 {
            return Ok(());
        }
        if certificate
            .extensions
            .all
            .iter()
            .any(|extension| extension.oid == oids::NAME_CONSTRAINTS)
        {
            return Err(PathError::UnsupportedExtension);
        }
        let constraints = certificate
            .extensions
            .basic_constraints
            .filter(|constraints| constraints.ca)
            .ok_or(PathError::NotCertificateAuthority)?;
        if certificate
            .extensions
            .key_usage
            .is_some_and(|usage| !usage.contains(KeyUsageBit::KeyCertSign))
        {
            return Err(PathError::KeyCertSignMissing);
        }
        if let Some(limit) = constraints.path_len {
            let below = chain
                .get(1..chain.len().saturating_sub(1))
                .unwrap_or_default()
                .iter()
                .filter_map(|intermediate| self.certificate(*intermediate))
                .filter(|intermediate| !intermediate.is_self_issued())
                .count();
            if u64::try_from(below).unwrap_or(u64::MAX) > u64::from(limit) {
                return Err(PathError::PathLengthExceeded);
            }
        }
        Ok(())
    }

    fn issuers(&self, certificate: &Certificate<'data>, chain: &[Link]) -> Vec<Link> {
        let roots = (0..self.roots.len()).map(Link::Root);
        let candidates = self.eligible.iter().copied().map(Link::Candidate);
        let mut ranked = Vec::new();
        for link in roots.chain(candidates) {
            let Some(issuer) = self.certificate(link) else {
                continue;
            };
            if !issuer.subject.matches(&certificate.issuer)
                || chain.iter().any(|seen| {
                    *seen == link
                        || self
                            .certificate(*seen)
                            .is_some_and(|known| known.raw == issuer.raw)
                })
            {
                continue;
            }
            let identified = match (
                certificate.extensions.authority_key_identifier,
                issuer.extensions.subject_key_identifier,
            ) {
                (Some(authority), Some(subject)) if authority != subject => 8,
                (Some(_), Some(_)) => 0,
                _ => 4,
            };
            let renamed = u8::from(issuer.subject.raw != certificate.issuer.raw);
            let reissued = u8::from(!issuer.validity.contains(certificate.validity.not_before));
            ranked.push((identified | (renamed << 1_u8) | reissued, link));
        }
        (0..12)
            .flat_map(|rank| ranked.iter().filter(move |(found, _)| *found == rank))
            .map(|(_, link)| *link)
            .collect()
    }

    fn path(&self, chain: &[Link], anchor: usize) -> Result<Path<'data>, PathError> {
        let mut checks = Vec::new();
        for (child_link, issuer_link) in chain.iter().zip(chain.iter().skip(1)) {
            let (Some(child), Some(issuer)) = (
                self.certificate(*child_link),
                self.certificate(*issuer_link),
            ) else {
                return Err(PathError::IssuerNotFound);
            };
            checks.push(SignatureCheck {
                algorithm: child.signature_algorithm,
                issuer_spki: issuer.spki.raw,
                signature: child.signature,
                tbs: child.tbs,
            });
        }
        Ok(Path {
            anchor,
            chain: chain.to_vec(),
            checks,
        })
    }

    fn walk(&mut self, chain: &mut Vec<Link>) -> Result<(), PathError> {
        let Some(budget) = self.budget.checked_sub(1) else {
            self.complete = false;
            return Err(PathError::SearchLimitReached);
        };
        self.budget = budget;
        let link = *chain.last().ok_or(PathError::IssuerNotFound)?;
        let certificate = self.certificate(link).ok_or(PathError::IssuerNotFound)?;
        if !certificate.validity.contains_millis(self.at_millis) {
            return Err(PathError::OutsideValidity);
        }
        if certificate.extensions.unknown_critical {
            return Err(PathError::UnsupportedExtension);
        }
        if chain.len() == 1 {
            if matches!(self.leaf_usage, LeafUsage::DocumentSigning)
                && certificate.extensions.key_usage.is_some_and(|usage| {
                    !usage.contains(KeyUsageBit::DigitalSignature)
                        && !usage.contains(KeyUsageBit::ContentCommitment)
                })
            {
                return Err(PathError::SigningKeyUsageMissing);
            }
            if !self.leaf_usage.permits(&certificate.extensions) {
                return Err(PathError::SigningKeyUsageMissing);
            }
        } else {
            if certificate
                .extensions
                .find(&oids::EXTENDED_KEY_USAGE)
                .is_some_and(|extension| extension.critical)
                && !self.leaf_usage.permits(&certificate.extensions)
            {
                return Err(PathError::UnsupportedExtension);
            }
            self.check_issuer(chain, certificate, link)?;
        }
        if let Some(anchor) = self.anchor(link, certificate) {
            let path = self.path(chain, anchor)?;
            self.found.push(path);
            return Ok(());
        }
        if chain.len() >= MAX_LENGTH {
            self.complete = false;
            return Err(PathError::TooLong);
        }
        let mut failure = PathError::IssuerNotFound;
        let known = self.found.len();
        for issuer in self.issuers(certificate, chain) {
            if self.found.len() >= MAX_PATHS {
                self.complete = false;
                break;
            }
            chain.push(issuer);
            if let Err(error) = self.walk(chain)
                && error.rank() > failure.rank()
            {
                failure = error;
            }
            chain.truncate(chain.len().saturating_sub(1));
        }
        if self.found.len() > known {
            Ok(())
        } else {
            Err(failure)
        }
    }
}

/// Returns up to [`MAX_PATHS`] structurally valid paths.
///
/// Issuers with a matching key identifier come first and issuers with a different one last. Within each
/// group, a byte-identical name comes first, then validity at the time the certificate was issued.
///
/// Signatures are left to the caller, so a certificate that only copies an issuer's name must not
/// hide the real one: the caller tries each path until every signature check of one holds. When
/// none holds and [`Paths::complete`] is false, a valid path may still exist.
///
/// # Errors
///
/// Returns [`PathError::SearchLimitReached`] when the visit budget ran out before any path was
/// found, and otherwise the most specific [`PathError`] met while searching when no chain from `leaf` through
/// `candidates` reaches one of `roots` under the structural RFC 5280 rules at `at_millis` (Unix
/// milliseconds), or when `leaf` is not fit for `leaf_usage`.
pub fn paths<'data>(
    leaf: &Certificate<'data>,
    candidates: &[Certificate<'data>],
    roots: &[Certificate<'data>],
    at_millis: i64,
    leaf_usage: LeafUsage,
) -> Result<Paths<'data>, PathError> {
    let mut search = Search {
        at_millis,
        budget: SEARCH_BUDGET,
        candidates,
        complete: true,
        eligible: Vec::new(),
        found: Vec::new(),
        leaf,
        leaf_usage,
        roots,
    };
    search.admit()?;
    let mut chain = vec![Link::Leaf];
    search.walk(&mut chain).map_err(|error| {
        if search.budget == 0 {
            PathError::SearchLimitReached
        } else {
            error
        }
    })?;
    Ok(Paths {
        complete: search.complete,
        found: search.found,
    })
}

#[cfg(kani)]
mod proofs {
    use super::*;
    use crate::algorithm::{AlgorithmIdentifier, PublicKey, SubjectPublicKeyInfo};
    use crate::certificate::Validity;
    use crate::extensions::BasicConstraints;
    use crate::name::Name;
    use signature_kit_der::{Mode, Oid, integer, parse};

    #[kani::proof]
    #[kani::unwind(5)]
    fn issuer_requires_ca_and_counts_non_self_issued_intermediates() {
        let present: bool = kani::any();
        let ca: bool = kani::any();
        let path_len: Option<u32> = kani::any();
        let algorithm = AlgorithmIdentifier {
            oid: Oid::new(&[42]).unwrap(),
            parameters: None,
            raw: &[],
        };
        let name = |raw: &'static [u8]| Name {
            raw,
            attributes: Vec::new(),
            canonical: raw.to_vec(),
        };
        let certificate = |same| Certificate {
            extensions: Extensions {
                basic_constraints: present.then_some(BasicConstraints { ca, path_len }),
                ..Extensions::default()
            },
            issuer: name(b"a"),
            subject: name(if same { b"a" } else { b"b" }),
            raw: &[],
            tbs: &[],
            signature: &[],
            serial: integer(parse(&[2, 1, 1], Mode::Der).unwrap()).unwrap(),
            signature_algorithm: SignatureAlgorithm::Unsupported,
            signature_algorithm_id: algorithm,
            spki: SubjectPublicKeyInfo {
                algorithm,
                key: PublicKey::Unsupported,
                raw: &[],
                key_bits: &[],
            },
            validity: Validity {
                not_before: 0,
                not_after: 1,
            },
            version: Version::V3,
        };
        let first: bool = kani::any();
        let second: bool = kani::any();
        let issuer = certificate(false);
        let search = Search {
            at_millis: 0,
            budget: SEARCH_BUDGET,
            candidates: &[certificate(first), certificate(second)],
            complete: true,
            eligible: Vec::new(),
            found: Vec::new(),
            leaf: &issuer,
            leaf_usage: LeafUsage::Any,
            roots: &[],
        };
        let root = Link::Root(0);
        let chain = [Link::Leaf, Link::Candidate(0), Link::Candidate(1), root];
        let result = search.check_issuer(&chain, &issuer, root);
        let below = u32::from(!first) + u32::from(!second);
        if !present || !ca {
            assert_eq!(result, Err(PathError::NotCertificateAuthority));
        } else if path_len.is_some_and(|limit| limit < below) {
            assert_eq!(result, Err(PathError::PathLengthExceeded));
        } else {
            assert!(result.is_ok());
        }
        kani::cover!(result.is_ok() && path_len == Some(1) && below == 1);
        kani::cover!(result == Err(PathError::PathLengthExceeded));
        kani::cover!(!present && result.is_err());
        kani::cover!(present && !ca && result.is_err());
    }
}
