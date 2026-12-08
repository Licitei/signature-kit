import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { Effect, Layer as EffectLayer } from "effect";
import { Buffer } from "node:buffer";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Box,
  compose,
  ContourLines,
  Dither,
  Document,
  DotGrid,
  Drawing,
  HalftoneDots,
  Layer,
  LineField,
  Page,
} from "../../dist/compose.js";
import type { ComposeNode, DitherMethod } from "../../dist/compose.js";
import { composeFileLayer } from "../../dist/wasm/compose.js";
import { squareLogo } from "./letterhead-fixtures.js";

const layer = composeFileLayer.pipe(EffectLayer.provide(NodeServices.layer));
const available = ["qpdf", "pdftoppm"].every(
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
  Effect.promise(() => mkdtemp(join(tmpdir(), "signature-kit-dither-test-"))),
  (path) => Effect.promise(() => rm(path, { recursive: true })),
);

const render = Effect.fn(function* (children: readonly ComposeNode[]) {
  const tmp = yield* directory;
  const file = join(tmp, "dither.pdf");
  const document = Document(Page(children, { size: [200, 200], margins: 0 }));
  const pdf = yield* compose(document);
  expect(yield* compose(document)).toEqual(pdf);
  yield* Effect.promise(() => writeFile(file, pdf));
  yield* program("qpdf", ["--check", file]);
  yield* program("pdftoppm", [
    "-r",
    "72",
    "-f",
    "1",
    "-l",
    "1",
    "-aa",
    "no",
    file,
    join(tmp, "page"),
  ]);
  const ppm = yield* Effect.promise(() => readFile(join(tmp, "page-1.ppm")));
  const header = /^P6\s+(\d+)\s+(\d+)\s+255\s/.exec(ppm.subarray(0, 32).toString("latin1"));
  if (header === null) return expect.fail("pdftoppm did not write a binary PPM");
  const width = Number(header[1]);
  const offset = header[0].length;
  const pixel = (x: number, y: number) => {
    const at = offset + (y * width + x) * 3;
    return `${ppm[at] ?? -1},${ppm[at + 1] ?? -1},${ppm[at + 2] ?? -1}`;
  };
  const count = (color: string, [left, top, right, bottom]: readonly number[]) => {
    let total = 0;
    for (let y = top ?? 0; y < (bottom ?? 0); y += 1)
      for (let x = left ?? 0; x < (right ?? 0); x += 1) if (pixel(x, y) === color) total += 1;
    return total;
  };
  return { pdf, text: Buffer.from(pdf).toString("latin1"), pixel, count };
});

const navy = "11,82,117";
const paper = "250,250,247";
const methods: readonly DitherMethod[] = [
  "bayer2",
  "bayer4",
  "bayer8",
  "blueNoise",
  "floydSteinberg",
  "atkinson",
  "halftoneDots",
  "halftoneLines",
];

for (const method of methods)
  it.effect.skipIf(!available)(`dithers a ramp into two exact colours with ${method}`, () =>
    Effect.gen(function* () {
      const { text, count } = yield* render([
        Dither(
          {
            source: { kind: "linear", angle: 0 },
            method,
            palette: ["#0b5275", "#fafaf7"],
            cell: 4,
          },
          { width: 200, height: 100 },
        ),
      ]);
      expect(text).toContain("/Indexed /DeviceRGB 1 <0B5275FAFAF7>");
      expect(text).toContain("/BitsPerComponent 1");
      const band = [0, 0, 200, 100];
      expect(count(navy, band) + count(paper, band)).toBe(20000);
      expect(count(navy, [0, 0, 50, 100])).toBeGreaterThan(3600);
      expect(count(navy, [150, 0, 200, 100])).toBeLessThan(1400);
      expect(Math.abs(count(navy, band) - 10000)).toBeLessThan(1500);
    }).pipe(Effect.provide(layer)),
  );

it.effect.skipIf(!available)("knocks the paper colour out as a stencil mask", () =>
  Effect.gen(function* () {
    const { text, count } = yield* render([
      Layer([
        Box([], { width: 200, height: 100, background: "#ffcc00" }),
        Dither(
          {
            source: { kind: "linear", angle: 0 },
            palette: ["#0b5275", "#ffffff"],
            cell: 2,
            knockout: true,
          },
          { width: 200, height: 100 },
        ),
      ]),
    ]);
    expect(text).toContain("/ImageMask true");
    expect(text).not.toContain("/Indexed");
    const band = [0, 0, 200, 100];
    expect(count(navy, band) + count("255,204,0", band)).toBe(20000);
    expect(count("255,204,0", [150, 0, 200, 100])).toBeGreaterThan(3600);
  }).pipe(Effect.provide(layer)),
);

it.effect.skipIf(!available)("maps more than two colours and keys the paper out", () =>
  Effect.gen(function* () {
    const { text, count } = yield* render([
      Layer([
        Box([], { width: 200, height: 100, background: "#ffcc00" }),
        Dither(
          {
            source: { kind: "linear", angle: 0 },
            palette: ["#000000", "#0b5275", "#f66013", "#ffffff"],
            method: "bayer4",
            cell: 4,
            knockout: true,
          },
          { width: 200, height: 100 },
        ),
      ]),
    ]);
    expect(text).toContain("/Indexed /DeviceRGB 3 <0000000B5275F66013FFFFFF>");
    expect(text).toContain("/BitsPerComponent 2");
    expect(text).toContain("/Mask [3 3]");
    expect(count("0,0,0", [0, 0, 30, 100])).toBeGreaterThan(1500);
    expect(count(navy, [50, 0, 90, 100])).toBeGreaterThan(1500);
    expect(count("246,96,19", [110, 0, 150, 100])).toBeGreaterThan(1500);
    expect(count("255,204,0", [170, 0, 200, 100])).toBeGreaterThan(1500);
    expect(count("255,255,255", [0, 0, 200, 100])).toBe(0);
  }).pipe(Effect.provide(layer)),
);

