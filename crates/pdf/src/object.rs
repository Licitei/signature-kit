use alloc::rc::Rc;
use core::ops::Range;

use crate::failure::{Failure, Outcome};
use crate::gaps::IncompleteReason;
use crate::num::i64_to_f64;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
#[expect(
    clippy::arbitrary_source_item_ordering,
    reason = "derived Ord must compare the object number before the generation"
)]
pub struct ObjRef {
    pub number: u32,
    pub generation: u16,
}

#[expect(
    clippy::exhaustive_enums,
    reason = "PDF defines a fixed closed set and the redaction crate matches it exhaustively"
)]
#[derive(Clone, Debug, PartialEq)]
pub enum Object {
    Array(Vec<Self>),
    Bool(bool),
    Dict(Dict),
    Integer(i64),
    Name(Vec<u8>),
    Null,
    Real(f64),
    Ref(ObjRef),
    Stream(Stream),
    String(Vec<u8>),
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Dict {
    pub entries: Vec<(Vec<u8>, Object)>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Stream {
    pub data: Range<usize>,
    pub decrypted: Option<Rc<[u8]>>,
    pub dict: Dict,
}

impl Stream {
    pub(crate) fn encoded_bytes<'data>(&'data self, pdf: &'data [u8]) -> Outcome<&'data [u8]> {
        if let Some(bytes) = &self.decrypted {
            return Ok(bytes);
        }
        self.source_bytes(pdf)
    }

    pub(crate) fn source_bytes<'data>(&self, pdf: &'data [u8]) -> Outcome<&'data [u8]> {
        pdf.get(self.data.clone())
            .ok_or_else(|| Failure::invalid("stream data out of range"))
    }
}

impl Dict {
    #[inline(never)]
    #[must_use]
    pub fn get(&self, key: &[u8]) -> Option<&Object> {
        self.entries
            .iter()
            .find(|(name, _)| name.as_slice() == key)
            .map(|(_, value)| value)
    }

    pub fn insert(&mut self, key: &[u8], value: Object) {
        match self
            .entries
            .iter_mut()
            .find(|(name, _)| name.as_slice() == key)
        {
            Some(entry) => entry.1 = value,
            None => self.entries.push((key.to_vec(), value)),
        }
    }

    #[inline(never)]
    pub(crate) fn name(&self, key: &[u8]) -> Option<&[u8]> {
        self.get(key).and_then(Object::as_name)
    }
}

impl Object {
    #[must_use]
    pub fn as_array(&self) -> Option<&[Self]> {
        if let Self::Array(value) = self {
            Some(value)
        } else {
            None
        }
    }

    pub(crate) fn as_array_mut(&mut self) -> Option<&mut [Self]> {
        if let Self::Array(value) = self {
            Some(value)
        } else {
            None
        }
    }

    #[must_use]
    pub const fn as_dict(&self) -> Option<&Dict> {
        match self {
            Self::Dict(value) => Some(value),
            Self::Stream(stream) => Some(&stream.dict),
            Self::Null
            | Self::Bool(_)
            | Self::Integer(_)
            | Self::Real(_)
            | Self::Name(_)
            | Self::String(_)
            | Self::Array(_)
            | Self::Ref(_) => None,
        }
    }

    pub const fn as_dict_mut(&mut self) -> Option<&mut Dict> {
        match self {
            Self::Dict(value) => Some(value),
            Self::Stream(stream) => Some(&mut stream.dict),
            Self::Null
            | Self::Bool(_)
            | Self::Integer(_)
            | Self::Real(_)
            | Self::Name(_)
            | Self::String(_)
            | Self::Array(_)
            | Self::Ref(_) => None,
        }
    }

    #[must_use]
    pub const fn as_integer(&self) -> Option<i64> {
        if let Self::Integer(value) = self {
            Some(*value)
        } else {
            None
        }
    }

    #[must_use]
    pub fn as_name(&self) -> Option<&[u8]> {
        if let Self::Name(value) = self {
            Some(value)
        } else {
            None
        }
    }

    #[must_use]
    pub const fn as_number(&self) -> Option<f64> {
        match self {
            Self::Integer(value) => Some(i64_to_f64(*value)),
            Self::Real(value) => Some(*value),
            Self::Null
            | Self::Bool(_)
            | Self::Name(_)
            | Self::String(_)
            | Self::Array(_)
            | Self::Dict(_)
            | Self::Stream(_)
            | Self::Ref(_) => None,
        }
    }

    #[must_use]
    pub const fn as_reference(&self) -> Option<ObjRef> {
        if let Self::Ref(value) = self {
            Some(*value)
        } else {
            None
        }
    }

    #[must_use]
    pub const fn as_stream(&self) -> Option<&Stream> {
        if let Self::Stream(value) = self {
            Some(value)
        } else {
            None
        }
    }

    #[must_use]
    pub fn as_string(&self) -> Option<&[u8]> {
        if let Self::String(value) = self {
            Some(value)
        } else {
            None
        }
    }

    #[must_use]
    pub const fn is_ref(&self) -> bool {
        matches!(self, Self::Ref(_))
    }
}

pub trait Resolver {
    fn mark(&self, _reason: IncompleteReason) {}
    fn resolve(&self, object: &Object) -> Outcome<Rc<Object>>;
    fn stream_data(&self, stream: &Stream) -> Outcome<Vec<u8>>;
    fn stream_prefix(&self, stream: &Stream, _len: usize) -> Outcome<Vec<u8>> {
        self.stream_data(stream)
    }
}

#[expect(
    clippy::module_name_repetitions,
    reason = "the name states what the item describes at its call sites in other crates"
)]
pub fn object_numbers(object: Option<&Object>) -> Vec<f64> {
    object
        .and_then(Object::as_array)
        .map(|items| items.iter().filter_map(Object::as_number).collect())
        .unwrap_or_default()
}

pub(crate) fn numbers(resolver: &dyn Resolver, dict: &Dict, key: &[u8]) -> Vec<f64> {
    let found = dict.get(key).and_then(|value| resolver.resolve(value).ok());
    object_numbers(found.as_deref())
}
