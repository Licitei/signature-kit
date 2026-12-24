use crate::color::ColorSpace;
use crate::display::{
    DisplayList, Gradient, ImageRef, Matrix, NO_BLOB, OP_BLEND, OP_CLIP, OP_FILL, OP_FILL_GRADIENT,
    OP_LINE_CAP, OP_LINE_JOIN, OP_LINE_WIDTH, OP_MITER, OP_RESTORE, OP_SAVE, OP_SHADE, OP_STROKE,
    OP_STROKE_GRADIENT, OP_TEXT_CLIP, PaintOp, PathData, Visibility, multiply,
};
use crate::document::{Document, Page, PageRequest, borrow_pages};
use crate::failure::{Failure, Outcome};
use crate::filters;
use crate::font::{Font, Glyph};
use crate::fontprog::FontProgram;
use crate::gaps::IncompleteReason;
use crate::image::{
    Decoded, ImageContext, ImageInput, Pixels, decode_image, dimensions, expand_inline,
    image_filter,
};
use crate::inspection::Limits;
use crate::jpeg_decode::Decoder;
use crate::num::{bounded, f64_to_i64, f64_to_usize, unit_to_u8, usize_to_f64};
use crate::object::{Dict, ObjRef, Object, Resolver as _, Stream, numbers, object_numbers};
use crate::shading::{GradientPaint, Shading, parse_shading};
use crate::syntax::{ContentLexer, Operand};
use crate::text::{tail_numbers, transformed_bounds};
use alloc::rc::Rc;
use core::cell::{Cell, RefCell};
use core::fmt;
use core::mem;
use core::ops::Deref;
use signature_kit_trace::{self as trace, Counter, Span};
use std::collections::{HashMap, HashSet};

const IDENTITY: Matrix = [1.0, 0.0, 0.0, 1.0, 0.0, 0.0];
const MAX_OPERANDS: usize = 512;
const MAX_FORM_DEPTH: usize = 16;
const MAX_STATE_STACK: usize = 256;
const MAX_OPERATORS: usize = 4_000_000;
const MAX_OPS_BYTES: usize = 96 << 20;
const MAX_BLOB_BYTES: usize = 384 << 20;
const MAX_CACHED_FONTS: usize = 1024;
const MAX_CACHED_GID_CODES: usize = 1 << 16;
const MAX_CACHED_OUTLINES: usize = 1 << 16;
const MAX_CACHED_IMAGE_BYTES: usize = 96 << 20;
const MAX_CACHED_STREAM_BYTES: usize = 64 << 20;
const MAX_CACHED_SPACES: usize = 4096;
const MAX_SEEN_IMAGES: usize = 0x4000;
const MAX_OUTLINE_WORK: usize = 16_000_000;
const MAX_MARKED_CONTENT: usize = 1024;
const MAX_VISIBILITY_DEPTH: usize = 8;
const BOX_DESCENT: f64 = -0.2;
const BOX_ASCENT: f64 = 0.8;
const CONTENT_STREAM: u32 = 1;
const XOBJECT: u32 = 2;
const SHADING: u32 = 4;
const PLACEHOLDER: [u8; 4] = [217, 217, 217, 255];
const FALLBACK_SERIF: u8 = 1;
const FALLBACK_MONO: u8 = 2;
const FALLBACK_BOLD: u8 = 4;
const FALLBACK_ITALIC: u8 = 8;
const FALLBACK_FILL: u8 = 16;
const FALLBACK_STROKE: u8 = 32;
const GLYPH_FILL: u8 = 1;
const GLYPH_STROKE: u8 = 2;
const GLYPH_CLIP: u8 = 4;
const RULE_NONZERO: u8 = 0;
const RULE_EVENODD: u8 = 1;
const COLOR_OPERATORS: &[u8] = b"CS G  K  RG SC SCNcs g  k  rg sc scnsh ";
const DRAWN_FORM_KEYS: &[u8] =
    b"BBox DecodeParms Filter FormType Group LastModified Length Matrix \
    Metadata Name OC PieceInfo ProcSet Resources StructParent StructParents Subtype Type";
const DRAWN_IMAGE_KEYS: &[u8] = b"BitsPerComponent ColorSpace Decode DecodeParms Filter Height \
    ImageMask Intent Interpolate Length Mask Matte Metadata Name OC SMask StructParent Subtype Type \
    Width";
const DRAWN_LAYER_KEYS: &[u8] =
    b"BaseState Creator Intent ListMode Locked Name OFF ON Order RBGroups";
const DRAWN_PATTERN_KEYS: &[u8] = b"Matrix PatternType Shading Type";
const OPERAND_SHAPES: &[u8] = b"\
    l  2m  2c  6re 4h  0f  0Tj sTJ TTd 2Tm 6Tf fTc 1Tw 1Tz 1TL 1T* 0BT 0ET 0\
    q  0Q  0cm 6gs /rg 3g  1RG 3G  1k  4K  4cs /scn+CS /SCN+sc +SC +S  0n  0\
    W  0W* 0f* 0w  1Do /BDC%EMC0\"  \"'  sB  0B* 0BMC*BX 0DP %EI 0EX 0F  0J  1\
    M  1MP *TD 2Tr 1Ts 1b  0b* 0d  dd0 2d1 6i  1j  1ri /s  0sh /v  4y  4";

#[derive(Debug)]
pub struct RenderedPage {
    pub list: DisplayList,
    pub page_index: u32,
    pub rotate: i32,
    pub view: [f64; 4],
}

#[derive(Default)]
#[expect(
    clippy::module_name_repetitions,
    reason = "the internal ABI retains the existing PDF render session name"
)]
pub struct RenderSession {
    font_bytes: usize,
    fonts: HashMap<ObjRef, Rc<RenderFont>>,
    image_bytes: usize,
    images: HashMap<ImageKey, Rc<Decoded>>,
    next_font: u32,
    outlines: HashMap<(u32, u16), Rc<PathData>>,
    seen: HashSet<ImageKey>,
    spaces: HashMap<ObjRef, Rc<ColorSpace>>,
    stream_bytes: usize,
    streams: HashMap<ObjRef, Rc<[u8]>>,
}

impl fmt::Debug for RenderSession {
    #[inline]
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("RenderSession")
            .field("font_bytes", &self.font_bytes)
            .field("fonts", &self.fonts.len())
            .field("image_bytes", &self.image_bytes)
            .field("images", &self.images.len())
            .field("next_font", &self.next_font)
            .field("outlines", &self.outlines.len())
            .field("seen", &self.seen.len())
            .field("spaces", &self.spaces.len())
            .field("stream_bytes", &self.stream_bytes)
            .field("streams", &self.streams.len())
            .finish()
    }
}

impl RenderSession {
    const fn cached_bytes(&self) -> usize {
        self.image_bytes
            .saturating_add(self.stream_bytes)
            .saturating_add(self.font_bytes)
    }

    pub(crate) fn clear(&mut self) {
        self.font_bytes = 0;
        self.fonts.clear();
        self.image_bytes = 0;
        self.images.clear();
        self.next_font = 0;
        self.outlines.clear();
        self.seen.clear();
        self.spaces.clear();
        self.stream_bytes = 0;
        self.streams.clear();
    }

    #[cfg(test)]
    #[cfg(feature = "tools")]
    pub(crate) fn counts(&self) -> (usize, usize, usize, usize, usize) {
        (
            self.fonts.len(),
            self.outlines.len(),
            self.images.len(),
            self.spaces.len(),
            self.streams.len(),
        )
    }

    pub(crate) fn trim(&mut self, limit: usize) {
        if limit == 0 {
            self.clear();
            return;
        }
        if self.cached_bytes() > limit {
            self.images.clear();
            self.image_bytes = 0;
        }
        if self.cached_bytes() > limit {
            self.streams.clear();
            self.stream_bytes = 0;
        }
        if self.cached_bytes() > limit {
            self.font_bytes = 0;
            self.fonts.clear();
            self.next_font = 0;
            self.outlines.clear();
        }
    }
}

#[derive(Debug, Default)]
pub struct OptionalContent {
    off: HashSet<ObjRef>,
    partial: bool,
    present: bool,
}

type NamedSpaces = HashMap<usize, (Rc<Object>, HashMap<Vec<u8>, Rc<ColorSpace>>)>;

type ImageKey = (ObjRef, [u8; 4], u32);

enum ImageData<'source> {
    Inline(&'source [u8]),
    Stream(&'source Stream),
}

enum Face {
    Fallback(u32),
    Outline,
    Type3(Box<Type3>),
}

#[derive(Clone, Copy)]
enum Interpolation {
    Nearest,
    Smooth,
}

#[derive(Clone, Copy)]
enum Stroking {
    Stroked,
    Unstroked,
}

struct Type3 {
    matrix: Matrix,
    procs: Option<Rc<Object>>,
    resources: Option<Rc<Object>>,
}

struct RenderFont {
    face: Face,
    font: Font,
    gids: RefCell<Vec<u32>>,
    id: u32,
    substitute: IncompleteReason,
}

impl RenderFont {
    fn render_gid(&self, code: u32) -> Option<u16> {
        let Some(index) = usize::try_from(code)
            .ok()
            .filter(|index| *index < MAX_CACHED_GID_CODES)
        else {
            return self.font.render_gid(code);
        };
        if let Ok(cache) = self.gids.try_borrow()
            && let Some(known) = cache.get(index).copied().filter(|entry| *entry != 0)
        {
            let gid = known.checked_sub(2)?;
            return u16::try_from(gid).ok();
        }
        let gid = self.font.render_gid(code);
        if let Ok(mut cache) = self.gids.try_borrow_mut() {
            if cache.len() <= index {
                cache.resize(index.saturating_add(1), 0);
            }
            if let Some(slot) = cache.get_mut(index) {
                *slot = gid.map_or(1, |inner| u32::from(inner).saturating_add(2));
            }
        }
        gid
    }
}

#[derive(Clone)]
struct Paint {
    color: [u8; 4],
    gradient: Option<Rc<GradientPaint>>,
}

impl Paint {
    const fn solid(color: [u8; 4]) -> Self {
        Self {
            color,
            gradient: None,
        }
    }
}

#[derive(Clone)]
struct GState {
    blend: u8,
    cap: u8,
    char_space: f64,
    ctm: Matrix,
    dash: Rc<(Vec<f64>, f64)>,
    fill: Paint,
    fill_alpha: f64,
    fill_space: Rc<ColorSpace>,
    font: Option<Rc<RenderFont>>,
    font_size: f64,
    join: u8,
    leading: f64,
    line_width: f64,
    miter: f64,
    render_mode: u8,
    rise: f64,
    scale: f64,
    stroke: Paint,
    stroke_alpha: f64,
    stroke_space: Rc<ColorSpace>,
    word_space: f64,
}

#[derive(Clone, Default)]
struct Emitted {
    blend: Option<u8>,
    cap: Option<u8>,
    dash: Option<Rc<(Vec<f64>, f64)>>,
    fill: Option<[u8; 4]>,
    fill_gradient: Option<Rc<GradientPaint>>,
    join: Option<u8>,
    line_width: Option<f64>,
    miter: Option<f64>,
    stroke: Option<[u8; 4]>,
    stroke_gradient: Option<Rc<GradientPaint>>,
    transform: Option<Matrix>,
}

#[derive(Clone)]
struct Frame {
    base: Matrix,
    resources: Rc<Object>,
}

struct TextState {
    clip: bool,
    line: Matrix,
    matrix: Matrix,
}

enum Appearance {
    Absent,
    Broken,
    Drawn(Rc<Object>),
    Off,
}

#[derive(Default)]
struct PathPen {
    at: (f64, f64),
    start: (f64, f64),
}

#[derive(Default)]
struct Marked {
    hidden: usize,
    overflow: usize,
    stack: Vec<bool>,
}

impl Marked {
    fn pop(&mut self) {
        if self.overflow > 0 {
            self.overflow = self.overflow.saturating_sub(1);
        } else if self.stack.pop() == Some(true) {
            self.hidden = self.hidden.saturating_sub(1);
        }
    }

    fn push(&mut self, visibility: Visibility) {
        if self.stack.len() >= MAX_MARKED_CONTENT {
            self.overflow = self.overflow.saturating_add(1);
            return;
        }
        let hidden = matches!(visibility, Visibility::Hidden);
        self.stack.push(hidden);
        if hidden {
            self.hidden = self.hidden.saturating_add(1);
        }
    }
}

impl OptionalContent {
    fn expression(&self, document: &Document<'_>, entry: &Object, depth: usize) -> bool {
        if depth > MAX_VISIBILITY_DEPTH {
            document.mark(IncompleteReason::Content);
            return true;
        }
        let Ok(resolved) = document.follow(entry) else {
            return true;
        };
        let Some(items) = resolved.as_array() else {
            return self.state(entry);
        };
        let operands = items.get(1..).unwrap_or_default();
        let next = depth.saturating_add(1);
        let operator = items.first().and_then(|item| document.follow(item).ok());
        match operator.as_deref().and_then(Object::as_name) {
            Some(b"And") => operands
                .iter()
                .all(|item| self.expression(document, item, next)),
            Some(b"Or") => operands
                .iter()
                .any(|item| self.expression(document, item, next)),
            Some(b"Not") => operands
                .first()
                .is_none_or(|item| !self.expression(document, item, next)),
            _ => {
                document.mark(IncompleteReason::Content);
                true
            }
        }
    }

    #[must_use]
    pub fn load(document: &Document<'_>) -> Self {
        let mut content = Self::default();
        let Ok(Some(catalog)) = document.catalog() else {
            return content;
        };
        let Some(properties) = catalog
            .as_dict()
            .and_then(|dict| dict.get(b"OCProperties"))
            .and_then(|value| document.follow(value).ok())
        else {
            return content;
        };
        let Some(dict) = properties.as_dict() else {
            return content;
        };
        content.present = true;
        let config = dict.get(b"D").and_then(|value| document.follow(value).ok());
        let config_dict = config.as_deref().and_then(Object::as_dict);
        content.partial = config_dict.is_some_and(|inner| has_other(inner, DRAWN_LAYER_KEYS));
        let base = config_dict.and_then(|inner| followed(document, inner, b"BaseState"));
        let base_off = base.as_deref().and_then(Object::as_name) == Some(b"OFF");
        let (holder, key): (_, &[u8]) = if base_off {
            (Some(dict), b"OCGs")
        } else {
            (config_dict, b"OFF")
        };
        content.off = listed_refs(document, holder, key).into_iter().collect();
        if base_off {
            for reference in listed_refs(document, config_dict, b"ON") {
                let _: bool = content.off.remove(&reference);
            }
        }
        content
    }

    #[must_use]
    pub fn standing(&self, document: &Document<'_>, entry: &Object) -> Option<bool> {
        if !self.present {
            return Some(true);
        }
        let resolved = document.follow(entry).ok()?;
        let dict = resolved.as_dict()?;
        let name = |key: &[u8]| {
            let value = document.follow(dict.get(key)?).ok()?;
            value.as_name().map(<[u8]>::to_vec)
        };
        match name(b"Type")?.as_slice() {
            b"OCG" => return Some(self.state(entry)),
            b"OCMD" if dict.get(b"VE").is_none() => {}
            _ => return None,
        }
        let Some(members) = dict.get(b"OCGs") else {
            return Some(true);
        };
        let group = document.follow(members).ok()?;
        let states: Vec<bool> = if let Object::Array(items) = &*group {
            items.iter().map(|item| self.state(item)).collect()
        } else {
            group
                .as_dict()
                .map(|_| self.state(members))
                .into_iter()
                .collect()
        };
        let policy = match dict.get(b"P") {
            Some(_) => name(b"P")?,
            None => b"AnyOn".to_vec(),
        };
        Some(
            states.is_empty()
                || match policy.as_slice() {
                    b"AllOn" => states.iter().all(|on| *on),
                    b"AnyOff" => states.iter().any(|on| !*on),
                    b"AllOff" => states.iter().all(|on| !*on),
                    _ => states.iter().any(|on| *on),
                },
        )
    }

    fn state(&self, entry: &Object) -> bool {
        entry
            .as_reference()
            .is_none_or(|reference| !self.off.contains(&reference))
    }

    fn visible(&self, document: &Document<'_>, entry: &Object) -> bool {
        self.standing(document, entry).unwrap_or_else(|| {
            let resolved = document.follow(entry).ok();
            let membership = resolved.as_deref().and_then(Object::as_dict);
            if let Some(expression) = membership.and_then(|dict| dict.get(b"VE")) {
                return self.expression(document, expression, 1);
            }
            document.mark(IncompleteReason::Content);
            self.state(entry)
        })
    }
}

enum View<'object> {
    Borrowed(&'object Object),
    Shared(Rc<Object>),
}

impl Deref for View<'_> {
    type Target = Object;

    fn deref(&self) -> &Object {
        match self {
            Self::Borrowed(object) => object,
            Self::Shared(object) => object,
        }
    }
}

