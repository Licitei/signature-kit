import { Effect, Ref, Schema, Semaphore } from "effect";
import { inputLength } from "../byte-input.js";
import * as Traced from "../tracing.js";
import type { PdfCoreExports } from "./abi.js";
import {
  PdfCoreError,
  PdfCoreErrorCodeValue,
  PdfCoreOperationValue,
  PdfCoreSchemaNameValue,
} from "./config.js";
import type { PdfCoreFindTextOptions, PdfCoreInspectOptions, PdfCoreOperation } from "./config.js";
import type { PdfCoreRangeSource } from "./pdf-range.js";
import type { PdfReads } from "./pdf-reads.js";
import { RESULT_HEADER_BYTES, STATUS_OK, invalidOptions, invalidResult } from "./pdf-result.js";
import type { Allocation, BlockReader } from "./pdf-result.js";
import type { PdfWasmRuntime } from "./pdf-runtime.js";
import type { SigningOperations } from "./pdf-signing-operations.js";
import { FLAG_PAGE_INDEXES } from "./pdf-signing-wire.js";
import {
  FLAG_LAZY_RECOVER,
  FLAG_PAGE_LIMIT,
  LAZY_ROUND_SLACK,
  decodeBook,
  decodeBookRange,
  decodeLazyPlan,
  lazyProfiles,
} from "./pdf-wire.js";
import { ResultReader } from "./result-reader.js";
import {
  PDF_CORE_MAX_LAZY_BYTES,
  PdfCoreLazyOptionsSchema,
  PdfCoreRangeSizeSchema,
} from "./tool-schemas.js";
import type {
  PdfCoreBookRange,
  PdfCoreLazyOptions,
  PdfCoreLazyStats,
  PdfCorePageDiagnosticsOptions,
  PdfCoreRenderOptions,
  PdfCoreTablesOptions,
  PdfCoreTextOptions,
} from "./tool-schemas.js";

export const makeOpenLazy = (
  core: PdfCoreExports,
  runtime: PdfWasmRuntime,
  reads: PdfReads,
  { runInspect, runFindText }: Pick<SigningOperations, "runInspect" | "runFindText">,
) => {
  const {
    requireExport,
    wasmCall,
    wasmRelease,
    copyIn,
    copyPages,
    resultBlock,
    decodeResult,
    ensureLive,
    collectCopySizes,
  } = runtime;
  const { runText, runTables, runPageDiagnostics, runRenderPages } = reads;
  const openLazy = Effect.fn(function* (source: PdfCoreRangeSource, options?: PdfCoreLazyOptions) {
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
              code: PdfCoreErrorCodeValue.memoryExhausted,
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
    const openCall = <A>(callOperation: PdfCoreOperation, call: () => A) =>
      wasmCall(callOperation, () =>
        Ref.getUnsafe(state).closed ? undefined : { value: call() },
      ).pipe(
        Effect.flatMap((entered) =>
          entered === undefined
            ? Effect.fail(
                new PdfCoreError({
                  code: PdfCoreErrorCodeValue.documentClosed,
                  operation: callOperation,
                }),
              )
            : Effect.succeed(entered.value),
        ),
      );

    const fetchRange = Effect.fn(function* (offset: number, length: number) {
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
    }, Traced.withSpan(PdfCoreOperationValue.readRange));

    const startRound = Ref.update(state, (current) => ({
      ...current,
      rounds: current.rounds + 1,
    }));
    const supply = Effect.fn(function* (ranges: ReadonlyArray<{ offset: number; length: number }>) {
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
                if (input.length !== length) {
                  return yield* new PdfCoreError({
                    code: PdfCoreErrorCodeValue.rangeReadFailed,
                    operation: PdfCoreOperationValue.readRange,
                    reason: "The byte range changed before it could be loaded.",
                  });
                }
                const fed = yield* openCall(PdfCoreOperationValue.readRange, () =>
                  lazyFeed(handle, offset, input.pointer, input.length),
                );
                if (fed !== 1) return yield* invalidResult(PdfCoreOperationValue.readRange);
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
          );
          return yield* decodeResult(
            operation,
            result,
            decodeLazyPlan(operation, size, maxRoundBytes),
          );
        }),
      );
    }, Traced.withSpan("pdfCore.lazy.plan"));

    const trim = openCall(operation, () => lazyTrim(handle, maxCachedBytes) >>> 0).pipe(
      Effect.flatMap((cachedBytes) =>
        Ref.update(state, (current) => (current.closed ? current : { ...current, cachedBytes })),
      ),
      Effect.ignore,
    );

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
                      const result = yield* resultBlock(
                        operation,
                        () => {
                          if (!fallback) {
                            return (
                              runLazy?.(handle) ?? lazyRun(handle, profile, readFlags, scale ?? 1)
                            );
                          }
                          const pointer = lazyFullBytes(handle) >>> 0;
                          return pointer === 0
                            ? invalidResult(operation)
                            : entry(pointer, size, readFlags, pages.pointer, pages.count);
                        },
                        closed,
                      );
                      const recovery = fallback
                        ? undefined
                        : yield* Effect.suspend(() => {
                            const reader = new ResultReader(
                              core.memory.buffer,
                              result.pointer,
                              result.length,
                            );
                            if (reader.u32(4) !== STATUS_OK) return Effect.succeed(undefined);
                            if (reader.length === RESULT_HEADER_BYTES) {
                              return Effect.succeed(FLAG_LAZY_RECOVER);
                            }
                            if (reader.length !== RESULT_HEADER_BYTES + 4) {
                              return Effect.succeed(undefined);
                            }
                            return reader.u32(RESULT_HEADER_BYTES) === 1
                              ? Effect.succeed(0)
                              : Effect.fail(invalidResult(operation));
                          });
                      if (recovery !== undefined) return { recovery };
                      return { value: yield* decodeResult(operation, result, decode) };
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

    const lazyBook = Effect.fn(function* (range: PdfCoreBookRange) {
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
        decodeBook,
        1,
        (opened) => sparse(opened, start, end),
      );
    }, Traced.withSpan(PdfCoreOperationValue.book));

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
  }, Traced.withSpan(PdfCoreOperationValue.openLazy));
  return openLazy;
};
