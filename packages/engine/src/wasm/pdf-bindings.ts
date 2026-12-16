import { byteParts, inputLength, inputView } from "../byte-input.js";
import { Cursor } from "../cursor.js";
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
  PDF_CORE_MAX_PDF_BYTES,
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
import { makeWasmHost } from "./host.js";
import type { WasmHost } from "./host.js";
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
import { ResultReader, align8 } from "./result-reader.js";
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
): { readonly items: Array<A>; readonly end: number } => {
  const cursor = new Cursor(start);
  const items = Array.from({ length: count }, () => {
    const [item, next] = read(cursor.position);
    cursor.moveTo(next);
    return item;
  });
  return { items, end: cursor.position };
};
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

const STATUS_LIMIT_EXCEEDED = 3;

const STATUS_PAGE_OUT_OF_RANGE = 12;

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
      : new PdfCoreError({ code: PdfCoreErrorCodeValue.invalidResult, operation });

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

export type Allocation = { readonly pointer: number; readonly length: number };

type SigningInput = (
  operation: PdfCoreOperation,
) => Effect.Effect<Allocation, PdfCoreError, Scope.Scope>;

export type ResultBlock = {
  readonly pointer: number;
  readonly length: number;
};

export type ResultDecoder<A, E = PdfCoreError> = (reader: ResultReader) => Effect.Effect<A, E>;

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
  decode: ResultDecoder<A>,
  scale?: number,
  runLazy?: (handle: number) => number,
) => Effect.Effect<A, PdfCoreError>;

export type PooledPdfCoreInstance<S> = {
  readonly core: S;
  readonly host: WasmHost;
  readonly retired: MutableRef.MutableRef<boolean>;
};

export const pooledPdfCoreInstance = <S>(
  make: (host: WasmHost) => Effect.Effect<S, PdfCoreError>,
): Effect.Effect<PooledPdfCoreInstance<S>, PdfCoreError> =>
  Effect.suspend(() => {
    const host = makeWasmHost();
    return Effect.map(make(host), (core) => ({
      core,
      host,
      retired: MutableRef.make(false),
    }));
  });

const borrowLive = <S>(
  ref: RcRef.RcRef<PooledPdfCoreInstance<S>, PdfCoreError>,
  owner: Scope.Scope,
): Effect.Effect<S, PdfCoreError> =>
  Effect.gen(function* () {
    const attempt = yield* Scope.fork(owner);
    const { core, host, retired } = yield* RcRef.get(ref).pipe(Scope.provide(attempt));
    if (!host.poisoned()) return core;
    yield* Effect.uninterruptible(
      Effect.suspend(() => {
        if (MutableRef.get(retired)) return Effect.yieldNow;
        MutableRef.set(retired, true);
        return RcRef.invalidate(ref);
      }),
    );
    yield* Scope.close(attempt, Exit.void);
    return yield* borrowLive(ref, owner);
  });

export const livePdfCoreInstance = <S, A, E, R>(
  ref: RcRef.RcRef<PooledPdfCoreInstance<S>, PdfCoreError>,
  use: (core: S) => Effect.Effect<A, E, R>,
): Effect.Effect<A, PdfCoreError | E, Scope.Scope | Exclude<R, Scope.Scope>> =>
  Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const child = yield* Scope.fork(yield* Effect.scope);
      return yield* restore(
        borrowLive(ref, child).pipe(Effect.flatMap(use), Scope.provide(child)),
      ).pipe(
        Effect.onExit((exit) => (Exit.isSuccess(exit) ? Effect.void : Scope.close(child, exit))),
      );
    }),
  );

export const makeSigningBindings = <
  Exports extends PdfSigningExports & Partial<Pick<PdfCoreExports, "pdf_core_add_rubric_fields">>,
