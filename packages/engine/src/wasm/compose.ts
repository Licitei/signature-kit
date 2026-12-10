import { Duration, Effect, Exit, FileSystem, Layer, Path, Schema, Semaphore } from "effect";
import { Base64 } from "effect/encoding";
import { ComposeRuntime } from "../composition/runtime.js";
export { ComposeRuntime } from "../composition/runtime.js";
import { ComposeError } from "../composition/config.js";
import type { ComposeErrorCode } from "../composition/config.js";
import type { ComposeFont } from "../composition/schemas.js";
import { Digest } from "effect/crypto";
import type { PdfCoreError } from "./config.js";

const wasm = new URL("./compose.wasm", import.meta.url);
const fullWasm = new URL("./compose-full.wasm", import.meta.url);
const artWasm = new URL("./compose-art.wasm", import.meta.url);
const Allocate = Schema.declare(
  (value): value is (length: number) => number => typeof value === "function",
);
const Run = Schema.declare(
  (value): value is (address: number, length: number) => number => typeof value === "function",
);
const Free = Schema.declare(
  (value): value is (address: number, length: number) => void => typeof value === "function",
);
const WasmExports = Schema.Struct({
  memory: Schema.instanceOf(WebAssembly.Memory),
  pdf_compose_alloc: Allocate,
  pdf_compose_free: Free,
  pdf_compose_run: Run,
  pdf_compose_register_asset: Run,
  pdf_compose_unregister_asset: Schema.declare(
    (value): value is (id: number) => void => typeof value === "function",
  ),
});
const regular = {
  weight: 400,
  style: "normal",
  url: new URL("./IBMPlexSans-Regular.ttf", import.meta.url),
} satisfies Omit<ComposeFont, "family" | "bytes"> & { url: URL };
const otherFonts = [
  { weight: 500, style: "normal", url: new URL("./IBMPlexSans-Medium.ttf", import.meta.url) },
  { weight: 700, style: "normal", url: new URL("./IBMPlexSans-Bold.ttf", import.meta.url) },
  { weight: 400, style: "italic", url: new URL("./IBMPlexSans-Italic.otf", import.meta.url) },
] satisfies ReadonlyArray<Omit<ComposeFont, "family" | "bytes"> & { url: URL }>;

const fetchFont = (url: URL) =>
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

const instantiate = (load: () => Promise<WebAssembly.Instance>) =>
  Effect.tryPromise({
    try: load,
    catch: () =>
      new ComposeError({
        code: "assetLoadFailed",
        reason: "Could not instantiate the compose engine",
      }),
  });

const instantiateBytes = (bytes: ArrayBuffer | Uint8Array<ArrayBuffer>) =>
  instantiate(() => WebAssembly.instantiate(bytes).then(({ instance }) => instance));

const decodeExports = (instance: WebAssembly.Instance) =>
  Schema.decodeUnknownEffect(WasmExports)(instance.exports).pipe(
    Effect.mapError(
      () => new ComposeError({ code: "assetLoadFailed", reason: "Invalid compose engine exports" }),
    ),
  );

const assetLimit = 64 * 1024 * 1024;
const requestLimit = 128 * 1024 * 1024;
const registryCapacity = 512;
const assetIdOffset = 16;
const printSafeCodes = new Map<number, ComposeErrorCode>([
  [14, "printEdgeExceeded"],
  [15, "printCoverageExceeded"],
]);

type Engine = {
  readonly exports: Effect.Effect<typeof WasmExports.Type, ComposeError>;
  readonly registry: Map<Uint8Array | string, { id: number; size: number }>;
  resident: number;
};

const engineOf = (load: Effect.Effect<WebAssembly.Instance, ComposeError>) =>
  Effect.map(Effect.cached(load.pipe(Effect.flatMap(decodeExports))), (exports): Engine => ({
    exports,
    registry: new Map(),
    resident: 0,
  }));

type AssetHashEntry = {
  readonly key: string;
  readonly length: number;
  readonly lo: number;
  readonly hi: number;
};

