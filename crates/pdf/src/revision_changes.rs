use alloc::rc::Rc;
use core::cell::{OnceCell, RefCell};
use core::mem;
use core::ops::Range;
use std::collections::HashSet;

use signature_kit_crypto::sha2::sha256;

use super::cover::{NOWHERE, Reader, Work, covers, draws_nothing, painted_area, touches};
use super::{
    DocumentRevisions, Entries, Entry, Key, Keyed, MAX_REVISION_WORK, RevisionIndex, Source,
    SourceKind, Terminal, is_whitespace, repeats,
};
use crate::document::{Document, Page, decode_text_string};
use crate::edit::signing::{
    FieldRole, RevisionField, SignaturePolicy, revision_fields, signature_policies,
};
use crate::failure::{Failure, FailureCode, Outcome};
use crate::inspection::Limits;
use crate::num::sort_total;
use crate::object::{Dict, ObjRef, Object, Stream};
use crate::text::Session;
use crate::write::serialize;

const TRAILER: ObjRef = ObjRef {
    generation: 0,
    number: 0,
};
const PAGE: u32 = 1;
const PAGE_DATA: u32 = 1 << 1;
const FIELD: u32 = 1 << 2;
const FORM: u32 = 1 << 3;
const APPEARANCE: u32 = 1 << 4;
const DSS: u32 = 1 << 5;
const ANNOTATION: u32 = 1 << 6;
const ANNOTATIONS: u32 = 1 << 7;
const CATALOG: u32 = 1 << 8;
const SIGNATURE: u32 = 1 << 9;
const PERMISSIONS: u32 = 1 << 10;
const FORM_FIELDS: u32 = 1 << 11;
const PAGES: u32 = 1 << 12;
const DSS_ENTRIES: u32 = 1 << 13;
const DSS_ENTRY: u32 = 1 << 14;
const DSS_ITEMS: u32 = 1 << 15;
const ANNOTATION_APPEARANCE: u32 = 1 << 16;
const METADATA: u32 = 1 << 17;
const INFO: u32 = 1 << 18;
const LOCK: u32 = 1 << 19;
const VALUE: u32 = 1 << 20;
const SIGNATURE_FIELD: u32 = 1 << 21;
const SIGNED_FIELD: u32 = 1 << 22;
const TIMESTAMP_FIELD: u32 = 1 << 23;
const FIELD_STATE: u32 = SIGNATURE_FIELD | SIGNED_FIELD | TIMESTAMP_FIELD;
const TRACKED_WHOLE: u32 = PAGE_DATA | APPEARANCE | ANNOTATION_APPEARANCE | METADATA | INFO | VALUE;
const NEVER_PAINTED: u32 = ANY_DSS
    | METADATA
    | INFO
    | SIGNATURE
    | CATALOG
    | FORM
    | FORM_FIELDS
    | PERMISSIONS
    | LOCK
    | FIELD_STATE;
const FIELD_WIDGET: u32 = FIELD | ANNOTATION;
const ANY_APPEARANCE: u32 = APPEARANCE | ANNOTATION_APPEARANCE;
const ANY_DSS: u32 = DSS | DSS_ENTRIES | DSS_ENTRY | DSS_ITEMS;
const PAGE_GEOMETRY: [&[u8]; 8] = [
    b"MediaBox",
    b"CropBox",
    b"TrimBox",
    b"BleedBox",
    b"ArtBox",
    b"Rotate",
    b"UserUnit",
    b"Group",
];
const MARKUP_ANNOTATIONS: [&[u8]; 18] = [
    b"Caret",
    b"Circle",
    b"FileAttachment",
    b"FreeText",
    b"Highlight",
    b"Ink",
    b"Line",
    b"Link",
    b"PolyLine",
    b"Polygon",
    b"Popup",
    b"Redact",
    b"Square",
    b"Squiggly",
    b"Stamp",
    b"StrikeOut",
    b"Text",
    b"Underline",
];
const SIGNATURE_KEYS: [&[u8]; 15] = [
    b"Type",
    b"Filter",
    b"SubFilter",
    b"ByteRange",
    b"Contents",
    b"M",
    b"Reason",
    b"Location",
    b"ContactInfo",
    b"Name",
    b"Reference",
    b"Cert",
    b"Prop_Build",
    b"Prop_AuthTime",
    b"Prop_AuthType",
];
const LINK_TOLERANCE: f64 = 0.5;
const MAX_APPEARANCE_DEPTH: usize = 16;
const LISTING_WORK: usize = 64;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[expect(
    clippy::exhaustive_enums,
    reason = "the internal ABI shares these variants with the WASM crate"
)]
pub enum ChangeKind {
    AcroForm,
    Annotation,
    CatalogOther,
    DocTimeStamp,
    Dss,
    FieldAppearance,
    FormValue,
    Link,
    Metadata,
    PageContent,
    Signature,
    SignatureField,
    Unknown,
    WidgetAppearance,
}

impl From<ChangeKind> for u32 {
    #[inline]
    fn from(kind: ChangeKind) -> Self {
        match kind {
            ChangeKind::Signature => 0,
            ChangeKind::SignatureField => 1,
            ChangeKind::WidgetAppearance => 2,
            ChangeKind::AcroForm => 3,
            ChangeKind::Dss => 4,
            ChangeKind::DocTimeStamp => 5,
            ChangeKind::Annotation => 6,
            ChangeKind::PageContent => 7,
            ChangeKind::CatalogOther => 8,
            ChangeKind::Unknown => 9,
            ChangeKind::FormValue => 10,
            ChangeKind::Link => 11,
            ChangeKind::Metadata => 12,
            ChangeKind::FieldAppearance => 13,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Change {
    pub added: bool,
    pub covers: bool,
    pub field_names: Vec<String>,
    pub kind: ChangeKind,
    pub reference: ObjRef,
    pub removed: bool,
    pub revision_end: usize,
}

#[derive(Debug)]
#[expect(
    clippy::module_name_repetitions,
    reason = "the internal ABI retains the existing PDF operation names"
)]
pub struct RevisionChanges {
    pub changes: Vec<Change>,
    pub covering_checked: bool,
    pub from_revision_index: usize,
    pub page_content_changed: bool,
    pub policies: Vec<SignaturePolicy>,
}

#[derive(Clone, Copy)]
enum FieldKind {
    Other,
    Signature,
    Signed,
    Signing,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Lookup {
    Exact,
    Inexact,
}

#[derive(Clone, Copy)]
enum Repeated {
    Any,
    Conflicting,
}

#[derive(Debug)]
struct Mark {
    area: [f64; 4],
    change: Option<usize>,
    owner: Option<u32>,
    page: Option<ObjRef>,
}

#[derive(Default)]
struct Field {
    fixed: bool,
    form: Option<FormField>,
    repeated: bool,
}

struct FormField {
    button: bool,
    value: Option<Object>,
}

struct Reference {
    entry: Option<Vec<u8>>,
    key: Option<Vec<u8>>,
    source: ObjRef,
}

#[derive(Debug)]
pub(super) struct Step {
    changes: Vec<Change>,
    marks: Vec<Mark>,
    page_content_changed: bool,
    painting: Vec<usize>,
}

pub(super) type Texts = RefCell<Vec<(ObjRef, usize, Rc<[[f64; 4]]>)>>;

struct PendingStep {
    aged: Vec<(u64, u64)>,
    ambiguous: bool,
    changed: Vec<ChangedEntry>,
    holders: Vec<Option<Entry>>,
    irregular: bool,
    position: usize,
    previous: Terminal,
    revision_end: usize,
    unlisted: Vec<u64>,
}

struct References<'targets> {
    aged: &'targets [(u64, u64)],
    conflicted: HashSet<ObjRef>,
    found: Vec<Vec<Reference>>,
    strays: Keyed<(ObjRef, ObjRef)>,
    targets: &'targets [u64],
}

impl<'targets> References<'targets> {
    fn absorb(&mut self, changed: &[ChangedEntry], fresh: Self, old: &Document<'_>) -> Outcome<()> {
        let mut replaced = HashSet::new();
        let mut stale = Self::new(self.targets, &[]);
        for &(number, _, before) in changed {
            if let Some(source) = reference(number, before)? {
                let _: bool = self.conflicted.remove(&source);
                let _: bool = replaced.insert(source);
                let object = old.load(source)?;
                stale.collect(&object, source, [None, None]);
            }
        }
        self.conflicted.extend(fresh.conflicted);
        for pair in fresh.strays.values {
            self.strays.insert(stray_key(pair), pair);
        }
        for ((kept, outdated), added) in self.found.iter_mut().zip(stale.found).zip(fresh.found) {
            if !outdated.is_empty() {
                kept.retain(|reference| !replaced.contains(&reference.source));
            }
            for reference in added {
                if reference.source != TRAILER {
                    kept.push(reference);
                }
            }
        }
        Ok(())
    }

    fn collect(&mut self, object: &Object, source: ObjRef, [entry, key]: [Option<&[u8]>; 2]) {
        if let Some(reference) = object.as_reference() {
            if self.generation(reference.number) != u64::from(reference.generation) {
                let pair = (source, reference);
                self.strays.insert(stray_key(pair), pair);
            }
            if let Ok(position) = self.targets.binary_search(&u64::from(reference.number))
                && let Some(found) = self.found.get_mut(position)
            {
                found.push(Reference {
                    entry: entry.map(<[u8]>::to_vec),
                    key: key.map(<[u8]>::to_vec),
                    source,
                });
            }
            return;
        }
        for item in object.as_array().unwrap_or_default() {
            self.collect(item, source, [entry, key]);
        }
        if let Some(dict) = object.as_dict() {
            for (name, value) in &dict.entries {
                self.collect(value, source, [entry.or(Some(name)), Some(name)]);
            }
        }
    }

    fn gather(
        &mut self,
        index: &RevisionIndex<'_>,
        document: &Document<'_>,
        rows: &mut dyn Iterator<Item = (u64, Option<Entry>)>,
    ) -> Outcome<()> {
        for (number, entry) in rows {
            if index.is_xref(entry) {
                continue;
            }
            if let Some(source) = reference(number, entry)? {
                let object = document.load_transient(source)?;
                if repeats_keys(&object, Repeated::Conflicting) {
                    let _: bool = self.conflicted.insert(source);
                }
                self.collect(&object, source, [None, None]);
            }
        }
        Ok(())
    }

    fn generation(&self, number: u32) -> u64 {
        self.aged
            .binary_search_by_key(&u64::from(number), |(aged, _)| *aged)
            .ok()
            .and_then(|position| self.aged.get(position))
            .map_or(0, |(_, generation)| *generation)
    }

    fn new(targets: &'targets [u64], aged: &'targets [(u64, u64)]) -> Self {
        Self {
            aged,
            strays: Keyed::default(),
            conflicted: HashSet::new(),
            found: targets.iter().map(|_| Vec::new()).collect(),
            targets,
        }
    }

    fn to(&self, number: u32) -> &[Reference] {
        self.targets
            .binary_search(&u64::from(number))
            .ok()
            .and_then(|position| self.found.get(position))
            .map_or(&[], Vec::as_slice)
    }
}

struct Graph<'data> {
    document: Rc<Document<'data>>,
    field_names: Keyed<Vec<String>>,
    fields: Vec<(String, Field)>,
    inherits_annotations: bool,
    pages: Vec<Page>,
    roles: Keyed<u32>,
    timestamp_fields: Vec<ObjRef>,
    work: usize,
}

impl<'data> Graph<'data> {
    fn dictionary(&mut self, dict: &Dict, role: u32, depth: usize) -> Outcome<()> {
        let widget = dict.name(b"Subtype") == Some(b"Widget");
        for (key, value) in &dict.entries {
            let child = match (role, key.as_slice()) {
                (CATALOG, b"AcroForm") => FORM,
                (CATALOG, b"DSS") => DSS,
                (CATALOG, b"Perms") => PERMISSIONS,
                (CATALOG, b"Metadata") => METADATA,
                (PERMISSIONS, b"DocMDP") => SIGNATURE,
                (DSS, b"VRI") => DSS_ENTRIES,
                (DSS, b"Certs" | b"OCSPs" | b"CRLs")
                | (DSS_ENTRY, b"Cert" | b"OCSP" | b"CRL" | b"TS" | b"TU")
                | (DSS_ITEMS, b"Length") => DSS_ITEMS,
                (DSS_ENTRIES, _) => DSS_ENTRY,
                (PAGE_DATA | APPEARANCE | ANNOTATION_APPEARANCE, _) => role,
                (FORM, b"Fields") | (FIELD, b"Kids") => FORM_FIELDS,
                (FIELD, b"Lock") => LOCK,
                (FIELD, b"AP") => APPEARANCE,
                (ANNOTATION, b"AP") if widget => APPEARANCE,
                (ANNOTATION, b"AP") => ANNOTATION_APPEARANCE,
                _ => continue,
            };
            self.walk(value, child, depth)?;
        }
        Ok(())
    }

    fn field(&self, name: &str) -> Option<&Field> {
        let position = self
            .fields
            .binary_search_by(|(found, _)| found.as_str().cmp(name))
            .ok()?;
        self.fields.get(position).map(|(_, field)| field)
    }

    fn field_dependencies(
        &mut self,
        object: &Object,
        name: &str,
        skipped: &[u8],
        depth: usize,
    ) -> Outcome<()> {
        self.step(depth)?;
        let next = depth.saturating_add(1);
        if let Some(reference) = object.as_reference() {
            if self
                .field_names
                .get(reference)
                .is_some_and(|names| names.iter().any(|field| field == name))
            {
                return Ok(());
            }
            self.owned_by(reference, name);
            let resolved = self.document.load(reference)?;
            return self.field_dependencies(&resolved, name, skipped, next);
        }
        if let Some(items) = object.as_array() {
            for item in items {
                self.field_dependencies(item, name, skipped, next)?;
            }
        } else if let Some(dict) = object.as_dict() {
            for (key, value) in &dict.entries {
                if key != skipped {
                    self.field_dependencies(value, name, skipped, next)?;
                }
            }
        }
        Ok(())
    }

