import * as NodeServices from "@effect/platform-node/NodeServices";
import { Digest } from "effect/crypto";
import { expect, layer } from "@effect/vitest";
import { Effect, Layer as EffectLayer } from "effect";
import { Buffer } from "node:buffer";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Box,
  Clip,
  compose,
  Document,
  Drawing,
  EllipseShape,
  GroupShape,
  Layer,
  LinearGradient,
  LineShape,
  Page,
  PathShape,
  PolygonShape,
  RadialGradient,
  Rect,
  RectShape,
  rotate,
  Stack,
  Text,
  translate,
} from "../../dist/compose.js";
import type { ComposeNode, ComposePage, PathSegment } from "../../dist/compose.js";
import { composeFileLayer } from "../../dist/wasm/compose.js";

const testLayer = composeFileLayer.pipe(
  EffectLayer.provide([NodeServices.layer, Digest.layerWebCrypto]),
);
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
  Effect.promise(() => mkdtemp(join(tmpdir(), "signature-kit-vector-test-"))),
  (path) => Effect.promise(() => rm(path, { recursive: true })),
);

const render = Effect.fn(function* (
  children: readonly ComposeNode[],
  options: Partial<Omit<ComposePage, "body">> = {},
) {
  const tmp = yield* directory;
  const file = join(tmp, "vector.pdf");
  const pdf = yield* compose(
    Document(Page(children, { size: [200, 200], margins: 0, ...options })),
  );
  expect(
    yield* compose(Document(Page(children, { size: [200, 200], margins: 0, ...options }))),
  ).toEqual(pdf);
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
    return [ppm[at] ?? -1, ppm[at + 1] ?? -1, ppm[at + 2] ?? -1];
  };
  return { pdf, pixel, file };
});

const near = (actual: readonly number[], expected: readonly number[], tolerance = 6) => {
  for (const [index, value] of expected.entries())
    expect(
      Math.abs((actual[index] ?? -99) - value),
      `${actual.join(",")} vs ${expected.join(",")}`,
    ).toBeLessThanOrEqual(tolerance);
};
const canvas = { width: 200, height: 200 };
const white = [255, 255, 255];

