import * as BrowserWorkerRunner from "@effect/platform-browser/BrowserWorkerRunner";
import { a1Details, readA1Certificate } from "@signature-kit/engine/a1-raw";
import type { ToolMethod } from "@signature-kit/engine/rpc-signing";
import { Context, Effect, Layer, Redacted, Ref, Schema } from "effect";
import type { Digest } from "effect/crypto";
import * as RpcServer from "effect/rpc/RpcServer";
import type { WorkerError } from "effect/workers";
import { Batches, batchRuntimeLayer } from "@signature-kit/engine/batches";
import type { ComposeRuntime } from "@signature-kit/engine/compose";
import {
  A1Sessions,
  Documents,
  LocalRuntime,
  PdfEngine,
  localRuntimeLayer,
  webCryptoLayer,
  pdfEngineLayer,
} from "@signature-kit/engine/engine";
import {
  PdfSignatures,
  pdfSignaturesLayer,
  StampResolver,
} from "@signature-kit/engine/pdf-signatures";
import {
  BatchConfigSchema,
  protocolMismatchError,
  SigningRpcs,
  PROTOCOL_VERSION,
} from "@signature-kit/engine/rpc-signing";
import {
  codecsPrefetchBrowserLayer,
  composeFromModuleLayer,
  parsersLoaderBrowserLayer,
} from "@signature-kit/engine/wasm/signing-browser";
import type { ParsersLoader } from "@signature-kit/engine/wasm/signing-browser";
import { SigningModuleLoader } from "@signature-kit/engine/wasm/pdf-signing-core";
import type { PdfTools, SigningPdfCore } from "@signature-kit/engine/wasm/pdf-signing-core";
import { WorkerObservability, workerObservabilityLayer } from "./observability.js";
import { Traced } from "@signature-kit/engine/rpc";
import { fontKey, type RegisteredFont } from "./font-rpc.js";

export class RegisteredFonts extends Context.Service<
  RegisteredFonts,
  Ref.Ref<ReadonlyMap<string, RegisteredFont>>
>()("@signature-kit/browser/RegisteredFonts") {}

const registeredFontsLayer = Layer.effect(
  RegisteredFonts,
  Ref.make<ReadonlyMap<string, RegisteredFont>>(new Map()),
);

const wipePfx = (pfx: Redacted.Redacted<Uint8Array>) =>
  Effect.sync(() => Redacted.value(pfx).fill(0));

const signingHandlersLayer = (
  capabilities: ReadonlyArray<ToolMethod>,
  options: LocalWorkerOptions,
) =>
  SigningRpcs.toLayer(
    Effect.gen(function* () {
      const { instanceId } = yield* LocalRuntime;
      const documents = yield* Documents;
      const a1 = yield* A1Sessions;
      const resolve = yield* StampResolver;
      const pdf = yield* PdfEngine;
      const signatures = yield* PdfSignatures;
      const batches = yield* Batches;
      const observability = yield* WorkerObservability;
      const fonts = yield* RegisteredFonts;
      return SigningRpcs.of({
        Hello: Effect.fn(function* ({ version, init }) {
          if (version !== PROTOCOL_VERSION) return yield* protocolMismatchError();
          if (init?.fonts !== undefined)
            yield* Ref.set(fonts, new Map(init.fonts.map((font) => [fontKey(font), font])));
          if (init !== undefined) yield* observability.install(init.observability ?? {});
          return {
            instanceId,
            capabilities,
            offscreenCanvas:
              capabilities.includes("PdfRenderPage") &&
              typeof OffscreenCanvas === "function" &&
              typeof OffscreenCanvas.prototype.transferToImageBitmap === "function",
            onlineValidation:
              capabilities.includes("PdfValidate") && options.validationNetwork === true,
            version: PROTOCOL_VERSION,
          };
        }, Traced.withSpan("local.hello")),
        Prewarm: () => signatures.prewarm,
        DocumentsOpenBlob: ({ blob }) => documents.openBlob(blob),
        DocumentsOpen: ({ bytes }) => documents.open(bytes, { transfer: true }),
        DocumentsExport: ({ handle }) => documents.export(handle),
        DocumentsExportZip: ({ entries, timestamp, defaultCompression, forceZip64 }) =>
          documents.exportZip(entries, {
            ...(timestamp === undefined ? {} : { timestamp }),
            ...(defaultCompression === undefined ? {} : { defaultCompression }),
            ...(forceZip64 === undefined ? {} : { forceZip64 }),
          }),
        DocumentsDigest: ({ revision }) => documents.digest(revision),
        DocumentsRelease: ({ handle }) => documents.release(handle),
        PdfInspect: ({ handle }) => pdf.inspect(handle),
        A1Open: (request) => a1.open(request).pipe(Effect.ensuring(wipePfx(request.pfx))),
        A1Read: ({ pfx, password, validateValidity }) =>
          Effect.map(
            readA1Certificate({ pfx: Redacted.value(pfx), password, validateValidity }),
            ({ profile }) => a1Details(profile),
          ).pipe(Effect.ensuring(wipePfx(pfx))),
        A1Close: ({ generation }) => a1.close(generation),
        A1Details: ({ session }) => a1.details(session),
        PdfSignatureFields: ({ revision }) => signatures.fields(revision),
        PdfAddSignatureFields: ({ revision, fields }) => signatures.addFields(revision, fields),
        PdfPlacementContext: ({ revision, pageIndexes }) =>
          signatures.placementContext(revision, pageIndexes),
        PdfAddValidationData: ({ revision, evidence }) =>
          signatures.addValidationData(revision, evidence),
        PdfPrepareDocumentTimestamp: ({ revision }) =>
          signatures
            .prepareDocumentTimestamp(revision)
            .pipe(Effect.map((bytes) => new Uint8Array(bytes))),
        PdfAddDocumentTimestamp: ({ revision, token }) =>
          signatures.addDocumentTimestamp(revision, token),
        PdfStampFacts: ({ session }) => signatures.stampFacts(session),
        PdfPrepare: Effect.fn(function* ({ revision, options }) {
          return yield* signatures.prepare(revision, yield* resolve(revision, options));
        }),
        PdfConfirm: ({ preparationId }) => signatures.confirm(preparationId),
        PdfRelease: ({ preparationId }) => signatures.release(preparationId),
        BatchPrepare: batches.prepare,
        BatchConfirm: ({ batchId, selection }) => batches.confirm(batchId, selection),
        BatchCancel: ({ batchId }) => batches.cancel(batchId),
        BatchRetry: ({ batchId, itemIds }) => batches.retry(batchId, itemIds),
        BatchSnapshot: ({ batchId }) => batches.snapshot(batchId),
        BatchEvents: ({ batchId }) => batches.events(batchId),
        BatchRelease: ({ batchId }) => batches.release(batchId),
      });
    }),
  );

