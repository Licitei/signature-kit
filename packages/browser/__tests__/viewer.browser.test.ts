import { Effect, Layer, ManagedRuntime } from "effect";
import { getDocument, PDFWorker } from "pdfjs-dist";
import type { PDFDocumentProxy } from "pdfjs-dist";
import standardFontUrl from "pdfjs-dist/standard_fonts/LiberationSans-Regular.ttf?url";
import { expect, it } from "vitest";
import { commands } from "vitest/browser";
import { LocalClient, localClientLayer } from "../src/client.js";
import {
  canvasToPdfRect,
  mountPage,
  PageMounts,
  paintPage,
  pdfToCanvasRect,
} from "../src/viewer.js";
import { scoped } from "./scoped.js";
import { createPages, marker, pdfObjects } from "../../../tooling/testing/fixtures/local/pdf.js";
import signedUrl from "../../../tooling/testing/fixtures/local/visible-signature.pdf?url";

const createWorker = () =>
  new Worker(new URL("../src/worker.ts", import.meta.url), { type: "module" });
const fixtures = import.meta.glob<string>(
  ["../../../crates/pdf/tests/fixtures/pdf/render/{embedded-fonts,images,masks,rotated}.pdf"],
  { query: "?url", import: "default", eager: true },
);
const fixture = (name: string) => {
  const url = Object.entries(fixtures).find(([path]) => path.endsWith(`/${name}.pdf`))?.[1];
  return fetchBytes(url ?? expect.fail(`Missing PDF fixture ${name}`));
};
const fetchBytes = async (url: string) => new Uint8Array(await (await fetch(url)).arrayBuffer());

const pixels = (canvas: HTMLCanvasElement) =>
  canvas.getContext("2d")?.getImageData(0, 0, canvas.width, canvas.height) ??
  expect.fail("Missing 2D canvas context");

const renderOracle = async (
  document: PDFDocumentProxy,
  index: number,
  scale: number,
  rotation: number,
) => {
  const page = await document.getPage(index + 1);
  const viewport = page.getViewport({ scale, rotation: (page.rotate + rotation) % 360 });
  const canvas = globalThis.document.createElement("canvas");
  canvas.width = Math.ceil(viewport.width);
  canvas.height = Math.ceil(viewport.height);
  await page.render({ canvas, viewport }).promise;
  return { pixels: pixels(canvas), viewport };
};

const parity = (actual: ImageData, expected: ImageData) => {
  expect(actual.width).toBe(expected.width);
  expect(actual.height).toBe(expected.height);
  const channel = (data: Uint8ClampedArray, at: number) => data[at] ?? 255;
  const score = actual.data.reduce(
    (counts, _, at) => {
      if (at % 4 !== 0) return counts;
      const ink =
        Math.min(
          channel(actual.data, at),
          channel(actual.data, at + 1),
          channel(actual.data, at + 2),
          channel(expected.data, at),
          channel(expected.data, at + 1),
          channel(expected.data, at + 2),
        ) < 245;
      if (!ink) return counts;
      counts.ink += 1;
      if (
        Math.abs(channel(actual.data, at) - channel(expected.data, at)) > 64 ||
        Math.abs(channel(actual.data, at + 1) - channel(expected.data, at + 1)) > 64 ||
        Math.abs(channel(actual.data, at + 2) - channel(expected.data, at + 2)) > 64
      )
        counts.divergent += 1;
      return counts;
    },
    { ink: 0, divergent: 0 },
  );
  expect(score.ink).toBeGreaterThan(0);
  return score.divergent / score.ink;
};

const pixelAt = (image: ImageData, x: number, y: number) => {
  const offset = (Math.floor(y) * image.width + Math.floor(x)) * 4;
  return Array.from(image.data.subarray(offset, offset + 4));
};

const offline = Effect.acquireRelease(
  Effect.promise(() => commands.blockLocalRuntimeNetwork(true)),
  () => Effect.promise(() => commands.blockLocalRuntimeNetwork(false)),
);

