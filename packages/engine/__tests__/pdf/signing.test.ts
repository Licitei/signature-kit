import * as NodeServices from "@effect/platform-node/NodeServices";
import { Digest } from "effect/crypto";
import { expect, layer } from "@effect/vitest";
import { Effect, Layer, Result } from "effect";
import { Buffer } from "node:buffer";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { compose } from "../../dist/compose.js";
import { contractDocument } from "../../../../tooling/testing/compose-documents.js";
import { composeFileLayer } from "../../dist/wasm/compose.js";
import { PdfCoreErrorCodeValue } from "../../dist/wasm/config.js";
import type {
  PdfCorePrepareSignatureRequest,
  PdfCorePreparedSignature,
} from "../../dist/wasm/config.js";
import { pdfCoreFileLayer } from "../../dist/wasm/file.js";
import { PdfCore } from "../../dist/wasm/pdf-core.js";

const testLayer = Layer.merge(pdfCoreFileLayer, composeFileLayer).pipe(
  Layer.provide([NodeServices.layer, Digest.layerWebCrypto]),
);

const request = (name: string): PdfCorePrepareSignatureRequest => ({
  field: { kind: "create", name, page: 0, rect: [32, 28, 248, 72] },
  appearance: {
    kind: "visible",
    lines: [
      {
        text: "Assinado (José)",
        font: "Helvetica-Bold",
        position: [8, 19],
        size: 11,
        color: [0.1, 0.2, 0.3],
      },
      { text: "Local", font: "Helvetica", position: [8, 8], size: 8, color: [0.3] },
    ],
    border: { width: 1, color: [0.4] },
    image: {
      png: new Uint8Array(
        Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYPjfAAACgwGALqKZRAAAAABJRU5ErkJggg==",
          "base64",
        ),
      ),
      rect: [170, 4, 206, 40],
    },
  },
  contentsCapacity: 4096,
  date: "D:20261125135500Z",
  subFilter: "adbe.pkcs7.detached",
  reason: "Consentimento",
  location: "São Paulo",
  contactInfo: "test@example.com",
  sha512: true,
});

const verifyDigest = (prepared: PdfCorePreparedSignature) => {
  const [first, firstLength, second, secondLength] = prepared.byteRange;
  const content = Buffer.concat([
    prepared.pdf.subarray(first, first + firstLength),
    prepared.pdf.subarray(second, second + secondLength),
  ]);
  expect(prepared.contentsStart).toBe(first + firstLength + 1);
  expect(prepared.contentsEnd).toBe(second - 1);
  expect(prepared.pdf[prepared.contentsStart - 1]).toBe(0x3c);
  expect(prepared.pdf[prepared.contentsEnd]).toBe(0x3e);
  expect(second + secondLength).toBe(prepared.pdf.byteLength);
  expect(Buffer.from(prepared.sha256)).toEqual(createHash("sha256").update(content).digest());
  expect(Buffer.from(prepared.sha512 ?? [])).toEqual(createHash("sha512").update(content).digest());
  return content;
};