const assetFingerprint = (bytes: Uint8Array): readonly [number, number] => {
  let lo = 0x811c9dc5 ^ bytes.byteLength;
  let hi = 0x9e3779b9 ^ bytes.byteLength;
  const alignedEnd = bytes.byteLength & ~3;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let offset = 0; offset < alignedEnd; offset += 4) {
    const word = view.getUint32(offset, true);
    lo = Math.imul(lo ^ word, 0x01000193);
    hi = Math.imul(hi ^ (word + offset), 0x85ebca6b);
  }
  for (let offset = alignedEnd; offset < bytes.byteLength; offset += 1) {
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
  if (assets.some((asset) => asset.length === 0 || asset.length > assetLimit)) {
    return yield* new ComposeError({
      code: "composeFailed",
      reason: "Compose asset must contain between 1 byte and 64 MiB",
    });
  }
  const requestSize = assets.reduce((size, asset) => size + asset.length, request.length);
  if (requestSize > requestLimit) {
    return yield* new ComposeError({
      code: "invalidDocument",
      reason: "Compose request and its assets exceed 128 MiB",
    });
  }
  const entries = yield* Effect.forEach(
    assets,
    (bytes): Effect.Effect<{ key: Uint8Array | string; bytes: Uint8Array }, ComposeError> => {
      if (defaultBytes.has(bytes)) return Effect.succeed({ key: bytes, bytes });
      const [lo, hi] = assetFingerprint(bytes);
      const cached = assetHashes.get(bytes);
      if (
        cached !== undefined &&
        cached.length === bytes.byteLength &&
        cached.lo === lo &&
        cached.hi === hi
      ) {
        return Effect.succeed({ key: cached.key, bytes });
      }
      return digest.digest(Digest.sha256, bytes).pipe(
        Effect.map((hash) => {
          const key = Base64.encode(hash);
          assetHashes.set(bytes, { key, length: bytes.byteLength, lo, hi });
          return { key, bytes };
        }),
        Effect.mapError(
          () => new ComposeError({ code: "wasmFailed", reason: "Compose asset hashing failed" }),
        ),
      );
    },
  );
  const required = new Map(entries.map(({ key, bytes }) => [key, bytes.length]));
  const {
    memory,
    pdf_compose_alloc,
    pdf_compose_free,
    pdf_compose_run,
    pdf_compose_register_asset,
    pdf_compose_unregister_asset,
  } = yield* engine.exports;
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
  for (const { key, bytes } of entries) {
    const prior = engine.registry.get(key);
    if (prior !== undefined) {
      engine.registry.delete(key);
      engine.registry.set(key, prior);
      ids.push(prior.id);
      continue;
    }
    const id = yield* Effect.acquireUseRelease(
      Effect.try({
        try: () => pdf_compose_alloc(bytes.length),
        catch: () =>
          new ComposeError({
            code: "wasmFailed",
            reason: "Compose asset allocation failed",
          }),
      }),
      (pointer) =>
        Effect.try({
          try: () => {
            new Uint8Array(memory.buffer, pointer, bytes.length).set(bytes);
            const registered = pdf_compose_register_asset(pointer, bytes.length) >>> 0;
            if (registered !== 0) {
              engine.registry.set(key, { id: registered, size: bytes.length });
              engine.resident += bytes.length;
            }
            return registered;
          },
          catch: () =>
            new ComposeError({
              code: "wasmFailed",
              reason: "Compose asset registration trapped",
            }),
        }),
      (pointer) => Effect.sync(() => pdf_compose_free(pointer, bytes.length)),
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
    Effect.try({
      try: () => Number(pdf_compose_alloc(request.length)),
      catch: () => new ComposeError({ code: "wasmFailed", reason: "Compose allocation failed" }),
    }),
    (pointer) => Effect.sync(() => pdf_compose_free(pointer, request.length)),
  );
  new Uint8Array(memory.buffer, input, request.length).set(request);
  const view = new DataView(memory.buffer, input, request.length);
  for (const [index, id] of ids.entries()) view.setUint32(assetIdOffset + index * 4, id, true);
  const result = yield* Effect.try({
    try: () => Number(pdf_compose_run(input, request.length)),
    catch: () => new ComposeError({ code: "wasmFailed", reason: "Compose execution trapped" }),
  });
  if (result === 0)
    return yield* new ComposeError({
      code: "wasmFailed",
      reason: "Compose returned no output",
    });
  const header = new DataView(memory.buffer, result, 8);
  const status = header.getUint32(0, true);
  const length = header.getUint32(4, true);
  const body = yield* Effect.acquireUseRelease(
    Effect.succeed(result),
    (pointer) => Effect.sync(() => new Uint8Array(memory.buffer, pointer + 8, length).slice()),
    (pointer) => Effect.sync(() => pdf_compose_free(pointer, length + 8)),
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

const make = (
  load: Effect.Effect<WebAssembly.Instance, ComposeError>,
  loadFull: Effect.Effect<WebAssembly.Instance, ComposeError>,
  loadArt: Effect.Effect<WebAssembly.Instance, ComposeError>,
  readFont: (url: URL) => Effect.Effect<Uint8Array, ComposeError>,
  mode: "file" | "browser" | "signing",
) =>
  Layer.effect(
    ComposeRuntime,
    Effect.gen(function* () {
      const digest = yield* Digest.Digest;
      const defaultBytes = new WeakSet<Uint8Array>();
      const assetHashes = new WeakMap<Uint8Array, AssetHashEntry>();
      const readFace = ({ url, ...face }: Omit<ComposeFont, "family" | "bytes"> & { url: URL }) =>
        readFont(url).pipe(
          Effect.map((bytes) => {
            defaultBytes.add(bytes);
            return { ...face, bytes, family: "Plex Sans" };
          }),
        );
      const badgeFonts = yield* Effect.cachedWithTTL(
        readFace(regular).pipe(Effect.map((face) => [face])),
        (exit) => (Exit.isSuccess(exit) ? Duration.infinity : Duration.zero),
      );
      if (mode !== "file") yield* badgeFonts.pipe(Effect.ignore, Effect.forkScoped);
      const fonts =
        mode === "signing"
          ? badgeFonts
          : yield* Effect.cached(
              Effect.all([
                badgeFonts,
                Effect.forEach(otherFonts, readFace, { concurrency: "unbounded" }),
              ]).pipe(Effect.map(([badge, others]) => [...badge, ...others])),
            );
      const base = yield* engineOf(load);
      const full = yield* engineOf(loadFull);
      const art = yield* engineOf(loadArt);
      const permit = yield* Semaphore.make(1);
      return ComposeRuntime.of({
        fonts,
        badgeFonts,
        prewarmBadge: Effect.all([badgeFonts, base.exports], { concurrency: 2, discard: true }),
        render: ({ request, assets, full: needsFull, art: needsArt }) =>
          permit.withPermit(
            run(
              needsArt ? art : needsFull ? full : base,
              request,
              assets,
              defaultBytes,
              assetHashes,
              digest,
            ),
          ),
      });
    }),
  );

const fetchEngine = (url: URL, name: string) =>
  Effect.tryPromise({
    try: async (signal) => {
      const response = await fetch(url, { signal });
      return response.ok ? response.arrayBuffer() : Promise.reject(response.status);
    },
    catch: () => new ComposeError({ code: "assetLoadFailed", reason: `Could not load ${name}` }),
  }).pipe(Effect.flatMap(instantiateBytes));

export const composeBrowserLayer = make(
  fetchEngine(wasm, "compose.wasm"),
  fetchEngine(fullWasm, "compose-full.wasm"),
  fetchEngine(artWasm, "compose-art.wasm"),
  fetchFont,
  "browser",
);

export const composeFromModuleLayer = (load: Effect.Effect<WebAssembly.Module, PdfCoreError>) =>
  make(
    load.pipe(
      Effect.mapError(
        ({ reason, status }) =>
          new ComposeError({
            code: "assetLoadFailed",
            reason: reason ?? "Could not load the signing module",
            ...(status === undefined ? {} : { status }),
          }),
      ),
      Effect.flatMap((module) => instantiate(() => WebAssembly.instantiate(module))),
    ),
    Effect.failSync(
      () =>
        new ComposeError({
          code: "composeFailed",
          reason:
            "Charts, SVG, codes and typography features are not available in the signing engine",
        }),
    ),
    Effect.failSync(
      () =>
        new ComposeError({
          code: "composeFailed",
          reason: "Photos are not available in the signing engine",
        }),
    ),
    fetchFont,
    "signing",
  );

export const composeFileLayer = Layer.unwrap(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const readEngine = (url: URL, name: string) =>
      path.fromFileUrl(url).pipe(
        Effect.flatMap((location) => fs.readFile(location)),
        Effect.map((bytes) => new Uint8Array(bytes)),
        Effect.mapError(
          () => new ComposeError({ code: "assetLoadFailed", reason: `Could not read ${name}` }),
        ),
        Effect.flatMap(instantiateBytes),
      );
    return make(
      readEngine(wasm, "compose.wasm"),
      readEngine(fullWasm, "compose-full.wasm"),
      readEngine(artWasm, "compose-art.wasm"),
      (font) =>
        path.fromFileUrl(font).pipe(
          Effect.flatMap(fs.readFile),
          Effect.mapError(
            () =>
              new ComposeError({
                code: "assetLoadFailed",
                reason: "Could not read a bundled font",
              }),
          ),
        ),
      "file",
    );
  }),
);
