import { expect, it } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { Digest } from "effect/crypto";
import { readFile } from "node:fs/promises";
import { compose, Document, Page, Text } from "../../dist/compose.js";
import { composeModuleLayer } from "../../dist/wasm/compose.js";
import { Codecs, codecsModuleLayer } from "../../dist/wasm/codecs.js";

it.effect("runs precompiled composition and codec modules with caller-supplied fonts", () =>
  Effect.gen(function* () {
    const load = (file: string) => readFile(new URL("../../dist/wasm/" + file, import.meta.url));
    const [module, codecs, font] = yield* Effect.promise(() =>
      Promise.all([
        load("compose.wasm").then((bytes) => WebAssembly.compile(bytes)),
        load("codecs.wasm").then((bytes) => WebAssembly.compile(bytes)),
        load("IBMPlexSans-Regular.ttf"),
      ]),
    );
    const runtime = Layer.merge(codecsModuleLayer(codecs), composeModuleLayer(module)).pipe(
      Layer.provide(Digest.layerWebCrypto),
    );
    yield* Effect.gen(function* () {
      const service = yield* Codecs;
      yield* service.load;
      expect(yield* service.module).toBe(codecs);
      const pdf = yield* compose(Document(Page([Text("At the edge")])), {
        fonts: [{ family: "Plex Sans", weight: 400, style: "normal", bytes: font }],
      });
      expect(new TextDecoder().decode(pdf.subarray(0, 5))).toBe("%PDF-");
    }).pipe(Effect.provide(runtime));
  }),
);
