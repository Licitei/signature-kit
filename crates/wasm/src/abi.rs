#![expect(
    unsafe_code,
    reason = "the C ABI boundary hands raw pointers across the WebAssembly import surface"
)]

use crate::slab::{DocumentHandle, Slab};
use alloc::alloc::{alloc, dealloc, realloc};
use core::alloc::Layout;
use core::cell::RefCell;
use core::mem;
use core::ptr;
use core::slice;
use core::str::from_utf8;

#[cfg(feature = "tools")]
use signature_kit_pdf_core::deflate::zlib_compress;
#[cfg(feature = "tools")]
use signature_kit_pdf_core::diagnostics::{self, PageDiagnostics, TextLayer};
#[cfg(feature = "tools")]
use signature_kit_pdf_core::diff::{
    DiffChangeKind, DiffOptions, PageDiffStatus, PdfDiffReport, diff_pdfs,
};
use signature_kit_pdf_core::document;
#[cfg(feature = "tools")]
use signature_kit_pdf_core::document::{PageRequest, decrypt_pdf};
#[cfg(feature = "tools")]
use signature_kit_pdf_core::edit::signing::add_rubric_fields;
use signature_kit_pdf_core::edit::signing::{
    FieldLock, PreparedUpdate, SignatureField, SignatureFields, Widget, add_document_timestamp_in,
    add_signature_fields_in, prepare_document_timestamp_in, prepare_signature_parts,
    prepare_signature_update_in, signature_fields_in,
};
use signature_kit_pdf_core::edit::validation::{add_validation_data_in, read_validation_data_in};
#[cfg(feature = "tools")]
use signature_kit_pdf_core::edit::{DocumentInfo, FieldTarget, Slot, document_info, edit};
use signature_kit_pdf_core::failure::{Failure, Outcome};
#[cfg(feature = "tools")]
use signature_kit_pdf_core::font_tables::{Standard14Font, win_ansi_unicode};
use signature_kit_pdf_core::inspection::{
    Graphics, InspectOptions, Inspection, Limits, text_limits,
};
#[cfg(feature = "tools")]
use signature_kit_pdf_core::layout::{self, TextOptions};
#[cfg(feature = "tools")]
use signature_kit_pdf_core::lazy::{Lazy, Plan, Purpose, Recovery, Tuning};
use signature_kit_pdf_core::num::u64_to_f64;
#[cfg(feature = "tools")]
use signature_kit_pdf_core::num::widen;
use signature_kit_pdf_core::object::ObjRef;
#[cfg(feature = "tools")]
use signature_kit_pdf_core::ocr_layer::{
    OcrLayerOptions, OcrLayerPage, OcrLayerWord, embed_ocr_text_layer,
};
#[cfg(feature = "tools")]
use signature_kit_pdf_core::optimize::{
    OptimizeOptions, OptimizeStats, SanitizeOptions, SanitizePdfOptions, SanitizedPdf,
    TargetSizeResult, optimize as optimize_pdf, optimize_to_target_size, sanitize_pdf,
};
#[cfg(feature = "tools")]
use signature_kit_pdf_core::overlay::{
    OverlayLayer, OverlayOptions, PageNumberPosition, PageNumbersOptions, RgbColor,
    WatermarkOptions, apply_overlay,
};
#[cfg(feature = "tools")]
use signature_kit_pdf_core::png;
#[cfg(feature = "tools")]
use signature_kit_pdf_core::redact::{PageRedaction, RedactionReport, RedactionRequest, redact};
#[cfg(feature = "tools")]
use signature_kit_pdf_core::render::{self, RenderedPage};
use signature_kit_pdf_core::revision::changes::{RevisionChanges, revision_changes_in};
use signature_kit_pdf_core::revision::{
    Analysis, DocumentRevisions, Report, ResidentDocument, revision_complete,
};
#[cfg(feature = "tools")]
use signature_kit_pdf_core::table::Table;
#[cfg(feature = "tools")]
use signature_kit_pdf_core::text_find::find_text_opened;
use signature_kit_pdf_core::text_find::{FindOccurrence, FindTextOptions, TextSearch, find_text};
#[cfg(feature = "tools")]
use signature_kit_pdf_core::transform::{
    Options, PageRange, SplitDocument, from_payload, split_payload,
};
#[cfg(feature = "tools")]
use signature_kit_pdf_core::write::{Packing, Widgets, create, merge};
#[cfg(feature = "tools")]
use signature_kit_pdf_core::{book, book_index};

#[cfg(feature = "zip-abi")]
use crate::zip::{
    self, ZIP_CREATE_MAGIC, ZIP_CREATE_VERSION, ZIP_EXTRACT_MAGIC, ZIP_EXTRACT_VERSION,
    ZipCreateOutput, ZipExtractOutput,
};

const MAGIC: u32 = 0x4346_4450;
const VERSION: u32 = 4;
const HEADER_LEN: usize = 32;
const PAGE_RECORD_LEN: usize = 80;
const RESULT_HEADER_LEN: usize = 8;
const FLAG_TEXT: u32 = 1;
const FLAG_LINKS: u32 = 2;
const FLAG_PAGE_INDEXES: u32 = 4;
#[cfg(feature = "tools")]
const FLAG_MARKDOWN: u32 = 8;
#[cfg(feature = "tools")]
const FLAG_DROP_RUNNING: u32 = 16;
#[cfg(feature = "tools")]
const FLAG_MERGE_TABLES: u32 = 64;
#[cfg(feature = "tools")]
const FLAG_PAGE_LIMIT: u32 = 128;
#[cfg(feature = "tools")]
const FLAG_LAZY_RECOVER: u32 = 256;
const FLAG_RUNS: u32 = 32;
const FLAG_GRAPHICS: u32 = 512;
const STATUS_OK: u32 = 0;
#[cfg(feature = "tools")]
const TEXT_MAGIC: u32 = 0x5854_4450;
#[cfg(feature = "tools")]
const TEXT_VERSION: u32 = 1;
#[cfg(feature = "tools")]
const TEXT_HEADER_LEN: usize = 16;
#[cfg(feature = "tools")]
const TABLES_MAGIC: u32 = 0x4254_4450;
#[cfg(feature = "tools")]
const TABLES_VERSION: u32 = 2;
#[cfg(feature = "tools")]
const TABLES_HEADER_LEN: usize = 16;
#[cfg(feature = "tools")]
const TABLE_RECORD_LEN: usize = 56;
#[cfg(feature = "tools")]
const CELL_RECORD_LEN: usize = 64;
#[cfg(feature = "tools")]
const DIAGNOSTICS_MAGIC: u32 = 0x4744_4450;
#[cfg(feature = "tools")]
const DIAGNOSTICS_VERSION: u32 = 1;
#[cfg(feature = "tools")]
const RENDER_MAGIC: u32 = 0x4C52_4450;
#[cfg(feature = "tools")]
const RENDER_VERSION: u32 = 2;
#[cfg(feature = "tools")]
const RENDER_HEADER_LEN: usize = 16;
#[cfg(feature = "tools")]
const RENDER_PAGE_HEADER_LEN: usize = 64;
const ALIGNMENT: usize = 8;
const SIGNATURES_MAGIC: u32 = 0x4753_4450;
const SIGNATURES_VERSION: u32 = 2;
const SIGNATURE_FIELDS_MAGIC: u32 = 0x4643_5350;
const PREPARED_SIGNATURE_MAGIC: u32 = 0x4f50_5350;
const PREPARED_UPDATE_MAGIC: u32 = 0x5550_5350;
const REVISION_CHANGES_MAGIC: u32 = 0x4843_5350;
const SIGNING_RESULT_VERSION: u32 = 1;
const SIGNATURE_RECORD_LEN: usize = 80;
#[cfg(feature = "tools")]
const DOCUMENT_MAGIC: u32 = 0x4944_4450;
#[cfg(feature = "tools")]
const DOCUMENT_VERSION: u32 = 3;
#[cfg(feature = "tools")]
const DOCUMENT_PAGE_RECORD_LEN: usize = 88;
#[cfg(feature = "tools")]
const DOCUMENT_ANNOTATION_RECORD_LEN: usize = 72;
#[cfg(feature = "tools")]
const MERGE_DROP_WIDGETS: u32 = 1;
#[cfg(feature = "tools")]
const MERGE_OBJECT_STREAMS: u32 = 2;
#[cfg(feature = "tools")]
const MERGE_INVALIDATE_SIGNATURES: u32 = 4;
#[cfg(feature = "tools")]
const ALL_PAGES: u32 = u32::MAX;
#[cfg(feature = "tools")]
const METRICS_MAGIC: u32 = 0x4d46_4450;
#[cfg(feature = "tools")]
const METRICS_VERSION: u32 = 1;
#[cfg(feature = "tools")]
const OPTIMIZE_REQUEST_MAGIC: u32 = 0x524f_4450;
#[cfg(feature = "tools")]
const OPTIMIZE_REQUEST_VERSION: u32 = 2;
#[cfg(feature = "tools")]
const OPTIMIZE_TARGET_REQUEST_VERSION: u32 = 3;
#[cfg(feature = "tools")]
const OPTIMIZE_RESULT_MAGIC: u32 = 0x4f50_4450;
#[cfg(feature = "tools")]
const OPTIMIZE_RESULT_VERSION: u32 = 1;
#[cfg(feature = "tools")]
const OPTIMIZE_TARGET_RESULT_VERSION: u32 = 2;
#[cfg(feature = "tools")]
const OVERLAY_MAGIC: u32 = 0x564f_4450;
#[cfg(feature = "tools")]
const OVERLAY_VERSION: u32 = 1;
#[cfg(feature = "tools")]
const REDACT_MAGIC: u32 = 0x4452_4450;
#[cfg(feature = "tools")]
const REDACT_VERSION: u32 = 1;
#[cfg(feature = "tools")]
const OCR_LAYER_MAGIC: u32 = 0x5243_4450;
#[cfg(feature = "tools")]
const OCR_LAYER_VERSION: u32 = 1;
#[cfg(feature = "tools")]
const DIFF_MAGIC: u32 = 0x4644_4450;
#[cfg(feature = "tools")]
const DIFF_VERSION: u32 = 1;
#[cfg(feature = "tools")]
const SANITIZE_MAGIC: u32 = 0x4e53_4450;
#[cfg(feature = "tools")]
const SANITIZE_VERSION: u32 = 1;
#[cfg(feature = "tools")]
const OPTIMIZE_STATS_COUNT: usize = 24;
#[cfg(feature = "tools")]
const OPTIMIZE_INVALIDATE_SIGNATURES: u32 = 1;
#[cfg(feature = "tools")]
const OPTIMIZE_REMOVE_INFO: u32 = 2;
#[cfg(feature = "tools")]
const OPTIMIZE_REMOVE_XMP: u32 = 4;
#[cfg(feature = "tools")]
const OPTIMIZE_REMOVE_PIECE_INFO: u32 = 8;
#[cfg(feature = "tools")]
const OPTIMIZE_REMOVE_THUMBNAILS: u32 = 16;
#[cfg(feature = "tools")]
const OPTIMIZE_REMOVE_JAVASCRIPT: u32 = 32;
#[cfg(feature = "tools")]
const OPTIMIZE_REMOVE_EMBEDDED_FILES: u32 = 64;
#[cfg(feature = "tools")]
const OPTIMIZE_FLAGS: u32 = OPTIMIZE_INVALIDATE_SIGNATURES
    | OPTIMIZE_REMOVE_INFO
    | OPTIMIZE_REMOVE_XMP
    | OPTIMIZE_REMOVE_PIECE_INFO
    | OPTIMIZE_REMOVE_THUMBNAILS
    | OPTIMIZE_REMOVE_JAVASCRIPT
    | OPTIMIZE_REMOVE_EMBEDDED_FILES;
const FIND_TEXT_MAGIC: u32 = 0x5446_4450;
const FIND_TEXT_VERSION: u32 = 3;
const FIND_TEXT_HEADER_LEN: usize = 32;
const FIND_TEXT_PAGE_RECORD_LEN: usize = 88;
const FIND_TEXT_MATCH_HEADER_LEN: usize = 16;
const FIND_CASE_INSENSITIVE: u32 = 1;
const FIND_ACCENT_INSENSITIVE: u32 = 2;
const FIND_OCCURRENCE_SHIFT: u32 = 8;
#[cfg(feature = "tools")]
const SPLIT_MAGIC: u32 = 0x5453_4450;
#[cfg(feature = "tools")]
const SPLIT_VERSION: u32 = 2;

#[cfg(feature = "tools")]
type MergeRequest<'data> = (Vec<&'data [u8]>, Vec<Option<Vec<u32>>>);

enum Resident {
    #[cfg(feature = "tools")]
    Lazy(Box<Lazy>),
    Signing(ResidentDocument),
}

impl Resident {
    #[cfg(feature = "tools")]
    fn lazy(&mut self) -> Option<&mut Lazy> {
        match self {
            Self::Lazy(document) => Some(document),
            Self::Signing(_) => None,
        }
    }

    #[cfg_attr(
        not(feature = "tools"),
        expect(
            clippy::unnecessary_wraps,
            reason = "the tools engine adds lazy residents that are not signing documents"
        )
    )]
    const fn signing(&mut self) -> Option<&mut ResidentDocument> {
        match self {
            Self::Signing(document) => Some(document),
            #[cfg(feature = "tools")]
            Self::Lazy(_) => None,
        }
    }
}

struct Writer {
    capacity: usize,
    data: *mut u8,
    failed: bool,
    len: usize,
}

impl Writer {
    fn align(&mut self) {
        let remainder = self.payload_len() & (ALIGNMENT - 1);
        if remainder != 0 {
            let zeros = [0_u8; ALIGNMENT];
            self.bytes(zeros.get(remainder..).unwrap_or_default());
        }
    }

    fn boxed(&mut self, rect: &[f64; 4]) {
        for value in rect {
            self.f64(*value);
        }
    }

    fn bytes(&mut self, bytes: &[u8]) {
        if self.failed {
            return;
        }
        let Some(needed) = self.len.checked_add(bytes.len()) else {
            self.failed = true;
            return;
        };
        if needed > self.capacity && !self.grow(needed) {
            return;
        }
        let tail = self.data.wrapping_add(self.len);
        // SAFETY: the block holds `capacity >= needed` bytes, so `bytes` fits at `len`, and Rust-owned `bytes` cannot overlap it.
        unsafe { ptr::copy_nonoverlapping(bytes.as_ptr(), tail, bytes.len()) };
        self.len = needed;
    }

    fn done(self) -> Outcome<Self> {
        if self.failed {
            return Err(Failure::limit("result allocation failed"));
        }
        let _: u32 = len32(self.len)?;
        Ok(self)
    }

    fn f64(&mut self, value: f64) {
        self.bytes(&value.to_le_bytes());
    }

    fn grow(&mut self, needed: usize) -> bool {
        let target = needed.max(self.capacity.saturating_mul(2));
        let (Some(current), Some(_)) = (block_layout(self.capacity), block_layout(target)) else {
            self.failed = true;
            return false;
        };
        // SAFETY: `data` was allocated with `current`, and `target` is a valid non-zero size for the same alignment.
        let grown = unsafe { realloc(self.data, current, target) };
        if grown.is_null() {
            self.failed = true;
            return false;
        }
        self.data = grown;
        self.capacity = target;
        true
    }

    fn i32(&mut self, value: i32) {
        self.bytes(&value.to_le_bytes());
    }

    fn patch_u32(&mut self, at: usize, value: u32) {
        if let Some(slot) = at
            .checked_add(4)
            .and_then(|end| self.payload_mut().get_mut(at..end))
        {
            slot.copy_from_slice(&value.to_le_bytes());
        }
    }

    #[cfg(test)]
    fn payload(mut self) -> Vec<u8> {
        self.payload_mut().to_vec()
    }

    const fn payload_len(&self) -> usize {
        self.len.saturating_sub(RESULT_HEADER_LEN)
    }

    const fn payload_mut(&mut self) -> &mut [u8] {
        if self.failed || self.data.is_null() {
            return &mut [];
        }
        let start = self.data.wrapping_add(RESULT_HEADER_LEN);
        // SAFETY: the block holds `len` initialised bytes owned by this writer, and the payload follows the header.
        unsafe { slice::from_raw_parts_mut(start, self.payload_len()) }
    }

    fn publish(mut self, status: u32) -> *mut u8 {
        let Ok(total) = u32::try_from(self.len) else {
            return ptr::null_mut();
        };
        if self.failed {
            return ptr::null_mut();
        }
        if self.capacity != self.len {
            let Some(current) = block_layout(self.capacity) else {
                return ptr::null_mut();
            };
            // SAFETY: `data` was allocated with `current`, and `len >= RESULT_HEADER_LEN` is non-zero.
            let shrunk = unsafe { realloc(self.data, current, self.len) };
            if shrunk.is_null() {
                return ptr::null_mut();
            }
            self.data = shrunk;
            self.capacity = self.len;
        }
        let mut header = [0_u8; RESULT_HEADER_LEN];
        let (total_field, status_field) = header.split_at_mut(4);
        total_field.copy_from_slice(&total.to_le_bytes());
        status_field.copy_from_slice(&status.to_le_bytes());
        // SAFETY: the block holds at least `RESULT_HEADER_LEN` bytes, and `header` is a distinct local array.
        unsafe { ptr::copy_nonoverlapping(header.as_ptr(), self.data, RESULT_HEADER_LEN) };
        mem::replace(&mut self.data, ptr::null_mut())
    }

    fn u32(&mut self, value: u32) {
        self.bytes(&value.to_le_bytes());
    }

    #[cfg(feature = "tools")]
    fn u64(&mut self, value: u64) {
        self.bytes(&value.to_le_bytes());
    }

    fn with_capacity(payload: usize) -> Self {
        let capacity = payload.saturating_add(RESULT_HEADER_LEN);
        let data = block_layout(capacity).map_or(ptr::null_mut(), |layout| {
            // SAFETY: `block_layout` never yields a zero-sized layout.
            unsafe { alloc(layout) }
        });
        Self {
            data,
            len: RESULT_HEADER_LEN,
            capacity,
            failed: data.is_null(),
        }
    }
}

impl Drop for Writer {
    fn drop(&mut self) {
        if self.data.is_null() {
            return;
        }
        if let Some(layout) = block_layout(self.capacity) {
            // SAFETY: `data` is still owned by this writer and was allocated with this layout.
            unsafe { dealloc(self.data, layout) };
        }
    }
}

struct Request<'data> {
    flags: u32,
    pages: Option<&'data [u32]>,
    pdf: &'data [u8],
}

#[cfg(feature = "tools")]
enum OptimizeRequest {
    Standard(OptimizeOptions),
    TargetSize {
        options: OptimizeOptions,
        target_max_bytes: u64,
    },
}

#[cfg(feature = "tools")]
struct PayloadReader<'data> {
    length: usize,
    rest: &'data [u8],
}

#[cfg(feature = "tools")]
impl<'data> PayloadReader<'data> {
    fn f64(&mut self) -> Outcome<f64> {
        crate::read_le(&mut self.rest, f64::from_le_bytes)
            .ok_or_else(|| Failure::request("payload is truncated"))
    }

    fn finish(&self) -> Outcome<()> {
        if self.rest.is_empty() {
            Ok(())
        } else {
            Err(Failure::request("payload has trailing bytes"))
        }
    }

    const fn new(bytes: &'data [u8]) -> Self {
        Self {
            length: bytes.len(),
            rest: bytes,
        }
    }

    fn page_ranges(&mut self) -> Outcome<Vec<PageRange>> {
        let count = widen(self.u32()?);
        let mut ranges = Vec::with_capacity(count.min(4_096));
        for _ in 0..count {
            ranges.push(PageRange {
                start: self.u32()?,
                end: self.u32()?,
            });
        }
        Ok(ranges)
    }

    fn rect(&mut self) -> Outcome<[f64; 4]> {
        Ok([self.f64()?, self.f64()?, self.f64()?, self.f64()?])
    }

    fn rgb(&mut self) -> Outcome<RgbColor> {
        Ok(RgbColor {
            red: self.f64()?,
            green: self.f64()?,
            blue: self.f64()?,
        })
    }

    fn string(&mut self) -> Outcome<String> {
        let len = widen(self.u32()?);
        let consumed = self.length.saturating_sub(self.rest.len());
        if consumed.checked_add(len).is_none() {
            return Err(Failure::request("payload length overflow"));
        }
        let slice = self
            .rest
            .split_off(..len)
            .ok_or_else(|| Failure::request("payload is truncated"))?;
        from_utf8(slice)
            .map(str::to_owned)
            .map_err(|_err| Failure::request("payload string must be valid UTF-8"))
    }

