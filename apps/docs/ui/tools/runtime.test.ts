import { resolveObjectURL } from "node:buffer";
import { Context, Effect, Exit, Layer, Option, Scope } from "effect";
import { describe, expect, it } from "vitest";
import { ChosenFiles, ObjectUrls } from "./runtime";

const buildIn = <A, E>(layer: Layer.Layer<A, E>, memoMap: Layer.MemoMap) =>
  Effect.gen(function* () {
    const scope = yield* Scope.make();
    const context = yield* Layer.buildWithMemoMap(layer, memoMap, scope);
    return { context, scope };
  });

describe("per-tool state", () => {
  it("gives each tool built from one environment its own chosen files", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const memoMap = yield* Layer.makeMemoMap;
        const badge = yield* buildIn(ChosenFiles.layer, memoMap);
        const letterhead = yield* buildIn(ChosenFiles.layer, memoMap);
        yield* Context.get(badge.context, ChosenFiles).put("logo", new File(["png"], "logo.png"));
        const leaked = yield* Context.get(letterhead.context, ChosenFiles).get("logo");
        expect(Option.isNone(leaked)).toBe(true);
        yield* Scope.close(badge.scope, Exit.void);
        yield* Scope.close(letterhead.scope, Exit.void);
      }),
    );
  });

  it("revokes a tool's object URLs when that tool closes, even while another one stays open", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const memoMap = yield* Layer.makeMemoMap;
        const badge = yield* buildIn(ObjectUrls.layer, memoMap);
        const letterhead = yield* buildIn(ObjectUrls.layer, memoMap);
        const url = yield* Context.get(badge.context, ObjectUrls).make(new Blob(["logo"]));
        expect(resolveObjectURL(url)).toBeDefined();
        yield* Scope.close(badge.scope, Exit.void);
        expect(resolveObjectURL(url)).toBeUndefined();
        yield* Scope.close(letterhead.scope, Exit.void);
      }),
    );
  });
});
