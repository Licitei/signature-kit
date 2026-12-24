import { Effect, Option, Semaphore } from "effect";
import type { Scope } from "effect";
import { inputLength, inputView } from "../byte-input.js";
import * as Traced from "../tracing.js";
import type { PdfSigningExports } from "./abi.js";
import { PdfCoreError, PdfCoreErrorCodeValue } from "./config.js";
import type { PdfCoreOperation } from "./config.js";
import { withinMemory } from "./host.js";
import type { WasmHost } from "./host.js";
import { maxUint32 } from "./integers.js";
import { RESULT_HEADER_BYTES, STATUS_OK, failStatus, invalidResult } from "./pdf-result.js";
import type { Allocation, Entry, ResultBlock, ResultDecoder } from "./pdf-result.js";
import { ResultReader } from "./result-reader.js";
import type { WasmTrace } from "./trace.js";

export type PdfWasmMemory = Pick<PdfSigningExports, "memory" | "sk_alloc" | "sk_free">;

export const makePdfWasmRuntime = (
  core: PdfWasmMemory,
  host: WasmHost,
  trace: WasmTrace,
  collectCopySizes: boolean,
) =>
  Effect.map(Semaphore.make(1), (exclusive) => {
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

    const holds = (pointer: number, length: number): boolean =>
      pointer !== 0 && withinMemory(pointer, length, core.memory.buffer.byteLength);
    const corrupt = (operation: PdfCoreOperation): Effect.Effect<never, PdfCoreError> =>
      Effect.suspend(() => {
        host.poison();
        return Effect.fail(invalidResult(operation));
      });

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
          Effect.flatMap((pointer) =>
            holds(pointer, length) ? Effect.succeed({ pointer, length }) : corrupt(operation),
          ),
        ),
        (allocation) => wasmRelease(() => core.sk_free(allocation.pointer, allocation.length)),
      );

    const inputChanged = (operation: PdfCoreOperation) =>
      new PdfCoreError({
        code: PdfCoreErrorCodeValue.invalidOptions,
        operation,
        reason: "The input size changed during serialization.",
      });

    const writeInput = (
      operation: PdfCoreOperation,
      write: () => boolean,
      changed = () => inputChanged(operation),
    ) =>
      Effect.try({ try: write, catch: changed }).pipe(
        Effect.filterOrFail((complete) => complete, changed),
      );

    const copySpan = (operation: PdfCoreOperation, length: number) =>
      Traced.withSpan("pdfCore.wasm.copyIn", {
        attributes: {
          "signature_kit.wasm.input_bytes": length,
          "signature_kit.pdf_core.operation": operation,
        },
      });

    const copyPages = Effect.fnUntraced(function* (
      operation: PdfCoreOperation,
      indexes: readonly number[],
    ) {
      const count = indexes.length;
      if (count === 0) return { pointer: 0, length: 0, count };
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
        copySpan(operation, inputLength(bytes)),
      );

    const resultBlock = (
      operation: PdfCoreOperation,
      call: () => number,
      guard?: () => PdfCoreError | undefined,
    ): Effect.Effect<ResultBlock, PdfCoreError, Scope.Scope> =>
      Effect.acquireRelease(
        wasmCall(operation, () => {
          const value = guard?.() ?? call();
          return typeof value === "number" ? value >>> 0 : value;
        }).pipe(
          Effect.flatMap((pointer) => {
            if (typeof pointer !== "number") return Effect.fail(pointer);
            if (pointer === 0) {
              return Effect.fail(
                new PdfCoreError({
                  code: PdfCoreErrorCodeValue.memoryExhausted,
                  operation,
                  reason: "The PDF core could not allocate memory for the result.",
                }),
              );
            }
            const length = holds(pointer, RESULT_HEADER_BYTES)
              ? new DataView(core.memory.buffer).getUint32(pointer, true)
              : 0;
            return length >= RESULT_HEADER_BYTES && holds(pointer, length)
              ? Effect.succeed({ pointer, length })
              : corrupt(operation);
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
    return {
      exclusive,
      collectCopySizes,
      requireExport,
      ensureLive,
      wasmCall,
      wasmRelease,
      holds,
      corrupt,
      allocate,
      writeInput,
      copySpan,
      copyPages,
      readBlock,
      copyIn,
      resultBlock,
      decodeResult,
      copyOut,
      payloadBytes,
    };
  });

export type PdfWasmRuntime = Effect.Success<ReturnType<typeof makePdfWasmRuntime>>;
