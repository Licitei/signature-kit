extern crate alloc;

#[path = "../../../crates/wasm/src/alloc_abi.rs"]
mod alloc_abi;
#[cfg(feature = "csv")]
mod csv;
#[cfg(feature = "der")]
mod der;
#[cfg(feature = "flate")]
mod flate;

use alloc_abi::Writer;

pub(crate) type Codes = Vec<&'static str>;

const MALFORMED: &str = "abi.MALFORMED_REQUEST";

pub(crate) fn malformed() -> Codes {
    vec![MALFORMED]
}

pub(crate) struct Cursor<'data>(&'data [u8]);

impl<'data> Cursor<'data> {
    pub(crate) fn u32(&mut self) -> Result<u32, Codes> {
        let (head, rest) = self.0.split_first_chunk().ok_or_else(malformed)?;
        self.0 = rest;
        Ok(u32::from_le_bytes(*head))
    }

    #[cfg(feature = "der")]
    pub(crate) fn i64(&mut self) -> Result<i64, Codes> {
        let (head, rest) = self.0.split_first_chunk().ok_or_else(malformed)?;
        self.0 = rest;
        Ok(i64::from_le_bytes(*head))
    }

    pub(crate) fn bytes(&mut self) -> Result<&'data [u8], Codes> {
        let len = self.u32()? as usize;
        self.0.split_off(..len).ok_or_else(malformed)
    }

    pub(crate) fn finish(&self) -> Result<(), Codes> {
        if self.0.is_empty() { Ok(()) } else { Err(malformed()) }
    }

    pub(crate) fn rest(mut self) -> Result<&'data [u8], Codes> {
        let bytes = self.bytes()?;
        self.finish()?;
        Ok(bytes)
    }
}

pub(crate) fn put_u32(out: &mut Writer, value: u32) {
    out.bytes(&value.to_le_bytes());
}

pub(crate) fn put_text(out: &mut Writer, bytes: &[u8]) {
    put_u32(out, bytes.len() as u32);
    out.bytes(bytes);
}

fn respond(run: impl FnOnce(&mut Writer) -> Result<(), Codes>) -> *mut u8 {
    let mut out = Writer::with_capacity(256);
    match run(&mut out) {
        Ok(()) => out.publish(0),
        Err(codes) => {
            let mut failure = Writer::with_capacity(64);
            for code in codes {
                put_text(&mut failure, code.as_bytes());
            }
            failure.publish(1)
        }
    }
}

macro_rules! entry {
    ($feature:literal, $name:ident, $module:ident) => {
        #[cfg(feature = $feature)]
        #[unsafe(no_mangle)]
        pub unsafe extern "C" fn $name(operation: u32, data: *const u8, len: usize) -> *mut u8 {
            if data.is_null() {
                return core::ptr::null_mut();
            }
            let request = unsafe { core::slice::from_raw_parts(data, len) };
            respond(|out| $module::run(operation, Cursor(request), out))
        }
    };
}

entry!("flate", flate_run, flate);
entry!("der", der_run, der);
entry!("csv", csv_run, csv);
