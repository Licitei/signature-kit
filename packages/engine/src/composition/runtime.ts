import { Clock, Context, Duration, Effect, Exit, Layer, Schema, Semaphore } from "effect";
import { Digest } from "effect/crypto";
import { Base64 } from "effect/encoding";
import { ComposeError, composeLimits } from "./config.js";
import type { ComposeErrorCode } from "./config.js";
import { inputDataView, inputLength, inputView } from "../byte-input.js";
import { wasmInstanceRef, withWasmInstance } from "../wasm/instance.js";
import { makeWasmTrace, wasmTraceImports } from "../wasm/trace.js";
import type { WasmTrace } from "../wasm/trace.js";
import { encodeComposition } from "./encode.js";
import type { ComposeDocument, ComposeFont, ComposeOptions } from "./schemas.js";

export class ComposeRuntime extends Context.Service<
  ComposeRuntime,
  {
    readonly fonts: Effect.Effect<readonly ComposeFont[], ComposeError>;
    readonly badgeFonts?: Effect.Effect<readonly ComposeFont[], ComposeError>;
    readonly prewarmBadge?: Effect.Effect<void, ComposeError>;
    readonly render: (
      input: Effect.Success<ReturnType<typeof encodeComposition>>,
    ) => Effect.Effect<Uint8Array<ArrayBuffer>, ComposeError>;
  }
>()("@signature-kit/engine/ComposeRuntime") {}

export type ComposeRuntimeService = Context.Service.Shape<typeof ComposeRuntime>;

export const renderComposition = Effect.fnUntraced(function* (
  runtime: ComposeRuntimeService,
  document: ComposeDocument,
  options: ComposeOptions,
  fonts: ComposeRuntimeService["fonts"],
) {
  const input = yield* encodeComposition(document, yield* fonts, options);
  return yield* runtime.render(input);
});

export const composeSignatureBadge = (
  runtime: ComposeRuntimeService,
  document: ComposeDocument,
  options: Pick<ComposeOptions, "theme">,
) => renderComposition(runtime, document, options, runtime.badgeFonts ?? runtime.fonts);

const Allocate = Schema.declare(
  (value): value is (length: number) => number => typeof value === "function",
);
const Run = Schema.declare(
  (value): value is (address: number, length: number) => number => typeof value === "function",
);
const Free = Schema.declare(
  (value): value is (address: number, length: number) => void => typeof value === "function",
);
const ComposeExportsSchema = Schema.Struct({
  memory: Schema.instanceOf(WebAssembly.Memory),
  sk_alloc: Allocate,
  sk_free: Free,
  pdf_compose_run: Run,
  pdf_compose_register_asset: Run,
  pdf_compose_unregister_asset: Schema.declare(
    (value): value is (id: number) => void => typeof value === "function",
  ),
  sk_trace_enable: Schema.optional(
    Schema.declare((value): value is (level: number) => void => typeof value === "function"),
  ),
  sk_trace_drain: Schema.optional(
    Schema.declare((value): value is () => number => typeof value === "function"),
  ),
});

export type BundledFontSpec = Omit<ComposeFont, "family" | "bytes"> & { readonly url: URL };

export const fetchComposeFont = (url: URL) =>
  Effect.tryPromise({
    try: async (signal) => {
      const response = await fetch(url, { signal });
      return response.ok
        ? new Uint8Array(await response.arrayBuffer())
        : Promise.reject(response.status);
    },
    catch: () =>
      new ComposeError({ code: "assetLoadFailed", reason: "Could not load a bundled font" }),
  });

export const compileCompose = (bytes: ArrayBuffer | Uint8Array<ArrayBuffer>) =>
  Effect.tryPromise({
    try: () => WebAssembly.compile(bytes),
    catch: () =>
      new ComposeError({ code: "assetLoadFailed", reason: "Could not compile the compose engine" }),
  });