    fn u32(&mut self) -> Outcome<u32> {
        crate::read_le(&mut self.rest, u32::from_le_bytes)
            .ok_or_else(|| Failure::request("payload is truncated"))
    }

    fn u64(&mut self) -> Outcome<u64> {
        crate::read_le(&mut self.rest, u64::from_le_bytes)
            .ok_or_else(|| Failure::request("payload is truncated"))
    }
}

impl Request<'_> {
    /// # Safety
    ///
    /// `pdf_ptr` and `pages_ptr` must satisfy [`view`] for `pdf_len` and `pages_len` for the whole call.
    unsafe fn from_raw(
        pdf_ptr: *const u8,
        pdf_len: usize,
        flags: u32,
        pages_ptr: *const u32,
        pages_len: usize,
    ) -> Outcome<Self> {
        // SAFETY: forwarded from this function's contract.
        let pdf = unsafe { view(pdf_ptr, pdf_len) }?;
        let pages = if flags & FLAG_PAGE_INDEXES == 0 {
            None
        } else {
            // SAFETY: forwarded from this function's contract.
            Some(unsafe { view(pages_ptr, pages_len) }?)
        };
        Ok(Self { flags, pages, pdf })
    }

    const fn has(&self, flag: u32) -> bool {
        self.flags & flag != 0
    }
}

#[cfg(feature = "tools")]
fn page_request(flags: u32, indexes: Option<&[u32]>) -> Outcome<PageRequest<&[u32]>> {
    if flags & FLAG_PAGE_LIMIT != 0 {
        if let Some([count]) = indexes {
            return Ok(PageRequest::First(widen(*count)));
        }
        return Err(Failure::invalid("expected one page limit"));
    }
    Ok(PageRequest::Indexes(indexes))
}

fn block_layout(len: usize) -> Option<Layout> {
    Layout::from_size_align(len.max(1), ALIGNMENT).ok()
}

fn len32(value: usize) -> Outcome<u32> {
    u32::try_from(value)
        .ok()
        .ok_or_else(|| Failure::limit("result exceeds the 32-bit size limit"))
}

fn padded(value: usize) -> Outcome<usize> {
    value
        .checked_add(ALIGNMENT - 1)
        .map(|sum| sum & !(ALIGNMENT - 1))
        .ok_or_else(|| Failure::limit("result size overflow"))
}

fn encode(inspection: &Inspection) -> Outcome<Writer> {
    let page_count = len32(inspection.pages.len())?;
    let link_count = len32(inspection.links.len())?;
    let text_page_count = len32(inspection.text.len())?;
    let mut out = Writer::with_capacity(
        HEADER_LEN.saturating_add(inspection.pages.len().saturating_mul(PAGE_RECORD_LEN)),
    );
    out.u32(MAGIC);
    out.u32(VERSION);
    out.u32(page_count);
    out.u32(link_count);
    out.u32(text_page_count);
    out.u32(len32(HEADER_LEN)?);
    out.u32(0);
    out.u32(0);

    for page in &inspection.pages {
        out.boxed(&page.media_box);
        out.boxed(&page.crop_box);
        out.i32(page.rotate);
        out.u32(0);
        out.f64(page.user_unit);
    }

    let links_offset = len32(out.payload_len())?;
    out.patch_u32(24, links_offset);
    let mut uri_cursor: u32 = 0;
    for link in &inspection.links {
        out.boxed(&link.rect);
        out.u32(link.page_index);
        out.u32(uri_cursor);
        let uri_len = len32(link.uri.len())?;
        out.u32(uri_len);
        out.u32(0);
        uri_cursor = uri_cursor
            .checked_add(uri_len)
            .ok_or_else(|| Failure::limit("link text exceeds the 32-bit size limit"))?;
    }
    for link in &inspection.links {
        out.bytes(link.uri.as_bytes());
    }
    out.align();

    let text_offset = len32(out.payload_len())?;
    out.patch_u32(28, text_offset);
    for page in &inspection.text {
        let item_count = len32(page.items.len())?;
        let mut text_len: usize = 0;
        for item in &page.items {
            text_len = text_len
                .checked_add(item.text.len())
                .ok_or_else(|| Failure::limit("page text exceeds the size limit"))?;
        }
        out.u32(page.page_index);
        out.u32(item_count);
        out.u32(len32(text_len)?);
        out.u32(0);
        for item in &page.items {
            out.boxed(&item.rect);
            out.f64(item.font_size);
        }
        let mut cursor: u32 = 0;
        out.u32(cursor);
        for item in &page.items {
            cursor = cursor
                .checked_add(len32(item.text.encode_utf16().count())?)
                .ok_or_else(|| Failure::limit("page text exceeds the size limit"))?;
            out.u32(cursor);
        }
        out.align();
        for item in &page.items {
            out.bytes(&[item.style]);
        }
        out.align();
        for item in &page.items {
            out.bytes(item.text.as_bytes());
        }
        out.align();
    }

    if !inspection.graphics.is_empty() {
        out.u32(len32(inspection.graphics.len())?);
        out.u32(0);
        for page in &inspection.graphics {
            out.u32(page.page_index);
            out.u32(len32(page.rulings.len())?);
            out.u32(len32(page.images.len())?);
            out.u32(0);
            for value in page.rulings.iter().flatten() {
                out.f64(*value);
            }
            for image in &page.images {
                out.boxed(image);
            }
        }
    }

    let _: usize = padded(out.payload_len())?;
    out.done()
}

fn encode_find_text(search: &TextSearch) -> Outcome<Writer> {
    let mut matches_len: usize = 0;
    for found in &search.matches {
        matches_len = matches_len
            .checked_add(FIND_TEXT_MATCH_HEADER_LEN)
            .and_then(|sum| sum.checked_add(found.text.len()))
            .and_then(|sum| sum.checked_add(found.quads.len().saturating_mul(32)))
            .and_then(|sum| sum.checked_add(ALIGNMENT))
            .ok_or_else(|| Failure::limit("text search result size overflow"))?;
    }
    let capacity = FIND_TEXT_HEADER_LEN
        .checked_add(search.pages.len().saturating_mul(FIND_TEXT_PAGE_RECORD_LEN))
        .and_then(|sum| sum.checked_add(matches_len))
        .ok_or_else(|| Failure::limit("text search result size overflow"))?;
    let mut out = Writer::with_capacity(capacity);
    out.u32(FIND_TEXT_MAGIC);
    out.u32(FIND_TEXT_VERSION);
    out.u32(search.page_count);
    out.u32(len32(search.matches.len())?);
    out.u32(len32(search.pages.len())?);
    out.u32(len32(FIND_TEXT_HEADER_LEN)?);
    out.u32(0);
    out.u32(0);
    for page in &search.pages {
        out.u32(page.page_index);
        out.u32(0);
        out.boxed(&page.info.media_box);
        out.boxed(&page.info.crop_box);
        out.i32(page.info.rotate);
        out.u32(0);
        out.f64(page.info.user_unit);
    }
    let matches_offset = len32(out.payload_len())?;
    out.patch_u32(24, matches_offset);
    for found in &search.matches {
        out.u32(found.page_index);
        out.u32(len32(found.quads.len())?);
        out.u32(len32(found.text.len())?);
        out.u32(0);
        for quad in &found.quads {
            out.boxed(quad);
        }
        out.bytes(found.text.as_bytes());
        out.align();
    }
    out.done()
}

#[cfg(feature = "tools")]
fn encode_text(pages: &[String]) -> Outcome<Writer> {
    let page_count = len32(pages.len())?;
    let mut text_len: usize = 0;
    for page in pages {
        text_len = text_len
            .checked_add(page.len())
            .ok_or_else(|| Failure::limit("text exceeds the size limit"))?;
    }
    let offsets_len = padded(
        pages
            .len()
            .checked_add(1)
            .and_then(|count| count.checked_mul(4))
            .ok_or_else(|| Failure::limit("result size overflow"))?,
    )?;
    let capacity = TEXT_HEADER_LEN
        .checked_add(offsets_len)
        .and_then(|sum| sum.checked_add(text_len))
        .and_then(|sum| sum.checked_add(ALIGNMENT))
        .ok_or_else(|| Failure::limit("result size overflow"))?;
    let mut out = Writer::with_capacity(capacity);
    out.u32(TEXT_MAGIC);
    out.u32(TEXT_VERSION);
    out.u32(page_count);
    out.u32(len32(text_len)?);
    let mut cursor: u32 = 0;
    out.u32(cursor);
    for page in pages {
        cursor = cursor
            .checked_add(len32(page.len())?)
            .ok_or_else(|| Failure::limit("text exceeds the size limit"))?;
        out.u32(cursor);
    }
    out.align();
    for page in pages {
        out.bytes(page.as_bytes());
    }
    out.align();
    out.done()
}

#[cfg(feature = "tools")]
fn encode_diagnostics(pages: &[PageDiagnostics]) -> Outcome<Writer> {
    let mut out = Writer::with_capacity(16);
    out.u32(DIAGNOSTICS_MAGIC);
    out.u32(DIAGNOSTICS_VERSION);
    out.u32(len32(pages.len())?);
    out.u32(0);
    for page in pages {
        out.u32(page.page_index);
        out.u32(match page.text_layer {
            TextLayer::None => 0,
            TextLayer::Usable => 1,
            TextLayer::Weak => 2,
        });
        out.u32(page.glyphs);
        out.u32(page.usable_chars);
        out.u32(page.unmapped);
        out.u32(page.image_count);
    }
    out.done()
}

#[cfg(feature = "tools")]
fn encode_tables(tables: &[Table]) -> Outcome<Writer> {
    let table_count = len32(tables.len())?;
    let mut cell_count: usize = 0;
    let mut text_len: usize = 0;
    for table in tables {
        cell_count = cell_count
            .checked_add(table.cells.len())
            .ok_or_else(|| Failure::limit("result size overflow"))?;
        for cell in &table.cells {
            text_len = text_len
                .checked_add(cell.text.len())
                .ok_or_else(|| Failure::limit("table text exceeds the size limit"))?;
        }
    }
    let records = tables
        .len()
        .checked_mul(TABLE_RECORD_LEN)
        .and_then(|bytes| {
            let cells = cell_count.checked_mul(CELL_RECORD_LEN)?;
            bytes.checked_add(cells)
        })
        .ok_or_else(|| Failure::limit("result size overflow"))?;
    let capacity = TABLES_HEADER_LEN
        .checked_add(records)
        .and_then(|sum| sum.checked_add(text_len))
        .and_then(|sum| sum.checked_add(ALIGNMENT))
        .ok_or_else(|| Failure::limit("result size overflow"))?;
    let mut out = Writer::with_capacity(capacity);
    out.u32(TABLES_MAGIC);
    out.u32(TABLES_VERSION);
    out.u32(table_count);
    out.u32(len32(cell_count)?);
    let mut cursor: u32 = 0;
    for table in tables {
        out.u32(table.page_index);
        out.u32(table.rows);
        out.u32(table.cols);
        out.u32(len32(table.cells.len())?);
        out.boxed(&table.bbox);
        out.u32(table.last_page_index);
        out.u32(0);
        for cell in &table.cells {
            out.u32(cell.row);
            out.u32(cell.col);
            out.u32(cell.row_span);
            out.u32(cell.col_span);
            out.boxed(&cell.bbox);
            out.u32(cursor);
            out.u32(len32(cell.text.len())?);
            out.u32(cell.page_index);
            out.u32(0);
            cursor = cursor
                .checked_add(len32(cell.text.len())?)
                .ok_or_else(|| Failure::limit("table text exceeds the size limit"))?;
        }
    }
    for table in tables {
        for cell in &table.cells {
            out.bytes(cell.text.as_bytes());
        }
    }
    out.align();
    out.done()
}

#[cfg(feature = "tools")]
fn encode_render(pages: &[RenderedPage]) -> Outcome<Writer> {
    let mut capacity = RENDER_HEADER_LEN;
    for page in pages {
        capacity = capacity
            .saturating_add(RENDER_PAGE_HEADER_LEN)
            .saturating_add(padded(page.list.ops.len())?)
            .saturating_add(padded(page.list.blobs.len().saturating_mul(8))?)
            .saturating_add(page.list.blob_bytes)
            .saturating_add(page.list.blobs.len().saturating_mul(ALIGNMENT));
    }
    let mut out = Writer::with_capacity(capacity);
    out.u32(RENDER_MAGIC);
    out.u32(RENDER_VERSION);
    out.u32(len32(pages.len())?);
    out.u32(0);
    for page in pages {
        let start = out.payload_len();
        out.u32(page.page_index);
        out.i32(page.rotate);
        out.u32(len32(page.list.ops.len())?);
        out.u32(len32(page.list.blobs.len())?);
        out.boxed(&page.view);
        out.u32(0);
        out.u32(u32::from(page.list.truncated));
        out.u32(page.list.substituted_images);
        out.u32(page.list.unsupported_features);
        out.bytes(&page.list.ops);
        out.align();
        let mut cursor = 0_usize;
        for blob in &page.list.blobs {
            out.u32(len32(cursor)?);
            out.u32(len32(blob.len())?);
            cursor = cursor.saturating_add(padded(blob.len())?);
        }
        out.align();
        for blob in &page.list.blobs {
            out.bytes(blob);
            out.align();
        }
        let section = len32(out.payload_len().saturating_sub(start))?;
        out.patch_u32(start.saturating_add(48), section);
    }
    out.done()
}

fn finish(outcome: Outcome<Writer>) -> *mut u8 {
    match outcome {
        Ok(writer) => writer.publish(STATUS_OK),
        Err(failure) => {
            let mut writer = Writer::with_capacity(failure.reason.len());
            writer.bytes(failure.reason.as_bytes());
            writer.publish(u32::from(failure.code))
        }
    }
}

/// # Safety
///
/// `data` must be null or valid for reads of `len` initialised elements that stay unmodified for `'data`.
unsafe fn view<'data, T>(data: *const T, len: usize) -> Outcome<&'data [T]> {
    if len == 0 || data.is_null() {
        return Ok(&[]);
    }
    if !data.is_aligned() {
        return Err(Failure::invalid("misaligned input buffer"));
    }
    // SAFETY: non-null, aligned, and valid for `len` elements by the caller contract.
    Ok(unsafe { slice::from_raw_parts(data, len) })
}

std::thread_local! {
    static DOCUMENTS: RefCell<Slab<Resident>> = const { RefCell::new(Slab::new()) };
}