>(
  module: WebAssembly.Module,
  exportsSchema: Schema.Decoder<Exports>,
  host: WasmHost = makeWasmHost(),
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
    const trace = makeWasmTrace(core, host);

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
        host.poisoned()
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
        const level = trace.level(fiber);
        const entered = host.enter(() => trace.section(level, call));
        return Option.isSome(entered)
          ? trace.emit(entered.value)
          : Effect.fail(
              new PdfCoreError({
                code: PdfCoreErrorCodeValue.documentClosed,
                operation,
                reason: "The PDF core instance trapped and was discarded.",
              }),
            );
      });
    const wasmRelease = (release: () => void): Effect.Effect<void> =>
      Effect.sync(() => host.release(release));

    const allocate = (
      operation: PdfCoreOperation,
      length: number,
    ): Effect.Effect<Allocation, PdfCoreError, Scope.Scope> =>
      Effect.acquireRelease(
        (length > maxUint32
          ? Effect.fail(
              new PdfCoreError({
                code: PdfCoreErrorCodeValue.limitExceeded,
                operation,
                reason: "The PDF core input exceeds the 32-bit size limit.",
              }),
            )
          : wasmCall(operation, () => core.sk_alloc(length) >>> 0)
        ).pipe(
          Effect.filterOrFail(
            (pointer) => pointer !== 0,
            () =>
              new PdfCoreError({
                code: PdfCoreErrorCodeValue.memoryExhausted,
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
      const values = indexes.slice(0, count);
      yield* writeInput(operation, () => {
        if (values.length !== count || values.some((page) => page === undefined)) return false;
        new Uint32Array(core.memory.buffer, pages.pointer, count).set(values);
        return true;
      });
      return { ...pages, count };
    });

    const readBlock = <A>(
      operation: PdfCoreOperation,
      entry: Entry,
      pdf: Uint8Array,
      flags: number,
      pageIndexes: ReadonlyArray<number>,
      decode: ResultDecoder<A>,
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
          return yield* decodeResult(operation, result, decode);
        }),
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

    const invalidResult = (operation: PdfCoreOperation): PdfCoreError =>
      new PdfCoreError({ code: PdfCoreErrorCodeValue.invalidResult, operation });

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
                  code: PdfCoreErrorCodeValue.memoryExhausted,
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
              ? Effect.fail(invalidResult(operation))
              : Effect.succeed({ pointer, length });
          }),
          Traced.withSpan(
            "pdfCore.wasm.run",
            { attributes: { "signature_kit.pdf_core.operation": operation } },
            { captureStackTrace: false },
          ),
        ),
        (block) => wasmRelease(() => core.sk_free(block.pointer, block.length)),
      );

    const decodeResult = <A, E>(
      operation: PdfCoreOperation,
      block: ResultBlock,
      decode: ResultDecoder<A, E>,
    ): Effect.Effect<A, PdfCoreError | E> =>
      Effect.suspend((): Effect.Effect<A, PdfCoreError | E> => {
        const reader = new ResultReader(core.memory.buffer, block.pointer, block.length);
        if (reader.u32(4) !== STATUS_OK) return Effect.fail(failStatus(operation, reader));
        const decoded = decode(reader);
        return reader.valid ? decoded : Effect.fail(invalidResult(operation));
      }).pipe(
        Traced.withSpan(
          "pdfCore.wasm.decode",
          { attributes: { "signature_kit.wasm.result_bytes": block.length } },
          { captureStackTrace: false },
        ),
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
      reserve?: (payload: Uint8Array) => Effect.Effect<void, E>,
    ): Effect.Effect<Uint8Array<ArrayBuffer>, PdfCoreError | E> =>
      decodeResult(operation, block, (reader) => {
        const length = reader.length - RESULT_HEADER_BYTES;
        const copy = copyOut(operation, block.pointer + RESULT_HEADER_BYTES, length);
        return reserve === undefined
          ? copy
          : reserve(reader.transient(RESULT_HEADER_BYTES, length)).pipe(Effect.andThen(copy));
      });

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
            yield* writeInput(operation, () =>
              plan.write(new Uint8Array(core.memory.buffer, pointer, length)),
            );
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
            return plan.read(new Uint8Array(core.memory.buffer, pointer, length));
          }),
        ),
      );

    const failStatus = (operation: PdfCoreOperation, reader: ResultReader): PdfCoreError => {
      const status = reader.u32(4);
      const reason = reader.text(RESULT_HEADER_BYTES, reader.length - RESULT_HEADER_BYTES);
      return Match.value(status).pipe(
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
              code: PdfCoreErrorCodeValue.invalidResult,
              operation,
              status,
            }),
        ),
      );
    };

    const decodeInspection: ResultDecoder<PdfCoreInspection> = (reader) => {
      const operation = PdfCoreOperationValue.inspect;
      const base = RESULT_HEADER_BYTES;
      if (!reader.header(base, MAGIC, VERSION)) return Effect.fail(invalidResult(operation));
      const pageCount = reader.u32(base + 8);
      const linkCount = reader.u32(base + 12);
      const textCount = reader.u32(base + 16);
      const pagesStart = base + reader.u32(base + 20);
      const linksStart = base + reader.u32(base + 24);
      const textStart = base + reader.u32(base + 28);

      const pages = Array.from(
        { length: reader.count(pageCount, PAGE_RECORD_BYTES, pagesStart) },
        (_, index) => {
          const at = pagesStart + index * PAGE_RECORD_BYTES;
          return {
            mediaBox: reader.box(at),
            cropBox: reader.box(at + 32),
            rotate: reader.i32(at + 64),
            userUnit: reader.f64(at + 72),
          };
        },
      );

      const uriStart = linksStart + linkCount * LINK_RECORD_BYTES;
      const links = Array.from(
        { length: reader.count(linkCount, LINK_RECORD_BYTES, linksStart) },
        (_, index) => {
          const at = linksStart + index * LINK_RECORD_BYTES;
          return {
            rect: reader.box(at),
            pageIndex: reader.u32(at + 32),
            uri: reader.text(uriStart + reader.u32(at + 36), reader.u32(at + 40)),
          };
        },
      );

      const { items: text, end: textEnd } = sequence(
        reader.count(textCount, TEXT_PAGE_HEADER_BYTES, textStart),
        textStart,
        (cursor) => {
          const itemCount = reader.u32(cursor + 4);
          const textLength = reader.u32(cursor + 8);
          const rectsAt = cursor + TEXT_PAGE_HEADER_BYTES;
          const offsetsAt = rectsAt + itemCount * TEXT_ITEM_FLOATS * Float64Array.BYTES_PER_ELEMENT;
          const stylesAt = align8(offsetsAt + (itemCount + 1) * Uint32Array.BYTES_PER_ELEMENT);
          const blobAt = align8(stylesAt + itemCount);
          const page = {
            pageIndex: reader.u32(cursor),
            rects: reader.f64s(rectsAt, itemCount * TEXT_ITEM_FLOATS),
            offsets: reader.u32s(offsetsAt, itemCount + 1),
            styles: reader.copy(stylesAt, itemCount),
            text: reader.text(blobAt, textLength),
          };
          return [page, align8(blobAt + textLength)] as const;
        },
      );

      const graphicsStart = textEnd + 8;
      const graphicsCount = textEnd < reader.length ? reader.u32(textEnd) : 0;
      const { items: graphics } = sequence(
        reader.count(graphicsCount, GRAPHICS_PAGE_HEADER_BYTES, graphicsStart),
        graphicsStart,
        (cursor) => {
          const rulingCount = reader.u32(cursor + 4);
          const imageCount = reader.u32(cursor + 8);
          const rulingsAt = cursor + GRAPHICS_PAGE_HEADER_BYTES;
          const imagesAt = rulingsAt + rulingCount * RULING_FLOATS * Float64Array.BYTES_PER_ELEMENT;
          const page = {
            pageIndex: reader.u32(cursor),
            rulings: reader.f64s(rulingsAt, rulingCount * RULING_FLOATS),
            images: reader.f64s(imagesAt, imageCount * IMAGE_FLOATS),
          };
          return [
            page,
            imagesAt + imageCount * IMAGE_FLOATS * Float64Array.BYTES_PER_ELEMENT,
          ] as const;
        },
      );

      return Schema.decodeUnknownEffect(PdfCoreInspectionSchema)({
        pages,
        links,
        text,
        graphics,
      }).pipe(Effect.mapError(malformedResult(operation, PdfCoreSchemaNameValue.inspection)));
    };

    const runInspect = Effect.fn(function* (read: BlockReader, rawOptions: PdfCoreInspectOptions) {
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
        decodeInspection,
      );
      yield* Effect.annotateCurrentSpan("signature_kit.pdf.page_count", inspection.pages.length);
      return inspection;
    }, Traced.withSpan(PdfCoreOperationValue.inspect));

    const decodeFindText: ResultDecoder<PdfCoreFindText> = (reader) => {
      const operation = PdfCoreOperationValue.findText;
      const base = RESULT_HEADER_BYTES;
      if (!reader.header(base, FIND_TEXT_MAGIC, FIND_TEXT_VERSION)) {
        return Effect.fail(invalidResult(operation));
      }
      const pageCount = reader.u32(base + 8);
      const matchCount = reader.u32(base + 12);
      const searchPageCount = reader.u32(base + 16);
      const pagesStart = base + reader.u32(base + 20);
      const matchesStart = base + reader.u32(base + 24);
      const pages = Array.from(
        { length: reader.count(searchPageCount, FIND_TEXT_PAGE_RECORD_BYTES, pagesStart) },
        (_, index) => {
          const at = pagesStart + index * FIND_TEXT_PAGE_RECORD_BYTES;
          return {
            pageIndex: reader.u32(at),
            mediaBox: reader.box(at + 8),
            cropBox: reader.box(at + 40),
            rotate: reader.i32(at + 72),
            userUnit: reader.f64(at + 80),
          };
        },
      );
      const { items: matches } = sequence(
        reader.count(matchCount, FIND_TEXT_MATCH_HEADER_BYTES, matchesStart),
        matchesStart,
        (cursor) => {
          const pageIndex = reader.u32(cursor);
          const quadsAt = cursor + FIND_TEXT_MATCH_HEADER_BYTES;
          const quadCount = reader.count(reader.u32(cursor + 4), 32, quadsAt);
          const quads = Array.from({ length: quadCount }, (_, quadIndex) =>
            reader.box(quadsAt + quadIndex * 32),
          );
          const length = reader.u32(cursor + 8);
          const at = quadsAt + quadCount * 32;
          const text = reader.text(at, length);
          return [{ pageIndex, quads, text }, align8(at + length)] as const;
        },
      );
      return Schema.decodeUnknownEffect(PdfCoreFindTextSchema)({
        pageCount,
        pages,
        matches,
      }).pipe(Effect.mapError(malformedResult(operation, PdfCoreSchemaNameValue.findText)));
    };

    const runFindText = Effect.fn(function* (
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
            decodeFindText,
            undefined,
            sparse === undefined
              ? undefined
              : (handle) => sparse(handle, flags, query.pointer, query.length, index),
          );
        }),
      );
    }, Traced.withSpan(PdfCoreOperationValue.findText));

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
      (operation: PdfCoreOperation, schemaName: PdfCoreSchemaName) =>
      (issue: unknown): PdfCoreError =>
        new PdfCoreError({
          code: PdfCoreErrorCodeValue.invalidResult,
          operation,
          schemaName,
          issueMessage: String(issue),
        });

    const span = (reader: ResultReader, at: number, present: boolean) =>
      present
        ? {
            keyStart: reader.u32(at),
            valueStart: reader.u32(at + 4),
            valueEnd: reader.u32(at + 8),
          }
        : undefined;

    const decodeSignatures: ResultDecoder<PdfCoreSignatureReport> = (reader) => {
      const operation = PdfCoreOperationValue.signatures;
      const base = RESULT_HEADER_BYTES;
      if (!reader.header(base, SIGNATURES_MAGIC, SIGNATURES_VERSION)) {
        return Effect.fail(invalidResult(operation));
      }
      const failureCode = reader.u32(base + 8);
      const flags = reader.u32(base + 12);
      const recordsAt = base + SIGNATURES_HEADER_BYTES;
      const count = reader.count(reader.u32(base + 16), SIGNATURE_RECORD_BYTES, recordsAt);
      const dictionaries = Array.from({ length: count }, (_, index) => {
        const at = recordsAt + index * SIGNATURE_RECORD_BYTES;
        const recordFlags = reader.u32(at + 12);
        const byteRange = span(reader, at + 16, (recordFlags & 2) !== 0);
        const contents = span(reader, at + 28, (recordFlags & 4) !== 0);
        const subFilterOffset = reader.u32(at + 72);
        const subFilter =
          subFilterOffset === 0
            ? undefined
            : reader.text(base + subFilterOffset, reader.u32(at + 76));
        return {
          kind: (recordFlags & 1) !== 0 ? "documentTimestamp" : "signature",
          objectNumber: reader.u32(at),
          generation: reader.u32(at + 4),
          objectStart: reader.u32(at + 8),
          ...(byteRange === undefined ? {} : { byteRange }),
          ...((recordFlags & 8) === 0
            ? {}
            : {
                byteRangeValues: [
                  reader.f64(at + 40),
                  reader.f64(at + 48),
                  reader.f64(at + 56),
                  reader.f64(at + 64),
                ],
              }),
          ...(contents === undefined ? {} : { contents }),
          unsignedPlaceholder: (recordFlags & 16) !== 0,
          ...(subFilter === undefined ? {} : { subFilter }),
        };
      });
      const failure =
        failureCode === 0 ? undefined : PdfCoreSignatureFailureSchema.literals[failureCode - 1];
      return Schema.decodeUnknownEffect(PdfCoreSignatureReportSchema)({
        ...(failure === undefined ? {} : { failure }),
        parseFailed: (flags & 1) !== 0,
        streamFailed: (flags & 2) !== 0,
        streamUncertain: (flags & 4) !== 0,
        limitExceeded: (flags & 8) !== 0,
        dictionaries,
      }).pipe(Effect.mapError(malformedResult(operation, PdfCoreSchemaNameValue.signatureReport)));
    };

    const signingInput =
      (pdf: Uint8Array): SigningInput =>
      (operation) =>
        copyIn(operation, pdf);

    const signatures = Effect.fn(function* (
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
          return yield* decodeResult(operation, block, decodeSignatures);
        }),
      );
      yield* Effect.annotateCurrentSpan(
        "signature_kit.pdf.signature_count",
        report.dictionaries.length,
      );
      return report;
    }, Traced.withSpan(PdfCoreOperationValue.signatures));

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
              return yield* payloadBytes(operation, result, reserve);
            }),
          );

    const signatureFields = Effect.fn(function* (pdf: SigningInput) {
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
      ).pipe(Effect.mapError(malformedResult(operation, PdfCoreSchemaNameValue.signatureFields)));
    }, Traced.withSpan(PdfCoreOperationValue.signatureFields));

    const runPreparation = Effect.fn(function* <E = never>(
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
    }, Traced.withSpan(PdfCoreOperationValue.prepareSignature));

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
      runPreparation<E | PdfCoreError>(
        pdf,
        request,
        core.pdf_core_prepare_signature_update,
        reserve === undefined
          ? undefined
          : (payload) => {
              const decoded = decodePreparedUpdate(payload);
              return decoded === undefined
                ? Effect.fail(invalidResult(PdfCoreOperationValue.prepareSignature))
                : reserve(decoded.appendix.byteLength, payload.byteLength);
            },
      ).pipe(
        Effect.flatMap((bytes) =>
          Schema.decodeUnknownEffect(PdfCorePreparedUpdateSchema)(decodePreparedUpdate(bytes)).pipe(
            Effect.mapError(
              malformedResult(
                PdfCoreOperationValue.prepareSignature,
                PdfCoreSchemaNameValue.preparedSignature,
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

    const revisionChanges = Effect.fn(function* (pdf: SigningInput, fromRevisionEnd: number) {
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
      ).pipe(Effect.mapError(malformedResult(operation, PdfCoreSchemaNameValue.revisionChanges)));
    }, Traced.withSpan(PdfCoreOperationValue.revisionChanges));

    const readValidationData = Effect.fn(function* (pdf: SigningInput) {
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
      ).pipe(Effect.mapError(malformedResult(operation, PdfCoreSchemaNameValue.validationData)));
    }, Traced.withSpan(PdfCoreOperationValue.readValidationData));

    const prepareDocumentTimestamp = Effect.fn(function* (pdf: SigningInput) {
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
      ).pipe(Effect.mapError(malformedResult(operation, PdfCoreSchemaNameValue.preparedSignature)));
    }, Traced.withSpan(PdfCoreOperationValue.prepareDocumentTimestamp));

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

    const addValidationData = Effect.fn(function* (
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
    }, Traced.withSpan(PdfCoreOperationValue.addValidationData));

    const openSigningDocument = Effect.fn(function* (
      parts: ReadonlyArray<Uint8Array>,
      spareBytes = 0,
    ) {
      const operation = PdfCoreOperationValue.openSigningDocument;
      const { totalLength: length, write } = byteParts(parts);
      const spare = Number.isSafeInteger(spareBytes) && spareBytes > 0 ? spareBytes : 0;
      const allocation = yield* exclusive.withPermit(
        Effect.acquireRelease(
          (length === 0
            ? Effect.fail(
                new PdfCoreError({
                  code: PdfCoreErrorCodeValue.invalidPdf,
                  operation,
                  reason: "The PDF is empty.",
                }),
              )
            : length + spare > PDF_CORE_MAX_PDF_BYTES
              ? Effect.fail(
                  new PdfCoreError({
                    code: PdfCoreErrorCodeValue.limitExceeded,
                    operation,
                    reason: "The PDF exceeds the 512 MiB signing buffer limit.",
                  }),
                )
              : wasmCall(operation, () => core.pdf_core_signing_open(length, spare) >>> 0)
          ).pipe(
            Effect.filterOrFail(
              (handle) => handle !== 0,
              () =>
                new PdfCoreError({
                  code: PdfCoreErrorCodeValue.memoryExhausted,
                  operation,
                  reason: "The PDF core could not open a signing buffer.",
                }),
            ),
          ),
          (handle) => wasmRelease(() => core.pdf_core_signing_close(handle)),
        ).pipe(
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
            return yield* decodeResult(operation, block, decode);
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
            return yield* Effect.tryPromise({
              try: () =>
                webCrypto.subtle.digest(
                  digestAlgorithm(hash).name,
                  new Uint8Array(core.memory.buffer, input.pointer, input.length + totalLength),
                ),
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
                  (handle) =>
                    handle === 0
                      ? Effect.void
                      : wasmRelease(() => core.pdf_core_signing_close(handle)),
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
    }, Traced.withSpan(PdfCoreOperationValue.openSigningDocument));

    const revisionComplete = Effect.fn(function* (pdf: Uint8Array, end: number) {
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
    }, Traced.withSpan(PdfCoreOperationValue.revision));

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
      runZip,
      invalidOptions,
      malformedResult,
      invalidResult,
    };
  }).pipe(Traced.withSpan(PdfCoreOperationValue.load));