const instantiate = (module: WebAssembly.Module) =>
  Effect.flatMap(Clock.Clock, (clock) =>
    Effect.tryPromise({
      try: () => WebAssembly.instantiate(module, wasmTraceImports(clock)),
      catch: () =>
        new ComposeError({
          code: "assetLoadFailed",
          reason: "Could not instantiate the compose engine",
        }),
    }),
  );

const decodeExports = (instance: WebAssembly.Instance) =>
  Schema.decodeUnknownEffect(ComposeExportsSchema)(instance.exports).pipe(
    Effect.mapError(
      () => new ComposeError({ code: "assetLoadFailed", reason: "Invalid compose engine exports" }),
    ),
  );

const { assetBytes: assetLimit, requestBytes: requestLimit, registryCapacity } = composeLimits;
const assetIdOffset = 16;
const printSafeCodes = new Map<number, ComposeErrorCode>([
  [14, "printEdgeExceeded"],
  [15, "printCoverageExceeded"],
]);

type Engine = {
  readonly exports: typeof ComposeExportsSchema.Type;
  readonly trace: WasmTrace;
  readonly registry: Map<Uint8Array | string, { id: number; size: number }>;
  resident: number;
};

const engineOf = Effect.fnUntraced(function* (
  load: Effect.Effect<WebAssembly.Module, ComposeError>,
) {
  const module = yield* Effect.cachedWithTTL(load, (exit) =>
    Exit.isSuccess(exit) ? Duration.infinity : Duration.zero,
  );
  return yield* wasmInstanceRef(
    module.pipe(
      Effect.flatMap(instantiate),
      Effect.flatMap(decodeExports),
      Effect.map((exports): Engine => ({
        exports,
        trace: makeWasmTrace(exports),
        registry: new Map(),
        resident: 0,
      })),
    ),
    { idleTimeToLive: "5 minutes" },
  );
});

type AssetHashEntry = {
  readonly key: string;
  readonly length: number;
  readonly lo: number;
  readonly hi: number;
};

const assetFingerprint = (bytes: Uint8Array): readonly [number, number] => {
  const length = inputLength(bytes);
  let lo = 0x811c9dc5 ^ length;
  let hi = 0x9e3779b9 ^ length;
  const alignedEnd = length & ~3;
  const view = inputDataView(bytes);
  for (let offset = 0; offset < alignedEnd; offset += 4) {
    const word = view.getUint32(offset, true);
    lo = Math.imul(lo ^ word, 0x01000193);
    hi = Math.imul(hi ^ (word + offset), 0x85ebca6b);
  }
  for (let offset = alignedEnd; offset < length; offset += 1) {
    const byte = bytes[offset] ?? 0;
    lo = Math.imul(lo ^ byte, 0x01000193);
    hi = Math.imul(hi ^ (byte + offset), 0x85ebca6b);
  }
  return [lo >>> 0, hi >>> 0];
};

