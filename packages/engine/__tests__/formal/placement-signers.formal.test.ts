import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { numbers, prove, reals } from "../../../../tooling/formal/arith.js";
import { z3Context } from "../../../../tooling/formal/z3.js";
import {
  PlacementCorner,
  defaultSafeMargin,
  fromVisible,
  pageSize,
  rubricPlacementsFor,
  stampSize,
  suggestSignerPlacements,
  toVisible,
} from "../../src/placement.js";
import type {
  PlacementContext,
  PlacementPage,
  PlacementSize,
  PlacementSuggestion,
  PlacementZone,
} from "../../src/placement.js";
import { placementModel, quarterTurnCatalog } from "./placement-model.js";
import type { Box } from "./placement-model.js";

const exact = placementModel(numbers);

const overlap = (left: Box<number>, right: Box<number>) =>
  Math.max(0, Math.min(left[2], right[2]) - Math.max(left[0], right[0])) *
  Math.max(0, Math.min(left[3], right[3]) - Math.max(left[1], right[1]));

const inside = (outer: Box<number>, inner: Box<number>) =>
  inner[0] >= outer[0] - 1e-9 &&
  inner[1] >= outer[1] - 1e-9 &&
  inner[2] <= outer[2] + 1e-9 &&
  inner[3] <= outer[3] + 1e-9;

const sizes: ReadonlyArray<readonly [number, number]> = [
  [612, 792],
  [842, 595],
  [360, 420],
];

type TextLayout = "empty" | "paragraphs" | "full" | "signatureLines" | "column";
const textLayouts: ReadonlyArray<TextLayout> = [
  "empty",
  "paragraphs",
  "full",
  "signatureLines",
  "column",
];
const artLayouts = ["none", "topBand", "sideStripe", "corner"] satisfies ReadonlyArray<string>;
const zoneLayouts = ["none", "one", "overlapping", "rubrics"] satisfies ReadonlyArray<string>;

const pageOf = (
  pageIndex: number,
  rotate: number,
  [width, height]: readonly [number, number],
): PlacementPage => {
  const sideways = rotate === 90 || rotate === 270;
  const [w, h] = sideways ? [height, width] : [width, height];
  return {
    pageIndex,
    mediaBox: [0, 0, w + 46, h + 62],
    cropBox: [23, 31, 23 + w, 31 + h],
    rotate,
  };
};

const visibleLines = (layout: TextLayout, width: number, height: number) => {
  const lines: Array<{ readonly rect: Box<number>; readonly text: string }> = [];
  const row = (top: number, x0: number, x1: number, text: string) =>
    lines.push({ rect: [x0, top, x1, top + 11], text });
  if (layout === "paragraphs")
    for (let top = 60; top < height * 0.6; top += 16)
      row(top, 50, width - 50, "Cláusula do contrato.");
  if (layout === "full")
    for (let top = 10; top < height - 10; top += 14) row(top, 10, width - 10, "Texto denso.");
  if (layout === "column")
    for (let top = 40; top < height - 40; top += 14)
      row(top, width / 2 - 20, width / 2 + 20, "col");
  if (layout === "signatureLines") {
    row(60, 50, width - 50, "Contrato de prestação de serviços.");
    const base = Math.min(height - 120, 420);
    row(base, 50, 50 + width * 0.35, "______________________________");
    row(base + 16, 56, 56 + width * 0.3, "Assinatura do contratante");
    row(base, width * 0.55, width * 0.55 + width * 0.35, "______________________________");
    row(base + 16, width * 0.55 + 6, width * 0.55 + width * 0.3, "Assinatura da contratada");
  }
  return lines;
};

const artRects = (layout: string, width: number, height: number): ReadonlyArray<Box<number>> =>
  layout === "topBand"
    ? [[0, 0, width, 70]]
    : layout === "sideStripe"
      ? [[width - 40, 0, width, height]]
      : layout === "corner"
        ? [[width - 160, height - 120, width, height]]
        : [];

