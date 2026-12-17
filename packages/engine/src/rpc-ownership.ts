import { Effect, Exit, Scope } from "effect";
import type { Cause } from "effect";
import type { Handle, LocalError, RevisionRef } from "./contracts/signing.js";
import type { Documents } from "./documents.js";

type Restore = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;

const handOver = <A, E, R>(
  restore: Restore,
  value: A,
  undo: (cause: Cause.Cause<never>) => Effect.Effect<A, E, R>,
  delivered?: () => void,
): Effect.Effect<A, E, R> =>
  restore(
    Effect.sync(() => {
      delivered?.();
      return value;
    }),
  ).pipe(Effect.catchCause(undo));

export const releaseOnInterrupt = <A, E, R, R2>(
  create: Effect.Effect<A, E, R>,
  release: (value: A) => Effect.Effect<unknown, LocalError, R2>,
): Effect.Effect<A, E, R | R2> =>
  Effect.uninterruptibleMask((restore) =>
    Effect.flatMap(create, (value) =>
      handOver(restore, value, (cause) =>
        Effect.andThen(Effect.ignore(release(value)), Effect.failCause(cause)),
      ),
    ),
  );

export const withRollback = <A, E, R>(
  rollback: Scope.Scope | undefined,
  create: (rollback: Scope.Scope) => Effect.Effect<A, E, R>,
  delivered?: () => void,
): Effect.Effect<A, E, R> =>
  rollback === undefined
    ? Effect.uninterruptibleMask((restore) =>
        Effect.flatMap(Scope.make(), (owned) => {
          const undo = <E2>(cause: Cause.Cause<E2>) =>
            Effect.andThen(Scope.close(owned, Exit.failCause(cause)), Effect.failCause(cause));
          return restore(create(owned)).pipe(
            Effect.catchCause(undo),
            Effect.flatMap((value) => handOver(restore, value, undo, delivered)),
          );
        }),
      )
    : create(rollback);

export const releaseCreated =
  (documents: Documents["Service"], input: Handle | undefined) =>
  ({ handle }: RevisionRef) =>
    handle === input ? Effect.void : documents.release(handle);