const run = Effect.fnUntraced(function* (
  engine: Engine,
  request: Uint8Array,
  assets: readonly Uint8Array[],
  defaultBytes: WeakSet<Uint8Array>,
  assetHashes: WeakMap<Uint8Array, AssetHashEntry>,
  digest: Digest.Digest["Service"],
) {
  const requestLength = inputLength(request);
  const inputs = assets.map((bytes) => ({ bytes, size: inputLength(bytes) }));
  if (inputs.some(({ size }) => size === 0 || size > assetLimit)) {
    return yield* new ComposeError({
      code: "composeFailed",
      reason: "Compose asset must contain between 1 byte and 64 MiB",
    });
  }
  const requestSize = inputs.reduce((total, asset) => total + asset.size, requestLength);
  if (requestSize > requestLimit) {
    return yield* new ComposeError({
      code: "invalidDocument",
      reason: "Compose request and its assets exceed 128 MiB",
    });
  }
  const entries = yield* Effect.forEach(
    inputs,
    ({
      bytes,
      size,
    }): Effect.Effect<
      { key: Uint8Array | string; bytes: Uint8Array; size: number },
      ComposeError
    > => {
      if (inputLength(bytes) !== size)
        return Effect.fail(
          new ComposeError({ code: "invalidDocument", reason: "Compose asset size changed" }),
        );
      if (defaultBytes.has(bytes)) return Effect.succeed({ key: bytes, bytes, size });
      const view = inputView(bytes);
      const [lo, hi] = assetFingerprint(view);
      const cached = assetHashes.get(bytes);
      if (cached !== undefined && cached.length === size && cached.lo === lo && cached.hi === hi) {
        return Effect.succeed({ key: cached.key, bytes, size });
      }
      return digest.digest(Digest.sha256, view).pipe(
        Effect.map((hash) => {
          const key = Base64.encode(hash);
          assetHashes.set(bytes, { key, length: size, lo, hi });
          return { key, bytes, size };
        }),
        Effect.mapError(
          () => new ComposeError({ code: "wasmFailed", reason: "Compose asset hashing failed" }),
        ),
      );
    },
  );
  const required = new Map(entries.map(({ key, size }) => [key, size]));
  const {
    memory,
    sk_alloc,
    sk_free,
    pdf_compose_run,
    pdf_compose_register_asset,
    pdf_compose_unregister_asset,
  } = engine.exports;
  const allocate = (length: number, reason: string) =>
    Effect.try({
      try: () => sk_alloc(length) >>> 0,
      catch: () => new ComposeError({ code: "wasmFailed", reason }),
    }).pipe(
      Effect.filterOrFail(
        (pointer) => pointer !== 0,
        () => new ComposeError({ code: "wasmFailed", reason }),
      ),
    );
  let addedBytes = 0;
  let addedCount = 0;
  for (const [key, size] of required) {
    if (!engine.registry.has(key)) {
      addedBytes += size;
      addedCount++;
    }
  }
  for (const [key, asset] of engine.registry) {
    if (
      engine.resident + addedBytes <= requestLimit &&
      engine.registry.size + addedCount <= registryCapacity
    )
      break;
    if (required.has(key)) continue;
    pdf_compose_unregister_asset(asset.id);
    engine.registry.delete(key);
    engine.resident -= asset.size;
  }
  const ids = [];
  for (const { key, bytes, size } of entries) {
    const prior = engine.registry.get(key);
    if (prior !== undefined) {
      engine.registry.delete(key);
      engine.registry.set(key, prior);
      ids.push(prior.id);
      continue;
    }
    const id = yield* Effect.acquireUseRelease(
      allocate(size, "Compose asset allocation failed"),
      (pointer) =>
        engine.trace.run(
          () => {
            if (inputLength(bytes) !== size) return 0;
            new Uint8Array(memory.buffer, pointer, size).set(inputView(bytes));
            const registered = pdf_compose_register_asset(pointer, size) >>> 0;
            if (registered !== 0) {
              engine.registry.set(key, { id: registered, size });
              engine.resident += size;
            }
            return registered;
          },
          () =>
            new ComposeError({
              code: "wasmFailed",
              reason: "Compose asset registration trapped",
            }),
        ),
      (pointer) => Effect.sync(() => sk_free(pointer, size)),
    );
    if (id === 0) {
      return yield* new ComposeError({
        code: "wasmFailed",
        reason: "Compose asset registration failed",
      });
    }
    ids.push(id);
  }
  const input = yield* Effect.acquireRelease(
    allocate(requestLength, "Compose allocation failed"),
    (pointer) => Effect.sync(() => sk_free(pointer, requestLength)),
  );
  if (inputLength(request) !== requestLength)
    return yield* new ComposeError({
      code: "invalidDocument",
      reason: "Compose request size changed",
    });
  new Uint8Array(memory.buffer, input, requestLength).set(inputView(request));
  const view = new DataView(memory.buffer, input, requestLength);
  for (const [index, id] of ids.entries()) view.setUint32(assetIdOffset + index * 4, id, true);
  const output = (result: number) => {
    const header = new DataView(memory.buffer, result, 8);
    return { status: header.getUint32(0, true), length: header.getUint32(4, true) };
  };
  const { status, body } = yield* Effect.acquireUseRelease(
    engine.trace.run(
      () => pdf_compose_run(input, requestLength) >>> 0,
      () => new ComposeError({ code: "wasmFailed", reason: "Compose execution trapped" }),
    ),
    (result) => {
      if (result === 0)
        return Effect.fail(
          new ComposeError({ code: "wasmFailed", reason: "Compose returned no output" }),
        );
      return Effect.sync(() => {
        const { status, length } = output(result);
        return { status, body: new Uint8Array(memory.buffer, result + 8, length).slice() };
      });
    },
    (result) =>
      Effect.sync(() => {
        if (result !== 0) sk_free(result, output(result).length + 8);
      }),
  );
  if (status !== 0) {
    return yield* new ComposeError({
      code: printSafeCodes.get(status) ?? "composeFailed",
      status,
      reason: new TextDecoder().decode(body),
    });
  }
  return body;
}, Effect.scoped);

