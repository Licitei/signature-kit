import { byteParts, inputLength, inputView } from "../byte-input.js";
import type { zipCreateRequest, ZipCreateInputEntry } from "./zip.js";
import {
  Clock,
  Effect,
  Exit,
  Match,
  MutableRef,
  Option,
  RcRef,
  Ref,
  Schema,
  Scope,
  Semaphore,
  Tracer,
} from "effect";
import { WebCrypto } from "effect/crypto";
import type { A1Hash } from "../a1-certificate.js";
import { digestAlgorithm } from "../crypto/config.js";
import {
  PdfCoreError,
  PdfCoreErrorCodeValue,
  PdfCoreFindTextOptionsSchema,
  PdfCoreFindTextSchema,
  PdfCoreInspectionSchema,
  PdfCoreInspectOptionsSchema,
  PdfCoreOperationValue,
  PdfCoreSignatureFieldsSchema,
  PdfCoreValidationDataSchema,
  PdfCoreNewSignatureFieldsSchema,
  PdfCoreRevisionEndSchema,
  PdfCoreRevisionChangesSchema,
  PdfCorePreparedSignatureSchema,
  PdfCorePreparedUpdateSchema,
  PdfCorePrepareSignatureRequestSchema,
  PdfCoreSchemaNameValue,
  PdfCoreSignatureAnalysisSchema,
  PdfCoreSignatureFailureSchema,
  PdfCoreSignatureReportSchema,
  ZipErrorCodeSchema,
} from "./config.js";
import { maxUint32 } from "./integers.js";
import { makeWasmTrace, wasmTraceImports } from "./trace.js";
import type { PdfCoreExports, PdfSigningExports } from "./abi.js";
import type {
  ParsersError,
  PdfCoreValidationData,
  PdfCoreFindText,
  PdfCoreFindTextOptions,
  PdfCoreInspection,
  PdfCoreInspectOptions,
  PdfCoreOperation,
  PdfCoreSignatureFields,
  PdfCoreNewSignatureFields,
  PdfCoreRevisionChanges,
  PdfCorePreparedSignature,
  PdfCorePreparedUpdate,
  PdfCorePrepareSignatureRequest,
  PdfCoreSchemaName,
  PdfCoreSignatureAnalysis,
  PdfCoreSignatureReport,
  ZipCreateOptions,
  ZipErrorCode,
} from "./config.js";
import { sha2Plan } from "./hash.js";
import {
  decodePreparedSignature,
  decodePreparedUpdate,
  decodeRevisionChanges,
  decodeValidationData,
  encodeValidationData,
  decodeSignatureFields,
  encodePrepareSignature,
  encodeNewSignatureFields,
} from "./signing-payload.js";
import * as Traced from "../tracing.js";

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
  readonly addRubricFields: (
    fields: PdfCoreNewSignatureFields,
  ) => Effect.Effect<Uint8Array, PdfCoreError>;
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
    hash: A1Hash,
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

export type SigningPdfCoreService = {
  readonly sha2: (
    hash: A1Hash,
    checkpoint: Uint8Array | undefined,
    before: Uint8Array,
    after?: Uint8Array,
    finalize?: boolean,
  ) => Effect.Effect<Uint8Array<ArrayBuffer>, PdfCoreError>;
  readonly wasmMemoryBytes: () => Effect.Effect<number, PdfCoreError>;
  readonly inspect: (
    pdf: Uint8Array,
    options: PdfCoreInspectOptions,
  ) => Effect.Effect<PdfCoreInspection, PdfCoreError>;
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
  readonly zipCreate: (
    entries: ReadonlyArray<ZipCreateInputEntry>,
    options?: ZipCreateOptions,
  ) => Effect.Effect<Uint8Array<ArrayBuffer>, PdfCoreError>;
};

const sequence = <A>(
  count: number,
  start: number,
  read: (cursor: number) => readonly [A, number],
): { readonly items: Array<A>; readonly end: number } =>
  Array.from({ length: count }).reduce<{ readonly items: Array<A>; readonly end: number }>(
    (state) => {
      const [item, next] = read(state.end);
      state.items.push(item);
      return { items: state.items, end: next };
    },
    { items: [], end: start },
  );
const FLAG_TEXT = 1;

const FLAG_LINKS = 2;

export const FLAG_PAGE_INDEXES = 4;

