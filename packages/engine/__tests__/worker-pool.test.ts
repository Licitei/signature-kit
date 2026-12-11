import { it } from "@effect/vitest";
import { Deferred, Duration, Effect, Exit, Fiber, Layer } from "effect";
import * as TestClock from "effect/testing/TestClock";
import { expect } from "vitest";

import { TelemetrySink } from "../src/telemetry.js";
import type { ObservabilityEvent, WorkerLane } from "../src/telemetry.js";
import { DEFAULT_POOL_BYTE_BUDGET, makeWorkerPool } from "../src/worker-pool.js";
import type { WorkerPoolLimits, WorkerSlot } from "../src/worker-pool.js";

type FakeHandle = {
  readonly id: number;
  readonly lane: WorkerLane;
  readonly slotIndex: number;
  alive: boolean;
  shutDown: boolean;
};

const makeHarness = () => {
  let nextId = 1;
  const spawned: Array<FakeHandle> = [];
  const spawnSlot = (lane: WorkerLane, slotIndex: number): Effect.Effect<WorkerSlot<FakeHandle>> =>
    Effect.sync(() => {
      const handle: FakeHandle = {
        id: nextId,
        lane,
        slotIndex,
        alive: true,
        shutDown: false,
      };
      nextId += 1;
      spawned.push(handle);
      return {
        handle,
        isAlive: Effect.sync(() => handle.alive),
        shutdown: Effect.sync(() => {
          handle.alive = false;
          handle.shutDown = true;
        }),
      };
    });
  return { spawned, spawnSlot };
};

const baseLimits = (overrides?: Partial<WorkerPoolLimits>): WorkerPoolLimits => ({
  byteBudget: DEFAULT_POOL_BYTE_BUDGET,
  idleShutdownMs: 5_000,
  lanes: {
    signing: { maxSlots: 2, maxQueue: 2 },
    pdf: { maxSlots: 2, maxQueue: 1 },
    vision: { maxSlots: 1, maxQueue: 1 },
    zip: { maxSlots: 2, maxQueue: 2 },
  },
  ...overrides,
});

it.effect("spins up slots lazily per lane and reuses live idle slots", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { spawned, spawnSlot } = makeHarness();
      const pool = yield* makeWorkerPool(baseLimits(), spawnSlot);

      expect(spawned).toHaveLength(0);
      const initial = yield* pool.snapshot;
      expect(initial.reservedBytes).toBe(0);
      expect(initial.byteBudget).toBe(DEFAULT_POOL_BYTE_BUDGET);
      expect(initial.lanes.pdf.activeSlots).toBe(0);

      const firstId = yield* pool.run("pdf", 1_024, (handle) => Effect.succeed(handle.id));
      expect(spawned).toHaveLength(1);
      expect(firstId).toBe(1);

      const secondId = yield* pool.run("pdf", 1_024, (handle) => Effect.succeed(handle.id));
      expect(spawned).toHaveLength(1);
      expect(secondId).toBe(1);

      const zipId = yield* pool.run("zip", 512, (handle) => Effect.succeed(handle.id));
      expect(spawned).toHaveLength(2);
      expect(zipId).toBe(2);

      const snap = yield* pool.snapshot;
      expect(snap.reservedBytes).toBe(0);
      expect(snap.lanes.pdf.activeSlots).toBe(1);
      expect(snap.lanes.zip.activeSlots).toBe(1);
      expect(snap.lanes.signing.activeSlots).toBe(0);
      expect(snap.lanes.vision.activeSlots).toBe(0);
    }),
  ),
);