export const makeComposeRuntime = (
  load: Effect.Effect<WebAssembly.Module, ComposeError>,
  loadArt: Effect.Effect<WebAssembly.Module, ComposeError>,
  ...source:
    | [
        readFont: (url: URL) => Effect.Effect<Uint8Array, ComposeError>,
        regularFont: BundledFontSpec,
        extraFonts: ReadonlyArray<BundledFontSpec>,
        mode: "file" | "browser" | "signing",
      ]
    | []
) =>
  Layer.effect(
    ComposeRuntime,
    Effect.gen(function* () {
      const digest = yield* Digest.Digest;
      const defaultBytes = new WeakSet<Uint8Array>();
      const assetHashes = new WeakMap<Uint8Array, AssetHashEntry>();
      let badgeFonts: ComposeRuntimeService["fonts"] = Effect.succeed([]);
      let fonts = badgeFonts;
      if (source.length !== 0) {
        const [readFont, regularFont, extraFonts, mode] = source;
        const readFace = ({ url, ...face }: BundledFontSpec) =>
          readFont(url).pipe(
            Effect.map((bytes) => {
              defaultBytes.add(bytes);
              return { ...face, bytes, family: "Plex Sans" };
            }),
          );
        badgeFonts = yield* Effect.cachedWithTTL(
          readFace(regularFont).pipe(Effect.map((face) => [face])),
          (exit) => (Exit.isSuccess(exit) ? Duration.infinity : Duration.zero),
        );
        if (mode !== "file") yield* badgeFonts.pipe(Effect.ignore, Effect.forkScoped);
        fonts =
          mode === "signing"
            ? badgeFonts
            : yield* Effect.cachedWithTTL(
                Effect.all([
                  badgeFonts,
                  Effect.forEach(extraFonts, readFace, { concurrency: "unbounded" }),
                ]).pipe(Effect.map(([badge, others]) => [...badge, ...others])),
                (exit) => (Exit.isSuccess(exit) ? Duration.infinity : Duration.zero),
              );
      }
      const base = yield* engineOf(load);
      const art = loadArt === load ? base : yield* engineOf(loadArt);
      const permit = yield* Semaphore.make(1);
      return ComposeRuntime.of({
        fonts,
        badgeFonts,
        prewarmBadge: Effect.all([badgeFonts, withWasmInstance(base, () => Effect.void)], {
          concurrency: 2,
          discard: true,
        }),
        render: ({ request, assets, art: needsArt }) =>
          permit.withPermit(
            withWasmInstance(
              needsArt ? art : base,
              (engine) => run(engine, request, assets, defaultBytes, assetHashes, digest),
              ({ code }) => code === "wasmFailed",
            ),
          ),
      });
    }),
  );