struct Renderer<'doc, 'data> {
    active: Vec<ObjRef>,
    box_glyph: Option<u32>,
    budget: usize,
    content: &'doc OptionalContent,
    decoded: String,
    document: &'doc Document<'data>,
    emitted: Emitted,
    emitted_stack: Vec<Emitted>,
    glyph_ids: Vec<Vec<u32>>,
    glyphs: Vec<Glyph>,
    images: HashMap<ImageKey, ImageRef>,
    limits: &'doc Limits,
    list: DisplayList,
    named_spaces: NamedSpaces,
    next_glyph: u32,
    next_local_font: u32,
    operator_limit: usize,
    operators: usize,
    outline_work: usize,
    scale: f64,
    session: &'doc mut RenderSession,
}

struct PageTarget<'run, 'data> {
    content: &'run OptionalContent,
    document: &'run Document<'data>,
    limits: &'run Limits,
    operator_limit: usize,
    page: &'run Page,
    scale: f64,
}

struct PageSelection<'pages> {
    operator_limit: usize,
    page_indexes: PageRequest<&'pages [u32]>,
    scale: f64,
}

impl GState {
    fn initial() -> Self {
        Self {
            blend: 0,
            cap: 0,
            char_space: 0.0,
            ctm: IDENTITY,
            dash: Rc::new((Vec::new(), 0.0)),
            fill: Paint::solid([0, 0, 0, 255]),
            fill_alpha: 1.0,
            fill_space: Rc::new(ColorSpace::Gray),
            font: None,
            font_size: 0.0,
            join: 0,
            leading: 0.0,
            line_width: 1.0,
            miter: 10.0,
            render_mode: 0,
            rise: 0.0,
            scale: 1.0,
            stroke: Paint::solid([0, 0, 0, 255]),
            stroke_alpha: 1.0,
            stroke_space: Rc::new(ColorSpace::Gray),
            word_space: 0.0,
        }
    }
}

impl Renderer<'_, '_> {
    fn add_image(&mut self, decoded: Decoded, interpolate: Interpolation) -> ImageRef {
        let Decoded {
            image,
            mask: mask_pixels,
            matte,
        } = decoded;
        let (jpeg, raster) = match image {
            Pixels::Jpeg(raster) => (true, raster),
            Pixels::Raster(raster) => (false, raster),
        };
        let (mask_jpeg, mask_raster) = match mask_pixels {
            Some(Pixels::Jpeg(inner)) => (true, Some(inner)),
            Some(Pixels::Raster(inner)) => (false, Some(inner)),
            None => (false, None),
        };
        let (mask, mask_width, mask_height) = mask_raster.map_or((NO_BLOB, 0, 0), |inner| {
            (self.list.blob(inner.pixels), inner.width, inner.height)
        });
        ImageRef {
            blob: self.list.blob(raster.pixels),
            height: raster.height,
            interpolate: matches!(interpolate, Interpolation::Smooth),
            jpeg,
            mask,
            mask_height,
            mask_jpeg,
            mask_width,
            matte,
            width: raster.width,
        }
    }

    fn annotations(&mut self, page: &Page, frame: &Frame) -> Outcome<()> {
        let Some(annots) = page.dict.get(b"Annots") else {
            return Ok(());
        };
        let resolved = self.document.follow(annots).ok();
        let Some(items) = resolved.as_deref().and_then(Object::as_array) else {
            self.mark(IncompleteReason::Annotation);
            return Ok(());
        };
        for item in items {
            let annotation = self.document.follow(item).ok();
            let Some(dict) = annotation.as_deref().and_then(Object::as_dict) else {
                self.mark(IncompleteReason::Annotation);
                continue;
            };
            if is_unseen(self.document, dict)
                || dict.get(b"OC").is_some_and(|marker| self.hidden(marker))
            {
                continue;
            }
            let appearance = self.appearance(dict);
            let drawing = match &appearance {
                Appearance::Drawn(found) => found.as_stream(),
                Appearance::Absent | Appearance::Broken | Appearance::Off => None,
            };
            let bbox = drawing.and_then(|stream| self.rect(stream.dict.get(b"BBox")));
            if self.document.is_marking() && !self.draws_annotation(page, dict, &appearance, bbox) {
                self.mark(IncompleteReason::Annotation);
            }
            let place = self.rect(dict.get(b"Rect"));
            let (Some(target), Some(stream), Some(source)) = (place, drawing, bbox) else {
                continue;
            };
            self.check_form(&stream.dict);
            let form_matrix = matrix_of(stream.dict.get(b"Matrix")).unwrap_or(IDENTITY);
            let Some(placement) = appearance_placement(target, source, &form_matrix) else {
                continue;
            };
            let mut state = GState::initial();
            state.ctm = placement;
            self.form(stream, None, &state, frame, 1)?;
        }
        Ok(())
    }

    fn appearance(&self, dict: &Dict) -> Appearance {
        let Some(entry) = dict.get(b"AP") else {
            return Appearance::Absent;
        };
        let follow = |holder: &Object, key: &[u8]| {
            let found = holder.as_dict()?.get(key)?;
            self.document.follow(found).ok()
        };
        let normal = self
            .document
            .follow(entry)
            .ok()
            .and_then(|appearances| follow(&appearances, b"N"));
        let Some(states) = normal else {
            return Appearance::Broken;
        };
        if states.as_stream().is_some() {
            return Appearance::Drawn(states);
        }
        let Some((all, state)) = states
            .as_dict()
            .zip(dict.get(b"AS").and_then(Object::as_name))
        else {
            return Appearance::Broken;
        };
        if all.get(state).is_none() {
            return Appearance::Off;
        }
        follow(&states, state)
            .filter(|chosen| chosen.as_stream().is_some())
            .map_or(Appearance::Broken, Appearance::Drawn)
    }

    fn apply_ext_gstate(&mut self, name: &[u8], frame: &Frame, state: &mut GState) {
        let resolved = self.resource(frame, b"ExtGState", name);
        let Some(dict) = resolved.as_deref().and_then(Object::as_dict) else {
            self.mark(IncompleteReason::Content);
            return;
        };
        for (key, raw) in &dict.entries {
            let Ok(value) = self.document.follow(raw) else {
                self.mark(IncompleteReason::Content);
                continue;
            };
            let number = value.as_number();
            match key.as_slice() {
                b"LW" => state.line_width = number.unwrap_or(state.line_width),
                b"LC" => {
                    state.cap = number.map_or(state.cap, |cap| {
                        u8::try_from(f64_to_i64(cap).clamp(0, 2)).unwrap_or(0)
                    });
                }
                b"LJ" => {
                    state.join = number.map_or(state.join, |join| {
                        u8::try_from(f64_to_i64(join).clamp(0, 2)).unwrap_or(0)
                    });
                }
                b"ML" => state.miter = number.unwrap_or(state.miter),
                b"CA" => state.stroke_alpha = bounded(number.unwrap_or(1.0_f64), 0.0, 1.0),
                b"ca" => state.fill_alpha = bounded(number.unwrap_or(1.0_f64), 0.0, 1.0),
                b"BM" => {
                    let mode = value
                        .as_name()
                        .or_else(|| value.as_array()?.first()?.as_name());
                    state.blend = mode.map_or(0, blend_mode);
                    if !mode.is_some_and(|found| lists(b"Compatible Normal", found)) {
                        self.mark(IncompleteReason::Transparency);
                    }
                }
                b"SMask" => {
                    if value.as_name() != Some(b"None") {
                        self.mark(IncompleteReason::Transparency);
                    }
                }
                b"D" => {
                    if let Some(items) = value.as_array() {
                        let lengths = object_numbers(items.first());
                        let phase = items.get(1).and_then(Object::as_number).unwrap_or(0.0_f64);
                        state.dash = Rc::new((lengths, phase));
                    }
                }
                b"Font" => {
                    if let Some(items) = value.as_array()
                        && let Some(reference) = items.first()
                        && let Ok(font_object) = self.document.follow(reference)
                    {
                        let origin = if let Object::Ref(inner) = reference {
                            Some(*inner)
                        } else {
                            None
                        };
                        state.font = self.load_font(origin, &font_object);
                        state.font_size = items
                            .get(1)
                            .and_then(Object::as_number)
                            .unwrap_or(state.font_size);
                    }
                }
                _ => {
                    let setting = value.as_name();
                    let neutral = lists(b"FL Name OPM RI SA SM TK Type", key)
                        || matches!(*value, Object::Bool(false))
                        || setting.is_some_and(|found| lists(b"Default Identity", found));
                    if !neutral {
                        self.mark(IncompleteReason::Content);
                    }
                }
            }
        }
    }

    #[inline(never)]
    fn border_width(&self, entry: Option<&Object>) -> Option<f64> {
        let border = self.document.follow(entry?).ok()?;
        let solid = border.as_dict().and_then(|style| style.get(b"W"));
        solid
            .or_else(|| border.as_array()?.get(2))
            .and_then(Object::as_number)
    }

    fn box_glyph(&mut self) -> u32 {
        if let Some(id) = self.box_glyph {
            return id;
        }
        let id = self.next_glyph;
        self.next_glyph = self.next_glyph.saturating_add(1);
        let mut path = PathData::default();
        path.rect(0.0, BOX_DESCENT, 1.0, BOX_ASCENT - BOX_DESCENT);
        self.list.glyph_define(id, &path);
        self.box_glyph = Some(id);
        id
    }

    fn check_form(&self, dict: &Dict) {
        if !self.document.is_marking() {
            return;
        }
        if has_other(dict, DRAWN_FORM_KEYS)
            || has_bad_matrix(dict)
            || self.rect(dict.get(b"BBox")).is_none()
        {
            self.mark(IncompleteReason::Content);
        }
        if self.knocks_out(dict.get(b"Group")) {
            self.mark(IncompleteReason::Transparency);
        }
    }

