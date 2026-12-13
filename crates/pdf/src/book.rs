use crate::document::{Document, Page, PageRequest};
use crate::failure::{Failure, Outcome};
use crate::inspection::{Graphics, Limits, LinkInfo};
use crate::layout::{Band, prose_layout, running_key};
use crate::markdown::{
    MdBlock, MdItem, Words, book_blocks, book_furniture, book_seam, document_metrics, render_page,
};
use crate::num::sort_total;
use crate::text::{Capture, Reposition, Session, interpret_content};
use core::ops::Range;

pub(crate) const WINDOW: usize = 128;
const PARAGRAPH_BREAK: &str = "\n\n";

type FurnitureKey = (bool, String);
type Sinks<'callbacks> = (
    &'callbacks mut dyn FnMut(&str) -> Outcome<()>,
    &'callbacks mut dyn FnMut(Phase),
);

#[non_exhaustive]
#[derive(Clone, Copy, Debug)]
pub enum Phase {
    Decode,
    Extract,
    Layout,
    Markdown,
    Open,
    PageTree,
}

struct PageDraft {
    items: Vec<MdItem>,
    links: Vec<LinkInfo>,
}

struct BookPage {
    blocks: Vec<MdBlock>,
    index: usize,
    links: Vec<LinkInfo>,
    prefix: &'static str,
}

struct Book<'callbacks, 'limits> {
    drafts: Vec<PageDraft>,
    furniture: Vec<FurnitureKey>,
    limits: &'limits Limits,
    nonempty: usize,
    observe: &'callbacks mut dyn FnMut(Phase),
    pending: Option<BookPage>,
    requested: Range<usize>,
    session: Session,
    size: usize,
    start: usize,
    write: &'callbacks mut dyn FnMut(&str) -> Outcome<()>,
}

impl Book<'_, '_> {
    fn emit(&mut self, page: &BookPage) -> Outcome<()> {
        if !self.requested.contains(&page.index) || page.blocks.is_empty() {
            return Ok(());
        }
        let markdown = render_page(&page.blocks, &page.links);
        self.size = self
            .size
            .saturating_add(page.prefix.len())
            .saturating_add(markdown.len());
        if self.size > self.limits.max_text_bytes {
            return Err(Failure::limit("book markdown exceeds the size limit"));
        }
        self.nonempty = self.nonempty.saturating_add(1);
        (self.write)(page.prefix)?;
        (self.write)(&markdown)
    }

    fn extract(&mut self, document: &Document<'_>, index: usize, page: &Page) -> Outcome<()> {
        self.phase(Phase::Decode);
        let data = document.transient_content(page)?;
        self.phase(Phase::Extract);
        let capture = Capture {
            graphics: Graphics::Skip,
            reposition: Reposition::Split,
            split_style: true,
            structure: true,
            skip_rulings: true,
        };
        let content = interpret_content(
            document,
            page,
            self.limits,
            capture,
            &mut self.session,
            None,
            &data,
        )?;
        self.phase(Phase::Layout);
        let mut links = Vec::new();
        document.page_links(page, u32::try_from(index).unwrap_or(u32::MAX), &mut links)?;
        self.drafts.push(PageDraft {
            items: prose_layout(&content, page, &links),
            links,
        });
        if self.drafts.len() == WINDOW {
            self.flush_window()?;
        }
        self.phase(Phase::PageTree);
        Ok(())
    }

    fn finish(mut self, count: usize) -> Outcome<(usize, usize)> {
        if self.requested.end != usize::MAX && self.requested.end > count {
            return Err(Failure::request("book page range exceeds page count"));
        }
        if !self.drafts.is_empty() {
            self.flush_window()?;
        }
        self.phase(Phase::Markdown);
        if let Some(page) = self.pending.take() {
            self.emit(&page)?;
        }
        Ok((
            count
                .min(self.requested.end)
                .saturating_sub(self.requested.start),
            self.nonempty,
        ))
    }

