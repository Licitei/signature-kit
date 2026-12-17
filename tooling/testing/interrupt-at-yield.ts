import { Context, Effect, Fiber, Scheduler } from "effect";

export const interruptAtYield = <A, E, R>(effect: Effect.Effect<A, E, R>, interruptAt: number) =>
  Effect.gen(function* () {
    const context = yield* Effect.context<R>();
    const state: {
      fiber: Fiber.Fiber<A, E> | undefined;
      yielding: boolean;
      yields: number;
      pending: boolean;
    } = { fiber: undefined, yielding: false, yields: 0, pending: false };
    const queue: Array<() => void> = [];
    const drain = () => {
      for (const task of queue.splice(0)) task();
    };
    const scheduler: Scheduler.Scheduler = {
      executionMode: "async",
      shouldYield: (fiber) => {
        state.yielding = state.fiber === undefined || fiber === state.fiber;
        return state.yielding;
      },
      makeDispatcher: () => ({
        scheduleTask: (task) => {
          if (state.yielding) {
            state.yielding = false;
            state.yields += 1;
            if (state.yields === interruptAt) {
              if (state.fiber === undefined) state.pending = true;
              else state.fiber.interruptUnsafe();
            }
          }
          if (queue.push(task) === 1) queueMicrotask(drain);
        },
        flush: drain,
      }),
    };
    const fiber = Effect.runForkWith(Context.add(context, Scheduler.Scheduler, scheduler))(effect);
    state.fiber = fiber;
    if (state.pending) fiber.interruptUnsafe();
    return { exit: yield* Fiber.await(fiber), yields: state.yields };
  });
