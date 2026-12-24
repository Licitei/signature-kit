#![forbid(unsafe_code)]

extern crate alloc;

mod font;
mod path;
pub mod redact;
mod view;

#[cfg(test)]
mod corpus;
#[cfg(test)]
mod test_pdf;