layer(testLayer)((it) => {
  it.effect.skipIf(!available)("fills rectangles, rounded corners, ellipses and polygons", () =>
    Effect.gen(function* () {
      const { pixel } = yield* render([
        Drawing(
          [
            RectShape([10, 10], [60, 40], { fill: "#ff0000" }),
            RectShape([100, 10], [80, 80], { fill: "#0000ff" }, 30),
            EllipseShape([50, 140], [40, 20], { fill: "#00aa00" }),
            PolygonShape(
              [
                [120, 190],
                [180, 190],
                [150, 120],
              ],
              { fill: "#000000" },
            ),
          ],
          canvas,
        ),
      ]);
      near(pixel(40, 30), [255, 0, 0]);
      near(pixel(75, 30), white);
      near(pixel(140, 50), [0, 0, 255]);
      near(pixel(103, 13), white);
      near(pixel(50, 140), [0, 170, 0]);
      near(pixel(85, 158), white);
      near(pixel(150, 170), [0, 0, 0]);
      near(pixel(124, 130), white);
    }),
  );

  it.effect.skipIf(!available)("strokes with width, caps, joins and dashes", () =>
    Effect.gen(function* () {
      const { pixel, file } = yield* render([
        Drawing(
          [
            LineShape([20, 30], [180, 30], { stroke: "#000000", strokeWidth: 10, dash: [20, 20] }),
            LineShape([40, 80], [160, 80], {
              stroke: "#ff0000",
              strokeWidth: 20,
              lineCap: "round",
            }),
            PathShape(
              [
                { kind: "move", to: [40, 180] },
                { kind: "line", to: [100, 120] },
                { kind: "line", to: [160, 180] },
              ],
              { stroke: "#0000ff", strokeWidth: 12, lineJoin: "round" },
            ),
          ],
          canvas,
        ),
      ]);
      near(pixel(30, 30), [0, 0, 0]);
      near(pixel(50, 30), white);
      near(pixel(70, 30), [0, 0, 0]);
      near(pixel(30, 37), white);
      near(pixel(34, 80), [255, 0, 0]);
      near(pixel(27, 80), white);
      near(pixel(100, 118), [0, 0, 255]);
      near(pixel(100, 150), white);
      const pages = yield* program("qpdf", ["--show-pages", file]);
      const object = /content:\n\s+(\d+) \d+ R/.exec(pages)?.[1];
      const content = yield* program("qpdf", [
        `--show-object=${object}`,
        "--filtered-stream-data",
        file,
      ]);
      expect(content).toContain("10 w 0 J 0 j 10 M [20 20 ] 0 d");
      expect(content).toContain("20 w 1 J 0 j 10 M [] 0 d");
    }),
  );

  it.effect.skipIf(!available)("paints linear and radial gradients as native shadings", () =>
    Effect.gen(function* () {
      const { pixel, pdf } = yield* render([
        Drawing(
          [
            RectShape([0, 0], [200, 60], {
              fill: LinearGradient(
                [0, 0],
                [1, 0],
                [
                  { offset: 0, color: "#ff0000" },
                  { offset: 1, color: "#0000ff" },
                ],
              ),
            }),
            RectShape([0, 70], [200, 60], {
              fill: LinearGradient(
                [0, 70],
                [0, 130],
                [
                  { offset: 0, color: "#000000" },
                  { offset: 0.5, color: "#000000" },
                  { offset: 0.5, color: "#ffffff" },
                  { offset: 1, color: "#ffffff" },
                ],
                { units: "user" },
              ),
            }),
            EllipseShape([100, 165], 30, {
              fill: RadialGradient([0.5, 0.5], 0.5, [
                { offset: 0, color: "#ffffff" },
                { offset: 1, color: "#000000" },
              ]),
            }),
          ],
          canvas,
        ),
      ]);
      near(pixel(2, 30), [252, 0, 3], 8);
      near(pixel(100, 30), [127, 0, 128], 8);
      near(pixel(197, 30), [3, 0, 252], 8);
      near(pixel(100, 85), [0, 0, 0]);
      near(pixel(100, 115), white);
      near(pixel(100, 165), white, 12);
      near(pixel(128, 165), [16, 16, 16], 20);
      const text = Buffer.from(pdf).toString("latin1");
      expect(text).toContain("/ShadingType 2");
      expect(text).toContain("/ShadingType 3");
      expect(text).toContain("/PatternType 2");
      expect(text).toContain("/FunctionType 3");
      expect(text).not.toContain("/Subtype /Image");
    }),
  );

  it.effect.skipIf(!available)("applies fill, stroke, group and node opacity", () =>
    Effect.gen(function* () {
      const { pixel } = yield* render([
        Drawing(
          [
            RectShape([0, 0], [50, 50], { fill: "#000000", fillOpacity: 0.5 }),
            GroupShape([RectShape([50, 0], [50, 50], { fill: "#000000", fillOpacity: 0.5 })], {
              opacity: 0.5,
            }),
            LineShape([100, 25], [200, 25], {
              stroke: "#000000",
              strokeWidth: 30,
              strokeOpacity: 0.2,
            }),
            RectShape([0, 60], [50, 50], { fill: "#000000" }),
          ],
          canvas,
        ),
        Drawing([RectShape([0, 0], [50, 50], { fill: "#000000" })], {
          ...canvas,
          height: 50,
          margin: [-80, 0, 0, 100],
          opacity: 0.4,
        }),
      ]);
      near(pixel(25, 25), [128, 128, 128]);
      near(pixel(75, 25), [191, 191, 191]);
      near(pixel(150, 25), [204, 204, 204]);
      near(pixel(25, 85), [0, 0, 0]);
      near(pixel(125, 145), [153, 153, 153]);
    }),
  );

  it.effect.skipIf(!available)("fades a gradient to transparent through a soft mask", () =>
    Effect.gen(function* () {
      const { pixel, pdf } = yield* render([
        Layer(
          [
            Rect({ background: "#00ff00", height: 200 }),
            Drawing(
              [
                RectShape([0, 0], [200, 200], {
                  fill: LinearGradient(
                    [0, 0],
                    [1, 0],
                    [
                      { offset: 0, color: "#000000", opacity: 1 },
                      { offset: 1, color: "#000000", opacity: 0 },
                    ],
                  ),
                }),
              ],
              canvas,
            ),
          ],
          { height: 200 },
        ),
      ]);
      near(pixel(2, 100), [0, 3, 0], 8);
      near(pixel(100, 100), [0, 128, 0], 8);
      near(pixel(197, 100), [0, 252, 0], 8);
      expect(Buffer.from(pdf).toString("latin1")).toContain("/S /Luminosity");
    }),
  );

  it.effect.skipIf(!available)("clips drawings and layout children to a shape", () =>
    Effect.gen(function* () {
      const circle: readonly PathSegment[] = [
        { kind: "move", to: [100, 50] },
        { kind: "arc", radius: 50, to: [0, 50], sweep: true },
        { kind: "arc", radius: 50, to: [100, 50], sweep: true },
        { kind: "close" },
      ];
      const { pixel } = yield* render([
        Drawing(
          [
            GroupShape([RectShape([0, 0], [100, 100], { fill: "#ff0000" })], {
              clip: { segments: circle },
            }),
          ],
          { width: 200, height: 100 },
        ),
        Clip([Rect({ background: "#0000ff", height: 100 })], { width: 100, height: 100 }, circle),
        Clip([Rect({ background: "#000000", height: 100 })], {
          width: 80,
          height: 80,
          margin: [-90, 0, 0, 110],
          borderRadius: 40,
        }),
      ]);
      near(pixel(50, 50), [255, 0, 0]);
      near(pixel(4, 4), white);
      near(pixel(96, 96), white);
      near(pixel(50, 150), [0, 0, 255]);
      near(pixel(4, 104), white);
      near(pixel(150, 150), [0, 0, 0]);
      near(pixel(113, 113), white);
      near(pixel(150, 195), white);
    }),
  );

  it.effect.skipIf(!available)("converts arcs and quadratic curves to cubic segments", () =>
    Effect.gen(function* () {
      const { pixel } = yield* render([
        Drawing(
          [
            PathShape(
              [
                { kind: "move", to: [20, 100] },
                { kind: "arc", radius: [80, 40], to: [180, 100], sweep: true },
                { kind: "close" },
              ],
              { fill: "#ff0000" },
            ),
            PathShape(
              [
                { kind: "move", to: [20, 120] },
                { kind: "quadratic", control: [100, 260], to: [180, 120] },
                { kind: "close" },
              ],
              { fill: "#0000ff" },
            ),
            PathShape(
              [
                { kind: "move", to: [10, 10] },
                { kind: "arc", radius: 20, to: [50, 10], largeArc: true, sweep: false },
                { kind: "close" },
              ],
              { fill: "#000000" },
            ),
          ],
          canvas,
        ),
      ]);
      near(pixel(100, 64), [255, 0, 0]);
      near(pixel(100, 56), white);
      near(pixel(30, 70), white);
      near(pixel(100, 185), [0, 0, 255]);
      near(pixel(100, 194), white);
      near(pixel(30, 25), [0, 0, 0]);
      near(pixel(30, 4), white);
    }),
  );

  it.effect.skipIf(!available)(
    "transforms groups and keeps gradients attached under rotation",
    () =>
      Effect.gen(function* () {
        const ramp = LinearGradient(
          [0, 0],
          [1, 0],
          [
            { offset: 0, color: "#ff0000" },
            { offset: 1, color: "#0000ff" },
          ],
        );
        const { pixel } = yield* render([
          Drawing(
            [
              GroupShape([RectShape([0, 0], [40, 20], { fill: "#000000" })], {
                transform: translate(100, 10),
              }),
              GroupShape([RectShape([0, 0], [40, 20], { fill: "#00aa00" })], {
                transform: rotate(90, [40, 60]),
              }),
              GroupShape([RectShape([0, 0], [100, 30], { fill: ramp })], {
                transform: rotate(180, [100, 45]),
              }),
            ],
            { width: 200, height: 100 },
          ),
          Box(
            [Drawing([RectShape([0, 0], [200, 60], { fill: ramp })], { width: 200, height: 60 })],
            {
              rotate: 180,
              margin: [20, 0, 0, 0],
            },
          ),
        ]);
        near(pixel(120, 20), [0, 0, 0]);
        near(pixel(90, 14), white);
        near(pixel(90, 30), [0, 170, 0]);
        near(pixel(50, 30), white);
        near(pixel(197, 75), [252, 0, 3], 8);
        near(pixel(102, 75), [5, 0, 250], 10);
        near(pixel(3, 150), [3, 0, 252], 8);
        near(pixel(196, 150), [252, 0, 3], 8);
      }),
  );

  it.effect.skipIf(!available)("scales a view box and applies the even-odd rule and blending", () =>
    Effect.gen(function* () {
      const { pixel } = yield* render([
        Drawing(
          [
            PathShape(
              [
                { kind: "move", to: [0, 0] },
                { kind: "line", to: [10, 0] },
                { kind: "line", to: [10, 10] },
                { kind: "line", to: [0, 10] },
                { kind: "close" },
                { kind: "move", to: [3, 3] },
                { kind: "line", to: [7, 3] },
                { kind: "line", to: [7, 7] },
                { kind: "line", to: [3, 7] },
                { kind: "close" },
              ],
              { fill: "#000000", fillRule: "evenodd" },
            ),
          ],
          { width: 100, height: 100 },
          { viewBox: [0, 0, 10, 10] },
        ),
        Drawing(
          [
            RectShape([0, 0], [60, 60], { fill: "#ffff00" }),
            RectShape([30, 0], [60, 60], { fill: "#00ffff", blend: "multiply" }),
          ],
          { width: 200, height: 60, margin: [20, 0, 0, 0] },
        ),
        Drawing(
          [RectShape([0, 0], [10, 10], { fill: "#ff0000" })],
          { width: 100, height: 50, margin: [-180, 0, 0, 100] },
          { viewBox: [0, 0, 10, 10], fit: "stretch" },
        ),
      ]);
      near(pixel(10, 10), [0, 0, 0]);
      near(pixel(50, 50), white);
      near(pixel(90, 90), [0, 0, 0]);
      near(pixel(15, 150), [255, 255, 0]);
      near(pixel(45, 150), [0, 255, 0]);
      near(pixel(75, 150), [0, 255, 255]);
      near(pixel(102, 2), [255, 0, 0]);
      near(pixel(197, 47), [255, 0, 0]);
      near(pixel(150, 55), white);
    }),
  );

  it.effect.skipIf(!available)(
    "stacks layers behind the content on every page or only the first",
    () =>
      Effect.gen(function* () {
        const mark = (color: string, left: number) =>
          Layer(
            [
              Drawing([EllipseShape([20, 20], 20, { fill: color })], {
                width: 40,
                height: 40,
                margin: [150, 0, 0, left],
              }),
              Rect({ background: color, width: 200, height: 6 }),
            ],
            { height: "100%" },
          );
        const tmp = yield* directory;
        const file = join(tmp, "layers.pdf");
        const pdf = yield* compose(
          Document(
            Page(
              [
                Text("Primeira", { fontSize: 20 }),
                { kind: "pageBreak", style: {} },
                Stack([Text("Segunda", { fontSize: 20 })]),
              ],
              {
                size: [200, 200],
                margins: 20,
                background: mark("#0000ff", 150),
                firstPage: { background: mark("#ff0000", 10) },
              },
            ),
          ),
        );
        yield* Effect.promise(() => writeFile(file, pdf));
        yield* program("qpdf", ["--check", file]);
        yield* program("pdftoppm", ["-r", "72", "-aa", "no", file, join(tmp, "page")]);
        const pixels = Effect.fn(function* (page: number) {
          const ppm = yield* Effect.promise(() => readFile(join(tmp, `page-${page}.ppm`)));
          const offset = /^P6\s+\d+\s+\d+\s+255\s/.exec(ppm.subarray(0, 32).toString("latin1"))?.[0]
            .length;
          if (offset === undefined) return expect.fail("pdftoppm did not write a binary PPM");
          return (x: number, y: number) => {
            const at = offset + (y * 200 + x) * 3;
            return [ppm[at] ?? -1, ppm[at + 1] ?? -1, ppm[at + 2] ?? -1];
          };
        });
        const first = yield* pixels(1);
        const second = yield* pixels(2);
        near(first(30, 170), [255, 0, 0]);
        near(first(170, 170), white);
        near(first(100, 3), [255, 0, 0]);
        near(second(170, 170), [0, 0, 255]);
        near(second(30, 170), white);
        near(second(100, 3), [0, 0, 255]);
      }),
  );

  it.effect("rejects malformed vector input at the schema boundary", () =>
    Effect.gen(function* () {
      const invalid = (node: ComposeNode) =>
        compose(Document(Page([node]))).pipe(
          Effect.flip,
          Effect.map((error) => error.code),
        );
      expect(
        yield* invalid(
          Drawing([
            RectShape([0, 0], [10, 10], {
              fill: LinearGradient([0, 0], [1, 0], [{ offset: 0, color: "#000000" }]),
            }),
          ]),
        ),
      ).toBe("invalidDocument");
      expect(yield* invalid(Drawing([RectShape([0, 0], [-1, 10], { fill: "#000000" })]))).toBe(
        "invalidDocument",
      );
      expect(
        yield* invalid(Drawing([EllipseShape([0, 0], 4, { fill: "#000000", fillOpacity: 2 })])),
      ).toBe("invalidDocument");
      expect(
        yield* invalid(
          Drawing([LineShape([0, 0], [Number.POSITIVE_INFINITY, 0], { stroke: "#000000" })]),
        ),
      ).toBe("invalidDocument");
    }),
  );
});
