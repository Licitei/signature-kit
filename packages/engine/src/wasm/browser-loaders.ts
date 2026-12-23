import { Duration, Effect, Exit, Layer } from "effect";

import { ComposeError } from "../composition/config.js";
import { fetchComposeFont, makeComposeRuntime } from "../composition/runtime.js";
import type { BundledFontSpec } from "../composition/runtime.js";
import { Codecs, makeCodecs } from "./codecs.js";
import { PdfCoreError, PdfCoreErrorCodeValue, PdfCoreOperationValue } from "./config.js";
import { fetchWasmModule } from "./instance.js";
import * as Traced from "../tracing.js";

const codecsWasm = new URL("./codecs.wasm", import.meta.url);

export const regularComposeFont: BundledFontSpec = {
  weight: 400,
  style: "normal",
  url: new URL("./IBMPlexSans-Regular.ttf", import.meta.url),
};

export const compileBrowserModule = (url: URL): Effect.Effect<WebAssembly.Module, PdfCoreError> =>
  fetchWasmModule(
    url,
    (phase, status) =>
      new PdfCoreError({
        code: PdfCoreErrorCodeValue.wasmLoadFailed,
        operation: PdfCoreOperationValue.load,
        status,
        phase,
      }),
    () =>
      new PdfCoreError({
        code: PdfCoreErrorCodeValue.wasmLoadTimeout,
        operation: PdfCoreOperationValue.load,
        phase: "fetch",
      }),
  ).pipe(Traced.withSpan("pdfCore.wasm.compile", undefined, { captureStackTrace: false }));

export const backgroundLoader = <A>(load: Effect.Effect<A, PdfCoreError>) =>
  Effect.cachedWithTTL(load, (exit) =>
    Exit.isSuccess(exit) ? Duration.infinity : Duration.zero,
  ).pipe(Effect.tap((cached) => Effect.forkScoped(Effect.ignore(cached))));

export const codecsBrowserModule = compileBrowserModule(codecsWasm);

export const codecsBrowserLayer: Layer.Layer<Codecs> = Layer.effect(
  Codecs,
  makeCodecs(codecsBrowserModule),
);

export const codecsPrefetchBrowserLayer: Layer.Layer<Codecs> = Layer.effect(
  Codecs,
  makeCodecs(codecsBrowserModule).pipe(
    Effect.tap((codecs) => Effect.forkScoped(Effect.ignore(codecs.module))),
  ),
);

export const composeFromModuleLayer = (load: Effect.Effect<WebAssembly.Module, PdfCoreError>) =>
  makeComposeRuntime(
    load.pipe(
      Effect.mapError(
        ({ code, message, status, phase }) =>
          new ComposeError({
            code:
              code === PdfCoreErrorCodeValue.wasmLoadTimeout
                ? "assetLoadTimeout"
                : "assetLoadFailed",
            reason: message,
            status,
            phase,
          }),
      ),
    ),
    Effect.failSync(
      () =>
        new ComposeError({
          code: "composeFailed",
          reason:
            "Charts, SVG, codes, typography features, photos and art are not available in the signing engine",
        }),
    ),
    fetchComposeFont,
    regularComposeFont,
    [],
    "signing",
  );
