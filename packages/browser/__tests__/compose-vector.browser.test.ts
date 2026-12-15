import { expect, it } from "vitest";
import { Effect } from "effect";
import {
  Clip,
  Document,
  Drawing,
  EllipseShape,
  GroupShape,
  Layer,
  LinearGradient,
  LineShape,
  Page,
  RadialGradient,
  Rect,
  RectShape,
  rotate,
} from "@signature-kit/engine/compose";
import { LocalClient, localClientLayer } from "../src/client.js";
import { paintPage } from "../src/viewer.js";

const worker = () => new Worker(new URL("../src/worker.ts", import.meta.url), { type: "module" });
const ramp = LinearGradient(
  [0, 0],
  [1, 0],
  [
    { offset: 0, color: "#ff0000" },
    { offset: 1, color: "#0000ff" },
  ],
);
const document = Document(
  Page(
    [
      Drawing(
        [
          RectShape([0, 0], [200, 40], { fill: ramp }),
          EllipseShape([30, 70], 20, {
            fill: RadialGradient([0.5, 0.5], 0.5, [
              { offset: 0, color: "#ffffff" },
              { offset: 1, color: "#000000" },
            ]),
          }),
          RectShape([60, 50], [40, 40], { fill: "#000000", fillOpacity: 0.5 }, 8),
          LineShape([110, 70], [190, 70], { stroke: "#00aa00", strokeWidth: 12, dash: [20, 20] }),
          GroupShape([RectShape([0, 0], [200, 30], { fill: ramp })], {
            transform: rotate(180, [100, 65]),
            clip: {
              segments: [
                { kind: "move", to: [0, 0] },
                { kind: "line", to: [100, 0] },
                { kind: "line", to: [100, 30] },
                { kind: "line", to: [0, 30] },
                { kind: "close" },
              ],
            },
          }),
        ],
        { width: 200, height: 130 },
      ),
      Layer(
        [
          Rect({ background: "#00ff00", height: 70 }),
          Clip([Rect({ background: "#0000ff", height: 60 })], {
            width: 60,
            height: 60,
            margin: [5, 0, 0, 120],
            borderRadius: 30,
          }),
        ],
        { height: 70 },
      ),
    ],
    { size: [200, 200], margins: 0 },
  ),
);

it("renders vector drawings in the local viewer", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const client = yield* LocalClient;
      const revision = yield* client.composeDocument({ document });
      const canvas = new OffscreenCanvas(1, 1);
      yield* paintPage(canvas, { handle: revision.handle, pageIndex: 0, scale: 1 });
      const context = canvas.getContext("2d");
      if (context === null) return expect.fail("No 2D context");
      const pixel = (x: number, y: number) =>
        Array.from(context.getImageData(x, y, 1, 1).data.slice(0, 3));
      const near = (x: number, y: number, expected: readonly number[], tolerance = 14) => {
        const actual = pixel(x, y);
        for (const [index, value] of expected.entries())
          expect(
            Math.abs((actual[index] ?? -99) - value),
            `(${x}, ${y}) ${actual.join(",")} vs ${expected.join(",")}`,
          ).toBeLessThanOrEqual(tolerance);
      };
      near(3, 20, [251, 0, 4]);
      near(100, 20, [127, 0, 128]);
      near(196, 20, [5, 0, 250]);
      near(30, 70, [255, 255, 255], 24);
      near(47, 70, [38, 38, 38], 40);
      near(80, 70, [128, 128, 128]);
      near(61, 51, [255, 255, 255]);
      near(120, 70, [0, 170, 0]);
      near(140, 70, [255, 255, 255]);
      near(197, 115, [251, 0, 4]);
      near(104, 115, [130, 0, 125], 20);
      near(50, 115, [255, 255, 255]);
      near(60, 165, [0, 255, 0]);
      near(150, 165, [0, 0, 255]);
      near(123, 137, [0, 255, 0]);
      yield* client.releaseDocument(revision.handle);
    }).pipe(Effect.scoped, Effect.provide(localClientLayer(worker))),
  );
}, 15000);
