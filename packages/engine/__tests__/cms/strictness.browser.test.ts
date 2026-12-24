import { codecsBrowserLayer } from "@signature-kit/engine/wasm/signing-browser";
import { webCryptoLayer } from "@signature-kit/engine/engine";
import { Effect, Layer } from "effect";
import { expect, it } from "vitest";
import manifest from "../../../../crates/cms/tests/fixtures/strictness/cases.manifest?raw";
import { strictnessVerdicts } from "./strictness-manifest.js";

it("matches the CMS strictness manifest in a browser", async () => {
  const { found, expected } = await Effect.runPromise(
    strictnessVerdicts(manifest).pipe(
      Effect.provide(Layer.merge(codecsBrowserLayer, webCryptoLayer)),
    ),
  );
  expect(expected.length).toBeGreaterThan(70);
  expect(found).toEqual(expected);
});
