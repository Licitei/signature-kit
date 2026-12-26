use alloc::rc::Rc;
use core::cell::Cell;

use crate::diagnostics::{PageScan, intersection};
use crate::display::{Matrix, multiply};
use crate::document::{Document, Page};
use crate::inspection::{Limits, text_limits};
use crate::object::{Dict, Object, Resolver as _, Stream};
use crate::text::{Capture, Session, interpret_content, matrix_from, transformed_bounds};
use crate::write::push_matrix;

const IDENTITY: Matrix = [1.0, 0.0, 0.0, 1.0, 0.0, 0.0];
pub(super) const NOWHERE: Bounds = [
    f64::INFINITY,
    f64::INFINITY,
    f64::NEG_INFINITY,
    f64::NEG_INFINITY,
];
const EVERYWHERE: Bounds = [
    f64::NEG_INFINITY,
    f64::NEG_INFINITY,
    f64::INFINITY,
    f64::INFINITY,
];
const NO_ROTATE: i64 = 1 << 4;
const MAX_FIELD_DEPTH: usize = 32;
const MAX_WORK: usize = 48 * 1024 * 1024;
const FAR: f64 = 1e6;
const ICON: f64 = 24.0;
const TEXT_MARGIN: f64 = 0.1;

type Bounds = [f64; 4];

#[derive(Debug, Default)]
pub(super) struct Work(Cell<usize>);

impl Work {
    fn exhaust(&self) {
        self.0.set(usize::MAX);
    }

    pub(super) const fn exhausted(&self) -> bool {
        self.0.get() > MAX_WORK
    }

    pub(super) fn spend(&self, amount: usize) -> bool {
        self.0.set(self.0.get().saturating_add(amount));
        !self.exhausted()
    }
}

enum Appearance {
    Missing,
    Shown(Rc<Object>),
    Unresolved,
}

impl Appearance {
    fn read(document: &Document<'_>, annotation: &Dict) -> Self {
        let Some(value) = annotation.get(b"AP") else {
            return Self::Missing;
        };
        let Ok(appearance) = document.follow(value) else {
            return Self::Unresolved;
        };
        let Some(entry) = appearance.as_dict().and_then(|dict| dict.get(b"N")) else {
            return Self::Missing;
        };
        let Ok(normal) = document.follow(entry) else {
            return Self::Unresolved;
        };
        match &*normal {
            Object::Null => Self::Missing,
            Object::Stream(_) => Self::Shown(normal),
            Object::Dict(states) => document
                .follow_key(annotation, b"AS")
                .and_then(|state| document.follow_key(states, state.as_name()?))
                .filter(|shown| matches!(&**shown, Object::Stream(_)))
                .map_or(Self::Unresolved, Self::Shown),
            Object::Array(_)
            | Object::Bool(_)
            | Object::Integer(_)
            | Object::Name(_)
            | Object::Real(_)
            | Object::Ref(_)
            | Object::String(_) => Self::Unresolved,
        }
    }
}

pub(super) struct Reader<'doc, 'data> {
    pub document: &'doc Document<'data>,
    pub session: &'doc mut Session,
    pub work: &'doc Work,
}

impl Reader<'_, '_> {
    pub(super) fn annotation_text(&mut self, page: &Page, annotation: &Dict) -> Vec<Bounds> {
        let Some(rect) = annotation_rect(self.document, annotation).filter(|area| solid(*area))
        else {
            return Vec::new();
        };
        let areas = match Appearance::read(self.document, annotation) {
            Appearance::Shown(shown) => shown
                .as_stream()
                .map_or_else(Vec::new, |stream| self.appearance_text(page, stream, rect)),
            Appearance::Missing | Appearance::Unresolved => {
                if states_text(self.document, annotation) {
                    vec![rect]
                } else {
                    Vec::new()
                }
            }
        };
        areas
            .into_iter()
            .map(|area| {
                let upright = upright_area(self.document, page, annotation, rect, area);
                joined(area, upright)
            })
            .collect()
    }

