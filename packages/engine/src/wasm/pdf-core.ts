import { byteParts, inputLength } from "../byte-input.js";
import { Cursor } from "../cursor.js";
import { decodeZipCreate, decodeZipExtract, zipCreateRequest, zipExtractRequest } from "./zip.js";
import type { ZipCreateInputEntry } from "./zip.js";
import {
  Duration,
  Effect,
  Exit,
  Layer,
  Match,
  MutableRef,
  Redacted,
  Ref,
  Schema,
  Semaphore,
} from "effect";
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
  PdfCoreBookRangeSchema,
  PdfCoreCreateOptionsSchema,
  PDF_CORE_DEFAULT_RENDER_SCALE,
  PdfCoreDiffChangeKindSchema,
  PdfCoreDiffOptionsSchema,
  PdfCoreDiffReportSchema,
  PdfCoreDisplayListsSchema,
  PdfCoreDocumentOptionsSchema,
  PdfCoreDocumentSchema,
  PdfCoreEditOperationsSchema,
  PdfCoreEditOptionsSchema,
  PdfCoreFieldNameFailureSchema,
  PdfCoreMergeOptionsSchema,
  PdfCoreMergeSourcesSchema,
  PdfCoreOcrLayerOptionsSchema,
  PdfCoreOcrLayerPagesSchema,
  PdfCoreOptimizeOptionsSchema,
  PdfCoreOverlayOptionsSchema,
  PdfCorePageDiffStatusSchema,
  PdfCoreRedactionReportSchema,
  PdfCoreRedactionRequestSchema,
  PdfCoreSanitizeOptionsSchema,
  PdfCoreSanitizeResultSchema,
  PdfCoreSplitOptionsSchema,
  PdfCoreSplitPlanSchema,
  PdfCoreTargetSizeResultSchema,
  PdfCoreTransformOptionsSchema,
  PdfCoreTransformStepsSchema,
  PDF_CORE_MAX_LAZY_BYTES,
  PdfCoreLazyOptionsSchema,
  PdfCorePageDiagnosticsOptionsSchema,
  PdfCorePageDiagnosticsSchema,
  PdfCoreRangeSizeSchema,
  PdfCoreRenderOptionsSchema,
  PdfCoreSignatureSlotFailureSchema,
  PdfCoreTablesOptionsSchema,
  PdfCoreTablesSchema,
  PdfCoreTextLayerSchema,
  PdfCoreTextOptionsSchema,
  PdfCoreTextSchema,
  PdfCoreWinAnsiFontSchema,
} from "./tool-schemas.js";
import { PdfCoreExportsSchema } from "./abi.js";
import type {
  PdfCoreFindText,
  PdfCoreFindTextOptions,
  PdfCoreInspectOptions,
  PdfCoreInspection,
  PdfCoreObjectRef,
  PdfCoreOperation,
  ZipCreateOptions,
  ZipExtractedEntry,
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
  PdfCoreEditOperation,
  PdfCoreEditOperations,
  PdfCoreEditOptions,
  PdfCoreEditTarget,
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
  PdfCorePageNumberPosition,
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
  PdfCoreTransformStep,
  PdfCoreTransformSteps,
  PdfCoreWinAnsiFont,
} from "./tool-schemas.js";
import type { PayloadWriter } from "./signing-payload.js";
import { payloadWriter } from "./signing-payload.js";
import {
  livePdfCoreInstance,
  makeSigningBindings,
  pooledPdfCoreInstance,
  FLAG_PAGE_INDEXES,
  RESULT_HEADER_BYTES,
  STATUS_LIMIT_EXCEEDED,
  STATUS_OK,
  STATUS_PAGE_OUT_OF_RANGE,
  align8,
  utf8,
  utf8Encoder,
} from "./pdf-bindings.js";
import type {
  SigningPdfCoreService,
  Allocation,
  BlockReader,
  ResultBlock,
} from "./pdf-bindings.js";
import { wasmInstanceRef } from "./instance.js";
import { maxUint32, readU64 } from "./integers.js";
import { PdfCore } from "./pdf-signing-core.js";
import type { PdfCoreRangeSource } from "./pdf-range.js";
import * as Traced from "../tracing.js";

export { PdfCore, SigningModuleLoader } from "./pdf-signing-core.js";
export type { PdfCoreSigningSession, PdfCoreSigningVerificationSession } from "./pdf-bindings.js";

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

const FLAG_MARKDOWN = 8;

const FLAG_DROP_RUNNING = 16;

const FLAG_MERGE_TABLES = 64;

const FLAG_PAGE_LIMIT = 128;

const FLAG_LAZY_RECOVER = 256;

const LAZY_ROUND_SLACK = 1024;

const STATUS_INVALID_PDF = 1;

const OPTIMIZE_REQUEST_MAGIC = 0x524f_4450;

const OPTIMIZE_RESULT_MAGIC = 0x4f50_4450;

const OPTIMIZE_REQUEST_VERSION = 2;
const OPTIMIZE_TARGET_REQUEST_VERSION = 3;
const OPTIMIZE_RESULT_VERSION = 1;
const OPTIMIZE_TARGET_RESULT_VERSION = 2;
const OPTIMIZE_RESULT_HEADER = 8 + 24 * 8;

const OPTIMIZE_TARGET_RESULT_HEADER = 40;

const OVERLAY_MAGIC = 0x564f_4450;

const OVERLAY_VERSION = 1;

const REDACT_MAGIC = 0x4452_4450;

const REDACT_VERSION = 1;

const REDACT_RESULT_HEADER = 32;

const OCR_LAYER_MAGIC = 0x5243_4450;

const OCR_LAYER_VERSION = 1;

const DIFF_MAGIC = 0x4644_4450;

const DIFF_VERSION = 1;

const SANITIZE_MAGIC = 0x4e53_4450;

const SANITIZE_VERSION = 1;

const SANITIZE_RESULT_HEADER = 48;

const PAGE_NUMBER_POSITIONS = {
  bottomCenter: 0,
  bottomLeft: 1,
  bottomRight: 2,
  topCenter: 3,
  topLeft: 4,
  topRight: 5,
} satisfies Record<PdfCorePageNumberPosition, number>;

