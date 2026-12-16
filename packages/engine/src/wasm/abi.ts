import { Schema } from "effect";

type Fn0 = () => number;
type Fn1 = (a: number) => number;
type Fn1Void = (a: number) => void;
type Fn2 = (a: number, b: number) => number;
type Fn2Void = (a: number, b: number) => void;
type Fn3 = (a: number, b: number, c: number) => number;
type Fn4 = (a: number, b: number, c: number, d: number) => number;
type Fn5 = (a: number, b: number, c: number, d: number, e: number) => number;
type Fn6 = (a: number, b: number, c: number, d: number, e: number, f: number) => number;
type Fn7 = (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => number;
type Fn8 = (
  a: number,
  b: number,
  c: number,
  d: number,
  e: number,
  f: number,
  g: number,
  h: number,
) => number;

export const wasmFn = <F>(arity: number, identifier: string) =>
  Schema.declare((value): value is F => typeof value === "function" && value.length === arity, {
    identifier,
  });

const optionalWasmFn = <F>(arity: number, identifier: string) =>
  Schema.optional(wasmFn<F>(arity, identifier));

export const PdfSigningExportsSchema = Schema.Struct({
  memory: Schema.instanceOf(WebAssembly.Memory),
  sk_alloc: wasmFn<Fn1>(1, "sk_alloc"),
  sk_free: wasmFn<Fn2Void>(2, "sk_free"),
  sk_trace_enable: optionalWasmFn<Fn1Void>(1, "sk_trace_enable"),
  sk_trace_drain: optionalWasmFn<Fn0>(0, "sk_trace_drain"),
  pdf_core_sha2: wasmFn<Fn4>(4, "pdf_core_sha2"),
  pdf_core_inspect: wasmFn<Fn5>(5, "pdf_core_inspect"),
  pdf_core_find_text: optionalWasmFn<Fn8>(8, "pdf_core_find_text"),
  pdf_core_signatures: wasmFn<Fn3>(3, "pdf_core_signatures"),
  pdf_core_signing_open: wasmFn<Fn2>(2, "pdf_core_signing_open"),
  pdf_core_signing_extend: wasmFn<Fn2>(2, "pdf_core_signing_extend"),
  pdf_core_signing_buffer: wasmFn<Fn1>(1, "pdf_core_signing_buffer"),
  pdf_core_signing_close: wasmFn<Fn1Void>(1, "pdf_core_signing_close"),
  pdf_core_signature_fields: optionalWasmFn<Fn2>(2, "pdf_core_signature_fields"),
  pdf_core_add_signature_fields: optionalWasmFn<Fn4>(4, "pdf_core_add_signature_fields"),
  pdf_core_prepare_signature_update: optionalWasmFn<Fn4>(4, "pdf_core_prepare_signature_update"),
  pdf_core_prepare_signature: optionalWasmFn<Fn4>(4, "pdf_core_prepare_signature"),
  pdf_core_revision_changes: optionalWasmFn<Fn3>(3, "pdf_core_revision_changes"),
  pdf_core_add_document_timestamp: optionalWasmFn<Fn4>(4, "pdf_core_add_document_timestamp"),
  pdf_core_prepare_document_timestamp: optionalWasmFn<Fn2>(
    2,
    "pdf_core_prepare_document_timestamp",
  ),
  pdf_core_add_validation_data: optionalWasmFn<Fn4>(4, "pdf_core_add_validation_data"),
  pdf_core_read_validation_data: optionalWasmFn<Fn2>(2, "pdf_core_read_validation_data"),
  pdf_core_revision_complete: wasmFn<Fn3>(3, "pdf_core_revision_complete"),
});
export type PdfSigningExports = typeof PdfSigningExportsSchema.Type;

export const PdfCoreExportsSchema = Schema.Struct({
  ...PdfSigningExportsSchema.fields,
  pdf_core_add_rubric_fields: optionalWasmFn<Fn4>(4, "pdf_core_add_rubric_fields"),
  pdf_core_text: optionalWasmFn<Fn5>(5, "pdf_core_text"),
  pdf_core_book: optionalWasmFn<Fn4>(4, "pdf_core_book"),
  pdf_core_book_plan: optionalWasmFn<Fn2>(2, "pdf_core_book_plan"),
  pdf_core_book_planned: optionalWasmFn<Fn6>(6, "pdf_core_book_planned"),
  pdf_core_tables: optionalWasmFn<Fn5>(5, "pdf_core_tables"),
  pdf_core_page_diagnostics: optionalWasmFn<Fn5>(5, "pdf_core_page_diagnostics"),
  pdf_core_render: optionalWasmFn<Fn6>(6, "pdf_core_render"),
  pdf_core_document: optionalWasmFn<Fn7>(7, "pdf_core_document"),
  pdf_core_edit: optionalWasmFn<Fn4>(4, "pdf_core_edit"),
  pdf_core_optimize: optionalWasmFn<Fn4>(4, "pdf_core_optimize"),
  pdf_core_overlay: optionalWasmFn<Fn4>(4, "pdf_core_overlay"),
  pdf_core_redact: optionalWasmFn<Fn4>(4, "pdf_core_redact"),
  pdf_core_embed_ocr_text_layer: optionalWasmFn<Fn4>(4, "pdf_core_embed_ocr_text_layer"),
  pdf_core_decrypt: optionalWasmFn<Fn4>(4, "pdf_core_decrypt"),
  pdf_core_diff: optionalWasmFn<Fn6>(6, "pdf_core_diff"),
  pdf_core_sanitize: optionalWasmFn<Fn4>(4, "pdf_core_sanitize"),
  pdf_core_merge: optionalWasmFn<Fn3>(3, "pdf_core_merge"),
  pdf_core_transform: optionalWasmFn<Fn4>(4, "pdf_core_transform"),
  pdf_core_split: optionalWasmFn<Fn4>(4, "pdf_core_split"),
  pdf_core_deflate: optionalWasmFn<Fn2>(2, "pdf_core_deflate"),
  pdf_core_create: optionalWasmFn<Fn2>(2, "pdf_core_create"),
  pdf_core_font_metrics: optionalWasmFn<Fn2>(2, "pdf_core_font_metrics"),
  pdf_core_png_size: optionalWasmFn<Fn2>(2, "pdf_core_png_size"),
  pdf_core_lazy_open: optionalWasmFn<Fn4>(4, "pdf_core_lazy_open"),
  pdf_core_lazy_close: optionalWasmFn<Fn1Void>(1, "pdf_core_lazy_close"),
  pdf_core_lazy_full_bytes: optionalWasmFn<Fn1>(1, "pdf_core_lazy_full_bytes"),
  pdf_core_lazy_feed: optionalWasmFn<Fn4>(4, "pdf_core_lazy_feed"),
  pdf_core_lazy_plan: optionalWasmFn<Fn5>(5, "pdf_core_lazy_plan"),
  pdf_core_lazy_find_text: optionalWasmFn<Fn5>(5, "pdf_core_lazy_find_text"),
  pdf_core_lazy_book: optionalWasmFn<Fn3>(3, "pdf_core_lazy_book"),
  pdf_core_lazy_run: optionalWasmFn<Fn4>(4, "pdf_core_lazy_run"),
  pdf_core_lazy_trim: optionalWasmFn<Fn2>(2, "pdf_core_lazy_trim"),
  pdf_core_zip_create: optionalWasmFn<Fn2>(2, "pdf_core_zip_create"),
  pdf_core_zip_extract: optionalWasmFn<Fn2>(2, "pdf_core_zip_extract"),
});
export type PdfCoreExports = (typeof PdfCoreExportsSchema)["Type"];
