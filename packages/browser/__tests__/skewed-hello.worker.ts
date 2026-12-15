import * as BrowserRuntime from "@effect/platform-browser/BrowserRuntime";
import * as BrowserWorkerRunner from "@effect/platform-browser/BrowserWorkerRunner";
import { Effect, Layer, Schema } from "effect";
import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as RpcServer from "effect/rpc/RpcServer";
import { PROTOCOL_VERSION } from "@signature-kit/engine/rpc";

const channel = new BroadcastChannel(self.name);
channel.addEventListener("message", ({ data }: MessageEvent<unknown>) => {
  if (data === "ping") channel.postMessage("pong");
});

const SkewedRpcs = RpcGroup.make(
  Rpc.make("Hello", {
    payload: { version: Schema.Number, init: Schema.optional(Schema.Unknown) },
    success: Schema.Struct({
      instanceId: Schema.String,
      version: Schema.Number,
      capabilities: Schema.Array(Schema.String),
      offscreenCanvas: Schema.Boolean,
      onlineValidation: Schema.Boolean,
    }),
  }),
);

BrowserRuntime.runMain(
  Layer.launch(
    RpcServer.layer(SkewedRpcs).pipe(
      Layer.provide(
        SkewedRpcs.toLayer({
          Hello: () =>
            Effect.succeed({
              instanceId: crypto.randomUUID(),
              version: PROTOCOL_VERSION + 1,
              capabilities: [],
              offscreenCanvas: false,
              onlineValidation: false,
            }),
        }),
      ),
      Layer.provide(
        RpcServer.layerProtocolWorkerRunner.pipe(Layer.provide(BrowserWorkerRunner.layer)),
      ),
    ),
  ),
);
