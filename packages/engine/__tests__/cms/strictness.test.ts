import { expect, layer } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { readFile } from "node:fs/promises";
import { webCryptoLayer } from "../../src/engine.js";
import { codecsTestLayer } from "../fixtures/codecs.js";
import { strictnessVerdicts } from "./strictness-manifest.js";

const manifest = new URL(
  "../../../../crates/cms/tests/fixtures/strictness/cases.manifest",
  import.meta.url,
);

layer(Layer.merge(codecsTestLayer, webCryptoLayer))((it) => {
  it.effect("matches the CMS strictness manifest", () =>
    Effect.gen(function* () {
      const text = yield* Effect.promise(() => readFile(manifest, "utf8"));
      const { found, expected } = yield* strictnessVerdicts(text);
      expect(expected.length).toBeGreaterThan(70);
      expect(found).toEqual(expected);
    }),
  );
});
