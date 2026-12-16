import { Context, Duration, Effect, Exit, Layer } from "effect";

import { ComposeError } from "../composition/config.js";
import { fetchComposeFont, makeComposeRuntime } from "../composition/runtime.js";
import type { BundledFontSpec } from "../composition/runtime.js";
import { Codecs, makeCodecs } from "./codecs.js";
import {
  PdfCoreError,
  PdfCoreErrorCodeValue,
  PdfCoreOperationValue,
  PdfCoreSchemaNameValue,
} from "./config.js";
import type { ParsersError } from "./config.js";
import { isBrowserMainThread } from "../main-thread.js";
import { fetchWasmModule, wasmInstanceRef } from "./instance.js";
import { ParsersZip } from "./parsers-zip.js";
import { livePdfCoreInstance, pooledPdfCoreInstance } from "./pdf-bindings.js";
import { zipFailure } from "./pdf-result.js";
import type { SigningPdfCoreService } from "./pdf-signing-session.js";
import {
  makeSigningPdfCore,
  PdfTools,
  SigningModuleLoader,
  SigningPdfCore,
} from "./pdf-signing-core.js";
import * as Traced from "../tracing.js";

export { ComposeRuntime } from "../composition/runtime.js";

const signingWasm = new URL("./signature-kit-signing.wasm", import.meta.url);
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

export const signingPdfCoreBrowserModule = compileBrowserModule(signingWasm);

const zipModuleFailed = () =>
  new PdfCoreError({
    code: PdfCoreErrorCodeValue.wasmLoadFailed,
    operation: PdfCoreOperationValue.zipCreate,
    reason: "The ZIP WebAssembly module could not be loaded.",
  });

const zipCreateFailure = (error: ParsersError): PdfCoreError =>
  error.code === "wasmLoadFailed"
    ? zipModuleFailed()
    : error.code === "wasmLoadTimeout"
      ? new PdfCoreError({
          code: PdfCoreErrorCodeValue.wasmLoadTimeout,
          operation: PdfCoreOperationValue.zipCreate,
          phase: "fetch",
        })
      : error.code === "invalidOptions"
        ? new PdfCoreError({
            code: PdfCoreErrorCodeValue.invalidOptions,
            operation: PdfCoreOperationValue.zipCreate,
            schemaName: PdfCoreSchemaNameValue.zipCreateOptions,
          })
        : error.code === "memoryExhausted"
          ? new PdfCoreError({
              code: PdfCoreErrorCodeValue.memoryExhausted,
              operation: PdfCoreOperationValue.zipCreate,
            })
          : error.code === "limitExceeded"
            ? new PdfCoreError({
                code: PdfCoreErrorCodeValue.limitExceeded,
                operation: PdfCoreOperationValue.zipCreate,
                reason: "The ZIP creation request exceeds the 32-bit size limit.",
              })
            : zipFailure(PdfCoreOperationValue.zipCreate)(error);

const signingUnavailable = Effect.fail(
  new PdfCoreError({
    code: PdfCoreErrorCodeValue.unsupportedFeature,
    operation: PdfCoreOperationValue.load,
    reason: "The signing core runs only in a dedicated worker or a server runtime.",
  }),
);

export const pooledSigningPdfCore = Effect.fnUntraced(function* (
  load: Effect.Effect<WebAssembly.Module, PdfCoreError>,
  zipCreate: SigningPdfCoreService["zipCreate"],
) {
  const ref = yield* wasmInstanceRef(
    Effect.flatMap(load, (module) =>
      pooledPdfCoreInstance((host) => makeSigningPdfCore(module, zipCreate, host)),
    ),
  );
  const use =
    <Args extends ReadonlyArray<unknown>, A>(
      pick: (core: SigningPdfCoreService) => (...args: Args) => Effect.Effect<A, PdfCoreError>,
    ) =>
    (...args: Args) =>
      Effect.scoped(livePdfCoreInstance(ref, (core) => pick(core)(...args)));
  const service: SigningPdfCoreService = {
    sha2: use((core) => core.sha2),
    wasmMemoryBytes: use((core) => core.wasmMemoryBytes),
    inspect: use((core) => core.inspect),
    signatures: use((core) => core.signatures),
    signatureFields: use((core) => core.signatureFields),
    prepareSignature: use((core) => core.prepareSignature),
    openSigningDocument: (parts, spareBytes) =>
      livePdfCoreInstance(ref, (core) => core.openSigningDocument(parts, spareBytes)),
    revisionChanges: use((core) => core.revisionChanges),
    revisionComplete: use((core) => core.revisionComplete),
    zipCreate,
  };
  return { service, warm: Effect.scoped(livePdfCoreInstance(ref, () => Effect.void)) };
});

export const signingWorkerModuleLoaderLayer: Layer.Layer<
  SigningModuleLoader | SigningPdfCore | PdfTools,
  never,
  ParsersZip
> = Layer.effectContext(
  Effect.gen(function* () {
    if (isBrowserMainThread())
      return Context.make(SigningModuleLoader, signingUnavailable).pipe(
        Context.add(SigningPdfCore, signingUnavailable),
        Context.add(PdfTools, { _tag: "Unavailable" }),
      );
    const parsers = yield* ParsersZip;
    const zipCreate: SigningPdfCoreService["zipCreate"] = (entries, options) =>
      parsers.zipCreate(entries, options).pipe(Effect.mapError(zipCreateFailure));
    const load = yield* backgroundLoader(signingPdfCoreBrowserModule);
    const { service, warm } = yield* pooledSigningPdfCore(load, zipCreate);
    yield* Effect.forkScoped(Effect.ignore(warm));
    return Context.make(SigningModuleLoader, load).pipe(
      Context.add(SigningPdfCore, Effect.as(load, service)),
      Context.add(PdfTools, { _tag: "Unavailable" }),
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
