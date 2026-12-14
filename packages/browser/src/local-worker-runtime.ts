import { BrowserKeyValueStore, IndexedDb } from "@effect/platform-browser";
import * as BrowserWorkerRunner from "@effect/platform-browser/BrowserWorkerRunner";
import { BatchStorage } from "@signature-kit/engine/batch-storage";
import { Codecs } from "@signature-kit/engine/wasm/codecs";
import type {
  ToolMethod,
  WorkerPrepareOptions,
  PdfPrepareOptions,
  RevisionRef,
} from "@signature-kit/engine/rpc-signing";
import { Context, Effect, Layer, Option, References, Schema } from "effect";
import type { Digest } from "effect/crypto";
import * as RpcServer from "effect/rpc/RpcServer";
import { Batches, batchesLayer } from "@signature-kit/engine/batches";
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
import { PdfSignatures, pdfSignaturesLayer } from "@signature-kit/engine/pdf-signatures";
import {
  BatchConfigSchema,
  LocalError,
  SigningRpcs,
  LocalTelemetry,
  PROTOCOL_VERSION,
} from "@signature-kit/engine/rpc-signing";
import { SignaturePool } from "@signature-kit/engine/signature-compute";
import { localTelemetryLayer, TelemetryOptionsSchema } from "@signature-kit/engine/telemetry";
import {
  codecsPrefetchBrowserLayer,
  composeFromModuleLayer,
} from "@signature-kit/engine/wasm/signing-browser";
import { SigningModuleLoader } from "@signature-kit/engine/wasm/pdf-signing-core";
import type { SigningPdfCore } from "@signature-kit/engine/wasm/pdf-signing-core";
import { batchDatabase, indexedDbBatchStorageLayer } from "./batch-storage.js";
import { SigningPoolSizeSchema, signingPoolLayer } from "./signing-pool.js";

export class StampResolver extends Context.Service<
  StampResolver,
  (
    revision: RevisionRef,
    options: WorkerPrepareOptions,
  ) => Effect.Effect<PdfPrepareOptions, LocalError>
>()("@signature-kit/browser/StampResolver") {}

const storageSupported = Effect.try({
  try: () =>
    typeof indexedDB !== "undefined" &&
    typeof IDBKeyRange !== "undefined" &&
    typeof navigator.locks?.request === "function",
  catch: () => new LocalError({ code: "batchStorageFailed" }),
}).pipe(Effect.orElseSucceed(() => false));

