#![forbid(unsafe_code)]
#![expect(
    clippy::pub_use,
    reason = "the crate exposes one flat API over private modules"
)]

extern crate alloc;

mod error;
pub mod fuzzing;
mod mac;
mod node;
mod oid;
mod pbe;
mod pfx;
mod pkcs8;
#[cfg(test)]
mod tests;
mod types;

pub use error::{Error, ErrorCode, Operation};
pub use pfx::open;
pub use types::{MacMetadata, Metadata, Opened, Password};
