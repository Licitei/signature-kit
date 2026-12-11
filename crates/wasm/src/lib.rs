#[cfg(any(feature = "pdf-abi", feature = "compose", feature = "codecs"))]
extern crate alloc;

#[cfg(feature = "pdf-abi")]
mod abi;

#[cfg(feature = "pdf-abi")]
mod hash;

#[cfg(feature = "pdf-abi")]
mod zip;

#[cfg(feature = "pdf-abi")]
#[cfg(test)]
#[expect(
    dead_code,
    reason = "the ABI tests use a subset of the shared PDF fixture helpers"
)]
#[path = "../../pdf/src/test_pdf.rs"]
mod test_pdf;

#[cfg(feature = "compose")]
mod compose;

#[cfg(feature = "codecs")]
mod codec_report;

#[cfg(feature = "codecs")]
mod codec_revocation;

#[cfg(feature = "codecs")]
mod codecs;