fn with_revision<T>(
    pdf: &[u8],
    length: usize,
    use_revision: impl FnOnce(&DocumentRevisions<'_>) -> Outcome<T>,
) -> Outcome<T> {
    if !pdf.is_empty() || length == 0 {
        return use_revision(&DocumentRevisions::new(pdf));
    }
    DOCUMENTS.with_borrow_mut(|documents| {
        let resident = documents
            .get(len32(length)?)
            .and_then(Resident::signing)
            .ok_or_else(|| Failure::invalid("invalid signing handle"))?;
        use_revision(&resident.revision())
    })
}

#[unsafe(no_mangle)]
pub(crate) extern "C" fn pdf_core_signing_open(length: usize, spare: usize) -> u32 {
    ResidentDocument::allocate(length, spare)
        .and_then(|document| {
            DOCUMENTS.with_borrow_mut(|documents| documents.insert(Resident::Signing(document)))
        })
        .map_or(0, DocumentHandle::raw)
}

#[unsafe(no_mangle)]
pub(crate) extern "C" fn pdf_core_signing_buffer(handle: u32) -> *mut u8 {
    DOCUMENTS.with_borrow_mut(|documents| {
        documents
            .get(handle)
            .and_then(Resident::signing)
            .and_then(ResidentDocument::buffer)
            .map_or(ptr::null_mut(), <[u8]>::as_mut_ptr)
    })
}

#[unsafe(no_mangle)]
pub(crate) extern "C" fn pdf_core_signing_extend(handle: u32, additional: usize) -> u32 {
    DOCUMENTS.with_borrow_mut(|documents| {
        let Some(extended) = documents
            .get(handle)
            .and_then(Resident::signing)
            .and_then(|document| document.extended(additional))
        else {
            return 0;
        };
        documents
            .insert(Resident::Signing(extended))
            .map_or(0, DocumentHandle::raw)
    })
}

#[unsafe(no_mangle)]
pub(crate) extern "C" fn pdf_core_signing_close(handle: u32) {
    DOCUMENTS.with_borrow_mut(|documents| {
        if matches!(documents.get(handle), Some(Resident::Signing(_))) {
            drop(documents.remove(handle));
        }
    });
}

#[unsafe(no_mangle)]
pub(crate) extern "C" fn pdf_core_alloc(len: usize) -> *mut u8 {
    block_layout(len).map_or(ptr::null_mut(), |layout| {
        // SAFETY: `block_layout` never yields a zero-sized layout.
        unsafe { alloc(layout) }
    })
}

/// # Safety
///
/// `data` must be null or a block returned by this module with exactly `len` as the length it was requested or published with.
#[unsafe(no_mangle)]
pub(crate) unsafe extern "C" fn pdf_core_free(data: *mut u8, len: usize) {
    if data.is_null() {
        return;
    }
    if let Some(layout) = block_layout(len) {
        // SAFETY: `data` came from `alloc` with the same layout by the caller contract.
        unsafe { dealloc(data, layout) };
    }
}

/// # Safety
///
/// `pdf_ptr` and `pages_ptr` must satisfy [`view`] for their lengths until the call returns.
#[unsafe(no_mangle)]
pub(crate) unsafe extern "C" fn pdf_core_inspect(
    pdf_ptr: *const u8,
    pdf_len: usize,
    flags: u32,
    pages_ptr: *const u32,
    pages_len: usize,
) -> *mut u8 {
    // SAFETY: forwarded from this function's contract.
    let request = unsafe { Request::from_raw(pdf_ptr, pdf_len, flags, pages_ptr, pages_len) };
    finish(request.and_then(|inner_request| {
        let options = InspectOptions {
            graphics: if inner_request.has(FLAG_GRAPHICS) {
                Graphics::Collect
            } else {
                Graphics::Skip
            },
            text: inner_request.has(FLAG_TEXT),
            links: inner_request.has(FLAG_LINKS),
            page_indexes: inner_request.pages.map(<[u32]>::to_vec),
            runs: inner_request.has(FLAG_RUNS),
        };
        let inspection = document::inspect(inner_request.pdf, &options, &text_limits())?;
        encode(&inspection)
    }))
}

fn search_options(
    flags: u32,
    query: &str,
    occurrence: u32,
    page_indexes: Option<Vec<u32>>,
) -> FindTextOptions {
    FindTextOptions {
        accent_insensitive: flags & FIND_ACCENT_INSENSITIVE != 0,
        case_insensitive: flags & FIND_CASE_INSENSITIVE != 0,
        occurrence: match (flags >> FIND_OCCURRENCE_SHIFT) & 3 {
            0 => FindOccurrence::First,
            1 => FindOccurrence::Last,
            2 => FindOccurrence::All,
            _ => FindOccurrence::Index(occurrence),
        },
        page_indexes,
        query: query.to_owned(),
    }
}

/// # Safety
///
/// `pdf_ptr`, `pages_ptr`, and `query_ptr` must satisfy [`view`] for their lengths until the call returns.
#[unsafe(no_mangle)]
pub(crate) unsafe extern "C" fn pdf_core_find_text(
    pdf_ptr: *const u8,
    pdf_len: usize,
    flags: u32,
    pages_ptr: *const u32,
    pages_len: usize,
    query_ptr: *const u8,
    query_len: usize,
    occurrence: u32,
) -> *mut u8 {
    // SAFETY: forwarded from this function's contract.
    let request = unsafe { Request::from_raw(pdf_ptr, pdf_len, flags, pages_ptr, pages_len) };
    // SAFETY: forwarded from this function's contract.
    let raw_query = unsafe { view(query_ptr, query_len) };
    finish(request.and_then(|inner_request| {
        let query_bytes = raw_query?;
        let query = from_utf8(query_bytes)
            .map_err(|_error| Failure::request("text search query must be UTF-8"))?;
        let options = search_options(
            inner_request.flags,
            query,
            occurrence,
            inner_request.pages.map(<[u32]>::to_vec),
        );
        let search = find_text(inner_request.pdf, &options, &text_limits())?;
        encode_find_text(&search)
    }))
}

#[cfg(feature = "tools")]
/// # Safety
///
/// `pdf_ptr` and `pages_ptr` must satisfy [`view`] for their lengths until the call returns.
#[unsafe(no_mangle)]
pub(crate) unsafe extern "C" fn pdf_core_text(
    pdf_ptr: *const u8,
    pdf_len: usize,
    flags: u32,
    pages_ptr: *const u32,
    pages_len: usize,
) -> *mut u8 {
    // SAFETY: forwarded from this function's contract.
    let request = unsafe { Request::from_raw(pdf_ptr, pdf_len, flags, pages_ptr, pages_len) };
    finish(request.and_then(|inner_request| {
        let options = TextOptions {
            markdown: inner_request.has(FLAG_MARKDOWN),
            drop_running: inner_request.has(FLAG_DROP_RUNNING),
            merge_across_pages: inner_request.has(FLAG_MERGE_TABLES),
        };
        let pages = layout::document_text(
            inner_request.pdf,
            page_request(inner_request.flags, inner_request.pages)?,
            &text_limits(),
            options,
        )?;
        encode_text(&pages)
    }))
}

#[cfg(feature = "tools")]
fn encode_book<Run>(run: Run) -> Outcome<Writer>
where
    Run: FnOnce(&mut dyn FnMut(&str) -> Outcome<()>) -> Outcome<(usize, usize)>,
{
    let mut out = Writer::with_capacity(8);
    out.u32(0);
    out.u32(0);
    let (pages, nonempty) = run(&mut |markdown| {
        out.bytes(markdown.as_bytes());
        if out.failed {
            return Err(Failure::limit("book result allocation failed"));
        }
        Ok(())
    })?;
    out.patch_u32(0, len32(pages)?);
    out.patch_u32(4, len32(nonempty)?);
    out.done()
}

#[cfg(feature = "tools")]
/// # Safety
///
/// `pdf_ptr` must satisfy [`view`] for `pdf_len` bytes until this call returns.
#[unsafe(no_mangle)]
pub(crate) unsafe extern "C" fn pdf_core_book(
    pdf_ptr: *const u8,
    pdf_len: usize,
    start: u32,
    end: u32,
) -> *mut u8 {
    // SAFETY: forwarded from this function's contract.
    finish(unsafe { view(pdf_ptr, pdf_len) }.and_then(|pdf| {
        let range = (start != 0 || end != 0).then_some(widen(start)..widen(end));
        encode_book(|write| book::write_markdown(pdf, range, &text_limits(), write, |_| {}))
    }))
}

#[cfg(feature = "tools")]
/// # Safety
///
/// The input pointer must satisfy the view contract for the duration of the call.
#[unsafe(no_mangle)]
pub(crate) unsafe extern "C" fn pdf_core_book_plan(pdf: *const u8, len: usize) -> *mut u8 {
    // SAFETY: forwarded from this function's contract.
    finish(
        unsafe { view(pdf, len) }
            .and_then(|bytes| bytes_result(&book_index::prepare(bytes, &text_limits())?)),
    )
}

#[cfg(feature = "tools")]
/// # Safety
///
/// Both input pointers must satisfy the view contract for the duration of the call.
#[unsafe(no_mangle)]
pub(crate) unsafe extern "C" fn pdf_core_book_planned(
    pdf: *const u8,
    len: usize,
    plan: *const u8,
    plan_len: usize,
    start: u32,
    end: u32,
) -> *mut u8 {
    finish((|| {
        // SAFETY: forwarded from this function's contract.
        let bytes = unsafe { view(pdf, len) }?;
        // SAFETY: forwarded from this function's contract.
        let index = unsafe { view(plan, plan_len) }?;
        encode_book(|write| {
            book_index::write_markdown(
                bytes,
                index,
                widen(start)..widen(end),
                &text_limits(),
                write,
            )
        })
    })())
}

#[cfg(feature = "tools")]
/// # Safety
///
/// `pdf_ptr` and `pages_ptr` must satisfy [`view`] for their lengths until the call returns.
#[unsafe(no_mangle)]
pub(crate) unsafe extern "C" fn pdf_core_tables(
    pdf_ptr: *const u8,
    pdf_len: usize,
    flags: u32,
    pages_ptr: *const u32,
    pages_len: usize,
) -> *mut u8 {
    // SAFETY: forwarded from this function's contract.
    let request = unsafe { Request::from_raw(pdf_ptr, pdf_len, flags, pages_ptr, pages_len) };
    finish(request.and_then(|inner_request| {
        let tables = layout::document_tables(
            inner_request.pdf,
            page_request(inner_request.flags, inner_request.pages)?,
            &text_limits(),
            if inner_request.has(FLAG_MERGE_TABLES) {
                layout::TableMerge::AcrossPages
            } else {
                layout::TableMerge::PerPage
            },
            if inner_request.has(FLAG_DROP_RUNNING) {
                layout::RunningContent::Drop
            } else {
                layout::RunningContent::Keep
            },
        )?;
        encode_tables(&tables)
    }))
}

#[cfg(feature = "tools")]
/// # Safety
///
/// `pdf_ptr` and `pages_ptr` must satisfy [`view`] for their lengths until the call returns.
#[unsafe(no_mangle)]
pub(crate) unsafe extern "C" fn pdf_core_page_diagnostics(
    pdf_ptr: *const u8,
    pdf_len: usize,
    flags: u32,
    pages_ptr: *const u32,
    pages_len: usize,
) -> *mut u8 {
    // SAFETY: forwarded from this function's contract.
    let request = unsafe { Request::from_raw(pdf_ptr, pdf_len, flags, pages_ptr, pages_len) };
    finish(request.and_then(|inner_request| {
        let pages = diagnostics::document_diagnostics(
            inner_request.pdf,
            page_request(inner_request.flags, inner_request.pages)?,
            &text_limits(),
        )?;
        encode_diagnostics(&pages)
    }))
}

#[cfg(feature = "tools")]
fn optimize_request(payload: &[u8]) -> Outcome<OptimizeRequest> {
    let mut reader = PayloadReader::new(payload);
    if reader.u32()? != OPTIMIZE_REQUEST_MAGIC {
        return Err(Failure::request("optimize payload magic is unsupported"));
    }
    let version = reader.u32()?;
    if version != OPTIMIZE_REQUEST_VERSION && version != OPTIMIZE_TARGET_REQUEST_VERSION {
        return Err(Failure::request("optimize payload version is unsupported"));
    }
    let flags = reader.u32()?;
    if flags & !OPTIMIZE_FLAGS != 0 {
        return Err(Failure::request("optimize payload has unknown flags"));
    }
    let max_image_dpi = match reader.u32()? {
        0 => None,
        value => Some(value),
    };
    let jpeg_quality = match reader.u32()? {
        0 => None,
        value @ 1..=100 => Some(value),
        _ => return Err(Failure::request("jpegQuality must be between 1 and 100")),
    };
    let options = OptimizeOptions {
        jpeg_quality,
        invalidate_signatures: flags & OPTIMIZE_INVALIDATE_SIGNATURES != 0,
        max_image_dpi,
        sanitize: SanitizeOptions {
            embedded_files: flags & OPTIMIZE_REMOVE_EMBEDDED_FILES != 0,
            info: flags & OPTIMIZE_REMOVE_INFO != 0,
            javascript: flags & OPTIMIZE_REMOVE_JAVASCRIPT != 0,
            piece_info: flags & OPTIMIZE_REMOVE_PIECE_INFO != 0,
            thumbnails: flags & OPTIMIZE_REMOVE_THUMBNAILS != 0,
            xmp_metadata: flags & OPTIMIZE_REMOVE_XMP != 0,
        },
    };
    if version == OPTIMIZE_TARGET_REQUEST_VERSION {
        let target_max_bytes = reader.u64()?;
        reader.finish()?;
        Ok(OptimizeRequest::TargetSize {
            options,
            target_max_bytes,
        })
    } else {
        reader.finish()?;
        Ok(OptimizeRequest::Standard(options))
    }
}

#[cfg(feature = "tools")]
fn encode_target_size(result: &TargetSizeResult) -> Outcome<Writer> {
    let mut out = Writer::with_capacity(40_usize.saturating_add(result.bytes.len()));
    out.u32(OPTIMIZE_RESULT_MAGIC);
    out.u32(OPTIMIZE_TARGET_RESULT_VERSION);
    out.u32(u32::from(result.achieved));
    out.u32(result.applied_dpi.unwrap_or(0));
    out.u32(result.applied_quality.unwrap_or(0));
    out.u32(0);
    out.u64(result.original_bytes);
    out.u64(result.final_bytes);
    out.bytes(&result.bytes);
    out.done()
}

#[cfg(feature = "tools")]
fn encode_optimize(stats: &OptimizeStats, bytes: &[u8]) -> Outcome<Writer> {
    let values = [
        stats.duplicate_bytes_after,
        stats.duplicate_bytes_before,
        stats.duplicates_merged,
        stats.embedded_files_removed,
        stats.image_bytes_after,
        stats.image_bytes_before,
        stats.images_downsampled,
        stats.images_seen,
        stats.info_removed,
        stats.input_bytes,
        stats.javascript_removed,
        stats.metadata_bytes_before,
        stats.metadata_entries_removed,
        stats.objects_after,
        stats.objects_before,
        stats.objects_dropped,
        stats.output_bytes,
        stats.piece_info_removed,
        stats.recompressed_bytes_after,
        stats.recompressed_bytes_before,
        stats.streams_recompressed,
        stats.streams_seen,
        stats.thumbnails_removed,
        stats.xmp_metadata_removed,
    ];
    let mut out = Writer::with_capacity(
        8_usize
            .saturating_add(OPTIMIZE_STATS_COUNT.saturating_mul(8))
            .saturating_add(bytes.len()),
    );
    out.u32(OPTIMIZE_RESULT_MAGIC);
    out.u32(OPTIMIZE_RESULT_VERSION);
    for value in values {
        out.u64(value);
    }
    out.bytes(bytes);
    out.done()
}

fn bytes_result(bytes: &[u8]) -> Outcome<Writer> {
    let mut out = Writer::with_capacity(bytes.len());
    out.bytes(bytes);
    out.done()
}

#[cfg(feature = "tools")]
fn encode_split(parts: &[SplitDocument]) -> Outcome<Writer> {
    let payload = parts.iter().fold(12_usize, |total, part| {
        total.saturating_add(8).saturating_add(part.bytes.len())
    });
    let mut out = Writer::with_capacity(payload);
    out.u32(SPLIT_MAGIC);
    out.u32(SPLIT_VERSION);
    out.u32(len32(parts.len())?);
    for part in parts {
        sized_bytes(&mut out, &part.bytes)?;
        out.u32(u32::from(part.over_budget));
    }
    out.done()
}

#[cfg(feature = "tools")]
fn encode_document(info: &DocumentInfo) -> Outcome<Writer> {
    let (name_flags, failure, name): (u32, u32, &[u8]) = match &info.field_name {
        None => (0, 0, &[]),
        Some(Ok(found)) => (2, 0, found.as_bytes()),
        Some(Err(code)) => (4, *code, &[]),
    };
    let uri_total = info
        .annotations
        .iter()
        .filter_map(|annotation| annotation.uri.as_ref())
        .fold(0_usize, |total, uri| total.saturating_add(uri.len()));
    let mut out = Writer::with_capacity(
        HEADER_LEN
            .saturating_add(info.pages.len().saturating_mul(DOCUMENT_PAGE_RECORD_LEN))
            .saturating_add(
                info.annotations
                    .len()
                    .saturating_mul(DOCUMENT_ANNOTATION_RECORD_LEN),
            )
            .saturating_add(uri_total)
            .saturating_add(name.len())
            .saturating_add(ALIGNMENT),
    );
    out.u32(DOCUMENT_MAGIC);
    out.u32(DOCUMENT_VERSION);
    out.u32(len32(info.pages.len())?);
    out.u32(len32(info.annotations.len())?);
    out.u32(info.next_object_number);
    out.u32(u32::from(info.acro_form) | name_flags);
    out.u32(failure);
    out.u32(len32(name.len())?);
    for page in &info.pages {
        out.boxed(&page.info.media_box);
        out.boxed(&page.info.crop_box);
        out.i32(page.info.rotate);
        out.u32(page.reference.map_or(0, |found| found.number));
        out.u32(
            page.reference
                .map_or(0, |found| u32::from(found.generation)),
        );
        out.u32(page.annotation_count);
        out.f64(page.info.user_unit);
    }
    let mut uri_offset = 0_usize;
    for annotation in &info.annotations {
        let (slot, first, second) = match annotation.slot {
            Slot::None => (0, 0, 0),
            Slot::Open(FieldTarget::Widget) => (1, 0, 0),
            Slot::Open(FieldTarget::Ref(found)) => (2, found.number, u32::from(found.generation)),
            Slot::Open(FieldTarget::WidgetParent) => (3, 0, 0),
            Slot::Malformed(code) => (4, code, 0),
        };
        out.u32(annotation.page_index);
        out.u32(annotation.index);
        out.u32(annotation.reference.map_or(0, |found| found.number));
        out.u32(
            annotation
                .reference
                .map_or(0, |found| u32::from(found.generation)),
        );
        out.u32(
            u32::from(annotation.widget)
                | (u32::from(annotation.rect.is_some()) << 1_i32)
                | (u32::from(annotation.titled) << 2_i32)
                | (u32::from(annotation.uri.is_some()) << 3_i32),
        );
        out.u32(slot);
        out.u32(first);
        out.u32(second);
        out.boxed(&annotation.rect.unwrap_or_default());
        let uri_len = annotation.uri.as_ref().map_or(0, String::len);
        out.u32(len32(uri_offset)?);
        out.u32(len32(uri_len)?);
        uri_offset = uri_offset.saturating_add(uri_len);
    }
    for uri in info
        .annotations
        .iter()
        .filter_map(|annotation| annotation.uri.as_ref())
    {
        out.bytes(uri.as_bytes());
    }
    out.bytes(name);
    out.align();
    out.done()
}

fn encode_signatures(report: &Report) -> Outcome<Writer> {
    let flags = u32::from(report.flags.parse_failed)
        | (u32::from(report.flags.stream_failed) << 1_i32)
        | (u32::from(report.flags.stream_uncertain) << 2_i32)
        | (u32::from(report.flags.limit) << 3_i32);
    let mut sub_filter_offset = 24_usize.saturating_add(
        report
            .dictionaries
            .len()
            .saturating_mul(SIGNATURE_RECORD_LEN),
    );
    let mut out = Writer::with_capacity(sub_filter_offset);
    out.u32(SIGNATURES_MAGIC);
    out.u32(SIGNATURES_VERSION);
    out.u32(report.failure.map_or(0, u32::from));
    out.u32(flags);
    out.u32(len32(report.dictionaries.len())?);
    out.u32(0);
    let saturate = |value: usize| u32::try_from(value).unwrap_or(u32::MAX);
    for dictionary in &report.dictionaries {
        let byte_range = dictionary.byte_range;
        let contents = dictionary.contents;
        let record_flags = u32::from(dictionary.timestamp)
            | (u32::from(byte_range.is_some()) << 1_i32)
            | (u32::from(contents.is_some()) << 2_i32)
            | (u32::from(dictionary.byte_range_values.is_some()) << 3_i32)
            | (u32::from(dictionary.unsigned_placeholder) << 4_i32);
        out.u32(u32::try_from(dictionary.number).unwrap_or(u32::MAX));
        out.u32(u32::try_from(dictionary.generation).unwrap_or(u32::MAX));
        out.u32(saturate(dictionary.object_start));
        out.u32(record_flags);
        for span in [byte_range, contents] {
            out.u32(span.map_or(0, |found| saturate(found.key_start)));
            out.u32(span.map_or(0, |found| saturate(found.value_start)));
            out.u32(span.map_or(0, |found| saturate(found.value_end)));
        }
        out.boxed(&dictionary.byte_range_values.unwrap_or_default());
        if let Some(name) = &dictionary.sub_filter {
            out.u32(len32(sub_filter_offset)?);
            out.u32(len32(name.len())?);
            sub_filter_offset = sub_filter_offset.saturating_add(name.len());
        } else {
            out.u32(0);
            out.u32(0);
        }
    }
    for name in report
        .dictionaries
        .iter()
        .filter_map(|dictionary| dictionary.sub_filter.as_ref())
    {
        out.bytes(name.as_bytes());
    }
    out.align();
    out.done()
}

fn sized_bytes(out: &mut Writer, bytes: &[u8]) -> Outcome<()> {
    out.u32(len32(bytes.len())?);
    out.bytes(bytes);
    Ok(())
}

fn object_ref(out: &mut Writer, reference: Option<ObjRef>) {
    out.u32(reference.map_or(0, |value| value.number));
    out.u32(reference.map_or(0, |value| u32::from(value.generation)));
}

fn encode_lock(out: &mut Writer, lock: &FieldLock) -> Outcome<()> {
    sized_bytes(out, lock.action.as_deref().unwrap_or_default().as_bytes())?;
    out.u32(len32(lock.fields.len())?);
    for field in &lock.fields {
        sized_bytes(out, field.as_bytes())?;
    }
    Ok(())
}

fn encode_signature_field(out: &mut Writer, field: &SignatureField) -> Outcome<()> {
    sized_bytes(out, field.name.as_bytes())?;
    object_ref(out, field.reference);
    out.u32(
        u32::from(field.signed)
            | (u32::from(field.value.is_some()) << 1_i32)
            | (u32::from(field.lock.is_some()) << 2_i32),
    );
    if let Some(value) = &field.value {
        out.u32(u32::from(value.byte_range.is_some()));
        if let Some(range) = value.byte_range {
            for number in range {
                out.f64(u64_to_f64(number));
            }
        }
        out.u32(len32(value.revision_end.unwrap_or(0))?);
        sized_bytes(out, value.sub_filter.as_deref().unwrap_or_default())?;
    }
    if let Some(lock) = &field.lock {
        encode_lock(out, lock)?;
    }
    encode_widgets(out, &field.widgets)
}

fn encode_widgets(out: &mut Writer, widgets: &[Widget]) -> Outcome<()> {
    out.u32(len32(widgets.len())?);
    for widget in widgets {
        object_ref(out, widget.reference);
        out.u32(widget.page.unwrap_or(u32::MAX));
        out.u32(u32::from(widget.rect.is_some()));
        if let Some(rect) = &widget.rect {
            out.boxed(rect);
        }
    }
    Ok(())
}

fn encode_signature_fields(report: &SignatureFields) -> Outcome<Writer> {
    let mut out = Writer::with_capacity(64);
    out.u32(SIGNATURE_FIELDS_MAGIC);
    out.u32(SIGNING_RESULT_VERSION);
    out.u32(report.doc_mdp.unwrap_or(0));
    out.u32(len32(report.revisions.len())?);
    for &end in &report.revisions {
        out.u32(len32(end)?);
    }
    out.u32(len32(report.fields.len())?);
    for field in &report.fields {
        encode_signature_field(&mut out, field)?;
    }
    out.u32(len32(report.rubrics.len())?);
    for rubric in &report.rubrics {
        sized_bytes(&mut out, rubric.name.as_bytes())?;
        out.u32(u32::from(rubric.stamped));
        out.u32(len32(rubric.revision_end.unwrap_or(0))?);
        encode_widgets(&mut out, &rubric.widgets)?;
    }
    out.u32(len32(report.rotated_pages.len())?);
    for &[page, rotate] in &report.rotated_pages {
        out.u32(page);
        out.u32(rotate);
    }
    out.u32(len32(report.other_names.len())?);
    for name in &report.other_names {
        sized_bytes(&mut out, name.as_bytes())?;
    }
    out.done()
}

fn encode_preparation(
    pdf: &[u8],
    result: &PreparedUpdate,
    sha256: &[u8; 32],
    sha512: Option<&[u8]>,
) -> Outcome<Writer> {
    let pdf_len = pdf.len().saturating_add(result.appendix.len());
    let digest = sha512.unwrap_or_default();
    let mut out = Writer::with_capacity(pdf_len.saturating_add(72).saturating_add(digest.len()));
    out.u32(PREPARED_SIGNATURE_MAGIC);
    out.u32(SIGNING_RESULT_VERSION);
    for offset in result.byte_range {
        out.u32(len32(offset)?);
    }
    out.u32(len32(result.contents_start)?);
    out.u32(len32(result.contents_end)?);
    out.bytes(sha256);
    sized_bytes(&mut out, digest)?;
    out.u32(len32(pdf_len)?);
    out.bytes(pdf);
    out.bytes(&result.appendix);
    out.done()
}

fn encode_preparation_update(result: &PreparedUpdate) -> Outcome<Writer> {
    let mut out = Writer::with_capacity(result.appendix.len().saturating_add(36));
    out.u32(PREPARED_UPDATE_MAGIC);
    out.u32(SIGNING_RESULT_VERSION);
    for offset in result.byte_range {
        out.u32(len32(offset)?);
    }
    out.u32(len32(result.contents_start)?);
    out.u32(len32(result.contents_end)?);
    sized_bytes(&mut out, &result.appendix)?;
    out.done()
}

fn encode_revision_changes(report: &RevisionChanges) -> Outcome<Writer> {
    let mut out =
        Writer::with_capacity(20_usize.saturating_add(report.changes.len().saturating_mul(20)));
    out.u32(REVISION_CHANGES_MAGIC);
    out.u32(SIGNING_RESULT_VERSION);
    out.u32(u32::from(report.page_content_changed));
    out.u32(len32(report.from_revision_index)?);
    out.u32(len32(report.changes.len())?);
    for change in &report.changes {
        object_ref(&mut out, Some(change.reference));
        out.u32(u32::from(change.kind));
        out.u32(u32::from(change.added) | (u32::from(change.removed) << 1_i32));
        out.u32(len32(change.revision_end)?);
        out.u32(len32(change.field_names.len())?);
        for field in &change.field_names {
            sized_bytes(&mut out, field.as_bytes())?;
        }
    }
    out.u32(len32(report.policies.len())?);
    for policy in &report.policies {
        for offset in policy.byte_range {
            out.f64(u64_to_f64(offset));
        }
        out.u32(policy.doc_mdp.unwrap_or(0));
        sized_bytes(&mut out, policy.field_name.as_bytes())?;
        out.u32(len32(policy.field_locks.len())?);
        for lock in &policy.field_locks {
            encode_lock(&mut out, lock)?;
        }
    }
    out.done()
}

#[cfg(feature = "tools")]
fn merge_request(payload: &[u8]) -> Outcome<MergeRequest<'_>> {
    let mut cursor = 0_usize;
    let next = |position: &mut usize| -> Outcome<u32> {
        let end = position.saturating_add(4);
        let raw = payload
            .get(*position..end)
            .and_then(|slice| <[u8; 4]>::try_from(slice).ok())
            .ok_or_else(|| Failure::request("merge payload is truncated"))?;
        *position = end;
        Ok(u32::from_le_bytes(raw))
    };
    let count = next(&mut cursor)?;
    let mut lengths: Vec<usize> = Vec::new();
    let mut selections: Vec<Option<Vec<u32>>> = Vec::new();
    for _ in 0..count {
        lengths.push(widen(next(&mut cursor)?));
        let pages = next(&mut cursor)?;
        if pages == ALL_PAGES {
            selections.push(None);
            continue;
        }
        let mut chosen = Vec::new();
        for _ in 0..pages {
            chosen.push(next(&mut cursor)?);
        }
        selections.push(Some(chosen));
    }
    let mut sources: Vec<&[u8]> = Vec::with_capacity(lengths.len());
    for length in lengths {
        let end = cursor
            .checked_add(length)
            .ok_or_else(|| Failure::request("merge payload overflow"))?;
        sources.push(
            payload
                .get(cursor..end)
                .ok_or_else(|| Failure::request("merge payload is truncated"))?,
        );
        cursor = end;
    }
    if cursor != payload.len() {
        return Err(Failure::request("merge payload has trailing bytes"));
    }
    Ok((sources, selections))
}

