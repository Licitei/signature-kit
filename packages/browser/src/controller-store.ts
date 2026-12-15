import { Deferred, Effect, Exit, Layer, ManagedRuntime, Stream, SubscriptionRef } from "effect";

export const createControllerStore = <State>(initial: State) => {
  const runtime = ManagedRuntime.make(Layer.empty);
  const state = runtime.runSync(SubscriptionRef.make(initial));
  const closed = Deferred.makeUnsafe<void>();
  const listeners = new Set<(value: State) => void>();
  const getState = () => SubscriptionRef.getUnsafe(state);
  const set = (value: State) =>
    runtime.runSync(
      SubscriptionRef.set(state, value).pipe(
        Effect.andThen(
          Effect.forEach(
            Array.from(listeners),
            (listener) => Effect.sync(() => listener(value)).pipe(Effect.ignoreCause),
            { discard: true },
          ),
        ),
      ),
    );
  const subscribe = (listener: (value: State) => void) => {
    if (Deferred.isDoneUnsafe(closed)) return () => {};
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };
  return {
    runtime,
    getState,
    subscribe,
    set,
    changes: SubscriptionRef.changes(state).pipe(Stream.interruptWhen(Deferred.await(closed))),
    close: () => {
      Deferred.doneUnsafe(closed, Exit.void);
      listeners.clear();
      return runtime.dispose();
    },
  };
};
