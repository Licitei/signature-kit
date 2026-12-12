use crate::entity::decode_entities;
use crate::error::{XmlError, XmlErrorCode, XmlResult};
use alloc::borrow::Cow;
use core::str;

const UTF8_BOM_BYTES: [u8; 3] = [0xEF, 0xBB, 0xBF];

#[derive(Clone, Debug, Eq, PartialEq)]
#[expect(
    clippy::exhaustive_enums,
    reason = "closed set of pull-scanner XML events for exhaustive matching"
)]
pub enum XmlEvent<'data> {
    CData(&'data str),
    EmptyElement {
        attributes: Vec<XmlAttribute<'data>>,
        name: QualifiedName<'data>,
    },
    EndElement {
        name: QualifiedName<'data>,
    },
    StartElement {
        attributes: Vec<XmlAttribute<'data>>,
        name: QualifiedName<'data>,
    },
    Text(&'data str),
}

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
#[expect(
    clippy::exhaustive_structs,
    reason = "plain parsed qualified XML name with explicit fields"
)]
pub struct QualifiedName<'data> {
    pub local: &'data str,
    pub prefix: Option<&'data str>,
    pub raw: &'data str,
}

#[derive(Clone, Debug, Eq, PartialEq)]
#[expect(
    clippy::exhaustive_structs,
    reason = "plain scan output container with events and truncation flag"
)]
pub struct ScannedXml<'data> {
    pub events: Vec<XmlEvent<'data>>,
    pub truncated: bool,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[expect(
    clippy::exhaustive_structs,
    reason = "plain parsed XML attribute with name and raw value slice"
)]
pub struct XmlAttribute<'data> {
    pub name: QualifiedName<'data>,
    pub raw_value: &'data str,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[expect(
    clippy::exhaustive_structs,
    reason = "plain limits configuration struct with explicit fields and Default"
)]
pub struct XmlLimits {
    pub max_attributes_per_tag: usize,
    pub max_bytes: usize,
    pub max_depth: usize,
    pub max_token_bytes: usize,
}

#[derive(Clone, Debug)]
pub struct XmlScanner<'data> {
    bytes: &'data [u8],
    cursor: usize,
    depth: usize,
    input: &'data str,
    limits: XmlLimits,
    truncated: bool,
}

enum TagKind {
    Empty,
    Start,
}

pub trait XmlHandler {
    fn handle_empty_element(&mut self, local: &str, attrs: &[XmlAttribute<'_>]);
    fn handle_end_element(&mut self, local: &str);
    fn handle_start_element(&mut self, local: &str, attrs: &[XmlAttribute<'_>]);
    fn handle_text(&mut self, text: &str);

    #[inline]
    fn on_event(&mut self, event: XmlEvent<'_>) {
        match event {
            XmlEvent::StartElement { attributes, name } => {
                self.handle_start_element(name.local, &attributes);
            }
            XmlEvent::EmptyElement { attributes, name } => {
                self.handle_empty_element(name.local, &attributes);
            }
            XmlEvent::EndElement { name } => {
                self.handle_end_element(name.local);
            }
            XmlEvent::Text(raw_text) => {
                let decoded = decode_entities(raw_text);
                self.handle_text(decoded.as_ref());
            }
            XmlEvent::CData(raw_text) => {
                self.handle_text(raw_text);
            }
        }
    }
}

impl<'data> QualifiedName<'data> {
    #[inline]
    #[must_use]
    pub fn parse(raw: &'data str) -> Self {
        if let Some(colon_pos) = find_byte(raw.as_bytes(), 0, b':') {
            let prefix = raw.get(..colon_pos).unwrap_or_default();
            let local = raw.get(colon_pos.saturating_add(1)..).unwrap_or_default();
            if !prefix.is_empty() && !local.is_empty() {
                return Self {
                    local,
                    prefix: Some(prefix),
                    raw,
                };
            }
        }
        Self {
            local: raw,
            prefix: None,
            raw,
        }
    }
}

impl<'data> XmlAttribute<'data> {
    #[inline]
    #[must_use]
    pub fn decode_value(&self) -> Cow<'data, str> {
        decode_entities(self.raw_value)
    }
}

impl Default for XmlLimits {
    #[inline]
    fn default() -> Self {
        Self {
            max_attributes_per_tag: 256,
            max_bytes: 64_usize.saturating_mul(1024).saturating_mul(1024),
            max_depth: 256,
            max_token_bytes: 16_usize.saturating_mul(1024).saturating_mul(1024),
        }
    }
}

impl<'data> XmlScanner<'data> {
    const fn check_token_len(&self, start: usize, end: usize) -> XmlResult<()> {
        if end.saturating_sub(start) > self.limits.max_token_bytes {
            return Err(XmlError::with_offset(
                XmlErrorCode::DocumentTooLarge,
                "xml token exceeds limit",
                start,
            ));
        }
        Ok(())
    }

    #[inline]
    #[must_use]
    pub const fn depth(&self) -> usize {
        self.depth
    }

    #[expect(
        clippy::missing_errors_doc,
        clippy::missing_inline_in_public_items,
        reason = "internal crate error contract is XmlResult"
    )]
    pub fn from_bytes(bytes: &'data [u8], limits: XmlLimits) -> XmlResult<Self> {
        if bytes.len() > limits.max_bytes {
            return Err(XmlError::new(
                XmlErrorCode::DocumentTooLarge,
                "xml document exceeds size limit",
            ));
        }
        let stripped = bytes.strip_prefix(&UTF8_BOM_BYTES).unwrap_or(bytes);
        let text = str::from_utf8(stripped)
            .map_err(|_utf8| XmlError::new(XmlErrorCode::InvalidUtf8, "invalid UTF-8 in XML"))?;
        Self::new(text, limits)
    }

    #[inline]
    #[must_use]
    pub const fn is_truncated(&self) -> bool {
        self.truncated
    }

    const fn mark_truncated(&mut self) -> Option<XmlEvent<'data>> {
        self.truncated = true;
        self.cursor = self.bytes.len();
        None
    }