const signingHandlersLayer = (
  capabilities: ReadonlyArray<ToolMethod>,
  options: LocalWorkerOptions,
) =>
  SigningRpcs.toLayer(
    Effect.gen(function* () {
      const { instanceId } = yield* LocalRuntime;
      const documents = yield* Documents;
      const a1 = yield* A1Sessions;
      const codecs = yield* Codecs;
      const resolveStamp = Option.getOrUndefined(yield* Effect.serviceOption(StampResolver));
      const pdf = yield* PdfEngine;
      const signatures = yield* PdfSignatures;
      const batches = yield* Batches;
      const pool = Option.getOrUndefined(yield* Effect.serviceOption(SignaturePool));
      const telemetry = Option.getOrUndefined(yield* Effect.serviceOption(LocalTelemetry));
      return SigningRpcs.of({
        Hello: Effect.fn("local.hello")(function* ({ version }) {
          if (version !== PROTOCOL_VERSION)
            return yield* new LocalError({ code: "protocolMismatch" });
          return {
            instanceId,
            capabilities,
            offscreenCanvas:
              capabilities.includes("PdfRenderPage") &&
              typeof OffscreenCanvas === "function" &&
              typeof OffscreenCanvas.prototype.transferToImageBitmap === "function",
            persistence: options.resumeBatches === true && (yield* storageSupported),
            onlineValidation:
              capabilities.includes("PdfValidate") && options.validationNetwork === true,
            version: PROTOCOL_VERSION,
            telemetry: telemetry !== undefined,
          };
        }),
        Prewarm: () => signatures.prewarm.pipe(Effect.andThen(pool?.prewarm ?? Effect.void)),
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
        A1Open: a1.open,
        A1Close: ({ generation }) => a1.close(generation),
        A1Details: Effect.fn(function* ({ session }) {
          const { profile, certificateDer } = yield* a1.certificate(session);
          const { serialNumber, cpf, cnpj } = yield* codecs
            .certificate(certificateDer)
            .pipe(Effect.mapError(() => new LocalError({ code: "invalidPkcs12" })));
          const { brazilian: _brazilian, ...details } = profile;
          return { ...details, serialNumber, cpf, cnpj };
        }),
        PdfSignatureFields: ({ revision }) => signatures.fields(revision),
        PdfAddSignatureFields: ({ revision, fields }) => signatures.addFields(revision, fields),
        PdfPlacementContext: ({ revision, pageIndexes }) =>
          signatures.placementContext(revision, pageIndexes),
        PdfAddValidationData: ({ revision, evidence }) =>
          signatures.addValidationData(revision, evidence),
        PdfPrepareDocumentTimestamp: ({ revision }) =>
          signatures.prepareDocumentTimestamp(revision),
        PdfAddDocumentTimestamp: ({ revision, token }) =>
          signatures.addDocumentTimestamp(revision, token),
        PdfStampFacts: ({ session }) => signatures.stampFacts(session),
        PdfPrepare: Effect.fn(function* ({ revision, options }) {
          const { appearance, rubric } = options;
          if (appearance.kind !== "stampConfig" && (rubric === undefined || !("kind" in rubric)))
            return yield* signatures.prepare(revision, { ...options, appearance, rubric });
          if (resolveStamp === undefined)
            return yield* new LocalError({ code: "operationUnavailable" });
          return yield* signatures.prepare(revision, yield* resolveStamp(revision, options));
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
        BatchDelete: ({ batchId }) => batches.delete(batchId),
        TelemetryDrain: () =>
          telemetry?.drain ??
          Effect.succeed({ spans: [], bytes: 0, droppedSpans: 0, droppedAttributes: 0 }),
      });
    }),
  );

const indexedDbWorkerLayer = Layer.effect(
  IndexedDb.IndexedDb,
  Effect.try({
    try: () => IndexedDb.make({ indexedDB, IDBKeyRange }),
    catch: () => new LocalError({ code: "batchStorageFailed" }),
  }),
);

const storageLayer = indexedDbBatchStorageLayer.pipe(
  Layer.provide(BrowserKeyValueStore.layerIndexedDb({ database: batchDatabase })),
  Layer.provide(indexedDbWorkerLayer),
);

const resumeLayer = Layer.effect(
  BatchStorage,
  Effect.gen(function* () {
    const scope = yield* Effect.scope;
    const load = yield* Effect.cached(
      Effect.gen(function* () {
        if (!(yield* storageSupported))
          return yield* new LocalError({ code: "batchStorageFailed" });
        const context = yield* Layer.buildWithScope(storageLayer, scope).pipe(
          Effect.mapError(() => new LocalError({ code: "batchStorageFailed" })),
        );
        return Context.get(context, BatchStorage);
      }),
    );
    return BatchStorage.of({
      lock: (id) => Effect.flatMap(load, (storage) => storage.lock(id)),
      readPlan: (id) => Effect.flatMap(load, (storage) => storage.readPlan(id)),
      writePlan: (id, plan) => Effect.flatMap(load, (storage) => storage.writePlan(id, plan)),
      readItem: (id, itemId) => Effect.flatMap(load, (storage) => storage.readItem(id, itemId)),
      writeItem: (id, item) => Effect.flatMap(load, (storage) => storage.writeItem(id, item)),
      readOutput: (id, itemId) => Effect.flatMap(load, (storage) => storage.readOutput(id, itemId)),
      writeOutput: (id, itemId, bytes) =>
        Effect.flatMap(load, (storage) => storage.writeOutput(id, itemId, bytes)),
      delete: (id) => Effect.flatMap(load, (storage) => storage.delete(id)),
    });
  }),
);

export const LocalWorkerOptionsSchema = Schema.Struct({
  batchConfig: Schema.optional(BatchConfigSchema),
  resumeBatches: Schema.optional(Schema.Boolean),
  signingWorkers: Schema.optional(SigningPoolSizeSchema),
  signingHelperTimeout: Schema.optional(Schema.Duration),
  telemetry: Schema.optional(TelemetryOptionsSchema),
  tracing: Schema.optional(Schema.Boolean),
  validationNetwork: Schema.optional(Schema.Boolean),
});
export type LocalWorkerOptions = (typeof LocalWorkerOptionsSchema)["Type"] & {
  readonly createSigningHelper?: () => Worker;
};

const defaultBatchConfig = (concurrency: number) => ({
  concurrency,
  queueCapacity: Math.max(4, concurrency * 2),
  byteBudget: 64 * 1024 * 1024,
  eventCapacity: 128,
});

const signingComposeLayer = Layer.unwrap(Effect.map(SigningModuleLoader, composeFromModuleLayer));

export const localWorkerRuntime = <E, R, Services, Caches>(
  server: Layer.Layer<never, E, R>,
  options: LocalWorkerOptions,
  moduleLoader: Layer.Layer<SigningPdfCore | SigningModuleLoader | Services>,
  documentCaches: Layer.Layer<
    Caches,
    never,
    Documents | Digest.Digest | Services | PdfSignatures | ComposeRuntime
  >,
  capabilities: ReadonlyArray<ToolMethod> = [],
  composeLayer: Layer.Layer<
    ComposeRuntime,
    never,
    SigningModuleLoader | Digest.Digest
  > = signingComposeLayer,
) => {
  const { createSigningHelper } = options;
  const helpers = createSigningHelper === undefined ? 0 : (options.signingWorkers ?? 0);
  const batchConfig =
    options.batchConfig ??
    defaultBatchConfig(
      createSigningHelper === undefined || helpers === 0 ? 2 : Math.min(64, helpers * 2),
    );
  const pool =
    createSigningHelper === undefined || helpers === 0
      ? undefined
      : signingPoolLayer(
          helpers,
          createSigningHelper,
          batchConfig.byteBudget,
          options.signingHelperTimeout,
        );
  return Layer.launch(
    server.pipe(
      Layer.provide(signingHandlersLayer(capabilities, options)),
      Layer.provide(documentCaches),
      Layer.provide(batchesLayer(batchConfig)),
      Layer.provide(options.resumeBatches === true ? resumeLayer : Layer.empty),
      Layer.provide(pool ?? Layer.empty),
      Layer.provide(pdfSignaturesLayer),
      Layer.provide(composeLayer),
      Layer.provide(pdfEngineLayer),
      Layer.provide(localRuntimeLayer()),
      Layer.provide(moduleLoader),
      Layer.provide(codecsPrefetchBrowserLayer),
      Layer.provide(webCryptoLayer),
      Layer.provide(
        RpcServer.layerProtocolWorkerRunner.pipe(Layer.provide(BrowserWorkerRunner.layer)),
      ),
      Layer.provide(
        options.tracing === true
          ? localTelemetryLayer(options.telemetry)
          : Layer.succeed(References.TracerEnabled, false),
      ),
    ),
  );
};
