import { expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { FetchHttpClient } from "effect/http";
import { readFile } from "node:fs/promises";
import { describe } from "vitest";
import { Document, Page, Text } from "../../dist/compose.js";
import { createFontFamily } from "../../dist/fonts.js";
import { createFontFamily as createFontFamilyPromise } from "../../dist/promise.js";
import { composePdfNode, loadPdfCoreNode } from "../../dist/wasm/node.js";
import { localHttpServer } from "../../../../tooling/testing/local-http.js";

const font = (name: string) =>
  readFile(new URL(`../../dist/wasm/${name}`, import.meta.url)).then(
    (buffer) => new Uint8Array(buffer),
  );

describe("createFontFamily", () => {
  it.live("shares concurrent loads and keeps successful faces", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const regular = yield* Effect.promise(() => font("Geist-Regular.ttf"));
        const bold = yield* Effect.promise(() => font("Geist-Bold.ttf"));
        const server = yield* localHttpServer(async (request) => {
          await new Promise((resolve) => setTimeout(resolve, 20));
          return {
            status: 200,
            body: request.pathname === "/bold.ttf" ? bold : regular,
          };
        });
        const family = yield* createFontFamily({
          family: "Marca Sans",
          faces: [
            { weight: 400, src: `${server.baseUrl}/regular.ttf` },
            { weight: 700, style: "normal", src: new URL("/bold.ttf", server.baseUrl) },
            { weight: 400, style: "italic", src: regular },
          ],
        });
        const [first, second] = yield* Effect.all([family.load, family.load], {
          concurrency: "unbounded",
        });
        expect(first).toBe(second);
        expect(yield* family.load).toBe(first);
        expect(server.requests.map(({ pathname }) => pathname).sort()).toEqual([
          "/bold.ttf",
          "/regular.ttf",
        ]);
        expect(first.map(({ family, weight, style }) => [family, weight, style])).toEqual([
          ["Marca Sans", 400, "normal"],
          ["Marca Sans", 700, "normal"],
          ["Marca Sans", 400, "italic"],
        ]);
        expect(first[1]?.bytes).toEqual(bold);
      }).pipe(Effect.provide(FetchHttpClient.layer)),
    ),
  );

  it.live("retries after a failed load instead of caching the failure", () =>
    Effect.gen(function* () {
      const regular = yield* Effect.promise(() => font("Geist-Regular.ttf"));
      let calls = 0;
      const family = yield* createFontFamily({
        family: "Instável",
        faces: [
          {
            weight: 400,
            src: () => {
              calls += 1;
              return calls === 1 ? Promise.reject(new Error("offline")) : Promise.resolve(regular);
            },
          },
        ],
      });
      const failure = yield* Effect.flip(family.load);
      expect(failure).toMatchObject({ _tag: "ComposeError", code: "assetLoadFailed" });
      const fonts = yield* family.load;
      expect(fonts).toHaveLength(1);
      yield* family.load;
      expect(calls).toBe(2);
    }).pipe(Effect.provide(FetchHttpClient.layer)),
  );

  it("loads through the Promise API and embeds the faces in a composed PDF", async () => {
    const regular = await font("Geist-Regular.ttf");
    let calls = 0;
    const family = createFontFamilyPromise({
      family: "Marca Promise",
      faces: [
        {
          weight: 400,
          src: async () => {
            calls += 1;
            if (calls === 1) return Promise.reject(new Error("first try fails"));
            return regular;
          },
        },
      ],
    });
    expect(family.family).toBe("Marca Promise");
    await expect(family.load()).rejects.toMatchObject({ code: "assetLoadFailed" });
    const [loaded, again] = await Promise.all([family.load(), family.load()]);
    expect(loaded).toBe(again);
    expect(calls).toBe(2);
    const pdf = await composePdfNode(
      Document(Page([Text("Fonte da marca", { family: "Marca Promise" })])),
      { fonts: [...loaded] },
    );
    const core = await loadPdfCoreNode();
    expect((await core.text(pdf))[0]).toContain("Fonte da marca");
  });
});
