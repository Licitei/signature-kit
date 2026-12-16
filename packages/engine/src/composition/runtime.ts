import { Clock, Context, Duration, Effect, Exit, Layer, RcRef, Schema, Semaphore } from "effect";
import { Digest } from "effect/crypto";
import { Base64 } from "effect/encoding";
import { ComposeError, composeLimits } from "./config.js";
import type { ComposeErrorCode } from "./config.js";
import { inputDataView, inputLength, inputView } from "../byte-input.js";
import { wasmFn } from "../wasm/abi.js";
import { makeWasmHost, withinMemory } from "../wasm/host.js";
import type { WasmHost } from "../wasm/host.js";
import { fetchAssetBytes, wasmInstanceRef, withWasmInstance } from "../wasm/instance.js";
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

type Run = (address: number, length: number) => number;
const ComposeExportsSchema = Schema.Struct({
  memory: Schema.instanceOf(WebAssembly.Memory),
  sk_alloc: wasmFn<(length: number) => number>(1, "sk_alloc"),
  sk_free: wasmFn<(address: number, length: number) => void>(2, "sk_free"),
  pdf_compose_run: wasmFn<Run>(2, "pdf_compose_run"),
  pdf_compose_register_asset: wasmFn<Run>(2, "pdf_compose_register_asset"),
  pdf_compose_unregister_asset: wasmFn<(id: number) => void>(1, "pdf_compose_unregister_asset"),
  sk_trace_enable: Schema.optional(wasmFn<(level: number) => void>(1, "sk_trace_enable")),
  sk_trace_drain: Schema.optional(wasmFn<() => number>(0, "sk_trace_drain")),
});

export type BundledFontSpec = Omit<ComposeFont, "family" | "bytes"> & { readonly url: URL };

export const fetchComposeFont = (url: URL) =>
  fetchAssetBytes(
    url,
    (phase, status) =>
      new ComposeError({
        code: "assetLoadFailed",
        reason: "Could not load a bundled font",
        status,
        phase,
      }),
    () =>
      new ComposeError({
        code: "assetLoadTimeout",
        reason: "Timed out loading a bundled font",
        phase: "fetch",
      }),
  );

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

const textDecoder = new TextDecoder();
const trapped = () => new ComposeError({ code: "wasmFailed", reason: "Compose engine trapped" });
const { assetBytes: assetLimit, requestBytes: requestLimit, registryCapacity } = composeLimits;
const assetIdOffset = 16;
const printSafeCodes = new Map<number, ComposeErrorCode>([
  [14, "printEdgeExceeded"],
  [15, "printCoverageExceeded"],
]);

