import { describe, expect, it } from "@effect/vitest";
import { Arbitrary, Effect, Schema } from "effect";
import { numbers } from "../../../../tooling/formal/arith.js";
import {
  PlacementBox,
  PlacementHandle,
  PlacementPage,
  clampPlacement,
  defaultSafeMargin,
  fromVisible,
  pageSize,
  pdfToViewer,
  resizePlacement,
  toVisible,
  viewerToPdf,
} from "../../src/placement.js";
import { displayListViewport } from "../../src/wasm/display-list.js";
import { placementModel, quarterTurnOf } from "./placement-model.js";

const exact = placementModel(numbers);

const sameBox = (actual: ReadonlyArray<number>, expected: ReadonlyArray<number>) =>
  actual.length === expected.length &&
  actual.every((value, index) => Object.is(value, expected[index]));

const PageSample = Schema.Struct({
  page: PlacementPage,
  box: PlacementBox,
  other: PlacementBox,
  zoom: Schema.Finite.check(Schema.isBetween({ minimum: 0.05, maximum: 64 })),
  margin: Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 200 })),
  minWidth: Schema.Finite.check(Schema.isBetween({ minimum: 1, maximum: 200 })),
  handle: PlacementHandle,
  dx: Schema.Finite.check(Schema.isBetween({ minimum: -500, maximum: 500 })),
  dy: Schema.Finite.check(Schema.isBetween({ minimum: -500, maximum: 500 })),
});

const conforms = (sample: typeof PageSample.Type) => {
  const { page, box, zoom, margin, minWidth, handle, dx, dy } = sample;
  const turn = quarterTurnOf(page.rotate);
  const crop = page.cropBox;
  const scale = zoom * (page.userUnit ?? 1);
  const size = exact.pageSize(turn, crop);
  const scaled = pageSize(page, { includeUserUnit: true });
  const viewer = exact.pdfToViewer(turn, crop, scale, box);
  const transform = exact.displayTransform(turn, exact.normalize(crop), scale);
  const list = {
    pageIndex: 0,
    view: exact.normalize(crop),
    rotate: page.rotate,
    scale,
    ops: new Uint8Array(),
    blobs: [],
  };
  return (
    Object.is(pageSize(page).width, size.width) &&
    Object.is(pageSize(page).height, size.height) &&
    Object.is(scaled.width, size.width * (page.userUnit ?? 1)) &&
    Object.is(scaled.height, size.height * (page.userUnit ?? 1)) &&
    sameBox(toVisible(page, box), exact.toVisible(turn, crop, box)) &&
    sameBox(fromVisible(page, box), exact.fromVisible(turn, crop, box)) &&
    sameBox(Object.values(pdfToViewer(page, { zoom }, box)), [
      viewer.x,
      viewer.y,
      viewer.width,
      viewer.height,
    ]) &&
    sameBox(
      viewerToPdf(
        page,
        { zoom },
        { x: box[0], y: box[1], width: Math.abs(box[2]), height: Math.abs(box[3]) },
      ),
      exact.viewerToPdf(turn, crop, scale, {
        x: box[0],
        y: box[1],
        width: Math.abs(box[2]),
        height: Math.abs(box[3]),
      }),
    ) &&
    sameBox(
      clampPlacement(page, { page: 0, rect: box }, { safeMargin: margin }).rect,
      exact.clamp(turn, crop, box, margin),
    ) &&
    sameBox(
      resizePlacement(
        page,
        { page: 0, rect: box },
        { handle, dx, dy },
        { safeMargin: margin, minWidth },
      ).rect,
      exact.resize(turn, crop, box, { handle, dx, dy }, margin, minWidth),
    ) &&
    sameBox(displayListViewport(list).transform, transform)
  );
};

describe("placement model conformance with the production functions", () => {
  it.effect("matches bit for bit on Schema-generated pages, boxes and viewports", () =>
    Effect.gen(function* () {
      const result = yield* Arbitrary.checkEffect(Arbitrary.schema(PageSample), conforms, {
        runs: 4000,
        seed: 20_261_208,
      });
      expect(Arbitrary.formatCheckFailure(result)).toBeUndefined();
    }),
  );

  it.effect("uses the default safe margin when none is given", () =>
    Effect.sync(() => {
      const page: PlacementPage = {
        pageIndex: 0,
        rotate: 90,
        cropBox: [23, 31, 571, 761],
        mediaBox: [13, 21, 581, 771],
      };
      const box: readonly [number, number, number, number] = [-50, -50, 900, 900];
      expect(clampPlacement(page, { page: 0, rect: box }).rect).toEqual(
        exact.clamp(90, page.cropBox, box, defaultSafeMargin),
      );
    }),
  );
});
