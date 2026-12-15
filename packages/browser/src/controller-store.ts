import { Effect, Option, Queue, Stream } from "effect";
import type { Cause } from "effect";

export const createControllerStore = <State>(initial: State) => {
  let state = initial;
  let closed = false;
  const listeners = new Set<(value: State) => void>();
  const notify = Option.liftThrowable((listener: (value: State) => void, value: State) =>
    listener(value),
  );
  const streams = new Set<Queue.Queue<State, Cause.Done>>();
  const getState = () => state;
  const set = (value: State) => {
    state = value;
    for (const queue of streams) Queue.offerUnsafe(queue, value);
    for (const listener of Array.from(listeners)) notify(listener, value);
  };
  const subscribe = (listener: (value: State) => void) => {
    if (closed) return () => {};
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };
  const changes = Stream.callback<State>((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        Queue.offerUnsafe(queue, state);
        if (closed) Queue.endUnsafe(queue);
        else streams.add(queue);
      }),
      () => Effect.sync(() => streams.delete(queue)),
    ),
  );
  return {
    getState,
    subscribe,
    set,
    changes,
    close: () => {
      closed = true;
      listeners.clear();
      for (const queue of streams) Queue.endUnsafe(queue);
      streams.clear();
      return Promise.resolve();
    },
  };
};
