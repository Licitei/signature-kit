#![forbid(unsafe_code)]

extern crate alloc;

mod font;
mod path;
pub mod redact;
mod view;

#[cfg(test)]
mod corpus;
#[cfg(test)]
#[expect(
    dead_code,
    unexpected_cfgs,
    reason = "the redaction tests use a subset of the shared PDF fixture helpers"
)]
#[path = "../../pdf/src/test_pdf.rs"]
mod test_pdf;
