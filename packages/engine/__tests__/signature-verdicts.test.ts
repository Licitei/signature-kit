import { PdfCore } from "@signature-kit/engine/wasm/pdf-core";
import { describe, expect, layer } from "@effect/vitest";
import { Effect, Layer, Redacted, Result } from "effect";
import { Digest, Signature } from "effect/crypto";
import { Base64, Hex } from "effect/encoding";
import { TestClock } from "effect/testing";
import { readFile } from "node:fs/promises";
import { trustAt } from "../../../tooling/testing/cosign.js";
import { validationFixture } from "../../../tooling/testing/evidence-servers.js";
import { buildVerdictCase, verdictFixtures } from "../../../tooling/testing/signature-verdicts.js";
import { openA1RawSigner } from "../src/a1-raw.js";
import { makeDetachedSigner } from "../src/cms/detached.js";
import {
  DocumentValidation,
  trustStoreLayer,
  offlineDocumentValidationLayer,
} from "../src/document-validation.js";
import { A1Sessions, Documents } from "../src/engine.js";
import { PdfSignatures } from "../src/pdf-signatures.js";
import { PdfVerification } from "../src/pdf-verification.js";
import { Codecs } from "../src/wasm/codecs.js";
import type { ValidationCode } from "../src/validation/report.js";
import { timestampToken } from "./fixtures/evidence.js";
import { offlineSigningLayer } from "./fixtures/pdf-signing.js";

const password = Redacted.make("changeit");
const signerFixture = Effect.promise(
  async () =>
    new Uint8Array(
      await readFile(new URL("../../../tooling/testing/fixtures/cosign/ecpf.p12", import.meta.url)),
    ),
);

const signContent = Effect.fnUntraced(function* (content: Uint8Array) {
  const digest = yield* Digest.Digest;
  const { certificateDer, chainDer, sign } = yield* openA1RawSigner({
    pfx: yield* signerFixture,
    password,
    hashes: ["sha256"],
  });
  const signer = yield* makeDetachedSigner(
    { certificateDer, chainDer: [...chainDer], hashAlgorithm: "sha256" },
    yield* Signature.Signature,
    yield* Codecs,
  );
  const detached = yield* signer({
    messageDigest: yield* digest.digest(Digest.sha256, content),
  });
  return yield* detached.sign((attributes) => sign(attributes, "sha256"));
});

const warningCodes: ReadonlyArray<ValidationCode> = ["signedTextCovered", "fieldAppearanceChanged"];
const isWarning = (code: ValidationCode) => warningCodes.includes(code);

const timestampTrustLayer = Layer.unwrap(
  Effect.gen(function* () {
    const digest = yield* Digest.Digest;
    const root = yield* validationFixture("ca.der");
    return trustStoreLayer({
      id: "timestamp-test",
      version: "1",
      source: "tooling/testing/fixtures/validation/ca.der",
      retrievedAt: "2027-01-01",
      anchors: [
        {
          id: "ca",
          name: "Validation Test CA",
          kind: "custom",
          certificate: Base64.encode(root),
          sha256: Hex.encode(yield* digest.digest(Digest.sha256, root)),
          notAfter: "2036-11-22T00:00:00.000Z",
        },
      ],
    });
  }),
);

const verdictLayer = offlineDocumentValidationLayer.pipe(
  Layer.provideMerge(timestampTrustLayer),
  Layer.provideMerge(offlineSigningLayer),
);

