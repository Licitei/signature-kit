import { byteParts, inputLength } from "../byte-input.js";
import { decodeZipCreate, decodeZipExtract, zipCreateRequest, zipExtractRequest } from "./zip.js";
import type { ZipCreateInputEntry } from "./zip.js";
import { Duration, Effect, Exit, Layer, Match, Redacted, Schema } from "effect";
import type { Scope } from "effect";
import {
  PdfCoreError,
  PdfCoreErrorCodeValue,
  PdfCoreOperationValue,
  PdfCoreSchemaNameValue,
  ZipCreateOptionsSchema,
  ZipLimitsSchema,
} from "./config.js";
import {
  PdfCoreCreateOptionsSchema,
  PdfCoreDiffOptionsSchema,
  PdfCoreDiffReportSchema,
  PdfCoreDocumentOptionsSchema,
  PdfCoreEditOperationsSchema,
  PdfCoreEditOptionsSchema,
  PdfCoreMergeOptionsSchema,
  PdfCoreMergeSourcesSchema,
  PdfCoreOcrLayerOptionsSchema,
  PdfCoreOcrLayerPagesSchema,
  PdfCoreOptimizeOptionsSchema,
  PdfCoreOptimizeResultSchema,
  PdfCoreOverlayOptionsSchema,
  PdfCoreRedactionReportSchema,
  PdfCoreRedactionRequestSchema,
  PdfCoreSanitizeOptionsSchema,
  PdfCoreSanitizeResultSchema,
  PdfCoreSplitOptionsSchema,
  PdfCoreSplitPlanSchema,
  PdfCoreTargetSizeResultSchema,
  PdfCoreTransformOptionsSchema,
  PdfCoreTransformStepsSchema,
  PdfCoreWinAnsiFontSchema,
} from "./tool-schemas.js";
import { PdfCoreExportsSchema } from "./abi.js";
import type {
  PdfCoreFindText,
  PdfCoreFindTextOptions,
  PdfCoreInspectOptions,
  PdfCoreInspection,
  PdfCoreOperation,
  ZipCreateOptions,
  ZipExtractedEntry,
  ParsersError,
  ZipLimits,
} from "./config.js";
import type {
  PdfCoreBook,
  PdfCoreBookPlan,
  PdfCoreBookRange,
  PdfCoreCreateOptions,
  PdfCoreDiffOptions,
  PdfCoreDiffReport,
  PdfCoreDisplayLists,
  PdfCoreDocument,
  PdfCoreDocumentOptions,
  PdfCoreEditOperations,
  PdfCoreEditOptions,
  PdfCoreFontMetrics,
  PdfCoreLazyOptions,
  PdfCoreLazyStats,
  PdfCoreMergeOptions,
  PdfCoreMergeSources,
  PdfCoreOcrLayerOptions,
  PdfCoreOcrLayerPages,
  PdfCoreOptimizeOptions,
  PdfCoreOptimizeResult,
  PdfCoreOverlayOptions,
  PdfCorePageDiagnostics,
  PdfCorePageDiagnosticsOptions,
  PdfCorePngSize,
  PdfCoreRedactionReport,
  PdfCoreRedactionRequest,
  PdfCoreRenderOptions,
  PdfCoreSanitizeOptions,
  PdfCoreSanitizeResult,
  PdfCoreSplitDocuments,
  PdfCoreSplitOptions,
  PdfCoreSplitPlan,
  PdfCoreTables,
  PdfCoreTablesOptions,
  PdfCoreTargetSizeResult,
  PdfCoreText,
  PdfCoreTextOptions,
  PdfCoreTransformOptions,
  PdfCoreTransformSteps,
  PdfCoreWinAnsiFont,
} from "./tool-schemas.js";
import { payloadWriter } from "./signing-payload.js";
import { livePdfCoreInstance, makeSigningBindings, pooledPdfCoreInstance } from "./pdf-bindings.js";
import {
  RESULT_HEADER_BYTES,
  invalidOptions,
  invalidResult,
  malformedResult,
  utf8Encoder,
  zipFailure,
} from "./pdf-result.js";
import { FLAG_PAGE_INDEXES } from "./pdf-signing-wire.js";
import { makeOpenLazy } from "./pdf-lazy.js";
import { makePdfReads } from "./pdf-reads.js";
import type { SigningPdfCoreService } from "./pdf-signing-session.js";
import { makeWasmHost } from "./host.js";
import type { WasmHost } from "./host.js";
import type { ResultReader } from "./result-reader.js";
import { wasmInstanceRef } from "./instance.js";
import { maxUint32 } from "./integers.js";
import { PdfCore } from "./pdf-signing-core.js";
import type { PdfCoreRangeSource } from "./pdf-range.js";
import * as Traced from "../tracing.js";
import {
  OPTIMIZE_RESULT_MAGIC,
  OPTIMIZE_RESULT_VERSION,
  OPTIMIZE_TARGET_RESULT_VERSION,
  OPTIMIZE_RESULT_HEADER,
  OPTIMIZE_TARGET_RESULT_HEADER,
  OVERLAY_MAGIC,
  OVERLAY_VERSION,
  REDACT_MAGIC,
  REDACT_VERSION,
  REDACT_RESULT_HEADER,
  OCR_LAYER_MAGIC,
  OCR_LAYER_VERSION,
  DIFF_MAGIC,
  DIFF_RESULT_HEADER,
  DIFF_VERSION,
  SANITIZE_MAGIC,
  SANITIZE_VERSION,
  SANITIZE_RESULT_HEADER,
  PAGE_NUMBER_POSITIONS,
  TargetMaxBytesSchema,
  EDIT_MAGIC,
  EDIT_VERSION,
  EDIT_INCREMENTAL,
  EDIT_REWRITE,
  EDIT_FLAG_OBJECT_STREAMS,
  EDIT_FLAG_INVALIDATE_SIGNATURES,
  MERGE_INVALIDATE_SIGNATURES,
  METRICS_MAGIC,
  METRICS_VERSION,
  METRICS_PAYLOAD_BYTES,
  MERGE_DROP_WIDGETS,
  MERGE_OBJECT_STREAMS,
  ALL_PAGES,
  writeOperation,
  writeRanges,
  writeStep,
  writeSplitPlan,
  optimizeRequest,
  splitParts,
  diffIncompleteReasons,
  diffPages,
  decodeBook,
  decodeBookRange,
  decodeDocument,
} from "./pdf-wire.js";

export { PdfCore, SigningModuleLoader } from "./pdf-signing-core.js";
export type {
  PdfCoreSigningSession,
  PdfCoreSigningVerificationSession,
} from "./pdf-signing-session.js";

export type { PdfCoreRangeSource } from "./pdf-range.js";
export { pdfCoreBytesSource, pdfCoreBlobSource } from "./pdf-range.js";