const TargetMaxBytesSchema = Schema.Int.check(
  Schema.isBetween({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
);

const OPTIMIZE_INVALIDATE_SIGNATURES = 1;

const OPTIMIZE_REMOVE_INFO = 2;

const OPTIMIZE_REMOVE_XMP = 4;

const OPTIMIZE_REMOVE_PIECE_INFO = 8;

const OPTIMIZE_REMOVE_THUMBNAILS = 16;

const OPTIMIZE_REMOVE_JAVASCRIPT = 32;

const OPTIMIZE_REMOVE_EMBEDDED_FILES = 64;

const TEXT_MAGIC = 0x5854_4450;

const TEXT_VERSION = 1;

const TEXT_HEADER_BYTES = 16;

const TABLES_MAGIC = 0x4254_4450;

const TABLES_VERSION = 2;

const TABLES_HEADER_BYTES = 16;

const TABLE_RECORD_BYTES = 56;

const CELL_RECORD_BYTES = 64;

const DIAGNOSTICS_MAGIC = 0x4744_4450;

const DIAGNOSTICS_VERSION = 1;

const DIAGNOSTICS_RECORD_BYTES = 24;

const RENDER_MAGIC = 0x4c52_4450;

const RENDER_VERSION = 2;

const RENDER_HEADER_BYTES = 16;

const RENDER_PAGE_HEADER_BYTES = 64;

const DOCUMENT_MAGIC = 0x4944_4450;

const DOCUMENT_VERSION = 3;

const DOCUMENT_HEADER_BYTES = 32;

const DOCUMENT_PAGE_RECORD_BYTES = 88;

const DOCUMENT_ANNOTATION_RECORD_BYTES = 72;

const EDIT_MAGIC = 0x4445_4450;

const EDIT_VERSION = 1;

const EDIT_INCREMENTAL = 1;

const EDIT_REWRITE = 2;

const EDIT_FLAG_OBJECT_STREAMS = 4;
const EDIT_FLAG_INVALIDATE_SIGNATURES = 8;
const MERGE_INVALIDATE_SIGNATURES = 4;

const METRICS_MAGIC = 0x4d46_4450;

const METRICS_VERSION = 1;

const METRICS_PAYLOAD_BYTES = 8 + 256 * 4;

const MERGE_DROP_WIDGETS = 1;

const MERGE_OBJECT_STREAMS = 2;

const ALL_PAGES = maxUint32;

const EDIT_OPCODES = {
  setObject: 1,
  setStream: 2,
  set: 3,
  remove: 4,
  append: 5,
  removeItem: 6,
  setFlags: 7,
  appendContent: 8,
  addResource: 9,
  image: 10,
  standardFont: 11,
  signature: 12,
  repairCatalog: 13,
  png: 14,
} satisfies Record<PdfCoreEditOperation["op"], number>;

const writeRef = (writer: PayloadWriter, ref: PdfCoreObjectRef | undefined): void => {
  writer.u32(ref?.number ?? 0);
  writer.u32(ref?.generation ?? 0);
};

const writeTarget = (writer: PayloadWriter, target: PdfCoreEditTarget): void => {
  const base = target.base;
  Match.value(base).pipe(
    Match.when({ kind: "catalog" }, () => {
      writer.u32(0);
      writer.u32(0);
      writer.u32(0);
    }),
    Match.when({ kind: "page" }, (page) => {
      writer.u32(1);
      writer.u32(page.pageIndex);
      writer.u32(0);
    }),
    Match.when({ kind: "object" }, (object) => {
      writer.u32(2);
      writer.u32(object.ref.number);
      writer.u32(object.ref.generation);
    }),
    Match.exhaustive,
  );
  const path = target.path ?? [];
  writer.u32(path.length);
  for (const step of path) {
    if (typeof step === "string") {
      writer.u32(0);
      writer.text(step);
    } else {
      writer.u32(1);
      writer.u32(step);
    }
  }
};

const writeOperation = (writer: PayloadWriter, operation: PdfCoreEditOperation): void => {
  writer.u32(EDIT_OPCODES[operation.op]);
  Match.value(operation).pipe(
    Match.when({ op: "setObject" }, (value) => {
      writeRef(writer, value.ref);
      writer.text(value.value);
    }),
    Match.when({ op: "setStream" }, (value) => {
      writeRef(writer, value.ref);
      writer.text(value.dict);
      writer.bytes(value.data);
      writer.u32(value.compress === true ? 1 : 0);
    }),
    Match.when({ op: "set" }, (value) => {
      writeTarget(writer, value.target);
      writer.text(value.key);
      writer.text(value.value);
    }),
    Match.when({ op: "remove" }, (value) => {
      writeTarget(writer, value.target);
      writer.text(value.key);
    }),
    Match.when({ op: "append" }, (value) => {
      writeTarget(writer, value.target);
      writer.text(value.key);
      writer.text(value.value);
    }),
    Match.when({ op: "removeItem" }, (value) => {
      writeTarget(writer, value.target);
      writer.text(value.key);
      writer.text(value.value);
    }),
    Match.when({ op: "setFlags" }, (value) => {
      writeTarget(writer, value.target);
      writer.text(value.key);
      writer.u32(value.flags);
    }),
    Match.when({ op: "appendContent" }, (value) => {
      writer.u32(value.pageIndex);
      writeRef(writer, value.ref);
      writeRef(writer, value.wrapRef);
      writer.bytes(value.data);
      writer.u32(value.compress === true ? 1 : 0);
    }),
    Match.when({ op: "addResource" }, (value) => {
      writer.u32(value.pageIndex);
      writer.text(value.category);
      writer.text(value.name);
      writer.text(value.value);
    }),
    Match.when({ op: "image" }, (value) => {
      writeRef(writer, value.ref);
      writeRef(writer, value.softMaskRef);
      writer.u32(value.width);
      writer.u32(value.height);
      writer.u32(value.colorSpace === "rgb" ? 3 : 1);
      writer.u32(value.alpha ? 1 : 0);
      writer.bytes(value.samples);
    }),
    Match.when({ op: "png" }, (value) => {
      writeRef(writer, value.ref);
      writeRef(writer, value.softMaskRef);
      writer.bytes(value.png);
    }),
    Match.when({ op: "standardFont" }, (value) => {
      writeRef(writer, value.ref);
      writer.text(value.baseFont);
    }),
    Match.when({ op: "signature" }, (value) => {
      writeRef(writer, value.ref);
      writer.u32(value.contentsLength);
      writer.text(value.entries);
    }),
    Match.when({ op: "repairCatalog" }, () => undefined),
    Match.exhaustive,
  );
};

const lazyProfiles = {
  [PdfCoreOperationValue.text]: 0,
  [PdfCoreOperationValue.tables]: 1,
  [PdfCoreOperationValue.render]: 2,
  [PdfCoreOperationValue.pageDiagnostics]: 3,
  [PdfCoreOperationValue.book]: 4,
  [PdfCoreOperationValue.inspect]: 5,
  [PdfCoreOperationValue.findText]: 6,
};

const SPLIT_MAGIC = 0x5453_4450;

const SPLIT_VERSION = 2;

const writeRanges = (
  writer: PayloadWriter,
  ranges: ReadonlyArray<{ readonly end: number; readonly start: number }>,
) => {
  writer.u32(ranges.length);
  for (const range of ranges) {
    writer.u32(range.start);
    writer.u32(range.end);
  }
};

const writeStep = (writer: PayloadWriter, step: PdfCoreTransformStep) => {
  Match.value(step).pipe(
    Match.when({ op: "crop" }, (value) => {
      writer.u32(5);
      for (const edge of value.rectangle) writer.f64(edge);
      writeRanges(writer, value.pages);
    }),
    Match.when({ op: "delete" }, (value) => {
      writer.u32(2);
      writeRanges(writer, value.ranges);
    }),
    Match.when({ op: "flatten" }, () => {
      writer.u32(6);
    }),
    Match.when({ op: "insertBlank" }, (value) => {
      writer.u32(7);
      writer.u32(value.at);
      const size = value.size;
      writer.u32(size === undefined ? 0 : 1);
      if (size !== undefined) {
        writer.f64(size.width);
        writer.f64(size.height);
      }
    }),
    Match.when({ op: "reorder" }, (value) => {
      writer.u32(3);
      writer.u32(value.order.length);
      for (const index of value.order) writer.u32(index);
    }),
    Match.when({ op: "rotate" }, (value) => {
      writer.u32(4);
      writer.u32(value.degrees);
      writeRanges(writer, value.pages);
    }),
    Match.when({ op: "select" }, (value) => {
      writer.u32(1);
      writeRanges(writer, value.ranges);
    }),
    Match.exhaustive,
  );
};

const writeSplitPlan = (writer: PayloadWriter, plan: PdfCoreSplitPlan) => {
  Match.value(plan).pipe(
    Match.when({ kind: "everyPages" }, (value) => {
      writer.u32(1);
      writer.u32(value.pages);
    }),
    Match.when({ kind: "maxBytes" }, (value) => {
      writer.u32(3);
      writer.u64(value.maxBytes);
    }),
    Match.when({ kind: "ranges" }, (value) => {
      writer.u32(2);
      writeRanges(writer, value.ranges);
    }),
    Match.exhaustive,
  );
};

const optimizeRequest = (options: PdfCoreOptimizeOptions, targetMaxBytes?: number) => {
  const sanitize = options.sanitize ?? {};
  const flags =
    (options.invalidateSignatures === true ? OPTIMIZE_INVALIDATE_SIGNATURES : 0) |
    (sanitize.info === true ? OPTIMIZE_REMOVE_INFO : 0) |
    (sanitize.xmpMetadata === true ? OPTIMIZE_REMOVE_XMP : 0) |
    (sanitize.pieceInfo === true ? OPTIMIZE_REMOVE_PIECE_INFO : 0) |
    (sanitize.thumbnails === true ? OPTIMIZE_REMOVE_THUMBNAILS : 0) |
    (sanitize.javascript === true ? OPTIMIZE_REMOVE_JAVASCRIPT : 0) |
    (sanitize.embeddedFiles === true ? OPTIMIZE_REMOVE_EMBEDDED_FILES : 0);
  const writer = payloadWriter();
  writer.u32(OPTIMIZE_REQUEST_MAGIC);
  writer.u32(
    targetMaxBytes === undefined ? OPTIMIZE_REQUEST_VERSION : OPTIMIZE_TARGET_REQUEST_VERSION,
  );
  writer.u32(flags);
  writer.u32(options.maxImageDpi ?? 0);
  writer.u32(options.jpegQuality ?? 0);
  if (targetMaxBytes !== undefined) writer.u64(targetMaxBytes);
  return { request: writer.finish(), flags };
};

const splitParts = (bytes: Uint8Array): PdfCoreSplitDocuments | undefined => {
  if (bytes.byteLength < 12) return undefined;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0, true) !== SPLIT_MAGIC || view.getUint32(4, true) !== SPLIT_VERSION) {
    return undefined;
  }
  const count = view.getUint32(8, true);
  if (count * 8 > bytes.byteLength - 12) return undefined;
  const parsed = Array.from({ length: count }).reduce<
    { readonly offset: number; readonly parts: Array<PdfCoreSplitDocuments[number]> } | undefined
  >(
    (state) => {
      if (state === undefined || state.offset + 8 > bytes.byteLength) return undefined;
      const start = state.offset + 4;
      const end = start + view.getUint32(state.offset, true);
      if (end + 4 > bytes.byteLength) return undefined;
      const overBudget = view.getUint32(end, true);
      if (overBudget > 1) return undefined;
      state.parts.push({ bytes: bytes.slice(start, end), overBudget: overBudget === 1 });
      return { offset: end + 4, parts: state.parts };
    },
    { offset: 12, parts: [] },
  );
  if (parsed === undefined || parsed.offset !== bytes.byteLength) return undefined;
  const [first, ...rest] = parsed.parts;
  return first === undefined ? undefined : [first, ...rest];
};