    fn color_operator(
        &mut self,
        code: &[u8],
        operands: &[Operand<'_>],
        frame: &Frame,
        state: &mut GState,
    ) {
        let stroke = code.first().is_some_and(u8::is_ascii_uppercase);
        let lower: &[u8] = &code.to_ascii_lowercase();
        let mut scratch = Vec::new();
        let values: Vec<f64> = operands.iter().filter_map(Operand::as_number).collect();
        let (space, paint) = match lower {
            b"g" => (Rc::new(ColorSpace::Gray), None),
            b"rg" => (Rc::new(ColorSpace::Rgb), None),
            b"k" => {
                self.mark(IncompleteReason::Color);
                (Rc::new(ColorSpace::Cmyk), None)
            }
            b"cs" => {
                let space = operands
                    .last()
                    .and_then(Operand::as_name)
                    .and_then(|name| self.named_space(name, frame))
                    .unwrap_or_else(|| {
                        self.mark(IncompleteReason::Color);
                        Rc::new(ColorSpace::Gray)
                    });
                let initial = space.initial();
                let rgb = space.rgb(&initial, &mut scratch).map(unit_to_u8);
                if stroke {
                    state.stroke_space = space;
                    state.stroke = Paint::solid(opaque(rgb));
                } else {
                    state.fill_space = space;
                    state.fill = Paint::solid(opaque(rgb));
                }
                return;
            }
            _ => {
                let space = if stroke {
                    Rc::clone(&state.stroke_space)
                } else {
                    Rc::clone(&state.fill_space)
                };
                let pattern = if let ColorSpace::Pattern(_) = &*space {
                    let found = operands
                        .last()
                        .and_then(Operand::as_name)
                        .and_then(|name| self.pattern_paint(name, &values, &space, frame));
                    if found.is_none() {
                        self.mark(IncompleteReason::Pattern);
                    }
                    found
                } else {
                    if values.len() != space.components() {
                        self.mark(IncompleteReason::Color);
                    }
                    None
                };
                (space, pattern)
            }
        };
        let paint_next = paint.unwrap_or_else(|| {
            Paint::solid(opaque(space.rgb(&values, &mut scratch).map(unit_to_u8)))
        });
        if stroke {
            if matches!(lower, b"g" | b"rg" | b"k") {
                state.stroke_space = space;
            }
            state.stroke = paint_next;
        } else {
            if matches!(lower, b"g" | b"rg" | b"k") {
                state.fill_space = space;
            }
            state.fill = paint_next;
        }
    }

    const fn count_operator(&mut self) -> bool {
        self.operators = self.operators.saturating_add(1);
        if self.operators > self.operator_limit || self.list.ops.len() > MAX_OPS_BYTES {
            self.list.truncated = true;
        }
        !self.list.truncated
    }

    fn define_glyph(&mut self, font: &RenderFont, gid: u16) -> Option<u32> {
        let key = (font.id, gid);
        let font_slot = usize::try_from(font.id).unwrap_or(0);
        let gid_slot = usize::from(gid);
        if let Some(known) = self
            .glyph_ids
            .get(font_slot)
            .and_then(|row| row.get(gid_slot))
            .copied()
            .filter(|code| *code != 0)
        {
            return known.checked_sub(2);
        }
        let cacheable = font_slot < MAX_CACHED_FONTS;
        let outline = if cacheable && let Some(cached) = self.session.outlines.get(&key) {
            Rc::clone(cached)
        } else {
            let mut path = PathData::default();
            let built = font
                .font
                .program()
                .and_then(|program| program.outline(gid, &mut path, &mut self.outline_work));
            let exhausted = built.is_none() && self.outline_work == 0;
            if built.is_none() {
                path.clear();
            }
            self.list.truncated |= exhausted;
            let shared = Rc::new(path);
            if built.is_none() {
                self.mark(IncompleteReason::Font);
            }
            if cacheable && !exhausted && self.session.outlines.len() < MAX_CACHED_OUTLINES {
                drop(self.session.outlines.insert(key, Rc::clone(&shared)));
            }
            shared
        };
        let id = if outline.is_empty() {
            None
        } else {
            let id = self.next_glyph;
            self.next_glyph = self.next_glyph.saturating_add(1);
            self.list.glyph_define(id, &outline);
            Some(id)
        };
        if self.glyph_ids.len() <= font_slot {
            self.glyph_ids
                .resize_with(font_slot.saturating_add(1), Vec::new);
        }
        if let Some(row) = self.glyph_ids.get_mut(font_slot) {
            if row.len() <= gid_slot {
                row.resize(gid_slot.saturating_add(1), 0);
            }
            if let Some(slot) = row.get_mut(gid_slot) {
                *slot = id.map_or(1, |defined| defined.saturating_add(2));
            }
        }
        id
    }

    fn draw_image(
        &mut self,
        reference: Option<ObjRef>,
        dict: &Dict,
        source: &ImageData<'_>,
        frame: &Frame,
        state: &GState,
    ) {
        let fill = opaque(rgb_of(state.fill.color));
        let interpolate = if dict_flag(self.document, dict, b"Interpolate") {
            Interpolation::Smooth
        } else {
            Interpolation::Nearest
        };
        let [a, b, c, d, _, _] = state.ctm;
        let device = (
            (a * a + b * b).sqrt() * self.scale,
            (c * c + d * d).sqrt() * self.scale,
        );
        let bucket = |extent: f64| {
            f64_to_usize(extent.max(1.0))
                .next_power_of_two()
                .trailing_zeros()
        };
        let key = reference.map(|inner| {
            (
                inner,
                if dict_flag(self.document, dict, b"ImageMask") {
                    fill
                } else {
                    [0; 4]
                },
                (bucket(device.0) << 8_u32) | bucket(device.1),
            )
        });
        self.sync_transform(&state.ctm);
        let alpha = unit_to_u8(state.fill_alpha);
        if let Some(found) = key.and_then(|inner| self.images.get(&inner).copied()) {
            self.list.image(&found, alpha);
            return;
        }
        if let Some(inner) = key
            && let Some(cached) = self.session.images.get(&inner).map(Rc::clone)
        {
            let image = self.add_image(Decoded::clone(&cached), interpolate);
            let _: Option<ImageRef> = self.images.insert(inner, image);
            self.list.image(&image, alpha);
            return;
        }
        let owned;
        let data = match source {
            ImageData::Inline(bytes) => *bytes,
            ImageData::Stream(stream) => {
                owned = self.document.stream_data(stream).unwrap_or_default();
                owned.as_slice()
            }
        };
        let space = self.image_space(dict, frame);
        let (filter, parms) = image_filter(self.document, dict);
        let context = ImageContext {
            device,
            fill,
            max_bytes: self.limits.max_decoded_stream_bytes,
            resolver: self.document,
            space: space.as_deref(),
        };
        let input = ImageInput {
            data,
            dict,
            filter: filter.as_deref(),
            parms: parms.as_ref(),
        };
        if self.document.is_marking() && !self.draws_image(&context, &input, state) {
            self.mark(IncompleteReason::Image);
        }
        let decoded = if self.list.blob_bytes > MAX_BLOB_BYTES {
            self.list.truncated = true;
            None
        } else {
            decode_image(&context, &input)
        };
        let Some(found) = decoded else {
            self.mark(IncompleteReason::Image);
            self.list.substituted_images = self.list.substituted_images.saturating_add(1);
            let mut path = PathData::default();
            path.rect(0.0, 0.0, 1.0, 1.0);
            self.list.path(&path);
            self.list.color(PaintOp::Fill, PLACEHOLDER);
            self.emitted.fill = Some(PLACEHOLDER);
            self.emitted.fill_gradient = None;
            self.list.op_u8(OP_FILL, RULE_NONZERO);
            return;
        };
        let repeated = key.is_some_and(|inner| {
            if self.session.seen.contains(&inner) {
                true
            } else {
                if self.session.seen.len() < MAX_SEEN_IMAGES {
                    let _: bool = self.session.seen.insert(inner);
                }
                false
            }
        });
        let size = decoded_bytes(&found);
        if let Some(inner) = key
            && repeated
            && self.session.image_bytes.saturating_add(size) <= MAX_CACHED_IMAGE_BYTES
        {
            self.session.image_bytes = self.session.image_bytes.saturating_add(size);
            drop(self.session.images.insert(inner, Rc::new(found.clone())));
        }
        let image = self.add_image(found, interpolate);
        if let Some(inner) = key {
            let _: Option<ImageRef> = self.images.insert(inner, image);
        }
        self.list.image(&image, alpha);
    }

    fn draws_annotation(
        &self,
        page: &Page,
        dict: &Dict,
        appearance: &Appearance,
        placed: Option<[f64; 4]>,
    ) -> bool {
        const NO_ROTATE: i64 = 16;
        let subtype = dict.get(b"Subtype").and_then(Object::as_name);
        let flags = dict.get(b"F").and_then(Object::as_integer).unwrap_or(0);
        let misplaced = self.rect(dict.get(b"Rect")).is_none();
        if misplaced
            || dict.get(b"BM").is_some()
            || (flags & NO_ROTATE != 0 && page.info.rotate != 0_i32)
        {
            return false;
        }
        match appearance {
            Appearance::Absent => {}
            Appearance::Broken => return false,
            Appearance::Drawn(_) => {
                return placed.is_some() && (subtype != Some(b"Widget") || !self.rebuilds_fields());
            }
            Appearance::Off => return true,
        }
        subtype == Some(b"Link")
            && self
                .border_width(dict.get(b"BS"))
                .or_else(|| self.border_width(dict.get(b"Border")))
                .is_some_and(|found| found <= 0.0_f64)
    }

    fn draws_image(
        &self,
        context: &ImageContext<'_>,
        input: &ImageInput<'_>,
        state: &GState,
    ) -> bool {
        let dict = input.dict;
        let jpeg = input.filter == Some(b"DCTDecode");
        let stencil = dict_flag(self.document, dict, b"ImageMask");
        let known_space = match context.space {
            None => stencil,
            Some(ColorSpace::Cmyk | ColorSpace::Gray | ColorSpace::Rgb) => true,
            Some(_) => !jpeg,
        };
        let patterned = stencil && state.fill.gradient.is_some();
        let unmasked = jpeg && dict.get(b"Mask").is_some();
        known_space
            && !(patterned || unmasked || has_other(dict, DRAWN_IMAGE_KEYS))
            && self.draws_samples(context, input)
            && self.draws_mask(context, dict.get(b"Mask"))
            && self.draws_mask(context, dict.get(b"SMask"))
    }

    #[inline(never)]
    fn draws_mask(&self, context: &ImageContext<'_>, entry: Option<&Object>) -> bool {
        let resolved = entry.and_then(|found| self.document.follow(found).ok());
        let Some(mask) = resolved.as_deref().and_then(Object::as_stream) else {
            return true;
        };
        let (filter, parms) = image_filter(self.document, &mask.dict);
        let gray = mask.dict.get(b"ColorSpace").is_none_or(|space| {
            let found = self.document.follow(space);
            found.is_ok_and(|name| name.as_name() == Some(b"DeviceGray"))
        });
        let data = if filter.as_deref() == Some(b"DCTDecode") {
            self.document.stream_data(mask).unwrap_or_default()
        } else {
            Vec::new()
        };
        let samples = ImageInput {
            data: &data,
            dict: &mask.dict,
            filter: filter.as_deref(),
            parms: parms.as_ref(),
        };
        let plane = ImageContext {
            space: Some(&ColorSpace::Gray),
            ..*context
        };
        gray && !has_other(&mask.dict, DRAWN_IMAGE_KEYS) && self.draws_samples(&plane, &samples)
    }

    fn draws_samples(&self, context: &ImageContext<'_>, input: &ImageInput<'_>) -> bool {
        let dict = input.dict;
        let Some((width, height)) = dimensions(self.document, dict) else {
            return false;
        };
        let enlarged =
            usize_to_f64(width) < context.device.0 || usize_to_f64(height) < context.device.1;
        if dict_flag(self.document, dict, b"Interpolate") && enlarged {
            return false;
        }
        if input.filter != Some(b"DCTDecode") {
            return true;
        }
        let decode = numbers(self.document, dict, b"Decode");
        let space = context.space.unwrap_or(&ColorSpace::Gray);
        input.parms.is_none()
            && decode.chunks(2).all(|pair| pair == [0.0_f64, 1.0_f64])
            && Decoder::photo(input.data).is_some_and(|decoder| {
                [decoder.frame.width, decoder.frame.height] == [width, height]
                    && decoder.frame.planes().count() == space.components()
            })
    }

    fn form(
        &mut self,
        stream: &Stream,
        reference: Option<ObjRef>,
        state: &GState,
        frame: &Frame,
        depth: usize,
    ) -> Outcome<()> {
        self.list.truncated |= depth >= MAX_FORM_DEPTH;
        if !self.count_operator() {
            return Ok(());
        }
        if let Some(inner) = reference {
            if self.active.contains(&inner) {
                self.list.unsupported_features |= XOBJECT;
                return Ok(());
            }
            self.active.push(inner);
        }
        if stream.dict.get(b"Group").is_some() && (state.fill_alpha < 1.0_f64 || state.blend != 0) {
            self.mark(IncompleteReason::Transparency);
        }
        let data = self.stream_bytes(stream, reference);
        let matrix = matrix_of(stream.dict.get(b"Matrix")).unwrap_or(IDENTITY);
        let mut inner_state = state.clone();
        inner_state.ctm = multiply(&matrix, &state.ctm);
        self.save();
        if let Some(bbox) = self.rect(stream.dict.get(b"BBox")) {
            self.sync_transform(&inner_state.ctm);
            let mut path = PathData::default();
            path.rect(bbox[0], bbox[1], bbox[2] - bbox[0], bbox[3] - bbox[1]);
            self.list.path(&path);
            self.list.op_u8(OP_CLIP, RULE_NONZERO);
        }
        let resources = stream
            .dict
            .get(b"Resources")
            .and_then(|value| self.document.follow(value).ok())
            .filter(|value| value.as_dict().is_some())
            .unwrap_or_else(|| Rc::clone(&frame.resources));
        let inner_frame = Frame {
            base: inner_state.ctm,
            resources,
        };
        let outcome = self.run(
            &data,
            &inner_frame,
            &mut inner_state,
            depth.saturating_add(1),
        );
        self.restore();
        if reference.is_some() {
            let _: Option<ObjRef> = self.active.pop();
        }
        outcome
    }

    const fn glyph_modes(state: &GState) -> u8 {
        match state.render_mode {
            0 => GLYPH_FILL,
            1 => GLYPH_STROKE,
            2 => GLYPH_FILL | GLYPH_STROKE,
            4 => GLYPH_FILL | GLYPH_CLIP,
            5 => GLYPH_STROKE | GLYPH_CLIP,
            6 => GLYPH_FILL | GLYPH_STROKE | GLYPH_CLIP,
            7 => GLYPH_CLIP,
            _ => 0,
        }
    }

    fn hidden(&self, entry: &Object) -> bool {
        if self.content.partial {
            self.mark(IncompleteReason::Content);
        }
        !self.content.visible(self.document, entry)
    }

    fn image_space(&mut self, dict: &Dict, frame: &Frame) -> Option<Rc<ColorSpace>> {
        let entry = dict.get(b"ColorSpace")?;
        if let Object::Name(name) = entry {
            return self.named_space(name, frame);
        }
        if let Object::Ref(reference) = entry
            && let Some(found) = self.session.spaces.get(reference)
        {
            return Some(Rc::clone(found));
        }
        let named = self.named_color_spaces(frame);
        let named_dict = named.as_deref().and_then(Object::as_dict);
        if let Object::Ref(reference) = entry {
            return self.ref_space(*reference, named_dict);
        }
        ColorSpace::parse(self.document, entry, named_dict).map(Rc::new)
    }

    fn inline_image(&mut self, dict: &Dict, data: &[u8], frame: &Frame, state: &GState) {
        let normalized = expand_inline(dict);
        let decoded;
        let bytes = if normalized.get(b"Filter").is_none() {
            data
        } else {
            let mut filters_only = normalized.clone();
            let (filter, _) = image_filter(self.document, &normalized);
            if filter.is_some()
                && let Some(Object::Array(items)) = normalized.get(b"Filter")
            {
                let trimmed: Vec<Object> = items
                    .get(..items.len().saturating_sub(1))
                    .unwrap_or_default()
                    .to_vec();
                filters_only.insert(b"Filter", Object::Array(trimmed));
            } else if filter.is_some() {
                filters_only.insert(b"Filter", Object::Null);
            }
            let needs_decode = match filters_only.get(b"Filter") {
                Some(Object::Array(items)) => !items.is_empty(),
                Some(Object::Null) | None => false,
                Some(_) => true,
            };
            if needs_decode {
                let damaged = Cell::new(false);
                decoded = filters::decode_checked(
                    &filters_only,
                    data,
                    self.limits.max_decoded_stream_bytes,
                    None,
                    Some(&damaged),
                )
                .ok()
                .unwrap_or_default();
                if damaged.get() {
                    self.mark(IncompleteReason::Image);
                }
                decoded.as_slice()
            } else {
                data
            }
        };
        self.draw_image(None, &normalized, &ImageData::Inline(bytes), frame, state);
    }

    fn knocks_out(&self, group: Option<&Object>) -> bool {
        self.document.is_marking() && self.raises(group, b"K")
    }

    fn load_font(&mut self, origin: Option<ObjRef>, object: &Object) -> Option<Rc<RenderFont>> {
        if let Some(reference) = origin
            && let Some(found) = self.session.fonts.get(&reference)
        {
            return Some(Rc::clone(found));
        }
        let dict = object.as_dict()?;
        let font = Font::load_for_render(self.document, dict, self.limits).ok()?;
        let subtype = dict.get(b"Subtype").and_then(Object::as_name);
        let mut substitute = IncompleteReason::SubstitutedFont;
        let face = if subtype == Some(b"Type3") {
            if matrix_of(dict.get(b"FontMatrix")).is_none() {
                self.mark(IncompleteReason::Font);
            }
            Face::Type3(Box::new(Type3 {
                matrix: matrix_of(dict.get(b"FontMatrix"))
                    .unwrap_or([0.001_f64, 0.0_f64, 0.0_f64, 0.001_f64, 0.0_f64, 0.0_f64]),
                procs: dict
                    .get(b"CharProcs")
                    .and_then(|value| self.document.follow(value).ok()),
                resources: dict
                    .get(b"Resources")
                    .and_then(|value| self.document.follow(value).ok()),
            }))
        } else if font.program().is_some() {
            Face::Outline
        } else {
            let descendant = dict
                .get(b"DescendantFonts")
                .and_then(|value| self.document.follow(value).ok())
                .and_then(|value| {
                    let items = value.as_array()?;
                    items.first().cloned()
                })
                .and_then(|first| self.document.follow(&first).ok());
            let source = descendant
                .as_deref()
                .and_then(Object::as_dict)
                .unwrap_or(dict);
            let mut flags = fallback_flags(source) | fallback_flags(dict);
            let descriptor = source
                .get(b"FontDescriptor")
                .and_then(|value| self.document.follow(value).ok());
            if let Some(descriptor_dict) = descriptor.as_deref().and_then(Object::as_dict) {
                if [b"FontFile".as_slice(), b"FontFile2", b"FontFile3"]
                    .iter()
                    .any(|key| descriptor_dict.get(key).is_some())
                {
                    substitute = IncompleteReason::Font;
                }
                let bits = descriptor_dict
                    .get(b"Flags")
                    .and_then(Object::as_integer)
                    .unwrap_or(0);
                if bits & 2 != 0 && flags & FALLBACK_MONO == 0 {
                    flags |= FALLBACK_SERIF;
                }
                if bits & 1 != 0 {
                    flags = (flags & !FALLBACK_SERIF) | FALLBACK_MONO;
                }
                if bits & (1 << 18_i32) != 0 {
                    flags |= FALLBACK_BOLD;
                }
                if bits & (1 << 6_i32) != 0 {
                    flags |= FALLBACK_ITALIC;
                }
            }
            Face::Fallback(u32::from(flags))
        };
        let cacheable = origin.is_some() && self.session.fonts.len() < MAX_CACHED_FONTS;
        let id = if cacheable {
            let assigned = self.session.next_font;
            self.session.next_font = self.session.next_font.saturating_add(1);
            assigned
        } else {
            let assigned = self.next_local_font;
            self.next_local_font = self.next_local_font.saturating_add(1);
            assigned
        };
        let program_bytes = font.program().map_or(0, FontProgram::data_len);
        let render_font = Rc::new(RenderFont {
            face,
            font,
            gids: RefCell::default(),
            id,
            substitute,
        });
        if cacheable && let Some(reference) = origin {
            self.session.font_bytes = self.session.font_bytes.saturating_add(program_bytes);
            drop(
                self.session
                    .fonts
                    .insert(reference, Rc::clone(&render_font)),
            );
        }
        Some(render_font)
    }

    fn mark(&self, reason: IncompleteReason) {
        self.document.mark(reason);
    }

    fn mark_text(&self, font: &RenderFont, state: &GState, modes: u8) {
        if matches!(font.face, Face::Fallback(_)) {
            self.mark(font.substitute);
        }
        if modes & GLYPH_STROKE != 0 && !state.dash.0.is_empty() {
            self.mark(IncompleteReason::Stroke);
        }
        let both = GLYPH_FILL | GLYPH_STROKE;
        if modes & both == both && state.stroke_alpha < 1.0_f64 {
            self.mark(IncompleteReason::Transparency);
        }
    }

    fn marked_hidden(&self, operands: &[Operand<'_>], frame: &Frame) -> bool {
        let start = operands.len().saturating_sub(2);
        let (Some(tag), Some(properties)) =
            (operands.get(start), operands.get(start.saturating_add(1)))
        else {
            return false;
        };
        if tag.as_name() != Some(b"OC") {
            return false;
        }
        match properties {
            Operand::Name(name) => self
                .resource_entry(frame, b"Properties", name)
                .is_some_and(|entry| self.hidden(&entry)),
            Operand::Object(object) => self.hidden(object),
            Operand::Array(_)
            | Operand::Bool(_)
            | Operand::Hex(_)
            | Operand::Integer(_)
            | Operand::Literal(_)
            | Operand::Null
            | Operand::Real(_) => false,
        }
    }

    fn named_color_spaces(&self, frame: &Frame) -> Option<Rc<Object>> {
        let entry = frame.resources.as_dict()?.get(b"ColorSpace")?;
        self.document.follow(entry).ok()
    }

    fn named_space(&mut self, name: &[u8], frame: &Frame) -> Option<Rc<ColorSpace>> {
        if let Some(device) = ColorSpace::parse(self.document, &Object::Name(name.to_vec()), None) {
            return Some(Rc::new(device));
        }
        let key = Rc::as_ptr(&frame.resources).addr();
        if let Some((_, spaces)) = self.named_spaces.get(&key)
            && let Some(found) = spaces.get(name)
        {
            return Some(Rc::clone(found));
        }
        let named = self.named_color_spaces(frame)?;
        let dict = named.as_dict()?;
        let entry = dict.get(name)?;
        let space = if let Object::Ref(reference) = entry {
            self.ref_space(*reference, Some(dict))?
        } else {
            Rc::new(ColorSpace::parse(self.document, entry, Some(dict))?)
        };
        drop(
            self.named_spaces
                .entry(key)
                .or_insert_with(|| (Rc::clone(&frame.resources), HashMap::new()))
                .1
                .insert(name.to_vec(), Rc::clone(&space)),
        );
        Some(space)
    }

    fn paint_path(
        &mut self,
        path: &mut PathData,
        state: &GState,
        fill: Option<u8>,
        stroke: Stroking,
        clip: Option<u8>,
        visibility: Visibility,
    ) {
        if path.is_empty() {
            return;
        }
        let visible = matches!(visibility, Visibility::Visible);
        let fill_visible = visible && fill.is_some() && !state.fill_space.is_invisible();
        let stroke_visible =
            visible && matches!(stroke, Stroking::Stroked) && !state.stroke_space.is_invisible();
        if fill_visible || stroke_visible || clip.is_some() {
            self.sync_transform(&state.ctm);
            self.list.path(path);
            if let Some(rule) = fill
                && fill_visible
            {
                self.sync_paint(state, PaintOp::Fill);
                self.list.op_u8(OP_FILL, rule);
            }
            if stroke_visible {
                self.sync_paint(state, PaintOp::Stroke);
                self.sync_line(state);
                self.list.op(OP_STROKE);
                if !state.dash.0.is_empty() {
                    self.mark(IncompleteReason::Stroke);
                }
                if fill_visible && state.stroke_alpha < 1.0_f64 {
                    self.mark(IncompleteReason::Transparency);
                }
            }
            if let Some(rule) = clip {
                self.list.op_u8(OP_CLIP, rule);
            }
        }
        path.clear();
    }

    fn path_operator(
        code: &[u8],
        operands: &[Operand<'_>],
        path: &mut PathData,
        pen: &mut PathPen,
    ) -> bool {
        match code {
            b"m" => {
                if let Some([x, y]) = tail_numbers::<2, _>(operands) {
                    path.move_to(x, y);
                    pen.start = (x, y);
                    pen.at = pen.start;
                }
            }
            b"l" => {
                if let Some([x, y]) = tail_numbers::<2, _>(operands) {
                    path.resume(pen.at);
                    path.line(x, y);
                    pen.at = (x, y);
                }
            }
            b"c" => {
                if let Some(points) = tail_numbers::<6, _>(operands) {
                    path.resume(pen.at);
                    path.cubic(points);
                    pen.at = (points[4], points[5]);
                }
            }
            b"v" => {
                if let Some([x2, y2, x3, y3]) = tail_numbers::<4, _>(operands) {
                    path.resume(pen.at);
                    path.cubic([pen.at.0, pen.at.1, x2, y2, x3, y3]);
                    pen.at = (x3, y3);
                }
            }
            b"y" => {
                if let Some([x1, y1, x3, y3]) = tail_numbers::<4, _>(operands) {
                    path.resume(pen.at);
                    path.cubic([x1, y1, x3, y3, x3, y3]);
                    pen.at = (x3, y3);
                }
            }
            b"h" => {
                path.close();
                pen.at = pen.start;
            }
            b"re" => {
                if let Some([x, y, width, height]) = tail_numbers::<4, _>(operands) {
                    path.rect(x, y, width, height);
                    pen.start = (x, y);
                    pen.at = pen.start;
                }
            }
            _ => return false,
        }
        true
    }

    fn pattern_paint(
        &self,
        name: &[u8],
        values: &[f64],
        space: &ColorSpace,
        frame: &Frame,
    ) -> Option<Paint> {
        let pattern = self.resource(frame, b"Pattern", name)?;
        let dict = pattern.as_dict()?;
        let kind = dict.get(b"PatternType").and_then(Object::as_integer)?;
        let named = self.named_color_spaces(frame);
        let named_dict = named.as_deref().and_then(Object::as_dict);
        let matrix = multiply(
            &matrix_of(dict.get(b"Matrix")).unwrap_or(IDENTITY),
            &frame.base,
        );
        if kind == 2 {
            if has_other(dict, DRAWN_PATTERN_KEYS) || has_bad_matrix(dict) {
                self.mark(IncompleteReason::Pattern);
            }
            return match parse_shading(self.document, dict.get(b"Shading")?, named_dict, 1.0)? {
                Shading::Flat(color) => Some(Paint::solid(color)),
                Shading::Gradient(mut gradient) => {
                    gradient.matrix = matrix;
                    Some(Paint {
                        color: gradient.middle_color(),
                        gradient: Some(Rc::new(gradient)),
                    })
                }
            };
        }
        self.mark(IncompleteReason::Pattern);
        let paint_type = dict
            .get(b"PaintType")
            .and_then(Object::as_integer)
            .unwrap_or(1);
        let mut scratch = Vec::new();
        if paint_type == 2
            && let ColorSpace::Pattern(Some(base)) = space
        {
            return Some(Paint::solid(opaque(
                base.rgb(values, &mut scratch).map(unit_to_u8),
            )));
        }
        let stream = pattern.as_stream()?;
        let data = self.document.stream_data(stream).ok()?;
        Some(Paint::solid(opaque(tile_color(&data))))
    }

    fn raises(&self, holder: Option<&Object>, key: &[u8]) -> bool {
        holder
            .and_then(|entry| self.document.follow(entry).ok())
            .is_some_and(|found| {
                found
                    .as_dict()
                    .is_some_and(|dict| dict_flag(self.document, dict, key))
            })
    }

    fn rebuilds_fields(&self) -> bool {
        let catalog = self.document.catalog().ok().flatten();
        let root = catalog.as_deref().and_then(Object::as_dict);
        self.raises(
            root.and_then(|dict| dict.get(b"AcroForm")),
            b"NeedAppearances",
        )
    }

    fn rect(&self, object: Option<&Object>) -> Option<[f64; 4]> {
        let resolved = self.document.follow(object?).ok()?;
        let values = object_numbers(Some(&resolved));
        let [x0, y0, x1, y1]: [f64; 4] = values.get(..4)?.try_into().ok()?;
        Some([x0.min(x1), y0.min(y1), x0.max(x1), y0.max(y1)])
    }

    fn ref_space(&mut self, reference: ObjRef, named: Option<&Dict>) -> Option<Rc<ColorSpace>> {
        if let Some(found) = self.session.spaces.get(&reference) {
            return Some(Rc::clone(found));
        }
        let space = Rc::new(ColorSpace::parse(
            self.document,
            &Object::Ref(reference),
            named,
        )?);
        if self.session.spaces.len() < MAX_CACHED_SPACES {
            drop(self.session.spaces.insert(reference, Rc::clone(&space)));
        }
        Some(space)
    }

    fn replaces_device_spaces(&self, frame: &Frame) -> bool {
        self.named_color_spaces(frame).is_some_and(|spaces| {
            spaces.as_dict().is_some_and(|dict| {
                dict.entries
                    .iter()
                    .any(|(key, _)| key.starts_with(b"Default"))
            })
        })
    }

    fn resource(&self, frame: &Frame, category: &[u8], name: &[u8]) -> Option<Rc<Object>> {
        self.document
            .follow(&self.resource_entry(frame, category, name)?)
            .ok()
    }

    fn resource_entry(&self, frame: &Frame, category: &[u8], name: &[u8]) -> Option<Object> {
        let entries = self.view(frame.resources.as_dict()?.get(category)?)?;
        entries.as_dict()?.get(name).cloned()
    }

    fn restore(&mut self) {
        self.list.op(OP_RESTORE);
        self.emitted = self.emitted_stack.pop().unwrap_or_default();
    }

    #[expect(
        clippy::too_many_lines,
        clippy::cognitive_complexity,
        reason = "the content-stream operator dispatch is one flat match over the PDF operator set"
    )]
    fn run(&mut self, data: &[u8], frame: &Frame, state: &mut GState, depth: usize) -> Outcome<()> {
        let Some(remaining) = self.budget.checked_sub(data.len()) else {
            self.list.truncated = true;
            return Ok(());
        };
        self.budget = remaining;
        let mut stack: Vec<GState> = Vec::new();
        let mut overflow = 0_usize;
        let mut operands: Vec<Operand<'_>> = Vec::new();
        let mut path = PathData::default();
        let mut pen = PathPen::default();
        let mut clip: Option<u8> = None;
        let mut marked = Marked::default();
        let mut text = TextState {
            clip: false,
            line: IDENTITY,
            matrix: IDENTITY,
        };
        let mut scratch: Vec<u8> = Vec::new();
        let mut lexer = ContentLexer::new(data);
        let marking = self.document.is_marking();
        let mut uncolored = false;
        if marking && self.replaces_device_spaces(frame) {
            self.mark(IncompleteReason::Color);
        }
        while let Some(token) = lexer.operator(&mut operands, MAX_OPERANDS) {
            let Ok(code) = token else {
                self.list.truncated = true;
                self.list.unsupported_features |= CONTENT_STREAM;
                break;
            };
            if !self.count_operator() {
                break;
            }
            let visible = if marked.hidden == 0 {
                Visibility::Visible
            } else {
                Visibility::Hidden
            };
            self.list.truncated |= marked.overflow > 0;
            if marking {
                uncolored |= code == b"d1";
                if !is_drawn(code, &operands) || (uncolored && sets_color(code)) {
                    self.mark(IncompleteReason::Content);
                }
            }
            match code {
                b"q" => {
                    if stack.len() >= MAX_STATE_STACK {
                        self.list.truncated = true;
                        overflow = overflow.saturating_add(1);
                    } else {
                        stack.push(state.clone());
                        self.save();
                    }
                }
                b"Q" => {
                    if overflow > 0 {
                        overflow = overflow.saturating_sub(1);
                    } else if let Some(previous) = stack.pop() {
                        *state = previous;
                        self.restore();
                    }
                }
                b"cm" => {
                    if let Some(matrix) = tail_numbers::<6, _>(&operands) {
                        state.ctm = multiply(&matrix, &state.ctm);
                    }
                }
                b"w" => {
                    if let Some([width]) = tail_numbers::<1, _>(&operands) {
                        state.line_width = width;
                    }
                }
                b"J" => {
                    if let Some([cap]) = tail_numbers::<1, _>(&operands) {
                        state.cap = u8::try_from(f64_to_i64(cap).clamp(0, 2)).unwrap_or(0);
                    }
                }
                b"j" => {
                    if let Some([join]) = tail_numbers::<1, _>(&operands) {
                        state.join = u8::try_from(f64_to_i64(join).clamp(0, 2)).unwrap_or(0);
                    }
                }
                b"M" => {
                    if let Some([miter]) = tail_numbers::<1, _>(&operands) {
                        state.miter = miter;
                    }
                }
                b"d" => {
                    let phase = operands
                        .last()
                        .and_then(Operand::as_number)
                        .unwrap_or(0.0_f64);
                    let lengths = operands
                        .iter()
                        .find_map(|operand| {
                            if let Operand::Array(items) = operand {
                                Some(
                                    items
                                        .iter()
                                        .filter_map(Operand::as_number)
                                        .collect::<Vec<f64>>(),
                                )
                            } else {
                                None
                            }
                        })
                        .unwrap_or_default();
                    state.dash = Rc::new((lengths, phase));
                }
                b"gs" => {
                    if let Some(name) = operands.last().and_then(Operand::as_name) {
                        self.apply_ext_gstate(name, frame, state);
                    }
                }
                b"g" | b"G" | b"rg" | b"RG" | b"k" | b"K" | b"cs" | b"CS" | b"sc" | b"SC"
                | b"scn" | b"SCN" => {
                    self.color_operator(code, &operands, frame, state);
                }
                b"S" | b"s" | b"f" | b"F" | b"f*" | b"B" | b"B*" | b"b" | b"b*" | b"n" => {
                    if matches!(code, b"s" | b"b" | b"b*") {
                        path.close();
                    }
                    let fill = match code {
                        b"f" | b"F" | b"B" | b"b" => Some(RULE_NONZERO),
                        b"f*" | b"B*" | b"b*" => Some(RULE_EVENODD),
                        _ => None,
                    };
                    let stroke = if matches!(code, b"S" | b"s" | b"B" | b"B*" | b"b" | b"b*") {
                        Stroking::Stroked
                    } else {
                        Stroking::Unstroked
                    };
                    let rule = clip.take();
                    self.paint_path(&mut path, state, fill, stroke, rule, visible);
                    path.clear();
                }
                b"BMC" => marked.push(Visibility::Visible),
                b"BDC" => {
                    let hide = if self.marked_hidden(&operands, frame) {
                        Visibility::Hidden
                    } else {
                        Visibility::Visible
                    };
                    marked.push(hide);
                }
                b"EMC" => marked.pop(),
                b"W" => clip = Some(RULE_NONZERO),
                b"W*" => clip = Some(RULE_EVENODD),
                b"BT" => {
                    text.matrix = IDENTITY;
                    text.line = IDENTITY;
                    text.clip = false;
                }
                b"ET" => {
                    if text.clip {
                        self.list.op(OP_TEXT_CLIP);
                        text.clip = false;
                    }
                }
                b"Tc" => {
                    if let Some([value]) = tail_numbers::<1, _>(&operands) {
                        state.char_space = value;
                    }
                }
                b"Tw" => {
                    if let Some([value]) = tail_numbers::<1, _>(&operands) {
                        state.word_space = value;
                    }
                }
                b"Tz" => {
                    if let Some([value]) = tail_numbers::<1, _>(&operands) {
                        state.scale = value / 100.0_f64;
                    }
                }
                b"TL" => {
                    if let Some([value]) = tail_numbers::<1, _>(&operands) {
                        state.leading = value;
                    }
                }
                b"Ts" => {
                    if let Some([value]) = tail_numbers::<1, _>(&operands) {
                        state.rise = value;
                    }
                }
                b"Tr" => {
                    if let Some([value]) = tail_numbers::<1, _>(&operands) {
                        state.render_mode =
                            u8::try_from(f64_to_i64(value).clamp(0, 7)).unwrap_or(0);
                    }
                }
                b"Tf" => {
                    let name = operands
                        .len()
                        .checked_sub(2)
                        .and_then(|index| operands.get(index))
                        .and_then(Operand::as_name);
                    if let Some(size) = operands.last().and_then(Operand::as_number) {
                        state.font_size = size;
                    }
                    if let Some(font_name) = name {
                        let entry = frame
                            .resources
                            .as_dict()
                            .and_then(|dict| dict.get(b"Font"))
                            .and_then(|fonts| self.document.follow(fonts).ok())
                            .and_then(|fonts| {
                                let dict = fonts.as_dict()?;
                                dict.get(font_name).cloned()
                            });
                        state.font = entry.and_then(|value| {
                            let origin = if let Object::Ref(inner) = value {
                                Some(inner)
                            } else {
                                None
                            };
                            let resolved = self.document.follow(&value).ok()?;
                            self.load_font(origin, &resolved)
                        });
                    }
                }
                b"Td" => {
                    if let Some([tx, ty]) = tail_numbers::<2, _>(&operands) {
                        text.line = translate(tx, ty, &text.line);
                        text.matrix = text.line;
                    }
                }
                b"TD" => {
                    if let Some([tx, ty]) = tail_numbers::<2, _>(&operands) {
                        state.leading = -ty;
                        text.line = translate(tx, ty, &text.line);
                        text.matrix = text.line;
                    }
                }
                b"Tm" => {
                    if let Some(matrix) = tail_numbers::<6, _>(&operands) {
                        text.line = matrix;
                        text.matrix = matrix;
                    }
                }
                b"T*" => {
                    text.line = translate(0.0, -state.leading, &text.line);
                    text.matrix = text.line;
                }
                b"Tj" => {
                    if let Some(bytes) = operands
                        .last()
                        .and_then(|operand| operand.string(&mut scratch))
                    {
                        self.show(bytes, frame, state, &mut text, depth, visible)?;
                    }
                }
                b"'" | b"\"" => {
                    if code == b"\""
                        && let Some([word, character, _]) =
                            operands.len().checked_sub(3).and_then(|start| {
                                let word = operands.get(start)?.as_number()?;
                                let character =
                                    operands.get(start.saturating_add(1))?.as_number()?;
                                Some([word, character, 0.0_f64])
                            })
                    {
                        state.word_space = word;
                        state.char_space = character;
                    }
                    text.line = translate(0.0, -state.leading, &text.line);
                    text.matrix = text.line;
                    if let Some(bytes) = operands
                        .last()
                        .and_then(|operand| operand.string(&mut scratch))
                    {
                        self.show(bytes, frame, state, &mut text, depth, visible)?;
                    }
                }
                b"TJ" => {
                    if let Some(Operand::Array(items)) = operands.last() {
                        for item in items {
                            if let Some(adjust) = item.as_number() {
                                let vertical = state
                                    .font
                                    .as_ref()
                                    .is_some_and(|font| font.font.is_vertical());
                                let amount = -adjust / 1_000.0_f64 * state.font_size;
                                text.matrix = if vertical {
                                    translate(0.0, amount, &text.matrix)
                                } else {
                                    translate(amount * state.scale, 0.0, &text.matrix)
                                };
                            } else if let Some(bytes) = item.string(&mut scratch) {
                                self.show(bytes, frame, state, &mut text, depth, visible)?;
                            }
                        }
                    }
                }
                b"Do" => {
                    if matches!(visible, Visibility::Visible)
                        && let Some(name) = operands.last().and_then(Operand::as_name)
                    {
                        self.xobject(name, frame, state, depth)?;
                    }
                }
                b"sh" => {
                    if matches!(visible, Visibility::Visible)
                        && let Some(name) = operands.last().and_then(Operand::as_name)
                    {
                        self.shade(name, frame, state);
                    }
                }
                b"EI" => {
                    if let Some((dict, image_data)) = lexer.take_inline_image()
                        && matches!(visible, Visibility::Visible)
                    {
                        self.inline_image(&dict, image_data, frame, state);
                    }
                }
                _ => {
                    let _: bool = Self::path_operator(code, &operands, &mut path, &mut pen);
                }
            }
        }
        if !operands.is_empty() && !self.list.truncated {
            self.list.truncated = true;
            self.list.unsupported_features |= CONTENT_STREAM;
        }
        if text.clip {
            self.list.op(OP_TEXT_CLIP);
        }
        for _ in 0..stack.len() {
            self.restore();
        }
        Ok(())
    }

    fn save(&mut self) {
        self.list.op(OP_SAVE);
        self.emitted_stack.push(self.emitted.clone());
    }

    fn shade(&mut self, name: &[u8], frame: &Frame, state: &GState) {
        let Some(object) = self.resource(frame, b"Shading", name) else {
            self.list.unsupported_features |= SHADING;
            return;
        };
        let named = self.named_color_spaces(frame);
        let Some(shading) = parse_shading(
            self.document,
            &object,
            named.as_deref().and_then(Object::as_dict),
            state.fill_alpha,
        ) else {
            self.list.unsupported_features |= SHADING;
            return;
        };
        self.sync_transform(&state.ctm);
        let flat_stops;
        let gradient = match &shading {
            Shading::Gradient(inner) => inner.as_gradient(),
            Shading::Flat(color) => {
                flat_stops = [(0.0_f64, *color), (1.0_f64, *color)];
                Gradient {
                    coords: [0.0_f64, 0.0_f64, 1.0_f64, 0.0_f64, 0.0_f64, 0.0_f64],
                    extend: (true, true),
                    radial: false,
                    stops: &flat_stops,
                }
            }
        };
        self.list.gradient(OP_SHADE, &gradient, None);
    }

    #[expect(
        clippy::too_many_lines,
        reason = "glyph placement walks the PDF text-showing algorithm step by step"
    )]
    fn show(
        &mut self,
        bytes: &[u8],
        frame: &Frame,
        state: &GState,
        text: &mut TextState,
        depth: usize,
        visibility: Visibility,
    ) -> Outcome<()> {
        let Some(font) = state.font.clone() else {
            self.mark(IncompleteReason::Font);
            return Ok(());
        };
        let mut glyphs = mem::take(&mut self.glyphs);
        let mut decoded = mem::take(&mut self.decoded);
        glyphs.clear();
        decoded.clear();
        if matches!(font.face, Face::Fallback(_)) {
            font.font.decode(bytes, &mut glyphs, &mut decoded);
        } else {
            font.font.decode_codes(bytes, &mut glyphs);
        }
        let size = state.font_size;
        let horizontal_scale = state.scale;
        let vertical = font.font.is_vertical();
        let base = [
            size * horizontal_scale,
            0.0_f64,
            0.0_f64,
            size,
            0.0_f64,
            state.rise,
        ];
        let modes = match visibility {
            Visibility::Hidden => 0,
            Visibility::Visible => Self::glyph_modes(state),
        };
        if modes & GLYPH_CLIP != 0 {
            text.clip = true;
        }
        let start = text.matrix;
        if modes != 0 && !bytes.is_empty() {
            self.mark_text(&font, state, modes);
        }
        let mut total = 0.0_f64;
        if modes != 0 {
            self.sync_transform(&state.ctm);
        }
        if modes != 0 && !matches!(font.face, Face::Fallback(_)) {
            if modes & GLYPH_FILL != 0 {
                self.sync_paint(state, PaintOp::Fill);
            }
            if modes & GLYPH_STROKE != 0 {
                self.sync_paint(state, PaintOp::Stroke);
                self.sync_line(state);
            }
        }
        for glyph in &glyphs {
            if self.list.truncated {
                break;
            }
            let metrics = vertical.then(|| font.font.vertical_metrics(glyph.code));
            let origin = metrics.map_or(text.matrix, |inner| {
                translate(-inner.origin_x * size, -inner.origin_y * size, &text.matrix)
            });
            let placement = multiply(&base, &origin);
            if modes != 0 && size != 0.0_f64 {
                match &font.face {
                    Face::Outline => {
                        let found = font.render_gid(glyph.code);
                        if !glyph.is_word_space && found.is_none_or(|index| index == 0) {
                            self.mark(IncompleteReason::Font);
                        }
                        if let Some(gid) = found
                            && let Some(id) = self.define_glyph(&font, gid)
                            && let Some(program) = font.font.program()
                        {
                            let matrix = multiply(&program.font_matrix(gid), &placement);
                            self.list.glyph(modes, id, &matrix);
                        }
                    }
                    Face::Type3(type3) => {
                        self.list.truncated |= depth >= MAX_FORM_DEPTH;
                        if depth < MAX_FORM_DEPTH
                            && let Some(name) = font.font.render_name(glyph.code)
                            && let Some(procs) = type3.procs.as_deref().and_then(Object::as_dict)
                            && let Some(entry) = procs.get(name)
                            && let Ok(resolved) = self.document.follow(entry)
                            && let Some(stream) = resolved.as_stream()
                        {
                            let mut glyph_state = state.clone();
                            glyph_state.ctm =
                                multiply(&multiply(&type3.matrix, &placement), &state.ctm);
                            let glyph_frame = Frame {
                                base: frame.base,
                                resources: type3
                                    .resources
                                    .clone()
                                    .unwrap_or_else(|| Rc::clone(&frame.resources)),
                            };
                            let reference = if let Object::Ref(inner) = entry {
                                Some(*inner)
                            } else {
                                None
                            };
                            self.form(
                                stream,
                                reference,
                                &glyph_state,
                                &glyph_frame,
                                depth.saturating_add(1),
                            )?;
                        } else if !glyph.is_word_space {
                            self.mark(IncompleteReason::Font);
                        }
                    }
                    Face::Fallback(_) => {
                        if modes & GLYPH_CLIP != 0 && glyph.advance > 0.0_f64 {
                            let id = self.box_glyph();
                            let matrix = multiply(
                                &[glyph.advance, 0.0_f64, 0.0_f64, 1.0_f64, 0.0_f64, 0.0_f64],
                                &placement,
                            );
                            self.list.glyph(GLYPH_CLIP, id, &matrix);
                        }
                    }
                }
            }
            let word = if glyph.is_word_space {
                state.word_space
            } else {
                0.0_f64
            };
            if let Some(inner) = metrics {
                let advance = -(inner.advance * size + state.char_space + word);
                text.matrix = translate(0.0, advance, &text.matrix);
            } else {
                let advance = (glyph.advance * size + state.char_space + word) * horizontal_scale;
                total += advance;
                text.matrix = translate(advance, 0.0, &text.matrix);
            }
        }
        if let Face::Fallback(flags) = font.face
            && modes & (GLYPH_FILL | GLYPH_STROKE) != 0
            && size != 0.0_f64
            && !decoded.trim().is_empty()
            && !vertical
        {
            self.sync_transform(&state.ctm);
            let mut text_flags = u8::try_from(flags).unwrap_or(0);
            if modes & GLYPH_FILL != 0 {
                self.sync_paint(state, PaintOp::Fill);
                text_flags |= FALLBACK_FILL;
            }
            if modes & GLYPH_STROKE != 0 {
                self.sync_paint(state, PaintOp::Stroke);
                self.sync_line(state);
                text_flags |= FALLBACK_STROKE;
            }
            let matrix = multiply(&base, &start);
            let width = total / (size * horizontal_scale).abs().max(f64::EPSILON);
            self.list.text(text_flags, &matrix, width, &decoded);
        }
        self.glyphs = glyphs;
        self.decoded = decoded;
        Ok(())
    }

    fn stream_bytes(&mut self, stream: &Stream, reference: Option<ObjRef>) -> Rc<[u8]> {
        if let Some(inner) = reference
            && let Some(found) = self.session.streams.get(&inner)
        {
            return Rc::clone(found);
        }
        let Ok(raw) = self.document.stream_data(stream) else {
            self.list.truncated = true;
            self.list.unsupported_features |= CONTENT_STREAM;
            return Rc::from([]);
        };
        let data: Rc<[u8]> = Rc::from(raw);
        if let Some(inner) = reference
            && self.session.stream_bytes.saturating_add(data.len()) <= MAX_CACHED_STREAM_BYTES
        {
            self.session.stream_bytes = self.session.stream_bytes.saturating_add(data.len());
            drop(self.session.streams.insert(inner, Rc::clone(&data)));
        }
        data
    }

    fn sync_line(&mut self, state: &GState) {
        if self.emitted.line_width != Some(state.line_width) {
            self.list.op_f32(OP_LINE_WIDTH, state.line_width);
            self.emitted.line_width = Some(state.line_width);
        }
        if self.emitted.cap != Some(state.cap) {
            self.list.op_u8(OP_LINE_CAP, state.cap);
            self.emitted.cap = Some(state.cap);
        }
        if self.emitted.join != Some(state.join) {
            self.list.op_u8(OP_LINE_JOIN, state.join);
            self.emitted.join = Some(state.join);
        }
        if self.emitted.miter != Some(state.miter) {
            self.list.op_f32(OP_MITER, state.miter);
            self.emitted.miter = Some(state.miter);
        }
        let same_dash = self
            .emitted
            .dash
            .as_ref()
            .is_some_and(|dash| Rc::ptr_eq(dash, &state.dash) || **dash == *state.dash);
        if !same_dash {
            self.list.dash(&state.dash.0, state.dash.1);
            self.emitted.dash = Some(Rc::clone(&state.dash));
        }
        if self.emitted.blend != Some(state.blend) {
            self.list.op_u8(OP_BLEND, state.blend);
            self.emitted.blend = Some(state.blend);
        }
    }

    fn sync_paint(&mut self, state: &GState, op: PaintOp) {
        if self.emitted.blend != Some(state.blend) {
            self.list.op_u8(OP_BLEND, state.blend);
            self.emitted.blend = Some(state.blend);
        }
        let (paint, alpha) = match op {
            PaintOp::Fill => (&state.fill, state.fill_alpha),
            PaintOp::Stroke => (&state.stroke, state.stroke_alpha),
        };
        if let Some(gradient) = &paint.gradient {
            if alpha < 1.0_f64 {
                self.mark(IncompleteReason::Transparency);
            }
            let slot = match op {
                PaintOp::Fill => &mut self.emitted.fill_gradient,
                PaintOp::Stroke => &mut self.emitted.stroke_gradient,
            };
            if !slot
                .as_ref()
                .is_some_and(|current| Rc::ptr_eq(current, gradient))
            {
                *slot = Some(Rc::clone(gradient));
                let code = match op {
                    PaintOp::Fill => OP_FILL_GRADIENT,
                    PaintOp::Stroke => OP_STROKE_GRADIENT,
                };
                self.list
                    .gradient(code, &gradient.as_gradient(), Some(&gradient.matrix));
            }
            match op {
                PaintOp::Fill => self.emitted.fill = None,
                PaintOp::Stroke => self.emitted.stroke = None,
            }
            return;
        }
        let [red, green, blue, _] = paint.color;
        let rgba = [red, green, blue, unit_to_u8(alpha)];
        let slot = match op {
            PaintOp::Fill => &mut self.emitted.fill,
            PaintOp::Stroke => &mut self.emitted.stroke,
        };
        if *slot != Some(rgba) {
            *slot = Some(rgba);
            self.list.color(op, rgba);
        }
        match op {
            PaintOp::Fill => self.emitted.fill_gradient = None,
            PaintOp::Stroke => self.emitted.stroke_gradient = None,
        }
    }

    fn sync_transform(&mut self, ctm: &Matrix) {
        if self.emitted.transform.as_ref() != Some(ctm) {
            self.list.transform(ctm);
            self.emitted.transform = Some(*ctm);
        }
    }

    fn view<'object>(&self, object: &'object Object) -> Option<View<'object>> {
        if matches!(object, Object::Ref(_)) {
            self.document.follow(object).ok().map(View::Shared)
        } else {
            Some(View::Borrowed(object))
        }
    }

    fn xobject(&mut self, name: &[u8], frame: &Frame, state: &GState, depth: usize) -> Outcome<()> {
        let Some(entry) = self.resource_entry(frame, b"XObject", name) else {
            self.list.unsupported_features |= XOBJECT;
            return Ok(());
        };
        let reference = if let Object::Ref(inner) = entry {
            Some(inner)
        } else {
            None
        };
        let Ok(object) = self.document.follow(&entry) else {
            self.list.unsupported_features |= XOBJECT;
            return Ok(());
        };
        let Some(stream) = object.as_stream() else {
            self.list.unsupported_features |= XOBJECT;
            return Ok(());
        };
        if stream
            .dict
            .get(b"OC")
            .is_some_and(|marker| self.hidden(marker))
        {
            return Ok(());
        }
        match stream.dict.get(b"Subtype").and_then(Object::as_name) {
            Some(b"Form") => {
                self.check_form(&stream.dict);
                self.form(stream, reference, state, frame, depth)
            }
            Some(b"Image") => {
                self.draw_image(
                    reference,
                    &stream.dict,
                    &ImageData::Stream(stream),
                    frame,
                    state,
                );
                Ok(())
            }
            _ => {
                self.list.unsupported_features |= XOBJECT;
                Ok(())
            }
        }
    }
}

