import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, layer } from "@effect/vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Layer } from "effect";

import { PdfCoreErrorCodeValue } from "../../dist/wasm/config.js";
import type { PdfCoreTransformSteps } from "../../dist/wasm/tool-schemas.js";
import { pdfCoreFileLayer } from "../../dist/wasm/file.js";
import { PdfCore } from "../../dist/wasm/pdf-core.js";

const testLayer = pdfCoreFileLayer.pipe(Layer.provide(NodeServices.layer));
const encoder = new TextEncoder();

const buildPdf = (objects: ReadonlyArray<string>): Uint8Array => {
  const pdfHeader = "%PDF-1.7\n";
  const pdfBodies = objects.map((body, index) => `${index + 1} 0 obj\n${body}\nendobj\n`);
  const pdfStarts = pdfBodies.reduce<number[]>(
    (list, chunk) => {
      list.push((list.at(-1) ?? 0) + chunk.length);
      return list;
    },
    [pdfHeader.length],
  );
  const offsets = pdfStarts.slice(0, pdfBodies.length);
  const xref = pdfStarts[pdfBodies.length] ?? pdfHeader.length;
  const pdf =
    `${pdfHeader}${pdfBodies.join("")}` +
    `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n` +
    offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("") +
    `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return encoder.encode(pdf);
};

const stream = (content: string, dict = ""): string =>
  `<< /Length ${content.length} ${dict} >>\nstream\n${content}\nendstream`;

const text = (value: string): string => `BT /F1 12 Tf 20 150 Td (${value}) Tj ET`;

const twoPages = (): Uint8Array =>
  buildPdf([
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [4 0 R 6 0 R] /Count 2 /Rotate 90 >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 400] /Rotate 0 /Contents 5 0 R /Resources << /Font << /F1 3 0 R >> >> >>",
    stream(text("First")),
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 400] /Contents 7 0 R /Resources << /Font << /F1 3 0 R >> >> >>",
    stream(text("Second")),
  ]);

const checkWithQpdf = Effect.fn(function* (parts: ReadonlyArray<Uint8Array>) {
  const probe = spawnSync("qpdf", ["--version"], { encoding: "utf8" });
  if (probe.error !== undefined && "code" in probe.error && probe.error.code === "ENOENT") {
    console.info("qpdf is not installed");
    return;
  }
  const directory = yield* Effect.acquireRelease(
    Effect.sync(() => mkdtempSync(join(tmpdir(), "pdf-split-"))),
    (directory) => Effect.sync(() => rmSync(directory, { recursive: true })),
  );
  const failures: Array<string> = [];
  parts.forEach((part, index) => {
    const path = join(directory, `${index}.pdf`);
    writeFileSync(path, part);
    const checked = spawnSync("qpdf", ["--check", path], { encoding: "utf8" });
    if (checked.status !== 0) {
      failures.push(checked.stderr);
    }
  });
  expect(failures).toEqual([]);
});

layer(testLayer)("pdf page toolbox", (it) => {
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
      expect((yield* core.document(source)).pages.map(({ rotate }) => rotate)).toEqual([0, 90]);
      const turned = yield* core.transform(source, [
        { op: "rotate", degrees: 90, pages: [{ start: 1, end: 1 }] },
        { op: "rotate", degrees: 180, pages: [{ start: 1, end: 1 }] },
      ]);
      expect((yield* core.document(turned)).pages.map(({ rotate }) => rotate)).toEqual([0, 0]);
      const cropped = yield* core.transform(source, [
        {
          op: "crop",
          pages: [{ start: 0, end: 0 }],
          rectangle: [10, 20, 200, 300],
        },
      ]);
      expect((yield* core.document(cropped)).pages[0]?.cropBox).toEqual([10, 20, 200, 300]);
      const outside = yield* Effect.flip(
        core.transform(source, [
          { op: "crop", pages: [{ start: 0, end: 0 }], rectangle: [-1, 0, 10, 10] },
        ]),
      );
      expect(outside.code).toBe(PdfCoreErrorCodeValue.invalidOptions);
    }),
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
      const unsigned = buildPdf([
        "<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [4 0 R] >> >>",
        "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Annots [4 0 R] >>",
        "<< /Type /Annot /Subtype /Widget /FT /Sig /T (Sig) /Rect [0 0 10 10] >>",
      ]);
      const preserved = yield* core.transform(unsigned, [{ op: "flatten" }]);
      expect(new TextDecoder().decode(preserved)).toContain("/FT /Sig");
      const signed = readFileSync(
        new URL("../../../../crates/pdf/tests/fixtures/pdf/icp-signed.pdf", import.meta.url),
      );
      const rejected = yield* Effect.flip(core.transform(signed, []));
      expect(rejected.code).toBe(PdfCoreErrorCodeValue.signedPdf);
      const rejectedSplit = yield* Effect.flip(
        core.split(signed, { kind: "everyPages", pages: 1 }),
      );
      expect(rejectedSplit.code).toBe(PdfCoreErrorCodeValue.signedPdf);
      expect((yield* Effect.flip(core.merge([{ pdf: signed }]))).code).toBe(
        PdfCoreErrorCodeValue.signedPdf,
      );
      expect((yield* Effect.flip(core.edit(signed, [], { mode: "rewrite" }))).code).toBe(
        PdfCoreErrorCodeValue.signedPdf,
      );
      const rewritten = yield* core.edit(signed, [], {
        mode: "rewrite",
        invalidateSignatures: true,
      });
      const merged = yield* core.merge([{ pdf: signed }], { invalidateSignatures: true });
      expect((yield* core.document(rewritten)).pages.length).toBeGreaterThan(0);
      expect((yield* core.document(merged)).pages.length).toBeGreaterThan(0);
      const opened = yield* core.transform(signed, [], { invalidateSignatures: true });
      expect((yield* core.document(opened)).pages.length).toBeGreaterThan(0);
    }),
  );

  it.effect("splits into documents that parse again", () =>
    Effect.gen(function* () {
      const core = yield* PdfCore;
      const source = twoPages();
      const parts = yield* core.split(source, { kind: "everyPages", pages: 1 });
      expect(parts).toHaveLength(2);
      expect(parts.every(({ overBudget }) => !overBudget)).toBe(true);
      expect(yield* core.text(parts[0]?.bytes ?? new Uint8Array())).toEqual(["First"]);
      expect(yield* core.text(parts[1]?.bytes ?? new Uint8Array())).toEqual(["Second"]);
      for (const part of parts) {
        expect((yield* core.document(part.bytes)).pages).toHaveLength(1);
      }
      yield* Effect.scoped(checkWithQpdf(parts.map(({ bytes }) => bytes)));
      const ranged = yield* core.split(source, {
        kind: "ranges",
        ranges: [{ start: 1, end: 1 }],
      });
      expect(yield* core.text(ranged[0]?.bytes ?? new Uint8Array())).toEqual(["Second"]);
    }),
  );

  it.effect("covers the remaining page steps", () =>
    Effect.gen(function* () {
      const core = yield* PdfCore;
      const source = buildPdf([
        "<< /Type /Catalog /Pages 2 0 R /Outlines 8 0 R >>",
        "<< /Type /Pages /Kids [4 0 R 6 0 R 11 0 R] /Count 3 >>",
        "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
        "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 400] /Contents 5 0 R /Resources << /Font << /F1 3 0 R >> >> >>",
        stream(text("Alpha")),
        "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 400] /Rotate 90 /Contents 7 0 R /Resources << /Font << /F1 3 0 R >> >> /Annots [9 0 R] >>",
        stream(text("Beta")),
        "<< /Type /Outlines /First 10 0 R /Last 10 0 R /Count 1 >>",
        "<< /Type /Annot /Subtype /Link /Rect [0 0 10 10] /Dest [4 0 R /Fit] >>",
        "<< /Title (AlphaOutline) /Dest [4 0 R /Fit] /Parent 8 0 R >>",
        "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 250 350] /Contents 12 0 R /Resources << /Font << /F1 3 0 R >> >> >>",
        stream(text("Gamma")),
      ]);
      const blank = yield* core.transform(source, [{ op: "insertBlank", at: 2 }]);
      const blankPages = (yield* core.document(blank)).pages;
      expect(blankPages).toHaveLength(4);
      expect(blankPages[2]?.mediaBox).toEqual([0, 0, 250, 350]);
      expect(yield* core.text(blank)).toEqual(["Alpha", "Beta", "", "Gamma"]);
      const sized = yield* core.transform(source, [
        { op: "insertBlank", at: 0, size: { width: 120, height: 80 } },
      ]);
      expect((yield* core.document(sized)).pages[0]?.mediaBox).toEqual([0, 0, 120, 80]);
      const deleted = yield* core.transform(source, [
        { op: "delete", ranges: [{ start: 0, end: 0 }] },
      ]);
      expect(yield* core.text(deleted)).toEqual(["Beta", "Gamma"]);
      const reordered = yield* core.transform(source, [{ op: "reorder", order: [2, 0, 1] }]);
      expect(yield* core.text(reordered)).toEqual(["Gamma", "Alpha", "Beta"]);
      const invalidReorders: PdfCoreTransformSteps = [
        { op: "reorder", order: [0, 1] },
        { op: "reorder", order: [0, 0, 2] },
        { op: "reorder", order: [0, 1, 3] },
      ];
      for (const step of invalidReorders) {
        const rejected = yield* Effect.flip(core.transform(source, [step]));
        expect(rejected.code).toBe(PdfCoreErrorCodeValue.invalidOptions);
      }
      const reorderedText = new TextDecoder().decode(reordered);
      expect(reorderedText).toContain("AlphaOutline");
      expect(reorderedText).toContain("/Subtype /Link");
      const pruned = yield* core.transform(source, [
        { op: "select", ranges: [{ start: 1, end: 2 }] },
      ]);
      const prunedText = new TextDecoder().decode(pruned);
      expect(prunedText.includes("AlphaOutline")).toBe(false);
      expect(prunedText.includes("/Subtype /Link")).toBe(false);
    }),
  );

  it.effect("reports a page that cannot fit the byte budget", () =>
    Effect.gen(function* () {
      const core = yield* PdfCore;
      const payload = "x".repeat(4_000);
      const source = buildPdf([
        "<< /Type /Catalog /Pages 2 0 R >>",
        "<< /Type /Pages /Kids [3 0 R 5 0 R 7 0 R] /Count 3 >>",
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 4 0 R /Resources << >> /LongValue (${payload}) >>`,
        stream(""),
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 6 0 R /Resources << >> /LongValue (${payload}) >>`,
        stream(""),
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 8 0 R /Resources << >> /LongValue (${payload}) >>`,
        stream(""),
      ]);
      const fitting = yield* core.split(source, { kind: "maxBytes", maxBytes: 6_000 });
      expect(fitting.length).toBeGreaterThan(1);
      expect(
        fitting.every(({ bytes, overBudget }) => !overBudget && bytes.byteLength <= 6_000),
      ).toBe(true);
      const alone = yield* core.split(source, { kind: "maxBytes", maxBytes: 1 });
      expect(alone).toHaveLength(3);
      for (const { bytes, overBudget } of alone) {
        expect(overBudget).toBe(true);
        expect((yield* core.document(bytes)).pages).toHaveLength(1);
      }
    }),
  );
});
