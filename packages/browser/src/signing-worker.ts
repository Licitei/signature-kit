import * as BrowserRuntime from "@effect/platform-browser/BrowserRuntime";
import { Layer } from "effect";
import * as RpcServer from "effect/rpc/RpcServer";
import { stampResolverUnavailableLayer } from "@signature-kit/engine/pdf-signatures";
import { SigningRpcs } from "@signature-kit/engine/rpc-signing";
import { signingWorkerModuleLoaderLayer } from "@signature-kit/engine/wasm/signing-browser";
import {
  browserPlatformLayer,
  localWorkerRuntime,
  renderPageUnavailable,
} from "./local-worker-runtime.js";

BrowserRuntime.runMain(
  localWorkerRuntime(
    RpcServer.layer(SigningRpcs, { spanPrefix: "signatureKit.worker" }),
    {},
    signingWorkerModuleLoaderLayer,
    Layer.merge(stampResolverUnavailableLayer, browserPlatformLayer(renderPageUnavailable)),
  ),
);
