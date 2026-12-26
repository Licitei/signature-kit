import { expect, it } from "@effect/vitest";
import { openA1RawSigner } from "@signature-kit/engine/a1-raw";
import { signDetachedCms, verifyDetachedCms } from "@signature-kit/engine/cades";
import type { OfflineDetachedCmsOptions } from "@signature-kit/engine/cades";
import { formatSignatureKitError, isSignatureKitError } from "@signature-kit/engine/errors";
import { webCryptoLayer } from "@signature-kit/engine/engine";
import {
  evidenceFetcherHttpLayer,
  networkPolicyLayer,
} from "@signature-kit/engine/evidence-fetcher";
import { Effect, Layer, Redacted } from "effect";
import { FetchHttpClient } from "effect/http";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  localEvidenceServers,
  validationFixture,
} from "../../../tooling/testing/evidence-servers.js";
import { renewedAuthorities } from "../../../tooling/testing/renewed-authorities.js";
import { codecsTestLayer } from "./fixtures/codecs.js";
import { ecdsaRawToDer } from "../src/a1-certificate.js";
import { ecPfx } from "./fixtures/ec-pfx.js";

const run = promisify(execFile);
const layer = Layer.mergeAll(
  webCryptoLayer,
  codecsTestLayer,
  evidenceFetcherHttpLayer.pipe(
    Layer.provide([FetchHttpClient.layer, networkPolicyLayer({ allowPrivateHosts: true })]),
  ),
);
const content = Uint8Array.of(0, 255, 1, 2, 3, 10, 13, 0);
const open = (pfx: Uint8Array) => openA1RawSigner({ pfx, password: Redacted.make("changeit") });

it.live(
  "round-trips arbitrary detached bytes through OpenSSL and detects wrong content and roots",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const cwd = yield* Effect.acquireRelease(
          Effect.promise(() => mkdtemp(join(tmpdir(), "signature-kit-cades-"))),
          (dir) => Effect.promise(() => rm(dir, { force: true, recursive: true })),
        );
        const root = yield* validationFixture("ca.der");
        const wrong = yield* validationFixture("unrelated-root.der");
        for (const pfx of [yield* validationFixture("signer.p12"), yield* ecPfx("prime256v1")]) {
          const signer = yield* open(pfx);
          const cms = yield* signDetachedCms(content, { signer, policy: "AD-RB" });
          const verified = yield* verifyDetachedCms(content, cms, { trustedRoots: [root] });
          expect(verified).toMatchObject({
            valid: true,
            integrity: "valid",
            chainValid: signer.keyKind.kind === "rsa",
            timestampEvidence: { kind: "absent" },
            policy: { oid: "2.16.76.1.7.1.1.2.4", hashValid: true },
          });
          expect(verified.claimedSigningTime).toBeInstanceOf(Date);
          expect(
            (yield* verifyDetachedCms(content, cms, { trustedRoots: [wrong] })).chainValid,
          ).toBe(false);
          expect(yield* verifyDetachedCms(content.slice(1), cms)).toMatchObject({
            valid: false,
            integrity: "digestMismatch",
          });
          yield* Effect.promise(async () => {
            await writeFile(join(cwd, "content"), content);
            await writeFile(join(cwd, "file.p7s"), cms);
            await run(
              "openssl",
              [
                "cms",
                "-verify",
                "-inform",
                "DER",
                "-binary",
                "-in",
                "file.p7s",
                "-content",
                "content",
                "-noverify",
                "-out",
                "output",
              ],
              { cwd },
            );
            expect(new Uint8Array(await readFile(join(cwd, "output")))).toEqual(content);
          });
        }
        const failure = yield* Effect.flip(verifyDetachedCms(content, Uint8Array.of(0)));
        expect(failure).toMatchObject({ _tag: "CmsError", code: "cms.DECODE_ERROR" });
        expect(isSignatureKitError(failure)).toBe(true);
        expect(formatSignatureKitError(failure)).toBe(
          "Não foi possível decodificar os dados CMS/DER.",
        );
        expect(formatSignatureKitError(failure, "en-US")).toBe("Failed to decode CMS/DER input.");
      }).pipe(Effect.provide(layer)),
    ),
);