const FLAG_RUNS = 32;

const FLAG_GRAPHICS = 512;

const FIND_CASE_INSENSITIVE_FLAG = 1;

const FIND_ACCENT_INSENSITIVE_FLAG = 2;

const FIND_OCCURRENCE_SHIFT = 8;

const FIND_TEXT_MAGIC = 0x5446_4450;

const FIND_TEXT_VERSION = 3;

const FIND_TEXT_PAGE_RECORD_BYTES = 88;

const FIND_TEXT_MATCH_HEADER_BYTES = 16;

export const STATUS_OK = 0;

export const STATUS_LIMIT_EXCEEDED = 3;

export const STATUS_PAGE_OUT_OF_RANGE = 12;

const MAGIC = 0x4346_4450;

const VERSION = 4;

export const RESULT_HEADER_BYTES = 8;

const PAGE_RECORD_BYTES = 80;

const LINK_RECORD_BYTES = 48;

const TEXT_PAGE_HEADER_BYTES = 16;

const TEXT_ITEM_FLOATS = 5;

const GRAPHICS_PAGE_HEADER_BYTES = 16;

const RULING_FLOATS = 5;

const IMAGE_FLOATS = 4;

const SIGNATURES_MAGIC = 0x4753_4450;

const SIGNATURES_VERSION = 2;

const isZipErrorCode = Schema.is(ZipErrorCodeSchema);

export const zipFailure =
  (operation: PdfCoreOperation) =>
  ({ code, reason }: ParsersError): PdfCoreError =>
    isZipErrorCode(code)
      ? new PdfCoreError({
          code: zipErrorPdfCode(code),
          operation,
          zipCode: code,
          ...(reason === undefined ? {} : { reason }),
        })
      : new PdfCoreError({
          code: PdfCoreErrorCodeValue.wasmLoadFailed,
          operation,
          reason: "The PDF core result format is not supported by this package version.",
        });

const zipErrorPdfCode = (zipCode: ZipErrorCode) =>
  Match.value(zipCode).pipe(
    Match.when(
      (code) =>
        code === "zip.LIMIT_EXCEEDED" ||
        code === "zip.COMPRESSION_RATIO_EXCEEDED" ||
        code === "zip.ARCHIVE_TOO_LARGE",
      () => PdfCoreErrorCodeValue.limitExceeded,
    ),
    Match.when(
      (code) =>
        code === "zip.UNSUPPORTED_COMPRESSION" ||
        code === "zip.UNSUPPORTED_FEATURE" ||
        code === "zip.ENCRYPTED_ENTRY",
      () => PdfCoreErrorCodeValue.unsupportedFeature,
    ),
    Match.orElse(() => PdfCoreErrorCodeValue.invalidOptions),
  );

const SIGNATURES_HEADER_BYTES = 24;

const SIGNATURE_RECORD_BYTES = 80;

const SIGNATURE_MODES = { scan: 0, dictionaries: 1, verification: 2 } satisfies Record<
  PdfCoreSignatureAnalysis,
  number
>;

export const utf8 = new TextDecoder();

export const utf8Encoder = new TextEncoder();

export const align8 = (value: number): number => (value + 7) & ~7;

export type Allocation = { readonly pointer: number; readonly length: number };

type SigningInput = (
  operation: PdfCoreOperation,
) => Effect.Effect<Allocation, PdfCoreError, Scope.Scope>;

export type ResultBlock = {
  readonly memory: ArrayBuffer;
  readonly pointer: number;
  readonly length: number;
};

export type Entry = (
  pdfPointer: number,
  pdfLength: number,
  flags: number,
  pagesPointer: number,
  pagesLength: number,
) => number;

export type BlockReader = <A>(
  operation: PdfCoreOperation,
  entry: Entry,
  flags: number,
  pageIndexes: ReadonlyArray<number>,
  decode: (block: ResultBlock) => Effect.Effect<A, PdfCoreError>,
  scale?: number,
  runLazy?: (handle: number) => number,
) => Effect.Effect<A, PdfCoreError>;

export type PooledPdfCoreInstance<S> = {
  readonly core: S;
  readonly trapped: MutableRef.MutableRef<boolean>;
  readonly retired: MutableRef.MutableRef<boolean>;
};

