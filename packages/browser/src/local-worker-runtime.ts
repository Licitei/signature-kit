import * as BrowserWorkerRunner from "@effect/platform-browser/BrowserWorkerRunner";
import { Effect, Layer } from "effect";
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
import type { BatchConfig, ToolMethod } from "@signature-kit/engine/rpc-signing";
import { parsersZipBrowserLayer } from "@signature-kit/engine/wasm/parsers-zip";
import type { ParsersZip } from "@signature-kit/engine/wasm/parsers-zip";
import {
  codecsPrefetchBrowserLayer,
  composeFromModuleLayer,
} from "@signature-kit/engine/wasm/signing-browser";
import { wasmLoadLayer } from "@signature-kit/engine/wasm/config";
import type { WasmLoadOptions } from "@signature-kit/engine/wasm/config";
import { SigningModuleLoader } from "@signature-kit/engine/wasm/pdf-signing-core";
import type { PdfTools, SigningPdfCore } from "@signature-kit/engine/wasm/pdf-signing-core";
import { WorkerObservability, workerObservabilityLayer } from "./observability.js";

const browserPlatformLayer = Layer.effect(
  ServerPlatform,
  Effect.map(WorkerObservability, ({ install }) =>
    ServerPlatform.of({
      offscreenCanvas:
        typeof OffscreenCanvas === "function" &&
        typeof OffscreenCanvas.prototype.transferToImageBitmap === "function",
      installObservability: install,
    }),
  ),
);

const signingComposeLayer = Layer.unwrap(Effect.map(SigningModuleLoader, composeFromModuleLayer));

const isDedicatedWorker = (scope: object) =>
  "DedicatedWorkerGlobalScope" in scope &&
  typeof scope.DedicatedWorkerGlobalScope === "function" &&
  Object.prototype.isPrototypeOf.call(scope.DedicatedWorkerGlobalScope.prototype, scope);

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
  | Layer.Success<typeof parsersZipBrowserLayer>
  | Layer.Success<typeof codecsPrefetchBrowserLayer>
  | Layer.Success<typeof webCryptoLayer>
  | RpcServer.Protocol
  | Layer.Success<typeof workerObservabilityLayer>
  | RegisteredFonts;

export const localWorkerRuntime = <E, Services, Caches>(
  server: Layer.Layer<never, E, WorkerContext<Services, Caches>>,
  options: {
    readonly batchConfig?: BatchConfig | undefined;
    readonly onlineValidation?: boolean | undefined;
    readonly wasmLoad?: WasmLoadOptions | undefined;
  },
  moduleLoader: Layer.Layer<
    SigningPdfCore | SigningModuleLoader | PdfTools | Services,
    never,
    ParsersZip
  >,
  workerServices: Layer.Layer<
    StampResolver | Caches,
    never,
    | Documents
    | Digest.Digest
    | Services
    | PdfEngine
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
      return Effect.die(new Error("SignatureKit requires a dedicated worker"));
    const handlers = signingHandlersLayer(capabilities, options.onlineValidation);
    const batches = batchRuntimeLayer(options.batchConfig);
    const services = Layer.mergeAll(workerServices, browserPlatformLayer);
    const engine = Layer.mergeAll(composeLayer, pdfEngineLayer);
    const platform = Layer.mergeAll(
      parsersZipBrowserLayer,
      codecsPrefetchBrowserLayer,
      webCryptoLayer,
      RpcServer.layerProtocolWorkerRunner.pipe(Layer.provide(BrowserWorkerRunner.layer)),
      workerObservabilityLayer,
      registeredFontsLayer,
    );
    return Layer.launch(
      server.pipe(
        Layer.provide(handlers),
        Layer.provide(batches),
        Layer.provide(services),
        Layer.provide(pdfSignaturesLayer),
        Layer.provide(engine),
        Layer.provide(localRuntimeLayer()),
        Layer.provide(moduleLoader),
        Layer.provide(platform),
        Layer.provide(wasmLoadLayer(options.wasmLoad ?? {})),
      ),
    );
  });
