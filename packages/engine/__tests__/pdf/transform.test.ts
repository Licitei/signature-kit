import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Layer, Result } from "effect";

import { PdfCoreErrorCodeValue } from "../../dist/wasm/config.js";
import { pdfCoreFileLayer } from "../../dist/wasm/file.js";
import { PdfCore } from "../../dist/wasm/pdf-core.js";

const layer = pdfCoreFileLayer.pipe(Layer.provide(NodeServices.layer));
const encoder = new TextEncoder();

const buildPdf = (objects: ReadonlyArray<string>): Uint8Array => {
  let pdf = "%PDF-1.7\n";
  const offsets: Array<number> = [];
  objects.forEach((body, index) => {
    offsets.push(pdf.length);
    pdf += `${index + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  pdf += offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("");
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return encoder.encode(pdf);
};

const stream = (content: string, dict = ""): string =>
  `<< /Length ${content.length} ${dict} >>\nstream\n${content}\nendstream`;

const text = (value: string): string => `BT /F1 12 Tf 20 150 Td (${value}) Tj ET`;

const twoPages = (): Uint8Array =>
  buildPdf([
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [4 0 R 6 0 R] /Count 2 >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 400] /Contents 5 0 R /Resources << /Font << /F1 3 0 R >> >> >>",
    stream(text("First")),
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 400] /Rotate 90 /Contents 7 0 R /Resources << /Font << /F1 3 0 R >> >> >>",
    stream(text("Second")),
  ]);

const checkWithQpdf = (parts: ReadonlyArray<Uint8Array>) => {
  const probe = spawnSync("qpdf", ["--version"], { encoding: "utf8" });
  if (probe.error !== undefined && "code" in probe.error && probe.error.code === "ENOENT") {
    console.info("qpdf is not installed; skipping qpdf --check");
    return;
  }
  const directory = mkdtempSync(join(tmpdir(), "pdf-split-"));
  const failures: Array<string> = [];
  parts.forEach((part, index) => {
    const path = join(directory, `${index}.pdf`);
    writeFileSync(path, part);
    const checked = spawnSync("qpdf", ["--check", path], { encoding: "utf8" });
    if (checked.status !== 0) {
      failures.push(checked.stderr);
    }
  });
  rmSync(directory, { recursive: true });
  expect(failures).toEqual([]);
};

describe("pdf page toolbox", () => {
  it.effect("reorders, rotates, and crops pages", () =>
    Effect.gen(function* () {
      const core = yield* PdfCore;
      const source = twoPages();
      const selected = yield* core.transform(source, [
        {
          op: "select",
          ranges: [
            { start: 1, end: 1 },
            { start: 0, end: 0 },
          ],
        },
      ]);
      expect(yield* core.text(selected)).toEqual(["Second", "First"]);
      const turned = yield* core.transform(source, [
        { op: "rotate", degrees: 90, pages: [{ start: 1, end: 1 }] },
      ]);
      const turnedPages = (yield* core.document(turned)).pages;
      expect(turnedPages[1]?.rotate).toBe(180);
      const cropped = yield* core.transform(source, [
        {
          op: "crop",
          pages: [{ start: 0, end: 0 }],
          rectangle: [10, 20, 200, 300],
        },
      ]);
      expect((yield* core.document(cropped)).pages[0]?.cropBox).toEqual([10, 20, 200, 300]);
      const outside = yield* Effect.result(
        core.transform(source, [
          { op: "crop", pages: [{ start: 0, end: 0 }], rectangle: [-1, 0, 10, 10] },
        ]),
      );
      expect(Result.isFailure(outside)).toBe(true);
      if (Result.isFailure(outside)) {
        expect(outside.failure.code).toBe(PdfCoreErrorCodeValue.invalidOptions);
      }
    }).pipe(Effect.provide(layer)),
  );

  it.effect("flattens a widget and rejects a signature", () =>
    Effect.gen(function* () {
      const core = yield* PdfCore;
      const form = buildPdf([
        "<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [6 0 R] >> >>",
        "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] /Contents 4 0 R /Resources << >> /Annots [6 0 R] >>",
        stream(""),
        stream(
          "1 0 0 rg 0 0 80 20 re f\n",
          "/Type /XObject /Subtype /Form /BBox [0 0 80 20] /Resources << >>",
        ),
        "<< /Type /Annot /Subtype /Widget /FT /Tx /T (Name) /Rect [20 200 100 220] /AP << /N 5 0 R >> >>",
      ]);
      const flat = yield* core.transform(form, [{ op: "flatten" }]);
      expect(new TextDecoder().decode(flat).includes("/AcroForm")).toBe(false);
      expect(new TextDecoder().decode(flat).includes("/Widget")).toBe(false);
      const painted = yield* core.renderPages(flat);
      expect((painted[0]?.ops.byteLength ?? 0) > 0).toBe(true);
      const signed = buildPdf([
        "<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [4 0 R] >> >>",
        "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Annots [4 0 R] >>",
        "<< /Type /Annot /Subtype /Widget /FT /Sig /T (Sig) /Rect [0 0 10 10] >>",
      ]);
      const rejected = yield* Effect.result(core.transform(signed, []));
      expect(Result.isFailure(rejected)).toBe(true);
      if (Result.isFailure(rejected)) {
        expect(rejected.failure.code).toBe(PdfCoreErrorCodeValue.invalidOptions);
      }
      const opened = yield* core.transform(signed, [], { invalidateSignatures: true });
      expect((yield* core.document(opened)).pages).toHaveLength(1);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("splits into documents that parse again", () =>
    Effect.gen(function* () {
      const core = yield* PdfCore;
      const source = twoPages();
      const parts = yield* core.split(source, { kind: "everyPages", pages: 1 });
      expect(parts).toHaveLength(2);
      expect(yield* core.text(parts[0] ?? new Uint8Array())).toEqual(["First"]);
      expect(yield* core.text(parts[1] ?? new Uint8Array())).toEqual(["Second"]);
      for (const part of parts) {
        expect((yield* core.document(part)).pages).toHaveLength(1);
      }
      checkWithQpdf(parts);
      const ranged = yield* core.split(source, {
        kind: "ranges",
        ranges: [{ start: 1, end: 1 }],
      });
      expect(yield* core.text(ranged[0] ?? new Uint8Array())).toEqual(["Second"]);
    }).pipe(Effect.provide(layer)),
  );
});
