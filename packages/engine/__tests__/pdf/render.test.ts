import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, layer } from "@effect/vitest";
import { Effect, Layer, Result } from "effect";

import { displayListViewport } from "../../dist/wasm/display-list.js";
import { PdfCoreErrorCodeValue } from "../../dist/wasm/config.js";
import { PDF_CORE_DEFAULT_RENDER_SCALE } from "../../dist/wasm/tool-schemas.js";
import { pdfCoreFileLayer } from "../../dist/wasm/file.js";
import { PdfCore } from "../../dist/wasm/pdf-core.js";
import { CORPUS_FIXTURE_NAMES, PDF_CORE_FIXTURES_DIR } from "./corpus.ts";

const testLayer = pdfCoreFileLayer.pipe(Layer.provide(NodeServices.layer));

const readFixture = (name: string): Uint8Array =>
  new Uint8Array(readFileSync(join(PDF_CORE_FIXTURES_DIR, name)));

const singlePage = (content: string, resources = "<< >>"): Uint8Array => {
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] /Contents 4 0 R /Resources ${resources} >>`,
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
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
    `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new TextEncoder().encode(pdf);
};

layer(testLayer)("PdfCore.renderPages", (it) => {
  it.effect("reports image substitutions and an interrupted content stream", () =>
    Effect.gen(function* () {
      const core = yield* PdfCore;
      const [image] = yield* core.renderPages(
        singlePage("q 10 0 0 10 0 0 cm BI /W 100000 /H 100000 /CS /G /BPC 8 /F /AHx ID 80> EI Q"),
      );
      expect(image?.diagnostics.substitutedImages).toBe(1);
      const [broken] = yield* core.renderPages(singlePage("BT (unterminated"));
      expect(broken?.diagnostics).toMatchObject({
        truncated: true,
        unsupportedFeatures: ["contentStream"],
      });
    }),
  );

  it.effect("renders every corpus fixture into display lists", () =>
    Effect.gen(function* () {
      const core = yield* PdfCore;
      for (const name of CORPUS_FIXTURE_NAMES) {
        const lists = yield* core.renderPages(readFixture(name));
        expect(lists.length).toBeGreaterThan(0);
        lists.forEach((list, index) => {
          expect(list.pageIndex).toBe(index);
          expect(list.scale).toBeCloseTo(PDF_CORE_DEFAULT_RENDER_SCALE, 10);
          expect(list.view[2]).toBeGreaterThan(list.view[0]);
          expect(list.view[3]).toBeGreaterThan(list.view[1]);
          expect(list.ops.byteLength).toBeGreaterThan(0);
        });
      }
    }),
  );

  it.effect("honours page indexes, scale and page rotation in the viewport", () =>
    Effect.gen(function* () {
      const core = yield* PdfCore;
      const lists = yield* core.renderPages(readFixture("rotated-cropped.pdf"), {
        pageIndexes: [1],
        scale: 2,
      });
      expect(lists).toHaveLength(1);
      const [list] = lists;
      if (list === undefined) return expect.fail("missing display list");
      expect(list.pageIndex).toBe(1);
      expect(list.rotate).toBe(270);
      expect(list.scale).toBe(2);
      const viewport = displayListViewport(list);
      const [x0, y0, x1, y1] = list.view;
      expect(viewport.width).toBe(Math.ceil((y1 - y0) * 2));
      expect(viewport.height).toBe(Math.ceil((x1 - x0) * 2));
      const upright = displayListViewport({ ...list, rotate: 0 }, 1);
      expect(upright.width).toBe(Math.ceil(x1 - x0));
      expect(upright.transform).toEqual([1, 0, 0, -1, -x0, y1]);
    }),
  );

  it.effect("fails with typed errors on invalid options, documents and pages", () =>
    Effect.gen(function* () {
      const core = yield* PdfCore;
      for (const options of [{ scale: 0 }, { scale: 65 }, { pageIndexes: [-1] }]) {
        const result = yield* Effect.result(core.renderPages(readFixture("links.pdf"), options));
        expect(Result.isFailure(result)).toBe(true);
        if (Result.isFailure(result)) {
          expect(result.failure.code).toBe(PdfCoreErrorCodeValue.invalidOptions);
          expect(result.failure.operation).toBe("pdfCore.render");
          expect(result.failure.schemaName).toBe("PdfCoreRenderOptions");
        }
      }
      const invalid = yield* Effect.flip(core.renderPages(new Uint8Array([1, 2, 3])));
      expect(invalid.code).toBe(PdfCoreErrorCodeValue.invalidPdf);
      const outOfRange = yield* Effect.flip(
        core.renderPages(readFixture("links.pdf"), { pageIndexes: [4] }),
      );
      expect(outOfRange.code).toBe(PdfCoreErrorCodeValue.pageOutOfRange);
    }),
  );

  it.effect("survives hostile content and truncated documents", () =>
    Effect.gen(function* () {
      const core = yield* PdfCore;
      const hostile = [
        "q q q q Q Q Q Q Q Q Q 1e999 0 0 1 0 0 cm 0 0 10 10 re W* n BT /F9 12 Tf (x) Tj ET",
        "BI /W 99999 /H 99999 /CS /RGB /BPC 8 ID abc EI",
        "/Missing Do /Missing sh 0 0 m 1 1 l 2 2 3 3 4 4 c h B*",
        Array.from({ length: 300 }, () => "q 1 0 0 1 1 1 cm").join(" "),
      ];
      for (const content of hostile) {
        const lists = yield* core.renderPages(singlePage(content));
        expect(lists).toHaveLength(1);
      }
      const fixture = readFixture("react-pdf-declaration.pdf");
      for (const length of [200, 1000, fixture.byteLength >> 1]) {
        const outcome = yield* Effect.result(core.renderPages(fixture.subarray(0, length)));
        if (Result.isFailure(outcome)) {
          expect(outcome.failure._tag).toBe("PdfCoreError");
        }
      }
    }),
  );

  it.effect("releases wasm memory across repeated renders", () =>
    Effect.gen(function* () {
      const core = yield* PdfCore;
      const pdf = readFixture("habilitacao-150.pdf");
      yield* Effect.forEach(
        Array.from({ length: 20 }, (_, round) => round),
        (round) =>
          core
            .renderPages(pdf, { pageIndexes: [round] })
            .pipe(Effect.map((lists) => expect(lists).toHaveLength(1))),
        { discard: true },
      );
      const all = yield* core.renderPages(pdf);
      expect(all).toHaveLength(150);
    }),
  );
});
