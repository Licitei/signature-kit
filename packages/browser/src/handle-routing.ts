import { Duration, Effect, Exit, Scope, ScopedCache } from "effect";
import { LocalError } from "@signature-kit/engine/rpc";
import type { Handle, RevisionRef } from "@signature-kit/engine/rpc";
import type { WorkerSession } from "./worker-session.js";

const recreations = [0, 1, 2];

export const makeHandleRouting = Effect.fnUntraced(function* (
  tools: WorkerSession,
  signer: WorkerSession,
) {
  const owner = (handle: Handle) =>
    signer === tools
      ? Effect.succeed(tools)
      : Effect.map(signer.owns(handle), (owned) => (owned ? signer : tools));
  const copies = yield* ScopedCache.makeWith<Handle, RevisionRef, LocalError>({
    capacity: Infinity,
    timeToLive: (exit) => (Exit.isSuccess(exit) ? Duration.infinity : Duration.zero),
    lookup: Effect.fn(function* (handle: Handle) {
      const source = yield* owner(handle);
      const destination = source === tools ? signer : tools;
      const bytes = yield* source.call("heavy", (rpc) => rpc.DocumentsExport({ handle }), {
        handles: [handle],
      });
      return yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const rollback = yield* Scope.make();
          const revision = yield* restore(
            destination.call("heavy", (rpc) => rpc.DocumentsOpen({ bytes }), {
              orphan: (rpc, late) => rpc.DocumentsRelease({ handle: late.handle }),
              rollback,
            }),
          ).pipe(Effect.onError((cause) => Scope.close(rollback, Exit.failCause(cause))));
          yield* Effect.addFinalizer(() =>
            Effect.flatMap(destination.owns(revision.handle), (live) =>
              live
                ? destination
                    .call("control", (rpc) => rpc.DocumentsRelease({ handle: revision.handle }), {
                      handles: [revision.handle],
                    })
                    .pipe(Effect.ignore)
                : Effect.void,
            ),
          );
          return revision;
        }),
      );
    }),
  });
  const localHandle = Effect.fnUntraced(function* (target: WorkerSession, handle: Handle) {
    const source = yield* owner(handle);
    if (target === source) return handle;
    if (!(yield* source.owns(handle))) {
      yield* ScopedCache.invalidate(copies, handle);
      return yield* new LocalError({ code: "staleHandle" });
    }
    for (const _ of recreations) {
      const copy = yield* ScopedCache.get(copies, handle);
      if (yield* target.owns(copy.handle)) return copy.handle;
      yield* ScopedCache.invalidateWhen(copies, handle, (current) => current === copy);
    }
    return yield* new LocalError({ code: "workerUnavailable", workerReason: "WorkerReceiveError" });
  });
  const localRevision = (target: WorkerSession, revision: RevisionRef) =>
    localHandle(target, revision.handle).pipe(
      Effect.map((handle) => ({ handle, byteLength: revision.byteLength })),
    );
  return {
    owner,
    localHandle,
    localRevision,
    forgetCopy: (handle: Handle) => ScopedCache.invalidate(copies, handle),
  };
});
