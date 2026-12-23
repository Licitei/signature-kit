import { Deferred, Effect, Exit, Fiber, Option, Scope } from "effect";
import { Digest } from "effect/crypto";
import { getDocument, GlobalWorkerOptions } from "pdfjs-dist";
import type { PDFDocumentProxy } from "pdfjs-dist";
import standardFontUrl from "pdfjs-dist/standard_fonts/LiberationSans-Regular.ttf?url";
import jbig2WasmUrl from "pdfjs-dist/wasm/jbig2.wasm?url";
import { afterAll, describe, expect, it, onTestFinished } from "vitest";

import { pdfCoreBrowserLayer } from "@signature-kit/engine/wasm/browser";
import { displayListViewport } from "@signature-kit/engine/wasm/display-list";
import {
  displayListImageBlobs,
  makeDisplayListImageCache,
  paintDisplayList,
  prepareDisplayListImages,
  renderDisplayListImage,
} from "../src/canvas.js";
import type { DisplayListImageCache, PdfCoreImageSource } from "../src/canvas.js";
import {
  buildOffscreenCanvas,
  OffscreenCanvasAllocator,
  scopedOffscreenCanvas,
} from "../src/offscreen-canvas.js";
import type { PdfCoreDisplayList } from "@signature-kit/engine/wasm/tool-schemas";
import { PdfCore } from "@signature-kit/engine/wasm/pdf-core";

const SCALE = 1;
const INK = 245;
const DIVERGENCE_THRESHOLD = 64;
const TOLERANCES = {
  substitutedFonts: { mean: 40, divergent: 0.1 },
  exact: { mean: 4, divergent: 0.01 },
};
const MIN_REFERENCE_INK = 200;

const fixtures = import.meta.glob<string>(
  [
    "../../../crates/pdf/tests/fixtures/pdf/*.pdf",
    "../../../crates/pdf/tests/fixtures/pdf/render/*.pdf",
  ],
  {
    query: "?url",
    import: "default",
    eager: true,
  },
);

const pdfJsWorker = new Worker(
  new URL("../node_modules/pdfjs-dist/build/pdf.worker.min.mjs", import.meta.url),
  { type: "module" },
);
GlobalWorkerOptions.workerPort = pdfJsWorker;
afterAll(() => pdfJsWorker.terminate());

const fetchBytes = (url: string): Promise<Uint8Array> =>
  fetch(url).then(async (response) => new Uint8Array(await response.arrayBuffer()));

const openReference = (pdf: Uint8Array) =>
  getDocument({
    data: pdf.slice(),
    disableFontFace: true,
    wasmUrl: new URL(".", new URL(jbig2WasmUrl, location.href)).href,
    standardFontDataUrl: new URL(".", new URL(standardFontUrl, location.href)).href,
  });

const referencePixels = async (document: PDFDocumentProxy, pageIndex: number) => {
  const page = await document.getPage(pageIndex + 1);
  const viewport = page.getViewport({ scale: SCALE });
  const canvas = globalThis.document.createElement("canvas");
  canvas.width = Math.ceil(viewport.width);
  canvas.height = Math.ceil(viewport.height);
  await page.render({ canvas, viewport }).promise;
  return canvas.getContext("2d")?.getImageData(0, 0, canvas.width, canvas.height);
};

const renderList = (pdf: Uint8Array) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const core = yield* PdfCore;
      return yield* core.renderPages(pdf, { scale: SCALE });
    }).pipe(Effect.provide(pdfCoreBrowserLayer)),
  );

const paint = (list: PdfCoreDisplayList): Promise<ImageData> =>
  Effect.runPromise(
    Effect.gen(function* () {
      const viewport = displayListViewport(list);
      const canvas = new OffscreenCanvas(viewport.width, viewport.height);
      const context = canvas.getContext("2d");
      if (context === null) return yield* Effect.die("2D context unavailable");
      context.fillStyle = "#ffffff";
      context.fillRect(0, 0, viewport.width, viewport.height);
      const images = yield* prepareDisplayListImages(list);
      yield* paintDisplayList(context, list, images);
      return context.getImageData(0, 0, viewport.width, viewport.height);
    }).pipe(Effect.scoped),
  );

const range = (start: number, end: number, step = 1): ReadonlyArray<number> =>
  Array.from(
    { length: Math.max(0, Math.ceil((end - start) / step)) },
    (_, index) => start + index * step,
  );

