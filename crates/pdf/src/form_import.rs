use core::slice::from_ref;
use std::collections::{HashMap, HashSet};

use super::signing::AppearanceFrame;
use super::{Compression, Store};
use crate::document::{Document, Page};
use crate::failure::{Failure, Outcome};
use crate::inspection::Limits;
use crate::num::sort_total;
use crate::object::{Dict, ObjRef, Object};

const MAX_IMPORT_DEPTH: usize = 32;
const MAX_IMPORT_OBJECTS: usize = 512;

#[derive(Clone, Copy)]
enum DictKind {
    Direct,
    Stream,
}

pub(crate) struct ImportedForm {
    pub(crate) form: ObjRef,
    pub(crate) links: Vec<ImportedLink>,
}

pub(crate) struct ImportedLink {
    pub(crate) rect: [f64; 4],
    pub(crate) uri: String,
}

struct Copier<'store, 'source, 'target_doc, 'target_data, Reserve> {
    active: HashSet<ObjRef>,
    copied: HashMap<ObjRef, ObjRef>,
    reserve: &'store mut Reserve,
    source: &'source Document<'source>,
    store: &'store mut Store<'target_doc, 'target_data>,
}

impl<Reserve> Copier<'_, '_, '_, '_, Reserve>
where
    Reserve: FnMut() -> Outcome<ObjRef>,
{
    fn dict(&mut self, dict: &Dict, depth: usize, kind: DictKind) -> Outcome<Dict> {
        let mut copied = Dict::default();
        for (key, value) in &dict.entries {
            if matches!(kind, DictKind::Stream) && key.as_slice() == b"Length" {
                continue;
            }
            copied.insert(key, self.object(value, depth.saturating_add(1))?);
        }
        Ok(copied)
    }

    fn object(&mut self, object: &Object, depth: usize) -> Outcome<Object> {
        if depth > MAX_IMPORT_DEPTH {
            return Err(Failure::limit(
                "vector appearance resources exceed the nesting limit",
            ));
        }
        match object {
            Object::Array(items) => items
                .iter()
                .map(|item| self.object(item, depth.saturating_add(1)))
                .collect::<Outcome<Vec<_>>>()
                .map(Object::Array),
            Object::Dict(dict) => Ok(Object::Dict(self.dict(dict, depth, DictKind::Direct)?)),
            Object::Stream(_) => Err(Failure::request("direct stream in appearance resources")),
            Object::Ref(reference) => self.reference(*reference, depth).map(Object::Ref),
            value @ (Object::Bool(_)
            | Object::Integer(_)
            | Object::Name(_)
            | Object::Null
            | Object::Real(_)
            | Object::String(_)) => Ok(value.clone()),
        }
    }

    fn reference(&mut self, reference: ObjRef, depth: usize) -> Outcome<ObjRef> {
        if let Some(found) = self.copied.get(&reference) {
            return Ok(*found);
        }
        if !self.active.insert(reference) {
            return Err(Failure::request("vector appearance resources are cyclic"));
        }
        if self.copied.len().saturating_add(self.active.len()) > MAX_IMPORT_OBJECTS {
            return Err(Failure::limit("too many vector appearance resources"));
        }
        let target = (self.reserve)()?;
        let loaded = self.source.load(reference)?;
        if let Object::Stream(original) = &*loaded {
            let dict = self.dict(&original.dict, depth, DictKind::Stream)?;
            let bytes = original.encoded_bytes(self.source.bytes())?.to_vec();
            self.store.set_stream(target, dict, bytes, Compression::Raw);
        } else {
            let object = self.object(&loaded, depth.saturating_add(1))?;
            self.store.set_body(target, object, None);
        }
        let _removed = self.active.remove(&reference);
        let _inserted = self.copied.insert(reference, target);
        Ok(target)
    }
}

struct FontComparison<'doc, 'source, 'target> {
    remaining: usize,
    source: &'doc Document<'source>,
    target: &'doc Document<'target>,
}

impl FontComparison<'_, '_, '_> {
    fn dictionaries(&mut self, left: &Dict, right: &Dict, depth: usize, kind: DictKind) -> bool {
        let skip = |key: &[u8]| matches!(kind, DictKind::Stream) && key == b"Length";
        left.entries.iter().filter(|(key, _)| !skip(key)).count()
            == right.entries.iter().filter(|(key, _)| !skip(key)).count()
            && left.entries.iter().all(|(key, value)| {
                skip(key)
                    || right
                        .get(key)
                        .is_some_and(|other| self.equal(value, other, depth))
            })
    }

    fn equal(&mut self, source: &Object, target: &Object, depth: usize) -> bool {
        if depth > MAX_IMPORT_DEPTH || self.remaining == 0 {
            return false;
        }
        self.remaining = self.remaining.saturating_sub(1);
        let next = depth.saturating_add(1);
        match (source, target) {
            (Object::Ref(left), Object::Ref(right)) => {
                let (Ok(source_object), Ok(target_object)) =
                    (self.source.load(*left), self.target.load(*right))
                else {
                    return false;
                };
                self.equal(&source_object, &target_object, next)
            }
            (Object::Array(left), Object::Array(right)) => {
                left.len() == right.len()
                    && left.iter().zip(right).all(|(a, b)| self.equal(a, b, next))
            }
            (Object::Dict(left), Object::Dict(right)) => {
                self.dictionaries(left, right, next, DictKind::Direct)
            }
            (Object::Stream(left), Object::Stream(right)) => {
                matches!(
                    (left.encoded_bytes(self.source.bytes()), right.encoded_bytes(self.target.bytes())),
                    (Ok(source_bytes), Ok(target_bytes)) if source_bytes == target_bytes
                ) && self.dictionaries(&left.dict, &right.dict, next, DictKind::Stream)
            }
            (Object::Real(_) | Object::Integer(_), Object::Real(_) | Object::Integer(_)) => {
                source.as_number() == target.as_number()
            }
            (left, right) => left == right,
        }
    }
}

