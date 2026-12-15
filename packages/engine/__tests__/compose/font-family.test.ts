import { expect, it } from "@effect/vitest";
import { ManagedRuntime, Effect } from "effect";
import { FetchHttpClient } from "effect/http";
import { readFile } from "node:fs/promises";
import { afterAll, describe } from "vitest";
import { composeDocument, Document, Page, Text } from "../../dist/compose.js";
import { createFontFamily } from "../../dist/fonts.js";
import { nodeEngineLayer } from "../../dist/wasm/node.js";
import { PdfCore } from "../../dist/wasm/pdf-core.js";
import { localHttpServer } from "../../../../tooling/testing/local-http.js";

const runtime = ManagedRuntime.make(nodeEngineLayer);
afterAll(() => runtime.dispose());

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

  it("loads with a managed runtime and embeds the faces in a composed PDF", async () => {
    const regular = await font("Geist-Regular.ttf");
    let calls = 0;
    const family = await Effect.runPromise(
      createFontFamily({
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
      }).pipe(Effect.provide(FetchHttpClient.layer)),
    );
    expect(family.family).toBe("Marca Promise");
    await expect(runtime.runPromise(family.load)).rejects.toMatchObject({
      code: "assetLoadFailed",
    });
    const [loaded, again] = await Promise.all([
      runtime.runPromise(family.load),
      runtime.runPromise(family.load),
    ]);
    expect(loaded).toBe(again);
    expect(calls).toBe(2);
    const pdf = await runtime.runPromise(
      composeDocument(Document(Page([Text("Fonte da marca", { family: "Marca Promise" })])), {
        fonts: [...loaded],
      }),
    );
    const core = await runtime.runPromise(Effect.service(PdfCore));
    expect((await runtime.runPromise(core.text(pdf)))[0]).toContain("Fonte da marca");
  });
});
