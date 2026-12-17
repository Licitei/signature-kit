import { expect, it } from "@effect/vitest";
import { Effect, Exit, Stream } from "effect";
import { interruptAtYield } from "../interrupt-at-yield.js";

const steps = (reached: number[], from: number, count: number) =>
  Effect.forEach(
    Array.from({ length: count }, (_, index) => from + index),
    (step) => Effect.sync(() => reached.push(step)),
    { discard: true },
  );

const program = (reached: number[], masked: number) =>
  Effect.uninterruptibleMask((restore) =>
    steps(reached, 0, masked).pipe(
      Effect.andThen(restore(steps(reached, masked, 3))),
      Effect.andThen(steps(reached, masked + 3, masked)),
    ),
  );

const sweep = (masked: number) =>
  Stream.iterate(1, (point) => point + 1).pipe(
    Stream.mapEffect((point) =>
      Effect.gen(function* () {
        const reached: number[] = [];
        const { exit } = yield* interruptAtYield(program(reached, masked), point);
        return { interrupted: Exit.isFailure(exit), reached: reached.length };
      }),
    ),
    Stream.takeUntil(({ interrupted }) => !interrupted),
    Stream.runCollect,
  );

it.live("counts an uninterruptible region once and every interruptible step inside it", () =>
  Effect.gen(function* () {
    const short = yield* sweep(5);
    const long = yield* sweep(50);
    expect(long.length).toBe(short.length);
    expect(new Set(short.map(({ reached }) => reached))).toEqual(new Set([0, 5, 6, 7, 8, 13]));
    expect(new Set(long.map(({ reached }) => reached))).toEqual(new Set([0, 50, 51, 52, 53, 103]));
  }),
);
