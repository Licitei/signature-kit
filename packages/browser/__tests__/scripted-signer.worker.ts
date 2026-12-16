import * as BrowserRuntime from "@effect/platform-browser/BrowserRuntime";
import * as BrowserWorkerRunner from "@effect/platform-browser/BrowserWorkerRunner";
import { Effect, Layer } from "effect";
import type * as RpcGroup from "effect/rpc/RpcGroup";
import * as RpcServer from "effect/rpc/RpcServer";
import {
  Handle,
  LocalError,
  LocalRpcs,
  PROTOCOL_VERSION,
  type PdfReceipt,
  type PreparationId,
} from "@signature-kit/engine/rpc";

const kept = ["Hello", "PdfConfirm", "PdfRelease", "DocumentsRelease", "DocumentsExport"] as const;
type Omitted = Exclude<RpcGroup.Rpcs<typeof LocalRpcs>["_tag"], (typeof kept)[number]>;
const keptTags: ReadonlyArray<string> = kept;
const ScriptedRpcs = LocalRpcs.omit(
  ...[...LocalRpcs.requests.keys()].filter((tag): tag is Omitted => !keptTags.includes(tag)),
);

const instanceId = crypto.randomUUID();
const channel = new BroadcastChannel(self.name);
const waiting: Array<() => void> = [];
const receipts = new Map<PreparationId, PdfReceipt>();
const released = new Set<Handle>();
channel.addEventListener("message", ({ data }: MessageEvent<unknown>) => {
  if (data === "answer") waiting.shift()?.();
});
const answered = Effect.callback<void>((resume) => {
  waiting.push(() => resume(Effect.void));
  channel.postMessage("confirming");
});
const live = (handle: Handle) =>
  handle.startsWith(instanceId + "/") && !released.has(handle)
    ? Effect.void
    : Effect.fail(new LocalError({ code: "unknownHandle" }));

BrowserRuntime.runMain(
  Layer.launch(
    RpcServer.layer(ScriptedRpcs).pipe(
      Layer.provide(
        ScriptedRpcs.toLayer({
          Hello: () =>
            Effect.succeed({
              instanceId,
              version: PROTOCOL_VERSION,
              capabilities: [],
              offscreenCanvas: false,
              onlineValidation: false,
            }),
          PdfConfirm: ({ preparationId }) =>
            answered.pipe(
              Effect.map(() => {
                const receipt = receipts.get(preparationId) ?? {
                  receiptId: "0".repeat(64),
                  preparationId,
                  signedRevision: {
                    handle: Handle.make(`${instanceId}/${crypto.randomUUID()}`),
                    byteLength: 3,
                  },
                  signedAt: new Date(0),
                  certificateFingerprint: "0".repeat(64),
                  fieldName: "Approval",
                };
                receipts.set(preparationId, receipt);
                return receipt;
              }),
            ),
          PdfRelease: ({ preparationId }) => Effect.sync(() => void receipts.delete(preparationId)),
          DocumentsRelease: ({ handle }) =>
            live(handle).pipe(Effect.andThen(Effect.sync(() => void released.add(handle)))),
          DocumentsExport: ({ handle }) => live(handle).pipe(Effect.as(new Uint8Array([1, 2, 3]))),
        }),
      ),
      Layer.provide(
        RpcServer.layerProtocolWorkerRunner.pipe(Layer.provide(BrowserWorkerRunner.layer)),
      ),
    ),
  ),
);
