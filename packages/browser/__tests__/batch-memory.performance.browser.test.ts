import { Duration, Effect, Fiber, Redacted, Schedule, Stream } from "effect";
import { commands } from "vitest/browser";
import { expect, inject, it } from "vitest";
import { contractDocument } from "../../../tooling/testing/compose-documents.js";
import type { A1SessionBinding } from "@signature-kit/engine/rpc";
import ecpf from "../../../tooling/testing/fixtures/local/ecpf.p12?inline";
import { LocalClient, localClientLayer } from "../src/client.js";

const helperCount = 7;
const createWorker = () => {
  const worker = new Worker(new URL("./signing-benchmark.worker.ts", import.meta.url), {
    type: "module",
    name: String(helperCount),
  });
  worker.addEventListener("error", (event) => {
    console.error(`worker error ${event.message}`);
  });
  return worker;
};

const pfxBytes = Effect.promise(
  async () => new Uint8Array(await (await fetch(ecpf)).arrayBuffer()),
);

const runBatch = (count: number, session: A1SessionBinding) =>
  Effect.scoped(
    Effect.gen(function* () {
      const client = yield* LocalClient;
      const documents = yield* Effect.forEach(
        Array.from({ length: count }, (_, index) => index),
        (index) =>
          Effect.acquireRelease(
            client.composePdf({ document: contractDocument(2 + (index % 2)) }),
            (revision) => client.releaseDocument(revision.handle).pipe(Effect.ignore),
          ).pipe(Effect.map((revision) => ({ itemId: String(index + 1), revision }))),
      );
      const [first, ...rest] = documents;
      if (first === undefined) return yield* Effect.die("Expected at least one document.");
      const peak = { pageHeapBytes: 0, workerHeapBytes: 0, workerBackingBytes: 0, workers: 0 };
      const sample = Effect.promise(() => commands.sampleRuntimeMemory()).pipe(
        Effect.tap((memory) =>
          Effect.sync(() => {
            peak.pageHeapBytes = Math.max(peak.pageHeapBytes, memory.pageHeapBytes);
            peak.workerHeapBytes = Math.max(peak.workerHeapBytes, memory.workerHeapBytes);
            peak.workerBackingBytes = Math.max(peak.workerBackingBytes, memory.workerBackingBytes);
            peak.workers = Math.max(peak.workers, memory.workers);
          }),
        ),
      );
      const fiber = yield* sample.pipe(
        Effect.repeat(Schedule.spaced("20 millis")),
        Effect.forkScoped,
      );
      const started = performance.now();
      const reviewed = yield* client.prepareBatch({
        session,
        documents: [first, ...rest],
        template: {
          field: { kind: "existing", name: "assinatura-contratante" },
          appearance: { kind: "visible" },
          policy: "cades",
        },
      });
      const [selectedFirst, ...selectedRest] = reviewed.items.flatMap(({ itemId, preparation }) =>
        preparation === undefined ? [] : [{ itemId, preparationId: preparation.preparationId }],
      );
      if (selectedFirst === undefined) {
        return yield* Effect.die("Expected reviewed items.");
      }
      yield* client.confirmBatch(reviewed.batchId, [selectedFirst, ...selectedRest]);
      yield* client.batchEvents(reviewed.batchId).pipe(Stream.runDrain);
      const completed = yield* client.batchSnapshot(reviewed.batchId);
      const elapsedMs = performance.now() - started;
      yield* Fiber.interrupt(fiber);
      yield* sample;
      if (completed.progress.signed !== count) {
        return yield* Effect.die(`Expected ${count} signed items.`);
      }
      yield* client.releaseBatch(reviewed.batchId);
      return {
        elapsedMs: Math.round(elapsedMs * 10) / 10,
        budgetPeakBytes: completed.progress.peakBytes,
        ...peak,
      };
    }),
  );

