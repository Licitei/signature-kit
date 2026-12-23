import { expect, it, onTestFinished } from "vitest";
import * as BrowserWorker from "@effect/platform-browser/BrowserWorker";
import { Deferred, Duration, Effect, Exit, Fiber, Layer, Option, Ref, Scope } from "effect";
import * as RpcClient from "effect/rpc/RpcClient";
import { PROTOCOL_VERSION } from "@signature-kit/engine/rpc";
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

it("does not evict an idle worker while it cleans up an abandoned result", async () => {
  const outcome = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const evicted = yield* Deferred.make<void>();
        const cleaned = yield* Deferred.make<boolean>();
        const session = yield* supervise(
          "tools",
          tools,
          { idleTimeoutMs: 100 },
          Effect.succeed({}),
          (worker, ended) =>
            Effect.gen(function* () {
              yield* Effect.addFinalizer((exit) =>
                ended(exit).pipe(Effect.andThen(Deferred.succeed(evicted, undefined))),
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
        const rollback = yield* Scope.make();
        yield* session.call("control", (rpc) => rpc.Hello({ version: PROTOCOL_VERSION }), {
          rollback,
          orphan: () =>
            Deferred.await(evicted).pipe(
              Effect.timeoutOption("500 millis"),
              Effect.flatMap((ended) => Deferred.succeed(cleaned, Option.isNone(ended))),
            ),
        });
        yield* Scope.close(rollback, Exit.void);
        const alive = yield* Deferred.await(cleaned);
        yield* Deferred.await(evicted).pipe(Effect.timeout("3 seconds"));
        return alive;
      }),
    ),
  );
  expect(outcome).toBe(true);
}, 15000);

const signer = () =>
  new Worker(new URL("../src/signing-worker.ts", import.meta.url), { type: "module" });

it.each([
  ["tools with idle eviction", "tools", tools, { idleTimeoutMs: 100 }],
  ["default tools", "tools", tools, {}],
  ["dedicated signer", "signer", signer, {}],
] as const)(
  "rejects a retained delivery whose generation ended before it arrived (%s)",
  async (_, lane, create, options) => {
    const outcome = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const generations: Array<{
            readonly end: (exit: Exit.Exit<unknown, unknown>) => Effect.Effect<void>;
            readonly closed: Deferred.Deferred<void>;
          }> = [];
          const session = yield* supervise(
            lane,
            create,
            options,
            Effect.succeed({}),
            (worker, ended) =>
              Effect.gen(function* () {
                const closed = yield* Deferred.make<void>();
                generations.push({ end: ended, closed });
                yield* Effect.addFinalizer((exit) =>
                  ended(exit).pipe(Effect.andThen(Deferred.succeed(closed, undefined))),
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
          const delivered = yield* Effect.exit(
            session.call(
              "control",
              (rpc) =>
                rpc
                  .DocumentsOpen({ bytes: new Uint8Array(createPages(1)) })
                  .pipe(
                    Effect.tap(() =>
                      Effect.suspend(
                        () =>
                          generations[0]?.end(Exit.fail("ended")) ?? Effect.die("no generation"),
                      ),
                    ),
                  ),
              { retain: ({ handle }) => [handle] },
            ),
          );
          yield* session.connect;
          const replacement = generations[1] ?? (yield* Effect.die("no replacement"));
          const evicted = !("idleTimeoutMs" in options)
            ? true
            : yield* Deferred.await(replacement.closed).pipe(
                Effect.timeout("3 seconds"),
                Effect.as(true),
                Effect.orElseSucceed(() => false),
              );
          return { delivered, evicted };
        }),
      ),
    );
    expect(outcome.delivered).toMatchObject({
      _tag: "Failure",
      cause: { reasons: [{ error: { code: "workerUnavailable" } }] },
    });
    expect(outcome.evicted).toBe(true);
  },
  20000,
);

