import { Context, Effect, Layer, RcRef, Schema } from "effect";
import type { Duration, FileSystem, Path, Scope } from "effect";
import type { WasmLoadPhase } from "../composition/config.js";
import { WasmLoadTimeout } from "./config.js";
import { FetchHttpClient, HttpClient, HttpClientResponse } from "effect/http";

const compileResponse = (response: Response): Promise<WebAssembly.Module> =>
  typeof WebAssembly.compileStreaming === "function" &&
  response.headers.get("content-type") === "application/wasm"
    ? WebAssembly.compileStreaming(response)
    : response.arrayBuffer().then((bytes) => WebAssembly.compile(bytes));

export type WasmLoadFailure<E> = (phase: WasmLoadPhase, status?: number) => E;

const isCompileError = Schema.is(Schema.instanceOf(WebAssembly.CompileError));

const fetchWeb = <A, E>(
  url: URL,
  read: (response: Response) => Promise<A>,
  failed: WasmLoadFailure<E>,
  timedOut: () => E,
): Effect.Effect<A, E> =>
  Effect.gen(function* () {
    const fetchClient = yield* Layer.build(FetchHttpClient.layer);
    const client = HttpClient.withScope(Context.get(fetchClient, HttpClient.HttpClient));
    const response = yield* client.get(url).pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.mapError((error) => failed("fetch", error.response?.status)),
    );
    const web = yield* Effect.orDie(Effect.fromOption(HttpClientResponse.toWeb(response)));
    return yield* Effect.tryPromise({
      try: () => read(web),
      catch: (cause) => failed(isCompileError(cause) ? "compile" : "fetch"),
    });
  }).pipe(
    Effect.scoped,
    Effect.provideService(HttpClient.TracerPropagationEnabled, false),
    (exchange) =>
      Effect.flatMap(WasmLoadTimeout, (duration) =>
        Effect.timeoutOrElse(exchange, { duration, orElse: () => Effect.fail(timedOut()) }),
      ),
  );

export const fetchWasmModule = <E>(
  url: URL,
  failed: WasmLoadFailure<E>,
  timedOut: () => E,
): Effect.Effect<WebAssembly.Module, E> => fetchWeb(url, compileResponse, failed, timedOut);

export const fetchAssetBytes = <E>(
  url: URL,
  failed: WasmLoadFailure<E>,
  timedOut: () => E,
): Effect.Effect<Uint8Array, E> =>
  fetchWeb(
    url,
    (response) => response.arrayBuffer().then((bytes) => new Uint8Array(bytes)),
    failed,
    timedOut,
  );

export const readWasmModule = <E>(
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  url: URL,
  failed: WasmLoadFailure<E>,
): Effect.Effect<WebAssembly.Module, E> =>
  path.fromFileUrl(url).pipe(
    Effect.flatMap(fileSystem.readFile),
    Effect.mapError(() => failed("read")),
    Effect.flatMap((bytes) =>
      Effect.tryPromise({
        try: () => WebAssembly.compile(new Uint8Array(bytes)),
        catch: () => failed("compile"),
      }),
    ),
  );

export const wasmInstanceRef = <A, E, R>(
  acquire: Effect.Effect<A, E, R>,
  { idleTimeToLive = "30 seconds" }: { readonly idleTimeToLive?: Duration.Input } = {},
): Effect.Effect<RcRef.RcRef<A, E>, never, R | Scope.Scope> =>
  RcRef.make({ acquire, idleTimeToLive });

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
  ).pipe(Effect.tapDefect(() => RcRef.invalidate(ref)));