it("matches the pdf.js oracle at two zooms while the local viewer is offline", async () => {
  const sources = [
    ...(await Promise.all(
      ["embedded-fonts", "images", "masks", "rotated"].map(async (name) => ({
        name,
        bytes: await fixture(name),
        mark: false,
      })),
    )),
    { name: "visible-signature", bytes: await fetchBytes(signedUrl), mark: true },
    { name: "cropped-rotated-marker", bytes: createPages(1), mark: true },
  ];

  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const worker = yield* Effect.acquireRelease(
          Effect.sync(
            () =>
              new Worker(
                new URL("../node_modules/pdfjs-dist/build/pdf.worker.min.mjs", import.meta.url),
                { type: "module" },
              ),
          ),
          (worker) => Effect.sync(() => worker.terminate()),
        );
        const oracleWorker = yield* Effect.acquireRelease(
          Effect.sync(() => PDFWorker.create({ port: worker })),
          (worker) => Effect.sync(() => worker.destroy()),
        );
        const references = yield* Effect.forEach(sources, ({ bytes }) =>
          Effect.acquireRelease(
            Effect.sync(() =>
              getDocument({
                data: bytes.slice(),
                disableFontFace: true,
                standardFontDataUrl: new URL(".", new URL(standardFontUrl, location.href)).href,
                worker: oracleWorker,
              }),
            ),
            (task) => Effect.promise(() => task.destroy()),
          ).pipe(
            Effect.flatMap((task) =>
              Effect.promise(async () => {
                const reference = await task.promise;
                const pages = Array.from({ length: reference.numPages }, (_, index) => index);
                return Promise.all(
                  pages.map(async (pageIndex) => ({
                    normal: await renderOracle(reference, pageIndex, 1, 0),
                    zoomed: await renderOracle(reference, pageIndex, 2, 90),
                  })),
                );
              }),
            ),
          ),
        );

        yield* Effect.acquireRelease(
          Effect.promise(() => commands.trackLocalRuntimeRequests("start")),
          () => Effect.promise(() => commands.trackLocalRuntimeRequests("stop")),
        );
        yield* Effect.gen(function* () {
          const client = yield* LocalClient;
          yield* client.prewarm();
          const start = yield* Effect.promise(() => commands.trackLocalRuntimeRequests("read"));
          expect(start.some((url) => new URL(url).pathname.endsWith("/signature-kit.wasm"))).toBe(
            true,
          );
          yield* offline;
          const blocked = yield* Effect.promise(() =>
            fetch("/__offline_viewer_probe").then(
              () => false,
              () => true,
            ),
          );
          expect(blocked).toBe(true);

          const canvas = document.createElement("canvas");
          for (const [index, source] of sources.entries()) {
            const reference = references[index] ?? expect.fail("Missing pdf.js reference");
            const { handle } = yield* client.openDocument(source.bytes);
            const inspection = yield* client.inspectPdf(handle);
            expect(inspection.pageCount).toBe(reference.length);
            for (const scale of [1, 2]) {
              const rotation = scale === 1 ? 0 : 90;
              for (const pageIndex of Array.from(
                { length: inspection.pageCount },
                (_, index) => index,
              )) {
                const viewport = yield* paintPage(canvas, { handle, pageIndex, scale, rotation });
                const actual = pixels(canvas);
                const expectedPage = reference[pageIndex] ?? expect.fail("Missing oracle page");
                const expected = scale === 1 ? expectedPage.normal : expectedPage.zoomed;
                const score = parity(actual, expected.pixels);
                const label = `${source.name} page ${pageIndex + 1} at ${scale}x +${rotation}°`;
                console.info(`${label}: ${(score * 100).toFixed(3)}% divergent ink pixels`);
                expect.soft(score, label).toBeLessThan(0.05);

                if (source.mark) {
                  const rect = pdfToCanvasRect(viewport, marker);
                  const oracleMatrix = new DOMMatrixReadOnly(expected.viewport.transform);
                  const first = oracleMatrix.transformPoint({ x: marker[0], y: marker[1] });
                  const last = oracleMatrix.transformPoint({ x: marker[2], y: marker[3] });
                  expect(rect).toEqual([
                    Math.min(first.x, last.x),
                    Math.min(first.y, last.y),
                    Math.max(first.x, last.x),
                    Math.max(first.y, last.y),
                  ]);
                  expect(canvasToPdfRect(viewport, rect)).toEqual(marker);
                  const x = (rect[0] + rect[2]) / 2;
                  const y = (rect[1] + rect[3]) / 2;
                  expect(pixelAt(actual, x, y)).toEqual([0, 0, 255, 255]);
                  expect(pixelAt(expected.pixels, x, y)).toEqual([0, 0, 255, 255]);
                }
              }
            }
            if (source.name === "cropped-rotated-marker") {
              expect(
                yield* Effect.flip(client.renderPage({ handle, pageIndex: 0, scale: 64 })),
              ).toMatchObject({ code: "renderTooLarge" });
            }
            yield* client.releaseDocument(handle);
            expect(yield* Effect.flip(client.inspectPdf(handle))).toMatchObject({
              code: "unknownHandle",
            });
          }
          const urls = yield* Effect.promise(() => commands.trackLocalRuntimeRequests("read"));
          expect(urls.filter((url) => new URL(url).origin !== location.origin)).toEqual([]);
          expect(urls.slice(start.length).map((url) => new URL(url).pathname)).toEqual([
            "/__offline_viewer_probe",
          ]);
        }).pipe(Effect.provide(localClientLayer(createWorker)), Effect.scoped);
      }),
    ),
  );
}, 60_000);