it.effect("enforces a single shared byteBudget across all four lanes", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { spawnSlot } = makeHarness();
      const events: Array<ObservabilityEvent> = [];
      const sinkLayer = Layer.succeed(
        TelemetrySink,
        TelemetrySink.of({
          enabled: true,
          record: (event) =>
            Effect.sync(() => {
              events.push(event);
            }),
        }),
      );

      yield* Effect.gen(function* () {
        const pool = yield* makeWorkerPool(baseLimits({ byteBudget: 1_000 }), spawnSlot);
        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();

        const pdfFiber = yield* Effect.forkChild(
          pool.run("pdf", 700, () =>
            Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(release))),
          ),
        );
        yield* Deferred.await(started);

        const saturated = yield* Effect.flip(pool.run("zip", 400, () => Effect.succeed("nope")));
        expect(saturated._tag).toBe("PoolSaturated");
        expect(saturated.reason).toBe("byteBudget");
        expect(saturated.lane).toBe("zip");
        expect(saturated.reservedBytes).toBe(700);
        expect(saturated.requestedBytes).toBe(400);

        const fits = yield* pool.run("signing", 300, () => Effect.succeed("ok"));
        expect(fits).toBe("ok");

        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(pdfFiber);

        const afterRelease = yield* pool.run("zip", 900, () => Effect.succeed("recovered"));
        expect(afterRelease).toBe("recovered");
        expect((yield* pool.snapshot).reservedBytes).toBe(0);
      }).pipe(Effect.provide(sinkLayer));

      expect(
        events.some(
          (event) =>
            event._tag === "PoolSaturated" && event.lane === "zip" && event.reason === "byteBudget",
        ),
      ).toBe(true);
    }),
  ),
);

it.effect("rejects excess queued jobs with PoolSaturated(queueFull)", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { spawnSlot } = makeHarness();
      const pool = yield* makeWorkerPool(
        baseLimits({
          lanes: {
            signing: { maxSlots: 1, maxQueue: 1 },
            pdf: { maxSlots: 1, maxQueue: 1 },
            vision: { maxSlots: 1, maxQueue: 0 },
            zip: { maxSlots: 1, maxQueue: 1 },
          },
        }),
        spawnSlot,
      );

      const activeStarted = yield* Deferred.make<void>();
      const activeRelease = yield* Deferred.make<void>();

      const first = yield* Effect.forkChild(
        pool.run("signing", 100, () =>
          Deferred.succeed(activeStarted, undefined).pipe(
            Effect.andThen(Deferred.await(activeRelease)),
            Effect.as("first"),
          ),
        ),
      );
      yield* Deferred.await(activeStarted);

      const queued = yield* Effect.forkChild(
        pool.run("signing", 100, () => Effect.succeed("second")),
      );
      yield* Effect.yieldNow;

      const snap = yield* pool.snapshot;
      expect(snap.lanes.signing.busySlots).toBe(1);
      expect(snap.lanes.signing.queuedJobs).toBe(1);
      expect(snap.reservedBytes).toBe(200);

      const rejected = yield* Effect.flip(pool.run("signing", 100, () => Effect.succeed("third")));
      expect(rejected._tag).toBe("PoolSaturated");
      expect(rejected.reason).toBe("queueFull");
      expect(rejected.lane).toBe("signing");
      expect((yield* pool.snapshot).reservedBytes).toBe(200);

      yield* Deferred.succeed(activeRelease, undefined);
      expect(yield* Fiber.join(first)).toBe("first");
      expect(yield* Fiber.join(queued)).toBe("second");
      expect((yield* pool.snapshot).reservedBytes).toBe(0);
    }),
  ),
);

it.effect(
  "releases byte budget and slot permits cleanly when queued or active jobs are interrupted",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { spawnSlot } = makeHarness();
        const pool = yield* makeWorkerPool(
          baseLimits({
            byteBudget: 500,
            lanes: {
              signing: { maxSlots: 1, maxQueue: 2 },
              pdf: { maxSlots: 1, maxQueue: 2 },
              vision: { maxSlots: 1, maxQueue: 1 },
              zip: { maxSlots: 1, maxQueue: 2 },
            },
          }),
          spawnSlot,
        );

        const runningStarted = yield* Deferred.make<void>();
        const activeFiber = yield* Effect.forkChild(
          pool.run("pdf", 250, () =>
            Deferred.succeed(runningStarted, undefined).pipe(Effect.andThen(Effect.never)),
          ),
        );
        yield* Deferred.await(runningStarted);

        const queuedFiber = yield* Effect.forkChild(
          pool.run("pdf", 250, () => Effect.succeed("never-runs")),
        );
        yield* Effect.yieldNow;
        expect((yield* pool.snapshot).reservedBytes).toBe(500);
        expect((yield* pool.snapshot).lanes.pdf.queuedJobs).toBe(1);

        yield* Fiber.interrupt(queuedFiber);
        expect((yield* pool.snapshot).reservedBytes).toBe(250);
        expect((yield* pool.snapshot).lanes.pdf.queuedJobs).toBe(0);

        yield* Fiber.interrupt(activeFiber);
        const afterBoth = yield* pool.snapshot;
        expect(afterBoth.reservedBytes).toBe(0);
        expect(afterBoth.lanes.pdf.busySlots).toBe(0);
        expect(afterBoth.lanes.pdf.activeSlots).toBe(1);

        const next = yield* pool.run("pdf", 500, () => Effect.succeed("healthy"));
        expect(next).toBe("healthy");
        expect((yield* pool.snapshot).reservedBytes).toBe(0);
      }),
    ),
);

