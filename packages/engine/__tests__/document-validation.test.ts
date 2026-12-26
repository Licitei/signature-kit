import { pdfBackendTestLayer, signingBackendTestLayer } from "./fixtures/pdf-backend.js";
import { describe, expect, it } from "@effect/vitest";
import { Context, Effect, Layer, Redacted, Ref, Schema } from "effect";
import { TestClock } from "effect/testing";
import { Digest, Signature } from "effect/crypto";
import { Hex } from "effect/encoding";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { makeDetachedSigner } from "../src/cms/detached.js";
import { IcpBrasilPadesPolicy } from "../src/cms/icp-brasil.js";
import {
  A1Sessions,
  Documents,
  localRuntimeLayer,
  pdfEngineLayer,
  webCryptoLayer,
} from "../src/engine.js";
import { PdfSignatures, pdfSignaturesLayer } from "../src/pdf-signatures.js";
import { recordSpans } from "../../../tooling/testing/tracing.js";
import { reportPolicy } from "../src/verification-evidence.js";
import { Codecs, codecsLayer } from "../src/wasm/codecs.js";
import { PdfCoreError, PdfCoreErrorCodeValue } from "../src/wasm/config.js";
import type { PdfCoreRevisionChanges } from "../src/wasm/config.js";
import { makeLazyPdfCore } from "../src/wasm/pdf-core.js";
import { PdfTools, SigningPdfCore } from "../src/wasm/pdf-signing-core.js";
import {
  DocumentValidation,
  ValidationReport,
  decodeValidationReport,
  offlineDocumentValidationLayer,
  encodeValidationReport,
  icpBrasilTrustStoreLayer,
  signedRevision,
  trustStoreLayer,
  validateDocument,
} from "../src/document-validation.js";
import type {
  TrustStore,
  TrustStoreSource,
  ValidationOptions,
} from "../src/document-validation.js";
import { existingField, trustAt } from "../../../tooling/testing/cosign.js";
import { renewedAuthorities } from "../../../tooling/testing/renewed-authorities.js";
import { cappedCodecsModule, codecsTestLayer } from "./fixtures/codecs.js";
import { DocumentStore } from "../src/engine-internals.js";

const fixturePath = (name: string) =>
  new URL(`../../../tooling/testing/fixtures/${name}`, import.meta.url);
const fixture = (name: string) =>
  Effect.promise(async () => new Uint8Array(await readFile(fixturePath(name))));
const readFixture = async (name: string) => new Uint8Array(await readFile(fixturePath(name)));

const anchor = (id: string, der: Uint8Array): TrustStoreSource["anchors"][number] => ({
  id,
  name: id,
  kind: "custom",
  certificate: Buffer.from(der).toString("base64"),
  sha256: createHash("sha256").update(der).digest("hex"),
  notAfter: "2036-11-22T00:00:00.000Z",
});

const runtime = Layer.mergeAll(
  pdfEngineLayer.pipe(
    Layer.provideMerge(
      localRuntimeLayer().pipe(Layer.provideMerge(Layer.mergeAll(webCryptoLayer, codecsTestLayer))),
    ),
    Layer.provideMerge(signingBackendTestLayer),
  ),
);

const sparsePdf = (highObject: number) => {
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >>",
    "<< /Length 0 >>",
  ];
  const numbers = [1, 2, 3, highObject];
  const header = "%PDF-1.7\n";
  const bodies = objects.map((body, index) => `${numbers[index]} 0 obj\n${body}\nendobj\n`);
  const ends = bodies.reduce<ReadonlyArray<number>>(
    (all, body) => [...all, (all.at(-1) ?? header.length) + body.length],
    [],
  );
  const starts = [header.length, ...ends.slice(0, -1)].map(
    (start) => `${String(start).padStart(10, "0")} 00000 n \n`,
  );
  return new TextEncoder().encode(
    `${header}${bodies.join("")}xref\n0 4\n0000000000 65535 f \n${starts.slice(0, 3).join("")}` +
      `${highObject} 1\n${starts[3]}trailer\n<< /Size ${highObject + 1} /Root 1 0 R >>\n` +
      `startxref\n${ends.at(-1)}\n%%EOF\n`,
  );
};

const noise = (length: number) =>
  Uint8Array.from({ length }, (_, index) => (Math.imul(index + 1, 2_654_435_761) >>> 13) & 0xff);

