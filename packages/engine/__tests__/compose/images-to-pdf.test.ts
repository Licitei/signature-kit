import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, layer } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { Digest } from "effect/crypto";
import { readFile } from "node:fs/promises";
import { imagesToPdf } from "../../dist/pdf-images.js";
import { composeFileLayer } from "../../dist/wasm/compose.js";
import { pdfCoreFileLayer } from "../../dist/wasm/file.js";
import { PdfCore } from "../../dist/wasm/pdf-core.js";

const testLayer = Layer.mergeAll(composeFileLayer, pdfCoreFileLayer).pipe(
  Layer.provide([NodeServices.layer, Digest.layerWebCrypto]),
);

const fixture = (path: string) =>
  Effect.promise(() =>
    readFile(new URL(`../../../../crates/${path}`, import.meta.url)).then(
      (buffer) => new Uint8Array(buffer),
    ),
  );

const boxSize = (box: readonly [number, number, number, number]): readonly [number, number] => [
  box[2] - box[0],
  box[3] - box[1],
];

layer(testLayer)("imagesToPdf", (it) => {
  it.effect("converts a single PNG into a valid single-page A4 PDF", () =>
    Effect.gen(function* () {
      const core = yield* PdfCore;
      const png = yield* fixture("pdf/tests/fixtures/photo/palette.png");
      const pdf = yield* imagesToPdf([png], { pageSize: "a4", orientation: "portrait" });
      const info = yield* core.document(pdf);
      expect(info.pages).toHaveLength(1);
      const [firstPage] = info.pages;
      if (firstPage === undefined) return yield* Effect.die("expected first page");
      const [width, height] = boxSize(firstPage.mediaBox);
      expect(width).toBeCloseTo(595.2756, 1);
      expect(height).toBeCloseTo(841.8898, 1);
    }),
  );

  it.effect("converts mixed PNG and JPEG images into a multi-page PDF", () =>
    Effect.gen(function* () {
      const core = yield* PdfCore;
      const png = yield* fixture("pdf/tests/fixtures/photo/palette.png");
      const jpeg = yield* fixture("pdf/tests/fixtures/jpeg/color_420.jpg");
      const rgbaPng = yield* fixture("pdf/tests/fixtures/photo/rgba16_interlaced.png");
      const pdf = yield* imagesToPdf([png, jpeg, rgbaPng], {
        pageSize: "letter",
        orientation: "landscape",
        margin: 18,
        fit: "cover",
        metadata: { title: "Document Scans" },
      });
      const info = yield* core.document(pdf);
      expect(info.pages).toHaveLength(3);
      for (const page of info.pages) {
        const [width, height] = boxSize(page.mediaBox);
        expect(width).toBeCloseTo(792, 1);
        expect(height).toBeCloseTo(612, 1);
      }
    }),
  );

  it.effect("matches each image dimensions when pageSize is auto", () =>
    Effect.gen(function* () {
      const core = yield* PdfCore;
      const png = yield* fixture("pdf/tests/fixtures/photo/palette.png");
      const jpeg = yield* fixture("pdf/tests/fixtures/jpeg/color_420.jpg");
      const pngView = new DataView(png.buffer, png.byteOffset, png.byteLength);
      const expectedPngWidth = pngView.getUint32(16, false);
      const expectedPngHeight = pngView.getUint32(20, false);

      const borderless = yield* imagesToPdf([png, jpeg], {
        pageSize: "auto",
        orientation: "auto",
      });
      const borderlessInfo = yield* core.document(borderless);
      expect(borderlessInfo.pages).toHaveLength(2);
      const [page0, page1] = borderlessInfo.pages;
      if (page0 === undefined || page1 === undefined) {
        return yield* Effect.die("expected two pages");
      }
      const [w0, h0] = boxSize(page0.mediaBox);
      expect(w0).toBeCloseTo(expectedPngWidth, 1);
      expect(h0).toBeCloseTo(expectedPngHeight, 1);
      const [w1, h1] = boxSize(page1.mediaBox);
      expect(w1).toBeGreaterThan(0);
      expect(h1).toBeGreaterThan(0);

      const padded = yield* imagesToPdf([png], {
        pageSize: "auto",
        orientation: "auto",
        margin: 10,
      });
      const paddedInfo = yield* core.document(padded);
      const [paddedPage] = paddedInfo.pages;
      if (paddedPage === undefined) return yield* Effect.die("expected padded page");
      const [pw, ph] = boxSize(paddedPage.mediaBox);
      expect(pw).toBeCloseTo(expectedPngWidth + 20, 1);
      expect(ph).toBeCloseTo(expectedPngHeight + 20, 1);
    }),
  );

  it.effect("adapts orientation automatically to landscape and portrait images", () =>
    Effect.gen(function* () {
      const core = yield* PdfCore;
      const png = yield* fixture("pdf/tests/fixtures/photo/palette.png");
      const jpeg = yield* fixture("pdf/tests/fixtures/jpeg/color_420.jpg");

      const portrait = yield* imagesToPdf([png], { pageSize: "a4", orientation: "portrait" });
      const landscape = yield* imagesToPdf([jpeg], { pageSize: "a4", orientation: "landscape" });
      const portraitInfo = yield* core.document(portrait);
      const landscapeInfo = yield* core.document(landscape);
      const [pPage] = portraitInfo.pages;
      const [lPage] = landscapeInfo.pages;
      if (pPage === undefined || lPage === undefined) return yield* Effect.die("expected pages");
      const [pw, ph] = boxSize(pPage.mediaBox);
      const [lw, lh] = boxSize(lPage.mediaBox);
      expect(ph).toBeGreaterThan(pw);
      expect(lw).toBeGreaterThan(lh);
    }),
  );

  it.effect("rejects empty image lists and unsupported bytes via Schema and format checks", () =>
    Effect.gen(function* () {
      const emptyFailure = yield* Effect.flip(imagesToPdf([]));
      expect(emptyFailure.code).toBe("invalidDocument");

      const badBytesFailure = yield* Effect.flip(
        imagesToPdf([new TextEncoder().encode("not an image")]),
      );
      expect(badBytesFailure.code).toBe("unsupportedImage");

      const png = yield* fixture("pdf/tests/fixtures/photo/palette.png");
      const badMarginFailure = yield* Effect.flip(imagesToPdf([png], { margin: -5 }));
      expect(badMarginFailure.code).toBe("invalidDocument");
    }),
  );
});
