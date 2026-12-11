#![forbid(unsafe_code)]
#![expect(
    clippy::pub_use,
    reason = "the crate exposes one flat API over private modules"
)]

extern crate alloc;

mod error;
mod model;
mod parse;
#[cfg(test)]
mod tests;

pub use error::{DocxError, DocxErrorCode, DocxResult};
pub use model::{
    DocxBlock, DocxDocument, DocxHyperlink, DocxParagraph, DocxTable, DocxTableCell, DocxTableRow,
};
pub use parse::{parse_docx, parse_docx_with_limits};
