import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, layer } from "@effect/vitest";
import { Effect, Layer as EffectLayer } from "effect";
import { Digest } from "effect/crypto";
import { Buffer } from "node:buffer";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  compose,
  Dither,
  Document,
  Drawing,
  Glyphs,
  Layer,
  LineGrid,
  noiseProfile,
  Page,
  PixelGrid,
  RegistrationMarks,
  RadialTicks,
  Rosette,
  Text,
} from "../../dist/compose.js";
import type { ComposeNode, ComposePage } from "../../dist/compose.js";
import { withFonts } from "../../dist/fonts.js";
import { composeFileLayer } from "../../dist/wasm/compose.js";
import { fontLibraryFileLayer } from "../../dist/wasm/fonts.js";

const testLayer = EffectLayer.mergeAll(composeFileLayer, fontLibraryFileLayer).pipe(
  EffectLayer.provide([NodeServices.layer, Digest.layerWebCrypto]),
);
const available = ["qpdf", "pdftoppm", "pdftotext"].every(
  (name) => spawnSync(name, [name === "qpdf" ? "--version" : "-v"]).status === 0,
);
const program = (name: string, args: string[]) =>
  Effect.sync(() => {
    const result = spawnSync(name, args, { encoding: "utf8", timeout: 20000 });
    expect(result.error).toBeUndefined();
    expect(result.status, result.stdout + result.stderr).toBe(0);
    return result.stdout;
  });
const directory = Effect.acquireRelease(
  Effect.promise(() => mkdtemp(join(tmpdir(), "signature-kit-art-test-"))),
  (path) => Effect.promise(() => rm(path, { recursive: true })),
);

const render = Effect.fn(function* (
  children: readonly ComposeNode[],
  size: ComposePage["size"] = [200, 200],
) {
  const tmp = yield* directory;
  const file = join(tmp, "art.pdf");
  const document = Document(Page(children, { size, margins: 0 }));
  const options = yield* withFonts(document);
  const pdf = yield* compose(document, options);
  expect(yield* compose(document, options)).toEqual(pdf);
  yield* Effect.promise(() => writeFile(file, pdf));
  yield* program("qpdf", ["--check", file]);
  yield* program("pdftoppm", ["-r", "72", "-f", "1", "-l", "1", "-aa", "no", file, join(tmp, "p")]);
  const words = yield* program("pdftotext", [file, "-"]);
  const ppm = yield* Effect.promise(() => readFile(join(tmp, "p-1.ppm")));
  const header = /^P6\s+(\d+)\s+(\d+)\s+255\s/.exec(ppm.subarray(0, 32).toString("latin1"));
  if (header === null) return expect.fail("pdftoppm did not write a binary PPM");
  const width = Number(header[1]);
  const height = Number(header[2]);
  const offset = header[0].length;
  const pixel = (x: number, y: number) => {
    const at = offset + (y * width + x) * 3;
    return `${ppm[at] ?? -1},${ppm[at + 1] ?? -1},${ppm[at + 2] ?? -1}`;
  };
  const span = (from: number, to: number) =>
    Array.from({ length: Math.max(0, Math.ceil(to - from)) }, (_, offset) => from + offset);
  const count = (color: string, [left = 0, top = 0, right = 0, bottom = 0]: readonly number[]) =>
    span(top, bottom).reduce(
      (total, y) => total + span(left, right).filter((x) => pixel(x, y) === color).length,
      0,
    );
  const text = Buffer.from(pdf).toString("latin1");
  const forms = text.split("/Subtype /Form").length - 1;
  return { pdf, text, words, pixel, count, forms, width, height };
});

const ink = "#102030";
const inked = "16,32,48";

