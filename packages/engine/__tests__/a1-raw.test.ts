import { ecPfx } from "./fixtures/ec-pfx.js";
import { readFile } from "node:fs/promises";
import { expect, layer } from "@effect/vitest";
import {
  openA1RawSigner,
  openA1RawSignerFromBundle,
  RawA1Hash,
  readA1Certificate,
} from "@signature-kit/engine/a1-raw";
import { webCryptoLayer } from "@signature-kit/engine/engine";
import { Codecs } from "@signature-kit/engine/wasm/codecs";
import { Effect, Exit, Fiber, Layer, Redacted, Schema } from "effect";
import { createHash, verify, X509Certificate } from "node:crypto";
import { readSigningFixture } from "../../../tooling/testing/fixtures.js";
import { A1Hash } from "../src/a1-certificate.js";
import { codecsTestLayer } from "./fixtures/codecs.js";

const password = Redacted.make("changeit");
const content = new TextEncoder().encode("<SignedInfo/>");
layer(Layer.merge(webCryptoLayer, codecsTestLayer))("raw A1 signatures", (it) => {
  it.effect("rejects an oversized encoded PKCS#12 request as a typed limit failure", () =>
    Effect.gen(function* () {
      const codecs = yield* Codecs;
      const pfx = new Uint8Array(64 * 1024 * 1024);
      pfx[0] = 42;
      const failure = yield* Effect.flip(codecs.pkcs12(pfx, password));
      expect(failure.code).toBe("pdfCore.LIMIT_EXCEEDED");
      expect(pfx[0]).toBe(42);
    }),
  );
  it.effect("verifies RSA signatures independently across hashes while PAdES rejects SHA-1", () =>
    Effect.gen(function* () {
      const pfx = yield* readSigningFixture;
      const original = pfx.slice();
      const signer = yield* openA1RawSigner({ pfx, password });
      expect(pfx).toEqual(original);
      expect(signer.keyKind).toEqual({ kind: "rsa", bits: 2048 });
      expect(signer.profile.fingerprintSha256).toHaveLength(64);
      expect(Schema.is(A1Hash)("sha1")).toBe(false);
      const cert = new X509Certificate(signer.certificateDer);
      for (const hash of RawA1Hash.literals) {
        const signed = yield* signer.sign(content, hash);
        expect(verify(hash, content, cert.publicKey, signed)).toBe(true);
        expect(yield* signer.verify(content, signed, hash)).toBe(true);
        expect(yield* signer.verify(Uint8Array.of(1), signed, hash)).toBe(false);
      }
    }),
  );
  it.effect(
    "keeps caller-owned bundle bytes intact, enforces the hash list and rejects unrelated keys",
    () =>
      Effect.gen(function* () {
        const codecs = yield* Codecs;
        const opened = yield* codecs.pkcs12(yield* readSigningFixture, password);
        yield* Effect.gen(function* () {
          const fingerprint = () => createHash("sha256").update(opened.privateKey).digest("hex");
          const original = fingerprint();
          const bundle = {
            certificateDer: opened.certificate,
            privateKeyPkcs8Der: opened.privateKey,
            chainDer: opened.chain,
          };
          const signer = yield* openA1RawSignerFromBundle({
            ...bundle,
            hashes: ["sha256", "sha256"],
          });
          expect(fingerprint()).toBe(original);
          expect(signer.chainDer).toEqual(opened.chain);
          expect((yield* Effect.flip(signer.sign(content, "sha1"))).code).toBe("signFailed");
          const other = yield* Effect.promise(() =>
            readFile(new URL("../../../tooling/testing/fixtures/local/ecnpj.p12", import.meta.url)),
          );
          const different = yield* openA1RawSigner({ pfx: other, password, hashes: ["sha256"] });
          expect(
            (yield* Effect.flip(
              openA1RawSignerFromBundle({ ...bundle, certificateDer: different.certificateDer }),
            )).code,
          ).toBe("keyImportFailed");
          opened.privateKey.fill(0);
          const signed = yield* signer.sign(content, "sha256");
          expect(yield* signer.verify(content, signed, "sha256")).toBe(true);
        }).pipe(Effect.ensuring(Effect.sync(() => opened.privateKey.fill(0))));
      }),
  );
  it.effect("classifies wrong passwords without leaking them", () =>
    Effect.gen(function* () {
      const failure = yield* Effect.flip(
        openA1RawSigner({
          pfx: yield* readSigningFixture,
          password: Redacted.make("wrong-passphrase"),
        }),
      );
      expect(failure).toMatchObject({ _tag: "LocalError", code: "wrongPassword" });
      expect(JSON.stringify(failure)).not.toContain("wrong-passphrase");
    }),
  );
  it.effect("reads A1 certificates after rejected and interrupted openings", () =>
    Effect.gen(function* () {
      const pfx = yield* readSigningFixture;
      const original = pfx.slice();
      const expected = yield* readA1Certificate({ pfx, password });
      expect(expected).not.toHaveProperty("privateKey");
      for (const attempt of Array.from({ length: 8 }, (_, index) => index)) {
        const failure = yield* Effect.flip(
          readA1Certificate({ pfx, password: Redacted.make(`wrong-${attempt}`) }),
        );
        expect(failure).toMatchObject({ _tag: "LocalError", code: "wrongPassword" });
        const pending = yield* Effect.forkChild(readA1Certificate({ pfx, password }));
        yield* Effect.yieldNow;
        const exit = yield* Fiber.interrupt(pending).pipe(Effect.andThen(Fiber.await(pending)));
        expect(
          Exit.isSuccess(exit) ||
            (Exit.hasInterrupts(exit) && !Exit.hasFails(exit) && !Exit.hasDies(exit)),
        ).toBe(true);
      }
      expect(pfx).toEqual(original);
      expect(yield* readA1Certificate({ pfx, password })).toEqual(expected);
    }),
  );
  for (const { curve, namedCurve, hash, width } of [
    { curve: "prime256v1", namedCurve: "P-256", hash: "sha256", width: 64 },
    { curve: "secp384r1", namedCurve: "P-384", hash: "sha384", width: 96 },
  ] satisfies Array<{ curve: string; namedCurve: string; hash: RawA1Hash; width: number }>) {
    it.effect(`signs raw ${namedCurve} with ${hash} and rejects incompatible hashes`, () =>
      Effect.gen(function* () {
        const pfx = yield* ecPfx(curve);
        const signer = yield* openA1RawSigner({ pfx, password });
        expect(signer.keyKind).toEqual({ kind: "ecdsa", namedCurve });
        const signed = yield* signer.sign(content, hash);
        expect(signed.byteLength).toBe(width);
        expect(
          verify(
            hash,
            content,
            {
              key: new X509Certificate(signer.certificateDer).publicKey,
              dsaEncoding: "ieee-p1363",
            },
            signed,
          ),
        ).toBe(true);
        expect(yield* signer.verify(content, signed, hash)).toBe(true);
        expect((yield* Effect.flip(signer.sign(content, "sha1"))).code).toBe("signFailed");
        expect((yield* Effect.flip(signer.verify(content, signed, "sha512"))).code).toBe(
          "signFailed",
        );
        expect(
          yield* Effect.flip(openA1RawSigner({ pfx, password, hashes: [hash, "sha1"] })),
        ).toMatchObject({ _tag: "LocalError", code: "keyImportFailed" });
      }),
    );
  }
});