#[cfg(feature = "tools")]
/// # Safety
///
/// `data_ptr` must satisfy [`view`] for `data_len` until the call returns.
#[unsafe(no_mangle)]
pub(crate) unsafe extern "C" fn pdf_core_deflate(data_ptr: *const u8, data_len: usize) -> *mut u8 {
    // SAFETY: forwarded from this function's contract.
    let data = unsafe { view(data_ptr, data_len) };
    finish(data.and_then(|bytes| bytes_result(&zlib_compress(bytes))))
}

#[cfg(feature = "tools")]
/// # Safety
///
/// `sizes_ptr` must satisfy [`view`] for `sizes_len` `f64` values until the call returns.
#[unsafe(no_mangle)]
pub(crate) unsafe extern "C" fn pdf_core_create(
    sizes_ptr: *const f64,
    sizes_len: usize,
) -> *mut u8 {
    // SAFETY: forwarded from this function's contract.
    let sizes = unsafe { view(sizes_ptr, sizes_len) };
    finish(sizes.and_then(|values| {
        let (pairs, rest) = values.as_chunks::<2>();
        if !rest.is_empty() {
            return Err(Failure::request(
                "page sizes come in width and height pairs",
            ));
        }
        bytes_result(&create(pairs)?)
    }))
}

#[cfg(feature = "tools")]
/// # Safety
///
/// `name_ptr` must satisfy [`view`] for `name_len` until the call returns.
#[unsafe(no_mangle)]
pub(crate) unsafe extern "C" fn pdf_core_font_metrics(
    name_ptr: *const u8,
    name_len: usize,
) -> *mut u8 {
    // SAFETY: forwarded from this function's contract.
    let name = unsafe { view(name_ptr, name_len) };
    finish(name.and_then(|base_font| {
        let font = Standard14Font::named(base_font)
            .ok_or_else(|| Failure::request("not a standard 14 font with WinAnsi encoding"))?;
        let mut out = Writer::with_capacity(1032);
        out.u32(METRICS_MAGIC);
        out.u32(METRICS_VERSION);
        for (code, width) in (0_u8..=u8::MAX).zip(font.widths()) {
            let unicode = win_ansi_unicode(code);
            out.bytes(&unicode.to_le_bytes());
            out.bytes(&if unicode == 0 { 0 } else { *width }.to_le_bytes());
        }
        out.done()
    }))
}

#[cfg(feature = "tools")]
/// # Safety
///
/// `png_ptr` must satisfy [`view`] for `png_len` until the call returns.
#[unsafe(no_mangle)]
pub(crate) unsafe extern "C" fn pdf_core_png_size(png_ptr: *const u8, png_len: usize) -> *mut u8 {
    // SAFETY: forwarded from this function's contract.
    let png = unsafe { view(png_ptr, png_len) };
    finish(png.and_then(|bytes| {
        let image = png::decode(bytes)?;
        let mut out = Writer::with_capacity(8);
        out.u32(image.width);
        out.u32(image.height);
        out.done()
    }))
}

#[cfg(feature = "tools")]
/// # Safety
///
/// `pdf_ptr`, `pages_ptr` and `prefix_ptr` must satisfy [`view`] for their lengths until the call returns.
#[unsafe(no_mangle)]
pub(crate) unsafe extern "C" fn pdf_core_document(
    pdf_ptr: *const u8,
    pdf_len: usize,
    flags: u32,
    pages_ptr: *const u32,
    pages_len: usize,
    prefix_ptr: *const u8,
    prefix_len: usize,
) -> *mut u8 {
    // SAFETY: forwarded from this function's contract.
    let request = unsafe { Request::from_raw(pdf_ptr, pdf_len, flags, pages_ptr, pages_len) };
    // SAFETY: forwarded from this function's contract.
    let prefix = unsafe { view(prefix_ptr, prefix_len) };
    finish(request.and_then(|inner_request| {
        let info = document_info(
            inner_request.pdf,
            inner_request.pages,
            prefix?,
            &Limits::default(),
        )?;
        encode_document(&info)
    }))
}

#[cfg(feature = "tools")]
/// # Safety
///
/// `pdf_ptr` and `ops_ptr` must satisfy [`view`] for their lengths until the call returns.
#[unsafe(no_mangle)]
pub(crate) unsafe extern "C" fn pdf_core_edit(
    pdf_ptr: *const u8,
    pdf_len: usize,
    ops_ptr: *const u8,
    ops_len: usize,
) -> *mut u8 {
    // SAFETY: forwarded from this function's contract.
    let pdf = unsafe { view(pdf_ptr, pdf_len) };
    // SAFETY: forwarded from this function's contract.
    let ops = unsafe { view(ops_ptr, ops_len) };
    finish(pdf.and_then(|document| {
        let output = edit(document, ops?, &Limits::default())?;
        bytes_result(&output)
    }))
}

#[cfg(feature = "tools")]
/// # Safety
///
/// `pdf_ptr` and `options_ptr` must satisfy [`view`] for their lengths until the call returns.
#[unsafe(no_mangle)]
pub(crate) unsafe extern "C" fn pdf_core_optimize(
    pdf_ptr: *const u8,
    pdf_len: usize,
    options_ptr: *const u8,
    options_len: usize,
) -> *mut u8 {
    // SAFETY: forwarded from this function's contract.
    let pdf = unsafe { view(pdf_ptr, pdf_len) };
    // SAFETY: forwarded from this function's contract.
    let options = unsafe { view(options_ptr, options_len) };
    finish(pdf.and_then(|document| match optimize_request(options?)? {
        OptimizeRequest::Standard(request) => {
            let output = optimize_pdf(document, request, &Limits::default())?;
            encode_optimize(&output.stats, &output.bytes)
        }
        OptimizeRequest::TargetSize {
            options: request,
            target_max_bytes,
        } => {
            let output =
                optimize_to_target_size(document, target_max_bytes, request, &Limits::default())?;
            encode_target_size(&output)
        }
    }))
}

#[cfg(feature = "tools")]
fn decode_overlay(payload: &[u8]) -> Outcome<OverlayOptions> {
    let mut reader = PayloadReader::new(payload);
    if reader.u32()? != OVERLAY_MAGIC || reader.u32()? != OVERLAY_VERSION {
        return Err(Failure::request("overlay payload version is unsupported"));
    }
    let flags = reader.u32()?;
    if flags & !7 != 0 {
        return Err(Failure::request("overlay payload has unknown flags"));
    }
    let page_numbers = if flags & 2 != 0 {
        let pn_flags = reader.u32()?;
        if pn_flags & !7 != 0 {
            return Err(Failure::request("pageNumbers payload has unknown flags"));
        }
        let position = match reader.u32()? {
            0 => PageNumberPosition::BottomCenter,
            1 => PageNumberPosition::BottomLeft,
            2 => PageNumberPosition::BottomRight,
            3 => PageNumberPosition::TopCenter,
            4 => PageNumberPosition::TopLeft,
            5 => PageNumberPosition::TopRight,
            _ => return Err(Failure::request("unknown page number position")),
        };
        let start_page = reader.u32()?;
        let font_size = reader.f64()?;
        let margin = reader.f64()?;
        let opacity = reader.f64()?;
        let color = reader.rgb()?;
        let format = reader.string()?;
        let pages = if pn_flags & 4 != 0 {
            Some(reader.page_ranges()?)
        } else {
            None
        };
        Some(PageNumbersOptions {
            bold: pn_flags & 1 != 0,
            color,
            font_size,
            format,
            margin,
            opacity,
            pages,
            position,
            skip_first_page: pn_flags & 2 != 0,
            start_page,
        })
    } else {
        None
    };
    let watermark = if flags & 4 != 0 {
        let wm_flags = reader.u32()?;
        if wm_flags & !31 != 0 {
            return Err(Failure::request("watermark payload has unknown flags"));
        }
        let angle_degrees = reader.f64()?;
        let opacity = reader.f64()?;
        let raw_font_size = reader.f64()?;
        let color = reader.rgb()?;
        let text = reader.string()?;
        let pages = if wm_flags & 16 != 0 {
            Some(reader.page_ranges()?)
        } else {
            None
        };
        Some(WatermarkOptions {
            angle_degrees,
            bold: wm_flags & 1 != 0,
            color,
            font_size: (wm_flags & 8 != 0).then_some(raw_font_size),
            layer: if wm_flags & 4 != 0 {
                OverlayLayer::Behind
            } else {
                OverlayLayer::Above
            },
            opacity,
            pages,
            text,
            tiled: wm_flags & 2 != 0,
        })
    } else {
        None
    };
    reader.finish()?;
    Ok(OverlayOptions {
        invalidate_signatures: flags & 1 != 0,
        page_numbers,
        watermark,
    })
}

#[cfg(feature = "tools")]
/// # Safety
///
/// `pdf_ptr` and `payload_ptr` must satisfy [`view`] for their lengths until the call returns.
#[unsafe(no_mangle)]
pub(crate) unsafe extern "C" fn pdf_core_overlay(
    pdf_ptr: *const u8,
    pdf_len: usize,
    payload_ptr: *const u8,
    payload_len: usize,
) -> *mut u8 {
    // SAFETY: forwarded from this function's contract.
    let pdf = unsafe { view(pdf_ptr, pdf_len) };
    // SAFETY: forwarded from this function's contract.
    let payload = unsafe { view(payload_ptr, payload_len) };
    finish(pdf.and_then(|bytes| {
        let options = decode_overlay(payload?)?;
        bytes_result(&apply_overlay(bytes, &options, &Limits::default())?)
    }))
}

#[cfg(feature = "tools")]
fn decode_redact(payload: &[u8]) -> Outcome<RedactionRequest> {
    let mut reader = PayloadReader::new(payload);
    if reader.u32()? != REDACT_MAGIC || reader.u32()? != REDACT_VERSION {
        return Err(Failure::request("redact payload version is unsupported"));
    }
    let flags = reader.u32()?;
    if flags & !7 != 0 {
        return Err(Failure::request("redact payload has unknown flags"));
    }
    let fill_color = [reader.f64()?, reader.f64()?, reader.f64()?];
    let label = if flags & 4 != 0 {
        Some(reader.string()?)
    } else {
        None
    };
    let target_count = widen(reader.u32()?);
    let mut targets = Vec::with_capacity(target_count.min(4_096));
    for _ in 0..target_count {
        let page_index = reader.u32()?;
        let rect_count = widen(reader.u32()?);
        let mut rects = Vec::with_capacity(rect_count.min(4_096));
        for _ in 0..rect_count {
            rects.push(reader.rect()?);
        }
        targets.push(PageRedaction { page_index, rects });
    }
    reader.finish()?;
    Ok(RedactionRequest {
        fill_color,
        invalidate_signatures: flags & 1 != 0,
        label,
        strip_metadata: flags & 2 != 0,
        targets,
    })
}

#[cfg(feature = "tools")]
fn encode_redact(report: &RedactionReport) -> Outcome<Writer> {
    let mut out = Writer::with_capacity(32_usize.saturating_add(report.bytes.len()));
    out.u32(REDACT_MAGIC);
    out.u32(REDACT_VERSION);
    out.u64(report.redacted_pages);
    out.u64(report.redacted_text_ops);
    out.u64(report.redacted_image_ops);
    out.bytes(&report.bytes);
    out.done()
}

#[cfg(feature = "tools")]
/// # Safety
///
/// `pdf_ptr` and `payload_ptr` must satisfy [`view`] for their lengths until the call returns.
#[unsafe(no_mangle)]
pub(crate) unsafe extern "C" fn pdf_core_redact(
    pdf_ptr: *const u8,
    pdf_len: usize,
    payload_ptr: *const u8,
    payload_len: usize,
) -> *mut u8 {
    // SAFETY: forwarded from this function's contract.
    let pdf = unsafe { view(pdf_ptr, pdf_len) };
    // SAFETY: forwarded from this function's contract.
    let payload = unsafe { view(payload_ptr, payload_len) };
    finish(pdf.and_then(|bytes| {
        let request = decode_redact(payload?)?;
        let report = redact(bytes, &request, &Limits::default())?;
        encode_redact(&report)
    }))
}

#[cfg(feature = "tools")]
fn decode_ocr_layer(payload: &[u8]) -> Outcome<(OcrLayerOptions, Vec<OcrLayerPage>)> {
    let mut reader = PayloadReader::new(payload);
    if reader.u32()? != OCR_LAYER_MAGIC || reader.u32()? != OCR_LAYER_VERSION {
        return Err(Failure::request("OCR layer payload version is unsupported"));
    }
    let flags = reader.u32()?;
    if flags & !1 != 0 {
        return Err(Failure::request("OCR layer payload has unknown flags"));
    }
    let page_count = widen(reader.u32()?);
    let mut pages = Vec::with_capacity(page_count.min(4_096));
    for _ in 0..page_count {
        let page_index = reader.u32()?;
        let word_count = widen(reader.u32()?);
        let mut words = Vec::with_capacity(word_count.min(0x4000));
        for _ in 0..word_count {
            let rect = reader.rect()?;
            let text = reader.string()?;
            words.push(OcrLayerWord { rect, text });
        }
        pages.push(OcrLayerPage { page_index, words });
    }
    reader.finish()?;
    Ok((
        OcrLayerOptions {
            invalidate_signatures: flags & 1 != 0,
        },
        pages,
    ))
}

#[cfg(feature = "tools")]
/// # Safety
///
/// `pdf_ptr` and `payload_ptr` must satisfy [`view`] for their lengths until the call returns.
#[unsafe(no_mangle)]
pub(crate) unsafe extern "C" fn pdf_core_embed_ocr_text_layer(
    pdf_ptr: *const u8,
    pdf_len: usize,
    payload_ptr: *const u8,
    payload_len: usize,
) -> *mut u8 {
    // SAFETY: forwarded from this function's contract.
    let pdf = unsafe { view(pdf_ptr, pdf_len) };
    // SAFETY: forwarded from this function's contract.
    let payload = unsafe { view(payload_ptr, payload_len) };
    finish(pdf.and_then(|bytes| {
        let (options, pages) = decode_ocr_layer(payload?)?;
        bytes_result(&embed_ocr_text_layer(
            bytes,
            &pages,
            &options,
            &Limits::default(),
        )?)
    }))
}

#[cfg(feature = "tools")]
/// # Safety
///
/// `pdf_ptr` and `password_ptr` must satisfy [`view`] for their lengths until the call returns.
#[unsafe(no_mangle)]
pub(crate) unsafe extern "C" fn pdf_core_decrypt(
    pdf_ptr: *const u8,
    pdf_len: usize,
    password_ptr: *const u8,
    password_len: usize,
) -> *mut u8 {
    // SAFETY: forwarded from this function's contract.
    let pdf = unsafe { view(pdf_ptr, pdf_len) };
    // SAFETY: forwarded from this function's contract.
    let password = unsafe { view(password_ptr, password_len) };
    finish(pdf.and_then(|bytes| bytes_result(&decrypt_pdf(bytes, password?, &Limits::default())?)))
}

#[cfg(feature = "tools")]
fn decode_diff_options(payload: &[u8]) -> Outcome<DiffOptions> {
    let mut reader = PayloadReader::new(payload);
    if reader.u32()? != DIFF_MAGIC || reader.u32()? != DIFF_VERSION {
        return Err(Failure::request("diff payload version is unsupported"));
    }
    let flags = reader.u32()?;
    if flags & !1 != 0 {
        return Err(Failure::request("diff payload has unknown flags"));
    }
    let raw_tolerance = reader.u32()?;
    let pixel_tolerance = u8::try_from(raw_tolerance)
        .map_err(|_err| Failure::request("pixelTolerance must be between 0 and 255"))?;
    let render_scale = reader.f64()?;
    reader.finish()?;
    Ok(DiffOptions {
        check_visual: flags & 1 != 0,
        pixel_tolerance,
        render_scale,
    })
}

#[cfg(feature = "tools")]
fn encode_diff(report: &PdfDiffReport) -> Outcome<Writer> {
    let mut out = Writer::with_capacity(64);
    out.u32(DIFF_MAGIC);
    out.u32(DIFF_VERSION);
    out.u32(u32::from(report.identical));
    out.u32(report.left_pages);
    out.u32(report.right_pages);
    out.u32(len32(report.pages.len())?);
    for page in &report.pages {
        out.u32(page.page_index);
        out.u32(match page.status {
            PageDiffStatus::Identical => 0,
            PageDiffStatus::TextChanged => 1,
            PageDiffStatus::VisualOnlyChanged => 2,
            PageDiffStatus::TextAndVisualChanged => 3,
            PageDiffStatus::AddedPage => 4,
            PageDiffStatus::RemovedPage => 5,
        });
        out.f64(page.visual_diff_ratio);
        out.u32(len32(page.changed_regions.len())?);
        for region in &page.changed_regions {
            out.boxed(region);
        }
        out.u32(len32(page.text_changes.len())?);
        for change in &page.text_changes {
            out.u32(match change.kind {
                DiffChangeKind::Added => 0,
                DiffChangeKind::Modified => 1,
                DiffChangeKind::Removed => 2,
            });
            out.u32(
                u32::from(change.has_numeric_change)
                    | (u32::from(change.left_text.is_some()) << 1_i32)
                    | (u32::from(change.right_text.is_some()) << 2_i32),
            );
            if let Some(left_text) = &change.left_text {
                sized_bytes(&mut out, left_text.as_bytes())?;
            }
            if let Some(right_text) = &change.right_text {
                sized_bytes(&mut out, right_text.as_bytes())?;
            }
        }
    }
    out.done()
}

#[cfg(feature = "tools")]
/// # Safety
///
/// `left_ptr`, `right_ptr`, and `payload_ptr` must satisfy [`view`] for their lengths until the call returns.
#[unsafe(no_mangle)]
pub(crate) unsafe extern "C" fn pdf_core_diff(
    left_ptr: *const u8,
    left_len: usize,
    right_ptr: *const u8,
    right_len: usize,
    payload_ptr: *const u8,
    payload_len: usize,
) -> *mut u8 {
    // SAFETY: forwarded from this function's contract.
    let left = unsafe { view(left_ptr, left_len) };
    // SAFETY: forwarded from this function's contract.
    let right = unsafe { view(right_ptr, right_len) };
    // SAFETY: forwarded from this function's contract.
    let payload = unsafe { view(payload_ptr, payload_len) };
    finish((|| {
        let options = decode_diff_options(payload?)?;
        let report = diff_pdfs(left?, right?, &options, &Limits::default())?;
        encode_diff(&report)
    })())
}

