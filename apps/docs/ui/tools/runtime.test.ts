import { resolveObjectURL } from "node:buffer";
import { Context, Effect, Exit, Layer, Option, Scope } from "effect";
import { describe, expect, it } from "vitest";
import { ChosenFiles, ObjectUrls } from "./runtime";

const buildTool = <A, E>(layer: Layer.Layer<A, E>, memoMap: Layer.MemoMap) =>
  Effect.gen(function* () {
    const scope = yield* Scope.fork(yield* Effect.scope);
    const context = yield* Layer.buildWithMemoMap(layer, memoMap, scope);
    return { context, scope };
  });

describe("per-tool state", () => {
  it("gives each tool built from one environment its own chosen files", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const memoMap = yield* Layer.makeMemoMap;
          const badge = yield* buildTool(ChosenFiles.layer, memoMap);
          const letterhead = yield* buildTool(ChosenFiles.layer, memoMap);
          yield* Context.get(badge.context, ChosenFiles).put("logo", new File(["png"], "logo.png"));
          const leaked = yield* Context.get(letterhead.context, ChosenFiles).get("logo");
          expect(Option.isNone(leaked)).toBe(true);
        }),
      ),
    );
  });

  it("revokes a tool's object URLs when that tool closes, even while another one stays open", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const memoMap = yield* Layer.makeMemoMap;
          const badge = yield* buildTool(ObjectUrls.layer, memoMap);
          yield* buildTool(ObjectUrls.layer, memoMap);
          const url = yield* Context.get(badge.context, ObjectUrls).make(new Blob(["logo"]));
          expect(resolveObjectURL(url)).toBeDefined();
          yield* Scope.close(badge.scope, Exit.void);
          expect(resolveObjectURL(url)).toBeUndefined();
        }),
      ),
    );
  });
});
