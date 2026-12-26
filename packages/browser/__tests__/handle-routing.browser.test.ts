import { expect, it } from "vitest";
import * as BrowserWorker from "@effect/platform-browser/BrowserWorker";
import { Deferred, Duration, Effect, Exit, Fiber, Layer, Ref } from "effect";
import * as RpcClient from "effect/rpc/RpcClient";
import type { Handle } from "@signature-kit/engine/rpc";
import { createPages } from "../../../tooling/testing/fixtures/local/pdf.js";
import { makeHandleRouting } from "../src/handle-routing.js";
import { rpcClient, supervise, type Lane, type WorkerSession } from "../src/worker-session.js";

const worker = (entry: string) => () =>
  new Worker(new URL(entry, import.meta.url), { type: "module" });

const session = (
  lane: Lane,
  create: () => Worker,
  idleTimeoutMs?: number,
  ends: Array<(exit: Exit.Exit<unknown, unknown>) => Effect.Effect<void>> = [],
) =>
  supervise(
    lane,
    create,
    idleTimeoutMs === undefined ? {} : { idleTimeoutMs },
    Effect.succeed({}),
    (spawned, ended) =>
      Effect.gen(function* () {
        ends.push(ended);
        yield* Effect.addFinalizer(ended);
        const context = yield* Layer.build(
          RpcClient.layerProtocolWorker({
            minSize: 0,
            maxSize: 1,
            concurrency: 16,
            timeToLive: Duration.infinity,
          }).pipe(Layer.provide(BrowserWorker.layer(() => spawned))),
        );
        return yield* rpcClient.pipe(Effect.provideContext(context));
      }),
  );

it("keeps the fresh copy a concurrent reader created when a slower reader sees the same stale copy", async () => {
  const result = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const tools = yield* session("tools", worker("../src/worker.ts"), 100);
        const signer = yield* session("signer", worker("../src/signing-worker.ts"));
        const gate = yield* Ref.make<Handle | undefined>(undefined);
        const reached = yield* Deferred.make<void>();
        const resume = yield* Deferred.make<void>();
        const gatedTools: WorkerSession = {
          ...tools,
          owns: (handle) =>
            Ref.modify(gate, (stale) =>
              stale === handle ? [true, undefined] : [false, stale],
            ).pipe(
              Effect.flatMap((paused) =>
                paused
                  ? Deferred.succeed(reached, undefined).pipe(
                      Effect.andThen(Deferred.await(resume)),
                    )
                  : Effect.void,
              ),
              Effect.andThen(tools.owns(handle)),
            ),
        };
        const routing = yield* makeHandleRouting(gatedTools, signer);
        const source = yield* signer.call(
          "control",
          (rpc) => rpc.DocumentsOpen({ bytes: new Uint8Array(createPages(1)) }),
          { retain: ({ handle }) => [handle] },
        );
        const stale = yield* routing.localHandle(gatedTools, source.handle);
        while (yield* tools.owns(stale)) yield* Effect.sleep("20 millis");
        yield* Ref.set(gate, stale);
        const slow = yield* Effect.forkChild(routing.localHandle(gatedTools, source.handle), {
          startImmediately: true,
        });
        yield* Deferred.await(reached);
        const fast = yield* routing.localHandle(gatedTools, source.handle);
        yield* Deferred.succeed(resume, undefined);
        const late = yield* Fiber.join(slow);
        const exported = yield* tools.call(
          "control",
          (rpc) => rpc.DocumentsExport({ handle: fast }),
          { handles: [fast] },
        );
        return { stale, fast, late, exported: exported.byteLength };
      }),
    ),
  );
  expect(result.fast).not.toBe(result.stale);
  expect(result.late).toBe(result.fast);
  expect(result.exported).toBeGreaterThan(0);
}, 20000);

it("gives up with workerUnavailable when every recreated copy loses its worker, and recovers after interruption", async () => {
  const result = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const ends: Array<(exit: Exit.Exit<unknown, unknown>) => Effect.Effect<void>> = [];
        const tools = yield* session("tools", worker("../src/worker.ts"), undefined, ends);
        const signer = yield* session("signer", worker("../src/signing-worker.ts"));
        const losing = yield* Ref.make(false);
        const lost = yield* Ref.make<ReadonlySet<unknown>>(new Set());
        const source = yield* signer.call(
          "control",
          (rpc) => rpc.DocumentsOpen({ bytes: new Uint8Array(createPages(1)) }),
          { retain: ({ handle }) => [handle] },
        );
        const lossyTools: WorkerSession = {
          ...tools,
          owns: (handle) =>
            Effect.gen(function* () {
              if (handle !== source.handle && (yield* Ref.get(losing))) {
                const end = ends.at(-1) ?? (yield* Effect.die("no tools generation"));
                yield* end(Exit.fail("lost"));
                yield* Ref.update(lost, (ended) => new Set(ended).add(end));
              }
              return yield* tools.owns(handle);
            }),
        };
        const routing = yield* makeHandleRouting(lossyTools, signer);
        yield* Ref.set(losing, true);
        const exhausted = yield* routing
          .localHandle(lossyTools, source.handle)
          .pipe(Effect.timeout("5 seconds"), Effect.flip);
        const losses = (yield* Ref.get(lost)).size;
        const recovering = yield* Effect.forkChild(routing.localHandle(lossyTools, source.handle), {
          startImmediately: true,
        });
        while ((yield* Ref.get(lost)).size < losses + 1) yield* Effect.sleep("5 millis");
        yield* Fiber.interrupt(recovering).pipe(Effect.timeout("2 seconds"));
        yield* Ref.set(losing, false);
        const recovered = yield* routing.localHandle(lossyTools, source.handle);
        const exported = yield* tools.call(
          "control",
          (rpc) => rpc.DocumentsExport({ handle: recovered }),
          { handles: [recovered] },
        );
        return { exhausted, losses, exported: exported.byteLength };
      }),
    ),
  );
  expect(result.exhausted).toMatchObject({ code: "workerUnavailable" });
  expect(result.losses).toBe(3);
  expect(result.exported).toBeGreaterThan(0);
}, 30000);
