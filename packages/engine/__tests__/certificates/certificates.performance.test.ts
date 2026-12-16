import { describe, expect, it } from "@effect/vitest";
import { readFile } from "node:fs/promises";
import { Digest } from "effect/crypto";
import { a1Profile } from "../../src/a1-certificate.js";
import { parseX509 } from "../../src/certificates/certificate.js";
import { parsePkcs12 } from "../../src/crypto/pkcs12.js";
import { Effect, Redacted } from "effect";
import { webCryptoLayer } from "../../src/engine.js";
import { Codecs } from "../../src/wasm/codecs.js";
import { codecsTestLayer } from "../fixtures/codecs.js";

const testPassword = Redacted.make("test1234");
const lacunaPassword = Redacted.make("1234");

const readFixture = (name: string): Effect.Effect<Uint8Array> =>
  Effect.promise(
    async () => new Uint8Array(await readFile(new URL(`./fixtures/${name}`, import.meta.url))),
  );

describe("certificate parsing performance", () => {
  it.effect("keeps an ICP-Brasil fixture sweep inside a server request budget", () =>
    Effect.gen(function* () {
      const codecs = yield* Codecs;
      const digest = yield* Digest.Digest;
      yield* codecs.load;
      const testCertificate = yield* readFixture("test-certificate.pfx");
      const turing = yield* readFixture("lacuna-turing.pfx");
      const frobenius = yield* readFixture("lacuna-frobenius.pfx");
      const fermat = yield* readFixture("lacuna-fermat.pfx");
      const wayne = yield* readFixture("lacuna-wayne.pfx");
      const profiles: Array<{ readonly cpf: boolean; readonly cnpj: boolean }> = [];

      const startedAt = performance.now();
      for (const _round of Array.from({ length: 4 })) {
        for (const fixture of [
          { pfx: testCertificate, password: testPassword },
          { pfx: turing, password: lacunaPassword },
          { pfx: frobenius, password: lacunaPassword },
          { pfx: fermat, password: lacunaPassword },
          { pfx: wayne, password: lacunaPassword },
        ]) {
          const { certificate } = yield* parsePkcs12(fixture.pfx, fixture.password, codecs);
          const [x509, profile] = yield* Effect.all([
            parseX509(certificate, codecs),
            a1Profile(certificate, digest, codecs),
          ]);
          profiles.push({
            cpf: profile.brazilian.cpf !== null,
            cnpj: profile.brazilian.cnpj !== null,
          });
          expect(profile.fingerprintSha256).toHaveLength(64);
          expect(certificate.byteLength).toBeGreaterThan(0);
          expect(x509.publicKeyDer.byteLength).toBeGreaterThan(0);
        }
      }
      const elapsedMillis = performance.now() - startedAt;
      console.info(`bench-v1-internal certificates.parse-20 ${elapsedMillis}`);

      expect(profiles).toHaveLength(20);
      expect(profiles.some(({ cpf }) => cpf)).toBe(true);
      expect(profiles.some(({ cnpj }) => cnpj)).toBe(true);
      expect(elapsedMillis).toBeLessThan(10_000);
    }).pipe(Effect.provide([webCryptoLayer, codecsTestLayer])),
  );
});