const jpegOf = async (fill: string) => {
  const canvas = new OffscreenCanvas(32, 24);
  const context = canvas.getContext("2d");
  if (context === null) throw new Error("2D context unavailable");
  const gradient = context.createLinearGradient(0, 0, 32, 0);
  gradient.addColorStop(0, "#000000");
  gradient.addColorStop(1, fill);
  context.fillStyle = gradient;
  context.fillRect(0, 0, 32, 24);
  return new Uint8Array(await (await canvas.convertToBlob({ type: "image/jpeg" })).arrayBuffer());
};

const maskedJpegPage = async () =>
  singlePage("q 32 0 0 24 10 10 cm /Scan Do Q", "0 0 200 100", {
    bytes: await jpegOf("#c03020"),
    width: 32,
    height: 24,
    alpha: await jpegOf("#ffffff"),
  });

const recordingAllocator = (failAt = Number.POSITIVE_INFINITY) => {
  const allocated: Array<OffscreenCanvas> = [];
  const allocator = OffscreenCanvasAllocator.of({
    allocate: (width, height) => {
      const canvas = new OffscreenCanvas(allocated.length + 1 >= failAt ? -1 : width, height);
      allocated.push(canvas);
      return canvas;
    },
  });
  return { allocated, allocator };
};

const syntheticImage = (index: number): Parameters<DisplayListImageCache["acquire"]>[0] => ({
  jpeg: false,
  maskJpeg: false,
  interpolate: false,
  matte: undefined,
  blob: index,
  width: 2,
  height: 2,
  mask: 0xffff_ffff,
  maskWidth: 0,
  maskHeight: 0,
});

const syntheticPixels = (index: number) => {
  const bytes = new Uint8Array(16);
  new DataView(bytes.buffer).setUint32(0, index);
  return bytes;
};

const canvasDecode = Effect.sync(() => Option.some<PdfCoreImageSource>(new OffscreenCanvas(2, 2)));

const leaseSynthetic = (
  cache: DisplayListImageCache,
  index: number,
  decode: Effect.Effect<Option.Option<PdfCoreImageSource>> = canvasDecode,
) => Effect.scoped(cache.acquire(syntheticImage(index), syntheticPixels(index), undefined, decode));

const gradientOps = (code: number, stops: number, stopBytes = 0) => {
  const header = 1 + 1 + 24 + (code === 21 ? 0 : 24);
  const ops = new Uint8Array(header + 4 + stopBytes);
  ops[0] = code;
  new DataView(ops.buffer).setUint32(header, stops, true);
  return ops;
};

const jpegMaskList = async (
  list: PdfCoreDisplayList,
  maskWidth: number,
  maskHeight: number,
): Promise<PdfCoreDisplayList> => {
  const ops = new Uint8Array(32);
  const view = new DataView(ops.buffer);
  ops.set([20, 2, 255]);
  for (const [index, value] of [0, 32, 24, 1, maskWidth, maskHeight].entries())
    view.setUint32(3 + index * 4, value, true);
  return {
    ...list,
    ops: ops.slice(0, 31),
    blobs: [new Uint8Array(32 * 24 * 4).fill(255), await jpegOf("#ffffff")],
  };
};

const NEIGHBOR_OFFSETS = [-1, 0, 1];
const RGB_CHANNELS = [0, 1, 2];

const isInk = (data: Uint8ClampedArray, at: number): boolean =>
  (data[at] ?? 255) < INK || (data[at + 1] ?? 255) < INK || (data[at + 2] ?? 255) < INK;

const pixelDistance = (
  source: ImageData,
  at: number,
  target: ImageData,
  x: number,
  y: number,
  width: number,
  height: number,
): number =>
  NEIGHBOR_OFFSETS.reduce(
    (best, dy) =>
      NEIGHBOR_OFFSETS.reduce((rowBest, dx) => {
        const nx = x + dx;
        const ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= width || ny >= height) return rowBest;
        const other = (ny * target.width + nx) * 4;
        const worst = RGB_CHANNELS.reduce(
          (channelWorst, channel) =>
            Math.max(
              channelWorst,
              Math.abs((source.data[at + channel] ?? 0) - (target.data[other + channel] ?? 0)),
            ),
          0,
        );
        return Math.min(rowBest, worst);
      }, best),
    255,
  );

