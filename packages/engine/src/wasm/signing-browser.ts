import { Context, Duration, Effect, Exit, Layer, RcRef } from "effect";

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
import {
  compileWasmResponse,
  invalidateOnTrap,
  wasmInstanceRef,
  withWasmInstance,
} from "./instance.js";
import { Parsers, parsersBrowserLayer } from "./parsers.js";
import { zipFailure } from "./pdf-bindings.js";
import type { PdfCoreSigningSession, SigningPdfCoreService } from "./pdf-bindings.js";
import {
  makeSigningPdfCore,
  PdfTools,
  SigningModuleLoader,
  SigningPdfCore,
} from "./pdf-signing-core.js";

export { ComposeRuntime } from "../composition/runtime.js";

const signingWasm = new URL("./signature-kit-signing.wasm", import.meta.url);
const codecsWasm = new URL("./codecs.wasm", import.meta.url);

export const regularComposeFont: BundledFontSpec = {
  weight: 400,
  style: "normal",
  url: new URL("./IBMPlexSans-Regular.ttf", import.meta.url),
};

type BrowserModuleResponse =
  | { readonly _tag: "Compiled"; readonly module: WebAssembly.Module }
  | { readonly _tag: "Status"; readonly status: number };

const fetchAndCompile = (url: URL, signal: AbortSignal): Promise<BrowserModuleResponse> =>
  fetch(url, { signal }).then((response) =>
    response.ok
      ? compileWasmResponse(response, signal).then((module) => ({
          _tag: "Compiled" as const,
          module,
        }))
      : (response.body?.cancel() ?? Promise.resolve()).then(
          () => ({ _tag: "Status" as const, status: response.status }),
          () => ({ _tag: "Status" as const, status: response.status }),
        ),
  );

export const compileBrowserModule = (url: URL): Effect.Effect<WebAssembly.Module, PdfCoreError> =>
  Effect.tryPromise({
    try: (signal) => fetchAndCompile(url, signal),
    catch: () =>
      new PdfCoreError({
        code: PdfCoreErrorCodeValue.wasmLoadFailed,
        operation: PdfCoreOperationValue.load,
        reason: "The PDF core WebAssembly module could not be fetched or compiled.",
      }),
  }).pipe(
    Effect.flatMap((result) =>
      result._tag === "Compiled"
        ? Effect.succeed(result.module)
        : Effect.fail(
            new PdfCoreError({
              code: PdfCoreErrorCodeValue.wasmLoadFailed,
              operation: PdfCoreOperationValue.load,
              status: result.status,
              reason: "The PDF core WebAssembly module request failed.",
            }),
          ),
    ),
    Effect.withSpan("pdfCore.wasm.compile", undefined, { captureStackTrace: false }),
  );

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

const zipModuleFailed = () =>
  new PdfCoreError({
    code: PdfCoreErrorCodeValue.wasmLoadFailed,
    operation: PdfCoreOperationValue.zipCreate,
    reason: "The ZIP WebAssembly module could not be loaded.",
  });