    fn flush_window(&mut self) -> Outcome<()> {
        self.phase(Phase::Markdown);
        let found = running_book_keys(&self.drafts);
        let partial = self.drafts.len() < WINDOW;
        for draft in &mut self.drafts {
            draft.items.retain(|item| {
                furniture_key(item).is_none_or(|key| {
                    key.1 != "#"
                        && found.binary_search(&key).is_err()
                        && !(partial && self.furniture.binary_search(&key).is_ok())
                })
            });
        }
        self.furniture = found;
        let slices: Vec<&[MdItem]> = self
            .drafts
            .iter()
            .map(|draft| draft.items.as_slice())
            .collect();
        let metrics = document_metrics(&slices);
        let words = Words::collect(&slices);
        let pages: Vec<BookPage> = self
            .drafts
            .drain(..)
            .enumerate()
            .map(|(ordinal, draft)| BookPage {
                blocks: book_blocks(&draft.items, metrics, &words),
                links: draft.links,
                index: self.start.saturating_add(ordinal),
                prefix: PARAGRAPH_BREAK,
            })
            .collect();
        self.start = self.start.saturating_add(pages.len());
        for mut current in pages {
            if let Some(mut previous) = self.pending.take() {
                if let Some(joiner) = book_seam(&mut previous.blocks, &current.blocks, &words) {
                    current.prefix = joiner;
                }
                self.emit(&previous)?;
            } else if current.index == 0 {
                current.prefix = "";
            }
            self.pending = Some(current);
        }
        Ok(())
    }
    fn new<'callbacks, 'limits>(
        requested: Range<usize>,
        start: usize,
        limits: &'limits Limits,
        write: &'callbacks mut dyn FnMut(&str) -> Outcome<()>,
        observe: &'callbacks mut dyn FnMut(Phase),
    ) -> Book<'callbacks, 'limits> {
        Book {
            drafts: Vec::with_capacity(WINDOW),
            furniture: Vec::new(),
            limits,
            nonempty: 0,
            observe,
            pending: None,
            requested,
            session: Session::default(),
            size: 0,
            start,
            write,
        }
    }
    fn phase(&mut self, phase: Phase) {
        (self.observe)(phase);
    }

    fn resume<'callbacks, 'limits>(
        document: &Document<'_>,
        requested: Range<usize>,
        start: usize,
        limits: &'limits Limits,
        held: &mut Vec<(usize, Page)>,
        sinks: Option<Sinks<'callbacks>>,
    ) -> Outcome<Book<'callbacks, 'limits>> {
        let (write, observe) =
            sinks.ok_or_else(|| Failure::invalid("book sinks were already taken"))?;
        let mut book = Book::new(requested, start, limits, write, observe);
        for (index, page) in held.drain(..) {
            if index >= start {
                book.extract(document, index, &page)?;
            }
        }
        Ok(book)
    }
}

fn furniture_key(item: &MdItem) -> Option<FurnitureKey> {
    let (band, text) = book_furniture(item)?;
    Some((band == Band::Top, running_key(&text)))
}

fn running_book_keys(drafts: &[PageDraft]) -> Vec<FurnitureKey> {
    let mut entries: Vec<(FurnitureKey, usize)> = Vec::new();
    for (index, page) in drafts.iter().enumerate() {
        for key in page.items.iter().filter_map(furniture_key) {
            entries.push((key, index));
        }
    }
    sort_total(&mut entries, &|left, right| {
        left.0.cmp(&right.0).then_with(|| left.1.cmp(&right.1))
    });
    let mut out = Vec::new();
    let mut start = 0_usize;
    while let Some((key, _)) = entries.get(start) {
        let mut end = start.saturating_add(1);
        let mut hits = 1_usize;
        let mut last_page = entries.get(start).map_or(usize::MAX, |entry| entry.1);
        while let Some((next_key, page)) = entries.get(end) {
            if next_key != key {
                break;
            }
            if *page != last_page {
                last_page = *page;
                hits = hits.saturating_add(1);
            }
            end = end.saturating_add(1);
        }
        if hits >= 2 && hits.saturating_mul(2) >= drafts.len() {
            out.push(key.clone());
        }
        start = end;
    }
    out
}

/// Produces Markdown fragments for a zero-based, half-open page range.
/// Fragments from consecutive ranges concatenate directly.
///
/// # Errors
///
/// Returns a PDF failure for invalid ranges, unreadable input, or exceeded limits.
/// The sink can return a failure to stop extraction.
#[expect(
    clippy::missing_inline_in_public_items,
    reason = "the runtime monomorphizes the sink and profiler at assembly"
)]
pub fn write_markdown<Write, Observe>(
    bytes: &[u8],
    range: Option<Range<usize>>,
    limits: &Limits,
    mut write: Write,
    mut observe: Observe,
) -> Outcome<(usize, usize)>
where
    Write: FnMut(&str) -> Outcome<()>,
    Observe: FnMut(Phase),
{
    let end = range
        .as_ref()
        .map(|requested| selection_end(requested, limits))
        .transpose()?;
    let requested = range.unwrap_or(0..usize::MAX);
    let lead = lead_start(requested.start);
    let settle = settle_count(requested.start);
    observe(Phase::Open);
    let document = Document::open(bytes, limits)?;
    observe(Phase::PageTree);
    let mut held: Vec<(usize, Page)> = Vec::new();
    let mut sinks: Option<Sinks<'_>> = Some((&mut write, &mut observe));
    let mut opened = None;
    let count = document.visit_page_range(lead, end, |index, page| {
        if let Some(active) = opened.as_mut() {
            return Book::extract(active, &document, index, &page);
        }
        held.push((index, page));
        if index.saturating_add(1) >= settle {
            opened = Some(Book::resume(
                &document,
                requested.clone(),
                window_start(requested.start, settle),
                limits,
                &mut held,
                sinks.take(),
            )?);
        }
        Ok(())
    })?;
    let book = match opened {
        Some(active) => active,
        None => Book::resume(
            &document,
            requested.clone(),
            window_start(requested.start, count),
            limits,
            &mut held,
            sinks.take(),
        )?,
    };
    book.finish(count)
}

