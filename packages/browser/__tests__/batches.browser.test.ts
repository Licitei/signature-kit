import { Deferred, Effect, Fiber, Option, Schema, Stream } from "effect";
import * as TestClock from "effect/testing/TestClock";
import { commands } from "vitest/browser";
import { expect, it } from "vitest";
import { contractDocument } from "../../../tooling/testing/compose-documents.js";
import { LocalClient, localClientLayer } from "../src/client.js";
import { beginSession, prepareContracts, reviewedSelection } from "./batch-page.js";

const pageMemory = Schema.decodeUnknownOption(
  Schema.Struct({
    memory: Schema.Struct({ usedJSHeapSize: Schema.Finite }),
  }),
);

const percentile = (numbers: ReadonlyArray<number>, p: number) => {
  const sorted = numbers.slice().sort((a, b) => a - b);
  return sorted[Math.ceil(p * sorted.length) - 1];
};

it("signs batches of 10 and 50 composed contracts while Chromium blocks network access", async () => {
  const measure = Effect.gen(function* () {
    const client = yield* LocalClient;
    const warm = yield* client.composeDocument({ document: contractDocument() });
    yield* client.releaseDocument(warm.handle);
    const session = yield* beginSession;
    yield* Effect.acquireRelease(
      Effect.promise(() => commands.blockLocalRuntimeNetwork(true)),
      () => Effect.promise(() => commands.blockLocalRuntimeNetwork(false)),
    );
    for (const count of [10, 50]) {
      const trials = yield* Effect.forEach([1, 2, 3, 4, 5], () =>
        Effect.gen(function* () {
          let pagePeakHeapBytes = yield* Effect.promise(() => commands.sampleBatchPageHeap());
          const started = performance.now();
          const reviewed = yield* prepareContracts(count, session);
          expect(reviewed.progress.signed).toBe(0);
          const signing = new Map<string, number>();
          const milliseconds: Array<number> = [];
          const subscribed = yield* Deferred.make<void>();
          const observing = yield* client.batchEvents(reviewed.batchId).pipe(
            Stream.tap((event) =>
              Effect.sync(() => {
                if (event._tag === "itemStateChanged" && event.item.state === "signing")
                  signing.set(event.item.itemId, performance.now());
                if (event._tag === "itemStateChanged" && event.item.state === "signed") {
                  const began = signing.get(event.item.itemId);
                  if (began !== undefined) milliseconds.push(performance.now() - began);
                }
                const memory = pageMemory(performance);
                if (Option.isSome(memory))
                  pagePeakHeapBytes = Math.max(
                    pagePeakHeapBytes,
                    memory.value.memory.usedJSHeapSize,
                  );
              }).pipe(
                Effect.andThen(
                  event._tag === "snapshot" ? Deferred.succeed(subscribed, undefined) : Effect.void,
                ),
              ),
            ),
            Stream.runDrain,
            Effect.forkChild,
          );
          yield* Deferred.await(subscribed);
          yield* client.confirmBatch(reviewed.batchId, yield* reviewedSelection(reviewed.items));
          yield* Fiber.join(observing);
          const completed = yield* client.batchSnapshot(reviewed.batchId);
          const elapsedMs = performance.now() - started;
          pagePeakHeapBytes = Math.max(
            pagePeakHeapBytes,
            yield* Effect.promise(() => commands.sampleBatchPageHeap()),
          );
          expect(completed.progress.signed).toBe(count);
          expect(milliseconds).toHaveLength(count);
          const everySignedPdfVerifies = yield* Effect.forEach(completed.items, ({ receipt }) =>
            receipt === undefined
              ? Effect.succeed(false)
              : client
                  .verifyPdf(receipt.signedRevision)
                  .pipe(Effect.map(({ signatures }) => signatures[0]?.integrity === "valid")),
          );
          expect(everySignedPdfVerifies.every(Boolean)).toBe(true);
          expect((yield* client.releaseBatch(reviewed.batchId)).progress.retainedBytes).toBe(0);
          return {
            elapsedMs,
            milliseconds,
            pagePeakHeapBytes,
            peakBytes: completed.progress.peakBytes,
          };
        }),
      );
      const milliseconds = trials.flatMap((trial) => trial.milliseconds);
      console.info(
        JSON.stringify({
          batch: count,
          totalMedianMs: percentile(
            trials.map((trial) => trial.elapsedMs),
            0.5,
          ),
          itemP50Ms: percentile(milliseconds, 0.5),
          itemP95Ms: percentile(milliseconds, 0.95),
          pagePeakHeapBytes: Math.max(...trials.map((trial) => trial.pagePeakHeapBytes)),
          peakBytes: Math.max(...trials.map((trial) => trial.peakBytes)),
        }),
      );
    }
  });
  await Effect.runPromise(
    Effect.scoped(measure).pipe(
      Effect.provide(
        localClientLayer(
          () =>
            new Worker(new URL("./batch-benchmark.worker.ts", import.meta.url), { type: "module" }),
        ),
      ),
    ),
  );
}, 120_000);