export type PdfCoreLazyDocument = {
  readonly inspect: (
    options: PdfCoreInspectOptions,
  ) => Effect.Effect<PdfCoreInspection, PdfCoreError>;
  readonly findText: (
    options: PdfCoreFindTextOptions,
  ) => Effect.Effect<PdfCoreFindText, PdfCoreError>;
  readonly text: (options?: PdfCoreTextOptions) => Effect.Effect<PdfCoreText, PdfCoreError>;
  readonly book: (range: PdfCoreBookRange) => Effect.Effect<PdfCoreBook, PdfCoreError>;
  readonly tables: (options?: PdfCoreTablesOptions) => Effect.Effect<PdfCoreTables, PdfCoreError>;
  readonly pageDiagnostics: (
    options?: PdfCorePageDiagnosticsOptions,
  ) => Effect.Effect<PdfCorePageDiagnostics, PdfCoreError>;
  readonly renderPages: (
    options?: PdfCoreRenderOptions,
  ) => Effect.Effect<PdfCoreDisplayLists, PdfCoreError>;
  readonly stats: Effect.Effect<PdfCoreLazyStats>;
};

export type PdfCoreService = SigningPdfCoreService & {
  readonly openLazy: (
    source: PdfCoreRangeSource,
    options?: PdfCoreLazyOptions,
  ) => Effect.Effect<PdfCoreLazyDocument, PdfCoreError, Scope.Scope>;
  readonly text: (
    pdf: Uint8Array,
    options?: PdfCoreTextOptions,
  ) => Effect.Effect<PdfCoreText, PdfCoreError>;
  readonly book: (
    pdf: Uint8Array,
    range?: PdfCoreBookRange,
  ) => Effect.Effect<PdfCoreBook, PdfCoreError>;
  readonly bookPlan: (pdf: Uint8Array) => Effect.Effect<PdfCoreBookPlan, PdfCoreError>;
  readonly bookPlanned: (
    pdf: Uint8Array,
    index: Uint8Array,
    range: PdfCoreBookRange,
  ) => Effect.Effect<PdfCoreBook, PdfCoreError>;
  readonly tables: (
    pdf: Uint8Array,
    options?: PdfCoreTablesOptions,
  ) => Effect.Effect<PdfCoreTables, PdfCoreError>;
  readonly pageDiagnostics: (
    pdf: Uint8Array,
    options?: PdfCorePageDiagnosticsOptions,
  ) => Effect.Effect<PdfCorePageDiagnostics, PdfCoreError>;
  readonly document: (
    pdf: Uint8Array,
    options?: PdfCoreDocumentOptions,
  ) => Effect.Effect<PdfCoreDocument, PdfCoreError>;
  readonly edit: (
    pdf: Uint8Array,
    operations: PdfCoreEditOperations,
    options?: PdfCoreEditOptions,
  ) => Effect.Effect<Uint8Array, PdfCoreError>;
  readonly optimize: (
    pdf: Uint8Array,
    options?: PdfCoreOptimizeOptions,
  ) => Effect.Effect<PdfCoreOptimizeResult, PdfCoreError>;
  readonly optimizeToTargetSize: (
    pdf: Uint8Array,
    targetMaxBytes: number,
    options?: PdfCoreOptimizeOptions,
  ) => Effect.Effect<PdfCoreTargetSizeResult, PdfCoreError>;
  readonly overlay: (
    pdf: Uint8Array,
    options: PdfCoreOverlayOptions,
  ) => Effect.Effect<Uint8Array<ArrayBuffer>, PdfCoreError>;
  readonly redact: (
    pdf: Uint8Array,
    request: PdfCoreRedactionRequest,
  ) => Effect.Effect<PdfCoreRedactionReport, PdfCoreError>;
  readonly embedOcrTextLayer: (
    pdf: Uint8Array,
    pages: PdfCoreOcrLayerPages,
    options?: PdfCoreOcrLayerOptions,
  ) => Effect.Effect<Uint8Array<ArrayBuffer>, PdfCoreError>;
  readonly decryptPdf: (
    pdf: Uint8Array,
    password: Redacted.Redacted<string>,
  ) => Effect.Effect<Uint8Array<ArrayBuffer>, PdfCoreError>;
  readonly diffPdfs: (
    left: Uint8Array,
    right: Uint8Array,
    options?: PdfCoreDiffOptions,
  ) => Effect.Effect<PdfCoreDiffReport, PdfCoreError>;
  readonly sanitizePdf: (
    pdf: Uint8Array,
    options?: PdfCoreSanitizeOptions,
  ) => Effect.Effect<PdfCoreSanitizeResult, PdfCoreError>;
  readonly merge: (
    sources: PdfCoreMergeSources,
    options?: PdfCoreMergeOptions,
  ) => Effect.Effect<Uint8Array, PdfCoreError>;
  readonly transform: (
    pdf: Uint8Array,
    steps: PdfCoreTransformSteps,
    options?: PdfCoreTransformOptions,
  ) => Effect.Effect<Uint8Array<ArrayBuffer>, PdfCoreError>;
  readonly split: (
    pdf: Uint8Array,
    plan: PdfCoreSplitPlan,
    options?: PdfCoreSplitOptions,
  ) => Effect.Effect<PdfCoreSplitDocuments, PdfCoreError>;
  readonly deflate: (data: Uint8Array) => Effect.Effect<Uint8Array, PdfCoreError>;
  readonly create: (options: PdfCoreCreateOptions) => Effect.Effect<Uint8Array, PdfCoreError>;
  readonly fontMetrics: (
    baseFont: PdfCoreWinAnsiFont,
  ) => Effect.Effect<PdfCoreFontMetrics, PdfCoreError>;
  readonly pngSize: (png: Uint8Array) => Effect.Effect<PdfCorePngSize, PdfCoreError>;
  readonly renderPages: (
    pdf: Uint8Array,
    options?: PdfCoreRenderOptions,
  ) => Effect.Effect<PdfCoreDisplayLists, PdfCoreError>;
  readonly zipExtract: (
    zip: Uint8Array,
    limits?: ZipLimits,
  ) => Effect.Effect<ReadonlyArray<ZipExtractedEntry>, PdfCoreError>;
};

