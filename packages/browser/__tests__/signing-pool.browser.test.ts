import { Deferred, Effect, Exit, Fiber, Layer } from "effect";
import { expect, it } from "vitest";
import { localRuntimeLayer, webCryptoLayer } from "@signature-kit/engine/engine";
import { SignaturePool } from "@signature-kit/engine/signature-compute";
import {
  codecsBrowserLayer,
  signingWorkerModuleLoaderLayer,
} from "@signature-kit/engine/wasm/signing-browser";
import { signingPoolLayer } from "../src/signing-pool.js";

it("replaces a failed worker and reuses the live helper across concurrent prewarms", async () => {
  let attempts = 0;
  const poolLayer = signingPoolLayer(1, () => {
    attempts += 1;
    if (attempts === 1) return new Worker("http://[");
    return new Worker(new URL("../src/signing-helper.ts", import.meta.url), { type: "module" });
  }).pipe(
    Layer.provide(localRuntimeLayer()),
    Layer.provide(signingWorkerModuleLoaderLayer),
    Layer.provide(codecsBrowserLayer),
    Layer.provide(webCryptoLayer),
  );
  await Effect.runPromise(
    Effect.gen(function* () {
      const pool = yield* SignaturePool;
      expect(attempts).toBe(0);
      expect(yield* pool.available).toBe(0);
      expect(attempts).toBe(1);
      yield* Effect.all([pool.prewarm, pool.prewarm], { concurrency: 2 });
      expect(yield* pool.available).toBe(1);
      yield* pool.prewarm;
      expect(attempts).toBe(2);
    }).pipe(Effect.provide(poolLayer)),
  );
});

it("keeps a shared helper usable when one prewarm caller is interrupted during startup", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const created = yield* Deferred.make<void>();
      let attempts = 0;
      const poolLayer = signingPoolLayer(1, () => {
        const worker = new Worker(new URL("../src/signing-helper.ts", import.meta.url), {
          type: "module",
        });
        attempts += 1;
        Deferred.doneUnsafe(created, Exit.void);
        return worker;
      }).pipe(
        Layer.provide(localRuntimeLayer()),
        Layer.provide(signingWorkerModuleLoaderLayer),
        Layer.provide(codecsBrowserLayer),
        Layer.provide(webCryptoLayer),
      );
      yield* Effect.gen(function* () {
        const pool = yield* SignaturePool;
        const waiting = yield* Effect.forkScoped(pool.prewarm);
        yield* Deferred.await(created);
        yield* Fiber.interrupt(waiting);
        expect(Exit.hasInterrupts(yield* Fiber.await(waiting))).toBe(true);
        yield* pool.prewarm;
        expect(yield* pool.available).toBe(1);
        expect(attempts).toBe(1);
      }).pipe(Effect.provide(poolLayer));
    }).pipe(Effect.scoped),
  );
});