const contextOf = (
  rotate: number,
  size: readonly [number, number],
  text: TextLayout,
  art: string,
  zones: string,
): PlacementContext => {
  const pages = [pageOf(0, rotate, size), pageOf(1, rotate, size)];
  const items = pages.flatMap((page) => {
    const { width, height } = pageSize(page);
    return visibleLines(text, width, height).map((line) => ({
      page: page.pageIndex,
      rect: fromVisible(page, line.rect),
      text: line.text,
    }));
  });
  const zoneList = pages.flatMap((page): ReadonlyArray<PlacementZone> => {
    const { width, height } = pageSize(page);
    const artZones = artRects(art, width, height).map((rect): PlacementZone => ({
      kind: "art",
      page: page.pageIndex,
      rect: fromVisible(page, rect),
    }));
    const signature = (name: string, rect: Box<number>): PlacementZone => ({
      kind: "signature",
      name,
      page: page.pageIndex,
      rect: fromVisible(page, rect),
    });
    const rubric = (rect: Box<number>): PlacementZone => ({
      kind: "rubric",
      page: page.pageIndex,
      rect: fromVisible(page, rect),
    });
    const extra =
      page.pageIndex !== 1
        ? zones === "rubrics"
          ? [
              rubric([30, height - 60, 102, height - 30]),
              rubric([110, height - 60, 182, height - 30]),
            ]
          : []
        : zones === "one"
          ? [signature("A", [40, height - 140, 260, height - 70])]
          : zones === "overlapping"
            ? [
                signature("A", [40, height - 140, 260, height - 70]),
                signature("B", [60, height - 130, 280, height - 60]),
              ]
            : [];
    return [...artZones, ...extra];
  });
  const fields =
    zones === "none"
      ? []
      : [
          {
            name: "Signed",
            signed: true,
            page: 1,
            rect: fromVisible(
              pages[1] ?? pages[0] ?? pageOf(1, rotate, size),
              [300, 200, 380, 240],
            ),
          },
        ];
  return {
    pages,
    text: items,
    rules: [],
    images: [],
    textPages: [0, 1],
    textLimited: false,
    fields: [
      ...fields,
      ...zoneList
        .filter((zone) => zone.kind === "signature")
        .map((zone) => ({
          name: zone.name ?? "",
          signed: false,
          page: zone.page,
          rect: zone.rect,
        })),
    ],
    zones: zoneList,
  };
};

const obstaclesOf = (context: PlacementContext, page: PlacementPage) => [
  ...context.text
    .filter((item) => item.page === page.pageIndex && !/^[\s_.…-]*$/u.test(item.text))
    .map((item) => ({ kind: "text", text: item.text, rect: toVisible(page, item.rect) })),
  ...context.zones
    .filter((zone) => zone.page === page.pageIndex && zone.kind === "art")
    .map((zone) => ({ kind: "art", text: "", rect: toVisible(page, zone.rect) })),
  ...context.fields
    .filter((field) => field.page === page.pageIndex)
    .map((field) => ({ kind: "field", text: field.name, rect: toVisible(page, field.rect) })),
];

const cases = quarterTurnCatalog.flatMap((rotate) =>
  sizes.flatMap((size) =>
    textLayouts.flatMap((text) =>
      artLayouts.flatMap((art) => zoneLayouts.map((zones) => ({ rotate, size, text, art, zones }))),
    ),
  ),
);
const maxSigners = 6;

const pairs = <A>(values: ReadonlyArray<A>) =>
  values.flatMap((left, index) =>
    values.slice(index + 1).map((right) => [left, right] satisfies [A, A]),
  );

