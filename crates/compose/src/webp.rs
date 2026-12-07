use signature_kit_pdf_core::failure::{Failure, Outcome};

use crate::photo::Raster;

#[derive(Debug)]
pub(crate) struct Header {
    pub(crate) alpha: bool,
    pub(crate) height: u32,
    pub(crate) width: u32,
}

#[derive(Debug)]
pub(crate) struct Decoded<'data> {
    pub(crate) exif: &'data [u8],
    pub(crate) icc: &'data [u8],
    pub(crate) raster: Raster,
}

pub(crate) fn header(_bytes: &[u8]) -> Outcome<Header> {
    Err(Failure::request("WebP decoding is not implemented"))
}

pub(crate) fn decode(bytes: &[u8]) -> Outcome<Decoded<'_>> {
    let _header = header(bytes)?;
    Err(Failure::request("WebP decoding is not implemented"))
}