const withCodecs = (module: Effect.Effect<WebAssembly.Module>, store: Layer.Layer<TrustStore>) =>
  offlineDocumentValidationLayer.pipe(
    Layer.provideMerge(
      Layer.merge(
        pdfEngineLayer.pipe(
          Layer.provideMerge(
            localRuntimeLayer().pipe(
              Layer.provideMerge(Layer.mergeAll(webCryptoLayer, codecsLayer(module))),
            ),
          ),
          Layer.provideMerge(signingBackendTestLayer),
        ),
        store,
      ),
    ),
  );

const withStore = (store: Layer.Layer<TrustStore>) =>
  offlineDocumentValidationLayer.pipe(Layer.provideMerge(Layer.merge(runtime, store)));

const customStore = (...roots: ReadonlyArray<Uint8Array>) =>
  trustStoreLayer({
    id: "test",
    version: "1",
    source: "fixtures",
    retrievedAt: "2026-12-08",
    anchors: roots.map((root, index) =>
      anchor(index === 0 ? "test-root" : `test-root-${index}`, root),
    ),
  }).pipe(Layer.provide(webCryptoLayer));

const compileModule = (bytes: Uint8Array<ArrayBuffer>) =>
  Effect.tryPromise({
    try: () => WebAssembly.compile(bytes),
    catch: () => new PdfCoreError({ code: PdfCoreErrorCodeValue.wasmLoadFailed }),
  });
const notWasm = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0xff]);
const wasmFile = (name: string) =>
  Effect.promise(
    async () => new Uint8Array(await readFile(new URL(`../dist/wasm/${name}`, import.meta.url))),
  );

const lazyPdfBackend = (loadModule: Effect.Effect<WebAssembly.Module, PdfCoreError>) =>
  Layer.effectContext(
    Effect.map(makeLazyPdfCore(loadModule), (load) =>
      Context.make(PdfTools, { _tag: "Available", load }).pipe(Context.add(SigningPdfCore, load)),
    ),
  );

const unloadablePdfCoreRuntime = pdfEngineLayer.pipe(
  Layer.provideMerge(
    localRuntimeLayer().pipe(Layer.provideMerge(Layer.mergeAll(webCryptoLayer, codecsTestLayer))),
  ),
  Layer.provideMerge(lazyPdfBackend(compileModule(notWasm))),
);

const withoutExport = (bytes: Uint8Array<ArrayBuffer>, name: string) => {
  const needle = new TextEncoder().encode(name);
  const copy = bytes.slice();
  for (const start of Array.from(
    { length: Math.max(0, copy.length - needle.length) },
    (_, index) => index + 1,
  )) {
    if (copy[start - 1] === needle.length && needle.every((byte, at) => copy[start + at] === byte))
      copy[start + needle.length - 1] = 0x58;
  }
  return copy;
};

const incompatiblePdfCoreRuntime = (missing: string) =>
  pdfEngineLayer.pipe(
    Layer.provideMerge(
      localRuntimeLayer().pipe(Layer.provideMerge(Layer.mergeAll(webCryptoLayer, codecsTestLayer))),
    ),
    Layer.provideMerge(
      lazyPdfBackend(
        Effect.flatMap(wasmFile("signature-kit.wasm"), (bytes) =>
          compileModule(withoutExport(bytes, missing)),
        ),
      ),
    ),
  );

const recoveringCodecsRuntime = (loaded: Ref.Ref<boolean>) =>
  pdfEngineLayer.pipe(
    Layer.provideMerge(
      localRuntimeLayer().pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            webCryptoLayer,
            codecsLayer(
              Effect.flatMap(Ref.get(loaded), (ready) =>
                ready
                  ? Effect.flatMap(wasmFile("codecs.wasm"), compileModule)
                  : compileModule(notWasm),
              ),
            ),
          ),
        ),
      ),
    ),
    Layer.provideMerge(pdfBackendTestLayer),
  );

const root = await readFixture("cosign/root.der");
const forged = await readFixture("cosign/forged-root.der");
const offline: ValidationOptions = { mode: "offline", at: trustAt };

