import { expect, it, onTestFinished } from "vitest";
import * as BrowserWorker from "@effect/platform-browser/BrowserWorker";
import { Deferred, Duration, Effect, Fiber, Layer } from "effect";
import * as RpcClient from "effect/rpc/RpcClient";
import { createPages } from "../../../tooling/testing/fixtures/local/pdf.js";
import { rpcClient, supervise } from "../src/worker-session.js";

const tools = () => new Worker(new URL("../src/worker.ts", import.meta.url), { type: "module" });

it("keeps handles retained by a newer generation when an interrupted generation ends late", async () => {
  const silent = URL.createObjectURL(new Blob([""], { type: "text/javascript" }));
  onTestFinished(() => URL.revokeObjectURL(silent));
  const created: Array<Worker> = [];
  const exported = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const finishing = yield* Deferred.make<void>();
        const session = yield* supervise(
          "tools",
          () => {
            const worker = created.length === 0 ? new Worker(silent) : tools();
            created.push(worker);
            return worker;
          },
          { idleTimeoutMs: 100 },
          Effect.succeed({}),
          (worker, ended) =>
            Effect.gen(function* () {
              const late = created.length === 1;
              yield* Effect.addFinalizer((exit) =>
                (late ? Deferred.await(finishing) : Effect.void).pipe(Effect.andThen(ended(exit))),
              );
              const context = yield* Layer.build(
                RpcClient.layerProtocolWorker({
                  minSize: 0,
                  maxSize: 1,
                  concurrency: 16,
                  timeToLive: Duration.infinity,
                }).pipe(Layer.provide(BrowserWorker.layer(() => worker))),
              );
              return yield* rpcClient.pipe(Effect.provideContext(context));
            }),
        );
        const handshake = yield* Effect.forkChild(session.connect, { startImmediately: true });
        yield* Effect.sleep("200 millis");
        const interrupting = yield* Effect.forkChild(Fiber.interrupt(handshake), {
          startImmediately: true,
        });
        yield* Effect.sleep("50 millis");
        const opened = yield* session.call(
          "control",
          (rpc) => rpc.DocumentsOpen({ bytes: new Uint8Array(createPages(1)) }),
          { retain: ({ handle }) => [handle] },
        );
        yield* Deferred.succeed(finishing, undefined);
        yield* Fiber.join(interrupting);
        yield* session.connect;
        yield* Effect.sleep("400 millis");
        return yield* session.call(
          "control",
          (rpc) => rpc.DocumentsExport({ handle: opened.handle }),
          { handles: [opened.handle] },
        );
      }),
    ),
  );
  expect(exported.byteLength).toBeGreaterThan(0);
  expect(created).toHaveLength(2);
}, 20000);
