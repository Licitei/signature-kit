import { Effect } from "effect";
import type { Arith, Bool, Context, Model } from "z3-solver";

export type Algebra<N, B> = {
  readonly num: (value: number) => N;
  readonly add: (left: N, right: N) => N;
  readonly sub: (left: N, right: N) => N;
  readonly mul: (left: N, right: N) => N;
  readonly div: (left: N, right: N) => N;
  readonly neg: (value: N) => N;
  readonly min: (left: N, right: N) => N;
  readonly max: (left: N, right: N) => N;
  readonly ite: (condition: B, onTrue: N, onFalse: N) => N;
  readonly lt: (left: N, right: N) => B;
  readonly le: (left: N, right: N) => B;
  readonly eq: (left: N, right: N) => B;
  readonly and: (...conditions: ReadonlyArray<B>) => B;
  readonly or: (...conditions: ReadonlyArray<B>) => B;
  readonly not: (condition: B) => B;
};

export const numbers: Algebra<number, boolean> = {
  num: (value) => value,
  add: (left, right) => left + right,
  sub: (left, right) => left - right,
  mul: (left, right) => left * right,
  div: (left, right) => left / right,
  neg: (value) => -value,
  min: (left, right) => Math.min(left, right),
  max: (left, right) => Math.max(left, right),
  ite: (condition, onTrue, onFalse) => (condition ? onTrue : onFalse),
  lt: (left, right) => left < right,
  le: (left, right) => left <= right,
  eq: (left, right) => left === right,
  and: (...conditions) => conditions.every(Boolean),
  or: (...conditions) => conditions.some(Boolean),
  not: (condition) => !condition,
};

export type Z3 = Context<"formal">;
export type Real = Arith<"formal">;
export type Truth = Bool<"formal">;

export const exactRational = (value: number) => {
  let numerator = value;
  let denominator = 1n;
  while (Number.isFinite(numerator) && !Number.isInteger(numerator)) {
    numerator *= 2;
    denominator *= 2n;
  }
  return { numerator: BigInt(numerator), denominator };
};

export const reals = (z3: Z3): Algebra<Real, Truth> => {
  const pick = (condition: Truth, onTrue: Real, onFalse: Real): Real => {
    const chosen = z3.If(condition, onTrue, onFalse);
    return z3.isArith(chosen) ? chosen : onTrue;
  };
  return {
    num: (value) => z3.Real.val(exactRational(value)),
    add: (left, right) => left.add(right),
    sub: (left, right) => left.sub(right),
    mul: (left, right) => left.mul(right),
    div: (left, right) => left.div(right),
    neg: (value) => value.neg(),
    min: (left, right) => pick(left.le(right), left, right),
    max: (left, right) => pick(left.ge(right), left, right),
    ite: pick,
    lt: (left, right) => left.lt(right),
    le: (left, right) => left.le(right),
    eq: (left, right) => left.eq(right),
    and: (...conditions) => z3.And(...conditions),
    or: (...conditions) => z3.Or(...conditions),
    not: (condition) => z3.Not(condition),
  };
};

export const modelNumber = (model: Model<"formal">, term: Real): number => {
  const text = model.eval(term, true).sexpr();
  const [numerator = Number.NaN, denominator = 1] = (text.match(/\d+(?:\.\d+)?/gu) ?? []).map(
    Number,
  );
  const sign = (text.match(/\(-/gu)?.length ?? 0) % 2 === 1 ? -1 : 1;
  return (sign * numerator) / denominator;
};

export type Verdict =
  | { readonly _tag: "proved" }
  | { readonly _tag: "counterexample"; readonly values: Readonly<Record<string, number>> }
  | { readonly _tag: "unknown" };

export const prove = Effect.fn("formal.prove")(function* (
  z3: Z3,
  variables: Readonly<Record<string, Real>>,
  hypotheses: ReadonlyArray<Truth>,
  claim: Truth,
) {
  const solver = new z3.Solver();
  solver.set("timeout", 60_000);
  solver.add(...hypotheses, z3.Not(claim));
  const result = yield* Effect.promise(() => solver.check());
  if (result === "unsat") {
    const verdict: Verdict = { _tag: "proved" };
    return verdict;
  }
  if (result === "unknown") {
    const verdict: Verdict = { _tag: "unknown" };
    return verdict;
  }
  const model = solver.model();
  const verdict: Verdict = {
    _tag: "counterexample",
    values: Object.fromEntries(
      Object.entries(variables).map(([name, term]) => [name, modelNumber(model, term)]),
    ),
  };
  return verdict;
});

export const witness = Effect.fn("formal.witness")(function* (
  z3: Z3,
  variables: Readonly<Record<string, Real>>,
  constraints: ReadonlyArray<Truth>,
) {
  const solver = new z3.Solver();
  solver.set("timeout", 60_000);
  solver.add(...constraints);
  const result = yield* Effect.promise(() => solver.check());
  if (result !== "sat") return undefined;
  const model = solver.model();
  return Object.fromEntries(
    Object.entries(variables).map(([name, term]) => [name, modelNumber(model, term)]),
  );
});
