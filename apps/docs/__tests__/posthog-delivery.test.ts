import { Deferred, Effect, Fiber, Schema } from "effect";
import { once } from "node:events";
import { createServer } from "node:http";
import { gunzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { docsEventName } from "../lib/posthog/events";
import { ServerAnalytics, serverAnalyticsLayer } from "../lib/posthog/server";

const heldReceiver = (firstArrived: Deferred.Deferred<void>, release: Deferred.Deferred<void>) =>
  Effect.gen(function* () {
    const run = Effect.runPromiseWith(yield* Effect.context());
    const received: string[] = [];
    const server = yield* Effect.acquireRelease(
      Effect.sync(() =>
        createServer((request, response) => {
          const chunks: Uint8Array[] = [];
          request.on("data", (chunk: Uint8Array) => chunks.push(chunk));
          request.on("end", () => {
            const body = Buffer.concat(chunks);
            received.push(
              (request.headers["content-encoding"] === "gzip" ? gunzipSync(body) : body).toString(),
            );
            if (received.length > 1) {
              response.writeHead(200).end("{}");
              return;
            }
            Deferred.doneUnsafe(firstArrived, Effect.void);
            void run(Deferred.await(release)).then(() => response.writeHead(200).end("{}"));
          });
        }).listen(0, "127.0.0.1"),
      ),
      (server) =>
        Effect.promise(() => new Promise<void>((resolve) => server.close(() => resolve()))),
    );
    yield* Effect.promise(() => once(server, "listening"));
    const address = server.address();
    if (address === null || typeof address === "string")
      return yield* Effect.die("Missing receiver address");
    return {
      received,
      layer: serverAnalyticsLayer({
        token: "local-test-token",
        host: `http://127.0.0.1:${address.port}`,
      }),
    };
  });

describe("docs PostHog delivery", () => {
  it("lets a queued caller be interrupted promptly while keeping delivery order", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const firstArrived = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          const { received, layer } = yield* heldReceiver(firstArrived, release);
          yield* Effect.gen(function* () {
            const analytics = yield* ServerAnalytics;
            const capture = (event: string) =>
              Effect.forkChild(analytics.capture(event, "docs-server", {}), {
                startImmediately: true,
              });
            const first = yield* capture("delivery_a");
            yield* Deferred.await(firstArrived).pipe(Effect.timeout("5 seconds"));
            const second = yield* capture("delivery_b");
            const third = yield* capture("delivery_c");
            yield* Fiber.interrupt(second).pipe(Effect.timeout("1 second"));
            expect(received).toHaveLength(1);
            yield* Deferred.succeed(release, undefined);
            yield* Fiber.join(first);
            yield* Fiber.join(third);
          }).pipe(Effect.provide(layer));
          const batches = yield* Schema.decodeUnknownEffect(
            Schema.Array(
              Schema.fromJsonString(
                Schema.Struct({ batch: Schema.Array(Schema.Struct({ event: Schema.String })) }),
              ),
            ),
          )(received);
          expect(batches.flatMap(({ batch }) => batch.map((capture) => capture.event))).toEqual(
            ["delivery_a", "delivery_b", "delivery_c"].map(docsEventName),
          );
        }).pipe(Effect.timeout("30 seconds")),
      ),
    );
  }, 60_000);
});
