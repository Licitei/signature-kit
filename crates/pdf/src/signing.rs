use alloc::rc::Rc;
use core::fmt::Write as _;
use core::mem::take;
use signature_kit_trace::{self as trace, Counter, Span};
use std::collections::{HashMap, HashSet};

use super::form_import::{badge_form, import_form};
use super::{
    Base, Changes, Dict, Document, Failure, Limits, MAX_ANNOTATIONS, MAX_FIELD_CHARACTERS,
    MAX_FIELD_DEPTH, MAX_FIELD_NAME, MAX_FIELD_NODES, MAX_SIGNATURE_CONTENTS, ObjRef, Object,
    Outcome, Reader, Step, Store, Target, annotation_items, appendable_revision,
    decode_text_string, dict_of, field_title, field_type, next_object_number, qualify, rect_tuple,
    standard_font, widen,
};
use crate::failure::FailureCode;
use crate::font_tables::encode_win_ansi;
use crate::inspection::visual_frame;
use crate::num::f64_to_i64;
use crate::png;
use crate::revision::{DocumentRevisions, Keyed, RevisionIndex};
use crate::syntax::find_bytes;
use crate::write::{incremental_update, number_object, rect_object, serialize};
use signature_kit_crypto::sha2::{Sha512Variant, sha256_parts, sha512_parts};

const REQUEST_MAGIC: u32 = 0x5250_5350;
const REQUEST_VERSION: u32 = 1;
const DEFAULT_DOC_MDP: u32 = 2;
const MAX_APPEARANCE_LINES: u32 = 1024;
const READ_ONLY: i64 = 1;
const PUSH_BUTTON: i64 = 0x0001_0000;
const MAX_RUBRIC_MARKS: u32 = 8;
const RUBRIC_PREFIX: &str = "rubric-";
const MAX_COORDINATE: f64 = 1_000_000.0;
const RANGE_WIDTH: usize = 10;
const RANGE_START: &[u8] = b"/ByteRange [";
const HOLE_START: &[u8] = b"]/Contents <";
const RANGE_PLACEHOLDER: i64 = 9_999_999_999;

#[derive(Debug)]
pub struct SignatureFields {
    pub doc_mdp: Option<u32>,
    pub fields: Vec<SignatureField>,
    pub other_names: Vec<String>,
    pub revisions: Vec<usize>,
    pub rotated_pages: Vec<[u32; 2]>,
    pub rubrics: Vec<RubricField>,
}

#[derive(Debug)]
pub struct RubricField {
    pub name: String,
    pub revision_end: Option<usize>,
    pub stamped: bool,
    pub widgets: Vec<Widget>,
}

#[derive(Debug)]
pub struct SignatureField {
    pub lock: Option<FieldLock>,
    pub name: String,
    pub reference: Option<ObjRef>,
    pub signed: bool,
    pub value: Option<SignatureValue>,
    pub widgets: Vec<Widget>,
}

#[derive(Debug)]
pub struct SignatureValue {
    pub byte_range: Option<[u64; 4]>,
    pub revision_end: Option<usize>,
    pub sub_filter: Option<Vec<u8>>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FieldLock {
    pub action: Option<String>,
    pub fields: Vec<String>,
}

#[derive(Clone, Debug)]
pub struct Widget {
    pub page: Option<u32>,
    pub rect: Option<[f64; 4]>,
    pub reference: Option<ObjRef>,
}

#[derive(Debug)]
pub struct PreparedSignature {
    pub byte_range: [usize; 4],
    pub contents_end: usize,
    pub contents_start: usize,
    pub pdf: Vec<u8>,
    pub sha256: [u8; 32],
    pub sha512: Option<Vec<u8>>,
}

#[derive(Debug)]
pub struct PreparedUpdate {
    pub appendix: Vec<u8>,
    pub byte_range: [usize; 4],
    pub contents_end: usize,
    pub contents_start: usize,
}

#[derive(Debug)]
pub struct SignaturePolicy {
    pub byte_range: [u64; 4],
    pub doc_mdp: Option<u32>,
    pub field_locks: Vec<FieldLock>,
    pub field_name: String,
}

pub(crate) struct RevisionField {
    pub(crate) button: bool,
    pub(crate) name: String,
    pub(crate) references: Vec<ObjRef>,
    pub(crate) role: FieldRole,
    pub(crate) signature: bool,
    pub(crate) value: Option<Object>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum FieldRole {
    Editable,
    Fixed,
    Rubric,
}

#[derive(Debug)]
struct Field {
    button: bool,
    lock: Option<Object>,
    name: String,
    reference: Option<ObjRef>,
    role: FieldRole,
    signature: bool,
    terminal: bool,
    value: Option<Object>,
    widgets: Vec<Widget>,
}

struct FieldTree<'doc, 'data> {
    annotations: Keyed<u32>,
    characters: usize,
    document: &'doc Document<'data>,
    fields: Vec<Field>,
    pages: Keyed<u32>,
    rotated_pages: Vec<[u32; 2]>,
    seen: HashSet<ObjRef>,
    work: usize,
}

#[derive(Clone, Copy, Debug)]
struct FieldContext<'field> {
    button: bool,
    depth: usize,
    flags: i64,
    name: &'field str,
    signature: bool,
    value: Option<&'field Object>,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct AppearanceFrame {
    pub(crate) matrix: [f64; 6],
    pub(crate) rotate: u32,
    pub(crate) size: [f64; 2],
}

struct SignedPolicy {
    doc_mdp: Option<u32>,
    field_locks: Vec<FieldLock>,
    name: String,
    signature: Rc<Object>,
}

struct WrittenAppearance {
    form: ObjRef,
    links: Vec<super::form_import::ImportedLink>,
}

#[derive(Debug)]
enum Selection<'data> {
    Create(NewField<'data>),
    Existing(&'data str),
}

#[derive(Debug)]
struct NewField<'data> {
    name: &'data str,
    page: u32,
    rect: [f64; 4],
}

#[derive(Debug)]
struct Request<'data> {
    appearance: Option<Appearance<'data>>,
    capacity: u32,
    certification: u32,
    date: &'data str,
    lock: Option<FieldLock>,
    metadata: [Option<&'data str>; 3],
    rubric: Option<Rubric<'data>>,
    selection: Selection<'data>,
    sha512: bool,
    sub_filter: &'static [u8],
}

#[derive(Debug)]
struct Rubric<'data> {
    caption: &'data str,
    marks: Vec<([f64; 2], &'data [u8])>,
    name: &'data str,
}

#[derive(Debug)]
struct Appearance<'data> {
    border: Option<Border>,
    image: Option<Image<'data>>,
    lines: Vec<Line<'data>>,
    vector: Option<&'data [u8]>,
}

#[derive(Debug)]
struct Border {
    color: Color,
    width: f64,
}

#[derive(Debug)]
struct Image<'data> {
    png: &'data [u8],
    rect: [f64; 4],
}

#[derive(Debug)]
struct Line<'data> {
    bold: bool,
    color: Color,
    position: [f64; 2],
    size: f64,
    text: &'data str,
}

#[derive(Debug)]
enum Color {
    Gray(f64),
    Rgb([f64; 3]),
}

#[derive(Clone, Copy)]
enum LinkImport {
    Drop,
    Keep,
}

#[derive(Clone, Copy)]
enum PageIndex {
    Build,
    Skip,
}

#[derive(Clone, Copy)]
enum Paint {
    Fill,
    Stroke,
}

#[derive(Clone, Copy)]
enum UpdateKind {
    AddFields,
    Sign,
}

struct Objects(u32);

impl Objects {
    fn reserve(&mut self) -> Outcome<ObjRef> {
        let number = self.0;
        self.0 = number
            .checked_add(1)
            .ok_or_else(|| Failure::limit("signature object number overflow"))?;
        Ok(ObjRef {
            number,
            generation: 0,
        })
    }
}

impl<'data> Request<'data> {
    fn decode(payload: &'data [u8]) -> Outcome<Self> {
        let mut reader = Reader {
            data: payload,
            pos: 0,
        };
        if reader.u32()? != REQUEST_MAGIC || reader.u32()? != REQUEST_VERSION {
            return Err(Failure::request(
                "unsupported signature preparation payload",
            ));
        }
        let selector = reader.u32()?;
        let selection = match selector {
            0 => Selection::Existing(read_field_name(&mut reader)?),
            1 => Selection::Create(read_new_field(&mut reader)?),
            _ => return Err(Failure::request("unknown signature field selector")),
        };
        let capacity = reader.u32()?;
        if capacity == 0 || capacity > MAX_SIGNATURE_CONTENTS {
            return Err(Failure::request(
                "signature contents capacity is out of range",
            ));
        }
        let sub_filter: &[u8] = match reader.u32()? {
            0 => b"ETSI.CAdES.detached",
            1 => b"adbe.pkcs7.detached",
            _ => return Err(Failure::request("unsupported signature SubFilter")),
        };
        let sha512 = reader.flag()?;
        let certification = reader.u32()?;
        if certification > 3 {
            return Err(Failure::request("invalid DocMDP permission"));
        }
        let date = reader.text()?;
        if !pdf_date(date) {
            return Err(Failure::request("invalid PDF signature date"));
        }
        let mut metadata = [None; 3];
        for value in &mut metadata {
            if reader.flag()? {
                *value = Some(reader.text()?);
            }
        }
        let lock = read_lock(&mut reader)?;
        let appearance = read_appearance(&mut reader)?;
        let rubric = if reader.flag()? {
            let name = read_field_name(&mut reader)?;
            let caption = reader.text()?;
            let count = reader.u32()?;
            if count == 0 || count > MAX_RUBRIC_MARKS {
                return Err(Failure::request("a rubric needs one to eight marks"));
            }
            let mut marks = Vec::new();
            for _ in 0..count {
                let [_, _, width, height] = reader.coordinates(MAX_COORDINATE)?;
                marks.push(([width, height], reader.bytes()?));
            }
            Some(Rubric {
                caption,
                marks,
                name,
            })
        } else {
            None
        };
        if reader.pos != payload.len() {
            return Err(Failure::request(
                "signature preparation payload has trailing bytes",
            ));
        }
        Ok(Self {
            appearance,
            capacity,
            certification,
            date,
            lock,
            metadata,
            rubric,
            selection,
            sha512,
            sub_filter,
        })
    }
}

impl<'doc, 'data> FieldTree<'doc, 'data> {
    fn read(document: &'doc Document<'data>, pages: PageIndex) -> Outcome<Self> {
        let mut tree = Self {
            annotations: Keyed::default(),
            document,
            fields: Vec::new(),
            pages: Keyed::default(),
            rotated_pages: Vec::new(),
            seen: HashSet::new(),
            work: 0,
            characters: 0,
        };
        if matches!(pages, PageIndex::Build) {
            tree.read_pages()?;
        }
        let catalog = document
            .catalog()?
            .ok_or_else(|| Failure::invalid("missing catalog"))?;
        let dict = catalog
            .as_dict()
            .ok_or_else(|| Failure::invalid("invalid catalog"))?;
        if let Some(form) = resolved(document, dict, b"AcroForm")?
            && !matches!(*form, Object::Null)
        {
            let form_dict = form
                .as_dict()
                .ok_or_else(|| Failure::invalid("invalid AcroForm"))?;
            for field in array(document, form_dict, b"Fields")? {
                tree.visit(
                    &field,
                    FieldContext {
                        button: false,
                        depth: 0,
                        flags: 0,
                        name: "",
                        signature: false,
                        value: None,
                    },
                )?;
            }
        }
        Ok(tree)
    }

    fn read_pages(&mut self) -> Outcome<()> {
        let mut annotation_count = 0_usize;
        for (index, page) in self.document.pages()?.iter().enumerate() {
            let page_index = u32::try_from(index)
                .map_err(|_cause| Failure::limit("page index exceeds its limit"))?;
            if let Some(reference) = page.obj_ref {
                self.pages.insert(reference, page_index);
            }
            if page.info.rotate != 0_i32 {
                self.rotated_pages
                    .push([page_index, page.info.rotate.unsigned_abs()]);
            }
            let items = annotation_items(self.document, page)?.unwrap_or_default();
            annotation_count = annotation_count.saturating_add(items.len());
            if items.len() > MAX_ANNOTATIONS || annotation_count > 200_000 {
                return Err(Failure::limit("too many page annotations"));
            }
            for reference in items.iter().filter_map(Object::as_reference) {
                if self
                    .annotations
                    .get(reference)
                    .is_some_and(|previous| *previous != page_index)
                {
                    return Err(Failure::invalid("annotation belongs to multiple pages"));
                }
                self.annotations.insert(reference, page_index);
            }
        }
        Ok(())
    }

    fn step(&mut self, object: &Object, depth: usize) -> Outcome<()> {
        self.work = self.work.saturating_add(1);
        if depth > MAX_FIELD_DEPTH || self.work > MAX_FIELD_NODES {
            return Err(Failure::limit("AcroForm tree exceeds its traversal limit"));
        }
        if let Some(reference) = object.as_reference()
            && !self.seen.insert(reference)
        {
            return Err(Failure::invalid("cyclic or repeated AcroForm reference"));
        }
        Ok(())
    }

