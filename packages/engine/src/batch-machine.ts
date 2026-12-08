import { Effect, Ref, Schema } from "effect";
import { LocalError } from "./rpc-signing.js";
import type { BatchState } from "./rpc-signing.js";

const BatchEventTag = Schema.Literals([
  "Review",
  "Confirm",
  "Drain",
  "Complete",
  "Cancel",
  "Fail",
  "Retry",
]);
type BatchEventTag = typeof BatchEventTag.Type;
type BatchEvent = { readonly _tag: BatchEventTag };

const transitions: {
  readonly [State in BatchState]: { readonly [Tag in BatchEventTag]?: BatchState };
} = {
  preparing: { Review: "reviewing", Fail: "failed" },
  reviewing: { Confirm: "confirming", Drain: "draining" },
  confirming: { Drain: "draining" },
  draining: { Complete: "completed", Cancel: "cancelled", Fail: "failed" },
  completed: { Retry: "confirming" },
  cancelled: {},
  failed: {},
};

export const startBatchMachine = Effect.map(Ref.make<BatchState>("preparing"), (state) =>
  Effect.fn(function* (event: BatchEvent) {
    const next = yield* Ref.modify(
      state,
      (current): readonly [BatchState | undefined, BatchState] => {
        const target = transitions[current][event._tag];
        return target === undefined ? [undefined, current] : [target, target];
      },
    );
    if (next === undefined) return yield* new LocalError({ code: "batchTransition" });
    return next;
  }),
);