    fn form_field(&self, name: &str) -> Option<&FormField> {
        self.field(name)?.form.as_ref()
    }

    fn geometry(&mut self, dict: &Dict) -> Outcome<()> {
        for key in PAGE_GEOMETRY {
            if let Some(value) = dict.get(key) {
                self.walk(value, PAGE_DATA, 0)?;
            }
        }
        Ok(())
    }

    fn grant(&mut self, reference: ObjRef, role: u32) -> u32 {
        self.roles
            .update(reference, |held| mem::replace(held, *held | role))
    }

    fn granted(&self, reference: ObjRef) -> u32 {
        self.roles.get(reference).copied().unwrap_or(0)
    }

    fn holds(&self, target: ObjRef, state: u32) -> bool {
        self.granted(target) & state != 0
    }

    fn owned_by(&mut self, reference: ObjRef, name: &str) {
        self.field_names
            .update(reference, |names| names.push(name.to_owned()));
    }

    fn page_tree(&mut self, object: &Object, depth: usize) -> Outcome<()> {
        self.step(depth)?;
        if let Some(reference) = object.as_reference() {
            if self.role(reference) & (PAGE | PAGES) != 0 {
                return Ok(());
            }
            let _: u32 = self.grant(reference, PAGES);
        }
        let node = self.document.follow(object)?;
        let Some(dict) = node.as_dict() else {
            return Ok(());
        };
        self.geometry(dict)?;
        self.inherits_annotations |= dict.get(b"Annots").is_some();
        let Some(value) = dict.get(b"Kids") else {
            return Ok(());
        };
        if let Some(reference) = value.as_reference() {
            let _: u32 = self.grant(reference, PAGES);
        }
        let kids = self.document.follow(value)?;
        for kid in kids.as_array().unwrap_or_default() {
            if kid
                .as_reference()
                .is_none_or(|reference| self.role(reference) & PAGE == 0)
            {
                self.page_tree(kid, depth.saturating_add(1))?;
            }
        }
        Ok(())
    }

    fn read(source: &Rc<Document<'data>>) -> Outcome<Self> {
        let document = &**source;
        let mut graph = Self {
            document: Rc::clone(source),
            fields: Vec::new(),
            inherits_annotations: false,
            pages: Vec::new(),
            roles: Keyed::default(),
            timestamp_fields: Vec::new(),
            field_names: Keyed::default(),
            work: 0,
        };
        for RevisionField {
            button,
            name,
            references,
            role,
            signature,
            value,
        } in revision_fields(document)?
        {
            let mut state = if signature { SIGNATURE_FIELD } else { 0 };
            if let Some(content) = &value {
                graph.walk(content, if signature { SIGNATURE } else { VALUE }, 0)?;
                if signature {
                    state |= SIGNED_FIELD;
                    let resolved = document.follow(content)?;
                    if resolved.as_dict().and_then(|dict| dict.name(b"Type"))
                        == Some(b"DocTimeStamp")
                    {
                        state |= TIMESTAMP_FIELD;
                        graph.timestamp_fields.extend(&references);
                    }
                }
            }
            for reference in references {
                let _: u32 = graph.grant(reference, state);
                let field = document.load(reference)?;
                for (key, skipped) in [
                    (b"AP".as_slice(), b"".as_slice()),
                    (b"Lock", b""),
                    (b"V", b"Data"),
                ] {
                    if let Some(dependency) = field.as_dict().and_then(|dict| dict.get(key)) {
                        graph.field_dependencies(dependency, &name, skipped, 0)?;
                    }
                }
                graph.owned_by(reference, &name);
            }
            let fixed = role == FieldRole::Fixed;
            let form =
                (!signature && role != FieldRole::Rubric).then_some(FormField { button, value });
            let field = Field {
                fixed,
                form,
                repeated: false,
            };
            graph.fields.push((name, field));
        }
        graph.fields = merged_fields(graph.fields);
        if let Some(root) = document.trailer().get(b"Root") {
            graph.walk(root, CATALOG, 0)?;
        }
        if let Some(info) = document.trailer().get(b"Info") {
            graph.walk(info, INFO, 0)?;
        }
        let pages = document.pages()?;
        for reference in pages.iter().filter_map(|page| page.obj_ref) {
            let _: u32 = graph.grant(reference, PAGE);
        }
        if let Some(root) = document
            .catalog()?
            .as_deref()
            .and_then(Object::as_dict)
            .and_then(|catalog| catalog.get(b"Pages"))
        {
            graph.page_tree(root, 0)?;
        }
        for page in &pages {
            graph.geometry(&page.dict)?;
            if let Some(contents) = page.dict.get(b"Contents") {
                graph.walk(contents, PAGE_DATA, 0)?;
            }
            graph.walk(&page.resources_for_write(), PAGE_DATA, 0)?;
            if let Some(annotations) = page.dict.get(b"Annots") {
                graph.walk(annotations, ANNOTATIONS, 0)?;
                graph.stray_widgets(annotations)?;
            }
        }
        graph.pages = pages;
        Ok(graph)
    }

    fn role(&self, reference: ObjRef) -> u32 {
        self.granted(reference) & !FIELD_STATE
    }

    fn shares_name(&self, number: u32, names: &[&String]) -> bool {
        !names.is_empty()
            && self
                .field_names
                .get(numbered(number))
                .is_some_and(|own| own.iter().any(|name| names.binary_search(&name).is_ok()))
    }

    fn step(&mut self, depth: usize) -> Outcome<()> {
        self.work = self.work.saturating_add(1);
        if depth > 128 || self.work > MAX_REVISION_WORK {
            return Err(Failure::limit(
                "PDF revision change graph exceeds its traversal budget",
            ));
        }
        Ok(())
    }

    fn stray_widgets(&mut self, annotations: &Object) -> Outcome<()> {
        let document = Rc::clone(&self.document);
        for item in document.follow(annotations)?.as_array().unwrap_or_default() {
            if item
                .as_reference()
                .is_some_and(|reference| self.field_names.get(reference).is_some())
            {
                continue;
            }
            let annotation = document.follow(item)?;
            if let Some(dict) = annotation.as_dict()
                && dict.name(b"Subtype") == Some(b"Widget")
                && let Some(appearance) = dict.get(b"AP")
            {
                self.walk(appearance, PAGE_DATA, 0)?;
            }
        }
        Ok(())
    }

    fn walk(&mut self, object: &Object, role: u32, depth: usize) -> Outcome<()> {
        self.step(depth)?;
        let next = depth.saturating_add(1);
        if let Some(reference) = object.as_reference() {
            if self.grant(reference, role) & role != 0 {
                return Ok(());
            }
            let resolved = self.document.load(reference)?;
            return self.walk(&resolved, role, next);
        }
        if let Some(items) = object.as_array() {
            let item_role = match role {
                ANNOTATIONS => ANNOTATION,
                FORM_FIELDS => FIELD,
                _ => role,
            };
            for item in items {
                self.walk(item, item_role, next)?;
            }
        } else if let Some(dict) = object.as_dict() {
            self.dictionary(dict, role, next)?;
        }
        Ok(())
    }
}

struct Pair<'doc, 'data> {
    ambiguous: bool,
    fresh: &'doc References<'doc>,
    index: &'doc RevisionIndex<'data>,
    links: OnceCell<Keyed<Vec<String>>>,
    new: Graph<'data>,
    old: Graph<'data>,
    references: &'doc References<'doc>,
    step: &'doc PendingStep,
    strayed: HashSet<ObjRef>,
    timestamped: bool,
}

