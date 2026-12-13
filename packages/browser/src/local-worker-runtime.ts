import { BrowserKeyValueStore, IndexedDb } from "@effect/platform-browser";
import * as BrowserWorkerRunner from "@effect/platform-browser/BrowserWorkerRunner";
import { Effect, Layer, Option, References, Schema } from "effect";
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
  type ToolMethod,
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

const signingHandlersLayer = (capabilities: ReadonlyArray<ToolMethod>) =>
  SigningRpcs.toLayer(
    Effect.gen(function* () {
      const { instanceId } = yield* LocalRuntime;
      const documents = yield* Documents;
      const a1 = yield* A1Sessions;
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
        A1Close: a1.close,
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
        PdfPrepare: ({ revision, options }) => signatures.prepare(revision, options),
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
  Effect.sync(() => IndexedDb.make({ indexedDB, IDBKeyRange })),
);

const resumeLayer = indexedDbBatchStorageLayer.pipe(
  Layer.provide(BrowserKeyValueStore.layerIndexedDb({ database: batchDatabase })),
  Layer.provide(indexedDbWorkerLayer),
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
  documentCaches: Layer.Layer<Caches, never, Documents | Digest.Digest>,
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
      Layer.provide(signingHandlersLayer(capabilities)),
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