#[must_use]
pub fn appearance_placement(
    rect: [f64; 4],
    bbox: [f64; 4],
    form_matrix: &Matrix,
) -> Option<Matrix> {
    let [left, bottom, right, top] =
        transformed_bounds(form_matrix, bbox[0], bbox[1], bbox[2], bbox[3]);
    let (width, height) = (right - left, top - bottom);
    if width.abs() < f64::EPSILON || height.abs() < f64::EPSILON {
        return None;
    }
    let sx = (rect[2] - rect[0]) / width;
    let sy = (rect[3] - rect[1]) / height;
    Some([
        sx,
        0.0_f64,
        0.0_f64,
        sy,
        rect[0] - left * sx,
        rect[1] - bottom * sy,
    ])
}

fn translate(tx: f64, ty: f64, matrix: &Matrix) -> Matrix {
    multiply(&[1.0, 0.0, 0.0, 1.0, tx, ty], matrix)
}

fn matrix_of(object: Option<&Object>) -> Option<Matrix> {
    let values = object_numbers(object);
    let matrix: Matrix = values.get(..6)?.try_into().ok()?;
    matrix
        .iter()
        .all(|value| value.is_finite())
        .then_some(matrix)
}

pub(crate) fn listed_refs(
    document: &Document<'_>,
    holder: Option<&Dict>,
    key: &[u8],
) -> Vec<ObjRef> {
    let list = holder
        .and_then(|dict| dict.get(key))
        .and_then(|entry| document.follow(entry).ok());
    let items = list.as_deref().and_then(Object::as_array);
    items
        .unwrap_or_default()
        .iter()
        .filter_map(Object::as_reference)
        .collect()
}