impl Pair<'_, '_> {
    fn appearance_only(
        &self,
        found: ChangeKind,
        names: &[String],
        before: Option<&Object>,
        after: Option<&Object>,
    ) -> Outcome<bool> {
        let resolved = |graph: &Graph<'_>, field: &FormField| {
            field
                .value
                .as_ref()
                .map(|value| graph.document.follow(value))
                .transpose()
        };
        let mut kept = false;
        let mut mismatched = false;
        for name in names {
            let (Some(previous), Some(current)) =
                (self.old.form_field(name), self.new.form_field(name))
            else {
                continue;
            };
            let value = resolved(&self.new, current)?;
            kept |= match (resolved(&self.old, previous)?.as_deref(), value.as_deref()) {
                (Some(old), Some(new)) => same_text(old, new),
                (old, new) => old.is_none() && new.is_none(),
            };
            mismatched |= current.button
                && after.and_then(Object::as_dict).is_some_and(|widget| {
                    shows_other_state(&self.new.document, widget, value.as_deref())
                });
        }
        if found == ChangeKind::WidgetAppearance {
            return Ok(kept);
        }
        let redrawn = match (
            before.and_then(Object::as_dict),
            after.and_then(Object::as_dict),
        ) {
            (previous, Some(dict)) => changed_keys(previous, dict)
                .iter()
                .any(|key| matches!(*key, b"AP" | b"AS")),
            (_, None) => false,
        };
        Ok(mismatched || (kept && redrawn))
    }

    fn collect(&self) -> Outcome<Step> {
        let mut step = Step {
            changes: Vec::new(),
            marks: Vec::new(),
            painting: Vec::new(),
            page_content_changed: page_dependencies_changed(&self.old.pages, &self.new.pages),
        };
        let (lookups, unlisted) = self.lookups()?;
        for (&(number, new, old), lookup) in self.step.changed.iter().zip(lookups) {
            self.record(&mut step, number, new, old, lookup)?;
        }
        for &number in self.step.unlisted.iter().chain(&unlisted) {
            step.changes.push(Change {
                added: true,
                covers: false,
                field_names: Vec::new(),
                kind: ChangeKind::Unknown,
                reference: ObjRef {
                    number: object_number(number)?,
                    generation: 0,
                },
                removed: false,
                revision_end: self.step.revision_end,
            });
        }
        self.record_trailer(&mut step)?;
        if self.new.document.was_repaired() || self.old.document.was_repaired() {
            return Err(Failure::invalid(
                "revision change analysis encountered a damaged object",
            ));
        }
        Ok(step)
    }

    fn is_inert_leftover(&self, number: u64, object: &Object) -> bool {
        object.as_stream().is_some_and(|stream| {
            let named = |key: &[u8], expected: &[u8]| {
                stream.dict.name(key) == Some(expected)
            };
            let holds_listed = || {
                self.step.changed.iter().any(|&(_, new, _)| {
                    matches!(new, Some(Entry::Compressed { stream: holder, .. }) if holder == number)
                })
            };
            (named(b"Type", b"ObjStm") && holds_listed())
                || (named(b"Subtype", b"Form") && stream.data.is_empty())
        })
    }

    fn link_names(&self) -> Outcome<&Keyed<Vec<String>>> {
        if let Some(found) = self.links.get() {
            return Ok(found);
        }
        let document = &*self.new.document;
        let mut names: Keyed<Vec<String>> = Keyed::default();
        let mut work = 0_usize;
        for page in &self.new.pages {
            let listed = page_annotations(document, page)?;
            let mut signed = Vec::new();
            for key in listed.iter().filter_map(Object::as_reference) {
                if self.new.holds(key, SIGNED_FIELD)
                    && let Some(rect) = annotation_rect(document, key)?
                {
                    signed.push((key, rect));
                }
            }
            for link in listed.iter().filter_map(Object::as_reference) {
                if names.get(link).is_some_and(Vec::is_empty) {
                    continue;
                }
                let mut owners = Vec::new();
                work = work.saturating_add(signed.len());
                if work <= MAX_REVISION_WORK
                    && !signed.is_empty()
                    && let Some([left, bottom, right, top]) = annotation_rect(document, link)?
                    && let Some((widget, _)) = signed.iter().find(|(_, [x0, y0, x1, y1])| {
                        left >= x0 - LINK_TOLERANCE
                            && bottom >= y0 - LINK_TOLERANCE
                            && right <= x1 + LINK_TOLERANCE
                            && top <= y1 + LINK_TOLERANCE
                    })
                {
                    owners.extend_from_slice(
                        self.new
                            .field_names
                            .get(*widget)
                            .map_or(&[][..], Vec::as_slice),
                    );
                }
                names.insert(link, owners);
            }
        }
        Ok(self.links.get_or_init(|| names))
    }

    fn link_owners(
        &self,
        target: ObjRef,
        before: Option<&Object>,
        after: Option<&Object>,
    ) -> Outcome<Vec<String>> {
        let known: HashSet<u32> = match before {
            Some(object) => annotation_references(&self.old.document, object)?
                .into_iter()
                .map(|link| link.number)
                .collect(),
            None => HashSet::new(),
        };
        let links = match after {
            Some(object) if self.new.role(target) != ANNOTATION => {
                annotation_references(&self.new.document, object)?
            }
            _ => vec![target],
        };
        let names = self.link_names()?;
        let mut owners = Vec::new();
        for link in links
            .into_iter()
            .filter(|link| !known.contains(&link.number))
        {
            match names.get(link) {
                Some(found) if !found.is_empty() => owners.extend_from_slice(found),
                _ => return Ok(Vec::new()),
            }
        }
        Ok(owners)
    }

    fn lookups(&self) -> Outcome<(Vec<Lookup>, Vec<u64>)> {
        let document = &*self.new.document;
        let defined = |number: u64, entry: Entry| match entry {
            Entry::Uncompressed { generation, offset } => {
                self.index.defines(Key { generation, number }, offset)
            }
            Entry::Compressed { .. } | Entry::Free { .. } => false,
        };
        let mut lookups = Vec::with_capacity(self.step.changed.len());
        for (&(number, new, _), holder) in self.step.changed.iter().zip(&self.step.holders) {
            let Some(entry) = new else {
                lookups.push(Lookup::Exact);
                continue;
            };
            let exact = match entry {
                Entry::Compressed { index, stream } => {
                    holder.is_some_and(|found| {
                        matches!(found, Entry::Uncompressed { generation: 0, .. })
                            && defined(stream, found)
                    }) && document.stream_member(object_number(stream)?, index)? == Some(number)
                }
                Entry::Uncompressed { .. } => defined(number, entry),
                Entry::Free { .. } => true,
            };
            lookups.push(if exact {
                Lookup::Exact
            } else {
                Lookup::Inexact
            });
        }
        let mut unlisted = Vec::new();
        for (&(number, new, _), lookup) in self.step.changed.iter().zip(&lookups) {
            let Some(source) = reference(number, new)? else {
                continue;
            };
            if *lookup == Lookup::Inexact || !holds_objects(&*document.load(source)?) {
                continue;
            }
            for index in 0_u64.. {
                let Some(found) = document.stream_member(source.number, index)? else {
                    break;
                };
                let listed = Entry::Compressed {
                    index,
                    stream: number,
                };
                if listed_entry(&self.step.changed, found) != Some(listed) {
                    unlisted.push(found);
                }
            }
        }
        Ok((lookups, unlisted))
    }

    fn mark_page(
        &self,
        step: &mut Step,
        touch: &mut Touch<'_>,
        [earlier, page]: [&Page; 2],
    ) -> Outcome<()> {
        let document = &*self.new.document;
        let (listed, known) = (
            page_annotations(document, page)?,
            page_annotations(&self.old.document, earlier)?,
        );
        let same = listed == known;
        let cost = if same { 1 } else { LISTING_WORK };
        if !touch.work.spend(
            listed
                .len()
                .saturating_add(known.len())
                .saturating_mul(cost),
        ) {
            return Ok(());
        }
        let mut held: Keyed<usize> = Keyed::default();
        for item in known.iter().filter(|_| !same) {
            held.update(identity(item), |count| *count = count.saturating_add(1));
        }
        let mut mark = |owner: Option<u32>, area| {
            step.marks.push(Mark {
                area,
                change: owner.and_then(|number| touch.changes.get(numbered(number)).copied()),
                owner,
                page: earlier.obj_ref,
            });
        };
        for item in &listed {
            let owner = annotation_number(document, item);
            let kept = same
                || held.update(identity(item), |count| {
                    let found = *count > 0;
                    *count = count.saturating_sub(1);
                    found
                });
            let changed = owner.is_some_and(|number| {
                touch.changes.get(numbered(number)).is_some()
                    || self.new.shares_name(number, &touch.names)
            });
            if kept && !changed && !touch.replaces {
                continue;
            }
            let annotation = document.follow(item)?;
            let Some(dict) = annotation.as_dict() else {
                mark(owner, NOWHERE);
                continue;
            };
            let redrawn = kept
                && !changed
                && dict.get(b"AP").map_or(Ok(false), |appearance| {
                    self.redraws(appearance, &mut touch.redrawn, &mut touch.kept, 0)
                })?;
            if !kept || changed || redrawn {
                mark(owner, painted_area(document, page, dict).unwrap_or(NOWHERE));
            }
        }
        for item in known.iter().filter(|_| !same) {
            if held.get(identity(item)).is_some_and(|count| *count > 0) {
                mark(annotation_number(&self.old.document, item), NOWHERE);
            }
        }
        Ok(())
    }

    fn mark_paintings(&self, step: &mut Step, work: &Work) -> Outcome<()> {
        let mut touch = Touch {
            changes: Keyed::default(),
            kept: HashSet::new(),
            names: Vec::new(),
            redrawn: HashSet::new(),
            replaces: false,
            work,
        };
        for (index, change) in step.changes.iter().enumerate() {
            let target = change.reference;
            let role = self.old.role(target) | self.new.role(target);
            if role & !NEVER_PAINTED == 0 {
                continue;
            }
            step.painting.push(index);
            touch.changes.insert(target, index);
            let _: bool = touch.redrawn.insert(target.number);
            touch.replaces |= role & ANY_APPEARANCE != 0;
            if role & (FIELD | VALUE) != 0 {
                for graph in [&self.old, &self.new] {
                    touch
                        .names
                        .extend(graph.field_names.get(target).into_iter().flatten());
                }
            }
        }
        if step.painting.is_empty() {
            return Ok(());
        }
        sort_total(&mut touch.names, &Ord::cmp);
        for (page, earlier) in self.new.pages.iter().zip(&self.old.pages) {
            self.mark_page(step, &mut touch, [earlier, page])?;
        }
        Ok(())
    }

    fn only_referenced(&self, target: ObjRef, accepted: &dyn Fn(&Reference) -> bool) -> bool {
        self.references.to(target.number).iter().all(accepted)
    }

    fn owns(
        &self,
        target: ObjRef,
        object: &Object,
        kind: ChangeKind,
        before: Option<ObjRef>,
    ) -> bool {
        let signed = |graph: &Graph<'_>| graph.holds(target, SIGNED_FIELD);
        let names = self.new.field_names.get(target);
        let shared = names.is_some_and(|found| {
            found
                .iter()
                .any(|name| self.new.field(name).is_some_and(|field| field.repeated))
        });
        match kind {
            ChangeKind::SignatureField if self.new.holds(target, SIGNATURE_FIELD) => {
                (!shared || (signed(&self.new) && !signed(&self.old)))
                    && (!self.timestamped
                        || object
                            .as_dict()
                            .is_none_or(|widget| draws_nothing(&self.new.document, widget)))
            }
            ChangeKind::WidgetAppearance if shared || self.timestamped => {
                let form = names.is_some_and(|found| {
                    found.iter().all(|name| self.new.form_field(name).is_some())
                });
                form || (before.is_none() && self.only_referenced(target, &|_| false))
            }
            ChangeKind::AcroForm
            | ChangeKind::Annotation
            | ChangeKind::CatalogOther
            | ChangeKind::DocTimeStamp
            | ChangeKind::Dss
            | ChangeKind::FieldAppearance
            | ChangeKind::FormValue
            | ChangeKind::Link
            | ChangeKind::Metadata
            | ChangeKind::PageContent
            | ChangeKind::Signature
            | ChangeKind::SignatureField
            | ChangeKind::Unknown
            | ChangeKind::WidgetAppearance => true,
        }
    }

    fn proven(&self, target: ObjRef, roles: u32, kind: ChangeKind) -> bool {
        let within = |family: u32, source: u32| source != 0 && source & !family == 0;
        let named = |name: &Option<Vec<u8>>, expected: &[&[u8]]| {
            name.as_deref().is_some_and(|key| expected.contains(&key))
        };
        match kind {
            ChangeKind::Dss if roles & ANY_DSS != 0 => {
                self.only_referenced(target, &|Reference { entry, source, .. }| {
                    let role = self.old.role(*source);
                    within(ANY_DSS, role) || (role == CATALOG && named(entry, &[b"DSS"]))
                })
            }
            ChangeKind::Annotation | ChangeKind::WidgetAppearance
                if roles & ANY_APPEARANCE != 0 =>
            {
                let shared =
                    kind == ChangeKind::WidgetAppearance
                        && self.old.field_names.get(target).is_some_and(|names| {
                            names.iter().any(|name| Some(name) != names.first())
                        });
                !shared
                    && self.only_referenced(target, &|Reference { entry, source, .. }| {
                        let role = self.old.role(*source);
                        within(ANY_APPEARANCE, role)
                            || (role & FIELD_WIDGET != 0 && named(entry, &[b"AP"]))
                    })
            }
            ChangeKind::Annotation | ChangeKind::Link if roles == ANNOTATION => self
                .only_referenced(target, &|Reference { key, source, .. }| {
                    self.old.role(*source) == ANNOTATIONS
                        || named(
                            key,
                            &[b"Annots", b"Parent", b"Popup", b"IRT", b"Obj", b"T", b"AN"],
                        )
                }),
            ChangeKind::Metadata => {
                self.only_referenced(target, &|Reference { entry, source, .. }| {
                    self.old.role(*source) == CATALOG && named(entry, &[b"Metadata"])
                })
            }
            ChangeKind::FormValue if roles == VALUE => {
                self.only_referenced(target, &|Reference { entry, source, .. }| {
                    self.old.role(*source) & FIELD != 0 && named(entry, &[b"V"])
                })
            }
            ChangeKind::SignatureField if roles == LOCK => self.only_referenced(target, &|_| false),
            ChangeKind::AcroForm
            | ChangeKind::Annotation
            | ChangeKind::CatalogOther
            | ChangeKind::DocTimeStamp
            | ChangeKind::Dss
            | ChangeKind::FieldAppearance
            | ChangeKind::FormValue
            | ChangeKind::Link
            | ChangeKind::PageContent
            | ChangeKind::Signature
            | ChangeKind::SignatureField
            | ChangeKind::Unknown
            | ChangeKind::WidgetAppearance => true,
        }
    }

    fn record(
        &self,
        step: &mut Step,
        number: u64,
        new: Option<Entry>,
        old: Option<Entry>,
        lookup: Lookup,
    ) -> Outcome<()> {
        let before = reference(number, old)?;
        let after = reference(number, new)?;
        let Some(object_ref) = after.or(before) else {
            return Ok(());
        };
        let roles = self.old.role(object_ref)
            | self.new.role(object_ref)
            | before.map_or(0, |key| self.old.role(key));
        let exact = lookup == Lookup::Exact;
        if exact
            && before.is_none()
            && self.index.is_xref(new)
            && roles == 0
            && self.only_referenced(object_ref, &|_| false)
        {
            return Ok(());
        }
        let older = before.map(|key| self.old.document.load(key)).transpose()?;
        let newer = after.map(|key| self.new.document.load(key)).transpose()?;
        let repeated = newer
            .as_deref()
            .is_some_and(|object| repeats_keys(object, Repeated::Any));
        let strayed = after.is_some_and(|key| self.strayed.contains(&key))
            || newer
                .as_deref()
                .is_some_and(|object| object.as_reference().is_some());
        if exact
            && before.is_none()
            && roles == 0
            && !repeated
            && newer
                .as_deref()
                .is_some_and(|object| self.is_inert_leftover(number, object))
            && self.only_referenced(object_ref, &|_| false)
            && self.fresh.to(object_ref.number).is_empty()
        {
            return Ok(());
        }
        if exact
            && before == after
            && let (Some(object), Some(replacement)) = (older.as_deref(), newer.as_deref())
            && !repeated
            && same_object(object, replacement)
        {
            return Ok(());
        }
        let renumbered = before.is_some_and(|key| Some(key) != after);
        let found = match &newer {
            Some(_) if roles & PAGE_DATA != 0 => ChangeKind::PageContent,
            Some(object) if exact && !renumbered && !repeated && !strayed && !self.ambiguous => {
                let signature = self.old.holds(object_ref, SIGNATURE_FIELD)
                    || self.new.holds(object_ref, SIGNATURE_FIELD);
                let field = if !signature {
                    FieldKind::Other
                } else if self.old.holds(object_ref, SIGNED_FIELD) {
                    FieldKind::Signed
                } else if self.new.holds(object_ref, SIGNED_FIELD) {
                    FieldKind::Signing
                } else {
                    FieldKind::Signature
                };
                let claimed =
                    classify(older.as_deref(), object, roles, field, &self.old, &self.new)?;
                if self.owns(object_ref, object, claimed, before)
                    && self.proven(object_ref, roles, claimed)
                {
                    claimed
                } else {
                    ChangeKind::Unknown
                }
            }
            None if !self.ambiguous && self.removes_markup(object_ref, older.as_deref()) => {
                ChangeKind::Annotation
            }
            _ => ChangeKind::Unknown,
        };
        let mut field_names = Vec::new();
        if found == ChangeKind::Link {
            for name in self.link_owners(object_ref, older.as_deref(), newer.as_deref())? {
                list_name(&mut field_names, name);
            }
        } else {
            for (graph, key) in [(&self.old, before), (&self.new, after)] {
                for name in key
                    .and_then(|owned| graph.field_names.get(owned))
                    .into_iter()
                    .flatten()
                {
                    list_name(&mut field_names, name.clone());
                }
            }
        }
        let fills = matches!(found, ChangeKind::FormValue | ChangeKind::WidgetAppearance);
        let kind = if fills
            && field_names
                .iter()
                .any(|name| self.old.field(name).is_some_and(|field| field.fixed))
        {
            ChangeKind::PageContent
        } else if fills
            && self.appearance_only(found, &field_names, older.as_deref(), newer.as_deref())?
        {
            ChangeKind::FieldAppearance
        } else {
            found
        };
        step.page_content_changed |= roles & PAGE_DATA != 0 || kind == ChangeKind::PageContent;
        let change = Change {
            field_names,
            added: before.is_none(),
            covers: false,
            kind,
            reference: object_ref,
            removed: after.is_none(),
            revision_end: self.step.revision_end,
        };
        step.changes.push(change);
        Ok(())
    }

    fn record_trailer(&self, step: &mut Step) -> Outcome<()> {
        let previous = self.old.document.trailer();
        let current = self.new.document.trailer();
        let size = |trailer: &Dict| trailer.get(b"Size").and_then(Object::as_integer);
        let highest = self
            .step
            .changed
            .iter()
            .filter(|(_, new, _)| !matches!(new, None | Some(Entry::Free { .. })))
            .filter_map(|&(number, _, _)| i64::try_from(number).ok())
            .max();
        let truncated = size(&current) < size(&previous)
            || size(&current).is_some_and(|limit| highest.is_some_and(|number| number >= limit));
        let significant = truncated
            || self.step.irregular
            || self.strayed.contains(&TRAILER)
            || changed_keys(Some(&previous), &current)
                .into_iter()
                .any(|key| match key {
                    b"Size" | b"Prev" | b"XRefStm" => false,
                    b"Type" | b"W" | b"Index" | b"Length" | b"Filter" | b"DecodeParms"
                        if current.name(b"Type") == Some(b"XRef") =>
                    {
                        false
                    }
                    b"ID" => permanent_id(&previous) != permanent_id(&current),
                    b"Info" => !plain_information(&self.new.document, current.get(b"Info")),
                    _ => true,
                });
        if significant {
            let reference = current
                .get(b"Root")
                .and_then(Object::as_reference)
                .ok_or_else(|| Failure::invalid("PDF revision trailer has no catalog reference"))?;
            if !step
                .changes
                .iter()
                .rev()
                .take_while(|change| change.revision_end == self.step.revision_end)
                .any(|change| {
                    change.reference == reference && change.kind == ChangeKind::CatalogOther
                })
            {
                step.changes.push(Change {
                    added: false,
                    covers: false,
                    field_names: Vec::new(),
                    kind: ChangeKind::CatalogOther,
                    reference,
                    removed: false,
                    revision_end: self.step.revision_end,
                });
            }
        }
        Ok(())
    }

    fn redraws(
        &self,
        object: &Object,
        changed: &mut HashSet<u32>,
        kept: &mut HashSet<u32>,
        depth: usize,
    ) -> Outcome<bool> {
        if depth > MAX_APPEARANCE_DEPTH {
            return Ok(false);
        }
        let next = depth.saturating_add(1);
        if let Some(target) = object.as_reference() {
            if changed.contains(&target.number) {
                return Ok(true);
            }
            if !kept.insert(target.number) {
                return Ok(false);
            }
            let resolved = self.new.document.load(target)?;
            let found = self.redraws(&resolved, changed, kept, next)?;
            if found {
                let _: bool = changed.insert(target.number);
            }
            return Ok(found);
        }
        for item in object.as_array().unwrap_or_default() {
            if self.redraws(item, changed, kept, next)? {
                return Ok(true);
            }
        }
        if let Some(dict) = object.as_dict() {
            for (_, value) in &dict.entries {
                if self.redraws(value, changed, kept, next)? {
                    return Ok(true);
                }
            }
        }
        Ok(false)
    }

    fn removes_markup(&self, target: ObjRef, before: Option<&Object>) -> bool {
        let removable = match self.old.role(target) {
            ANNOTATION => before
                .and_then(Object::as_dict)
                .is_some_and(removable_markup),
            ANNOTATION_APPEARANCE => true,
            _ => false,
        };
        removable
            && self.new.role(target) == 0
            && self.proven(target, self.old.role(target), ChangeKind::Annotation)
    }
}