it.effect.skipIf(!available)("dithers a PNG by luminance and fades into the paper", () =>
  Effect.gen(function* () {
    const { count, text } = yield* render([
      Dither(
        {
          source: { kind: "image", bytes: squareLogo.bytes, fit: "contain" },
          method: "floydSteinberg",
          palette: ["#000000", "#ffffff"],
          cell: 4,
          fade: { angle: 0, from: 0.6, to: 0.8 },
        },
        { width: 200, height: 200 },
      ),
    ]);
    expect(text).not.toContain("/DCTDecode");
    expect(count("0,0,0", [80, 80, 120, 120])).toBeGreaterThan(600);
    expect(count("0,0,0", [24, 80, 48, 120])).toBeLessThan(100);
    expect(count("0,0,0", [170, 0, 200, 200])).toBe(0);
  }).pipe(Effect.provide(layer)),
);

it.effect.skipIf(!available)("keeps a full-width procedural band small", () =>
  Effect.gen(function* () {
    const document = Document(
      Page(
        [
          Dither(
            {
              source: { kind: "noise", seed: 7, scale: 120, octaves: 4, bands: 6 },
              palette: ["#071c26", "#0b5275", "#f66013", "#ffffff"],
              cell: 1.3,
              fade: { from: 0.6, to: 0.98 },
            },
            { height: 142 },
          ),
          Dither(
            { source: { kind: "noise", seed: 3, scale: 40 }, palette: ["#111111", "#ffffff"] },
            { height: 60 },
          ),
          Dither(
            {
              source: { kind: "radial", center: [1, 0], radius: 0.8 },
              method: "halftoneDots",
              palette: ["#111111", "#ffffff"],
              cell: 0.8,
            },
            { height: 60 },
          ),
        ],
        { margins: 0 },
      ),
    );
    const pdf = yield* compose(document);
    expect(pdf.byteLength).toBeLessThan(60_000);
    const tmp = yield* directory;
    yield* Effect.promise(() => writeFile(join(tmp, "band.pdf"), pdf));
    yield* program("qpdf", ["--check", join(tmp, "band.pdf")]);
  }).pipe(Effect.provide(layer)),
);

it.effect.skipIf(!available)("dithers baseline and progressive JPEG sources", () =>
  Effect.gen(function* () {
    for (const name of [
      "gray_baseline.jpg",
      "color_420_progressive_restart.jpg",
      "color_444.jpg",
    ]) {
      const bytes = yield* Effect.promise(() =>
        readFile(new URL(`../../../../crates/pdf/tests/fixtures/jpeg/${name}`, import.meta.url)),
      );
      const { text, count } = yield* render([
        Dither(
          {
            source: { kind: "image", bytes: new Uint8Array(bytes), fit: "cover" },
            palette: ["#000000", "#ffffff"],
            cell: 2,
          },
          { width: 200, height: 200 },
        ),
      ]);
      expect(text).not.toContain("/DCTDecode");
      const dark = count("0,0,0", [0, 0, 200, 200]);
      expect(dark, name).toBeGreaterThan(2000);
      expect(dark, name).toBeLessThan(38000);
    }
  }).pipe(Effect.provide(layer)),
);

it.effect("rejects dither sources that are not PNG or JPEG", () =>
  Effect.gen(function* () {
    const failure = yield* Effect.flip(
      compose(
        Document(
          Page([
            Dither({
              source: { kind: "image", bytes: new Uint8Array([71, 73, 70, 56]) },
              palette: ["#000000", "#ffffff"],
            }),
          ]),
        ),
      ),
    );
    expect(failure).toMatchObject({ code: "unsupportedImage" });
  }).pipe(Effect.provide(layer)),
);

it.effect.skipIf(!available)(
  "draws generated dot, line, contour and halftone patterns as vectors",
  () =>
    Effect.gen(function* () {
      const size: readonly [number, number] = [200, 200];
      const { pixel, text, count } = yield* render([
        Layer([
          Drawing(DotGrid({ size: [200, 50], spacing: 10, radius: 2, color: "#ff0000" }), {
            width: 200,
            height: 50,
          }),
          Drawing(LineField({ size: [200, 50], spacing: 10, width: 2, color: "#0000ff" }), {
            width: 200,
            height: 50,
            margin: [50, 0, 0, 0],
          }),
          Drawing(
            HalftoneDots({
              size: [200, 50],
              spacing: 10,
              angle: 0,
              color: "#000000",
              tone: (x) => x,
            }),
            { width: 200, height: 50, margin: [100, 0, 0, 0] },
          ),
          Drawing(ContourLines({ size: [200, 50], color: "#00aa00", width: 1, levels: 6 }), {
            width: 200,
            height: 50,
            margin: [150, 0, 0, 0],
          }),
        ]),
      ]);
      expect(text).not.toContain("/Subtype /Image");
      expect(pixel(5, 5)).toBe("255,0,0");
      expect(pixel(15, 25)).toBe("255,0,0");
      expect(pixel(10, 10)).toBe("255,255,255");
      expect(pixel(100, 75)).toBe("0,0,255");
      expect(pixel(100, 70)).toBe("255,255,255");
      expect(count("0,0,0", [150, 100, 200, 150])).toBeGreaterThan(
        count("0,0,0", [0, 100, 50, 150]) * 4,
      );
      expect(count("0,170,0", [0, 150, 200, 200])).toBeGreaterThan(150);
      expect(size).toHaveLength(2);
    }).pipe(Effect.provide(layer)),
);
