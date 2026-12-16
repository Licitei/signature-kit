import { Effect, Exit, Ref, Scope } from "effect";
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

export const rollbackOnInterrupt = <A, E, R>(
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

export const releaseCreated =
  (documents: Documents["Service"], input: Handle | undefined) =>
  ({ handle }: RevisionRef) =>
    handle === input ? Effect.void : documents.release(handle);

type Claim = {
  readonly inflight: number;
  readonly delivered: boolean;
  readonly orphan: Handle | undefined;
};

const unclaimed: Claim = { inflight: 0, delivered: false, orphan: undefined };

export const receiptOwnership = <K extends string, R2>(
  abandon: (group: K, orphan: Handle) => Effect.Effect<unknown, LocalError, R2>,
) =>
  Effect.map(Ref.make<ReadonlyMap<K, Claim>>(new Map()), (claims) => {
    const update = (group: K, change: (claim: Claim) => Claim) =>
      Ref.modify(claims, (current): readonly [Handle | undefined, ReadonlyMap<K, Claim>] => {
        const claim = change(current.get(group) ?? unclaimed);
        const next = new Map(current);
        if (claim.inflight > 0 || claim.delivered) next.set(group, claim);
        else next.delete(group);
        return [claim.inflight === 0 && !claim.delivered ? claim.orphan : undefined, next];
      });
    return {
      claim: <A, E, R>(
        group: K,
        create: Effect.Effect<A, E, R>,
        handle: (value: A) => Handle,
      ): Effect.Effect<A, E, R | R2> =>
        Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            yield* update(group, (claim) => ({ ...claim, inflight: claim.inflight + 1 }));
            const created = yield* Effect.exit(create);
            const delivered = Exit.isSuccess(created)
              ? yield* Effect.exit(restore(Effect.void))
              : Exit.void;
            const orphan = yield* update(group, (claim) => ({
              inflight: claim.inflight - 1,
              delivered: claim.delivered || (Exit.isSuccess(created) && Exit.isSuccess(delivered)),
              orphan: Exit.isSuccess(created) ? handle(created.value) : claim.orphan,
            }));
            if (orphan !== undefined) yield* Effect.ignore(abandon(group, orphan));
            if (Exit.isFailure(delivered)) return yield* Effect.failCause(delivered.cause);
            return yield* created;
          }),
        ),
      forget: (group: K) =>
        Ref.update(claims, (current) => {
          const next = new Map(current);
          next.delete(group);
          return next;
        }),
    };
  });
