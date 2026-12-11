import { Schema } from "effect";

const isAllocFunction = (value: unknown): value is (length: number) => number =>
  typeof value === "function" && value.length === 1;
const isFreeFunction = (value: unknown): value is (pointer: number, length: number) => void =>
  typeof value === "function" && value.length === 2;
const isInspectFunction = (
  value: unknown,
): value is (
  pdfPointer: number,
  pdfLength: number,
  flags: number,
  pagesPointer: number,
  pagesLength: number,
) => number => typeof value === "function" && value.length === 5;
const isBookFunction = (
  value: unknown,
): value is (pdfPointer: number, pdfLength: number, start: number, end: number) => number =>
  typeof value === "function" && value.length === 4;
const isBookPlannedFunction = (
  value: unknown,
): value is (
  pdfPointer: number,
  pdfLength: number,
  planPointer: number,
  planLength: number,
  start: number,
  end: number,
) => number => typeof value === "function" && value.length === 6;
const isLazyBookFunction = (
  value: unknown,
): value is (handle: number, start: number, end: number) => number =>
  typeof value === "function" && value.length === 3;
const isTextFunction = isInspectFunction;
const isFindTextFunction = (
  value: unknown,
): value is (
  pdfPointer: number,
  pdfLength: number,
  flags: number,
  pagesPointer: number,
  pagesLength: number,
  queryPointer: number,
  queryLength: number,
  occurrence: number,
) => number => typeof value === "function" && value.length === 8;
const isRenderFunction = (
  value: unknown,
): value is (
  pdfPointer: number,
  pdfLength: number,
  flags: number,
  pagesPointer: number,
  pagesLength: number,
  scale: number,
) => number => typeof value === "function" && value.length === 6;
const isBufferFunction = (value: unknown): value is (pointer: number, length: number) => number =>
  typeof value === "function" && value.length === 2;
const isSignaturesFunction = (
  value: unknown,
): value is (pdfPointer: number, pdfLength: number, mode: number) => number =>
  typeof value === "function" && value.length === 3;
const isDocumentFunction = (
  value: unknown,
): value is (
  pdfPointer: number,
  pdfLength: number,
  flags: number,
  pagesPointer: number,
  pagesLength: number,
  prefixPointer: number,
  prefixLength: number,
) => number => typeof value === "function" && value.length === 7;
const isEditFunction = (
  value: unknown,
): value is (
  pdfPointer: number,
  pdfLength: number,
  operationsPointer: number,
  operationsLength: number,
) => number => typeof value === "function" && value.length === 4;

const isLazyOpenFunction = (
  value: unknown,
): value is (size: number, probe: number, gap: number, roundBytes: number) => number =>
  typeof value === "function" && value.length === 4;
const isLazyCloseFunction = (value: unknown): value is (handle: number) => void =>
  typeof value === "function" && value.length === 1;
const isLazyFullBytesFunction = (value: unknown): value is (handle: number) => number =>
  typeof value === "function" && value.length === 1;
const isLazyTrimFunction = (value: unknown): value is (handle: number, limit: number) => number =>
  typeof value === "function" && value.length === 2;
const isLazyFeedFunction = (
  value: unknown,
): value is (handle: number, offset: number, pointer: number, length: number) => number =>
  typeof value === "function" && value.length === 4;
const isLazyPlanFunction = (
  value: unknown,
): value is (
  handle: number,
  flags: number,
  pages: number,
  count: number,
  profile: number,
) => number => typeof value === "function" && value.length === 5;
const isLazyRunFunction = (
  value: unknown,
): value is (handle: number, profile: number, flags: number, scale: number) => number =>
  typeof value === "function" && value.length === 4;

const isSha2BlocksFunction = (
  value: unknown,
): value is (
  wide: number,
  statePointer: number,
  inputPointer: number,
  inputLength: number,
) => number => typeof value === "function" && value.length === 4;

