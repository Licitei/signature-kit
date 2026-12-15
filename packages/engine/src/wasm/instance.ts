import { Effect, RcRef, Schema } from "effect";
import type { FileSystem, Path, Scope } from "effect";

export const compileWasmResponse = (response: Response): Promise<WebAssembly.Module> =>
  WebAssembly.compileStreaming(response.clone()).then(
    (module) => module,
    () => response.arrayBuffer().then((bytes) => WebAssembly.compile(bytes)),
  );

const compiledFileModules = new Map<string, WebAssembly.Module>();

export type WasmFileStage = "location" | "read" | "compile";

export const fileWasmModule = <E>(
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  url: URL,
  failure: (stage: WasmFileStage) => E,
): Effect.Effect<WebAssembly.Module, E> =>
  Effect.gen(function* () {
    const cached = compiledFileModules.get(url.href);
    if (cached !== undefined) return cached;
    const location = yield* path.fromFileUrl(url).pipe(Effect.mapError(() => failure("location")));
    const bytes = yield* fileSystem.readFile(location).pipe(Effect.mapError(() => failure("read")));
    const module = yield* Effect.tryPromise({
      try: () => WebAssembly.compile(new Uint8Array(bytes)),
      catch: () => failure("compile"),
    });
    compiledFileModules.set(url.href, module);
    return module;
  });

export const wasmInstanceRef = <A, E, R>(
  acquire: Effect.Effect<A, E, R>,
): Effect.Effect<RcRef.RcRef<A, E>, never, R | Scope.Scope> =>
  RcRef.make({ acquire, idleTimeToLive: "30 seconds" });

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