describe("validateDocument", () => {
  it.effect("reports both signatures of a co-signed contract", () =>
    Effect.gen(function* () {
      const report = yield* validateDocument(yield* fixture("cosign/cosigned.pdf"), offline);
      expect(report.format).toBe("signature-kit/validation-report");
      expect(report.signatures).toHaveLength(2);
      expect(report.signatures.map(({ integrity }) => integrity.status)).toEqual([
        "intact",
        "intact",
      ]);
      expect(report.signatures.map(({ trust }) => trust.status)).toEqual(["trusted", "trusted"]);
      expect(report.signatures[0]?.coverage.kind).toBe("earlierRevision");
      expect(report.signatures[1]?.coverage.kind).toBe("wholeDocument");
      expect(report.signatures[0]?.signer?.document).toMatchObject({
        kind: "cpf",
        masked: "***.000.000-**",
      });
      expect(report.verdict.status).not.toBe("invalid");
      expect(report.verdict.status).not.toBe("valid");
    }).pipe(Effect.provide(withStore(customStore(root)))),
  );

  it.effect("does not trust the chain without its anchor", () =>
    Effect.gen(function* () {
      const report = yield* validateDocument(yield* fixture("cosign/cosigned.pdf"), offline);
      expect(report.verdict.status).toBe("indeterminate");
      expect(report.signatures[0]?.verdict.subIndication).toBe("NO_CERTIFICATE_CHAIN_FOUND");
      expect(report.signatures[0]?.legalLevel).toBeUndefined();
    }).pipe(
      Effect.provide(withStore(icpBrasilTrustStoreLayer.pipe(Layer.provide(webCryptoLayer)))),
    ),
  );

  it.effect("rejects a forged anchor with the trusted root name", () =>
    Effect.gen(function* () {
      const report = yield* validateDocument(yield* fixture("cosign/cosigned.pdf"), offline);
      expect(report.verdict.status).toBe("invalid");
      expect(report.signatures[0]?.verdict.reason).toBe("forgedTrustAnchor");
    }).pipe(Effect.provide(withStore(customStore(forged)))),
  );

  it.effect("calls a trust anchor forged only after a complete chain search", () =>
    Effect.gen(function* () {
      const { pdf, issuer, recased, renewed } = yield* renewedAuthorities;
      const verdict = (...roots: ReadonlyArray<Uint8Array>) =>
        validateDocument(pdf, offline).pipe(
          Effect.provide(withStore(customStore(...roots))),
          Effect.map(({ signatures: [signature], verdict: { status } }) => ({
            status,
            integrity: signature?.integrity.status,
            trust: signature?.trust.status,
            reason: signature?.verdict.reason,
            subIndication: signature?.verdict.subIndication,
          })),
        );
      const cutOff = {
        status: "indeterminate",
        integrity: "intact",
        trust: "untrusted",
        reason: "chainSearchLimitReached",
        subIndication: "CERTIFICATE_CHAIN_GENERAL_FAILURE",
      };
      expect(yield* verdict(...renewed, issuer)).toEqual(cutOff);
      expect(yield* verdict(...renewed, ...recased)).toEqual(cutOff);
      expect(yield* verdict(...renewed)).toMatchObject({
        status: "invalid",
        integrity: "intact",
        reason: "forgedTrustAnchor",
      });
      for (const roots of [[issuer], [...renewed.slice(1), issuer], [...recased, issuer]])
        expect(yield* verdict(...roots)).toMatchObject({
          status: "indeterminate",
          trust: "trusted",
          reason: "revocationNotChecked",
        });
    }),
  );

  it.effect("reports an invalid PDF as unreadable when the PDF backend works", () =>
    Effect.gen(function* () {
      const report = yield* validateDocument(new TextEncoder().encode("%PDF-1.7\n%%EOF"), offline);
      expect(report.issues.map(({ code }) => code)).toEqual(["unreadableDocument"]);
      expect(report.verdict.status).toBe("invalid");
    }).pipe(Effect.provide(withStore(customStore(root)))),
  );

  it.effect("reports codecs memory exhaustion as a technical error, not a broken signature", () =>
    Effect.gen(function* () {
      const pdf = yield* Effect.gen(function* () {
        const documents = yield* Documents;
        const signatures = yield* PdfSignatures;
        const revision = yield* documents.open(yield* fixture("cosign/cosigned.pdf"));
        const updated = yield* signatures.addValidationData(revision, {
          certificates: [noise(768 * 1024)],
          ocsp: [],
          crls: [],
        });
        return yield* documents.export(updated.handle);
      }).pipe(Effect.provide(pdfSignaturesLayer.pipe(Layer.provideMerge(runtime))));
      const pressured = yield* Effect.exit(validateDocument(pdf, offline)).pipe(
        Effect.provide(withCodecs(cappedCodecsModule(16), customStore(root))),
      );
      expect(pressured).toMatchObject({
        _tag: "Failure",
        cause: {
          reasons: [
            {
              error: {
                _tag: "LocalError",
                pdfCode: PdfCoreErrorCodeValue.memoryExhausted,
              },
            },
          ],
        },
      });
      const report = yield* validateDocument(pdf, offline).pipe(
        Effect.provide(withStore(customStore(root))),
      );
      expect(report.verdict.status).not.toBe("invalid");
      expect(report.signatures.map(({ integrity }) => integrity.status)).toEqual([
        "intact",
        "intact",
      ]);
    }),
  );

  it.effect("fails a document over a processing limit with a technical error", () =>
    Effect.gen(function* () {
      const failure = yield* Effect.flip(validateDocument(sparsePdf(7_999_999), offline));
      expect(failure).toMatchObject({
        _tag: "LocalError",
        pdfCode: PdfCoreErrorCodeValue.limitExceeded,
      });
      const readable = yield* validateDocument(sparsePdf(4), offline);
      expect(readable.issues.map(({ code }) => code)).toEqual(["noSignatures"]);
      const damaged = yield* validateDocument(new TextEncoder().encode("%PDF-1.7\n%%EOF"), offline);
      expect(damaged.issues.map(({ code }) => code)).toEqual(["unreadableDocument"]);
    }).pipe(Effect.provide(withStore(customStore(root)))),
  );

  it.effect("fails with the backend error when the PDF core WebAssembly cannot load", () =>
    Effect.gen(function* () {
      const pdf = yield* fixture("cosign/cosigned.pdf");
      const failure = yield* Effect.flip(validateDocument(pdf, offline));
      expect(failure).toMatchObject({
        _tag: "LocalError",
        pdfCode: PdfCoreErrorCodeValue.wasmLoadFailed,
      });
      const validation = yield* DocumentValidation;
      const documents = yield* Documents;
      const revision = yield* documents.open(pdf);
      expect(yield* Effect.flip(validation.validate(revision, offline))).toMatchObject({
        _tag: "LocalError",
        pdfCode: PdfCoreErrorCodeValue.wasmLoadFailed,
      });
    }).pipe(
      Effect.provide(
        offlineDocumentValidationLayer.pipe(
          Layer.provideMerge(Layer.merge(unloadablePdfCoreRuntime, customStore(root))),
        ),
      ),
    ),
  );

  it.effect("retries the trust index after a codecs load failure and keeps forged anchors", () =>
    Effect.gen(function* () {
      const loaded = yield* Ref.make(false);
      const pdf = yield* fixture("cosign/cosigned.pdf");
      yield* Effect.gen(function* () {
        const failure = yield* Effect.flip(validateDocument(pdf, offline));
        expect(failure).toMatchObject({
          _tag: "LocalError",
          pdfCode: PdfCoreErrorCodeValue.wasmLoadFailed,
        });
        yield* Ref.set(loaded, true);
        const report = yield* validateDocument(pdf, offline);
        expect(report.verdict.status).toBe("invalid");
        expect(report.signatures[0]?.verdict.reason).toBe("forgedTrustAnchor");
      }).pipe(
        Effect.provide(
          offlineDocumentValidationLayer.pipe(
            Layer.provideMerge(Layer.merge(recoveringCodecsRuntime(loaded), customStore(forged))),
          ),
        ),
      );
    }),
  );

  it.effect.each(["pdf_core_signature_fields", "pdf_core_revision_changes"])(
    "fails with the backend error when the PDF core module does not export %s",
    (missing) =>
      Effect.gen(function* () {
        const failure = yield* Effect.flip(
          validateDocument(yield* fixture("cosign/cosigned.pdf"), offline),
        );
        expect(failure).toMatchObject({
          _tag: "LocalError",
          pdfCode: PdfCoreErrorCodeValue.wasmLoadFailed,
        });
      }).pipe(
        Effect.provide(
          offlineDocumentValidationLayer.pipe(
            Layer.provideMerge(Layer.merge(incompatiblePdfCoreRuntime(missing), customStore(root))),
          ),
        ),
      ),
  );

  it.effect(
    "fails instead of breaking signatures when codecs cannot load and the trust store is empty",
    () =>
      Effect.gen(function* () {
        const loaded = yield* Ref.make(false);
        const pdf = yield* fixture("cosign/cosigned.pdf");
        const empty = trustStoreLayer({
          id: "empty",
          version: "1",
          source: "fixtures",
          retrievedAt: "2026-12-08",
          anchors: [],
        }).pipe(Layer.provide(webCryptoLayer));
        yield* Effect.gen(function* () {
          expect(yield* Effect.flip(validateDocument(pdf, offline))).toMatchObject({
            _tag: "LocalError",
            pdfCode: PdfCoreErrorCodeValue.wasmLoadFailed,
          });
          yield* Ref.set(loaded, true);
          const report = yield* validateDocument(pdf, offline);
          expect(report.signatures.map(({ integrity }) => integrity.status)).toEqual([
            "intact",
            "intact",
          ]);
        }).pipe(
          Effect.provide(
            offlineDocumentValidationLayer.pipe(
              Layer.provideMerge(Layer.merge(recoveringCodecsRuntime(loaded), empty)),
            ),
          ),
        );
      }),
  );

  it.effect("fails with invalidTrustAnchor for a consumer anchor that is not a certificate", () =>
    Effect.gen(function* () {
      const failure = yield* Effect.flip(
        validateDocument(yield* fixture("cosign/cosigned.pdf"), offline),
      );
      expect(failure).toMatchObject({ _tag: "ValidationError", code: "invalidTrustAnchor" });
    }).pipe(
      Effect.provide(
        withStore(
          trustStoreLayer({
            id: "external",
            version: "1",
            source: "fixtures",
            retrievedAt: "2026-12-08",
            anchors: [anchor("external", new Uint8Array([0x30, 0x03, 0x02, 0x01, 0x00]))],
          }).pipe(Layer.provide(webCryptoLayer)),
        ),
      ),
    ),
  );

  it.effect.each([
    ["integrity-failure.pdf", "invalid"],
    ["page-changed.pdf", "invalid"],
    ["unknown.pdf", "invalid"],
  ])("classifies %s as %s", ([file, status]) =>
    Effect.gen(function* () {
      const report = yield* validateDocument(yield* fixture(`cosign/${file}`), offline);
      expect(report.verdict.status).toBe(status);
    }).pipe(Effect.provide(withStore(customStore(root)))),
  );

  it.effect("never reports hostile bytes as valid", () =>
    Effect.gen(function* () {
      const source = yield* fixture("cosign/cosigned.pdf");
      const text = new TextDecoder("latin1").decode(source);
      const hidden = new TextEncoder().encode(
        `${text}\n1 0 obj\n<< /Type /Catalog >>\nendobj\nstartxref\n0\n%%EOF\n`,
      );
      const samples = [
        new Uint8Array(),
        new TextEncoder().encode("%PDF-1.7\n%%EOF"),
        source.slice(0, source.byteLength >> 1),
        hidden,
      ];
      const reports = yield* Effect.forEach(samples, (sample) => validateDocument(sample, offline));
      expect(reports.map(({ verdict }) => verdict.status)).toEqual([
        "invalid",
        "invalid",
        "invalid",
        "invalid",
      ]);
      expect(
        reports.map(({ issues }) => issues.some(({ code }) => code === "unreadableDocument")),
      ).toEqual([true, true, true, true]);
      expect(
        reports.flatMap(({ signatures }) => signatures.map(({ integrity }) => integrity.status)),
      ).toEqual([]);
    }).pipe(Effect.provide(withStore(customStore(root)))),
  );

  describe("a flipped byte in a co-signed contract", () => {
    const flip = (source: Uint8Array, at: number) => {
      const copy = source.slice();
      copy[at] = (copy[at] ?? 0) ^ 0x20;
      return copy;
    };
    const untouched = Effect.gen(function* () {
      const source = yield* fixture("cosign/cosigned.pdf");
      const report = yield* validateDocument(source, offline);
      expect(report.verdict.status).toBe("indeterminate");
      expect(report.signatures.map(({ integrity }) => integrity.status)).toEqual([
        "intact",
        "intact",
      ]);
      return {
        source,
        ranges: report.signatures.flatMap(({ integrity }) =>
          integrity.byteRange === undefined ? [] : [integrity.byteRange],
        ),
      };
    });
    const spread = (start: number, length: number, count: number) =>
      Array.from({ length: count }, (_, index) =>
        Math.min(start + length - 1, start + Math.floor((index * length) / (count - 1))),
      );
    const validateFlip = Effect.fnUntraced(function* (source: Uint8Array, at: number) {
      const report = yield* validateDocument(flip(source, at), offline);
      return {
        report,
        intact: report.signatures.flatMap(({ integrity }) =>
          integrity.status === "intact" && integrity.byteRange !== undefined
            ? [integrity.byteRange.join(" ")]
            : [],
        ),
      };
    });

    it.effect("breaks every signature whose ByteRange covers it", () =>
      Effect.gen(function* () {
        const { source, ranges } = yield* untouched;
        const positions = new Set(
          ranges.flatMap(([start, first, second, last]) => [
            ...spread(start, first, 14),
            ...spread(second, last, 14),
          ]),
        );
        for (const at of positions) {
          const { report, intact } = yield* validateFlip(source, at);
          const covering = ranges.filter(
            ([start, first, second, last]) =>
              (at >= start && at < start + first) || (at >= second && at < second + last),
          );
          expect(covering.length, `offset ${at}`).toBeGreaterThan(0);
          for (const range of covering)
            expect(intact, `offset ${at}`).not.toContain(range.join(" "));
          expect(report.verdict.status, `offset ${at}`).toBe("invalid");
          expect(
            report.signatures.length === ranges.length ||
              report.issues.some(({ code }) => code === "unreadableDocument"),
            `offset ${at}`,
          ).toBe(true);
        }
      }).pipe(Effect.provide(withStore(customStore(root)))),
    );

    it.effect("breaks the signature whose Contents it changes and leaves the earlier one", () =>
      Effect.gen(function* () {
        const { source, ranges } = yield* untouched;
        expect(ranges).toHaveLength(2);
        const latest = ranges[1] ?? [0, 0, 0, 0];
        const [, first, second] = latest;
        const hexadecimal = (at: number) => /[0-9a-f]/i.test(String.fromCharCode(source[at] ?? 0));
        const letter = (at: number) => /[a-f]/i.test(String.fromCharCode(source[at] ?? 0));
        const digits = Array.from(
          source.subarray(first, second),
          (_, index) => first + index,
        ).filter(hexadecimal);
        const changed = digits.filter((at) => !letter(at)).filter((_, index) => index % 400 === 0);
        const sameValue = digits.filter(letter).filter((_, index) => index % 200 === 0);
        expect(changed.length).toBeGreaterThan(4);
        expect(sameValue.length).toBeGreaterThan(4);
        for (const at of changed) {
          const { report, intact } = yield* validateFlip(source, at);
          expect(intact, `offset ${at}`).not.toContain(latest.join(" "));
          expect(report.verdict.status, `offset ${at}`).toBe("invalid");
        }
        for (const at of sameValue) {
          const { intact } = yield* validateFlip(source, at);
          expect(intact, `offset ${at}`).toEqual(ranges.map((range) => range.join(" ")));
        }
      }).pipe(Effect.provide(withStore(customStore(root)))),
    );
  });

  it.effect("validates the leased revision without reading another runtime's document store", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const pdf = yield* fixture("cosign/cosigned.pdf");
        const owner = yield* Layer.build(runtime);
        const other = yield* Layer.build(Layer.fresh(runtime));
        const validation = yield* Layer.build(
          offlineDocumentValidationLayer.pipe(Layer.provide(customStore(root))),
        ).pipe(
          Effect.provide(Context.add(owner, DocumentStore, Context.get(other, DocumentStore))),
        );
        const documents = Context.get(owner, Documents);
        const revision = yield* documents.open(pdf);
        const report = yield* Context.get(validation, DocumentValidation).validate(
          revision,
          offline,
        );
        expect(report.document.sha256).toBe(yield* documents.digest(revision));
        expect(report.signatures.map(({ integrity }) => integrity.status)).toEqual([
          "intact",
          "intact",
        ]);
      }),
    ),
  );

  it.effect("round-trips the report through JSON and extracts the signed revision", () =>
    Effect.gen(function* () {
      const pdf = yield* fixture("cosign/cosigned.pdf");
      const report = yield* validateDocument(pdf, offline);
      const json = yield* encodeValidationReport(report);
      expect(yield* decodeValidationReport(json)).toEqual(report);
      expect(yield* encodeValidationReport(yield* decodeValidationReport(json))).toBe(json);
      expect(Schema.is(ValidationReport)(report)).toBe(true);
      const first = yield* signedRevision(pdf, report, 0);
      expect(first.byteLength).toBe(report.signatures[0]?.coverage.revisionEnd);
      expect(yield* Effect.flip(signedRevision(pdf.slice(1), report, 0))).toMatchObject({
        code: "documentMismatch",
      });
    }).pipe(Effect.provide(withStore(customStore(root)))),
  );

  it.effect("verifies ICP-Brasil AD-RB SigPolicyHash before reporting policy conformance", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(trustAt.getTime());
      const documents = yield* Documents;
      const a1 = yield* A1Sessions;
      const pdf = yield* PdfSignatures;
      const codecs = yield* Codecs;
      const digest = yield* Digest.Digest;
      const signature = yield* Signature.Signature;
      const pfxBytes = yield* fixture("validation/signer.p12");
      const source = yield* documents.open(yield* fixture("cosign/sent.pdf"));
      const session = yield* a1.open({
        pfx: Redacted.make(pfxBytes),
        password: Redacted.make("changeit"),
      });
      const prepared = yield* pdf.prepare(source, {
        ...existingField(session, "Contratante"),
        policy: "icpBrasilAdRbV11",
      });
      const signed = (yield* pdf.confirm(prepared.preparationId)).signedRevision;
      const validBytes = yield* documents.read(signed);
      const validReport = yield* validateDocument(validBytes, offline);
      const validation = yield* DocumentValidation;
      const { exit, spans } = yield* recordSpans(validation.validate(signed, offline));
      const storedReport = yield* exit;
      expect(storedReport.document).toEqual(validReport.document);
      expect(storedReport.document.sha256).toBe(yield* documents.digest(signed));
      expect(spans.filter(({ name }) => name === "local.crypto.documentDigest")).toHaveLength(1);
      expect(validReport.signatures[0]?.integrity.status).toBe("intact");
      expect(validReport.signatures[0]?.policy).toEqual({
        oid: IcpBrasilPadesPolicy.adRbV11.policyOid,
        family: "PAdES",
        kind: "AD-RB",
        version: "1.1",
      });
      expect(validReport.signatures[0]?.issues.map(({ code }) => code)).not.toContain(
        "noSignaturePolicy",
      );

      const byteRange = validReport.signatures[0]?.integrity.byteRange;
      if (byteRange === undefined) return yield* Effect.die("Missing signature ByteRange.");
      const [start, firstLen, secondStart, secondLen] = byteRange;
      const signedPayload = new Uint8Array(firstLen + secondLen);
      signedPayload.set(validBytes.subarray(start, start + firstLen), 0);
      signedPayload.set(validBytes.subarray(secondStart, secondStart + secondLen), firstLen);
      const messageDigest = yield* digest.digest(Digest.sha256, signedPayload);
      const opened = yield* codecs.pkcs12(pfxBytes, Redacted.make("changeit"));
      const privateKey = yield* Effect.promise(() =>
        crypto.subtle.importKey(
          "pkcs8",
          new Uint8Array(opened.privateKey),
          { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
          false,
          ["sign"],
        ),
      );
      const detachedSigner = yield* makeDetachedSigner(
        {
          certificateDer: opened.certificate,
          chainDer: opened.chain,
          hashAlgorithm: "sha256",
        },
        signature,
        codecs,
      );
      const detached = yield* detachedSigner({
        messageDigest,
        icpBrasil: {
          ...IcpBrasilPadesPolicy.adRbV11,
          policyHash: new Uint8Array(32).fill(0x55),
        },
      });
      const tamperedCms = yield* detached.sign((data) =>
        Effect.promise(
          async () =>
            new Uint8Array(
              await crypto.subtle.sign("RSASSA-PKCS1-v1_5", privateKey, new Uint8Array(data)),
            ),
        ),
      );
      const tamperedBytes = new Uint8Array(validBytes);
      const hexCapacity = secondStart - firstLen - 2;
      const paddedHex = Hex.encode(tamperedCms).padEnd(hexCapacity, "0");
      tamperedBytes.set(
        Uint8Array.from(paddedHex, (char) => char.charCodeAt(0) & 0xff),
        firstLen + 1,
      );
      const tamperedReport = yield* validateDocument(tamperedBytes, offline);
      expect(tamperedReport.signatures[0]?.integrity.status).toBe("intact");
      expect(tamperedReport.signatures[0]?.policy).toBeUndefined();
      expect(tamperedReport.signatures[0]?.issues.map(({ code }) => code)).toContain(
        "noSignaturePolicy",
      );
    }).pipe(
      Effect.provide(
        Layer.merge(
          pdfSignaturesLayer.pipe(Layer.provideMerge(runtime)),
          withStore(customStore(root)),
        ),
      ),
    ),
  );
});

