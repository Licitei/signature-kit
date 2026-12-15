import { describe, expect, it } from "@effect/vitest";
import {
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
import { exact, quarterTurnCatalog } from "./placement-model.js";
import type { Box } from "./placement-model.js";

const overlap = (left: Box, right: Box) =>
  Math.max(0, Math.min(left[2], right[2]) - Math.max(left[0], right[0])) *
  Math.max(0, Math.min(left[3], right[3]) - Math.max(left[1], right[1]));

const inside = (outer: Box, inner: Box) =>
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
  const lines: Array<{ readonly rect: Box; readonly text: string }> = [];
  const row = (top: number, x0: number, x1: number, text: string) =>
    lines.push({ rect: [x0, top, x1, top + 11], text });
  const steps = (start: number, end: number, step: number) =>
    Array.from(
      { length: Math.max(0, Math.ceil((end - start) / step)) },
      (_, index) => start + index * step,
    );
  if (layout === "paragraphs")
    for (const top of steps(60, height * 0.6, 16))
      row(top, 50, width - 50, "Cláusula do contrato.");
  if (layout === "full")
    for (const top of steps(10, height - 10, 14)) row(top, 10, width - 10, "Texto denso.");
  if (layout === "column")
    for (const top of steps(40, height - 40, 14)) row(top, width / 2 - 20, width / 2 + 20, "col");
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

const artRects = (layout: string, width: number, height: number): ReadonlyArray<Box> =>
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
    const signature = (name: string, rect: Box): PlacementZone => ({
      kind: "signature",
      name,
      page: page.pageIndex,
      rect: fromVisible(page, rect),
    });
    const rubric = (rect: Box): PlacementZone => ({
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
    const outcomes: Array<{ readonly crowded: boolean; readonly checked: number }> = [];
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
        outcomes.push({ crowded: suggestions.length >= 3, checked: visible.length });
        for (const { suggestion, page, rect } of visible) {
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
    const checked = outcomes.reduce((total, outcome) => total + outcome.checked, 0);
    const crowded = outcomes.filter((outcome) => outcome.crowded).length;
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