const compare = (ours: ImageData, reference: ImageData) => {
  const width = Math.min(ours.width, reference.width);
  const height = Math.min(ours.height, reference.height);
  const counts = { ink: 0, referenceInk: 0, total: 0, divergent: 0 };
  const columns = range(0, width);
  for (const y of range(0, height)) {
    for (const x of columns) {
      const left = (y * ours.width + x) * 4;
      const right = (y * reference.width + x) * 4;
      const referenceHasInk = isInk(reference.data, right);
      if (referenceHasInk) counts.referenceInk += 1;
      if (!referenceHasInk && !isInk(ours.data, left)) continue;
      const distance = Math.max(
        pixelDistance(ours, left, reference, x, y, width, height),
        pixelDistance(reference, right, ours, x, y, width, height),
      );
      counts.ink += 1;
      counts.total += distance;
      if (distance > DIVERGENCE_THRESHOLD) counts.divergent += 1;
    }
  }
  const { ink, referenceInk, total, divergent } = counts;
  return {
    ink,
    referenceInk,
    mean: ink === 0 ? 0 : total / ink,
    divergent: ink === 0 ? 0 : divergent / ink,
  };
};

const passes = (
  score: ReturnType<typeof compare>,
  tolerance: { readonly mean: number; readonly divergent: number },
): boolean => score.mean < tolerance.mean && score.divergent < tolerance.divergent;