    fn appearance_text(&mut self, page: &Page, stream: &Stream, rect: Bounds) -> Vec<Bounds> {
        let Ok(data) = self.document.stream_data(stream) else {
            self.work.exhaust();
            return Vec::new();
        };
        let Some(matrix) = appearance_matrix(self.document, stream, rect) else {
            return Vec::new();
        };
        let mut content = Vec::new();
        push_matrix(&mut content, matrix);
        content.extend_from_slice(&data);
        let mut placed = page.clone();
        if let Some(resources) = self.document.follow_key(&stream.dict, b"Resources") {
            placed.resources = resources;
        }
        placed.resources_ref = None;
        placed.info.crop_box = rect;
        self.text(&placed, &content)
            .into_iter()
            .map(|area| intersection(area, rect))
            .filter(|area| touches(*area, *area))
            .collect()
    }

    pub(super) fn page_text(&mut self, page: &Page) -> Vec<Bounds> {
        let Ok(content) = self.document.content(page) else {
            self.work.exhaust();
            return Vec::new();
        };
        self.text(page, &content)
    }

    fn text(&mut self, page: &Page, content: &[u8]) -> Vec<Bounds> {
        let capture = Capture {
            structure: true,
            ..Capture::default()
        };
        let limits = Limits {
            max_decoded_stream_bytes: MAX_WORK.saturating_sub(self.work.0.get()),
            ..text_limits()
        };
        let mut scan = PageScan::tracing(page.info.crop_box);
        let read = interpret_content(
            self.document,
            page,
            &limits,
            capture,
            self.session,
            Some(&mut scan),
            content,
        );
        match read {
            Ok(found) if self.work.spend(found.bytes) => scan.into_areas(),
            Ok(_) | Err(_) => {
                self.work.exhaust();
                Vec::new()
            }
        }
    }
}

fn annotation_rect(document: &Document<'_>, annotation: &Dict) -> Option<Bounds> {
    let value = document.follow_key(annotation, b"Rect")?;
    if value.as_array()?.len() != 4 {
        return None;
    }
    let bounds = document.rect(&value).ok()??;
    bounds.iter().all(|edge| edge.abs() < FAR).then_some(bounds)
}

fn appearance_matrix(
    document: &Document<'_>,
    stream: &Stream,
    [left, bottom, right, top]: Bounds,
) -> Option<Matrix> {
    let matrix = match stream.dict.get(b"Matrix") {
        Some(_) => matrix_from(document.follow_key(&stream.dict, b"Matrix").as_deref())?,
        None => IDENTITY,
    };
    let [x0, y0, x1, y1] = document
        .rect(stream.dict.get(b"BBox")?)
        .ok()?
        .map(|[a, b, c, d]| transformed_bounds(&matrix, a, b, c, d))?;
    if x1 <= x0 || y1 <= y0 {
        return None;
    }
    let (sx, sy) = ((right - left) / (x1 - x0), (top - bottom) / (y1 - y0));
    let placed = [sx, 0.0_f64, 0.0_f64, sy, left - x0 * sx, bottom - y0 * sy];
    Some(multiply(&matrix, &placed))
}

fn border_width(document: &Document<'_>, annotation: &Dict) -> f64 {
    let style = document.follow_key(annotation, b"BS");
    let written = style
        .as_ref()
        .and_then(|found| document.follow_key(found.as_dict()?, b"W")?.as_number());
    let border = document.follow_key(annotation, b"Border");
    let listed = border.as_ref().and_then(|found| found.as_array()?.get(2));
    written
        .or_else(|| {
            let width = listed.map(|item| document.follow(item).ok()?.as_number());
            width.map(|number| number.unwrap_or(f64::MAX))
        })
        .map_or(1.0_f64, f64::abs)
}

pub(super) fn covers(area: Bounds, [left, bottom, right, top]: Bounds) -> bool {
    let margin = (right - left).min(top - bottom).max(0.0_f64) * TEXT_MARGIN;
    touches(
        area,
        [left + margin, bottom + margin, right - margin, top - margin],
    )
}