it("signs batches on the runtime worker and drains in-flight items on cancel", async () => {
  const program = Effect.gen(function* () {
    const client = yield* LocalClient;
    const warm = yield* client.composeDocument({ document: contractDocument() });
    yield* client.releaseDocument(warm.handle);
    const session = yield* beginSession;
    yield* client.prewarm();
    yield* Effect.acquireRelease(
      Effect.promise(() => commands.blockLocalRuntimeNetwork(true)),
      () => Effect.promise(() => commands.blockLocalRuntimeNetwork(false)),
    );

    const reviewed = yield* prepareContracts(24, session);
    expect(reviewed.items.every(({ state }) => state === "ready")).toBe(true);
    yield* client.confirmBatch(reviewed.batchId, yield* reviewedSelection(reviewed.items));
    yield* client.batchEvents(reviewed.batchId).pipe(Stream.runDrain);
    const completed = yield* client.batchSnapshot(reviewed.batchId);
    expect(completed.state).toBe("completed");
    expect(completed.progress.signed).toBe(24);
    const integrity = yield* Effect.forEach(completed.items, ({ receipt }) =>
      receipt === undefined
        ? Effect.succeed(undefined)
        : client
            .verifyPdf(receipt.signedRevision)
            .pipe(Effect.map(({ signatures }) => signatures[0]?.integrity)),
    );
    expect(integrity.every((value) => value === "valid")).toBe(true);
    const first = completed.items[0]?.receipt;
    if (first === undefined) return yield* Effect.die("Expected a signed receipt.");
    const signed = yield* client.exportDocument(first.signedRevision.handle);
    yield* Effect.promise(() =>
      commands.verifyPdfIndependently(
        btoa(Array.from(signed, (byte) => String.fromCharCode(byte)).join("")),
        1,
      ),
    );
    expect((yield* client.releaseBatch(reviewed.batchId)).progress.retainedBytes).toBe(0);

    const second = yield* prepareContracts(60, session);
    yield* client.confirmBatch(second.batchId, yield* reviewedSelection(second.items));
    yield* client.cancelBatch(second.batchId);
    yield* client.batchEvents(second.batchId).pipe(Stream.runDrain);
    const cancelled = yield* client.batchSnapshot(second.batchId);
    expect(["cancelled", "completed"]).toContain(cancelled.state);
    expect(cancelled.items.every(({ state }) => state === "signed" || state === "cancelled")).toBe(
      true,
    );
    expect(cancelled.progress.signed + cancelled.progress.cancelled).toBe(60);
    const survivors = yield* Effect.forEach(
      cancelled.items.flatMap(({ receipt }) => (receipt === undefined ? [] : [receipt])),
      (receipt) =>
        client
          .verifyPdf(receipt.signedRevision)
          .pipe(Effect.map(({ signatures }) => signatures[0]?.integrity === "valid")),
    );
    expect(survivors.every(Boolean)).toBe(true);
    expect((yield* client.releaseBatch(second.batchId)).progress.retainedBytes).toBe(0);
  });
  await Effect.runPromise(
    Effect.scoped(program).pipe(
      Effect.provide(
        localClientLayer(
          () =>
            new Worker(new URL("./batch-benchmark.worker.ts", import.meta.url), { type: "module" }),
        ),
      ),
    ),
  );
}, 120_000);

it("signs a batch of 50 offline on the runtime worker after an explicit prewarm", async () => {
  const program = Effect.gen(function* () {
    const client = yield* LocalClient;
    const warm = yield* client.composeDocument({ document: contractDocument() });
    yield* client.releaseDocument(warm.handle);
    const session = yield* beginSession;
    yield* client.prewarm();
    yield* Effect.acquireRelease(
      Effect.promise(() => commands.blockLocalRuntimeNetwork(true)),
      () => Effect.promise(() => commands.blockLocalRuntimeNetwork(false)),
    );
    const reviewed = yield* prepareContracts(50, session);
    expect(reviewed.items.every(({ state }) => state === "ready")).toBe(true);
    yield* client.confirmBatch(reviewed.batchId, yield* reviewedSelection(reviewed.items));
    yield* client.batchEvents(reviewed.batchId).pipe(Stream.runDrain);
    const completed = yield* client.batchSnapshot(reviewed.batchId);
    expect(completed.state).toBe("completed");
    expect(completed.progress.signed).toBe(50);
    const first = completed.items[0]?.receipt;
    if (first === undefined) return yield* Effect.die("Expected a signed receipt.");
    const signed = yield* client.exportDocument(first.signedRevision.handle);
    yield* Effect.promise(() =>
      commands.verifyPdfIndependently(
        btoa(Array.from(signed, (byte) => String.fromCharCode(byte)).join("")),
        1,
      ),
    );
    yield* client.releaseBatch(reviewed.batchId);
  });
  await Effect.runPromise(
    Effect.scoped(program).pipe(
      Effect.provide(
        localClientLayer(
          () => new Worker(new URL("../src/worker.ts", import.meta.url), { type: "module" }),
        ),
      ),
    ),
  );
}, 120_000);

it("keeps a subscribed review open across the request deadline", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const client = yield* LocalClient;
      const { batchId } = yield* prepareContracts(1, yield* beginSession);
      const reviewing = yield* Deferred.make<void>();
      const subscription = yield* client.batchEvents(batchId).pipe(
        Stream.tap((event) =>
          (event._tag === "snapshot" && event.snapshot.state === "reviewing") ||
          (event._tag === "batchStateChanged" && event.state === "reviewing")
            ? Deferred.succeed(reviewing, undefined)
            : Effect.void,
        ),
        Stream.runDrain,
        Effect.forkChild,
      );
      yield* Deferred.await(reviewing);
      yield* TestClock.adjust("31 seconds");
      yield* client.cancelBatch(batchId);
      yield* Fiber.join(subscription);
      expect((yield* client.releaseBatch(batchId)).progress.retainedBytes).toBe(0);
    }).pipe(
      Effect.provide(TestClock.layer()),
      Effect.provide(
        localClientLayer(
          () => new Worker(new URL("../src/worker.ts", import.meta.url), { type: "module" }),
        ),
      ),
    ),
  );
}, 15000);