const diffPages = (result: Uint8Array, view: DataView, pageCount: number) => {
  const cursor = new Cursor(24);
  const fits = (length: number) => cursor.position + length <= result.byteLength;
  const text = (present: boolean): string | undefined | false => {
    if (!present) return undefined;
    if (!fits(4)) return false;
    const length = view.getUint32(cursor.position, true);
    cursor.advance(4);
    if (!fits(length)) return false;
    const value = utf8.decode(result.subarray(cursor.position, cursor.position + length));
    cursor.advance(length);
    return value;
  };
  const pages = [];
  while (pages.length < pageCount) {
    if (!fits(20)) return undefined;
    const at = cursor.position;
    const regionCount = view.getUint32(at + 16, true);
    cursor.advance(20);
    if (!fits(regionCount * 32 + 4)) return undefined;
    const regionsAt = cursor.position;
    const changedRegions = Array.from({ length: regionCount }, (_, region) => [
      view.getFloat64(regionsAt + region * 32, true),
      view.getFloat64(regionsAt + region * 32 + 8, true),
      view.getFloat64(regionsAt + region * 32 + 16, true),
      view.getFloat64(regionsAt + region * 32 + 24, true),
    ]);
    cursor.advance(regionCount * 32);
    const changeCount = view.getUint32(cursor.position, true);
    cursor.advance(4);
    const textChanges = [];
    while (textChanges.length < changeCount) {
      if (!fits(8)) return undefined;
      const kind = PdfCoreDiffChangeKindSchema.literals[view.getUint32(cursor.position, true)];
      const changeFlags = view.getUint32(cursor.position + 4, true);
      cursor.advance(8);
      const leftText = text((changeFlags & 2) !== 0);
      if (leftText === false) return undefined;
      const rightText = text((changeFlags & 4) !== 0);
      if (rightText === false) return undefined;
      textChanges.push({
        kind,
        hasNumericChange: (changeFlags & 1) !== 0,
        ...(leftText === undefined ? {} : { leftText }),
        ...(rightText === undefined ? {} : { rightText }),
      });
    }
    pages.push({
      pageIndex: view.getUint32(at, true),
      status: PdfCorePageDiffStatusSchema.literals[view.getUint32(at + 4, true)],
      visualDiffRatio: view.getFloat64(at + 8, true),
      changedRegions,
      textChanges,
    });
  }
  return pages;
};