type Placed = (usize, Rc<Step>);

struct Touch<'step> {
    changes: Keyed<usize>,
    kept: HashSet<u32>,
    names: Vec<&'step String>,
    redrawn: HashSet<u32>,
    replaces: bool,
    work: &'step Work,
}

type ChangedEntry = (u64, Option<Entry>, Option<Entry>);

impl RevisionIndex<'_> {
    fn entries(&self, terminal: Terminal) -> Outcome<Entries> {
        let chain = self
            .structure
            .chain(terminal)
            .ok_or_else(|| Failure::invalid("incomplete PDF revision chain"))?;
        Ok(Entries {
            conflicting: false,
            rows: newest_rows(&chain),
        })
    }

    fn irregular(&self, terminal: Terminal, from: Option<Terminal>) -> bool {
        let chain = |end: Terminal| self.structure.chain(end).unwrap_or_default();
        let known: Vec<usize> = from
            .into_iter()
            .flat_map(chain)
            .map(|source| source.offset)
            .collect();
        chain(terminal)
            .into_iter()
            .any(|source| source.irregular() && !known.contains(&source.offset))
    }

    fn is_xref(&self, entry: Option<Entry>) -> bool {
        let Some(Entry::Uncompressed { offset, .. }) = entry else {
            return false;
        };
        usize::try_from(offset)
            .ok()
            .and_then(|at| self.structure.source(at))
            .is_some_and(|source| source.kind == SourceKind::Stream)
    }
}

fn newest_rows(chain: &[&Source]) -> Vec<(u64, Entry)> {
    if let [source] = chain {
        return source
            .entries
            .rows
            .iter()
            .filter(|(number, _)| *number != 0)
            .copied()
            .collect();
    }
    let Some((newer, older)) = chain.split_at_checked(chain.len() >> 1_u32) else {
        return Vec::new();
    };
    if newer.is_empty() {
        return Vec::new();
    }
    let (above, below) = (newest_rows(newer), newest_rows(older));
    let mut rows = Vec::with_capacity(above.len().max(below.len()));
    let mut rest = below.as_slice();
    for row in above {
        let hidden = rest.partition_point(|(number, _)| *number < row.0);
        rows.extend_from_slice(rest.get(..hidden).unwrap_or_default());
        rest = rest.get(hidden..).unwrap_or_default();
        if let Some((same, tail)) = rest.split_first()
            && same.0 == row.0
        {
            rest = tail;
        }
        rows.push(row);
    }
    rows.extend_from_slice(rest);
    rows
}

fn merged_fields(mut fields: Vec<(String, Field)>) -> Vec<(String, Field)> {
    let mut order: Vec<usize> = (0..fields.len()).collect();
    sort_total(&mut order, &|left, right| {
        let name = |position: &usize| fields.get(*position).map(|(name, _)| name);
        name(left).cmp(&name(right)).then(left.cmp(right))
    });
    let mut merged: Vec<(String, Field)> = Vec::with_capacity(order.len());
    for position in order {
        let Some((name, field)) = fields.get_mut(position).map(mem::take) else {
            continue;
        };
        match merged.last_mut() {
            Some((last, known)) if *last == name => {
                known.repeated = true;
                known.fixed |= field.fixed;
                if field.form.is_some() {
                    known.form = field.form;
                }
            }
            _ => merged.push((name, field)),
        }
    }
    merged
}

fn listed_entry(changed: &[ChangedEntry], number: u64) -> Option<Entry> {
    let current = changed.partition_point(|(_, new, _)| new.is_some());
    let listed = changed.get(..current)?;
    let position = listed
        .binary_search_by_key(&number, |(found, _, _)| *found)
        .ok()?;
    listed.get(position)?.1
}

fn annotation_number(document: &Document<'_>, item: &Object) -> Option<u32> {
    let mut target = item.as_reference()?;
    for _ in 0..MAX_APPEARANCE_DEPTH {
        let Some(next) = document.load(target).ok()?.as_reference() else {
            break;
        };
        target = next;
    }
    Some(target.number)
}

fn annotation_rect(document: &Document<'_>, target: ObjRef) -> Outcome<Option<[f64; 4]>> {
    document
        .load(target)?
        .as_dict()
        .and_then(|dict| dict.get(b"Rect"))
        .map_or(Ok(None), |rect| document.rect(rect))
}

fn page_annotations(document: &Document<'_>, page: &Page) -> Outcome<Vec<Object>> {
    resolved_list(document, page.dict.get(b"Annots"))
}

fn annotation_references(document: &Document<'_>, holder: &Object) -> Outcome<Vec<ObjRef>> {
    let value = holder
        .as_dict()
        .map_or(Some(holder), |page| page.get(b"Annots"));
    Ok(resolved_list(document, value)?
        .iter()
        .filter_map(Object::as_reference)
        .collect())
}

fn resolved_list(document: &Document<'_>, value: Option<&Object>) -> Outcome<Vec<Object>> {
    Ok(match value {
        Some(object) => document
            .follow(object)?
            .as_array()
            .map(<[Object]>::to_vec)
            .unwrap_or_default(),
        None => Vec::new(),
    })
}

fn identity(item: &Object) -> [u64; 2] {
    if let Some(reference) = item.as_reference() {
        return reference.into();
    }
    let mut written = Vec::new();
    serialize(&mut written, item, &Object::Ref);
    let digest = sha256(&written);
    let (halves, _) = digest.as_chunks::<8>();
    [0, 1].map(|half: usize| {
        halves
            .get(half)
            .map_or(0, |bytes| u64::from_le_bytes(*bytes))
    })
}

const fn numbered(number: u32) -> ObjRef {
    ObjRef {
        generation: 0,
        number,
    }
}

fn stray_key((source, target): (ObjRef, ObjRef)) -> [u64; 2] {
    let packed = |item: ObjRef| (u64::from(item.number) << 16_u32) | u64::from(item.generation);
    [packed(source), packed(target)]
}

fn reference_set(items: &[Object]) -> HashSet<u32> {
    items
        .iter()
        .filter_map(|item| item.as_reference().map(|reference| reference.number))
        .collect()
}

fn list_name(names: &mut Vec<String>, name: String) {
    if let Err(position) = names.binary_search(&name) {
        names.insert(position, name);
    }
}

fn object_number(number: u64) -> Outcome<u32> {
    u32::try_from(number).map_err(|_cause| Failure::limit("PDF object number is out of range"))
}

fn repeats_keys(object: &Object, rule: Repeated) -> bool {
    match object {
        Object::Array(items) => items.iter().any(|item| repeats_keys(item, rule)),
        Object::Dict(dict) | Object::Stream(Stream { dict, .. }) => {
            let repeated = repeats(dict.entries.iter().map(|(key, _)| key.as_slice()));
            (repeated
                && match rule {
                    Repeated::Any => true,
                    Repeated::Conflicting => dict.entries.iter().any(|(key, value)| {
                        dict.get(key).is_some_and(|first| !same_value(first, value))
                    }),
                })
                || dict
                    .entries
                    .iter()
                    .any(|(_, value)| repeats_keys(value, rule))
        }
        Object::Bool(_)
        | Object::Integer(_)
        | Object::Name(_)
        | Object::Null
        | Object::Real(_)
        | Object::Ref(_)
        | Object::String(_) => false,
    }
}

fn holds_objects(object: &Object) -> bool {
    matches!(object, Object::Stream(stream)
        if stream.dict.name(b"Type") == Some(b"ObjStm"))
}

fn shows_other_state(document: &Document<'_>, widget: &Dict, value: Option<&Object>) -> bool {
    let chosen = value.and_then(|item| item.as_name().or_else(|| item.as_string()));
    match widget.name(b"AS") {
        Some(state) if state != b"Off" => chosen != Some(state),
        Some(_) | None => chosen.is_some_and(|state| {
            state != b"Off"
                && document
                    .follow_key(widget, b"AP")
                    .and_then(|appearance| document.follow_key(appearance.as_dict()?, b"N"))
                    .is_some_and(|states| {
                        matches!(&*states, Object::Dict(dict) if dict.get(state).is_some())
                    })
        }),
    }
}

fn reference(number: u64, entry: Option<Entry>) -> Outcome<Option<ObjRef>> {
    let generation = match entry {
        Some(Entry::Uncompressed { generation, .. }) => generation,
        Some(Entry::Compressed { .. }) => 0,
        None | Some(Entry::Free { .. }) => return Ok(None),
    };
    Ok(Some(ObjRef {
        number: object_number(number)?,
        generation: u16::try_from(generation)
            .map_err(|_cause| Failure::invalid("PDF object generation is out of range"))?,
    }))
}

fn same_entry(
    previous: &Entries,
    current: &Entries,
    old: Option<Entry>,
    new: Option<Entry>,
) -> bool {
    if old != new {
        return false;
    }
    if let Some(Entry::Compressed { stream, .. }) = new {
        return previous.get(stream) == current.get(stream);
    }
    true
}

fn same_object(old: &Object, new: &Object) -> bool {
    match (old, new) {
        (Object::Stream(_), _) | (_, Object::Stream(_)) => false,
        (Object::Dict(before), Object::Dict(after)) => {
            before.entries.len() == after.entries.len()
                && changed_keys(Some(before), after).is_empty()
        }
        _ => old == new,
    }
}

fn changed_keys<'dict>(before: Option<&'dict Dict>, after: &'dict Dict) -> Vec<&'dict [u8]> {
    let old_items = before.map_or(&[][..], |dict| dict.entries.as_slice());
    old_items
        .iter()
        .chain(&after.entries)
        .filter(
            |(key, _)| match (before.and_then(|dict| dict.get(key)), after.get(key)) {
                (Some(old), Some(new)) => !same_value(old, new),
                _ => true,
            },
        )
        .map(|(key, _)| key.as_slice())
        .collect()
}

fn same_value(old: &Object, new: &Object) -> bool {
    match (old.as_array(), new.as_array()) {
        (Some(left), Some(right)) => {
            left.len() == right.len()
                && left
                    .iter()
                    .zip(right)
                    .all(|(before, after)| same_value(before, after))
        }
        _ => {
            old == new
                || old
                    .as_number()
                    .is_some_and(|number| new.as_number() == Some(number))
        }
    }
}

fn same_text(old: &Object, new: &Object) -> bool {
    let read = |value: &Object| {
        value
            .as_name()
            .or_else(|| value.as_string())
            .map(decode_text_string)
    };
    same_value(old, new)
        || read(old)
            .is_some_and(|before| read(new).is_some_and(|after| before.trim() == after.trim()))
}

fn recognized(keys: &[&[u8]], accepted: &[&[u8]]) -> bool {
    keys.iter().all(|key| accepted.contains(key))
}

fn signature_kind(dict: &Dict) -> Option<ChangeKind> {
    if dict.get(b"ByteRange").is_none() || dict.get(b"Contents").is_none() {
        return None;
    }
    match dict.name(b"Type") {
        Some(b"DocTimeStamp") => Some(ChangeKind::DocTimeStamp),
        Some(b"Sig") | None => Some(ChangeKind::Signature),
        Some(_) => None,
    }
}

fn annotation_kind(object: &Object, graph: &Graph<'_>) -> Outcome<ChangeKind> {
    let annotation = graph.document.follow(object)?;
    let Some(dict) = annotation.as_dict() else {
        return Ok(ChangeKind::Unknown);
    };
    match dict.name(b"Subtype") {
        Some(b"Widget")
            if object
                .as_reference()
                .is_some_and(|reference| graph.holds(reference, SIGNATURE_FIELD)) =>
        {
            Ok(ChangeKind::SignatureField)
        }
        Some(b"Widget") | None => Ok(ChangeKind::Unknown),
        Some(_) if plain_link(dict) => Ok(ChangeKind::Link),
        Some(_) if plain_markup(dict) => Ok(ChangeKind::Annotation),
        Some(_) => Ok(ChangeKind::Unknown),
    }
}

