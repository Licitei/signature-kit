use core::convert::Infallible;
use core::marker::PhantomData;
use signature_kit_pdf_core::failure::Outcome;
use signature_kit_pdf_core::write::Composition;

#[derive(Debug, Default)]
pub(crate) struct Cache(());

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Index(Infallible);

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

impl Index {
    pub(crate) const fn get(&self) -> usize {
        match self.0 {}
    }
}

impl Photo {
    pub(crate) const fn source(&self) -> u32 {
        match self.0 {}
    }
}