export const makePdfCore = (
  module: WebAssembly.Module,
  host: WasmHost = makeWasmHost(),
): Effect.Effect<PdfCoreService, PdfCoreError> =>
  Effect.gen(function* () {
    const {
      service: signing,
      core,
      runtime,
      operations: { runInspect, runFindText },
    } = yield* makeSigningBindings(module, PdfCoreExportsSchema, host);
    const {
      exclusive,
      requireExport,
      allocate,
      decodeResult,
      copyIn,
      copyPages,
      writeInput,
      resultBlock,
      payloadBytes,
      copyOut,
    } = runtime;
    const runZip = <A>(
      operation: PdfCoreOperation,
      entry: (pointer: number, length: number) => number,
      { totalLength, write }: ReturnType<typeof zipCreateRequest>,
      decode: (payload: Uint8Array) => Effect.Effect<A, ParsersError>,
    ) =>
      exclusive.withPermit(
        Effect.scoped(
          Effect.gen(function* () {
            const input = yield* allocate(operation, totalLength);
            yield* writeInput(operation, () =>
              write(new Uint8Array(core.memory.buffer, input.pointer, totalLength)),
            );
            const block = yield* resultBlock(operation, () => entry(input.pointer, totalLength));
            const payload = yield* payloadBytes(operation, block);
            return yield* decode(payload).pipe(Effect.mapError(zipFailure(operation)));
          }),
        ),
      );
    const reads = makePdfReads(core, runtime);
    const { runText, runTables, runPageDiagnostics, runRenderPages, full } = reads;
    const openLazy = makeOpenLazy(core, runtime, reads, { runInspect, runFindText });

    const book = Effect.fn(function* (pdf: Uint8Array, range?: PdfCoreBookRange) {
      const operation = PdfCoreOperationValue.book;
      const entry = core.pdf_core_book;
      if (entry === undefined) {
        return yield* new PdfCoreError({
          code: PdfCoreErrorCodeValue.unsupportedFeature,
          operation,
          reason: "The PDF core does not support book extraction.",
        });
      }
      const { start, end } =
        range === undefined ? { start: 0, end: 0 } : yield* decodeBookRange(range);
      return yield* Effect.scoped(
        Effect.gen(function* () {
          const input = yield* copyIn(operation, pdf);
          const result = yield* resultBlock(operation, () =>
            entry(input.pointer, input.length, start, end),
          );
          return yield* decodeResult(operation, result, decodeBook);
        }),
      );
    }, Traced.withSpan(PdfCoreOperationValue.book));

    const bookPlan = Effect.fn(function* (pdf: Uint8Array) {
      const operation = PdfCoreOperationValue.book;
      const entry = core.pdf_core_book_plan;
      if (entry === undefined) {
        return yield* new PdfCoreError({
          code: PdfCoreErrorCodeValue.unsupportedFeature,
          operation,
          reason: "The PDF core does not support book planning.",
        });
      }
      return yield* Effect.scoped(
        Effect.gen(function* () {
          const input = yield* copyIn(operation, pdf);
          const result = yield* resultBlock(operation, () => entry(input.pointer, input.length));
          const index = yield* payloadBytes(operation, result);
          const view = new DataView(index.buffer, index.byteOffset, index.byteLength);
          const pages = index.byteLength >= 24 ? view.getUint32(16, true) : 0;
          const start = index.byteLength >= 24 ? 24 + view.getUint32(12, true) * 8 : 24;
          if (
            index.byteLength < 24 ||
            view.getUint32(0, true) !== 0x314b_4250 ||
            start + pages * 52 !== index.byteLength
          ) {
            return yield* invalidResult(operation);
          }
          return {
            index,
            pageCosts: Array.from({ length: pages }, (_, page) =>
              view.getUint32(start + page * 52 + 8, true),
            ),
          };
        }),
      );
    }, Traced.withSpan("PdfCore.bookPlan"));

    const bookPlanned = Effect.fn(function* (
      pdf: Uint8Array,
      index: Uint8Array,
      range: PdfCoreBookRange,
    ) {
      const operation = PdfCoreOperationValue.book;
      const entry = core.pdf_core_book_planned;
      if (entry === undefined) {
        return yield* new PdfCoreError({
          code: PdfCoreErrorCodeValue.unsupportedFeature,
          operation,
          reason: "The PDF core does not support indexed book extraction.",
        });
      }
      const { start, end } = yield* decodeBookRange(range);
      return yield* Effect.scoped(
        Effect.gen(function* () {
          const input = yield* copyIn(operation, pdf);
          const plan = yield* copyIn(operation, index);
          const result = yield* resultBlock(operation, () =>
            entry(input.pointer, input.length, plan.pointer, plan.length, start, end),
          );
          return yield* decodeResult(operation, result, decodeBook);
        }),
      );
    }, Traced.withSpan("PdfCore.bookPlanned"));

    const document = Effect.fn(function* (
      pdf: Uint8Array,
      rawOptions: PdfCoreDocumentOptions = {},
    ) {
      const operation = PdfCoreOperationValue.document;
      const documentEntry = yield* requireExport(
        operation,
        core.pdf_core_document,
        "The PDF core does not include document inspection.",
      );
      const options = yield* Schema.decodeUnknownEffect(PdfCoreDocumentOptionsSchema)(
        rawOptions,
      ).pipe(Effect.mapError(invalidOptions(operation, PdfCoreSchemaNameValue.documentOptions)));
      const pageIndexes = options.annotationPages ?? [];
      const prefix = utf8Encoder.encode(options.fieldNamePrefix ?? "");
      yield* Effect.annotateCurrentSpan("signature_kit.pdf.bytes", inputLength(pdf));
      const description = yield* Effect.scoped(
        Effect.gen(function* () {
          const input = yield* copyIn(operation, pdf);
          const pages = yield* copyPages(operation, pageIndexes);
          const prefixInput = yield* copyIn(operation, prefix);
          const block = yield* resultBlock(operation, () =>
            documentEntry(
              input.pointer,
              input.length,
              options.annotationPages === undefined ? 0 : FLAG_PAGE_INDEXES,
              pages.pointer,
              pages.count,
              prefixInput.pointer,
              prefixInput.length,
            ),
          );
          return yield* decodeResult(operation, block, decodeDocument);
        }),
      );
      yield* Effect.annotateCurrentSpan("signature_kit.pdf.page_count", description.pages.length);
      return description;
    }, Traced.withSpan(PdfCoreOperationValue.document));

    const edit = Effect.fn(function* (
      pdf: Uint8Array,
      rawOperations: PdfCoreEditOperations,
      rawOptions: PdfCoreEditOptions = {},
    ) {
      const operation = PdfCoreOperationValue.edit;
      const operations = yield* Schema.decodeUnknownEffect(PdfCoreEditOperationsSchema)(
        rawOperations,
      ).pipe(Effect.mapError(invalidOptions(operation, PdfCoreSchemaNameValue.editOperations)));
      const options = yield* Schema.decodeUnknownEffect(PdfCoreEditOptionsSchema)(rawOptions).pipe(
        Effect.mapError(invalidOptions(operation, PdfCoreSchemaNameValue.editOptions)),
      );
      const writer = payloadWriter();
      writer.u32(EDIT_MAGIC);
      writer.u32(EDIT_VERSION);
      writer.u32(
        Match.value(options.mode ?? "auto").pipe(
          Match.when("auto", () => 0),
          Match.when("incremental", () => EDIT_INCREMENTAL),
          Match.when("rewrite", () => EDIT_REWRITE),
          Match.exhaustive,
        ) |
          (options.objectStreams === true ? EDIT_FLAG_OBJECT_STREAMS : 0) |
          (options.invalidateSignatures === true ? EDIT_FLAG_INVALIDATE_SIGNATURES : 0),
      );
      writer.u32(operations.length);
      for (const value of operations) writeOperation(writer, value);
      const payload = writer.finish();
      yield* Effect.annotateCurrentSpan({
        "signature_kit.pdf.bytes": inputLength(pdf),
        "signature_kit.pdf.edit_operations": operations.length,
        "signature_kit.pdf.edit_mode": options.mode ?? "auto",
      });
      const editEntry = yield* requireExport(
        operation,
        core.pdf_core_edit,
        "The PDF core does not include document editing.",
      );
      const edited = yield* Effect.scoped(
        Effect.gen(function* () {
          const input = yield* copyIn(operation, pdf);
          const ops = yield* copyIn(operation, payload);
          const block = yield* resultBlock(operation, () =>
            editEntry(input.pointer, input.length, ops.pointer, ops.length),
          );
          return yield* payloadBytes(operation, block);
        }),
      );
      yield* Effect.annotateCurrentSpan("signature_kit.pdf.output_bytes", edited.byteLength);
      return edited;
    }, Traced.withSpan(PdfCoreOperationValue.edit));

    const rewritePdf = <A>(
      operation: PdfCoreOperation,
      entry: (input: number, length: number, request: number, size: number) => number,
      pdf: Uint8Array,
      request: Uint8Array,
      headerLength: number,
      magic: number,
      version: number,
      decode: (reader: ResultReader, at: number) => A,
    ) =>
      Effect.scoped(
        Effect.gen(function* () {
          const input = yield* copyIn(operation, pdf);
          const req = yield* copyIn(operation, request);
          const block = yield* resultBlock(operation, () =>
            entry(input.pointer, input.length, req.pointer, req.length),
          );
          return yield* decodeResult(operation, block, (reader) => {
            const at = RESULT_HEADER_BYTES;
            const offset = at + headerLength;
            if (!reader.fits(at, headerLength) || !reader.header(at, magic, version)) {
              return Effect.fail(invalidResult(operation));
            }
            const metadata = decode(reader, at);
            return Effect.map(
              copyOut(operation, block.pointer + offset, reader.length - offset),
              (bytes) => ({ metadata, bytes }),
            );
          });
        }),
      );

    const optimize = Effect.fn(function* (
      pdf: Uint8Array,
      rawOptions: PdfCoreOptimizeOptions = {},
    ) {
      const operation = PdfCoreOperationValue.optimize;
      const options = yield* Schema.decodeUnknownEffect(PdfCoreOptimizeOptionsSchema)(
        rawOptions,
      ).pipe(Effect.mapError(invalidOptions(operation, PdfCoreSchemaNameValue.optimizeOptions)));
      const { request, flags } = optimizeRequest(options);
      yield* Effect.annotateCurrentSpan({
        "signature_kit.pdf.bytes": inputLength(pdf),
        "signature_kit.pdf.optimize_flags": flags,
      });
      const optimizeEntry = yield* requireExport(
        operation,
        core.pdf_core_optimize,
        "The PDF core does not include optimization.",
      );
      const { bytes, metadata: stats } = yield* rewritePdf(
        operation,
        optimizeEntry,
        pdf,
        request,
        OPTIMIZE_RESULT_HEADER,
        OPTIMIZE_RESULT_MAGIC,
        OPTIMIZE_RESULT_VERSION,
        (reader, at) => ({
          duplicateBytesAfter: reader.u64(at + 8),
          duplicateBytesBefore: reader.u64(at + 16),
          duplicatesMerged: reader.u64(at + 24),
          embeddedFilesRemoved: reader.u64(at + 32),
          imageBytesAfter: reader.u64(at + 40),
          imageBytesBefore: reader.u64(at + 48),
          imagesDownsampled: reader.u64(at + 56),
          imagesSeen: reader.u64(at + 64),
          infoRemoved: reader.u64(at + 72),
          inputBytes: reader.u64(at + 80),
          javascriptRemoved: reader.u64(at + 88),
          metadataBytesBefore: reader.u64(at + 96),
          metadataEntriesRemoved: reader.u64(at + 104),
          objectsAfter: reader.u64(at + 112),
          objectsBefore: reader.u64(at + 120),
          objectsDropped: reader.u64(at + 128),
          outputBytes: reader.u64(at + 136),
          pieceInfoRemoved: reader.u64(at + 144),
          recompressedBytesAfter: reader.u64(at + 152),
          recompressedBytesBefore: reader.u64(at + 160),
          streamsRecompressed: reader.u64(at + 168),
          streamsSeen: reader.u64(at + 176),
          thumbnailsRemoved: reader.u64(at + 184),
          xmpMetadataRemoved: reader.u64(at + 192),
        }),
      );
      const result = yield* Schema.decodeUnknownEffect(PdfCoreOptimizeResultSchema)({
        bytes,
        stats,
      }).pipe(Effect.mapError(malformedResult(operation, PdfCoreSchemaNameValue.optimizeResult)));
      yield* Effect.annotateCurrentSpan({
        "signature_kit.pdf.output_bytes": result.bytes.byteLength,
        "signature_kit.pdf.optimize_objects_dropped": result.stats.objectsDropped,
        "signature_kit.pdf.optimize_streams_recompressed": result.stats.streamsRecompressed,
      });
      return result;
    }, Traced.withSpan(PdfCoreOperationValue.optimize));

    const optimizeToTargetSize = Effect.fn(function* (
      pdf: Uint8Array,
      rawTargetMaxBytes: number,
      rawOptions: PdfCoreOptimizeOptions = {},
    ) {
      const operation = PdfCoreOperationValue.optimizeToTargetSize;
      const targetMaxBytes = yield* Schema.decodeUnknownEffect(TargetMaxBytesSchema)(
        rawTargetMaxBytes,
      ).pipe(Effect.mapError(invalidOptions(operation, PdfCoreSchemaNameValue.optimizeOptions)));
      const options = yield* Schema.decodeUnknownEffect(PdfCoreOptimizeOptionsSchema)(
        rawOptions,
      ).pipe(Effect.mapError(invalidOptions(operation, PdfCoreSchemaNameValue.optimizeOptions)));
      const { request } = optimizeRequest(options, targetMaxBytes);
      const optimizeEntry = yield* requireExport(
        operation,
        core.pdf_core_optimize,
        "The PDF core does not include optimization.",
      );
      const { bytes, metadata } = yield* rewritePdf(
        operation,
        optimizeEntry,
        pdf,
        request,
        OPTIMIZE_TARGET_RESULT_HEADER,
        OPTIMIZE_RESULT_MAGIC,
        OPTIMIZE_TARGET_RESULT_VERSION,
        (reader, at) => {
          const appliedDpi = reader.u32(at + 12);
          const appliedQuality = reader.u32(at + 16);
          return {
            achieved: reader.u32(at + 8) !== 0,
            ...(appliedDpi === 0 ? {} : { appliedDpi }),
            ...(appliedQuality === 0 ? {} : { appliedQuality }),
            originalBytes: reader.u64(at + 24),
            finalBytes: reader.u64(at + 32),
          };
        },
      );
      return yield* Schema.decodeUnknownEffect(PdfCoreTargetSizeResultSchema)({
        bytes,
        ...metadata,
      }).pipe(Effect.mapError(malformedResult(operation, PdfCoreSchemaNameValue.targetSizeResult)));
    }, Traced.withSpan(PdfCoreOperationValue.optimizeToTargetSize));

    const overlay = Effect.fn(function* (pdf: Uint8Array, rawOptions: PdfCoreOverlayOptions) {
      const operation = PdfCoreOperationValue.overlay;
      const options = yield* Schema.decodeUnknownEffect(PdfCoreOverlayOptionsSchema)(
        rawOptions,
      ).pipe(Effect.mapError(invalidOptions(operation, PdfCoreSchemaNameValue.overlayOptions)));
      const entry = yield* requireExport(
        operation,
        core.pdf_core_overlay,
        "The PDF core does not include page overlays.",
      );
      const writer = payloadWriter();
      writer.u32(OVERLAY_MAGIC);
      writer.u32(OVERLAY_VERSION);
      writer.u32(
        (options.invalidateSignatures === true ? 1 : 0) |
          (options.pageNumbers === undefined ? 0 : 2) |
          (options.watermark === undefined ? 0 : 4),
      );
      if (options.pageNumbers !== undefined) {
        const pn = options.pageNumbers;
        const color = pn.color ?? { red: 0.2, green: 0.2, blue: 0.2 };
        writer.u32(
          (pn.bold === true ? 1 : 0) |
            (pn.skipFirstPage === true ? 2 : 0) |
            (pn.pages === undefined ? 0 : 4),
        );
        writer.u32(PAGE_NUMBER_POSITIONS[pn.position ?? "bottomCenter"]);
        writer.u32(pn.startPage ?? 1);
        writer.f64(pn.fontSize ?? 10);
        writer.f64(pn.margin ?? 24);
        writer.f64(pn.opacity ?? 1);
        writer.f64(color.red);
        writer.f64(color.green);
        writer.f64(color.blue);
        writer.text(pn.format ?? "{page}/{total}");
        if (pn.pages !== undefined) writeRanges(writer, pn.pages);
      }
      if (options.watermark !== undefined) {
        const wm = options.watermark;
        const color = wm.color ?? { red: 0.5, green: 0.5, blue: 0.5 };
        writer.u32(
          (wm.bold === false ? 0 : 1) |
            (wm.tiled === true ? 2 : 0) |
            (wm.layer === "behind" ? 4 : 0) |
            (wm.fontSize === undefined ? 0 : 8) |
            (wm.pages === undefined ? 0 : 16),
        );
        writer.f64(wm.angleDegrees ?? 45);
        writer.f64(wm.opacity ?? 0.25);
        writer.f64(wm.fontSize ?? 0);
        writer.f64(color.red);
        writer.f64(color.green);
        writer.f64(color.blue);
        writer.text(wm.text);
        if (wm.pages !== undefined) writeRanges(writer, wm.pages);
      }
      const payload = writer.finish();
      return yield* Effect.scoped(
        Effect.gen(function* () {
          const input = yield* copyIn(operation, pdf);
          const req = yield* copyIn(operation, payload);
          const block = yield* resultBlock(operation, () =>
            entry(input.pointer, input.length, req.pointer, req.length),
          );
          return yield* payloadBytes(operation, block);
        }),
      );
    }, Traced.withSpan(PdfCoreOperationValue.overlay));

    const redact = Effect.fn(function* (pdf: Uint8Array, rawRequest: PdfCoreRedactionRequest) {
      const operation = PdfCoreOperationValue.redact;
      const request = yield* Schema.decodeUnknownEffect(PdfCoreRedactionRequestSchema)(
        rawRequest,
      ).pipe(Effect.mapError(invalidOptions(operation, PdfCoreSchemaNameValue.redactionRequest)));
      const entry = yield* requireExport(
        operation,
        core.pdf_core_redact,
        "The PDF core does not include PDF redaction.",
      );
      const fillColor = request.fillColor ?? [0, 0, 0];
      const writer = payloadWriter();
      writer.u32(REDACT_MAGIC);
      writer.u32(REDACT_VERSION);
      writer.u32(
        (request.invalidateSignatures === true ? 1 : 0) |
          (request.stripMetadata === true ? 2 : 0) |
          (request.label === undefined ? 0 : 4),
      );
      writer.f64(fillColor[0]);
      writer.f64(fillColor[1]);
      writer.f64(fillColor[2]);
      if (request.label !== undefined) writer.text(request.label);
      writer.u32(request.targets.length);
      for (const target of request.targets) {
        writer.u32(target.pageIndex);
        writer.u32(target.rects.length);
        for (const rect of target.rects) {
          for (const edge of rect) writer.f64(edge);
        }
      }
      const payload = writer.finish();
      const { bytes, metadata } = yield* rewritePdf(
        operation,
        entry,
        pdf,
        payload,
        REDACT_RESULT_HEADER,
        REDACT_MAGIC,
        REDACT_VERSION,
        (reader, at) => ({
          redactedPages: reader.u64(at + 8),
          redactedTextOps: reader.u64(at + 16),
          redactedImageOps: reader.u64(at + 24),
        }),
      );
      return yield* Schema.decodeUnknownEffect(PdfCoreRedactionReportSchema)({
        bytes,
        ...metadata,
      }).pipe(Effect.mapError(malformedResult(operation, PdfCoreSchemaNameValue.redactionReport)));
    }, Traced.withSpan(PdfCoreOperationValue.redact));

    const embedOcrTextLayer = Effect.fn(function* (
      pdf: Uint8Array,
      rawPages: PdfCoreOcrLayerPages,
      rawOptions: PdfCoreOcrLayerOptions = {},
    ) {
      const operation = PdfCoreOperationValue.embedOcrTextLayer;
      const pages = yield* Schema.decodeUnknownEffect(PdfCoreOcrLayerPagesSchema)(rawPages).pipe(
        Effect.mapError(invalidOptions(operation, PdfCoreSchemaNameValue.ocrLayerPages)),
      );
      const options = yield* Schema.decodeUnknownEffect(PdfCoreOcrLayerOptionsSchema)(
        rawOptions,
      ).pipe(Effect.mapError(invalidOptions(operation, PdfCoreSchemaNameValue.ocrLayerOptions)));
      const entry = yield* requireExport(
        operation,
        core.pdf_core_embed_ocr_text_layer,
        "The PDF core does not include OCR text layer embedding.",
      );
      const writer = payloadWriter();
      writer.u32(OCR_LAYER_MAGIC);
      writer.u32(OCR_LAYER_VERSION);
      writer.u32(options.invalidateSignatures === true ? 1 : 0);
      writer.u32(pages.length);
      for (const page of pages) {
        writer.u32(page.pageIndex);
        writer.u32(page.words.length);
        for (const word of page.words) {
          for (const edge of word.rect) writer.f64(edge);
          writer.text(word.text);
        }
      }
      const payload = writer.finish();
      return yield* Effect.scoped(
        Effect.gen(function* () {
          const input = yield* copyIn(operation, pdf);
          const req = yield* copyIn(operation, payload);
          const block = yield* resultBlock(operation, () =>
            entry(input.pointer, input.length, req.pointer, req.length),
          );
          return yield* payloadBytes(operation, block);
        }),
      );
    }, Traced.withSpan(PdfCoreOperationValue.embedOcrTextLayer));

    const decryptPdf = Effect.fn(function* (pdf: Uint8Array, password: Redacted.Redacted<string>) {
      const operation = PdfCoreOperationValue.decryptPdf;
      const entry = yield* requireExport(
        operation,
        core.pdf_core_decrypt,
        "The PDF core does not include PDF decryption.",
      );
      return yield* Effect.acquireUseRelease(
        Effect.sync(() => utf8Encoder.encode(Redacted.value(password))),
        (passwordBytes) =>
          Effect.scoped(
            Effect.gen(function* () {
              const input = yield* copyIn(operation, pdf);
              const passInput = yield* Effect.acquireRelease(
                copyIn(operation, passwordBytes),
                ({ pointer, length }) =>
                  Effect.sync(() => new Uint8Array(core.memory.buffer, pointer, length).fill(0)),
              );
              const block = yield* resultBlock(operation, () =>
                entry(input.pointer, input.length, passInput.pointer, passInput.length),
              );
              return yield* payloadBytes(operation, block);
            }),
          ),
        (passwordBytes) => Effect.sync(() => passwordBytes.fill(0)),
      );
    }, Traced.withSpan(PdfCoreOperationValue.decryptPdf));

    const diffPdfs = Effect.fn(function* (
      left: Uint8Array,
      right: Uint8Array,
      rawOptions: PdfCoreDiffOptions = {},
    ) {
      const operation = PdfCoreOperationValue.diffPdfs;
      const options = yield* Schema.decodeUnknownEffect(PdfCoreDiffOptionsSchema)(rawOptions).pipe(
        Effect.mapError(invalidOptions(operation, PdfCoreSchemaNameValue.diffOptions)),
      );
      const entry = yield* requireExport(
        operation,
        core.pdf_core_diff,
        "The PDF core does not include PDF diffing.",
      );
      const writer = payloadWriter();
      writer.u32(DIFF_MAGIC);
      writer.u32(DIFF_VERSION);
      writer.u32(options.checkVisual === false ? 0 : 1);
      writer.u32(options.pixelTolerance ?? 12);
      writer.f64(options.renderScale ?? 1);
      const payload = writer.finish();
      const result = yield* Effect.scoped(
        Effect.gen(function* () {
          const leftInput = yield* copyIn(operation, left);
          const rightInput = yield* copyIn(operation, right);
          const req = yield* copyIn(operation, payload);
          const block = yield* resultBlock(operation, () =>
            entry(
              leftInput.pointer,
              leftInput.length,
              rightInput.pointer,
              rightInput.length,
              req.pointer,
              req.length,
            ),
          );
          return yield* payloadBytes(operation, block);
        }),
      );
      const view = new DataView(result.buffer, result.byteOffset, result.byteLength);
      if (
        result.byteLength < DIFF_RESULT_HEADER ||
        view.getUint32(0, true) !== DIFF_MAGIC ||
        view.getUint32(4, true) !== DIFF_VERSION
      ) {
        return yield* invalidResult(operation);
      }
      const identical = view.getUint32(8, true) !== 0;
      const incompleteReasons = diffIncompleteReasons(view.getUint32(12, true));
      const leftPages = view.getUint32(16, true);
      const rightPages = view.getUint32(20, true);
      const pageCount = view.getUint32(24, true);
      const pages = diffPages(result, view, pageCount);
      if (pages === undefined) return yield* invalidResult(operation);
      return yield* Schema.decodeUnknownEffect(PdfCoreDiffReportSchema)({
        identical,
        incompleteReasons,
        leftPages,
        rightPages,
        pages,
      }).pipe(Effect.mapError(malformedResult(operation, PdfCoreSchemaNameValue.diffReport)));
    }, Traced.withSpan(PdfCoreOperationValue.diffPdfs));

    const sanitizePdf = Effect.fn(function* (
      pdf: Uint8Array,
      rawOptions: PdfCoreSanitizeOptions = {},
    ) {
      const operation = PdfCoreOperationValue.sanitizePdf;
      const options = yield* Schema.decodeUnknownEffect(PdfCoreSanitizeOptionsSchema)(
        rawOptions,
      ).pipe(Effect.mapError(invalidOptions(operation, PdfCoreSchemaNameValue.sanitizeOptions)));
      const entry = yield* requireExport(
        operation,
        core.pdf_core_sanitize,
        "The PDF core does not include PDF sanitization.",
      );
      const flags =
        (options.invalidateSignatures === true ? 1 : 0) |
        (options.stripJavascript === false ? 0 : 2) |
        (options.stripActions === false ? 0 : 4) |
        (options.stripAttachments === false ? 0 : 8) |
        (options.stripMetadata === true ? 16 : 0) |
        (options.stripHiddenText === true ? 32 : 0);
      const writer = payloadWriter();
      writer.u32(SANITIZE_MAGIC);
      writer.u32(SANITIZE_VERSION);
      writer.u32(flags);
      const payload = writer.finish();
      const { bytes, metadata } = yield* rewritePdf(
        operation,
        entry,
        pdf,
        payload,
        SANITIZE_RESULT_HEADER,
        SANITIZE_MAGIC,
        SANITIZE_VERSION,
        (reader, at) => ({
          stats: {
            javascriptRemoved: reader.u64(at + 8),
            actionsRemoved: reader.u64(at + 16),
            attachmentsRemoved: reader.u64(at + 24),
            metadataRemoved: reader.u64(at + 32),
            hiddenTextOpsRemoved: reader.u64(at + 40),
          },
        }),
      );
      return yield* Schema.decodeUnknownEffect(PdfCoreSanitizeResultSchema)({
        bytes,
        ...metadata,
      }).pipe(Effect.mapError(malformedResult(operation, PdfCoreSchemaNameValue.sanitizeResult)));
    }, Traced.withSpan(PdfCoreOperationValue.sanitizePdf));

    const merge = Effect.fn(function* (
      rawSources: PdfCoreMergeSources,
      rawOptions: PdfCoreMergeOptions = {},
    ) {
      const operation = PdfCoreOperationValue.merge;
      const sources = yield* Schema.decodeUnknownEffect(PdfCoreMergeSourcesSchema)(rawSources).pipe(
        Effect.mapError(invalidOptions(operation, PdfCoreSchemaNameValue.mergeSources)),
      );
      const options = yield* Schema.decodeUnknownEffect(PdfCoreMergeOptionsSchema)(rawOptions).pipe(
        Effect.mapError(invalidOptions(operation, PdfCoreSchemaNameValue.mergeOptions)),
      );
      const writer = payloadWriter();
      writer.u32(sources.length);
      for (const source of sources) {
        writer.u32(inputLength(source.pdf));
        const pages = source.pageIndexes;
        writer.u32(pages === undefined ? ALL_PAGES : pages.length);
        for (const page of pages ?? []) writer.u32(page);
      }
      const header = writer.finish();
      const { totalLength: total, write } = byteParts([
        header,
        ...sources.map((source) => source.pdf),
      ]);
      const flags =
        (options.dropWidgets === true ? MERGE_DROP_WIDGETS : 0) |
        (options.invalidateSignatures === true ? MERGE_INVALIDATE_SIGNATURES : 0) |
        (options.objectStreams === true ? MERGE_OBJECT_STREAMS : 0);
      yield* Effect.annotateCurrentSpan({
        "signature_kit.pdf.sources": sources.length,
        "signature_kit.pdf.bytes": total,
      });
      const mergeEntry = yield* requireExport(
        operation,
        core.pdf_core_merge,
        "The PDF core does not include document merging.",
      );
      const merged = yield* Effect.scoped(
        Effect.gen(function* () {
          const input = yield* allocate(operation, total);
          yield* writeInput(operation, () =>
            write(new Uint8Array(core.memory.buffer, input.pointer, total)),
          );
          const block = yield* resultBlock(operation, () =>
            mergeEntry(input.pointer, total, flags),
          );
          return yield* payloadBytes(operation, block);
        }),
      );
      yield* Effect.annotateCurrentSpan("signature_kit.pdf.output_bytes", merged.byteLength);
      return merged;
    }, Traced.withSpan(PdfCoreOperationValue.merge));

    const transform = Effect.fn(function* (
      pdf: Uint8Array,
      rawSteps: PdfCoreTransformSteps,
      rawOptions: PdfCoreTransformOptions = {},
    ) {
      const operation = PdfCoreOperationValue.transform;
      const steps = yield* Schema.decodeUnknownEffect(PdfCoreTransformStepsSchema)(rawSteps).pipe(
        Effect.mapError(invalidOptions(operation, PdfCoreSchemaNameValue.transformSteps)),
      );
      const options = yield* Schema.decodeUnknownEffect(PdfCoreTransformOptionsSchema)(
        rawOptions,
      ).pipe(Effect.mapError(invalidOptions(operation, PdfCoreSchemaNameValue.transformOptions)));
      const writer = payloadWriter();
      writer.u32(options.invalidateSignatures === true ? 1 : 0);
      writer.u32(steps.length);
      for (const step of steps) writeStep(writer, step);
      const payload = writer.finish();
      yield* Effect.annotateCurrentSpan({
        "signature_kit.pdf.bytes": inputLength(pdf),
        "signature_kit.pdf.transform_steps": steps.length,
      });
      const transformEntry = yield* requireExport(
        operation,
        core.pdf_core_transform,
        "The PDF core does not include page transforms.",
      );
      const transformed = yield* Effect.scoped(
        Effect.gen(function* () {
          const input = yield* copyIn(operation, pdf);
          const ops = yield* copyIn(operation, payload);
          const block = yield* resultBlock(operation, () =>
            transformEntry(input.pointer, input.length, ops.pointer, ops.length),
          );
          return yield* payloadBytes(operation, block);
        }),
      );
      yield* Effect.annotateCurrentSpan("signature_kit.pdf.output_bytes", transformed.byteLength);
      return transformed;
    }, Traced.withSpan(PdfCoreOperationValue.transform));

    const split = Effect.fn(function* (
      pdf: Uint8Array,
      rawPlan: PdfCoreSplitPlan,
      rawOptions: PdfCoreSplitOptions = {},
    ) {
      const operation = PdfCoreOperationValue.split;
      const plan = yield* Schema.decodeUnknownEffect(PdfCoreSplitPlanSchema)(rawPlan).pipe(
        Effect.mapError(invalidOptions(operation, PdfCoreSchemaNameValue.splitPlan)),
      );
      const options = yield* Schema.decodeUnknownEffect(PdfCoreSplitOptionsSchema)(rawOptions).pipe(
        Effect.mapError(invalidOptions(operation, PdfCoreSchemaNameValue.splitOptions)),
      );
      const writer = payloadWriter();
      writer.u32(options.invalidateSignatures === true ? 1 : 0);
      writeSplitPlan(writer, plan);
      const payload = writer.finish();
      yield* Effect.annotateCurrentSpan({
        "signature_kit.pdf.bytes": inputLength(pdf),
        "signature_kit.pdf.split_kind": plan.kind,
      });
      const splitEntry = yield* requireExport(
        operation,
        core.pdf_core_split,
        "The PDF core does not include document splitting.",
      );
      const parts = yield* Effect.scoped(
        Effect.gen(function* () {
          const input = yield* copyIn(operation, pdf);
          const ops = yield* copyIn(operation, payload);
          const block = yield* resultBlock(operation, () =>
            splitEntry(input.pointer, input.length, ops.pointer, ops.length),
          );
          return yield* decodeResult(operation, block, (reader) => {
            const decoded = splitParts(
              reader.transient(RESULT_HEADER_BYTES, reader.length - RESULT_HEADER_BYTES),
            );
            return decoded === undefined
              ? Effect.fail(invalidResult(operation))
              : Effect.succeed(decoded);
          });
        }),
      );
      yield* Effect.annotateCurrentSpan("signature_kit.pdf.split_documents", parts.length);
      return parts;
    }, Traced.withSpan(PdfCoreOperationValue.split));

    const deflate = Effect.fn(function* (data: Uint8Array) {
      const operation = PdfCoreOperationValue.deflate;
      const deflateEntry = yield* requireExport(
        operation,
        core.pdf_core_deflate,
        "The PDF core does not include raw deflate.",
      );
      return yield* Effect.scoped(
        Effect.gen(function* () {
          const input = yield* copyIn(operation, data);
          const block = yield* resultBlock(operation, () =>
            deflateEntry(input.pointer, input.length),
          );
          return yield* payloadBytes(operation, block);
        }),
      );
    }, Traced.withSpan(PdfCoreOperationValue.deflate));

    const create = Effect.fn(function* (rawOptions: PdfCoreCreateOptions) {
      const operation = PdfCoreOperationValue.create;
      const options = yield* Schema.decodeUnknownEffect(PdfCoreCreateOptionsSchema)(
        rawOptions,
      ).pipe(Effect.mapError(invalidOptions(operation, PdfCoreSchemaNameValue.createOptions)));
      const createEntry = yield* requireExport(
        operation,
        core.pdf_core_create,
        "The PDF core does not include document creation.",
      );
      const sizes = Float64Array.from(options.pages.flatMap((page) => [page.width, page.height]));
      yield* Effect.annotateCurrentSpan("signature_kit.pdf.page_count", options.pages.length);
      return yield* Effect.scoped(
        Effect.gen(function* () {
          const input = yield* allocate(operation, inputLength(sizes));
          const count = input.length / Float64Array.BYTES_PER_ELEMENT;
          new Float64Array(core.memory.buffer, input.pointer, count).set(sizes);
          const block = yield* resultBlock(operation, () => createEntry(input.pointer, count));
          return yield* payloadBytes(operation, block);
        }),
      );
    }, Traced.withSpan(PdfCoreOperationValue.create));

    const fontMetrics = Effect.fn(function* (rawBaseFont: PdfCoreWinAnsiFont) {
      const operation = PdfCoreOperationValue.fontMetrics;
      const baseFont = yield* Schema.decodeUnknownEffect(PdfCoreWinAnsiFontSchema)(
        rawBaseFont,
      ).pipe(Effect.mapError(invalidOptions(operation, PdfCoreSchemaNameValue.fontName)));
      const metricsEntry = yield* requireExport(
        operation,
        core.pdf_core_font_metrics,
        "The PDF core does not include standard font metrics.",
      );
      const name = utf8Encoder.encode(baseFont);
      const payload = yield* Effect.scoped(
        Effect.gen(function* () {
          const input = yield* copyIn(operation, name);
          const block = yield* resultBlock(operation, () =>
            metricsEntry(input.pointer, input.length),
          );
          return yield* payloadBytes(operation, block);
        }),
      );
      const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
      if (
        payload.byteLength !== METRICS_PAYLOAD_BYTES ||
        view.getUint32(0, true) !== METRICS_MAGIC ||
        view.getUint32(4, true) !== METRICS_VERSION
      ) {
        return yield* invalidResult(operation);
      }
      const unicode = Uint16Array.from({ length: 256 }, (_, code) =>
        view.getUint16(8 + code * 4, true),
      );
      const widths = Uint16Array.from({ length: 256 }, (_, code) =>
        view.getUint16(10 + code * 4, true),
      );
      return { baseFont, unicode, widths };
    }, Traced.withSpan(PdfCoreOperationValue.fontMetrics));

    const pngSize = Effect.fn(function* (png: Uint8Array) {
      const operation = PdfCoreOperationValue.pngSize;
      const pngEntry = yield* requireExport(
        operation,
        core.pdf_core_png_size,
        "The PDF core does not include PNG measurement.",
      );
      const payload = yield* Effect.scoped(
        Effect.gen(function* () {
          const input = yield* copyIn(operation, png);
          const block = yield* resultBlock(operation, () => pngEntry(input.pointer, input.length));
          return yield* payloadBytes(operation, block);
        }),
      );
      const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
      const size =
        payload.byteLength === 8
          ? { width: view.getUint32(0, true), height: view.getUint32(4, true) }
          : { width: 0, height: 0 };
      if (size.width === 0 || size.height === 0) return yield* invalidResult(operation);
      return size;
    }, Traced.withSpan(PdfCoreOperationValue.pngSize));

    const zipCreate = Effect.fn(function* (
      entries: ReadonlyArray<ZipCreateInputEntry>,
      rawOptions: ZipCreateOptions = {},
    ) {
      const operation = PdfCoreOperationValue.zipCreate;
      const options = yield* Schema.decodeUnknownEffect(ZipCreateOptionsSchema)(rawOptions).pipe(
        Effect.mapError(invalidOptions(operation, PdfCoreSchemaNameValue.zipCreateOptions)),
      );
      const entryFn = yield* requireExport(
        operation,
        core.pdf_core_zip_create,
        "The PDF core module does not export ZIP archive creation.",
      );
      const request = zipCreateRequest(entries, options);
      if (request.totalLength > maxUint32) {
        return yield* new PdfCoreError({
          code: PdfCoreErrorCodeValue.limitExceeded,
          operation,
          reason: "The ZIP creation request exceeds the 32-bit size limit.",
        });
      }
      return yield* runZip(operation, entryFn, request, decodeZipCreate);
    }, Traced.withSpan(PdfCoreOperationValue.zipCreate));

    const zipExtract = Effect.fn(function* (zip: Uint8Array, rawLimits: ZipLimits = {}) {
      const operation = PdfCoreOperationValue.zipExtract;
      const limits = yield* Schema.decodeUnknownEffect(ZipLimitsSchema)(rawLimits).pipe(
        Effect.mapError(invalidOptions(operation, PdfCoreSchemaNameValue.zipExtractLimits)),
      );
      const entryFn = yield* requireExport(
        operation,
        core.pdf_core_zip_extract,
        "The PDF core module does not export ZIP archive extraction.",
      );
      const request = zipExtractRequest(zip, limits);
      if (request.totalLength > maxUint32) {
        return yield* new PdfCoreError({
          code: PdfCoreErrorCodeValue.limitExceeded,
          operation,
          reason: "The ZIP archive exceeds the 32-bit size limit.",
        });
      }
      return yield* runZip(operation, entryFn, request, decodeZipExtract);
    }, Traced.withSpan(PdfCoreOperationValue.zipExtract));

    const service: PdfCoreService = {
      ...signing,
      openLazy,
      text: (pdf, options) => runText(full(pdf), options),
      book,
      bookPlan,
      bookPlanned,
      tables: (pdf, options) => runTables(full(pdf), options),
      pageDiagnostics: (pdf, options) => runPageDiagnostics(full(pdf), options),
      renderPages: (pdf, options) => runRenderPages(full(pdf), options),
      document,
      edit,
      optimize,
      optimizeToTargetSize,
      overlay,
      redact,
      embedOcrTextLayer,
      decryptPdf,
      diffPdfs,
      sanitizePdf,
      merge,
      transform,
      split,
      deflate,
      create,
      fontMetrics,
      pngSize,
      zipCreate,
      zipExtract,
    };
    return service;
  });

