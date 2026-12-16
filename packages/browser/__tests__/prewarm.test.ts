import { it } from "@effect/vitest";
import { Deferred, Effect, Exit, Layer, Scope } from "effect";
import * as TestClock from "effect/testing/TestClock";
import { expect } from "vitest";
import { localClientLayer } from "@signature-kit/browser/client";

const workers = (spawned: Deferred.Deferred<void>) => ({
  createToolsWorker: () => {
    throw new Error("tools worker unavailable");
  },
  createSignerWorker: () => {
    Deferred.doneUnsafe(spawned, Effect.void);
    throw new Error("signer worker unavailable");
  },
});

const withClient = <A, E, R>(
  use: (spawned: Deferred.Deferred<void>, scope: Scope.Closeable) => Effect.Effect<A, E, R>,
) =>
  Effect.acquireUseRelease(
    Scope.make(),
    (scope) =>
      Effect.gen(function* () {
        const spawned = yield* Deferred.make<void>();
        yield* Layer.buildWithScope(
          localClientLayer(workers(spawned), { prewarmOnIdle: true }),
          scope,
        );
        return yield* use(spawned, scope);
      }),
    (scope) => Scope.close(scope, Exit.void),
  );

it.effect("prewarms the signer on the Effect clock when requestIdleCallback is unavailable", () =>
  withClient((spawned) =>
    Effect.gen(function* () {
      expect(globalThis.requestIdleCallback).toBeUndefined();
      yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 50)));
      expect(yield* Deferred.isDone(spawned)).toBe(false);
      yield* TestClock.adjust("1 millis");
      yield* Deferred.await(spawned);
    }),
  ),
);

it.effect("cancels the pending idle prewarm when the client closes first", () =>
  withClient((spawned, scope) =>
    Effect.gen(function* () {
      yield* Scope.close(scope, Exit.void);
      yield* TestClock.adjust("1 second");
      yield* Effect.yieldNow;
      expect(yield* Deferred.isDone(spawned)).toBe(false);
    }),
  ),
);