    fn visit(&mut self, object: &Object, parent: FieldContext<'_>) -> Outcome<()> {
        self.step(object, parent.depth)?;
        let field = self.document.follow(object)?;
        let dict = field
            .as_dict()
            .ok_or_else(|| Failure::invalid("invalid AcroForm field"))?;
        let title = field_title(self.document, dict)?;
        let name = title.as_ref().map_or_else(
            || parent.name.to_owned(),
            |partial| qualify(parent.name, partial),
        );
        let length = name.encode_utf16().count();
        self.characters = self.characters.saturating_add(length);
        if length > MAX_FIELD_NAME || self.characters > MAX_FIELD_CHARACTERS {
            return Err(Failure::limit(
                "AcroForm field names exceed their size limit",
            ));
        }
        let kind = field_type(self.document, dict)?;
        let signature = kind
            .as_deref()
            .map_or(parent.signature, |found| found == b"Sig");
        let button = kind
            .as_deref()
            .map_or(parent.button, |found| found == b"Btn");
        let own_flags = resolved(self.document, dict, b"Ff")?.and_then(|value| value.as_integer());
        let inherited = own_flags.unwrap_or(parent.flags);
        let flags = own_flags.unwrap_or(0);
        let rubric = kind.as_deref() == Some(b"Btn")
            && flags & PUSH_BUTTON != 0
            && flags & READ_ONLY != 0
            && dict.get(b"A").is_none()
            && dict.get(b"AA").is_none()
            && name.starts_with(RUBRIC_PREFIX);
        let value = dict
            .get(b"V")
            .filter(|item| !matches!(item, Object::Null))
            .or(parent.value);
        let mut widgets = Vec::new();
        if named(self.document, dict, b"Subtype", b"Widget")? {
            widgets.push(self.widget(object, dict)?);
        }
        let mut terminal = true;
        let mut widget_value = None;
        for kid in array(self.document, dict, b"Kids")? {
            let child = self.document.follow(&kid)?;
            let child_dict = child
                .as_dict()
                .ok_or_else(|| Failure::invalid("invalid AcroForm kid"))?;
            if (child_dict.get(b"T").is_none() || (rubric && child_dict.get(b"Kids").is_none()))
                && child_dict.get(b"FT").is_none()
                && named(self.document, child_dict, b"Subtype", b"Widget")?
            {
                self.step(&kid, parent.depth.saturating_add(1))?;
                widgets.push(self.widget(&kid, child_dict)?);
                if signature {
                    widget_value = widget_value.or_else(|| {
                        child_dict
                            .get(b"V")
                            .filter(|item| !matches!(item, Object::Null))
                            .cloned()
                    });
                }
            } else {
                terminal = false;
                self.visit(
                    &kid,
                    FieldContext {
                        button,
                        depth: parent.depth.saturating_add(1),
                        flags: inherited,
                        name: &name,
                        signature,
                        value,
                    },
                )?;
            }
        }
        let calculated = resolved(self.document, dict, b"AA")?.is_some_and(|actions| {
            actions
                .as_dict()
                .is_some_and(|entries| entries.get(b"C").is_some())
        });
        let role = if rubric {
            FieldRole::Rubric
        } else if inherited & READ_ONLY != 0 && !signature && !calculated {
            FieldRole::Fixed
        } else {
            FieldRole::Editable
        };
        self.fields.push(Field {
            button,
            lock: dict
                .get(b"Lock")
                .filter(|item| !matches!(item, Object::Null))
                .cloned(),
            name,
            reference: object.as_reference(),
            role,
            signature,
            terminal,
            value: value.cloned().or(widget_value),
            widgets,
        });
        Ok(())
    }

    fn widget(&self, object: &Object, dict: &Dict) -> Outcome<Widget> {
        let reference = object.as_reference();
        let page = reference
            .and_then(|key| self.annotations.get(key).copied())
            .or_else(|| {
                let key = dict.get(b"P").and_then(Object::as_reference)?;
                self.pages.get(key).copied()
            });
        Ok(Widget {
            page,
            rect: rect_tuple(self.document, dict)?,
            reference,
        })
    }
}

impl AppearanceFrame {
    pub(crate) fn apply(&self, dict: &mut Dict, bbox: [f64; 4]) {
        dict.insert(b"BBox", rect_object(bbox));
        if self.rotate != 0 {
            dict.insert(
                b"Matrix",
                Object::Array(
                    self.matrix
                        .iter()
                        .map(|value| number_object(*value))
                        .collect(),
                ),
            );
        }
    }

    pub(crate) fn point(&self, [x, y]: [f64; 2]) -> [f64; 2] {
        let [a, b, c, d, e, f] = self.matrix;
        [a * x + c * y + e, b * x + d * y + f]
    }
}

impl Color {
    fn write(&self, contents: &mut Vec<u8>, paint: Paint) {
        let operator: &[u8] = match self {
            Self::Gray(gray) => {
                operands(contents, &[*gray]);
                match paint {
                    Paint::Fill => b" g\n",
                    Paint::Stroke => b" G\n",
                }
            }
            Self::Rgb(rgb) => {
                operands(contents, rgb);
                match paint {
                    Paint::Fill => b" rg\n",
                    Paint::Stroke => b" RG\n",
                }
            }
        };
        contents.extend_from_slice(operator);
    }
}

fn pdf_date(value: &str) -> bool {
    let Some(body) = value.strip_prefix("D:") else {
        return false;
    };
    let digits = body.bytes().take_while(u8::is_ascii_digit).count();
    if !(4..=14).contains(&digits) || !digits.is_multiple_of(2) {
        return false;
    }
    let Some((numbers, zone)) = body.split_at_checked(digits) else {
        return false;
    };
    let valid_parts = numbers
        .as_bytes()
        .get(4..)
        .unwrap_or_default()
        .as_chunks::<2>()
        .0
        .iter()
        .zip([(1, 12), (1, 31), (0, 23), (0, 59), (0, 59)])
        .all(|(pair, (low, high))| (low..=high).contains(&decimal_pair(*pair)));
    let valid_zone = match zone.as_bytes() {
        b"" | b"Z" => true,
        [b'+' | b'-', h1, h2, b'\'', m1, m2, b'\''] => {
            [h1, h2, m1, m2].into_iter().all(u8::is_ascii_digit)
                && decimal_pair([*h1, *h2]) <= 23
                && decimal_pair([*m1, *m2]) <= 59
        }
        _ => false,
    };
    valid_parts && valid_zone
}

const fn decimal_pair([tens, ones]: [u8; 2]) -> u8 {
    tens.saturating_sub(b'0')
        .saturating_mul(10)
        .saturating_add(ones.saturating_sub(b'0'))
}

fn read_field_name<'data>(reader: &mut Reader<'data>) -> Outcome<&'data str> {
    let name = reader.text()?;
    if name.is_empty() || name.encode_utf16().count() > MAX_FIELD_NAME {
        return Err(Failure::request("signature field name is out of range"));
    }
    Ok(name)
}

fn read_new_field<'data>(reader: &mut Reader<'data>) -> Outcome<NewField<'data>> {
    let name = read_field_name(reader)?;
    if name.contains('.') {
        return Err(Failure::request(
            "a new signature field needs a single partial name",
        ));
    }
    Ok(NewField {
        name,
        page: reader.u32()?,
        rect: reader.coordinates(MAX_COORDINATE)?,
    })
}

fn read_lock(reader: &mut Reader<'_>) -> Outcome<Option<FieldLock>> {
    let action = match reader.u32()? {
        0 => return Ok(None),
        1 => "All",
        2 => "Include",
        3 => "Exclude",
        _ => return Err(Failure::request("unknown FieldMDP lock action")),
    };
    let count = read_field_count(reader)?;
    if (action == "All") != (count == 0) {
        return Err(Failure::request(
            "FieldMDP lock fields do not match its action",
        ));
    }
    let mut fields = Vec::new();
    for _ in 0..count {
        let name = reader.text()?;
        if name.is_empty() || name.encode_utf16().count() > MAX_FIELD_NAME {
            return Err(Failure::request("FieldMDP field name is out of range"));
        }
        fields.push(name.to_owned());
    }
    Ok(Some(FieldLock {
        action: Some(action.to_owned()),
        fields,
    }))
}

fn read_field_count(reader: &mut Reader<'_>) -> Outcome<usize> {
    let count = widen(reader.u32()?);
    if count > MAX_FIELD_NODES {
        return Err(Failure::limit("too many FieldMDP lock fields"));
    }
    Ok(count)
}

fn read_color(reader: &mut Reader<'_>) -> Outcome<Color> {
    let color = match reader.u32()? {
        1 => {
            let [gray] = reader.coordinates(MAX_COORDINATE)?;
            Color::Gray(gray)
        }
        3 => Color::Rgb(reader.coordinates(MAX_COORDINATE)?),
        _ => return Err(Failure::request("signature color must be gray or RGB")),
    };
    let valid = match &color {
        Color::Gray(gray) => (0.0_f64..=1.0_f64).contains(gray),
        Color::Rgb(rgb) => rgb.iter().all(|value| (0.0_f64..=1.0_f64).contains(value)),
    };
    if !valid {
        return Err(Failure::request(
            "signature color component is out of range",
        ));
    }
    Ok(color)
}

fn read_appearance<'data>(reader: &mut Reader<'data>) -> Outcome<Option<Appearance<'data>>> {
    match reader.u32()? {
        0 => return Ok(None),
        1 => (),
        2 => {
            return Ok(Some(Appearance {
                border: None,
                image: None,
                lines: Vec::new(),
                vector: Some(reader.bytes()?),
            }));
        }
        _ => return Err(Failure::request("unknown signature appearance")),
    }
    let count = reader.u32()?;
    if count > MAX_APPEARANCE_LINES {
        return Err(Failure::limit("too many signature appearance lines"));
    }
    let mut lines = Vec::new();
    for _ in 0..count {
        let bold = reader.flag()?;
        let [size, point_x, point_y] = reader.coordinates(MAX_COORDINATE)?;
        let color = read_color(reader)?;
        let text = reader.text()?;
        if size <= 0.0_f64 {
            return Err(Failure::request("signature font size must be positive"));
        }
        lines.push(Line {
            bold,
            color,
            position: [point_x, point_y],
            size,
            text,
        });
    }
    let border = if reader.flag()? {
        let [width] = reader.coordinates(MAX_COORDINATE)?;
        if width <= 0.0_f64 {
            return Err(Failure::request("signature border width must be positive"));
        }
        Some(Border {
            color: read_color(reader)?,
            width,
        })
    } else {
        None
    };
    let image = if reader.flag()? {
        Some(Image {
            rect: reader.coordinates(MAX_COORDINATE)?,
            png: reader.bytes()?,
        })
    } else {
        None
    };
    Ok(Some(Appearance {
        border,
        image,
        lines,
        vector: None,
    }))
}

fn resolved(document: &Document<'_>, dict: &Dict, key: &[u8]) -> Outcome<Option<Rc<Object>>> {
    dict.get(key)
        .map(|value| document.follow(value))
        .transpose()
}

fn array(document: &Document<'_>, dict: &Dict, key: &[u8]) -> Outcome<Vec<Object>> {
    match resolved(document, dict, key)?.as_deref() {
        None | Some(Object::Null) => Ok(Vec::new()),
        Some(Object::Array(items)) => Ok(items.clone()),
        Some(_) => Err(Failure::invalid(
            "expected array in PDF signature structure",
        )),
    }
}

fn named(document: &Document<'_>, dict: &Dict, key: &[u8], name: &[u8]) -> Outcome<bool> {
    Ok(resolved(document, dict, key)?.is_some_and(|value| value.as_name() == Some(name)))
}

fn read_permission(document: &Document<'_>, dict: &Dict) -> Outcome<Option<u32>> {
    Ok(match resolved(document, dict, b"P")?.as_deref() {
        None | Some(Object::Null) => None,
        Some(value) => Some(
            value
                .as_integer()
                .and_then(|number| u32::try_from(number).ok())
                .filter(|number| (1..=3).contains(number))
                .unwrap_or(1),
        ),
    })
}

fn strictest(left: Option<u32>, right: Option<u32>) -> Option<u32> {
    left.into_iter().chain(right).min()
}

fn signed_policies(
    document: &Document<'_>,
    tree: &FieldTree<'_, '_>,
) -> Outcome<Vec<SignedPolicy>> {
    let catalog = document
        .catalog()?
        .ok_or_else(|| Failure::invalid("missing catalog"))?;
    let catalog_dict = catalog
        .as_dict()
        .ok_or_else(|| Failure::invalid("invalid catalog"))?;
    let certification = match resolved(document, catalog_dict, b"Perms")?.as_deref() {
        Some(Object::Dict(perms)) => resolved(document, perms, b"DocMDP")?,
        _ => None,
    }
    .filter(|signature| **signature != Object::Null);
    let mut policies: Vec<SignedPolicy> = Vec::new();
    for field in tree.fields.iter().filter(|field| field.signature) {
        let Some(value) = &field.value else { continue };
        let signature = document.follow(value)?;
        let mut policy = signature_policy(document, signature, &field.name)?;
        if let Some(object) = &field.lock {
            let lock = read_field_lock(document, object)?;
            if let Some(dict) = document.follow(object)?.as_dict() {
                policy.doc_mdp = strictest(policy.doc_mdp, read_permission(document, dict)?);
            }
            if !policy.field_locks.contains(&lock) {
                policy.field_locks.push(lock);
            }
        }
        if let Some(known) = policies
            .iter_mut()
            .find(|known| known.signature == policy.signature)
        {
            known.doc_mdp = strictest(known.doc_mdp, policy.doc_mdp);
            known.field_locks.append(&mut policy.field_locks);
        } else {
            policies.push(policy);
        }
    }
    if let Some(signature) = certification {
        if let Some(policy) = policies
            .iter_mut()
            .find(|policy| policy.signature == signature)
        {
            policy.doc_mdp = policy.doc_mdp.or(Some(1));
        } else {
            let mut policy = signature_policy(document, signature, "")?;
            policy.doc_mdp = policy.doc_mdp.or(Some(1));
            policies.push(policy);
        }
    }
    Ok(policies)
}