export const PdfSigningExportsSchema = Schema.Struct({
  memory: Schema.instanceOf(WebAssembly.Memory),
  pdf_core_alloc: Schema.declare(isAllocFunction, { identifier: "pdf_core_alloc" }),
  pdf_core_free: Schema.declare(isFreeFunction, { identifier: "pdf_core_free" }),
  pdf_core_sha2: Schema.declare(isSha2BlocksFunction, {
    identifier: "pdf_core_sha2",
  }),
  pdf_core_inspect: Schema.declare(isInspectFunction, { identifier: "pdf_core_inspect" }),
  pdf_core_find_text: Schema.optional(
    Schema.declare(isFindTextFunction, { identifier: "pdf_core_find_text" }),
  ),
  pdf_core_signatures: Schema.declare(isSignaturesFunction, { identifier: "pdf_core_signatures" }),
  pdf_core_cache_signing_revision: Schema.optional(
    Schema.declare(isFreeFunction, { identifier: "pdf_core_cache_signing_revision" }),
  ),
  pdf_core_uncache_signing_revision: Schema.optional(
    Schema.declare(isFreeFunction, { identifier: "pdf_core_uncache_signing_revision" }),
  ),
  pdf_core_signature_fields: Schema.optional(
    Schema.declare(isBufferFunction, { identifier: "pdf_core_signature_fields" }),
  ),
  pdf_core_add_signature_fields: Schema.optional(
    Schema.declare(isEditFunction, { identifier: "pdf_core_add_signature_fields" }),
  ),
  pdf_core_prepare_signature_update: Schema.optional(
    Schema.declare(isEditFunction, { identifier: "pdf_core_prepare_signature_update" }),
  ),
  pdf_core_prepare_signature: Schema.optional(
    Schema.declare(isEditFunction, { identifier: "pdf_core_prepare_signature" }),
  ),
  pdf_core_revision_changes: Schema.optional(
    Schema.declare(isSignaturesFunction, { identifier: "pdf_core_revision_changes" }),
  ),
  pdf_core_add_document_timestamp: Schema.optional(
    Schema.declare(isEditFunction, { identifier: "pdf_core_add_document_timestamp" }),
  ),
  pdf_core_prepare_document_timestamp: Schema.optional(
    Schema.declare(isBufferFunction, { identifier: "pdf_core_prepare_document_timestamp" }),
  ),
  pdf_core_add_validation_data: Schema.optional(
    Schema.declare(isEditFunction, { identifier: "pdf_core_add_validation_data" }),
  ),
  pdf_core_read_validation_data: Schema.optional(
    Schema.declare(isBufferFunction, { identifier: "pdf_core_read_validation_data" }),
  ),
  pdf_core_revision_complete: Schema.declare(isSignaturesFunction, {
    identifier: "pdf_core_revision_complete",
  }),
  pdf_core_zip_create: Schema.optional(
    Schema.declare(isBufferFunction, { identifier: "pdf_core_zip_create" }),
  ),
});
export type PdfSigningExports = typeof PdfSigningExportsSchema.Type;

