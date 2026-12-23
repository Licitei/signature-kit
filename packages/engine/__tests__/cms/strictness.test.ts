import { expect, layer } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { Digest, Signature } from "effect/crypto";
import { readFile } from "node:fs/promises";
import { verifySignedData } from "../../src/cms/verify.js";
import { webCryptoLayer } from "../../src/engine.js";
import { Codecs } from "../../src/wasm/codecs.js";
import { codecsTestLayer } from "../fixtures/codecs.js";

const manifest = new URL(
  "../../../../crates/cms/tests/fixtures/strictness/cases.manifest",
  import.meta.url,
);

const bytes = (hex: string) => new Uint8Array(Buffer.from(hex, "hex"));

layer(Layer.merge(codecsTestLayer, webCryptoLayer))((it) => {
  it.effect("matches the CMS strictness manifest", () =>
    Effect.gen(function* () {
      const rows = (yield* Effect.promise(() => readFile(manifest, "utf8")))
        .trim()
        .split("\n")
        .map((row) => row.split(" "));
      const setting = (name: string) => rows.find(([kind]) => kind === name)?.[1] ?? "";
      const content = bytes(setting("content"));
      const trustedRoots = [bytes(setting("root"))];
      const at = new Date(Number(setting("at")) * 1000);
      const services = {
        codecs: yield* Codecs,
        digest: yield* Digest.Digest,
        signature: yield* Signature.Signature,
      };
      const cases = rows.filter(([kind]) => kind === "case");
      const found = yield* Effect.forEach(cases, ([, name, cms = ""]) =>
        verifySignedData({ cms: bytes(cms), content, trustedRoots, at }, false, services).pipe(
          Effect.match({
            onSuccess: ({ result }) =>
              result.valid ? (result.chainValid ? "trusted" : "valid") : "invalid",
            onFailure: (error) => error.code,
          }),
          Effect.map((verdict) => `${name} ${verdict}`),
        ),
      );
      expect(cases.length).toBeGreaterThan(40);
      expect(found).toEqual(cases.map(([, name, , verdict]) => `${name} ${verdict}`));
    }),
  );
});