#[cfg(feature = "tools")]
fn decode_sanitize(payload: &[u8]) -> Outcome<SanitizePdfOptions> {
    let mut reader = PayloadReader::new(payload);
    if reader.u32()? != SANITIZE_MAGIC || reader.u32()? != SANITIZE_VERSION {
        return Err(Failure::request("sanitize payload version is unsupported"));
    }
    let flags = reader.u32()?;
    if flags & !63 != 0 {
        return Err(Failure::request("sanitize payload has unknown flags"));
    }
    reader.finish()?;
    Ok(SanitizePdfOptions {
        invalidate_signatures: flags & 1 != 0,
        strip_javascript: flags & 2 != 0,
        strip_actions: flags & 4 != 0,
        strip_attachments: flags & 8 != 0,
        strip_metadata: flags & 16 != 0,
        strip_hidden_text: flags & 32 != 0,
    })
}

#[cfg(feature = "tools")]
fn encode_sanitize(result: &SanitizedPdf) -> Outcome<Writer> {
    let mut out = Writer::with_capacity(48_usize.saturating_add(result.bytes.len()));
    out.u32(SANITIZE_MAGIC);
    out.u32(SANITIZE_VERSION);
    out.u64(result.stats.javascript_removed);
    out.u64(result.stats.actions_removed);
    out.u64(result.stats.attachments_removed);
    out.u64(result.stats.metadata_removed);
    out.u64(result.stats.hidden_text_ops_removed);
    out.bytes(&result.bytes);
    out.done()
}

#[cfg(feature = "tools")]
/// # Safety
///
/// `pdf_ptr` and `payload_ptr` must satisfy [`view`] for their lengths until the call returns.
#[unsafe(no_mangle)]
pub(crate) unsafe extern "C" fn pdf_core_sanitize(
    pdf_ptr: *const u8,
    pdf_len: usize,
    payload_ptr: *const u8,
    payload_len: usize,
) -> *mut u8 {
    // SAFETY: forwarded from this function's contract.
    let pdf = unsafe { view(pdf_ptr, pdf_len) };
    // SAFETY: forwarded from this function's contract.
    let payload = unsafe { view(payload_ptr, payload_len) };
    finish(pdf.and_then(|bytes| {
        let options = decode_sanitize(payload?)?;
        let result = sanitize_pdf(bytes, options, &Limits::default())?;
        encode_sanitize(&result)
    }))
}

/// # Safety
///
/// `pdf_ptr` and `request_ptr` must satisfy [`view`] for their lengths until the call returns.
#[unsafe(no_mangle)]
pub(crate) unsafe extern "C" fn pdf_core_prepare_signature(
    pdf_ptr: *const u8,
    pdf_len: usize,
    request_ptr: *const u8,
    request_len: usize,
) -> *mut u8 {
    // SAFETY: forwarded from this function's contract.
    let pdf = unsafe { view(pdf_ptr, pdf_len) };
    // SAFETY: forwarded from this function's contract.
    let request = unsafe { view(request_ptr, request_len) };
    finish(pdf.and_then(|bytes| {
        let (update, sha256, sha512) =
            prepare_signature_parts(&DocumentRevisions::new(bytes), request?, &Limits::default())?;
        encode_preparation(bytes, &update, &sha256, sha512.as_deref())
    }))
}

/// # Safety
///
/// `pdf_ptr` and `request_ptr` must satisfy [`view`] for their lengths until the call returns.
#[unsafe(no_mangle)]
pub(crate) unsafe extern "C" fn pdf_core_prepare_signature_update(
    pdf_ptr: *const u8,
    pdf_len: usize,
    request_ptr: *const u8,
    request_len: usize,
) -> *mut u8 {
    // SAFETY: forwarded from this function's contract.
    let pdf = unsafe { view(pdf_ptr, pdf_len) };
    // SAFETY: forwarded from this function's contract.
    let request = unsafe { view(request_ptr, request_len) };
    finish(pdf.and_then(|bytes| {
        with_revision(bytes, pdf_len, |revision| {
            encode_preparation_update(&prepare_signature_update_in(
                revision,
                request?,
                &Limits::default(),
            )?)
        })
    }))
}

/// # Safety
///
/// Both pointer and length pairs must satisfy the contract of `view`.
#[unsafe(no_mangle)]
pub(crate) unsafe extern "C" fn pdf_core_add_signature_fields(
    pdf_ptr: *const u8,
    pdf_len: usize,
    request_ptr: *const u8,
    request_len: usize,
) -> *mut u8 {
    // SAFETY: forwarded from this function's contract.
    let pdf = unsafe { view(pdf_ptr, pdf_len) };
    // SAFETY: forwarded from this function's contract.
    let request = unsafe { view(request_ptr, request_len) };
    finish(pdf.and_then(|bytes| {
        with_revision(bytes, pdf_len, |revision| {
            bytes_result(&add_signature_fields_in(
                revision,
                request?,
                &Limits::default(),
            )?)
        })
    }))
}

#[cfg(feature = "tools")]
/// # Safety
///
/// Both pointer and length pairs must satisfy the contract of `view`.
#[unsafe(no_mangle)]
pub(crate) unsafe extern "C" fn pdf_core_add_rubric_fields(
    pdf_ptr: *const u8,
    pdf_len: usize,
    request_ptr: *const u8,
    request_len: usize,
) -> *mut u8 {
    // SAFETY: forwarded from this function's contract.
    let pdf = unsafe { view(pdf_ptr, pdf_len) };
    // SAFETY: forwarded from this function's contract.
    let request = unsafe { view(request_ptr, request_len) };
    finish(pdf.and_then(|bytes| {
        with_revision(bytes, pdf_len, |revision| {
            bytes_result(&add_rubric_fields(revision, request?, &Limits::default())?)
        })
    }))
}

/// # Safety
///
/// `pdf_ptr` must satisfy [`view`] for `pdf_len` until the call returns.
#[unsafe(no_mangle)]
pub(crate) unsafe extern "C" fn pdf_core_signature_fields(
    pdf_ptr: *const u8,
    pdf_len: usize,
) -> *mut u8 {
    // SAFETY: forwarded from this function's contract.
    let pdf = unsafe { view(pdf_ptr, pdf_len) };
    finish(pdf.and_then(|bytes| {
        with_revision(bytes, pdf_len, |revision| {
            encode_signature_fields(&signature_fields_in(revision, &Limits::default())?)
        })
    }))
}

/// # Safety
///
/// `pdf_ptr` must satisfy [`view`] for `pdf_len` until the call returns.
#[unsafe(no_mangle)]
pub(crate) unsafe extern "C" fn pdf_core_revision_changes(
    pdf_ptr: *const u8,
    pdf_len: usize,
    from_revision_end: usize,
) -> *mut u8 {
    // SAFETY: forwarded from this function's contract.
    let pdf = unsafe { view(pdf_ptr, pdf_len) };
    finish(pdf.and_then(|bytes| {
        with_revision(bytes, pdf_len, |revision| {
            encode_revision_changes(&revision_changes_in(
                revision,
                from_revision_end,
                &Limits::default(),
            )?)
        })
    }))
}

/// # Safety
/// The input must satisfy [`view`] until the call returns.
#[unsafe(no_mangle)]
pub(crate) unsafe extern "C" fn pdf_core_read_validation_data(
    pdf_ptr: *const u8,
    pdf_len: usize,
) -> *mut u8 {
    // SAFETY: forwarded from the function's contract.
    let pdf = unsafe { view(pdf_ptr, pdf_len) };
    finish(pdf.and_then(|bytes| {
        let evidence = with_revision(bytes, pdf_len, |revision| {
            read_validation_data_in(revision, &Limits::default())
        })?;
        let mut out = Writer::with_capacity(32);
        for list in evidence {
            out.u32(len32(list.len())?);
            for der in list {
                sized_bytes(&mut out, &der)?;
            }
        }
        out.done()
    }))
}

/// # Safety
/// The inputs must satisfy [`view`] until the call returns.
#[unsafe(no_mangle)]
pub(crate) unsafe extern "C" fn pdf_core_add_validation_data(
    pdf_ptr: *const u8,
    pdf_len: usize,
    payload_ptr: *const u8,
    payload_len: usize,
) -> *mut u8 {
    // SAFETY: forwarded from the function's contract.
    let pdf = unsafe { view(pdf_ptr, pdf_len) };
    // SAFETY: forwarded from the function's contract.
    let payload = unsafe { view(payload_ptr, payload_len) };
    finish(pdf.and_then(|bytes| {
        let data = payload?;
        let appendix = with_revision(bytes, pdf_len, |revision| {
            add_validation_data_in(revision, data, &Limits::default())
        })?;
        bytes_result(&appendix)
    }))
}

/// # Safety
/// The input must satisfy [`view`] until the call returns.
#[unsafe(no_mangle)]
pub(crate) unsafe extern "C" fn pdf_core_prepare_document_timestamp(
    pdf_ptr: *const u8,
    pdf_len: usize,
) -> *mut u8 {
    // SAFETY: forwarded from the function's contract.
    let pdf = unsafe { view(pdf_ptr, pdf_len) };
    finish(pdf.and_then(|bytes| {
        let update = with_revision(bytes, pdf_len, |revision| {
            prepare_document_timestamp_in(revision, &Limits::default())
        })?;
        encode_preparation_update(&update)
    }))
}

/// # Safety
/// The inputs must satisfy [`view`] until the call returns.
#[unsafe(no_mangle)]
pub(crate) unsafe extern "C" fn pdf_core_add_document_timestamp(
    pdf_ptr: *const u8,
    pdf_len: usize,
    payload_ptr: *const u8,
    payload_len: usize,
) -> *mut u8 {
    // SAFETY: forwarded from the function's contract.
    let pdf = unsafe { view(pdf_ptr, pdf_len) };
    // SAFETY: forwarded from the function's contract.
    let payload = unsafe { view(payload_ptr, payload_len) };
    finish(pdf.and_then(|bytes| {
        let token = payload?;
        let appendix = with_revision(bytes, pdf_len, |revision| {
            add_document_timestamp_in(revision, token, &Limits::default())
        })?;
        bytes_result(&appendix)
    }))
}

#[cfg(feature = "tools")]
/// # Safety
///
/// `payload_ptr` must satisfy [`view`] for `payload_len` until the call returns.
#[unsafe(no_mangle)]
pub(crate) unsafe extern "C" fn pdf_core_merge(
    payload_ptr: *const u8,
    payload_len: usize,
    flags: u32,
) -> *mut u8 {
    // SAFETY: forwarded from this function's contract.
    let payload = unsafe { view(payload_ptr, payload_len) };
    finish(payload.and_then(|bytes| {
        let (sources, selections) = merge_request(bytes)?;
        let layout = if flags & MERGE_OBJECT_STREAMS == 0 {
            Packing::Classic
        } else {
            Packing::ObjectStreams
        };
        let widgets = if flags & MERGE_DROP_WIDGETS == 0 {
            Widgets::Keep
        } else {
            Widgets::Drop
        };
        let output = merge(
            &sources,
            &selections,
            widgets,
            layout,
            &Options {
                invalidate_signatures: flags & MERGE_INVALIDATE_SIGNATURES != 0,
            },
            &Limits::default(),
        )?;
        bytes_result(&output)
    }))
}

/// # Safety
///
/// `pdf_ptr` and `payload_ptr` must satisfy [`view`] for their lengths until the call returns.
#[cfg(feature = "tools")]
#[unsafe(no_mangle)]
pub(crate) unsafe extern "C" fn pdf_core_split(
    pdf_ptr: *const u8,
    pdf_len: usize,
    payload_ptr: *const u8,
    payload_len: usize,
) -> *mut u8 {
    // SAFETY: forwarded from this function's contract.
    let pdf = unsafe { view(pdf_ptr, pdf_len) };
    // SAFETY: forwarded from this function's contract.
    let payload = unsafe { view(payload_ptr, payload_len) };
    finish(pdf.and_then(|bytes| encode_split(&split_payload(bytes, payload?, &Limits::default())?)))
}

/// # Safety
///
/// `pdf_ptr` and `payload_ptr` must satisfy [`view`] for their lengths until the call returns.
#[cfg(feature = "tools")]
#[unsafe(no_mangle)]
pub(crate) unsafe extern "C" fn pdf_core_transform(
    pdf_ptr: *const u8,
    pdf_len: usize,
    payload_ptr: *const u8,
    payload_len: usize,
) -> *mut u8 {
    // SAFETY: forwarded from this function's contract.
    let pdf = unsafe { view(pdf_ptr, pdf_len) };
    // SAFETY: forwarded from this function's contract.
    let payload = unsafe { view(payload_ptr, payload_len) };
    finish(pdf.and_then(|bytes| bytes_result(&from_payload(bytes, payload?, &Limits::default())?)))
}

/// # Safety
///
/// `pdf_ptr` must satisfy [`view`] for `pdf_len` until the call returns.
#[unsafe(no_mangle)]
pub(crate) unsafe extern "C" fn pdf_core_revision_complete(
    pdf_ptr: *const u8,
    pdf_len: usize,
    end: usize,
) -> u32 {
    // SAFETY: forwarded from this function's contract.
    let pdf = unsafe { view(pdf_ptr, pdf_len) };
    pdf.map_or(0, |bytes| u32::from(revision_complete(bytes, end)))
}

/// # Safety
///
/// `pdf_ptr` must satisfy [`view`] for `pdf_len` until the call returns.
#[unsafe(no_mangle)]
pub(crate) unsafe extern "C" fn pdf_core_signatures(
    pdf_ptr: *const u8,
    pdf_len: usize,
    mode: u32,
) -> *mut u8 {
    // SAFETY: forwarded from this function's contract.
    let pdf = unsafe { view(pdf_ptr, pdf_len) };
    finish(pdf.and_then(|bytes| {
        let analysis = match mode {
            0 => Analysis::Scan,
            1 => Analysis::Dictionaries,
            2 => Analysis::Verification,
            _ => return Err(Failure::request("unknown signature analysis mode")),
        };
        with_revision(bytes, pdf_len, |revision| {
            encode_signatures(&revision.analyze(analysis))
        })
    }))
}

#[cfg(feature = "tools")]
/// # Safety
///
/// `pdf_ptr` and `pages_ptr` must satisfy [`view`] for their lengths until the call returns.
#[unsafe(no_mangle)]
pub(crate) unsafe extern "C" fn pdf_core_render(
    pdf_ptr: *const u8,
    pdf_len: usize,
    flags: u32,
    pages_ptr: *const u32,
    pages_len: usize,
    scale: f64,
) -> *mut u8 {
    // SAFETY: forwarded from this function's contract.
    let request = unsafe { Request::from_raw(pdf_ptr, pdf_len, flags, pages_ptr, pages_len) };
    finish(request.and_then(|inner_request| {
        let pages = render::render_pages(
            inner_request.pdf,
            page_request(inner_request.flags, inner_request.pages)?,
            scale,
            &Limits::default(),
        )?;
        encode_render(&pages)
    }))
}

#[cfg(feature = "tools")]
#[unsafe(no_mangle)]
pub(crate) extern "C" fn pdf_core_lazy_open(
    size: usize,
    probe: usize,
    gap: usize,
    round_bytes: usize,
) -> u32 {
    if size > Limits::default().max_pdf_bytes {
        return 0;
    }
    DOCUMENTS.with_borrow_mut(|documents| {
        documents
            .insert(Resident::Lazy(Box::new(Lazy::new(
                size,
                Tuning {
                    gap,
                    probe,
                    round_bytes,
                },
            ))))
            .map_or(0, DocumentHandle::raw)
    })
}

#[cfg(feature = "tools")]
#[unsafe(no_mangle)]
pub(crate) extern "C" fn pdf_core_lazy_close(handle: u32) {
    DOCUMENTS.with_borrow_mut(|documents| {
        if matches!(documents.get(handle), Some(Resident::Lazy(_))) {
            drop(documents.remove(handle));
        }
    });
}

#[cfg(feature = "tools")]
/// # Safety
///
/// `data` must satisfy [`view`] for `length` until the call returns.
#[unsafe(no_mangle)]
pub(crate) unsafe extern "C" fn pdf_core_lazy_feed(
    handle: u32,
    offset: usize,
    data: *const u8,
    length: usize,
) -> u32 {
    // SAFETY: forwarded from this function's contract.
    let supplied = unsafe { view(data, length) };
    DOCUMENTS.with_borrow_mut(
        |all| match (all.get(handle).and_then(Resident::lazy), supplied) {
            (Some(document), Ok(bytes)) => u32::from(document.feed(offset, bytes)),
            (None, _) | (Some(_), Err(_)) => 0,
        },
    )
}

#[cfg(feature = "tools")]
#[unsafe(no_mangle)]
pub(crate) extern "C" fn pdf_core_lazy_full_bytes(handle: u32) -> *const u8 {
    DOCUMENTS.with_borrow_mut(|all| {
        all.get(handle)
            .and_then(Resident::lazy)
            .and_then(|document| document.full_bytes())
            .map_or(ptr::null(), <[u8]>::as_ptr)
    })
}

#[cfg(feature = "tools")]
#[unsafe(no_mangle)]
pub(crate) extern "C" fn pdf_core_lazy_trim(handle: u32, limit: usize) -> usize {
    DOCUMENTS.with_borrow_mut(|all| {
        all.get(handle)
            .and_then(Resident::lazy)
            .map_or(0, |document| document.trim(limit))
    })
}

#[cfg(feature = "tools")]
fn encode_plan(plan: Plan) -> Outcome<Writer> {
    let mut out = Writer::with_capacity(4);
    let ranges = match plan {
        Plan::Ready => {
            out.u32(0);
            Vec::new()
        }
        Plan::Need(ranges) => {
            out.u32(1);
            ranges
        }
        Plan::Full(ranges) => {
            out.u32(if ranges.is_empty() { 2 } else { 3 });
            ranges
        }
        Plan::Failed(failure) => return Err(failure),
        Plan::Fallback => return Err(Failure::invalid("lazy recovery was not planned")),
    };
    for range in ranges {
        out.u32(len32(range.start)?);
        out.u32(len32(range.end.saturating_sub(range.start))?);
    }
    out.done()
}

#[cfg(feature = "tools")]
/// # Safety
///
/// `pages_ptr` must satisfy [`view`] for `pages_len` until the call returns.
#[unsafe(no_mangle)]
pub(crate) unsafe extern "C" fn pdf_core_lazy_plan(
    handle: u32,
    flags: u32,
    pages_ptr: *const u32,
    pages_len: usize,
    profile: u32,
) -> *mut u8 {
    // SAFETY: forwarded from this function's contract.
    let pages = unsafe { view(pages_ptr, pages_len) };
    finish(pages.and_then(|indexes| {
        DOCUMENTS.with_borrow_mut(|all| {
            let document = all
                .get(handle)
                .and_then(Resident::lazy)
                .ok_or_else(|| Failure::invalid("invalid lazy handle"))?;
            let limits = lazy_limits(profile);
            let selection = if profile == 5 && flags & (FLAG_TEXT | FLAG_GRAPHICS) == 0 {
                PageRequest::Indexes(Some([].as_slice()))
            } else if profile == 4 {
                if let [start, end] = indexes {
                    book::select(&(widen(*start)..widen(*end)), &limits)?
                } else {
                    return Err(Failure::request("expected a book page range"));
                }
            } else {
                page_request(flags, (flags & FLAG_PAGE_INDEXES != 0).then_some(indexes))?
            };
            let purpose = if profile == 2 {
                Purpose::Render
            } else {
                Purpose::Text
            };
            let recovery = if flags & FLAG_LAZY_RECOVER == 0 {
                Recovery::Lazy
            } else {
                Recovery::FullRead
            };
            let plan = document.plan_with_recovery(selection, purpose, &limits, recovery);
            encode_plan(plan)
        })
    }))
}