fn plain_link(dict: &Dict) -> bool {
    let known: [&[u8]; 7] = [b"Type", b"Subtype", b"Rect", b"Border", b"F", b"A", b"P"];
    dict.name(b"Subtype") == Some(b"Link")
        && dict
            .entries
            .iter()
            .all(|(key, _)| known.contains(&key.as_slice()))
        && dict
            .get(b"Border")
            .and_then(Object::as_array)
            .is_some_and(|border| {
                border
                    .iter()
                    .all(|width| matches!(width, Object::Integer(0)))
            })
        && dict
            .get(b"A")
            .and_then(Object::as_dict)
            .is_some_and(|action| opens_address(action, &[b"https://"]))
}

fn opens_address(action: &Dict, schemes: &[&[u8]]) -> bool {
    action.name(b"S") == Some(b"URI")
        && action
            .entries
            .iter()
            .all(|(key, value)| match key.as_slice() {
                b"S" => true,
                b"Type" => value.as_name() == Some(b"Action"),
                b"URI" => value.as_string().is_some_and(|address| {
                    schemes.iter().any(|scheme| address.starts_with(scheme))
                        && !address.iter().any(u8::is_ascii_control)
                }),
                _ => false,
            })
}

fn plain_markup(dict: &Dict) -> bool {
    let subtype = dict.name(b"Subtype").unwrap_or_default();
    MARKUP_ANNOTATIONS.contains(&subtype)
        && dict.get(b"AA").is_none()
        && match dict.get(b"A") {
            None => true,
            Some(Object::Dict(action)) => {
                opens_address(action, &[b"https://", b"http://", b"mailto:"])
                    || (action.name(b"S") == Some(b"GoTo") && action.get(b"Next").is_none())
            }
            Some(_) => false,
        }
}

fn removable_markup(dict: &Dict) -> bool {
    dict.name(b"Subtype") != Some(b"Link") && plain_markup(dict)
}

fn listed_changes<'list>(
    before: &'list [Object],
    after: &'list [Object],
) -> Option<(Vec<&'list Object>, Vec<&'list Object>)> {
    if let Some(added) = after.strip_prefix(before) {
        return Some((added.iter().collect(), Vec::new()));
    }
    let (known, listed) = (reference_set(before), reference_set(after));
    let split = |items: &'list [Object], other: &HashSet<u32>| {
        items.iter().partition(|item| {
            item.as_reference()
                .is_none_or(|reference| other.contains(&reference.number))
        })
    };
    let (kept, removed): (Vec<_>, Vec<_>) = split(before, &listed);
    let (held, added): (Vec<_>, Vec<_>) = split(after, &known);
    (kept == held).then_some((added, removed))
}

fn annotation_changes(
    before: Option<&Object>,
    after: &Object,
    old: &Graph<'_>,
    new: &Graph<'_>,
) -> Outcome<ChangeKind> {
    let existing = before.map(|value| old.document.follow(value)).transpose()?;
    let added = new.document.follow(after)?;
    let Some(items) = added.as_array() else {
        return Ok(ChangeKind::Unknown);
    };
    let old_items = existing
        .as_deref()
        .and_then(Object::as_array)
        .unwrap_or_default();
    let Some((fresh, removed)) = listed_changes(old_items, items) else {
        return Ok(ChangeKind::Unknown);
    };
    for item in &removed {
        let object = old.document.follow(item)?;
        if !object.as_dict().is_some_and(removable_markup) {
            return Ok(ChangeKind::Unknown);
        }
    }
    if fresh
        .iter()
        .filter_map(|item| item.as_reference())
        .any(|reference| old.holds(reference, SIGNATURE_FIELD))
    {
        return Ok(ChangeKind::Unknown);
    }
    let mut annotation = !removed.is_empty();
    let mut link = false;
    let mut signature_field = false;
    for item in fresh {
        match annotation_kind(item, new)? {
            ChangeKind::Link if item.as_reference().is_some() => link = true,
            ChangeKind::Annotation | ChangeKind::Link => annotation = true,
            ChangeKind::SignatureField => signature_field = true,
            ChangeKind::AcroForm
            | ChangeKind::CatalogOther
            | ChangeKind::DocTimeStamp
            | ChangeKind::Dss
            | ChangeKind::FieldAppearance
            | ChangeKind::FormValue
            | ChangeKind::Metadata
            | ChangeKind::PageContent
            | ChangeKind::Signature
            | ChangeKind::Unknown
            | ChangeKind::WidgetAppearance => return Ok(ChangeKind::Unknown),
        }
    }
    if annotation {
        return Ok(ChangeKind::Annotation);
    }
    if signature_field {
        return Ok(ChangeKind::SignatureField);
    }
    if link {
        return Ok(ChangeKind::Link);
    }
    Ok(ChangeKind::Unknown)
}

fn classify(
    before: Option<&Object>,
    after: &Object,
    roles: u32,
    field: FieldKind,
    old: &Graph<'_>,
    new: &Graph<'_>,
) -> Outcome<ChangeKind> {
    if roles & ANY_APPEARANCE != 0 && roles & !ANY_APPEARANCE == 0 {
        return Ok(if roles & ANNOTATION_APPEARANCE == 0 {
            ChangeKind::WidgetAppearance
        } else {
            ChangeKind::Annotation
        });
    }
    if roles & ANY_DSS != 0 && roles & !ANY_DSS == 0 {
        return Ok(classify_validation_data(before, after, roles));
    }
    match roles {
        ANNOTATIONS if after.as_array().is_some() => {
            return annotation_changes(before, after, old, new);
        }
        FORM_FIELDS => {
            return Ok(if extends_fields(before, Some(after), old, new)? {
                ChangeKind::AcroForm
            } else {
                ChangeKind::Unknown
            });
        }
        METADATA if after.as_stream().is_some() => return Ok(ChangeKind::Metadata),
        VALUE if plain_value(after) => return Ok(ChangeKind::FormValue),
        LOCK if before.is_none() && plain_lock(after) => return Ok(ChangeKind::SignatureField),
        INFO if plain_information(&new.document, Some(after)) => return Ok(ChangeKind::Metadata),
        _ => {}
    }
    let Some(dict) = after.as_dict() else {
        return Ok(ChangeKind::Unknown);
    };
    let old_dict = before.and_then(Object::as_dict);
    let keys = changed_keys(old_dict, dict);
    if roles & (PAGE | PAGES) != 0 {
        let node = roles & PAGES != 0 || new.inherits_annotations;
        return classify_page(old_dict, dict, &keys, old, new).map(|kind| {
            if node && kind != ChangeKind::PageContent {
                ChangeKind::Unknown
            } else {
                kind
            }
        });
    }
    match roles {
        CATALOG => classify_catalog(old_dict, dict, &keys, old, new),
        FORM => Ok(if extends_form(before, after, old, new)? {
            ChangeKind::AcroForm
        } else {
            ChangeKind::Unknown
        }),
        PERMISSIONS => Ok(if adds_certification(old_dict, dict) {
            ChangeKind::Signature
        } else {
            ChangeKind::Unknown
        }),
        SIGNATURE => Ok(signature_kind(dict)
            .filter(|_| before.is_none() && recognized(&keys, &SIGNATURE_KEYS))
            .unwrap_or(ChangeKind::Unknown)),
        FIELD | FIELD_WIDGET => Ok(classify_field(before, dict, &keys, field)),
        ANNOTATION => Ok(classify_annotation(old_dict, dict)),
        _ => Ok(ChangeKind::Unknown),
    }
}

fn classify_annotation(before: Option<&Dict>, after: &Dict) -> ChangeKind {
    if !plain_markup(after)
        || before.is_some_and(|dict| {
            !removable_markup(dict) || dict.get(b"Subtype") != after.get(b"Subtype")
        })
    {
        ChangeKind::Unknown
    } else if before.is_none() && plain_link(after) {
        ChangeKind::Link
    } else {
        ChangeKind::Annotation
    }
}

fn plain_value(value: &Object) -> bool {
    match value {
        Object::Array(items) => items.iter().all(|item| item.as_string().is_some()),
        Object::Name(_) | Object::String(_) => true,
        Object::Bool(_)
        | Object::Dict(_)
        | Object::Integer(_)
        | Object::Null
        | Object::Real(_)
        | Object::Ref(_)
        | Object::Stream(_) => false,
    }
}

fn plain_lock(value: &Object) -> bool {
    let known: [&[u8]; 4] = [b"Type", b"Action", b"Fields", b"P"];
    matches!(value, Object::Dict(dict) if dict
        .entries
        .iter()
        .all(|(key, item)| known.contains(&key.as_slice()) && plain_extensions(item)))
}

fn classify_field(
    before: Option<&Object>,
    after: &Dict,
    keys: &[&[u8]],
    field: FieldKind,
) -> ChangeKind {
    let dated = after
        .get(b"M")
        .is_none_or(|date| date.as_string().is_some());
    let accepted: &[&[u8]] = match (field, before.is_some()) {
        (FieldKind::Other, true) if dated && keys.iter().any(|key| *key != b"M") => {
            &[b"V", b"AS", b"AP", b"I", b"TI", b"M"]
        }
        (FieldKind::Signature | FieldKind::Signing, true) => &[
            b"V", b"AP", b"AS", b"F", b"Ff", b"P", b"MK", b"DA", b"Q", b"Type", b"Lock",
        ],
        (FieldKind::Signature | FieldKind::Signing, false) => &[
            b"Type", b"Subtype", b"FT", b"T", b"Kids", b"Parent", b"V", b"F", b"P", b"Rect", b"AP",
            b"Ff", b"Lock", b"TU", b"TM", b"SV", b"MK", b"BS", b"Border", b"AS", b"DA", b"Q",
        ],
        (FieldKind::Other | FieldKind::Signed, _) => return ChangeKind::Unknown,
    };
    let signing_date = matches!(field, FieldKind::Signing) && dated;
    if keys
        .iter()
        .any(|key| !(accepted.contains(key) || signing_date && *key == b"M"))
    {
        ChangeKind::Unknown
    } else if matches!(field, FieldKind::Other) {
        ChangeKind::FormValue
    } else {
        ChangeKind::SignatureField
    }
}

fn classify_page(
    before: Option<&Dict>,
    after: &Dict,
    keys: &[&[u8]],
    old: &Graph<'_>,
    new: &Graph<'_>,
) -> Outcome<ChangeKind> {
    if keys.iter().any(|key| {
        PAGE_GEOMETRY.contains(key)
            || matches!(*key, b"Contents" | b"Resources" | b"Kids" | b"Count")
    }) {
        return Ok(ChangeKind::PageContent);
    }
    if recognized(keys, &[b"Annots"]) && !keys.is_empty() {
        return annotation_changes(
            before.and_then(|dict| dict.get(b"Annots")),
            after.get(b"Annots").unwrap_or(&Object::Array(Vec::new())),
            old,
            new,
        );
    }
    Ok(ChangeKind::Unknown)
}

fn classify_validation_data(before: Option<&Object>, after: &Object, roles: u32) -> ChangeKind {
    if roles == DSS_ITEMS {
        return if matches!(
            after,
            Object::Array(_) | Object::Integer(_) | Object::Stream(_) | Object::String(_)
        ) {
            ChangeKind::Dss
        } else {
            ChangeKind::Unknown
        };
    }
    let Object::Dict(dict) = after else {
        return ChangeKind::Unknown;
    };
    let kept = before
        .and_then(Object::as_dict)
        .is_none_or(|existing| keeps_keys(existing, dict));
    let accepted = match roles {
        DSS => validation_store(dict),
        DSS_ENTRIES => true,
        DSS_ENTRY => dict.entries.iter().all(|(key, _)| {
            matches!(
                key.as_slice(),
                b"Type" | b"Cert" | b"OCSP" | b"CRL" | b"TS" | b"TU"
            )
        }),
        _ => false,
    };
    if kept && accepted {
        ChangeKind::Dss
    } else {
        ChangeKind::Unknown
    }
}

fn validation_store(dict: &Dict) -> bool {
    dict.entries.iter().all(|(key, _)| {
        matches!(
            key.as_slice(),
            b"Type" | b"VRI" | b"Certs" | b"OCSPs" | b"CRLs"
        )
    })
}

fn keeps_keys(before: &Dict, after: &Dict) -> bool {
    before
        .entries
        .iter()
        .all(|(key, _)| after.get(key).is_some())
}

fn classify_catalog(
    before: Option<&Dict>,
    after: &Dict,
    keys: &[&[u8]],
    old: &Graph<'_>,
    new: &Graph<'_>,
) -> Outcome<ChangeKind> {
    let changed = |key: &[u8]| keys.contains(&key);
    let accepted = keys.iter().all(|key| {
        matches!(
            *key,
            b"AcroForm" | b"Perms" | b"DSS" | b"Extensions" | b"Metadata"
        )
    }) && before.is_some_and(|dict| keeps_keys(dict, after))
        && !keys.is_empty()
        && (!changed(b"Extensions") || after.get(b"Extensions").is_some_and(plain_extensions));
    if !accepted {
        return Ok(ChangeKind::CatalogOther);
    }
    if changed(b"Perms") {
        let certified = match after.get(b"Perms") {
            Some(Object::Dict(current)) => adds_certification(
                before
                    .and_then(|dict| dict.get(b"Perms"))
                    .and_then(Object::as_dict),
                current,
            ),
            _ => false,
        };
        if !certified {
            return Ok(ChangeKind::CatalogOther);
        }
    }
    if changed(b"AcroForm") {
        let extended = match after.get(b"AcroForm") {
            Some(form) => extends_form(
                before.and_then(|dict| dict.get(b"AcroForm")),
                form,
                old,
                new,
            )?,
            None => false,
        };
        return Ok(if extended && !changed(b"DSS") {
            ChangeKind::AcroForm
        } else {
            ChangeKind::CatalogOther
        });
    }
    if changed(b"Perms") {
        return Ok(if changed(b"DSS") {
            ChangeKind::CatalogOther
        } else {
            ChangeKind::Signature
        });
    }
    if changed(b"DSS") {
        let current = match after.get(b"DSS") {
            Some(value) => new.document.follow(value)?,
            None => Rc::new(Object::Null),
        };
        let previous = match before.and_then(|dict| dict.get(b"DSS")) {
            Some(value) => Some(old.document.follow(value)?),
            None => None,
        };
        let kind = classify_validation_data(previous.as_deref(), &current, DSS);
        return Ok(if kind == ChangeKind::Dss {
            kind
        } else {
            ChangeKind::CatalogOther
        });
    }
    Ok(ChangeKind::Metadata)
}

