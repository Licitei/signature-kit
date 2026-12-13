#![forbid(unsafe_code)]
#![expect(
    clippy::pub_use,
    reason = "the crate exposes one flat API over private modules"
)]

mod error;
mod parse;
#[cfg(test)]
mod tests;
mod write;

pub use error::{CsvError, CsvErrorCode, CsvResult};
pub use parse::{
    CsvCellLookup, CsvDelimiter, CsvDiagnostic, CsvDiagnosticCode, CsvDocument, CsvOptions, CsvRow,
    parse_csv, parse_csv_bytes, parse_csv_bytes_with_options, parse_csv_with_options,
    sniff_delimiter,
};
pub use write::{CsvWriteFormat, push_escaped_field, write_csv, write_csv_bytes};
