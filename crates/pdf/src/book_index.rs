use crate::book;
use crate::document::{Document, Entry, find_startxref, object_bound};
use crate::failure::{Failure, FailureCode, Outcome};
use crate::inspection::{Limits, PageInfo};
use crate::num::{sort_total, widen};
use crate::object::{ObjRef, Object};
use core::ops::Range;

const MAGIC: u32 = 0x314b_4250;
const HEADER: usize = 24;
const XREF_RECORD: usize = 8;
const PAGE_RECORD: usize = 52;
const COMPRESSED: u32 = 1 << 31;
const ABSENT: u32 = u32::MAX;
const REMOVED: u32 = COMPRESSED.saturating_sub(1);

fn word(bytes: &[u8], offset: usize) -> Option<u32> {
    Some(u32::from_le_bytes(
        bytes.get(offset..offset.checked_add(4)?)?.try_into().ok()?,
    ))
}

fn write_word(out: &mut Vec<u8>, value: u32) {
    out.extend_from_slice(&value.to_le_bytes());
}

fn write_size(out: &mut Vec<u8>, value: usize) {
    write_word(out, u32::try_from(value).unwrap_or(ABSENT));
}

fn extent(object: &Object, entries: &[Entry], offsets: &[usize]) -> usize {
    match object {
        Object::Ref(reference) => {
            let Some(Entry::Offset(offset)) = entries.get(widen(reference.number)) else {
                return 1;
            };
            let index = offsets.partition_point(|other| other <= offset);
            offsets
                .get(index)
                .map_or(1, |end| end.saturating_sub(*offset).max(1))
        }
        Object::Array(items) => items.iter().fold(0_usize, |sum, item| {
            sum.saturating_add(extent(item, entries, offsets))
        }),
        Object::Bool(_)
        | Object::Dict(_)
        | Object::Integer(_)
        | Object::Name(_)
        | Object::Null
        | Object::Real(_)
        | Object::Stream(_)
        | Object::String(_) => 1,
    }
}

fn push_page(
    out: &mut Vec<u8>,
    reference: ObjRef,
    cost: usize,
    info: &PageInfo,
    contents: Option<&Object>,
) {
    write_word(out, reference.number);
    write_word(out, u32::from(reference.generation));
    write_size(out, cost.max(1));
    out.extend_from_slice(&info.rotate.to_le_bytes());
    for coord in info.crop_box {
        out.extend_from_slice(&coord.to_le_bytes());
    }
    write_word(
        out,
        match contents {
            Some(Object::Ref(content_ref)) => content_ref.number,
            _ => ABSENT,
        },
    );
}

/// Serializes the xref table and page metadata for workers reading the same immutable PDF.
///
/// # Errors
///
/// Returns a PDF failure if the source cannot be indexed.
#[expect(
    clippy::missing_inline_in_public_items,
    reason = "the book ABI owns the call boundary"
)]
pub fn prepare(bytes: &[u8], limits: &Limits) -> Outcome<Vec<u8>> {
    let document = Document::open(bytes, limits)?;
    let entries = document.book_entries()?.clone();
    let mut offsets: Vec<usize> = entries
        .iter()
        .filter_map(|entry| {
            if let Entry::Offset(offset) = entry {
                Some(*offset)
            } else {
                None
            }
        })
        .collect();
    sort_total(&mut offsets, &Ord::cmp);
    let mut out = Vec::new();
    write_word(&mut out, MAGIC);
    write_size(&mut out, bytes.len());
    write_size(&mut out, find_startxref(bytes).unwrap_or(usize::MAX));
    write_size(&mut out, entries.len());
    write_word(&mut out, 0);
    write_size(&mut out, book::WINDOW);
    for entry in &entries {
        match entry {
            Entry::Offset(offset) => {
                write_size(&mut out, offset.saturating_add(document.shift()));
                write_word(&mut out, 0);
            }
            Entry::Compressed { stream, index } => {
                write_word(&mut out, COMPRESSED | stream);
                write_word(&mut out, *index);
            }
            Entry::Free | Entry::Unset => {
                write_word(&mut out, ABSENT);
                write_word(&mut out, 0);
            }
        }
    }
    let pages = document.book_page_index(|reference, dict, info| {
        let contents = dict.get(b"Contents");
        let cost = contents.map_or(1, |object| extent(object, &entries, &offsets));
        push_page(&mut out, reference, cost, info, contents);
        Ok(())
    })?;
    if document.was_repaired() {
        return Err(Failure::invalid("book index changed during page traversal"));
    }
    if let Some(slot) = out.get_mut(16..20) {
        slot.copy_from_slice(&u32::try_from(pages).unwrap_or(ABSENT).to_le_bytes());
    }
    Ok(out)
}

