import { describe, expect, it } from "@effect/vitest";
import { Arbitrary, Effect, Schema } from "effect";
import { numbers, prove, reals, witness } from "../../../../tooling/formal/arith.js";
import type { Real, Truth, Verdict, Z3 } from "../../../../tooling/formal/arith.js";
import { z3Context } from "../../../../tooling/formal/z3.js";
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
import type { PlacementPage as Page } from "../../src/placement.js";
import { displayListViewport } from "../../src/wasm/display-list.js";
import { placementModel, quarterTurnCatalog, quarterTurnOf } from "./placement-model.js";
import type { Box, Handle, QuarterTurn } from "./placement-model.js";

const exact = placementModel(numbers);

const realBox = (z3: Z3, prefix: string): Box<Real> => [
  z3.Real.const(`${prefix}x0`),
  z3.Real.const(`${prefix}y0`),
  z3.Real.const(`${prefix}x1`),
  z3.Real.const(`${prefix}y1`),
];

const named = (entries: Readonly<Record<string, Box<Real> | Real>>) =>
  Object.fromEntries(
    Object.entries(entries).flatMap(([name, value]) =>
      Array.isArray(value)
        ? value.map((term, index) => [`${name}[${index}]`, term])
        : [[name, value]],
    ),
  );

const expectProved = (verdict: Verdict, label: string) =>
  expect(verdict, `${label}: ${JSON.stringify(verdict)}`).toEqual({ _tag: "proved" });

const setup = (z3: Z3) => {
  const A = reals(z3);
  const R = placementModel(A);
  const media = realBox(z3, "media");
  const crop = realBox(z3, "crop");
  const box = realBox(z3, "box");
  const cropInMedia = R.contains(R.normalize(media), R.normalize(crop));
  return { A, R, media, crop, box, cropInMedia };
};

const pageWith = (turn: number, crop: readonly [number, number, number, number]): Page => ({
  pageIndex: 0,
  mediaBox: [crop[0] - 10, crop[1] - 10, crop[2] + 10, crop[3] + 10],
  cropBox: crop,
  rotate: turn,
});

const close = (actual: number, expected: number) =>
  Math.abs(actual - expected) <= 1e-6 * Math.max(1, Math.abs(expected));

const closeBox = (actual: ReadonlyArray<number>, expected: ReadonlyArray<number>) =>
  actual.length === expected.length &&
  actual.every((value, index) => close(value, expected[index] ?? Number.NaN));

const sameBox = (actual: ReadonlyArray<number>, expected: ReadonlyArray<number>) =>
  actual.length === expected.length &&
  actual.every((value, index) => Object.is(value, expected[index]));

const tupleOf = (values: Readonly<Record<string, number>>, name: string) =>
  [
    values[`${name}[0]`] ?? Number.NaN,
    values[`${name}[1]`] ?? Number.NaN,
    values[`${name}[2]`] ?? Number.NaN,
    values[`${name}[3]`] ?? Number.NaN,
  ] satisfies [number, number, number, number];

