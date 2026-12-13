#![forbid(unsafe_code)]
#![expect(
    clippy::pub_use,
    reason = "the crate exposes one flat API over private modules"
)]

extern crate alloc;

mod date;
mod error;
mod model;
mod parse;
#[cfg(test)]
mod tests;
mod write;

pub use error::{XlsxError, XlsxErrorCode, XlsxResult};
pub use model::{
    XlsxCell, XlsxCellLookup, XlsxCellValue, XlsxDiagnostic, XlsxDiagnosticCode, XlsxMergedRange,
    XlsxRow, XlsxSheet, XlsxWorkbook,
};
pub use parse::{parse_xlsx, parse_xlsx_with_limits};
pub use signature_kit_xml::XmlLimits;
pub use write::write_xlsx;