layer(testLayer)((it) => {
  it.effect("reports fields, FieldMDP, DocMDP, ranges and signing-only revision changes", () =>
    Effect.gen(function* () {
      const core = yield* PdfCore;
      const input = yield* core.create({ pages: [{ width: 300, height: 200 }] });
      const prepared = yield* core.prepareSignature(input, {
        ...request("Certificação"),
        docMdp: 1,
        lock: { action: "Include", fields: ["Group.Child"] },
      });
      verifyDigest(prepared);
      expect(prepared.pdf.subarray(0, input.byteLength)).toEqual(input);
      expect(new TextDecoder("latin1").decode(prepared.pdf)).toMatch(/\/Lock \d+ 0 R/);
      const report = yield* core.signatureFields(prepared.pdf);
      expect(report).toMatchObject({
        revisions: [input.byteLength, prepared.pdf.byteLength],
        docMdp: 1,
        fields: [
          {
            name: "Certificação",
            signed: true,
            lock: { action: "Include", fields: ["Group.Child"] },
            widgets: [{ page: 0, rect: [32, 28, 248, 72] }],
            signature: {
              byteRange: prepared.byteRange,
              revisionEnd: prepared.pdf.byteLength,
              subFilter: "adbe.pkcs7.detached",
            },
          },
        ],
      });
      const changes = yield* core.revisionChanges(prepared.pdf, input.byteLength);
      expect(changes.pageContentChanged).toBe(false);
      expect(new Set(changes.changes.map(({ kind }) => kind))).toEqual(
        new Set(["acroForm", "signatureField", "signature", "widgetAppearance"]),
      );
      const rejected = yield* Effect.result(
        core.prepareSignature(prepared.pdf, request("Another")),
      );
      expect(Result.isFailure(rejected) && rejected.failure).toMatchObject({
        code: PdfCoreErrorCodeValue.documentLocked,
        reason: "DocMDP forbids signing this document",
      });
      const malformed = yield* Effect.result(
        core.prepareSignature(input, { ...request("Invalid"), contentsCapacity: -1 }),
      );
      expect(Result.isFailure(malformed) && malformed.failure).toMatchObject({
        code: PdfCoreErrorCodeValue.invalidOptions,
        schemaName: "PdfCorePrepareSignatureRequest",
      });
    }),
  );

  const pdfFrom = (objects: ReadonlyArray<string>) => {
    const header = "%PDF-1.7\n";
    const chunks = objects.map((object, index) => `${index + 1} 0 obj\n${object}\nendobj\n`);
    const starts = chunks.reduce(
      (list, chunk) => {
        list.push((list.at(-1) ?? 0) + chunk.length);
        return list;
      },
      [header.length],
    );
    const xref = starts.at(-1) ?? header.length;
    const rows = starts
      .slice(0, -1)
      .map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`)
      .join("");
    return new TextEncoder().encode(
      `${header}${chunks.join("")}xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${rows}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`,
    );
  };

  it.effect("returns digests and evidence that do not retain the rest of the payload", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const core = yield* PdfCore;
        const input = yield* core.create({ pages: [{ width: 300, height: 200 }] });
        const prepared = yield* core.prepareSignature(input, request("Owned"));
        verifyDigest(prepared);
        expect(prepared.sha256.buffer.byteLength).toBe(32);
        expect(prepared.sha512?.buffer.byteLength).toBe(64);
        const evidence = {
          certificates: [new Uint8Array([0x30, 2, 5, 0]), new Uint8Array([0x30, 3, 2, 1, 1])],
          ocsp: [new Uint8Array([0x30, 3, 10, 1, 0])],
          crls: [new Uint8Array([0x30, 4, 4, 2, 7, 7])],
        };
        const session = yield* core.openSigningDocument([input]);
        const update = yield* session.addValidationData(evidence);
        const updated = yield* core.openSigningDocument([input, update]);
        const stored = yield* updated.validationData;
        expect(stored).toEqual(evidence);
        for (const entry of [...stored.certificates, ...stored.ocsp, ...stored.crls]) {
          expect(entry.buffer.byteLength).toBe(entry.byteLength);
        }
      }),
    ),
  );

  it.effect("reports rotated pages and the names of non-signature fields", () =>
    Effect.gen(function* () {
      const core = yield* PdfCore;
      const report = yield* core.signatureFields(
        pdfFrom([
          "<< /Type /Catalog /Pages 2 0 R /AcroForm 4 0 R >>",
          "<< /Type /Pages /Kids [3 0 R] /Count 1 /Rotate -90 >>",
          "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Annots [5 0 R 6 0 R] >>",
          "<< /Fields [5 0 R 6 0 R] >>",
          "<< /Type /Annot /Subtype /Widget /FT /Tx /T (SignatureKit) /Rect [0 0 10 10] >>",
          "<< /Type /Annot /Subtype /Widget /FT /Sig /T (Signer) /Rect [0 0 10 10] >>",
        ]),
      );
      expect(report.fields.map(({ name }) => name)).toEqual(["Signer"]);
      expect(report.otherNames).toEqual(["SignatureKit"]);
      expect(report.rotatedPages).toEqual([{ page: 0, rotate: 270 }]);
      const plain = yield* core.signatureFields(
        yield* core.create({ pages: [{ width: 300, height: 200 }] }),
      );
      expect(plain.otherNames).toEqual([]);
      expect(plain.rotatedPages).toEqual([]);
    }),
  );

  const unavailable = ["qpdf", "pdfsig", "openssl"].filter(
    (tool) =>
      spawnSync(tool, [tool === "pdfsig" ? "-v" : tool === "openssl" ? "version" : "--version"])
        .status !== 0,
  );

  const command = (tool: string, args: ReadonlyArray<string>) =>
    Effect.sync(() => {
      const result = spawnSync(tool, args, { encoding: "utf8", timeout: 20_000 });
      expect(result.error).toBeUndefined();
      expect(result.status, result.stdout + result.stderr).toBe(0);
      return result.stdout;
    });

  const sign = (directory: string, stem: string, prepared: PdfCorePreparedSignature) =>
    Effect.gen(function* () {
      const content = verifyDigest(prepared);
      const preparedPath = join(directory, `${stem}-prepared.pdf`);
      const signedPath = join(directory, `${stem}-signed.pdf`);
      const contentPath = join(directory, `${stem}.bin`);
      const cmsPath = join(directory, `${stem}.cms`);
      yield* Effect.promise(() => writeFile(preparedPath, prepared.pdf));
      yield* command("qpdf", ["--check", preparedPath]);
      yield* Effect.promise(() => writeFile(contentPath, content));
      yield* command("openssl", [
        "cms",
        "-sign",
        "-binary",
        "-outform",
        "DER",
        "-nosmimecap",
        "-noattr",
        "-md",
        "sha256",
        "-signer",
        join(directory, "cert.pem"),
        "-inkey",
        join(directory, "key.pem"),
        "-in",
        contentPath,
        "-out",
        cmsPath,
      ]);
      const cms = yield* Effect.promise(() => readFile(cmsPath));
      const hex = Buffer.from(cms.toString("hex"), "ascii");
      expect(hex.byteLength).toBeLessThanOrEqual(prepared.contentsEnd - prepared.contentsStart);
      const signed = prepared.pdf.slice();
      signed.set(hex, prepared.contentsStart);
      yield* Effect.promise(() => writeFile(signedPath, signed));
      yield* command("qpdf", ["--check", signedPath]);
      const verification = yield* command("pdfsig", ["-nocert", signedPath]);
      return { signed, verification };
    });

  it.effect.skipIf(unavailable.length > 0)(
    unavailable.length === 0
      ? "writes two detached CMS signatures independently accepted by qpdf and Poppler"
      : `writes two detached CMS signatures (skipped: missing ${unavailable.join(", ")})`,
    () =>
      Effect.gen(function* () {
        const core = yield* PdfCore;
        const directory = yield* Effect.acquireRelease(
          Effect.promise(() => mkdtemp(join(tmpdir(), "pdf-core-signing-"))),
          (path) => Effect.promise(() => rm(path, { recursive: true, force: true })),
        );
        yield* command("openssl", [
          "req",
          "-x509",
          "-newkey",
          "rsa:2048",
          "-noenc",
          "-days",
          "1",
          "-subj",
          "/CN=PDF Core Test",
          "-keyout",
          join(directory, "key.pem"),
          "-out",
          join(directory, "cert.pem"),
        ]);
        const input = yield* core.create({ pages: [{ width: 300, height: 200 }] });
        const first = yield* core.prepareSignature(input, request("First"));
        const signed = yield* sign(directory, "first", first);
        expect(signed.verification).toContain("Signature Field Name: First");
        expect(signed.verification.match(/Signature is Valid/g)).toHaveLength(1);

        const second = yield* core.prepareSignature(signed.signed, {
          ...request("Second"),
          field: { kind: "create", name: "Second", page: 0, rect: [0, 0, 0, 0] },
          appearance: { kind: "none" },
        });
        expect(second.pdf.subarray(0, signed.signed.byteLength)).toEqual(signed.signed);
        const coSigned = yield* sign(directory, "second", second);
        expect(coSigned.verification).toContain("Signature Field Name: First");
        expect(coSigned.verification).toContain("Signature Field Name: Second");
        expect(coSigned.verification.match(/Signature is Valid/g)).toHaveLength(2);
        const report = yield* core.signatureFields(coSigned.signed);
        expect(report.fields.find(({ name }) => name === "First")?.signature).toMatchObject({
          byteRange: first.byteRange,
          revisionEnd: signed.signed.byteLength,
        });
      }),
  );

  it.effect.skipIf(unavailable.length > 0)(
    "signs an existing composed AcroForm widget by name",
    () =>
      Effect.gen(function* () {
        const core = yield* PdfCore;
        const directory = yield* Effect.acquireRelease(
          Effect.promise(() => mkdtemp(join(tmpdir(), "pdf-compose-signing-"))),
          (path) => Effect.promise(() => rm(path, { recursive: true, force: true })),
        );
        yield* command("openssl", [
          "req",
          "-x509",
          "-newkey",
          "rsa:2048",
          "-noenc",
          "-days",
          "1",
          "-subj",
          "/CN=Compose Test",
          "-keyout",
          join(directory, "key.pem"),
          "-out",
          join(directory, "cert.pem"),
        ]);
        const bytes = yield* compose(contractDocument());
        const field = "assinatura-contratante";
        const prepared = yield* core.prepareSignature(bytes, {
          ...request(field),
          field: { kind: "existing", name: field },
        });
        expect(prepared.pdf.subarray(0, bytes.length)).toEqual(bytes);
        const signed = yield* sign(directory, "contract", prepared);
        expect(signed.verification).toContain(`Signature Field Name: ${field}`);
        expect(signed.verification).toContain("Signature is Valid");
      }),
  );
});
