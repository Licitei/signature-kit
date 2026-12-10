import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, layer } from "@effect/vitest";
import { Effect, Layer as EffectLayer, Schema } from "effect";
import { Digest } from "effect/crypto";
import { Buffer } from "node:buffer";
import {
  Box,
  Clip,
  compose,
  composeErrorMessages,
  Dither,
  Document,
  Glyphs,
  Layer,
  Page,
  Paragraph,
} from "../../dist/compose.js";
import type { ComposeNode, PrintSafe } from "../../dist/compose.js";
import { component, composeView } from "../../dist/pdf-ui.js";
import type { H, PdfElement } from "../../dist/pdf-ui.js";
import { composeFileLayer } from "../../dist/wasm/compose.js";
import { pdfCoreFileLayer } from "../../dist/wasm/file.js";
import { fontLibraryFileLayer } from "../../dist/wasm/fonts.js";

const testLayer = EffectLayer.mergeAll(
  composeFileLayer,
  pdfCoreFileLayer,
  fontLibraryFileLayer,
).pipe(EffectLayer.provide([NodeServices.layer, Digest.layerWebCrypto]));

const edge = 16;
const margins = 52;
const sizes = [
  { name: "A4", size: "A4", width: 595.2756, height: 841.8898 },
  { name: "Letter", size: "Letter", width: 612, height: 792 },
  { name: "a custom size", size: [420, 600], width: 420, height: 600 },
] satisfies ReadonlyArray<{
  name: string;
  size: "A4" | "Letter" | readonly [number, number];
  width: number;
  height: number;
}>;

const render = (
  size: (typeof sizes)[number]["size"],
  art: readonly ComposeNode[],
  printSafe?: PrintSafe,
) =>
  compose(
    Document(
      Page([Paragraph("Corpo do documento.")], {
        size,
        margins,
        background: Layer(art),
        ...(printSafe === undefined ? {} : { printSafe }),
      }),
    ),
  );

const band = (left: number, top: number, width: number, height: number, rotate = 0): ComposeNode =>
  Box([], { margin: [top, 0, 0, left], width, height, background: "#0b5275", rotate });

const screen = (width: number, height: number, brightness: number): ComposeNode =>
  Dither(
    {
      source: { kind: "linear", angle: 0 },
      method: "blueNoise",
      palette: ["#0b5275", "#ffffff"],
      cell: 2,
      contrast: -1,
      brightness,
      knockout: true,
    },
    { margin: [edge, 0, 0, edge], width: width - edge * 2, height: height - edge * 2 },
  );

const isPdf = (pdf: Uint8Array) => Buffer.from(pdf.subarray(0, 5)).toString("latin1") === "%PDF-";