#[cfg(feature = "tools")]
#[unsafe(no_mangle)]
pub(crate) unsafe extern "C" fn pdf_core_lazy_find_text(
    handle: u32,
    flags: u32,
    query_ptr: *const u8,
    query_len: usize,
    occurrence: u32,
) -> *mut u8 {
    // SAFETY: forwarded from this function's contract.
    let raw = unsafe { view(query_ptr, query_len) };
    finish(DOCUMENTS.with_borrow_mut(|all| {
        let lazy = all
            .get(handle)
            .and_then(Resident::lazy)
            .ok_or_else(|| Failure::invalid("invalid lazy handle"))?;
        let limits = text_limits();
        let query = from_utf8(raw?)
            .map_err(|_error| Failure::request("text search query must be UTF-8"))?;
        let payload = lazy.execute(&limits, |document, pages| {
            let indexes = pages
                .iter()
                .map(|(index, _)| len32(*index))
                .collect::<Outcome<Vec<_>>>()?;
            let options = search_options(flags, query, occurrence, Some(indexes));
            encode_find_text(&find_text_opened(document, &options, &limits)?)
        })?;
        lazy_payload(lazy, payload)
    }))
}

#[cfg(feature = "tools")]
#[unsafe(no_mangle)]
pub(crate) extern "C" fn pdf_core_lazy_book(handle: u32, start: u32, end: u32) -> *mut u8 {
    finish(DOCUMENTS.with_borrow_mut(|all| {
        let lazy = all
            .get(handle)
            .and_then(Resident::lazy)
            .ok_or_else(|| Failure::invalid("invalid lazy handle"))?;
        let limits = text_limits();
        let payload = lazy.execute(&limits, |document, pages| {
            encode_book(|write| {
                book::write_opened(document, pages, widen(start)..widen(end), &limits, write)
            })
        })?;
        lazy_payload(lazy, payload)
    }))
}

#[cfg(feature = "tools")]
fn lazy_payload(lazy: &Lazy, payload: Option<Writer>) -> Outcome<Writer> {
    payload.map_or_else(
        || {
            if lazy.needs_ranges() {
                bytes_result(&1_u32.to_le_bytes())
            } else {
                bytes_result(&[])
            }
        },
        Ok,
    )
}

#[cfg(feature = "tools")]
fn lazy_limits(profile: u32) -> Limits {
    if profile == 2 {
        Limits::default()
    } else {
        text_limits()
    }
}

#[cfg(feature = "tools")]
#[unsafe(no_mangle)]
pub(crate) extern "C" fn pdf_core_lazy_run(
    handle: u32,
    profile: u32,
    flags: u32,
    scale: f64,
) -> *mut u8 {
    finish(DOCUMENTS.with_borrow_mut(|all| {
        let lazy = all
            .get(handle)
            .and_then(Resident::lazy)
            .ok_or_else(|| Failure::invalid("invalid lazy handle"))?;
        let limits = lazy_limits(profile);
        let payload = if profile == 2 {
            lazy.render(scale, &limits)?
                .map(|pages| encode_render(&pages))
                .transpose()?
        } else {
            lazy.execute(&limits, |document, pages| match profile {
                0 => encode_text(&layout::opened_text(
                    document,
                    pages,
                    &limits,
                    TextOptions {
                        markdown: flags & FLAG_MARKDOWN != 0,
                        drop_running: flags & FLAG_DROP_RUNNING != 0,
                        merge_across_pages: flags & FLAG_MERGE_TABLES != 0,
                    },
                )?),
                1 => encode_tables(&layout::opened_tables(
                    document,
                    pages,
                    &limits,
                    if flags & FLAG_MERGE_TABLES != 0 {
                        layout::TableMerge::AcrossPages
                    } else {
                        layout::TableMerge::PerPage
                    },
                    if flags & FLAG_DROP_RUNNING != 0 {
                        layout::RunningContent::Drop
                    } else {
                        layout::RunningContent::Keep
                    },
                )?),
                3 => {
                    encode_diagnostics(&diagnostics::opened_diagnostics(document, pages, &limits)?)
                }
                5 => {
                    let options = InspectOptions {
                        graphics: if flags & FLAG_GRAPHICS != 0 {
                            Graphics::Collect
                        } else {
                            Graphics::Skip
                        },
                        text: flags & FLAG_TEXT != 0,
                        links: flags & FLAG_LINKS != 0,
                        runs: flags & FLAG_RUNS != 0,
                        page_indexes: Some(
                            pages
                                .iter()
                                .map(|(index, _)| len32(*index))
                                .collect::<Outcome<Vec<_>>>()?,
                        ),
                    };
                    encode(&document::inspect_opened(document, &options, &limits)?)
                }
                _ => Err(Failure::invalid("invalid lazy profile")),
            })?
        };
        lazy_payload(lazy, payload)
    }))
}

#[cfg(feature = "zip-abi")]
include!("zip_payload.rs");

#[cfg(feature = "zip-abi")]
/// # Safety
///
/// `req_ptr` must satisfy [`view`] for `req_len` until the call returns.
#[unsafe(no_mangle)]
pub(crate) unsafe extern "C" fn pdf_core_zip_create(req_ptr: *const u8, req_len: usize) -> *mut u8 {
    // SAFETY: forwarded from this function's contract.
    let request = unsafe { view(req_ptr, req_len) };
    finish(request.and_then(|bytes| {
        let output = zip::create(bytes)?;
        encode_zip_create(&output)
    }))
}