const fn previous_window(start: usize) -> usize {
    start.saturating_sub(1) & !(WINDOW.saturating_sub(1))
}

const fn lead_start(start: usize) -> usize {
    if start.is_multiple_of(WINDOW) {
        previous_window(start)
    } else {
        previous_window(start).saturating_sub(WINDOW)
    }
}

const fn settle_count(start: usize) -> usize {
    if lead_start(start) == previous_window(start) {
        0
    } else {
        previous_window(start).saturating_add(WINDOW)
    }
}

const fn window_start(start: usize, count: usize) -> usize {
    if count >= settle_count(start) {
        previous_window(start)
    } else {
        lead_start(start)
    }
}

fn selection_end(range: &Range<usize>, limits: &Limits) -> Outcome<usize> {
    if range.is_empty() || range.end > limits.max_pages {
        return Err(Failure::request("invalid book page range"));
    }
    Ok((range.end.saturating_add(WINDOW) & !(WINDOW.saturating_sub(1))).min(limits.max_pages))
}

pub(crate) fn write_indexed<Load, Write>(
    document: &Document<'_>,
    range: Range<usize>,
    count: usize,
    limits: &Limits,
    mut load: Load,
    mut write: Write,
) -> Outcome<(usize, usize)>
where
    Load: FnMut(usize) -> Outcome<Page>,
    Write: FnMut(&str) -> Outcome<()>,
{
    let end = selection_end(&range, limits)?.min(count);
    if range.end > count {
        return Err(Failure::request("book page range exceeds page count"));
    }
    let start = window_start(range.start, count);
    let mut observe = |_| {};
    let mut book = Book::new(range, start, limits, &mut write, &mut observe);
    for index in start..end {
        book.extract(document, index, &load(index)?)?;
    }
    book.finish(end)
}

/// Selects the requested pages and the analysis windows needed at both seams.
///
/// # Errors
///
/// Returns a request failure for an empty or oversized range.
#[inline]
pub fn select(range: &Range<usize>, limits: &Limits) -> Outcome<PageRequest<&'static [u32]>> {
    Ok(PageRequest::Span(
        lead_start(range.start),
        selection_end(range, limits)?,
    ))
}

/// Writes the book fragment from the pages selected by [`select`].
///
/// # Errors
///
/// Returns a PDF failure for an incomplete selection, unreadable content, or exceeded limits.
#[expect(
    clippy::missing_inline_in_public_items,
    reason = "the runtime monomorphizes the sink at assembly"
)]
pub fn write_opened<Write>(
    document: &Document<'_>,
    pages: &[(usize, &Page)],
    range: Range<usize>,
    limits: &Limits,
    mut write: Write,
) -> Outcome<(usize, usize)>
where
    Write: FnMut(&str) -> Outcome<()>,
{
    let start = lead_start(range.start);
    let mut observe = |_| {};
    let mut book = Book::new(range, start, limits, &mut write, &mut observe);
    let mut count = start;
    for &(index, page) in pages {
        if index != count {
            return Err(Failure::invalid("book page selection is incomplete"));
        }
        book.extract(document, index, page)?;
        count = count.saturating_add(1);
    }
    book.finish(count)
}

#[cfg(test)]
mod tests {
    use super::{Phase, WINDOW, write_markdown};
    use crate::book_index;
    use crate::inspection::Limits;
    use crate::test_pdf::{document, page, text};
    use core::ops::Range;

