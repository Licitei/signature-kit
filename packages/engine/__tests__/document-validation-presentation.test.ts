import { pdfBackendTestLayer } from "./fixtures/pdf-backend.js";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer, Redacted } from "effect";
import { Digest } from "effect/crypto";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { PdfCore } from "@signature-kit/engine/wasm/pdf-core";
import { composeFileLayer } from "../dist/wasm/compose.js";
import { fontLibraryFileLayer } from "../dist/wasm/fonts.js";
import {
  Documents,
  PdfEngine,
  localRuntimeLayer,
  pdfEngineLayer,
  webCryptoLayer,
} from "../src/engine.js";
import { formatSignatureKitError } from "../src/errors.js";
import {
  DocumentValidation,
  ValidationCode,
  offlineDocumentValidationLayer,
  trustStoreLayer,
  validateDocument,
  validationMessages,
  validationSeverities,
} from "../src/document-validation.js";
import { validationReportPdf } from "../dist/pdf-validation-report.js";
import {
  revisionTimeline,
  signatureHighlights,
  summarizeReport,
  summarizeSignature,
} from "../src/validation-presentation.js";
import {
  matchVerificationLink,
  parseVerificationLink,
  verificationLinkUrl,
} from "../src/verification-link.js";
import { trustAt } from "../../../tooling/testing/cosign.js";
import { codecsTestLayer } from "./fixtures/codecs.js";
import { fixture as encryptedFixture, vectors } from "./fixtures/encrypted-pdf.js";

const run = promisify(execFile);
const root = new Uint8Array(
  await readFile(new URL("../../../tooling/testing/fixtures/cosign/root.der", import.meta.url)),
);
const cosigned = new Uint8Array(
  await readFile(new URL("../../../tooling/testing/fixtures/cosign/cosigned.pdf", import.meta.url)),
);

const layer = offlineDocumentValidationLayer.pipe(
  Layer.provide(
    trustStoreLayer({
      id: "test",
      version: "1",
      source: "fixtures",
      retrievedAt: "2026-12-08",
      anchors: [
        {
          id: "test-root",
          name: "SignatureKit Test Root",
          kind: "custom",
          certificate: Buffer.from(root).toString("base64"),
          sha256: createHash("sha256").update(root).digest("hex"),
          notAfter: "2036-11-22T00:00:00.000Z",
        },
      ],
    }).pipe(Layer.provide(webCryptoLayer)),
  ),
  Layer.provideMerge(
    pdfEngineLayer.pipe(
      Layer.provideMerge(
        localRuntimeLayer().pipe(
          Layer.provideMerge(Layer.mergeAll(webCryptoLayer, codecsTestLayer)),
        ),
      ),
      Layer.provideMerge(pdfBackendTestLayer),
    ),
  ),
  Layer.provideMerge(
    composeFileLayer.pipe(Layer.provide([NodeServices.layer, Digest.layerWebCrypto])),
  ),
  Layer.provideMerge(fontLibraryFileLayer.pipe(Layer.provide(NodeServices.layer))),
);

const report = validateDocument(cosigned, { mode: "offline", at: trustAt });

