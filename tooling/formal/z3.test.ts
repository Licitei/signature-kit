import { expect, it } from "@effect/vitest";
import { Cause, Effect, Exit } from "effect";
import { prove, z3Context } from "./z3.js";

it.effect(
  "rejects contradictory hypotheses and preserves signed counterexamples",
  () =>
    Effect.gen(function* () {
      const z3 = yield* z3Context;
      const x = z3.Real.const("x");
      const n = z3.Int.const("n");
      const invalid = yield* Effect.exit(prove(z3, { x }, [x.gt(0), x.lt(0)], x.eq(0)));
      expect(Exit.isFailure(invalid) && Cause.pretty(invalid.cause)).toContain(
        "Unsatisfiable Z3 hypotheses",
      );
      expect(yield* prove(z3, { x, n }, [x.mul(4).eq(-3), n.eq(-2)], x.gt(0))).toEqual({
        _tag: "counterexample",
        values: { x: -0.75, n: -2 },
      });
    }).pipe(Effect.scoped),
  30_000,
);