fn has_bad_matrix(dict: &Dict) -> bool {
    let entry = dict.get(b"Matrix");
    entry.is_some() && matrix_of(entry).is_none()
}

pub(crate) fn has_other(dict: &Dict, drawn: &[u8]) -> bool {
    dict.entries
        .iter()
        .any(|(key, _)| !lists(drawn, key) && !key.starts_with(b"PTEX."))
}

pub(crate) fn lists(keys: &[u8], key: &[u8]) -> bool {
    !key.is_empty() && keys.split(|byte| *byte == b' ').any(|known| known == key)
}

pub(crate) fn is_unseen(document: &Document<'_>, annotation: &Dict) -> bool {
    const HIDDEN_OR_NO_VIEW: i64 = 2 | 32;
    let flags = annotation.get(b"F").and_then(Object::as_integer);
    let empty = || {
        let place = annotation
            .get(b"Rect")
            .and_then(|entry| document.rect(entry).ok().flatten());
        place.is_some_and(|[x0, y0, x1, y1]| x0 >= x1 || y0 >= y1)
    };
    flags.is_some_and(|bits| bits & HIDDEN_OR_NO_VIEW != 0)
        || match annotation.get(b"Subtype").and_then(Object::as_name) {
            Some(b"Popup") => true,
            Some(b"Widget") => empty(),
            _ => false,
        }
}

