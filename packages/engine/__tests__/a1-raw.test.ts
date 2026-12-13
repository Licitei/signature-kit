import { expect, layer } from "@effect/vitest";
import {
  openA1RawSigner,
  openA1RawSignerFromBundle,
  RawA1Hash,
} from "@signature-kit/engine/a1-raw";
import { webCryptoLayer } from "@signature-kit/engine/engine";
import { Codecs } from "@signature-kit/engine/wasm/codecs";
import { Effect, Layer, Redacted, Schema } from "effect";
import { execFile } from "node:child_process";
import { createHash, verify, X509Certificate } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { readSigningFixture } from "../../../tooling/testing/fixtures.js";
import { A1Hash } from "../src/a1-certificate.js";
import { codecsTestLayer } from "./fixtures/codecs.js";

const run = promisify(execFile);
const password = Redacted.make("changeit");
const content = new TextEncoder().encode("<SignedInfo/>");
const ecPfx = (curve: string) =>
  Effect.acquireUseRelease(
    Effect.promise(() => mkdtemp(join(tmpdir(), "signature-kit-raw-"))),
    (cwd) =>
      Effect.promise(async () => {
        await run(
          "openssl",
          [
            "req",
            "-newkey",
            "ec",
            "-pkeyopt",
            `ec_paramgen_curve:${curve}`,
            "-nodes",
            "-x509",
            "-days",
            "1",
            "-subj",
            "/CN=Raw Signer",
            "-addext",
            "basicConstraints=CA:FALSE",
            "-keyout",
            "leaf.key",
            "-out",
            "leaf.pem",
          ],
          { cwd },
        );
        await run(
          "openssl",
          [
            "pkcs12",
            "-export",
            "-inkey",
            "leaf.key",
            "-in",
            "leaf.pem",
            "-passout",
            "pass:changeit",
            "-out",
            "leaf.p12",
          ],
          { cwd },
        );
        return new Uint8Array(await readFile(join(cwd, "leaf.p12")));
      }),
    (cwd) => Effect.promise(() => rm(cwd, { recursive: true, force: true })),
  );

layer(Layer.merge(webCryptoLayer, codecsTestLayer))("raw A1 signatures", (it) => {
  it.effect("verifies RSA signatures independently across hashes while PAdES rejects SHA-1", () =>
    Effect.gen(function* () {
      const pfx = yield* readSigningFixture;
      const original = pfx.slice();
      const signer = yield* openA1RawSigner({ pfx, password });
      expect(pfx).toEqual(original);
      expect(signer.keyKind).toEqual({ kind: "rsa" });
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
