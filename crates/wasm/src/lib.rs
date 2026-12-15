#[cfg(any(feature = "pdf-abi", feature = "compose", feature = "codecs"))]
extern crate alloc;

#[cfg(feature = "pdf-abi")]
mod abi;

#[cfg(feature = "pdf-abi")]
mod slab;

#[cfg(feature = "pdf-abi")]
mod hash;

#[cfg(any(feature = "zip-abi", feature = "parsers"))]
mod zip;

#[cfg(feature = "parsers")]
mod parsers;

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

#[cfg(any(feature = "zip-abi", feature = "codecs", feature = "parsers"))]
fn read_le<const N: usize, T>(rest: &mut &[u8], decode: fn([u8; N]) -> T) -> Option<T> {
    let (bytes, tail) = rest.split_first_chunk()?;
    *rest = tail;
    Some(decode(*bytes))
}