fn padded(code: &[u8]) -> [u8; 3] {
    let mut name = [b' '; 3];
    for (slot, byte) in name.iter_mut().zip(code) {
        *slot = *byte;
    }
    name
}

fn is_drawn(code: &[u8], operands: &[Operand<'_>]) -> bool {
    let text = |operand: &Operand<'_>| matches!(operand, Operand::Hex(_) | Operand::Literal(_));
    let number = |operand: &Operand<'_>| operand.as_number().is_some();
    let name = padded(code);
    let record = OPERAND_SHAPES
        .as_chunks::<4>()
        .0
        .iter()
        .find(|[first, second, third, _]| code.len() <= 3 && [*first, *second, *third] == name);
    match (record.map_or(b' ', |&[.., shape]| shape), operands) {
        (count @ b'0'..=b'6', _) => {
            operands.len() == usize::from(count & 7) && operands.iter().all(number)
        }
        (b'%', [_, _]) | (b'*', [_]) | (b'+', [_, ..]) | (b'/', [Operand::Name(_)]) => true,
        (b'"', [word, character, shown]) => number(word) && number(character) && text(shown),
        (b'T', [Operand::Array(items)]) => items.iter().all(|item| text(item) || number(item)),
        (b'd', [Operand::Array(lengths), phase]) => lengths.iter().all(number) && number(phase),
        (b'f', [Operand::Name(_), size]) => number(size),
        (b's', [shown]) => text(shown),
        _ => false,
    }
}

fn sets_color(code: &[u8]) -> bool {
    COLOR_OPERATORS.as_chunks::<3>().0.contains(&padded(code))
}

fn fallback_flags(dict: &Dict) -> u8 {
    const HINTS: [(&[u8], u8); 15] = [
        (b"courier", FALLBACK_MONO),
        (b"mono", FALLBACK_MONO),
        (b"consol", FALLBACK_MONO),
        (b"times", FALLBACK_SERIF),
        (b"roman", FALLBACK_SERIF),
        (b"garamond", FALLBACK_SERIF),
        (b"georgia", FALLBACK_SERIF),
        (b"cambria", FALLBACK_SERIF),
        (b"bold", FALLBACK_BOLD),
        (b"black", FALLBACK_BOLD),
        (b"heavy", FALLBACK_BOLD),
        (b"semibold", FALLBACK_BOLD),
        (b"demi", FALLBACK_BOLD),
        (b"italic", FALLBACK_ITALIC),
        (b"oblique", FALLBACK_ITALIC),
    ];
    let name = dict
        .get(b"BaseFont")
        .and_then(Object::as_name)
        .unwrap_or_default()
        .to_ascii_lowercase();
    let mut flags = 0_u8;
    for (needle, flag) in HINTS {
        if name.windows(needle.len()).any(|window| window == needle) {
            flags |= flag;
        }
    }
    if flags & FALLBACK_MONO != 0 {
        flags &= !FALLBACK_SERIF;
    }
    flags
}

const fn blend_mode(name: &[u8]) -> u8 {
    match name {
        b"Multiply" => 1,
        b"Screen" => 2,
        b"Overlay" => 3,
        b"Darken" => 4,
        b"Lighten" => 5,
        b"ColorDodge" => 6,
        b"ColorBurn" => 7,
        b"HardLight" => 8,
        b"SoftLight" => 9,
        b"Difference" => 10,
        b"Exclusion" => 11,
        b"Hue" => 12,
        b"Saturation" => 13,
        b"Color" => 14,
        b"Luminosity" => 15,
        _ => 0,
    }
}

fn decoded_bytes(decoded: &Decoded) -> usize {
    let size = |pixels: &Pixels| match pixels {
        Pixels::Jpeg(raster) | Pixels::Raster(raster) => raster.pixels.len(),
    };
    size(&decoded.image).saturating_add(decoded.mask.as_ref().map_or(0, size))
}

const fn opaque(rgb: [u8; 3]) -> [u8; 4] {
    [rgb[0], rgb[1], rgb[2], 255]
}

const fn rgb_of(rgba: [u8; 4]) -> [u8; 3] {
    [rgba[0], rgba[1], rgba[2]]
}

fn dict_flag(document: &Document<'_>, dict: &Dict, key: &[u8]) -> bool {
    followed(document, dict, key).is_some_and(|value| matches!(*value, Object::Bool(true)))
}

fn followed(document: &Document<'_>, dict: &Dict, key: &[u8]) -> Option<Rc<Object>> {
    document.follow(dict.get(key)?).ok()
}

fn tile_color(data: &[u8]) -> [u8; 3] {
    let mut lexer = ContentLexer::new(data);
    let mut operands: Vec<Operand<'_>> = Vec::new();
    let mut values: Vec<f64> = Vec::new();
    let mut scratch = Vec::new();
    while let Some(Ok(code)) = lexer.operator(&mut operands, usize::MAX) {
        values.clear();
        values.extend(operands.iter().filter_map(Operand::as_number));
        let space = match code {
            b"g" => Some(ColorSpace::Gray),
            b"rg" | b"sc" | b"scn" if values.len() == 3 => Some(ColorSpace::Rgb),
            b"k" => Some(ColorSpace::Cmyk),
            _ => None,
        };
        if let Some(found) = space {
            let count = found.components();
            let start = values.len().saturating_sub(count);
            let rgb = found
                .rgb(values.get(start..).unwrap_or_default(), &mut scratch)
                .map(unit_to_u8);
            if rgb != [255, 255, 255] {
                return rgb;
            }
        }
    }
    [191, 191, 191]
}

#[expect(
    clippy::module_name_repetitions,
    reason = "the internal ABI retains the existing PDF operation names"
)]
pub fn render_pages(
    bytes: &[u8],
    page_indexes: PageRequest<&[u32]>,
    scale: f64,
    limits: &Limits,
) -> Outcome<Vec<RenderedPage>> {
    render_document(
        bytes,
        &PageSelection {
            operator_limit: MAX_OPERATORS,
            page_indexes,
            scale,
        },
        limits,
        &mut RenderSession::default(),
    )
}

fn render_document(
    bytes: &[u8],
    selection: &PageSelection<'_>,
    limits: &Limits,
    session: &mut RenderSession,
) -> Outcome<Vec<RenderedPage>> {
    let scale = selection.scale;
    if bytes.len() > limits.max_pdf_bytes {
        return Err(Failure::limit("pdf exceeds size limit"));
    }
    if !scale.is_finite() || scale <= 0.0_f64 || scale > 64.0_f64 {
        return Err(Failure::invalid("render scale out of range"));
    }
    let document = Document::open(bytes, limits)?;
    let pages = document.selected_page_entries(selection.page_indexes)?;
    render_selected(&document, &borrow_pages(&pages), selection, limits, session)
}

#[expect(
    clippy::module_name_repetitions,
    reason = "the internal ABI retains the existing PDF operation names"
)]
pub fn opened_render(
    document: &Document<'_>,
    selected: &[(usize, &Page)],
    scale: f64,
    limits: &Limits,
    session: &mut RenderSession,
) -> Outcome<Vec<RenderedPage>> {
    if !scale.is_finite() || scale <= 0.0_f64 || scale > 64.0_f64 {
        return Err(Failure::invalid("render scale out of range"));
    }
    render_selected(
        document,
        selected,
        &PageSelection {
            operator_limit: MAX_OPERATORS,
            page_indexes: PageRequest::Indexes(None),
            scale,
        },
        limits,
        session,
    )
}

#[inline(never)]
fn render_selected(
    document: &Document<'_>,
    selected: &[(usize, &Page)],
    selection: &PageSelection<'_>,
    limits: &Limits,
    session: &mut RenderSession,
) -> Outcome<Vec<RenderedPage>> {
    let trace = trace::span(Span::PdfRender);
    trace.count(Counter::Pages, selected.len());
    let scale = selection.scale;
    let content = OptionalContent::load(document);
    let mut rendered = Vec::with_capacity(selected.len());
    for &(position, page) in selected {
        let _page = trace::span(Span::PdfPage);
        let target = PageTarget {
            content: &content,
            document,
            limits,
            operator_limit: selection.operator_limit,
            page,
            scale,
        };
        let list = render_page(&target, session)?;
        rendered.push(RenderedPage {
            list,
            page_index: u32::try_from(position)
                .ok()
                .ok_or_else(Failure::page_out_of_range)?,
            rotate: page.info.rotate,
            view: page.info.visible_box(),
        });
    }
    Ok(rendered)
}

