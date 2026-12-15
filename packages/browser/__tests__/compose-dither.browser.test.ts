import { expect, it } from "vitest";
import { Effect } from "effect";
import { Dither, Document, Layer, Page, Rect } from "@signature-kit/engine/compose";
import type { ComposeNode, DitherArt } from "@signature-kit/engine/compose";
import { LocalClient, localClientLayer } from "../src/client.js";
import { paintPage } from "../src/viewer.js";

const worker = () => new Worker(new URL("../src/worker.ts", import.meta.url), { type: "module" });
const flat = (art: Partial<DitherArt>, top: number): ComposeNode =>
  Dither(
    { source: { kind: "linear", angle: 0 }, palette: ["#0b5275", "#ffffff"], cell: 5, ...art },
    { width: 200, height: 40, margin: [top, 0, 0, 0] },
  );
const document = Document(
  Page(
    [
      Layer(
        [
          Rect({ background: "#00ff00", height: 200 }),
          flat({ brightness: -1 }, 0),
          flat({ brightness: -1, knockout: true, palette: ["#ff0000", "#ffffff"] }, 40),
          flat({ brightness: 1, knockout: true }, 80),
          flat({ palette: ["#000000", "#0b5275", "#f66013", "#ffffff"], knockout: true }, 120),
          flat({ method: "bayer4", fade: { angle: 0, from: 0.45, to: 0.55 } }, 160),
        ],
        { height: 200 },
      ),
    ],
    { size: [200, 200], margins: 0 },
  ),
);

it("renders indexed, stencil and colour-keyed dithers in the local viewer", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const client = yield* LocalClient;
      const revision = yield* client.composeDocument({ document });
      const canvas = new OffscreenCanvas(1, 1);
      yield* paintPage(canvas, { handle: revision.handle, pageIndex: 0, scale: 1 });
      const context = canvas.getContext("2d");
      if (context === null) return expect.fail("No 2D context");
      const near = (x: number, y: number, expected: readonly number[]) => {
        const actual = Array.from(context.getImageData(x, y, 1, 1).data.slice(0, 3));
        for (const [index, value] of expected.entries())
          expect(
            Math.abs((actual[index] ?? -99) - value),
            `(${x}, ${y}) ${actual.join(",")} vs ${expected.join(",")}`,
          ).toBeLessThanOrEqual(14);
      };
      near(100, 20, [11, 82, 117]);
      near(100, 60, [255, 0, 0]);
      near(100, 100, [0, 255, 0]);
      near(2, 140, [0, 0, 0]);
      near(197, 140, [0, 255, 0]);
      near(2, 180, [11, 82, 117]);
      near(190, 180, [255, 255, 255]);
      yield* client.releaseDocument(revision.handle);
    }).pipe(Effect.scoped, Effect.provide(localClientLayer(worker))),
  );
}, 15000);
