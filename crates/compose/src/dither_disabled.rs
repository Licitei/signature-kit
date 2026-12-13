use core::convert::Infallible;

use crate::spec::Reader;

pub(crate) type Held = Art;

#[derive(Debug)]
pub(crate) struct Art(pub(crate) Infallible);

pub(crate) const fn parse(_reader: &mut Reader<'_>, _kind: u8) -> Option<Held> {
    None
}
