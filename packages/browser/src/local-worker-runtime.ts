import * as BrowserWorkerRunner from "@effect/platform-browser/BrowserWorkerRunner";
import { Effect, Layer, Schema } from "effect";
import type { Digest } from "effect/crypto";
import * as RpcServer from "effect/rpc/RpcServer";
import type { WorkerError } from "effect/workers";
import { batchRuntimeLayer } from "@signature-kit/engine/batches";
import type { ComposeRuntime } from "@signature-kit/engine/compose";
import { localRuntimeLayer, pdfEngineLayer, webCryptoLayer } from "@signature-kit/engine/engine";
import type { Documents, PdfEngine } from "@signature-kit/engine/engine";
import { pdfSignaturesLayer } from "@signature-kit/engine/pdf-signatures";
import type { PdfSignatures, StampResolver } from "@signature-kit/engine/pdf-signatures";
import {
  registeredFontsLayer,
  ServerPlatform,
  signingHandlersLayer,
} from "@signature-kit/engine/rpc-signing-handlers";
import type { RegisteredFonts } from "@signature-kit/engine/rpc-signing-handlers";
import { BatchConfigSchema, LocalError, type ToolMethod } from "@signature-kit/engine/rpc-signing";
import {
  codecsPrefetchBrowserLayer,
  composeFromModuleLayer,
  parsersLoaderBrowserLayer,
} from "@signature-kit/engine/wasm/signing-browser";
import type { ParsersLoader } from "@signature-kit/engine/wasm/signing-browser";
import { SigningModuleLoader } from "@signature-kit/engine/wasm/pdf-signing-core";
import type { PdfTools, SigningPdfCore } from "@signature-kit/engine/wasm/pdf-signing-core";
import { WorkerObservability, workerObservabilityLayer } from "./observability.js";

export const LocalWorkerOptionsSchema = Schema.Struct({
  batchConfig: Schema.optional(BatchConfigSchema),
  validationNetwork: Schema.optional(Schema.Boolean),
});
export type LocalWorkerOptions = (typeof LocalWorkerOptionsSchema)["Type"];

type RenderPage = ServerPlatform["Service"]["renderPage"];

const operationUnavailable = () => Effect.fail(new LocalError({ code: "operationUnavailable" }));
export const renderPageUnavailable: Effect.Effect<RenderPage> =
  Effect.succeed(operationUnavailable);

export const browserPlatformLayer = <E, R>(renderPage: Effect.Effect<RenderPage, E, R>) =>
  Layer.effect(
    ServerPlatform,
    Effect.gen(function* () {
      const observability = yield* WorkerObservability;
      return ServerPlatform.of({
        offscreenCanvas:
          typeof OffscreenCanvas === "function" &&
          typeof OffscreenCanvas.prototype.transferToImageBitmap === "function",
        installObservability: observability.install,
        renderPage: yield* renderPage,
      });
    }),
  );

const signingComposeLayer = Layer.unwrap(Effect.map(SigningModuleLoader, composeFromModuleLayer));

const isDedicatedWorker = (scope: object) =>
  "DedicatedWorkerGlobalScope" in scope &&
  typeof scope.DedicatedWorkerGlobalScope === "function" &&
  Object.prototype.isPrototypeOf.call(scope.DedicatedWorkerGlobalScope.prototype, scope);

const workerLeaves = Layer.mergeAll(
  parsersLoaderBrowserLayer,
  codecsPrefetchBrowserLayer,
  webCryptoLayer,
  RpcServer.layerProtocolWorkerRunner.pipe(Layer.provide(BrowserWorkerRunner.layer)),
  workerObservabilityLayer,
  registeredFontsLayer,
);

type WorkerContext<Services, Caches> =
  | Layer.Success<ReturnType<typeof signingHandlersLayer>>
  | Layer.Success<ReturnType<typeof batchRuntimeLayer>>
  | StampResolver
  | ServerPlatform
  | Caches
  | Layer.Success<typeof pdfSignaturesLayer>
  | ComposeRuntime
  | Layer.Success<typeof pdfEngineLayer>
  | Layer.Success<ReturnType<typeof localRuntimeLayer>>
  | SigningPdfCore
  | SigningModuleLoader
  | PdfTools
  | Services
  | Layer.Success<typeof workerLeaves>;

export const localWorkerRuntime = <E, Services, Caches>(
  server: Layer.Layer<never, E, WorkerContext<Services, Caches>>,
  options: LocalWorkerOptions,
  moduleLoader: Layer.Layer<
    SigningPdfCore | SigningModuleLoader | PdfTools | Services,
    never,
    ParsersLoader
  >,
  workerServices: Layer.Layer<
    StampResolver | ServerPlatform | Caches,
    never,
    | Documents
    | Digest.Digest
    | Services
    | PdfEngine
    | PdfSignatures
    | ComposeRuntime
    | PdfTools
    | RegisteredFonts
    | WorkerObservability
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
      return Effect.die(new Error("SignatureKit requires a dedicated worker"));
    return Layer.launch(
      server.pipe(
        Layer.provide(
          signingHandlersLayer({ capabilities, validationNetwork: options.validationNetwork }),
        ),
        Layer.provide(batchRuntimeLayer(options.batchConfig)),
        Layer.provide(workerServices),
        Layer.provide(pdfSignaturesLayer),
        Layer.provide([composeLayer, pdfEngineLayer]),
        Layer.provide(localRuntimeLayer()),
        Layer.provide(moduleLoader),
        Layer.provide(workerLeaves),
      ),
    );
  });
