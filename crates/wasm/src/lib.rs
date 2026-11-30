#[cfg(any(feature = "signing", feature = "compose"))]
extern crate alloc;

#[cfg(feature = "signing")]
mod abi;

#[cfg(feature = "signing")]
mod hash;

#[cfg(feature = "signing")]
#[cfg(test)]
#[expect(
    dead_code,
    reason = "the ABI tests use a subset of the shared PDF fixture helpers"
)]
#[path = "../../pdf/src/test_pdf.rs"]
mod test_pdf;

#[cfg(feature = "compose")]
mod compose;
