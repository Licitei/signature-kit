import { it } from "@effect/vitest";
import { Cause, Deferred, Effect, Exit, Fiber } from "effect";
import * as TestClock from "effect/testing/TestClock";
import { expect } from "vitest";
import { phase } from "./phase.js";

it.effect(
  "fails a phase at its deadline while its work is stuck in an uninterruptible acquire",
  () =>
    Effect.gen(function* () {
      const released = yield* Deferred.make<void>();
      const stuck = Effect.scoped(
        Effect.acquireRelease(Effect.never, () => Deferred.succeed(released, undefined)),
      );
      const fiber = yield* stuck.pipe(
        phase("network block", "30 seconds"),
        Effect.exit,
        Effect.forkChild,
      );
      yield* TestClock.adjust("29 seconds");
      expect(fiber.pollUnsafe()).toBeUndefined();
      yield* TestClock.adjust("1 second");
      const exit = yield* Fiber.join(fiber);
      expect(Exit.isFailure(exit) && Cause.pretty(exit.cause)).toContain(
        'Phase "network block" exceeded 30s',
      );
      expect(yield* Deferred.isDone(released)).toBe(false);
    }),
);

it.effect("returns the phase result and interrupts nothing when work finishes in time", () =>
  Effect.gen(function* () {
    const fiber = yield* Effect.sleep("10 seconds").pipe(
      Effect.as("done"),
      phase("warm", "30 seconds"),
      Effect.forkChild,
    );
    yield* TestClock.adjust("10 seconds");
    expect(yield* Fiber.join(fiber)).toBe("done");
  }),
);

it.effect("interrupts interruptible work after the deadline", () =>
  Effect.gen(function* () {
    const interrupted = yield* Deferred.make<void>();
    const fiber = yield* Effect.never.pipe(
      Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
      phase("batch", "5 seconds"),
      Effect.exit,
      Effect.forkChild,
    );
    yield* TestClock.adjust("5 seconds");
    expect(Exit.isFailure(yield* Fiber.join(fiber))).toBe(true);
    yield* Deferred.await(interrupted);
  }),
);
