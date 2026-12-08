use signature_kit_der::{self as der, Oid, Reader, Tag, Tlv};

use crate::error::Error;
use crate::oids;
use crate::text::directory_text;

const ORDER: [(&[u8], &str); 6] = [
    (&oids::COMMON_NAME, "CN"),
    (&oids::ORGANIZATIONAL_UNIT, "OU"),
    (&oids::ORGANIZATION, "O"),
    (&oids::LOCALITY, "L"),
    (&oids::STATE, "ST"),
    (&oids::COUNTRY, "C"),
];

#[derive(Clone, Debug, Eq, PartialEq)]
#[non_exhaustive]
pub struct Attribute<'data> {
    pub oid: Oid<'data>,
    pub text: String,
    pub value: Tlv<'data>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
#[non_exhaustive]
pub struct Name<'data> {
    pub attributes: Vec<Attribute<'data>>,
    pub raw: &'data [u8],
}

#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub(crate) struct Fields {
    entries: Vec<(String, String)>,
}

impl<'data> Name<'data> {
    #[inline]
    #[must_use]
    pub fn display(&self) -> String {
        let mut fields = Fields::default();
        for attribute in &self.attributes {
            fields.insert(label(attribute.oid), attribute.text.clone());
        }
        fields.display()
    }

    #[inline]
    #[must_use]
    pub fn get(&self, oid: &[u8]) -> Option<&str> {
        self.attributes
            .iter()
            .rev()
            .find(|attribute| attribute.oid == *oid)
            .map(|attribute| attribute.text.as_str())
    }

    #[inline]
    #[must_use]
    pub const fn is_empty(&self) -> bool {
        self.attributes.is_empty()
    }

    /// # Errors
    ///
    /// Returns `X509_PARSE_FAILED` when `tlv` is not a `SEQUENCE OF SET OF AttributeTypeAndValue`.
    #[inline(never)]
    pub fn parse(tlv: Tlv<'data>) -> Result<Self, Error> {
        if !Tag::SEQUENCE.matches(tlv) {
            return Err(Error::x509("Name is not a SEQUENCE"));
        }
        let mut attributes = Vec::new();
        let mut rdns = Reader::children(tlv)?;
        while let Some(rdn) = rdns.next()? {
            if !Tag::SET.matches(rdn) {
                return Err(Error::x509("RelativeDistinguishedName is not a SET"));
            }
            let mut members = Reader::children(rdn)?;
            if members.is_empty() {
                return Err(Error::x509("RelativeDistinguishedName is empty"));
            }
            while let Some(member) = members.next()? {
                if !Tag::SEQUENCE.matches(member) {
                    return Err(Error::x509("AttributeTypeAndValue is not a SEQUENCE"));
                }
                let mut pair = Reader::children(member)?;
                let oid = der::oid(pair.expect(Tag::OID)?)?;
                let value = pair
                    .next()?
                    .ok_or(Error::x509("AttributeTypeAndValue has no value"))?;
                pair.finish()?;
                attributes.push(Attribute {
                    oid,
                    text: directory_text(value),
                    value,
                });
            }
        }
        Ok(Self {
            attributes,
            raw: tlv.raw(),
        })
    }
}

impl Fields {
    pub(crate) fn display(&self) -> String {
        let mut parts = Vec::new();
        for (_, short) in ORDER {
            if let Some(value) = self.value(short) {
                parts.push([short, "=", value].concat());
            }
        }
        for (key, value) in &self.entries {
            let ordered = ORDER.iter().any(|(_, short)| short == key);
            if !ordered && !value.is_empty() {
                parts.push([key.as_str(), "=", value.as_str()].concat());
            }
        }
        parts.join(", ")
    }

    pub(crate) fn insert(&mut self, key: String, value: String) {
        if let Some(entry) = self.entries.iter_mut().find(|(known, _)| *known == key) {
            entry.1 = value;
        } else {
            self.entries.push((key, value));
        }
    }

    pub(crate) fn value(&self, key: &str) -> Option<&str> {
        self.entries
            .iter()
            .find(|(known, _)| known == key)
            .map(|(_, value)| value.as_str())
            .filter(|value| !value.is_empty())
    }
}

pub(crate) fn label(oid: Oid<'_>) -> String {
    ORDER
        .iter()
        .find(|(encoded, _)| oid == **encoded)
        .map_or_else(|| oid.to_string(), |(_, short)| (*short).to_owned())
}