const viewerPdf = (content: string, geometry: string, links: string[] = []) =>
  pdfObjects([
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Count 1 /Kids [3 0 R] >>",
    "<< /Type /Page /Parent 2 0 R " +
      geometry +
      " /Resources << /Font << /F 4 0 R /B 5 0 R >> >> /Contents 6 0 R /Annots [" +
      links.map((_, index) => index + 7 + " 0 R").join(" ") +
      "] >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>",
    "<< /Length " + content.length + " >>\nstream\n" + content + "\nendstream",
    ...links,
  ]);

it("aligns text, highlights and links to the bitmap for shifted UserUnit pages at every rotation and DPR", async ({
  onTestFinished,
}) => {
  await using runtime = ManagedRuntime.make(
    Layer.merge(localClientLayer(createWorker), PageMounts.layer),
  );
  const client = await runtime.runPromise(Effect.service(LocalClient));
  const pdf = await runtime.runPromise(
    client.openDocument(
      viewerPdf(
        "0 0 1 rg 40 30 60 35 re f 0 g BT /F 12 Tf 60 80 Td (Marker) Tj ET",
        "/MediaBox [0 0 220 160] /CropBox [20 10 200 130] /UserUnit 2 /Rotate 90",
        ["<< /Subtype /Link /Rect [40 30 100 65] /A << /S /URI /URI (https://example.org/) >> >>"],
      ),
    ),
  );
  const page = await runtime.runPromise(client.readPage({ handle: pdf.handle, pageIndex: 0 }));
  expect(page.page.userUnit).toBe(2);
  const text = page.runs[0] ?? expect.fail("Missing marker");
  const container = document.body.appendChild(document.createElement("div"));
  onTestFinished(() => container.remove());
  const rotations: Array<0 | 90 | 180 | 270> = [0, 90, 180, 270];
  for (const rotation of rotations) {
    for (const devicePixelRatio of [1, 2, 3]) {
      await using pageScope = scoped(runtime);
      const mounted = await pageScope.run(
        mountPage(container, pdf, {
          zoom: 1.25,
          rotation,
          devicePixelRatio,
        }),
      );
      const { viewport } = mounted;
      const canvas = container.querySelector("canvas") ?? expect.fail("Missing bitmap");
      const bounds = canvas.getBoundingClientRect();
      expect([bounds.width, bounds.height]).toEqual(rotation % 180 === 0 ? [300, 450] : [450, 300]);
      expect(canvas.width).toBe(bounds.width * devicePixelRatio);
      expect(canvas.height).toBe(bounds.height * devicePixelRatio);
      expect(mounted.search("Marker")).toHaveLength(1);
      const [x0, y0, x1, y1] = pdfToCanvasRect(viewport, marker);
      expect(pixelAt(pixels(canvas), (x0 + x1) / 2, (y0 + y1) / 2)).toEqual([0, 0, 255, 255]);
      for (const selector of ["span", "mark", "a"]) {
        const box =
          container.querySelector(selector)?.getBoundingClientRect() ?? expect.fail(selector);
        const expected = pdfToCanvasRect(viewport, selector === "a" ? marker : text.rect);
        const actual = [
          box.left - bounds.left,
          box.top - bounds.top,
          box.right - bounds.left,
          box.bottom - bounds.top,
        ];
        expected.forEach((value, index) =>
          expect(actual[index]).toBeCloseTo(value / devicePixelRatio, 1),
        );
      }
    }
  }
}, 20000);

it("matches bold splits and line-end hyphens and selects proportional glyphs precisely", async ({
  onTestFinished,
}) => {
  await using runtime = ManagedRuntime.make(
    Layer.merge(localClientLayer(createWorker), PageMounts.layer),
  );
  const client = await runtime.runPromise(Effect.service(LocalClient));
  const pdf = await runtime.runPromise(
    client.openDocument(
      viewerPdf(
        "BT /F 16 Tf 20 150 Td (Licita) Tj /B 16 Tf (\\347\\343o) Tj ET " +
          "BT /F 16 Tf 20 120 Td (licita-) Tj 0 -22 Td (cao) Tj ET " +
          "BT /F 16 Tf 20 60 Td (iiiiWWWW) Tj ET",
        "/MediaBox [0 0 300 200]",
      ),
    ),
  );
  const container = document.body.appendChild(document.createElement("div"));
  onTestFinished(() => container.remove());
  await using pageScope = scoped(runtime);
  const mounted = await pageScope.run(mountPage(container, pdf));
  const matches = mounted.search(" licitacao ");
  expect(matches.map(({ text, rects }) => [text, rects.length])).toEqual([
    ["Licitação", 2],
    ["licitacao", 2],
  ]);
  const run = container.querySelector("span:last-of-type") ?? expect.fail("Missing text");
  const text = run.firstChild ?? expect.fail("Missing glyphs");
  expect(text.textContent).toBe("iiiiWWWW");
  const range = document.createRange();
  range.setStart(text, 4);
  range.setEnd(text, 8);
  mounted.search("WWWW");
  const highlight =
    container.querySelector("mark")?.getBoundingClientRect() ?? expect.fail("Missing mark");
  expect(highlight.width).toBeGreaterThan(run.getBoundingClientRect().width * 0.7);
  expect(highlight.x).toBeCloseTo(range.getBoundingClientRect().x, 1);
  expect(highlight.width).toBeCloseTo(range.getBoundingClientRect().width, 1);
  expect(mounted.search(" \n ")).toEqual([]);
  expect(container.querySelector("mark")).toBeNull();
});

