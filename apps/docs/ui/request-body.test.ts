import { once } from "node:events";
import { createServer, request as httpRequest } from "node:http";
import type { IncomingMessage } from "node:http";
import { Deferred, Effect, Exit } from "effect";
import type { Scope } from "effect";
import { TestClock } from "effect/testing";
import { describe, expect, it } from "vitest";
import { agentResponse, maxSearchQueryBytes } from "./agents";
import { feedbackResponse } from "./feedback-server";
import { nodeRequest } from "./node-request";
import { requestBodyDeadline } from "./request-body";

type Handler = (request: Request) => Effect.Effect<Response | undefined>;

interface Served {
  readonly origin: string;
  readonly settled: Deferred.Deferred<Exit.Exit<Response | undefined>>;
  readonly bodyClosed: Deferred.Deferred<void>;
  readonly request: Deferred.Deferred<Request>;
  readonly aborted: Deferred.Deferred<boolean>;
}

const serve = (handler: Handler) =>
  Effect.gen(function* () {
    const context = yield* Effect.context<never>();
    const settled = yield* Deferred.make<Exit.Exit<Response | undefined>>();
    const bodyClosed = yield* Deferred.make<void>();
    const captured = yield* Deferred.make<Request>();
    const aborted = yield* Deferred.make<boolean>();
    const run = Effect.runPromiseWith(context);
    const runExit = Effect.runPromiseExitWith(context);
    const server = yield* Effect.acquireRelease(
      Effect.sync(() =>
        createServer((incoming: IncomingMessage, response) => {
          incoming.once("close", () => void run(Deferred.succeed(bodyClosed, undefined)));
          const request = nodeRequest(incoming, response);
          response.once("close", () => void run(Deferred.succeed(aborted, request.signal.aborted)));
          void run(Deferred.succeed(captured, request));
          void runExit(handler(request), { signal: request.signal }).then((exit) => {
            void run(Deferred.succeed(settled, exit));
            if (Exit.isSuccess(exit) && !response.destroyed)
              response.writeHead(exit.value?.status ?? 404).end();
          });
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
    return {
      origin: `http://127.0.0.1:${address.port}`,
      settled,
      bodyClosed,
      request: captured,
      aborted,
    } satisfies Served;
  });

const openRequest = (
  url: string,
  method: string,
  contentType: string,
  framing: Record<string, string> = { "transfer-encoding": "chunked" },
) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const outgoing = httpRequest(url, {
        method,
        headers: { "content-type": contentType, ...framing },
      });
      outgoing.on("error", () => undefined);
      const status = new Promise<number | undefined>((resolve) =>
        outgoing.once("response", (response: IncomingMessage) => {
          response.resume();
          resolve(response.statusCode);
        }),
      );
      return Object.assign(outgoing, { status });
    }),
    (outgoing) => Effect.sync(() => outgoing.destroy()),
  );

const responseStatus = (outgoing: { readonly status: Promise<number | undefined> }) =>
  Effect.promise(() => outgoing.status);

const awaitPendingSleep = TestClock.testClockWith((clock) =>
  Effect.yieldNow.pipe(
    Effect.map(() => clock.stateUnsafe().sleeps.length),
    Effect.repeat({ until: (pending) => pending > 0 }),
  ),
);

const runTest = <A, E>(effect: Effect.Effect<A, E, Scope.Scope>) =>
  Effect.runPromise(effect.pipe(Effect.scoped, Effect.provide(TestClock.layer())));

const feedback: Handler = (request) => feedbackResponse(request, null);

const validFeedback = JSON.stringify({ route: "/docs", opinion: "good", message: "" });

describe("streamed request bodies over local HTTP", () => {
  it("decodes a chunked feedback body and reaches delivery", () =>
    runTest(
      Effect.gen(function* () {
        const served = yield* serve(feedback);
        const outgoing = yield* openRequest(
          `${served.origin}/api/feedback/page`,
          "POST",
          "application/json",
        );
        outgoing.write(validFeedback.slice(0, 10));
        outgoing.end(validFeedback.slice(10));
        expect(yield* responseStatus(outgoing)).toBe(503);
      }),
    ));

  it("rejects a malformed JSON body with 400", () =>
    runTest(
      Effect.gen(function* () {
        const served = yield* serve(feedback);
        const outgoing = yield* openRequest(
          `${served.origin}/api/feedback/page`,
          "POST",
          "application/json",
        );
        outgoing.end("{");
        expect(yield* responseStatus(outgoing)).toBe(400);
      }),
    ));

  it("answers 413 when a chunked feedback body crosses the limit and cancels the body", () =>
    runTest(
      Effect.gen(function* () {
        const served = yield* serve(feedback);
        const outgoing = yield* openRequest(
          `${served.origin}/api/feedback/page`,
          "POST",
          "application/json",
        );
        outgoing.write("x".repeat(8192));
        outgoing.write("x");
        expect(yield* responseStatus(outgoing)).toBe(413);
        yield* Deferred.await(served.bodyClosed);
      }),
    ));

  it("answers 408 when the body stalls past the deadline", () =>
    runTest(
      Effect.gen(function* () {
        const served = yield* serve(feedback);
        const outgoing = yield* openRequest(
          `${served.origin}/api/feedback/page`,
          "POST",
          "application/json",
        );
        outgoing.write(validFeedback.slice(0, 10));
        yield* awaitPendingSleep;
        yield* TestClock.adjust(requestBodyDeadline);
        expect(yield* responseStatus(outgoing)).toBe(408);
        yield* Deferred.await(served.bodyClosed);
      }),
    ));

  it("interrupts the handler and releases the body when the client disconnects", () =>
    runTest(
      Effect.gen(function* () {
        const served = yield* serve(feedback);
        const outgoing = yield* openRequest(
          `${served.origin}/api/feedback/page`,
          "POST",
          "application/json",
        );
        outgoing.write(validFeedback.slice(0, 10));
        yield* awaitPendingSleep;
        outgoing.destroy();
        const exit = yield* Deferred.await(served.settled);
        expect(Exit.hasInterrupts(exit)).toBe(true);
        yield* Deferred.await(served.bodyClosed);
      }),
    ));

  it("searches from a QUERY JSON body", () =>
    runTest(
      Effect.gen(function* () {
        const served = yield* serve(agentResponse);
        const outgoing = yield* openRequest(
          `${served.origin}/.well-known/search`,
          "QUERY",
          "application/json",
        );
        outgoing.end(JSON.stringify({ q: "assinatura" }));
        expect(yield* responseStatus(outgoing)).toBe(200);
      }),
    ));

  it("rejects malformed and oversized QUERY bodies", () =>
    runTest(
      Effect.gen(function* () {
        const served = yield* serve(agentResponse);
        const malformed = yield* openRequest(
          `${served.origin}/.well-known/search`,
          "QUERY",
          "application/json",
        );
        malformed.end('{"q":1}');
        expect(yield* responseStatus(malformed)).toBe(400);
        const oversized = yield* openRequest(
          `${served.origin}/.well-known/search`,
          "QUERY",
          "text/plain",
        );
        oversized.write("q".repeat(maxSearchQueryBytes));
        oversized.write("q");
        expect(yield* responseStatus(oversized)).toBe(413);
      }),
    ));

  it("accepts a plain-text QUERY body at the exact limit", () =>
    runTest(
      Effect.gen(function* () {
        const served = yield* serve(agentResponse);
        const outgoing = yield* openRequest(
          `${served.origin}/.well-known/search`,
          "QUERY",
          "text/plain",
        );
        outgoing.end("q".repeat(maxSearchQueryBytes));
        expect(yield* responseStatus(outgoing)).toBe(200);
      }),
    ));

  it("cancels an unread body when feedback answers early", () =>
    runTest(
      Effect.gen(function* () {
        const cases = [
          ["application/json", 413],
          ["text/plain", 415],
        ] as const;
        for (const [contentType, status] of cases) {
          const served = yield* serve(feedback);
          const body = "x".repeat(8400);
          const outgoing = yield* openRequest(
            `${served.origin}/api/feedback/page`,
            "POST",
            contentType,
            { "content-length": String(body.length) },
          );
          outgoing.end(body);
          expect(yield* responseStatus(outgoing)).toBe(status);
          const request = yield* Deferred.await(served.request);
          const read = yield* Effect.promise(() => {
            const reader = request.body?.getReader();
            return reader === undefined ? Promise.resolve({ done: true }) : reader.read();
          });
          expect(read.done).toBe(true);
        }
      }),
    ));

  it("aborts the request signal as soon as the client disconnects", () =>
    runTest(
      Effect.gen(function* () {
        const served = yield* serve(() => Effect.never);
        const outgoing = yield* openRequest(
          `${served.origin}/api/feedback/page`,
          "POST",
          "application/json",
        );
        outgoing.write("{");
        yield* Deferred.await(served.request);
        outgoing.destroy();
        expect(yield* Deferred.await(served.aborted)).toBe(true);
        expect(Exit.hasInterrupts(yield* Deferred.await(served.settled))).toBe(true);
      }),
    ));

  it("normalizes the QUERY media type", () =>
    runTest(
      Effect.gen(function* () {
        const cases = [
          ["Application/JSON; charset=utf-8", 400],
          ["application/jsonp", 200],
        ] as const;
        for (const [contentType, status] of cases) {
          const served = yield* serve(agentResponse);
          const outgoing = yield* openRequest(
            `${served.origin}/.well-known/search`,
            "QUERY",
            contentType,
          );
          outgoing.end('{"q":1}');
          expect(yield* responseStatus(outgoing)).toBe(status);
        }
      }),
    ));
});
