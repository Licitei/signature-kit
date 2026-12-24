import { pdfBackendTestLayer } from "./fixtures/pdf-backend.js";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Digest } from "effect/crypto";
import { describe, expect, it, layer } from "@effect/vitest";
import { inject } from "vitest";
import { composeFileLayer } from "@signature-kit/engine/wasm/compose";
import { PdfCore } from "@signature-kit/engine/wasm/pdf-core";
import { Cause, Clock, Effect, Exit, Layer, Redacted } from "effect";
import { TestClock } from "effect/testing";
import { readFile, writeFile } from "node:fs/promises";
import { rewriteWithQpdf, verifyIndependently } from "../../../tooling/testing/verify-pdf.ts";
import { pdfObjects } from "../../../tooling/testing/fixtures/local/pdf.ts";
import { recordSpans } from "../../../tooling/testing/tracing.ts";
import {
  A1Sessions,
  Documents,
  localRuntimeLayer,
  webCryptoLayer,
  pdfEngineLayer,
} from "../src/engine.js";
import { openA1RawSigner } from "../src/a1-raw.js";
import { A1Keys } from "../src/engine-internals.js";
import { embedPreparedSignature } from "../src/pdf-contents.js";
import { PdfSignatures, pdfSignaturesLayer } from "../src/pdf-signatures.js";
import { LocalError } from "../src/rpc-signing.js";
import { PdfVerification, pdfVerificationLayer } from "../src/pdf-verification.js";
import {
  badgeVariant,
  formatBadgeDocumentId,
  formatBadgeSigningTime,
  makeSignatureBadge,
} from "../src/signature-badge.js";
import { ComposeRuntime } from "../src/composition/runtime.js";
import type { A1Hash } from "../src/a1-certificate.js";
import type { A1SessionInfo, PdfPrepareOptions } from "../src/rpc.js";
import type { PdfCoreNewSignatureFields } from "../src/wasm/config.js";
import type { PdfCoreEditOperation } from "../src/wasm/tool-schemas.js";
import { codecsTestLayer } from "./fixtures/codecs.js";
import { plainText } from "./fixtures/signable.js";

const wasm = pdfBackendTestLayer;
const baseLayer = Layer.mergeAll(
  webCryptoLayer,
  codecsTestLayer,
  wasm,
  composeFileLayer.pipe(Layer.provide([NodeServices.layer, Digest.layerWebCrypto])),
);
const runtimeLayer = (options?: Parameters<typeof localRuntimeLayer>[0]) =>
  Layer.merge(pdfSignaturesLayer, pdfVerificationLayer).pipe(
    Layer.provideMerge(pdfEngineLayer),
    Layer.provideMerge(localRuntimeLayer(options)),
  );
const password = Redacted.make("changeit");
const now = new Date("2027-01-01T00:00:00Z");
const fixture = (name: "ecpf" | "ecnpj") =>
  Effect.promise(async () =>
    Redacted.make(
      new Uint8Array(
        await readFile(
          new URL(`../../../tooling/testing/fixtures/local/${name}.p12`, import.meta.url),
        ),
      ),
    ),
  );
const readPdfFixture = (name = "helvetica-winansi.pdf") =>
  Effect.promise(
    async () =>
      new Uint8Array(
        await readFile(new URL(`../../../crates/pdf/tests/fixtures/pdf/${name}`, import.meta.url)),
      ),
  );
const options = (session: A1SessionInfo, name = "Approval"): PdfPrepareOptions => ({
  session,
  field: { kind: "create", name, page: 0, rect: [32, 28, 192, 76] },
  appearance: { kind: "visible" },
  policy: "icpBrasilAdRbV11",
});

const fingerprint = (bytes: Uint8Array) =>
  Effect.promise(async () =>
    Array.from(
      new Uint8Array(await crypto.subtle.digest("SHA-256", new Uint8Array(bytes))),
      (byte) => byte.toString(16).padStart(2, "0"),
    ).join(""),
  );

const longVerificationUrl = `https://${"w".repeat(60)}.example.com.br/verificar`;

const saveBadge = (variant: "full" | "compact", pdf: Uint8Array) =>
  Effect.promise(async () => {
    const dir = inject("badgeArtifactsDirectory");
    if (dir !== undefined) await writeFile(`${dir}/${variant}.pdf`, pdf);
  });

const encoder = new TextEncoder();
const shadowFixture = () => {
  const stream = (commands: string) =>
    `<< /Length ${commands.length} >>\nstream\n${commands}\nendstream`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 320 400] /Contents 4 0 R >>",
    stream("q 0 0 0 rg 20 20 120 40 re f Q"),
    stream("q 1 1 1 rg 0 0 320 400 re f Q"),
    stream("q 1 0 0 rg 20 20 220 60 re f Q"),
  ];
  return pdfObjects(objects);
};

const twoPageFormFixture = () => {
  const stream = (commands: string) =>
    `<< /Length ${commands.length} >>\nstream\n${commands}\nendstream`;
  const widget = (name: string, rect: string) =>
    `<< /Type /Annot /Subtype /Widget /FT /Sig /T (${name}) /Rect [${rect}] /P 4 0 R /F 4 >>`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R /AcroForm 10 0 R >>",
    "<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << >> /Contents 5 0 R >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << >> /Contents 6 0 R /Annots [8 0 R 9 0 R] >>",
    stream("q 0 0 1 rg 72 700 200 40 re f Q"),
    stream("q 1 0 0 rg 72 700 200 40 re f Q"),
    "[8 0 R 9 0 R]",
    widget("Contratante", "40 60 280 130"),
    widget("Contratada", "320 60 560 130"),
    "<< /Fields 7 0 R >>",
  ];
  return pdfObjects(objects);
};

const hideUpdateBehindZeroStartxref = (pdf: Uint8Array) => {
  const text = new TextDecoder("latin1").decode(pdf);
  const at = text.lastIndexOf("startxref");
  return Uint8Array.from(
    `${text.slice(0, at)}startxref\n0\n%%EOF\n`,
    (character) => character.charCodeAt(0) & 0xff,
  );
};

