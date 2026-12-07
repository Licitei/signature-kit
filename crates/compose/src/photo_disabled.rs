use core::convert::Infallible;
use core::marker::PhantomData;
use signature_kit_pdf_core::failure::{Failure, Outcome};
use signature_kit_pdf_core::write::Composition;

use crate::spec::Reader;

#[derive(Debug, Default)]
pub(crate) struct Cache(());

#[derive(Debug)]
pub(crate) struct Photo(Infallible);

#[derive(Debug)]
pub(crate) struct Source<'data>(Infallible, PhantomData<&'data ()>);

impl Cache {
    #[expect(
        clippy::unused_self,
        clippy::needless_pass_by_ref_mut,
        reason = "mirrors the photo cache that the photo feature provides"
    )]
    pub(crate) const fn placed(
        &mut self,
        _pdf: &mut Composition,
        _key: usize,
        source: &Source<'_>,
        _photo: &Photo,
        _area: [f64; 2],
    ) -> Outcome<(u32, [f64; 2])> {
        match source.0 {}
    }
}

impl Photo {
    pub(crate) const fn source(&self) -> u32 {
        match self.0 {}
    }
}

impl<'data> Source<'data> {
    pub(crate) fn probe(_bytes: &'data [u8]) -> Outcome<Self> {
        Err(Failure::request(
            "Photos need the compose engine built with the photo feature",
        ))
    }

    pub(crate) const fn size(&self) -> [u32; 2] {
        match self.0 {}
    }
}

pub(crate) const fn parse(_reader: &mut Reader<'_>) -> Option<Photo> {
    None
}
