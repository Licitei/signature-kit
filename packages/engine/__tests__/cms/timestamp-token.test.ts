import { expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { Digest, Signature } from "effect/crypto";
import { readFile } from "node:fs/promises";
import { checkTimestampSha256Imprint } from "../../src/cms/timestamp-imprint.js";
import { readTimestampToken } from "../../src/cms/timestamp.js";
import { digestAlgorithm } from "../../src/crypto/config.js";
import { webCryptoLayer } from "../../src/engine.js";
import { Codecs } from "../../src/wasm/codecs.js";
import { codecsTestLayer } from "../fixtures/codecs.js";

const verifyTimestampToken = (token: Uint8Array, data: Uint8Array, roots: Uint8Array[], at: Date) =>
  Effect.gen(function* () {
    const digest = yield* Digest.Digest;
    const services = { codecs: yield* Codecs, signature: yield* Signature.Signature };
    return yield* readTimestampToken(
      token,
      (hash) => digest.digest(digestAlgorithm(hash), data),
      roots,
      [],
      at,
      services,
    );
  }).pipe(Effect.provide([webCryptoLayer, codecsTestLayer]));

const checkImprint = (token: Uint8Array, imprint: Uint8Array) =>
  Codecs.use((codecs) => checkTimestampSha256Imprint(token, imprint, codecs)).pipe(
    Effect.provide(codecsTestLayer),
  );

const fixture = (name: string) =>
  Effect.promise(
    async () =>
      new Uint8Array(
        await readFile(
          new URL(`../../../../tooling/testing/fixtures/validation/${name}.der`, import.meta.url),
        ),
      ),
  );

it.effect("verifies a standalone OpenSSL RFC 3161 token against explicit TSA roots", () =>
  Effect.gen(function* () {
    const [token, root, wrong] = yield* Effect.all([
      fixture("timestamp-token"),
      fixture("ca"),
      fixture("unrelated-root"),
    ]);
    const data = new TextEncoder().encode("SignatureKit timestamp fixture\n");
    const horizon = new Date("2040-01-01T00:00:00Z");
    const { genTime, path } = yield* verifyTimestampToken(token, data, [root], horizon);
    expect(path).toHaveLength(2);
    expect(genTime.getUTCFullYear()).toBeGreaterThanOrEqual(2026);
    expect(yield* verifyTimestampToken(token, data, [wrong], horizon)).toMatchObject({
      genTime,
      path: [],
    });
    const tampered = token.map((byte, index) => (index === token.length - 1 ? byte ^ 1 : byte));
    expect(yield* Effect.flip(verifyTimestampToken(tampered, data, [root], horizon))).toMatchObject(
      { code: "cms.TIMESTAMP_ERROR", reason: expect.stringContaining("signature") },
    );
    expect(
      yield* Effect.flip(verifyTimestampToken(token, new Uint8Array([1]), [root], horizon)),
    ).toMatchObject({ code: "cms.TIMESTAMP_ERROR", reason: expect.stringContaining("imprint") });
    expect(
      yield* Effect.flip(verifyTimestampToken(token, data, [root], new Date(0))),
    ).toMatchObject({ code: "cms.TIMESTAMP_ERROR" });
  }),
);

it.effect("checks the SHA-256 imprint inside a standalone RFC 3161 token", () =>
  Effect.gen(function* () {
    const token = yield* fixture("timestamp-token");
    const data = new TextEncoder().encode("SignatureKit timestamp fixture\n");
    const imprint = yield* Effect.promise(() => crypto.subtle.digest("SHA-256", data)).pipe(
      Effect.map((buffer) => new Uint8Array(buffer)),
    );
    yield* checkImprint(token, imprint);
    const mismatched = yield* Effect.flip(checkImprint(token, new Uint8Array(32))).pipe(
      Effect.map(({ code, reason }) => ({ code, reason })),
    );
    expect(mismatched.code).toBe("cms.TIMESTAMP_ERROR");
    expect(mismatched.reason).toContain("does not match");
    const malformed = yield* Effect.flip(checkImprint(new Uint8Array([0x30, 0x00]), imprint)).pipe(
      Effect.map(({ code }) => code),
    );
    expect(malformed).toBe("cms.TIMESTAMP_ERROR");
  }),
);