    #[expect(
        clippy::missing_errors_doc,
        clippy::missing_inline_in_public_items,
        reason = "internal crate error contract is XmlResult"
    )]
    pub fn new(input: &'data str, limits: XmlLimits) -> XmlResult<Self> {
        if input.len() > limits.max_bytes {
            return Err(XmlError::new(
                XmlErrorCode::DocumentTooLarge,
                "xml document exceeds size limit",
            ));
        }
        let cleaned = input.strip_prefix('\u{FEFF}').unwrap_or(input);
        Ok(Self {
            bytes: cleaned.as_bytes(),
            cursor: 0,
            depth: 0,
            input: cleaned,
            limits,
            truncated: false,
        })
    }

    #[expect(
        clippy::missing_errors_doc,
        clippy::missing_inline_in_public_items,
        reason = "internal crate error contract is XmlResult"
    )]
    pub fn next_event(&mut self) -> XmlResult<Option<XmlEvent<'data>>> {
        loop {
            if self.cursor >= self.bytes.len() {
                if self.depth > 0 {
                    self.truncated = true;
                }
                return Ok(None);
            }

            if self.bytes.get(self.cursor).copied() == Some(b'<') {
                if let Some(event) = self.scan_markup()? {
                    return Ok(Some(event));
                }
                if self.truncated {
                    return Ok(None);
                }
            } else {
                let start = self.cursor;
                let end = find_byte(self.bytes, start, b'<').unwrap_or(self.bytes.len());
                self.check_token_len(start, end)?;
                self.cursor = end;
                if let Some(text) = self.input.get(start..end)
                    && !text.is_empty()
                {
                    return Ok(Some(XmlEvent::Text(text)));
                }
            }
        }
    }

    fn scan_attributes(&mut self) -> XmlResult<Option<(Vec<XmlAttribute<'data>>, TagKind)>> {
        let mut attrs = Vec::new();
        loop {
            self.skip_ascii_whitespace();
            let Some(&next_byte) = self.bytes.get(self.cursor) else {
                self.truncated = true;
                self.cursor = self.bytes.len();
                return Ok(None);
            };
            if next_byte == b'>' {
                self.cursor = self.cursor.saturating_add(1);
                return Ok(Some((attrs, TagKind::Start)));
            }
            if next_byte == b'/' {
                let close_pos = self.cursor.saturating_add(1);
                match self.bytes.get(close_pos).copied() {
                    Some(b'>') => {
                        self.cursor = close_pos.saturating_add(1);
                        return Ok(Some((attrs, TagKind::Empty)));
                    }
                    None => {
                        self.truncated = true;
                        self.cursor = self.bytes.len();
                        return Ok(None);
                    }
                    Some(_) => {
                        return Err(XmlError::with_offset(
                            XmlErrorCode::MalformedTag,
                            "expected '>' after '/' in empty element",
                            self.cursor,
                        ));
                    }
                }
            }

            if attrs.len() >= self.limits.max_attributes_per_tag {
                return Err(XmlError::with_offset(
                    XmlErrorCode::MaxAttributesExceeded,
                    "element exceeds attribute limit",
                    self.cursor,
                ));
            }

            let Some(attr_name_raw) = self.scan_name() else {
                if self.cursor >= self.bytes.len() {
                    self.truncated = true;
                    return Ok(None);
                }
                return Err(XmlError::with_offset(
                    XmlErrorCode::InvalidAttribute,
                    "invalid XML attribute name",
                    self.cursor,
                ));
            };

            self.skip_ascii_whitespace();
            match self.bytes.get(self.cursor).copied() {
                Some(b'=') => {
                    self.cursor = self.cursor.saturating_add(1);
                }
                None => {
                    self.truncated = true;
                    return Ok(None);
                }
                Some(_) => {
                    return Err(XmlError::with_offset(
                        XmlErrorCode::InvalidAttribute,
                        "expected '=' after attribute name",
                        self.cursor,
                    ));
                }
            }

            self.skip_ascii_whitespace();
            let Some(quote) = self.bytes.get(self.cursor).copied() else {
                self.truncated = true;
                return Ok(None);
            };
            if quote != b'"' && quote != b'\'' {
                return Err(XmlError::with_offset(
                    XmlErrorCode::InvalidAttribute,
                    "attribute value must be quoted",
                    self.cursor,
                ));
            }
            let val_start = self.cursor.saturating_add(1);
            let Some(val_end) = find_byte(self.bytes, val_start, quote) else {
                self.truncated = true;
                self.cursor = self.bytes.len();
                return Ok(None);
            };
            self.check_token_len(val_start, val_end)?;
            let raw_value = self.input.get(val_start..val_end).unwrap_or_default();
            self.cursor = val_end.saturating_add(1);
            attrs.push(XmlAttribute {
                name: QualifiedName::parse(attr_name_raw),
                raw_value,
            });
        }
    }

    fn scan_bang_markup(&mut self) -> XmlResult<Option<XmlEvent<'data>>> {
        let start = self.cursor;
        let rest = self.bytes.get(start..).unwrap_or_default();
        if rest.starts_with(b"<!--") {
            let body_start = start.saturating_add(4);
            let Some(close_rel) = find_subslice(self.bytes, body_start, b"-->") else {
                return Ok(self.mark_truncated());
            };
            self.cursor = close_rel.saturating_add(3);
            return Ok(None);
        }
        if rest.starts_with(b"<![CDATA[") {
            let body_start = start.saturating_add(9);
            let Some(close_pos) = find_subslice(self.bytes, body_start, b"]]>") else {
                return Ok(self.mark_truncated());
            };
            self.check_token_len(body_start, close_pos)?;
            self.cursor = close_pos.saturating_add(3);
            let slice = self.input.get(body_start..close_pos).unwrap_or_default();
            return Ok(Some(XmlEvent::CData(slice)));
        }
        if rest.len() < 4 && (b"<!--".starts_with(rest) || b"<![CDATA[".starts_with(rest)) {
            return Ok(self.mark_truncated());
        }
        if rest.len() < 9 && b"<![CDATA[".starts_with(rest) {
            return Ok(self.mark_truncated());
        }
        Err(XmlError::with_offset(
            XmlErrorCode::DtdForbidden,
            "DTD and entity declarations are forbidden",
            start,
        ))
    }

    fn scan_end_element(&mut self) -> XmlResult<Option<XmlEvent<'data>>> {
        let start = self.cursor;
        self.cursor = self.cursor.saturating_add(2);
        let Some(raw_name) = self.scan_name() else {
            if self.cursor >= self.bytes.len() {
                return Ok(self.mark_truncated());
            }
            return Err(XmlError::with_offset(
                XmlErrorCode::MalformedTag,
                "invalid XML closing tag name",
                start,
            ));
        };
        self.skip_ascii_whitespace();
        match self.bytes.get(self.cursor).copied() {
            Some(b'>') => {
                self.cursor = self.cursor.saturating_add(1);
                self.depth = self.depth.saturating_sub(1);
                Ok(Some(XmlEvent::EndElement {
                    name: QualifiedName::parse(raw_name),
                }))
            }
            None => Ok(self.mark_truncated()),
            Some(_) => Err(XmlError::with_offset(
                XmlErrorCode::MalformedTag,
                "expected '>' in XML closing tag",
                self.cursor,
            )),
        }
    }

    fn scan_markup(&mut self) -> XmlResult<Option<XmlEvent<'data>>> {
        let after_lt = self.cursor.saturating_add(1);
        let Some(&second) = self.bytes.get(after_lt) else {
            return Ok(self.mark_truncated());
        };
        match second {
            b'!' => self.scan_bang_markup(),
            b'?' => self.scan_processing_instruction(),
            b'/' => self.scan_end_element(),
            _ => self.scan_start_or_empty_element(),
        }
    }

    fn scan_name(&mut self) -> Option<&'data str> {
        let start = self.cursor;
        let first = self.bytes.get(start).copied()?;
        if !is_name_start_byte(first) {
            return None;
        }
        let mut end = start.saturating_add(1);
        while let Some(&byte) = self.bytes.get(end) {
            if !is_name_byte(byte) {
                break;
            }
            end = end.saturating_add(1);
        }
        self.cursor = end;
        self.input.get(start..end)
    }

    fn scan_processing_instruction(&mut self) -> XmlResult<Option<XmlEvent<'data>>> {
        let body_start = self.cursor.saturating_add(2);
        let Some(close_pos) = find_subslice(self.bytes, body_start, b"?>") else {
            return Ok(self.mark_truncated());
        };
        self.check_token_len(body_start, close_pos)?;
        self.cursor = close_pos.saturating_add(2);
        Ok(None)
    }

    fn scan_start_or_empty_element(&mut self) -> XmlResult<Option<XmlEvent<'data>>> {
        let tag_start = self.cursor;
        self.cursor = self.cursor.saturating_add(1);
        let Some(raw_name) = self.scan_name() else {
            if self.cursor >= self.bytes.len() {
                return Ok(self.mark_truncated());
            }
            return Err(XmlError::with_offset(
                XmlErrorCode::MalformedTag,
                "invalid XML tag name",
                tag_start,
            ));
        };
        let name = QualifiedName::parse(raw_name);
        let Some((attributes, kind)) = self.scan_attributes()? else {
            return Ok(None);
        };
        let next_depth = self.depth.saturating_add(1);
        if next_depth > self.limits.max_depth {
            return Err(XmlError::with_offset(
                XmlErrorCode::MaxDepthExceeded,
                "xml element depth exceeds limit",
                tag_start,
            ));
        }
        match kind {
            TagKind::Start => {
                self.depth = next_depth;
                Ok(Some(XmlEvent::StartElement { attributes, name }))
            }
            TagKind::Empty => Ok(Some(XmlEvent::EmptyElement { attributes, name })),
        }
    }

    fn skip_ascii_whitespace(&mut self) {
        while let Some(&byte) = self.bytes.get(self.cursor) {
            if !is_xml_whitespace(byte) {
                break;
            }
            self.cursor = self.cursor.saturating_add(1);
        }
    }
}