layer(testLayer)((it) => {
  for (const { name, size, width, height } of sizes) {
    it.effect(`composes art inside the safe area on ${name}`, () =>
      Effect.gen(function* () {
        const pdf = yield* render(
          size,
          [
            band(edge, edge, width - edge * 2, 24),
            band(edge, height - edge - 24, width - edge * 2, 24),
          ],
          { edge, coverage: 0.08 },
        );
        expect(isPdf(pdf)).toBe(true);
      }),
    );

    it.effect(`rejects art crossing the safe edge on ${name}`, () =>
      Effect.gen(function* () {
        const crossings = [
          band(edge - 1, edge, 120, 24),
          band(edge, edge - 1, 120, 24),
          band(edge, edge, width - edge * 2 + 1, 24),
          band(edge, height - edge - 23, 120, 24),
        ];
        for (const crossing of crossings) {
          const failure = yield* render(size, [crossing], { edge }).pipe(Effect.flip);
          expect(failure._tag).toBe("ComposeError");
          expect(failure.code).toBe("printEdgeExceeded");
          expect(failure.status).toBe(14);
          expect(failure.reason).toContain("1.00 pt beyond the 16.00 pt print-safe edge");
          expect(isPdf(yield* render(size, [crossing]))).toBe(true);
        }
      }),
    );

    it.effect(`limits the dither ink behind the body on ${name}`, () =>
      Effect.gen(function* () {
        const half = screen(width, height, 0);
        const failure = yield* render(size, [half], { edge, coverage: 0.08 }).pipe(Effect.flip);
        expect(failure.code).toBe("printCoverageExceeded");
        expect(failure.status).toBe(15);
        expect(failure.reason).toMatch(/inks (4[89]|5[01])\.\d% of the page body/);
        expect(failure.reason).toContain("limit is 8.0%");
        expect(isPdf(yield* render(size, [half], { edge }))).toBe(true);
        expect(isPdf(yield* render(size, [half], { edge, coverage: 0.55 }))).toBe(true);
        const sparse = screen(width, height, 0.46);
        expect(isPdf(yield* render(size, [sparse], { edge, coverage: 0.08 }))).toBe(true);
        const tight = yield* render(size, [sparse], { edge, coverage: 0.02 }).pipe(Effect.flip);
        expect(tight.code).toBe("printCoverageExceeded");
        expect(tight.reason).toMatch(/inks [34]\.\d% of the page body/);
      }),
    );
  }

  it.effect("checks a rotated group by its turned bounds", () =>
    Effect.gen(function* () {
      const guard = { edge };
      const upright = (rotate: number) => band(287, 70, 20, 700, rotate);
      expect(isPdf(yield* render("A4", [upright(0)], guard))).toBe(true);
      const turned = yield* render("A4", [upright(90)], guard).pipe(Effect.flip);
      expect(turned.code).toBe("printEdgeExceeded");
      const flat = (rotate: number) => band(2, 410, 590, 20, rotate);
      const wide = yield* render("A4", [flat(0)], guard).pipe(Effect.flip);
      expect(wide.code).toBe("printEdgeExceeded");
      expect(isPdf(yield* render("A4", [flat(90)], guard))).toBe(true);
      expect(isPdf(yield* render("A4", [band(200, 320, 200, 200, 45)], guard))).toBe(true);
      const corner = yield* render("A4", [band(20, 20, 200, 200, 45)], guard).pipe(Effect.flip);
      expect(corner.code).toBe("printEdgeExceeded");
    }),
  );

  it.effect("counts shapes, clips and glyph art and ignores paper-coloured paint", () =>
    Effect.gen(function* () {
      const guard = { edge, coverage: 0.08 };
      const { width, height } = { width: 595.2756, height: 841.8898 };
      const bodyHeight = height - margins * 2;
      const paper: ComposeNode = Box([], { width, height, background: "#ffffff" });
      expect(isPdf(yield* render("A4", [paper], guard))).toBe(true);
      const tint = (opacity: number): ComposeNode =>
        Box([], {
          margin: [edge, 0, 0, edge],
          width: width - edge * 2,
          height: height - edge * 2,
          background: "#0b5275",
          opacity,
        });
      expect(isPdf(yield* render("A4", [tint(0.07)], guard))).toBe(true);
      const heavy = yield* render("A4", [tint(0.09)], guard).pipe(Effect.flip);
      expect(heavy.code).toBe("printCoverageExceeded");
      expect(heavy.reason).toContain("inks 9.0% of the page body");
      const strip = (share: number): ComposeNode =>
        band(margins, margins, width - margins * 2, bodyHeight * share);
      expect(isPdf(yield* render("A4", [strip(0.075)], guard))).toBe(true);
      const tall = yield* render("A4", [strip(0.085)], guard).pipe(Effect.flip);
      expect(tall.code).toBe("printCoverageExceeded");
      const clipped = Clip([Box([], { width: 900, height: 900, background: "#0b5275" })], {
        margin: [margins, 0, 0, margins],
        width: width - margins * 2,
        height: bodyHeight * 0.075,
      });
      expect(isPdf(yield* render("A4", [clipped], guard))).toBe(true);
      const marks = (pitch: number): ComposeNode =>
        Glyphs(
          {
            source: { kind: "linear", angle: 0 },
            marks: { kind: "squares" },
            palette: ["#0b5275"],
            size: 4,
            pitch: [pitch, pitch],
            contrast: -1,
            brightness: -0.5,
          },
          { margin: [edge, 0, 0, edge], width: width - edge * 2, height: height - edge * 2 },
        );
      expect(isPdf(yield* render("A4", [marks(16)], guard))).toBe(true);
      const dense = yield* render("A4", [marks(8)], guard).pipe(Effect.flip);
      expect(dense.code).toBe("printCoverageExceeded");
      expect(dense.reason).toContain("inks 25.0% of the page body");
    }),
  );

  it.effect("keeps unguarded pages unchecked and validates the option", () =>
    Effect.gen(function* () {
      const bleed = Box([], { width: 595.2756, height: 841.8898, background: "#0b5275" });
      expect(isPdf(yield* render("A4", [bleed]))).toBe(true);
      const negative = yield* render("A4", [bleed], { edge: -1 }).pipe(Effect.flip);
      expect(negative.code).toBe("invalidDocument");
      const excess = yield* render("A4", [bleed], { edge, coverage: 1.5 }).pipe(Effect.flip);
      expect(excess.code).toBe("invalidDocument");
      for (const messages of [composeErrorMessages["en-US"], composeErrorMessages["pt-BR"]]) {
        expect(messages.printEdgeExceeded.length).toBeGreaterThan(0);
        expect(messages.printCoverageExceeded.length).toBeGreaterThan(0);
      }
    }),
  );

  it.effect("limits coverage alone so art can bleed off the page", () =>
    Effect.gen(function* () {
      const guard = { coverage: 0.08 };
      const bleeding = [band(-3, -3, 601.28, 24), band(-3, 820.89, 601.28, 24)];
      expect(isPdf(yield* render("A4", bleeding, guard))).toBe(true);
      const failure = yield* render("A4", [screen(595.28, 841.89, 0)], guard).pipe(Effect.flip);
      expect(failure.code).toBe("printCoverageExceeded");
      const edged = yield* render("A4", bleeding, { edge, coverage: 0.08 }).pipe(Effect.flip);
      expect(edged.code).toBe("printEdgeExceeded");
    }),
  );

  const view = (render: (h: H<never>) => PdfElement<never, never, "page">) =>
    component({
      name: "PrintSafeFixture",
      props: Schema.Struct({}),
      model: Schema.Struct({}),
      message: Schema.Never,
    }).make({
      init: () => ({}),
      update: ($) => $.model,
      view: (h) => h.document(render(h)),
    });

  it.effect("guards a page built with the PDF view vocabulary", () =>
    Effect.gen(function* () {
      const page = (left: number) =>
        view((h) =>
          h.page
            .margins(margins)
            .printSafe({ edge, coverage: 0.08 })
            .children(
              h.background.children(
                h.view.style({
                  margin: [edge, 0, 0, left],
                  width: 200,
                  height: 24,
                  background: "#0b5275",
                }),
              ),
              h.text.children("Corpo do documento."),
            ),
        );
      expect(isPdf(yield* composeView(page(edge), {}))).toBe(true);
      const failure = yield* composeView(page(edge - 4), {}).pipe(Effect.flip);
      expect(failure.code).toBe("printEdgeExceeded");
    }),
  );
});