const singlePage = (
  content: string,
  mediaBox = "0 0 200 100",
  image?: {
    readonly bytes: Uint8Array;
    readonly width: number;
    readonly height: number;
    readonly alpha?: Uint8Array;
  },
): Uint8Array => {
  const xobjects = image === undefined ? "" : "/XObject << /Scan 5 0 R >>";
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    `<< /Type /Page /Parent 2 0 R /MediaBox [${mediaBox}] /Contents 4 0 R /Resources << ${xobjects} >> >>`,
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
  ];
  if (image !== undefined) {
    objects.push(
      `<< /Type /XObject /Subtype /Image /Width ${image.width} /Height ${image.height} /BitsPerComponent 8 /ColorSpace /DeviceRGB /Filter /DCTDecode${image.alpha === undefined ? "" : " /SMask 6 0 R"} /Length ${image.bytes.length} >>\nstream\n${"X".repeat(image.bytes.length)}\nendstream`,
    );
    if (image.alpha !== undefined)
      objects.push(
        `<< /Type /XObject /Subtype /Image /Width ${image.width} /Height ${image.height} /BitsPerComponent 8 /ColorSpace /DeviceGray /Filter /DCTDecode /Length ${image.alpha.length} >>\nstream\n${"Y".repeat(image.alpha.length)}\nendstream`,
      );
  }
  const header = "%PDF-1.7\n";
  const chunks = objects.map((body, index) => `${index + 1} 0 obj\n${body}\nendobj\n`);
  const offsets = chunks.map((_, index) => header.length + chunks.slice(0, index).join("").length);
  const prefix = header + chunks.join("");
  const xref = prefix.length;
  const pdf =
    prefix +
    `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n` +
    offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("") +
    `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  const encoded = new TextEncoder().encode(pdf);
  if (image !== undefined) encoded.set(image.bytes, pdf.indexOf("stream\nXXXXX") + 7);
  if (image?.alpha !== undefined) encoded.set(image.alpha, pdf.indexOf("stream\nYYYYY") + 7);
  return encoded;
};

describe("pdf-core page rendering", () => {
  const entries = Object.entries(fixtures).sort(([left], [right]) => left.localeCompare(right));

  it("covers the fixture corpus and the generated render fixtures", () => {
    expect(entries.length).toBeGreaterThanOrEqual(24);
    for (const name of [
      "images",
      "masks",
      "ccitt-g4",
      "shadings",
      "type3",
      "embedded-fonts",
      "qr-upscaled",
      "rotated",
      "optional-content",
    ]) {
      expect(
        fixtures[`../../../crates/pdf/tests/fixtures/pdf/render/${name}.pdf`],
        name,
      ).toBeDefined();
    }
  });

  for (const [path, url] of entries) {
    it(`matches pdf.js on every page of ${path}`, async () => {
      const pdf = await fetchBytes(url);
      const lists = await renderList(pdf);
      const task = openReference(pdf);
      onTestFinished(() => task.destroy());
      const reference = await task.promise;
      expect(lists).toHaveLength(reference.numPages);
      const tolerance = path.startsWith("../../../crates/pdf/tests/fixtures/pdf/render/")
        ? TOLERANCES.exact
        : TOLERANCES.substitutedFonts;
      const inkedPages: Array<number> = [];
      for (const list of lists) {
        const ours = await paint(list);
        const expected = await referencePixels(reference, list.pageIndex);
        if (expected === undefined) return expect.fail("reference render failed");
        expect(Math.abs(expected.width - ours.width)).toBeLessThanOrEqual(1);
        expect(Math.abs(expected.height - ours.height)).toBeLessThanOrEqual(1);
        const score = compare(ours, expected);
        const label = `${path} page ${list.pageIndex}: ${JSON.stringify(score)}`;
        expect(score.mean, label).toBeLessThan(tolerance.mean);
        expect(score.divergent, label).toBeLessThan(tolerance.divergent);
        if (score.referenceInk >= MIN_REFERENCE_INK) {
          inkedPages.push(list.pageIndex);
          const blank = new ImageData(ours.width, ours.height);
          blank.data.fill(255);
          expect(
            passes(compare(blank, expected), TOLERANCES.substitutedFonts),
            `blank ${label}`,
          ).toBe(false);
        }
      }
      expect(inkedPages.length, `${path} has no page with ink`).toBeGreaterThan(0);
    }, 120_000);
  }

  it("paints downsampled JPEG images consistently with pdf.js", async () => {
    const width = 513;
    const height = 387;
    const canvas = new OffscreenCanvas(width, height);
    const context = canvas.getContext("2d");
    if (context === null) return expect.fail("2D context unavailable");
    const background = context.createLinearGradient(0, 0, width, height);
    background.addColorStop(0, "#d9ebfc");
    background.addColorStop(1, "#bba14c");
    context.fillStyle = background;
    context.fillRect(0, 0, width, height);
    context.fillStyle = "#142a48";
    context.font = "28px sans-serif";
    for (const y of range(30, height, 36)) {
      context.fillText("SignatureKit JPEG image", 12, y);
    }
    const jpeg = await canvas.convertToBlob({ type: "image/jpeg", quality: 1 });
    const input = singlePage("q 144 0 0 108 0 0 cm /Scan Do Q", "0 0 144 108", {
      bytes: new Uint8Array(await jpeg.arrayBuffer()),
      width,
      height,
    });
    const optimized = await Effect.runPromise(
      Effect.gen(function* () {
        const core = yield* PdfCore;
        return yield* core.optimize(input, { jpegQuality: 75, maxImageDpi: 150 });
      }).pipe(Effect.provide(pdfCoreBrowserLayer)),
    );
    expect(optimized.stats.imagesDownsampled).toBe(1);
    expect(optimized.bytes.length).toBeLessThan(input.length);

    const [list] = await renderList(optimized.bytes);
    if (list === undefined) return expect.fail("missing display list");
    const [original] = await renderList(input);
    if (original === undefined) return expect.fail("missing source display list");
    const ours = await paint(list);
    const source = await paint(original);
    expect(compare(ours, source).mean).toBeLessThan(12);

    await Effect.runPromise(
      Effect.acquireUseRelease(
        Effect.sync(() => openReference(optimized.bytes)),
        (task) =>
          Effect.promise(async () => {
            const expected = await referencePixels(await task.promise, 0);
            if (expected === undefined) return expect.fail("reference render failed");
            const score = compare(ours, expected);
            expect(score.referenceInk).toBeGreaterThan(MIN_REFERENCE_INK);
            expect(score.mean).toBeLessThan(TOLERANCES.exact.mean);
            expect(score.divergent).toBeLessThan(TOLERANCES.exact.divergent);
          }),
        (task) => Effect.promise(() => task.destroy()),
      ),
    );
  }, 30_000);

  it("keeps upscaled 1-bit images crisp", async () => {
    const url = fixtures["../../../crates/pdf/tests/fixtures/pdf/render/qr-upscaled.pdf"];
    if (url === undefined) return expect.fail("qr fixture missing");
    const [list] = await renderList(await fetchBytes(url));
    if (list === undefined) return expect.fail("missing display list");
    const pixels = await paint(list);
    const values = range(10, 190).flatMap((y) =>
      range(10, 190).map((x) => pixels.data[(y * pixels.width + x) * 4] ?? 0),
    );
    const midtones = values.filter((value) => value > 32 && value < 223).length;
    expect(midtones / values.length).toBeLessThan(0.02);
  }, 30_000);

  it("releases decoded and masked images when the paint scope closes", async () => {
    for (const name of ["images.pdf", "masks.pdf"]) {
      const url = fixtures[`../../../crates/pdf/tests/fixtures/pdf/render/${name}`];
      if (url === undefined) return expect.fail(`${name} fixture missing`);
      const [list] = await renderList(await fetchBytes(url));
      if (list === undefined) return expect.fail("missing display list");
      const captured: Array<PdfCoreImageSource> = [];
      await Effect.runPromise(
        prepareDisplayListImages(list).pipe(
          Effect.tap((images) => Effect.sync(() => captured.push(...images.values()))),
          Effect.scoped,
        ),
      );
      expect(captured.length).toBeGreaterThanOrEqual(name === "images.pdf" ? 3 : 1);
      for (const source of captured) {
        expect(source.width).toBe(0);
        expect(source.height).toBe(0);
      }
    }
  }, 30_000);

  it("zeroes scoped canvases when work after acquisition fails or is interrupted", async () => {
    const captured: Array<OffscreenCanvas> = [];
    for (const after of [Effect.fail("paint failed"), Effect.interrupt]) {
      const exit = await Effect.runPromiseExit(
        scopedOffscreenCanvas(64, 32, (step) => step).pipe(
          Effect.tap(({ canvas }) => Effect.sync(() => captured.push(canvas))),
          Effect.andThen(after),
          Effect.scoped,
        ),
      );
      expect(Exit.isFailure(exit)).toBe(true);
    }
    expect(captured).toHaveLength(2);
    for (const canvas of captured) expect([canvas.width, canvas.height]).toEqual([0, 0]);
  });

  it("releases a masked image canvas whose build fails midway and keeps a built one", async () => {
    const captured: Array<OffscreenCanvas> = [];
    const failed = await Effect.runPromiseExit(
      buildOffscreenCanvas(
        64,
        32,
        (step) => step,
        ({ canvas, context }) =>
          Effect.sync(() => {
            captured.push(canvas);
            context.fillRect(0, 0, 8, 8);
          }).pipe(Effect.andThen(Effect.fail("mask failed"))),
      ),
    );
    expect(Exit.isFailure(failed)).toBe(true);
    expect([captured[0]?.width, captured[0]?.height]).toEqual([0, 0]);
    const built = await Effect.runPromise(
      buildOffscreenCanvas(
        64,
        32,
        (step) => step,
        ({ context }) => Effect.sync(() => context.fillRect(0, 0, 8, 8)),
      ),
    );
    expect([built.width, built.height]).toEqual([64, 32]);
  });

  it("zeroes the page canvas when page image rendering fails", async () => {
    const [list] = await renderList(singlePage("0 0 1 rg 10 10 50 50 re f"));
    if (list === undefined) return expect.fail("missing display list");
    const { allocated, allocator } = recordingAllocator();
    const failure = await Effect.runPromise(
      Effect.flip(renderDisplayListImage({ ...list, ops: Uint8Array.from([99]) })).pipe(
        Effect.provideService(OffscreenCanvasAllocator, allocator),
      ),
    );
    expect(failure.code).toBe("pdfCore.PAINT_FAILED");
    expect(failure.operation).toBe("pdfCore.paint");
    expect(allocated).toHaveLength(1);
    for (const canvas of allocated) expect([canvas.width, canvas.height]).toEqual([0, 0]);
  }, 30_000);

  it("releases production mask canvases after masked decoding and when a later allocation fails", async () => {
    const [list] = await renderList(await maskedJpegPage());
    if (list === undefined) return expect.fail("missing display list");
    const decoded = recordingAllocator();
    const sources: Array<PdfCoreImageSource> = [];
    await Effect.runPromise(
      prepareDisplayListImages(list).pipe(
        Effect.tap((images) =>
          Effect.sync(() => {
            sources.push(...images.values());
            for (const canvas of decoded.allocated) {
              const returned = sources.includes(canvas);
              expect(canvas.width > 0).toBe(returned);
            }
          }),
        ),
        Effect.scoped,
        Effect.provideService(OffscreenCanvasAllocator, decoded.allocator),
      ),
    );
    expect(decoded.allocated.length).toBeGreaterThanOrEqual(2);
    for (const canvas of decoded.allocated) expect([canvas.width, canvas.height]).toEqual([0, 0]);

    const failing = recordingAllocator(decoded.allocated.length);
    const failure = await Effect.runPromise(
      Effect.flip(Effect.scoped(prepareDisplayListImages(list))).pipe(
        Effect.provideService(OffscreenCanvasAllocator, failing.allocator),
      ),
    );
    expect(failure.reason).toBe("An image canvas could not be created.");
    expect(failing.allocated.length).toBe(decoded.allocated.length - 1);
    for (const canvas of failing.allocated) expect([canvas.width, canvas.height]).toEqual([0, 0]);
  }, 30_000);

  it("returns decoded images as blobs referenced by image operations", async () => {
    const [list] = await renderList(
      singlePage("q 20 0 0 10 10 10 cm BI /W 2 /H 1 /CS /RGB /BPC 8 /F /AHx ID ff000000ff00> EI Q"),
    );
    if (list === undefined) return expect.fail("missing display list");
    const images = displayListImageBlobs(list);
    expect(images).toHaveLength(1);
    expect(images[0]).toMatchObject({ jpeg: false, width: 2, height: 1 });
    expect(Array.from(list.blobs[images[0]?.blob ?? 0] ?? [])).toEqual([
      255, 0, 0, 255, 0, 255, 0, 255,
    ]);
  }, 30_000);

  it("fails with a typed error on malformed display lists", async () => {
    const [list] = await renderList(singlePage("0 0 1 rg 10 10 50 50 re f"));
    if (list === undefined) return expect.fail("missing display list");
    const context = new OffscreenCanvas(10, 10).getContext("2d");
    if (context === null) return expect.fail("2D context unavailable");
    for (const ops of [
      list.ops.subarray(0, list.ops.byteLength - 6),
      Uint8Array.from([99]),
      Uint8Array.from([4, 255, 255, 255, 127]),
      Uint8Array.from([14, 255, 255, 255, 127]),
      gradientOps(21, 0x7fff_ffff),
      gradientOps(22, 0x7fff_ffff),
      gradientOps(23, 0x7fff_ffff),
      gradientOps(21, 2, 8),
    ]) {
      expect(displayListImageBlobs({ ...list, ops })).toEqual([]);
      const failure = await Effect.runPromise(
        Effect.flip(paintDisplayList(context, { ...list, ops }, new Map())),
      );
      expect(failure.code).toBe("pdfCore.PAINT_FAILED");
      expect(failure.operation).toBe("pdfCore.paint");
    }
    await Effect.runPromise(paintDisplayList(context, list, new Map()));
  }, 30_000);

  it("masks with the decoded JPEG whatever size the display list declares", async () => {
    const [list] = await renderList(singlePage("0 0 1 rg 10 10 50 50 re f"));
    if (list === undefined) return expect.fail("missing display list");
    const alphas = async (maskWidth: number, maskHeight: number) =>
      Effect.runPromise(
        prepareDisplayListImages(await jpegMaskList(list, maskWidth, maskHeight)).pipe(
          Effect.map((images) => {
            const source = images.get(0) ?? expect.fail("missing image");
            const context = new OffscreenCanvas(32, 24).getContext("2d");
            if (context === null) return expect.fail("2D context unavailable");
            context.drawImage(source, 0, 0);
            return Array.from(
              context.getImageData(0, 0, 32, 1).data.filter((_, at) => at % 4 === 3),
            );
          }),
          Effect.scoped,
        ),
      );
    const declared = await alphas(32, 24);
    expect(declared[0]).toBeLessThan(40);
    expect(declared.at(-1)).toBeGreaterThan(215);
    for (const [width, height] of [
      [0, 0],
      [64, 48],
      [16, 12],
      [0xffff_ffff, 0xffff_ffff],
    ] as const)
      expect(await alphas(width, height)).toEqual(declared);
  }, 30_000);

  it("clamps oversized pages to the canvas limits instead of failing", async () => {
    const [list] = await renderList(singlePage("0 0 1 rg 0 0 14400 14400 re f", "0 0 14400 14400"));
    if (list === undefined) return expect.fail("missing display list");
    const image = await Effect.runPromise(renderDisplayListImage(list, { scale: 2 }));
    expect(image.width).toBeLessThanOrEqual(16_384);
    expect(image.height).toBeLessThanOrEqual(16_384);
    expect(image.width).toBeGreaterThan(8_000);
  }, 60_000);

  it("encodes a page image as PNG at the requested scale", async () => {
    const url = fixtures["../../../crates/pdf/tests/fixtures/pdf/links.pdf"];
    if (url === undefined) return expect.fail("links fixture missing");
    const pdf = await fetchBytes(url);
    const image = await Effect.runPromise(
      Effect.gen(function* () {
        const core = yield* PdfCore;
        const [list] = yield* core.renderPages(pdf, { pageIndexes: [0] });
        if (list === undefined) return yield* Effect.die("missing display list");
        return yield* renderDisplayListImage(list, { scale: 0.5 });
      }).pipe(Effect.provide(pdfCoreBrowserLayer)),
    );
    expect(image.image.type).toBe("image/png");
    expect(image.width).toBe(306);
    expect(image.height).toBe(396);
    const signature = new Uint8Array(await image.image.slice(0, 4).arrayBuffer());
    expect(Array.from(signature)).toEqual([0x89, 0x50, 0x4e, 0x47]);
  }, 30_000);

  it("reuses cached ImageBitmaps across pages and closes them when the cache scope closes", async () => {
    const url = fixtures["../../../crates/pdf/tests/fixtures/pdf/render/images.pdf"];
    if (url === undefined) return expect.fail("images fixture missing");
    const [list] = await renderList(await fetchBytes(url));
    if (list === undefined) return expect.fail("missing display list");
    const firstPass: Array<PdfCoreImageSource> = [];
    const secondPass: Array<PdfCoreImageSource> = [];
    const stats = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const cache = yield* makeDisplayListImageCache();
          yield* prepareDisplayListImages(list, cache).pipe(
            Effect.tap((images) => Effect.sync(() => firstPass.push(...images.values()))),
            Effect.scoped,
          );
          for (const source of firstPass) {
            expect(source.width).toBeGreaterThan(0);
            expect(source.height).toBeGreaterThan(0);
          }
          yield* prepareDisplayListImages(list, cache).pipe(
            Effect.tap((images) => Effect.sync(() => secondPass.push(...images.values()))),
            Effect.scoped,
          );
          return yield* cache.stats;
        }),
      ).pipe(Effect.provide(Digest.layerWebCrypto)),
    );
    expect(firstPass.length).toBeGreaterThanOrEqual(3);
    expect(secondPass).toHaveLength(firstPass.length);
    for (const [index, image] of firstPass.entries()) {
      expect(secondPass[index]).toBe(image);
      expect(image.width).toBe(0);
      expect(image.height).toBe(0);
    }
    expect(stats.misses).toBe(firstPass.length);
    expect(stats.hits).toBe(firstPass.length);
    expect(stats.entries).toBe(firstPass.length);
  }, 30_000);

  it("evicts bounded ImageBitmap cache entries safely without detaching in-flight paints", async () => {
    const url = fixtures["../../../crates/pdf/tests/fixtures/pdf/render/images.pdf"];
    if (url === undefined) return expect.fail("images fixture missing");
    const [list] = await renderList(await fetchBytes(url));
    if (list === undefined) return expect.fail("missing display list");
    const captured: Array<PdfCoreImageSource> = [];
    const stats = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const cache = yield* makeDisplayListImageCache({ maxEntries: 1 });
          const viewport = displayListViewport(list);
          const canvas = new OffscreenCanvas(viewport.width, viewport.height);
          const context = canvas.getContext("2d");
          if (context === null) return yield* Effect.die("2D context unavailable");
          yield* prepareDisplayListImages(list, cache).pipe(
            Effect.tap((images) =>
              Effect.gen(function* () {
                for (const source of images.values()) {
                  expect(source.width).toBeGreaterThan(0);
                  captured.push(source);
                }
                yield* paintDisplayList(context, list, images);
              }),
            ),
            Effect.scoped,
          );
          const afterPage = yield* cache.stats;
          expect(afterPage.entries).toBe(1);
          expect(afterPage.evictions).toBeGreaterThanOrEqual(2);
          for (const source of captured.slice(0, -1)) {
            expect(source.width).toBe(0);
            expect(source.height).toBe(0);
          }
          expect(captured.at(-1)?.width).toBeGreaterThan(0);
          return afterPage;
        }),
      ).pipe(Effect.provide(Digest.layerWebCrypto)),
    );
    expect(stats.entries).toBe(1);
    for (const source of captured) {
      expect(source.width).toBe(0);
      expect(source.height).toBe(0);
    }
  }, 30_000);
  it("bypasses oversize images, clears entries and keeps held leases across cache close", async () => {
    const url = fixtures["../../../crates/pdf/tests/fixtures/pdf/render/images.pdf"];
    if (url === undefined) return expect.fail("images fixture missing");
    const [list] = await renderList(await fetchBytes(url));
    if (list === undefined) return expect.fail("missing display list");
    const oversize: Array<PdfCoreImageSource> = [];
    const cleared: Array<PdfCoreImageSource> = [];
    const held: Array<PdfCoreImageSource> = [];
    await Effect.runPromise(
      Effect.gen(function* () {
        const tiny = yield* makeDisplayListImageCache({ maxBytes: 1 });
        yield* prepareDisplayListImages(list, tiny).pipe(
          Effect.tap((images) =>
            Effect.sync(() => {
              oversize.push(...images.values());
              for (const source of images.values()) expect(source.width).toBeGreaterThan(0);
            }),
          ),
          Effect.scoped,
        );
        expect(yield* tiny.stats).toMatchObject({ entries: 0, bytes: 0, evictions: 0 });
        expect((yield* tiny.stats).misses).toBe(oversize.length);
        for (const source of oversize) expect(source.width).toBe(0);

        const cache = yield* makeDisplayListImageCache();
        yield* prepareDisplayListImages(list, cache).pipe(
          Effect.tap((images) => Effect.sync(() => cleared.push(...images.values()))),
          Effect.scoped,
        );
        expect((yield* cache.stats).bytes).toBeGreaterThan(0);
        yield* cache.clear;
        expect(yield* cache.stats).toMatchObject({ entries: 0, bytes: 0, hits: 0 });
        for (const source of cleared) expect(source.width).toBe(0);

        const cacheScope = yield* Scope.make();
        const leaseScope = yield* Scope.make();
        const closing = yield* makeDisplayListImageCache().pipe(Scope.provide(cacheScope));
        const images = yield* prepareDisplayListImages(list, closing).pipe(
          Scope.provide(leaseScope),
        );
        held.push(...images.values());
        yield* Scope.close(cacheScope, Exit.void);
        for (const source of held) expect(source.width).toBeGreaterThan(0);
        yield* Scope.close(leaseScope, Exit.void);
        for (const source of held) expect(source.width).toBe(0);
      }).pipe(Effect.scoped, Effect.provide(Digest.layerWebCrypto)),
    );
    expect(oversize.length).toBeGreaterThanOrEqual(3);
    expect(held.length).toBeGreaterThanOrEqual(3);
  }, 30_000);
  it("completes a decode whose cache closes while it is in flight", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const owner = yield* Scope.make();
        const lease = yield* Scope.make();
        const cache = yield* makeDisplayListImageCache().pipe(Scope.provide(owner));
        const started = yield* Deferred.make<void>();
        const gate = yield* Deferred.make<void>();
        const decode = Deferred.succeed(started, undefined).pipe(
          Effect.andThen(Deferred.await(gate)),
          Effect.andThen(canvasDecode),
        );
        const rendering = yield* cache
          .acquire(syntheticImage(0), syntheticPixels(0), undefined, decode)
          .pipe(Scope.provide(lease), Effect.forkChild);
        yield* Deferred.await(started);
        const closing = yield* Effect.forkChild(Scope.close(owner, Exit.void), {
          startImmediately: true,
        });
        yield* Deferred.succeed(gate, undefined);
        yield* Fiber.join(closing);
        const image = Option.getOrThrow(yield* Fiber.join(rendering));
        expect(image.width).toBe(2);
        yield* Scope.close(lease, Exit.void);
        expect(image.width).toBe(0);
      }).pipe(Effect.scoped, Effect.provide(Digest.layerWebCrypto)),
    );
  }, 30_000);

  it("keeps cache accounting consistent when clear is interrupted", async () => {
    const count = 300;
    const indexes = Array.from({ length: count }, (_, index) => index);
    await Effect.runPromise(
      Effect.gen(function* () {
        const cache = yield* makeDisplayListImageCache({ maxEntries: 512 });
        yield* Effect.forEach(indexes, (index) => leaseSynthetic(cache, index), { discard: true });
        const clearing = yield* Effect.forkChild(cache.clear);
        yield* Effect.yieldNow;
        yield* Fiber.interrupt(clearing);
        const before = yield* cache.stats;
        yield* Effect.forEach(indexes, (index) => leaseSynthetic(cache, index), { discard: true });
        const after = yield* cache.stats;
        expect(after.hits - before.hits).toBe(before.entries);
        expect(after.misses - before.misses).toBe(count - before.entries);
        expect(after.entries).toBe(count);
      }).pipe(Effect.scoped, Effect.provide(Digest.layerWebCrypto)),
    );
  }, 30_000);

  it("serves warm hits and interrupts waiting lookups while another image decodes", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const cache = yield* makeDisplayListImageCache();
        yield* leaseSynthetic(cache, 0);
        const slow = yield* Deferred.make<void>();
        const abandoned = yield* Deferred.make<void>();
        const decoding = yield* Effect.forkChild(
          leaseSynthetic(cache, 1, Effect.andThen(Deferred.await(slow), canvasDecode)),
        );
        const waiting = yield* Effect.forkChild(
          leaseSynthetic(cache, 2, Effect.andThen(Deferred.await(abandoned), canvasDecode)),
        );
        yield* Effect.sleep("20 millis");
        const warm = yield* leaseSynthetic(cache, 0).pipe(Effect.timeoutOption("2 seconds"));
        expect(Option.isSome(warm)).toBe(true);
        const interrupted = yield* Fiber.interrupt(waiting).pipe(Effect.timeoutOption("2 seconds"));
        expect(Option.isSome(interrupted)).toBe(true);
        yield* Deferred.succeed(slow, undefined);
        yield* Deferred.succeed(abandoned, undefined);
        yield* Fiber.join(decoding);
        yield* Effect.sleep("20 millis");
        expect(yield* cache.stats).toMatchObject({ entries: 3, hits: 1, misses: 2 });
      }).pipe(Effect.scoped, Effect.provide(Digest.layerWebCrypto)),
    );
  }, 30_000);
});
