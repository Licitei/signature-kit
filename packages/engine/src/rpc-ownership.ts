import { Effect, Exit, Scope } from "effect";
import type { Handle, LocalError, RevisionRef } from "./contracts/signing.js";
import type { Documents } from "./documents.js";

export const releaseOnInterrupt = <A, E, R, R2>(
  create: Effect.Effect<A, E, R>,
  release: (value: A) => Effect.Effect<unknown, LocalError, R2>,
): Effect.Effect<A, E, R | R2> =>
  Effect.uninterruptibleMask((restore) =>
    Effect.flatMap(create, (value) =>
      restore(Effect.void).pipe(
        Effect.as(value),
        Effect.onInterrupt(() => Effect.ignore(release(value))),
      ),
    ),
  );

const rollbackOnInterrupt = <A, E, R>(
  create: (rollback: Scope.Scope) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  Effect.uninterruptibleMask((restore) =>
    Effect.flatMap(Scope.make(), (rollback) =>
      restore(create(rollback)).pipe(
        Effect.flatMap((value) => restore(Effect.void).pipe(Effect.as(value))),
        Effect.onExit((exit) => (Exit.isSuccess(exit) ? Effect.void : Scope.close(rollback, exit))),
      ),
    ),
  );

export const withRollback = <A, E, R>(
  rollback: Scope.Scope | undefined,
  create: (rollback: Scope.Scope) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  rollback === undefined ? rollbackOnInterrupt(create) : create(rollback);

export const releaseCreated =
  (documents: Documents["Service"], input: Handle | undefined) =>
  ({ handle }: RevisionRef) =>
    handle === input ? Effect.void : documents.release(handle);