const zipCreateFailure = (error: ParsersError): PdfCoreError =>
  error.code === "invalidOptions"
    ? new PdfCoreError({
        code: PdfCoreErrorCodeValue.invalidOptions,
        operation: PdfCoreOperationValue.zipCreate,
        schemaName: PdfCoreSchemaNameValue.zipCreateOptions,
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

const trappedSession = <I, IE>(
  ref: RcRef.RcRef<I, IE>,
  session: PdfCoreSigningSession,
): PdfCoreSigningSession => {
  const trapped = invalidateOnTrap(ref);
  return {
    validationData: trapped(session.validationData),
    addValidationData: (input) => trapped(session.addValidationData(input)),
    prepareDocumentTimestamp: trapped(session.prepareDocumentTimestamp),
    addDocumentTimestamp: (token) => trapped(session.addDocumentTimestamp(token)),
    fields: trapped(session.fields),
    addRubricFields: (fields) => trapped(session.addRubricFields(fields)),
    addFields: (fields) => trapped(session.addFields(fields)),
    findText: (options) => trapped(session.findText(options)),
    prepare: (request, reserve) => trapped(session.prepare(request, reserve)),
    digestUpdate: (hash, before, after) => trapped(session.digestUpdate(hash, before, after)),
    signatures: (analysis) => trapped(session.signatures(analysis)),
    changes: (from) => trapped(session.changes(from)),
    withAppendix: (appendix, use) => trapped(session.withAppendix(appendix, use)),
  };
};

const pooledSigningPdfCore = Effect.fnUntraced(function* (
  load: Effect.Effect<WebAssembly.Module, PdfCoreError>,
  zipCreate: SigningPdfCoreService["zipCreate"],
) {
  const ref = yield* wasmInstanceRef(
    Effect.flatMap(load, (module) => makeSigningPdfCore(module, zipCreate)),
  );
  const use =
    <Args extends ReadonlyArray<unknown>, A>(
      pick: (core: SigningPdfCoreService) => (...args: Args) => Effect.Effect<A, PdfCoreError>,
    ) =>
    (...args: Args) =>
      withWasmInstance(ref, (core) => pick(core)(...args));
  const service: SigningPdfCoreService = {
    sha2: use((core) => core.sha2),
    wasmMemoryBytes: use((core) => core.wasmMemoryBytes),
    inspect: use((core) => core.inspect),
    signatures: use((core) => core.signatures),
    signatureFields: use((core) => core.signatureFields),
    prepareSignature: use((core) => core.prepareSignature),
    openSigningDocument: (parts, spareBytes) =>
      Effect.flatMap(RcRef.get(ref), (core) => core.openSigningDocument(parts, spareBytes)).pipe(
        Effect.map((session) => trappedSession(ref, session)),
        invalidateOnTrap(ref),
      ),
    revisionChanges: use((core) => core.revisionChanges),
    revisionComplete: use((core) => core.revisionComplete),
    zipCreate,
  };
  return { service, warm: withWasmInstance(ref, () => Effect.void) };
});

export class ParsersLoader extends Context.Service<
  ParsersLoader,
  Effect.Effect<Parsers["Service"], ParsersError>
>()("@signature-kit/engine/ParsersLoader") {}

export const parsersLoaderBrowserLayer: Layer.Layer<ParsersLoader> = Layer.effect(
  ParsersLoader,
  Effect.gen(function* () {
    const scope = yield* Effect.scope;
    return yield* Effect.cachedWithTTL(
      Layer.buildWithScope(parsersBrowserLayer, scope).pipe(Effect.map(Context.get(Parsers))),
      (exit) => (Exit.isSuccess(exit) ? Duration.infinity : Duration.zero),
    );
  }),
);

export const signingWorkerModuleLoaderLayer: Layer.Layer<
  SigningModuleLoader | SigningPdfCore | PdfTools,
  never,
  ParsersLoader
> = Layer.effectContext(
  Effect.gen(function* () {
    if (isBrowserMainThread())
      return Context.make(SigningModuleLoader, signingUnavailable).pipe(
        Context.add(SigningPdfCore, signingUnavailable),
        Context.add(PdfTools, { _tag: "Unavailable" }),
      );
    const scope = yield* Effect.scope;
    const parsers = yield* ParsersLoader;
    const zipCreate: SigningPdfCoreService["zipCreate"] = (entries, options) =>
      parsers.pipe(
        Effect.mapError(zipModuleFailed),
        Effect.flatMap((service) =>
          service.zipCreate(entries, options).pipe(Effect.mapError(zipCreateFailure)),
        ),
      );
    const load = yield* backgroundLoader(signingPdfCoreBrowserModule);
    const { service, warm } = yield* pooledSigningPdfCore(load, zipCreate);
    yield* warm.pipe(Effect.ignore, Effect.forkIn(scope));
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