layer(verdictLayer)("signature verdicts", (it) => {
  describe.each([...new Set(verdictFixtures.cases.map(({ finding }) => finding))])(
    "%s",
    (finding) => {
      it.effect.each(verdictFixtures.cases.filter((entry) => entry.finding === finding))(
        "$id",
        (entry) =>
          Effect.gen(function* () {
            yield* TestClock.setTime(trustAt.getTime());
            const { expect: expected } = entry;
            const documents = yield* Documents;
            const verification = yield* PdfVerification;
            const { bytes, ends } = yield* buildVerdictCase(entry, {
              sign: signContent,
              timestamp: timestampToken,
            });
            const revision = yield* documents.open(bytes);
            const report = yield* Effect.result(
              verification.verify(revision, { tsaTrust: [yield* validationFixture("ca.der")] }),
            );

            if (expected.failure === true) {
              expect(Result.isFailure(report) ? report.failure.code : report.success).toBe(
                "pdfReadFailed",
              );
            }
            if (expected.signatures !== undefined) {
              const signatures = Result.isSuccess(report) ? report.success.signatures : undefined;
              expect(
                signatures?.map(({ fieldName, integrity }) => [fieldName ?? null, integrity]),
              ).toEqual(expected.signatures.map(({ field, integrity }) => [field, integrity]));
              for (const [index, wanted] of expected.signatures.entries()) {
                const mdp = signatures?.[index]?.mdp;
                const violations = (mdp?.violations ?? []).map(
                  ({ ref }) => `${ref.number} ${ref.generation}`,
                );
                if (wanted.docMdp !== undefined) expect(mdp?.docMdp).toBe(wanted.docMdp);
                if (wanted.forbidden?.length === 0) expect(violations).toEqual([]);
                else
                  expect(violations).toEqual(expect.arrayContaining([...(wanted.forbidden ?? [])]));
                if (wanted.pageContentViolation !== undefined) {
                  expect(mdp?.pageContentViolation).toBe(wanted.pageContentViolation);
                }
              }
            }
            const wantedSignatures = expected.signatures ?? [];
            if (wantedSignatures.some(({ modifications }) => modifications !== undefined)) {
              const validation = yield* DocumentValidation;
              const validated = yield* validation.validateBytes(bytes, { mode: "offline" });
              expect(validated.issues.map(({ code }) => code).filter(isWarning)).toEqual(
                warningCodes.filter((code) =>
                  wantedSignatures.some(({ warnings }) => (warnings ?? []).includes(code)),
                ),
              );
              for (const [index, { modifications, warnings }] of wantedSignatures.entries()) {
                if (modifications === undefined) continue;
                const found = validated.signatures[index];
                expect((found?.issues ?? []).map(({ code }) => code).filter(isWarning)).toEqual(
                  warnings ?? [],
                );
                const refusals = (found?.issues ?? [])
                  .map(({ code }) => code)
                  .filter(
                    (code) => code === "mdpViolation" || code === "forbiddenChangesAfterSigning",
                  );
                expect(found?.modifications.status).toBe(modifications.status);
                if (modifications.issue !== undefined)
                  expect(refusals).toEqual([modifications.issue]);
                else if (modifications.status !== "forbidden") expect(refusals).toEqual([]);
              }
            }
            if (expected.usageRights !== undefined) {
              expect(
                Result.isSuccess(report) ? report.success.usageRightsSignatures : undefined,
              ).toBe(expected.usageRights);
            }
            if (expected.compare !== undefined) {
              const sent = yield* documents.open(
                bytes.subarray(0, ends[expected.compare.sentRevisions - 1]),
              );
              const comparison = yield* verification.compare(sent, revision);
              expect(comparison.verdict).toBe(expected.compare.verdict);
            }
            if (expected.signing !== undefined) {
              const pdf = yield* PdfSignatures;
              const a1 = yield* A1Sessions;
              const session = yield* a1.open({
                pfx: Redacted.make(yield* signerFixture),
                password,
              });
              const prepared = yield* Effect.result(
                pdf.prepare(revision, {
                  session,
                  field: { kind: "create", name: "Later", page: 0, rect: [40, 40, 200, 90] },
                  appearance: { kind: "visible" },
                  policy: "cades",
                }),
              );
              expect(Result.isFailure(prepared) ? prepared.failure.code : "prepared").toBe(
                expected.signing === "allowed" ? "prepared" : "documentLocked",
              );
              if (expected.signing === "locked") {
                const added = yield* Effect.result(
                  pdf.addRubricFields(revision, [
                    { name: "rubric-later", page: 0, rect: [40, 40, 100, 60] },
                  ]),
                );
                expect(Result.isFailure(added) ? added.failure.code : "added").toBe(
                  "documentLocked",
                );
              }
            }
            if (expected.rewrite !== undefined) {
              const core = yield* PdfCore;
              const rewritten = yield* Effect.result(core.optimize(bytes));
              expect(Result.isFailure(rewritten) ? rewritten.failure.code : "rewritten").toBe(
                expected.rewrite === "allowed" ? "rewritten" : "pdfCore.SIGNED_PDF",
              );
            }
          }),
      );
    },
  );

  it.effect("says when the signed text is too long to read", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(trustAt.getTime());
      const [signed] = verdictFixtures.documents["certified-p3"] ?? [];
      if (signed === undefined) return yield* Effect.die("missing document");
      const { bytes } = yield* buildVerdictCase(
        {
          document: "unsigned",
          append: [
            {
              ...signed,
              objects: {
                ...signed.objects,
                "4": { dict: "", stream: "/Long Do ".repeat(80) },
                "10": "<< /XObject << /Long 40 0 R >> >>",
                "40": {
                  dict: "/Type /XObject /Subtype /Form /BBox [0 0 600 800]",
                  stream: "q Q ".repeat(250_000),
                },
              },
            },
            {
              objects: {
                "3": "<< /Type /Page /Parent 2 0 R /MediaBox 12 0 R /Resources 10 0 R /Contents 4 0 R /Annots [6 0 R 7 0 R 34 0 R] >>",
                "34": "<< /Type /Annot /Subtype /Highlight /Rect [50 590 260 625] /P 3 0 R >>",
              },
            },
          ],
        },
        { sign: signContent, timestamp: timestampToken },
      );
      const validation = yield* DocumentValidation;
      const report = yield* validation.validateBytes(bytes, { mode: "offline" });
      expect(report.issues.map(({ code }) => code)).toContain("signedTextNotChecked");
      expect(report.signatures.map(({ integrity }) => integrity.status)).toEqual(["intact"]);
      expect(report.signatures[0]?.modifications.status).toBe("permitted");
      expect(report.signatures[0]?.issues.map(({ code }) => code)).toContain(
        "signedTextNotChecked",
      );
    }),
  );
});
