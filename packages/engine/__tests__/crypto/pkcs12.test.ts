import { expect, layer } from "@effect/vitest";
import { Effect, Redacted, Result } from "effect";
import { readSigningFixture } from "../../../../tooling/testing/fixtures";
import { parsePkcs12 } from "../../src/crypto/pkcs12";
import { Codecs } from "../../src/wasm/codecs";
import { codecsTestLayer } from "../fixtures/codecs.js";

const PASSWORD = Redacted.make("changeit");

layer(codecsTestLayer)("parsePkcs12 through the codecs module", (it) => {
  it.effect("opens the signing fixture into a certificate, chain and PKCS#8 key", () =>
    Effect.gen(function* () {
      const codecs = yield* Codecs;
      const parsed = yield* parsePkcs12(yield* readSigningFixture, PASSWORD, codecs);
      expect(parsed.certificate[0]).toBe(0x30);
      expect(parsed.privateKey[0]).toBe(0x30);
      expect(parsed.privateKey.byteLength).toBeGreaterThan(0);
    }),
  );

  it.effect("preserves wrong-password classification for authenticated files", () =>
    Effect.gen(function* () {
      const codecs = yield* Codecs;
      const outcome = yield* Effect.result(
        parsePkcs12(yield* readSigningFixture, Redacted.make("wrong-password"), codecs),
      );
      expect(Result.isFailure(outcome)).toBe(true);
      if (Result.isFailure(outcome)) {
        expect(outcome.failure).toMatchObject({
          _tag: "CryptoError",
          code: "crypto.WRONG_PASSWORD",
        });
        expect(JSON.stringify(outcome.failure)).not.toContain("wrong-password");
      }
    }),
  );

  it.effect("classifies malformed input as a typed CryptoError", () =>
    Effect.gen(function* () {
      const codecs = yield* Codecs;
      const truncated = (yield* readSigningFixture).subarray(0, 64);
      for (const input of [new Uint8Array(), Uint8Array.of(0x04, 0x00), truncated]) {
        const outcome = yield* Effect.result(parsePkcs12(input, PASSWORD, codecs));
        expect(Result.isFailure(outcome)).toBe(true);
        if (Result.isFailure(outcome)) {
          expect(outcome.failure._tag).toBe("CryptoError");
          expect(outcome.failure.code).toMatch(
            /^crypto\.(DECODE_ERROR|INVALID_FORMAT|CORRUPTED_FILE)$/,
          );
        }
      }
    }),
  );
});
