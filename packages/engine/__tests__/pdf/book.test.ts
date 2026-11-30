import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { Effect, Layer } from "effect";

import { Box, Document, Page, Stack, Text, compose } from "../../dist/compose.js";
import { composeFileLayer } from "../../dist/wasm/compose.js";
import { PdfCoreErrorCodeValue } from "../../dist/wasm/config.js";
import { pdfCoreFileLayer } from "../../dist/wasm/file.js";
import { PdfCore, pdfCoreBytesSource } from "../../dist/wasm/pdf-core.js";

const layers = Layer.merge(composeFileLayer, pdfCoreFileLayer).pipe(
  Layer.provide(NodeServices.layer),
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
  }).pipe(Effect.scoped, Effect.provide(layers)),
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
    const sparse = yield* core.openLazy(pdfCoreBytesSource(pdf), { allowFullRead: false });
    expect(yield* sparse.book({ start: 128, end: 130 })).toEqual(right);
    expect(yield* sparse.book({ start: 0, end: 128 })).toEqual(left);
    expect((yield* sparse.stats).strategy).toBe("lazy");
    expect(full.markdown).toContain("The boundary sent a signal to another window.");
    const empty = yield* Effect.flip(core.book(pdf, { start: 0, end: 0 }));
    expect(empty.code).toBe(PdfCoreErrorCodeValue.invalidOptions);
    const outside = yield* Effect.flip(core.book(pdf, { start: 129, end: 131 }));
    expect(outside.code).toBe(PdfCoreErrorCodeValue.invalidOptions);
  }).pipe(Effect.scoped, Effect.provide(layers)),
);
