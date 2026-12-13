use crate::error::{XmlError, XmlErrorCode, XmlResult};
use crate::scanner::{XmlEvent, XmlLimits, XmlScanner, attr_value};
use core::str;
use signature_kit_zip::{ZipArchive, ZipLimits};

const CONTENT_TYPES_PART: &str = "[Content_Types].xml";
const ROOT_RELS_PART: &str = "_rels/.rels";
const UTF8_BOM_BYTES: [u8; 3] = [0xEF, 0xBB, 0xBF];

pub const OOXML_STRICT_OFFICE_DOCUMENT_REL: &str =
    "http://purl.oclc.org/ooxml/officeDocument/relationships/officeDocument";
pub const OOXML_TRANSITIONAL_OFFICE_DOCUMENT_REL: &str =
    "http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument";

#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct OpcContentTypes {
    defaults: Vec<(String, String)>,
    overrides: Vec<(String, String)>,
}

#[derive(Clone, Debug)]
pub struct OpcPackage<'data> {
    archive: ZipArchive<'data>,
    content_types: OpcContentTypes,
    root_rels: Vec<OpcRelationship>,
    xml_limits: XmlLimits,
}

#[derive(Clone, Debug, Eq, PartialEq)]
#[expect(
    clippy::exhaustive_structs,
    reason = "plain OPC relationship record with explicit public fields"
)]
pub struct OpcRelationship {
    pub id: String,
    pub is_external: bool,
    pub rel_type: String,
    pub target: String,
    pub target_path: Option<String>,
}

impl OpcContentTypes {
    #[inline]
    #[must_use]
    pub fn content_type_for(&self, part_path: &str) -> Option<&str> {
        let normalized = normalize_part_path(part_path);
        for (part, content_type) in &self.overrides {
            if part.eq_ignore_ascii_case(&normalized) {
                return Some(content_type.as_str());
            }
        }
        let extension = extension_of(&normalized)?;
        for (ext, content_type) in &self.defaults {
            if ext.eq_ignore_ascii_case(extension) {
                return Some(content_type.as_str());
            }
        }
        None
    }

    #[inline]
    #[must_use]
    pub fn defaults(&self) -> &[(String, String)] {
        &self.defaults
    }

    #[inline]
    #[must_use]
    pub fn overrides(&self) -> &[(String, String)] {
        &self.overrides
    }
}

impl OpcRelationship {
    #[inline]
    #[must_use]
    pub fn rel_type_local(&self) -> &str {
        relationship_local_type(&self.rel_type)
    }
}