it.effect("respawns crashed slots automatically instead of permanently losing capacity", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { spawned, spawnSlot } = makeHarness();
      const events: Array<ObservabilityEvent> = [];
      const sinkLayer = Layer.succeed(
        TelemetrySink,
        TelemetrySink.of({
          enabled: true,
          record: (event) =>
            Effect.sync(() => {
              events.push(event);
            }),
        }),
      );

      yield* Effect.gen(function* () {
        const pool = yield* makeWorkerPool(
          baseLimits({
            lanes: {
              signing: { maxSlots: 1, maxQueue: 2 },
              pdf: { maxSlots: 1, maxQueue: 2 },
              vision: { maxSlots: 1, maxQueue: 1 },
              zip: { maxSlots: 1, maxQueue: 2 },
            },
          }),
          spawnSlot,
        );

        const firstStarted = yield* Deferred.make<FakeHandle>();
        const releaseFirst = yield* Deferred.make<void>();
        const crashingJob = yield* Effect.forkChild(
          pool.run("signing", 128, (handle) =>
            Effect.gen(function* () {
              yield* Deferred.succeed(firstStarted, handle);
              yield* Deferred.await(releaseFirst);
              yield* pool.markDead("signing", handle);
              return yield* Effect.fail("worker-crashed");
            }),
          ),
        );

        const firstHandle = yield* Deferred.await(firstStarted);
        const waitingJob = yield* Effect.forkChild(
          pool.run("signing", 128, (handle) => Effect.succeed(handle.id)),
        );
        yield* Effect.yieldNow;

        yield* Deferred.succeed(releaseFirst, undefined);
        const crashExit = yield* Fiber.await(crashingJob);
        expect(Exit.isFailure(crashExit)).toBe(true);
        expect(firstHandle.shutDown).toBe(true);

        const replacementId = yield* Fiber.join(waitingJob);
        expect(replacementId).toBe(2);
        expect(spawned).toHaveLength(2);
        expect((yield* pool.snapshot).lanes.signing.activeSlots).toBe(1);

        const secondHandle = spawned[1];
        expect(secondHandle).toBeDefined();
        if (secondHandle !== undefined) {
          secondHandle.alive = false;
        }

        const thirdId = yield* pool.run("signing", 128, (handle) => Effect.succeed(handle.id));
        expect(thirdId).toBe(3);
        expect(spawned).toHaveLength(3);
        expect(secondHandle?.shutDown).toBe(true);
        expect((yield* pool.snapshot).lanes.signing.activeSlots).toBe(1);
      }).pipe(Effect.provide(sinkLayer));

      const boots = events.filter((event) => event._tag === "WorkerBoot");
      expect(boots).toHaveLength(3);
      expect(boots[0]?.respawn).toBe(false);
      expect(boots[1]?.respawn).toBe(true);
      expect(boots[2]?.respawn).toBe(true);
    }),
  ),
);

it.effect("shuts down idle slots after idleShutdownMs while preserving busy slots", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { spawned, spawnSlot } = makeHarness();
      const pool = yield* makeWorkerPool(baseLimits({ idleShutdownMs: 1_000 }), spawnSlot);

      yield* pool.run("zip", 64, () => Effect.void);
      expect((yield* pool.snapshot).lanes.zip.activeSlots).toBe(1);

      yield* TestClock.adjust(Duration.millis(999));
      expect((yield* pool.snapshot).lanes.zip.activeSlots).toBe(1);

      yield* TestClock.adjust(Duration.millis(1));
      expect((yield* pool.snapshot).lanes.zip.activeSlots).toBe(0);
      expect(spawned[0]?.shutDown).toBe(true);

      const nextId = yield* pool.run("zip", 64, (handle) => Effect.succeed(handle.id));
      expect(nextId).toBe(2);
      expect((yield* pool.snapshot).lanes.zip.activeSlots).toBe(1);
    }),
  ),
);
