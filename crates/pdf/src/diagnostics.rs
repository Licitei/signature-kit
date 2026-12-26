use crate::display::Visibility;
use crate::document::{Document, Page, PageRequest, borrow_pages};
use crate::failure::{Failure, Outcome};
use crate::inspection::Limits;
use crate::text::{Session, scan_page};

const SAME_LINE: f64 = 0.1;
const WORD_GAP: f64 = 0.5;

type Rect = [f64; 4];

#[derive(Clone, Copy)]
pub(crate) enum GlyphSource {
    ActualText,
    Font,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[expect(
    clippy::exhaustive_enums,
    reason = "the internal ABI shares these variants with the WASM crate"
)]
pub enum TextLayer {
    None,
    Usable,
    Weak,
}

#[derive(Debug)]
#[expect(
    clippy::module_name_repetitions,
    reason = "the internal ABI retains the existing PDF operation names"
)]
pub struct PageDiagnostics {
    pub glyphs: u32,
    pub image_count: u32,
    pub page_index: u32,
    pub text_layer: TextLayer,
    pub unmapped: u32,
    pub usable_chars: u32,
}

#[derive(Default)]
struct Trace {
    areas: Vec<Rect>,
}

impl Trace {
    fn glyph(&mut self, bounds: Rect) {
        let [left, bottom, right, top] = bounds;
        let (width, height) = (right - left, top - bottom);
        if let Some([x0, y0, x1, y1]) = self.areas.last_mut() {
            let close = |from: f64, to: f64, size: f64| (from - to).abs() <= size * SAME_LINE;
            if close(*y0, bottom, height) && close(*y1, top, height) {
                let gap = height * WORD_GAP;
                if left <= *x1 + gap && right >= *x0 - gap {
                    *x0 = x0.min(left);
                    *x1 = x1.max(right);
                    return;
                }
            } else if close(*x0, left, width) && close(*x1, right, width) {
                let gap = width * WORD_GAP;
                if bottom <= *y1 + gap && top >= *y0 - gap {
                    *y0 = y0.min(bottom);
                    *y1 = y1.max(top);
                    return;
                }
            }
        }
        self.areas.push([left, bottom, right, top]);
    }
}

pub(crate) struct PageScan {
    crop: Rect,
    filled_curves: u32,
    glyphs: u32,
    image_count: u32,
    largest_image_fraction: f64,
    nonblank: bool,
    trace: Option<Trace>,
    unmapped: u32,
    usable_chars: u32,
    visible_chars: u32,
}

impl PageScan {
    pub(crate) const fn filled_curves(&mut self, curves: u32) {
        self.filled_curves = self.filled_curves.saturating_add(curves);
    }

    fn finish(self, index: usize) -> Outcome<PageDiagnostics> {
        let page_index = u32::try_from(index)
            .map_err(|_conversion| Failure::limit("page index exceeds 32-bit limit"))?;
        let text_layer = if !self.nonblank && self.unmapped == 0 {
            TextLayer::None
        } else if self.usable_chars == 0
            || self.unmapped >= self.glyphs.div_ceil(5)
            || self.usable_chars < 128
                && (self.visible_chars == 0
                    || self.largest_image_fraction >= 0.5_f64
                    || self.filled_curves >= 1024)
        {
            TextLayer::Weak
        } else {
            TextLayer::Usable
        };
        Ok(PageDiagnostics {
            page_index,
            text_layer,
            glyphs: self.glyphs,
            usable_chars: self.usable_chars,
            unmapped: self.unmapped,
            image_count: self.image_count,
        })
    }

    pub(crate) fn glyph(
        &mut self,
        extracted: &str,
        source: GlyphSource,
        bounds: Option<Rect>,
        visibility: Visibility,
    ) {
        self.glyphs = self.glyphs.saturating_add(1);
        let invisible = matches!(visibility, Visibility::Hidden);
        let mut unmapped = matches!(source, GlyphSource::Font) && extracted.is_empty();
        if let Some(trace) = &mut self.trace
            && let Some(rect) = bounds
            && !(matches!(source, GlyphSource::Font) && blank(extracted))
        {
            trace.glyph(rect);
        }
        let on_page = bounds.is_some_and(|rect| area(rect, self.crop) > 0.0_f64);
        for ch in extracted.chars() {
            let unknown = unmapped_character(ch);
            unmapped |= unknown;
            if !ch.is_whitespace() && !unknown {
                self.nonblank = true;
                self.usable_chars = self.usable_chars.saturating_add(u32::from(on_page));
                self.visible_chars = self
                    .visible_chars
                    .saturating_add(u32::from(on_page && !invisible));
            }
        }
        self.unmapped = self.unmapped.saturating_add(u32::from(unmapped));
    }

    pub(crate) fn image(&mut self, bounds: Rect, clip: Option<Rect>) {
        let clipped = clip.map_or(bounds, |rect| intersection(bounds, rect));
        let footprint = area(clipped, self.crop);
        if footprint <= 0.0_f64 {
            return;
        }
        self.image_count = self.image_count.saturating_add(1);
        let page_area = area(self.crop, self.crop);
        if page_area > 0.0_f64 {
            self.largest_image_fraction = self.largest_image_fraction.max(footprint / page_area);
        }
    }

    pub(crate) fn into_areas(self) -> Vec<Rect> {
        self.trace.map(|trace| trace.areas).unwrap_or_default()
    }