impl<'data> OpcPackage<'data> {
    #[inline]
    #[must_use]
    pub const fn archive(&self) -> &ZipArchive<'data> {
        &self.archive
    }

    #[inline]
    #[must_use]
    pub fn content_type(&self, part_path: &str) -> Option<&str> {
        self.content_types.content_type_for(part_path)
    }

    #[inline]
    #[must_use]
    pub const fn content_types(&self) -> &OpcContentTypes {
        &self.content_types
    }

    fn find_entry_index(&self, part_path: &str) -> Option<usize> {
        find_archive_entry_index(&self.archive, part_path)
    }

    #[inline]
    #[must_use]
    pub fn has_part(&self, part_path: &str) -> bool {
        self.find_entry_index(part_path).is_some()
    }

    #[expect(
        clippy::missing_errors_doc,
        clippy::missing_inline_in_public_items,
        reason = "internal crate error contract is XmlResult"
    )]
    pub fn main_document_part(&self) -> XmlResult<String> {
        for rel in &self.root_rels {
            if is_office_document_relationship(&rel.rel_type)
                && !rel.is_external
                && let Some(target_path) = &rel.target_path
                && self.has_part(target_path)
            {
                return Ok(target_path.clone());
            }
        }
        Err(XmlError::new(
            XmlErrorCode::MissingRelationship,
            "missing officeDocument relationship in _rels/.rels",
        ))
    }

    #[expect(
        clippy::missing_errors_doc,
        clippy::missing_inline_in_public_items,
        reason = "internal crate error contract is XmlResult"
    )]
    pub fn open(bytes: &'data [u8]) -> XmlResult<Self> {
        Self::open_with_limits(bytes, ZipLimits::default(), XmlLimits::default())
    }

    #[expect(
        clippy::missing_errors_doc,
        clippy::missing_inline_in_public_items,
        reason = "internal crate error contract is XmlResult"
    )]
    pub fn open_with_limits(
        bytes: &'data [u8],
        zip_limits: ZipLimits,
        xml_limits: XmlLimits,
    ) -> XmlResult<Self> {
        let archive = ZipArchive::open(bytes, zip_limits)?;
        let content_types =
            if let Some(raw_ct) = try_read_archive_part(&archive, CONTENT_TYPES_PART)? {
                parse_content_types(&raw_ct, xml_limits)?
            } else {
                OpcContentTypes::default()
            };
        let root_rels = if let Some(raw_rels) = try_read_archive_part(&archive, ROOT_RELS_PART)? {
            parse_relationships(&raw_rels, "", xml_limits)?
        } else {
            Vec::new()
        };
        Ok(Self {
            archive,
            content_types,
            root_rels,
            xml_limits,
        })
    }

    #[expect(
        clippy::missing_errors_doc,
        clippy::missing_inline_in_public_items,
        reason = "internal crate error contract is XmlResult"
    )]
    pub fn part_relationships(&self, part_path: &str) -> XmlResult<Vec<OpcRelationship>> {
        let rels_part = rels_path_for(part_path);
        let Some(raw) = self.try_read_part(&rels_part)? else {
            return Ok(Vec::new());
        };
        parse_relationships(&raw, part_path, self.xml_limits)
    }

    #[expect(
        clippy::missing_errors_doc,
        clippy::missing_inline_in_public_items,
        reason = "internal crate error contract is XmlResult"
    )]
    pub fn read_part(&self, part_path: &str) -> XmlResult<Vec<u8>> {
        let Some(bytes) = self.try_read_part(part_path)? else {
            return Err(XmlError::new(
                XmlErrorCode::MissingPart,
                "OPC package part not found",
            ));
        };
        Ok(bytes)
    }

    #[expect(
        clippy::missing_errors_doc,
        clippy::missing_inline_in_public_items,
        reason = "internal crate error contract is XmlResult"
    )]
    pub fn read_part_utf8(&self, part_path: &str) -> XmlResult<String> {
        let raw = self.read_part(part_path)?;
        bytes_to_utf8_string(&raw)
    }

    #[inline]
    #[must_use]
    pub fn root_relationships(&self) -> &[OpcRelationship] {
        &self.root_rels
    }

    #[expect(
        clippy::missing_errors_doc,
        clippy::missing_inline_in_public_items,
        reason = "internal crate error contract is XmlResult"
    )]
    pub fn try_read_part(&self, part_path: &str) -> XmlResult<Option<Vec<u8>>> {
        try_read_archive_part(&self.archive, part_path)
    }

    #[expect(
        clippy::missing_errors_doc,
        clippy::missing_inline_in_public_items,
        reason = "internal crate error contract is XmlResult"
    )]
    pub fn try_read_part_utf8(&self, part_path: &str) -> XmlResult<Option<String>> {
        let Some(raw) = self.try_read_part(part_path)? else {
            return Ok(None);
        };
        bytes_to_utf8_string(&raw).map(Some)
    }

    #[inline]
    #[must_use]
    pub const fn xml_limits(&self) -> XmlLimits {
        self.xml_limits
    }
}

fn bytes_to_utf8_string(raw: &[u8]) -> XmlResult<String> {
    let stripped = raw.strip_prefix(&UTF8_BOM_BYTES).unwrap_or(raw);
    let text = str::from_utf8(stripped)
        .map_err(|_utf8| XmlError::new(XmlErrorCode::InvalidUtf8, "invalid UTF-8 in OPC part"))?;
    Ok(text.to_owned())
}

fn extension_of(path: &str) -> Option<&str> {
    let file_name = path
        .rsplit_once('/')
        .map_or(path, |(_, name_part)| name_part);
    let (_, ext) = file_name.rsplit_once('.')?;
    if ext.is_empty() { None } else { Some(ext) }
}

fn find_archive_entry_index(archive: &ZipArchive<'_>, part_path: &str) -> Option<usize> {
    let normalized = normalize_part_path(part_path);
    if let Some((index, _)) = archive.entry_by_name(&normalized) {
        return Some(index);
    }
    for (index, entry) in archive.entries().iter().enumerate() {
        if entry.name().eq_ignore_ascii_case(&normalized) {
            return Some(index);
        }
    }
    None
}

#[inline]
#[must_use]
pub fn is_office_document_relationship(rel_type: &str) -> bool {
    rel_type == OOXML_TRANSITIONAL_OFFICE_DOCUMENT_REL
        || rel_type == OOXML_STRICT_OFFICE_DOCUMENT_REL
        || rel_type.ends_with("/relationships/officeDocument")
}

#[must_use]
#[expect(
    clippy::missing_inline_in_public_items,
    reason = "normalizes OPC part paths with segment collapsing"
)]
pub fn normalize_part_path(raw: &str) -> String {
    let mut segments: Vec<&str> = Vec::new();
    for segment in raw.split(['/', '\\']) {
        if segment.is_empty() || segment == "." {
            continue;
        }
        if segment == ".." {
            let _popped = segments.pop();
        } else {
            segments.push(segment);
        }
    }
    let mut out = String::new();
    for (index, segment) in segments.iter().enumerate() {
        if index > 0 {
            out.push('/');
        }
        out.push_str(segment);
    }
    out
}