it("keeps a receipt delivered to one caller when another caller's orphaned claim on it is cleaned up later", async () => {
  const outcome = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const session = yield* supervise(
          "tools",
          tools,
          { idleTimeoutMs: 100 },
          Effect.succeed({}),
          (worker, ended) =>
            Effect.gen(function* () {
              yield* Effect.addFinalizer(ended);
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
        const opened = yield* session.call("control", (rpc) =>
          rpc.DocumentsOpen({ bytes: new Uint8Array(createPages(1)) }),
        );
        const receipt = {
          group: "shared",
          handle: () => opened.handle,
          release: () => Effect.void,
        };
        const answer = yield* Deferred.make<void>();
        const requested = yield* Deferred.make<void>();
        const answered = yield* Deferred.make<void>();
        const released = yield* Ref.make(false);
        const first = yield* Effect.forkChild(
          session.call(
            "control",
            (rpc) =>
              Deferred.succeed(requested, undefined).pipe(
                Effect.andThen(Deferred.await(answer)),
                Effect.andThen(rpc.Hello({ version: PROTOCOL_VERSION })),
                Effect.ensuring(Deferred.succeed(answered, undefined)),
              ),
            { receipt, orphan: () => Ref.set(released, true) },
          ),
        );
        yield* Deferred.await(requested);
        yield* Fiber.interrupt(first);
        yield* session.call("control", (rpc) => rpc.Hello({ version: PROTOCOL_VERSION }), {
          receipt,
          orphan: () => Ref.set(released, true),
        });
        yield* Deferred.succeed(answer, undefined);
        yield* Deferred.await(answered);
        yield* Effect.sleep("400 millis");
        if (yield* Ref.get(released)) return "released";
        return yield* session
          .call("control", (rpc) => rpc.DocumentsExport({ handle: opened.handle }), {
            handles: [opened.handle],
          })
          .pipe(
            Effect.match({
              onFailure: (error) => error.code,
              onSuccess: (bytes) => bytes.byteLength,
            }),
          );
      }),
    ),
  );
  expect(typeof outcome === "number" ? outcome > 0 : outcome).toBe(true);
}, 20000);

it("holds a receipt for a later caller after every earlier caller was interrupted", async () => {
  const outcome = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const session = yield* supervise(
          "tools",
          tools,
          { idleTimeoutMs: 100 },
          Effect.succeed({}),
          (worker, ended) =>
            Effect.gen(function* () {
              yield* Effect.addFinalizer(ended);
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
        const opened = yield* session.call("control", (rpc) =>
          rpc.DocumentsOpen({ bytes: new Uint8Array(createPages(1)) }),
        );
        const receipt = {
          group: "shared",
          handle: () => opened.handle,
          release: () => Effect.void,
        };
        const answer = yield* Deferred.make<void>();
        const cleaning = yield* Deferred.make<void>();
        const cleaned = yield* Deferred.make<void>();
        yield* Effect.forEach([0, 1], () =>
          Effect.gen(function* () {
            const requested = yield* Deferred.make<void>();
            const fiber = yield* Effect.forkChild(
              session.call(
                "control",
                (rpc) =>
                  Deferred.succeed(requested, undefined).pipe(
                    Effect.andThen(Deferred.await(answer)),
                    Effect.andThen(rpc.Hello({ version: PROTOCOL_VERSION })),
                  ),
                {
                  receipt,
                  orphan: () =>
                    Deferred.succeed(cleaning, undefined).pipe(
                      Effect.andThen(Deferred.await(cleaned)),
                    ),
                },
              ),
            );
            yield* Deferred.await(requested);
            yield* Fiber.interrupt(fiber);
          }),
        );
        yield* Deferred.succeed(answer, undefined);
        yield* Deferred.await(cleaning);
        const later = yield* Effect.forkChild(
          session.call("control", (rpc) => rpc.Hello({ version: PROTOCOL_VERSION }), {
            receipt,
            orphan: () => Effect.void,
          }),
        );
        yield* Deferred.succeed(cleaned, undefined);
        yield* Fiber.join(later);
        yield* Effect.sleep("400 millis");
        return yield* session
          .call("control", (rpc) => rpc.DocumentsExport({ handle: opened.handle }), {
            handles: [opened.handle],
          })
          .pipe(
            Effect.match({
              onFailure: (error) => error.code,
              onSuccess: (bytes) => bytes.byteLength,
            }),
          );
      }),
    ),
  );
  expect(typeof outcome === "number" ? outcome > 0 : outcome).toBe(true);
}, 20000);
