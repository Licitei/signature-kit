import type { Arith, Bool, Context } from "z3-solver";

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
    if (!z3.isArith(chosen)) throw new Error("Expected an arithmetic Z3 If expression");
    return chosen;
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
