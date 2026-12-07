use core::convert::Infallible;
use core::marker::PhantomData;

#[derive(Debug)]
pub(crate) struct Graphic<'data>(Infallible, PhantomData<&'data ()>);

pub(crate) const fn parse(_payload: &[u8]) -> Option<Graphic<'_>> {
    None
}