fn signature_policy(
    document: &Document<'_>,
    signature: Rc<Object>,
    name: &str,
) -> Outcome<SignedPolicy> {
    let mut doc_mdp = None;
    let mut field_locks = Vec::new();
    if let Some(dict) = signature.as_dict() {
        for entry in array(document, dict, b"Reference")? {
            let resolved_entry = document.follow(&entry)?;
            let Some(reference) = resolved_entry.as_dict() else {
                continue;
            };
            let params = resolved(document, reference, b"TransformParams")?;
            if named(document, reference, b"TransformMethod", b"DocMDP")? {
                let permission = match params.as_deref().and_then(Object::as_dict) {
                    Some(transform) => read_permission(document, transform)?,
                    None => None,
                };
                doc_mdp = strictest(doc_mdp, Some(permission.unwrap_or(DEFAULT_DOC_MDP)));
            } else if named(document, reference, b"TransformMethod", b"FieldMDP")? {
                let lock = read_field_lock(document, params.as_deref().unwrap_or(&Object::Null))?;
                if !field_locks.contains(&lock) {
                    field_locks.push(lock);
                }
            }
        }
    }
    Ok(SignedPolicy {
        doc_mdp,
        field_locks,
        name: name.to_owned(),
        signature,
    })
}

fn read_field_lock(document: &Document<'_>, object: &Object) -> Outcome<FieldLock> {
    let lock = document.follow(object)?;
    let Some(dict) = lock.as_dict() else {
        return Ok(FieldLock {
            action: None,
            fields: Vec::new(),
        });
    };
    let action = resolved(document, dict, b"Action")?.and_then(|value| {
        value
            .as_name()
            .map(|name| String::from_utf8_lossy(name).into_owned())
    });
    let mut fields = Vec::new();
    for item in array(document, dict, b"Fields")? {
        if let Some(text) = document.follow(&item)?.as_string() {
            fields.push(decode_text_string(text));
        }
    }
    Ok(FieldLock { action, fields })
}

fn enforce_policies(policies: &[SignedPolicy], names: &[&str], update: UpdateKind) -> Outcome<()> {
    for policy in policies {
        match (policy.doc_mdp, update) {
            (Some(_), UpdateKind::AddFields) => {
                return Err(Failure::new(
                    FailureCode::DocumentLocked,
                    "DocMDP forbids creating signature fields",
                ));
            }
            (Some(1), UpdateKind::Sign) => {
                return Err(Failure::new(
                    FailureCode::DocumentLocked,
                    "DocMDP forbids signing this document",
                ));
            }
            _ => {}
        }
        if policy
            .field_locks
            .iter()
            .any(|lock| names.iter().any(|name| lock_applies(lock, name)))
        {
            return Err(Failure::new(
                FailureCode::DocumentLocked,
                "FieldMDP forbids changing the selected field",
            ));
        }
    }
    Ok(())
}

fn lock_applies(lock: &FieldLock, name: &str) -> bool {
    let listed = lock.fields.iter().any(|field| {
        name == field
            || name
                .strip_prefix(field.as_str())
                .is_some_and(|tail| tail.starts_with('.'))
    });
    match lock.action.as_deref() {
        Some("Include") => lock.fields.is_empty() || listed,
        Some("Exclude") => !listed,
        _ => true,
    }
}

#[inline(never)]
fn check_historical_transforms(
    revision: &DocumentRevisions<'_>,
    policies: &[SignedPolicy],
    names: &[&str],
    update: UpdateKind,
    limits: &Limits,
) -> Outcome<()> {
    if policies.is_empty() && revision.single_revision() {
        return Ok(());
    }
    let pdf = revision.bytes();
    let report = revision.verification();
    if report.failure.is_some() {
        return Err(Failure::request(
            "could not verify existing signature revisions",
        ));
    }
    let mut checked = Vec::new();
    for signature in &report.dictionaries {
        let Some([_, _, offset, length]) = signature.byte_range_values else {
            continue;
        };
        let end = usize::try_from(f64_to_i64(offset + length))
            .map_err(|_cause| Failure::invalid("invalid signed revision end"))?;
        if end == pdf.len() || checked.contains(&end) {
            continue;
        }
        checked.push(end);
        let bytes = pdf
            .get(..end)
            .ok_or_else(|| Failure::invalid("invalid signed revision end"))?;
        let document = Document::open(bytes, limits)?;
        let tree = FieldTree::read(&document, PageIndex::Skip)?;
        enforce_policies(&signed_policies(&document, &tree)?, names, update)?;
    }
    Ok(())
}

fn signature_value(
    document: &Document<'_>,
    index: &RevisionIndex<'_>,
    object: &Object,
) -> Outcome<Option<SignatureValue>> {
    let signature = document.follow(object)?;
    let Some(dict) = signature.as_dict() else {
        return Ok(None);
    };
    let items = array(document, dict, b"ByteRange")?;
    let byte_range = if let [first, first_len, second, second_len] = items.as_slice() {
        let number = |item: &Object| -> Outcome<Option<u64>> {
            Ok(document
                .follow(item)?
                .as_integer()
                .and_then(|value| u64::try_from(value).ok())
                .filter(|value| *value <= 0x001F_FFFF_FFFF_FFFF))
        };
        match (
            number(first)?,
            number(first_len)?,
            number(second)?,
            number(second_len)?,
        ) {
            (Some(a), Some(b), Some(c), Some(d)) => Some([a, b, c, d]),
            _ => None,
        }
    } else {
        None
    };
    let revision_end = byte_range
        .filter(|[first, length, start, _]| *first == 0 && length < start)
        .and_then(|[_, _, start, count]| usize::try_from(start.checked_add(count)?).ok())
        .filter(|&end| index.contains_end(end));
    let sub_filter = resolved(document, dict, b"SubFilter")?
        .and_then(|value| value.as_name().map(<[u8]>::to_vec));
    Ok(Some(SignatureValue {
        byte_range,
        revision_end,
        sub_filter,
    }))
}

pub fn signature_fields(pdf: &[u8], limits: &Limits) -> Outcome<SignatureFields> {
    signature_fields_in(&DocumentRevisions::new(pdf), limits)
}

#[inline]
pub fn signature_fields_in(
    revision: &DocumentRevisions<'_>,
    limits: &Limits,
) -> Outcome<SignatureFields> {
    let index = revision.index()?;
    let document = Document::open(index.current(), limits)?;
    let mut tree = FieldTree::read(&document, PageIndex::Build)?;
    let permission = signed_policies(&document, &tree)?
        .iter()
        .fold(None, |strict, policy| strictest(strict, policy.doc_mdp));
    let mut fields = Vec::new();
    let rotated_pages = take(&mut tree.rotated_pages);
    let mut other_names = Vec::new();
    let mut rubrics = Vec::new();
    let ends = index.ends();
    for field in tree.fields {
        if field.role == FieldRole::Rubric && field.terminal {
            other_names.push(field.name.clone());
            let revision_end = field
                .value
                .as_ref()
                .and(field.reference)
                .and_then(|reference| document.offset(reference))
                .and_then(|offset| ends.iter().copied().find(|&end| end > offset));
            rubrics.push(RubricField {
                revision_end,
                stamped: field.value.is_some(),
                name: field.name,
                widgets: field.widgets,
            });
            continue;
        }
        if !field.signature {
            other_names.push(field.name);
            continue;
        }
        let signed = field.value.is_some();
        let value = field
            .value
            .as_ref()
            .map(|value| signature_value(&document, &index, value))
            .transpose()?
            .flatten();
        let lock = field
            .lock
            .as_ref()
            .map(|object| read_field_lock(&document, object))
            .transpose()?;
        fields.push(SignatureField {
            lock,
            name: field.name,
            reference: field.reference,
            signed,
            value,
            widgets: field.widgets,
        });
    }
    Ok(SignatureFields {
        doc_mdp: permission,
        fields,
        other_names,
        revisions: ends,
        rotated_pages,
        rubrics,
    })
}

#[inline(never)]
fn stamp_rubric(
    store: &mut Store<'_, '_>,
    objects: &mut Objects,
    tree: &FieldTree<'_, '_>,
    rubric: &Rubric<'_>,
    limits: &Limits,
) -> Outcome<()> {
    let (field, owner) = tree
        .fields
        .iter()
        .filter(|field| field.role == FieldRole::Rubric && field.terminal && field.value.is_none())
        .filter(|field| field.name == rubric.name)
        .find_map(|field| Some((field, field.reference?)))
        .ok_or_else(|| Failure::new(FailureCode::FieldNotFound, "signature field is missing"))?;
    dict_of(store.object_mut(owner)?)?.insert(b"V", pdf_text(rubric.caption));
    let mut forms: Vec<((u32, usize), ObjRef)> = Vec::new();
    for widget in &field.widgets {
        let (Some(reference), Some(rect), Some(page)) =
            (widget.reference, widget.rect, widget.page)
        else {
            return Err(Failure::invalid(
                "rubric widget needs an indirect reference, a rectangle and a page",
            ));
        };
        let frame = appearance_frame(
            store.page_rotate(page),
            [rect[2] - rect[0], rect[3] - rect[1]],
        );
        let mark = rubric
            .marks
            .iter()
            .position(|(size, _)| {
                (size[0] - frame.size[0]).abs() < 0.5_f64
                    && (size[1] - frame.size[1]).abs() < 0.5_f64
            })
            .ok_or_else(|| Failure::request("no rubric mark matches a widget size"))?;
        let key = (frame.rotate, mark);
        let normal = if let Some(&(_, found)) = forms.iter().find(|(known, _)| *known == key) {
            found
        } else {
            let spec = Appearance {
                border: None,
                image: None,
                lines: Vec::new(),
                vector: rubric.marks.get(mark).map(|&(_, vector)| vector),
            };
            let form = write_appearance(store, objects, rect, &frame, &spec, limits, tree)?.form;
            forms.push((key, form));
            form
        };
        let dict = dict_of(store.object_mut(reference)?)?;
        dict.insert(
            b"AP",
            Object::Dict(dictionary(vec![(b"N", Object::Ref(normal))])),
        );
    }
    Ok(())
}

fn name(value: &[u8]) -> Object {
    Object::Name(value.to_vec())
}

fn pdf_text(value: &str) -> Object {
    if value.is_ascii() {
        return Object::String(value.as_bytes().to_vec());
    }
    Object::String(
        [0xfe_u8, 0xff]
            .into_iter()
            .chain(value.encode_utf16().flat_map(u16::to_be_bytes))
            .collect(),
    )
}

fn dictionary(entries: Vec<(&[u8], Object)>) -> Dict {
    let mut dict = Dict::default();
    for (key, value) in entries {
        dict.insert(key, value);
    }
    dict
}

fn signature_dictionary(request: &Request<'_>, root: ObjRef, lock: Option<&FieldLock>) -> Dict {
    let mut dict = dictionary(vec![
        (
            b"ByteRange",
            Object::Array(vec![Object::Integer(RANGE_PLACEHOLDER); 4]),
        ),
        (
            b"Contents",
            Object::String(vec![0; widen(request.capacity)]),
        ),
        (b"Type", name(b"Sig")),
        (b"Filter", name(b"Adobe.PPKLite")),
        (b"SubFilter", name(request.sub_filter)),
        (b"M", pdf_text(request.date)),
    ]);
    for (key, value) in [b"Reason".as_slice(), b"Location", b"ContactInfo"]
        .into_iter()
        .zip(request.metadata)
    {
        if let Some(text) = value {
            dict.insert(key, pdf_text(text));
        }
    }
    let mut references = Vec::new();
    if request.certification != 0 {
        let params = dictionary(vec![
            (b"Type", name(b"TransformParams")),
            (b"P", Object::Integer(i64::from(request.certification))),
            (b"V", name(b"1.2")),
        ]);
        let reference = dictionary(vec![
            (b"Type", name(b"SigRef")),
            (b"TransformMethod", name(b"DocMDP")),
            (b"TransformParams", Object::Dict(params)),
            (b"Data", Object::Ref(root)),
        ]);
        references.push(Object::Dict(reference));
    }
    if let Some(field_lock) = lock {
        let mut params = lock_dictionary(field_lock);
        params.insert(b"Type", name(b"TransformParams"));
        params.insert(b"V", name(b"1.2"));
        references.push(Object::Dict(dictionary(vec![
            (b"Type", name(b"SigRef")),
            (b"TransformMethod", name(b"FieldMDP")),
            (b"TransformParams", Object::Dict(params)),
            (b"Data", Object::Ref(root)),
        ])));
    }
    if !references.is_empty() {
        dict.insert(b"Reference", Object::Array(references));
    }
    dict
}