describe("validation presentation", () => {
  it("has a message and a severity for every code in both locales", () => {
    for (const code of ValidationCode.literals) {
      expect(validationMessages["pt-BR"][code], code).not.toBe("");
      expect(validationMessages["en-US"][code], code).not.toBe("");
      expect(validationSeverities[code], code).toBeDefined();
    }
  });

  it.effect("summarizes signatures in pt-BR with masked identifiers and local time", () =>
    Effect.gen(function* () {
      const value = yield* report;
      const document = summarizeReport(value, { locale: "pt-BR" });
      expect(document).toMatchObject({
        status: "indeterminate",
        statusLabel: "Validação indeterminada",
        signatureCount: 2,
        sha256: value.document.sha256,
      });
      const first = value.signatures[0];
      if (first === undefined) return yield* Effect.die("Missing signature.");
      const summary = summarizeSignature(first, { locale: "pt-BR" });
      expect(summary.signer).toContain("SignatureKit Test Person");
      expect(summary.document).toContain("***.000.000-**");
      expect(summary.signedAt).toContain("31/12/2026");
      expect(JSON.stringify(summary)).not.toContain("00000000001");
      const english = summarizeSignature(first, { locale: "en-US", timeZone: "UTC" });
      expect(english.statusLabel).toBe("Indeterminate");
      expect(english.signedAt).toContain("2027");
    }).pipe(Effect.provide(layer)),
  );

  it.effect.each([
    [
      "timestampOrderContradictory",
      "data em conflito com outro carimbo",
      "time conflicts with another timestamp",
    ],
    [
      "timestampRevocationNotChecked",
      "revogação da autoridade não confirmada",
      "authority revocation not confirmed",
    ],
    [
      "timestampChainSearchLimitReached",
      "busca pela cadeia da autoridade interrompida no limite",
      "authority chain search stopped at its limit",
    ],
  ] as const)("names the cause of an unconfirmed timestamp: %s", ([code, portuguese, english]) =>
    Effect.gen(function* () {
      const [signature] = (yield* report).signatures;
      if (signature === undefined) return yield* Effect.die("Missing signature.");
      const unconfirmed = {
        ...signature,
        time: { ...signature.time, signatureTimestamp: { status: "indeterminate" as const } },
        revocation: { ...signature.revocation, status: "revoked" as const, reasonCode: 6 },
        issues: [{ code, severity: validationSeverities[code] }],
      };
      for (const [locale, label, held] of [
        ["pt-BR", portuguese, "suspenso"],
        ["en-US", english, "on hold"],
      ] as const) {
        const values = summarizeSignature(unconfirmed, { locale }).fields.map(({ value }) => value);
        expect(values).toContain(label);
        expect(values.some((value) => value.startsWith(held))).toBe(true);
      }
    }).pipe(Effect.provide(layer)),
  );

  it.effect("builds the revision timeline and the field highlights", () =>
    Effect.gen(function* () {
      const value = yield* report;
      const timeline = revisionTimeline(value, { locale: "pt-BR" });
      expect(timeline.map(({ revisionIndex }) => revisionIndex)).toEqual([0, 1, 2, 3]);
      expect(timeline.map(({ signatureIndex }) => signatureIndex)).toEqual([
        undefined,
        undefined,
        0,
        1,
      ]);
      expect(signatureHighlights(value, { locale: "pt-BR" })).toEqual([
        expect.objectContaining({ signatureIndex: 0, page: 0, rect: [32, 35, 150, 75] }),
        expect.objectContaining({ signatureIndex: 1, page: 0, rect: [170, 35, 288, 75] }),
      ]);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("encodes, parses and matches verification links", () =>
    Effect.gen(function* () {
      const value = yield* report;
      const url = yield* verificationLinkUrl({
        url: "https://licitei.example/validar",
        documentSha256: value.document.sha256,
      });
      expect(url).toBe(`https://licitei.example/validar#sk=1&d=${value.document.sha256}`);
      expect(matchVerificationLink(yield* parseVerificationLink(url), value)).toEqual({
        kind: "document",
      });
      const revision = value.signatures[0]?.coverage.revisionSha256 ?? "";
      const earlier = yield* parseVerificationLink(
        yield* verificationLinkUrl({
          url: "https://licitei.example/validar",
          documentSha256: revision,
          signatureIndex: 0,
        }),
      );
      expect(matchVerificationLink(earlier, value)).toEqual({
        kind: "signedRevision",
        signatureIndex: 0,
      });
      const other = yield* parseVerificationLink(
        `https://licitei.example/validar#sk=1&d=${"0".repeat(64)}`,
      );
      expect(matchVerificationLink(other, value)).toEqual({ kind: "differentDocument" });
      const iti = yield* parseVerificationLink("https://validar.iti.gov.br/");
      expect(matchVerificationLink(iti, value)).toEqual({
        kind: "externalService",
        url: "https://validar.iti.gov.br/",
      });
      for (const hostile of [
        "",
        "javascript:alert(1)",
        "http://licitei.example/validar#sk=1&d=" + value.document.sha256,
        "https://user:pass@licitei.example/#sk=1&d=" + value.document.sha256,
        "https://licitei.example/validar#sk=2&d=" + value.document.sha256,
        "https://licitei.example/validar#sk=1&d=XYZ",
      ]) {
        expect(yield* Effect.flip(parseVerificationLink(hostile)), hostile).toMatchObject({
          code: "invalidVerificationLink",
        });
      }
    }).pipe(Effect.provide(layer)),
  );

  it.effect("paginates long chains and findings and labels a hash-only QR", () =>
    Effect.gen(function* () {
      const value = yield* report;
      const first = value.signatures[0];
      const cert = first?.chain[0];
      if (first === undefined || cert === undefined)
        return yield* Effect.die("Missing signing certificate");
      const pdf = yield* validationReportPdf(
        {
          ...value,
          signatures: [
            {
              ...first,
              chain: Array.from({ length: 120 }, (_, i) => ({
                ...cert,
                commonName: `Certificado ${i}`,
              })),
              issues: Array.from({ length: 80 }, () => ({
                code: "chainUntrusted",
                severity: "indeterminate",
              })),
            },
          ],
        },
        { locale: "pt-BR" },
      );
      const pages = yield* (yield* PdfCore).text(pdf, { dropRunningHeaders: false });
      const all = pages.join(" ").replace(/\s+/g, " ");
      expect(pages.length).toBeGreaterThan(3);
      expect(all).toContain("Certificado 119");
      expect(all.match(/Indeterminado/g)?.length).toBeGreaterThanOrEqual(80);
      expect(all).toContain("Escaneie para obter o hash");
      expect(all).not.toContain("Escaneie para verificar");
    }).pipe(Effect.provide(layer)),
  );

  it.effect("distinguishes revoked, good, unknown and unchecked evidence in the PDF", () =>
    Effect.gen(function* () {
      const value = yield* report;
      const first = value.signatures[0];
      if (first === undefined) return yield* Effect.die("Missing signature.");
      const pdf = yield* validationReportPdf(
        {
          ...value,
          signatures: [
            {
              ...first,
              integrity: { status: "broken" },
              trust: { status: "untrusted" },
              revocation: { status: "revoked", chain: "revoked", source: "ocsp" },
            },
            { ...first, index: 2, revocation: { status: "good", chain: "checked", source: "crl" } },
            {
              ...first,
              index: 3,
              revocation: { status: "unknown", chain: "partial" },
              ltv: { ...first.ltv, level: "B-LT" },
            },
            { ...first, index: 4, revocation: { status: "notChecked", chain: "notChecked" } },
          ],
        },
        { locale: "pt-BR" },
      );
      const text = (yield* (yield* PdfCore).text(pdf)).join(" ").replace(/\s+/g, " ");
      for (const label of [
        "violada",
        "não confiável",
        "revogado · OCSP",
        "não revogado · CRL",
        "situação desconhecida",
        "não verificada",
        "B-LT",
      ]) {
        expect(text).toContain(label);
      }
    }).pipe(Effect.provide(layer)),
  );

  it.effect("composes a PDF report that external readers accept", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const value = yield* report;
        const pdf = yield* validationReportPdf(value, {
          locale: "pt-BR",
          documentName: "contrato.pdf",
          verificationUrl: "https://licitei.example/validar",
        });
        expect(new TextDecoder().decode(pdf.subarray(0, 5))).toBe("%PDF-");
        const dir = yield* Effect.acquireRelease(
          Effect.promise(() => mkdtemp(join(tmpdir(), "signature-kit-report-"))),
          (path) => Effect.promise(() => rm(path, { force: true, recursive: true })),
        );
        const file = join(dir, "report.pdf");
        yield* Effect.promise(() => writeFile(file, pdf));
        yield* Effect.promise(() => run("qpdf", ["--check", file]));
        const { stdout } = yield* Effect.promise(() => run("pdftotext", ["-layout", file, "-"]));
        expect(stdout).toContain("contrato.pdf");
        expect(stdout).toContain("Escaneie para verificar");
        expect(stdout).toContain("SignatureKit Test Person");
        expect(stdout.replace(/\s+/g, "")).toContain(value.document.sha256);
        expect(stdout).not.toContain("00000000001");
      }),
    ).pipe(Effect.provide(layer)),
  );

  it.effect("shares strict link validation between the generator and the parser", () =>
    Effect.gen(function* () {
      const sha = "a".repeat(64);
      for (const url of [
        "https://:",
        "https://",
        "https://licitei.example/v#x",
        "https://validar.iti.gov.br/",
      ]) {
        expect(
          yield* Effect.flip(verificationLinkUrl({ url, documentSha256: sha })),
          url,
        ).toMatchObject({
          code: "invalidVerificationLink",
        });
      }
      expect(
        yield* Effect.flip(
          verificationLinkUrl({
            url: "https://licitei.example/v",
            documentSha256: sha,
            signatureIndex: -1,
          }),
        ),
      ).toMatchObject({ code: "invalidVerificationLink" });
      for (const hostile of [
        "https://:",
        "https://licitei.example/v#sk=1&d=" + sha + "&s=-1",
        "https://licitei.example/v#sk=1&d=" + sha + "&s=1.5",
        "https://licitei.example/v#sk=1&d=" + sha + "&s=",
      ]) {
        expect(yield* Effect.flip(parseVerificationLink(hostile)), hostile).toMatchObject({
          code: "invalidVerificationLink",
        });
      }
      expect(
        yield* parseVerificationLink("https://licitei.example/v#sk=1&d=" + sha + "&s=2"),
      ).toMatchObject({
        kind: "signatureKit",
        signatureIndex: 2,
      });
      expect(
        yield* parseVerificationLink(
          "https://verificador.iti.gov.br/verifier/index.html#/resultado?id=7",
        ),
      ).toEqual({
        kind: "iti",
        url: "https://verificador.iti.gov.br/verifier/index.html#/resultado?id=7",
      });
    }),
  );

  it.effect("labels online reports by the lookups that happened and validates time zones", () =>
    Effect.gen(function* () {
      const value = yield* report;
      const idle = yield* validationReportPdf({ ...value, mode: "online" }, { locale: "pt-BR" });
      const text = (yield* (yield* PdfCore).text(idle, { dropRunningHeaders: false }))
        .join(" ")
        .replace(/\s+/g, " ");
      expect(text).toContain("nenhuma consulta OCSP/LCR realizada");
      expect(text).not.toContain("OCSP/LCR consultados");
      const first = value.signatures[0];
      if (first === undefined) return yield* Effect.die("Missing signature.");
      const fetched = yield* validationReportPdf(
        {
          ...value,
          mode: "online",
          signatures: [{ ...first, revocation: { ...first.revocation, origin: "fetched" } }],
        },
        { locale: "en-US", timeZone: "UTC" },
      );
      const english = (yield* (yield* PdfCore).text(fetched, { dropRunningHeaders: false }))
        .join(" ")
        .replace(/\s+/g, " ");
      expect(english).toContain("OCSP/CRL looked up");
      expect(
        yield* Effect.flip(
          validationReportPdf(value, { locale: "pt-BR", timeZone: "Mars/Olympus" }),
        ),
      ).toMatchObject({ _tag: "ValidationError", code: "invalidOptions" });
    }).pipe(Effect.provide(layer)),
  );

  it.effect("keeps lifecycle errors instead of reporting an unreadable document", () =>
    Effect.gen(function* () {
      const documents = yield* Documents;
      const revision = yield* documents.open(cosigned);
      const validation = yield* DocumentValidation;
      const stale = yield* Effect.flip(
        validation.validate(
          { ...revision, byteLength: revision.byteLength + 1 },
          { mode: "offline" },
        ),
      );
      expect(stale).toMatchObject({ _tag: "LocalError", code: "preparationStale" });
      const fresh = yield* validation.validate(revision, { mode: "offline", at: trustAt });
      expect(fresh.signatures).toHaveLength(2);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("asks for the password of an encrypted PDF and names a wrong password", () =>
    Effect.gen(function* () {
      const locked = encryptedFixture(vectors.locked);
      const validation = yield* DocumentValidation;
      const value = yield* validation.validateBytes(locked, { mode: "offline", at: trustAt });
      expect(value.issues.map(({ code }) => code)).toContain("encryptedDocument");
      expect(value.issues.map(({ code }) => code)).not.toContain("unreadableDocument");
      expect(summarizeReport(value, { locale: "pt-BR" }).detail).toBe(
        "Desbloqueie o PDF com a senha para conferir as assinaturas.",
      );
      expect(validationMessages["pt-BR"].encryptedDocument).toContain("protegido por senha");
      const documents = yield* Documents;
      const engine = yield* PdfEngine;
      const revision = yield* documents.open(locked);
      const wrong = yield* Effect.flip(
        engine.decrypt({ revision, password: Redacted.make("errada") }),
      );
      expect(wrong).toMatchObject({ _tag: "LocalError", code: "pdfWrongPassword" });
      expect(formatSignatureKitError(wrong)).toBe("A senha do PDF está incorreta.");
      expect(formatSignatureKitError(wrong, "en-US")).toBe("The PDF password is incorrect.");
    }).pipe(Effect.provide(layer)),
  );

  it.effect("names algorithms for people and admits when they cannot be identified", () =>
    Effect.gen(function* () {
      const value = yield* report;
      const first = value.signatures[0];
      if (first === undefined) return yield* Effect.die("Missing signature.");
      const algorithms = (signature: typeof first) =>
        summarizeSignature(signature, { locale: "pt-BR" }).fields.find(
          ({ label }) => label === "Algoritmos",
        )?.value;
      expect(algorithms(first)).toMatch(/^SHA-256 · (RSA PKCS#1 v1\.5|RSA-PSS|ECDSA P-\d+)/u);
      expect(algorithms(first)).not.toMatch(/sha256|rsaPkcs1|ecdsa\b/u);
      expect(algorithms({ ...first, algorithms: { weak: false } })).toBe(
        "Não foi possível identificar os algoritmos",
      );
      const fields = (signature: typeof first) =>
        summarizeSignature(signature, { locale: "pt-BR" }).fields.filter(
          ({ label }) => label === "Campo",
        );
      expect(fields({ ...first, fieldName: "signature-ana" })).toEqual([]);
      expect(fields({ ...first, fieldName: "Aprovação" })).toEqual([
        { label: "Campo", value: "Aprovação" },
      ]);
      const text = Buffer.from(cosigned).toString("latin1");
      const start = text.indexOf("/Contents <") + "/Contents <".length;
      const corrupt = Buffer.from(cosigned);
      corrupt.fill("0", start, start + 64);
      const malformed = yield* validateDocument(new Uint8Array(corrupt), {
        mode: "offline",
        at: trustAt,
      });
      const broken = malformed.signatures[0];
      if (broken === undefined) return yield* Effect.die("Missing signature.");
      expect(algorithms(broken)).toBe("Não foi possível identificar os algoritmos");
    }).pipe(Effect.provide(layer)),
  );
});