#[inline]
#[must_use]
pub fn attr_value<'data>(
    attributes: &[XmlAttribute<'data>],
    local_name: &str,
) -> Option<Cow<'data, str>> {
    attributes
        .iter()
        .find(|attr| attr.name.local == local_name)
        .map(XmlAttribute::decode_value)
}

#[inline]
#[must_use]
pub fn attr_value_raw<'data>(
    attributes: &[XmlAttribute<'data>],
    local_name: &str,
) -> Option<&'data str> {
    attributes
        .iter()
        .find(|attr| attr.name.local == local_name)
        .map(|attr| attr.raw_value)
}

#[inline]
#[must_use]
pub fn attr_value_with_prefix<'data>(
    attributes: &[XmlAttribute<'data>],
    prefix: &str,
    local_name: &str,
) -> Option<Cow<'data, str>> {
    attributes
        .iter()
        .find(|attr| attr.name.prefix == Some(prefix) && attr.name.local == local_name)
        .map(XmlAttribute::decode_value)
}

fn find_byte(bytes: &[u8], start: usize, needle: u8) -> Option<usize> {
    let mut index = start;
    while index < bytes.len() {
        if bytes.get(index).copied() == Some(needle) {
            return Some(index);
        }
        index = index.saturating_add(1);
    }
    None
}