pub(crate) fn badge_form(document: &Document<'_>, widget: &Dict) -> Option<ObjRef> {
    let appearances = document.follow(widget.get(b"AP")?).ok()?;
    let reference = appearances.as_dict()?.get(b"N")?.as_reference()?;
    let form = document.load(reference).ok()?;
    let stream = form.as_stream()?;
    (stream.dict.get(b"SKBadge") == Some(&Object::Bool(true))).then_some(reference)
}

pub(super) fn import_form<Reserve>(
    pdf: &[u8],
    store: &mut Store<'_, '_>,
    reserve: &mut Reserve,
    widget: [f64; 4],
    frame: &AppearanceFrame,
    previous: &[ObjRef],
    limits: &Limits,
) -> Outcome<ImportedForm>
where
    Reserve: FnMut() -> Outcome<ObjRef>,
{
    let source = Document::open(pdf, limits)?;
    if source.is_encrypted() {
        return Err(Failure::request(
            "vector appearance PDF must be unencrypted",
        ));
    }
    let pages = source.pages()?;
    let [page] = pages.as_slice() else {
        return Err(Failure::request(
            "vector appearance must contain exactly one page",
        ));
    };
    let [left, bottom, right, top] = page.info.media_box;
    if right <= left || top <= bottom {
        return Err(Failure::request("vector appearance page is empty"));
    }

    let resources = page.resources_for_write();
    let mut copier = Copier {
        active: HashSet::new(),
        copied: reusable_fonts(&source, store.document, &resources, previous),
        reserve,
        source: &source,
        store,
    };
    let imported_resources = copier.object(&resources, 0)?;
    let content = page
        .dict
        .get(b"Contents")
        .ok_or_else(|| Failure::request("vector appearance page has no content"))?;
    let contents = source.follow(content)?;
    let mut dict = Dict::default();
    let mut compression = Compression::Raw;
    let bytes = if let Some(stream) = contents.as_stream() {
        dict = copier.dict(&stream.dict, 0, DictKind::Stream)?;
        stream.encoded_bytes(source.bytes())?.to_vec()
    } else {
        compression = Compression::Flate;
        source.content(page)?
    };
    dict.insert(b"Type", Object::Name(b"XObject".to_vec()));
    dict.insert(b"Subtype", Object::Name(b"Form".to_vec()));
    frame.apply(&mut dict, page.info.media_box);
    dict.insert(b"Resources", imported_resources);
    dict.insert(b"SKBadge", Object::Bool(true));
    let form = (copier.reserve)()?;
    copier.store.set_stream(form, dict, bytes, compression);
    let links = map_links(&source, page, widget, frame)?;
    Ok(ImportedForm { form, links })
}

fn fonts(document: &Document<'_>, resources: &Object) -> Option<Vec<ObjRef>> {
    let resolved = document.follow(resources).ok()?;
    let fonts = document.follow(resolved.as_dict()?.get(b"Font")?).ok()?;
    Some(
        fonts
            .as_dict()?
            .entries
            .iter()
            .filter_map(|(_, value)| value.as_reference())
            .collect(),
    )
}

fn reusable_fonts(
    source: &Document<'_>,
    target: &Document<'_>,
    resources: &Object,
    previous: &[ObjRef],
) -> HashMap<ObjRef, ObjRef> {
    if previous.is_empty() {
        return HashMap::new();
    }
    let mut existing: Vec<_> = previous
        .iter()
        .filter_map(|reference| {
            let form = target.load(*reference).ok()?;
            fonts(target, form.as_stream()?.dict.get(b"Resources")?)
        })
        .flatten()
        .collect();
    sort_total(&mut existing, &Ord::cmp);
    existing.dedup();
    fonts(source, resources)
        .into_iter()
        .flatten()
        .filter_map(|font| {
            existing
                .iter()
                .find(|candidate| {
                    FontComparison {
                        source,
                        target,
                        remaining: 4_096,
                    }
                    .equal(&Object::Ref(font), &Object::Ref(**candidate), 0)
                })
                .map(|candidate| (font, *candidate))
        })
        .collect()
}

fn map_links(
    source: &Document<'_>,
    page: &Page,
    widget: [f64; 4],
    frame: &AppearanceFrame,
) -> Outcome<Vec<ImportedLink>> {
    let [left, bottom, right, top] = page.info.media_box;
    let [x, y, _, _] = widget;
    let [width, height] = frame.size;
    let sx = width / (right - left);
    let sy = height / (top - bottom);
    let map = |px: f64, py: f64| frame.point([(px - left) * sx, (py - bottom) * sy]);
    Ok(source
        .links(from_ref(page))?
        .into_iter()
        .filter_map(|link| {
            let [x1, y1, x2, y2] = link.rect;
            let clipped = [x1.max(left), y1.max(bottom), x2.min(right), y2.min(top)];
            (clipped[0] < clipped[2] && clipped[1] < clipped[3] && link.uri.starts_with("https://"))
                .then(|| {
                    let [ax, ay] = map(clipped[0], clipped[1]);
                    let [bx, by] = map(clipped[2], clipped[3]);
                    ImportedLink {
                        rect: [
                            x + ax.min(bx),
                            y + ay.min(by),
                            x + ax.max(bx),
                            y + ay.max(by),
                        ],
                        uri: link.uri,
                    }
                })
        })
        .collect())
}