pub(super) fn draws_nothing(document: &Document<'_>, annotation: &Dict) -> bool {
    annotation_rect(document, annotation).is_some_and(|rect| !solid(rect))
        || match Appearance::read(document, annotation) {
            Appearance::Missing => true,
            Appearance::Shown(shown) => shown.as_stream().is_some_and(|stream| {
                document
                    .stream_data(stream)
                    .is_ok_and(|data| data.iter().all(u8::is_ascii_whitespace))
            }),
            Appearance::Unresolved => false,
        }
}

pub(super) fn painted_area(
    document: &Document<'_>,
    page: &Page,
    annotation: &Dict,
) -> Option<Bounds> {
    let kind = annotation.name(b"Subtype");
    let appearance = Appearance::read(document, annotation);
    let shown = matches!(appearance, Appearance::Shown(_));
    let icon = !shown && matches!(kind, Some(b"FileAttachment" | b"Text"));
    let known = shown || icon || matches!(kind, Some(b"Link" | b"Widget"));
    if kind == Some(b"Popup") && matches!(appearance, Appearance::Missing) {
        return None;
    }
    let Some(rect) = annotation_rect(document, annotation).filter(|_| known) else {
        return Some(EVERYWHERE);
    };
    let border = if icon || kind == Some(b"Link") {
        border_width(document, annotation)
    } else {
        0.0_f64
    };
    let [left, bottom, right, top] = rect;
    let (mut across, mut along) = (border, border);
    if icon {
        across = across.max(ICON - (right - left));
        along = along.max(ICON - (top - bottom));
    }
    let area = [left - across, bottom - along, right + across, top + along];
    solid(area).then(|| joined(area, upright_area(document, page, annotation, rect, area)))
}

fn upright_area(
    document: &Document<'_>,
    page: &Page,
    annotation: &Dict,
    [left, _, _, top]: Bounds,
    area: Bounds,
) -> Bounds {
    let upright = annotation.name(b"Subtype") == Some(b"Text")
        || document
            .follow_key(annotation, b"F")
            .is_some_and(|flags| flags.as_integer().is_none_or(|bits| bits & NO_ROTATE != 0));
    let turned = if upright { page.info.rotate } else { 0_i32 };
    let (x0, y0, x1, y1) = (area[0] - left, area[1] - top, area[2] - left, area[3] - top);
    let [west, south, east, north] = match turned.rem_euclid(360_i32) {
        90_i32 => [-y1, x0, -y0, x1],
        180_i32 => [-x1, -y1, -x0, -y0],
        270_i32 => [y0, -x1, y1, -x0],
        _ => [x0, y0, x1, y1],
    };
    [left + west, top + south, left + east, top + north]
}

fn states_text(document: &Document<'_>, annotation: &Dict) -> bool {
    let holds = |dict: &Dict, key: &[u8]| {
        document
            .follow_key(dict, key)
            .is_some_and(|value| value.as_string().is_some_and(|text| !text.is_empty()))
    };
    match annotation.name(b"Subtype") {
        Some(b"FreeText" | b"Stamp") => holds(annotation, b"Contents"),
        Some(b"Widget") => {
            let mut field = Rc::new(Object::Dict(annotation.clone()));
            for _ in 0..MAX_FIELD_DEPTH {
                let Some(dict) = field.as_dict() else {
                    return false;
                };
                if dict.get(b"V").is_some() {
                    return holds(dict, b"V");
                }
                let Some(parent) = document.follow_key(dict, b"Parent") else {
                    return false;
                };
                field = parent;
            }
            false
        }
        _ => false,
    }
}

const fn joined([left, bottom, right, top]: Bounds, [x0, y0, x1, y1]: Bounds) -> Bounds {
    [left.min(x0), bottom.min(y0), right.max(x1), top.max(y1)]
}

const fn solid([left, bottom, right, top]: Bounds) -> bool {
    left < right && bottom < top
}

pub(super) fn touches(first: Bounds, second: Bounds) -> bool {
    let [left, bottom, right, top] = intersection(first, second);
    left <= right && bottom <= top
}
