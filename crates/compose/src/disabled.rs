use core::convert::Infallible;
use core::marker::PhantomData;
use signature_kit_pdf_core::write::Composition;

use crate::layout::Area;

#[derive(Debug)]
pub(crate) struct Graphic<'data>(Infallible, PhantomData<&'data ()>);

#[derive(Clone, Debug)]
pub(crate) struct Vector(Infallible);

pub(crate) type SharedVector = Vector;

pub(crate) const fn form(_pdf: &mut Composition, vector: &Vector) -> u32 {
    match vector.0 {}
}

pub(crate) const fn key(vector: &Vector) -> usize {
    match vector.0 {}
}

pub(crate) const fn parse(_payload: &[u8]) -> Option<Graphic<'_>> {
    None
}

pub(crate) const fn place(
    _out: &mut String,
    _page_height: f64,
    _area: Area,
    vector: &Vector,
    _name: usize,
) {
    match vector.0 {}
}
