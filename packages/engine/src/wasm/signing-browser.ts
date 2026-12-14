import { Context, Duration, Effect, Exit, Layer } from "effect";

import { ComposeError } from "../composition/config.js";
import {
  fetchComposeFont,
  instantiateCompose,
  makeComposeRuntime,
} from "../composition/runtime.js";
import type { BundledFontSpec } from "../composition/runtime.js";
import { Codecs, makeCodecs } from "./codecs.js";
import { PdfCoreError, PdfCoreErrorCodeValue, PdfCoreOperationValue } from "./config.js";
import { makeSigningPdfCore, SigningModuleLoader, SigningPdfCore } from "./pdf-signing-core.js";

export { ComposeRuntime } from "../composition/runtime.js";

const WASM_CONTENT_TYPE = "application/wasm";
const signingWasm = new URL("./signature-kit-signing.wasm", import.meta.url);
const codecsWasm = new URL("./codecs.wasm", import.meta.url);

export const regularComposeFont: BundledFontSpec = {
  weight: 400,
  style: "normal",
  url: new URL("./IBMPlexSans-Regular.ttf", import.meta.url),
};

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
  Effect.cachedWithTTL(load, (exit) =>
    Exit.isSuccess(exit) ? Duration.infinity : Duration.zero,
  ).pipe(
    Effect.tap((load) =>
      Effect.gen(function* () {
        const scope = yield* Effect.scope;
        yield* load.pipe(Effect.ignore, Effect.forkIn(scope));
      }),
    ),
  );

export const signingPdfCoreBrowserModule = compileBrowserModule(signingWasm);

export const signingWorkerModuleLoaderLayer: Layer.Layer<SigningModuleLoader | SigningPdfCore> =
  Layer.effectContext(
    Effect.gen(function* () {
      const load = yield* backgroundLoader(signingPdfCoreBrowserModule);
      const core = yield* backgroundLoader(Effect.flatMap(load, makeSigningPdfCore));
      return Context.make(SigningModuleLoader, load).pipe(Context.add(SigningPdfCore, core));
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

export const composeFromModuleLayer = (load: Effect.Effect<WebAssembly.Module, PdfCoreError>) =>
  makeComposeRuntime(
    load.pipe(
      Effect.mapError(
        ({ reason, status }) =>
          new ComposeError({
            code: "assetLoadFailed",
            reason: reason ?? "Could not load the signing module",
            ...(status === undefined ? {} : { status }),
          }),
      ),
      Effect.flatMap((module) => instantiateCompose(() => WebAssembly.instantiate(module))),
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
    fetchComposeFont,
    regularComposeFont,
    [],
    "signing",
  );
