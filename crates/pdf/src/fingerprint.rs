use alloc::rc::Rc;
use core::cell::{Cell, RefCell};
use core::mem;

use crate::document::{Document, Page};
use crate::filters::decode_checked;
use crate::image::image_filter;
use crate::num::sort_total;
use crate::object::{Dict, ObjRef, Object, Stream};
use crate::render::{is_unseen, listed_refs, lists};
use crate::write::{push_bytes, serialize};
use signature_kit_crypto::sha2::sha256;
use std::collections::HashMap;

const ENCODING_KEYS: &[u8] = b"DecodeParms Filter Length";
const ENTRY_BYTES: usize = 33;
const LENGTH_KEY: &[u8] = b"Length";
const MAX_ALIKE: usize = 8;
const MAX_ANCESTORS: usize = 32;
const MAX_DEPTH: usize = 64;
const MAX_HASHED_BYTES: usize = 1 << 28;
const MAX_RECENT: usize = 1 << 12;
const UNSEEN_ANNOTATION_KEYS: &[u8] = b"A AA DV Dest IRT M NM P Parent Popup T V";
const UNSEEN_FIELD_KEYS: &[u8] = b"A AA DV Kids Parent T V";
const UNSEEN_FORM_KEYS: &[u8] = b"CO Fields SigFlags XFA";

pub(crate) type Digest = [u8; 32];

#[derive(Clone, Copy, Debug)]
pub(crate) enum StreamBytes {
    Decoded,
    Encoded,
}

#[derive(Default)]
pub(crate) struct SharedStreams<'data>(RefCell<Vec<&'data [u8]>>);

pub(crate) struct Fingerprints<'side, 'data> {
    budget: usize,
    document: &'side Document<'data>,
    known: HashMap<ObjRef, Rc<[u8]>>,
    open: Vec<ObjRef>,
    outermost: usize,
    shared: &'side SharedStreams<'data>,
    streams: StreamBytes,
    viewer: Option<Digest>,
}

impl<'data> SharedStreams<'data> {
    fn number(&self, bytes: &'data [u8]) -> usize {
        let mut seen = self.0.borrow_mut();
        let recent = seen.iter().enumerate().rev().take(MAX_RECENT);
        let mut alike = recent
            .filter(|(_, known)| known.len() == bytes.len())
            .take(MAX_ALIKE);
        if let Some((number, _)) = alike.find(|(_, known)| **known == bytes) {
            return number;
        }
        let number = seen.len();
        seen.push(bytes);
        number
    }
}

impl<'side, 'data> Fingerprints<'side, 'data> {
    fn annotations(&mut self, buffer: &mut Vec<u8>, annotations: &Object) -> Option<()> {
        let list = self.follow(annotations)?;
        let mut painted = false;
        for item in list.as_array().unwrap_or_default() {
            let mut holder = self.follow(item)?;
            if holder
                .as_dict()
                .is_none_or(|dict| is_unseen(self.document, dict))
            {
                continue;
            }
            painted = true;
            push_bytes(buffer, b"a");
            let mut unseen = UNSEEN_ANNOTATION_KEYS;
            let mut ancestors = 0_usize;
            while let Some(dict) = holder.as_dict() {
                self.entries(buffer, dict, unseen, 0)?;
                let Some(parent) = dict.get(b"Parent") else {
                    break;
                };
                if ancestors == MAX_ANCESTORS {
                    return None;
                }
                ancestors = ancestors.saturating_add(1);
                unseen = UNSEEN_FIELD_KEYS;
                holder = self.follow(parent)?;
            }
        }
        if painted && let Some(form) = self.root(b"AcroForm")?.as_dict() {
            self.entries(buffer, form, UNSEEN_FORM_KEYS, 0)?;
        }
        Some(())
    }

