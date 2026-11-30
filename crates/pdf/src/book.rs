use crate::document::{Document, Page, PageRequest};
use crate::failure::{Failure, Outcome};
use crate::inspection::{Limits, LinkInfo};
use crate::layout::{Band, prose_layout, running_key};
use crate::markdown::{
    MdBlock, MdItem, Words, book_blocks, book_furniture, book_seam, document_metrics, render_page,
};
use crate::text::{Capture, Reposition, Session, interpret_content};
use core::ops::Range;
use std::collections::{HashMap, HashSet};

pub(crate) const WINDOW: usize = 128;
const PARAGRAPH_BREAK: &str = "\n\n";

type FurnitureKey = (bool, String);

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
    furniture: HashSet<FurnitureKey>,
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
                        && !found.contains(&key)
                        && !(partial && self.furniture.contains(&key))
                })
            });
        }
        self.furniture = found;
        let metrics = document_metrics(self.drafts.iter().map(|draft| draft.items.as_slice()));
        let words = Words::collect(self.drafts.iter().map(|draft| draft.items.as_slice()));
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
            furniture: HashSet::new(),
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
}

fn furniture_key(item: &MdItem) -> Option<FurnitureKey> {
    let (band, text) = book_furniture(item)?;
    Some((band == Band::Top, running_key(&text)))
}

fn running_book_keys(drafts: &[PageDraft]) -> HashSet<FurnitureKey> {
    let mut counts = HashMap::new();
    for (index, page) in drafts.iter().enumerate() {
        for key in page.items.iter().filter_map(furniture_key) {
            let (last, count) = counts.entry(key).or_insert((usize::MAX, 0_usize));
            if *last != index {
                *last = index;
                *count = count.saturating_add(1);
            }
        }
    }
    counts
        .into_iter()
        .filter_map(|(key, (_, hits))| {
            (hits >= 2 && hits.saturating_mul(2) >= drafts.len()).then_some(key)
        })
        .collect()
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
    let start = window_start(requested.start);
    observe(Phase::Open);
    let document = Document::open(bytes, limits)?;
    observe(Phase::PageTree);
    let mut book = Book::new(requested, start, limits, &mut write, &mut observe);
    let count = document.visit_page_range(start, end, |index, page| {
        book.extract(&document, index, &page)
    })?;
    book.finish(count)
}

const fn window_start(start: usize) -> usize {
    start.saturating_sub(WINDOW) & !(WINDOW.saturating_sub(1))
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
    let start = window_start(range.start);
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
        window_start(range.start),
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
    let start = window_start(range.start);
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
