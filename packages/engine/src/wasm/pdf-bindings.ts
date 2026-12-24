import { Clock, Effect, Exit, MutableRef, RcRef, Schema, Scope, Tracer } from "effect";
import { WebCrypto } from "effect/crypto";
import * as Traced from "../tracing.js";
import type { PdfCoreExports, PdfSigningExports } from "./abi.js";
import {
  PdfCoreError,
  PdfCoreErrorCodeValue,
  PdfCoreOperationValue,
  PdfCoreSchemaNameValue,
} from "./config.js";
import { makeWasmHost } from "./host.js";
import type { WasmHost } from "./host.js";
import { makePdfWasmRuntime } from "./pdf-runtime.js";
import { makeOpenSigningDocument } from "./pdf-signing-document.js";
import { makeSigningOperations } from "./pdf-signing-operations.js";
import type { SigningPdfCoreService } from "./pdf-signing-session.js";
import { makeWasmTrace, wasmTraceImports } from "./trace.js";

export type PooledPdfCoreInstance<S> = {
  readonly core: S;
  readonly host: WasmHost;
  readonly retired: MutableRef.MutableRef<boolean>;
};

export const pooledPdfCoreInstance = <S>(
  make: (host: WasmHost) => Effect.Effect<S, PdfCoreError>,
): Effect.Effect<PooledPdfCoreInstance<S>, PdfCoreError> =>
  Effect.suspend(() => {
    const host = makeWasmHost();
    return Effect.map(make(host), (core) => ({
      core,
      host,
      retired: MutableRef.make(false),
    }));
  });

const retirePoisoned = <S>(
  ref: RcRef.RcRef<PooledPdfCoreInstance<S>, PdfCoreError>,
  { host, retired }: PooledPdfCoreInstance<S>,
): Effect.Effect<void> =>
  Effect.uninterruptible(
    Effect.suspend(() => {
      if (!host.poisoned() || MutableRef.get(retired)) return Effect.void;
      MutableRef.set(retired, true);
      return RcRef.invalidate(ref);
    }),
  );

const borrowLive = <S>(
  ref: RcRef.RcRef<PooledPdfCoreInstance<S>, PdfCoreError>,
  owner: Scope.Scope,
): Effect.Effect<S, PdfCoreError> =>
  Effect.gen(function* () {
    const attempt = yield* Scope.fork(owner);
    const instance = yield* RcRef.get(ref).pipe(Scope.provide(attempt));
    if (!instance.host.poisoned()) {
      yield* Scope.addFinalizer(attempt, retirePoisoned(ref, instance));
      return instance.core;
    }
    yield* retirePoisoned(ref, instance);
    yield* Effect.yieldNow;
    yield* Scope.close(attempt, Exit.void);
    return yield* borrowLive(ref, owner);
  });

export const livePdfCoreInstance = <S, A, E, R>(
  ref: RcRef.RcRef<PooledPdfCoreInstance<S>, PdfCoreError>,
  use: (core: S) => Effect.Effect<A, E, R>,
): Effect.Effect<A, PdfCoreError | E, Scope.Scope | Exclude<R, Scope.Scope>> =>
  Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const child = yield* Scope.fork(yield* Effect.scope);
      return yield* restore(
        borrowLive(ref, child).pipe(Effect.flatMap(use), Scope.provide(child)),
      ).pipe(
        Effect.onExit((exit) => (Exit.isSuccess(exit) ? Effect.void : Scope.close(child, exit))),
      );
    }),
  );

export const makeSigningBindings = <
  Exports extends PdfSigningExports & Partial<Pick<PdfCoreExports, "pdf_core_add_rubric_fields">>,
>(
  module: WebAssembly.Module,
  exportsSchema: Schema.Decoder<Exports>,
  host: WasmHost = makeWasmHost(),
) =>
  Effect.gen(function* () {
    const collectCopySizes = (yield* Effect.tracer) !== Tracer.nativeTracer;
    const webCrypto = yield* WebCrypto.WebCrypto;
    const imports = wasmTraceImports(yield* Clock.Clock);

    const instance = yield* Effect.tryPromise({
      try: () => WebAssembly.instantiate(module, imports),
      catch: () =>
        new PdfCoreError({
          code: PdfCoreErrorCodeValue.wasmLoadFailed,
          operation: PdfCoreOperationValue.load,
          reason: "The PDF core WebAssembly module failed to instantiate.",
        }),
    }).pipe(Traced.withSpan("pdfCore.wasm.instantiate"));

    const core = yield* Schema.decodeUnknownEffect(exportsSchema)(instance.exports).pipe(
      Effect.mapError(
        (issue) =>
          new PdfCoreError({
            code: PdfCoreErrorCodeValue.wasmLoadFailed,
            operation: PdfCoreOperationValue.load,
            schemaName: PdfCoreSchemaNameValue.exports,
            reason: "The PDF core WebAssembly module does not expose the expected exports.",
            issueMessage: String(issue),
          }),
      ),
    );
    yield* Effect.annotateCurrentSpan(
      "signature_kit.wasm.memory_bytes",
      core.memory.buffer.byteLength,
    );
    const trace = makeWasmTrace(core, host);

    const runtime = yield* makePdfWasmRuntime(core, host, trace, collectCopySizes);
    const operations = makeSigningOperations(core, runtime);
    const { readBlock } = runtime;
    const {
      runInspect,
      signatures,
      signatureFields,
      signingSource,
      prepareSignature,
      sha2,
      revisionChanges,
      revisionComplete,
    } = operations;
    const openSigningDocument = makeOpenSigningDocument(core, runtime, operations, webCrypto);

    const service: Omit<SigningPdfCoreService, "zipCreate"> = {
      wasmMemoryBytes: () => Effect.sync(() => core.memory.buffer.byteLength),
      inspect: (pdf, options) =>
        runInspect(
          (operation, entry, flags, indexes, decode) =>
            readBlock(operation, entry, pdf, flags, indexes, decode),
          options,
        ),
      signatures: (pdf, analysis) => signatures(signingSource(pdf), analysis),
      signatureFields: (pdf) => signatureFields(signingSource(pdf)),
      prepareSignature,
      openSigningDocument,
      sha2,
      revisionChanges: (pdf, from) => revisionChanges(signingSource(pdf), from),
      revisionComplete,
    };
    return { service, core, runtime, operations };
  }).pipe(Traced.withSpan(PdfCoreOperationValue.load));