    fn append(&mut self, buffer: &mut Vec<u8>, object: &Object, depth: usize) -> Option<()> {
        if depth > MAX_DEPTH {
            return None;
        }
        let weight = match object {
            Object::Name(bytes) | Object::String(bytes) => bytes.len(),
            Object::Array(_)
            | Object::Bool(_)
            | Object::Dict(_)
            | Object::Integer(_)
            | Object::Null
            | Object::Real(_)
            | Object::Ref(_)
            | Object::Stream(_) => ENTRY_BYTES,
        };
        self.charge(weight)?;
        let next = depth.saturating_add(1);
        let mut inner = Vec::new();
        match object {
            Object::Array(items) => {
                inner.push(b'[');
                for item in items {
                    self.append(&mut inner, item, next)?;
                }
            }
            Object::Dict(dict) => self.entries(&mut inner, dict, b"", next)?,
            Object::Integer(_) | Object::Real(_) => {
                push_bytes(buffer, b"#");
                push_reals(buffer, &[object.as_number()?]);
                return Some(());
            }
            Object::Ref(reference) => return self.reference(buffer, *reference, depth),
            Object::Stream(stream) => self.stream(&mut inner, stream, next)?,
            Object::Bool(_) | Object::Name(_) | Object::Null | Object::String(_) => {
                if weight <= ENTRY_BYTES {
                    serialize(buffer, object, &Object::Ref);
                    push_bytes(buffer, b" ");
                    return Some(());
                }
                serialize(&mut inner, object, &Object::Ref);
            }
        }
        push_bytes(buffer, b"h");
        push_bytes(buffer, &sha256(&inner));
        Some(())
    }

    fn charge(&mut self, bytes: usize) -> Option<()> {
        self.budget = self.budget.checked_sub(bytes.saturating_add(1))?;
        Some(())
    }

    fn entries(
        &mut self,
        buffer: &mut Vec<u8>,
        dict: &Dict,
        unseen: &[u8],
        depth: usize,
    ) -> Option<()> {
        let mut sorted: Vec<&(Vec<u8>, Object)> = dict.entries.iter().collect();
        sort_total(&mut sorted, &|left, right| left.0.cmp(&right.0));
        push_bytes(buffer, b"<");
        for (key, value) in sorted {
            let field_value = matches!(key.as_slice(), b"DV" | b"V");
            if lists(unseen, key) && !(field_value && self.follow(value)?.as_dict().is_none()) {
                continue;
            }
            self.charge(key.len())?;
            push_bytes(buffer, b"k");
            push_bytes(buffer, &key.len().to_le_bytes());
            push_bytes(buffer, key);
            self.append(buffer, value, depth)?;
        }
        push_bytes(buffer, b">");
        Some(())
    }

    #[inline(never)]
    fn follow(&self, object: &Object) -> Option<Rc<Object>> {
        self.document.follow_transient(object).ok()
    }

    pub(crate) fn new(
        document: &'side Document<'data>,
        shared: &'side SharedStreams<'data>,
        streams: StreamBytes,
    ) -> Self {
        Self {
            budget: MAX_HASHED_BYTES,
            document,
            known: HashMap::new(),
            open: Vec::new(),
            outermost: usize::MAX,
            shared,
            streams,
            viewer: None,
        }
    }

    pub(crate) fn page(&mut self, page: &Page) -> Option<Digest> {
        let viewer = self.viewer.or_else(|| self.viewer());
        self.viewer = viewer;
        if viewer.is_none() {
            self.budget = 0;
        }
        let mut buffer = viewer?.to_vec();
        let info = page.info();
        let geometry = [
            info.media_box,
            info.crop_box,
            [info.user_unit, f64::from(info.rotate), 0.0_f64, 0.0_f64],
        ];
        push_reals(&mut buffer, geometry.as_flattened());
        let resources = page.resources_for_write();
        for part in [
            page.dict.get(b"Contents"),
            page.dict.get(b"Group"),
            Some(&resources),
        ] {
            self.append(&mut buffer, part.unwrap_or(&Object::Null), 0)?;
        }
        if let Some(annotations) = page.dict.get(b"Annots") {
            self.annotations(&mut buffer, annotations)?;
        }
        Some(sha256(&buffer))
    }

    fn reference(&mut self, buffer: &mut Vec<u8>, reference: ObjRef, depth: usize) -> Option<()> {
        if let Some(print) = self.known.get(&reference).cloned() {
            self.charge(print.len())?;
            push_bytes(buffer, &print);
            return Some(());
        }
        let level = self.open.len();
        if let Some(ancestor) = self.open.iter().position(|open| *open == reference) {
            self.outermost = self.outermost.min(ancestor);
            push_bytes(buffer, b"^");
            push_bytes(buffer, &level.saturating_sub(ancestor).to_le_bytes());
            return Some(());
        }
        let resolved = self.follow(&Object::Ref(reference))?;
        if matches!(*resolved, Object::Null) {
            push_bytes(buffer, b"n");
            push_bytes(buffer, &reference.number.to_le_bytes());
            return Some(());
        }
        let outer = mem::replace(&mut self.outermost, usize::MAX);
        let start = buffer.len();
        self.open.push(reference);
        let appended = self.append(buffer, &resolved, depth);
        self.open.truncate(level);
        let reached = mem::replace(&mut self.outermost, outer);
        appended?;
        if reached >= level {
            let print = buffer.get(start..).unwrap_or_default();
            drop(self.known.insert(reference, print.into()));
        } else {
            self.outermost = outer.min(reached);
        }
        Some(())
    }

