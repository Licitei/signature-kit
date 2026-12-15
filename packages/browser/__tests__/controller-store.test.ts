import { Effect, Stream } from "effect";
import { expect, it } from "vitest";
import { createControllerStore } from "../src/controller-store.js";

it("isolates throwing subscribers and still closes the store and its change stream", async () => {
  const store = createControllerStore({ count: 0 });
  const seen: number[] = [];
  store.subscribe(() => {
    throw new Error("subscriber failed");
  });
  store.subscribe(({ count }) => seen.push(count));
  const changes = Effect.runPromise(Stream.runCollect(store.changes));
  expect(() => store.set({ count: 1 })).not.toThrow();
  store.set({ count: 2 });
  expect(seen).toEqual([1, 2]);
  expect(store.getState()).toEqual({ count: 2 });
  await store.close();
  await expect(changes).resolves.toBeDefined();
  expect(store.subscribe(() => seen.push(-1))).toBeTypeOf("function");
  expect(seen).toEqual([1, 2]);
});
