import { once } from "node:events";
import { createServer } from "node:http";
import type { ServerResponse } from "node:http";
import { Deferred, Duration, Effect, Exit, Fiber } from "effect";
import type { Scope } from "effect";
import { TestClock } from "effect/testing";
import { describe, expect, it } from "vitest";
import { fetchBody, SiteFetchError } from "./site-fetch";

const deadline = Duration.seconds(5);

const serve = (respond: (response: ServerResponse) => void) =>
  Effect.gen(function* () {
    const context = yield* Effect.context<never>();
    const run = Effect.runPromiseWith(context);
    const arrived = yield* Deferred.make<void>();
    const closed = yield* Deferred.make<void>();
    const server = yield* Effect.acquireRelease(
      Effect.sync(() =>
        createServer((_request, response) => {
          response.once("close", () => void run(Deferred.succeed(closed, undefined)));
          respond(response);
          void run(Deferred.succeed(arrived, undefined));
        }).listen(0, "127.0.0.1"),
      ),
      (server) =>
        Effect.promise(
          () =>
            new Promise<void>((resolve) => {
              server.closeAllConnections();
              server.close(() => resolve());
            }),
        ),
    );
    yield* Effect.promise(() => once(server, "listening"));
    const address = server.address();
    if (address === null || typeof address === "string")
      return yield* Effect.die("Missing server address");
    return { url: `http://127.0.0.1:${address.port}/asset`, arrived, closed };
  });

const neverEnding = (status: number) => (response: ServerResponse) => {
  response.writeHead(status, { "content-type": "text/plain" });
  response.write("partial");
};

const awaitPendingSleep = TestClock.testClockWith((clock) =>
  Effect.yieldNow.pipe(
    Effect.map(() => clock.stateUnsafe().sleeps.length),
    Effect.repeat({ until: (pending) => pending > 0 }),
  ),
);

const runTest = <A, E>(effect: Effect.Effect<A, E, Scope.Scope>) =>
  Effect.runPromise(effect.pipe(Effect.scoped, Effect.provide(TestClock.layer())));

describe("fetchBody over local HTTP", () => {
  it("reads a successful body", () =>
    runTest(
      Effect.gen(function* () {
        const served = yield* serve((response) => response.writeHead(200).end("ok"));
        expect(yield* fetchBody(served.url, {}, deadline, (response) => response.text())).toBe(
          "ok",
        );
      }),
    ));

  it("cancels the body of a non-OK response that never ends", () =>
    runTest(
      Effect.gen(function* () {
        const served = yield* serve(neverEnding(404));
        const exit = yield* Effect.exit(
          fetchBody(served.url, {}, deadline, (response) => response.text()),
        );
        expect(exit).toEqual(Exit.fail(new SiteFetchError({ code: "status", status: 404 })));
        yield* Deferred.await(served.closed);
      }),
    ));

  it("aborts a stalled body at the deadline", () =>
    runTest(
      Effect.gen(function* () {
        const served = yield* serve(neverEnding(200));
        const fiber = yield* Effect.forkChild(
          Effect.exit(fetchBody(served.url, {}, deadline, (response) => response.text())),
        );
        yield* Deferred.await(served.arrived);
        yield* awaitPendingSleep;
        yield* TestClock.adjust(deadline);
        expect(yield* Fiber.join(fiber)).toEqual(
          Exit.fail(new SiteFetchError({ code: "timeout" })),
        );
        yield* Deferred.await(served.closed);
      }),
    ));
});
