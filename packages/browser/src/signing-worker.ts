import * as BrowserRuntime from "@effect/platform-browser/BrowserRuntime";
import { Effect, Layer } from "effect";
import * as RpcServer from "effect/rpc/RpcServer";
import { stampResolverUnavailableLayer } from "@signature-kit/engine/pdf-signatures";
import { SigningRpcs } from "@signature-kit/engine/rpc-signing";
import { SigningModuleLoader } from "@signature-kit/engine/wasm/pdf-signing-core";
import {
  codecsPrefetchBrowserLayer,
  composeFromModuleLayer,
  signingWorkerModuleLoaderLayer,
} from "@signature-kit/engine/wasm/signing-browser";
import { localWorkerRuntime } from "./local-worker-runtime.js";

BrowserRuntime.runMain(
  localWorkerRuntime(
    RpcServer.layer(SigningRpcs, { spanPrefix: "signatureKit.worker" }),
    {},
    Layer.merge(signingWorkerModuleLoaderLayer, codecsPrefetchBrowserLayer),
    stampResolverUnavailableLayer,
    Layer.unwrap(Effect.map(SigningModuleLoader, composeFromModuleLayer)),
  ),
);
