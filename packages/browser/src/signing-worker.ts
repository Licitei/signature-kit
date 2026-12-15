import * as BrowserRuntime from "@effect/platform-browser/BrowserRuntime";
import { Layer } from "effect";
import * as RpcServer from "effect/rpc/RpcServer";
import { SigningRpcs } from "@signature-kit/engine/rpc-signing";
import { signingWorkerModuleLoaderLayer } from "@signature-kit/engine/wasm/signing-browser";
import { localWorkerRuntime } from "./local-worker-runtime.js";

BrowserRuntime.runMain(
  localWorkerRuntime(
    RpcServer.layer(SigningRpcs, { disableTracing: true }),
    {},
    signingWorkerModuleLoaderLayer,
    Layer.empty,
  ),
);
