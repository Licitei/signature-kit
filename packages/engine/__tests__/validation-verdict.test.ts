import { signingBackendTestLayer } from "./fixtures/pdf-backend.js";
import { expect, it } from "@effect/vitest";
import { Effect, Layer, Redacted } from "effect";
import { TestClock } from "effect/testing";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import {
  offlineDocumentValidationLayer,
  trustStoreLayer,
  validateDocument,
} from "../src/document-validation.js";
import {
  A1Sessions,
  Documents,
  localRuntimeLayer,
  pdfEngineLayer,
  webCryptoLayer,
} from "../src/engine.js";
import { PdfSignatures, pdfSignaturesLayer } from "../src/pdf-signatures.js";
import { existingField } from "../../../tooling/testing/cosign.js";
import { codecsTestLayer } from "./fixtures/codecs.js";

const at = new Date("2026-12-20T00:00:00.000Z");
const fixture = (path: string) =>
  Effect.promise(
    async () =>
      new Uint8Array(
        await readFile(new URL(`../../../tooling/testing/fixtures/${path}`, import.meta.url)),
      ),
  );
const runtime = pdfSignaturesLayer.pipe(
  Layer.provideMerge(pdfEngineLayer),
  Layer.provideMerge(
    localRuntimeLayer().pipe(Layer.provideMerge(Layer.mergeAll(webCryptoLayer, codecsTestLayer))),
  ),
  Layer.provideMerge(signingBackendTestLayer),
);
const signedBy = Effect.fn(function* (
  p12: string,
  evidence?: { readonly certificates: ReadonlyArray<string>; readonly crls: ReadonlyArray<string> },
) {
  yield* TestClock.setTime(at.getTime());
  const documents = yield* Documents;
  const pdf = yield* PdfSignatures;
  const session = yield* (yield* A1Sessions).open({
    pfx: Redacted.make(yield* fixture(p12)),
    password: Redacted.make("changeit"),
  });
  const source = yield* documents.open(yield* fixture("cosign/sent.pdf"));
  const prepared = yield* pdf.prepare(source, existingField(session, "Contratante"));
  const { signedRevision } = yield* pdf.confirm(prepared.preparationId);
  const revision =
    evidence === undefined
      ? signedRevision
      : yield* pdf.addValidationData(signedRevision, {
          certificates: yield* Effect.forEach(evidence.certificates, fixture),
          ocsp: [],
          crls: yield* Effect.forEach(evidence.crls, fixture),
        });
  return yield* documents.export(revision.handle);
});
const validateWith = (pdf: Uint8Array, root: Uint8Array) =>
  validateDocument(pdf, { mode: "offline", at }).pipe(
    Effect.provide(
      offlineDocumentValidationLayer.pipe(
        Layer.provide(
          trustStoreLayer({
            id: "verdict",
            version: "1",
            source: "fixtures",
            retrievedAt: "2026-12-20",
            anchors: [
              {
                id: "root",
                name: "Root",
                kind: "custom",
                certificate: Buffer.from(root).toString("base64"),
                sha256: createHash("sha256").update(root).digest("hex"),
                notAfter: "2036-11-20T00:00:00.000Z",
              },
            ],
          }).pipe(Layer.provide(webCryptoLayer)),
        ),
      ),
    ),
  );
const codes = (
  signatures: ReadonlyArray<{ readonly issues: ReadonlyArray<{ readonly code: string }> }>,
) => signatures.flatMap(({ issues }) => issues.map(({ code }) => code));
const withTrailingBytes = (pdf: Uint8Array) => new Uint8Array([...pdf, 0x58]);
const tampered = (pdf: Uint8Array) => pdf.map((byte, index) => (index === 10 ? byte ^ 0x01 : byte));
const verdict = Effect.fn(function* (pdf: Uint8Array) {
  return (yield* validateWith(pdf, yield* fixture("validation/ca.der"))).verdict;
});

it.effect("keeps a broken signature TOTAL-FAILED when bytes follow the last revision", () =>
  Effect.gen(function* () {
    const pdf = yield* signedBy("validation/signer.p12");
    const failed = {
      status: "invalid",
      indication: "TOTAL-FAILED",
      subIndication: "HASH_FAILURE",
      reason: "digestMismatch",
    };
    expect(yield* verdict(tampered(pdf))).toEqual(failed);
    expect(yield* verdict(withTrailingBytes(tampered(pdf)))).toEqual(failed);
    expect(yield* verdict(withTrailingBytes(pdf))).toEqual({
      status: "invalid",
      indication: "INDETERMINATE",
      subIndication: "SIG_CONSTRAINTS_FAILURE",
      reason: "trailingBytes",
    });
  }).pipe(Effect.provide(runtime)),
);

it.effect.each([
  ["forged", "invalid", "forgedTrustAnchor"],
  ["forged-with-root", "invalid", "forgedTrustAnchor"],
  ["forged-with-chain", "indeterminate", "chainUntrusted"],
] as const)(
  "does not trust a certificate its named issuer did not sign: %s is %s",
  ([name, status, reason]) =>
    Effect.gen(function* () {
      const pdf = yield* signedBy(`forged-chain/${name}.p12`);
      const report = yield* validateWith(pdf, yield* fixture("forged-chain/root.der"));
      expect(report.signatures[0]).toMatchObject({
        integrity: { status: "intact" },
        trust: { status: "untrusted" },
        verdict: { status, reason },
      });
    }).pipe(Effect.provide(runtime)),
);

it.effect("does not call a rekeyed issuer with the same name a forgery", () =>
  Effect.gen(function* () {
    const pdf = yield* signedBy("forged-chain/rekeyed.p12");
    const report = yield* validateWith(pdf, yield* fixture("forged-chain/root.der"));
    expect(report.verdict.status).toBe("indeterminate");
    expect(codes(report.signatures)).not.toContain("forgedTrustAnchor");
  }).pipe(Effect.provide(runtime)),
);