fn lock_dictionary(lock: &FieldLock) -> Dict {
    let mut dict = dictionary(vec![(b"Type", name(b"SigFieldLock"))]);
    if let Some(action) = &lock.action {
        dict.insert(b"Action", name(action.as_bytes()));
    }
    if !lock.fields.is_empty() {
        dict.insert(
            b"Fields",
            Object::Array(lock.fields.iter().map(|value| pdf_text(value)).collect()),
        );
    }
    dict
}

pub(crate) const fn appearance_frame(
    page_rotate: i32,
    [width, height]: [f64; 2],
) -> AppearanceFrame {
    let (frame_w, frame_h, matrix) = visual_frame([0.0_f64, 0.0_f64, width, height], page_rotate);
    let rotate = match page_rotate.rem_euclid(360_i32) {
        90_i32 => 90,
        180_i32 => 180,
        270_i32 => 270,
        _ => 0,
    };
    AppearanceFrame {
        matrix,
        rotate,
        size: [frame_w, frame_h],
    }
}

const fn widget_for_page(page: u32, rect: [f64; 4], reference: ObjRef) -> Widget {
    Widget {
        page: Some(page),
        rect: Some(rect),
        reference: Some(reference),
    }
}

#[inline(never)]
fn create_field(
    store: &mut Store<'_, '_>,
    objects: &mut Objects,
    field: &NewField<'_>,
    lock: Option<&FieldLock>,
    reference: ObjRef,
) -> Outcome<Widget> {
    let _: [f64; 2] = dimensions(field.rect)?;
    let mut dict = dictionary(vec![
        (b"Type", name(b"Annot")),
        (b"Subtype", name(b"Widget")),
        (b"FT", name(b"Sig")),
        (b"T", pdf_text(field.name)),
        (b"Rect", rect_object(field.rect)),
    ]);
    if let Some(value) = lock {
        let lock_reference = objects.reserve()?;
        store.set_body(lock_reference, Object::Dict(lock_dictionary(value)), None);
        dict.insert(b"Lock", Object::Ref(lock_reference));
    }
    store.set_body(reference, Object::Dict(dict), None);
    append_field(store, reference)?;
    Ok(widget_for_page(field.page, field.rect, reference))
}

fn append_field(store: &mut Store<'_, '_>, reference: ObjRef) -> Outcome<()> {
    let catalog = store
        .document
        .catalog()?
        .ok_or_else(|| Failure::invalid("missing catalog"))?;
    if let Some(catalog_dict) = catalog.as_dict()
        && matches!(
            resolved(store.document, catalog_dict, b"AcroForm")?.as_deref(),
            Some(Object::Null)
        )
    {
        let root = store.root_ref()?;
        let edited_catalog = dict_of(store.object_mut(root)?)?;
        if !matches!(edited_catalog.get(b"AcroForm"), Some(Object::Dict(_))) {
            edited_catalog.insert(b"AcroForm", Object::Dict(Dict::default()));
        }
    }
    let target = Target {
        base: Base::Catalog,
        path: vec![Step::Key(b"AcroForm".to_vec())],
    };
    store.edit_array(
        &target,
        b"Fields",
        Object::Ref(reference),
        super::ArrayEdit::Append,
    )
}

fn select_field(
    store: &mut Store<'_, '_>,
    objects: &mut Objects,
    tree: &FieldTree<'_, '_>,
    request: &Request<'_>,
) -> Outcome<(ObjRef, Vec<Widget>)> {
    match &request.selection {
        Selection::Create(new) => {
            if tree.fields.iter().any(|field| field.name == new.name) {
                return Err(Failure::new(
                    FailureCode::FieldAmbiguous,
                    "signature field name already exists",
                ));
            }
            let reference = objects.reserve()?;
            let widget = create_field(store, objects, new, request.lock.as_ref(), reference)?;
            Ok((reference, vec![widget]))
        }
        Selection::Existing(title) => {
            let mut selected = tree.fields.iter().filter(|field| field.name == *title);
            let field = selected.next().ok_or_else(|| {
                Failure::new(FailureCode::FieldNotFound, "signature field is missing")
            })?;
            if selected.next().is_some() {
                return Err(Failure::new(
                    FailureCode::FieldAmbiguous,
                    "signature field name is ambiguous",
                ));
            }
            if !field.signature || !field.terminal {
                return Err(Failure::new(
                    FailureCode::FieldNotFound,
                    "selected field is not a terminal signature field",
                ));
            }
            if field.value.is_some() {
                return Err(Failure::new(
                    FailureCode::FieldSigned,
                    "signature field is already signed",
                ));
            }
            if request.lock.is_some() {
                return Err(Failure::request(
                    "a FieldMDP lock can only be supplied for a new field",
                ));
            }
            let reference = field
                .reference
                .ok_or_else(|| Failure::request("signature field must be indirect"))?;
            Ok((reference, field.widgets.clone()))
        }
    }
}

fn dimensions([left, bottom, right, top]: [f64; 4]) -> Outcome<[f64; 2]> {
    let width = right - left;
    let height = top - bottom;
    if !(0.0_f64..=MAX_COORDINATE).contains(&width) || !(0.0_f64..=MAX_COORDINATE).contains(&height)
    {
        return Err(Failure::request("signature rectangle is out of range"));
    }
    Ok([width, height])
}

fn write_widget(
    store: &mut Store<'_, '_>,
    objects: &mut Objects,
    widget: &Widget,
    appearance: Option<&Appearance<'_>>,
    tree: &FieldTree<'_, '_>,
    limits: &Limits,
    links: LinkImport,
) -> Outcome<()> {
    let reference = widget
        .reference
        .ok_or_else(|| Failure::request("signature widget must be indirect"))?;
    let page = widget
        .page
        .ok_or_else(|| Failure::request("signature widget has no page"))?;
    let page_ref = store.page_ref(page)?;
    let [x0, y0, x1, y1] = widget.rect.unwrap_or_default();
    let rect = [x0.min(x1), y0.min(y1), x0.max(x1), y0.max(y1)];
    let frame = appearance_frame(
        store.page_rotate(page),
        [rect[2] - rect[0], rect[3] - rect[1]],
    );
    let mut imported_links = Vec::new();
    let normal = match appearance {
        Some(spec) => {
            if widget.rect.is_none() {
                return Err(Failure::request("signature widget has no rectangle"));
            }
            let imported = write_appearance(store, objects, rect, &frame, spec, limits, tree)?;
            imported_links = imported.links;
            Some(imported.form)
        }
        None => None,
    };
    let characteristics = if frame.rotate == 0 {
        None
    } else {
        let existing = store.peek_value(reference, &[Step::Key(b"MK".to_vec())])?;
        let mut characteristics = match existing {
            Some(value) => store.document.follow(&value)?.as_dict().cloned(),
            None => None,
        }
        .unwrap_or_default();
        characteristics.insert(b"R", Object::Integer(frame.rotate.into()));
        Some(characteristics)
    };
    let dict = dict_of(store.object_mut(reference)?)?;
    dict.insert(b"F", Object::Integer(4));
    dict.insert(b"P", Object::Ref(page_ref));
    if let Some(form) = normal {
        dict.insert(
            b"AP",
            Object::Dict(dictionary(vec![(b"N", Object::Ref(form))])),
        );
    }
    if let Some(value) = characteristics {
        dict.insert(b"MK", Object::Dict(value));
    }
    if tree.annotations.get(reference).is_none() {
        store.edit_array(
            &Target {
                base: Base::Page(page),
                path: Vec::new(),
            },
            b"Annots",
            Object::Ref(reference),
            super::ArrayEdit::Append,
        )?;
    }
    for link in imported_links
        .into_iter()
        .filter(|_| matches!(links, LinkImport::Keep))
    {
        let link_reference = objects.reserve()?;
        let uri = Object::String(link.uri.into_bytes());
        store.set_body(
            link_reference,
            Object::Dict(dictionary(vec![
                (b"Type", name(b"Annot")),
                (b"Subtype", name(b"Link")),
                (b"Rect", rect_object(link.rect)),
                (
                    b"Border",
                    Object::Array(vec![
                        Object::Integer(0),
                        Object::Integer(0),
                        Object::Integer(0),
                    ]),
                ),
                (b"F", Object::Integer(4)),
                (
                    b"A",
                    Object::Dict(dictionary(vec![(b"S", name(b"URI")), (b"URI", uri)])),
                ),
            ])),
            None,
        );
        store.edit_array(
            &Target {
                base: Base::Page(page),
                path: Vec::new(),
            },
            b"Annots",
            Object::Ref(link_reference),
            super::ArrayEdit::Append,
        )?;
    }
    Ok(())
}

fn write_appearance(
    store: &mut Store<'_, '_>,
    objects: &mut Objects,
    rect: [f64; 4],
    frame: &AppearanceFrame,
    spec: &Appearance<'_>,
    limits: &Limits,
    tree: &FieldTree<'_, '_>,
) -> Outcome<WrittenAppearance> {
    let _: [f64; 2] = dimensions(rect)?;
    let [width, height] = frame.size;
    if width <= 0.0_f64 || height <= 0.0_f64 {
        return Err(Failure::request(
            "visible signatures need a positive rectangle",
        ));
    }
    if let Some(vector) = spec.vector {
        let previous: Vec<_> = tree
            .fields
            .iter()
            .flat_map(|field| &field.widgets)
            .filter_map(|widget| {
                let object = tree.document.load(widget.reference?).ok()?;
                badge_form(tree.document, object.as_dict()?)
            })
            .collect();
        let imported = import_form(
            vector,
            store,
            &mut || objects.reserve(),
            rect,
            frame,
            &previous,
            limits,
        )?;
        return Ok(WrittenAppearance {
            form: imported.form,
            links: imported.links,
        });
    }
    let mut resources = Dict::default();
    let mut contents = Vec::new();
    if let Some(image) = &spec.image {
        let [left, bottom, right, top] = image.rect;
        let [image_width, image_height] = dimensions(image.rect)?;
        if left < 0.0_f64
            || bottom < 0.0_f64
            || right > width
            || top > height
            || image_width <= 0.0_f64
            || image_height <= 0.0_f64
        {
            return Err(Failure::request(
                "signature image must fit inside the appearance",
            ));
        }
        let decoded = png::decode(image.png)?;
        let reference = objects.reserve()?;
        let mask = if decoded.alpha {
            Some(objects.reserve()?)
        } else {
            None
        };
        store.store_image(reference, mask, decoded)?;
        resources.insert(
            b"XObject",
            Object::Dict(dictionary(vec![(b"Im", Object::Ref(reference))])),
        );
        contents.extend_from_slice(b"q ");
        operands(
            &mut contents,
            &[image_width, 0.0_f64, 0.0_f64, image_height, left, bottom],
        );
        contents.extend_from_slice(b" cm /Im Do Q\n");
    }
    if let Some(border) = &spec.border {
        let half = border.width * 0.5_f64;
        if border.width > width || border.width > height {
            return Err(Failure::request(
                "signature border is wider than the appearance",
            ));
        }
        border.color.write(&mut contents, Paint::Stroke);
        operands(&mut contents, &[border.width]);
        contents.extend_from_slice(b" w ");
        operands(
            &mut contents,
            &[half, half, width - border.width, height - border.width],
        );
        contents.extend_from_slice(b" re S\n");
    }
    write_lines(
        store,
        objects,
        width,
        height,
        &spec.lines,
        &mut resources,
        &mut contents,
    )?;
    let form = objects.reserve()?;
    let mut dict = dictionary(vec![
        (b"Type", name(b"XObject")),
        (b"Subtype", name(b"Form")),
        (b"BBox", Object::Null),
        (b"Resources", Object::Dict(resources)),
    ]);
    frame.apply(&mut dict, [0.0_f64, 0.0_f64, width, height]);
    store.set_stream(form, dict, contents, super::Compression::Raw);
    Ok(WrittenAppearance {
        form,
        links: Vec::new(),
    })
}