fn render_page(target: &PageTarget<'_, '_>, session: &mut RenderSession) -> Outcome<DisplayList> {
    let data = target.document.content(target.page);
    let resources = Rc::clone(&target.page.resources);
    let frame = Frame {
        base: IDENTITY,
        resources,
    };
    let mut renderer = Renderer {
        active: Vec::new(),
        box_glyph: None,
        budget: target.limits.max_decoded_stream_bytes,
        content: target.content,
        decoded: String::new(),
        document: target.document,
        emitted: Emitted::default(),
        emitted_stack: Vec::new(),
        glyph_ids: Vec::new(),
        glyphs: Vec::new(),
        images: HashMap::new(),
        limits: target.limits,
        list: DisplayList::default(),
        named_spaces: HashMap::new(),
        next_glyph: 0,
        next_local_font: u32::try_from(MAX_CACHED_FONTS).unwrap_or(1024),
        operator_limit: target.operator_limit,
        operators: 0,
        outline_work: MAX_OUTLINE_WORK,
        scale: target.scale,
        session,
    };
    let mut state = GState::initial();
    renderer.save();
    if let Ok(bytes) = data {
        renderer.run(&bytes, &frame, &mut state, 0)?;
    } else {
        renderer.list.truncated = true;
        renderer.list.unsupported_features |= CONTENT_STREAM;
    }
    renderer.restore();
    if (target.page.info.user_unit - 1.0_f64).abs() > f64::EPSILON {
        renderer.mark(IncompleteReason::Content);
    }
    if renderer.knocks_out(target.page.dict.get(b"Group")) {
        renderer.mark(IncompleteReason::Transparency);
    }
    renderer.annotations(target.page, &frame)?;
    if renderer.list.truncated || renderer.list.unsupported_features != 0 {
        renderer.mark(IncompleteReason::Content);
    }
    Ok(renderer.list)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::display::{
        OP_DASH, OP_FILL_COLOR, OP_GLYPH, OP_GLYPH_DEFINE, OP_IMAGE, OP_PATH, OP_STROKE_COLOR,
        OP_TEXT, OP_TRANSFORM,
    };
    use crate::test_pdf::{build, document, page, stream_object, text};
    use core::iter;

    #[derive(Debug, PartialEq)]
    enum Op {
        Blend(u8),
        Cap(u8),
        Clip(u8),
        Dash(Vec<f32>, f32),
        Fill(u8),
        FillColor([u8; 4]),
        Glyph(u8, u32),
        GlyphDefine(u32, usize),
        Gradient(u8, u8),
        Image(bool, u32, u32, u32),
        ImageMeta(u8, u8),
        Join(u8),
        LineWidth(f32),
        Miter(f32),
        Path(Vec<u8>, Vec<f32>),
        Restore,
        Save,
        Stroke,
        StrokeColor([u8; 4]),
        Text(u8, String),
        TextClip,
        Transform([f32; 6]),
    }

    struct Reader<'data> {
        at: usize,
        data: &'data [u8],
    }

    impl Reader<'_> {
        fn f32(&mut self) -> f32 {
            f32::from_le_bytes(self.take(4).try_into().unwrap())
        }

        fn matrix(&mut self) -> [f32; 6] {
            [
                self.f32(),
                self.f32(),
                self.f32(),
                self.f32(),
                self.f32(),
                self.f32(),
            ]
        }

        fn path(&mut self) -> (Vec<u8>, Vec<f32>) {
            let verbs = self.u32();
            let verb_bytes = self.take(verbs).to_vec();
            let coords = self.u32();
            let values = iter::repeat_with(|| self.f32()).take(coords).collect();
            (verb_bytes, values)
        }

        fn take(&mut self, len: usize) -> &[u8] {
            let end = self.at.saturating_add(len);
            let slice = &self.data[self.at..end];
            self.at = end;
            slice
        }

        fn u32(&mut self) -> usize {
            usize::try_from(u32::from_le_bytes(self.take(4).try_into().unwrap())).unwrap()
        }

        fn u8(&mut self) -> u8 {
            self.take(1)[0]
        }
    }

    fn decode(list: &DisplayList) -> Vec<Op> {
        let mut reader = Reader {
            at: 0,
            data: &list.ops,
        };
        let mut ops = Vec::new();
        while reader.at < reader.data.len() {
            let code = reader.u8();
            let op = match code {
                OP_SAVE => Op::Save,
                OP_RESTORE => Op::Restore,
                OP_TRANSFORM => Op::Transform(reader.matrix()),
                OP_PATH => {
                    let (verbs, coords) = reader.path();
                    Op::Path(verbs, coords)
                }
                OP_FILL => Op::Fill(reader.u8()),
                OP_STROKE => Op::Stroke,
                OP_CLIP => Op::Clip(reader.u8()),
                OP_FILL_COLOR => Op::FillColor(reader.take(4).try_into().unwrap()),
                OP_STROKE_COLOR => Op::StrokeColor(reader.take(4).try_into().unwrap()),
                OP_LINE_WIDTH => Op::LineWidth(reader.f32()),
                OP_LINE_CAP => Op::Cap(reader.u8()),
                OP_LINE_JOIN => Op::Join(reader.u8()),
                OP_MITER => Op::Miter(reader.f32()),
                OP_DASH => {
                    let count = reader.u32();
                    let lengths = iter::repeat_with(|| reader.f32()).take(count).collect();
                    Op::Dash(lengths, reader.f32())
                }
                OP_BLEND => Op::Blend(reader.u8()),
                OP_GLYPH_DEFINE => {
                    let id = u32::try_from(reader.u32()).unwrap();
                    let (verbs, _) = reader.path();
                    Op::GlyphDefine(id, verbs.len())
                }
                OP_GLYPH => {
                    let modes = reader.u8();
                    let id = u32::try_from(reader.u32()).unwrap();
                    let _matrix = reader.matrix();
                    Op::Glyph(modes, id)
                }
                OP_TEXT_CLIP => Op::TextClip,
                OP_TEXT => {
                    let flags = reader.u8();
                    let _matrix = reader.matrix();
                    let _width = reader.f32();
                    let len = reader.u32();
                    Op::Text(flags, String::from_utf8(reader.take(len).to_vec()).unwrap())
                }
                OP_IMAGE => {
                    let flags = reader.u8();
                    let alpha = reader.u8();
                    let blob = u32::try_from(reader.u32()).unwrap();
                    let width = u32::try_from(reader.u32()).unwrap();
                    let height = u32::try_from(reader.u32()).unwrap();
                    let _mask = reader.take(12);
                    let _matte = reader.take(4);
                    ops.push(Op::Image(flags & 1 == 1, blob, width, height));
                    Op::ImageMeta(flags, alpha)
                }
                OP_SHADE | OP_FILL_GRADIENT | OP_STROKE_GRADIENT => {
                    let flags = reader.u8();
                    let _coords = reader.take(24);
                    if code != OP_SHADE {
                        let _matrix = reader.take(24);
                    }
                    let stops = reader.u32();
                    let _stops = reader.take(stops.saturating_mul(8));
                    Op::Gradient(code, flags)
                }
                other => panic!("unknown op {other}"),
            };
            ops.push(op);
        }
        ops
    }

    fn page_pdf(resources: &str, content: &str, extra: &[(u32, String)]) -> Vec<u8> {
        let mut objects = vec![
            (1, "<< /Type /Catalog /Pages 2 0 R >>".to_owned()),
            (2, "<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_owned()),
            (
                3,
                format!(
                    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] /Contents 4 0 R /Resources {resources} >>"
                ),
            ),
            (4, stream_object("", content)),
        ];
        objects.extend_from_slice(extra);
        build(&objects)
    }

    fn render_one(bytes: &[u8], limits: &Limits) -> Vec<Op> {
        let pages = render_pages(bytes, PageRequest::Indexes(None), 2.0, limits).unwrap();
        assert_eq!(pages.len(), 1);
        decode(&pages[0].list)
    }

    fn render(bytes: &[u8]) -> Vec<Op> {
        render_one(bytes, &Limits::default())
    }

    fn balanced(ops: &[Op]) -> bool {
        let saves = ops.iter().filter(|op| **op == Op::Save).count();
        let restores = ops.iter().filter(|op| **op == Op::Restore).count();
        saves == restores
    }

    #[test]
    fn paths_paint_with_colours_line_styles_and_rules() {
        let ops = render(&page_pdf(
            "<< >>",
            "q 2 w 1 J 2 j [3 1] 0 d 1 0 0 RG 0 0 1 rg 10 20 30 40 re B Q 0.5 g 5 5 m 10 10 l h f* Q Q",
            &[],
        ));
        assert!(balanced(&ops));
        assert!(ops.contains(&Op::FillColor([0, 0, 255, 255])));
        assert!(ops.contains(&Op::StrokeColor([255, 0, 0, 255])));
        assert!(ops.contains(&Op::LineWidth(2.0)));
        assert!(ops.contains(&Op::Cap(1)));
        assert!(ops.contains(&Op::Join(2)));
        assert!(ops.contains(&Op::Dash(vec![3.0, 1.0], 0.0)));
        assert!(ops.contains(&Op::Fill(RULE_NONZERO)));
        assert!(ops.contains(&Op::Fill(RULE_EVENODD)));
        assert!(ops.contains(&Op::FillColor([128, 128, 128, 255])));
        let rectangle = ops
            .iter()
            .find_map(|op| {
                if let Op::Path(verbs, coords) = op
                    && verbs.len() == 5
                {
                    Some(coords.clone())
                } else {
                    None
                }
            })
            .unwrap();
        assert_eq!(
            rectangle,
            vec![10.0, 20.0, 40.0, 20.0, 40.0, 60.0, 10.0, 60.0]
        );
    }

    #[test]
    fn clipping_precedes_painting_and_unbalanced_restores_are_ignored() {
        let ops = render(&page_pdf(
            "<< >>",
            "Q Q 10 10 100 100 re W n q 0 0 1 rg 0 0 500 500 re f",
            &[],
        ));
        assert!(balanced(&ops));
        let clip = ops
            .iter()
            .position(|op| *op == Op::Clip(RULE_NONZERO))
            .unwrap();
        let fill = ops
            .iter()
            .position(|op| *op == Op::Fill(RULE_NONZERO))
            .unwrap();
        assert!(clip < fill);
    }

    #[test]
    fn standard_fonts_fall_back_to_text_runs() {
        let ops = render(&document(&[page(text(72.0, 700.0, 12.0, "Hello"))], &[]));
        let runs: Vec<&Op> = ops.iter().filter(|op| matches!(op, Op::Text(..))).collect();
        assert_eq!(runs.len(), 1);
        let Op::Text(flags, value) = runs[0] else {
            panic!("expected a text run");
        };
        assert_eq!(value, "Hello");
        assert_eq!(flags & FALLBACK_FILL, FALLBACK_FILL);
        assert_eq!(flags & (FALLBACK_SERIF | FALLBACK_MONO), 0);
        let invisible = render(&document(
            &[page(
                "BT /F1 12 Tf 3 Tr 72 700 Td (Hidden) Tj ET".to_owned(),
            )],
            &[],
        ));
        assert!(!invisible.iter().any(|op| matches!(op, Op::Text(..))));
    }

    #[test]
    fn embedded_truetype_glyphs_are_defined_once_and_reused() {
        let bytes = include_bytes!("../tests/fixtures/pdf/react-pdf-declaration.pdf");
        let ops = render(bytes);
        let defined = ops
            .iter()
            .filter(|op| matches!(op, Op::GlyphDefine(_, verbs) if *verbs > 0))
            .count();
        let drawn = ops.iter().filter(|op| matches!(op, Op::Glyph(..))).count();
        assert!(defined > 10);
        assert!(drawn > defined);
    }

    #[test]
    fn inline_images_decode_to_rgba_blobs() {
        let pages = render_pages(
            &page_pdf(
                "<< >>",
                "q 20 0 0 10 10 10 cm BI /W 2 /H 1 /CS /RGB /BPC 8 /F /AHx ID ff000000ff00> EI Q",
                &[],
            ),
            PageRequest::Indexes(None),
            1.0,
            &Limits::default(),
        )
        .unwrap();
        let ops = decode(&pages[0].list);
        assert!(ops.contains(&Op::Image(false, 0, 2, 1)));
        assert_eq!(pages[0].list.blobs[0], vec![255, 0, 0, 255, 0, 255, 0, 255]);
    }

    #[test]
    fn image_xobjects_are_cached_and_oversized_images_become_placeholders() {
        let image = stream_object(
            "/Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceGray /BitsPerComponent 8",
            "\u{7f}",
        );
        let huge = stream_object(
            "/Type /XObject /Subtype /Image /Width 100000 /Height 100000 /ColorSpace /DeviceGray /BitsPerComponent 8",
            "x",
        );
        let bytes = page_pdf(
            "<< /XObject << /Im0 5 0 R /Im1 6 0 R >> >>",
            "q 10 0 0 10 0 0 cm /Im0 Do /Im0 Do /Im1 Do Q",
            &[(5, image), (6, huge)],
        );
        let pages =
            render_pages(&bytes, PageRequest::Indexes(None), 2.0, &Limits::default()).unwrap();
        assert_eq!(pages[0].list.substituted_images, 1);
        let ops = decode(&pages[0].list);
        let images: Vec<&Op> = ops
            .iter()
            .filter(|op| matches!(op, Op::Image(..)))
            .collect();
        assert_eq!(images.len(), 2);
        assert_eq!(images[0], images[1]);
        assert!(ops.contains(&Op::FillColor(PLACEHOLDER)));
    }

    #[test]
    fn forms_apply_matrices_clip_to_bbox_and_stop_cycles_and_deep_chains() {
        let form = stream_object(
            "/Type /XObject /Subtype /Form /BBox [0 0 10 10] /Matrix [2 0 0 2 5 5] /Resources << /XObject << /Fm0 5 0 R >> >>",
            "0 0 1 rg 0 0 10 10 re f /Fm0 Do",
        );
        let ops = render(&page_pdf(
            "<< /XObject << /Fm0 5 0 R >> >>",
            "/Fm0 Do",
            &[(5, form)],
        ));
        assert!(balanced(&ops));
        assert!(ops.contains(&Op::Transform([2.0, 0.0, 0.0, 2.0, 5.0, 5.0])));
        assert_eq!(
            ops.iter()
                .filter(|op| **op == Op::Fill(RULE_NONZERO))
                .count(),
            1
        );
        let mut chain = Vec::new();
        for index in 0..60_u32 {
            let next = 5_u32.saturating_add(index).saturating_add(1);
            chain.push((
                5_u32.saturating_add(index),
                stream_object(
                    &format!("/Type /XObject /Subtype /Form /BBox [0 0 100 100] /Resources << /XObject << /Fm0 {next} 0 R >> >>"),
                    "0 g 0 0 1 1 re f /Fm0 Do",
                ),
            ));
        }
        let deep = render(&page_pdf(
            "<< /XObject << /Fm0 5 0 R >> >>",
            "/Fm0 Do",
            &chain,
        ));
        assert!(balanced(&deep));
        let fills = deep
            .iter()
            .filter(|op| **op == Op::Fill(RULE_NONZERO))
            .count();
        assert_eq!(fills, MAX_FORM_DEPTH);
    }

    #[test]
    fn axial_shadings_and_shading_patterns_emit_gradients() {
        let shading = "<< /ShadingType 2 /ColorSpace /DeviceRGB /Coords [0 0 100 0] /Function << /FunctionType 2 /Domain [0 1] /C0 [1 0 0] /C1 [0 0 1] /N 1 >> /Extend [true true] >>";
        let ops = render(&page_pdf(
            &format!(
                "<< /Shading << /Sh0 {shading} >> /Pattern << /P0 << /PatternType 2 /Shading {shading} >> >> >>"
            ),
            "/Sh0 sh /Pattern cs /P0 scn 0 0 50 50 re f",
            &[],
        ));
        assert!(ops.contains(&Op::Gradient(OP_SHADE, 6)));
        assert!(ops.contains(&Op::Gradient(OP_FILL_GRADIENT, 6)));
    }

    #[test]
    fn annotation_appearances_are_drawn_unless_hidden() {
        let appearance = stream_object(
            "/Type /XObject /Subtype /Form /BBox [0 0 10 10]",
            "1 0 0 rg 0 0 10 10 re f",
        );
        let bytes = build(&[
            (1, "<< /Type /Catalog /Pages 2 0 R >>".to_owned()),
            (2, "<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_owned()),
            (
                3,
                "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] /Annots [5 0 R 6 0 R] >>"
                    .to_owned(),
            ),
            (
                5,
                "<< /Subtype /Square /Rect [20 20 40 60] /AP << /N 7 0 R >> >>".to_owned(),
            ),
            (
                6,
                "<< /Subtype /Square /F 2 /Rect [0 0 10 10] /AP << /N 7 0 R >> >>".to_owned(),
            ),
            (7, appearance),
        ]);
        let ops = render(&bytes);
        assert!(balanced(&ops));
        assert_eq!(
            ops.iter()
                .filter(|op| **op == Op::FillColor([255, 0, 0, 255]))
                .count(),
            1
        );
        assert!(ops.contains(&Op::Transform([2.0, 0.0, 0.0, 4.0, 20.0, 20.0])));
    }

    #[test]
    fn hostile_content_never_panics_and_respects_the_content_budget() {
        let mut garbage = String::new();
        for index in 0..2000_u32 {
            let token = [
                "q", "Q", "cm", "re", "f", "BT", "Tj", "(", "[", "<<", "1e999", "-", "Do", "sh",
                "W", "n", "BI", "ID",
            ][usize::try_from(index.wrapping_mul(7919).rem_euclid(18)).unwrap()];
            garbage.push_str(token);
            garbage.push(' ');
        }
        let ops = render(&page_pdf("<< >>", &garbage, &[]));
        assert!(balanced(&ops));
        let tight = Limits {
            max_decoded_stream_bytes: 16,
            ..Limits::default()
        };
        let truncated = render_one(
            &page_pdf("<< >>", "0 0 1 rg 0 0 10 10 re f 0 0 10 10 re f", &[]),
            &tight,
        );
        assert!(balanced(&truncated));
        assert!(!truncated.contains(&Op::Fill(RULE_NONZERO)));
        let _invalid = render_pages(
            b"%PDF-1.7 garbage",
            PageRequest::Indexes(None),
            1.0,
            &Limits::default(),
        )
        .unwrap_err();
        let _scale = render_pages(
            &page_pdf("<< >>", "", &[]),
            PageRequest::Indexes(None),
            0.0,
            &Limits::default(),
        )
        .unwrap_err();
        let _range = render_pages(
            &page_pdf("<< >>", "", &[]),
            PageRequest::Indexes(Some(&[3])),
            1.0,
            &Limits::default(),
        )
        .unwrap_err();
    }

    #[test]
    fn page_view_intersects_crop_and_media_boxes() {
        let bytes = include_bytes!("../tests/fixtures/pdf/rotated-cropped.pdf");
        let pages =
            render_pages(bytes, PageRequest::Indexes(None), 1.0, &Limits::default()).unwrap();
        assert_eq!(pages.len(), 2);
        for rendered in &pages {
            let [x0, y0, x1, y1] = rendered.view;
            assert!(x1 > x0 && y1 > y0);
        }
        assert!(pages.iter().any(|rendered| rendered.rotate != 0_i32));
    }

    fn catalog_pdf(
        catalog: &str,
        resources: &str,
        content: &str,
        extra: &[(u32, String)],
    ) -> Vec<u8> {
        let mut objects = vec![
            (1, format!("<< /Type /Catalog /Pages 2 0 R {catalog} >>")),
            (2, "<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_owned()),
            (
                3,
                format!(
                    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] /Contents 4 0 R /Resources {resources} >>"
                ),
            ),
            (4, stream_object("", content)),
        ];
        objects.extend_from_slice(extra);
        build(&objects)
    }

    #[test]
    fn stencil_masks_apply_the_fill_alpha_once() {
        let pages = render_pages(
            &page_pdf(
                "<< /ExtGState << /G0 << /ca 0.5 >> >> >>",
                "q /G0 gs 1 0 0 rg 8 0 0 1 0 0 cm BI /W 8 /H 1 /IM true /F /AHx ID 0F> EI Q",
                &[],
            ),
            PageRequest::Indexes(None),
            1.0,
            &Limits::default(),
        )
        .unwrap();
        let ops = decode(&pages[0].list);
        assert!(ops.contains(&Op::ImageMeta(0, 128)), "{ops:?}");
        let alphas: Vec<u8> = pages[0].list.blobs[0]
            .chunks(4)
            .map(|pixel| pixel[3])
            .collect();
        assert_eq!(alphas, vec![255, 255, 255, 255, 0, 0, 0, 0]);
        assert_eq!(&pages[0].list.blobs[0][..3], &[255, 0, 0]);
    }

    #[test]
    fn image_interpolation_is_carried_to_the_display_list() {
        let ops = render(&page_pdf(
            "<< >>",
            "q 50 0 0 50 0 0 cm BI /W 2 /H 1 /CS /G /BPC 8 /I true /F /AHx ID 00ff> EI Q q 50 0 0 50 60 0 cm BI /W 2 /H 1 /CS /G /BPC 8 /F /AHx ID ff00> EI Q",
            &[],
        ));
        let metas: Vec<&Op> = ops
            .iter()
            .filter(|op| matches!(op, Op::ImageMeta(..)))
            .collect();
        assert_eq!(metas, vec![&Op::ImageMeta(8, 255), &Op::ImageMeta(0, 255)]);
    }

    fn optional_content_page(config: &str) -> Vec<Op> {
        let form = stream_object(
            "/Type /XObject /Subtype /Form /BBox [0 0 50 50] /OC 5 0 R",
            "1 1 0 rg 0 0 10 10 re f",
        );
        render(&catalog_pdf(
            &format!("/OCProperties << /OCGs [5 0 R 6 0 R] /D {config} >>"),
            "<< /Properties << /Off 5 0 R /On 6 0 R /Both 7 0 R /Either 8 0 R >> /XObject << /Fm0 9 0 R >> >>",
            "/OC /Off BDC 1 0 0 rg 0 0 10 10 re f EMC /OC /On BDC 0 1 0 rg 0 0 10 10 re f EMC /OC /Both BDC 0 0 1 rg 0 0 10 10 re f EMC /OC /Either BDC 0 1 1 rg 0 0 10 10 re f EMC /Fm0 Do /Span BMC 1 0 1 rg 0 0 10 10 re f EMC",
            &[
                (5, "<< /Type /OCG /Name (Off) >>".to_owned()),
                (6, "<< /Type /OCG /Name (On) >>".to_owned()),
                (
                    7,
                    "<< /Type /OCMD /OCGs [5 0 R 6 0 R] /P /AllOn >>".to_owned(),
                ),
                (
                    8,
                    "<< /Type /OCMD /VE [/Or 5 0 R [/Not 5 0 R]] >>".to_owned(),
                ),
                (9, form),
            ],
        ))
    }

    #[test]
    fn optional_content_that_is_off_is_not_painted() {
        for config in ["<< /OFF [5 0 R] >>", "<< /BaseState /OFF /ON [6 0 R] >>"] {
            let ops = optional_content_page(config);
            assert!(balanced(&ops));
            let fills: Vec<&Op> = ops
                .iter()
                .filter(|op| matches!(op, Op::FillColor(..)))
                .collect();
            assert_eq!(
                fills,
                vec![
                    &Op::FillColor([0, 255, 0, 255]),
                    &Op::FillColor([0, 255, 255, 255]),
                    &Op::FillColor([255, 0, 255, 255]),
                ],
                "{config}"
            );
        }
        let plain = render(&page_pdf(
            "<< /Properties << /Off 5 0 R >> >>",
            "/OC /Off BDC 1 0 0 rg 0 0 10 10 re f EMC",
            &[(5, "<< /Type /OCG /Name (Off) >>".to_owned())],
        ));
        assert!(plain.contains(&Op::FillColor([255, 0, 0, 255])));
    }

    #[test]
    fn clip_render_modes_with_standard_fonts_clip_to_glyph_boxes() {
        let ops = render(&document(
            &[page(
                "BT /F1 12 Tf 7 Tr 10 10 Td (AB) Tj ET 0 0 1 rg 0 0 100 100 re f".to_owned(),
            )],
            &[],
        ));
        let boxes = ops
            .iter()
            .filter(|op| matches!(op, Op::Glyph(GLYPH_CLIP, _)))
            .count();
        assert_eq!(boxes, 2);
        assert!(
            ops.iter()
                .any(|op| matches!(op, Op::GlyphDefine(_, verbs) if *verbs == 5))
        );
        let clip = ops.iter().position(|op| *op == Op::TextClip).unwrap();
        let fill = ops
            .iter()
            .position(|op| *op == Op::Fill(RULE_NONZERO))
            .unwrap();
        assert!(clip < fill);
        assert!(!ops.iter().any(|op| matches!(op, Op::Text(..))));
    }

    #[test]
    fn type3_fan_out_is_bounded_by_the_operator_budget() {
        let fan =
            |next: char| format!("0 0 d0 BT /T 1 Tf ({}) Tj ET", next.to_string().repeat(200));
        let bytes = page_pdf(
            "<< /Font << /T 5 0 R >> >>",
            "BT /T 10 Tf 10 10 Td (a) Tj ET",
            &[
                (
                    5,
                    "<< /Type /Font /Subtype /Type3 /FontBBox [0 0 1000 1000] /FontMatrix [0.001 0 0 0.001 0 0] /CharProcs << /a 6 0 R /b 7 0 R /c 8 0 R /d 9 0 R >> /Encoding << /Type /Encoding /Differences [97 /a /b /c /d] >> /FirstChar 97 /LastChar 100 /Widths [1000 1000 1000 1000] /Resources << /Font << /T 5 0 R >> >> >>".to_owned(),
                ),
                (6, stream_object("", &fan('b'))),
                (7, stream_object("", &fan('c'))),
                (8, stream_object("", &fan('d'))),
                (9, stream_object("", "")),
            ],
        );
        let limit = 50_000;
        let mut session = RenderSession::default();
        let pages = render_document(
            &bytes,
            &PageSelection {
                operator_limit: limit,
                page_indexes: PageRequest::Indexes(None),
                scale: 1.0,
            },
            &Limits::default(),
            &mut session,
        )
        .unwrap();
        let ops = decode(&pages[0].list);
        assert!(balanced(&ops));
        assert!(pages[0].list.truncated);
        let saves = ops.iter().filter(|op| **op == Op::Save).count();
        assert!(saves > 1000, "{saves}");
        assert!(saves <= limit, "{saves}");
    }

    #[test]
    fn form_streams_and_colour_spaces_are_decoded_once_per_document() {
        let form = stream_object(
            "/Type /XObject /Subtype /Form /BBox [0 0 50 50]",
            "/CS0 cs 1 scn 0 0 10 10 re f",
        );
        let resources = "<< /ColorSpace << /CS0 6 0 R >> /XObject << /Fm0 5 0 R >> >>";
        let bytes = build(&[
            (1, "<< /Type /Catalog /Pages 2 0 R >>".to_owned()),
            (2, "<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>".to_owned()),
            (
                3,
                format!("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] /Contents 7 0 R /Resources {resources} >>"),
            ),
            (
                4,
                format!("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] /Contents 7 0 R /Resources {resources} >>"),
            ),
            (5, form),
            (
                6,
                "[/Separation /Spot /DeviceCMYK << /FunctionType 2 /Domain [0 1] /C0 [0 0 0 0] /C1 [1 0 0 0] /N 1 >>]".to_owned(),
            ),
            (7, stream_object("", "/Fm0 Do /Fm0 Do")),
        ]);
        let mut session = RenderSession::default();
        let pages = render_document(
            &bytes,
            &PageSelection {
                operator_limit: MAX_OPERATORS,
                page_indexes: PageRequest::Indexes(None),
                scale: 1.0,
            },
            &Limits::default(),
            &mut session,
        )
        .unwrap();
        assert_eq!(pages.len(), 2);
        let form_ref = ObjRef {
            number: 5,
            generation: 0,
        };
        let space_ref = ObjRef {
            number: 6,
            generation: 0,
        };
        assert_eq!(session.streams.len(), 1);
        assert!(session.streams.contains_key(&form_ref));
        assert!(session.spaces.contains_key(&space_ref));
        for page in &pages {
            let ops = decode(&page.list);
            assert_eq!(
                ops.iter()
                    .filter(|op| **op == Op::FillColor([0, 255, 255, 255]))
                    .count(),
                2
            );
        }
    }

    #[test]
    fn unfiltered_inline_image_renders_exact_pixels() {
        let mut content = b"q 20 0 0 20 10 10 cm BI /W 2 /H 2 /BPC 8 /CS /RGB ID ".to_vec();
        content.extend_from_slice(&[255, 0, 0, 0, 255, 0, 0, 0, 255, 128, 64, 32]);
        content.extend_from_slice(b" EI Q");
        let content_len = content.len();
        let mut stream_body = format!("<< /Length {content_len} >>\nstream\n").into_bytes();
        stream_body.extend_from_slice(&content);
        stream_body.extend_from_slice(b"\nendstream");
        let mut pdf = b"%PDF-1.7\n".to_vec();
        let objects: Vec<Vec<u8>> = vec![
            b"<< /Type /Catalog /Pages 2 0 R >>".to_vec(),
            b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_vec(),
            b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] /Contents 4 0 R >>".to_vec(),
            stream_body,
        ];
        let mut offsets = Vec::with_capacity(objects.len());
        for (index, body) in objects.iter().enumerate() {
            offsets.push(pdf.len());
            pdf.extend_from_slice(format!("{} 0 obj\n", index + 1).as_bytes());
            pdf.extend_from_slice(body);
            pdf.extend_from_slice(b"\nendobj\n");
        }
        let xref = pdf.len();
        pdf.extend_from_slice(
            format!("xref\n0 {}\n0000000000 65535 f \n", objects.len() + 1).as_bytes(),
        );
        for offset in offsets {
            pdf.extend_from_slice(format!("{offset:010} 00000 n \n").as_bytes());
        }
        pdf.extend_from_slice(
            format!(
                "trailer\n<< /Size {} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n",
                objects.len() + 1
            )
            .as_bytes(),
        );
        let pages =
            render_pages(&pdf, PageRequest::Indexes(None), 1.0, &Limits::default()).unwrap();
        assert_eq!(pages.len(), 1);
        let ops = decode(&pages[0].list);
        assert!(ops.contains(&Op::Image(false, 0, 2, 2)));
        assert_eq!(
            pages[0].list.blobs[0],
            vec![
                255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 128, 64, 32, 255
            ]
        );
    }
}
