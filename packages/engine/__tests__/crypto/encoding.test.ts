import { describe, expect, it } from "@effect/vitest";
import { Effect, Result } from "effect";
import { CryptoErrorCodeValue, CryptoOperationValue } from "../../src/crypto/config";
import { aesCbcDecrypt } from "../../src/crypto/primitives/aes";
import { tripleDesCbcDecrypt } from "../../src/crypto/primitives/des";
import { removePkcs7Padding } from "../../src/crypto/primitives/padding";
import { rc2CbcDecrypt } from "../../src/crypto/primitives/rc2";
import { sha256, sha256Iterate } from "../../src/crypto/primitives/sha256";

describe("crypto encoding hardening", () => {
  it.effect("removes valid PKCS#7 padding and rejects malformed padded payloads", () =>
    Effect.gen(function* () {
      const valid = [
        {
          data: Uint8Array.of(0x41, 0x42, 0x43, 0x44, 0x45, 0x46, 0x02, 0x02),
          blockSize: 8,
          expected: [0x41, 0x42, 0x43, 0x44, 0x45, 0x46],
        },
        { data: new Uint8Array(16).fill(16), blockSize: 16, expected: [] },
      ];
      const malformed = [
        { data: new Uint8Array(), blockSize: 16 },
        { data: Uint8Array.of(0x41, 0x01, 0x02), blockSize: 8 },
      ];

      for (const { data, blockSize, expected } of valid) {
        const unpadded = yield* removePkcs7Padding(data, blockSize);
        expect(Array.from(unpadded)).toEqual(expected);
      }
      for (const { data, blockSize } of malformed) {
        const result = yield* Effect.result(removePkcs7Padding(data, blockSize));
        expect(Result.isFailure(result)).toBe(true);
        if (Result.isFailure(result)) {
          expect(result.failure.code).toBe(CryptoErrorCodeValue.cipherError);
        }
      }
    }),
  );

  it.effect("rejects empty CBC ciphertext for every PKCS#7 decryptor", () =>
    Effect.gen(function* () {
      const decryptors = [
        aesCbcDecrypt(new Uint8Array(16), new Uint8Array(16), new Uint8Array()),
        tripleDesCbcDecrypt(new Uint8Array(24), new Uint8Array(8), new Uint8Array()),
        rc2CbcDecrypt(new Uint8Array(16), 128, new Uint8Array(8), new Uint8Array()),
      ];

      for (const decryptor of decryptors) {
        const result = yield* Effect.result(decryptor);
        expect(Result.isFailure(result)).toBe(true);
        if (Result.isFailure(result)) {
          expect(result.failure.code).toBe(CryptoErrorCodeValue.cipherError);
        }
      }
    }),
  );
  it.effect("rejects RC2 effective bits outside the integer 1..1024 range", () =>
    Effect.gen(function* () {
      for (const effectiveBits of [0, 1.5, 1025, Number.NaN, Number.POSITIVE_INFINITY]) {
        const result = yield* Effect.result(
          rc2CbcDecrypt(new Uint8Array(16), effectiveBits, new Uint8Array(8), new Uint8Array(8)),
        );
        expect(Result.isFailure(result)).toBe(true);
        if (Result.isFailure(result)) {
          expect(result.failure.code).toBe(CryptoErrorCodeValue.cipherError);
          expect(result.failure.operation).toBe(CryptoOperationValue.cipherRc2);
        }
      }
    }),
  );

  it.effect("iterates SHA-256 over digests like repeated hashing", () =>
    Effect.sync(() => {
      let expected = sha256(Uint8Array.from({ length: 77 }, (_, index) => index));
      const first = expected;
      for (const count of [0, 1, 2, 1023]) {
        let repeated = first;
        for (let index = 0; index < count; index++) repeated = sha256(repeated);
        expected = repeated;
        expect(sha256Iterate(first, count)).toEqual(expected);
      }
    }),
  );

  it.effect("decrypts AES-128, AES-192 and AES-256 CBC with WebCrypto and JavaScript", () =>
    Effect.gen(function* () {
      for (const length of [16, 24, 32]) {
        const key = Uint8Array.from({ length }, (_, index) => index + 1);
        const iv = Uint8Array.from({ length: 16 }, (_, index) => 255 - index);
        const plaintext = Uint8Array.from({ length: 45 }, (_, index) => index * 3);
        const encrypted = new Uint8Array(
          yield* Effect.promise(async () =>
            crypto.subtle.encrypt(
              { name: "AES-CBC", iv },
              await crypto.subtle.importKey("raw", key, "AES-CBC", false, ["encrypt"]),
              plaintext,
            ),
          ),
        );
        expect(yield* aesCbcDecrypt(key, iv, encrypted)).toEqual(plaintext);
        const corrupted = encrypted.slice();
        corrupted.set([(corrupted.at(-1) ?? 0) ^ 1], corrupted.length - 1);
        const failure = yield* Effect.flip(aesCbcDecrypt(key, iv, corrupted));
        expect(failure.code).toBe(CryptoErrorCodeValue.cipherError);
      }
    }),
  );
});
