import {
  Cache,
  Context,
  Deferred,
  Duration,
  Effect,
  Equal,
  Exit,
  Hash,
  Layer,
  Option,
  RcRef,
  Schema,
} from "effect";
import type { FileSystem, Path, Scope } from "effect";

const untilAborted = <A>(signal: AbortSignal | undefined, run: () => Promise<A>): Promise<A> => {
  if (signal === undefined) return run();
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<A>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    void run()
      .then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", abort));
  });
};

const releaseBody = (response: Response) => {
  if (!response.bodyUsed) void response.body?.cancel().catch(() => undefined);
};

const streamsWasm = (response: Response) =>
  typeof WebAssembly.compileStreaming === "function" &&
  response.headers.get("content-type")?.trim().toLowerCase() === "application/wasm";

export const compileWasmResponse = (
  response: Response,
  signal?: AbortSignal,
): Promise<WebAssembly.Module> =>
  untilAborted(signal, () =>
    streamsWasm(response)
      ? WebAssembly.compileStreaming(response)
      : response.arrayBuffer().then((bytes) => WebAssembly.compile(bytes)),
  ).catch((cause: unknown) => {
    releaseBody(response);
    return Promise.reject(cause);
  });

export type WasmFileStage = "location" | "read" | "compile";
export type WasmFetchStage = "fetch" | "compile";

class WasmSourceKey<Platform extends object, Locator extends object> implements Equal.Equal {
  constructor(
    readonly platform: Platform,
    readonly locator: Locator,
    readonly url: URL,
  ) {}
  [Equal.symbol](that: Equal.Equal): boolean {
    return (
      isWasmSourceKey(that) &&
      that.platform === this.platform &&
      that.locator === this.locator &&
      that.url.href === this.url.href
    );
  }
  [Hash.symbol](): number {
    return Hash.string(this.url.href);
  }
}

const isWasmSourceKey = Schema.is(Schema.instanceOf(WasmSourceKey));

type Fetch = typeof globalThis.fetch;
type FileSourceKey = WasmSourceKey<FileSystem.FileSystem, Path.Path>;
type FetchSourceKey = WasmSourceKey<Fetch, Fetch>;

export interface WasmModulesService {
  readonly file: (
    fileSystem: FileSystem.FileSystem,
    path: Path.Path,
    url: URL,
  ) => Effect.Effect<WebAssembly.Module, WasmFileStage>;
  readonly fetch: (url: URL) => Effect.Effect<WebAssembly.Module, WasmFetchStage>;
}

const isCompileError = Schema.is(Schema.instanceOf(WebAssembly.CompileError));

const readFileModule = ({ platform: fileSystem, locator: path, url }: FileSourceKey) =>
  Effect.gen(function* () {
    const location = yield* path
      .fromFileUrl(url)
      .pipe(Effect.mapError((): WasmFileStage => "location"));
    const bytes = yield* fileSystem
      .readFile(location)
      .pipe(Effect.mapError((): WasmFileStage => "read"));
    return yield* Effect.tryPromise({
      try: () => WebAssembly.compile(new Uint8Array(bytes)),
      catch: (): WasmFileStage => "compile",
    });
  });

const fetchModule = ({ platform: fetch, url }: FetchSourceKey) =>
  Effect.tryPromise({
    try: async (signal) => {
      const response = await fetch(url, { signal });
      if (response.ok) return compileWasmResponse(response, signal);
      releaseBody(response);
      return Promise.reject(response.status);
    },
    catch: (cause): WasmFetchStage => (isCompileError(cause) ? "compile" : "fetch"),
  });

const cacheSuccesses = (exit: Exit.Exit<unknown, unknown>) =>
  Exit.isSuccess(exit) ? Duration.infinity : Duration.zero;

const makeWasmModules = Effect.gen(function* () {
  const files = yield* Cache.makeWith(readFileModule, {
    capacity: 64,
    timeToLive: cacheSuccesses,
  });
  const fetched = yield* Cache.makeWith(fetchModule, {
    capacity: 64,
    timeToLive: cacheSuccesses,
  });
  return {
    file: (fileSystem, path, url) => Cache.get(files, new WasmSourceKey(fileSystem, path, url)),
    fetch: (url) => Cache.get(fetched, new WasmSourceKey(globalThis.fetch, globalThis.fetch, url)),
  } satisfies WasmModulesService;
});

const processCache = Deferred.makeUnsafe<WasmModulesService>();

const processReady = Effect.suspend(() =>
  Deferred.isDoneUnsafe(processCache)
    ? Deferred.await(processCache)
    : makeWasmModules.pipe(
        Effect.flatMap((modules) => Deferred.succeed(processCache, modules)),
        Effect.andThen(Deferred.await(processCache)),
      ),
);

const processWasmModules: WasmModulesService = {
  file: (fileSystem, path, url) =>
    Effect.flatMap(processReady, (modules) => modules.file(fileSystem, path, url)),
  fetch: (url) => Effect.flatMap(processReady, (modules) => modules.fetch(url)),
};

export class WasmModules extends Context.Service<WasmModules, WasmModulesService>()(
  "@signature-kit/engine/WasmModules",
) {}

export const wasmModulesLayer = Layer.effect(WasmModules, makeWasmModules);

const wasmModules = Effect.map(Effect.serviceOption(WasmModules), (modules) =>
  Option.getOrElse(modules, () => processWasmModules),
);

export const fileWasmModule = <E>(
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  url: URL,
  failure: (stage: WasmFileStage) => E,
): Effect.Effect<WebAssembly.Module, E> =>
  Effect.flatMap(wasmModules, (modules) => modules.file(fileSystem, path, url)).pipe(
    Effect.mapError(failure),
  );

export const fetchWasmModule = <E>(
  url: URL,
  failure: (stage: WasmFetchStage) => E,
): Effect.Effect<WebAssembly.Module, E> =>
  Effect.flatMap(wasmModules, (modules) => modules.fetch(url)).pipe(Effect.mapError(failure));

export const wasmInstanceRef = <A, E, R>(
  acquire: Effect.Effect<A, E, R>,
  { idleTimeToLive = "30 seconds" }: { readonly idleTimeToLive?: Duration.Input } = {},
): Effect.Effect<RcRef.RcRef<A, E>, never, R | Scope.Scope> =>
  RcRef.make({ acquire, idleTimeToLive });

export const isWasmTrap = Schema.is(Schema.instanceOf(WebAssembly.RuntimeError));

export const invalidateOnTrap =
  <I, IE>(ref: RcRef.RcRef<I, IE>) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.tapDefect((defect) => (isWasmTrap(defect) ? RcRef.invalidate(ref) : Effect.void)),
    );

export const withWasmInstance = <I, IE, A, E, R>(
  ref: RcRef.RcRef<I, IE>,
  use: (instance: I) => Effect.Effect<A, E, R>,
  poisoned: (error: E) => boolean = () => false,
): Effect.Effect<A, E | IE, Exclude<R, Scope.Scope>> =>
  Effect.scoped(
    Effect.flatMap(RcRef.get(ref), (instance) =>
      use(instance).pipe(
        Effect.tapError((error) => (poisoned(error) ? RcRef.invalidate(ref) : Effect.void)),
      ),
    ),
  ).pipe(invalidateOnTrap(ref));