fn read_entry(row: &[u8], size: usize, entries: usize) -> Option<Entry> {
    let field = word(row, 0)?;
    if field == ABSENT {
        return Some(Entry::Unset);
    }
    if field == REMOVED {
        return Some(Entry::Offset(usize::MAX));
    }
    if field & COMPRESSED != 0 {
        let stream = field & !COMPRESSED;
        return (widen(stream) < entries).then_some(Entry::Compressed {
            stream,
            index: word(row, 4)?,
        });
    }
    let offset = widen(field);
    (offset < size).then_some(Entry::Offset(offset))
}

fn read_page(row: &[u8]) -> Option<(ObjRef, [f64; 4], i32)> {
    let number = word(row, 0)?;
    let generation = u16::try_from(word(row, 4)?).ok()?;
    let rotation = i32::from_le_bytes(row.get(12..16)?.try_into().ok()?);
    let mut box_values = [0.0_f64; 4];
    for (coord, data) in box_values
        .iter_mut()
        .zip(row.get(16..48)?.as_chunks::<8>().0)
    {
        *coord = f64::from_le_bytes(*data);
    }
    box_values.iter().all(|coord| coord.is_finite()).then_some((
        ObjRef { number, generation },
        box_values,
        rotation,
    ))
}

fn plan_parts<'plan>(
    bytes: &[u8],
    plan: &'plan [u8],
    limits: &Limits,
) -> Option<(usize, &'plan [u8], &'plan [u8])> {
    let entries = widen(word(plan, 12)?);
    let pages = widen(word(plan, 16)?);
    if word(plan, 0)? != MAGIC
        || widen(word(plan, 4)?) != bytes.len()
        || Some(widen(word(plan, 8)?)) != find_startxref(bytes)
        || bytes.len() > limits.max_pdf_bytes
        || entries > object_bound(bytes.len(), limits)
        || pages > limits.max_pages
        || widen(word(plan, 20)?) != book::WINDOW
    {
        return None;
    }
    let page_offset = HEADER.checked_add(entries.checked_mul(XREF_RECORD)?)?;
    if plan.len() != page_offset.checked_add(pages.checked_mul(PAGE_RECORD)?)? {
        return None;
    }
    Some((
        pages,
        plan.get(HEADER..page_offset)?,
        plan.get(page_offset..)?,
    ))
}

/// Writes a page range from an index prepared for this immutable source.
///
/// # Errors
///
/// Returns a PDF failure if the plan, source or range is invalid.
#[expect(
    clippy::missing_inline_in_public_items,
    reason = "the book ABI owns the call boundary"
)]
pub fn write_markdown<Write>(
    bytes: &[u8],
    plan: &[u8],
    range: Range<usize>,
    limits: &Limits,
    write: Write,
) -> Outcome<(usize, usize)>
where
    Write: FnMut(&str) -> Outcome<()>,
{
    let (count, entries, pages) = plan_parts(bytes, plan, limits)
        .ok_or_else(|| Failure::request("invalid book index for this source"))?;
    let table = entries
        .as_chunks::<XREF_RECORD>()
        .0
        .iter()
        .map(|row| {
            read_entry(
                row,
                bytes.len(),
                entries.len().checked_div(XREF_RECORD).unwrap_or(0),
            )
        })
        .collect::<Option<Vec<_>>>()
        .ok_or_else(|| Failure::request("invalid book xref record"))?;
    let document = Document::indexed(bytes, limits, table);
    let load = |index: usize| {
        let offset = index.saturating_mul(PAGE_RECORD);
        let (reference, crop_box, rotate) = pages
            .get(offset..offset.saturating_add(PAGE_RECORD))
            .and_then(read_page)
            .ok_or_else(|| Failure::request("invalid book page record"))?;
        document.book_page(reference, crop_box, rotate)
    };
    let result = book::write_indexed(&document, range, count, limits, load, write);
    if document.was_repaired() {
        return Err(Failure::new(
            FailureCode::UnsupportedFeature,
            "book index needs omitted data",
        ));
    }
    result
}
