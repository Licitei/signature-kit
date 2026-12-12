#![forbid(unsafe_code)]
#![expect(
    clippy::pub_use,
    reason = "the crate exposes one flat API over private modules"
)]

extern crate alloc;

mod entity;
mod error;
mod opc;
mod scanner;
#[cfg(test)]
mod tests;

pub use entity::decode_entities;
pub use error::{XmlError, XmlErrorCode, XmlResult};
pub use opc::{
    OOXML_STRICT_OFFICE_DOCUMENT_REL, OOXML_TRANSITIONAL_OFFICE_DOCUMENT_REL, OpcContentTypes,
    OpcPackage, OpcRelationship, is_office_document_relationship, normalize_part_path,
    relationship_local_type, rels_path_for, resolve_relative_target,
};
pub use scanner::{
    QualifiedName, ScannedXml, XmlAttribute, XmlEvent, XmlHandler, XmlLimits, XmlScanner,
    attr_value, attr_value_raw, attr_value_with_prefix, scan_all,
};
