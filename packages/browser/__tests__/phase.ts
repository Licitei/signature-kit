import { Duration, Effect, Exit, Fiber } from "effect";

export const phase =
  (name: string, deadline: Duration.Input) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
      const fiber = yield* Effect.forkDetach(effect);
      return yield* Fiber.join(fiber).pipe(
        Effect.timeoutOrElse({
          duration: deadline,
          orElse: () =>
            Effect.die(
              `Phase "${name}" exceeded ${Duration.format(Duration.fromInputUnsafe(deadline))}`,
            ),
        }),
        Effect.onExit((exit) =>
          Exit.isSuccess(exit) ? Effect.void : Effect.forkDetach(Fiber.interrupt(fiber)),
        ),
      );
    });