    fn sheet(index: usize, total: usize) -> String {
        let mut content = text(72.0, 760.0, 9.0, "The Running Header");
        if index.is_multiple_of(37) {
            content.push_str(&text(72.0, 700.0, 14.0, &format!("Chapter {index}")));
        }
        if index.checked_rem(3) == Some(1) {
            content.push_str(&text(72.0, 674.0, 11.0, "nal to the following page."));
        }
        content.push_str(&text(
            72.0,
            660.0,
            11.0,
            &format!("The record contains entry {index} and continues"),
        ));
        if index.is_multiple_of(3) && index.saturating_add(1) < total {
            content.push_str(&text(72.0, 646.0, 11.0, "with a boundary that sent a sig-"));
        } else {
            content.push_str(&text(72.0, 646.0, 11.0, "and the entry ends here."));
        }
        content.push_str(&text(
            300.0,
            40.0,
            9.0,
            &index.saturating_add(1).to_string(),
        ));
        if index <= total.saturating_sub(1) & !(WINDOW - 1) || index == total.saturating_sub(10) {
            content.push_str(&text(72.0, 28.0, 8.0, "Licensed copy for review"));
        }
        content
    }

    fn book(total: usize) -> Vec<u8> {
        let pages: Vec<_> = (0..total).map(|index| page(sheet(index, total))).collect();
        document(&pages, &[])
    }

    fn markdown(bytes: &[u8], range: Option<Range<usize>>) -> (String, usize) {
        let mut out = String::new();
        let mut decoded = 0_usize;
        let _: (usize, usize) = write_markdown(
            bytes,
            range,
            &Limits::default(),
            |chunk| {
                out.push_str(chunk);
                Ok(())
            },
            |phase| {
                if matches!(phase, Phase::Decode) {
                    decoded = decoded.saturating_add(1);
                }
            },
        )
        .unwrap();
        (out, decoded)
    }

    fn planned(bytes: &[u8], plan: &[u8], range: Range<usize>) -> String {
        let mut out = String::new();
        let _: (usize, usize) =
            book_index::write_markdown(bytes, plan, range, &Limits::default(), |chunk| {
                out.push_str(chunk);
                Ok(())
            })
            .unwrap();
        out
    }

    #[test]
    fn split_ranges_concatenate_to_the_whole_book() {
        let total = 300;
        let bytes = book(total);
        let plan = book_index::prepare(&bytes, &Limits::default()).unwrap();
        let (whole, decoded) = markdown(&bytes, None);
        assert_eq!(decoded, total);
        assert!(whole.contains("signal to the following page."));
        assert!(!whole.contains("The Running Header"));
        assert!(!whole.contains("Licensed copy"));
        let splits: [&[usize]; 9] = [
            &[0, 300],
            &[0, 100, 200, 300],
            &[0, 75, 150, 225, 300],
            &[0, 128, 256, 300],
            &[0, 127, 129, 255, 257, 300],
            &[0, 1, 299, 300],
            &[0, 200, 260, 300],
            &[0, 130, 131, 132, 133, 300],
            &[0, 64, 192, 288, 300],
        ];
        for bounds in splits {
            let mut joined = String::new();
            let mut indexed = String::new();
            for pair in bounds.windows(2) {
                let &[start, end] = pair else {
                    continue;
                };
                let range = start..end;
                joined.push_str(&markdown(&bytes, Some(range.clone())).0);
                indexed.push_str(&planned(&bytes, &plan, range));
            }
            assert_eq!(joined, whole, "split {bounds:?}");
            assert_eq!(indexed, whole, "indexed split {bounds:?}");
        }
    }

    #[test]
    fn full_windows_keep_lines_that_were_furniture_only_in_an_earlier_window() {
        let total = 2 * WINDOW;
        let pages: Vec<_> = (0..total)
            .map(|index| {
                let mut content = sheet(index, total);
                if index < WINDOW || index == WINDOW + 72 {
                    content.push_str(&text(72.0, 28.0, 8.0, "Margin note"));
                }
                page(content)
            })
            .collect();
        let (whole, _) = markdown(&document(&pages, &[]), None);
        assert_eq!(whole.matches("Margin note").count(), 1, "{whole}");
    }

    #[test]
    fn ranges_extract_only_the_windows_they_need() {
        let total = 300;
        let bytes = book(total);
        let extracted = |range: Range<usize>| markdown(&bytes, Some(range)).1;
        assert_eq!(extracted(0..100), WINDOW);
        assert_eq!(extracted(100..200), 2 * WINDOW);
        assert_eq!(extracted(200..250), WINDOW);
        assert_eq!(extracted(129..255), WINDOW);
        assert_eq!(extracted(128..256), total);
        assert_eq!(extracted(256..300), total - WINDOW);
        assert_eq!(extracted(260..300), total - WINDOW);
        assert_eq!(extracted(299..300), total - WINDOW);
    }
}