fn parse_content_types(raw: &[u8], limits: XmlLimits) -> XmlResult<OpcContentTypes> {
    let mut scanner = XmlScanner::from_bytes(raw, limits)?;
    let mut result = OpcContentTypes::default();
    while let Some(event) = scanner.next_event()? {
        let (name, attrs) = match event {
            XmlEvent::StartElement { attributes, name }
            | XmlEvent::EmptyElement { attributes, name } => (name, attributes),
            XmlEvent::CData(_) | XmlEvent::EndElement { .. } | XmlEvent::Text(_) => continue,
        };
        if name.local == "Default"
            && let (Some(ext), Some(ct)) = (
                attr_value(&attrs, "Extension"),
                attr_value(&attrs, "ContentType"),
            )
        {
            result.defaults.push((ext.into_owned(), ct.into_owned()));
        } else if name.local == "Override"
            && let (Some(part), Some(ct)) = (
                attr_value(&attrs, "PartName"),
                attr_value(&attrs, "ContentType"),
            )
        {
            result
                .overrides
                .push((normalize_part_path(part.as_ref()), ct.into_owned()));
        }
    }
    Ok(result)
}

fn parse_relationships(
    raw: &[u8],
    owner_part: &str,
    limits: XmlLimits,
) -> XmlResult<Vec<OpcRelationship>> {
    let mut scanner = XmlScanner::from_bytes(raw, limits)?;
    let mut rels = Vec::new();
    while let Some(event) = scanner.next_event()? {
        let (name, attrs) = match event {
            XmlEvent::StartElement { attributes, name }
            | XmlEvent::EmptyElement { attributes, name } => (name, attributes),
            XmlEvent::CData(_) | XmlEvent::EndElement { .. } | XmlEvent::Text(_) => continue,
        };
        if name.local != "Relationship" {
            continue;
        }
        let Some(id) = attr_value(&attrs, "Id") else {
            continue;
        };
        let Some(rel_type) = attr_value(&attrs, "Type") else {
            continue;
        };
        let Some(target) = attr_value(&attrs, "Target") else {
            continue;
        };
        let is_external = attr_value(&attrs, "TargetMode")
            .is_some_and(|mode| mode.as_ref().eq_ignore_ascii_case("External"));
        let target_path = if is_external {
            None
        } else {
            Some(resolve_relative_target(owner_part, target.as_ref()))
        };
        rels.push(OpcRelationship {
            id: id.into_owned(),
            is_external,
            rel_type: rel_type.into_owned(),
            target: target.into_owned(),
            target_path,
        });
    }
    Ok(rels)
}

#[inline]
#[must_use]
pub fn relationship_local_type(rel_type: &str) -> &str {
    rel_type.rsplit_once('/').map_or(rel_type, |(_, tail)| tail)
}

#[must_use]
#[expect(
    clippy::missing_inline_in_public_items,
    reason = "constructs the OPC .rels companion path"
)]
pub fn rels_path_for(part_path: &str) -> String {
    let normalized = normalize_part_path(part_path);
    if normalized.is_empty() {
        return ROOT_RELS_PART.to_owned();
    }
    let mut out = String::with_capacity(normalized.len().saturating_add(12));
    if let Some((dir, file)) = normalized.rsplit_once('/') {
        out.push_str(dir);
        out.push_str("/_rels/");
        out.push_str(file);
    } else {
        out.push_str("_rels/");
        out.push_str(&normalized);
    }
    out.push_str(".rels");
    out
}

#[must_use]
#[expect(
    clippy::missing_inline_in_public_items,
    reason = "resolves relative and root-relative OPC relationship targets"
)]
pub fn resolve_relative_target(base_part: &str, target: &str) -> String {
    if target.starts_with('/') || target.starts_with('\\') {
        return normalize_part_path(target);
    }
    let normalized_base = normalize_part_path(base_part);
    let base_dir = normalized_base.rsplit_once('/').map_or("", |(dir, _)| dir);
    if base_dir.is_empty() {
        return normalize_part_path(target);
    }
    let mut combined = String::with_capacity(
        base_dir
            .len()
            .saturating_add(target.len())
            .saturating_add(1),
    );
    combined.push_str(base_dir);
    combined.push('/');
    combined.push_str(target);
    normalize_part_path(&combined)
}

fn try_read_archive_part(archive: &ZipArchive<'_>, part_path: &str) -> XmlResult<Option<Vec<u8>>> {
    let Some(index) = find_archive_entry_index(archive, part_path) else {
        return Ok(None);
    };
    let bytes = archive.read_entry(index)?;
    Ok(Some(bytes))
}
