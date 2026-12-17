import { Clock, Effect, RcRef, Schema, Semaphore } from "effect";
import { successTimeToLive } from "../engine-internals.js";
import { ParsersError, ParsersErrorCode } from "./config.js";
import type { ParsersSchemaName } from "./config.js";
import { wasmFn } from "./abi.js";
import { makeWasmHost, withinMemory } from "./host.js";
import type { WasmHost } from "./host.js";
import { wasmInstanceRef, withWasmInstance } from "./instance.js";
import type { WasmLoadFailure } from "./instance.js";
import { maxUint32 } from "./integers.js";
import { makeWasmTrace, wasmTraceImports } from "./trace.js";
import type { WasmTrace } from "./trace.js";
import { PayloadReader } from "./signing-payload.js";

const HEADER_LEN = 8;
const STATUS_OK = 0;
const STATUS_FAILED = 1;

export type ParsersWrite = {
  readonly totalLength: number;
  readonly write: (target: Uint8Array) => boolean;
};

export type ParsersRun = <A>(
  operation: number,
  request: ParsersWrite,
  decode: (bytes: Uint8Array<ArrayBuffer>) => Effect.Effect<A, ParsersError>,
) => Effect.Effect<A, ParsersError>;

const ParsersExportsSchema = Schema.Struct({
  memory: Schema.instanceOf(WebAssembly.Memory),
  sk_alloc: wasmFn<(length: number) => number>(1, "sk_alloc"),
  sk_free: wasmFn<(pointer: number, length: number) => void>(2, "sk_free"),
  parsers_run: wasmFn<(operation: number, pointer: number, length: number) => number>(
    3,
    "parsers_run",
  ),
  sk_trace_enable: Schema.optional(wasmFn<(level: number) => void>(1, "sk_trace_enable")),
  sk_trace_drain: Schema.optional(wasmFn<() => number>(0, "sk_trace_drain")),
});
type ParsersCore = typeof ParsersExportsSchema.Type & {
  readonly host: WasmHost;
  readonly trace: WasmTrace;
};

const loadFailed = () => new ParsersError({ code: "wasmLoadFailed" });
export const moduleFailed: WasmLoadFailure<ParsersError> = (phase, status) =>
  new ParsersError({ code: "wasmLoadFailed", phase, status });
export const moduleTimedOut = () => new ParsersError({ code: "wasmLoadTimeout", phase: "fetch" });
export const invalidResult = () => new ParsersError({ code: "invalidResult" });
export const limitExceeded = () => new ParsersError({ code: "limitExceeded" });
const memoryExhausted = () => new ParsersError({ code: "memoryExhausted" });
const changedInput = () => new ParsersError({ code: "invalidOptions" });
export const invalidOptions = (schemaName: ParsersSchemaName) => (issue: unknown) =>
  new ParsersError({ code: "invalidOptions", schemaName, issueMessage: String(issue) });

export const compileParsers = (bytes: Uint8Array) =>
  Effect.tryPromise({
    try: () => WebAssembly.compile(new Uint8Array(bytes)),
    catch: () => moduleFailed("compile"),
  });

const instantiate = (module: WebAssembly.Module) =>
  Effect.flatMap(Clock.Clock, (clock) =>
    Effect.tryPromise({
      try: () => WebAssembly.instantiate(module, wasmTraceImports(clock)),
      catch: loadFailed,
    }),
  ).pipe(
    Effect.flatMap((instance) =>
      Schema.decodeUnknownEffect(ParsersExportsSchema)(instance.exports).pipe(
        Effect.mapError(loadFailed),
      ),
    ),
    Effect.map((core): ParsersCore => {
      const host = makeWasmHost();
      return { ...core, host, trace: makeWasmTrace(core, host) };
    }),
  );

const isParsersErrorCode = Schema.is(ParsersErrorCode);

const allocate = (core: ParsersCore, length: number) =>
  core.trace
    .run(() => core.sk_alloc(length) >>> 0, invalidResult)
    .pipe(
      Effect.flatMap((pointer) => {
        if (pointer === 0) return Effect.fail(memoryExhausted());
        if (withinMemory(pointer, length, core.memory.buffer.byteLength))
          return Effect.succeed(pointer);
        core.host.poison();
        return Effect.fail(invalidResult());
      }),
    );

const invoke = (core: ParsersCore, operation: number, pointer: number, length: number) =>
  core.trace
    .run(() => core.parsers_run(operation, pointer, length) >>> 0, invalidResult)
    .pipe(
      Effect.flatMap((result) => {
        if (result === 0) return Effect.fail(memoryExhausted());
        const view = new DataView(core.memory.buffer);
        const total = withinMemory(result, HEADER_LEN, view.byteLength)
          ? view.getUint32(result, true)
          : Number.NaN;
        if (total >= HEADER_LEN && withinMemory(result, total, view.byteLength))
          return Effect.succeed({ result, total, status: view.getUint32(result + 4, true) });
        core.host.poison();
        return Effect.fail(invalidResult());
      }),
    );

const release = (core: ParsersCore, pointer: number, length: number) =>
  Effect.try({
    try: () => core.host.release(() => core.sk_free(pointer, length)),
    catch: invalidResult,
  });

const execute = <A>(
  core: ParsersCore,
  operation: number,
  request: ParsersWrite,
  decode: (bytes: Uint8Array<ArrayBuffer>) => Effect.Effect<A, ParsersError>,
): Effect.Effect<A, ParsersError> => {
  const length = request.totalLength;
  return Effect.acquireUseRelease(
    allocate(core, length),
    (pointer) =>
      Effect.try({
        try: () => request.write(new Uint8Array(core.memory.buffer, pointer, length)),
        catch: changedInput,
      }).pipe(
        Effect.filterOrFail((complete) => complete, changedInput),
        Effect.andThen(
          Effect.acquireUseRelease(
            invoke(core, operation, pointer, length),
            ({ result, total, status }) => {
              const bytes = new Uint8Array(
                core.memory.buffer,
                result + HEADER_LEN,
                total - HEADER_LEN,
              );
              if (status === STATUS_OK) return decode(bytes);
              if (status !== STATUS_FAILED) return Effect.fail(invalidResult());
              const reader = new PayloadReader(bytes);
              const code = reader.text();
              return Effect.fail(
                reader.done() && isParsersErrorCode(code)
                  ? new ParsersError({ code })
                  : invalidResult(),
              );
            },
            ({ result, total }) => release(core, result, total),
          ),
        ),
      ),
    (pointer) => release(core, pointer, length),
  );
};

export const makeParsersRun = Effect.fnUntraced(function* (
  load: Effect.Effect<WebAssembly.Module, ParsersError>,
) {
  const [module, invalidate] = yield* Effect.cachedInvalidateWithTTL(load, successTimeToLive);
  const instance = yield* wasmInstanceRef(
    Effect.flatMap(module, (compiled) =>
      instantiate(compiled).pipe(Effect.tapError(() => invalidate)),
    ),
  );
  const semaphore = yield* Semaphore.make(1);
  const run: ParsersRun = (operation, request, decode) =>
    request.totalLength > maxUint32
      ? Effect.fail(limitExceeded())
      : semaphore.withPermit(
          withWasmInstance(instance, (core) =>
            execute(core, operation, request, decode).pipe(
              Effect.ensuring(
                Effect.suspend(() =>
                  core.host.poisoned() ? RcRef.invalidate(instance) : Effect.void,
                ),
              ),
            ),
          ),
        );
  return run;
});
