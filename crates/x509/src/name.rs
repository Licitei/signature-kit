use signature_kit_der::{self as der, Class, Form, Oid, Reader, Tag, Tlv, Writer};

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
    /// The normalized form that [`Name::matches`] compares.
    pub canonical: Vec<u8>,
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
        self.fields().display()
    }

    pub(crate) fn fields(&self) -> Fields {
        let mut fields = Fields::default();
        for attribute in &self.attributes {
            fields.insert(label(attribute.oid), attribute.text.clone());
        }
        fields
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

    /// Compares names with a subset of RFC 5280 section 7.1: RDN by RDN, ignoring the string type,
    /// the case of ASCII and Latin-1 letters, and insignificant ASCII spaces. There is no Unicode
    /// normalization, and values that are not valid text only match byte for byte.
    #[inline]
    #[must_use]
    pub fn matches(&self, other: &Name<'_>) -> bool {
        self.canonical == other.canonical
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
        let mut canonical = Writer::new();
        let mut rdns = Reader::children(tlv)?;
        while let Some(rdn) = rdns.next()? {
            if !Tag::SET.matches(rdn) {
                return Err(Error::x509("RelativeDistinguishedName is not a SET"));
            }
            let mut members = Reader::children(rdn)?;
            if members.is_empty() {
                return Err(Error::x509("RelativeDistinguishedName is empty"));
            }
            let start = attributes.len();
            while let Some(member) = members.next()? {
                let (oid, found) = der::oid_and_value(member)?;
                let value = found.ok_or(Error::x509("AttributeTypeAndValue has no value"))?;
                attributes.push(Attribute {
                    oid,
                    text: directory_text(value),
                    value,
                });
            }
            canonical.set(|set| {
                for attribute in attributes.get(start..).unwrap_or_default() {
                    write_canonical(set, attribute);
                }
            });
        }
        Ok(Self {
            attributes,
            canonical: canonical.finish(),
            raw: tlv.raw(),
        })
    }
}

impl Fields {
    pub(crate) fn display(&self) -> String {
        let mut parts = Vec::new();
        for (_, short) in ORDER {
            if let Some(value) = self.value(short) {
                parts.push(pair(short, "=", value));
            }
        }
        for (key, value) in &self.entries {
            let ordered = ORDER.iter().any(|(_, short)| short == key);
            if !ordered && !value.is_empty() {
                parts.push(pair(key, "=", value));
            }
        }
        joined(&parts, ", ")
    }

    fn insert(&mut self, key: String, value: String) {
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

fn folded(text: &str) -> Vec<u8> {
    let mut found = Vec::new();
    let mut spaced = false;
    for byte in text.bytes() {
        if byte.is_ascii_whitespace() {
            spaced = !found.is_empty();
        } else {
            if spaced {
                found.push(b' ');
            }
            spaced = false;
            let accented = found.last() == Some(&0xc3) && matches!(byte, 0x80..=0x96 | 0x98..=0x9e);
            found.push(if accented {
                byte | 0x20
            } else {
                byte.to_ascii_lowercase()
            });
        }
    }
    found
}

fn write_canonical(writer: &mut Writer, attribute: &Attribute<'_>) {
    let value = attribute.value;
    let textual = value.class() == Class::Universal
        && value.form() == Form::Primitive
        && matches!(value.number(), 12 | 19 | 20 | 22 | 26 | 28 | 30)
        && attribute
            .text
            .chars()
            .all(|found| found != char::REPLACEMENT_CHARACTER);
    writer.sequence(|pair| {
        pair.oid(attribute.oid.as_bytes());
        if textual {
            pair.primitive(Tag::UTF8_STRING, &folded(&attribute.text));
        } else {
            pair.raw(value.raw());
        }
    });
}

pub(crate) fn joined(parts: &[String], separator: &str) -> String {
    let mut text = String::new();
    for (index, part) in parts.iter().enumerate() {
        if index != 0 {
            text.push_str(separator);
        }
        text.push_str(part);
    }
    text
}

pub(crate) fn pair(left: &str, separator: &str, right: &str) -> String {
    let mut text = left.to_owned();
    text.push_str(separator);
    text.push_str(right);
    text
}

fn label(oid: Oid<'_>) -> String {
    ORDER
        .iter()
        .find(|(encoded, _)| oid == **encoded)
        .map_or_else(|| oid.to_string(), |(_, short)| (*short).to_owned())
}
