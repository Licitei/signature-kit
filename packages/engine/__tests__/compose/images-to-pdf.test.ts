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

  it.effect("matches each image dimensions in PDF points using dpi when pageSize is auto", () =>
    Effect.gen(function* () {
      const core = yield* PdfCore;
      const png = yield* fixture("pdf/tests/fixtures/photo/palette.png");
      const jpeg = yield* fixture("pdf/tests/fixtures/jpeg/color_420.jpg");
      const pngView = new DataView(png.buffer, png.byteOffset, png.byteLength);
      const expectedPngWidthPx = pngView.getUint32(16, false);
      const expectedPngHeightPx = pngView.getUint32(20, false);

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
      expect(w0).toBeCloseTo((expectedPngWidthPx * 72) / 200, 2);
      expect(h0).toBeCloseTo((expectedPngHeightPx * 72) / 200, 2);
      const [w1, h1] = boxSize(page1.mediaBox);
      expect(w1).toBeGreaterThan(0);
      expect(h1).toBeGreaterThan(0);

      const at72Dpi = yield* imagesToPdf([png], {
        pageSize: "auto",
        orientation: "auto",
        dpi: 72,
      });
      const at72Info = yield* core.document(at72Dpi);
      const [page72] = at72Info.pages;
      if (page72 === undefined) return yield* Effect.die("expected 72 dpi page");
      const [w72, h72] = boxSize(page72.mediaBox);
      expect(w72).toBeCloseTo(expectedPngWidthPx, 1);
      expect(h72).toBeCloseTo(expectedPngHeightPx, 1);

      const padded = yield* imagesToPdf([png], {
        pageSize: "auto",
        orientation: "auto",
        dpi: 300,
        margin: 10,
      });
      const paddedInfo = yield* core.document(padded);
      const [paddedPage] = paddedInfo.pages;
      if (paddedPage === undefined) return yield* Effect.die("expected padded page");
      const [pw, ph] = boxSize(paddedPage.mediaBox);
      expect(pw).toBeCloseTo((expectedPngWidthPx * 72) / 300 + 20, 2);
      expect(ph).toBeCloseTo((expectedPngHeightPx * 72) / 300 + 20, 2);
    }),
  );

  it.effect("swaps PNG and WebP dimensions when EXIF orientation is 5..8", () =>
    Effect.gen(function* () {
      const core = yield* PdfCore;
      const rotatedPng = yield* fixture("pdf/tests/fixtures/photo/rgba16_interlaced.png");
      const pngPdf = yield* imagesToPdf([rotatedPng], {
        pageSize: "auto",
        orientation: "auto",
        dpi: 72,
      });
      const pngInfo = yield* core.document(pngPdf);
      const [pngPage] = pngInfo.pages;
      if (pngPage === undefined) return yield* Effect.die("expected png page");
      const [pngW, pngH] = boxSize(pngPage.mediaBox);
      expect(pngW).toBeCloseTo(16, 1);
      expect(pngH).toBeCloseTo(24, 1);

      const baseWebp = yield* fixture("compose/tests/fixtures/webp/extended.webp");
      const baseWithoutExif = baseWebp.subarray(0, 276);
      const tiffExif = new Uint8Array([
        0x4d, 0x4d, 0x00, 0x2a, 0x00, 0x00, 0x00, 0x08, 0x00, 0x01, 0x01, 0x12, 0x00, 0x03, 0x00,
        0x00, 0x00, 0x01, 0x00, 0x06, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
      ]);
      const exifChunk = new Uint8Array(8 + tiffExif.byteLength);
      exifChunk.set([0x45, 0x58, 0x49, 0x46], 0);
      new DataView(exifChunk.buffer).setUint32(4, tiffExif.byteLength, true);
      exifChunk.set(tiffExif, 8);
      const rotatedWebp = new Uint8Array(baseWithoutExif.byteLength + exifChunk.byteLength);
      rotatedWebp.set(baseWithoutExif, 0);
      rotatedWebp.set(exifChunk, baseWithoutExif.byteLength);
      rotatedWebp[20] = (rotatedWebp[20] ?? 0) | 0x08;
      new DataView(rotatedWebp.buffer).setUint32(4, rotatedWebp.byteLength - 8, true);

      const webpPdf = yield* imagesToPdf([rotatedWebp], {
        pageSize: "auto",
        orientation: "auto",
        dpi: 72,
      });
      const webpInfo = yield* core.document(webpPdf);
      const [webpPage] = webpInfo.pages;
      if (webpPage === undefined) return yield* Effect.die("expected webp page");
      const [webpW, webpH] = boxSize(webpPage.mediaBox);
      const origWebpPdf = yield* imagesToPdf([baseWebp], {
        pageSize: "auto",
        orientation: "auto",
        dpi: 72,
      });
      const origWebpInfo = yield* core.document(origWebpPdf);
      const [origWebpPage] = origWebpInfo.pages;
      if (origWebpPage === undefined) return yield* Effect.die("expected orig webp page");
      const [origW, origH] = boxSize(origWebpPage.mediaBox);
      expect(webpW).toBeCloseTo(origH, 1);
      expect(webpH).toBeCloseTo(origW, 1);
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