fn adds_certification(before: Option<&Dict>, after: &Dict) -> bool {
    recognized(&changed_keys(before, after), &[b"DocMDP"])
        && before.is_none_or(|dict| dict.get(b"DocMDP").is_none())
}

fn extends_form(
    before: Option<&Object>,
    after: &Object,
    old: &Graph<'_>,
    new: &Graph<'_>,
) -> Outcome<bool> {
    let previous = before.map(|value| old.document.follow(value)).transpose()?;
    let existing = previous.as_deref().and_then(Object::as_dict);
    let resolved = new.document.follow(after)?;
    let Some(form) = resolved.as_dict() else {
        return Ok(false);
    };
    let flags = |dict: Option<&Dict>| {
        dict.and_then(|entries| entries.get(b"SigFlags"))
            .and_then(Object::as_integer)
            .unwrap_or(0)
    };
    let keys = changed_keys(existing, form);
    let flagged = !keys.contains(&b"SigFlags".as_slice())
        || (flags(Some(form)) & 1 != 0 && flags(existing) & !flags(Some(form)) == 0);
    Ok(flagged
        && recognized(&keys, &[b"Fields", b"SigFlags"])
        && extends_fields(
            existing.and_then(|dict| dict.get(b"Fields")),
            form.get(b"Fields"),
            old,
            new,
        )?)
}

fn extends_fields(
    before: Option<&Object>,
    after: Option<&Object>,
    old: &Graph<'_>,
    new: &Graph<'_>,
) -> Outcome<bool> {
    let previous = resolved_list(&old.document, before)?;
    let current = resolved_list(&new.document, after)?;
    let (known, listed) = (reference_set(&previous), reference_set(&current));
    let kept = previous.iter().all(|field| {
        field.as_reference().map_or_else(
            || current.contains(field),
            |reference| listed.contains(&reference.number),
        )
    });
    Ok(kept
        && current.iter().all(|field| {
            field.as_reference().map_or_else(
                || previous.contains(field),
                |reference| {
                    known.contains(&reference.number)
                        || (new.holds(reference, SIGNATURE_FIELD)
                            && !old.holds(reference, SIGNATURE_FIELD))
                },
            )
        }))
}

fn plain_extensions(value: &Object) -> bool {
    match value {
        Object::Dict(dict) => dict.entries.iter().all(|(_, item)| plain_extensions(item)),
        Object::Array(items) => items.iter().all(plain_extensions),
        Object::Integer(_) | Object::Name(_) | Object::String(_) => true,
        Object::Bool(_) | Object::Null | Object::Real(_) | Object::Ref(_) | Object::Stream(_) => {
            false
        }
    }
}

fn plain_information(document: &Document<'_>, value: Option<&Object>) -> bool {
    value
        .and_then(|object| document.follow(object).ok())
        .is_some_and(|object| {
            matches!(&*object, Object::Dict(_))
                && object.as_dict().is_some_and(|dict| {
                    dict.entries.iter().all(|(_, item)| {
                        matches!(item, Object::Name(_) | Object::Null | Object::String(_))
                    })
                })
        })
}

fn permanent_id(trailer: &Dict) -> Option<&Object> {
    trailer.get(b"ID")?.as_array()?.first()
}

fn page_dependencies_changed(old: &[Page], new: &[Page]) -> bool {
    old.len() != new.len()
        || old.iter().zip(new).any(|(before, after)| {
            before.obj_ref != after.obj_ref
                || before.info != after.info
                || before.resources_ref != after.resources_ref
                || before.resources != after.resources
                || before.dict.get(b"Contents") != after.dict.get(b"Contents")
        })
}

fn pending_steps(
    index: &RevisionIndex<'_>,
    positions: Range<usize>,
) -> Outcome<(Entries, Vec<PendingStep>)> {
    let terminals = index
        .structure
        .terminals
        .get(positions.start..=positions.end)
        .unwrap_or_default();
    let Some((&first, later)) = terminals.split_first() else {
        return Ok((Entries::default(), Vec::new()));
    };
    let population = index.entries(first)?;
    let mut steps = Vec::with_capacity(later.len());
    let mut previous = first;
    let mut advanced: Option<Entries> = None;
    for (position, &terminal) in positions.zip(later) {
        let current = index.entries(terminal)?;
        let changed = changed_entries(advanced.as_ref().unwrap_or(&population), &current);
        steps.push(PendingStep {
            aged: aged_entries(&current),
            holders: changed
                .iter()
                .map(|(_, new, _)| match new {
                    Some(Entry::Compressed { stream, .. }) => current.get(*stream),
                    None | Some(Entry::Free { .. } | Entry::Uncompressed { .. }) => None,
                })
                .collect(),
            ambiguous: index.irregular(previous, None),
            irregular: index.irregular(terminal, Some(previous)),
            unlisted: unlisted_objects(index, previous, terminal, &changed),
            changed,
            position,
            previous,
            revision_end: terminal.end(index.pdf),
        });
        previous = terminal;
        advanced = Some(current);
    }
    Ok((population, steps))
}

fn aged_entries(entries: &Entries) -> Vec<(u64, u64)> {
    entries
        .rows
        .iter()
        .filter_map(|&(number, entry)| match entry {
            Entry::Uncompressed { generation, .. } if generation != 0 => Some((number, generation)),
            Entry::Compressed { .. } | Entry::Free { .. } | Entry::Uncompressed { .. } => None,
        })
        .collect()
}

fn changed_entries(previous: &Entries, current: &Entries) -> Vec<ChangedEntry> {
    let mut changed = Vec::new();
    for &(number, entry) in &current.rows {
        let old = previous.get(number);
        if !same_entry(previous, current, old, Some(entry)) {
            changed.push((number, Some(entry), old));
        }
    }
    for &(number, entry) in &previous.rows {
        if current.get(number).is_none() {
            changed.push((number, None, Some(entry)));
        }
    }
    changed
}

fn unlisted_objects(
    index: &RevisionIndex<'_>,
    previous: Terminal,
    terminal: Terminal,
    changed: &[ChangedEntry],
) -> Vec<u64> {
    let appended = &index.structure.appended;
    let window = appended.partition_point(|(_, start)| *start < previous.eof_end)
        ..appended.partition_point(|(_, start)| *start < terminal.eof_end);
    appended
        .get(window)
        .unwrap_or_default()
        .iter()
        .filter(|&&(number, start)| {
            let owned = match listed_entry(changed, number) {
                Some(Entry::Uncompressed { offset, .. }) => usize::try_from(offset)
                    .ok()
                    .and_then(|from| index.pdf.get(from..start))
                    .is_some_and(|gap| gap.iter().copied().all(is_whitespace)),
                None | Some(Entry::Compressed { .. } | Entry::Free { .. }) => false,
            };
            !owned && index.structure.source(start).is_none()
        })
        .map(|(number, _)| *number)
        .collect()
}

fn compare_steps(
    revision: &DocumentRevisions<'_>,
    index: &RevisionIndex<'_>,
    positions: Range<usize>,
) -> Outcome<()> {
    let limits = Limits::default();
    let (population, pending) = pending_steps(index, positions)?;
    let Some(first) = pending.first() else {
        return Ok(());
    };
    let open =
        |end: usize| Document::open(index.pdf.get(..end).unwrap_or_default(), &limits).map(Rc::new);
    let mut old = open(first.previous.end(index.pdf))?;
    let mut earlier = Graph::read(&old)?;
    let mut targets: Vec<u64> = pending
        .iter()
        .flat_map(|step| &step.changed)
        .map(|&(number, _, _)| number)
        .collect();
    sort_total(&mut targets, &Ord::cmp);
    targets.dedup();
    let aged = aged_entries(&population);
    let mut references = References::new(&targets, &aged);
    if !targets.is_empty() {
        let mut rows = population
            .rows
            .iter()
            .map(|&(number, entry)| (number, Some(entry)));
        references.gather(index, &old, &mut rows)?;
    }
    for step in &pending {
        let new = open(step.revision_end)?;
        let graph = Graph::read(&new)?;
        let mut fresh = References::new(&targets, &step.aged);
        let mut rows = step
            .changed
            .iter()
            .map(|&(number, entry, _)| (number, entry));
        fresh.gather(index, &new, &mut rows)?;
        for (_, value) in &new.trailer().entries {
            fresh.collect(value, TRAILER, [None, None]);
        }
        let pair = Pair {
            timestamped: graph
                .timestamp_fields
                .iter()
                .any(|field| !earlier.holds(*field, TIMESTAMP_FIELD)),
            ambiguous: step.ambiguous
                || references
                    .conflicted
                    .iter()
                    .any(|source| earlier.role(*source) & !TRACKED_WHOLE != 0),
            fresh: &fresh,
            index,
            links: OnceCell::new(),
            new: graph,
            old: earlier,
            references: &references,
            step,
            strayed: fresh
                .strays
                .values
                .iter()
                .filter(|pair| references.strays.get(stray_key(**pair)).is_none())
                .map(|(source, _)| *source)
                .collect(),
        };
        let mut found = pair.collect()?;
        if !revision.draft() {
            pair.mark_paintings(&mut found, &revision.cache.work)?;
        }
        earlier = pair.new;
        revision.remember(step.position, Rc::new(found));
        references.absorb(&step.changed, fresh, &old)?;
        old = new;
    }
    Ok(())
}

#[expect(
    clippy::module_name_repetitions,
    reason = "the internal ABI retains the existing PDF operation names"
)]
pub fn revision_changes(pdf: &[u8], from: usize) -> Outcome<RevisionChanges> {
    revision_changes_in(&DocumentRevisions::new(pdf), from)
}

#[inline]
pub fn revision_changes_in(
    revision: &DocumentRevisions<'_>,
    from: usize,
) -> Outcome<RevisionChanges> {
    let pdf = revision.bytes();
    let index = revision.index()?;
    let terminal = index
        .structure
        .terminal_for_range(pdf, from)
        .ok_or_else(|| {
            Failure::new(
                FailureCode::IncompleteRevision,
                "fromRevisionEnd does not identify a complete PDF revision",
            )
        })?;
    let from_revision_index = index
        .structure
        .terminals
        .iter()
        .position(|candidate| candidate.eof_end == terminal.eof_end)
        .ok_or_else(|| Failure::invalid("missing PDF revision terminal"))?;
    let signed = Document::open(pdf.get(..from).unwrap_or_default(), &Limits::default())?;
    let mut result = RevisionChanges {
        changes: Vec::new(),
        covering_checked: true,
        from_revision_index,
        page_content_changed: false,
        policies: signature_policies(&signed, &index)?,
    };
    let last = index.structure.terminals.len().saturating_sub(1);
    let missing = |position: &usize| revision.step(*position).is_none();
    if let Some(start) = (from_revision_index..last).find(missing) {
        let end = (start..last)
            .find(|position| !missing(position))
            .unwrap_or(last);
        compare_steps(revision, &index, start..end)?;
    }
    let mut steps = Vec::new();
    for position in from_revision_index..last {
        let step = revision
            .step(position)
            .ok_or_else(|| Failure::invalid("missing PDF revision comparison"))?;
        let start = result.changes.len();
        result.changes.extend_from_slice(&step.changes);
        result.page_content_changed |= step.page_content_changed;
        if result.changes.len() > MAX_REVISION_WORK {
            return Err(Failure::limit("too many PDF revision changes"));
        }
        steps.push((start, step));
    }
    mark_covering(revision, &signed, &steps, &mut result.changes)?;
    result.covering_checked =
        !revision.cache.work.exhausted() || steps.iter().all(|(_, step)| step.changes.is_empty());
    Ok(result)
}

fn flag(changes: &mut [Change], (start, step): &Placed, mark: &Mark) {
    let shared = if mark.change.is_none() {
        step.painting.as_slice()
    } else {
        &[]
    };
    for at in mark.change.iter().chain(shared) {
        if let Some(change) = changes.get_mut(start.saturating_add(*at)) {
            change.covers = true;
        }
    }
}

