use core::convert::Infallible;
use core::iter;
use core::marker::PhantomData;
use signature_kit_pdf_core::failure::Outcome;
use signature_kit_pdf_core::write::Composition;

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Index(Infallible);

#[derive(Debug, Default)]
pub(crate) struct Painter<'data>(PhantomData<&'data ()>);

impl Index {
    pub(crate) const fn get(&self) -> usize {
        match self.0 {}
    }
}

impl Painter<'_> {
    #[expect(
        clippy::unused_self,
        reason = "mirrors the photo painter that the photo feature provides"
    )]
    pub(crate) fn objects(&self) -> impl Iterator<Item = u32> {
        iter::empty()
    }

    #[expect(
        clippy::unused_self,
        clippy::needless_pass_by_ref_mut,
        reason = "mirrors the photo painter that the photo feature provides"
    )]
    pub(crate) const fn paint(
        &mut self,
        _pdf: &mut Composition,
        index: &Index,
        _area: [f64; 2],
    ) -> Outcome<(u32, [f64; 2])> {
        match index.0 {}
    }
}