    pub(crate) fn missing_font(&mut self, bytes: usize) {
        if let Some(trace) = &mut self.trace
            && bytes > 0
        {
            trace.areas.push(self.crop);
        }
        let count = u32::try_from(bytes).unwrap_or(u32::MAX);
        self.glyphs = self.glyphs.saturating_add(count);
        self.unmapped = self.unmapped.saturating_add(count);
    }

    const fn new(crop: Rect) -> Self {
        Self {
            crop,
            glyphs: 0,
            nonblank: false,
            trace: None,
            usable_chars: 0,
            visible_chars: 0,
            unmapped: 0,
            image_count: 0,
            largest_image_fraction: 0.0_f64,
            filled_curves: 0,
        }
    }

    pub(crate) const fn traces(&self) -> bool {
        self.trace.is_some()
    }

    pub(crate) fn tracing(crop: Rect) -> Self {
        Self {
            trace: Some(Trace::default()),
            ..Self::new(crop)
        }
    }
}

pub(crate) const fn intersection([x0, y0, x1, y1]: Rect, [a0, b0, a1, b1]: Rect) -> Rect {
    [x0.max(a0), y0.max(b0), x1.min(a1), y1.min(b1)]
}

const fn area(bounds: Rect, crop: Rect) -> f64 {
    let [left, bottom, right, top] = intersection(bounds, crop);
    let coverage = (right - left).max(0.0_f64) * (top - bottom).max(0.0_f64);
    if coverage.is_finite() {
        coverage
    } else {
        0.0_f64
    }
}

fn blank(text: &str) -> bool {
    !text.is_empty()
        && text
            .chars()
            .all(|ch| ch.is_whitespace() || matches!(ch, '_' | '.' | '\u{b7}' | '\u{2026}'))
}

fn unmapped_character(ch: char) -> bool {
    ch == char::REPLACEMENT_CHARACTER
        || ch.is_control() && !ch.is_whitespace()
        || matches!(
            u32::from(ch),
            0xe000..=0xf8ff | 0xf0000..=0xffffd | 0x0010_0000..=0x0010_fffd
        )
}

#[expect(
    clippy::module_name_repetitions,
    reason = "the internal ABI retains the existing PDF operation names"
)]
pub fn document_diagnostics(
    bytes: &[u8],
    selection: PageRequest<&[u32]>,
    limits: &Limits,
) -> Outcome<Vec<PageDiagnostics>> {
    let document = Document::open(bytes, limits)?;
    let pages = document.selected_page_entries(selection)?;
    opened_diagnostics(&document, &borrow_pages(&pages), limits)
}

#[inline(never)]
#[expect(
    clippy::module_name_repetitions,
    reason = "the internal ABI retains the existing PDF operation names"
)]
pub fn opened_diagnostics(
    document: &Document<'_>,
    selected: &[(usize, &Page)],
    limits: &Limits,
) -> Outcome<Vec<PageDiagnostics>> {
    let mut session = Session::default();
    let mut diagnostics = Vec::with_capacity(selected.len());
    for &(index, page) in selected {
        let mut scan = PageScan::new(page.info.crop_box);
        scan_page(document, page, limits, &mut session, &mut scan)?;
        diagnostics.push(scan.finish(index)?);
    }
    Ok(diagnostics)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_pdf::{document, page, text};

    #[test]
    fn distinguishes_native_text_blank_pages_and_missing_fonts() {
        let bytes = document(
            &[
                page(text(30.0, 700.0, 12.0, "Native text")),
                page(String::new()),
                page("BT /Missing 12 Tf 30 700 Td (Unknown) Tj ET".to_owned()),
            ],
            &[],
        );
        let diagnostics =
            document_diagnostics(&bytes, PageRequest::Indexes(None), &Limits::default()).unwrap();
        assert_eq!(diagnostics[0].text_layer, TextLayer::Usable);
        assert_eq!(diagnostics[0].usable_chars, 10);
        assert_eq!(diagnostics[1].text_layer, TextLayer::None);
        assert_eq!(diagnostics[2].text_layer, TextLayer::Weak);
        assert_eq!(diagnostics[2].unmapped, 7);
    }

    #[test]
    fn distinguishes_inline_image_with_sparse_text_from_native_text() {
        let picture = "q 590 0 0 790 0 0 cm BI /W 1 /H 1 /CS /G /BPC 8 ID X EI Q";
        let bytes = document(
            &[
                page(picture.to_owned()),
                page(format!("{picture}\n{}", text(50.0, 35.0, 10.0, "Stamp"))),
            ],
            &[],
        );
        let diagnostics =
            document_diagnostics(&bytes, PageRequest::Indexes(None), &Limits::default()).unwrap();
        assert_eq!(diagnostics[0].text_layer, TextLayer::None);
        assert_eq!(diagnostics[1].text_layer, TextLayer::Weak);
        assert_eq!(diagnostics[0].image_count, 1);
        assert_eq!(diagnostics[1].image_count, 1);
    }

    #[test]
    fn substantial_hidden_text_only_counts_inside_the_crop_box() {
        let phrase = "Mapped searchable content ".repeat(10);
        let group = format!("3 Tr\n{}", text(30.0, 700.0, 1.0, &phrase));
        let off_page = text(30.0, 1000.0, 1.0, &phrase);
        let bytes = document(&[page(group), page(off_page)], &[]);
        let diagnostics =
            document_diagnostics(&bytes, PageRequest::Indexes(None), &Limits::default()).unwrap();
        assert_eq!(diagnostics[0].text_layer, TextLayer::Usable);
        assert_eq!(diagnostics[1].text_layer, TextLayer::Weak);
        assert_eq!(diagnostics[1].usable_chars, 0);
    }
}