describe("placement geometry (Z3 over the reals)", () => {
  it.effect.each(quarterTurnCatalog)(
    "viewer and PDF coordinates are a bijection with exact round trip on /Rotate %s",
    (turn) =>
      Effect.gen(function* () {
        const z3 = yield* z3Context;
        const { A, R, media, crop, box, cropInMedia } = setup(z3);
        const zoom = z3.Real.const("zoom");
        const unit = z3.Real.const("userUnit");
        const scale = A.mul(zoom, unit);
        const rect = {
          x: z3.Real.const("x"),
          y: z3.Real.const("y"),
          width: z3.Real.const("w"),
          height: z3.Real.const("h"),
        };
        const terms = named({ media, crop, box, zoom, userUnit: unit, ...rect });
        const positive = [A.lt(A.num(0), zoom), A.lt(A.num(0), unit)];
        expectProved(
          yield* prove(
            z3,
            terms,
            [cropInMedia],
            R.boxEquals(R.fromVisible(turn, crop, R.toVisible(turn, crop, box)), R.normalize(box)),
          ),
          "fromVisible ∘ toVisible = normalize",
        );
        expectProved(
          yield* prove(
            z3,
            terms,
            [cropInMedia],
            R.boxEquals(R.toVisible(turn, crop, R.fromVisible(turn, crop, box)), R.normalize(box)),
          ),
          "toVisible ∘ fromVisible = normalize",
        );
        expectProved(
          yield* prove(
            z3,
            terms,
            [cropInMedia, ...positive],
            R.boxEquals(
              R.viewerToPdf(turn, crop, scale, R.pdfToViewer(turn, crop, scale, box)),
              R.normalize(box),
            ),
          ),
          "viewerToPdf ∘ pdfToViewer = normalize",
        );
        const back = R.pdfToViewer(turn, crop, scale, R.viewerToPdf(turn, crop, scale, rect));
        expectProved(
          yield* prove(
            z3,
            terms,
            [cropInMedia, ...positive, A.le(A.num(0), rect.width), A.le(A.num(0), rect.height)],
            A.and(
              A.eq(back.x, rect.x),
              A.eq(back.y, rect.y),
              A.eq(back.width, rect.width),
              A.eq(back.height, rect.height),
            ),
          ),
          "pdfToViewer ∘ viewerToPdf = id",
        );
        const size = R.pageSize(turn, crop);
        expectProved(
          yield* prove(
            z3,
            terms,
            [cropInMedia],
            R.boxEquals(
              R.toVisible(turn, crop, crop),
              R.box(A.num(0), A.num(0), size.width, size.height),
            ),
          ),
          "the CropBox is exactly the visible page",
        );
      }).pipe(Effect.scoped),
  );

  it.effect.each(quarterTurnCatalog)(
    "the viewer paint transform and the placement mapping agree on /Rotate %s",
    (turn) =>
      Effect.gen(function* () {
        const z3 = yield* z3Context;
        const { A, R, media, crop, cropInMedia } = setup(z3);
        const scale = z3.Real.const("scale");
        const px = z3.Real.const("px");
        const py = z3.Real.const("py");
        const [a, b, c, d, e, f] = R.displayTransform(turn, R.normalize(crop), scale);
        const [vx, vy] = R.toVisible(turn, crop, R.box(px, py, px, py));
        expectProved(
          yield* prove(
            z3,
            named({ media, crop, scale, px, py }),
            [cropInMedia, A.lt(A.num(0), scale)],
            A.and(
              A.eq(A.add(A.add(A.mul(a, px), A.mul(c, py)), e), A.mul(vx, scale)),
              A.eq(A.add(A.add(A.mul(b, px), A.mul(d, py)), f), A.mul(vy, scale)),
            ),
          ),
          "displayListViewport.transform = scale · toVisible",
        );
      }).pipe(Effect.scoped),
  );

  it.effect.each(quarterTurnCatalog)(
    "clampPlacement keeps a positive rectangle inside the safe area on /Rotate %s",
    (turn) =>
      Effect.gen(function* () {
        const z3 = yield* z3Context;
        const { A, R, media, crop, box, cropInMedia } = setup(z3);
        const margin = z3.Real.const("margin");
        const [cx0, cy0, cx1, cy1] = crop;
        const terms = named({ media, crop, box, margin });
        const page = [cropInMedia, A.lt(cx0, cx1), A.lt(cy0, cy1), A.le(A.num(0), margin)];
        const area = R.safeArea(turn, crop, margin);
        const size = R.pageSize(turn, crop);
        const clamped = R.clampVisible(turn, crop, box, margin);
        expectProved(
          yield* prove(
            z3,
            terms,
            page,
            A.and(
              R.contains(R.box(A.num(0), A.num(0), size.width, size.height), area),
              A.lt(area[0], area[2]),
              A.lt(area[1], area[3]),
            ),
          ),
          "the safe area is a non-empty part of the visible page",
        );
        expectProved(
          yield* prove(
            z3,
            terms,
            page,
            A.and(
              R.contains(area, clamped),
              A.lt(clamped[0], clamped[2]),
              A.lt(clamped[1], clamped[3]),
            ),
          ),
          "clamped ⊆ safe area and non-empty",
        );
        const visible = R.toVisible(turn, crop, box);
        expectProved(
          yield* prove(
            z3,
            terms,
            [
              ...page,
              R.contains(area, visible),
              A.lt(visible[0], visible[2]),
              A.lt(visible[1], visible[3]),
            ],
            R.boxEquals(clamped, visible),
          ),
          "a rectangle already in the safe area is unchanged",
        );
        expectProved(
          yield* prove(
            z3,
            terms,
            page,
            R.boxEquals(R.toVisible(turn, crop, R.clamp(turn, crop, box, margin)), clamped),
          ),
          "the PDF rectangle and its visible clamp agree",
        );
      }).pipe(Effect.scoped),
  );

  const resizeCases = quarterTurnCatalog.flatMap((turn) =>
    PlacementHandle.literals.map((handle): readonly [QuarterTurn, Handle] => [turn, handle]),
  );

  it.effect.each(resizeCases)(
    "resizePlacement on /Rotate %s from %s keeps the opposite corner, the aspect ratio and the safe area",
    ([turn, handle]) =>
      Effect.gen(function* () {
        const z3 = yield* z3Context;
        const { A, R, media, crop, box, cropInMedia } = setup(z3);
        const margin = z3.Real.const("margin");
        const minWidth = z3.Real.const("minWidth");
        const aspect = z3.Real.const("aspect");
        const target = z3.Real.const("target");
        const dx = z3.Real.const("dx");
        const dy = z3.Real.const("dy");
        const [cx0, cy0, cx1, cy1] = crop;
        const visible = R.toVisible(turn, crop, box);
        const area = R.safeArea(turn, crop, margin);
        const frame = R.resizeFrame(
          turn,
          crop,
          box,
          { handle, dx, dy },
          margin,
          minWidth,
          aspect,
          target,
        );
        const right = handle === "topRight" || handle === "bottomRight";
        const bottom = handle === "bottomLeft" || handle === "bottomRight";
        expectProved(
          yield* prove(
            z3,
            named({ media, crop, box, margin, minWidth, aspect, target, dx, dy }),
            [
              cropInMedia,
              A.lt(cx0, cx1),
              A.lt(cy0, cy1),
              A.le(A.num(0), margin),
              A.lt(A.num(0), minWidth),
              A.lt(A.num(0), aspect),
              A.lt(A.num(1e-6), A.sub(visible[2], visible[0])),
              A.lt(A.num(1e-6), A.sub(visible[3], visible[1])),
              R.contains(area, visible),
            ],
            A.and(
              R.contains(area, frame),
              A.lt(frame[0], frame[2]),
              A.lt(frame[1], frame[3]),
              A.eq(right ? frame[0] : frame[2], right ? visible[0] : visible[2]),
              A.eq(bottom ? frame[1] : frame[3], bottom ? visible[1] : visible[3]),
              A.eq(A.sub(frame[2], frame[0]), A.mul(A.sub(frame[3], frame[1]), aspect)),
            ),
          ),
          `resize ${handle}`,
        );
      }).pipe(Effect.scoped),
  );

  it.effect(
    "TypeScript quarterTurns equals the Rust appearance_frame rotation for every i32 /Rotate",
    () =>
      Effect.gen(function* () {
        const z3 = yield* z3Context;
        const rotate = z3.Int.const("rotate");
        const n360 = z3.Int.val(360);
        const truncRem = (value: typeof rotate, by: typeof n360) =>
          z3.If(value.ge(0), value.mod(by), value.neg().mod(by).neg());
        const degrees = truncRem(truncRem(rotate, n360).add(n360), n360);
        const typescript = z3.If(truncRem(degrees, z3.Int.val(90)).eq(0), degrees, z3.Int.val(0));
        const euclid = rotate.mod(n360);
        const rust = z3.If(
          z3.Or(euclid.eq(90), euclid.eq(180), euclid.eq(270)),
          euclid,
          z3.Int.val(0),
        );
        const solver = new z3.Solver();
        solver.add(
          rotate.ge(-(2 ** 31)),
          rotate.le(2 ** 31 - 1),
          z3.Or(
            z3.Not(typescript.eq(rust)),
            z3.Not(z3.Or(...quarterTurnCatalog.map((turn) => typescript.eq(turn)))),
          ),
        );
        expect(yield* Effect.promise(() => solver.check())).toBe("unsat");
      }).pipe(Effect.scoped),
  );
});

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
      const page = pageWith(90, [23, 31, 571, 761]);
      const box: readonly [number, number, number, number] = [-50, -50, 900, 900];
      expect(clampPlacement(page, { page: 0, rect: box }).rect).toEqual(
        exact.clamp(90, page.cropBox, box, defaultSafeMargin),
      );
    }),
  );

  it.effect.each(quarterTurnCatalog)(
    "Z3 witnesses for /Rotate %s satisfy the proved claims on the production functions",
    (turn) =>
      Effect.gen(function* () {
        const z3 = yield* z3Context;
        const { A, media, crop, box, cropInMedia } = setup(z3);
        const margin = z3.Real.const("margin");
        const terms = named({ media, crop, box, margin });
        const [cx0, cy0, cx1, cy1] = crop;
        const shapes: ReadonlyArray<ReadonlyArray<Truth>> = [
          [A.lt(box[2], box[0]), A.lt(box[3], box[1])],
          [A.lt(cx1, cx0), A.lt(box[0], cx0)],
          [A.lt(box[2], box[0]), A.lt(A.num(300), A.sub(box[0], box[2]))],
          [A.lt(A.num(40), margin), A.lt(A.sub(cx1, cx0), A.num(100))],
        ];
        for (const shape of shapes) {
          const values = yield* witness(z3, terms, [
            cropInMedia,
            A.lt(A.num(1), A.sub(A.max(cx0, cx1), A.min(cx0, cx1))),
            A.lt(A.num(1), A.sub(A.max(cy0, cy1), A.min(cy0, cy1))),
            A.le(A.num(0), margin),
            ...shape,
          ]);
          expect(values).toBeDefined();
          if (values === undefined) continue;
          const page = pageWith(turn, tupleOf(values, "crop"));
          const rect = tupleOf(values, "box");
          const marginValue = values["margin"] ?? 0;
          expect(closeBox(fromVisible(page, toVisible(page, rect)), exact.normalize(rect))).toBe(
            true,
          );
          const clamped = toVisible(
            page,
            clampPlacement(page, { page: 0, rect }, { safeMargin: marginValue }).rect,
          );
          const area = exact.safeArea(turn, page.cropBox, marginValue);
          expect(clamped[0]).toBeGreaterThanOrEqual(area[0] - 1e-6);
          expect(clamped[1]).toBeGreaterThanOrEqual(area[1] - 1e-6);
          expect(clamped[2]).toBeLessThanOrEqual(area[2] + 1e-6);
          expect(clamped[3]).toBeLessThanOrEqual(area[3] + 1e-6);
          expect(clamped[2] - clamped[0]).toBeGreaterThan(0);
          expect(clamped[3] - clamped[1]).toBeGreaterThan(0);
        }
      }).pipe(Effect.scoped),
  );
});
