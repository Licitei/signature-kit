import { Context, Effect, Layer } from "effect";

import { PdfCoreError, PdfCoreErrorCodeValue, PdfCoreOperationValue } from "./config.js";
import { PdfCoreModuleLoader, SigningModuleLoader } from "./pdf-core.js";

const WASM_CONTENT_TYPE = "application/wasm";
const signingWasm = new URL("./signature-kit-signing.wasm", import.meta.url);

export const compileBrowserModule = (url: URL): Effect.Effect<WebAssembly.Module, PdfCoreError> =>
  Effect.gen(function* () {
    const response = yield* Effect.tryPromise({
      try: (signal) => fetch(url, { signal }),
      catch: () =>
        new PdfCoreError({
          code: PdfCoreErrorCodeValue.wasmLoadFailed,
          operation: PdfCoreOperationValue.load,
          reason: "The PDF core WebAssembly module could not be fetched.",
        }),
    });
    if (!response.ok) {
      return yield* new PdfCoreError({
        code: PdfCoreErrorCodeValue.wasmLoadFailed,
        operation: PdfCoreOperationValue.load,
        status: response.status,
        reason: "The PDF core WebAssembly module request failed.",
      });
    }
    return yield* Effect.tryPromise({
      try: async () =>
        response.headers.get("content-type") === WASM_CONTENT_TYPE
          ? WebAssembly.compileStreaming(response)
          : WebAssembly.compile(await response.arrayBuffer()),
      catch: () =>
        new PdfCoreError({
          code: PdfCoreErrorCodeValue.wasmLoadFailed,
          operation: PdfCoreOperationValue.load,
          reason: "The PDF core WebAssembly module could not be compiled.",
        }),
    });
  }).pipe(Effect.withSpan("pdfCore.wasm.compile", undefined, { captureStackTrace: false }));

export const backgroundLoader = (module: Effect.Effect<WebAssembly.Module, PdfCoreError>) =>
  Effect.cached(module).pipe(
    Effect.tap((load) =>
      Effect.gen(function* () {
        const scope = yield* Effect.scope;
        yield* load.pipe(Effect.ignore, Effect.forkIn(scope));
      }),
    ),
  );

export const signingPdfCoreBrowserModule = compileBrowserModule(signingWasm);

export const signingWorkerModuleLoaderLayer: Layer.Layer<
  PdfCoreModuleLoader | SigningModuleLoader
> = Layer.effectContext(
  Effect.gen(function* () {
    const load = yield* backgroundLoader(signingPdfCoreBrowserModule);
    return Context.make(PdfCoreModuleLoader, load).pipe(Context.add(SigningModuleLoader, load));
  }),
);
