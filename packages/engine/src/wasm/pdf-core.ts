import { Context, Effect, Layer, Match, Option, Ref, Schema, Semaphore, Tracer } from "effect";
import type { Scope } from "effect";
import type { A1Hash } from "../a1-certificate.js";

import {
  PdfCoreBookRangeSchema,
  PdfCoreCreateOptionsSchema,
  PDF_CORE_DEFAULT_RENDER_SCALE,
  PdfCoreDisplayListsSchema,
  PdfCoreDocumentOptionsSchema,
  PdfCoreDocumentSchema,
  PdfCoreEditOperationsSchema,
  PdfCoreEditOptionsSchema,
  PdfCoreError,
  PdfCoreErrorCodeValue,
  PdfCoreExportsSchema,
  PdfCoreFieldNameFailureSchema,
  PdfCoreFindTextOptionsSchema,
  PdfCoreFindTextSchema,
  PdfCoreInspectionSchema,
  PdfCoreInspectOptionsSchema,
  PdfCoreMergeOptionsSchema,
  PdfCoreMergeSourcesSchema,
  PdfCoreOptimizeOptionsSchema,
  PdfCoreSplitOptionsSchema,
  PdfCoreSplitPlanSchema,
  PdfCoreTransformOptionsSchema,
  PdfCoreTransformStepsSchema,
  PdfCoreOperationValue,
  PDF_CORE_MAX_LAZY_BYTES,
  PdfCoreLazyOptionsSchema,
  PdfCorePageDiagnosticsOptionsSchema,
  PdfCorePageDiagnosticsSchema,
  PdfCoreRangeSizeSchema,
  PdfCoreSignatureFieldsSchema,
  PdfCoreValidationDataSchema,
  PdfCoreNewSignatureFieldsSchema,
  PdfCoreRevisionEndSchema,
  PdfCoreRevisionChangesSchema,
  PdfCorePreparedSignatureSchema,
  PdfCorePreparedUpdateSchema,
  PdfCorePrepareSignatureRequestSchema,
  PdfCoreRenderOptionsSchema,
  PdfCoreSchemaNameValue,
  PdfCoreSignatureAnalysisSchema,
  PdfCoreSignatureFailureSchema,
  PdfCoreSignatureReportSchema,
  PdfCoreSignatureSlotFailureSchema,
  PdfCoreTablesOptionsSchema,
  PdfCoreTablesSchema,
  PdfCoreTextLayerSchema,
  PdfCoreTextOptionsSchema,
  PdfCoreTextSchema,
  PdfCoreWinAnsiFontSchema,
} from "./config.js";
import type {
  PdfCoreBook,
  PdfCoreBookPlan,
  PdfCoreBookRange,
  PdfCoreValidationData,
  PdfCoreCreateOptions,
  PdfCoreDisplayLists,
  PdfCoreDocument,
  PdfCoreDocumentOptions,
  PdfCoreEditOperation,
  PdfCoreEditOperations,
  PdfCoreEditOptions,
  PdfCoreEditTarget,
  PdfCoreFindText,
  PdfCoreFindTextOptions,
  PdfCoreFontMetrics,
  PdfCoreInspection,
  PdfCoreInspectOptions,
  PdfCoreLazyOptions,
  PdfCoreLazyStats,
  PdfCoreMergeOptions,
  PdfCoreMergeSources,
  PdfCoreSplitDocuments,
  PdfCoreSplitOptions,
  PdfCoreSplitPlan,
  PdfCoreTransformOptions,
  PdfCoreTransformStep,
  PdfCoreTransformSteps,
  PdfCoreObjectRef,
  PdfCoreOperation,
  PdfCoreOptimizeOptions,
  PdfCoreOptimizeResult,
  PdfCorePageDiagnostics,
  PdfCorePageDiagnosticsOptions,
  PdfCorePngSize,
  PdfCoreSignatureFields,
  PdfCoreNewSignatureFields,
  PdfCoreRevisionChanges,
  PdfCorePreparedSignature,
  PdfCorePreparedUpdate,
  PdfCorePrepareSignatureRequest,
  PdfCoreRenderOptions,
  PdfCoreSchemaName,
  PdfCoreSignatureAnalysis,
  PdfCoreSignatureReport,
  PdfCoreTables,
  PdfCoreTablesOptions,
  PdfCoreText,
  PdfCoreTextOptions,
  PdfCoreWinAnsiFont,
} from "./config.js";

import { sha2Plan } from "./hash.js";
import type { PayloadWriter } from "./signing-payload.js";
import {
  decodePreparedSignature,
  decodePreparedUpdate,
  decodeRevisionChanges,
  decodeValidationData,
  encodeValidationData,
  decodeSignatureFields,
  encodePrepareSignature,
  encodeNewSignatureFields,
  payloadWriter,
} from "./signing-payload.js";

export type PdfCoreRangeSource = {
  readonly size: number;
  readonly read: (offset: number, length: number) => Effect.Effect<Uint8Array, PdfCoreError>;
};

