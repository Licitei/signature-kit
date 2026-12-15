import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, layer } from "@effect/vitest";
import { Effect, Layer } from "effect";

import { PdfCoreErrorCodeValue } from "../../dist/wasm/config.js";
import { pdfCoreFileLayer } from "../../dist/wasm/file.js";
import { PdfCore } from "../../dist/wasm/pdf-core.js";
import { PDF_CORE_FIXTURES_DIR } from "./corpus.ts";

const testLayer = pdfCoreFileLayer.pipe(Layer.provide(NodeServices.layer));
const readFixture = (name: string): Uint8Array =>
  new Uint8Array(readFileSync(join(PDF_CORE_FIXTURES_DIR, name)));

const pdfFromObjects = (objects: ReadonlyArray<string>): Uint8Array => {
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
  return new TextEncoder().encode(pdf);
};

const stream = (dict: string, data: string): string =>
  `<< /Length ${data.length} ${dict} >>\nstream\n${data}\nendstream`;

const image = (data: string): string =>
  stream(
    "/Type /XObject /Subtype /Image /Width 2 /Height 2 /BitsPerComponent 8 /ColorSpace /DeviceGray",
    data,
  );

const encryptedFixture = (): Uint8Array => {
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R >>",
  ];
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
    `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R /Encrypt << /Filter /Standard >> >>\nstartxref\n${xref}\n%%EOF\n`;
  return new TextEncoder().encode(pdf);
};

const duplicateImageFixture = (): Uint8Array => {
  const content = "q 10 0 0 10 0 0 cm /Im1 Do Q q 10 0 0 10 20 0 cm /Im2 Do Q";
  return pdfFromObjects([
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 4 0 R /Resources << /XObject << /Im1 5 0 R /Im2 6 0 R >> >> >>",
    stream("", content),
    image("abcd"),
    image("abcd"),
  ]);
};

const displayBytes = (
  lists: ReadonlyArray<{ ops: Uint8Array; blobs: ReadonlyArray<Uint8Array> }>,
) =>
  lists.map((list) => ({
    ops: Array.from(list.ops),
    blobs: list.blobs.map((blob) => Array.from(blob)),
  }));

const qpdfCheck = (bytes: Uint8Array): void => {
  if (spawnSync("qpdf", ["--version"], { encoding: "utf8" }).status !== 0) {
    console.log("qpdf is not installed; skipping qpdf --check");
    return;
  }
  const directory = mkdtempSync(join(tmpdir(), "signature-kit-optimize-"));
  const file = join(directory, "optimized.pdf");
  writeFileSync(file, bytes);
  const checked = spawnSync("qpdf", ["--check", file], { encoding: "utf8" });
  rmSync(directory, { force: true, recursive: true });
  expect(checked.status, checked.stderr).toBe(0);
};

layer(testLayer)("PdfCore.optimize", (it) => {
  it.effect(
    "rewrites a fixture without changing pages, text, display lists, or qpdf validity",
    () =>
      Effect.gen(function* () {
        const core = yield* PdfCore;
        const input = readFixture("takumi-declaration.pdf");
        const optimized = yield* core.optimize(input);
        expect(optimized.stats.inputBytes).toBe(input.byteLength);
        expect(optimized.stats.outputBytes).toBe(optimized.bytes.byteLength);

        const beforeInspection = yield* core.inspect(input, { text: false, links: false });
        const afterInspection = yield* core.inspect(optimized.bytes, { text: false, links: false });
        expect(afterInspection.pages).toHaveLength(beforeInspection.pages.length);
        expect(yield* core.text(optimized.bytes)).toEqual(yield* core.text(input));

        const pageIndexes = beforeInspection.pages.map((_, index) => index);
        const beforeRender = yield* core.renderPages(input, { pageIndexes, scale: 1 });
        const afterRender = yield* core.renderPages(optimized.bytes, { pageIndexes, scale: 1 });
        expect(displayBytes(afterRender)).toEqual(displayBytes(beforeRender));
        qpdfCheck(optimized.bytes);
      }),
  );

  it.effect("deduplicates byte-identical image streams and reports stats", () =>
    Effect.gen(function* () {
      const core = yield* PdfCore;
      const optimized = yield* core.optimize(duplicateImageFixture());
      expect(optimized.stats.duplicatesMerged).toBe(1);
      const inspection = yield* core.inspect(optimized.bytes, { text: false, links: false });
      expect(inspection.pages).toHaveLength(1);
    }),
  );

  it.effect("rejects JPEG quality outside the integer range", () =>
    Effect.gen(function* () {
      const core = yield* PdfCore;
      const pdf = duplicateImageFixture();
      for (const jpegQuality of [0, 75.5, 101]) {
        const rejected = yield* Effect.flip(core.optimize(pdf, { jpegQuality }));
        expect(rejected.code).toBe(PdfCoreErrorCodeValue.invalidOptions);
      }
    }),
  );

  it.effect("rejects encrypted PDFs with a typed error", () =>
    Effect.gen(function* () {
      const core = yield* PdfCore;
      const rejected = yield* Effect.flip(core.optimize(encryptedFixture()));
      expect(rejected.code).toBe(PdfCoreErrorCodeValue.encryptedPdf);
    }),
  );

  it.effect("rejects signed PDFs unless invalidation is explicit", () =>
    Effect.gen(function* () {
      const core = yield* PdfCore;
      const input = readFixture("icp-signed.pdf");
      const rejected = yield* Effect.flip(core.optimize(input));
      expect(rejected.code).toBe(PdfCoreErrorCodeValue.signedPdf);
      const allowed = yield* core.optimize(input, { invalidateSignatures: true });
      expect(allowed.bytes.byteLength).toBeGreaterThan(0);
    }),
  );

  it.effect("reports size and median timing on the largest repository fixture", () =>
    Effect.gen(function* () {
      const core = yield* PdfCore;
      const input = readFixture("habilitacao-150.pdf");
      const runs = yield* Effect.forEach(Array.from({ length: 5 }), () =>
        Effect.gen(function* () {
          const started = performance.now();
          const optimized = yield* core.optimize(input);
          return { duration: performance.now() - started, optimized };
        }),
      );
      const durations = runs.map(({ duration }) => duration);
      const last = runs.at(-1)?.optimized;
      const output = last?.bytes ?? new Uint8Array();
      const reportedInputBytes = last?.stats.inputBytes ?? 0;
      durations.sort((left, right) => left - right);
      const median = durations[Math.floor(durations.length / 2)] ?? 0;
      const inspection = yield* core.inspect(output, { text: false, links: false });
      expect(inspection.pages).toHaveLength(150);
      console.log(
        `optimize habilitacao-150.pdf input=${input.byteLength} output=${output.byteLength} medianMs=${median.toFixed(2)} timings=${durations.map((value) => value.toFixed(2)).join(",")}`,
      );
      expect(reportedInputBytes).toBe(input.byteLength);
      qpdfCheck(output);
    }),
  );
});
