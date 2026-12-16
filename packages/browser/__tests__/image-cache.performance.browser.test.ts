import { Effect, Option } from "effect";
import { Digest } from "effect/crypto";
import { expect, it } from "vitest";
import { commands } from "vitest/browser";
import { makeDisplayListImageCache } from "../src/canvas.js";
import type { DisplayListImageCache, PdfCoreImageSource } from "../src/canvas.js";

const syntheticImage = (index: number): Parameters<DisplayListImageCache["acquire"]>[0] => ({
  jpeg: false,
  maskJpeg: false,
  interpolate: false,
  matte: undefined,
  blob: index,
  width: 2,
  height: 2,
  mask: 0xffff_ffff,
  maskWidth: 0,
  maskHeight: 0,
});

const lease = (cache: DisplayListImageCache, index: number, inputs: Array<WeakRef<object>>) => {
  const bytes = new Uint8Array(16);
  new DataView(bytes.buffer).setUint32(0, index);
  inputs.push(new WeakRef(bytes));
  return Effect.scoped(
    cache.acquire(
      syntheticImage(index),
      bytes,
      undefined,
      Effect.sync(() =>
        Option.some<PdfCoreImageSource>(new OffscreenCanvas(2, bytes.byteLength / 8)),
      ),
    ),
  );
};

it("drops decode inputs of cached misses and of later hits while entries stay resident", async () => {
  const count = 64;
  const indexes = Array.from({ length: count }, (_, index) => index);
  const misses: Array<WeakRef<object>> = [];
  const hits: Array<WeakRef<object>> = [];
  await Effect.runPromise(
    Effect.gen(function* () {
      const cache = yield* makeDisplayListImageCache({ maxEntries: 128 });
      yield* Effect.forEach(indexes, (index) => lease(cache, index, misses), { discard: true });
      yield* Effect.forEach(indexes, (index) => lease(cache, index, hits), { discard: true });
      yield* lease(cache, count, []);
      yield* Effect.promise(() => commands.sampleRuntimeMemory({ collectGarbage: true }));
      expect(misses.filter((input) => input.deref() !== undefined)).toHaveLength(0);
      expect(hits.filter((input) => input.deref() !== undefined)).toHaveLength(0);
      expect(yield* cache.stats).toMatchObject({
        entries: count + 1,
        hits: count,
        misses: count + 1,
      });
    }).pipe(Effect.scoped, Effect.provide(Digest.layerWebCrypto)),
  );
}, 60_000);
