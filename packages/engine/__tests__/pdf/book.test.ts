import * as NodeServices from "@effect/platform-node/NodeServices";
import { Digest } from "effect/crypto";
import { expect, layer } from "@effect/vitest";
import { Effect, Layer } from "effect";

import { bookParts, bookProjection } from "../../bench/book-projection.ts";
import { Box, Document, Page, Stack, Text, compose } from "../../dist/compose.js";
import { composeFileLayer } from "../../dist/wasm/compose.js";
import { PdfCoreErrorCodeValue } from "../../dist/wasm/config.js";
import { pdfCoreFileLayer } from "../../dist/wasm/file.js";
import { PdfCore, pdfCoreBytesSource } from "../../dist/wasm/pdf-core.js";

const layers = Layer.merge(composeFileLayer, pdfCoreFileLayer).pipe(
  Layer.provide([NodeServices.layer, Digest.layerWebCrypto]),
);
const page = (number: number, left: string[]) =>
  Page(
    left.map((line) => Text(line, { fontSize: 11 })),
    {
      margins: 68,
      header: Stack([Text("The Running Header", { fontSize: 9 })]),
      footer: Stack([Text(String(number), { fontSize: 9 })]),
    },
  );

layer(layers)((it) => {
  it.effect("extracts prose, headings, page seams and repeated furniture from composed pages", () =>
    Effect.gen(function* () {
      const core = yield* PdfCore;
      const pdf = yield* compose(
        Document(
          page(1, [
            "Volume I",
            "Chapter 1: The Arrival",
            "The traveler met a watch-",
            "maker and bought a para-",
          ]),
          page(2, ["chute before the storm."]),
          page(3, ["Chapter 2: The Return", "He found shelter."]),
        ),
      );
      const output = yield* core.book(pdf);
      expect(output.pages).toBe(3);
      expect(output.nonemptyPages).toBe(3);
      expect(output.markdown).toContain("# Volume I");
      expect(output.markdown).toContain("## Chapter 1: The Arrival");
      expect(output.markdown).toContain(
        "The traveler met a watchmaker and bought a parachute before the storm.",
      );
      expect(output.markdown).toContain("## Chapter 2: The Return");
      expect(output.markdown).not.toContain("The Running Header");
      expect(output.markdown).not.toMatch(/^\s*[1-3]\s*$/m);
      expect(output.markdown.match(/The traveler/g)).toHaveLength(1);
      const ranges = yield* Effect.forEach([0, 1, 2], (start) =>
        core.book(pdf, { start, end: start + 1 }),
      );
      expect(ranges.map(({ markdown }) => markdown).join("")).toBe(output.markdown);
    }),
  );

  it.effect("stitches across analysis windows and preserves blank-page coverage", () =>
    Effect.gen(function* () {
      const core = yield* PdfCore;
      const sheets = Array.from({ length: 130 }, (_, index) => {
        if (index === 127) return page(index + 1, ["The boundary sent a sig-"]);
        if (index === 128) return page(index + 1, ["nal to another window."]);
        if (index === 129) return Page([Box([], { height: 40 })]);
        return page(index + 1, [`The record contains entry ${index + 1}.`]);
      });
      const pdf = yield* compose(Document(...sheets));
      const full = yield* core.book(pdf);
      const left = yield* core.book(pdf, { start: 0, end: 128 });
      const right = yield* core.book(pdf, { start: 128, end: 130 });
      expect(left.pages + right.pages).toBe(130);
      expect(left.nonemptyPages + right.nonemptyPages).toBe(129);
      expect(left.markdown + right.markdown).toBe(full.markdown);
      const plan = yield* core.bookPlan(pdf);
      expect(plan.pageCosts).toHaveLength(full.pages);
      expect(yield* core.bookPlanned(pdf, plan.index, { start: 0, end: 128 })).toEqual(left);
      expect(yield* core.bookPlanned(pdf, plan.index, { start: 128, end: 130 })).toEqual(right);
      const corrupt = yield* Effect.flip(
        core.bookPlanned(pdf, plan.index.subarray(1), { start: 0, end: 1 }),
      );
      expect(corrupt.code).toBe(PdfCoreErrorCodeValue.invalidOptions);
      const sparse = yield* core.openLazy(pdfCoreBytesSource(pdf), { allowFullRead: false });
      expect(yield* sparse.book({ start: 128, end: 130 })).toEqual(right);
      expect(yield* sparse.book({ start: 0, end: 128 })).toEqual(left);
      expect((yield* sparse.stats).strategy).toBe("lazy");
      expect(full.markdown).toContain("The boundary sent a signal to another window.");
      const empty = yield* Effect.flip(core.book(pdf, { start: 0, end: 0 }));
      expect(empty.code).toBe(PdfCoreErrorCodeValue.invalidOptions);
      const outside = yield* Effect.flip(core.book(pdf, { start: 129, end: 131 }));
      expect(outside.code).toBe(PdfCoreErrorCodeValue.invalidOptions);
    }),
  );

  it.effect("preserves a projected range and detects access to omitted streams", () =>
    Effect.gen(function* () {
      const core = yield* PdfCore;
      const sheets = Array.from({ length: 300 }, (_, index) =>
        page(index + 1, [`Chapter ${index + 1}: A separate entry`, `The record is ${index + 1}.`]),
      );
      const pdf = yield* compose(Document(...sheets));
      const plan = yield* core.bookPlan(pdf);
      const range = { start: 0, end: 128 };
      const projected = bookProjection(plan.index)(pdf, range);
      expect(projected.bytes).toBeLessThan(pdf.byteLength);
      const input = new Uint8Array(projected.bytes);
      let cursor = 0;
      for (const part of bookParts(pdf, projected.segments)) {
        input.set(part, cursor);
        cursor += part.byteLength;
      }
      expect(yield* core.bookPlanned(input, projected.index, range)).toEqual(
        yield* core.book(pdf, range),
      );
      const omitted = yield* Effect.flip(
        core.bookPlanned(input, projected.index, { start: 280, end: 281 }),
      );
      expect(omitted.code).toBe(PdfCoreErrorCodeValue.unsupportedFeature);
    }),
  );
});
