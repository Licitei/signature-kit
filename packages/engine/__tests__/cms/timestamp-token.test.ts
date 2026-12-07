import { expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { Digest } from "effect/crypto";
import { readFile } from "node:fs/promises";
import { checkTimestampSha256Imprint } from "../../src/cms/timestamp-imprint.js";
import { verifyTimestampTokenImprint } from "../../src/cms/timestamp.js";
import { digestAlgorithm } from "../../src/crypto/config.js";

const verifyTimestampToken = (token: Uint8Array, data: Uint8Array, roots: Uint8Array[], at: Date) =>
  Digest.Digest.use((digest) =>
    verifyTimestampTokenImprint(
      token,
      (hash) => digest.digest(digestAlgorithm(hash), data),
      roots,
      at,
      digest,
    ),
  ).pipe(Effect.provide(Digest.layerWebCrypto));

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
    const genTime = yield* verifyTimestampToken(token, data, [root], horizon);
    expect(genTime.getUTCFullYear()).toBeGreaterThanOrEqual(2026);
    expect(yield* Effect.flip(verifyTimestampToken(token, data, [wrong], horizon))).toMatchObject({
      code: "cms.TIMESTAMP_ERROR",
    });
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
    yield* checkTimestampSha256Imprint(token, imprint);
    const mismatched = yield* Effect.flip(
      checkTimestampSha256Imprint(token, new Uint8Array(32)),
    ).pipe(Effect.map(({ code, reason }) => ({ code, reason })));
    expect(mismatched.code).toBe("cms.TIMESTAMP_ERROR");
    expect(mismatched.reason).toContain("does not match");
    const malformed = yield* Effect.flip(
      checkTimestampSha256Imprint(new Uint8Array([0x30, 0x00]), imprint),
    ).pipe(Effect.map(({ code }) => code));
    expect(malformed).toBe("cms.TIMESTAMP_ERROR");
  }),
);
