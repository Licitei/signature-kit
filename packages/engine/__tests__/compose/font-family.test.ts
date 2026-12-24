import { expect, it } from "@effect/vitest";
import { Deferred, Effect, Fiber, Layer, ManagedRuntime, MutableRef } from "effect";
import { FetchHttpClient } from "effect/http";
import { readFile } from "node:fs/promises";
import { afterAll, describe } from "vitest";
import {
  ComposeError,
  composeDocument,
  Document,
  Page,
  Rect,
  RunningHead,
  Text,
} from "../../dist/compose.js";
import {
  createFontFamily,
  fontsFor,
  httpResourceLoaderLayer,
  networkPolicyLayer,
} from "../../dist/fonts.js";
import { nodeEngineLayer, nodeResourceLoaderLayer } from "../../dist/wasm/node.js";
import { PdfCore } from "../../dist/wasm/pdf-core.js";
import { localHttpServer } from "../../../../tooling/testing/local-http.js";

const runtime = ManagedRuntime.make(nodeEngineLayer);
const localLoader = httpResourceLoaderLayer({ maxBytes: 4 * 1024 * 1024 }).pipe(
  Layer.provide([FetchHttpClient.layer, networkPolicyLayer({ allowPrivateHosts: true })]),
);
afterAll(() => runtime.dispose());

const font = (name: string) =>
  readFile(new URL(`../../dist/wasm/${name}`, import.meta.url)).then(
    (buffer) => new Uint8Array(buffer),
  );

describe("fontsFor", () => {
  it("loads the faces of running heads and of a theme family no text uses", async () => {
    const head = Document(
      Page([Text("Corpo")], {
        header: Text(["Capitulo ", RunningHead(1, { family: "Geist", fontWeight: 700 })]),
      }),
    );
    const blank = Document(Page([Rect({ width: 40, height: 40, background: "accent" })]));
    const theme = { fontFamily: "Plex Serif" };
    const faces = (fonts: ReadonlyArray<{ readonly family: string; readonly weight: number }>) =>
      fonts.map(({ family, weight }) => [family, weight]);
    expect(faces(await runtime.runPromise(fontsFor(head)))).toEqual([["Geist", 700]]);
    expect(faces(await runtime.runPromise(fontsFor(blank, { theme })))).toEqual([
      ["Plex Serif", 400],
    ]);
    expect(faces(await runtime.runPromise(fontsFor(blank)))).toEqual([]);
    for (const compose of [composeDocument(head), composeDocument(blank, { theme })])
      expect((await runtime.runPromise(compose)).byteLength).toBeGreaterThan(0);
  });
});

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
      }).pipe(Effect.provide(localLoader)),
    ),
  );

  it.effect("retries after a failed load instead of caching the failure", () =>
    Effect.gen(function* () {
      const regular = yield* Effect.promise(() => font("Geist-Regular.ttf"));
      const calls = MutableRef.make(0);
      const family = yield* createFontFamily({
        family: "Instável",
        faces: [
          {
            weight: 400,
            src: Effect.suspend(() =>
              MutableRef.incrementAndGet(calls) === 1
                ? Effect.fail(new ComposeError({ code: "assetLoadFailed", reason: "offline" }))
                : Effect.succeed(regular),
            ),
          },
        ],
      });
      const failure = yield* Effect.flip(family.load);
      expect(failure).toMatchObject({ _tag: "ComposeError", code: "assetLoadFailed" });
      const fonts = yield* family.load;
      expect(fonts).toHaveLength(1);
      yield* family.load;
      expect(MutableRef.get(calls)).toBe(2);
    }).pipe(Effect.provide(localLoader)),
  );

  it("loads with a managed runtime and embeds the faces in a composed PDF", async () => {
    const regular = await font("Geist-Regular.ttf");
    const calls = MutableRef.make(0);
    const family = await Effect.runPromise(
      createFontFamily({
        family: "Marca Effect",
        faces: [
          {
            weight: 400,
            src: Effect.suspend(() =>
              MutableRef.incrementAndGet(calls) === 1
                ? Effect.fail(new ComposeError({ code: "assetLoadFailed", reason: "first try" }))
                : Effect.succeed(regular),
            ),
          },
        ],
      }).pipe(Effect.provide(localLoader)),
    );
    expect(family.family).toBe("Marca Effect");
    await expect(runtime.runPromise(family.load)).rejects.toMatchObject({
      code: "assetLoadFailed",
    });
    const [loaded, again] = await Promise.all([
      runtime.runPromise(family.load),
      runtime.runPromise(family.load),
    ]);
    expect(loaded).toBe(again);
    expect(MutableRef.get(calls)).toBe(2);
    const pdf = await runtime.runPromise(
      composeDocument(Document(Page([Text("Fonte da marca", { family: "Marca Effect" })])), {
        fonts: [...loaded],
      }),
    );
    const core = await runtime.runPromise(Effect.service(PdfCore));
    expect((await runtime.runPromise(core.text(pdf)))[0]).toContain("Fonte da marca");
  });

  it.effect("loads local font files only through the Node resource loader", () =>
    Effect.gen(function* () {
      const regular = yield* Effect.promise(() => font("Geist-Regular.ttf"));
      const src = new URL("../../dist/wasm/Geist-Regular.ttf", import.meta.url);
      const definition = { family: "Arquivo Local", faces: [{ weight: 400, src }] };
      const denied = yield* createFontFamily(definition);
      expect(yield* Effect.flip(denied.load)).toMatchObject({ code: "assetLoadFailed" });
      const family = yield* createFontFamily(definition).pipe(
        Effect.provide(nodeResourceLoaderLayer),
      );
      const [face] = yield* family.load;
      expect(face?.bytes).toEqual(regular);
    }),
  );

  it.effect("retries after the only caller interrupts a load", () =>
    Effect.gen(function* () {
      const regular = yield* Effect.promise(() => font("Geist-Regular.ttf"));
      const started = yield* Deferred.make<void>();
      const calls = MutableRef.make(0);
      const family = yield* createFontFamily({
        family: "Interrompida",
        faces: [
          {
            weight: 400,
            src: Effect.suspend(() =>
              MutableRef.incrementAndGet(calls) === 1
                ? Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never))
                : Effect.succeed(regular),
            ),
          },
        ],
      });
      const first = yield* Effect.forkChild(family.load);
      yield* Deferred.await(started);
      yield* Fiber.interrupt(first);
      const [face] = yield* family.load;
      expect(face?.bytes).toEqual(regular);
      expect(MutableRef.get(calls)).toBe(2);
    }),
  );
});