it("clips partial runs and links and allows only usable contact and web destinations", async () => {
  await using runtime = ManagedRuntime.make(
    Layer.merge(localClientLayer(createWorker), PageMounts.layer),
  );
  const client = await runtime.runPromise(Effect.service(LocalClient));
  const uris = [
    "https://example.org/",
    "http://example.org/",
    "tel:+551199990000",
    "mailto:test@example.org?subject=PDF",
    "javascript:bad",
    "data:text/html,bad",
    "file:///tmp/bad",
    "tel:abc",
    "mailto:invalid",
    "mailto:a@b.com%0d%0aBcc:bad",
  ];
  const pdf = await runtime.runPromise(
    client.openDocument(
      viewerPdf(
        "BT /F 16 Tf 20 80 Td (Clipped) Tj ET BT /F 12 Tf 30 150 Td (Hidden) Tj ET",
        "/MediaBox [0 0 200 200] /CropBox [40 40 160 120]",
        [
          ...uris.map(
            (uri) => "<< /Subtype /Link /Rect [20 25 60 50] /A << /S /URI /URI (" + uri + ") >> >>",
          ),
          "<< /Subtype /Link /Rect [10 10 20 20] /A << /S /URI /URI (https://hidden.org/) >> >>",
        ],
      ),
    ),
  );
  const container = document.createElement("div");
  await using pageScope = scoped(runtime);
  const mounted = await pageScope.run(mountPage(container, pdf));
  expect(container.querySelector("div")?.style.overflow).toBe("hidden");
  expect(container.textContent).toBe("Clipped");
  const clip = container.querySelector("span")?.parentElement;
  expect(clip?.style.overflow).toBe("hidden");
  expect(clip?.style.left).toBe("0px");
  expect(mounted.search("Hidden")).toEqual([]);
  expect(mounted.search("Clipped")[0]?.rects[0]?.x).toBe(0);
  expect(container.querySelector("mark")?.style.width).toBe(clip?.style.width);
  const links = Array.from(container.querySelectorAll("a"));
  expect(links.map((link) => link.href)).toEqual(uris.slice(0, 4));
  for (const [index, link] of links.entries()) {
    expect(link.target).toBe(index < 2 ? "_blank" : "");
    expect(link.rel).toBe(index < 2 ? "noopener noreferrer" : "");
    expect([link.style.left, link.style.top, link.style.width, link.style.height]).toEqual([
      "0px",
      "70px",
      "20px",
      "10px",
    ]);
  }
});

it("fits a 200% A4 view at DPR 3 inside the worker limit without reducing CSS zoom", async () => {
  await using runtime = ManagedRuntime.make(
    Layer.merge(localClientLayer(createWorker), PageMounts.layer),
  );
  const client = await runtime.runPromise(Effect.service(LocalClient));
  const pdf = await runtime.runPromise(
    client.openDocument(viewerPdf("BT /F 12 Tf 50 700 Td (A4) Tj ET", "/MediaBox [0 0 595 842]")),
  );
  const container = document.createElement("div");
  await using pageScope = scoped(runtime);
  const mounted = await pageScope.run(mountPage(container, pdf, { zoom: 2, devicePixelRatio: 3 }));
  const canvas = container.querySelector("canvas") ?? expect.fail("Missing bitmap");
  expect(canvas.width * canvas.height).toBeLessThanOrEqual(16_777_216);
  expect(canvas.width * canvas.height).toBeGreaterThan(16_000_000);
  expect([canvas.style.width, canvas.style.height]).toEqual(["1190px", "1684px"]);
  const rect =
    (await runtime.runPromise(client.readPage({ handle: pdf.handle, pageIndex: 0 }))).runs[0]
      ?.rect ?? expect.fail("Missing A4 text");
  const [left, top] = pdfToCanvasRect(mounted.viewport, rect);
  const match = mounted.search("A4")[0]?.rects[0];
  expect(match?.x).toBeCloseTo((left / canvas.width) * 1190);
  expect(match?.y).toBeCloseTo((top / canvas.height) * 1684);
}, 15000);