    fn root(&self, key: &[u8]) -> Option<Rc<Object>> {
        let catalog = self.document.catalog().ok()??;
        self.follow(catalog.as_dict()?.get(key).unwrap_or(&Object::Null))
    }

    fn stream(&mut self, buffer: &mut Vec<u8>, stream: &Stream, depth: usize) -> Option<()> {
        let encoded = stream.encoded_bytes(self.document.bytes()).ok()?;
        self.charge(encoded.len())?;
        let damaged = Cell::new(!matches!(self.streams, StreamBytes::Decoded));
        let decoded = if damaged.get() || image_filter(self.document, &stream.dict).0.is_some() {
            None
        } else {
            decode_checked(&stream.dict, encoded, self.budget, None, Some(&damaged)).ok()
        };
        push_bytes(buffer, b"s");
        let mut unseen = LENGTH_KEY;
        if let Some(bytes) = decoded.filter(|_| !damaged.get()) {
            self.charge(bytes.len())?;
            unseen = ENCODING_KEYS;
            push_bytes(buffer, &sha256(&bytes));
        } else if let Some(bytes) = &stream.decrypted {
            push_bytes(buffer, &sha256(bytes));
        } else {
            let source = stream.source_bytes(self.document.bytes()).ok()?;
            push_bytes(buffer, b"u");
            push_bytes(buffer, &self.shared.number(source).to_le_bytes());
        }
        self.entries(buffer, &stream.dict, unseen, depth)
    }

    fn viewer(&mut self) -> Option<Digest> {
        let layering = self.root(b"OCProperties")?;
        let layers = layering.as_dict();
        let chosen = layers.and_then(|found| self.follow(found.get(b"D")?));
        let setup = chosen.as_deref().and_then(Object::as_dict);
        let mut buffer = Vec::new();
        let mut listed = listed_refs(self.document, layers, b"OCGs");
        listed.extend(listed_refs(self.document, setup, b"OFF"));
        for (layer, number) in listed.into_iter().zip(0_u32..) {
            let print = [b"l".as_slice(), &number.to_le_bytes()].concat();
            drop(self.known.insert(layer, print.into()));
            let content = self.follow(&Object::Ref(layer))?;
            self.append(&mut buffer, &content, 0)?;
        }
        for part in [layering, self.root(b"OutputIntents")?] {
            self.append(&mut buffer, &part, 0)?;
        }
        Some(sha256(&buffer))
    }
}

#[inline(never)]
fn push_reals(buffer: &mut Vec<u8>, values: &[f64]) {
    for value in values {
        push_bytes(buffer, &value.to_bits().to_le_bytes());
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::inspection::Limits;
    use crate::test_pdf::{build, stream_object};

    fn chained_page(links: u32) -> Vec<u8> {
        let mut objects = vec![
            (1, "<< /Type /Catalog /Pages 2 0 R >>".to_owned()),
            (2, "<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_owned()),
            (
                3,
                "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 9 9] /Resources 5 0 R /Contents 4 0 R >>"
                    .to_owned(),
            ),
            (4, stream_object("", "0 0 1 1 re f")),
        ];
        objects.extend((5..links.saturating_add(5)).map(|number| {
            let next = number.saturating_add(1);
            (number, format!("<< /Next {next} 0 R >>"))
        }));
        build(&objects)
    }

    fn print(bytes: &[u8], budget: usize) -> Option<Digest> {
        let document = Document::open(bytes, &Limits::default()).unwrap();
        let pages = document.pages().unwrap();
        let shared = SharedStreams::default();
        let mut prints = Fingerprints::new(&document, &shared, StreamBytes::Encoded);
        prints.budget = budget;
        prints.page(&pages[0])
    }

    #[test]
    fn a_page_past_the_depth_or_byte_limit_has_no_fingerprint() {
        let shallow = chained_page(20);
        assert!(print(&shallow, MAX_HASHED_BYTES).is_some());
        assert_eq!(print(&shallow, 100), None);
        assert_eq!(print(&chained_page(200), MAX_HASHED_BYTES), None);
    }
}
