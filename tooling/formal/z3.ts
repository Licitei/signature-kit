import { Effect, type Scope } from "effect";
import { init, killThreads } from "z3-solver";
import type { Model } from "z3-solver";
import type { Real, Truth, Z3 } from "./arith.js";

export const z3Context = Effect.acquireRelease(
  Effect.promise(() => init()),
  (api) => Effect.promise(() => killThreads(api.em)),
).pipe(Effect.map((api) => api.Context("formal")));

const modelValues = (
  model: Model<"formal">,
  variables: Readonly<Record<string, Real>>,
): Record<string, number> =>
  Object.fromEntries(
    Object.entries(variables).map(([name, term]) => {
      const value = model.eval(term, true);
      if (term.ctx.isIntVal(value)) return [name, Number(value.value())];
      if (term.ctx.isRealVal(value)) return [name, value.asNumber()];
      throw new Error(`Expected a rational or integer Z3 numeral for ${name}`);
    }),
  );

const solve = Effect.fn("formal.solve")(function* (z3: Z3, constraints: ReadonlyArray<Truth>) {
  const solver = yield* Effect.acquireRelease(
    Effect.sync(() => new z3.Solver()),
    (solver) => Effect.sync(() => solver.release()),
  );
  solver.set("timeout", 60_000);
  solver.add(...constraints);
  const result = yield* Effect.promise(() => solver.check());
  if (result === "unknown")
    return yield* Effect.die(`Z3 returned unknown: ${solver.reasonUnknown()}`);
  return result === "sat" ? solver : undefined;
});

const satisfiable = Effect.fn("formal.satisfiable")(function* (
  z3: Z3,
  constraints: ReadonlyArray<Truth>,
) {
  const solver = yield* solve(z3, constraints);
  if (solver === undefined) return yield* Effect.die("Unsatisfiable Z3 hypotheses");
  return solver;
});

export type Verdict =
  | { readonly _tag: "proved" }
  | { readonly _tag: "counterexample"; readonly values: Readonly<Record<string, number>> };

export const prove = Effect.fn("formal.prove")(function* (
  z3: Z3,
  variables: Readonly<Record<string, Real>>,
  hypotheses: ReadonlyArray<Truth>,
  claim: Truth,
): Effect.fn.Return<Verdict, never, Scope.Scope> {
  yield* satisfiable(z3, hypotheses);
  const solver = yield* solve(z3, [...hypotheses, z3.Not(claim)]);
  if (solver === undefined) return { _tag: "proved" };
  return { _tag: "counterexample", values: modelValues(solver.model(), variables) };
});

export const witness = Effect.fn("formal.witness")(function* (
  z3: Z3,
  variables: Readonly<Record<string, Real>>,
  constraints: ReadonlyArray<Truth>,
) {
  const solver = yield* satisfiable(z3, constraints);
  return modelValues(solver.model(), variables);
});