export const pooledPdfCoreInstance = <S>(
  make: (trapped: MutableRef.MutableRef<boolean>) => Effect.Effect<S, PdfCoreError>,
): Effect.Effect<PooledPdfCoreInstance<S>, PdfCoreError> =>
  Effect.suspend(() => {
    const trapped = MutableRef.make(false);
    return Effect.map(make(trapped), (core) => ({
      core,
      trapped,
      retired: MutableRef.make(false),
    }));
  });

export const livePdfCoreInstance = <S>(
  ref: RcRef.RcRef<PooledPdfCoreInstance<S>, PdfCoreError>,
): Effect.Effect<S, PdfCoreError, Scope.Scope> =>
  Effect.gen(function* () {
    const scope = yield* Scope.fork(yield* Effect.scope);
    const { core, trapped, retired } = yield* RcRef.get(ref).pipe(Scope.provide(scope));
    if (!MutableRef.get(trapped)) return core;
    yield* Effect.uninterruptible(
      Effect.suspend(() => {
        if (MutableRef.get(retired)) return Effect.yieldNow;
        MutableRef.set(retired, true);
        return RcRef.invalidate(ref);
      }),
    );
    yield* Scope.close(scope, Exit.void);
    return yield* livePdfCoreInstance(ref);
  });

export const makeSigningBindings = <
  Exports extends PdfSigningExports & Partial<Pick<PdfCoreExports, "pdf_core_add_rubric_fields">>,
