import * as BrowserWorkerRunner from "@effect/platform-browser/BrowserWorkerRunner";
import { a1Details, readA1Certificate } from "@signature-kit/engine/a1-raw";
import type {
  ToolMethod,
  WorkerPrepareOptions,
  PdfPrepareOptions,
  RevisionRef,
} from "@signature-kit/engine/rpc-signing";
import { Context, Effect, Layer, Option, Redacted, References, Schema } from "effect";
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
  PROTOCOL_VERSION,
} from "@signature-kit/engine/rpc-signing";
import {
  codecsPrefetchBrowserLayer,
  composeFromModuleLayer,
} from "@signature-kit/engine/wasm/signing-browser";
import { SigningModuleLoader } from "@signature-kit/engine/wasm/pdf-signing-core";
import type { SigningPdfCore } from "@signature-kit/engine/wasm/pdf-signing-core";

export class StampResolver extends Context.Service<
  StampResolver,
  (
    revision: RevisionRef,
    options: WorkerPrepareOptions,
  ) => Effect.Effect<PdfPrepareOptions, LocalError>
>()("@signature-kit/browser/StampResolver") {}

const signingHandlersLayer = (
  capabilities: ReadonlyArray<ToolMethod>,
  options: LocalWorkerOptions,
) =>
  SigningRpcs.toLayer(
    Effect.gen(function* () {
      const { instanceId } = yield* LocalRuntime;
      const documents = yield* Documents;
      const a1 = yield* A1Sessions;
      const resolveStamp = Option.getOrUndefined(yield* Effect.serviceOption(StampResolver));
      const pdf = yield* PdfEngine;
      const signatures = yield* PdfSignatures;
      const batches = yield* Batches;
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
            onlineValidation:
              capabilities.includes("PdfValidate") && options.validationNetwork === true,
            version: PROTOCOL_VERSION,
          };
        }),
        Prewarm: () => signatures.prewarm,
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
        A1Read: ({ pfx, password, validateValidity }) =>
          Effect.map(
            readA1Certificate({ pfx: Redacted.value(pfx), password, validateValidity }),
            ({ profile }) => a1Details(profile),
          ),
        A1Close: ({ generation }) => a1.close(generation),
        A1Details: ({ session }) => a1.details(session),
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
          const { appearance } = options;
          const rubric = typeof options.rubric === "object" ? options.rubric : undefined;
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
      });
    }),
  );

export const LocalWorkerOptionsSchema = Schema.Struct({
  batchConfig: Schema.optional(BatchConfigSchema),
  validationNetwork: Schema.optional(Schema.Boolean),
});
export type LocalWorkerOptions = (typeof LocalWorkerOptionsSchema)["Type"];

const defaultBatchConfig = {
  concurrency: 2,
  queueCapacity: 4,
  byteBudget: 64 * 1024 * 1024,
  eventCapacity: 128,
};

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
) =>
  Layer.launch(
    server.pipe(
      Layer.provide(signingHandlersLayer(capabilities, options)),
      Layer.provide(documentCaches),
      Layer.provide(batchesLayer(options.batchConfig ?? defaultBatchConfig)),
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
      Layer.provide(Layer.succeed(References.TracerEnabled, false)),
    ),
  );
