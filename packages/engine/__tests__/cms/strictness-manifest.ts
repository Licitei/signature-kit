import { Effect } from "effect";
import { Digest, Signature } from "effect/crypto";
import { verifySignedData } from "../../src/cms/verify.js";
import { Codecs } from "../../src/wasm/codecs.js";

const bytes = (hex: string) =>
  Uint8Array.from(hex.match(/../g) ?? [], (pair) => parseInt(pair, 16));

export const strictnessVerdicts = Effect.fnUntraced(function* (manifest: string) {
  const services = {
    codecs: yield* Codecs,
    digest: yield* Digest.Digest,
    signature: yield* Signature.Signature,
  };
  const rows = manifest
    .trim()
    .split("\n")
    .map((row) => row.split(" "));
  const setting = (name: string) => rows.find(([kind]) => kind === name)?.[1] ?? "";
  const content = bytes(setting("content"));
  const trustedRoots = [bytes(setting("root"))];
  const at = new Date(Number(setting("at")) * 1000);
  const cases = rows.filter(([kind]) => kind === "case");
  const found = yield* Effect.forEach(cases, ([, name, cms = ""]) =>
    verifySignedData({ cms: bytes(cms), content, trustedRoots, at }, undefined, services).pipe(
      Effect.match({
        onSuccess: ({ result: { valid, chainValid } }) =>
          valid ? (chainValid ? "trusted" : "valid") : "invalid",
        onFailure: ({ code }) => code,
      }),
      Effect.map((verdict) => `${name} ${verdict}`),
    ),
  );
  return { found, expected: cases.map(([, name, , verdict]) => `${name} ${verdict}`) };
});
