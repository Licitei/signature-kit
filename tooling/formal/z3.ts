import { Effect } from "effect";
import { init, killThreads } from "z3-solver";

export const z3Context = Effect.acquireRelease(
  Effect.promise(() => init()),
  (api) => Effect.promise(() => killThreads(api.em)),
).pipe(Effect.map((api) => api.Context("formal")));