fn write_lines(
    store: &mut Store<'_, '_>,
    objects: &mut Objects,
    width: f64,
    height: f64,
    lines: &[Line<'_>],
    resources: &mut Dict,
    contents: &mut Vec<u8>,
) -> Outcome<()> {
    let mut fonts = Dict::default();
    for (bold, key, font) in [
        (false, b"FR".as_slice(), b"Helvetica".as_slice()),
        (true, b"FB", b"Helvetica-Bold"),
    ] {
        if lines.iter().any(|line| line.bold == bold) {
            let reference = objects.reserve()?;
            store.set_body(reference, standard_font(font)?, None);
            fonts.insert(key, Object::Ref(reference));
        }
    }
    if !lines.is_empty() {
        resources.insert(b"Font", Object::Dict(fonts));
    }
    for line in lines {
        let [point_x, point_y] = line.position;
        if !(0.0_f64..=width).contains(&point_x) || !(0.0_f64..=height).contains(&point_y) {
            return Err(Failure::request(
                "signature text position must be inside the appearance",
            ));
        }
        let text = encode_win_ansi(line.text)
            .ok_or_else(|| Failure::request("signature text is outside WinAnsiEncoding"))?;
        line.color.write(contents, Paint::Fill);
        contents.extend_from_slice(if line.bold { b"BT /FB " } else { b"BT /FR " });
        operands(contents, &[line.size]);
        contents.extend_from_slice(b" Tf ");
        operands(contents, &line.position);
        contents.extend_from_slice(b" Td ");
        serialize(contents, &Object::String(text), &Object::Ref);
        contents.extend_from_slice(b" Tj ET\n");
    }
    Ok(())
}

fn operands(contents: &mut Vec<u8>, numbers: &[f64]) {
    for &number in numbers {
        serialize(contents, &number_object(number), &Object::Ref);
    }
}

fn prior_signature(revision: &DocumentRevisions<'_>, policies: &[SignedPolicy]) -> bool {
    if !policies.is_empty() {
        return true;
    }
    if revision.single_revision() {
        return false;
    }
    let report = revision.verification();
    report.failure.is_some()
        || report
            .dictionaries
            .iter()
            .any(|dictionary| !dictionary.usage_rights)
}

pub(crate) fn has_signature_value(document: &Document<'_>) -> Outcome<bool> {
    let tree = FieldTree::read(document, PageIndex::Skip)?;
    Ok(signed_policies(document, &tree)?
        .iter()
        .any(|policy| *policy.signature != Object::Null))
}

pub(crate) fn signature_policies(
    document: &Document<'_>,
    index: &RevisionIndex<'_>,
) -> Outcome<Vec<SignaturePolicy>> {
    let tree = FieldTree::read(document, PageIndex::Skip)?;
    let mut policies: Vec<SignaturePolicy> = Vec::new();
    for policy in signed_policies(document, &tree)? {
        let Some(byte_range) = signature_value(document, index, &policy.signature)?
            .and_then(|signature| signature.byte_range)
        else {
            continue;
        };
        policies.push(SignaturePolicy {
            byte_range,
            doc_mdp: policy.doc_mdp,
            field_locks: policy.field_locks,
            field_name: policy.name,
        });
    }
    Ok(policies)
}

pub(crate) fn revision_fields(document: &Document<'_>) -> Outcome<Vec<RevisionField>> {
    Ok(FieldTree::read(document, PageIndex::Skip)?
        .fields
        .into_iter()
        .map(|field| {
            let mut references: Vec<_> = field.reference.into_iter().collect();
            references.extend(field.widgets.iter().filter_map(|widget| widget.reference));
            RevisionField {
                button: field.button,
                name: field.name,
                references,
                role: field.role,
                signature: field.signature,
                value: field.value,
            }
        })
        .collect())
}

pub fn prepare_signature(
    pdf: &[u8],
    payload: &[u8],
    limits: &Limits,
) -> Outcome<PreparedSignature> {
    let (update, sha256, sha512) =
        prepare_signature_parts(&DocumentRevisions::new(pdf), payload, limits)?;
    let mut bytes = Vec::with_capacity(pdf.len().saturating_add(update.appendix.len()));
    bytes.extend_from_slice(pdf);
    bytes.extend_from_slice(&update.appendix);
    Ok(PreparedSignature {
        byte_range: update.byte_range,
        contents_end: update.contents_end,
        contents_start: update.contents_start,
        pdf: bytes,
        sha256,
        sha512,
    })
}

#[inline]
pub fn prepare_signature_parts(
    revision: &DocumentRevisions<'_>,
    payload: &[u8],
    limits: &Limits,
) -> Outcome<(PreparedUpdate, [u8; 32], Option<Vec<u8>>)> {
    let pdf = revision.bytes();
    let request = Request::decode(payload)?;
    let update = prepare_update(revision, &request, limits)?;
    let [_, first, second, _] = update.byte_range;
    let first_tail = first.saturating_sub(pdf.len());
    let second_tail = second.saturating_sub(pdf.len());
    let parts = [
        pdf,
        update.appendix.get(..first_tail).unwrap_or_default(),
        update.appendix.get(second_tail..).unwrap_or_default(),
    ];
    let sha256 = sha256_parts(&parts);
    let sha512 = request
        .sha512
        .then(|| sha512_parts(&parts, Sha512Variant::Sha512));
    Ok((update, sha256, sha512))
}

pub fn prepare_signature_update(
    pdf: &[u8],
    payload: &[u8],
    limits: &Limits,
) -> Outcome<PreparedUpdate> {
    prepare_signature_update_in(&DocumentRevisions::new(pdf), payload, limits)
}

#[inline]
pub fn prepare_signature_update_in(
    revision: &DocumentRevisions<'_>,
    payload: &[u8],
    limits: &Limits,
) -> Outcome<PreparedUpdate> {
    prepare_update(revision, &Request::decode(payload)?, limits)
}

pub fn add_rubric_fields(
    revision: &DocumentRevisions<'_>,
    payload: &[u8],
    limits: &Limits,
) -> Outcome<Vec<u8>> {
    let mut reader = Reader {
        data: payload,
        pos: 0,
    };
    let count = read_field_count(&mut reader)?;
    if count == 0 {
        return Err(Failure::request("no rubric fields supplied"));
    }
    let document = appendable_revision(revision, limits)?;
    let tree = FieldTree::read(&document, PageIndex::Build)?;
    if prior_signature(revision, &signed_policies(&document, &tree)?) {
        return Err(Failure::new(FailureCode::DocumentLocked, "signed document"));
    }
    let names: HashSet<_> = tree
        .fields
        .iter()
        .map(|field| field.name.as_str())
        .collect();
    let mut objects = Objects(next_object_number(&document));
    let mut store = Store {
        changed: Changes::default(),
        document: &document,
        pages: Some(document.pages()?),
    };
    let mut parents = HashMap::new();
    for _ in 0..count {
        let field = read_new_field(&mut reader)?;
        if !field.name.strip_prefix(RUBRIC_PREFIX).is_some_and(|id| {
            (1..=48).contains(&id.len())
                && id
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
        }) || reader.u32()? != 0
        {
            return Err(Failure::request("invalid rubric field"));
        }
        if names.contains(field.name) {
            return Err(Failure::new(
                FailureCode::FieldAmbiguous,
                "rubric field already exists",
            ));
        }
        let page = store
            .pages
            .as_ref()
            .and_then(|pages| pages.get(widen(field.page)))
            .ok_or_else(Failure::page_out_of_range)?;
        let [left, bottom, right, top] = page.info.crop_box;
        let [x, y, end_x, end_y] = field.rect;
        if x < left || y < bottom || end_x > right || end_y > top || end_x <= x || end_y <= y {
            return Err(Failure::request("rubric outside crop box"));
        }
        let parent = if let Some(&parent) = parents.get(field.name) {
            parent
        } else {
            let parent = objects.reserve()?;
            let _: Option<ObjRef> = parents.insert(field.name, parent);
            let dict = dictionary(vec![
                (b"FT", name(b"Btn")),
                (b"Ff", Object::Integer(PUSH_BUTTON | 1)),
                (b"T", pdf_text(field.name)),
                (b"Kids", Object::Array(Vec::new())),
            ]);
            store.set_body(parent, Object::Dict(dict), None);
            append_field(&mut store, parent)?;
            parent
        };
        let reference = objects.reserve()?;
        let widget = dictionary(vec![
            (b"Type", name(b"Annot")),
            (b"Subtype", name(b"Widget")),
            (b"Parent", Object::Ref(parent)),
            (b"Rect", rect_object(field.rect)),
        ]);
        store.set_body(reference, Object::Dict(widget), None);
        store.edit_array(
            &Target {
                base: Base::Object(parent),
                path: Vec::new(),
            },
            b"Kids",
            Object::Ref(reference),
            super::ArrayEdit::Append,
        )?;
        write_widget(
            &mut store,
            &mut objects,
            &widget_for_page(field.page, field.rect, reference),
            None,
            &tree,
            limits,
            LinkImport::Drop,
        )?;
    }
    if reader.pos != payload.len() {
        return Err(Failure::request("trailing rubric data"));
    }
    incremental_update(&document, &store.changed, revision.bytes(), None)
        .map(|(appendix, _)| appendix)
}

pub fn add_signature_fields(pdf: &[u8], payload: &[u8], limits: &Limits) -> Outcome<Vec<u8>> {
    add_signature_fields_in(&DocumentRevisions::new(pdf), payload, limits)
}

#[inline]
pub fn add_signature_fields_in(
    revision: &DocumentRevisions<'_>,
    payload: &[u8],
    limits: &Limits,
) -> Outcome<Vec<u8>> {
    let pdf = revision.bytes();
    let mut reader = Reader {
        data: payload,
        pos: 0,
    };
    let count = read_field_count(&mut reader)?;
    if count == 0 {
        return Err(Failure::request("no signature fields supplied"));
    }
    let document = appendable_revision(revision, limits)?;
    let tree = FieldTree::read(&document, PageIndex::Build)?;
    let policies = signed_policies(&document, &tree)?;
    enforce_policies(&policies, &[], UpdateKind::AddFields)?;
    let mut names = Vec::with_capacity(tree.fields.len().saturating_add(count));
    for field in &tree.fields {
        let name = field.name.as_str();
        if let Err(index) = names.binary_search(&name) {
            names.insert(index, name);
        }
    }
    let mut objects = Objects(next_object_number(&document));
    let mut store = Store {
        changed: Changes::default(),
        document: &document,
        pages: None,
    };
    let mut selected_names = Vec::with_capacity(count);
    for _ in 0..count {
        let field = read_new_field(&mut reader)?;
        let [left, bottom, right, top] = field.rect;
        if right <= left || top <= bottom {
            return Err(Failure::request("signature rectangle is empty"));
        }
        let Err(index) = names.binary_search(&field.name) else {
            return Err(Failure::new(
                FailureCode::FieldAmbiguous,
                "signature field name already exists",
            ));
        };
        names.insert(index, field.name);
        selected_names.push(field.name);
        let lock = read_lock(&mut reader)?;
        let reference = objects.reserve()?;
        let widget = create_field(&mut store, &mut objects, &field, lock.as_ref(), reference)?;
        write_widget(
            &mut store,
            &mut objects,
            &widget,
            None,
            &tree,
            limits,
            LinkImport::Drop,
        )?;
    }
    if reader.pos != payload.len() {
        return Err(Failure::request(
            "signature fields payload has trailing bytes",
        ));
    }
    enforce_policies(&policies, &selected_names, UpdateKind::AddFields)?;
    check_historical_transforms(
        revision,
        &policies,
        &selected_names,
        UpdateKind::AddFields,
        limits,
    )?;
    incremental_update(&document, &store.changed, pdf, None).map(|(appendix, _)| appendix)
}

fn prepare_update(
    revision: &DocumentRevisions<'_>,
    request: &Request<'_>,
    limits: &Limits,
) -> Outcome<PreparedUpdate> {
    let trace = trace::span(Span::PdfSignaturePrepare);
    trace.count(Counter::Bytes, revision.bytes().len());
    let pdf = revision.bytes();
    let document = appendable_revision(revision, limits)?;
    let tree = FieldTree::read(
        &document,
        match request.selection {
            Selection::Create(_) if request.rubric.is_none() => PageIndex::Skip,
            Selection::Create(_) | Selection::Existing(_) => PageIndex::Build,
        },
    )?;
    let policies = signed_policies(&document, &tree)?;
    enforce_policies(&policies, &[], UpdateKind::Sign)?;
    if request.certification != 0 && prior_signature(revision, &policies) {
        return Err(Failure::request(
            "DocMDP certification must be the first signature",
        ));
    }
    let title = match &request.selection {
        Selection::Create(field) => field.name,
        Selection::Existing(name) => name,
    };
    let touched = [
        title,
        request.rubric.as_ref().map_or(title, |rubric| rubric.name),
    ];
    enforce_policies(&policies, &touched, UpdateKind::Sign)?;
    check_historical_transforms(revision, &policies, &touched, UpdateKind::Sign, limits)?;
    let lock = match &request.selection {
        Selection::Create(_) => request.lock.clone(),
        Selection::Existing(_) => tree
            .fields
            .iter()
            .find(|field| field.name == title)
            .and_then(|field| field.lock.as_ref())
            .map(|object| read_field_lock(&document, object))
            .transpose()?,
    };
    let mut objects = Objects(next_object_number(&document));
    let mut store = Store {
        changed: Changes::default(),
        document: &document,
        pages: None,
    };
    let signature = objects.reserve()?;
    let (field, widgets) = select_field(&mut store, &mut objects, &tree, request)?;
    if request.appearance.is_some() && widgets.is_empty() {
        return Err(Failure::request("visible signature field has no widget"));
    }
    let links = if prior_signature(revision, &policies) {
        LinkImport::Drop
    } else {
        LinkImport::Keep
    };
    for widget in &widgets {
        write_widget(
            &mut store,
            &mut objects,
            widget,
            request.appearance.as_ref(),
            &tree,
            limits,
            links,
        )?;
    }
    dict_of(store.object_mut(field)?)?.insert(b"V", Object::Ref(signature));
    if let Some(rubric) = &request.rubric {
        stamp_rubric(&mut store, &mut objects, &tree, rubric, limits)?;
    }
    let root = store.root_ref()?;
    let target = Target {
        base: Base::Catalog,
        path: vec![Step::Key(b"AcroForm".to_vec())],
    };
    let (form_root, form_path) = store.locate(&target, super::MissingPath::Create)?;
    store
        .dict_at(form_root, &form_path)?
        .insert(b"SigFlags", Object::Integer(3));
    if request.certification != 0 {
        let perms = Target {
            base: Base::Catalog,
            path: vec![Step::Key(b"Perms".to_vec())],
        };
        let (perms_root, perms_path) = store.locate(&perms, super::MissingPath::Create)?;
        store
            .dict_at(perms_root, &perms_path)?
            .insert(b"DocMDP", Object::Ref(signature));
    }
    store.set_body(
        signature,
        Object::Dict(signature_dictionary(request, root, lock.as_ref())),
        None,
    );
    let (bytes, offset) = incremental_update(&document, &store.changed, pdf, Some(signature))?;
    let start = offset.ok_or_else(|| Failure::invalid("missing prepared signature object"))?;
    patch(bytes, pdf.len(), start, request.capacity)
}

pub fn prepare_document_timestamp(pdf: &[u8], limits: &Limits) -> Outcome<PreparedUpdate> {
    prepare_document_timestamp_in(&DocumentRevisions::new(pdf), limits)
}

#[inline]
pub fn prepare_document_timestamp_in(
    revision: &DocumentRevisions<'_>,
    limits: &Limits,
) -> Outcome<PreparedUpdate> {
    let pdf = revision.bytes();
    let document = appendable_revision(revision, limits)?;
    let tree = FieldTree::read(&document, PageIndex::Skip)?;
    let mut objects = Objects(next_object_number(&document));
    let signature = objects.reserve()?;
    let field = objects.reserve()?;
    let mut title = format!("DocTimeStamp-{}", field.number);
    while tree.fields.iter().any(|entry| entry.name == title) {
        title.push('_');
    }
    let capacity = 0x4000;
    let mut store = Store {
        changed: Changes::default(),
        document: &document,
        pages: None,
    };
    let page = store.page_ref(0)?;
    store.set_body(
        field,
        Object::Dict(dictionary(vec![
            (b"Type", name(b"Annot")),
            (b"Subtype", name(b"Widget")),
            (b"FT", name(b"Sig")),
            (b"T", pdf_text(&title)),
            (b"V", Object::Ref(signature)),
            (b"Rect", rect_object([0.0_f64; 4])),
            (b"F", Object::Integer(132)),
            (b"P", Object::Ref(page)),
        ])),
        None,
    );
    store.edit_array(
        &Target {
            base: Base::Page(0),
            path: Vec::new(),
        },
        b"Annots",
        Object::Ref(field),
        super::ArrayEdit::Append,
    )?;
    let target = Target {
        base: Base::Catalog,
        path: vec![Step::Key(b"AcroForm".to_vec())],
    };
    store.edit_array(
        &target,
        b"Fields",
        Object::Ref(field),
        super::ArrayEdit::Append,
    )?;
    let (form_root, form_path) = store.locate(&target, super::MissingPath::Stop)?;
    store
        .dict_at(form_root, &form_path)?
        .insert(b"SigFlags", Object::Integer(3));
    let signature_dict = dictionary(vec![
        (
            b"ByteRange",
            Object::Array(vec![Object::Integer(RANGE_PLACEHOLDER); 4]),
        ),
        (b"Contents", Object::String(vec![0; widen(capacity)])),
        (b"Filter", name(b"Adobe.PPKLite")),
        (b"SubFilter", name(b"ETSI.RFC3161")),
        (b"Type", name(b"DocTimeStamp")),
    ]);
    store.set_body(signature, Object::Dict(signature_dict), None);
    let (bytes, offset) = incremental_update(&document, &store.changed, pdf, Some(signature))?;
    let start = offset.ok_or_else(|| Failure::invalid("missing document timestamp object"))?;
    patch(bytes, pdf.len(), start, capacity)
}

pub fn add_document_timestamp(pdf: &[u8], token: &[u8], limits: &Limits) -> Outcome<Vec<u8>> {
    add_document_timestamp_in(&DocumentRevisions::new(pdf), token, limits)
}

#[inline]
pub fn add_document_timestamp_in(
    revision: &DocumentRevisions<'_>,
    token: &[u8],
    limits: &Limits,
) -> Outcome<Vec<u8>> {
    let pdf = revision.bytes();
    let prepared = prepare_document_timestamp_in(revision, limits)?;
    let mut appendix = prepared.appendix;
    let start = prepared.contents_start.saturating_sub(pdf.len());
    let end = prepared.contents_end.saturating_sub(pdf.len());
    let hex = appendix
        .get_mut(start..end)
        .ok_or_else(|| Failure::invalid("invalid timestamp hole"))?;
    if token.is_empty() || token.len().saturating_mul(2) > hex.len() {
        return Err(Failure::request(
            "timestamp token does not fit its reserved contents",
        ));
    }
    let digit = |nibble: u8| {
        if nibble < 10 {
            b'0'.saturating_add(nibble)
        } else {
            b'a'.saturating_add(nibble.saturating_sub(10))
        }
    };
    for (byte, [high, low]) in token.iter().zip(hex.as_chunks_mut::<2>().0) {
        *high = digit(*byte >> 4_u32);
        *low = digit(*byte & 15);
    }
    Ok(appendix)
}

fn patch(
    mut appendix: Vec<u8>,
    source_length: usize,
    start: usize,
    capacity: u32,
) -> Outcome<PreparedUpdate> {
    let header_end = start.saturating_add(128).min(appendix.len());
    let header = appendix.get(start..header_end).unwrap_or_default();
    let range = find_bytes(header, 0, RANGE_START)
        .and_then(|offset| start.checked_add(offset))
        .and_then(|offset| offset.checked_add(RANGE_START.len()))
        .ok_or_else(|| Failure::invalid("missing prepared ByteRange"))?;
    let digits_end = range
        .saturating_add(RANGE_WIDTH.saturating_mul(4))
        .saturating_add(3);
    let contents_start = digits_end.saturating_add(HOLE_START.len());
    let contents_end = contents_start.saturating_add(widen(capacity).saturating_mul(2));
    if appendix.get(digits_end..contents_start) != Some(HOLE_START)
        || appendix.get(contents_end) != Some(&b'>')
    {
        return Err(Failure::invalid("missing prepared Contents hole"));
    }
    let after_hole = contents_end.saturating_add(1);
    let byte_range = [
        0,
        source_length.saturating_add(contents_start.saturating_sub(1)),
        source_length.saturating_add(after_hole),
        appendix.len().saturating_sub(after_hole),
    ];
    for (index, value) in byte_range.into_iter().enumerate() {
        let mut digits = String::new();
        write!(digits, "{value:010}")
            .map_err(|_cause| Failure::limit("signature ByteRange exceeds its width"))?;
        let offset = range.saturating_add(index.saturating_mul(RANGE_WIDTH.saturating_add(1)));
        let slot = appendix
            .get_mut(offset..offset.saturating_add(RANGE_WIDTH))
            .ok_or_else(|| Failure::invalid("invalid prepared ByteRange position"))?;
        if digits.len() != RANGE_WIDTH {
            return Err(Failure::limit("signature ByteRange exceeds its width"));
        }
        slot.copy_from_slice(digits.as_bytes());
    }
    Ok(PreparedUpdate {
        byte_range,
        contents_end: source_length.saturating_add(contents_end),
        contents_start: source_length.saturating_add(contents_start),
        appendix,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::num::u64_to_f64;
    use crate::revision::changes::{ChangeKind, revision_changes};
    use crate::revision::{Analysis, Reason, analyze};
    use crate::test_pdf::build;
    use crate::write::{Body, incremental};
    use signature_kit_crypto::sha2::{sha256, sha512};

    #[derive(Clone, Copy)]
    enum Digest {
        Sha256,
        Sha512,
    }

    #[derive(Clone, Copy)]
    enum FieldSelection {
        Create,
        Existing,
    }

    #[derive(Clone, Copy)]
    enum SecondTitle {
        Distinct,
        Namesake,
    }

    type FrameCase = (i32, u32, [f64; 2], [f64; 6], [f64; 2]);

    fn fixture(second: SecondTitle) -> Vec<u8> {
        let second_title = match second {
            SecondTitle::Distinct => "Second",
            SecondTitle::Namesake => "Group.Child",
        };
        build(&[
            (
                1,
                "<< /Type /Catalog /Pages 2 0 R /AcroForm 4 0 R >>".to_owned(),
            ),
            (2, "<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_owned()),
            (
                3,
                "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 320 400] /Annots [7 0 R 8 0 R] >>"
                    .to_owned(),
            ),
            (4, "<< /Fields [5 0 R 8 0 R] >>".to_owned()),
            (5, "<< /T (Group) /FT /Sig /Kids [6 0 R] >>".to_owned()),
            (6, "<< /T (Child) /Parent 5 0 R /Kids [7 0 R] >>".to_owned()),
            (
                7,
                "<< /Type /Annot /Subtype /Widget /Parent 6 0 R /Rect [10 10 130 50] >>".to_owned(),
            ),
            (
                8,
                format!(
                    "<< /Type /Annot /Subtype /Widget /FT /Sig /T ({second_title}) /Rect [0 0 0 0] >>"
                ),
            ),
        ])
    }

    fn number(payload: &mut Vec<u8>, value: u32) {
        payload.extend_from_slice(&value.to_le_bytes());
    }

    fn string(payload: &mut Vec<u8>, value: &[u8]) {
        number(payload, u32::try_from(value.len()).unwrap());
        payload.extend_from_slice(value);
    }

    #[test]
    fn rubric_widgets_share_one_parent_and_preserve_fields() {
        let mut pdf = fixture(SecondTitle::Distinct);
        let mut payload = Vec::new();
        number(&mut payload, 2);
        for y in [80.0_f64, 140.0_f64] {
            string(&mut payload, b"rubric-one");
            number(&mut payload, 0);
            for coord in [20.0_f64, y, 90.0_f64, y + 25.0_f64] {
                payload.extend_from_slice(&coord.to_le_bytes());
            }
            number(&mut payload, 0);
        }
        let limits = Limits::default();
        let appendix = add_rubric_fields(&DocumentRevisions::new(&pdf), &payload, &limits).unwrap();
        pdf.extend_from_slice(&appendix);
        let report = signature_fields(&pdf, &limits).unwrap();
        assert_eq!(report.rubrics.len(), 1);
        assert_eq!(report.rubrics.first().unwrap().widgets.len(), 2);
        assert!(report.fields.iter().any(|field| field.name == "Second"));
        assert_eq!(
            add_rubric_fields(&DocumentRevisions::new(&pdf), &payload, &limits)
                .unwrap_err()
                .code,
            FailureCode::FieldAmbiguous
        );
    }

    fn request(title: &str, selection: FieldSelection, permission: u32, digest: Digest) -> Vec<u8> {
        let create = matches!(selection, FieldSelection::Create);
        let mut payload = Vec::new();
        for value in [REQUEST_MAGIC, 1, u32::from(create)] {
            number(&mut payload, value);
        }
        string(&mut payload, title.as_bytes());
        if create {
            number(&mut payload, 0);
            for _ in 0..4_u32 {
                payload.extend_from_slice(&0.0_f64.to_le_bytes());
            }
        }
        for value in [
            64,
            0,
            u32::from(matches!(digest, Digest::Sha512)),
            permission,
        ] {
            number(&mut payload, value);
        }
        string(&mut payload, b"D:20261125155500Z");
        for _ in 0..6_u32 {
            number(&mut payload, 0);
        }
        payload
    }

    #[test]
    fn signature_dates_follow_the_pdf_date_grammar() {
        for valid in [
            "D:2026",
            "D:202611",
            "D:20261125155500",
            "D:20261125155500Z",
            "D:20261231235959-03'00'",
            "D:20260101000000+23'59'",
        ] {
            assert!(pdf_date(valid), "{valid}");
        }
        for invalid in [
            "20261125",
            "D:202",
            "D:2026112515550012",
            "D:20261325",
            "D:20261100",
            "D:2026113124",
            "D:202611251560",
            "D:20261125155960",
            "D:20261125155500+24'00'",
            "D:20261125155500+03'60'",
            "D:20261125155500+0a'00'",
            "D:20261125155500X",
        ] {
            assert!(!pdf_date(invalid), "{invalid}");
        }
    }

    #[test]
    fn request_decoding_bounds_capacity_and_permission() {
        let decoded = |payload: &[u8]| Request::decode(payload).map(|request| request.capacity);
        let base = request("Sig", FieldSelection::Existing, 3, Digest::Sha256);
        assert_eq!(decoded(&base).unwrap(), 64);
        assert_eq!(
            decoded(&request("Sig", FieldSelection::Existing, 4, Digest::Sha256))
                .unwrap_err()
                .code,
            FailureCode::InvalidRequest
        );
        let capacity_at = 16 + "Sig".len();
        let with_capacity = |capacity: u32| {
            let mut payload = base.clone();
            payload[capacity_at..capacity_at + 4].copy_from_slice(&capacity.to_le_bytes());
            payload
        };
        assert_eq!(
            decoded(&with_capacity(MAX_SIGNATURE_CONTENTS)).unwrap(),
            MAX_SIGNATURE_CONTENTS
        );
        assert_eq!(
            decoded(&with_capacity(MAX_SIGNATURE_CONTENTS + 1))
                .unwrap_err()
                .code,
            FailureCode::InvalidRequest
        );
        assert_eq!(
            decoded(&with_capacity(0)).unwrap_err().code,
            FailureCode::InvalidRequest
        );
    }

    #[test]
    fn field_locks_require_fields_unless_they_lock_everything() {
        let lock = |action: u32, fields: &[&str]| {
            let mut payload = Vec::new();
            number(&mut payload, action);
            number(&mut payload, u32::try_from(fields.len()).unwrap());
            for field in fields {
                string(&mut payload, field.as_bytes());
            }
            read_lock(&mut Reader {
                data: &payload,
                pos: 0,
            })
            .map(|found| found.map(|lock| (lock.action, lock.fields)))
        };
        assert_eq!(lock(0, &[]).unwrap(), None);
        assert_eq!(
            lock(1, &[]).unwrap(),
            Some((Some("All".to_owned()), Vec::new()))
        );
        assert_eq!(
            lock(1, &["A"]).unwrap_err().code,
            FailureCode::InvalidRequest
        );
        assert_eq!(lock(2, &[]).unwrap_err().code, FailureCode::InvalidRequest);
        assert_eq!(
            lock(2, &["A"]).unwrap(),
            Some((Some("Include".to_owned()), vec!["A".to_owned()]))
        );
        assert_eq!(
            lock(3, &["B"]).unwrap(),
            Some((Some("Exclude".to_owned()), vec!["B".to_owned()]))
        );
        assert_eq!(
            lock(4, &["A"]).unwrap_err().code,
            FailureCode::InvalidRequest
        );
    }

    fn fill_contents(prepared: &mut PreparedSignature) {
        let contents = &mut prepared.pdf[prepared.contents_start..prepared.contents_end];
        contents[..10].copy_from_slice(b"3003020101");
        let report = analyze(&prepared.pdf, Analysis::Verification);
        assert_eq!(report.failure, None);
        let covered_end = u64::try_from(prepared.pdf.len()).unwrap();
        assert!(report.dictionaries.iter().any(|signature| {
            signature
                .byte_range_values
                .is_some_and(|[first, _, start, length]| {
                    first.total_cmp(&0.0_f64).is_eq()
                        && (start + length).total_cmp(&u64_to_f64(covered_end)).is_eq()
                })
        }));
    }

    #[test]
    fn signs_inherited_field_by_fully_qualified_name_without_modifying_other_widget() {
        let pdf = fixture(SecondTitle::Distinct);
        let limits = Limits::default();
        let report = signature_fields(&pdf, &limits).unwrap();
        let child = report
            .fields
            .iter()
            .find(|field| field.name == "Group.Child")
            .unwrap();
        assert_eq!(child.reference.unwrap().number, 6);
        assert_eq!(child.widgets.first().unwrap().reference.unwrap().number, 7);
        assert_eq!(child.widgets.first().unwrap().page, Some(0));
        assert!(report.fields.iter().any(|field| field.name == "Second"));
        let payload = request("Group.Child", FieldSelection::Existing, 0, Digest::Sha512);
        let mut prepared = prepare_signature(&pdf, &payload, &limits).unwrap();
        assert!(prepared.pdf.starts_with(&pdf));
        let [_, first_length, second, _] = prepared.byte_range;
        let mut covered = prepared.pdf[..first_length].to_vec();
        covered.extend_from_slice(&prepared.pdf[second..]);
        assert_eq!(prepared.sha256, sha256(&covered));
        assert_eq!(
            prepared.sha512,
            Some(sha512(&covered, Sha512Variant::Sha512))
        );
        fill_contents(&mut prepared);
        let signed = signature_fields(&prepared.pdf, &limits).unwrap();
        assert_eq!(signed.revisions, [pdf.len(), prepared.pdf.len()]);
        let signed_child = signed
            .fields
            .iter()
            .find(|field| field.name == "Group.Child")
            .unwrap();
        assert!(signed_child.signed);
        assert_eq!(
            signed_child.value.as_ref().unwrap().revision_end,
            Some(prepared.pdf.len())
        );
        assert!(
            !signed
                .fields
                .iter()
                .find(|field| field.name == "Second")
                .unwrap()
                .signed
        );
        let signed_field = prepare_signature(&prepared.pdf, &payload, &limits).unwrap_err();
        assert_eq!(signed_field.code, FailureCode::FieldSigned);
        assert_eq!(signed_field.reason, "signature field is already signed");
    }

    #[test]
    fn rejects_certification_after_signing_and_doc_mdp_with_no_changes() {
        let pdf = fixture(SecondTitle::Distinct);
        let limits = Limits::default();
        let mut prepared = prepare_signature(
            &pdf,
            &request("Group.Child", FieldSelection::Existing, 1, Digest::Sha256),
            &limits,
        )
        .unwrap();
        fill_contents(&mut prepared);
        let fields = signature_fields(&prepared.pdf, &limits).unwrap();
        assert_eq!(fields.doc_mdp, Some(1));
        let blocked = prepare_signature(
            &prepared.pdf,
            &request("Second", FieldSelection::Existing, 0, Digest::Sha256),
            &limits,
        )
        .unwrap_err();
        assert_eq!(blocked.code, FailureCode::DocumentLocked);
        assert_eq!(blocked.reason, "DocMDP forbids signing this document");
        let signed = prepare_signature(
            &pdf,
            &request("Second", FieldSelection::Existing, 0, Digest::Sha256),
            &limits,
        )
        .unwrap();
        let second = prepare_signature(
            &signed.pdf,
            &request("Third", FieldSelection::Create, 2, Digest::Sha256),
            &limits,
        )
        .unwrap_err();
        assert_eq!(
            second.reason,
            "DocMDP certification must be the first signature"
        );
    }

    #[test]
    fn refuses_to_sign_when_a_later_revision_hides_escaped_certification() {
        let limits = Limits::default();
        let mut pdf = build(&[
            (1, "<< /Type /Catalog /Pages 2 0 R /AcroForm 4 0 R /Perms << /DocMDP 6 0 R >> >>".to_owned()),
            (2, "<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_owned()),
            (3, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 320 400] >>".to_owned()),
            (4, "<< /Fields [5 0 R] >>".to_owned()),
            (5, "<< /FT /Sig /T (Certification) /V 6 0 R >>".to_owned()),
            (6, "<< /Type /Sig /Byte#52ange [0000000000 0000000000 0000000000 0000000000] /Cont#65nts <3003020101> /Reference [<< /TransformMethod /DocMDP /TransformParams << /P 1 >> >>] >>".to_owned()),
        ]);
        let contents = find_bytes(&pdf, 0, b"<3003020101>").unwrap();
        let end = contents + 12;
        let start = find_bytes(&pdf, 0, b"[0000000000").unwrap();
        let range = format!(
            "[0000000000 {contents:010} {end:010} {:010}]",
            pdf.len() - end
        );
        pdf[start..start + range.len()].copy_from_slice(range.as_bytes());
        assert_eq!(analyze(&pdf, Analysis::Verification).dictionaries.len(), 1);
        let document = Document::open(&pdf, &limits).unwrap();
        let mut changes = Changes::default();
        let mut root = Dict::default();
        root.insert(b"Type", name(b"Catalog"));
        root.insert(
            b"Pages",
            Object::Ref(ObjRef {
                number: 2,
                generation: 0,
            }),
        );
        changes.insert(
            1,
            Body {
                data: None,
                generation: 0,
                object: Object::Dict(root),
            },
        );
        let hidden = incremental(&document, &changes).unwrap();
        let revision = DocumentRevisions::new(&hidden);
        assert!(revision.complete());
        assert!(!revision.single_revision());
        assert!(
            signature_fields_in(&revision, &limits)
                .unwrap()
                .fields
                .is_empty()
        );
        let denied = prepare_signature_update_in(
            &revision,
            &request("Next", FieldSelection::Create, 0, Digest::Sha256),
            &limits,
        )
        .unwrap_err();
        assert_eq!(denied.reason, "DocMDP forbids signing this document");
    }

    fn single_revision_with_wrapped_signature(catalog: &str, field: &str) -> Vec<u8> {
        let mut pdf = build(&[
            (1, catalog.to_owned()),
            (2, "<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_owned()),
            (3, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 320 400] >>".to_owned()),
            (4, "<< /Fields [5 0 R] >>".to_owned()),
            (5, field.to_owned()),
            (6, "<< /Type /Sig /Byte#52ange [0000000000 0000000000 0000000000 0000000000] /Cont#65nts <3003020101> /Reference [<< /TransformMethod /DocMDP /TransformParams << /P 2 >> >>] >>".to_owned()),
            (7, "<< /Type /Annot /Subtype /Widget /Parent 5 0 R /Rect [0 0 0 0] /V 6 0 R >>".to_owned()),
        ]);
        let contents = find_bytes(&pdf, 0, b"<3003020101>").unwrap();
        let end = contents.saturating_add(12);
        let start = find_bytes(&pdf, 0, b"[0000000000").unwrap();
        let range = format!("[0000000000 {contents:010} {end:010} 0000000001]");
        pdf[start..start.saturating_add(range.len())].copy_from_slice(range.as_bytes());
        pdf
    }

    #[test]
    fn single_revision_skip_still_rejects_reachable_wrapped_signatures() {
        let limits = Limits::default();
        for (catalog, field) in [
            (
                "<< /Type /Catalog /Pages 2 0 R /AcroForm 4 0 R >>",
                "<< /FT /Sig /T (Existing) /V 6 0 R >>",
            ),
            (
                "<< /Type /Catalog /Pages 2 0 R /AcroForm 4 0 R >>",
                "<< /FT /Sig /T (Existing) /Kids [7 0 R] >>",
            ),
        ] {
            let pdf = single_revision_with_wrapped_signature(catalog, field);
            let revision = DocumentRevisions::new(&pdf);
            assert!(revision.single_revision(), "{catalog}");
            assert_eq!(
                analyze(&pdf, Analysis::Verification).failure,
                Some(Reason::InvalidByteRange),
                "{catalog}"
            );
            let denied = prepare_signature_update_in(
                &revision,
                &request("Next", FieldSelection::Create, 0, Digest::Sha256),
                &limits,
            )
            .unwrap_err();
            assert_eq!(
                denied.reason, "could not verify existing signature revisions",
                "{catalog}"
            );
        }
    }

    #[test]
    fn appends_invisible_co_signature_to_xref_stream_pdf_with_trailing_garbage() {
        let pdf = include_bytes!("../tests/fixtures/pdf/object-streams.pdf");
        let limits = Limits::default();
        let mut first = prepare_signature(
            pdf,
            &request("First", FieldSelection::Create, 0, Digest::Sha256),
            &limits,
        )
        .unwrap();
        assert!(first.pdf.starts_with(pdf));
        fill_contents(&mut first);
        let mut prefixed = b"lixo antes do cabecalho\n".to_vec();
        prefixed.extend_from_slice(&first.pdf);
        assert_eq!(
            signature_fields(&prefixed, &limits).unwrap_err().code,
            FailureCode::DamagedXref
        );
        let first_range = first.byte_range;
        let first_end = first.pdf.len();
        assert_eq!(
            signature_fields(&first.pdf, &limits)
                .unwrap()
                .fields
                .first()
                .unwrap()
                .widgets
                .first()
                .unwrap()
                .rect,
            Some([0.0_f64, 0.0_f64, 0.0_f64, 0.0_f64])
        );
        first
            .pdf
            .extend_from_slice(&b"trailing garbage".repeat(320));
        let mut second = prepare_signature(
            &first.pdf,
            &request("Second", FieldSelection::Create, 0, Digest::Sha256),
            &limits,
        )
        .unwrap();
        assert!(second.pdf.starts_with(&first.pdf));
        fill_contents(&mut second);
        let source = signature_fields(&first.pdf, &limits).unwrap();
        let end = *source.revisions.last().unwrap();
        assert_eq!(end, first_end);
        let changes = revision_changes(&second.pdf, end).unwrap();
        assert!(!changes.page_content_changed);
        assert!(
            changes
                .changes
                .iter()
                .any(|change| change.kind == ChangeKind::Signature
                    && change.revision_end == second.pdf.len())
        );
        assert_eq!(
            revision_changes(&second.pdf, first.pdf.len())
                .unwrap_err()
                .code,
            FailureCode::IncompleteRevision
        );
        let report = analyze(&second.pdf, Analysis::Verification);
        assert_eq!(report.dictionaries.len(), 2);
        let fields = signature_fields(&second.pdf, &limits).unwrap();
        let previous = fields
            .fields
            .iter()
            .find(|field| field.name == "First")
            .unwrap()
            .value
            .as_ref()
            .unwrap();
        assert_eq!(previous.revision_end, Some(first_end));
        assert_eq!(
            previous.byte_range,
            Some(first_range.map(|value| u64::try_from(value).unwrap()))
        );
    }

    #[test]
    fn rejects_bad_selectors_and_malformed_requests() {
        let pdf = fixture(SecondTitle::Distinct);
        let limits = Limits::default();
        for (title, selection, code, reason) in [
            (
                "Missing",
                FieldSelection::Existing,
                FailureCode::FieldNotFound,
                "signature field is missing",
            ),
            (
                "Second",
                FieldSelection::Create,
                FailureCode::FieldAmbiguous,
                "signature field name already exists",
            ),
            (
                "Group",
                FieldSelection::Existing,
                FailureCode::FieldNotFound,
                "selected field is not a terminal signature field",
            ),
        ] {
            let fault =
                prepare_signature(&pdf, &request(title, selection, 0, Digest::Sha256), &limits)
                    .unwrap_err();
            assert_eq!(fault.code, code);
            assert_eq!(fault.reason, reason);
        }
        let ambiguous = prepare_signature(
            &fixture(SecondTitle::Namesake),
            &request("Group.Child", FieldSelection::Existing, 0, Digest::Sha256),
            &limits,
        )
        .unwrap_err();
        assert_eq!(ambiguous.code, FailureCode::FieldAmbiguous);
        assert_eq!(ambiguous.reason, "signature field name is ambiguous");
        let mut payload = request("Second", FieldSelection::Existing, 0, Digest::Sha256);
        assert!(payload.pop().is_some());
        assert_eq!(
            prepare_signature(&pdf, &payload, &limits).unwrap_err().code,
            FailureCode::InvalidRequest
        );
        payload.extend_from_slice(&[0, 0]);
        assert_eq!(
            prepare_signature(&pdf, &payload, &limits)
                .unwrap_err()
                .reason,
            "signature preparation payload has trailing bytes"
        );
    }

    fn rotated_fixture(rotate: &str, widget: &str) -> Vec<u8> {
        build(&[
            (
                1,
                "<< /Type /Catalog /Pages 2 0 R /AcroForm 4 0 R >>".to_owned(),
            ),
            (
                2,
                format!("<< /Type /Pages /Kids [3 0 R] /Count 1 {rotate} >>"),
            ),
            (
                3,
                "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 320 400] /Annots [5 0 R] >>"
                    .to_owned(),
            ),
            (4, "<< /Fields [5 0 R] >>".to_owned()),
            (
                5,
                format!("<< /Type /Annot /Subtype /Widget /FT /Sig /T (Existing) {widget} >>"),
            ),
            (6, "<< /BC [1 0 0] /BG [0 0 1] >>".to_owned()),
        ])
    }

    fn visible_request(selection: FieldSelection, rect: [f64; 4]) -> Vec<u8> {
        let create = matches!(selection, FieldSelection::Create);
        let mut payload = Vec::new();
        for value in [REQUEST_MAGIC, 1, u32::from(create)] {
            number(&mut payload, value);
        }
        string(&mut payload, if create { b"Created" } else { b"Existing" });
        if create {
            number(&mut payload, 0);
            for value in rect {
                payload.extend_from_slice(&value.to_le_bytes());
            }
        }
        for value in [64, 0, 0, 0] {
            number(&mut payload, value);
        }
        string(&mut payload, b"D:20261125155500Z");
        for value in [0, 0, 0, 0, 1, 0, 0, 0, 0] {
            number(&mut payload, value);
        }
        payload
    }

    fn numbers(object: Option<&Object>) -> Option<Vec<f64>> {
        object?.as_array()?.iter().map(Object::as_number).collect()
    }

    #[test]
    fn appearance_frame_counter_rotates_into_the_widget_rectangle() {
        let landscape: [f64; 2] = [120.0, 40.0];
        let portrait: [f64; 2] = [40.0, 120.0];
        let upright: [f64; 6] = [1.0, 0.0, 0.0, 1.0, 0.0, 0.0];
        let quarter: [f64; 6] = [0.0, 1.0, -1.0, 0.0, 120.0, 0.0];
        let half: [f64; 6] = [-1.0, 0.0, 0.0, -1.0, 120.0, 40.0];
        let three_quarters: [f64; 6] = [0.0, -1.0, 1.0, 0.0, 0.0, 40.0];
        let cases: [FrameCase; 9] = [
            (0, 0, landscape, upright, [0.0, 40.0]),
            (90, 90, portrait, quarter, [0.0, 0.0]),
            (180, 180, landscape, half, [120.0, 0.0]),
            (270, 270, portrait, three_quarters, [120.0, 40.0]),
            (-90, 270, portrait, three_quarters, [120.0, 40.0]),
            (-270, 90, portrait, quarter, [0.0, 0.0]),
            (450, 90, portrait, quarter, [0.0, 0.0]),
            (720, 0, landscape, upright, [0.0, 40.0]),
            (45, 0, landscape, upright, [0.0, 40.0]),
        ];
        for (rotate, expected_rotate, size, matrix, top_left) in cases {
            let frame = appearance_frame(rotate, landscape);
            assert_eq!(frame.rotate, expected_rotate, "{rotate}");
            assert_eq!(frame.size, size, "{rotate}");
            assert_eq!(frame.matrix, matrix, "{rotate}");
            let [width, height] = frame.size;
            let origin = 0.0_f64;
            for corner in [
                [origin, origin],
                [width, origin],
                [origin, height],
                [width, height],
            ] {
                let [x, y] = frame.point(corner);
                assert!(
                    (origin..=landscape[0]).contains(&x) && (origin..=landscape[1]).contains(&y),
                    "{rotate}"
                );
            }
            assert_eq!(frame.point([origin, height]), top_left, "{rotate}");
        }
    }

    #[test]
    fn visible_appearances_follow_inherited_page_rotation() {
        let limits = Limits::default();
        for (rotate, quarter) in [
            ("", 0_i64),
            ("/Rotate 90", 90),
            ("/Rotate 180", 180),
            ("/Rotate -90", 270),
            ("/Rotate 630", 270),
        ] {
            let pdf = rotated_fixture(rotate, "/Rect [10 20 130 60]");
            let report = signature_fields(&pdf, &limits).unwrap();
            let expected_pages: Vec<[u32; 2]> = if quarter == 0 {
                Vec::new()
            } else {
                vec![[0, u32::try_from(quarter).unwrap()]]
            };
            assert_eq!(report.rotated_pages, expected_pages, "{rotate}");
            let cases: [(FieldSelection, u32, [f64; 4]); 2] = [
                (FieldSelection::Existing, 5, [10.0, 20.0, 130.0, 60.0]),
                (FieldSelection::Create, 8, [200.0, 100.0, 260.0, 300.0]),
            ];
            for (selection, reference, rect) in cases {
                let prepared =
                    prepare_signature(&pdf, &visible_request(selection, rect), &limits).unwrap();
                let document = Document::open(&prepared.pdf, &limits).unwrap();
                let loaded = document
                    .load(ObjRef {
                        number: reference,
                        generation: 0,
                    })
                    .unwrap();
                let widget = loaded.as_dict().unwrap();
                let characteristics = widget
                    .get(b"MK")
                    .and_then(Object::as_dict)
                    .and_then(|mk| mk.get(b"R"))
                    .and_then(Object::as_integer);
                assert_eq!(
                    characteristics,
                    (quarter != 0).then_some(quarter),
                    "{rotate}"
                );
                let stream = document.load(badge_reference(&document, widget)).unwrap();
                let form = &stream.as_stream().unwrap().dict;
                let [width, height] = [rect[2] - rect[0], rect[3] - rect[1]];
                let frame = appearance_frame(i32::try_from(quarter).unwrap(), [width, height]);
                let [shown_width, shown_height] = frame.size;
                assert_eq!(
                    numbers(form.get(b"BBox")),
                    Some(vec![0.0_f64, 0.0_f64, shown_width, shown_height]),
                    "{rotate}"
                );
                if quarter == 0 {
                    assert_eq!(shown_width, width);
                    assert!(form.get(b"Matrix").is_none(), "{rotate}");
                } else {
                    assert_eq!(numbers(form.get(b"Matrix")), Some(frame.matrix.to_vec()));
                }
            }
        }
    }

    fn badge_reference(document: &Document<'_>, widget: &Dict) -> ObjRef {
        document
            .follow(widget.get(b"AP").unwrap())
            .unwrap()
            .as_dict()
            .unwrap()
            .get(b"N")
            .unwrap()
            .as_reference()
            .unwrap()
    }

    fn has_appearance(pdf: &[u8], payload: &[u8]) -> bool {
        let limits = Limits::default();
        let prepared = prepare_signature(pdf, payload, &limits).unwrap();
        let document = Document::open(&prepared.pdf, &limits).unwrap();
        let loaded = document
            .load(ObjRef {
                number: 5,
                generation: 0,
            })
            .unwrap();
        loaded.as_dict().unwrap().get(b"AP").is_some()
    }

    #[test]
    fn inverted_widget_rectangles_sign_invisibly_and_visibly() {
        let limits = Limits::default();
        for rotate in ["", "/Rotate 90"] {
            let pdf = rotated_fixture(rotate, "/Rect [130 60 10 20] /MK 6 0 R");
            let invisible = request("Existing", FieldSelection::Existing, 0, Digest::Sha256);
            assert!(!has_appearance(&pdf, &invisible), "{rotate}");
            let visible = visible_request(FieldSelection::Existing, [0.0_f64; 4]);
            let prepared = prepare_signature(&pdf, &visible, &limits).unwrap();
            let document = Document::open(&prepared.pdf, &limits).unwrap();
            let loaded = document
                .load(ObjRef {
                    number: 5,
                    generation: 0,
                })
                .unwrap();
            let widget = loaded.as_dict().unwrap();
            let stream = document.load(badge_reference(&document, widget)).unwrap();
            let form = &stream.as_stream().unwrap().dict;
            let expected: Vec<f64> = if rotate.is_empty() {
                vec![0.0, 0.0, 120.0, 40.0]
            } else {
                vec![0.0, 0.0, 40.0, 120.0]
            };
            assert_eq!(numbers(form.get(b"BBox")), Some(expected), "{rotate}");
        }
    }

    #[test]
    fn rotation_keeps_indirect_widget_characteristics() {
        let limits = Limits::default();
        let pdf = rotated_fixture("/Rotate 270", "/Rect [10 20 130 60] /MK 6 0 R");
        let visible = visible_request(FieldSelection::Existing, [0.0_f64; 4]);
        let prepared = prepare_signature(&pdf, &visible, &limits).unwrap();
        let document = Document::open(&prepared.pdf, &limits).unwrap();
        let loaded = document
            .load(ObjRef {
                number: 5,
                generation: 0,
            })
            .unwrap();
        let followed = document
            .follow(loaded.as_dict().unwrap().get(b"MK").unwrap())
            .unwrap();
        let characteristics = followed.as_dict().unwrap();
        let border: Vec<f64> = vec![1.0, 0.0, 0.0];
        let background: Vec<f64> = vec![0.0, 0.0, 1.0];
        assert_eq!(
            characteristics.get(b"R").and_then(Object::as_integer),
            Some(270)
        );
        assert_eq!(numbers(characteristics.get(b"BC")), Some(border));
        assert_eq!(numbers(characteristics.get(b"BG")), Some(background));
    }

    #[test]
    fn reports_names_of_non_signature_fields() {
        let pdf = build(&[
            (
                1,
                "<< /Type /Catalog /Pages 2 0 R /AcroForm 4 0 R >>".to_owned(),
            ),
            (2, "<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_owned()),
            (
                3,
                "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 320 400] /Annots [5 0 R 6 0 R] >>"
                    .to_owned(),
            ),
            (4, "<< /Fields [5 0 R 6 0 R] >>".to_owned()),
            (
                5,
                "<< /Type /Annot /Subtype /Widget /FT /Tx /T (SignatureKit) /Rect [0 0 10 10] >>"
                    .to_owned(),
            ),
            (
                6,
                "<< /Type /Annot /Subtype /Widget /FT /Sig /T (Signer) /Rect [0 0 10 10] >>"
                    .to_owned(),
            ),
        ]);
        let limits = Limits::default();
        let report = signature_fields(&pdf, &limits).unwrap();
        assert_eq!(report.other_names, vec!["SignatureKit".to_owned()]);
        let names: Vec<&str> = report
            .fields
            .iter()
            .map(|field| field.name.as_str())
            .collect();
        assert_eq!(names, vec!["Signer"]);
        let mut payload = request("SignatureKit", FieldSelection::Create, 0, Digest::Sha256);
        let rect_start = 12 + 4 + "SignatureKit".len() + 4;
        let rect: [f64; 4] = [10.0, 10.0, 60.0, 30.0];
        for (index, value) in rect.into_iter().enumerate() {
            let start = rect_start + index * 8;
            payload[start..start + 8].copy_from_slice(&value.to_le_bytes());
        }
        let failure = prepare_signature(&pdf, &payload, &limits).unwrap_err();
        assert_eq!(failure.code, FailureCode::FieldAmbiguous);
    }
}