#[cfg(feature = "zip-abi")]
/// # Safety
///
/// `req_ptr` must satisfy [`view`] for `req_len` until the call returns.
#[unsafe(no_mangle)]
pub(crate) unsafe extern "C" fn pdf_core_zip_extract(
    req_ptr: *const u8,
    req_len: usize,
) -> *mut u8 {
    // SAFETY: forwarded from this function's contract.
    let request = unsafe { view(req_ptr, req_len) };
    finish(request.and_then(|bytes| {
        let output = zip::extract(bytes)?;
        encode_zip_extract(&output)
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(feature = "tools")]
    use crate::test_pdf::assert_exact;
    use crate::test_pdf::document;
    use crate::test_pdf::page;
    use core::fmt::Write as _;
    use core::iter;
    use signature_kit_pdf_core::failure::FailureCode;
    use signature_kit_pdf_core::inspection::{
        LinkInfo, PageGraphics, PageInfo, PageText, TextItem,
    };
    #[cfg(not(feature = "tools"))]
    use signature_kit_pdf_core::num::widen;

    const LINKS_PDF: &[u8] = include_bytes!("../../pdf/tests/fixtures/pdf/links.pdf");

    const ROTATED_PDF: &[u8] = include_bytes!("../../pdf/tests/fixtures/pdf/rotated-cropped.pdf");

    struct Reader<'data> {
        at: usize,
        data: &'data [u8],
    }

    impl<'data> Reader<'data> {
        fn align(&mut self) {
            self.at = (self.at.saturating_add(7)) & !7;
        }

        fn f64(&mut self) -> f64 {
            f64::from_le_bytes(self.take(8).try_into().unwrap_or([0; 8]))
        }

        fn i32(&mut self) -> i32 {
            i32::from_le_bytes(self.take(4).try_into().unwrap_or([0; 4]))
        }

        fn rect(&mut self) -> [f64; 4] {
            [self.f64(), self.f64(), self.f64(), self.f64()]
        }

        fn take(&mut self, len: usize) -> &'data [u8] {
            let slice = self
                .data
                .get(self.at..self.at.saturating_add(len))
                .unwrap_or(&[]);
            assert_eq!(slice.len(), len, "read past the end");
            self.at = self.at.saturating_add(len);
            slice
        }

        fn u32(&mut self) -> u32 {
            u32::from_le_bytes(self.take(4).try_into().unwrap_or([0; 4]))
        }
    }

    struct Block {
        payload: Vec<u8>,
        ptr: *mut u8,
        status: u32,
        total: usize,
    }

    type Entry = unsafe extern "C" fn(*const u8, usize, u32, *const u32, usize) -> *mut u8;

    #[cfg(feature = "tools")]
    struct DecodedCell {
        bbox: [f64; 4],
        col: u32,
        row: u32,
        spans: (u32, u32),
        text: String,
    }

    #[cfg(feature = "tools")]
    struct DecodedTable {
        bbox: [f64; 4],
        cells: Vec<DecodedCell>,
        cols: u32,
        page_index: u32,
        rows: u32,
    }

    #[cfg(feature = "zip-abi")]
    #[derive(Default)]
    struct ZipExtractArgs {
        flags: u32,
        max_entries: u32,
        max_entry_bytes: u64,
        max_path_bytes: u32,
        max_ratio: u64,
        max_total_bytes: u64,
        ratio_threshold: u64,
    }

    fn decode_graphics(reader: &mut Reader<'_>) -> Vec<PageGraphics> {
        let graphics_count = if reader.at < reader.data.len() {
            let count = widen(reader.u32());
            let _: u32 = reader.u32();
            count
        } else {
            0
        };
        iter::repeat_with(|| {
            let page_index = reader.u32();
            let ruling_count = widen(reader.u32());
            let image_count = widen(reader.u32());
            let _: u32 = reader.u32();
            let rulings = iter::repeat_with(|| {
                let [x0, y0, x1, y1] = reader.rect();
                [x0, y0, x1, y1, reader.f64()]
            })
            .take(ruling_count)
            .collect();
            let images = iter::repeat_with(|| reader.rect())
                .take(image_count)
                .collect();
            PageGraphics {
                images,
                page_index,
                rulings,
            }
        })
        .take(graphics_count)
        .collect()
    }

    fn decode(payload: &[u8]) -> Inspection {
        let mut reader = Reader {
            data: payload,
            at: 0,
        };
        assert_eq!(reader.u32(), MAGIC);
        assert_eq!(reader.u32(), VERSION);
        let page_count = reader.u32();
        let link_count = reader.u32();
        let text_count = reader.u32();
        let pages_offset = widen(reader.u32());
        let links_offset = widen(reader.u32());
        let text_offset = widen(reader.u32());
        assert_eq!(pages_offset, HEADER_LEN);
        assert_eq!(pages_offset & 7, 0);
        assert_eq!(links_offset & 7, 0);
        assert_eq!(text_offset & 7, 0);
        assert_eq!(
            links_offset,
            pages_offset.saturating_add((widen(page_count)).saturating_mul(PAGE_RECORD_LEN))
        );
        let pages = iter::repeat_with(|| {
            let media_box = reader.rect();
            let crop_box = reader.rect();
            let rotate = reader.i32();
            let _: u32 = reader.u32();
            let user_unit = reader.f64();
            PageInfo {
                crop_box,
                media_box,
                rotate,
                user_unit,
            }
        })
        .take(widen(page_count))
        .collect();
        assert_eq!(reader.at, links_offset);
        let records: Vec<_> = iter::repeat_with(|| {
            let rect = reader.rect();
            let page_index = reader.u32();
            let start = widen(reader.u32());
            let len = widen(reader.u32());
            let _: u32 = reader.u32();
            (rect, page_index, start, len)
        })
        .take(widen(link_count))
        .collect();
        let blob_len: usize = records.iter().map(|record| record.3).sum();
        let blob = reader.take(blob_len);
        let links = records
            .iter()
            .map(|(rect, page_index, start, len)| LinkInfo {
                page_index: *page_index,
                rect: *rect,
                uri: String::from_utf8_lossy(&blob[*start..(*start).saturating_add(*len)])
                    .into_owned(),
            })
            .collect();
        reader.align();
        assert_eq!(reader.at, text_offset);
        let text = iter::repeat_with(|| {
            let page_index = reader.u32();
            let item_count = widen(reader.u32());
            let text_len = widen(reader.u32());
            let _: u32 = reader.u32();
            let rects: Vec<([f64; 4], f64)> = iter::repeat_with(|| {
                let rect = reader.rect();
                (rect, reader.f64())
            })
            .take(item_count)
            .collect();
            let offsets: Vec<usize> = iter::repeat_with(|| widen(reader.u32()))
                .take(item_count.saturating_add(1))
                .collect();
            reader.align();
            let styles = reader.take(item_count).to_vec();
            reader.align();
            let strings = reader.take(text_len);
            reader.align();
            let units: Vec<u16> = str::from_utf8(strings).unwrap().encode_utf16().collect();
            assert_eq!(offsets.last().copied(), Some(units.len()));
            let items = rects
                .iter()
                .enumerate()
                .map(|(index, (rect, font_size))| TextItem {
                    rect: *rect,
                    font_size: *font_size,
                    style: styles[index],
                    text: String::from_utf16(
                        &units[offsets[index]..offsets[index.saturating_add(1)]],
                    )
                    .unwrap(),
                })
                .collect();
            PageText { items, page_index }
        })
        .take(widen(text_count))
        .collect();
        let graphics = decode_graphics(&mut reader);
        assert_eq!(reader.at, payload.len());
        Inspection {
            graphics,
            links,
            pages,
            text,
        }
    }

    fn sample() -> Inspection {
        Inspection {
            pages: vec![
                PageInfo {
                    media_box: [0.0, 0.0, 612.0, 792.0],
                    crop_box: [10.5, 20.25, 600.0, 780.0],
                    rotate: 90,
                    user_unit: 2.5,
                },
                PageInfo {
                    media_box: [-1.0, -2.0, 3.0, 4.0],
                    crop_box: [-1.0, -2.0, 3.0, 4.0],
                    rotate: -270,
                    user_unit: 1.0,
                },
            ],
            links: vec![
                LinkInfo {
                    page_index: 1,
                    rect: [1.0, 2.0, 3.0, 4.0],
                    uri: "https://example.com/a".to_owned(),
                },
                LinkInfo {
                    page_index: 0,
                    rect: [5.0, 6.0, 7.0, 8.0],
                    uri: "mailto:\u{fc}n\u{ef}@example.com".to_owned(),
                },
                LinkInfo {
                    page_index: 0,
                    rect: [0.0; 4],
                    uri: String::new(),
                },
            ],
            text: vec![
                PageText {
                    page_index: 0,
                    items: vec![
                        TextItem {
                            rect: [1.0, 2.0, 3.0, 4.0],
                            font_size: 11.0,
                            style: 1,
                            text: "Hello".to_owned(),
                        },
                        TextItem {
                            rect: [5.0, 6.0, 7.0, 8.0],
                            font_size: 9.5,
                            style: 2,
                            text: "mundo \u{2014} a\u{e7}\u{e3}o \u{1d11e}".to_owned(),
                        },
                        TextItem {
                            rect: [0.0; 4],
                            font_size: 0.0,
                            style: 0,
                            text: String::new(),
                        },
                    ],
                },
                PageText {
                    page_index: 1,
                    items: Vec::new(),
                },
            ],
            graphics: vec![
                PageGraphics {
                    page_index: 0,
                    rulings: vec![[1.0, 2.0, 3.0, 2.0, 0.5], [4.0, 5.0, 4.0, 9.0, 1.25]],
                    images: vec![[10.0, 20.0, 30.0, 40.0]],
                },
                PageGraphics {
                    page_index: 1,
                    rulings: Vec::new(),
                    images: Vec::new(),
                },
            ],
        }
    }

    #[test]
    fn round_trips_every_section() {
        let inspection = sample();
        let payload = encode(&inspection).map(Writer::payload).unwrap_or_default();
        assert_eq!(decode(&payload), inspection);
    }

    #[test]
    fn empty_inspection_is_header_only() {
        let payload = encode(&Inspection::default())
            .map(Writer::payload)
            .unwrap_or_default();
        assert_eq!(payload.len(), HEADER_LEN);
        assert_eq!(decode(&payload), Inspection::default());
    }
    #[test]
    fn payload_length_is_eight_byte_aligned() {
        let payload = encode(&sample()).map(Writer::payload).unwrap_or_default();
        assert_eq!(payload.len() & 7, 0);
    }

    #[test]
    fn float_sections_are_aligned_inside_the_payload() {
        let payload = encode(&sample()).map(Writer::payload).unwrap_or_default();
        let mut reader = Reader {
            data: &payload,
            at: 0,
        };
        let _: &[u8] = reader.take(20);
        let pages_offset = widen(reader.u32());
        let links_offset = widen(reader.u32());
        let text_offset = widen(reader.u32());
        assert_eq!(pages_offset & 7, 0);
        assert_eq!(links_offset & 7, 0);
        assert_eq!(text_offset & 7, 0);
    }

    fn call(bytes: &[u8], flags: u32, pages: &[u32]) -> Block {
        call_entry(pdf_core_inspect, bytes, flags, pages)
    }

    fn release(block: &Block) {
        // SAFETY: the block was published by this module with exactly `total` bytes.
        unsafe { pdf_core_free(block.ptr, block.total) };
    }

    #[cfg(feature = "tools")]
    fn call_text(bytes: &[u8], flags: u32, pages: &[u32]) -> Block {
        call_entry(pdf_core_text, bytes, flags, pages)
    }

    #[cfg(feature = "tools")]
    fn call_tables(bytes: &[u8], flags: u32, pages: &[u32]) -> Block {
        call_entry(pdf_core_tables, bytes, flags, pages)
    }

    #[expect(
        clippy::cast_ptr_alignment,
        reason = "pdf_core_alloc returns 8-byte aligned blocks, which satisfies u32"
    )]
    fn call_entry(entry: Entry, bytes: &[u8], flags: u32, pages: &[u32]) -> Block {
        let input = pdf_core_alloc(bytes.len());
        assert!(!input.is_null());
        // SAFETY: `input` holds `bytes.len()` writable bytes and does not overlap `bytes`.
        unsafe { ptr::copy_nonoverlapping(bytes.as_ptr(), input, bytes.len()) };
        let page_bytes = pages.len().saturating_mul(4);
        let indexes = pdf_core_alloc(page_bytes).cast::<u32>();
        assert!(!indexes.is_null());
        // SAFETY: `indexes` holds `page_bytes` writable bytes and does not overlap `pages`.
        unsafe { ptr::copy_nonoverlapping(pages.as_ptr(), indexes, pages.len()) };
        // SAFETY: both buffers were allocated above with the lengths passed here.
        let result = unsafe { entry(input, bytes.len(), flags, indexes, pages.len()) };
        // SAFETY: both blocks came from `pdf_core_alloc` with these exact lengths and are no longer used.
        unsafe { pdf_core_free(input, bytes.len()) };
        // SAFETY: as above.
        unsafe { pdf_core_free(indexes.cast::<u8>(), page_bytes) };
        adopt(result)
    }

    fn adopt(result: *mut u8) -> Block {
        assert!(!result.is_null());
        assert_eq!(result.addr() & 7, 0);
        // SAFETY: every published block starts with an `RESULT_HEADER_LEN` byte header.
        let header = unsafe { slice::from_raw_parts(result, RESULT_HEADER_LEN) };
        let [t0, t1, t2, t3, s0, s1, s2, s3] = <[u8; RESULT_HEADER_LEN]>::try_from(header).unwrap();
        let total = widen(u32::from_le_bytes([t0, t1, t2, t3]));
        let status = u32::from_le_bytes([s0, s1, s2, s3]);
        let tail = result.wrapping_add(RESULT_HEADER_LEN);
        // SAFETY: the header declares `total` bytes, and the payload is everything after the header.
        let payload =
            unsafe { slice::from_raw_parts(tail, total.saturating_sub(RESULT_HEADER_LEN)) }
                .to_vec();
        Block {
            ptr: result,
            total,
            status,
            payload,
        }
    }

    #[cfg(feature = "tools")]
    fn decode_text(payload: &[u8]) -> Vec<String> {
        let word = |at: usize| {
            widen(u32::from_le_bytes([
                payload[at],
                payload[at.saturating_add(1)],
                payload[at.saturating_add(2)],
                payload[at.saturating_add(3)],
            ]))
        };
        assert_eq!(u32::try_from(word(0)).unwrap(), TEXT_MAGIC);
        assert_eq!(u32::try_from(word(4)).unwrap(), TEXT_VERSION);
        let count = word(8);
        let text_len = word(12);
        let offsets_at = TEXT_HEADER_LEN;
        let blob_at = offsets_at
            .saturating_add((((count.saturating_add(1)).saturating_mul(4)).saturating_add(7)) & !7);
        assert_eq!(blob_at & 7, 0);
        assert_eq!(
            payload.len(),
            ((blob_at.saturating_add(text_len)).saturating_add(7)) & !7
        );
        (0..count)
            .map(|index| {
                let start = word(offsets_at.saturating_add(index.saturating_mul(4)));
                let end =
                    word(offsets_at.saturating_add((index.saturating_add(1)).saturating_mul(4)));
                String::from_utf8_lossy(
                    &payload[blob_at.saturating_add(start)..blob_at.saturating_add(end)],
                )
                .into_owned()
            })
            .collect()
    }

    #[cfg(feature = "tools")]
    fn table_pdf() -> Vec<u8> {
        use crate::test_pdf::{grid, text};
        let mut pages = Vec::new();
        for (index, shift) in [0.0_f64, 40.0_f64, 80.0_f64].into_iter().enumerate() {
            let mut content = grid(
                &[700.0_f64 - shift, 680.0_f64 - shift, 660.0_f64 - shift],
                &[50.0_f64, 200.0_f64, 350.0_f64],
            );
            content.push_str(&text(55.0, 688.0 - shift, 10.0, "Item | x"));
            content.push_str(&text(205.0, 688.0 - shift, 10.0, "Valor"));
            content.push_str(&text(55.0, 668.0 - shift, 10.0, "Cimento"));
            content.push_str(&text(205.0, 668.0 - shift, 10.0, "12,50"));
            content.push_str(&text(50.0, 770.0, 9.0, "Prefeitura de Marilac"));
            content.push_str(&text(50.0, 500.0 - shift, 10.0, &format!("Corpo {index}")));
            pages.push(page(content));
        }
        document(&pages, &[])
    }

    #[cfg(feature = "tools")]
    fn decode_tables(payload: &[u8]) -> Vec<DecodedTable> {
        let word = |at: usize| {
            u32::from_le_bytes([
                payload[at],
                payload[at.saturating_add(1)],
                payload[at.saturating_add(2)],
                payload[at.saturating_add(3)],
            ])
        };
        let float =
            |at: usize| f64::from_le_bytes(payload[at..at.saturating_add(8)].try_into().unwrap());
        let boxed = |at: usize| {
            [
                float(at),
                float(at.saturating_add(8)),
                float(at.saturating_add(16)),
                float(at.saturating_add(24)),
            ]
        };
        assert_eq!(word(0), TABLES_MAGIC);
        assert_eq!(word(4), TABLES_VERSION);
        let tables = widen(word(8));
        let cells = widen(word(12));
        let blob = (TABLES_HEADER_LEN.saturating_add(tables.saturating_mul(TABLE_RECORD_LEN)))
            .saturating_add(cells.saturating_mul(CELL_RECORD_LEN));
        assert_eq!(blob & 7, 0);
        assert_eq!(payload.len() & 7, 0);
        let mut at = TABLES_HEADER_LEN;
        let mut out = Vec::new();
        for _ in 0..tables {
            let count = widen(word(at.saturating_add(12)));
            let header = at;
            at = at.saturating_add(TABLE_RECORD_LEN);
            let mut decoded = Vec::new();
            for _ in 0..count {
                let start = blob.saturating_add(widen(word(at.saturating_add(48))));
                let len = widen(word(at.saturating_add(52)));
                decoded.push(DecodedCell {
                    row: word(at),
                    col: word(at.saturating_add(4)),
                    spans: (word(at.saturating_add(8)), word(at.saturating_add(12))),
                    bbox: boxed(at.saturating_add(16)),
                    text: String::from_utf8_lossy(&payload[start..start.saturating_add(len)])
                        .into_owned(),
                });
                at = at.saturating_add(CELL_RECORD_LEN);
            }
            out.push(DecodedTable {
                page_index: word(header),
                rows: word(header.saturating_add(4)),
                cols: word(header.saturating_add(8)),
                bbox: boxed(header.saturating_add(16)),
                cells: decoded,
            });
        }
        assert_eq!(at, blob);
        out
    }

    #[cfg(feature = "tools")]
    #[test]
    fn tables_round_trip_every_field() {
        let block = call_tables(&table_pdf(), 0, &[]);
        assert_eq!(block.status, STATUS_OK);
        let tables = decode_tables(&block.payload);
        assert_eq!(tables.len(), 3);
        let first = &tables[0];
        assert_eq!((first.page_index, first.rows, first.cols), (0, 2, 2));
        assert_exact(&first.bbox, &[50.0_f64, 660.0_f64, 350.0_f64, 700.0_f64]);
        assert_eq!(first.cells.len(), 4);
        let header = &first.cells[0];
        assert_eq!((header.row, header.col, header.spans), (0, 0, (1, 1)));
        assert_eq!(header.text, "Item | x");
        assert_exact(&header.bbox, &[50.0_f64, 680.0_f64, 200.0_f64, 700.0_f64]);
        assert_eq!(first.cells[3].text, "12,50");
        release(&block);
    }

    #[cfg(feature = "tools")]
    #[test]
    fn tables_honour_page_indexes_and_report_failures() {
        let pdf = table_pdf();
        let picked = call_tables(&pdf, FLAG_PAGE_INDEXES, &[2]);
        let tables = decode_tables(&picked.payload);
        assert_eq!(tables.len(), 1);
        assert_eq!(tables[0].page_index, 2);
        release(&picked);
        let missing = call_tables(&pdf, FLAG_PAGE_INDEXES, &[9]);
        assert_eq!(missing.status, u32::from(FailureCode::PageOutOfRange));
        release(&missing);
        let broken = call_tables(b"not a pdf", 0, &[]);
        assert_ne!(broken.status, STATUS_OK);
        release(&broken);
        let none = call_tables(LINKS_PDF, 0, &[]);
        assert_eq!(none.status, STATUS_OK);
        assert!(decode_tables(&none.payload).is_empty());
        release(&none);
    }

    #[cfg(feature = "tools")]
    #[test]
    fn text_flags_select_markdown_and_running_header_dropping() {
        let pdf = table_pdf();
        let plain = call_text(&pdf, 0, &[]);
        let plain_pages = decode_text(&plain.payload);
        assert_eq!(
            plain_pages[1],
            "Prefeitura de Marilac\n\nItem | x Valor\nCimento 12,50\n\nCorpo 1"
        );
        release(&plain);
        let dropped = call_text(&pdf, FLAG_DROP_RUNNING, &[]);
        let dropped_pages = decode_text(&dropped.payload);
        assert!(dropped_pages[0].starts_with("Prefeitura de Marilac"));
        assert!(!dropped_pages[1].contains("Prefeitura"));
        release(&dropped);
        let markdown = call_text(&pdf, FLAG_MARKDOWN | FLAG_DROP_RUNNING, &[]);
        let markdown_pages = decode_text(&markdown.payload);
        assert_eq!(
            markdown_pages[2],
            "| Item \\| x | Valor |\n| --- | --- |\n| Cimento | 12,50 |\n\nCorpo 2"
        );
        release(&markdown);
    }

    #[cfg(feature = "tools")]
    #[test]
    fn empty_tables_payload_is_header_only() {
        let payload = encode_tables(&[]).unwrap().payload();
        assert_eq!(payload.len(), TABLES_HEADER_LEN);
        assert_eq!(payload.len() & 7, 0);
    }

    #[cfg(feature = "tools")]
    #[test]
    fn text_returns_reading_order_pages() {
        let block = call_text(LINKS_PDF, 0, &[]);
        assert_eq!(block.status, STATUS_OK);
        let pages = decode_text(&block.payload);
        assert_eq!(pages.len(), 1);
        assert_ne!(pages[0].trim(), "");
        release(&block);
    }

    #[cfg(feature = "tools")]
    #[test]
    fn text_honours_page_indexes() {
        let all = call_text(LINKS_PDF, 0, &[]);
        let picked = call_text(LINKS_PDF, FLAG_PAGE_INDEXES, &[0, 0]);
        assert_eq!(picked.status, STATUS_OK);
        assert_eq!(decode_text(&picked.payload), decode_text(&all.payload));
        release(&all);
        release(&picked);
        let missing = call_text(LINKS_PDF, FLAG_PAGE_INDEXES, &[9]);
        assert_eq!(missing.status, u32::from(FailureCode::PageOutOfRange));
        assert_eq!(missing.status, 12);
        release(&missing);
    }

    #[cfg(feature = "tools")]
    #[test]
    fn text_failures_carry_code_and_reason() {
        let block = call_text(b"not a pdf", 0, &[]);
        assert_eq!(block.status, u32::from(FailureCode::InvalidPdf));
        let _: &str = str::from_utf8(&block.payload).unwrap();
        release(&block);
        let empty = call_text(b"", 0, &[]);
        assert_eq!(empty.status, u32::from(FailureCode::InvalidPdf));
        release(&empty);
    }

    #[cfg(feature = "tools")]
    #[test]
    fn text_covers_rotated_pages() {
        let block = call_text(ROTATED_PDF, 0, &[]);
        assert_eq!(block.status, STATUS_OK);
        assert!(
            decode_text(&block.payload)
                .iter()
                .any(|page| !page.is_empty())
        );
        release(&block);
    }

    #[test]
    fn inspect_returns_a_decodable_block() {
        let block = call(LINKS_PDF, FLAG_TEXT | FLAG_LINKS, &[]);
        assert_eq!(block.status, STATUS_OK);
        let decoded = decode(&block.payload);
        assert_eq!(decoded.pages.len(), 1);
        assert_eq!(decoded.links.len(), 3);
        assert_eq!(decoded.text.len(), 1);
        assert_eq!(decoded.text[0].page_index, 0);
        release(&block);
    }

    #[test]
    fn inspect_returns_graphics_only_when_requested() {
        let plain = call(LINKS_PDF, FLAG_TEXT, &[]);
        let rich = call(LINKS_PDF, FLAG_TEXT | FLAG_GRAPHICS, &[]);
        assert_eq!(plain.status, STATUS_OK);
        assert_eq!(rich.status, STATUS_OK);
        let plain_decoded = decode(&plain.payload);
        let rich_decoded = decode(&rich.payload);
        assert_eq!(plain_decoded.graphics, []);
        assert_eq!(rich_decoded.graphics.len(), 1);
        assert_eq!(rich_decoded.text, plain_decoded.text);
        release(&plain);
        release(&rich);
    }

    #[test]
    fn inspect_honours_flags() {
        let block = call(LINKS_PDF, 0, &[]);
        assert_eq!(block.status, STATUS_OK);
        let decoded = decode(&block.payload);
        assert_eq!(decoded.pages.len(), 1);
        assert_eq!(decoded.links, []);
        assert_eq!(decoded.text, []);
        release(&block);
    }

    #[test]
    fn inspect_forwards_page_indexes() {
        let wanted = call(ROTATED_PDF, FLAG_TEXT | FLAG_PAGE_INDEXES, &[0]);
        assert_eq!(wanted.status, STATUS_OK);
        let wanted_decoded = decode(&wanted.payload);
        assert_eq!(wanted_decoded.text.len(), 1);
        assert_eq!(wanted_decoded.text[0].page_index, 0);
        release(&wanted);
        let skipped = call(ROTATED_PDF, FLAG_TEXT | FLAG_PAGE_INDEXES, &[5]);
        assert_ne!(skipped.status, STATUS_OK);
        release(&skipped);
    }

    #[test]
    fn inspect_uses_extraction_limits_for_large_documents() {
        let mut content = String::from("BT /F1 10 Tf\n");
        for column in 0..18_u32 {
            for row in 0..700_u32 {
                if column.saturating_mul(700).saturating_add(row) < 12_000 {
                    let (x, y) = (column.saturating_mul(30), row.saturating_add(20));
                    writeln!(content, "1 0 0 1 {x} {y} Tm (a) Tj").unwrap();
                }
            }
        }
        content.push_str("ET\n");
        let pages: Vec<_> = iter::repeat_with(|| page(content.clone()))
            .take(9)
            .collect();
        let pdf = document(&pages, &[]);
        let block = call(&pdf, FLAG_TEXT, &[]);
        assert_eq!(block.status, STATUS_OK);
        let decoded = decode(&block.payload);
        assert_eq!(decoded.text.len(), 9);
        assert!(decoded.text.iter().all(|page| page.items.len() == 12_000));
        release(&block);
    }

    #[cfg(feature = "tools")]
    #[test]
    fn create_writes_blank_pages_that_reopen() {
        let sizes = [595.0_f64, 842.0_f64, 200.5_f64, 100.0_f64];
        // SAFETY: `sizes` lives for the whole call.
        let block = adopt(unsafe { pdf_core_create(sizes.as_ptr(), sizes.len()) });
        assert_eq!(block.status, STATUS_OK);
        let reopened = document::Document::open(&block.payload, &Limits::default()).unwrap();
        let pages = reopened.pages().unwrap();
        assert_eq!(pages.len(), 2);
        assert_eq!(
            pages[1].info().media_box,
            [0.0_f64, 0.0_f64, 200.5_f64, 100.0_f64]
        );
        release(&block);
        for invalid in [
            &[1.0_f64][..],
            &[],
            &[0.0_f64, 10.0_f64],
            &[f64::NAN, 1.0_f64],
            &[20_000.0_f64, 1.0_f64],
        ] {
            // SAFETY: `invalid` lives for the whole call.
            let rejected = adopt(unsafe { pdf_core_create(invalid.as_ptr(), invalid.len()) });
            assert_eq!(rejected.status, u32::from(FailureCode::InvalidRequest));
            release(&rejected);
        }
    }

    #[cfg(feature = "tools")]
    #[test]
    fn font_metrics_map_win_ansi_codes_to_unicode_and_widths() {
        let name = b"Helvetica-Bold";
        // SAFETY: `name` lives for the whole call.
        let block = adopt(unsafe { pdf_core_font_metrics(name.as_ptr(), name.len()) });
        assert_eq!(block.status, STATUS_OK);
        let mut reader = Reader {
            data: &block.payload,
            at: 0,
        };
        assert_eq!(reader.u32(), METRICS_MAGIC);
        assert_eq!(reader.u32(), METRICS_VERSION);
        let entries: Vec<(u16, u16)> = reader
            .take(1024)
            .as_chunks::<4>()
            .0
            .iter()
            .map(|&[low, high, width_low, width_high]| {
                (
                    u16::from_le_bytes([low, high]),
                    u16::from_le_bytes([width_low, width_high]),
                )
            })
            .collect();
        assert_eq!(entries[usize::from(b'A')], (0x41, 722));
        assert_eq!(entries[0x80], (0x20AC, 556));
        assert_eq!(entries[0xE3], (0xE3, 556));
        assert_eq!(entries[0x81], (0, 0));
        assert_eq!(entries[0x7F], (0, 0));
        assert_eq!(entries[0x10], (0, 0));
        release(&block);
        for rejected_name in [&b"Symbol"[..], b"Arial"] {
            // SAFETY: `rejected_name` lives for the whole call.
            let rejected = adopt(unsafe {
                pdf_core_font_metrics(rejected_name.as_ptr(), rejected_name.len())
            });
            assert_eq!(rejected.status, u32::from(FailureCode::InvalidRequest));
            release(&rejected);
        }
    }

    #[cfg(feature = "tools")]
    #[test]
    fn png_size_decodes_the_whole_image() {
        let mut png = vec![137, 80, 78, 71, 13, 10, 26, 10];
        let mut chunk = |kind: &[u8; 4], data: &[u8]| {
            png.extend_from_slice(&u32::try_from(data.len()).unwrap().to_be_bytes());
            png.extend_from_slice(kind);
            png.extend_from_slice(data);
            png.extend_from_slice(&[0, 0, 0, 0]);
        };
        chunk(b"IHDR", &[0, 0, 0, 2, 0, 0, 0, 1, 8, 0, 0, 0, 0]);
        chunk(b"IDAT", &zlib_compress(&[0, 1, 2]));
        chunk(b"IEND", &[]);
        // SAFETY: `png` lives for the whole call.
        let block = adopt(unsafe { pdf_core_png_size(png.as_ptr(), png.len()) });
        assert_eq!(block.status, STATUS_OK);
        let mut reader = Reader {
            data: &block.payload,
            at: 0,
        };
        assert_eq!((reader.u32(), reader.u32()), (2, 1));
        release(&block);
        png.push(0);
        // SAFETY: `png` lives for the whole call.
        let rejected = adopt(unsafe { pdf_core_png_size(png.as_ptr(), png.len()) });
        assert_eq!(rejected.status, u32::from(FailureCode::InvalidRequest));
        release(&rejected);
    }

    #[test]
    fn failures_carry_code_and_reason() {
        let block = call(b"not a pdf", 0, &[]);
        assert_eq!(block.status, u32::from(FailureCode::InvalidPdf));
        assert_ne!(block.payload, []);
        let _: &str = str::from_utf8(&block.payload).unwrap();
        release(&block);
    }

    #[test]
    fn empty_input_is_a_failure_not_a_crash() {
        let block = call(b"", 0, &[]);
        assert_eq!(block.status, u32::from(FailureCode::InvalidPdf));
        release(&block);
    }

    #[test]
    fn null_input_is_treated_as_empty() {
        // SAFETY: a null input pointer is documented as an empty buffer.
        let result = unsafe { pdf_core_inspect(ptr::null(), 10, 0, ptr::null(), 0) };
        let block = adopt(result);
        assert_eq!(block.status, u32::from(FailureCode::InvalidPdf));
        release(&block);
    }

    #[test]
    #[expect(
        clippy::cast_ptr_alignment,
        reason = "the test hands the ABI a deliberately misaligned page index pointer"
    )]
    fn misaligned_page_indexes_are_rejected() {
        let backing = pdf_core_alloc(16);
        let skewed = backing.wrapping_add(1).cast::<u32>();
        let input = b"%PDF-1.7\n";
        // SAFETY: the PDF pointer is valid; the page pointer is checked for alignment before it is read.
        let result =
            unsafe { pdf_core_inspect(input.as_ptr(), input.len(), FLAG_PAGE_INDEXES, skewed, 1) };
        let block = adopt(result);
        assert_eq!(block.status, u32::from(FailureCode::InvalidPdf));
        release(&block);
        // SAFETY: `backing` came from `pdf_core_alloc(16)`.
        unsafe { pdf_core_free(backing, 16) };
    }

    #[test]
    fn alloc_is_eight_byte_aligned_and_zero_len_safe() {
        for len in [0_usize, 1, 7, 8, 9, 1000] {
            let block = pdf_core_alloc(len);
            assert!(!block.is_null());
            assert_eq!(block.addr() & 7, 0);
            // SAFETY: `block` came from `pdf_core_alloc(len)`.
            unsafe { pdf_core_free(block, len) };
        }
        // SAFETY: freeing a null pointer is a documented no-op.
        unsafe { pdf_core_free(ptr::null_mut(), 0) };
    }

    #[test]
    fn alloc_rejects_impossible_sizes() {
        assert!(pdf_core_alloc(usize::MAX).is_null());
    }

    #[test]
    fn repeated_calls_do_not_leak_or_corrupt() {
        for _ in 0_i32..200_i32 {
            let block = call(LINKS_PDF, FLAG_TEXT | FLAG_LINKS, &[]);
            assert_eq!(block.status, STATUS_OK);
            release(&block);
        }
    }

    #[cfg(feature = "tools")]
    /// # Safety
    ///
    /// Same contract as [`pdf_core_render`].
    unsafe extern "C" fn render_at_two(
        pdf_ptr: *const u8,
        pdf_len: usize,
        flags: u32,
        pages_ptr: *const u32,
        pages_len: usize,
    ) -> *mut u8 {
        // SAFETY: forwarded from this function's contract.
        unsafe { pdf_core_render(pdf_ptr, pdf_len, flags, pages_ptr, pages_len, 2.0) }
    }

    #[cfg(feature = "tools")]
    fn read_u32(payload: &[u8], at: usize) -> u32 {
        u32::from_le_bytes(payload[at..at.saturating_add(4)].try_into().unwrap())
    }

    #[cfg(feature = "tools")]
    fn read_f64(payload: &[u8], at: usize) -> f64 {
        f64::from_le_bytes(payload[at..at.saturating_add(8)].try_into().unwrap())
    }

    #[cfg(feature = "tools")]
    #[test]
    fn render_payload_carries_views_ops_and_blobs() {
        let bytes = document(
            &[
                page("0 0 1 rg 10 10 20 20 re f".to_owned()),
                page(
                    "q 20 0 0 10 10 10 cm BI /W 1 /H 1 /CS /G /BPC 8 /F /AHx ID 80> EI Q"
                        .to_owned(),
                ),
            ],
            &[],
        );
        let block = call_entry(render_at_two, &bytes, FLAG_PAGE_INDEXES, &[1]);
        assert_eq!(block.status, STATUS_OK);
        let payload = &block.payload;
        assert_eq!(read_u32(payload, 0), RENDER_MAGIC);
        assert_eq!(read_u32(payload, 4), RENDER_VERSION);
        assert_eq!(read_u32(payload, 8), 1);
        let page_at = RENDER_HEADER_LEN;
        assert_eq!(read_u32(payload, page_at), 1);
        let ops_len = widen(read_u32(payload, page_at + 8));
        assert!(ops_len > 0);
        assert_eq!(read_u32(payload, page_at + 12), 1);
        assert_exact(
            &[
                read_f64(payload, page_at + 16),
                read_f64(payload, page_at + 24),
                read_f64(payload, page_at + 32),
                read_f64(payload, page_at + 40),
            ],
            &[0.0_f64, 0.0_f64, 600.0_f64, 800.0_f64],
        );
        let section = widen(read_u32(payload, page_at + 48));
        assert_eq!(section, payload.len() - RENDER_HEADER_LEN);
        assert_eq!(section & (ALIGNMENT - 1), 0);
        let table_at = (page_at + RENDER_PAGE_HEADER_LEN + ops_len + 7) & !7;
        let blobs_at = (table_at + 8 + 7) & !7;
        let blob_offset = widen(read_u32(payload, table_at));
        let blob_len = widen(read_u32(payload, table_at + 4));
        assert_eq!(
            &payload[blobs_at + blob_offset..blobs_at + blob_offset + blob_len],
            &[128, 128, 128, 255]
        );
        release(&block);
        let failed = call_entry(render_at_two, &bytes, FLAG_PAGE_INDEXES, &[7]);
        assert_eq!(failed.status, u32::from(FailureCode::PageOutOfRange));
        release(&failed);
    }

    #[cfg(feature = "zip-abi")]
    fn call_buffer_fn(
        entry: unsafe extern "C" fn(*const u8, usize) -> *mut u8,
        bytes: &[u8],
    ) -> Block {
        let input = pdf_core_alloc(bytes.len());
        assert!(!input.is_null());
        // SAFETY: `input` holds `bytes.len()` writable bytes and does not overlap `bytes`.
        unsafe { ptr::copy_nonoverlapping(bytes.as_ptr(), input, bytes.len()) };
        // SAFETY: `input` was allocated above with `bytes.len()` bytes.
        let result = unsafe { entry(input, bytes.len()) };
        // SAFETY: `input` came from `pdf_core_alloc` with `bytes.len()` bytes.
        unsafe { pdf_core_free(input, bytes.len()) };
        adopt(result)
    }

    #[cfg(feature = "zip-abi")]
    fn encode_zip_create_request(
        entries: &[(&str, &[u8], u32)],
        timestamp: Option<i64>,
        default_compression: u32,
    ) -> Vec<u8> {
        let mut req = Vec::new();
        req.extend_from_slice(&ZIP_CREATE_MAGIC.to_le_bytes());
        req.extend_from_slice(&ZIP_CREATE_VERSION.to_le_bytes());
        let flags = u32::from(timestamp.is_some());
        req.extend_from_slice(&flags.to_le_bytes());
        req.extend_from_slice(&timestamp.unwrap_or(0).to_le_bytes());
        req.extend_from_slice(&default_compression.to_le_bytes());
        req.extend_from_slice(&u32::try_from(entries.len()).unwrap().to_le_bytes());
        for (name, data, compression) in entries {
            req.extend_from_slice(&compression.to_le_bytes());
            req.extend_from_slice(&u32::try_from(name.len()).unwrap().to_le_bytes());
            req.extend_from_slice(name.as_bytes());
            req.extend_from_slice(&u32::try_from(data.len()).unwrap().to_le_bytes());
            req.extend_from_slice(data);
        }
        req
    }

    #[cfg(feature = "zip-abi")]
    fn encode_zip_extract_request(zip_bytes: &[u8], args: &ZipExtractArgs) -> Vec<u8> {
        let mut req = Vec::new();
        req.extend_from_slice(&ZIP_EXTRACT_MAGIC.to_le_bytes());
        req.extend_from_slice(&ZIP_EXTRACT_VERSION.to_le_bytes());
        req.extend_from_slice(&args.flags.to_le_bytes());
        req.extend_from_slice(&args.max_entries.to_le_bytes());
        req.extend_from_slice(&args.max_path_bytes.to_le_bytes());
        req.extend_from_slice(&args.max_entry_bytes.to_le_bytes());
        req.extend_from_slice(&args.max_total_bytes.to_le_bytes());
        req.extend_from_slice(&args.max_ratio.to_le_bytes());
        req.extend_from_slice(&args.ratio_threshold.to_le_bytes());
        req.extend_from_slice(&u32::try_from(zip_bytes.len()).unwrap().to_le_bytes());
        req.extend_from_slice(zip_bytes);
        req
    }

    #[cfg(feature = "zip-abi")]
    fn build_raw_unsafe_zip(raw_name: &str, data: &[u8]) -> Vec<u8> {
        let crc = signature_kit_zip::crc32(data);
        let len_32 = u32::try_from(data.len()).unwrap();
        let name_len = u16::try_from(raw_name.len()).unwrap();
        let mut out = Vec::new();
        out.extend_from_slice(&0x0403_4B50_u32.to_le_bytes());
        out.extend_from_slice(&20_u16.to_le_bytes());
        out.extend_from_slice(&(1_u16 << 11_u16).to_le_bytes());
        out.extend_from_slice(&0_u16.to_le_bytes());
        out.extend_from_slice(&0_u16.to_le_bytes());
        out.extend_from_slice(&0x0021_u16.to_le_bytes());
        out.extend_from_slice(&crc.to_le_bytes());
        out.extend_from_slice(&len_32.to_le_bytes());
        out.extend_from_slice(&len_32.to_le_bytes());
        out.extend_from_slice(&name_len.to_le_bytes());
        out.extend_from_slice(&0_u16.to_le_bytes());
        out.extend_from_slice(raw_name.as_bytes());
        out.extend_from_slice(data);
        let cd_offset = u32::try_from(out.len()).unwrap();
        out.extend_from_slice(&0x0201_4B50_u32.to_le_bytes());
        out.extend_from_slice(&0x0314_u16.to_le_bytes());
        out.extend_from_slice(&20_u16.to_le_bytes());
        out.extend_from_slice(&(1_u16 << 11_u16).to_le_bytes());
        out.extend_from_slice(&0_u16.to_le_bytes());
        out.extend_from_slice(&0_u16.to_le_bytes());
        out.extend_from_slice(&0x0021_u16.to_le_bytes());
        out.extend_from_slice(&crc.to_le_bytes());
        out.extend_from_slice(&len_32.to_le_bytes());
        out.extend_from_slice(&len_32.to_le_bytes());
        out.extend_from_slice(&name_len.to_le_bytes());
        out.extend_from_slice(&0_u16.to_le_bytes());
        out.extend_from_slice(&0_u16.to_le_bytes());
        out.extend_from_slice(&0_u16.to_le_bytes());
        out.extend_from_slice(&0_u16.to_le_bytes());
        out.extend_from_slice(&0x81A4_0000_u32.to_le_bytes());
        out.extend_from_slice(&0_u32.to_le_bytes());
        out.extend_from_slice(raw_name.as_bytes());
        let cd_size = u32::try_from(out.len()).unwrap().saturating_sub(cd_offset);
        out.extend_from_slice(&0x0605_4B50_u32.to_le_bytes());
        out.extend_from_slice(&0_u16.to_le_bytes());
        out.extend_from_slice(&0_u16.to_le_bytes());
        out.extend_from_slice(&1_u16.to_le_bytes());
        out.extend_from_slice(&1_u16.to_le_bytes());
        out.extend_from_slice(&cd_size.to_le_bytes());
        out.extend_from_slice(&cd_offset.to_le_bytes());
        out.extend_from_slice(&0_u16.to_le_bytes());
        out
    }

    #[cfg(feature = "zip-abi")]
    fn extract_zip_error_code(zip_bytes: &[u8], args: &ZipExtractArgs) -> String {
        let req = encode_zip_extract_request(zip_bytes, args);
        let block = call_buffer_fn(pdf_core_zip_extract, &req);
        assert_eq!(block.status, STATUS_OK);
        let mut reader = Reader {
            data: &block.payload,
            at: 0,
        };
        assert_eq!(reader.u32(), ZIP_EXTRACT_MAGIC);
        assert_eq!(reader.u32(), ZIP_EXTRACT_VERSION);
        assert_eq!(reader.u32(), 1);
        let code_len = widen(reader.u32());
        let code = from_utf8(reader.take(code_len)).unwrap().to_owned();
        release(&block);
        code
    }

    #[cfg(feature = "zip-abi")]
    #[test]
    fn zip_create_handles_utf8_dedup_and_rejects_bad_request() {
        let pdf_bytes = b"%PDF-1.7\nhello";
        let text_bytes =
            "Declara\u{e7}\u{e3}o de Habilita\u{e7}\u{e3}o \u{2014} repeti\u{e7}\u{e3}o "
                .repeat(200);
        let req = encode_zip_create_request(
            &[
                (
                    "Declara\u{e7}\u{e3}o de Habilita\u{e7}\u{e3}o.pdf",
                    pdf_bytes,
                    0,
                ),
                ("contrato.pdf", pdf_bytes, 1),
                ("contrato.pdf", pdf_bytes, 1),
                ("notas/relat\u{f3}rio.txt", text_bytes.as_bytes(), 2),
            ],
            Some(1_776_000_000),
            0,
        );
        let block = call_buffer_fn(pdf_core_zip_create, &req);
        assert_eq!(block.status, STATUS_OK);
        let mut reader = Reader {
            data: &block.payload,
            at: 0,
        };
        assert_eq!(reader.u32(), ZIP_CREATE_MAGIC);
        assert_eq!(reader.u32(), ZIP_CREATE_VERSION);
        assert_eq!(reader.u32(), 0);
        let zip_len = widen(reader.u32());
        let zip_bytes = reader.take(zip_len).to_vec();
        release(&block);

        let archive = signature_kit_zip::read_zip(&zip_bytes).unwrap();
        let names: Vec<&str> = archive
            .entries()
            .iter()
            .map(signature_kit_zip::ZipEntryMeta::name)
            .collect();
        assert_eq!(
            names,
            vec![
                "Declara\u{e7}\u{e3}o de Habilita\u{e7}\u{e3}o.pdf",
                "contrato.pdf",
                "contrato (2).pdf",
                "notas/relat\u{f3}rio.txt",
            ]
        );
        assert_eq!(archive.read_entry(0).unwrap(), pdf_bytes);
        assert_eq!(archive.read_entry(3).unwrap(), text_bytes.as_bytes());

        let bad = call_buffer_fn(pdf_core_zip_create, &[1, 2, 3, 4]);
        assert_eq!(bad.status, u32::from(FailureCode::InvalidRequest));
        release(&bad);
    }

    #[cfg(feature = "zip-abi")]
    #[test]
    fn zip_extract_roundtrip() {
        let repetitive = vec![b'A'; 128 * 1024];
        let create_req = encode_zip_create_request(
            &[
                (
                    "a\u{e7}\u{e3}o/Declara\u{e7}\u{e3}o.pdf",
                    b"%PDF-1.7\nbody",
                    1,
                ),
                ("dados/repetitivo.txt", &repetitive, 2),
            ],
            Some(1_776_000_000),
            0,
        );
        let created = call_buffer_fn(pdf_core_zip_create, &create_req);
        assert_eq!(created.status, STATUS_OK);
        let mut create_reader = Reader {
            data: &created.payload,
            at: 0,
        };
        assert_eq!(create_reader.u32(), ZIP_CREATE_MAGIC);
        assert_eq!(create_reader.u32(), ZIP_CREATE_VERSION);
        assert_eq!(create_reader.u32(), 0);
        let zip_len = widen(create_reader.u32());
        let zip_bytes = create_reader.take(zip_len).to_vec();
        release(&created);

        let extract_req = encode_zip_extract_request(
            &zip_bytes,
            &ZipExtractArgs {
                flags: 1 << 3,
                ..ZipExtractArgs::default()
            },
        );
        let extracted = call_buffer_fn(pdf_core_zip_extract, &extract_req);
        assert_eq!(extracted.status, STATUS_OK);
        let mut reader = Reader {
            data: &extracted.payload,
            at: 0,
        };
        assert_eq!(reader.u32(), ZIP_EXTRACT_MAGIC);
        assert_eq!(reader.u32(), ZIP_EXTRACT_VERSION);
        assert_eq!(reader.u32(), 0);
        assert_eq!(reader.u32(), 2);

        let first_name_len = widen(reader.u32());
        assert_eq!(
            from_utf8(reader.take(first_name_len)).unwrap(),
            "a\u{e7}\u{e3}o/Declara\u{e7}\u{e3}o.pdf"
        );
        assert_eq!(reader.u32(), 0);
        let _: u32 = reader.u32();
        assert_eq!(u64::from_le_bytes(reader.take(8).try_into().unwrap()), 13);
        let first_data_len = widen(reader.u32());
        assert_eq!(reader.take(first_data_len), b"%PDF-1.7\nbody");

        let second_name_len = widen(reader.u32());
        assert_eq!(
            from_utf8(reader.take(second_name_len)).unwrap(),
            "dados/repetitivo.txt"
        );
        assert_eq!(reader.u32(), 1);
        let _: u32 = reader.u32();
        assert_eq!(
            u64::from_le_bytes(reader.take(8).try_into().unwrap()),
            128 * 1024
        );
        let second_data_len = widen(reader.u32());
        assert_eq!(reader.take(second_data_len), repetitive.as_slice());
        release(&extracted);
    }

    #[cfg(feature = "zip-abi")]
    #[test]
    fn zip_extract_security_rejections() {
        let repetitive = vec![b'A'; 128 * 1024];
        let create_req = encode_zip_create_request(
            &[("dados/repetitivo.txt", &repetitive, 2)],
            Some(1_776_000_000),
            0,
        );
        let created = call_buffer_fn(pdf_core_zip_create, &create_req);
        assert_eq!(created.status, STATUS_OK);
        let mut create_reader = Reader {
            data: &created.payload,
            at: 0,
        };
        let _: &[u8] = create_reader.take(12);
        let zip_len = widen(create_reader.u32());
        let zip_bytes = create_reader.take(zip_len).to_vec();
        release(&created);

        assert_eq!(
            extract_zip_error_code(
                &zip_bytes,
                &ZipExtractArgs {
                    flags: (1 << 3) | (1 << 4),
                    max_ratio: 5,
                    ratio_threshold: 1024,
                    ..ZipExtractArgs::default()
                },
            ),
            "zip.COMPRESSION_RATIO_EXCEEDED"
        );
        assert_eq!(
            extract_zip_error_code(
                &zip_bytes,
                &ZipExtractArgs {
                    flags: (1 << 2) | (1 << 3),
                    max_total_bytes: 100,
                    max_ratio: 0,
                    ..ZipExtractArgs::default()
                },
            ),
            "zip.LIMIT_EXCEEDED"
        );
        let slip_zip = build_raw_unsafe_zip("../etc/passwd", b"root:x:0:0");
        assert_eq!(
            extract_zip_error_code(&slip_zip, &ZipExtractArgs::default()),
            "zip.UNSAFE_PATH"
        );
    }

    #[test]
    fn extended_revision_owns_the_buffer_until_its_handle_is_closed() {
        let base = pdf_core_signing_open(64, 32);
        assert_eq!(pdf_core_signing_extend(base, 33), 0);
        let first = pdf_core_signing_extend(base, 32);
        assert_ne!(first, 0);
        assert!(pdf_core_signing_buffer(base).is_null());
        pdf_core_signing_close(first);
        let second = pdf_core_signing_extend(base, 32);
        assert_ne!(first, second);
        assert!(with_revision(&[], usize::try_from(first).unwrap(), |_| Ok(())).is_err());
        pdf_core_signing_close(base);
        with_revision(&[], usize::try_from(second).unwrap(), |_| Ok(())).unwrap();
        assert_eq!(pdf_core_signing_extend(second, 0), 0);
        assert!(pdf_core_signing_buffer(second).is_null());
        pdf_core_signing_close(second);
        assert!(pdf_core_signing_buffer(second).is_null());
    }

    #[test]
    fn stale_signing_and_lazy_handles_cannot_alias() {
        let signing = pdf_core_signing_open(64, 0);
        assert!(!pdf_core_signing_buffer(signing).is_null());
        pdf_core_lazy_close(signing);
        assert!(!pdf_core_signing_buffer(signing).is_null());
        pdf_core_signing_close(signing);
        let lazy = pdf_core_lazy_open(64, 16, 8, 64);
        assert_ne!(signing, lazy);
        assert!(pdf_core_signing_buffer(signing).is_null());
        assert!(pdf_core_signing_buffer(lazy).is_null());
        pdf_core_signing_close(lazy);
        assert!(DOCUMENTS.with_borrow_mut(|documents| documents.get(lazy).is_some()));
        pdf_core_lazy_close(lazy);
        assert!(DOCUMENTS.with_borrow_mut(|documents| documents.get(lazy).is_none()));
    }

    #[test]
    fn with_revision_interleaving_timestamp_validation_data_and_corrupt_updates() {
        let base = create(&[[612.0_f64, 792.0_f64]]).unwrap();
        let alloc_len = base.len().saturating_add(4096);
        let handle = pdf_core_signing_open(base.len(), 4096);
        let ptr = pdf_core_signing_buffer(handle);
        assert!(!ptr.is_null());
        // SAFETY: `ptr` holds `alloc_len >= base.len()` writable bytes disjoint from `base`.
        unsafe { ptr::copy_nonoverlapping(base.as_ptr(), ptr, base.len()) };

        // SAFETY: `ptr` is valid for `base.len()` bytes.
        let cached_prep =
            adopt(unsafe { pdf_core_prepare_document_timestamp(ptr::null(), widen(handle)) });
        assert_eq!(cached_prep.status, STATUS_OK);
        // SAFETY: `base` slice is valid for `base.len()` bytes.
        let uncached_prep =
            adopt(unsafe { pdf_core_prepare_document_timestamp(base.as_ptr(), base.len()) });
        assert_eq!(uncached_prep.status, STATUS_OK);
        assert_eq!(cached_prep.payload, uncached_prep.payload);
        release(&cached_prep);
        release(&uncached_prep);

        let mut dss_payload = Vec::new();
        dss_payload.extend_from_slice(&1_u32.to_le_bytes());
        dss_payload.extend_from_slice(&4_u32.to_le_bytes());
        dss_payload.extend_from_slice(&[0x30, 0x02, 0x05, 0x00]);
        dss_payload.extend_from_slice(&0_u32.to_le_bytes());
        dss_payload.extend_from_slice(&0_u32.to_le_bytes());

        // SAFETY: `ptr` and `dss_payload` satisfy `view` for their lengths.
        let cached_dss = adopt(unsafe {
            pdf_core_add_validation_data(
                ptr::null(),
                widen(handle),
                dss_payload.as_ptr(),
                dss_payload.len(),
            )
        });
        assert_eq!(cached_dss.status, STATUS_OK);
        assert_ne!(cached_dss.payload.len(), 0);
        let dss_appendix = cached_dss.payload.clone();
        release(&cached_dss);

        let token = [0x30_u8, 0x03, 0x02, 0x01, 0x01];
        // SAFETY: `ptr` and `token` satisfy `view` for their lengths.
        let cached_ts = adopt(unsafe {
            pdf_core_add_document_timestamp(ptr::null(), widen(handle), token.as_ptr(), token.len())
        });
        assert_eq!(cached_ts.status, STATUS_OK);
        assert_ne!(cached_ts.payload.len(), 0);
        release(&cached_ts);

        let with_dss_len = base.len().saturating_add(dss_appendix.len());
        assert!(with_dss_len <= alloc_len);
        let tail_ptr = ptr.wrapping_add(base.len());
        // SAFETY: `tail_ptr` has `alloc_len - base.len() >= dss_appendix.len()` writable bytes.
        unsafe { ptr::copy_nonoverlapping(dss_appendix.as_ptr(), tail_ptr, dss_appendix.len()) };
        // SAFETY: `ptr` is valid for `with_dss_len` bytes.
        let read_dss = adopt(unsafe { pdf_core_read_validation_data(ptr, with_dss_len) });
        assert_eq!(read_dss.status, STATUS_OK);
        let mut reader = Reader {
            data: &read_dss.payload,
            at: 0,
        };
        assert_eq!(reader.u32(), 1);
        let cert_len = widen(reader.u32());
        assert_eq!(reader.take(cert_len), &[0x30, 0x02, 0x05, 0x00]);
        release(&read_dss);

        let corrupt_tail = b"\n999 0 obj\n<< /Broken [1 2 >>\nendobj\nstartxref\n9999999\n%%EOF\n";
        let corrupt_len = base.len().saturating_add(corrupt_tail.len());

        // SAFETY: `tail_ptr` has `alloc_len - base.len() >= corrupt_tail.len()` writable bytes.
        unsafe { ptr::copy_nonoverlapping(corrupt_tail.as_ptr(), tail_ptr, corrupt_tail.len()) };
        // SAFETY: `ptr` is valid for `corrupt_len` bytes.
        let corrupt_ts = adopt(unsafe { pdf_core_prepare_document_timestamp(ptr, corrupt_len) });
        assert_ne!(corrupt_ts.status, STATUS_OK);
        release(&corrupt_ts);

        // SAFETY: `ptr` and `dss_payload` satisfy `view` for their lengths.
        let corrupt_dss = adopt(unsafe {
            pdf_core_add_validation_data(ptr, corrupt_len, dss_payload.as_ptr(), dss_payload.len())
        });
        assert_ne!(corrupt_dss.status, STATUS_OK);
        release(&corrupt_dss);

        pdf_core_signing_close(handle);
        assert!(pdf_core_signing_buffer(handle).is_null());
    }
}
