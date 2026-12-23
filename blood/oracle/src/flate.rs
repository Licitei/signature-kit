use crate::alloc_abi::Writer;
use crate::{Codes, Cursor, malformed};
use signature_kit_flate::{self as flate, FlateError, FlateErrorKind};

fn refused(error: FlateError) -> Codes {
    let code = match error.kind() {
        FlateErrorKind::InvalidData => "flate.INVALID_DATA",
        FlateErrorKind::LimitExceeded => "flate.LIMIT_EXCEEDED",
        _ => "flate.UNKNOWN",
    };
    vec![code, error.message()]
}

pub(crate) fn run(operation: u32, mut input: Cursor<'_>, out: &mut Writer) -> Result<(), Codes> {
    let limit = input.u32()? as usize;
    let data = input.rest()?;
    let bytes = match operation {
        1 => flate::inflate_raw(data, limit).map_err(refused)?,
        2 => flate::inflate_zlib(data, limit).map_err(refused)?,
        3 => flate::inflate_zlib_prefix(data, limit).map_err(refused)?,
        4 => flate::zlib_compress(data),
        5 => flate::zlib_compress_best(data),
        6 => flate::deflate_raw(data),
        _ => return Err(malformed()),
    };
    out.bytes(&bytes);
    Ok(())
}