fn find_subslice(haystack: &[u8], start: usize, needle: &[u8]) -> Option<usize> {
    let needle_len = needle.len();
    if needle_len == 0 || haystack.len() < needle_len {
        return None;
    }
    let last_start = haystack.len().saturating_sub(needle_len);
    let mut pos = start;
    while pos <= last_start {
        if haystack.get(pos..pos.saturating_add(needle_len)) == Some(needle) {
            return Some(pos);
        }
        pos = pos.saturating_add(1);
    }
    None
}

const fn is_name_byte(byte: u8) -> bool {
    byte.is_ascii_alphanumeric()
        || byte == b'_'
        || byte == b'-'
        || byte == b'.'
        || byte == b':'
        || byte >= 0x80
}

const fn is_name_start_byte(byte: u8) -> bool {
    byte.is_ascii_alphabetic() || byte == b'_' || byte == b':' || byte >= 0x80
}

const fn is_xml_whitespace(byte: u8) -> bool {
    matches!(byte, b' ' | b'\t' | b'\r' | b'\n')
}

#[expect(
    clippy::missing_errors_doc,
    clippy::missing_inline_in_public_items,
    reason = "internal crate error contract is XmlResult"
)]
pub fn scan_all(input: &str, limits: XmlLimits) -> XmlResult<ScannedXml<'_>> {
    let mut scanner = XmlScanner::new(input, limits)?;
    let mut events = Vec::new();
    while let Some(event) = scanner.next_event()? {
        events.push(event);
    }
    Ok(ScannedXml {
        events,
        truncated: scanner.is_truncated(),
    })
}