layer(baseLayer, { buildPerTest: true })("local PDF signatures", (it) => {
  it.effect.each(["sha384", "sha512"] satisfies A1Hash[])(
    "confirms and verifies a PDF with %s",
    (a1Hash) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(now.getTime());
        const documents = yield* Documents;
        const a1 = yield* A1Sessions;
        const pdf = yield* PdfSignatures;
        const verification = yield* PdfVerification;
        const pfx = yield* fixture("ecpf");
        const session = yield* a1.open({ pfx, password });
        const source = yield* documents.open(yield* readPdfFixture());
        const preparation = yield* pdf.prepare(source, options(session));
        const receipt = yield* pdf.confirm(preparation.preparationId);
        expect((yield* verification.verify(receipt.signedRevision)).signatures).toMatchObject([
          { integrity: "valid", coverage: { kind: "wholeFile" } },
        ]);
        const signed = yield* documents.export(receipt.signedRevision.handle);
        yield* verifyIndependently(signed, 1);
      }).pipe(Effect.provide(runtimeLayer({ a1Hash }))),
  );

  it.layer(runtimeLayer(), { buildPerTest: true })((it) => {
    it.effect(
      "embeds a vector badge with certificate identity, neutral level for an untrusted chain, and verification link",
      () =>
        Effect.gen(function* () {
          yield* TestClock.setTime(now.getTime());
          const documents = yield* Documents;
          const pdf = yield* PdfSignatures;
          const verification = yield* PdfVerification;
          const a1 = yield* A1Sessions;
          const a1Keys = yield* A1Keys;
          const core = yield* PdfCore;
          const session = yield* a1.open({ pfx: yield* fixture("ecpf"), password });
          const source = yield* documents.open(yield* readPdfFixture());
          const preparation = yield* pdf.prepare(source, {
            ...options(session),
            field: { kind: "create", name: "Badge", page: 0, rect: [32, 28, 252, 98] },
            appearance: { kind: "badge" },
          });
          const receipt = yield* pdf.confirm(preparation.preparationId);
          const signed = yield* documents.export(receipt.signedRevision.handle);
          const report = yield* verification.verify(receipt.signedRevision);
          expect(report.signatures).toMatchObject([
            { integrity: "valid", coverage: { kind: "wholeFile" } },
          ]);
          yield* saveBadge("full", signed);
          const [sourceDisplay] = yield* core.renderPages(yield* readPdfFixture(), {
            pageIndexes: [0],
            scale: 1,
          });
          const [display] = yield* core.renderPages(signed, { pageIndexes: [0], scale: 1 });
          expect(display?.ops.byteLength).toBeGreaterThan(
            sourceDisplay?.ops.byteLength ?? Infinity,
          );
          const preview = yield* documents.export(preparation.previewRevision.handle);
          const inspection = yield* core.inspect(preview, { text: true, links: true });
          const [text] = inspection.text;
          expect(text?.text).toContain(session.profile.subjectName);
          const row =
            text?.offsets.findIndex((start, index) =>
              text.text.slice(start, text.offsets[index + 1]).includes(session.profile.subjectName),
            ) ?? -1;
          expect(row).toBeGreaterThanOrEqual(0);
          expect(text?.rects[row * 5]).toBeGreaterThanOrEqual(32);
          expect(text?.rects[row * 5 + 1]).toBeGreaterThanOrEqual(28);
          expect(text?.rects[row * 5 + 2]).toBeLessThanOrEqual(252);
          expect(text?.rects[row * 5 + 3]).toBeLessThanOrEqual(98);
          const { profile } = yield* a1Keys.certificate(session);
          const cpf = profile.brazilian.cpf;
          expect(cpf).not.toBeNull();
          expect(inspection.text[0]?.text).toContain(formatBadgeDocumentId(cpf ?? ""));
          expect(inspection.text[0]?.text).not.toContain(cpf ?? "");
          expect(inspection.text[0]?.text).toContain("31/12/2026, 21:00 (UTC-03:00)");
          expect(inspection.text[0]?.text).toContain("Assinatura eletrônica");
          expect(inspection.text[0]?.text).not.toContain("ICP-Brasil");
          expect(inspection.text[0]?.text).not.toContain("qualificada");
          expect((yield* pdf.stampFacts(session)).level).toBe("electronic");
          const link = inspection.links.find(({ uri }) => uri === "https://validar.iti.gov.br");
          expect(link?.rect[0]).toBeGreaterThanOrEqual(32);
          expect(link?.rect[1]).toBeGreaterThanOrEqual(28);
          expect(link?.rect[2]).toBeLessThanOrEqual(252);
          expect(link?.rect[3]).toBeLessThanOrEqual(98);
          yield* verifyIndependently(signed, 1);

          const withField = yield* pdf.addFields(receipt.signedRevision, [
            { name: "BadgeAgain", page: 0, rect: [280, 28, 500, 98] },
          ]);
          const prior = yield* documents.export(withField.handle);
          yield* TestClock.adjust("1 minute");
          const overrides = {
            verificationUrl: "https://validar.iti.gov.br",
            signerName: "Márcia Gonçalves",
            legalBasis: "Assinatura digital qualificada ICP-Brasil",
          };
          const forged = yield* Effect.flip(
            pdf.prepare(withField, {
              ...options(session),
              field: { kind: "existing", name: "BadgeAgain" },
              appearance: { kind: "badge", content: overrides, theme: { accent: "#224177" } },
            }),
          );
          expect(forged.code).toBe("stampIdentityMismatch");
          const claims = yield* Effect.flip(
            pdf.prepare(withField, {
              ...options(session),
              field: { kind: "existing", name: "BadgeAgain" },
              appearance: {
                kind: "badge",
                content: { verificationUrl: "https://assinatura-qualificada-icp-brasil.example" },
              },
            }),
          );
          expect(claims.code).toBe("stampIdentityMismatch");
          const lines = { kind: "visible" as const, lines: ["Márcia Gonçalves", "e-CPF"] };
          const freeLines = yield* Effect.flip(
            pdf.prepare(withField, {
              ...options(session),
              field: { kind: "existing", name: "BadgeAgain" },
              appearance: lines,
            }),
          );
          expect(freeLines.code).toBe("stampIdentityMismatch");
          const second = yield* pdf.prepare(withField, {
            ...options(session),
            field: { kind: "existing", name: "BadgeAgain" },
            appearance: { kind: "badge", theme: { accent: "#224177" } },
          });
          const secondReceipt = yield* pdf.confirm(second.preparationId);
          const cosigned = yield* documents.export(secondReceipt.signedRevision.handle);
          const raw = new TextDecoder().decode(cosigned);
          expect(raw.match(/\/FontFile2\b/g)).toHaveLength(1);
          expect(new TextDecoder().decode(cosigned.subarray(prior.length))).not.toContain(
            "/FontFile2",
          );
          expect(raw.match(/\/SKBadge true\b/g)).toHaveLength(2);
          expect(
            (yield* verification.verify(secondReceipt.signedRevision)).signatures,
          ).toHaveLength(2);
          yield* verifyIndependently(cosigned, 2);
        }),
      30_000,
    );

    it.effect(
      "embeds the compact badge variant selected by a small rectangle",
      () =>
        Effect.gen(function* () {
          yield* TestClock.setTime(now.getTime());
          const documents = yield* Documents;
          const pdf = yield* PdfSignatures;
          const a1 = yield* A1Sessions;
          const core = yield* PdfCore;
          const session = yield* a1.open({ pfx: yield* fixture("ecpf"), password });
          const source = yield* documents.open(yield* readPdfFixture());
          const preparation = yield* pdf.prepare(source, {
            ...options(session),
            field: {
              kind: "text",
              name: "CompactBadge",
              text: "Declaração de habilitação",
              position: "below",
              offset: [0, 200],
              size: { width: 160, height: 36 },
            },
            appearance: {
              kind: "badge",
              content: { verificationUrl: longVerificationUrl },
            },
          });
          const receipt = yield* pdf.confirm(preparation.preparationId);
          const signed = yield* documents.export(receipt.signedRevision.handle);
          yield* saveBadge("compact", signed);
          yield* verifyIndependently(signed, 1);
          const inspection = yield* core.inspect(signed, { text: true, links: true });
          expect(inspection.text[0]?.text).toContain("…");
          expect(inspection.text[0]?.text).toContain("Assinatura eletrônica");
          expect(inspection.links.map((link) => link.uri)).toContain(longVerificationUrl);
          const [display] = yield* core.renderPages(signed, { pageIndexes: [0], scale: 1 });
          expect(display?.ops.byteLength).toBeGreaterThan(0);
        }),
      30_000,
    );

    it.effect(
      "binds the exact preview, confirms concurrently once, exports, and retains the receipt",
      () =>
        Effect.gen(function* () {
          yield* TestClock.setTime(now.getTime());
          const documents = yield* Documents;
          const pdf = yield* PdfSignatures;
          const verification = yield* PdfVerification;
          const a1 = yield* A1Sessions;
          const a1Keys = yield* A1Keys;
          const pfx = yield* fixture("ecpf");
          const session = yield* a1.open({ pfx, password });
          const { certificateDer } = yield* a1Keys.certificate(session);
          const sourceBytes = yield* readPdfFixture();
          const source = yield* documents.open(sourceBytes);
          const sourceDigest = yield* documents.digest(source);
          expect(sourceDigest).toBe(yield* fingerprint(sourceBytes));
          expect((yield* pdf.fields(source)).fields).toHaveLength(0);

          const { exit, spans } = yield* recordSpans(
            Effect.gen(function* () {
              const preparation = yield* pdf.prepare(source, options(session));
              expect(preparation.widget).toEqual({
                kind: "visible",
                page: 0,
                rect: [32, 28, 192, 76],
              });
              const preview = yield* documents.export(preparation.previewRevision.handle);
              expect(yield* documents.digest(preparation.previewRevision)).toBe(
                yield* fingerprint(preview),
              );
              const sameOptions = yield* pdf.prepare(source, {
                policy: "icpBrasilAdRbV11",
                appearance: { kind: "visible" },
                field: { name: "Approval", rect: [32, 28, 192, 76], page: 0, kind: "create" },
                session,
              });
              expect(sameOptions.preparationId).toBe(preparation.preparationId);
              yield* documents.release(sameOptions.previewRevision.handle);
              yield* documents.release(source.handle);

              const [receipt, concurrent] = yield* Effect.all(
                [pdf.confirm(preparation.preparationId), pdf.confirm(preparation.preparationId)],
                { concurrency: 2 },
              );
              expect(receipt).toEqual(concurrent);
              expect(receipt).toMatchObject({
                preparationId: preparation.preparationId,
                certificateFingerprint: session.profile.fingerprintSha256,
                signedAt: now,
                fieldName: "Approval",
              });
              yield* a1.close();
              expect(yield* pdf.confirm(preparation.preparationId)).toEqual(receipt);
              const signed = yield* documents.export(receipt.signedRevision.handle);
              expect(yield* documents.digest(receipt.signedRevision)).toBe(
                yield* fingerprint(signed),
              );
              expect(signed.subarray(0, sourceBytes.byteLength)).toEqual(sourceBytes);
              expect(yield* documents.export(preparation.previewRevision.handle)).toEqual(preview);

              const [field] = (yield* pdf.fields(receipt.signedRevision)).fields;
              const range = field?.signature?.byteRange;
              if (range === undefined)
                return yield* Effect.die("The signed field requires a byte range.");
              expect(signed.subarray(0, range[1])).toEqual(preview.subarray(0, range[1]));
              expect(signed.subarray(range[2])).toEqual(preview.subarray(range[2]));
              expect(
                preview.subarray(range[1] + 1, range[2] - 1).every((byte) => byte === 48),
              ).toBe(true);
              const report = yield* verification.verify(receipt.signedRevision);
              expect(report.signatures).toMatchObject([
                {
                  fieldName: "Approval",
                  integrity: "valid",
                  coverage: { kind: "wholeFile", bytesAfter: 0 },
                  signer: { holderKind: "e-cpf" },
                  trust: "notEvaluated",
                  revocation: { kind: "notChecked" },
                },
              ]);
              for (const [at, trust] of [
                [now, "trusted"],
                [new Date(session.profile.notAfter.getTime() + 1), "untrusted"],
              ] satisfies ReadonlyArray<readonly [Date, "trusted" | "untrusted"]>) {
                const evaluated = yield* verification.verify(receipt.signedRevision, {
                  trust: [certificateDer],
                  at,
                });
                expect(evaluated.signatures[0]).toMatchObject({
                  integrity: "valid",
                  trust,
                  revocation: { kind: "notChecked" },
                });
              }
              const tampered = signed.slice();
              tampered[7] = 0x36;
              const tamperedRef = yield* documents.open(tampered);
              expect((yield* verification.verify(tamperedRef)).signatures[0]?.integrity).toBe(
                "invalid",
              );
              const badCms = signed.slice();
              badCms[range[2] - 2] = 0x66;
              const badCmsRef = yield* documents.open(badCms);
              expect((yield* verification.verify(badCmsRef)).signatures[0]).toMatchObject({
                integrity: "invalid",
                coverage: { kind: "wholeFile", bytesAfter: 0 },
              });
              yield* pdf.release(preparation.preparationId);
              yield* pdf.release(preparation.preparationId);
              expect(yield* Effect.flip(pdf.confirm(preparation.preparationId))).toMatchObject({
                code: "preparationUnknown",
              });
              return signed;
            }),
          );
          const signed = yield* exit;
          expect(spans.filter(({ name }) => name === "local.a1.sign")).toHaveLength(1);
          const pdfSpans = spans.filter(({ name }) => name.startsWith("local.pdf."));
          for (const name of ["prepare", "confirm", "cms", "selfVerify"]) {
            expect(pdfSpans.some((span) => span.name === `local.pdf.${name}`)).toBe(true);
          }
          for (const span of pdfSpans) {
            expect(
              Object.keys(span.attributes)
                .filter((key) => key !== "code.stacktrace")
                .every((key) => ["byteLength", "holderKind", "policy", "outcome"].includes(key)),
            ).toBe(true);
          }
          const telemetry = JSON.stringify(
            spans.map(({ attributes, events, status }) => ({ attributes, events, status })),
          );
          for (const value of [
            "changeit",
            "Approval",
            session.profile.subjectName,
            session.profile.fingerprintSha256,
            sourceDigest,
          ]) {
            expect(telemetry).not.toContain(value);
          }
          yield* verifyIndependently(signed, 1);
        }),
      30_000,
    );

    it.effect("fails self-verification when the session signs with a foreign key", () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(now.getTime());
        const documents = yield* Documents;
        const verification = yield* PdfVerification;
        const a1 = yield* A1Sessions;
        const foreign = yield* openA1RawSigner({
          pfx: Redacted.value(yield* fixture("ecnpj")),
          password,
          hashes: ["sha256"],
        });
        const person = yield* a1.open({ pfx: yield* fixture("ecpf"), password });
        const source = yield* documents.open(yield* readPdfFixture());
        const keys = yield* A1Keys;
        const forged = A1Keys.of({
          ...keys,
          sign: (_sessionId, _generation, data) =>
            foreign.sign(data, "sha256").pipe(Effect.map((signed) => new Uint8Array(signed))),
        });
        yield* Effect.gen(function* () {
          const pdf = yield* PdfSignatures;
          const preparation = yield* pdf.prepare(source, { ...options(person), policy: "cades" });
          expect(yield* Effect.flip(pdf.confirm(preparation.preparationId))).toMatchObject({
            code: "selfVerificationFailed",
            check: "cmsSignature",
          });
        }).pipe(
          Effect.provide(
            Layer.fresh(pdfSignaturesLayer).pipe(Layer.provide(Layer.succeed(A1Keys, forged))),
          ),
        );
        const pdf = yield* PdfSignatures;
        const retried = yield* pdf.prepare(source, {
          ...options(person, "Retry"),
          policy: "cades",
        });
        const receipt = yield* pdf.confirm(retried.preparationId);
        expect((yield* verification.verify(receipt.signedRevision)).signatures[0]?.integrity).toBe(
          "valid",
        );
      }),
    );

    it.effect("never resurrects a closed session", () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(now.getTime());
        const a1 = yield* A1Sessions;
        const keys = yield* A1Keys;
        const pdf = yield* PdfSignatures;
        const documents = yield* Documents;
        const source = yield* documents.open(yield* readPdfFixture());
        const person = yield* a1.open({ pfx: yield* fixture("ecpf"), password });
        const prepared = yield* pdf.prepare(source, options(person));
        yield* a1.close(person.generation);
        expect(Object.keys(a1).sort()).toEqual(["close", "details", "open", "validate"]);
        for (const attempt of [
          a1.validate(person),
          a1.details(person),
          keys.certificate(person),
          keys.sign(person.sessionId, person.generation, new Uint8Array([1, 2, 3])),
          pdf.confirm(prepared.preparationId),
          pdf.prepare(source, options(person, "Closed")),
        ]) {
          expect(yield* Effect.flip(attempt)).toMatchObject({ code: "staleGeneration" });
        }
        yield* a1.close(person.generation);
        const reopened = yield* a1.open({ pfx: yield* fixture("ecpf"), password });
        expect(reopened.sessionId).not.toBe(person.sessionId);
        expect(yield* Effect.flip(a1.validate(person))).toMatchObject({
          code: "staleGeneration",
        });
        expect(
          yield* Effect.flip(a1.validate({ ...person, generation: reopened.generation })),
        ).toMatchObject({ code: "sessionClosed" });
        yield* a1.validate(reopened);
      }),
    );

    it.effect("rejects replaced sessions, and checks expiration at confirmation time", () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(now.getTime());
        const a1 = yield* A1Sessions;
        const pdf = yield* PdfSignatures;
        const documents = yield* Documents;
        const source = yield* documents.open(yield* readPdfFixture());
        const person = yield* a1.open({ pfx: yield* fixture("ecpf"), password });
        const first = yield* pdf.prepare(source, options(person));
        const company = yield* a1.open({ pfx: yield* fixture("ecnpj"), password });
        expect(yield* Effect.flip(pdf.confirm(first.preparationId))).toMatchObject({
          code: "staleGeneration",
        });
        const second = yield* pdf.prepare(source, options(company));
        expect(first.preparationId).not.toBe(second.preparationId);
        yield* TestClock.setTime(company.profile.notAfter.getTime() + 1);
        expect(yield* Effect.flip(pdf.confirm(second.preparationId))).toMatchObject({
          code: "certificateExpired",
        });
        yield* a1.close();
        expect(yield* Effect.flip(pdf.confirm(second.preparationId))).toMatchObject({
          code: "staleGeneration",
        });
      }),
    );

    it.effect("fills an existing widget and rejects missing or already signed fields", () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(now.getTime());
        const documents = yield* Documents;
        const pdf = yield* PdfSignatures;
        const verification = yield* PdfVerification;
        const a1 = yield* A1Sessions;
        const session = yield* a1.open({ pfx: yield* fixture("ecnpj"), password });
        const core = yield* PdfCore;
        const sourceBytes = yield* readPdfFixture();
        const { nextObjectNumber, pages } = yield* core.document(sourceBytes);
        const page = pages[0]?.ref;
        if (page === undefined) return yield* Effect.die("A fixture page is required.");
        const widget = { number: nextObjectNumber, generation: 0 };
        const widgetRef = `${widget.number} ${widget.generation} R`;
        const unsigned = yield* core.edit(
          sourceBytes,
          [
            {
              op: "setObject",
              ref: widget,
              value: `<< /Type /Annot /Subtype /Widget /FT /Sig /T (Existing) /F 4 /Rect [32 28 192 76] /P ${page.number} ${page.generation} R >>`,
            },
            {
              op: "append",
              target: { base: { kind: "page", pageIndex: 0 } },
              key: "Annots",
              value: widgetRef,
            },
            {
              op: "set",
              target: { base: { kind: "catalog" } },
              key: "AcroForm",
              value: `<< /Fields [${widgetRef}] >>`,
            },
          ],
          { mode: "rewrite" },
        );
        const source = yield* documents.open(unsigned);
        const existing = {
          ...options(session),
          field: { kind: "existing", name: "Existing" },
        } satisfies PdfPrepareOptions;
        expect((yield* pdf.fields(source)).fields).toMatchObject([
          { name: "Existing", signed: false },
        ]);
        expect(
          yield* Effect.flip(
            pdf.prepare(source, {
              ...existing,
              field: { kind: "existing", name: "Missing" },
            }),
          ),
        ).toMatchObject({ code: "fieldNotFound" });
        const prepared = yield* pdf.prepare(source, {
          ...existing,
          appearance: { kind: "visible" },
        });
        expect(prepared.widget).toEqual({ kind: "visible", page: 0, rect: [32, 28, 192, 76] });
        const receipt = yield* pdf.confirm(prepared.preparationId);
        expect((yield* verification.verify(receipt.signedRevision)).signatures).toMatchObject([
          { integrity: "valid", signer: { holderKind: "e-cnpj" } },
        ]);
        expect(yield* Effect.flip(pdf.prepare(receipt.signedRevision, existing))).toMatchObject({
          code: "fieldSigned",
        });
      }),
    );

    it.effect(
      "co-signs 1.x and 2.0 revisions and reports the first signature's coverage",
      () =>
        Effect.gen(function* () {
          yield* TestClock.setTime(now.getTime());
          const documents = yield* Documents;
          const pdf = yield* PdfSignatures;
          const verification = yield* PdfVerification;
          const a1 = yield* A1Sessions;
          const pfx = yield* fixture("ecpf");
          const first = yield* a1.open({ pfx, password });
          const source = yield* readPdfFixture();
          const fromV1 = yield* readPdfFixture("icp-signed.pdf");
          const prepared = yield* pdf.prepare(yield* documents.open(source), options(first));
          const receipt = yield* pdf.confirm(prepared.preparationId);
          const fromV2 = yield* documents.export(receipt.signedRevision.handle);
          const second = yield* a1.open({ pfx: yield* fixture("ecnpj"), password });

          const footer = encoder.encode("\r\nrodape do portal\r\n");
          const withFooter = new Uint8Array([...fromV2, ...footer]);
          for (const original of [fromV1, fromV2, withFooter]) {
            const preceding = yield* documents.open(original);
            const preparation = yield* pdf.prepare(preceding, options(second, "Co-approval"));
            const cosigned = yield* pdf.confirm(preparation.preparationId);
            const exported = yield* documents.export(cosigned.signedRevision.handle);
            expect(exported.subarray(0, original.byteLength)).toEqual(original);
            const { signatures } = yield* verification.verify(cosigned.signedRevision);
            expect(signatures).toMatchObject([
              {
                integrity: "valid",
                coverage: {
                  kind: "partial",
                  bytesAfter:
                    exported.byteLength - (original === withFooter ? fromV2 : original).byteLength,
                },
                changes: { unknown: [], pageContentChanged: false },
              },
              { integrity: "valid", coverage: { kind: "wholeFile", bytesAfter: 0 } },
            ]);
            if (original === withFooter) {
              const core = yield* PdfCore;
              const changed = yield* core.edit(
                exported,
                [
                  {
                    op: "set",
                    target: { base: { kind: "page", pageIndex: 0 } },
                    key: "Rotate",
                    value: "90",
                  },
                ],
                { mode: "incremental" },
              );
              expect(
                (yield* core.revisionChanges(changed, fromV2.byteLength)).pageContentChanged,
              ).toBe(true);
              expect(
                (yield* Effect.flip(core.revisionChanges(exported, original.byteLength))).code,
              ).toBe("pdfCore.INCOMPLETE_REVISION");
            }
            yield* verifyIndependently(exported, 2);
          }
        }),
      30_000,
    );

    it.effect("reports damaged cross-references on a prefixed signed PDF", () =>
      Effect.gen(function* () {
        const documents = yield* Documents;
        const pdf = yield* PdfSignatures;
        const signed = yield* readPdfFixture("icp-signed.pdf");
        const prefixed = new Uint8Array([
          ...encoder.encode("lixo antes do cabecalho\n"),
          ...signed,
        ]);
        const revision = yield* documents.open(prefixed);
        expect(yield* Effect.flip(pdf.fields(revision))).toMatchObject({
          pdfCode: "pdfCore.DAMAGED_XREF",
        });
      }),
    );

    it.effect("distinguishes permitted signing from incremental page changes", () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(now.getTime());
        const documents = yield* Documents;
        const pdf = yield* PdfSignatures;
        const verification = yield* PdfVerification;
        const a1 = yield* A1Sessions;
        const core = yield* PdfCore;
        const session = yield* a1.open({ pfx: yield* fixture("ecpf"), password });
        const source = yield* documents.open(shadowFixture());
        const prepared = yield* pdf.prepare(source, {
          ...options(session, "Certification"),
          appearance: { kind: "none" },
          docMdp: 2,
        });
        const { signedRevision } = yield* pdf.confirm(prepared.preparationId);
        const signed = yield* documents.export(signedRevision.handle);
        const approval = yield* pdf.prepare(signedRevision, {
          ...options(session, "Approval"),
          appearance: { kind: "none" },
        });
        const cosigned = (yield* pdf.confirm(approval.preparationId)).signedRevision;
        expect((yield* verification.verify(cosigned)).signatures[0]).toMatchObject({
          integrity: "valid",
          mdp: { violations: [], pageContentViolation: false },
        });
        expect((yield* verification.compare(source, cosigned)).verdict).toBe("signedAsExpected");

        const changes: ReadonlyArray<PdfCoreEditOperation> = [
          {
            op: "setStream",
            ref: { number: 4, generation: 0 },
            dict: "<< >>",
            data: encoder.encode("q 0 1 0 rg 20 20 120 40 re f Q"),
            compress: false,
          },
          ...["[4 0 R 5 0 R]", "6 0 R", "[4 0 R 5 0 R 6 0 R]"].map(
            (value) =>
              ({
                op: "set",
                target: { base: { kind: "page", pageIndex: 0 } },
                key: "Contents",
                value,
              }) satisfies PdfCoreEditOperation,
          ),
        ];
        for (const change of changes) {
          const updated = yield* core.edit(signed, [change], { mode: "incremental" });
          const revision = yield* documents.open(updated);
          expect((yield* verification.verify(revision)).signatures).toMatchObject([
            {
              integrity: "valid",
              coverage: { kind: "partial" },
              changes: { pageContentChanged: true },
              mdp: { pageContentViolation: true },
            },
          ]);
          const comparison = yield* verification.compare(source, revision);
          expect(comparison.verdict).toBe("modifiedAfterSigning");
          expect(comparison.reasons).toContain("pageContentChanged");
          expect(comparison.reasons).toContain("mdpViolation");
        }

        const overlay: PdfCoreEditOperation = {
          op: "append",
          target: { base: { kind: "page", pageIndex: 0 } },
          key: "Annots",
          value: "<< /Type /Annot /Subtype /Square /Rect [0 0 320 400] /IC [1 1 1] /F 4 >>",
        };
        const overlaid = yield* documents.open(
          yield* core.edit(signed, [overlay], { mode: "incremental" }),
        );
        expect((yield* verification.verify(overlaid)).signatures).toMatchObject([
          { integrity: "valid", coverage: { kind: "partial" }, mdp: { violations: [{}] } },
        ]);
        const overlayComparison = yield* verification.compare(source, overlaid);
        expect(overlayComparison.verdict).toBe("modifiedAfterSigning");
        expect(overlayComparison.reasons).toContain("mdpViolation");

        const approved = (yield* pdf.confirm(
          (yield* pdf.prepare(source, {
            ...options(session, "Approval"),
            appearance: { kind: "none" },
          })).preparationId,
        )).signedRevision;
        const approvedBytes = yield* documents.export(approved.handle);
        for (const change of [...changes, overlay]) {
          const revision = yield* documents.open(
            yield* core.edit(approvedBytes, [change], { mode: "incremental" }),
          );
          expect((yield* verification.verify(revision)).signatures).toMatchObject([
            { integrity: "valid", coverage: { kind: "partial" } },
          ]);
          const comparison = yield* verification.compare(source, revision);
          expect(comparison.verdict).toBe("modifiedAfterSigning");
        }
      }),
    );

    it.effect("keeps equal-length appends isolated in the same signing allocation", () =>
      Effect.gen(function* () {
        const core = yield* PdfCore;
        const bytes = shadowFixture();
        const signing = yield* core.openSigningDocument([bytes], 16_384);
        const [first, other] = yield* Effect.forEach(["First", "Other"], (name) =>
          signing.prepare({
            field: { kind: "create", page: 0, name, rect: [0, 0, 0, 0] },
            appearance: { kind: "none" },
            date: "D:20270101000000Z",
            contentsCapacity: 64,
          }),
        );
        if (first === undefined || other === undefined)
          return yield* Effect.die("Expected appends.");
        expect(first.appendix.byteLength).toBe(other.appendix.byteLength);
        const expired = yield* signing.withAppendix(first.appendix, (view) => Effect.succeed(view));
        if (expired._tag === "None") return yield* Effect.die("Expected a resident appendix.");
        for (const [name, { appendix }] of [
          ["First", first],
          ["Other", other],
          ["First", first],
        ] satisfies ReadonlyArray<readonly [string, typeof first]>) {
          const end = bytes.byteLength + appendix.byteLength;
          const changes = yield* signing.withAppendix(appendix, ({ changes }) => changes(end));
          expect(changes).toMatchObject({
            _tag: "Some",
            value: { policies: [{ fieldName: name }] },
          });
        }
        expect(
          yield* Effect.flip(expired.value.changes(bytes.byteLength + first.appendix.byteLength)),
        ).toMatchObject({ code: "pdfCore.INVALID_PDF" });
        expect((yield* signing.fields).fields).toEqual([]);
      }).pipe(Effect.scoped),
    );

    it.effect("rejects signature ranges that miss Contents or cover bytes twice", () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(now.getTime());
        const documents = yield* Documents;
        const pdf = yield* PdfSignatures;
        const verification = yield* PdfVerification;
        const a1 = yield* A1Sessions;
        const session = yield* a1.open({ pfx: yield* fixture("ecpf"), password });
        const source = yield* documents.open(shadowFixture());
        const prepared = yield* pdf.prepare(source, {
          ...options(session),
          appearance: { kind: "none" },
        });
        const { signedRevision } = yield* pdf.confirm(prepared.preparationId);
        const signed = yield* documents.export(signedRevision.handle);
        const range = (yield* pdf.fields(signedRevision)).fields[0]?.signature?.byteRange;
        const rangeStart = new TextDecoder("latin1").decode(signed).indexOf("/ByteRange [");
        if (range === undefined || rangeStart < 0)
          return yield* Effect.die("Expected a ByteRange.");

        const [, firstLength, secondStart, secondLength] = range;
        for (const [first, second] of [
          [firstLength + 1, secondStart],
          [firstLength, firstLength - 1],
        ]) {
          if (first === undefined || second === undefined)
            return yield* Effect.die("Missing offset.");
          const malformed = signed.slice();
          const values = [0, first, second, secondStart + secondLength - second];
          malformed.set(
            encoder.encode(values.map((value) => value.toString().padStart(10, "0")).join(" ")),
            rangeStart + "/ByteRange [".length,
          );
          const revision = yield* documents.open(malformed);
          expect((yield* verification.verify(revision)).signatures).toMatchObject([
            { integrity: "invalid", coverage: { kind: "invalid" } },
          ]);
          expect((yield* verification.compare(source, revision)).verdict).toBe("integrityFailure");
        }
      }),
    );

    it.effect("rejects oversize CMS and refuses a valid PDF certified with DocMDP P=1", () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(now.getTime());
        const core = yield* PdfCore;
        const pdf = yield* PdfSignatures;
        const a1 = yield* A1Sessions;
        const a1Keys = yield* A1Keys;
        const documents = yield* Documents;
        const pfx = yield* fixture("ecpf");
        const session = yield* a1.open({ pfx, password });
        const source = yield* readPdfFixture();
        const request = {
          field: { kind: "create", name: "Certifier", page: 0, rect: [0, 0, 0, 0] },
          appearance: { kind: "none" },
          date: "D:20270101000000Z",
          docMdp: 1,
          contentsCapacity: 4096,
        } satisfies Parameters<typeof core.prepareSignature>[1];
        const prepared = yield* core.prepareSignature(source, request);
        const { cms: signer } = yield* a1Keys.certificate(session);
        const bindCms = yield* signer;
        const detached = yield* bindCms({ messageDigest: prepared.sha256 });
        const cms = yield* detached.sign((attributes) =>
          a1Keys.sign(session.sessionId, session.generation, attributes),
        );
        expect(yield* detached.verify(cms)).toBe(true);
        const changedDigest = new Uint8Array(prepared.sha256).map((byte) => byte ^ 1);
        const other = yield* bindCms({ messageDigest: changedDigest });
        expect(yield* other.verify(cms)).toBe(false);
        const invalid = new Uint8Array(cms);
        invalid[invalid.length - 1] = (invalid[invalid.length - 1] ?? 0) ^ 1;
        expect(yield* detached.verify(invalid)).toBe(false);
        const padded = new Uint8Array(cms.length + 1);
        padded.set(cms);
        expect(yield* detached.verify(padded)).toBe(true);
        padded[cms.length] = 1;
        expect(yield* detached.verify(padded)).toBe(false);
        const small = yield* core.prepareSignature(source, { ...request, contentsCapacity: 8 });
        expect(yield* Effect.flip(embedPreparedSignature(small, cms))).toMatchObject({
          code: "signatureTooLarge",
        });
        const signed = yield* embedPreparedSignature(prepared, cms);
        yield* verifyIndependently(signed, 1);
        const certified = yield* documents.open(signed);
        expect((yield* pdf.fields(certified)).docMdp).toBe(1);
        expect(yield* Effect.flip(pdf.prepare(certified, options(session)))).toMatchObject({
          code: "documentLocked",
        });
        expect(yield* Clock.currentTimeMillis).toBe(now.getTime());
      }),
    );

    it.effect(
      "co-signs existing fields of a linearized PDF whose AcroForm lives in the main section",
      () =>
        Effect.gen(function* () {
          yield* TestClock.setTime(now.getTime());
          const documents = yield* Documents;
          const pdf = yield* PdfSignatures;
          const verification = yield* PdfVerification;
          const a1 = yield* A1Sessions;
          const linearized = yield* rewriteWithQpdf(twoPageFormFixture(), ["--linearize"]);
          const text = new TextDecoder("latin1").decode(linearized);
          expect(text.slice(0, 1024)).toContain("/Linearized");
          expect(text).toMatch(/\/AcroForm \d+ 0 R/);
          expect(text).toMatch(/\/Fields \d+ 0 R/);
          const opened = yield* documents.open(linearized);
          expect((yield* pdf.fields(opened)).fields.map(({ name }) => name).sort()).toEqual([
            "Contratada",
            "Contratante",
          ]);
          const revision = yield* Effect.reduce(
            [
              ["Contratante", "ecpf"],
              ["Contratada", "ecnpj"],
            ] satisfies Array<[string, "ecpf" | "ecnpj"]>,
            () => opened,
            (current, [name, holder]) =>
              Effect.gen(function* () {
                const session = yield* a1.open({ pfx: yield* fixture(holder), password });
                const preparation = yield* pdf.prepare(current, {
                  ...options(session, name),
                  field: { kind: "existing", name },
                  appearance: { kind: "badge" },
                });
                const signed = (yield* pdf.confirm(preparation.preparationId)).signedRevision;
                yield* TestClock.adjust("1 minute");
                return signed;
              }),
          );
          const report = yield* verification.verify(revision);
          expect(
            report.signatures.map(({ fieldName, integrity }) => [fieldName, integrity]),
          ).toEqual([
            ["Contratante", "valid"],
            ["Contratada", "valid"],
          ]);
          expect(
            (yield* pdf.fields(revision)).fields.every(({ signature }) => signature !== undefined),
          ).toBe(true);
          yield* verifyIndependently(yield* documents.export(revision.handle), 2);
        }),
      30_000,
    );

    it.effect.each([
      ["an approval", undefined, []],
      ["a DocMDP P=1 certification", 1, []],
      ["a linearized approval", undefined, ["--linearize"]],
    ] satisfies ReadonlyArray<readonly [string, 1 | undefined, ReadonlyArray<string>]>)(
      "refuses an update hidden behind startxref 0 after %s",
      ([, docMdp, qpdf]) =>
        Effect.gen(function* () {
          yield* TestClock.setTime(now.getTime());
          const documents = yield* Documents;
          const pdf = yield* PdfSignatures;
          const verification = yield* PdfVerification;
          const a1 = yield* A1Sessions;
          const core = yield* PdfCore;
          const session = yield* a1.open({ pfx: yield* fixture("ecpf"), password });
          const fixtureBytes = yield* readPdfFixture();
          const input =
            qpdf.length === 0 ? fixtureBytes : yield* rewriteWithQpdf(fixtureBytes, qpdf);
          const preparation = yield* pdf.prepare(yield* documents.open(input), {
            ...options(session),
            ...(docMdp === undefined ? {} : { docMdp }),
          });
          const signed = yield* documents.export(
            (yield* pdf.confirm(preparation.preparationId)).signedRevision.handle,
          );
          const edited = yield* core.edit(
            signed,
            [{ op: "set", target: { base: { kind: "catalog" } }, key: "Lang", value: "(xx)" }],
            { mode: "incremental" },
          );
          const visible = yield* verification.verify(yield* documents.open(edited));
          expect(visible.signatures[0]?.coverage.kind).toBe("partial");
          expect(visible.signatures[0]?.changes?.recognised.length ?? 0).toBeGreaterThan(0);
          const hidden = hideUpdateBehindZeroStartxref(edited);
          const outcome = yield* Effect.exit(
            documents.open(hidden).pipe(Effect.flatMap((ref) => verification.verify(ref))),
          );
          expect(Exit.isFailure(outcome) && Cause.hasDies(outcome.cause)).toBe(false);
          expect(
            Exit.isFailure(outcome) ? Cause.squash(outcome.cause) : outcome.value,
          ).toMatchObject({
            code: "pdfReadFailed",
          });
        }),
      30_000,
    );

    it.effect.each([
      ["an xref table", ["--linearize"]],
      ["object streams", ["--linearize", "--object-streams=generate"]],
    ] satisfies ReadonlyArray<readonly [string, ReadonlyArray<string>]>)(
      "signs and co-signs a linearized PDF with %s",
      ([, args]) =>
        Effect.gen(function* () {
          yield* TestClock.setTime(now.getTime());
          const documents = yield* Documents;
          const pdf = yield* PdfSignatures;
          const verification = yield* PdfVerification;
          const a1 = yield* A1Sessions;
          const linearized = yield* rewriteWithQpdf(yield* readPdfFixture(), args);
          expect(new TextDecoder().decode(linearized.subarray(0, 1024))).toContain("/Linearized");
          const opened = yield* documents.open(linearized);
          const revision = yield* Effect.reduce(
            ["ecpf", "ecnpj"] satisfies Array<"ecpf" | "ecnpj">,
            () => opened,
            (current, holder, index) =>
              Effect.gen(function* () {
                const session = yield* a1.open({ pfx: yield* fixture(holder), password });
                const preparation = yield* pdf.prepare(current, {
                  ...options(session, `Signer${index}`),
                  field: {
                    kind: "create",
                    name: `Signer${index}`,
                    page: 0,
                    rect: [32 + index * 200, 28, 222 + index * 200, 98],
                  },
                  appearance: { kind: "badge" },
                });
                const signed = (yield* pdf.confirm(preparation.preparationId)).signedRevision;
                yield* TestClock.adjust("1 minute");
                return signed;
              }),
          );
          expect((yield* verification.verify(revision)).signatures).toMatchObject([
            { integrity: "valid", coverage: { kind: "partial" } },
            { integrity: "valid", coverage: { kind: "wholeFile" } },
          ]);
          yield* verifyIndependently(yield* documents.export(revision.handle), 2);
        }),
      30_000,
    );

    it.effect(
      "keeps every earlier signature valid across ten sequential signers",
      () =>
        Effect.gen(function* () {
          yield* TestClock.setTime(now.getTime());
          const documents = yield* Documents;
          const pdf = yield* PdfSignatures;
          const verification = yield* PdfVerification;
          const a1 = yield* A1Sessions;
          const names = Array.from({ length: 10 }, (_, index) => `Signatario${index + 1}`);
          const field = (index: number): PdfCoreNewSignatureFields[number] => ({
            name: `Signatario${index + 1}`,
            page: 0,
            rect: [
              32 + (index % 2) * 270,
              28 + Math.floor(index / 2) * 60,
              282 + (index % 2) * 270,
              80 + Math.floor(index / 2) * 60,
            ],
          });
          const fielded = yield* pdf.addFields(yield* documents.open(yield* readPdfFixture()), [
            field(0),
            ...names.slice(1).map((_, index) => field(index + 1)),
          ]);
          const revision = yield* Effect.reduce(
            names,
            () => fielded,
            (current, name, index) =>
              Effect.gen(function* () {
                const session = yield* a1.open({
                  pfx: yield* fixture(index % 2 === 0 ? "ecpf" : "ecnpj"),
                  password,
                });
                const preparation = yield* pdf.prepare(current, {
                  ...options(session, name),
                  field: { kind: "existing", name },
                  appearance: { kind: "badge" },
                });
                const signed = (yield* pdf.confirm(preparation.preparationId)).signedRevision;
                const report = yield* verification.verify(signed);
                expect(report.signatures).toHaveLength(index + 1);
                expect(
                  report.signatures.every(
                    ({ integrity, changes }) =>
                      integrity === "valid" && changes?.pageContentChanged !== true,
                  ),
                ).toBe(true);
                yield* TestClock.adjust("1 minute");
                return signed;
              }),
          );
          const fields = (yield* pdf.fields(revision)).fields;
          expect(fields.filter(({ signature }) => signature !== undefined)).toHaveLength(10);
          yield* verifyIndependently(yield* documents.export(revision.handle), 10);
        }),
      60_000,
    );

    it.effect("adds the badge verification link only with the first signature", () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(now.getTime());
        const documents = yield* Documents;
        const pdf = yield* PdfSignatures;
        const a1 = yield* A1Sessions;
        const core = yield* PdfCore;
        const validarLinks = (bytes: Uint8Array) =>
          core
            .inspect(bytes, { text: false, links: true })
            .pipe(
              Effect.map(
                ({ links }) =>
                  links.filter(({ uri }) => uri === "https://validar.iti.gov.br").length,
              ),
            );
        const opened = yield* documents.open(yield* readPdfFixture());
        const counts: Array<number> = [];
        const revision = yield* Effect.reduce(
          ["ecpf", "ecnpj", "ecpf"] satisfies Array<"ecpf" | "ecnpj">,
          () => opened,
          (current, holder, index) =>
            Effect.gen(function* () {
              const session = yield* a1.open({ pfx: yield* fixture(holder), password });
              const preparation = yield* pdf.prepare(current, {
                ...options(session, `Badge${index}`),
                field: {
                  kind: "create",
                  name: `Badge${index}`,
                  page: 0,
                  rect: [32, 28 + index * 80, 252, 98 + index * 80],
                },
                appearance: { kind: "badge" },
              });
              const signed = (yield* pdf.confirm(preparation.preparationId)).signedRevision;
              counts.push(yield* validarLinks(yield* documents.export(signed.handle)));
              return signed;
            }),
        );
        expect(counts).toEqual([1, 1, 1]);
        const { signatures } = yield* (yield* PdfVerification).verify(revision);
        expect(signatures).toHaveLength(3);
        for (const { integrity, changes } of signatures.slice(0, -1)) {
          expect(integrity).toBe("valid");
          expect(changes?.unknown).toEqual([]);
          expect(changes?.pageContentChanged).toBe(false);
          expect(
            changes?.recognised.every(({ kind }) =>
              ["signature", "signatureField", "widgetAppearance", "acroForm"].includes(kind),
            ),
          ).toBe(true);
        }
        yield* verifyIndependently(yield* documents.export(revision.handle), 3);
      }),
    );

    it.effect("reserves the measured prepared payload before copying it out of the PDF core", () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(now.getTime());
        const documents = yield* Documents;
        const pdf = yield* PdfSignatures;
        const session = yield* (yield* A1Sessions).open({ pfx: yield* fixture("ecpf"), password });
        const source = yield* documents.open(yield* readPdfFixture());
        const owner = Symbol("batch");
        const sizes: Array<{
          readonly appendixBytes: number;
          readonly preparedPayloadBytes: number;
          readonly previewBytes: number;
        }> = [];
        const { exit, spans } = yield* recordSpans(
          pdf.prepare(source, options(session), {
            identity: owner,
            nonce: "refused",
            reserve: (reservation) => {
              sizes.push(reservation);
              return Effect.fail(new LocalError({ code: "itemExceedsBudget" }));
            },
          }),
        );
        expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toMatchObject({
          code: "itemExceedsBudget",
        });
        expect(sizes).toHaveLength(1);
        const [refused] = sizes;
        expect(refused?.preparedPayloadBytes).toBeGreaterThan(refused?.appendixBytes ?? Infinity);
        expect(refused?.previewBytes).toBe(source.byteLength + (refused?.appendixBytes ?? 0));
        expect(
          spans.filter(
            ({ name, attributes }) =>
              name === "pdfCore.wasm.copyOut" &&
              attributes["signature_kit.pdf_core.operation"] === "pdfCore.prepareSignature",
          ),
        ).toEqual([]);
        const accepted = yield* pdf.prepare(source, options(session), {
          identity: owner,
          nonce: "accepted",
          reserve: (reservation) => Effect.sync(() => sizes.push(reservation)),
        });
        expect(sizes[1]).toEqual(refused);
        expect(accepted.previewRevision.byteLength).toBe(refused?.previewBytes);
        yield* pdf.release(accepted.preparationId, owner);
        yield* documents.release(accepted.previewRevision.handle);
      }),
    );

    it.effect("keeps the CMS cause of a rejected document timestamp token", () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(now.getTime());
        const documents = yield* Documents;
        const pdf = yield* PdfSignatures;
        const session = yield* (yield* A1Sessions).open({ pfx: yield* fixture("ecpf"), password });
        const source = yield* documents.open(yield* readPdfFixture());
        const preparation = yield* pdf.prepare(source, options(session));
        const { signedRevision } = yield* pdf.confirm(preparation.preparationId);
        const malformed = yield* Effect.flip(
          pdf.addDocumentTimestamp(signedRevision, Uint8Array.of(0x30, 0x03, 1, 2, 3)),
        );
        expect(malformed).toMatchObject({ code: "documentTimestampFailed" });
        expect(malformed.cmsCode).toEqual(expect.stringMatching(/^cms\./));
        expect(malformed.pdfCode).toBeUndefined();
      }),
    );

    it.effect(
      "keeps the active generation's badge cache when a stale generation of another session id renders",
      () =>
        Effect.gen(function* () {
          yield* TestClock.setTime(now.getTime());
          const render = yield* makeSignatureBadge(yield* ComposeRuntime);
          const session = yield* (yield* A1Sessions).open({
            pfx: yield* fixture("ecpf"),
            password,
          });
          const { profile } = yield* (yield* A1Keys).certificate(session);
          const draw = (generation: number) =>
            render(
              { sessionId: `00000000-0000-4000-8000-00000000000${generation}`, generation },
              [220, 70],
              { kind: "badge" },
              profile,
              now,
              "electronic",
            );
          const current = yield* draw(2);
          const stale = yield* draw(1);
          expect(yield* draw(2)).toBe(current);
          expect(yield* draw(1)).not.toBe(stale);
          const next = yield* draw(3);
          expect(yield* draw(3)).toBe(next);
          expect(yield* draw(2)).not.toBe(current);
        }),
    );

    it.effect("prints the holder name without its document and follows the certificate kind", () =>
      Effect.gen(function* () {
        const render = yield* makeSignatureBadge(yield* ComposeRuntime);
        const session = yield* (yield* A1Sessions).open({
          pfx: yield* fixture("ecpf"),
          password,
        });
        const { profile } = yield* (yield* A1Keys).certificate(session);
        const shown = Effect.fn(function* (holder: Partial<typeof profile>) {
          const pdf = yield* render(
            session,
            [220, 70],
            { kind: "badge", variant: "full" },
            { ...profile, ...holder },
            now,
            "electronic",
          );
          return (yield* plainText(pdf)).replace(/\s+/g, " ");
        });
        const brazilian = { ...profile.brazilian, cpf: "12345678909", cnpj: "12345678000195" };
        const person = yield* shown({
          holderKind: "e-cpf",
          subjectName: "MARIA DE SOUZA:12345678909",
          brazilian,
        });
        expect(person).toContain("MARIA DE SOUZA");
        expect(person.match(/456\.789/g)).toHaveLength(1);
        expect(person).not.toContain("12.345.678/0001-95");
        const company = yield* shown({
          holderKind: "e-cnpj",
          subjectName: "ACME LTDA:12345678000195",
          brazilian,
        });
        expect(company).toContain("ACME LTDA");
        expect(company).not.toContain("12345678000195");
        expect(company).toContain("12.345.678/0001-95");
      }),
    );

    it.effect("snapshots the session binding and signing time at preparation", () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(now.getTime());
        const documents = yield* Documents;
        const pdf = yield* PdfSignatures;
        const session = yield* (yield* A1Sessions).open({ pfx: yield* fixture("ecpf"), password });
        const source = yield* documents.open(yield* readPdfFixture());
        const binding = { sessionId: session.sessionId, generation: session.generation };
        const preparation = yield* pdf.prepare(source, { ...options(session), session: binding });
        binding.sessionId = "00000000-0000-4000-8000-000000000000";
        binding.generation = session.generation + 7;
        expect(preparation.binding.session).toEqual({
          sessionId: session.sessionId,
          generation: session.generation,
        });
        const receipt = yield* pdf.confirm(preparation.preparationId);
        expect(receipt.signedAt).toEqual(now);
        receipt.signedAt.setTime(0);
        const again = yield* pdf.confirm(preparation.preparationId);
        expect(again.signedAt).toEqual(now);
        expect(again.receiptId).toBe(receipt.receiptId);
      }),
    );
  });
});