export const pooledPdfCore = Effect.fnUntraced(function* (
  load: Effect.Effect<WebAssembly.Module, PdfCoreError>,
) {
  const ref = yield* wasmInstanceRef(
    Effect.flatMap(load, (module) => pooledPdfCoreInstance((host) => makePdfCore(module, host))),
  );
  const use =
    <Args extends ReadonlyArray<unknown>, A>(
      pick: (core: PdfCoreService) => (...args: Args) => Effect.Effect<A, PdfCoreError>,
    ) =>
    (...args: Args) =>
      Effect.scoped(livePdfCoreInstance(ref, (core) => pick(core)(...args)));
  const scoped =
    <Args extends ReadonlyArray<unknown>, A>(
      pick: (
        core: PdfCoreService,
      ) => (...args: Args) => Effect.Effect<A, PdfCoreError, Scope.Scope>,
    ) =>
    (...args: Args) =>
      livePdfCoreInstance(ref, (core) => pick(core)(...args));
  const service: PdfCoreService = {
    sha2: use((core) => core.sha2),
    wasmMemoryBytes: use((core) => core.wasmMemoryBytes),
    inspect: use((core) => core.inspect),
    signatures: use((core) => core.signatures),
    signatureFields: use((core) => core.signatureFields),
    prepareSignature: use((core) => core.prepareSignature),
    openSigningDocument: scoped((core) => core.openSigningDocument),
    revisionChanges: use((core) => core.revisionChanges),
    revisionComplete: use((core) => core.revisionComplete),
    zipCreate: use((core) => core.zipCreate),
    openLazy: scoped((core) => core.openLazy),
    text: use((core) => core.text),
    book: use((core) => core.book),
    bookPlan: use((core) => core.bookPlan),
    bookPlanned: use((core) => core.bookPlanned),
    tables: use((core) => core.tables),
    pageDiagnostics: use((core) => core.pageDiagnostics),
    renderPages: use((core) => core.renderPages),
    document: use((core) => core.document),
    edit: use((core) => core.edit),
    optimize: use((core) => core.optimize),
    optimizeToTargetSize: use((core) => core.optimizeToTargetSize),
    overlay: use((core) => core.overlay),
    redact: use((core) => core.redact),
    embedOcrTextLayer: use((core) => core.embedOcrTextLayer),
    decryptPdf: use((core) => core.decryptPdf),
    diffPdfs: use((core) => core.diffPdfs),
    sanitizePdf: use((core) => core.sanitizePdf),
    merge: use((core) => core.merge),
    transform: use((core) => core.transform),
    split: use((core) => core.split),
    deflate: use((core) => core.deflate),
    create: use((core) => core.create),
    fontMetrics: use((core) => core.fontMetrics),
    pngSize: use((core) => core.pngSize),
    zipExtract: use((core) => core.zipExtract),
  };
  return service;
});

export const pdfCoreLayer = (module: WebAssembly.Module): Layer.Layer<PdfCore, PdfCoreError> =>
  Layer.effect(PdfCore, pooledPdfCore(Effect.succeed(module)));

export const makeLazyPdfCore = (loadModule: Effect.Effect<WebAssembly.Module, PdfCoreError>) =>
  Effect.cachedWithTTL(loadModule, (exit) =>
    Exit.isSuccess(exit) ? Duration.infinity : Duration.zero,
  ).pipe(
    Effect.flatMap((module) =>
      Effect.map(pooledPdfCore(module), (service) => Effect.as(module, service)),
    ),
  );
