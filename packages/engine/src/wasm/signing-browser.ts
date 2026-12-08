import { Context, Effect, Layer } from "effect";

import { Codecs, makeCodecs } from "./codecs.js";
import { PdfCoreError, PdfCoreErrorCodeValue, PdfCoreOperationValue } from "./config.js";
import {
  makeSigningPdfCore,
  PdfCoreModuleLoader,
  SigningModuleLoader,
  SigningPdfCore,
} from "./pdf-signing-core.js";

const WASM_CONTENT_TYPE = "application/wasm";
const signingWasm = new URL("./signature-kit-signing.wasm", import.meta.url);
const codecsWasm = new URL("./codecs.wasm", import.meta.url);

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

export const backgroundLoader = <A>(load: Effect.Effect<A, PdfCoreError>) =>
  Effect.cached(load).pipe(
    Effect.tap((load) =>
      Effect.gen(function* () {
        const scope = yield* Effect.scope;
        yield* load.pipe(Effect.ignore, Effect.forkIn(scope));
      }),
    ),
  );

export const signingPdfCoreBrowserModule = compileBrowserModule(signingWasm);

export const signingWorkerModuleLoaderLayer: Layer.Layer<
  PdfCoreModuleLoader | SigningModuleLoader | SigningPdfCore
> = Layer.effectContext(
  Effect.gen(function* () {
    const load = yield* backgroundLoader(signingPdfCoreBrowserModule);
    const core = yield* backgroundLoader(Effect.flatMap(load, makeSigningPdfCore));
    return Context.make(PdfCoreModuleLoader, load).pipe(
      Context.add(SigningModuleLoader, load),
      Context.add(SigningPdfCore, core),
    );
  }),
);

export const codecsBrowserModule = compileBrowserModule(codecsWasm);

export const codecsBrowserLayer: Layer.Layer<Codecs> = Layer.effect(
  Codecs,
  makeCodecs(codecsBrowserModule),
);

export const codecsPrefetchBrowserLayer: Layer.Layer<Codecs> = Layer.effect(
  Codecs,
  Effect.flatMap(backgroundLoader(codecsBrowserModule), makeCodecs),
);