export const LocalWorkerOptionsSchema = Schema.Struct({
  batchConfig: Schema.optional(BatchConfigSchema),
  validationNetwork: Schema.optional(Schema.Boolean),
});
export type LocalWorkerOptions = (typeof LocalWorkerOptionsSchema)["Type"];

const signingComposeLayer = Layer.unwrap(Effect.map(SigningModuleLoader, composeFromModuleLayer));

const isDedicatedWorker = (scope: object) =>
  "DedicatedWorkerGlobalScope" in scope &&
  typeof scope.DedicatedWorkerGlobalScope === "function" &&
  Object.prototype.isPrototypeOf.call(scope.DedicatedWorkerGlobalScope.prototype, scope);

export const localWorkerRuntime = <E, R, Services, Caches>(
  server: Layer.Layer<never, E, R>,
  options: LocalWorkerOptions,
  moduleLoader: Layer.Layer<
    SigningPdfCore | SigningModuleLoader | PdfTools | Services,
    never,
    ParsersLoader
  >,
  workerServices: Layer.Layer<
    StampResolver | Caches,
    never,
    | Documents
    | Digest.Digest
    | Services
    | PdfSignatures
    | ComposeRuntime
    | PdfTools
    | RegisteredFonts
  >,
  capabilities: ReadonlyArray<ToolMethod> = [],
  composeLayer: Layer.Layer<
    ComposeRuntime,
    never,
    SigningModuleLoader | Digest.Digest
  > = signingComposeLayer,
): Effect.Effect<never, E | WorkerError.WorkerError> =>
  Effect.suspend(() => {
    if (!isDedicatedWorker(globalThis))
      return Effect.die("SignatureKit requires a dedicated worker");
    return Layer.launch(
      server.pipe(
        Layer.provide(signingHandlersLayer(capabilities, options)),
        Layer.provide(batchRuntimeLayer(options.batchConfig)),
        Layer.provide(workerServices),
        Layer.provide(pdfSignaturesLayer),
        Layer.provide(composeLayer),
        Layer.provide(pdfEngineLayer),
        Layer.provide(localRuntimeLayer()),
        Layer.provide(moduleLoader),
        Layer.provide(parsersLoaderBrowserLayer),
        Layer.provide(codecsPrefetchBrowserLayer),
        Layer.provide(webCryptoLayer),
        Layer.provide(
          RpcServer.layerProtocolWorkerRunner.pipe(Layer.provide(BrowserWorkerRunner.layer)),
        ),
        Layer.provide(workerObservabilityLayer),
        Layer.provide(registeredFontsLayer),
      ),
    );
  });