export type PdfCoreLazyDocument = {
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

export const pdfCoreBytesSource = (bytes: Uint8Array): PdfCoreRangeSource => ({
  size: bytes.byteLength,
  read: (offset, length) => Effect.sync(() => bytes.subarray(offset, offset + length)),
});

export const pdfCoreBlobSource = (blob: Blob): PdfCoreRangeSource => ({
  size: blob.size,
  read: (offset, length) =>
    Effect.tryPromise({
      try: async () => new Uint8Array(await blob.slice(offset, offset + length).arrayBuffer()),
      catch: () =>
        new PdfCoreError({
          code: PdfCoreErrorCodeValue.rangeReadFailed,
          operation: PdfCoreOperationValue.readRange,
          reason: "The PDF Blob range could not be read.",
        }),
    }),
});

export type PdfCoreSigningVerificationSession = {
  readonly signatures: (
    analysis: PdfCoreSignatureAnalysis,
  ) => Effect.Effect<PdfCoreSignatureReport, PdfCoreError>;
  readonly changes: (from: number) => Effect.Effect<PdfCoreRevisionChanges, PdfCoreError>;
};

export type PdfCoreSigningSession = {
  readonly validationData: Effect.Effect<PdfCoreValidationData, PdfCoreError>;
  readonly addValidationData: (
    input: PdfCoreValidationData,
  ) => Effect.Effect<Uint8Array, PdfCoreError>;
  readonly prepareDocumentTimestamp: Effect.Effect<PdfCorePreparedUpdate, PdfCoreError>;
  readonly addDocumentTimestamp: (token: Uint8Array) => Effect.Effect<Uint8Array, PdfCoreError>;
  readonly fields: Effect.Effect<PdfCoreSignatureFields, PdfCoreError>;
  readonly addFields: (
    fields: PdfCoreNewSignatureFields,
  ) => Effect.Effect<Uint8Array, PdfCoreError>;
  readonly findText: (
    options: PdfCoreFindTextOptions,
  ) => Effect.Effect<PdfCoreFindText, PdfCoreError>;
  readonly prepare: <E = never>(
    request: PdfCorePrepareSignatureRequest,
    reserve?: (appendixBytes: number, payloadBytes: number) => Effect.Effect<void, E>,
  ) => Effect.Effect<PdfCorePreparedUpdate, PdfCoreError | E>;
  readonly digestUpdate: (
    hash: string,
    before: Uint8Array,
    after: Uint8Array,
  ) => Effect.Effect<Option.Option<Uint8Array>, PdfCoreError>;
  readonly signatures: (
    analysis: PdfCoreSignatureAnalysis,
  ) => Effect.Effect<PdfCoreSignatureReport, PdfCoreError>;
  readonly changes: (from: number) => Effect.Effect<PdfCoreRevisionChanges, PdfCoreError>;
  readonly withAppendix: <A, E>(
    appendix: Uint8Array,
    use: (session: PdfCoreSigningVerificationSession) => Effect.Effect<A, E>,
  ) => Effect.Effect<Option.Option<A>, PdfCoreError | E>;
};

export type PdfCoreService = {
  readonly sha2: (
    hash: A1Hash,
    checkpoint: Uint8Array | undefined,
    before: Uint8Array,
    after?: Uint8Array,
    finalize?: boolean,
  ) => Effect.Effect<Uint8Array<ArrayBuffer>, PdfCoreError>;
  readonly openLazy: (
    source: PdfCoreRangeSource,
    options?: PdfCoreLazyOptions,
  ) => Effect.Effect<PdfCoreLazyDocument, PdfCoreError, Scope.Scope>;
  readonly wasmMemoryBytes: () => Effect.Effect<number, PdfCoreError>;
  readonly inspect: (
    pdf: Uint8Array,
    options: PdfCoreInspectOptions,
  ) => Effect.Effect<PdfCoreInspection, PdfCoreError>;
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
  readonly signatures: (
    pdf: Uint8Array,
    analysis: PdfCoreSignatureAnalysis,
  ) => Effect.Effect<PdfCoreSignatureReport, PdfCoreError>;
  readonly signatureFields: (
    pdf: Uint8Array,
  ) => Effect.Effect<PdfCoreSignatureFields, PdfCoreError>;
  readonly prepareSignature: (
    pdf: Uint8Array,
    request: PdfCorePrepareSignatureRequest,
  ) => Effect.Effect<PdfCorePreparedSignature, PdfCoreError>;
  readonly openSigningDocument: (
    parts: ReadonlyArray<Uint8Array>,
    spareBytes?: number,
  ) => Effect.Effect<PdfCoreSigningSession, PdfCoreError, Scope.Scope>;
  readonly revisionChanges: (
    pdf: Uint8Array,
    fromRevisionEnd: number,
  ) => Effect.Effect<PdfCoreRevisionChanges, PdfCoreError>;
  readonly revisionComplete: (pdf: Uint8Array, end: number) => Effect.Effect<boolean, PdfCoreError>;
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
};

export class PdfCore extends Context.Service<PdfCore, PdfCoreService>()(
  "@signature-kit/engine/PdfCore",
) {}

export class PdfCoreModule extends Context.Service<PdfCoreModule, WebAssembly.Module>()(
  "@signature-kit/engine/PdfCoreModule",
) {}

export class PdfCoreModuleLoader extends Context.Service<
  PdfCoreModuleLoader,
  Effect.Effect<WebAssembly.Module, PdfCoreError>
>()("@signature-kit/engine/PdfCoreModuleLoader") {}

export class SigningModuleLoader extends Context.Service<
  SigningModuleLoader,
  Effect.Effect<WebAssembly.Module, PdfCoreError>
>()("@signature-kit/engine/SigningModuleLoader") {}

const FLAG_TEXT = 1;
const FLAG_LINKS = 2;
const FLAG_PAGE_INDEXES = 4;
const FLAG_MARKDOWN = 8;
const FLAG_DROP_RUNNING = 16;
const FLAG_MERGE_TABLES = 64;
const FLAG_PAGE_LIMIT = 128;
const FLAG_LAZY_RECOVER = 256;
const LAZY_ROUND_SLACK = 1024;
const FLAG_RUNS = 32;
const FIND_CASE_INSENSITIVE_FLAG = 1;
const FIND_ACCENT_INSENSITIVE_FLAG = 2;
const FIND_OCCURRENCE_SHIFT = 8;
const FIND_TEXT_MAGIC = 0x5446_4450;
const FIND_TEXT_VERSION = 1;
const FIND_TEXT_PAGE_RECORD_BYTES = 80;
const FIND_TEXT_MATCH_HEADER_BYTES = 16;
const STATUS_OK = 0;
const STATUS_INVALID_PDF = 1;
const STATUS_LIMIT_EXCEEDED = 3;
const STATUS_PAGE_OUT_OF_RANGE = 12;
const OPTIMIZE_REQUEST_MAGIC = 0x524f_4450;
const OPTIMIZE_RESULT_MAGIC = 0x4f50_4450;
const OPTIMIZE_RESULT_HEADER = 8 + 24 * 8;
const OPTIMIZE_INVALIDATE_SIGNATURES = 1;
const OPTIMIZE_REMOVE_INFO = 2;
const OPTIMIZE_REMOVE_XMP = 4;
const OPTIMIZE_REMOVE_PIECE_INFO = 8;
const OPTIMIZE_REMOVE_THUMBNAILS = 16;
const OPTIMIZE_REMOVE_JAVASCRIPT = 32;
const OPTIMIZE_REMOVE_EMBEDDED_FILES = 64;
const MAGIC = 0x4346_4450;
const VERSION = 3;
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
const RENDER_VERSION = 1;
const RENDER_HEADER_BYTES = 16;
const RENDER_PAGE_HEADER_BYTES = 56;
const RESULT_HEADER_BYTES = 8;
const PAGE_RECORD_BYTES = 72;
const LINK_RECORD_BYTES = 48;
const TEXT_PAGE_HEADER_BYTES = 16;
const TEXT_ITEM_FLOATS = 5;
const MAX_UINT32 = 0xffff_ffff;
const SIGNATURES_MAGIC = 0x4753_4450;
const SIGNATURES_VERSION = 2;
const SIGNATURES_HEADER_BYTES = 24;
const SIGNATURE_RECORD_BYTES = 80;
const DOCUMENT_MAGIC = 0x4944_4450;
const DOCUMENT_VERSION = 2;
const DOCUMENT_HEADER_BYTES = 32;
const DOCUMENT_PAGE_RECORD_BYTES = 80;
const DOCUMENT_ANNOTATION_RECORD_BYTES = 72;
const EDIT_MAGIC = 0x4445_4450;
const EDIT_VERSION = 1;
const EDIT_INCREMENTAL = 1;
const EDIT_REWRITE = 2;
const EDIT_OBJECT_STREAMS = 4;
const METRICS_MAGIC = 0x4d46_4450;
const METRICS_VERSION = 1;
const METRICS_PAYLOAD_BYTES = 8 + 256 * 4;
const MERGE_DROP_WIDGETS = 1;
const MERGE_OBJECT_STREAMS = 2;
const ALL_PAGES = MAX_UINT32;
const SIGNATURE_MODES = { scan: 0, dictionaries: 1, verification: 2 } satisfies Record<
  PdfCoreSignatureAnalysis,
  number
>;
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

const utf8 = new TextDecoder();
const utf8Encoder = new TextEncoder();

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

const align8 = (value: number): number => (value + 7) & ~7;

type Allocation = { readonly pointer: number; readonly length: number };
type SigningInput = (
  operation: PdfCoreOperation,
) => Effect.Effect<Allocation, PdfCoreError, Scope.Scope>;
type ResultBlock = {
  readonly memory: ArrayBuffer;
  readonly pointer: number;
  readonly length: number;
};
type Entry = (
  pdfPointer: number,
  pdfLength: number,
  flags: number,
  pagesPointer: number,
  pagesLength: number,
) => number;

type BlockReader = <A>(
  operation: PdfCoreOperation,
  entry: Entry,
  flags: number,
  pageIndexes: ReadonlyArray<number>,
  decode: (block: ResultBlock) => Effect.Effect<A, PdfCoreError>,
  scale?: number,
  runLazy?: (handle: number) => number,
) => Effect.Effect<A, PdfCoreError>;

const lazyProfiles = {
  [PdfCoreOperationValue.text]: 0,
  [PdfCoreOperationValue.tables]: 1,
  [PdfCoreOperationValue.render]: 2,
  [PdfCoreOperationValue.pageDiagnostics]: 3,
  [PdfCoreOperationValue.book]: 4,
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

const splitParts = (bytes: Uint8Array): PdfCoreSplitDocuments | undefined => {
  if (bytes.byteLength < 12) return undefined;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0, true) !== SPLIT_MAGIC || view.getUint32(4, true) !== SPLIT_VERSION) {
    return undefined;
  }
  const count = view.getUint32(8, true);
  const parts: Array<PdfCoreSplitDocuments[number]> = [];
  let offset = 12;
  for (let index = 0; index < count; index += 1) {
    if (offset + 8 > bytes.byteLength) return undefined;
    const length = view.getUint32(offset, true);
    offset += 4;
    const end = offset + length;
    if (end + 4 > bytes.byteLength) return undefined;
    const overBudget = view.getUint32(end, true);
    if (overBudget > 1) return undefined;
    parts.push({ bytes: bytes.slice(offset, end), overBudget: overBudget === 1 });
    offset = end + 4;
  }
  const [first, ...rest] = parts;
  return offset === bytes.byteLength && first !== undefined ? [first, ...rest] : undefined;
};