describe("reportPolicy", () => {
  const ref = (number: number) => ({ number, generation: 0 });
  const policy = {
    byteRange: [0, 10, 20, 30] satisfies [number, number, number, number],
    fieldName: "Contratante",
    fieldLocks: [],
  };
  const changes = (
    entries: ReadonlyArray<{
      readonly kind: PdfCoreRevisionChanges["changes"][number]["kind"];
      readonly change: "added" | "modified" | "removed";
      readonly fieldNames: ReadonlyArray<string>;
    }>,
  ): PdfCoreRevisionChanges => ({
    fromRevisionIndex: 1,
    changes: entries.map((entry, index) => ({ ...entry, ref: ref(index + 10), revisionEnd: 900 })),
    policies: [],
    pageContentChanged: false,
  });
  const fields = ["Contratante", "Contratada"];

  it("permits a verified document timestamp revision that only adds its own field", () => {
    const classified = reportPolicy(
      { ...policy, docMdp: 1 },
      changes([
        { kind: "docTimeStamp", change: "added", fieldNames: ["Timestamp"] },
        { kind: "signatureField", change: "added", fieldNames: ["Timestamp"] },
        { kind: "signatureField", change: "modified", fieldNames: [] },
        { kind: "widgetAppearance", change: "added", fieldNames: ["Timestamp"] },
        { kind: "acroForm", change: "modified", fieldNames: [] },
        { kind: "dss", change: "added", fieldNames: [] },
      ]),
      fields,
      [{ revisionEnd: 900, fieldName: "Timestamp" }],
    );
    expect(classified?.violations).toEqual([]);
  });

  it("rejects an unverified document timestamp revision under P=1", () => {
    const classified = reportPolicy(
      { ...policy, docMdp: 1 },
      changes([
        { kind: "docTimeStamp", change: "added", fieldNames: ["Timestamp"] },
        { kind: "signatureField", change: "added", fieldNames: ["Timestamp"] },
        { kind: "acroForm", change: "modified", fieldNames: [] },
      ]),
      fields,
      [],
    );
    expect(classified?.violations.map(({ kind }) => kind)).toEqual([
      "docTimeStamp",
      "signatureField",
      "acroForm",
    ]);
  });

  it("rejects an approval signature piggybacked into a verified document timestamp revision", () => {
    const classified = reportPolicy(
      { ...policy, docMdp: 1 },
      changes([
        { kind: "docTimeStamp", change: "added", fieldNames: ["Timestamp"] },
        { kind: "signatureField", change: "added", fieldNames: ["Timestamp"] },
        { kind: "signature", change: "added", fieldNames: ["Piggybacked"] },
        { kind: "signatureField", change: "added", fieldNames: ["Piggybacked"] },
        { kind: "widgetAppearance", change: "added", fieldNames: ["Piggybacked"] },
        { kind: "acroForm", change: "modified", fieldNames: [] },
      ]),
      fields,
      [{ revisionEnd: 900, fieldName: "Timestamp" }],
    );
    expect(classified?.violations.map(({ kind }) => kind)).toEqual([
      "signature",
      "signatureField",
      "widgetAppearance",
      "acroForm",
    ]);
    const fieldLocked = reportPolicy(
      {
        ...policy,
        docMdp: 2,
        fieldLocks: [{ action: "Include", fields: ["Contratada"] }],
      },
      changes([
        { kind: "docTimeStamp", change: "added", fieldNames: ["Timestamp"] },
        { kind: "signatureField", change: "added", fieldNames: ["Timestamp"] },
        { kind: "signature", change: "added", fieldNames: ["Contratada"] },
        { kind: "signatureField", change: "modified", fieldNames: ["Contratada"] },
      ]),
      fields,
      [{ revisionEnd: 900, fieldName: "Timestamp" }],
    );
    expect(fieldLocked?.violations.map(({ kind }) => kind)).toEqual([
      "signature",
      "signatureField",
    ]);
  });

  it("rejects a timestamp revision that also rewrites an existing signature widget", () => {
    const classified = reportPolicy(
      { ...policy, docMdp: 1 },
      changes([
        { kind: "docTimeStamp", change: "added", fieldNames: ["Timestamp"] },
        { kind: "signatureField", change: "modified", fieldNames: ["Contratante"] },
        { kind: "widgetAppearance", change: "modified", fieldNames: ["Contratante"] },
      ]),
      fields,
      [{ revisionEnd: 900, fieldName: "Timestamp" }],
    );
    expect(classified?.violations.map(({ kind }) => kind)).toEqual([
      "signatureField",
      "widgetAppearance",
    ]);
  });

  it("lets a later signature fill only its own field under P=2", () => {
    const own = reportPolicy(
      { ...policy, docMdp: 2 },
      changes([
        { kind: "signature", change: "added", fieldNames: ["Contratada"] },
        { kind: "signatureField", change: "modified", fieldNames: ["Contratada"] },
        { kind: "widgetAppearance", change: "modified", fieldNames: ["Contratada"] },
        { kind: "acroForm", change: "modified", fieldNames: [] },
      ]),
      fields,
    );
    expect(own?.violations).toEqual([]);
    const other = reportPolicy(
      { ...policy, docMdp: 2 },
      changes([
        { kind: "signature", change: "added", fieldNames: ["Contratada"] },
        { kind: "widgetAppearance", change: "modified", fieldNames: ["Contratante"] },
      ]),
      fields,
    );
    expect(other?.violations.map(({ fieldNames }) => fieldNames)).toEqual([["Contratante"]]);
    const repainted = reportPolicy(
      { ...policy, docMdp: 2 },
      changes([{ kind: "widgetAppearance", change: "modified", fieldNames: ["Contratante"] }]),
      fields,
    );
    expect(repainted?.violations).toHaveLength(1);
  });
});