describe("signature badge copy", () => {
  it("masks CPF by exposing only the middle six digits and formats CNPJ in full", () => {
    expect(formatBadgeDocumentId("00012345600")).toBe("***.123.456-**");
    expect(formatBadgeDocumentId("12345678000190")).toBe("12.345.678/0001-90");
  });

  it("formats the signing time like the pt-BR short São Paulo date and time", () => {
    const reference = new Intl.DateTimeFormat("pt-BR", {
      dateStyle: "short",
      timeStyle: "short",
      timeZone: "America/Sao_Paulo",
    });
    const dates = [
      new Date(Date.UTC(1950, 0, 1)),
      new Date(Date.UTC(9999, 11, 31, 23, 59, 59, 999)),
      new Date(Date.UTC(2025, 11, 31, 23, 59, 59, 999)),
      new Date(Date.UTC(2026, 0, 1, 0, 0)),
      new Date(Date.UTC(2026, 11, 8, 9, 5, 59)),
      new Date(Date.UTC(2024, 1, 29, 12, 30)),
      new Date(0),
    ];
    for (const date of dates) {
      expect(formatBadgeSigningTime(date)).toBe(reference.format(date));
    }
  });

  it("selects compact badges for small rectangles", () => {
    expect(badgeVariant("auto", 170, 113.8098 - 57.8098)).toBe("full");
    expect(badgeVariant("auto", 220, 70)).toBe("full");
    expect(badgeVariant("auto", 160, 70)).toBe("compact");
    expect(badgeVariant("auto", 220, 48)).toBe("compact");
    expect(badgeVariant("full", 100, 30)).toBe("full");
  });
});
