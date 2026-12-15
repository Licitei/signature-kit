import { Effect, Exit, Scope, Stream, type ManagedRuntime } from "effect";

export const scoped = <R, ER>(runtime: ManagedRuntime.ManagedRuntime<R, ER>) => {
  const scope = Scope.makeUnsafe();
  return {
    run: <A, E>(effect: Effect.Effect<A, E, R | Scope.Scope>) =>
      runtime.runPromise(Scope.provide(effect, scope)),
    close: () => runtime.runPromise(Scope.close(scope, Exit.void)),
    [Symbol.asyncDispose]: () => runtime.runPromise(Scope.close(scope, Exit.void)),
  };
};

export const lease = async <R, ER, A extends object, E>(
  runtime: ManagedRuntime.ManagedRuntime<R, ER>,
  effect: Effect.Effect<A, E, R | Scope.Scope>,
) => {
  const owner = scoped(runtime);
  const value = await owner.run(effect).catch(async (error: unknown) => {
    await owner.close();
    return Promise.reject(error);
  });
  return { ...value, release: owner.close };
};

export const observe = <R, ER, A>(
  runtime: ManagedRuntime.ManagedRuntime<R, ER>,
  changes: Stream.Stream<A>,
) => {
  const values: A[] = [];
  runtime.runFork(Stream.runForEach(changes, (value) => Effect.sync(() => values.push(value))));
  return values;
};

export const runIn =
  <R, ER>(runtime: ManagedRuntime.ManagedRuntime<R, ER>) =>
  <A, E>(effect: Effect.Effect<A, E, R | Scope.Scope>) =>
    runtime.runPromise(Scope.provide(effect, runtime.scope));