fn mark_covering(
    revision: &DocumentRevisions<'_>,
    signed: &Document<'_>,
    steps: &[Placed],
    changes: &mut [Change],
) -> Outcome<()> {
    let mut marked: Keyed<Vec<(&Placed, &Mark)>> = Keyed::default();
    for holder in steps {
        for mark in &holder.1.marks {
            match mark.page {
                Some(page) => marked.update(page, |marks| marks.push((holder, mark))),
                None => flag(changes, holder, mark),
            }
        }
    }
    if marked.len() == 0 {
        return Ok(());
    }
    let edits = steps
        .iter()
        .filter(|(_, step)| step.page_content_changed)
        .count();
    let work = &revision.cache.work;
    let mut session = Session::default();
    let mut reader = Reader {
        document: signed,
        session: &mut session,
        work,
    };
    for page in &signed.pages()? {
        if work.exhausted() {
            break;
        }
        let Some((key, marks)) = page.obj_ref.and_then(|key| Some((key, marked.get(key)?))) else {
            continue;
        };
        let cached = revision
            .cache
            .texts
            .borrow()
            .iter()
            .find(|(page_ref, version, _)| *page_ref == key && *version == edits)
            .map(|(_, _, areas)| Rc::clone(areas));
        let areas = cached.unwrap_or_else(|| {
            let read: Rc<[[f64; 4]]> = reader.page_text(page).into();
            let mut known = revision.cache.texts.borrow_mut();
            known.push((key, edits, Rc::clone(&read)));
            read
        });
        let mut covered = vec![false; marks.len()];
        let mut check = |texts: &[[f64; 4]], own: Option<(u32, bool)>| {
            for (found, (_, mark)) in covered.iter_mut().zip(marks) {
                if *found {
                    continue;
                }
                if let Some((_, widget)) = own.filter(|(owner, _)| mark.owner == Some(*owner)) {
                    *found = !widget && !texts.is_empty();
                    continue;
                }
                if !work.spend(texts.len()) {
                    return;
                }
                *found = texts.iter().any(|text| covers(mark.area, *text));
            }
        };
        check(&areas, None);
        for item in page_annotations(signed, page)? {
            let annotation = signed.follow(&item)?;
            let Some(dict) = annotation.as_dict() else {
                continue;
            };
            let widget = dict.name(b"Subtype") == Some(b"Widget");
            let own = annotation_number(signed, &item).map(|number| (number, widget));
            let rect = dict
                .get(b"Rect")
                .and_then(|rect| signed.rect(rect).ok().flatten())
                .unwrap_or(NOWHERE);
            let reached = marks.iter().any(|(_, mark)| {
                own.is_some_and(|(owner, _)| mark.owner == Some(owner)) || touches(mark.area, rect)
            });
            if work.spend(marks.len()) && reached {
                check(&reader.annotation_text(page, dict), own);
            }
        }
        for ((holder, mark), found) in marks.iter().zip(covered) {
            if found {
                flag(changes, holder, mark);
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::super::ResidentDocument;
    use super::*;
    use crate::syntax::{Grammar, Parser};
    use crate::test_pdf::{build, document, page};
    use crate::write::{Body, Changes, incremental};

    const SIGNED_PAGE: &str = "BT /F1 12 Tf 100 100 Td (Total due: 100) Tj 0 -40 Td (Name: ______________) Tj 250 0 Td (-) Tj ET";

    #[test]
    fn identifies_timestamps_dss_annotations_and_inherited_page_resources() {
        let limits = Limits::default();
        let pdf = build(&[
            (1, "<< /Type /Catalog /Pages 2 0 R >>".to_owned()),
            (
                2,
                "<< /Type /Pages /Kids [3 0 R] /Count 1 /Resources << >> >>".to_owned(),
            ),
            (
                3,
                "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >>".to_owned(),
            ),
        ]);
        let base = Document::open(&pdf, &limits).unwrap();
        let mut updates = Changes::default();
        for (number, syntax) in [
            (
                1,
                "<< /Type /Catalog /Pages 2 0 R /DSS 4 0 R /AcroForm << /Fields [7 0 R] /SigFlags 3 >> >>",
            ),
            (
                2,
                "<< /Type /Pages /Kids [3 0 R] /Count 1 /Resources << /Font << /F1 10 0 R >> >> >>",
            ),
            (
                3,
                "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Annots [11 0 R] >>",
            ),
            (4, "<< /Type /DSS /VRI 5 0 R >>"),
            (5, "<< /123456 6 0 R >>"),
            (6, "<< /Cert [9 0 R] >>"),
            (7, "<< /T (Timestamp) /FT /Sig /V 8 0 R >>"),
            (
                8,
                "<< /Type /DocTimeStamp /SubFilter /ETSI.RFC3161 /ByteRange [0 0 0 0] /Contents <00> >>",
            ),
            (9, "<ABCD>"),
            (10, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"),
            (
                11,
                "<< /Type /Annot /Subtype /Text /Rect [10 10 20 20] /Contents (Note) >>",
            ),
        ] {
            let object = Parser::new(syntax.as_bytes(), 0, 32, Grammar::Object)
                .parse_object()
                .unwrap();
            updates.insert(
                number,
                Body {
                    data: None,
                    generation: 0,
                    object,
                },
            );
        }
        let output = incremental(&base, &updates).unwrap();
        let report = revision_changes(&output, pdf.len()).unwrap();
        assert!(report.page_content_changed);
        for (number, kind) in [
            (1, ChangeKind::CatalogOther),
            (3, ChangeKind::Annotation),
            (4, ChangeKind::Dss),
            (5, ChangeKind::Dss),
            (6, ChangeKind::Dss),
            (7, ChangeKind::SignatureField),
            (8, ChangeKind::DocTimeStamp),
            (9, ChangeKind::Dss),
            (10, ChangeKind::PageContent),
            (11, ChangeKind::Annotation),
        ] {
            let found = report
                .changes
                .iter()
                .find(|change| change.reference.number == number)
                .unwrap();
            assert_eq!(found.kind, kind, "object {number}");
        }
    }

    #[test]
    fn only_borderless_uri_links_without_appearance_are_plain_links() {
        let limits = Limits::default();
        let pdf = build(&[
            (1, "<< /Type /Catalog /Pages 2 0 R >>".to_owned()),
            (
                2,
                "<< /Type /Pages /Kids [3 0 R] /Count 1 /Resources << >> >>".to_owned(),
            ),
            (
                3,
                "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >>".to_owned(),
            ),
        ]);
        let base = Document::open(&pdf, &limits).unwrap();
        for (link, kind) in [
            (
                "/Border [0 0 0] /F 4 /A << /S /URI /URI (https://example.test) >>",
                ChangeKind::Link,
            ),
            (
                "/Border [0 0 1] /A << /S /URI /URI (https://example.test) >>",
                ChangeKind::Annotation,
            ),
            (
                "/Border [0 0 0] /A << /S /JavaScript /JS (app.alert\\(1\\)) >>",
                ChangeKind::Unknown,
            ),
            (
                "/Border [0 0 0] /A << /S /URI /URI (javascript:app.alert\\(1\\)) >>",
                ChangeKind::Unknown,
            ),
            (
                "/Border [0 0 0] /A << /S /URI /URI (http://example.test) >>",
                ChangeKind::Annotation,
            ),
            (
                "/Border [0 0 0] /AA << /E << /S /URI /URI (https://example.test) >> >>",
                ChangeKind::Unknown,
            ),
            (
                "/Border [0 0 0] /AP << /N 5 0 R >> /A << /S /URI /URI (https://example.test) >>",
                ChangeKind::Annotation,
            ),
            (
                "/Border [0 0 0] /A << /S /URI /URI (https://example.test) /Next 5 0 R >>",
                ChangeKind::Unknown,
            ),
        ] {
            let mut updates = Changes::default();
            for (number, syntax) in [
                (
                    3,
                    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Annots [4 0 R] >>"
                        .to_owned(),
                ),
                (
                    4,
                    format!("<< /Type /Annot /Subtype /Link /Rect [10 10 90 30] {link} >>"),
                ),
            ] {
                let object = Parser::new(syntax.as_bytes(), 0, 32, Grammar::Object)
                    .parse_object()
                    .unwrap();
                updates.insert(
                    number,
                    Body {
                        data: None,
                        generation: 0,
                        object,
                    },
                );
            }
            let output = incremental(&base, &updates).unwrap();
            let report = revision_changes(&output, pdf.len()).unwrap();
            for number in [3, 4] {
                let found = report
                    .changes
                    .iter()
                    .find(|change| change.reference.number == number)
                    .unwrap();
                assert_eq!(found.kind, kind, "object {number}: {link}");
            }
        }
    }

    #[test]
    fn finds_intermediate_page_changes_and_unclassified_added_objects() {
        let limits = Limits::default();
        let pdf = document(&[page("q Q".to_owned())], &[]);
        let first = Document::open(&pdf, &limits).unwrap();
        let mut changes = Changes::default();
        let contents = first
            .load(ObjRef {
                number: 11,
                generation: 0,
            })
            .unwrap();
        changes.insert(
            11,
            Body {
                data: Some(b"q 0 0 20 10 re f Q".to_vec()),
                object: (*contents).clone(),
                generation: 0,
            },
        );
        changes.insert(
            12,
            Body {
                data: None,
                object: Object::Integer(42),
                generation: 0,
            },
        );
        let second = incremental(&first, &changes).unwrap();
        let updated = Document::open(&second, &limits).unwrap();
        let mut other = Changes::default();
        other.insert(
            12,
            Body {
                data: None,
                object: Object::Integer(43),
                generation: 0,
            },
        );
        let third = incremental(&updated, &other).unwrap();
        let result = revision_changes(&third, pdf.len()).unwrap();
        assert!(result.page_content_changed);
        assert_eq!(result.changes.len(), 3);
        assert!(
            result
                .changes
                .iter()
                .any(|change| change.reference.number == 11
                    && change.kind == ChangeKind::PageContent)
        );
        assert!(
            result
                .changes
                .iter()
                .any(|change| change.reference.number == 12
                    && change.kind == ChangeKind::Unknown
                    && change.added
                    && change.revision_end == second.len())
        );
        assert!(
            !revision_changes(&third, second.len())
                .unwrap()
                .page_content_changed
        );
        assert_eq!(
            revision_changes(&third, 100).unwrap_err().code,
            FailureCode::IncompleteRevision
        );
        assert_eq!(
            revision_changes(&third, third.len()).unwrap().changes,
            Vec::<Change>::new()
        );
    }

    #[test]
    fn classifies_page_geometry_tamper_as_page_content_change() {
        let limits = Limits::default();
        let pdf = build(&[
            (1, "<< /Type /Catalog /Pages 2 0 R >>".to_owned()),
            (2, "<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_owned()),
            (
                3,
                "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] >>".to_owned(),
            ),
        ]);
        for tampered_page in [
            "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /CropBox [0 400 600 800] >>",
            "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Rotate 90 >>",
            "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 400] >>",
        ] {
            let doc = Document::open(&pdf, &limits).unwrap();
            let mut changes = Changes::default();
            changes.insert(
                3,
                Body {
                    data: None,
                    object: Parser::new(tampered_page.as_bytes(), 0, 32, Grammar::Object)
                        .parse_object()
                        .unwrap(),
                    generation: 0,
                },
            );
            let updated = incremental(&doc, &changes).unwrap();
            let result = revision_changes(&updated, pdf.len()).unwrap();
            assert!(
                result.page_content_changed,
                "expected page_content_changed for {tampered_page}"
            );
            assert!(
                result
                    .changes
                    .iter()
                    .any(|c| c.reference.number == 3 && c.kind == ChangeKind::PageContent),
                "expected PageContent change for {tampered_page}"
            );
        }
    }

    fn signed_page() -> Vec<u8> {
        build(&[
            (1, "<< /Type /Catalog /Pages 2 0 R >>".to_owned()),
            (2, "<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_owned()),
            (
                3,
                "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>"
                    .to_owned(),
            ),
            (
                4,
                format!(
                    "<< /Length {} >>\nstream\n{SIGNED_PAGE}\nendstream",
                    SIGNED_PAGE.len()
                ),
            ),
            (
                5,
                "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>".to_owned(),
            ),
        ])
    }

    fn update(pdf: &[u8], objects: &[(u32, &str, Option<&str>)]) -> Vec<u8> {
        let document = Document::open(pdf, &Limits::default()).unwrap();
        let mut changes = Changes::default();
        for &(number, source, data) in objects {
            let object = Parser::new(source.as_bytes(), 0, 32, Grammar::Object)
                .parse_object()
                .unwrap();
            changes.insert(
                number,
                Body {
                    data: data.map(|text| text.as_bytes().to_vec()),
                    object: match (object, data) {
                        (Object::Dict(dict), Some(_)) => Object::Stream(Stream {
                            data: 0..0,
                            decrypted: None,
                            dict,
                        }),
                        (other, _) => other,
                    },
                    generation: 0,
                },
            );
        }
        incremental(&document, &changes).unwrap()
    }

    fn annotation_covers(pdf: &[u8], page: &str, annotation: &str) -> bool {
        let holder = format!(
            "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> {page} /Annots [6 0 R] >>"
        );
        let updated = update(
            pdf,
            &[
                (3, &holder, None),
                (
                    6,
                    &format!("<< /Type /Annot /P 3 0 R {annotation} >>"),
                    None,
                ),
                (
                    7,
                    "<< /Type /XObject /Subtype /Form /BBox [0 0 90 20] >>",
                    Some(""),
                ),
            ],
        );
        revision_changes(&updated, pdf.len())
            .unwrap()
            .changes
            .iter()
            .any(|change| change.covers)
    }

    #[test]
    fn marks_annotations_that_may_paint_over_signed_text() {
        let pdf = signed_page();
        for (annotation, expected) in [
            (
                "/Subtype /Stamp /AP << /N 7 0 R >> /Rect [95 95 185 115]",
                true,
            ),
            (
                "/Subtype /Stamp /AP << /N 7 0 R >> /Rect [185 115 95 95]",
                true,
            ),
            (
                "/Subtype /Stamp /AP << /N 7 0 R >> /Rect [95 95 185 115] /F 2",
                true,
            ),
            (
                "/Subtype /Stamp /AP << /N 7 0 R >> /Rect [300 95 390 115]",
                false,
            ),
            (
                "/Subtype /Stamp /AP << /N 7 0 R >> /Rect [100 100 100 100]",
                false,
            ),
            (
                "/Subtype /Stamp /AP << /N 7 0 R >> /Rect [100 100 170 100]",
                false,
            ),
            (
                "/Subtype /Stamp /AP << /N 7 0 R >> /Rect [300 95 390]",
                true,
            ),
            (
                "/Subtype /Stamp /AP << /N 7 0 R >> /Rect [300 /x 390 115]",
                true,
            ),
            (
                "/Subtype /Stamp /AP << /N 7 0 R >> /Rect [300 95 390 115 0]",
                true,
            ),
            (
                "/Subtype /Stamp /AP << /N 7 0 R >> /Rect [300 95 9999999 115]",
                true,
            ),
            ("/Subtype /Stamp /AP << /N 7 0 R >>", true),
            (
                "/Subtype /Stamp /AP << /N 7 0 R >> /Rect [145 55 230 75]",
                false,
            ),
            (
                "/Subtype /Stamp /AP << /N 7 0 R >> /Rect [345 55 360 75]",
                true,
            ),
            (
                "/Subtype /Stamp /AP << /N 7 0 R >> /Rect [95 55 140 75]",
                true,
            ),
            ("/Subtype /Widget /Rect [95 95 185 115]", true),
            ("/Subtype /Widget /Rect [100 100 100 100]", false),
            ("/Subtype /Square /Rect [300 300 310 310]", true),
            ("/Subtype /Highlight /Rect [300 300 310 310]", true),
            (
                "/Subtype /Square /Rect [300 300 310 310] /AP << /N 7 0 R >>",
                false,
            ),
            (
                "/Subtype /Square /Rect [300 300 310 310] /AP << /N << /On 7 0 R >> >>",
                true,
            ),
            (
                "/Subtype /Link /Border [0 0 9] /Rect [100 115 185 130]",
                true,
            ),
            (
                "/Subtype /Link /Border [0 0 -9] /Rect [100 115 185 130]",
                true,
            ),
            (
                "/Subtype /Link /BS << /W 9 >> /Rect [100 115 185 130]",
                true,
            ),
            (
                "/Subtype /Link /BS << /W 0 >> /Border [0 0 9] /Rect [100 115 185 130]",
                false,
            ),
            (
                "/Subtype /Link /BS null /Border [0 0 9] /Rect [100 115 185 130]",
                true,
            ),
            (
                "/Subtype /Link /BS [] /Border [0 0 9] /Rect [100 115 185 130]",
                true,
            ),
            (
                "/Subtype /Link /Border [0 0 /x] /Rect [100 300 185 330]",
                true,
            ),
            (
                "/Subtype /Link /Border [0 0 9] /AP << /N 7 0 R >> /Rect [100 115 185 130]",
                true,
            ),
            ("/Subtype /Link /Rect [100 115 185 130]", false),
            ("/Subtype /Popup /Rect [95 95 185 115]", false),
            (
                "/Subtype /Popup /AP << /N 7 0 R >> /Rect [95 95 185 115]",
                true,
            ),
            ("/Subtype /Text /Rect [120 114 121 115]", true),
            ("/Subtype /Text /Rect [300 114 301 115]", false),
            ("/Subtype /FileAttachment /Rect [300 114 301 115]", false),
            ("/Subtype /Sound /Rect [300 114 301 115]", true),
        ] {
            let covers = annotation_covers(&pdf, "", annotation);
            assert_eq!(covers, expected, "{annotation}");
        }
    }

    #[test]
    fn counts_both_orientations_of_an_upright_annotation() {
        let source = String::from_utf8(signed_page()).unwrap();
        for (rotate, below) in [
            (90_i32, "[60 35 80 95]"),
            (180_i32, "[180 60 240 90]"),
            (270_i32, "[180 55 200 115]"),
        ] {
            let page = format!("/Rotate {rotate}");
            let pdf = update(
                source.as_bytes(),
                &[(
                    3,
                    &format!(
                        "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> {page} >>"
                    ),
                    None,
                )],
            );
            for (kind, flags, expected) in [
                ("Stamp", 4_i32, false),
                ("Stamp", 16_i32, true),
                ("Text", 4_i32, true),
            ] {
                let annotation =
                    format!("/Subtype /{kind} /AP << /N 7 0 R >> /F {flags} /Rect {below}");
                assert_eq!(
                    annotation_covers(&pdf, &page, &annotation),
                    expected,
                    "{page} {annotation}"
                );
            }
        }
    }

    #[test]
    fn reads_the_height_of_drawn_glyphs_or_counts_the_whole_page() {
        let fonts = |matrix: &str, bounds: &str, size: &str| {
            build(&[
                (1, "<< /Type /Catalog /Pages 2 0 R >>".to_owned()),
                (2, "<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_owned()),
                (
                    3,
                    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>"
                        .to_owned(),
                ),
                (
                    4,
                    format!(
                        "<< /Length {} >>\nstream\nBT /F1 {size} Tf 100 100 Td (aa) Tj ET\nendstream",
                        size.len() + 32
                    ),
                ),
                (
                    5,
                    format!(
                        "<< /Type /Font /Subtype /Type3 /FontMatrix {matrix} /FontBBox {bounds} /FirstChar 97 /LastChar 97 /Widths [40] /CharProcs << /a 8 0 R >> /Encoding << /Differences [97 /a] >> >>"
                    ),
                ),
                (8, "<< /Length 0 >>\nstream\n\nendstream".to_owned()),
            ])
        };
        let upper = "/Subtype /Stamp /AP << /N 7 0 R >> /Rect [95 125 185 145]";
        let away = "/Subtype /Stamp /AP << /N 7 0 R >> /Rect [300 300 310 310]";
        for (matrix, bounds, size, expected) in [
            ("[1 0 0 1 0 0]", "[0 0 40 40]", "1", [true, false]),
            ("[0.01 0 0 0.01 0 0]", "[0 0 40 40]", "20", [false, false]),
            ("[1 0 0 1 0 0]", "[0 0 0 0]", "1", [true, true]),
            ("null", "[0 0 40 40]", "1", [true, true]),
        ] {
            let pdf = fonts(matrix, bounds, size);
            let found = [upper, away].map(|annotation| annotation_covers(&pdf, "", annotation));
            assert_eq!(found, expected, "{matrix} {bounds}");
        }
    }

    #[test]
    fn text_below_the_form_depth_limit_counts_as_not_checked() {
        for (depth, checked) in [(20_u32, true), (30, false)] {
            let page = "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Contents 4 0 R /Resources << /XObject << /N 20 0 R >> >>";
            let mut objects = vec![
                (1, "<< /Type /Catalog /Pages 2 0 R >>".to_owned()),
                (2, "<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_owned()),
                (3, format!("{page} >>")),
                (4, "<< /Length 5 >>\nstream\n/N Do\nendstream".to_owned()),
            ];
            for level in 20..20 + depth {
                let next = level + 1;
                objects.push((level, format!("<< /Type /XObject /Subtype /Form /BBox [0 0 600 800] /Resources << /XObject << /N {next} 0 R >> >> /Length 5 >>\nstream\n/N Do\nendstream")));
            }
            objects.push((
                20 + depth,
                "<< /Type /XObject /Subtype /Form /BBox [0 0 600 800] /Length 0 >>\nstream\n\nendstream"
                    .to_owned(),
            ));
            let pdf = build(&objects);
            let updated = update(
                &pdf,
                &[
                    (3, &format!("{page} /Annots [6 0 R] >>"), None),
                    (
                        6,
                        "<< /Type /Annot /Subtype /Square /Rect [10 10 20 20] /P 3 0 R >>",
                        None,
                    ),
                ],
            );
            let result = revision_changes(&updated, pdf.len()).unwrap();
            assert_eq!(result.covering_checked, checked, "{depth} forms");
        }
    }

    #[test]
    fn a_value_on_a_parent_field_marks_the_widgets_of_that_field() {
        let field =
            |value: &str| format!("<< /T (Note) /FT /Tx /Kids [6 0 R 9 0 R] /V ({value}) >>");
        let widget = |rect: &str| {
            format!("<< /Type /Annot /Subtype /Widget /Parent 8 0 R /P 3 0 R /Rect {rect} >>")
        };
        for (rect, expected) in [("[95 95 185 115]", true), ("[300 300 390 320]", false)] {
            let pdf = update(
                &signed_page(),
                &[
                    (
                        1,
                        "<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [8 0 R] >> >>",
                        None,
                    ),
                    (
                        3,
                        "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> /Annots [6 0 R 9 0 R] >>",
                        None,
                    ),
                    (6, &widget(rect), None),
                    (8, &field(""), None),
                    (9, &widget("[400 400 490 420]"), None),
                ],
            );
            let filled = update(&pdf, &[(8, &field("paid"), None)]);
            let result = revision_changes(&filled, pdf.len()).unwrap();
            assert_eq!(
                result
                    .changes
                    .iter()
                    .map(|change| (change.reference.number, change.covers))
                    .collect::<Vec<_>>(),
                [(8, expected)],
                "{rect}"
            );
        }
    }

    #[test]
    fn follows_an_annotation_listed_through_another_reference() {
        let stamp = |rect: &str| {
            format!("<< /Type /Annot /Subtype /Stamp /P 3 0 R /AP << /N 7 0 R >> /Rect {rect} >>")
        };
        let holder = "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> /Annots [6 0 R] >>";
        let form = "<< /Type /XObject /Subtype /Form /BBox [0 0 90 20] >>";
        let page = signed_page();
        let signed = update(
            &page,
            &[
                (3, holder, None),
                (6, "8 0 R", None),
                (7, form, Some("")),
                (8, &stamp("[300 300 390 320]"), None),
            ],
        );
        let listed = revision_changes(&signed, page.len()).unwrap();
        let kind = |number: u32| {
            let found = listed
                .changes
                .iter()
                .find(|change| change.reference.number == number);
            found.unwrap().kind
        };
        assert_eq!(kind(6), ChangeKind::Unknown);
        let moved = update(&signed, &[(8, &stamp("[95 95 185 115]"), None)]);
        let result = revision_changes(&moved, signed.len()).unwrap();
        assert!(result.changes.iter().any(|change| change.covers));
    }

    #[test]
    fn covering_names_only_revisions_that_hold_the_text() {
        let holder = |extra: &str| {
            format!(
                "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> /Annots [{extra}] >>"
            )
        };
        let note = |rect: &str, form: u32| {
            format!(
                "<< /Type /Annot /Subtype /FreeText /Rect {rect} /P 3 0 R /AP << /N {form} 0 R >> >>"
            )
        };
        let form = "<< /Type /XObject /Subtype /Form /BBox [0 0 200 20] /Resources << /Font << /F1 5 0 R >> >> >>";
        let first = signed_page();
        let second = update(
            &first,
            &[
                (3, &holder("6 0 R"), None),
                (6, &note("[300 300 500 320]", 7), None),
                (7, form, Some("BT /F1 12 Tf 2 5 Td (Agreed) Tj ET")),
            ],
        );
        for (rect, held) in [
            ("[300 300 340 320]", [false, true]),
            ("[400 300 500 320]", [false, false]),
            ("[95 95 185 115]", [true, true]),
        ] {
            let third = update(
                &second,
                &[
                    (3, &holder("6 0 R 8 0 R"), None),
                    (8, &note(rect, 9), None),
                    (9, form, Some("0 0 200 20 re f")),
                ],
            );
            let covers = [first.len(), second.len()].map(|end| {
                revision_changes(&third, end)
                    .unwrap()
                    .changes
                    .iter()
                    .any(|change| change.covers)
            });
            assert_eq!(covers, held, "{rect}");
        }
    }

    #[test]
    fn shared_steps_match_a_fresh_comparison_from_every_revision() {
        let first = signed_page();
        let second = update(&first, &[(6, "<< /Kind /Added >>", None)]);
        let third = update(
            &second,
            &[(
                3,
                "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Rotate 90 /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
                None,
            )],
        );
        let fourth = update(&third, &[(6, "<< /Kind /Again >>", None)]);
        let fifth = update(
            &fourth,
            &[(1, "<< /Type /Catalog /Pages 2 0 R /Lang (pt-BR) >>", None)],
        );
        let ends = [first.len(), second.len(), third.len(), fourth.len()];
        for order in [[0, 1, 2, 3], [3, 2, 1, 0], [1, 3, 0, 2]] {
            let shared = DocumentRevisions::new(&fifth);
            for from in order.map(|position: usize| ends[position]) {
                let reused = revision_changes_in(&shared, from).unwrap();
                let fresh = revision_changes(&fifth, from).unwrap();
                assert_eq!(reused.changes, fresh.changes, "from {from} in {order:?}");
                assert_eq!(reused.page_content_changed, fresh.page_content_changed);
                assert_eq!(reused.from_revision_index, fresh.from_revision_index);
            }
        }
        let steps = ends.map(|end| revision_changes(&fifth, end).unwrap().changes.len());
        assert_eq!(steps, [4, 3, 2, 1]);
    }

    #[test]
    fn refuses_a_previous_section_cycle() {
        let pdf = signed_page();
        let updated = update(&pdf, &[(6, "<< /Kind /Added >>", None)]);
        let text = String::from_utf8(updated).unwrap();
        let (head, tail) = text.rsplit_once("/Prev ").unwrap();
        let digits = tail.bytes().take_while(u8::is_ascii_digit).count();
        let section = text.rsplit_once("startxref\n").unwrap().1;
        let own = section.lines().next().unwrap();
        let cyclic = format!("{head}/Prev {own:0>digits$}{}", tail.split_at(digits).1);
        assert_eq!(
            revision_changes(cyclic.as_bytes(), pdf.len())
                .unwrap_err()
                .code,
            FailureCode::InvalidPdf
        );
    }

    #[test]
    fn a_draft_skips_the_covering_check() {
        let pdf = signed_page();
        let covered = update(
            &pdf,
            &[
                (
                    3,
                    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> /Annots [6 0 R] >>",
                    None,
                ),
                (
                    6,
                    "<< /Type /Annot /Subtype /Stamp /Rect [95 95 185 115] /P 3 0 R /AP << /N 7 0 R >> >>",
                    None,
                ),
                (
                    7,
                    "<< /Type /XObject /Subtype /Form /BBox [0 0 90 20] >>",
                    Some("0 0 90 20 re f"),
                ),
            ],
        );
        let appendix = covered.len() - pdf.len();
        let mut resident = ResidentDocument::allocate(pdf.len(), appendix).unwrap();
        resident.buffer().unwrap().copy_from_slice(&covered);
        let draft = resident.extended(appendix).unwrap();
        let checked = revision_changes_in(&draft.revision(), pdf.len()).unwrap();
        let mut verified = revision_changes(&covered, pdf.len()).unwrap();
        assert!(verified.changes.iter().any(|change| change.covers));
        assert!(checked.changes.iter().all(|change| !change.covers));
        for change in &mut verified.changes {
            change.covers = false;
        }
        assert_eq!(checked.changes, verified.changes);
    }
}