layer(testLayer)((it) => {
  it.effect.skipIf(!available)(
    "draws a character ramp as reusable vector forms that readers cannot extract as text",
    () =>
      Effect.gen(function* () {
        const { words, forms, count, pdf, text } = yield* render([
          Layer([
            Glyphs(
              {
                source: { kind: "linear", angle: 0 },
                marks: { kind: "characters", ramp: "@#*+=-:. ", family: "Plex Mono" },
                palette: [ink],
                size: 8,
                pitch: [5, 8],
              },
              { width: 200, height: 160 },
            ),
            Text("Corpo do documento", { margin: [170, 0, 0, 10], fontSize: 10 }),
          ]),
        ]);
        expect(words).toContain("Corpo do documento");
        expect(words.replace("Corpo do documento", "").trim()).toBe("");
        expect(forms).toBeGreaterThanOrEqual(6);
        expect(forms).toBeLessThanOrEqual(8);
        expect(text.includes("/Subtype /Image")).toBe(false);
        expect(count(inked, [0, 0, 200, 160])).toBeGreaterThan(600);
        expect(pdf.byteLength).toBeLessThan(40_000);
      }),
  );

  it.effect.skipIf(!available)(
    "fills a shape with a repeated phrase only where the source is dark",
    () =>
      Effect.gen(function* () {
        const { words, count } = yield* render([
          Glyphs(
            {
              source: { kind: "linear", angle: 0 },
              marks: { kind: "sequence", text: "assinatura-digital·", family: "Plex Mono" },
              palette: [ink],
              size: 6,
              pitch: [3.6, 6],
              contrast: 4,
              threshold: 0.5,
            },
            { width: 200, height: 200 },
          ),
        ]);
        expect(words.trim()).toBe("");
        const left = count(inked, [0, 0, 80, 200]);
        const right = count(inked, [120, 0, 200, 200]);
        expect(Math.min(left, right)).toBe(0);
        expect(Math.max(left, right)).toBeGreaterThan(30);
      }),
  );

  it.effect.skipIf(!available)("sets any text as dot-matrix type through a text source", () =>
    Effect.gen(function* () {
      const { words, forms, count } = yield* render([
        Glyphs(
          {
            source: { kind: "text", text: "AXEN", family: "Geist", fontWeight: 700 },
            marks: { kind: "dots" },
            palette: [ink],
            size: 3.6,
            pitch: [4, 4],
            contrast: 1,
          },
          { width: 200, height: 60 },
        ),
      ]);
      expect(words.trim()).toBe("");
      expect(forms).toBeLessThanOrEqual(8);
      expect(count(inked, [0, 0, 200, 60])).toBeGreaterThan(900);
      expect(count(inked, [0, 70, 200, 200])).toBe(0);
    }),
  );

  it.effect.skipIf(!available)("hatches lettering with horizontal scanlines", () =>
    Effect.gen(function* () {
      const { words, pixel, count } = yield* render([
        Dither(
          {
            source: { kind: "text", text: "II", family: "Geist", fontWeight: 700 },
            palette: [ink, "#ffffff"],
            method: "halftoneLines",
            cell: 2,
            period: 2,
            angle: 90,
            brightness: 0.5,
            knockout: true,
          },
          { width: 200, height: 120 },
        ),
      ]);
      expect(words.trim()).toBe("");
      const dark = count(inked, [0, 0, 200, 120]);
      expect(dark).toBeGreaterThan(800);
      const column = Array.from({ length: 200 }, (_, index) => index).reduce(
        (found, x) => (pixel(x, 60) === inked || pixel(x, 62) === inked ? x : found),
        0,
      );
      const rows = Array.from({ length: 40 }, (_, row) => pixel(column, 40 + row) === inked);
      expect(rows.filter(Boolean).length).toBeGreaterThan(12);
      expect(rows.filter((on) => !on).length).toBeGreaterThan(12);
    }),
  );

  it.effect.skipIf(!available)(
    "overprints two inks with multiply and terraces noise into bands",
    () =>
      Effect.gen(function* () {
        const { text, pixel } = yield* render([
          Layer([
            Dither(
              {
                source: { kind: "linear" },
                palette: ["#0000ff", "#0000ff"],
                blend: "multiply",
                cell: 2,
              },
              { width: 100, height: 100 },
            ),
            Dither(
              {
                source: { kind: "linear" },
                palette: ["#ff0000", "#ff0000"],
                blend: "multiply",
                cell: 2,
              },
              { width: 100, height: 100, margin: [20, 0, 0, 20] },
            ),
            Dither(
              {
                source: { kind: "noise", seed: 4, scale: 60, bands: 4 },
                palette: ["#00ff00", "#ffffff"],
                blend: "multiply",
                knockout: true,
                cell: 2,
              },
              { width: 200, height: 60, margin: [140, 0, 0, 0] },
            ),
          ]),
        ]);
        expect(text.includes("/BM /Multiply")).toBe(true);
        expect(pixel(10, 10)).toBe("0,0,255");
        expect(pixel(110, 110)).toBe("255,0,0");
        expect(pixel(60, 60)).toBe("0,0,0");
      }),
  );

  it.effect.skipIf(!available)("shrinks a fitted line down to its floor and no further", () =>
    Effect.gen(function* () {
      const name = "Horizonte Serviços de Manutenção Predial e Facilities Ltda.";
      const fitted = yield* render([
        Text(name, { width: 180, fontSize: 40, fitSingleLine: true, fitMinScale: 0.05 }),
      ]);
      const floored = yield* render([
        Text(name, { width: 180, fontSize: 40, fitSingleLine: true, fitMinScale: 0.9 }),
      ]);
      expect(fitted.words).toContain("Ltda.");
      expect(floored.words).not.toContain("Ltda.");
    }),
  );

  it.effect.skipIf(!available)(
    "keeps the grid registered and leaves a clear center inside the engraving",
    () =>
      Effect.gen(function* () {
        const center: [number, number] = [140, 60];
        const { pixel, count } = yield* render([
          Drawing(
            [
              LineGrid({ columns: 4, rows: 5, pitch: 12, color: ink, strokeWidth: 2 }),
              RegistrationMarks({ points: [[24, 24]], size: 10, color: "#ff0000", strokeWidth: 2 }),
              RadialTicks({ center, count: 24, radius: 48, length: 6, color: ink, strokeWidth: 2 }),
              Rosette({
                center,
                radius: 38,
                innerRadius: 24,
                lobes: 12,
                color: ink,
                strokeWidth: 2,
              }),
            ],
            { width: 200, height: 120 },
          ),
        ]);
        expect(pixel(12, 18)).toBe(inked);
        expect(pixel(24, 24)).toBe("255,0,0");
        expect(pixel(185, 60)).toBe(inked);
        expect(pixel(177, 60)).toBe(inked);
        expect(count(inked, [124, 44, 156, 76])).toBe(0);
      }),
  );

  it.effect.skipIf(!available)("draws pixel grids and lit cells as vectors", () =>
    Effect.gen(function* () {
      const profile = noiseProfile({ count: 20, levels: 5, seed: 3 });
      expect(profile).toHaveLength(20);
      expect(Math.min(...profile)).toBeGreaterThanOrEqual(0);
      expect(Math.max(...profile)).toBeLessThanOrEqual(5);
      expect(noiseProfile({ count: 20, levels: 5, seed: 3 })).toEqual(profile);
      const { text, pixel } = yield* render([
        Layer([
          Drawing(
            [
              ...PixelGrid({
                columns: 10,
                rows: 2,
                pitch: 10,
                size: 8,
                color: "#ff0000",
                lit: (column, row) => row === 0 || column === 9,
              }),
              {
                kind: "group",
                transform: [1, 0, 0, 1, 0, 20],
                children: PixelGrid({
                  columns: 10,
                  rows: 1,
                  pitch: 10,
                  size: 6,
                  shape: "square",
                  color: "#0000ff",
                  lit: (column) => column % 2 === 0 || column >= 7,
                }),
              },
            ],
            { width: 100, height: 30 },
          ),
        ]),
      ]);
      expect(text.includes("/Subtype /Image")).toBe(false);
      for (const x of Array.from({ length: 10 }, (_, index) => 5 + index * 10))
        expect(pixel(x, 5)).toBe("255,0,0");
      expect(pixel(95, 15)).toBe("255,0,0");
      expect(pixel(45, 15)).toBe("255,255,255");
      expect(pixel(5, 25)).toBe("0,0,255");
      expect(pixel(15, 25)).toBe("255,255,255");
      expect(pixel(97, 25)).toBe("0,0,255");
    }),
  );

  for (const size of ["A4", "Letter", [612, 936]] satisfies ReadonlyArray<ComposePage["size"]>)
    it.effect.skipIf(!available)(
      `rounds a dither box to whole cells on a ${String(size)} page`,
      () =>
        Effect.gen(function* () {
          const [wide, tall] =
            size === "A4" ? [595.28, 841.89] : size === "Letter" ? [612, 792] : size;
          const { text, pixel, width, height, count } = yield* render(
            [
              Layer([
                Dither(
                  { source: { kind: "linear" }, palette: ["#000000", "#ffffff"], cell: 1.15 },
                  { width: 114.9, height: 22.9, margin: [80, 0, 0, 60] },
                ),
              ]),
            ],
            size,
          );
          expect(width).toBe(Math.ceil(wide));
          expect(height).toBe(Math.ceil(tall));
          expect(text.includes("/Width 100 /Height 20")).toBe(true);
          expect(pixel(8, 8)).toBe("255,255,255");
          expect(count("0,0,0", [60, 80, 175, 103])).toBeGreaterThan(400);
        }),
    );
});