const settledMemory = Effect.promise(() =>
  commands.sampleRuntimeMemory({ collectGarbage: true }),
).pipe(
  Effect.map((memory) => {
    const [coordinator, ...helpers] = memory.perWorker;
    return {
      pageHeapBytes: memory.pageHeapBytes,
      workerHeapBytes: memory.workerHeapBytes,
      workerBackingBytes: memory.workerBackingBytes,
      coordinatorHeapBytes: coordinator?.heapBytes ?? 0,
      coordinatorBackingBytes: coordinator?.backingBytes ?? 0,
      helperBackingBytes: helpers.reduce((sum, { backingBytes }) => sum + backingBytes, 0),
      workers: memory.workers,
    };
  }),
);

const slope = (values: ReadonlyArray<number>) => {
  const n = values.length;
  const meanX = (n - 1) / 2;
  const meanY = values.reduce((sum, value) => sum + value, 0) / n;
  const numerator = values.reduce((sum, value, x) => sum + (x - meanX) * (value - meanY), 0);
  const denominator = values.reduce((sum, _, x) => sum + (x - meanX) ** 2, 0);
  return denominator === 0 ? 0 : Math.round(numerator / denominator);
};

const median = (values: ReadonlyArray<number>) => {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
};

const batchCount = 200;
const trialCount = inject("perfTrials") ?? 4;
const retainedBytesPerBatch = 2 * 1024 * 1024;

it("keeps no worker memory after successive batch-200 releases", async () => {
  const program = Effect.gen(function* () {
    const client = yield* LocalClient;
    yield* client.prewarm();
    const session = yield* client.openA1({
      pfx: Redacted.make(yield* pfxBytes),
      password: Redacted.make("changeit"),
    });
    yield* runBatch(batchCount, session);
    const baseline = yield* settledMemory;
    const trials = yield* Effect.forEach(
      Array.from({ length: trialCount }, (_, trial) => trial),
      (trial) =>
        Effect.gen(function* () {
          const run = yield* runBatch(batchCount, session);
          return { trial, ...run, settled: yield* settledMemory };
        }),
    );
    const series = (pick: (row: (typeof trials)[number]) => number) => trials.map(pick);
    return {
      batchCount,
      baseline,
      trials,
      summary: {
        n: trials.length,
        peakBackingMedian: median(series(({ workerBackingBytes }) => workerBackingBytes)),
        peakBackingMin: Math.min(...series(({ workerBackingBytes }) => workerBackingBytes)),
        peakBackingMax: Math.max(...series(({ workerBackingBytes }) => workerBackingBytes)),
        elapsedMedian: median(series(({ elapsedMs }) => elapsedMs)),
        settledBackingSlope: slope(series(({ settled }) => settled.workerBackingBytes)),
        settledWorkerHeapSlope: slope(series(({ settled }) => settled.workerHeapBytes)),
        coordinatorBackingSlope: slope(series(({ settled }) => settled.coordinatorBackingBytes)),
        coordinatorHeapSlope: slope(series(({ settled }) => settled.coordinatorHeapBytes)),
        helperBackingSlope: slope(series(({ settled }) => settled.helperBackingBytes)),
        pageHeapSlope: slope(series(({ settled }) => settled.pageHeapBytes)),
      },
    };
  });
  const result = await Effect.runPromise(
    Effect.scoped(program).pipe(
      Effect.provide(localClientLayer(createWorker, { requestTimeout: Duration.minutes(3) })),
    ),
  );
  const json = JSON.stringify(result);
  await commands.writeBenchmark("batch-memory", json);
  console.info(json);
  expect(result.trials).toHaveLength(trialCount);
  expect(result.summary.coordinatorHeapSlope).toBeLessThan(retainedBytesPerBatch);
  expect(result.summary.coordinatorBackingSlope).toBeLessThan(retainedBytesPerBatch);
  expect(result.summary.helperBackingSlope).toBeLessThan(retainedBytesPerBatch);
  expect(result.summary.pageHeapSlope).toBeLessThan(retainedBytesPerBatch);
}, 900_000);