export const PdfCoreExportsSchema = Schema.Struct({
  ...PdfSigningExportsSchema.fields,
  pdf_core_text: Schema.optional(Schema.declare(isTextFunction, { identifier: "pdf_core_text" })),
  pdf_core_book: Schema.optional(Schema.declare(isBookFunction, { identifier: "pdf_core_book" })),
  pdf_core_book_plan: Schema.optional(
    Schema.declare(isBufferFunction, { identifier: "pdf_core_book_plan" }),
  ),
  pdf_core_book_planned: Schema.optional(
    Schema.declare(isBookPlannedFunction, { identifier: "pdf_core_book_planned" }),
  ),
  pdf_core_tables: Schema.optional(
    Schema.declare(isTextFunction, { identifier: "pdf_core_tables" }),
  ),
  pdf_core_page_diagnostics: Schema.optional(
    Schema.declare(isTextFunction, {
      identifier: "pdf_core_page_diagnostics",
    }),
  ),
  pdf_core_render: Schema.optional(
    Schema.declare(isRenderFunction, { identifier: "pdf_core_render" }),
  ),
  pdf_core_document: Schema.optional(
    Schema.declare(isDocumentFunction, { identifier: "pdf_core_document" }),
  ),
  pdf_core_edit: Schema.optional(Schema.declare(isEditFunction, { identifier: "pdf_core_edit" })),
  pdf_core_optimize: Schema.optional(
    Schema.declare(isEditFunction, { identifier: "pdf_core_optimize" }),
  ),
  pdf_core_overlay: Schema.optional(
    Schema.declare(isEditFunction, { identifier: "pdf_core_overlay" }),
  ),
  pdf_core_redact: Schema.optional(
    Schema.declare(isEditFunction, { identifier: "pdf_core_redact" }),
  ),
  pdf_core_embed_ocr_text_layer: Schema.optional(
    Schema.declare(isEditFunction, { identifier: "pdf_core_embed_ocr_text_layer" }),
  ),
  pdf_core_decrypt: Schema.optional(
    Schema.declare(isEditFunction, { identifier: "pdf_core_decrypt" }),
  ),
  pdf_core_diff: Schema.optional(
    Schema.declare(isBookPlannedFunction, { identifier: "pdf_core_diff" }),
  ),
  pdf_core_sanitize: Schema.optional(
    Schema.declare(isEditFunction, { identifier: "pdf_core_sanitize" }),
  ),
  pdf_core_merge: Schema.optional(
    Schema.declare(isSignaturesFunction, { identifier: "pdf_core_merge" }),
  ),
  pdf_core_transform: Schema.optional(
    Schema.declare(isEditFunction, { identifier: "pdf_core_transform" }),
  ),
  pdf_core_split: Schema.optional(Schema.declare(isEditFunction, { identifier: "pdf_core_split" })),
  pdf_core_deflate: Schema.optional(
    Schema.declare(isBufferFunction, { identifier: "pdf_core_deflate" }),
  ),
  pdf_core_create: Schema.optional(
    Schema.declare(isBufferFunction, { identifier: "pdf_core_create" }),
  ),
  pdf_core_font_metrics: Schema.optional(
    Schema.declare(isBufferFunction, { identifier: "pdf_core_font_metrics" }),
  ),
  pdf_core_png_size: Schema.optional(
    Schema.declare(isBufferFunction, { identifier: "pdf_core_png_size" }),
  ),
  pdf_core_lazy_open: Schema.optional(
    Schema.declare(isLazyOpenFunction, { identifier: "pdf_core_lazy_open" }),
  ),
  pdf_core_lazy_close: Schema.optional(
    Schema.declare(isLazyCloseFunction, { identifier: "pdf_core_lazy_close" }),
  ),
  pdf_core_lazy_full_bytes: Schema.optional(
    Schema.declare(isLazyFullBytesFunction, {
      identifier: "pdf_core_lazy_full_bytes",
    }),
  ),
  pdf_core_lazy_feed: Schema.optional(
    Schema.declare(isLazyFeedFunction, { identifier: "pdf_core_lazy_feed" }),
  ),
  pdf_core_lazy_plan: Schema.optional(
    Schema.declare(isLazyPlanFunction, { identifier: "pdf_core_lazy_plan" }),
  ),
  pdf_core_lazy_book: Schema.optional(
    Schema.declare(isLazyBookFunction, { identifier: "pdf_core_lazy_book" }),
  ),
  pdf_core_lazy_run: Schema.optional(
    Schema.declare(isLazyRunFunction, { identifier: "pdf_core_lazy_run" }),
  ),
  pdf_core_lazy_trim: Schema.optional(
    Schema.declare(isLazyTrimFunction, { identifier: "pdf_core_lazy_trim" }),
  ),
  pdf_core_zip_extract: Schema.optional(
    Schema.declare(isBufferFunction, { identifier: "pdf_core_zip_extract" }),
  ),
});
export type PdfCoreExports = (typeof PdfCoreExportsSchema)["Type"];