it.live("validates the RFC 3161 signature imprint separately from signer trust", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { tsaUrl } = yield* localEvidenceServers;
      const root = yield* validationFixture("ca.der");
      const signer = yield* open(yield* validationFixture("signer.p12"));
      const cms = yield* signDetachedCms(content, {
        signer,
        policy: "AD-RT",
        timestamp: { tsaUrl, trustedRoots: [root] },
      });
      const unconsulted = yield* verifyDetachedCms(content, cms, { trustedRoots: [root] });
      expect(unconsulted).toMatchObject({
        valid: true,
        chainValid: true,
        timestampEvidence: { kind: "unverified", reason: "tsaRevocationNotChecked" },
      });
      const tsaRevocation = { ocsp: [yield* validationFixture("tsa-good.der")] };
      const report = yield* verifyDetachedCms(content, cms, {
        trustedRoots: [root],
        tsaRevocation,
      });
      expect(report).toMatchObject({
        valid: true,
        chainValid: true,
        policy: { oid: "2.16.76.1.7.1.2.2.4", hashValid: true },
        timestampEvidence: { kind: "verified", genTime: report.evaluatedAt },
      });
      expect(
        (yield* verifyDetachedCms(content, cms, { trustedRoots: [root], tsaTrust: [] }))
          .timestampEvidence,
      ).toMatchObject({ kind: "unverified", reason: "tsaTrustMissing" });
      const wrong = yield* validationFixture("unrelated-root.der");
      expect(
        (yield* verifyDetachedCms(content, cms, { trustedRoots: [root], tsaTrust: [wrong] }))
          .timestampEvidence,
      ).toMatchObject({ kind: "unverified", reason: "tsaTrustMissing" });
      const { timestamp } = yield* renewedAuthorities;
      const evidence = (...tsaTrust: ReadonlyArray<Uint8Array>) =>
        Effect.map(
          verifyDetachedCms(content, cms, { trustedRoots: [root], tsaTrust, tsaRevocation }),
          ({ timestampEvidence }) => timestampEvidence,
        );
      expect(yield* evidence(...timestamp, root)).toMatchObject({
        kind: "unverified",
        reason: "chainSearchLimitReached",
      });
      expect(yield* evidence(...timestamp.slice(0, 4))).toMatchObject({
        kind: "unverified",
        reason: "tsaTrustMissing",
      });
      expect(yield* evidence(...timestamp.slice(1), root)).toMatchObject({ kind: "verified" });
    }).pipe(Effect.provide(layer)),
  ),
);

it.live("signs an empty file with an asynchronous DER ECDSA provider", () =>
  Effect.gen(function* () {
    const key = yield* open(yield* ecPfx("secp384r1"));
    const empty = new Uint8Array();
    const cms = yield* signDetachedCms(empty, {
      signer: {
        certificateDer: key.certificateDer,
        ecdsaFormat: "der",
        sign: Effect.fn(function* (attributes, hash, digest) {
          yield* Effect.yieldNow;
          expect(digest).toHaveLength(48);
          return yield* key.sign(attributes, hash).pipe(Effect.flatMap(ecdsaRawToDer));
        }),
      },
    });
    expect(yield* verifyDetachedCms(empty, cms)).toMatchObject({ valid: true, integrity: "valid" });
  }).pipe(Effect.provide(layer)),
);

it.live("signs from the options snapshot it validated when the Effect runs", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const servers = yield* localEvidenceServers;
      const root = yield* validationFixture("ca.der");
      const signer = yield* open(yield* validationFixture("signer.p12"));
      const options: OfflineDetachedCmsOptions = { signer, policy: "AD-RB" };
      const program = signDetachedCms(content, { signer, policy: "AD-RB" });
      const mutable = signDetachedCms(content, options);
      Object.assign(options, {
        policy: "AD-RT",
        timestamp: { tsaUrl: servers.tsaUrl, trustedRoots: [root] },
      });
      const refused = yield* Effect.flip(mutable);
      expect(refused).toMatchObject({
        _tag: "CmsError",
        code: "cms.POLICY_ERROR",
        operation: "cms.sign",
        schemaName: "DetachedCmsOptions",
      });
      expect(servers.requests).toHaveLength(0);
      const cms = yield* program;
      expect(yield* verifyDetachedCms(content, cms, { trustedRoots: [root] })).toMatchObject({
        valid: true,
        policy: { oid: "2.16.76.1.7.1.1.2.4" },
        timestampEvidence: { kind: "absent" },
      });
      expect(servers.requests).toHaveLength(0);
    }).pipe(Effect.provide(layer)),
  ),
);

it.effect("returns a typed CmsError for missing options instead of throwing", () =>
  Effect.gen(function* () {
    const missing: OfflineDetachedCmsOptions = JSON.parse("null");
    const program = signDetachedCms(content, missing);
    expect(yield* Effect.flip(program)).toMatchObject({
      _tag: "CmsError",
      code: "cms.POLICY_ERROR",
      schemaName: "DetachedCmsOptions",
    });
  }).pipe(Effect.provide(layer)),
);