export const makePdfCore = (
  module: WebAssembly.Module,
  trapped: MutableRef.MutableRef<boolean> = MutableRef.make(false),
): Effect.Effect<PdfCoreService, PdfCoreError> =>
  Effect.gen(function* () {
    const {
      service: signing,
      ensureLive,
      wasmCall,
      wasmRelease,
      runInspect,
      runFindText,
      collectCopySizes,
      core,
      requireExport,
      allocate,
      readBlock,
      decodeResult,
      copyIn,
      copyPages,
      writeInput,
      resultBlock,
      payloadBytes,
      copyOut,
      failStatus,
      runZip,
      invalidOptions,
      malformedResult,
      unsupportedFormat,
    } = yield* makeSigningBindings(module, PdfCoreExportsSchema, trapped);
    const decodeTextBlock = (block: ResultBlock): Effect.Effect<PdfCoreText, PdfCoreError> =>
      Effect.gen(function* () {
        const view = new DataView(block.memory, block.pointer, block.length);
        if (view.getUint32(4, true) !== STATUS_OK) {
          return yield* failStatus(PdfCoreOperationValue.text, block);
        }
        const base = RESULT_HEADER_BYTES;
        if (
          view.getUint32(base, true) !== TEXT_MAGIC ||
          view.getUint32(base + 4, true) !== TEXT_VERSION
        ) {
          return yield* new PdfCoreError({
            code: PdfCoreErrorCodeValue.wasmLoadFailed,
            operation: PdfCoreOperationValue.text,
            reason: "The PDF core text format is not supported by this package version.",
          });
        }
        const pageCount = view.getUint32(base + 8, true);
        const offsetsAt = base + TEXT_HEADER_BYTES;
        const blobAt = align8(offsetsAt + (pageCount + 1) * Uint32Array.BYTES_PER_ELEMENT);
        const pages = Array.from({ length: pageCount }, (_, index) => {
          const start = view.getUint32(offsetsAt + index * 4, true);
          const end = view.getUint32(offsetsAt + (index + 1) * 4, true);
          return utf8.decode(
            new Uint8Array(block.memory, block.pointer + blobAt + start, end - start),
          );
        });
        return yield* Schema.decodeUnknownEffect(PdfCoreTextSchema)(pages).pipe(
          Effect.mapError(
            (issue) =>
              new PdfCoreError({
                code: PdfCoreErrorCodeValue.wasmLoadFailed,
                operation: PdfCoreOperationValue.text,
                schemaName: PdfCoreSchemaNameValue.text,
                reason: "The PDF core returned an invalid text result.",
                issueMessage: String(issue),
              }),
          ),
        );
      });

    const runText = Effect.fn(PdfCoreOperationValue.text)(function* (
      read: BlockReader,
      rawOptions: PdfCoreTextOptions = {},
    ) {
      const options = yield* Schema.decodeUnknownEffect(PdfCoreTextOptionsSchema)(rawOptions).pipe(
        Effect.mapError(
          (issue) =>
            new PdfCoreError({
              code: PdfCoreErrorCodeValue.invalidOptions,
              operation: PdfCoreOperationValue.text,
              schemaName: PdfCoreSchemaNameValue.textOptions,
              issueMessage: String(issue),
            }),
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
        decodeTextBlock,
      );
      yield* Effect.annotateCurrentSpan("signature_kit.pdf.page_count", pages.length);
      return pages;
    });

    const decodeBookBlock = (result: ResultBlock): Effect.Effect<PdfCoreBook, PdfCoreError> =>
      Effect.gen(function* () {
        const operation = PdfCoreOperationValue.book;
        const view = new DataView(result.memory, result.pointer, result.length);
        if (view.getUint32(4, true) !== STATUS_OK) {
          return yield* failStatus(operation, result);
        }
        const payload = RESULT_HEADER_BYTES + 8;
        if (result.length < payload) {
          return yield* new PdfCoreError({
            code: PdfCoreErrorCodeValue.wasmLoadFailed,
            operation,
            reason: "The PDF core returned a malformed book result.",
          });
        }
        return {
          pages: view.getUint32(RESULT_HEADER_BYTES, true),
          nonemptyPages: view.getUint32(RESULT_HEADER_BYTES + 4, true),
          markdown: utf8.decode(
            new Uint8Array(result.memory, result.pointer + payload, result.length - payload),
          ),
        };
      });

    const decodeBookRange = (range: PdfCoreBookRange) =>
      Schema.decodeUnknownEffect(PdfCoreBookRangeSchema)(range).pipe(
        Effect.mapError(
          (issue) =>
            new PdfCoreError({
              code: PdfCoreErrorCodeValue.invalidOptions,
              operation: PdfCoreOperationValue.book,
              reason: "The book page range is invalid.",
              issueMessage: String(issue),
            }),
        ),
        Effect.filterOrFail(
          ({ start, end }) => start < end,
          () =>
            new PdfCoreError({
              code: PdfCoreErrorCodeValue.invalidOptions,
              operation: PdfCoreOperationValue.book,
              reason: "The book page range must contain at least one page.",
            }),
        ),
      );

    const book = Effect.fn(PdfCoreOperationValue.book)(function* (
      pdf: Uint8Array,
      range?: PdfCoreBookRange,
    ) {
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
          return yield* decodeResult(result, decodeBookBlock);
        }),
      );
    });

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
            return yield* new PdfCoreError({
              code: PdfCoreErrorCodeValue.wasmLoadFailed,
              operation,
              reason: "The PDF core returned a malformed book index.",
            });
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
          return yield* decodeResult(result, decodeBookBlock);
        }),
      );
    }, Traced.withSpan("PdfCore.bookPlanned"));

    const decodeTablesBlock = (block: ResultBlock): Effect.Effect<PdfCoreTables, PdfCoreError> =>
      Effect.gen(function* () {
        const view = new DataView(block.memory, block.pointer, block.length);
        if (view.getUint32(4, true) !== STATUS_OK) {
          return yield* failStatus(PdfCoreOperationValue.tables, block);
        }
        const base = RESULT_HEADER_BYTES;
        if (
          view.getUint32(base, true) !== TABLES_MAGIC ||
          view.getUint32(base + 4, true) !== TABLES_VERSION
        ) {
          return yield* new PdfCoreError({
            code: PdfCoreErrorCodeValue.wasmLoadFailed,
            operation: PdfCoreOperationValue.tables,
            reason: "The PDF core tables format is not supported by this package version.",
          });
        }
        const tableCount = view.getUint32(base + 8, true);
        const cellCount = view.getUint32(base + 12, true);
        const blobAt =
          base +
          TABLES_HEADER_BYTES +
          tableCount * TABLE_RECORD_BYTES +
          cellCount * CELL_RECORD_BYTES;
        const box = (at: number): [number, number, number, number] => [
          view.getFloat64(at, true),
          view.getFloat64(at + 8, true),
          view.getFloat64(at + 16, true),
          view.getFloat64(at + 24, true),
        ];
        const cursor = new Cursor(base + TABLES_HEADER_BYTES);
        const tables = Array.from({ length: tableCount }, () => {
          const at = cursor.position;
          const cellsInTable = view.getUint32(at + 12, true);
          const pageIndex = view.getUint32(at, true);
          const lastPageIndex = view.getUint32(at + 48, true);
          const pages =
            lastPageIndex > pageIndex
              ? Array.from(
                  { length: lastPageIndex - pageIndex + 1 },
                  (_, offset) => pageIndex + offset,
                )
              : undefined;
          const cells = Array.from({ length: cellsInTable }, (_, cell) => {
            const cellAt = at + TABLE_RECORD_BYTES + cell * CELL_RECORD_BYTES;
            return {
              ...(pages === undefined ? {} : { pageIndex: view.getUint32(cellAt + 56, true) }),
              row: view.getUint32(cellAt, true),
              col: view.getUint32(cellAt + 4, true),
              rowSpan: view.getUint32(cellAt + 8, true),
              colSpan: view.getUint32(cellAt + 12, true),
              bbox: box(cellAt + 16),
              text: utf8.decode(
                new Uint8Array(
                  core.memory.buffer,
                  block.pointer + blobAt + view.getUint32(cellAt + 48, true),
                  view.getUint32(cellAt + 52, true),
                ),
              ),
            };
          });
          cursor.moveTo(at + TABLE_RECORD_BYTES + cellsInTable * CELL_RECORD_BYTES);
          return {
            pageIndex,
            ...(pages === undefined ? {} : { pages }),
            rows: view.getUint32(at + 4, true),
            cols: view.getUint32(at + 8, true),
            bbox: box(at + 16),
            cells,
          };
        });
        return yield* Schema.decodeUnknownEffect(PdfCoreTablesSchema)(tables).pipe(
          Effect.mapError(
            (issue) =>
              new PdfCoreError({
                code: PdfCoreErrorCodeValue.wasmLoadFailed,
                operation: PdfCoreOperationValue.tables,
                schemaName: PdfCoreSchemaNameValue.tables,
                reason: "The PDF core returned an invalid tables result.",
                issueMessage: String(issue),
              }),
          ),
        );
      });

    const runTables = Effect.fn(PdfCoreOperationValue.tables)(function* (
      read: BlockReader,
      rawOptions: PdfCoreTablesOptions = {},
    ) {
      const options = yield* Schema.decodeUnknownEffect(PdfCoreTablesOptionsSchema)(
        rawOptions,
      ).pipe(
        Effect.mapError(
          (issue) =>
            new PdfCoreError({
              code: PdfCoreErrorCodeValue.invalidOptions,
              operation: PdfCoreOperationValue.tables,
              schemaName: PdfCoreSchemaNameValue.tablesOptions,
              issueMessage: String(issue),
            }),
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
        decodeTablesBlock,
      );
      yield* Effect.annotateCurrentSpan("signature_kit.pdf.table_count", tables.length);
      return tables;
    });

    const decodeDocument = (block: ResultBlock): Effect.Effect<PdfCoreDocument, PdfCoreError> =>
      Effect.gen(function* () {
        const operation = PdfCoreOperationValue.document;
        const view = new DataView(block.memory, block.pointer, block.length);
        if (view.getUint32(4, true) !== STATUS_OK) return yield* failStatus(operation, block);
        const base = RESULT_HEADER_BYTES;
        if (
          view.getUint32(base, true) !== DOCUMENT_MAGIC ||
          view.getUint32(base + 4, true) !== DOCUMENT_VERSION
        ) {
          return yield* unsupportedFormat(operation);
        }
        const pageCount = view.getUint32(base + 8, true);
        const annotationCount = view.getUint32(base + 12, true);
        const nextObjectNumber = view.getUint32(base + 16, true);
        const flags = view.getUint32(base + 20, true);
        const fieldFailure = view.getUint32(base + 24, true);
        const nameLength = view.getUint32(base + 28, true);
        const box = (at: number): [number, number, number, number] => [
          view.getFloat64(at, true),
          view.getFloat64(at + 8, true),
          view.getFloat64(at + 16, true),
          view.getFloat64(at + 24, true),
        ];
        const ref = (at: number) => {
          const number = view.getUint32(at, true);
          return number === 0 ? {} : { ref: { number, generation: view.getUint32(at + 4, true) } };
        };
        const pagesAt = base + DOCUMENT_HEADER_BYTES;
        const pages = Array.from({ length: pageCount }, (_, index) => {
          const at = pagesAt + index * DOCUMENT_PAGE_RECORD_BYTES;
          return {
            mediaBox: box(at),
            cropBox: box(at + 32),
            rotate: view.getInt32(at + 64, true),
            ...ref(at + 68),
            annotationCount: view.getUint32(at + 76, true),
            userUnit: view.getFloat64(at + 80, true),
          };
        });
        const annotationsAt = pagesAt + pageCount * DOCUMENT_PAGE_RECORD_BYTES;
        const urisAt = annotationsAt + annotationCount * DOCUMENT_ANNOTATION_RECORD_BYTES;
        const annotations = Array.from({ length: annotationCount }, (_, index) => {
          const at = annotationsAt + index * DOCUMENT_ANNOTATION_RECORD_BYTES;
          const annotationFlags = view.getUint32(at + 16, true);
          const slot = view.getUint32(at + 20, true);
          const first = view.getUint32(at + 24, true);
          const second = view.getUint32(at + 28, true);
          const uriOffset = view.getUint32(at + 64, true);
          const uriLength = view.getUint32(at + 68, true);
          const signatureSlot = Match.value(slot).pipe(
            Match.when(1, () => ({ kind: "open", field: { kind: "widget" } })),
            Match.when(2, () => ({
              kind: "open",
              field: { kind: "object", ref: { number: first, generation: second } },
            })),
            Match.when(3, () => ({ kind: "open", field: { kind: "widgetParent" } })),
            Match.when(4, () => ({
              kind: "malformed",
              reason: PdfCoreSignatureSlotFailureSchema.literals[first - 1],
            })),
            Match.orElse(() => ({ kind: "none" })),
          );
          return {
            pageIndex: view.getUint32(at, true),
            index: view.getUint32(at + 4, true),
            ...ref(at + 8),
            widget: (annotationFlags & 1) !== 0,
            titled: (annotationFlags & 4) !== 0,
            ...((annotationFlags & 2) === 0 ? {} : { rect: box(at + 32) }),
            ...((annotationFlags & 8) === 0
              ? {}
              : {
                  uri: utf8.decode(
                    new Uint8Array(block.memory, block.pointer + urisAt + uriOffset, uriLength),
                  ),
                }),
            signatureSlot,
          };
        });
        const uriBytes = Array.from({ length: annotationCount }).reduce<number>(
          (total, _, index) =>
            total +
            view.getUint32(annotationsAt + index * DOCUMENT_ANNOTATION_RECORD_BYTES + 68, true),
          0,
        );
        const nameAt = urisAt + uriBytes;
        const fieldName =
          (flags & 2) !== 0
            ? {
                _tag: "available",
                name: utf8.decode(new Uint8Array(block.memory, block.pointer + nameAt, nameLength)),
              }
            : (flags & 4) !== 0
              ? {
                  _tag: "failed",
                  reason: PdfCoreFieldNameFailureSchema.literals[fieldFailure - 1],
                }
              : undefined;
        return yield* Schema.decodeUnknownEffect(PdfCoreDocumentSchema)({
          nextObjectNumber,
          acroForm: (flags & 1) !== 0,
          pages,
          annotations,
          ...(fieldName === undefined ? {} : { fieldName }),
        }).pipe(
          Effect.mapError(
            malformedResult(
              operation,
              PdfCoreSchemaNameValue.document,
              "The PDF core returned an invalid document description.",
            ),
          ),
        );
      });

    const document = Effect.fn(PdfCoreOperationValue.document)(function* (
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
          return yield* decodeResult(block, decodeDocument);
        }),
      );
      yield* Effect.annotateCurrentSpan("signature_kit.pdf.page_count", description.pages.length);
      return description;
    });

    const edit = Effect.fn(PdfCoreOperationValue.edit)(function* (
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
    });

    const rewritePdf = <A>(
      operation: PdfCoreOperation,
      entry: (input: number, length: number, request: number, size: number) => number,
      pdf: Uint8Array,
      request: Uint8Array,
      headerLength: number,
      magic: number,
      version: number,
      decode: (header: DataView) => A,
    ) =>
      Effect.scoped(
        Effect.gen(function* () {
          const input = yield* copyIn(operation, pdf);
          const req = yield* copyIn(operation, request);
          const block = yield* resultBlock(operation, () =>
            entry(input.pointer, input.length, req.pointer, req.length),
          );
          const header = new DataView(block.memory, block.pointer, RESULT_HEADER_BYTES);
          if (header.getUint32(4, true) !== STATUS_OK) return yield* failStatus(operation, block);
          const offset = RESULT_HEADER_BYTES + headerLength;
          if (block.length < offset) return yield* unsupportedFormat(operation);
          const view = new DataView(
            block.memory,
            block.pointer + RESULT_HEADER_BYTES,
            headerLength,
          );
          if (view.getUint32(0, true) !== magic || view.getUint32(4, true) !== version)
            return yield* unsupportedFormat(operation);
          const metadata = decode(view);
          const bytes = yield* copyOut(operation, block.pointer + offset, block.length - offset);
          return { metadata, bytes };
        }),
      );

    const optimize = Effect.fn(PdfCoreOperationValue.optimize)(function* (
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
        (view) => ({
          duplicateBytesAfter: readU64(view, 8),
          duplicateBytesBefore: readU64(view, 16),
          duplicatesMerged: readU64(view, 24),
          embeddedFilesRemoved: readU64(view, 32),
          imageBytesAfter: readU64(view, 40),
          imageBytesBefore: readU64(view, 48),
          imagesDownsampled: readU64(view, 56),
          imagesSeen: readU64(view, 64),
          infoRemoved: readU64(view, 72),
          inputBytes: readU64(view, 80),
          javascriptRemoved: readU64(view, 88),
          metadataBytesBefore: readU64(view, 96),
          metadataEntriesRemoved: readU64(view, 104),
          objectsAfter: readU64(view, 112),
          objectsBefore: readU64(view, 120),
          objectsDropped: readU64(view, 128),
          outputBytes: readU64(view, 136),
          pieceInfoRemoved: readU64(view, 144),
          recompressedBytesAfter: readU64(view, 152),
          recompressedBytesBefore: readU64(view, 160),
          streamsRecompressed: readU64(view, 168),
          streamsSeen: readU64(view, 176),
          thumbnailsRemoved: readU64(view, 184),
          xmpMetadataRemoved: readU64(view, 192),
        }),
      );
      yield* Effect.annotateCurrentSpan({
        "signature_kit.pdf.output_bytes": bytes.byteLength,
        "signature_kit.pdf.optimize_objects_dropped": stats.objectsDropped,
        "signature_kit.pdf.optimize_streams_recompressed": stats.streamsRecompressed,
      });
      return { bytes, stats };
    });

    const optimizeToTargetSize = Effect.fn(PdfCoreOperationValue.optimizeToTargetSize)(function* (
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
        (view) => {
          const appliedDpi = view.getUint32(12, true);
          const appliedQuality = view.getUint32(16, true);
          return {
            achieved: view.getUint32(8, true) !== 0,
            ...(appliedDpi === 0 ? {} : { appliedDpi }),
            ...(appliedQuality === 0 ? {} : { appliedQuality }),
            originalBytes: readU64(view, 24),
            finalBytes: readU64(view, 32),
          };
        },
      );
      return yield* Schema.decodeUnknownEffect(PdfCoreTargetSizeResultSchema)({
        bytes,
        ...metadata,
      }).pipe(
        Effect.mapError(
          malformedResult(
            operation,
            PdfCoreSchemaNameValue.targetSizeResult,
            "The PDF core returned an invalid target-size optimization result.",
          ),
        ),
      );
    });

    const overlay = Effect.fn(PdfCoreOperationValue.overlay)(function* (
      pdf: Uint8Array,
      rawOptions: PdfCoreOverlayOptions,
    ) {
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
    });

    const redact = Effect.fn(PdfCoreOperationValue.redact)(function* (
      pdf: Uint8Array,
      rawRequest: PdfCoreRedactionRequest,
    ) {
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
        (view) => ({
          redactedPages: readU64(view, 8),
          redactedTextOps: readU64(view, 16),
          redactedImageOps: readU64(view, 24),
        }),
      );
      return yield* Schema.decodeUnknownEffect(PdfCoreRedactionReportSchema)({
        bytes,
        ...metadata,
      }).pipe(
        Effect.mapError(
          malformedResult(
            operation,
            PdfCoreSchemaNameValue.redactionReport,
            "The PDF core returned an invalid redaction report.",
          ),
        ),
      );
    });

    const embedOcrTextLayer = Effect.fn(PdfCoreOperationValue.embedOcrTextLayer)(function* (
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
    });

    const decryptPdf = Effect.fn(PdfCoreOperationValue.decryptPdf)(function* (
      pdf: Uint8Array,
      password: Redacted.Redacted<string>,
    ) {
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
    });

    const diffPdfs = Effect.fn(PdfCoreOperationValue.diffPdfs)(function* (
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
        result.byteLength < 24 ||
        view.getUint32(0, true) !== DIFF_MAGIC ||
        view.getUint32(4, true) !== DIFF_VERSION
      ) {
        return yield* unsupportedFormat(operation);
      }
      const identical = view.getUint32(8, true) !== 0;
      const leftPages = view.getUint32(12, true);
      const rightPages = view.getUint32(16, true);
      const pageCount = view.getUint32(20, true);
      const pages = diffPages(result, view, pageCount);
      if (pages === undefined) return yield* unsupportedFormat(operation);
      return yield* Schema.decodeUnknownEffect(PdfCoreDiffReportSchema)({
        identical,
        leftPages,
        rightPages,
        pages,
      }).pipe(
        Effect.mapError(
          malformedResult(
            operation,
            PdfCoreSchemaNameValue.diffReport,
            "The PDF core returned an invalid diff report.",
          ),
        ),
      );
    });

    const sanitizePdf = Effect.fn(PdfCoreOperationValue.sanitizePdf)(function* (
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
        (view) => ({
          stats: {
            javascriptRemoved: readU64(view, 8),
            actionsRemoved: readU64(view, 16),
            attachmentsRemoved: readU64(view, 24),
            metadataRemoved: readU64(view, 32),
            hiddenTextOpsRemoved: readU64(view, 40),
          },
        }),
      );
      return yield* Schema.decodeUnknownEffect(PdfCoreSanitizeResultSchema)({
        bytes,
        ...metadata,
      }).pipe(
        Effect.mapError(
          malformedResult(
            operation,
            PdfCoreSchemaNameValue.sanitizeResult,
            "The PDF core returned an invalid sanitize result.",
          ),
        ),
      );
    });

    const merge = Effect.fn(PdfCoreOperationValue.merge)(function* (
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
    });

    const transform = Effect.fn(PdfCoreOperationValue.transform)(function* (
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
    });

    const split = Effect.fn(PdfCoreOperationValue.split)(function* (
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
          const header = new DataView(block.memory, block.pointer, RESULT_HEADER_BYTES);
          if (header.getUint32(4, true) !== STATUS_OK) {
            return yield* failStatus(operation, block);
          }
          const decoded = splitParts(
            new Uint8Array(
              block.memory,
              block.pointer + RESULT_HEADER_BYTES,
              block.length - RESULT_HEADER_BYTES,
            ),
          );
          if (decoded === undefined) {
            return yield* Effect.die("The PDF core returned an invalid split bundle.");
          }
          return decoded;
        }),
      );
      yield* Effect.annotateCurrentSpan("signature_kit.pdf.split_documents", parts.length);
      return parts;
    });

    const deflate = Effect.fn(PdfCoreOperationValue.deflate)(function* (data: Uint8Array) {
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
    });

    const create = Effect.fn(PdfCoreOperationValue.create)(function* (
      rawOptions: PdfCoreCreateOptions,
    ) {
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
    });

    const fontMetrics = Effect.fn(PdfCoreOperationValue.fontMetrics)(function* (
      rawBaseFont: PdfCoreWinAnsiFont,
    ) {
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
        return yield* new PdfCoreError({
          code: PdfCoreErrorCodeValue.wasmLoadFailed,
          operation,
          reason: "The PDF core returned malformed font metrics.",
        });
      }
      const unicode = Uint16Array.from({ length: 256 }, (_, code) =>
        view.getUint16(8 + code * 4, true),
      );
      const widths = Uint16Array.from({ length: 256 }, (_, code) =>
        view.getUint16(10 + code * 4, true),
      );
      return { baseFont, unicode, widths };
    });

    const pngSize = Effect.fn(PdfCoreOperationValue.pngSize)(function* (png: Uint8Array) {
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
      if (payload.byteLength !== 8) {
        return yield* new PdfCoreError({
          code: PdfCoreErrorCodeValue.wasmLoadFailed,
          operation,
          reason: "The PDF core returned a malformed PNG size.",
        });
      }
      const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
      return { width: view.getUint32(0, true), height: view.getUint32(4, true) };
    });

    const decodeRenderBlock =
      (scale: number) =>
      (block: ResultBlock): Effect.Effect<PdfCoreDisplayLists, PdfCoreError> =>
        Effect.gen(function* () {
          const view = new DataView(block.memory, block.pointer, block.length);
          if (view.getUint32(4, true) !== STATUS_OK) {
            return yield* failStatus(PdfCoreOperationValue.render, block);
          }
          const base = RESULT_HEADER_BYTES;
          if (
            view.getUint32(base, true) !== RENDER_MAGIC ||
            view.getUint32(base + 4, true) !== RENDER_VERSION
          ) {
            return yield* new PdfCoreError({
              code: PdfCoreErrorCodeValue.wasmLoadFailed,
              operation: PdfCoreOperationValue.render,
              reason: "The PDF core render format is not supported by this package version.",
            });
          }
          const pageCount = view.getUint32(base + 8, true);
          const copy = (at: number, length: number): Uint8Array =>
            new Uint8Array(block.memory, block.pointer + at, length).slice();
          const pageCursor = new Cursor(base + RENDER_HEADER_BYTES);
          const pages = Array.from({ length: pageCount }, () => {
            const cursor = pageCursor.position;
            const opsLength = view.getUint32(cursor + 8, true);
            const blobCount = view.getUint32(cursor + 12, true);
            const opsAt = cursor + RENDER_PAGE_HEADER_BYTES;
            const tableAt = align8(opsAt + opsLength);
            const blobsAt = align8(tableAt + blobCount * 8);
            const blobs = Array.from({ length: blobCount }, (_, blob) =>
              copy(
                blobsAt + view.getUint32(tableAt + blob * 8, true),
                view.getUint32(tableAt + blob * 8 + 4, true),
              ),
            );
            const unsupported = view.getUint32(cursor + 60, true);
            pageCursor.advance(view.getUint32(cursor + 48, true));
            return {
              diagnostics: {
                truncated: view.getUint32(cursor + 52, true) !== 0,
                substitutedImages: view.getUint32(cursor + 56, true),
                unsupportedFeatures: ["contentStream", "xObject", "shading"].filter(
                  (_, bit) => (unsupported & (1 << bit)) !== 0,
                ),
              },
              pageIndex: view.getUint32(cursor, true),
              rotate: view.getInt32(cursor + 4, true),
              view: [
                view.getFloat64(cursor + 16, true),
                view.getFloat64(cursor + 24, true),
                view.getFloat64(cursor + 32, true),
                view.getFloat64(cursor + 40, true),
              ],
              scale,
              ops: copy(opsAt, opsLength),
              blobs,
            };
          });
          if (collectCopySizes) {
            const copiedBytes = pages.reduce(
              (total, { ops, blobs }) =>
                total + ops.byteLength + blobs.reduce((sum, blob) => sum + blob.byteLength, 0),
              0,
            );
            yield* Effect.annotateCurrentSpan("signature_kit.wasm.output_bytes", copiedBytes);
          }
          return yield* Schema.decodeUnknownEffect(PdfCoreDisplayListsSchema)(pages).pipe(
            Effect.mapError(
              (issue) =>
                new PdfCoreError({
                  code: PdfCoreErrorCodeValue.wasmLoadFailed,
                  operation: PdfCoreOperationValue.render,
                  schemaName: PdfCoreSchemaNameValue.displayLists,
                  reason: "The PDF core returned an invalid render result.",
                  issueMessage: String(issue),
                }),
            ),
          );
        });

    const runPageDiagnostics = Effect.fn(PdfCoreOperationValue.pageDiagnostics)(function* (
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
        (block) =>
          Effect.gen(function* () {
            const view = new DataView(block.memory, block.pointer, block.length);
            if (view.getUint32(4, true) !== STATUS_OK) {
              return yield* failStatus(operation, block);
            }
            const base = RESULT_HEADER_BYTES;
            const records = base + 16;
            const count = block.length >= records ? view.getUint32(base + 8, true) : 0;
            if (
              block.length !== records + count * DIAGNOSTICS_RECORD_BYTES ||
              view.getUint32(base, true) !== DIAGNOSTICS_MAGIC ||
              view.getUint32(base + 4, true) !== DIAGNOSTICS_VERSION
            ) {
              return yield* new PdfCoreError({
                code: PdfCoreErrorCodeValue.wasmLoadFailed,
                operation,
                reason: "The PDF core returned an unsupported page diagnostics payload.",
              });
            }
            const pages = Array.from({ length: count }, (_, index) => {
              const at = records + index * DIAGNOSTICS_RECORD_BYTES;
              return {
                pageIndex: view.getUint32(at, true),
                textLayer: PdfCoreTextLayerSchema.literals[view.getUint32(at + 4, true)],
                glyphs: view.getUint32(at + 8, true),
                usableChars: view.getUint32(at + 12, true),
                unmapped: view.getUint32(at + 16, true),
                imageCount: view.getUint32(at + 20, true),
              };
            });
            return yield* Schema.decodeUnknownEffect(PdfCorePageDiagnosticsSchema)(pages).pipe(
              Effect.mapError(
                (issue) =>
                  new PdfCoreError({
                    code: PdfCoreErrorCodeValue.wasmLoadFailed,
                    operation,
                    schemaName: PdfCoreSchemaNameValue.pageDiagnostics,
                    issueMessage: String(issue),
                  }),
              ),
            );
          }),
      );
    });

    const runRenderPages = Effect.fn(PdfCoreOperationValue.render)(function* (
      read: BlockReader,
      rawOptions: PdfCoreRenderOptions = {},
    ) {
      const options = yield* Schema.decodeUnknownEffect(PdfCoreRenderOptionsSchema)(
        rawOptions,
      ).pipe(
        Effect.mapError(
          (issue) =>
            new PdfCoreError({
              code: PdfCoreErrorCodeValue.invalidOptions,
              operation: PdfCoreOperationValue.render,
              schemaName: PdfCoreSchemaNameValue.renderOptions,
              issueMessage: String(issue),
            }),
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
        decodeRenderBlock(scale),
        scale,
      );
      yield* Effect.annotateCurrentSpan("signature_kit.pdf.page_count", displayLists.length);
      return displayLists;
    });

    const full =
      (pdf: Uint8Array): BlockReader =>
      (operation, entry, flags, indexes, decode) =>
        readBlock(operation, entry, pdf, flags, indexes, decode);

    const openLazy = Effect.fn(PdfCoreOperationValue.openLazy)(function* (
      source: PdfCoreRangeSource,
      options?: PdfCoreLazyOptions,
    ) {
      const operation = PdfCoreOperationValue.openLazy;
      const lazyOpen = yield* requireExport(
        operation,
        core.pdf_core_lazy_open,
        "The PDF core does not include lazy documents.",
      );
      const lazyClose = yield* requireExport(
        operation,
        core.pdf_core_lazy_close,
        "The PDF core does not include lazy documents.",
      );
      const lazyFeed = yield* requireExport(
        operation,
        core.pdf_core_lazy_feed,
        "The PDF core does not include lazy documents.",
      );
      const lazyPlan = yield* requireExport(
        operation,
        core.pdf_core_lazy_plan,
        "The PDF core does not include lazy documents.",
      );
      const lazyTrim = yield* requireExport(
        operation,
        core.pdf_core_lazy_trim,
        "The PDF core does not include lazy documents.",
      );
      const lazyFullBytes = yield* requireExport(
        operation,
        core.pdf_core_lazy_full_bytes,
        "The PDF core does not include lazy documents.",
      );
      const lazyRun = yield* requireExport(
        operation,
        core.pdf_core_lazy_run,
        "The PDF core does not include lazy documents.",
      );
      const size = yield* Schema.decodeUnknownEffect(PdfCoreRangeSizeSchema)(source.size).pipe(
        Effect.mapError(invalidOptions(operation)),
      );
      const tuning = yield* Schema.decodeUnknownEffect(PdfCoreLazyOptionsSchema)(
        options === undefined ? {} : options,
      ).pipe(Effect.mapError(invalidOptions(operation, PdfCoreSchemaNameValue.lazyOptions)));
      if (size > PDF_CORE_MAX_LAZY_BYTES) {
        return yield* new PdfCoreError({
          code: PdfCoreErrorCodeValue.limitExceeded,
          operation,
          reason: "Lazy PDF sources may contain at most 512 MiB.",
        });
      }
      yield* Effect.annotateCurrentSpan("signature_kit.pdf.bytes", size);
      const maxRoundBytes = tuning.maxRoundBytes ?? 2 * 1024 * 1024;
      const maxCachedBytes = tuning.maxCachedBytes ?? 2 * 1024 * 1024;
      const maxLazyRounds = LAZY_ROUND_SLACK + 4 * Math.ceil(size / maxRoundBytes);
      const lock = yield* Semaphore.make(1);
      type LazyState = PdfCoreLazyStats & { readonly closed: boolean };
      const state = yield* Ref.make<LazyState>({
        closed: false,
        bytesRead: 0,
        cachedBytes: 0,
        rounds: 0,
        strategy: "lazy",
      });
      const handle = yield* Effect.acquireRelease(
        wasmCall(
          operation,
          () =>
            lazyOpen(
              size,
              tuning.probeBytes ?? 64 * 1024,
              tuning.gapBytes ?? 32 * 1024,
              maxRoundBytes,
            ) >>> 0,
        ).pipe(
          Effect.filterOrFail(
            (opened) => opened !== 0,
            () =>
              new PdfCoreError({
                code: PdfCoreErrorCodeValue.limitExceeded,
                operation,
                reason: "This WebAssembly instance exhausted its lazy document handles.",
              }),
          ),
        ),
        (opened) =>
          Ref.update(state, (current) => ({ ...current, closed: true, cachedBytes: 0 })).pipe(
            Effect.andThen(wasmRelease(() => lazyClose(opened))),
          ),
      );

      const closed = () =>
        Ref.getUnsafe(state).closed
          ? new PdfCoreError({ code: PdfCoreErrorCodeValue.documentClosed, operation })
          : undefined;
      const ensureOpen = Effect.suspend(() => {
        const precise = closed();
        return precise === undefined ? Effect.void : Effect.fail(precise);
      });

      const fetchRange = Effect.fn(PdfCoreOperationValue.readRange)(function* (
        offset: number,
        length: number,
      ) {
        yield* ensureOpen;
        const bytes = yield* source.read(offset, length);
        yield* Ref.update(state, (current) => ({
          ...current,
          bytesRead: current.bytesRead + inputLength(bytes),
        }));
        yield* ensureOpen;
        if (inputLength(bytes) !== length) {
          return yield* new PdfCoreError({
            code: PdfCoreErrorCodeValue.rangeReadFailed,
            operation: PdfCoreOperationValue.readRange,
            reason: `Expected ${length} bytes at offset ${offset}, received ${inputLength(bytes)}.`,
          });
        }
        return bytes;
      });

      const startRound = Ref.update(state, (current) => ({
        ...current,
        rounds: current.rounds + 1,
      }));
      const supply = Effect.fn(function* (
        ranges: ReadonlyArray<{ offset: number; length: number }>,
      ) {
        yield* Effect.annotateCurrentSpan({
          "signature_kit.pdf.range_count": ranges.length,
          "signature_kit.pdf.range_bytes": ranges.reduce((sum, range) => sum + range.length, 0),
        });
        yield* startRound;
        const fetched = yield* Effect.forEach(
          ranges,
          ({ offset, length }) =>
            fetchRange(offset, length).pipe(Effect.map((bytes) => ({ offset, length, bytes }))),
          { concurrency: 4 },
        );
        yield* Effect.uninterruptible(
          Effect.forEach(
            fetched,
            ({ offset, length, bytes }) =>
              Effect.scoped(
                Effect.gen(function* () {
                  const input = yield* copyIn(PdfCoreOperationValue.readRange, bytes);
                  yield* ensureOpen;
                  if (input.length !== length) {
                    return yield* new PdfCoreError({
                      code: PdfCoreErrorCodeValue.rangeReadFailed,
                      operation: PdfCoreOperationValue.readRange,
                      reason: "The byte range changed before it could be loaded.",
                    });
                  }
                  const fed = yield* wasmCall(PdfCoreOperationValue.readRange, () =>
                    lazyFeed(handle, offset, input.pointer, input.length),
                  );
                  if (fed !== 1) {
                    return yield* Effect.die("The PDF core rejected its own planned byte range.");
                  }
                }),
              ),
            { discard: true },
          ),
        );
      }, Traced.withSpan("pdfCore.lazy.supply"));

      const plan = Effect.fn(function* (
        operation: PdfCoreOperation,
        profile: number,
        flags: number,
        pages: Allocation,
      ) {
        return yield* Effect.scoped(
          Effect.gen(function* () {
            const result = yield* resultBlock(
              operation,
              () =>
                lazyPlan(
                  handle,
                  flags,
                  pages.pointer,
                  pages.length / Uint32Array.BYTES_PER_ELEMENT,
                  profile,
                ),
              closed,
            ).pipe(
              Effect.catchIf(
                (error) => error.code === PdfCoreErrorCodeValue.wasmLoadFailed,
                Effect.die,
              ),
            );
            const view = new DataView(result.memory, result.pointer, result.length);
            const resultStatus = view.getUint32(4, true);
            if (
              resultStatus === STATUS_INVALID_PDF ||
              resultStatus === STATUS_LIMIT_EXCEEDED ||
              resultStatus === STATUS_PAGE_OUT_OF_RANGE
            ) {
              return yield* failStatus(operation, result);
            }
            if (resultStatus !== STATUS_OK) {
              return yield* Effect.die("The PDF core failed to encode its lazy plan.");
            }
            const payload = result.length - RESULT_HEADER_BYTES;
            const status = payload >= 4 ? view.getUint32(RESULT_HEADER_BYTES, true) : -1;
            if ((status === 0 || status === 2) && payload === 4) {
              return { status, ranges: [] };
            }
            if ((status !== 1 && status !== 3) || payload < 12 || (payload - 4) % 8 !== 0) {
              return yield* Effect.die("The PDF core returned an invalid lazy plan.");
            }
            const ranges = Array.from({ length: (payload - 4) / 8 }, (_, index) => ({
              offset: view.getUint32(RESULT_HEADER_BYTES + 4 + index * 8, true),
              length: view.getUint32(RESULT_HEADER_BYTES + 8 + index * 8, true),
            }));
            const orderedEnd = ranges.reduce<number | undefined>(
              (previousEnd, { offset, length }) =>
                previousEnd !== undefined &&
                length !== 0 &&
                offset >= previousEnd &&
                offset + length <= size
                  ? offset + length
                  : undefined,
              0,
            );
            if (orderedEnd === undefined) {
              return yield* Effect.die(
                "The PDF core returned overlapping or out-of-bounds ranges.",
              );
            }
            const totalBytes = ranges.reduce((total, { length }) => total + length, 0);
            if (totalBytes > maxRoundBytes) {
              return yield* Effect.die("The lazy plan exceeds the round byte limit.");
            }
            return { status, ranges };
          }),
        );
      }, Traced.withSpan("pdfCore.lazy.plan"));

      const trim = Effect.suspend(() =>
        Ref.getUnsafe(state).closed
          ? Effect.void
          : wasmCall(operation, () => lazyTrim(handle, maxCachedBytes) >>> 0).pipe(
              Effect.flatMap((cachedBytes) =>
                Ref.update(state, (current) =>
                  current.closed ? current : { ...current, cachedBytes },
                ),
              ),
            ),
      ).pipe(Effect.ignore);

      const read: BlockReader = (operation, entry, flags, indexes, decode, scale, runLazy) =>
        lock.withPermits(1)(
          Effect.andThen(
            ensureLive(operation),
            Effect.scoped(
              Effect.gen(function* () {
                const profile =
                  operation === PdfCoreOperationValue.text ||
                  operation === PdfCoreOperationValue.tables ||
                  operation === PdfCoreOperationValue.pageDiagnostics ||
                  operation === PdfCoreOperationValue.render ||
                  operation === PdfCoreOperationValue.inspect ||
                  operation === PdfCoreOperationValue.findText ||
                  operation === PdfCoreOperationValue.book
                    ? lazyProfiles[operation]
                    : undefined;
                if (profile === undefined) {
                  return yield* Effect.die("Invalid lazy PDF operation.");
                }
                yield* ensureOpen;
                const limit = (flags & FLAG_PAGE_INDEXES) === 0 ? tuning.pageLimit : undefined;
                const selection = limit === undefined ? indexes : [limit];
                const readFlags =
                  limit === undefined ? flags : flags | FLAG_PAGE_INDEXES | FLAG_PAGE_LIMIT;
                const pages = yield* copyPages(operation, selection);
                yield* Effect.annotateCurrentSpan({
                  "signature_kit.pdf.bytes": size,
                  "signature_kit.pdf.lazy": true,
                  "signature_kit.pdf.requested_pages": indexes.length,
                  ...(collectCopySizes ? { "signature_kit.wasm.input_bytes": pages.length } : {}),
                });
                const attempt = (
                  rounds: number,
                  carried: number,
                ): Effect.Effect<Effect.Success<ReturnType<typeof decode>>, PdfCoreError> =>
                  Effect.gen(function* () {
                    if (rounds > 2 * maxLazyRounds) {
                      return yield* new PdfCoreError({
                        code: PdfCoreErrorCodeValue.limitExceeded,
                        operation,
                        reason: `The lazy PDF plan did not settle within ${2 * maxLazyRounds} rounds.`,
                      });
                    }
                    const recovery = rounds > maxLazyRounds ? FLAG_LAZY_RECOVER : carried;
                    const next = yield* plan(operation, profile, readFlags | recovery, pages);
                    const fallback = next.status === 2 || next.status === 3;
                    if (fallback && tuning.allowFullRead === false) {
                      return yield* new PdfCoreError({
                        code: PdfCoreErrorCodeValue.unsupportedFeature,
                        operation,
                        reason:
                          "This PDF requires full-file recovery, which is disabled for this source.",
                      });
                    }
                    if (fallback && Ref.getUnsafe(state).strategy !== "fallback") {
                      yield* Ref.update(state, (current): LazyState => ({
                        ...current,
                        strategy: "fallback",
                      }));
                    }
                    if (next.status === 1 || next.status === 3) {
                      yield* Effect.yieldNow;
                      yield* supply(next.ranges);
                      return yield* attempt(rounds + 1, recovery);
                    }
                    const decoded = yield* Effect.scoped(
                      Effect.gen(function* () {
                        yield* ensureOpen;
                        const pointer = fallback
                          ? yield* wasmCall(operation, () => lazyFullBytes(handle) >>> 0)
                          : 0;
                        if (fallback && pointer === 0) {
                          return yield* Effect.die(
                            "The PDF core did not retain its recovered input.",
                          );
                        }
                        const result = yield* resultBlock(
                          operation,
                          () =>
                            fallback
                              ? entry(pointer, size, readFlags, pages.pointer, pages.count)
                              : (runLazy?.(handle) ??
                                lazyRun(handle, profile, readFlags, scale ?? 1)),
                          closed,
                        );
                        const view = new DataView(result.memory, result.pointer, result.length);
                        if (!fallback && view.getUint32(4, true) === STATUS_OK) {
                          if (result.length === RESULT_HEADER_BYTES) {
                            return { recovery: FLAG_LAZY_RECOVER };
                          }
                          if (result.length === RESULT_HEADER_BYTES + 4) {
                            if (view.getUint32(RESULT_HEADER_BYTES, true) !== 1) {
                              return yield* Effect.die(
                                "The PDF core returned an invalid lazy retry.",
                              );
                            }
                            return { recovery: 0 };
                          }
                        }
                        return { value: yield* decodeResult(result, decode) };
                      }),
                    );
                    if ("value" in decoded) {
                      const stats = Ref.getUnsafe(state);
                      yield* Effect.annotateCurrentSpan({
                        "signature_kit.pdf.lazy_strategy": stats.strategy,
                        "signature_kit.pdf.lazy_rounds": stats.rounds,
                        "signature_kit.pdf.lazy_bytes_read": stats.bytesRead,
                      });
                      return decoded.value;
                    }
                    return yield* attempt(rounds + 1, decoded.recovery);
                  });
                return yield* attempt(1, 0);
              }),
            ),
          ).pipe(Effect.ensuring(trim)),
        );

      const lazyBook = Effect.fn(PdfCoreOperationValue.book)(function* (range: PdfCoreBookRange) {
        const operation = PdfCoreOperationValue.book;
        const eager = core.pdf_core_book;
        const sparse = core.pdf_core_lazy_book;
        if (eager === undefined || sparse === undefined) {
          return yield* new PdfCoreError({
            code: PdfCoreErrorCodeValue.unsupportedFeature,
            operation,
            reason: "The PDF core does not support lazy book extraction.",
          });
        }
        const { start, end } = yield* decodeBookRange(range);
        return yield* read(
          operation,
          (pointer, length) => eager(pointer, length, start, end),
          FLAG_PAGE_INDEXES,
          [start, end],
          decodeBookBlock,
          1,
          (opened) => sparse(opened, start, end),
        );
      });

      return {
        text: (options?: PdfCoreTextOptions) => runText(read, options),
        book: lazyBook,
        inspect: (options: PdfCoreInspectOptions) => runInspect(read, options),
        findText: (options: PdfCoreFindTextOptions) =>
          runFindText(read, options, core.pdf_core_lazy_find_text),
        tables: (options?: PdfCoreTablesOptions) => runTables(read, options),
        pageDiagnostics: (options?: PdfCorePageDiagnosticsOptions) =>
          runPageDiagnostics(read, options),
        renderPages: (options?: PdfCoreRenderOptions) => runRenderPages(read, options),
        stats: Ref.get(state).pipe(Effect.map(({ closed: _closed, ...stats }) => stats)),
      };
    });

    const zipCreate = Effect.fn(PdfCoreOperationValue.zipCreate)(function* (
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
    });

    const zipExtract = Effect.fn(PdfCoreOperationValue.zipExtract)(function* (
      zip: Uint8Array,
      rawLimits: ZipLimits = {},
    ) {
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
    });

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
    Effect.flatMap(load, (module) =>
      pooledPdfCoreInstance((trapped) => makePdfCore(module, trapped)),
    ),
  );
  const instance = livePdfCoreInstance(ref);
  const use =
    <Args extends ReadonlyArray<unknown>, A>(
      pick: (core: PdfCoreService) => (...args: Args) => Effect.Effect<A, PdfCoreError>,
    ) =>
    (...args: Args) =>
      Effect.scoped(Effect.flatMap(instance, (core) => pick(core)(...args)));
  const scoped =
    <Args extends ReadonlyArray<unknown>, A>(
      pick: (
        core: PdfCoreService,
      ) => (...args: Args) => Effect.Effect<A, PdfCoreError, Scope.Scope>,
    ) =>
    (...args: Args) =>
      Effect.flatMap(instance, (core) => pick(core)(...args));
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
