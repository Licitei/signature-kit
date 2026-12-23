#![forbid(unsafe_code)]
#![expect(
    clippy::pub_use,
    reason = "the crate exposes one flat API over private modules"
)]

extern crate alloc;

mod algorithm;
mod attributes;
mod builder;
mod error;
pub mod fuzzing;
mod oids;
mod signed_data;
#[cfg(test)]
mod tests;
mod timestamp;

pub use algorithm::SignatureAlgorithm;
pub use attributes::{
    Attribute, EssCertificateHash, Revocation, SignaturePolicy, SignedAttributes,
    SigningCertificate, single_value,
};
pub use builder::{
    DetachedRequest, DetachedTemplate, Policy, attach_signature_timestamp, build_detached, finish,
};
pub use error::{Error, ErrorCode};
pub use signed_data::{
    IssuerSerial, OtherRevocation, SignedData, SignerIdentifier, SignerInfo, parse_signed_data,
    unpad,
};
pub use timestamp::{
    Accuracy, TimestampExtension, TimestampRequest, TimestampResponse, TstInfo,
    parse_timestamp_response, parse_timestamp_token, parse_tst_info, timestamp_request,
};