export const makePdfCore = (
  module: WebAssembly.Module,
): Effect.Effect<PdfCoreService, PdfCoreError> =>
  Effect.gen(function* () {
    const collectCopySizes = (yield* Effect.tracer) !== Tracer.nativeTracer;
    const instance = yield* Effect.tryPromise({
      try: () => WebAssembly.instantiate(module, {}),
      catch: () =>
        new PdfCoreError({
          code: PdfCoreErrorCodeValue.wasmLoadFailed,
          operation: PdfCoreOperationValue.load,
          reason: "The PDF core WebAssembly module failed to instantiate.",
        }),
    }).pipe(Effect.withSpan("pdfCore.wasm.instantiate"));
    const core = yield* Schema.decodeUnknownEffect(PdfCoreExportsSchema)(instance.exports).pipe(
      Effect.mapError(
        (issue) =>
          new PdfCoreError({
            code: PdfCoreErrorCodeValue.wasmLoadFailed,
            operation: PdfCoreOperationValue.load,
            schemaName: PdfCoreSchemaNameValue.exports,
            reason: "The PDF core WebAssembly module does not expose the expected exports.",
            issueMessage: String(issue),
          }),
      ),
    );
    yield* Effect.annotateCurrentSpan(
      "signature_kit.wasm.memory_bytes",
      core.memory.buffer.byteLength,
    );
    const requireExport = <A>(
      operation: PdfCoreOperation,
      entry: A | undefined,
      reason: string,
    ): Effect.Effect<A, PdfCoreError> =>
      entry === undefined
        ? Effect.fail(
            new PdfCoreError({
              code: PdfCoreErrorCodeValue.unsupportedFeature,
              operation,
              reason,
            }),
          )
        : Effect.succeed(entry);
    const exclusive = yield* Semaphore.make(1);

    const allocate = (
      operation: PdfCoreOperation,
      length: number,
    ): Effect.Effect<Allocation, PdfCoreError, Scope.Scope> =>
      Effect.acquireRelease(
        Effect.suspend(() => {
          const pointer = length > MAX_UINT32 ? 0 : core.pdf_core_alloc(length) >>> 0;
          return pointer === 0
            ? Effect.fail(
                new PdfCoreError({
                  code: PdfCoreErrorCodeValue.limitExceeded,
                  operation,
                  reason: "The PDF core could not allocate memory for the document.",
                }),
              )
            : Effect.succeed({ pointer, length });
        }),
        (allocation) =>
          Effect.sync(() => core.pdf_core_free(allocation.pointer, allocation.length)),
      );

    const readBlock = <A>(
      operation: PdfCoreOperation,
      entry: Entry,
      pdf: Uint8Array,
      flags: number,
      pageIndexes: ReadonlyArray<number>,
      decode: (block: ResultBlock) => Effect.Effect<A, PdfCoreError>,
    ): Effect.Effect<A, PdfCoreError> =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* Effect.annotateCurrentSpan({
            "signature_kit.pdf.bytes": pdf.byteLength,
            "signature_kit.pdf.requested_pages": pageIndexes.length,
            ...(collectCopySizes
              ? {
                  "signature_kit.wasm.input_bytes":
                    pageIndexes.length * Uint32Array.BYTES_PER_ELEMENT,
                }
              : {}),
          });
          const input = yield* copyIn(operation, pdf);
          const pages = yield* allocate(
            operation,
            pageIndexes.length * Uint32Array.BYTES_PER_ELEMENT,
          );
          new Uint32Array(core.memory.buffer, pages.pointer, pageIndexes.length).set(pageIndexes);
          const result = yield* resultBlock(operation, () =>
            entry(input.pointer, pdf.byteLength, flags, pages.pointer, pageIndexes.length),
          );
          return yield* decodeResult(result, decode);
        }),
      );

    const decodeResult = <A, E>(
      block: ResultBlock,
      decode: (block: ResultBlock) => Effect.Effect<A, E>,
    ): Effect.Effect<A, E> =>
      decode(block).pipe(
        Effect.withSpan(
          "pdfCore.wasm.decode",
          { attributes: { "signature_kit.wasm.result_bytes": block.length } },
          { captureStackTrace: false },
        ),
      );

    const copyIn = (
      operation: PdfCoreOperation,
      bytes: Uint8Array,
    ): Effect.Effect<Allocation, PdfCoreError, Scope.Scope> =>
      allocate(operation, bytes.byteLength).pipe(
        Effect.tap((allocation) =>
          Effect.sync(() =>
            new Uint8Array(core.memory.buffer, allocation.pointer, bytes.byteLength).set(bytes),
          ),
        ),
        Effect.withSpan(
          "pdfCore.wasm.copyIn",
          {
            attributes: {
              "signature_kit.wasm.input_bytes": bytes.byteLength,
              "signature_kit.pdf_core.operation": operation,
            },
          },
          { captureStackTrace: false },
        ),
      );

    const resultBlock = (
      operation: PdfCoreOperation,
      call: () => number,
      guard?: () => PdfCoreError | undefined,
    ): Effect.Effect<ResultBlock, PdfCoreError, Scope.Scope> =>
      Effect.acquireRelease(
        Effect.suspend(() => {
          const blocked = guard?.();
          if (blocked !== undefined) {
            return Effect.fail(blocked);
          }
          const pointer = call() >>> 0;
          if (pointer === 0) {
            return Effect.fail(
              new PdfCoreError({
                code: PdfCoreErrorCodeValue.limitExceeded,
                operation,
                reason: "The PDF core could not allocate memory for the result.",
              }),
            );
          }
          const memory = core.memory.buffer;
          const length =
            pointer + RESULT_HEADER_BYTES <= memory.byteLength
              ? new DataView(memory).getUint32(pointer, true)
              : 0;
          return length < RESULT_HEADER_BYTES || pointer + length > memory.byteLength
            ? Effect.fail(
                new PdfCoreError({
                  code: PdfCoreErrorCodeValue.wasmLoadFailed,
                  operation,
                  reason: "The PDF core returned a malformed result block.",
                }),
              )
            : Effect.succeed({ pointer, length });
        }).pipe(
          Effect.withSpan(
            "pdfCore.wasm.run",
            { attributes: { "signature_kit.pdf_core.operation": operation } },
            { captureStackTrace: false },
          ),
        ),
        (block) => Effect.sync(() => core.pdf_core_free(block.pointer, block.length)),
      ).pipe(
        Effect.map((block) => ({
          memory: core.memory.buffer,
          pointer: block.pointer,
          length: block.length,
        })),
      );

    const payloadBytes = <E = never>(
      operation: PdfCoreOperation,
      block: ResultBlock,
      reserve?: (view: Uint8Array) => Effect.Effect<void, E>,
    ): Effect.Effect<Uint8Array<ArrayBuffer>, PdfCoreError | E> => {
      if (
        new DataView(block.memory, block.pointer, block.length).getUint32(4, true) !== STATUS_OK
      ) {
        return failStatus(operation, block);
      }
      const start = block.pointer + RESULT_HEADER_BYTES;
      const length = block.length - RESULT_HEADER_BYTES;
      const copy = Effect.sync(() =>
        new Uint8Array(core.memory.buffer, start, length).slice(),
      ).pipe(
        Effect.withSpan(
          "pdfCore.wasm.copyOut",
          {
            attributes: {
              "signature_kit.wasm.output_bytes": length,
              "signature_kit.pdf_core.operation": operation,
            },
          },
          { captureStackTrace: false },
        ),
      );
      return reserve === undefined
        ? copy
        : reserve(new Uint8Array(block.memory, start, length)).pipe(Effect.andThen(copy));
    };

    const sha2: PdfCoreService["sha2"] = (hash, checkpoint, before, after, finalize = true) =>
      exclusive.withPermit(
        Effect.scoped(
          Effect.gen(function* () {
            const operation = PdfCoreOperationValue.sha2;
            const plan = yield* sha2Plan(hash, checkpoint, before, after, finalize);
            const { pointer, length } = yield* allocate(operation, plan.allocationBytes);
            const buffer = new Uint8Array(core.memory.buffer, pointer, length);
            plan.write(buffer);
            const success = core.pdf_core_sha2(
              plan.wide,
              pointer,
              pointer + plan.stateBytes,
              plan.compressed,
            );
            if (success !== 1) {
              return yield* new PdfCoreError({
                code: PdfCoreErrorCodeValue.invalidOptions,
                operation,
                reason: "The SHA-2 input is not aligned to complete blocks.",
              });
            }
            return plan.read(buffer);
          }),
        ),
      );

    const failStatus = (
      operation: PdfCoreOperation,
      block: ResultBlock,
    ): Effect.Effect<never, PdfCoreError> => {
      const status = new DataView(block.memory, block.pointer, block.length).getUint32(4, true);
      const reason = utf8.decode(
        new Uint8Array(
          block.memory,
          block.pointer + RESULT_HEADER_BYTES,
          block.length - RESULT_HEADER_BYTES,
        ),
      );
      return Effect.fail(
        Match.value(status).pipe(
          Match.when(
            1,
            () =>
              new PdfCoreError({
                code: PdfCoreErrorCodeValue.invalidPdf,
                operation,
                status,
                reason,
              }),
          ),
          Match.when(
            2,
            () =>
              new PdfCoreError({
                code: PdfCoreErrorCodeValue.encryptedPdf,
                operation,
                status,
                reason,
              }),
          ),
          Match.when(
            STATUS_LIMIT_EXCEEDED,
            () =>
              new PdfCoreError({
                code: PdfCoreErrorCodeValue.limitExceeded,
                operation,
                status,
                reason,
              }),
          ),
          Match.when(
            4,
            () =>
              new PdfCoreError({
                code: PdfCoreErrorCodeValue.unsupportedFeature,
                operation,
                status,
                reason,
              }),
          ),
          Match.when(
            5,
            () =>
              new PdfCoreError({
                code: PdfCoreErrorCodeValue.invalidOptions,
                operation,
                status,
                reason,
              }),
          ),
          Match.when(
            6,
            () =>
              new PdfCoreError({
                code: PdfCoreErrorCodeValue.damagedXref,
                operation,
                status,
                reason,
              }),
          ),
          Match.when(
            7,
            () =>
              new PdfCoreError({
                code: PdfCoreErrorCodeValue.signedPdf,
                operation,
                status,
                reason,
              }),
          ),
          Match.when(
            8,
            () =>
              new PdfCoreError({
                code: PdfCoreErrorCodeValue.documentLocked,
                operation,
                status,
                reason,
              }),
          ),
          Match.when(
            9,
            () =>
              new PdfCoreError({
                code: PdfCoreErrorCodeValue.fieldAmbiguous,
                operation,
                status,
                reason,
              }),
          ),
          Match.when(
            10,
            () =>
              new PdfCoreError({
                code: PdfCoreErrorCodeValue.fieldNotFound,
                operation,
                status,
                reason,
              }),
          ),
          Match.when(
            11,
            () =>
              new PdfCoreError({
                code: PdfCoreErrorCodeValue.fieldSigned,
                operation,
                status,
                reason,
              }),
          ),
          Match.when(
            STATUS_PAGE_OUT_OF_RANGE,
            () =>
              new PdfCoreError({
                code: PdfCoreErrorCodeValue.pageOutOfRange,
                operation,
                status,
                reason,
              }),
          ),
          Match.when(
            13,
            () =>
              new PdfCoreError({
                code: PdfCoreErrorCodeValue.incompleteRevision,
                operation,
                status,
                reason,
              }),
          ),
          Match.orElse(
            () =>
              new PdfCoreError({
                code: PdfCoreErrorCodeValue.wasmLoadFailed,
                operation,
                status,
                reason: "The PDF core returned an unknown status.",
              }),
          ),
        ),
      );
    };

    const decodeBlock = (block: ResultBlock): Effect.Effect<PdfCoreInspection, PdfCoreError> =>
      Effect.gen(function* () {
        const view = new DataView(block.memory, block.pointer, block.length);
        const bytes = (at: number, length: number): Uint8Array =>
          new Uint8Array(block.memory, block.pointer + at, length);
        const status = view.getUint32(4, true);
        if (status !== STATUS_OK) {
          return yield* failStatus(PdfCoreOperationValue.inspect, block);
        }
        const base = RESULT_HEADER_BYTES;
        if (view.getUint32(base, true) !== MAGIC || view.getUint32(base + 4, true) !== VERSION) {
          return yield* new PdfCoreError({
            code: PdfCoreErrorCodeValue.wasmLoadFailed,
            operation: PdfCoreOperationValue.inspect,
            reason: "The PDF core result format is not supported by this package version.",
          });
        }
        const pageCount = view.getUint32(base + 8, true);
        const linkCount = view.getUint32(base + 12, true);
        const textCount = view.getUint32(base + 16, true);
        const pagesStart = base + view.getUint32(base + 20, true);
        const linksStart = base + view.getUint32(base + 24, true);
        const textStart = base + view.getUint32(base + 28, true);

        const box = (at: number): [number, number, number, number] => [
          view.getFloat64(at, true),
          view.getFloat64(at + 8, true),
          view.getFloat64(at + 16, true),
          view.getFloat64(at + 24, true),
        ];

        const pages = Array.from({ length: pageCount }, (_, index) => {
          const at = pagesStart + index * PAGE_RECORD_BYTES;
          return {
            mediaBox: box(at),
            cropBox: box(at + 32),
            rotate: view.getInt32(at + 64, true),
          };
        });

        const uriStart = linksStart + linkCount * LINK_RECORD_BYTES;
        const links = Array.from({ length: linkCount }, (_, index) => {
          const at = linksStart + index * LINK_RECORD_BYTES;
          return {
            rect: box(at),
            pageIndex: view.getUint32(at + 32, true),
            uri: utf8.decode(
              bytes(uriStart + view.getUint32(at + 36, true), view.getUint32(at + 40, true)),
            ),
          };
        });

        const text = [];
        let cursor = textStart;
        for (let index = 0; index < textCount; index += 1) {
          const itemCount = view.getUint32(cursor + 4, true);
          const textLength = view.getUint32(cursor + 8, true);
          const rectsAt = cursor + TEXT_PAGE_HEADER_BYTES;
          const offsetsAt = rectsAt + itemCount * TEXT_ITEM_FLOATS * Float64Array.BYTES_PER_ELEMENT;
          const stylesAt = align8(offsetsAt + (itemCount + 1) * Uint32Array.BYTES_PER_ELEMENT);
          const blobAt = align8(stylesAt + itemCount);
          text.push({
            pageIndex: view.getUint32(cursor, true),
            rects: new Float64Array(
              block.memory,
              block.pointer + rectsAt,
              itemCount * TEXT_ITEM_FLOATS,
            ).slice(),
            offsets: new Uint32Array(
              block.memory,
              block.pointer + offsetsAt,
              itemCount + 1,
            ).slice(),
            styles: bytes(stylesAt, itemCount).slice(),
            text: utf8.decode(bytes(blobAt, textLength)),
          });
          cursor = align8(blobAt + textLength);
        }

        return yield* Schema.decodeUnknownEffect(PdfCoreInspectionSchema)({
          pages,
          links,
          text,
        }).pipe(
          Effect.mapError(
            (issue) =>
              new PdfCoreError({
                code: PdfCoreErrorCodeValue.wasmLoadFailed,
                operation: PdfCoreOperationValue.inspect,
                schemaName: PdfCoreSchemaNameValue.inspection,
                reason: "The PDF core returned an invalid inspection result.",
                issueMessage: String(issue),
              }),
          ),
        );
      });

    const inspect = Effect.fn(PdfCoreOperationValue.inspect)(function* (
      pdf: Uint8Array,
      rawOptions: PdfCoreInspectOptions,
    ) {
      const options = yield* Schema.decodeUnknownEffect(PdfCoreInspectOptionsSchema)(
        rawOptions,
      ).pipe(
        Effect.mapError(
          (issue) =>
            new PdfCoreError({
              code: PdfCoreErrorCodeValue.invalidOptions,
              operation: PdfCoreOperationValue.inspect,
              schemaName: PdfCoreSchemaNameValue.inspectOptions,
              issueMessage: String(issue),
            }),
        ),
      );
      const pageIndexes = options.pageIndexes ?? [];
      const flags =
        (options.text ? FLAG_TEXT : 0) |
        (options.links ? FLAG_LINKS : 0) |
        (options.runs === true ? FLAG_RUNS : 0) |
        (options.pageIndexes === undefined ? 0 : FLAG_PAGE_INDEXES);
      const inspection = yield* readBlock(
        PdfCoreOperationValue.inspect,
        core.pdf_core_inspect,
        pdf,
        flags,
        pageIndexes,
        decodeBlock,
      );
      yield* Effect.annotateCurrentSpan("signature_kit.pdf.page_count", inspection.pages.length);
      return inspection;
    });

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

    const decodeFindTextBlock = (
      block: ResultBlock,
    ): Effect.Effect<PdfCoreFindText, PdfCoreError> =>
      Effect.gen(function* () {
        const operation = PdfCoreOperationValue.findText;
        const view = new DataView(block.memory, block.pointer, block.length);
        if (view.getUint32(4, true) !== STATUS_OK) {
          return yield* failStatus(operation, block);
        }
        const base = RESULT_HEADER_BYTES;
        if (
          view.getUint32(base, true) !== FIND_TEXT_MAGIC ||
          view.getUint32(base + 4, true) !== FIND_TEXT_VERSION
        ) {
          return yield* new PdfCoreError({
            code: PdfCoreErrorCodeValue.wasmLoadFailed,
            operation,
            reason: "The PDF core find-text format is not supported by this package version.",
          });
        }
        const pageCount = view.getUint32(base + 8, true);
        const matchCount = view.getUint32(base + 12, true);
        const searchPageCount = view.getUint32(base + 16, true);
        const pagesStart = base + view.getUint32(base + 20, true);
        const matchesStart = base + view.getUint32(base + 24, true);
        const box = (at: number): [number, number, number, number] => [
          view.getFloat64(at, true),
          view.getFloat64(at + 8, true),
          view.getFloat64(at + 16, true),
          view.getFloat64(at + 24, true),
        ];
        const pages = Array.from({ length: searchPageCount }, (_, index) => {
          const at = pagesStart + index * FIND_TEXT_PAGE_RECORD_BYTES;
          return {
            pageIndex: view.getUint32(at, true),
            mediaBox: box(at + 8),
            cropBox: box(at + 40),
            rotate: view.getInt32(at + 72, true),
          };
        });
        const matches = [];
        let cursor = matchesStart;
        for (let index = 0; index < matchCount; index += 1) {
          const pageIndex = view.getUint32(cursor, true);
          const quadCount = view.getUint32(cursor + 4, true);
          const quads = Array.from({ length: quadCount }, (_, quadIndex) =>
            box(cursor + FIND_TEXT_MATCH_HEADER_BYTES + quadIndex * 32),
          );
          matches.push({ pageIndex, quads });
          cursor = align8(cursor + FIND_TEXT_MATCH_HEADER_BYTES + quadCount * 32);
        }
        return yield* Schema.decodeUnknownEffect(PdfCoreFindTextSchema)({
          pageCount,
          pages,
          matches,
        }).pipe(
          Effect.mapError(
            malformedResult(
              operation,
              PdfCoreSchemaNameValue.findText,
              "The PDF core returned an invalid find-text result.",
            ),
          ),
        );
      });

    const runFindText = Effect.fn(PdfCoreOperationValue.findText)(function* (
      pdf: SigningInput,
      rawOptions: PdfCoreFindTextOptions,
    ) {
      const operation = PdfCoreOperationValue.findText;
      const options = yield* Schema.decodeUnknownEffect(PdfCoreFindTextOptionsSchema)(
        rawOptions,
      ).pipe(Effect.mapError(invalidOptions(operation, PdfCoreSchemaNameValue.findTextOptions)));
      const entry = core.pdf_core_find_text;
      if (entry === undefined) {
        return yield* new PdfCoreError({
          code: PdfCoreErrorCodeValue.unsupportedFeature,
          operation,
          reason: "The PDF core module does not export positioned text search.",
        });
      }
      return yield* Effect.scoped(
        Effect.gen(function* () {
          const input = yield* pdf(operation);
          const queryBytes = utf8Encoder.encode(options.query);
          const query = yield* copyIn(operation, queryBytes);
          const pageIndexes = options.pageIndexes ?? [];
          const pages = yield* allocate(
            operation,
            pageIndexes.length * Uint32Array.BYTES_PER_ELEMENT,
          );
          new Uint32Array(core.memory.buffer, pages.pointer, pageIndexes.length).set(pageIndexes);
          const occurrence = options.occurrence ?? { kind: "first" };
          const occurrenceMode = Match.value(occurrence).pipe(
            Match.when({ kind: "first" }, () => 0),
            Match.when({ kind: "last" }, () => 1),
            Match.when({ kind: "all" }, () => 2),
            Match.when({ kind: "index" }, () => 3),
            Match.exhaustive,
          );
          const flags =
            (options.caseInsensitive === true ? FIND_CASE_INSENSITIVE_FLAG : 0) |
            (options.accentInsensitive === true ? FIND_ACCENT_INSENSITIVE_FLAG : 0) |
            (options.pageIndexes === undefined ? 0 : FLAG_PAGE_INDEXES) |
            (occurrenceMode << FIND_OCCURRENCE_SHIFT);
          const index = occurrence.kind === "index" ? occurrence.index - 1 : 0;
          const block = yield* resultBlock(operation, () =>
            entry(
              input.pointer,
              input.length,
              flags,
              pages.pointer,
              pageIndexes.length,
              query.pointer,
              queryBytes.byteLength,
              index,
            ),
          );
          return yield* decodeResult(block, decodeFindTextBlock);
        }),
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
            entry(input.pointer, pdf.byteLength, start, end),
          );
          return yield* decodeResult(result, decodeBookBlock);
        }),
      );
    });

    const bookPlan = Effect.fn("PdfCore.bookPlan")(function* (pdf: Uint8Array) {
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
    });

    const bookPlanned = Effect.fn("PdfCore.bookPlanned")(function* (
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
    });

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
        const tables = [];
        let cursor = base + TABLES_HEADER_BYTES;
        for (let index = 0; index < tableCount; index += 1) {
          const cellsInTable = view.getUint32(cursor + 12, true);
          const pageIndex = view.getUint32(cursor, true);
          const lastPageIndex = view.getUint32(cursor + 48, true);
          const pages =
            lastPageIndex > pageIndex
              ? Array.from(
                  { length: lastPageIndex - pageIndex + 1 },
                  (_, offset) => pageIndex + offset,
                )
              : undefined;
          const cells = [];
          let cellAt = cursor + TABLE_RECORD_BYTES;
          for (let cell = 0; cell < cellsInTable; cell += 1) {
            cells.push({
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
            });
            cellAt += CELL_RECORD_BYTES;
          }
          tables.push({
            pageIndex,
            ...(pages === undefined ? {} : { pages }),
            rows: view.getUint32(cursor + 4, true),
            cols: view.getUint32(cursor + 8, true),
            bbox: box(cursor + 16),
            cells,
          });
          cursor = cellAt;
        }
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

    const invalidOptions =
      (operation: PdfCoreOperation, schemaName?: PdfCoreSchemaName) =>
      (issue: unknown): PdfCoreError =>
        new PdfCoreError({
          code: PdfCoreErrorCodeValue.invalidOptions,
          operation,
          ...(schemaName === undefined ? {} : { schemaName }),
          issueMessage: String(issue),
        });

    const malformedResult =
      (operation: PdfCoreOperation, schemaName: PdfCoreSchemaName, reason: string) =>
      (issue: unknown): PdfCoreError =>
        new PdfCoreError({
          code: PdfCoreErrorCodeValue.wasmLoadFailed,
          operation,
          schemaName,
          reason,
          issueMessage: String(issue),
        });

    const unsupportedFormat = (operation: PdfCoreOperation): PdfCoreError =>
      new PdfCoreError({
        code: PdfCoreErrorCodeValue.wasmLoadFailed,
        operation,
        reason: "The PDF core result format is not supported by this package version.",
      });

    const span = (view: DataView, at: number, present: boolean) =>
      present
        ? {
            keyStart: view.getUint32(at, true),
            valueStart: view.getUint32(at + 4, true),
            valueEnd: view.getUint32(at + 8, true),
          }
        : undefined;

    const decodeSignatures = (
      block: ResultBlock,
    ): Effect.Effect<PdfCoreSignatureReport, PdfCoreError> =>
      Effect.gen(function* () {
        const operation = PdfCoreOperationValue.signatures;
        const view = new DataView(block.memory, block.pointer, block.length);
        if (view.getUint32(4, true) !== STATUS_OK) return yield* failStatus(operation, block);
        const base = RESULT_HEADER_BYTES;
        if (
          view.getUint32(base, true) !== SIGNATURES_MAGIC ||
          view.getUint32(base + 4, true) !== SIGNATURES_VERSION
        ) {
          return yield* unsupportedFormat(operation);
        }
        const failureCode = view.getUint32(base + 8, true);
        const flags = view.getUint32(base + 12, true);
        const count = view.getUint32(base + 16, true);
        const dictionaries = Array.from({ length: count }, (_, index) => {
          const at = base + SIGNATURES_HEADER_BYTES + index * SIGNATURE_RECORD_BYTES;
          const recordFlags = view.getUint32(at + 12, true);
          const byteRange = span(view, at + 16, (recordFlags & 2) !== 0);
          const contents = span(view, at + 28, (recordFlags & 4) !== 0);
          const subFilterOffset = view.getUint32(at + 72, true);
          const subFilter =
            subFilterOffset === 0
              ? undefined
              : utf8.decode(
                  new Uint8Array(
                    block.memory,
                    block.pointer + base + subFilterOffset,
                    view.getUint32(at + 76, true),
                  ),
                );
          return {
            kind: (recordFlags & 1) !== 0 ? "documentTimestamp" : "signature",
            objectNumber: view.getUint32(at, true),
            generation: view.getUint32(at + 4, true),
            objectStart: view.getUint32(at + 8, true),
            ...(byteRange === undefined ? {} : { byteRange }),
            ...((recordFlags & 8) === 0
              ? {}
              : {
                  byteRangeValues: [
                    view.getFloat64(at + 40, true),
                    view.getFloat64(at + 48, true),
                    view.getFloat64(at + 56, true),
                    view.getFloat64(at + 64, true),
                  ],
                }),
            ...(contents === undefined ? {} : { contents }),
            unsignedPlaceholder: (recordFlags & 16) !== 0,
            ...(subFilter === undefined ? {} : { subFilter }),
          };
        });
        const failure =
          failureCode === 0 ? undefined : PdfCoreSignatureFailureSchema.literals[failureCode - 1];
        return yield* Schema.decodeUnknownEffect(PdfCoreSignatureReportSchema)({
          ...(failure === undefined ? {} : { failure }),
          parseFailed: (flags & 1) !== 0,
          streamFailed: (flags & 2) !== 0,
          streamUncertain: (flags & 4) !== 0,
          limitExceeded: (flags & 8) !== 0,
          dictionaries,
        }).pipe(
          Effect.mapError(
            malformedResult(
              operation,
              PdfCoreSchemaNameValue.signatureReport,
              "The PDF core returned an invalid signature report.",
            ),
          ),
        );
      });

    const signingInput =
      (pdf: Uint8Array): SigningInput =>
      (operation) =>
        copyIn(operation, pdf);

    const signatures = Effect.fn(PdfCoreOperationValue.signatures)(function* (
      pdf: SigningInput,
      rawAnalysis: PdfCoreSignatureAnalysis,
    ) {
      const operation = PdfCoreOperationValue.signatures;
      const analysis = yield* Schema.decodeUnknownEffect(PdfCoreSignatureAnalysisSchema)(
        rawAnalysis,
      ).pipe(Effect.mapError(invalidOptions(operation)));
      const report = yield* Effect.scoped(
        Effect.gen(function* () {
          const input = yield* pdf(operation);
          yield* Effect.annotateCurrentSpan({
            "signature_kit.pdf.bytes": input.length,
            "signature_kit.pdf.signature_analysis": analysis,
          });
          const block = yield* resultBlock(operation, () =>
            core.pdf_core_signatures(input.pointer, input.length, SIGNATURE_MODES[analysis]),
          );
          return yield* decodeResult(block, decodeSignatures);
        }),
      );
      yield* Effect.annotateCurrentSpan(
        "signature_kit.pdf.signature_count",
        report.dictionaries.length,
      );
      return report;
    });

    const signingCall = <E = never>(
      pdf: SigningInput,
      operation: PdfCoreOperation,
      call:
        | ((input: Allocation) => Effect.Effect<() => number, PdfCoreError, Scope.Scope>)
        | undefined,
      reserve?: (payload: Uint8Array) => Effect.Effect<void, E>,
    ): Effect.Effect<Uint8Array, PdfCoreError | E> =>
      call === undefined
        ? Effect.fail(
            new PdfCoreError({
              code: PdfCoreErrorCodeValue.unsupportedFeature,
              operation,
              reason: "The PDF core module does not export this signing operation.",
            }),
          )
        : Effect.scoped(
            Effect.gen(function* () {
              const input = yield* pdf(operation);
              const invoke = yield* call(input);
              const result = yield* resultBlock(operation, invoke);
              return yield* decodeResult(result, (block) =>
                payloadBytes(operation, block, reserve),
              );
            }),
          );

    const signatureFields = Effect.fn(PdfCoreOperationValue.signatureFields)(function* (
      pdf: SigningInput,
    ) {
      const operation = PdfCoreOperationValue.signatureFields;
      const entry = core.pdf_core_signature_fields;
      const bytes = yield* signingCall(
        pdf,
        operation,
        entry === undefined
          ? undefined
          : (input) => Effect.succeed(() => entry(input.pointer, input.length)),
      );
      return yield* Schema.decodeUnknownEffect(PdfCoreSignatureFieldsSchema)(
        decodeSignatureFields(bytes),
      ).pipe(
        Effect.mapError(
          malformedResult(
            operation,
            PdfCoreSchemaNameValue.signatureFields,
            "The PDF core returned an invalid signature field report.",
          ),
        ),
      );
    });

    const runPreparation = Effect.fn(PdfCoreOperationValue.prepareSignature)(function* <E = never>(
      pdf: SigningInput,
      inputRequest: PdfCorePrepareSignatureRequest,
      entry: typeof core.pdf_core_prepare_signature,
      reserve?: (payload: Uint8Array) => Effect.Effect<void, E>,
    ) {
      const operation = PdfCoreOperationValue.prepareSignature;
      const request = yield* Schema.decodeUnknownEffect(PdfCorePrepareSignatureRequestSchema)(
        inputRequest,
      ).pipe(
        Effect.mapError(invalidOptions(operation, PdfCoreSchemaNameValue.prepareSignatureRequest)),
      );
      return yield* signingCall(
        pdf,
        operation,
        entry === undefined
          ? undefined
          : (input) =>
              copyIn(operation, encodePrepareSignature(request)).pipe(
                Effect.map(
                  (payload) => () =>
                    entry(input.pointer, input.length, payload.pointer, payload.length),
                ),
              ),
        reserve,
      );
    });

    const prepareSignature = (pdf: Uint8Array, request: PdfCorePrepareSignatureRequest) =>
      runPreparation(signingInput(pdf), request, core.pdf_core_prepare_signature).pipe(
        Effect.flatMap((bytes) =>
          Schema.decodeUnknownEffect(PdfCorePreparedSignatureSchema)(
            decodePreparedSignature(bytes),
          ).pipe(
            Effect.mapError(
              malformedResult(
                PdfCoreOperationValue.prepareSignature,
                PdfCoreSchemaNameValue.preparedSignature,
                "The PDF core returned an invalid prepared signature.",
              ),
            ),
          ),
        ),
      );

    const prepareSignatureUpdate = <E = never>(
      pdf: SigningInput,
      request: PdfCorePrepareSignatureRequest,
      reserve?: (appendixBytes: number, payloadBytes: number) => Effect.Effect<void, E>,
    ) =>
      runPreparation(
        pdf,
        request,
        core.pdf_core_prepare_signature_update,
        reserve === undefined
          ? undefined
          : (payload) => {
              const decoded = decodePreparedUpdate(payload);
              return decoded === undefined
                ? Effect.void
                : reserve(decoded.appendix.byteLength, payload.byteLength);
            },
      ).pipe(
        Effect.flatMap((bytes) =>
          Schema.decodeUnknownEffect(PdfCorePreparedUpdateSchema)(decodePreparedUpdate(bytes)).pipe(
            Effect.mapError(
              malformedResult(
                PdfCoreOperationValue.prepareSignature,
                PdfCoreSchemaNameValue.preparedSignature,
                "The PDF core returned an invalid prepared signature update.",
              ),
            ),
          ),
        ),
      );

    const addSignatureFields = Effect.fn(PdfCoreOperationValue.addSignatureFields)(function* (
      pdf: SigningInput,
      input: PdfCoreNewSignatureFields,
    ) {
      const operation = PdfCoreOperationValue.addSignatureFields;
      const fields = yield* Schema.decodeUnknownEffect(PdfCoreNewSignatureFieldsSchema)(input).pipe(
        Effect.mapError(invalidOptions(operation)),
      );
      const entry = core.pdf_core_add_signature_fields;
      return yield* signingCall(
        pdf,
        operation,
        entry === undefined
          ? undefined
          : (source) =>
              copyIn(operation, encodeNewSignatureFields(fields)).pipe(
                Effect.map(
                  (payload) => () =>
                    entry(source.pointer, source.length, payload.pointer, payload.length),
                ),
              ),
      );
    });

    const revisionChanges = Effect.fn(PdfCoreOperationValue.revisionChanges)(function* (
      pdf: SigningInput,
      fromRevisionEnd: number,
    ) {
      const operation = PdfCoreOperationValue.revisionChanges;
      const end = yield* Schema.decodeUnknownEffect(PdfCoreRevisionEndSchema)(fromRevisionEnd).pipe(
        Effect.mapError(invalidOptions(operation, PdfCoreSchemaNameValue.revisionEnd)),
      );
      const entry = core.pdf_core_revision_changes;
      const bytes = yield* signingCall(
        pdf,
        operation,
        entry === undefined
          ? undefined
          : (input) => Effect.succeed(() => entry(input.pointer, input.length, end)),
      );
      return yield* Schema.decodeUnknownEffect(PdfCoreRevisionChangesSchema)(
        decodeRevisionChanges(bytes),
      ).pipe(
        Effect.mapError(
          malformedResult(
            operation,
            PdfCoreSchemaNameValue.revisionChanges,
            "The PDF core returned an invalid revision change report.",
          ),
        ),
      );
    });

    const readValidationData = Effect.fn(PdfCoreOperationValue.readValidationData)(function* (
      pdf: SigningInput,
    ) {
      const operation = PdfCoreOperationValue.readValidationData;
      const entry = core.pdf_core_read_validation_data;
      const bytes = yield* signingCall(
        pdf,
        operation,
        entry === undefined
          ? undefined
          : (input) => Effect.succeed(() => entry(input.pointer, input.length)),
      );
      return yield* Schema.decodeUnknownEffect(PdfCoreValidationDataSchema)(
        decodeValidationData(bytes),
      ).pipe(
        Effect.mapError(
          malformedResult(
            operation,
            PdfCoreSchemaNameValue.validationData,
            "Invalid DSS evidence from the PDF core.",
          ),
        ),
      );
    });

    const prepareDocumentTimestamp = Effect.fn(PdfCoreOperationValue.prepareDocumentTimestamp)(
      function* (pdf: SigningInput) {
        const operation = PdfCoreOperationValue.prepareDocumentTimestamp;
        const entry = core.pdf_core_prepare_document_timestamp;
        const bytes = yield* signingCall(
          pdf,
          operation,
          entry === undefined
            ? undefined
            : (input) => Effect.succeed(() => entry(input.pointer, input.length)),
        );
        return yield* Schema.decodeUnknownEffect(PdfCorePreparedUpdateSchema)(
          decodePreparedUpdate(bytes),
        ).pipe(
          Effect.mapError(
            malformedResult(
              operation,
              PdfCoreSchemaNameValue.preparedSignature,
              "Invalid document timestamp preparation.",
            ),
          ),
        );
      },
    );

    const writeValidationUpdate = (
      pdf: SigningInput,
      operation: PdfCoreOperation,
      entry: typeof core.pdf_core_add_validation_data,
      bytes: Uint8Array,
    ) =>
      signingCall(
        pdf,
        operation,
        entry === undefined
          ? undefined
          : (input) =>
              copyIn(operation, bytes).pipe(
                Effect.map(
                  (payload) => () =>
                    entry(input.pointer, input.length, payload.pointer, payload.length),
                ),
              ),
      );

    const addValidationData = Effect.fn(PdfCoreOperationValue.addValidationData)(function* (
      pdf: SigningInput,
      input: PdfCoreValidationData,
    ) {
      const operation = PdfCoreOperationValue.addValidationData;
      const evidence = yield* Schema.decodeUnknownEffect(PdfCoreValidationDataSchema)(input).pipe(
        Effect.mapError(invalidOptions(operation)),
      );
      const size = [evidence.certificates, evidence.ocsp, evidence.crls].reduce(
        (total, entries) => total + entries.reduce((sum, entry) => sum + entry.byteLength + 4, 4),
        0,
      );
      if (size > 16 * 1024 * 1024)
        return yield* new PdfCoreError({
          code: PdfCoreErrorCodeValue.invalidOptions,
          operation,
          schemaName: PdfCoreSchemaNameValue.validationData,
          reason: "Validation data exceeds its payload size limit.",
        });
      return yield* writeValidationUpdate(
        pdf,
        operation,
        core.pdf_core_add_validation_data,
        encodeValidationData(evidence),
      );
    });

    const openSigningDocument = Effect.fn(PdfCoreOperationValue.openSigningDocument)(function* (
      parts: ReadonlyArray<Uint8Array>,
      spareBytes = 0,
    ) {
      const operation = PdfCoreOperationValue.openSigningDocument;
      const length = parts.reduce((sum, part) => sum + part.byteLength, 0);
      const spare = Number.isSafeInteger(spareBytes) && spareBytes > 0 ? spareBytes : 0;
      const allocation = yield* exclusive.withPermit(
        allocate(operation, length + spare).pipe(
          Effect.tap((allocated) =>
            Effect.sync(() => {
              let offset = allocated.pointer;
              for (const part of parts) {
                new Uint8Array(core.memory.buffer, offset, part.byteLength).set(part);
                offset += part.byteLength;
              }
            }),
          ),
          Effect.withSpan(
            "pdfCore.wasm.copyIn",
            {
              attributes: {
                "signature_kit.wasm.input_bytes": length,
                "signature_kit.pdf_core.operation": operation,
              },
            },
            { captureStackTrace: false },
          ),
        ),
      );
      const input = { pointer: allocation.pointer, length };
      const lock = yield* Semaphore.make(1);
      const closed = yield* Ref.make(false);
      yield* Effect.addFinalizer(() => lock.withPermit(Ref.set(closed, true)));
      const live = <A, E>(effect: Effect.Effect<A, E>) =>
        exclusive.withPermit(
          lock.withPermit(
            Effect.suspend<A, PdfCoreError | E, never>(() =>
              Ref.getUnsafe(closed)
                ? Effect.fail(
                    new PdfCoreError({ code: PdfCoreErrorCodeValue.documentClosed, operation }),
                  )
                : effect,
            ),
          ),
        );

      const resident: SigningInput = () => Effect.succeed(input);
      const digestUpdate = (hash: string, before: Uint8Array, after: Uint8Array) =>
        live(
          Effect.gen(function* () {
            const appendixBytes = before.byteLength + after.byteLength;
            if (appendixBytes > spare) return Option.none<Uint8Array>();
            const bytes = yield* Effect.sync(() => {
              const memory = new Uint8Array(core.memory.buffer);
              const appendixStart = input.pointer + input.length;
              memory.set(before, appendixStart);
              memory.set(after, appendixStart + before.byteLength);
              return new Uint8Array(
                core.memory.buffer,
                input.pointer,
                input.length + appendixBytes,
              );
            });
            return yield* Effect.tryPromise({
              try: () => crypto.subtle.digest(hash, bytes),
              catch: () =>
                new PdfCoreError({
                  code: PdfCoreErrorCodeValue.invalidOptions,
                  operation,
                  reason: "The digest algorithm is not supported by WebCrypto.",
                }),
            }).pipe(Effect.map((digest) => Option.some(new Uint8Array(digest))));
          }),
        );
      const withAppendix = <A, E>(
        appendix: Uint8Array,
        use: (session: PdfCoreSigningVerificationSession) => Effect.Effect<A, E>,
      ): Effect.Effect<Option.Option<A>, PdfCoreError | E> => {
        if (appendix.byteLength > spare) return Effect.succeedNone;
        return exclusive.withPermit(
          lock.withPermit(
            Effect.suspend((): Effect.Effect<Option.Option<A>, PdfCoreError | E> => {
              if (Ref.getUnsafe(closed)) {
                return Effect.fail(
                  new PdfCoreError({ code: PdfCoreErrorCodeValue.documentClosed, operation }),
                );
              }
              return Effect.gen(function* () {
                yield* Effect.sync(() =>
                  new Uint8Array(
                    core.memory.buffer,
                    input.pointer + input.length,
                    appendix.byteLength,
                  ).set(appendix),
                );
                const length = input.length + appendix.byteLength;
                const extended: SigningInput = () =>
                  Effect.succeed({ pointer: input.pointer, length });
                const result = yield* use({
                  signatures: (analysis) => signatures(extended, analysis),
                  changes: (from) => revisionChanges(extended, from),
                });
                return Option.some(result);
              });
            }),
          ),
        );
      };
      return {
        fields: live(signatureFields(resident)),
        addFields: (fields) => live(addSignatureFields(resident, fields)),
        findText: (options) => live(runFindText(resident, options)),
        prepare: (request, reserve) => live(prepareSignatureUpdate(resident, request, reserve)),
        digestUpdate,
        signatures: (analysis) => live(signatures(resident, analysis)),
        changes: (from) => live(revisionChanges(resident, from)),
        withAppendix,
        validationData: live(readValidationData(resident)),
        addValidationData: (input) => live(addValidationData(resident, input)),
        prepareDocumentTimestamp: live(prepareDocumentTimestamp(resident)),
        addDocumentTimestamp: (token) =>
          live(
            writeValidationUpdate(
              resident,
              PdfCoreOperationValue.addDocumentTimestamp,
              core.pdf_core_add_document_timestamp,
              token,
            ),
          ),
      } satisfies PdfCoreSigningSession;
    });

    const revisionComplete = Effect.fn(PdfCoreOperationValue.revision)(function* (
      pdf: Uint8Array,
      end: number,
    ) {
      if (!Number.isSafeInteger(end) || end <= 0 || end > pdf.byteLength || end > MAX_UINT32) {
        return false;
      }
      return yield* Effect.scoped(
        copyIn(PdfCoreOperationValue.revision, pdf).pipe(
          Effect.map(
            (input) => core.pdf_core_revision_complete(input.pointer, pdf.byteLength, end) === 1,
          ),
        ),
      );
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
          };
        });
        const annotationsAt = pagesAt + pageCount * DOCUMENT_PAGE_RECORD_BYTES;
        const urisAt = annotationsAt + annotationCount * DOCUMENT_ANNOTATION_RECORD_BYTES;
        let uriBytes = 0;
        const annotations = Array.from({ length: annotationCount }, (_, index) => {
          const at = annotationsAt + index * DOCUMENT_ANNOTATION_RECORD_BYTES;
          const annotationFlags = view.getUint32(at + 16, true);
          const slot = view.getUint32(at + 20, true);
          const first = view.getUint32(at + 24, true);
          const second = view.getUint32(at + 28, true);
          const uriOffset = view.getUint32(at + 64, true);
          const uriLength = view.getUint32(at + 68, true);
          uriBytes += uriLength;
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
      yield* Effect.annotateCurrentSpan("signature_kit.pdf.bytes", pdf.byteLength);
      const description = yield* Effect.scoped(
        Effect.gen(function* () {
          const input = yield* copyIn(operation, pdf);
          const pages = yield* allocate(
            operation,
            pageIndexes.length * Uint32Array.BYTES_PER_ELEMENT,
          );
          new Uint32Array(core.memory.buffer, pages.pointer, pageIndexes.length).set(pageIndexes);
          const prefixInput = yield* copyIn(operation, prefix);
          const block = yield* resultBlock(operation, () =>
            documentEntry(
              input.pointer,
              pdf.byteLength,
              options.annotationPages === undefined ? 0 : FLAG_PAGE_INDEXES,
              pages.pointer,
              pageIndexes.length,
              prefixInput.pointer,
              prefix.byteLength,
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
        ) | (options.objectStreams === true ? EDIT_OBJECT_STREAMS : 0),
      );
      writer.u32(operations.length);
      for (const value of operations) writeOperation(writer, value);
      const payload = writer.finish();
      yield* Effect.annotateCurrentSpan({
        "signature_kit.pdf.bytes": pdf.byteLength,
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
            editEntry(input.pointer, pdf.byteLength, ops.pointer, payload.byteLength),
          );
          return yield* payloadBytes(operation, block);
        }),
      );
      yield* Effect.annotateCurrentSpan("signature_kit.pdf.output_bytes", edited.byteLength);
      return edited;
    });

    const optimize = Effect.fn(PdfCoreOperationValue.optimize)(function* (
      pdf: Uint8Array,
      rawOptions: PdfCoreOptimizeOptions = {},
    ) {
      const operation = PdfCoreOperationValue.optimize;
      const options = yield* Schema.decodeUnknownEffect(PdfCoreOptimizeOptionsSchema)(
        rawOptions,
      ).pipe(Effect.mapError(invalidOptions(operation, PdfCoreSchemaNameValue.optimizeOptions)));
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
      writer.u32(2);
      writer.u32(flags);
      writer.u32(options.maxImageDpi ?? 0);
      writer.u32(options.jpegQuality ?? 0);
      const request = writer.finish();
      yield* Effect.annotateCurrentSpan({
        "signature_kit.pdf.bytes": pdf.byteLength,
        "signature_kit.pdf.optimize_flags": flags,
      });
      const optimizeEntry = yield* requireExport(
        operation,
        core.pdf_core_optimize,
        "The PDF core does not include optimization.",
      );
      const optimized = yield* Effect.scoped(
        Effect.gen(function* () {
          const input = yield* copyIn(operation, pdf);
          const requestInput = yield* copyIn(operation, request);
          const block = yield* resultBlock(operation, () =>
            optimizeEntry(input.pointer, pdf.byteLength, requestInput.pointer, request.byteLength),
          );
          return yield* payloadBytes(operation, block);
        }),
      );
      if (
        optimized.byteLength < OPTIMIZE_RESULT_HEADER ||
        new DataView(optimized.buffer, optimized.byteOffset, optimized.byteLength).getUint32(
          0,
          true,
        ) !== OPTIMIZE_RESULT_MAGIC
      ) {
        return yield* new PdfCoreError({
          code: PdfCoreErrorCodeValue.wasmLoadFailed,
          operation,
          reason: "The PDF core optimize result format is not supported by this package version.",
        });
      }
      const view = new DataView(optimized.buffer, optimized.byteOffset, optimized.byteLength);
      const u64 = (at: number): number =>
        view.getUint32(at, true) + view.getUint32(at + 4, true) * 0x1_0000_0000;
      const stats: PdfCoreOptimizeResult["stats"] = {
        duplicateBytesAfter: u64(8),
        duplicateBytesBefore: u64(16),
        duplicatesMerged: u64(24),
        embeddedFilesRemoved: u64(32),
        imageBytesAfter: u64(40),
        imageBytesBefore: u64(48),
        imagesDownsampled: u64(56),
        imagesSeen: u64(64),
        infoRemoved: u64(72),
        inputBytes: u64(80),
        javascriptRemoved: u64(88),
        metadataBytesBefore: u64(96),
        metadataEntriesRemoved: u64(104),
        objectsAfter: u64(112),
        objectsBefore: u64(120),
        objectsDropped: u64(128),
        outputBytes: u64(136),
        pieceInfoRemoved: u64(144),
        recompressedBytesAfter: u64(152),
        recompressedBytesBefore: u64(160),
        streamsRecompressed: u64(168),
        streamsSeen: u64(176),
        thumbnailsRemoved: u64(184),
        xmpMetadataRemoved: u64(192),
      };
      const bytes = optimized.slice(OPTIMIZE_RESULT_HEADER);
      yield* Effect.annotateCurrentSpan({
        "signature_kit.pdf.output_bytes": bytes.byteLength,
        "signature_kit.pdf.optimize_objects_dropped": stats.objectsDropped,
        "signature_kit.pdf.optimize_streams_recompressed": stats.streamsRecompressed,
      });
      return { bytes, stats };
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
        writer.u32(source.pdf.byteLength);
        const pages = source.pageIndexes;
        writer.u32(pages === undefined ? ALL_PAGES : pages.length);
        for (const page of pages ?? []) writer.u32(page);
      }
      const header = writer.finish();
      const total = sources.reduce((sum, source) => sum + source.pdf.byteLength, header.byteLength);
      const flags =
        (options.dropWidgets === true ? MERGE_DROP_WIDGETS : 0) |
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
          const view = new Uint8Array(core.memory.buffer, input.pointer, total);
          view.set(header);
          let offset = header.byteLength;
          for (const source of sources) {
            view.set(source.pdf, offset);
            offset += source.pdf.byteLength;
          }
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
        "signature_kit.pdf.bytes": pdf.byteLength,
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
            transformEntry(input.pointer, pdf.byteLength, ops.pointer, payload.byteLength),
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
        "signature_kit.pdf.bytes": pdf.byteLength,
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
            splitEntry(input.pointer, pdf.byteLength, ops.pointer, payload.byteLength),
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
            deflateEntry(input.pointer, data.byteLength),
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
          const input = yield* allocate(operation, sizes.byteLength);
          new Float64Array(core.memory.buffer, input.pointer, sizes.length).set(sizes);
          const block = yield* resultBlock(operation, () =>
            createEntry(input.pointer, sizes.length),
          );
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
            metricsEntry(input.pointer, name.byteLength),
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
      const unicode = new Uint16Array(256);
      const widths = new Uint16Array(256);
      for (let code = 0; code < 256; code += 1) {
        unicode[code] = view.getUint16(8 + code * 4, true);
        widths[code] = view.getUint16(10 + code * 4, true);
      }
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
          const block = yield* resultBlock(operation, () =>
            pngEntry(input.pointer, png.byteLength),
          );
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
          const pages = [];
          let cursor = base + RENDER_HEADER_BYTES;
          for (let index = 0; index < pageCount; index += 1) {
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
            pages.push({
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
            });
            cursor += view.getUint32(cursor + 48, true);
          }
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
        Effect.suspend(() => {
          const opened =
            lazyOpen(
              size,
              tuning.probeBytes ?? 64 * 1024,
              tuning.gapBytes ?? 32 * 1024,
              maxRoundBytes,
            ) >>> 0;
          return opened === 0
            ? Effect.fail(
                new PdfCoreError({
                  code: PdfCoreErrorCodeValue.limitExceeded,
                  operation,
                  reason: "This WebAssembly instance exhausted its lazy document handles.",
                }),
              )
            : Effect.succeed(opened);
        }),
        (opened) =>
          Ref.update(state, (current) => ({ ...current, closed: true, cachedBytes: 0 })).pipe(
            Effect.andThen(Effect.sync(() => lazyClose(opened))),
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
          bytesRead: current.bytesRead + bytes.byteLength,
        }));
        yield* ensureOpen;
        if (bytes.byteLength !== length) {
          return yield* new PdfCoreError({
            code: PdfCoreErrorCodeValue.rangeReadFailed,
            operation: PdfCoreOperationValue.readRange,
            reason: `Expected ${length} bytes at offset ${offset}, received ${bytes.byteLength}.`,
          });
        }
        return bytes;
      });

      const startRound = Ref.update(state, (current) => ({
        ...current,
        rounds: current.rounds + 1,
      }));
      const supply = Effect.fn("pdfCore.lazy.supply")(function* (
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
                  if (lazyFeed(handle, offset, input.pointer, length) !== 1) {
                    return yield* Effect.die("The PDF core rejected its own planned byte range.");
                  }
                }),
              ),
            { discard: true },
          ),
        );
      });

      const plan = Effect.fn("pdfCore.lazy.plan")(function* (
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
            const ranges = [];
            let previousEnd = 0;
            let totalBytes = 0;
            for (let cursor = RESULT_HEADER_BYTES + 4; cursor < result.length; cursor += 8) {
              const offset = view.getUint32(cursor, true);
              const length = view.getUint32(cursor + 4, true);
              if (length === 0 || offset < previousEnd || offset + length > size) {
                return yield* Effect.die(
                  "The PDF core returned overlapping or out-of-bounds ranges.",
                );
              }
              ranges.push({ offset, length });
              previousEnd = offset + length;
              totalBytes += length;
            }
            if (totalBytes > maxRoundBytes) {
              return yield* Effect.die("The lazy plan exceeds the round byte limit.");
            }
            return { status, ranges };
          }),
        );
      });

      const trim = Effect.suspend(() => {
        if (Ref.getUnsafe(state).closed) {
          return Effect.void;
        }
        const cachedBytes = lazyTrim(handle, maxCachedBytes) >>> 0;
        return Ref.update(state, (current) =>
          current.closed ? current : { ...current, cachedBytes },
        );
      });

      const read: BlockReader = (operation, entry, flags, indexes, decode, scale, runLazy) =>
        lock.withPermits(1)(
          Effect.scoped(
            Effect.gen(function* () {
              const profile =
                operation === PdfCoreOperationValue.text ||
                operation === PdfCoreOperationValue.tables ||
                operation === PdfCoreOperationValue.pageDiagnostics ||
                operation === PdfCoreOperationValue.render ||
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
              const pages = yield* allocate(
                operation,
                selection.length * Uint32Array.BYTES_PER_ELEMENT,
              );
              new Uint32Array(core.memory.buffer, pages.pointer, selection.length).set(selection);
              yield* Effect.annotateCurrentSpan({
                "signature_kit.pdf.bytes": size,
                "signature_kit.pdf.lazy": true,
                "signature_kit.pdf.requested_pages": indexes.length,
                ...(collectCopySizes ? { "signature_kit.wasm.input_bytes": pages.length } : {}),
              });
              let recovery = 0;
              let rounds = 0;
              while (true) {
                rounds += 1;
                if (rounds > 2 * maxLazyRounds) {
                  return yield* new PdfCoreError({
                    code: PdfCoreErrorCodeValue.limitExceeded,
                    operation,
                    reason: `The lazy PDF plan did not settle within ${2 * maxLazyRounds} rounds.`,
                  });
                }
                if (rounds > maxLazyRounds) {
                  recovery = FLAG_LAZY_RECOVER;
                }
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
                  yield* supply(next.ranges);
                  continue;
                }
                const decoded = yield* Effect.scoped(
                  Effect.gen(function* () {
                    yield* ensureOpen;
                    const pointer = fallback ? lazyFullBytes(handle) >>> 0 : 0;
                    if (fallback && pointer === 0) {
                      return yield* Effect.die("The PDF core did not retain its recovered input.");
                    }
                    const result = yield* resultBlock(
                      operation,
                      () =>
                        fallback
                          ? entry(pointer, size, readFlags, pages.pointer, selection.length)
                          : (runLazy?.(handle) ?? lazyRun(handle, profile, readFlags, scale ?? 1)),
                      closed,
                    );
                    const view = new DataView(result.memory, result.pointer, result.length);
                    if (!fallback && view.getUint32(4, true) === STATUS_OK) {
                      if (result.length === RESULT_HEADER_BYTES) {
                        return { recovery: FLAG_LAZY_RECOVER };
                      }
                      if (result.length === RESULT_HEADER_BYTES + 4) {
                        if (view.getUint32(RESULT_HEADER_BYTES, true) !== 1) {
                          return yield* Effect.die("The PDF core returned an invalid lazy retry.");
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
                recovery = decoded.recovery;
              }
            }),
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
        tables: (options?: PdfCoreTablesOptions) => runTables(read, options),
        pageDiagnostics: (options?: PdfCorePageDiagnosticsOptions) =>
          runPageDiagnostics(read, options),
        renderPages: (options?: PdfCoreRenderOptions) => runRenderPages(read, options),
        stats: Ref.get(state).pipe(Effect.map(({ closed: _closed, ...stats }) => stats)),
      };
    });

    const service: PdfCoreService = {
      openLazy,
      wasmMemoryBytes: () => Effect.sync(() => core.memory.buffer.byteLength),
      inspect,
      text: (pdf, options) => runText(full(pdf), options),
      book,
      bookPlan,
      bookPlanned,
      tables: (pdf, options) => runTables(full(pdf), options),
      pageDiagnostics: (pdf, options) => runPageDiagnostics(full(pdf), options),
      renderPages: (pdf, options) => runRenderPages(full(pdf), options),
      signatures: (pdf, analysis) => signatures(signingInput(pdf), analysis),
      signatureFields: (pdf) => signatureFields(signingInput(pdf)),
      prepareSignature,
      openSigningDocument,
      sha2,
      revisionChanges: (pdf, from) => revisionChanges(signingInput(pdf), from),
      revisionComplete,
      document,
      edit,
      optimize,
      merge,
      transform,
      split,
      deflate,
      create,
      fontMetrics,
      pngSize,
    };
    return service;
  }).pipe(Effect.withSpan(PdfCoreOperationValue.load));

export const pdfCoreLayer = (module: WebAssembly.Module): Layer.Layer<PdfCore, PdfCoreError> =>
  Layer.effect(PdfCore, makePdfCore(module));

export const pdfCoreModuleLayer: Layer.Layer<PdfCore, PdfCoreError, PdfCoreModule> = Layer.effect(
  PdfCore,
  Effect.gen(function* () {
    return yield* makePdfCore(yield* PdfCoreModule);
  }),
);

export const makeLazyPdfCore = (
  loadModule: Effect.Effect<WebAssembly.Module, PdfCoreError>,
): Effect.Effect<PdfCoreService, PdfCoreError> =>
  Effect.gen(function* () {
    const service = yield* Effect.cached(Effect.flatMap(loadModule, makePdfCore));
    const use = <A, E, R>(run: (core: PdfCoreService) => Effect.Effect<A, E, R>) =>
      Effect.flatMap(service, run);
    return {
      openLazy: (source, options) => use((core) => core.openLazy(source, options)),
      wasmMemoryBytes: () => use((core) => core.wasmMemoryBytes()),
      inspect: (pdf, options) => use((core) => core.inspect(pdf, options)),
      text: (pdf, options) => use((core) => core.text(pdf, options)),
      book: (pdf, range) => use((core) => core.book(pdf, range)),
      bookPlan: (pdf) => use((core) => core.bookPlan(pdf)),
      bookPlanned: (pdf, index, range) => use((core) => core.bookPlanned(pdf, index, range)),
      tables: (pdf, options) => use((core) => core.tables(pdf, options)),
      pageDiagnostics: (pdf, options) => use((core) => core.pageDiagnostics(pdf, options)),
      signatures: (pdf, analysis) => use((core) => core.signatures(pdf, analysis)),
      signatureFields: (pdf) => use((core) => core.signatureFields(pdf)),
      prepareSignature: (pdf, request) => use((core) => core.prepareSignature(pdf, request)),
      sha2: (...args) => use((core) => core.sha2(...args)),
      openSigningDocument: (parts, spareBytes) =>
        use((core) => core.openSigningDocument(parts, spareBytes)),
      revisionChanges: (pdf, fromRevisionEnd) =>
        use((core) => core.revisionChanges(pdf, fromRevisionEnd)),
      revisionComplete: (pdf, end) => use((core) => core.revisionComplete(pdf, end)),
      document: (pdf, options) => use((core) => core.document(pdf, options)),
      edit: (pdf, operations, options) => use((core) => core.edit(pdf, operations, options)),
      optimize: (pdf, options) => use((core) => core.optimize(pdf, options)),
      merge: (sources, options) => use((core) => core.merge(sources, options)),
      transform: (pdf, steps, options) => use((core) => core.transform(pdf, steps, options)),
      split: (pdf, plan, options) => use((core) => core.split(pdf, plan, options)),
      deflate: (data) => use((core) => core.deflate(data)),
      create: (options) => use((core) => core.create(options)),
      fontMetrics: (baseFont) => use((core) => core.fontMetrics(baseFont)),
      pngSize: (png) => use((core) => core.pngSize(png)),
      renderPages: (pdf, options) => use((core) => core.renderPages(pdf, options)),
    };
  });

export const pdfCoreLazyModuleLayer: Layer.Layer<PdfCore, PdfCoreError, PdfCoreModuleLoader> =
  Layer.effect(
    PdfCore,
    Effect.gen(function* () {
      return yield* makeLazyPdfCore(yield* PdfCoreModuleLoader);
    }),
  );
