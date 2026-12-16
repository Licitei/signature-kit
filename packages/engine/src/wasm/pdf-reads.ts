import { Effect, Schema } from "effect";
import * as Traced from "../tracing.js";
import type { PdfCoreExports } from "./abi.js";
import { PdfCoreOperationValue, PdfCoreSchemaNameValue } from "./config.js";
import { invalidOptions } from "./pdf-result.js";
import type { BlockReader } from "./pdf-result.js";
import type { PdfWasmRuntime } from "./pdf-runtime.js";
import { FLAG_PAGE_INDEXES } from "./pdf-signing-wire.js";
import {
  PDF_CORE_DEFAULT_RENDER_SCALE,
  PdfCorePageDiagnosticsOptionsSchema,
  PdfCoreRenderOptionsSchema,
  PdfCoreTablesOptionsSchema,
  PdfCoreTextOptionsSchema,
} from "./tool-schemas.js";
import type {
  PdfCorePageDiagnosticsOptions,
  PdfCoreRenderOptions,
  PdfCoreTablesOptions,
  PdfCoreTextOptions,
} from "./tool-schemas.js";
import {
  FLAG_DROP_RUNNING,
  FLAG_MARKDOWN,
  FLAG_MERGE_TABLES,
  decodePageDiagnostics,
  decodeRender,
  decodeTables,
  decodeText,
} from "./pdf-wire.js";

export const makePdfReads = (core: PdfCoreExports, runtime: PdfWasmRuntime) => {
  const { requireExport, readBlock, collectCopySizes } = runtime;
  const runText = Effect.fn(function* (read: BlockReader, rawOptions: PdfCoreTextOptions = {}) {
    const options = yield* Schema.decodeUnknownEffect(PdfCoreTextOptionsSchema)(rawOptions).pipe(
      Effect.mapError(
        invalidOptions(PdfCoreOperationValue.text, PdfCoreSchemaNameValue.textOptions),
      ),
    );
    const pageIndexes = options.pageIndexes ?? [];
    const flags =
      (options.pageIndexes === undefined ? 0 : FLAG_PAGE_INDEXES) |
      (options.format === "markdown" ? FLAG_MARKDOWN : 0) |
      (options.dropRunningHeaders === false ? 0 : FLAG_DROP_RUNNING) |
      (options.mergeAcrossPages === true ? FLAG_MERGE_TABLES : 0);
    yield* Effect.annotateCurrentSpan({
      "signature_kit.pdf.output_format": options.format ?? "text",
      "signature_kit.pdf.merge_across_pages": options.mergeAcrossPages === true,
    });
    const textEntry = yield* requireExport(
      PdfCoreOperationValue.text,
      core.pdf_core_text,
      "The PDF core does not include text extraction.",
    );
    const pages = yield* read(
      PdfCoreOperationValue.text,
      textEntry,
      flags,
      pageIndexes,
      decodeText,
    );
    yield* Effect.annotateCurrentSpan("signature_kit.pdf.page_count", pages.length);
    return pages;
  }, Traced.withSpan(PdfCoreOperationValue.text));

  const runTables = Effect.fn(function* (read: BlockReader, rawOptions: PdfCoreTablesOptions = {}) {
    const options = yield* Schema.decodeUnknownEffect(PdfCoreTablesOptionsSchema)(rawOptions).pipe(
      Effect.mapError(
        invalidOptions(PdfCoreOperationValue.tables, PdfCoreSchemaNameValue.tablesOptions),
      ),
    );
    const pageIndexes = options.pageIndexes ?? [];
    const flags =
      (options.pageIndexes === undefined ? 0 : FLAG_PAGE_INDEXES) |
      (options.mergeAcrossPages === true ? FLAG_MERGE_TABLES : 0) |
      (options.dropRunningHeaders === false ? 0 : FLAG_DROP_RUNNING);
    yield* Effect.annotateCurrentSpan(
      "signature_kit.pdf.merge_across_pages",
      options.mergeAcrossPages === true,
    );
    const tablesEntry = yield* requireExport(
      PdfCoreOperationValue.tables,
      core.pdf_core_tables,
      "The PDF core does not include table extraction.",
    );
    const tables = yield* read(
      PdfCoreOperationValue.tables,
      tablesEntry,
      flags,
      pageIndexes,
      decodeTables,
    );
    yield* Effect.annotateCurrentSpan("signature_kit.pdf.table_count", tables.length);
    return tables;
  }, Traced.withSpan(PdfCoreOperationValue.tables));

  const runPageDiagnostics = Effect.fn(function* (
    read: BlockReader,
    rawOptions: PdfCorePageDiagnosticsOptions = {},
  ) {
    const operation = PdfCoreOperationValue.pageDiagnostics;
    const options = yield* Schema.decodeUnknownEffect(PdfCorePageDiagnosticsOptionsSchema)(
      rawOptions,
    ).pipe(
      Effect.mapError(invalidOptions(operation, PdfCoreSchemaNameValue.pageDiagnosticsOptions)),
    );
    const diagnosticsEntry = yield* requireExport(
      operation,
      core.pdf_core_page_diagnostics,
      "The PDF core does not include page diagnostics.",
    );
    return yield* read(
      operation,
      diagnosticsEntry,
      options.pageIndexes === undefined ? 0 : FLAG_PAGE_INDEXES,
      options.pageIndexes ?? [],
      decodePageDiagnostics,
    );
  }, Traced.withSpan(PdfCoreOperationValue.pageDiagnostics));

  const runRenderPages = Effect.fn(function* (
    read: BlockReader,
    rawOptions: PdfCoreRenderOptions = {},
  ) {
    const options = yield* Schema.decodeUnknownEffect(PdfCoreRenderOptionsSchema)(rawOptions).pipe(
      Effect.mapError(
        invalidOptions(PdfCoreOperationValue.render, PdfCoreSchemaNameValue.renderOptions),
      ),
    );
    const scale = options.scale ?? PDF_CORE_DEFAULT_RENDER_SCALE;
    const pageIndexes = options.pageIndexes ?? [];
    const flags = options.pageIndexes === undefined ? 0 : FLAG_PAGE_INDEXES;
    const renderEntry = yield* requireExport(
      PdfCoreOperationValue.render,
      core.pdf_core_render,
      "The PDF core does not include page rendering.",
    );
    const displayLists = yield* read(
      PdfCoreOperationValue.render,
      (pdfPointer, pdfLength, entryFlags, pagesPointer, pagesLength) =>
        renderEntry(pdfPointer, pdfLength, entryFlags, pagesPointer, pagesLength, scale),
      flags,
      pageIndexes,
      decodeRender(scale, collectCopySizes),
      scale,
    );
    yield* Effect.annotateCurrentSpan("signature_kit.pdf.page_count", displayLists.length);
    return displayLists;
  }, Traced.withSpan(PdfCoreOperationValue.render));

  const full =
    (pdf: Uint8Array): BlockReader =>
    (operation, entry, flags, indexes, decode) =>
      readBlock(operation, entry, pdf, flags, indexes, decode);

  return { runText, runTables, runPageDiagnostics, runRenderPages, full };
};

export type PdfReads = ReturnType<typeof makePdfReads>;