>(
  module: WebAssembly.Module,
  exportsSchema: Schema.Decoder<Exports>,
  trapped: MutableRef.MutableRef<boolean> = MutableRef.make(false),
) =>
  Effect.gen(function* () {
    const collectCopySizes = (yield* Effect.tracer) !== Tracer.nativeTracer;
    const webCrypto = yield* WebCrypto.WebCrypto;
    const imports = wasmTraceImports(yield* Clock.Clock);

    const instance = yield* Effect.tryPromise({
      try: () => WebAssembly.instantiate(module, imports),
      catch: () =>
        new PdfCoreError({
          code: PdfCoreErrorCodeValue.wasmLoadFailed,
          operation: PdfCoreOperationValue.load,
          reason: "The PDF core WebAssembly module failed to instantiate.",
        }),
    }).pipe(Traced.withSpan("pdfCore.wasm.instantiate"));

    const core = yield* Schema.decodeUnknownEffect(exportsSchema)(instance.exports).pipe(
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
    const trace = makeWasmTrace(core);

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

    const ensureLive = (operation: PdfCoreOperation): Effect.Effect<void, PdfCoreError> =>
      Effect.suspend(() =>
        MutableRef.get(trapped)
          ? Effect.fail(
              new PdfCoreError({
                code: PdfCoreErrorCodeValue.documentClosed,
                operation,
                reason: "The PDF core instance trapped and was discarded.",
              }),
            )
          : Effect.void,
      );
    const wasmCall = <A>(
      operation: PdfCoreOperation,
      call: () => A,
    ): Effect.Effect<A, PdfCoreError> =>
      Effect.withFiber((fiber) => {
        if (MutableRef.get(trapped)) {
          return Effect.fail(
            new PdfCoreError({
              code: PdfCoreErrorCodeValue.documentClosed,
              operation,
              reason: "The PDF core instance trapped and was discarded.",
            }),
          );
        }
        const level = trace.level(fiber);
        MutableRef.set(trapped, true);
        const traced = trace.section(level, call);
        MutableRef.set(trapped, false);
        return trace.emit(traced);
      });
    const wasmRelease = (release: () => void): Effect.Effect<void> =>
      Effect.sync(() => {
        if (MutableRef.get(trapped)) return;
        MutableRef.set(trapped, true);
        release();
        MutableRef.set(trapped, false);
      });

    const allocate = (
      operation: PdfCoreOperation,
      length: number,
    ): Effect.Effect<Allocation, PdfCoreError, Scope.Scope> =>
      Effect.acquireRelease(
        wasmCall(operation, () => (length > maxUint32 ? 0 : core.sk_alloc(length) >>> 0)).pipe(
          Effect.filterOrFail(
            (pointer) => pointer !== 0,
            () =>
              new PdfCoreError({
                code: PdfCoreErrorCodeValue.limitExceeded,
                operation,
                reason: "The PDF core could not allocate memory for the document.",
              }),
          ),
          Effect.map((pointer) => ({ pointer, length })),
        ),
        (allocation) => wasmRelease(() => core.sk_free(allocation.pointer, allocation.length)),
      );

    const inputChanged = (operation: PdfCoreOperation) =>
      new PdfCoreError({
        code: PdfCoreErrorCodeValue.invalidOptions,
        operation,
        reason: "The input size changed during serialization.",
      });

    const writeInput = (operation: PdfCoreOperation, write: () => boolean) =>
      Effect.try({ try: write, catch: () => inputChanged(operation) }).pipe(
        Effect.filterOrFail(
          (complete) => complete,
          () => inputChanged(operation),
        ),
      );

    const copyPages = Effect.fnUntraced(function* (
      operation: PdfCoreOperation,
      indexes: readonly number[],
    ) {
      const count = indexes.length;
      const pages = yield* allocate(operation, count * Uint32Array.BYTES_PER_ELEMENT);
      if (indexes.length !== count) return yield* inputChanged(operation);
      const target = new Uint32Array(core.memory.buffer, pages.pointer, count);
      const values = indexes.slice(0, count);
      if (values.length !== count || values.some((page) => page === undefined)) {
        return yield* inputChanged(operation);
      }
      target.set(values);
      return { ...pages, count };
    });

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
            "signature_kit.pdf.bytes": inputLength(pdf),
            "signature_kit.pdf.requested_pages": pageIndexes.length,
            ...(collectCopySizes
              ? {
                  "signature_kit.wasm.input_bytes":
                    pageIndexes.length * Uint32Array.BYTES_PER_ELEMENT,
                }
              : {}),
          });
          const input = yield* copyIn(operation, pdf);
          const pages = yield* copyPages(operation, pageIndexes);
          const result = yield* resultBlock(operation, () =>
            entry(input.pointer, input.length, flags, pages.pointer, pages.count),
          );
          return yield* decodeResult(result, decode);
        }),
      );

    const decodeResult = <A, E>(
      block: ResultBlock,
      decode: (block: ResultBlock) => Effect.Effect<A, E>,
    ): Effect.Effect<A, E> =>
      decode(block).pipe(
        Traced.withSpan(
          "pdfCore.wasm.decode",
          { attributes: { "signature_kit.wasm.result_bytes": block.length } },
          { captureStackTrace: false },
        ),
      );

    const copyIn = (
      operation: PdfCoreOperation,
      bytes: Uint8Array,
    ): Effect.Effect<Allocation, PdfCoreError, Scope.Scope> =>
      allocate(operation, inputLength(bytes)).pipe(
        Effect.tap((allocation) =>
          writeInput(operation, () => {
            if (inputLength(bytes) !== allocation.length) return false;
            new Uint8Array(core.memory.buffer, allocation.pointer, allocation.length).set(
              inputView(bytes),
            );
            return true;
          }),
        ),
        Traced.withSpan(
          "pdfCore.wasm.copyIn",
          {
            attributes: {
              "signature_kit.wasm.input_bytes": inputLength(bytes),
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
          return blocked === undefined
            ? wasmCall(operation, () => call() >>> 0)
            : Effect.fail(blocked);
        }).pipe(
          Effect.flatMap((pointer) => {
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
          }),
          Traced.withSpan(
            "pdfCore.wasm.run",
            { attributes: { "signature_kit.pdf_core.operation": operation } },
            { captureStackTrace: false },
          ),
        ),
        (block) => wasmRelease(() => core.sk_free(block.pointer, block.length)),
      ).pipe(
        Effect.map((block) => ({
          memory: core.memory.buffer,
          pointer: block.pointer,
          length: block.length,
        })),
      );

    const copyOut = (operation: PdfCoreOperation, start: number, length: number) =>
      Effect.sync(() => new Uint8Array(core.memory.buffer, start, length).slice()).pipe(
        Traced.withSpan(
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
      const copy = copyOut(operation, start, length);
      return reserve === undefined
        ? copy
        : reserve(new Uint8Array(block.memory, start, length)).pipe(Effect.andThen(copy));
    };

    const sha2: SigningPdfCoreService["sha2"] = (
      hash,
      checkpoint,
      before,
      after,
      finalize = true,
    ) =>
      exclusive.withPermit(
        Effect.scoped(
          Effect.gen(function* () {
            const operation = PdfCoreOperationValue.sha2;
            const plan = yield* sha2Plan(hash, checkpoint, before, after, finalize);
            const { pointer, length } = yield* allocate(operation, plan.allocationBytes);
            const buffer = new Uint8Array(core.memory.buffer, pointer, length);
            yield* writeInput(operation, () => plan.write(buffer));
            const success = yield* wasmCall(operation, () =>
              core.pdf_core_sha2(plan.wide, pointer, pointer + plan.stateBytes, plan.compressed),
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
            userUnit: view.getFloat64(at + 72, true),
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

        const { items: text, end: textEnd } = sequence(textCount, textStart, (cursor) => {
          const itemCount = view.getUint32(cursor + 4, true);
          const textLength = view.getUint32(cursor + 8, true);
          const rectsAt = cursor + TEXT_PAGE_HEADER_BYTES;
          const offsetsAt = rectsAt + itemCount * TEXT_ITEM_FLOATS * Float64Array.BYTES_PER_ELEMENT;
          const stylesAt = align8(offsetsAt + (itemCount + 1) * Uint32Array.BYTES_PER_ELEMENT);
          const blobAt = align8(stylesAt + itemCount);
          const page = {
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
          };
          return [page, align8(blobAt + textLength)] as const;
        });

        const graphicsCount = textEnd < block.length ? view.getUint32(textEnd, true) : 0;
        const floats = (at: number, length: number) =>
          new Float64Array(block.memory, block.pointer + at, length).slice();
        const { items: graphics } = sequence(graphicsCount, textEnd + 8, (cursor) => {
          const rulingCount = view.getUint32(cursor + 4, true);
          const imageCount = view.getUint32(cursor + 8, true);
          const rulingsAt = cursor + GRAPHICS_PAGE_HEADER_BYTES;
          const imagesAt = rulingsAt + rulingCount * RULING_FLOATS * Float64Array.BYTES_PER_ELEMENT;
          const page = {
            pageIndex: view.getUint32(cursor, true),
            rulings: floats(rulingsAt, rulingCount * RULING_FLOATS),
            images: floats(imagesAt, imageCount * IMAGE_FLOATS),
          };
          return [
            page,
            imagesAt + imageCount * IMAGE_FLOATS * Float64Array.BYTES_PER_ELEMENT,
          ] as const;
        });

        return yield* Schema.decodeUnknownEffect(PdfCoreInspectionSchema)({
          pages,
          links,
          text,
          graphics,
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

    const runInspect = Effect.fn(PdfCoreOperationValue.inspect)(function* (
      read: BlockReader,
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
        (options.graphics === true ? FLAG_GRAPHICS : 0) |
        (options.pageIndexes === undefined ? 0 : FLAG_PAGE_INDEXES);
      const inspection = yield* read(
        PdfCoreOperationValue.inspect,
        core.pdf_core_inspect,
        flags,
        pageIndexes,
        decodeBlock,
      );
      yield* Effect.annotateCurrentSpan("signature_kit.pdf.page_count", inspection.pages.length);
      return inspection;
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
            userUnit: view.getFloat64(at + 80, true),
          };
        });
        const { items: matches } = sequence(matchCount, matchesStart, (cursor) => {
          const pageIndex = view.getUint32(cursor, true);
          const quadCount = view.getUint32(cursor + 4, true);
          const quads = Array.from({ length: quadCount }, (_, quadIndex) =>
            box(cursor + FIND_TEXT_MATCH_HEADER_BYTES + quadIndex * 32),
          );
          const length = view.getUint32(cursor + 8, true);
          const at = cursor + FIND_TEXT_MATCH_HEADER_BYTES + quadCount * 32;
          const text = utf8.decode(new Uint8Array(block.memory, block.pointer + at, length));
          return [{ pageIndex, quads, text }, align8(at + length)] as const;
        });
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
      read: BlockReader,
      rawOptions: PdfCoreFindTextOptions,
      sparse?: (
        handle: number,
        flags: number,
        pointer: number,
        length: number,
        index: number,
      ) => number,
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
          const query = yield* copyIn(operation, utf8Encoder.encode(options.query));
          const pageIndexes = options.pageIndexes ?? [];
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
          return yield* read(
            operation,
            (ptr, len, _flags, pages, count) =>
              entry(ptr, len, flags, pages, count, query.pointer, query.length, index),
            flags & FLAG_PAGE_INDEXES,
            pageIndexes,
            decodeFindTextBlock,
            undefined,
            sparse === undefined
              ? undefined
              : (handle) => sparse(handle, flags, query.pointer, query.length, index),
          );
        }),
      );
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
              code: PdfCoreErrorCodeValue.wasmLoadFailed,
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

    const addFields = Effect.fn(function* (
      pdf: SigningInput,
      input: PdfCoreNewSignatureFields,
      operation: "pdfCore.addSignatureFields" | "pdfCore.addRubricFields",
    ) {
      const fields = yield* Schema.decodeUnknownEffect(PdfCoreNewSignatureFieldsSchema)(input).pipe(
        Effect.mapError(invalidOptions(operation)),
      );
      const entry =
        operation === PdfCoreOperationValue.addSignatureFields
          ? core.pdf_core_add_signature_fields
          : core.pdf_core_add_rubric_fields;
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
        (total, entries) => total + entries.reduce((sum, entry) => sum + inputLength(entry) + 4, 4),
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
      const { totalLength: length, write } = byteParts(parts);
      const spare = Number.isSafeInteger(spareBytes) && spareBytes > 0 ? spareBytes : 0;
      const allocation = yield* exclusive.withPermit(
        Effect.acquireRelease(
          wasmCall(operation, () =>
            length + spare > maxUint32 ? 0 : core.pdf_core_signing_open(length, spare) >>> 0,
          ),
          (handle) => wasmRelease(() => core.pdf_core_signing_close(handle)),
        ).pipe(
          Effect.filterOrFail(
            (handle) => handle !== 0,
            () => new PdfCoreError({ code: PdfCoreErrorCodeValue.limitExceeded, operation }),
          ),
          Effect.flatMap((handle) =>
            wasmCall(operation, () => ({
              handle,
              pointer: core.pdf_core_signing_buffer(handle) >>> 0,
            })),
          ),
          Effect.tap((allocated) =>
            writeInput(operation, () =>
              write(new Uint8Array(core.memory.buffer, allocated.pointer, length)),
            ),
          ),
          Traced.withSpan(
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
      const live = <A, E>(attempted: PdfCoreOperation, effect: Effect.Effect<A, E>) =>
        exclusive.withPermit(
          lock.withPermit(
            Effect.suspend<A, PdfCoreError | E, never>(() =>
              Ref.getUnsafe(closed)
                ? Effect.fail(
                    new PdfCoreError({ code: PdfCoreErrorCodeValue.documentClosed, operation }),
                  )
                : Effect.andThen(ensureLive(attempted), effect),
            ),
          ),
        );

      const residentRead: BlockReader = (operation, entry, flags, indexes, decode) =>
        Effect.scoped(
          Effect.gen(function* () {
            const pages = yield* copyPages(operation, indexes);
            const block = yield* resultBlock(operation, () =>
              entry(input.pointer, length, flags, pages.pointer, pages.count),
            );
            return yield* decodeResult(block, decode);
          }),
        );
      const resident: SigningInput = () =>
        Effect.succeed({ pointer: 0, length: allocation.handle });
      const digestUpdate = (hash: A1Hash, before: Uint8Array, after: Uint8Array) =>
        live(
          PdfCoreOperationValue.sha2,
          Effect.gen(function* () {
            const { totalLength, write } = byteParts([before, after]);
            if (totalLength > spare) return Option.none<Uint8Array>();
            yield* writeInput(operation, () =>
              write(new Uint8Array(core.memory.buffer, input.pointer + input.length, totalLength)),
            );
            const bytes = new Uint8Array(
              core.memory.buffer,
              input.pointer,
              input.length + totalLength,
            );
            return yield* Effect.tryPromise({
              try: () => webCrypto.subtle.digest(digestAlgorithm(hash).name, bytes),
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
        const { totalLength, write } = byteParts([appendix]);
        return exclusive.withPermit(
          lock.withPermit(
            Effect.suspend((): Effect.Effect<Option.Option<A>, PdfCoreError | E> => {
              if (Ref.getUnsafe(closed)) {
                return Effect.fail(
                  new PdfCoreError({ code: PdfCoreErrorCodeValue.documentClosed, operation }),
                );
              }
              return Effect.gen(function* () {
                yield* ensureLive(PdfCoreOperationValue.signatures);
                if (totalLength > spare) return Option.none<A>();
                yield* writeInput(operation, () =>
                  write(
                    new Uint8Array(core.memory.buffer, input.pointer + input.length, totalLength),
                  ),
                );
                return yield* Effect.acquireUseRelease(
                  wasmCall(
                    PdfCoreOperationValue.signatures,
                    () => core.pdf_core_signing_extend(allocation.handle, totalLength) >>> 0,
                  ),
                  (handle) => {
                    if (handle === 0) return Effect.succeedNone;
                    const extended: SigningInput = () =>
                      Effect.succeed({ pointer: 0, length: handle });
                    return use({
                      signatures: (analysis) => signatures(extended, analysis),
                      changes: (from) => revisionChanges(extended, from),
                    }).pipe(Effect.asSome);
                  },
                  (handle) => wasmRelease(() => core.pdf_core_signing_close(handle)),
                );
              });
            }),
          ),
        );
      };
      return {
        fields: live(PdfCoreOperationValue.signatureFields, signatureFields(resident)),
        addFields: (fields) =>
          live(
            PdfCoreOperationValue.addSignatureFields,
            addFields(resident, fields, PdfCoreOperationValue.addSignatureFields),
          ),
        addRubricFields: (fields) =>
          live(
            PdfCoreOperationValue.addRubricFields,
            addFields(resident, fields, PdfCoreOperationValue.addRubricFields),
          ),
        findText: (options) =>
          live(PdfCoreOperationValue.findText, runFindText(residentRead, options)),
        prepare: (request, reserve) =>
          live(
            PdfCoreOperationValue.prepareSignature,
            prepareSignatureUpdate(resident, request, reserve),
          ),
        digestUpdate,
        signatures: (analysis) =>
          live(PdfCoreOperationValue.signatures, signatures(resident, analysis)),
        changes: (from) =>
          live(PdfCoreOperationValue.revisionChanges, revisionChanges(resident, from)),
        withAppendix,
        validationData: live(
          PdfCoreOperationValue.readValidationData,
          readValidationData(resident),
        ),
        addValidationData: (input) =>
          live(PdfCoreOperationValue.addValidationData, addValidationData(resident, input)),
        prepareDocumentTimestamp: live(
          PdfCoreOperationValue.prepareDocumentTimestamp,
          prepareDocumentTimestamp(resident),
        ),
        addDocumentTimestamp: (token) =>
          live(
            PdfCoreOperationValue.addDocumentTimestamp,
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
      if (!Number.isSafeInteger(end) || end <= 0 || end > inputLength(pdf) || end > maxUint32) {
        return false;
      }
      return yield* Effect.scoped(
        copyIn(PdfCoreOperationValue.revision, pdf).pipe(
          Effect.flatMap((input) =>
            wasmCall(
              PdfCoreOperationValue.revision,
              () => core.pdf_core_revision_complete(input.pointer, input.length, end) === 1,
            ),
          ),
        ),
      );
    });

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
            return yield* decodeResult(block, (result) => {
              const resultView = new DataView(result.memory, result.pointer, result.length);
              if (resultView.getUint32(4, true) !== STATUS_OK) return failStatus(operation, result);
              return decode(
                new Uint8Array(
                  result.memory,
                  result.pointer + RESULT_HEADER_BYTES,
                  result.length - RESULT_HEADER_BYTES,
                ),
              ).pipe(Effect.mapError(zipFailure(operation)));
            });
          }),
        ),
      );

    const service: Omit<SigningPdfCoreService, "zipCreate"> = {
      wasmMemoryBytes: () => Effect.sync(() => core.memory.buffer.byteLength),
      inspect: (pdf, options) =>
        runInspect(
          (operation, entry, flags, indexes, decode) =>
            readBlock(operation, entry, pdf, flags, indexes, decode),
          options,
        ),
      signatures: (pdf, analysis) => signatures(signingInput(pdf), analysis),
      signatureFields: (pdf) => signatureFields(signingInput(pdf)),
      prepareSignature,
      openSigningDocument,
      sha2,
      revisionChanges: (pdf, from) => revisionChanges(signingInput(pdf), from),
      revisionComplete,
    };
    return {
      service,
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
    };
  }).pipe(Traced.withSpan(PdfCoreOperationValue.load));
