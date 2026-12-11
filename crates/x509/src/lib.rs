#![forbid(unsafe_code)]
#![expect(
    clippy::pub_use,
    reason = "the crate exposes one flat API over private modules"
)]
#![expect(
    clippy::module_name_repetitions,
    reason = "path building types are named after the path they describe"
)]

mod algorithm;
mod certificate;
mod crl;
mod error;
mod extensions;
pub mod fuzzing;
mod info;
mod name;
mod ocsp;
pub mod oids;
pub mod path;
#[cfg(test)]
mod tests;
mod text;

pub use algorithm::{
    AlgorithmIdentifier, Curve, PublicKey, SignatureAlgorithm, SubjectPublicKeyInfo,
    ecdsa_signature_to_raw,
};
pub use certificate::{Certificate, Validity, Version};
pub use crl::{CertificateList, IssuingDistributionPoint, RevokedCertificate};
pub use error::{Error, ErrorCode};
pub use extensions::{
    AuthorityInfoAccess, BasicConstraints, Extension, Extensions, GeneralName, KeyUsage,
    KeyUsageBit,
};
pub use info::{BrazilianIdentity, HolderKind, Info, NameSummary};
pub use name::{Attribute, Name};
pub use ocsp::{
    BasicOcspResponse, CertId, CertStatus, OcspResponse, ResponderId, ResponseBytes,
    SingleResponse, basic_ocsp_evidence,
};
