import { Effect, Layer } from "effect";
import * as RpcServer from "effect/rpc/RpcServer";
import { batchRuntimeLayer } from "../dist/batches.js";
import { pdfSignaturesLayer } from "../dist/pdf-signatures.js";
import { LocalError, LocalServerRpcs, ToolMethod } from "../dist/rpc.js";
import {
  registeredFontsLayer,
  ServerPlatform,
  signingHandlersLayer,
} from "../dist/rpc-signing-handlers.js";
import {
  PageRenderer,
  registeredStampResolverLayer,
  toolsHandlersLayer,
} from "../dist/rpc-tools-handlers.js";
import { Parsers } from "../dist/wasm/parsers.js";
import { ParsersLoader } from "../dist/wasm/signing-browser.js";
import { nodeEngineLayer, nodePdfEngineLayer, nodeValidationLayer } from "../dist/wasm/node.js";
import type { NodeValidationOptions } from "../dist/wasm/node.js";

export const nodeCapabilities = ToolMethod.literals.filter((method) => method !== "PdfRenderPage");

const nodePlatformLayer = Layer.succeed(ServerPlatform, {
  offscreenCanvas: false,
  installObservability: () => Effect.void,
});

const nodePageRendererLayer = Layer.succeed(PageRenderer, () =>
  Effect.fail(new LocalError({ code: "operationUnavailable" })),
);

const nodeParsersLoaderLayer = Layer.effect(ParsersLoader, Effect.map(Parsers, Effect.succeed));

export const nodeHandlers = (
  validation: NodeValidationOptions = {},
  signatures: typeof pdfSignaturesLayer = pdfSignaturesLayer,
) =>
  Layer.mergeAll(
    signingHandlersLayer(nodeCapabilities, validation.network !== undefined),
    toolsHandlersLayer,
  ).pipe(
    Layer.provideMerge(batchRuntimeLayer()),
    Layer.provide([
      registeredStampResolverLayer,
      nodePlatformLayer,
      nodePageRendererLayer,
      nodeParsersLoaderLayer,
      nodeValidationLayer(validation),
    ]),
    Layer.provideMerge(signatures),
    Layer.provideMerge(Layer.mergeAll(nodePdfEngineLayer, nodeEngineLayer, registeredFontsLayer)),
  );

export const nodeHandlersLayer = nodeHandlers();

export const nodeRpcServerLayer = (validation: NodeValidationOptions = {}) =>
  RpcServer.layer(LocalServerRpcs).pipe(Layer.provide(nodeHandlers(validation)));