type Engine = {
  readonly exports: typeof ComposeExportsSchema.Type;
  readonly host: WasmHost;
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
      Effect.map((exports): Engine => {
        const host = makeWasmHost();
        return {
          exports,
          host,
          trace: makeWasmTrace(exports, host),
          registry: new Map(),
          resident: 0,
        };
      }),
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

class AssetFingerprint {
  #lo: number;
  #hi: number;
  #offset = 0;

  constructor(length: number) {
    this.#lo = 0x811c9dc5 ^ length;
    this.#hi = 0x9e3779b9 ^ length;
  }

  update(bytes: Uint8Array): this {
    const view = inputDataView(bytes);
    const length = inputLength(bytes);
    const alignedEnd = length & ~3;
    while (this.#offset < alignedEnd) this.#mix(view.getUint32(this.#offset, true), 4);
    while (this.#offset < length) this.#mix(bytes[this.#offset] ?? 0, 1);
    return this;
  }

  digest(): readonly [number, number] {
    return [this.#lo >>> 0, this.#hi >>> 0];
  }

  #mix(value: number, width: number): void {
    this.#lo = Math.imul(this.#lo ^ value, 0x01000193);
    this.#hi = Math.imul(this.#hi ^ (value + this.#offset), 0x85ebca6b);
    this.#offset += width;
  }
}

const assetFingerprint = (bytes: Uint8Array): readonly [number, number] =>
  new AssetFingerprint(inputLength(bytes)).update(bytes).digest();

const run = Effect.fnUntraced(
  function* (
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
        if (
          cached !== undefined &&
          cached.length === size &&
          cached.lo === lo &&
          cached.hi === hi
        ) {
          return Effect.succeed({ key: cached.key, bytes, size });
        }
        return digest.digest(Digest.sha256, view).pipe(
          Effect.map((hash) => {
            const key = Base64.encode(hash);
            assetHashes.set(bytes, { key, length: size, lo, hi });
            return { key, bytes, size };
          }),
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
    const { host } = engine;
    const release = (pointer: number, length: number) =>
      Effect.ignore(
        Effect.try({ try: () => host.release(() => sk_free(pointer, length)), catch: trapped }),
      );
    const allocate = (length: number) =>
      Effect.acquireRelease(
        engine.trace
          .run(() => sk_alloc(length) >>> 0, trapped)
          .pipe(
            Effect.flatMap((pointer) => {
              if (pointer === 0)
                return Effect.fail(
                  new ComposeError({ code: "wasmFailed", reason: "Compose allocation failed" }),
                );
              if (withinMemory(pointer, length, memory.buffer.byteLength))
                return Effect.succeed(pointer);
              host.poison();
              return Effect.fail(
                new ComposeError({ code: "wasmFailed", reason: "Compose memory is invalid" }),
              );
            }),
          ),
        (pointer) => release(pointer, length),
      );
    const added = [...required].filter(([key]) => !engine.registry.has(key));
    const addedBytes = added.reduce((total, [, size]) => total + size, 0);
    const addedCount = added.length;
    const fits = () =>
      engine.resident + addedBytes <= requestLimit &&
      engine.registry.size + addedCount <= registryCapacity;
    if (!fits())
      yield* engine.trace.run(() => {
        for (const [key, asset] of engine.registry) {
          if (fits()) break;
          if (required.has(key)) continue;
          pdf_compose_unregister_asset(asset.id);
          engine.registry.delete(key);
          engine.resident -= asset.size;
        }
      }, trapped);
    const ids = [];
    for (const { key, bytes, size } of entries) {
      const prior = engine.registry.get(key);
      if (prior !== undefined) {
        engine.registry.delete(key);
        engine.registry.set(key, prior);
        ids.push(prior.id);
        continue;
      }
      const id = yield* Effect.scoped(
        Effect.flatMap(allocate(size), (pointer) =>
          engine.trace.run(() => {
            if (inputLength(bytes) !== size) return 0;
            new Uint8Array(memory.buffer, pointer, size).set(inputView(bytes));
            const registered = pdf_compose_register_asset(pointer, size) >>> 0;
            if (registered !== 0) {
              engine.registry.set(key, { id: registered, size });
              engine.resident += size;
            }
            return registered;
          }, trapped),
        ),
      );
      if (id === 0) {
        return yield* new ComposeError({
          code: "wasmFailed",
          reason: "Compose asset registration failed",
        });
      }
      ids.push(id);
    }
    const input = yield* allocate(requestLength);
    if (inputLength(request) !== requestLength)
      return yield* new ComposeError({
        code: "invalidDocument",
        reason: "Compose request size changed",
      });
    new Uint8Array(memory.buffer, input, requestLength).set(inputView(request));
    const view = new DataView(memory.buffer, input, requestLength);
    for (const [index, id] of ids.entries()) view.setUint32(assetIdOffset + index * 4, id, true);
    const output = yield* Effect.acquireRelease(
      engine.trace
        .run(() => pdf_compose_run(input, requestLength) >>> 0, trapped)
        .pipe(
          Effect.map((result) => {
            const view = new DataView(memory.buffer);
            const total =
              result !== 0 && withinMemory(result, 8, view.byteLength)
                ? view.getUint32(result + 4, true) + 8
                : Number.NaN;
            if (withinMemory(result, total, view.byteLength))
              return { result, total, status: view.getUint32(result, true) };
            if (result !== 0) host.poison();
            return undefined;
          }),
        ),
      (output) => (output === undefined ? Effect.void : release(output.result, output.total)),
    );
    if (output === undefined)
      return yield* new ComposeError({
        code: "wasmFailed",
        reason: host.poisoned() ? "Compose output is invalid" : "Compose returned no output",
      });
    const { result, total, status } = output;
    const body = new Uint8Array(memory.buffer, result + 8, total - 8).slice();
    if (status !== 0) {
      return yield* new ComposeError({
        code: printSafeCodes.get(status) ?? "composeFailed",
        status,
        reason: textDecoder.decode(body),
      });
    }
    return body;
  },
  Effect.scoped,
  (effect, engine) => Effect.filterOrFail(effect, () => !engine.host.poisoned(), trapped),
);

const noFonts: ComposeRuntimeService["fonts"] = Effect.succeed([]);

const bundledFonts = Effect.fnUntraced(function* (
  readFont: (url: URL) => Effect.Effect<Uint8Array, ComposeError>,
  regularFont: BundledFontSpec,
  extraFonts: ReadonlyArray<BundledFontSpec>,
  mode: "file" | "browser" | "signing",
  defaultBytes: WeakSet<Uint8Array>,
) {
  const readFace = ({ url, ...face }: BundledFontSpec) =>
    readFont(url).pipe(
      Effect.map((bytes) => {
        defaultBytes.add(bytes);
        return { ...face, bytes, family: "Plex Sans" };
      }),
    );
  const badgeFonts: ComposeRuntimeService["fonts"] = yield* Effect.cachedWithTTL(
    readFace(regularFont).pipe(Effect.map((face) => [face])),
    (exit) => (Exit.isSuccess(exit) ? Duration.infinity : Duration.zero),
  );
  if (mode !== "file") yield* badgeFonts.pipe(Effect.ignore, Effect.forkScoped);
  const fonts: ComposeRuntimeService["fonts"] =
    mode === "signing"
      ? badgeFonts
      : yield* Effect.cachedWithTTL(
          Effect.all([
            badgeFonts,
            Effect.forEach(extraFonts, readFace, { concurrency: "unbounded" }),
          ]).pipe(Effect.map(([badge, others]) => [...badge, ...others])),
          (exit) => (Exit.isSuccess(exit) ? Duration.infinity : Duration.zero),
        );
  return { badgeFonts, fonts };
});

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
      const { badgeFonts, fonts } =
        source.length === 0
          ? { badgeFonts: noFonts, fonts: noFonts }
          : yield* bundledFonts(...source, defaultBytes);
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
            withWasmInstance(needsArt ? art : base, (engine) =>
              run(engine, request, assets, defaultBytes, assetHashes, digest).pipe(
                Effect.ensuring(
                  Effect.suspend(() =>
                    engine.host.poisoned() ? RcRef.invalidate(needsArt ? art : base) : Effect.void,
                  ),
                ),
              ),
            ),
          ),
      });
    }),
  );