describe("placements of N ≤ 6 signers (bounded exhaustive over the real planner)", () => {
  it("suggested stamps never overlap each other, text, art or fields, and stay in the safe area", () => {
    let checked = 0;
    let crowded = 0;
    const tags = new Set<string>();
    for (const entry of cases)
      for (const size of [
        stampSize("full"),
        stampSize("compact"),
      ] satisfies ReadonlyArray<PlacementSize>) {
        const context = contextOf(entry.rotate, entry.size, entry.text, entry.art, entry.zones);
        const label = JSON.stringify({ ...entry, size });
        const suggestions: ReadonlyArray<PlacementSuggestion> = suggestSignerPlacements(context, {
          size,
          signers: maxSigners,
        });
        expect(suggestions.length, label).toBeLessThanOrEqual(maxSigners);
        if (suggestions.length >= 3) crowded += 1;
        for (const suggestion of suggestions) tags.add(suggestion._tag);
        const visible = suggestions.map((suggestion) => {
          const page = context.pages[suggestion.placement.page];
          return {
            suggestion,
            page,
            rect:
              page === undefined
                ? exact.box(0, 0, 0, 0)
                : toVisible(page, suggestion.placement.rect),
          };
        });
        for (const [left, right] of pairs(visible))
          if (left.suggestion.placement.page === right.suggestion.placement.page)
            expect(overlap(left.rect, right.rect), `${label} signers overlap`).toBe(0);
        for (const { suggestion, page, rect } of visible) {
          checked += 1;
          expect(page, label).toBeDefined();
          if (page === undefined || suggestion._tag === "zone") continue;
          const area = exact.safeArea(entry.rotate, page.cropBox, defaultSafeMargin);
          expect(inside(area, rect), `${label} ${suggestion._tag} outside the safe area`).toBe(
            true,
          );
          for (const obstacle of obstaclesOf(context, page)) {
            if (
              suggestion._tag === "anchor" &&
              obstacle.kind === "text" &&
              overlap(toVisible(page, suggestion.anchor.rect), obstacle.rect) > 0
            )
              continue;
            expect(
              overlap(rect, obstacle.rect),
              `${label} ${suggestion._tag} over ${obstacle.kind} ${obstacle.text}`,
            ).toBe(0);
          }
        }
      }
    expect(checked).toBeGreaterThan(cases.length * 2);
    expect(crowded).toBeGreaterThan(cases.length / 2);
    expect([...tags].sort()).toEqual(["anchor", "freeSpace", "zone"]);
  }, 120_000);

  it("rubrics of every signer never overlap each other or fields, and stay off text and art unless reported", () => {
    for (const entry of cases)
      for (const signers of [1, 3, maxSigners]) {
        const context = contextOf(entry.rotate, entry.size, entry.text, entry.art, entry.zones);
        const label = JSON.stringify({ ...entry, signers });
        const plans = rubricPlacementsFor(context, { signaturePages: [], signers });
        expect(plans.length, label).toBe(signers);
        const all = plans.flatMap((plan, signer) =>
          plan.placements.map((placement) => {
            const page =
              context.pages[placement.page] ?? pageOf(placement.page, entry.rotate, entry.size);
            const flagged = plan.notices.some(
              (notice) => notice._tag === "overContent" && notice.placement.page === placement.page,
            );
            return { signer, page, placement, flagged, rect: toVisible(page, placement.rect) };
          }),
        );
        for (const [left, right] of pairs(all))
          if (left.placement.page === right.placement.page)
            expect(
              overlap(left.rect, right.rect),
              `${label} rubric of ${left.signer} and ${right.signer}`,
            ).toBe(0);
        for (const { page, rect, flagged, placement } of all) {
          const fromZone = context.zones.some(
            (zone) =>
              zone.kind === "rubric" &&
              zone.page === placement.page &&
              exact.boxEquals(exact.normalize(zone.rect), exact.normalize(placement.rect)),
          );
          const area = exact.safeArea(entry.rotate, page.cropBox, defaultSafeMargin);
          if (!fromZone)
            expect(inside(area, rect), `${label} rubric outside the safe area`).toBe(true);
          for (const obstacle of obstaclesOf(context, page))
            if (obstacle.kind === "field" || !(flagged || fromZone))
              expect(overlap(rect, obstacle.rect), `${label} rubric over ${obstacle.kind}`).toBe(0);
        }
      }
  }, 120_000);
});

describe("rubric corner geometry (Z3 over the reals)", () => {
  it.effect.each(PlacementCorner.literals)(
    "corner candidates of distinct signers are disjoint and inside the safe area when they fit (%s)",
    (corner) =>
      Effect.gen(function* () {
        const z3 = yield* z3Context;
        const A = reals(z3);
        const a0 = z3.Real.const("a0");
        const a1 = z3.Real.const("a1");
        const a2 = z3.Real.const("a2");
        const a3 = z3.Real.const("a3");
        const width = z3.Real.const("w");
        const height = z3.Real.const("h");
        const gap = z3.Real.const("gap");
        const i = z3.Int.const("i");
        const j = z3.Int.const("j");
        const rect = (index: typeof i): Box<typeof width> => {
          const offset = A.mul(z3.ToReal(index), A.add(width, gap));
          const right = corner === "bottomRight" || corner === "topRight";
          const bottom = corner === "bottomRight" || corner === "bottomLeft";
          const x0 = right ? A.sub(A.sub(a2, width), offset) : A.add(a0, offset);
          const y0 = bottom ? A.sub(a3, height) : a1;
          return [x0, y0, A.add(x0, width), A.add(y0, height)];
        };
        const left = rect(i);
        const right = rect(j);
        const area: Box<typeof width> = [a0, a1, a2, a3];
        const R = placementModel(A);
        const verdict = yield* prove(
          z3,
          { a0, a1, a2, a3, width, height, gap },
          [
            i.ge(0),
            j.ge(0),
            i.lt(j),
            j.lt(maxSigners),
            A.lt(A.num(0), width),
            A.lt(A.num(0), height),
            A.le(A.num(0), gap),
            R.contains(area, left),
            R.contains(area, right),
          ],
          A.or(A.le(left[2], right[0]), A.le(right[2], left[0])),
        );
        expect(verdict, JSON.stringify(verdict)).toEqual({ _tag: "proved" });
      }).pipe(Effect.scoped),
  );
});
