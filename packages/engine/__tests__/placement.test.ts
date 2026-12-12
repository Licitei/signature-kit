import { describe, expect, it } from "@effect/vitest";
import { Effect, Option, Schema } from "effect";
import {
  clampPlacement,
  findAnchors,
  fromVisible,
  mergePlacementContext,
  movePlacement,
  pageSize,
  pdfToViewer,
  placementContextFrom,
  placementWarnings,
  resizePlacement,
  rubricPlacements,
  rubricPlacementsFor,
  snapPlacement,
  stampSize,
  suggestPlacement,
  suggestSignerPlacements,
  toVisible,
  viewerDelta,
  viewerToDevice,
  viewerToPdf,
} from "../src/placement.js";
import type {
  PlacementBox,
  PlacementContext,
  PlacementPage,
  SignaturePlacement,
} from "../src/placement.js";
import { signatureFieldsFor } from "../src/signature-placement.js";
import { displayListViewport } from "../src/wasm/display-list.js";

const Coordinate = Schema.Int.check(Schema.isBetween({ minimum: -2000, maximum: 2000 }));
const Extent = Schema.Int.check(Schema.isBetween({ minimum: 50, maximum: 1500 }));
const Fraction = Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 }));
const Rotation = Schema.Int.check(Schema.isBetween({ minimum: -3, maximum: 7 }));
const Zoom = Schema.Finite.check(Schema.isBetween({ minimum: 0.05, maximum: 16 }));
const Power = Schema.Int.check(Schema.isBetween({ minimum: -4, maximum: 4 }));
const Delta = Schema.Finite.check(Schema.isBetween({ minimum: -900, maximum: 900 }));
const Handle = Schema.Literals(["topLeft", "topRight", "bottomLeft", "bottomRight"]);

const page = (
  x: number,
  y: number,
  width: number,
  height: number,
  turns: number,
  userUnit?: number,
): PlacementPage => ({
  pageIndex: 0,
  mediaBox: [x - 10, y - 10, x + width + 10, y + height + 10],
  cropBox: [x, y, x + width, y + height],
  rotate: turns * 90,
  ...(userUnit === undefined ? {} : { userUnit }),
});

const inner = (target: PlacementPage, a: number, b: number, c: number, d: number): PlacementBox => {
  const [x0, y0, x1, y1] = target.cropBox;
  const left = x0 + (x1 - x0) * Math.min(a, c);
  const right = x0 + (x1 - x0) * Math.max(a, c);
  const bottom = y0 + (y1 - y0) * Math.min(b, d);
  const top = y0 + (y1 - y0) * Math.max(b, d);
  return [left, bottom, right, top];
};

const close = (actual: ReadonlyArray<number>, expected: ReadonlyArray<number>, epsilon: number) =>
  actual.length === expected.length &&
  actual.every((value, index) => Math.abs(value - (expected[index] ?? Number.NaN)) <= epsilon);

const apply = (
  matrix: readonly [number, number, number, number, number, number],
  x: number,
  y: number,
): readonly [number, number] => [
  matrix[0] * x + matrix[2] * y + matrix[4],
  matrix[1] * x + matrix[3] * y + matrix[5],
];

const visibleOf = (target: PlacementPage, placement: SignaturePlacement) =>
  toVisible(target, placement.rect);

const insideSafeArea = (target: PlacementPage, rect: PlacementBox, margin: number) => {
  const { width, height } = pageSize(target);
  const [x0, y0, x1, y1] = toVisible(target, rect);
  const inset = Math.min(margin, width / 4, height / 4);
  const epsilon = 1e-6;
  return (
    x0 >= inset - epsilon &&
    y0 >= inset - epsilon &&
    x1 <= width - inset + epsilon &&
    y1 <= height - inset + epsilon
  );
};

describe("placement geometry", () => {
  it.prop(
    "visible coordinates invert exactly for every rotation and shifted crop box",
    {
      x: Coordinate,
      y: Coordinate,
      width: Extent,
      height: Extent,
      turns: Rotation,
      a: Fraction,
      b: Fraction,
      c: Fraction,
      d: Fraction,
    },
    ({ x, y, width, height, turns, a, b, c, d }) => {
      const target = page(x, y, width, height, turns);
      const box = inner(
        target,
        Math.round(a * 64) / 64,
        Math.round(b * 64) / 64,
        Math.round(c * 64) / 64,
        Math.round(d * 64) / 64,
      );
      return close(fromVisible(target, toVisible(target, box)), box, 0);
    },
  );

  it.prop(
    "viewer round trips are exact for dyadic zoom, DPR and UserUnit",
    {
      x: Coordinate,
      y: Coordinate,
      width: Extent,
      height: Extent,
      turns: Rotation,
      zoom: Power,
      unit: Power,
      a: Fraction,
      b: Fraction,
      c: Fraction,
      d: Fraction,
    },
    ({ x, y, width, height, turns, zoom, unit, a, b, c, d }) => {
      const target = page(x, y, width, height, turns, 2 ** unit);
      const viewport = { zoom: 2 ** zoom, devicePixelRatio: 2 };
      const box = inner(
        target,
        Math.round(a * 64) / 64,
        Math.round(b * 64) / 64,
        Math.round(c * 64) / 64,
        Math.round(d * 64) / 64,
      );
      return close(viewerToPdf(target, viewport, pdfToViewer(target, viewport, box)), box, 0);
    },
  );

  it.prop(
    "viewer round trips stay within float precision for any zoom and UserUnit",
    {
      x: Coordinate,
      y: Coordinate,
      width: Extent,
      height: Extent,
      turns: Rotation,
      zoom: Zoom,
      unit: Zoom,
      a: Fraction,
      b: Fraction,
      c: Fraction,
      d: Fraction,
    },
    ({ x, y, width, height, turns, zoom, unit, a, b, c, d }) => {
      const target = page(x, y, width, height, turns, unit);
      const box = inner(target, a, b, c, d);
      const back = viewerToPdf(target, { zoom }, pdfToViewer(target, { zoom }, box));
      return close(back, box, 1e-9 * (Math.abs(x) + Math.abs(y) + width + height));
    },
  );

  it.prop(
    "matches the renderer viewport transform at every rotation",
    {
      x: Coordinate,
      y: Coordinate,
      width: Extent,
      height: Extent,
      turns: Rotation,
      zoom: Zoom,
      a: Fraction,
      b: Fraction,
      c: Fraction,
      d: Fraction,
    },
    ({ x, y, width, height, turns, zoom, a, b, c, d }) => {
      const target = page(x, y, width, height, turns);
      const box = inner(target, a, b, c, d);
      const { transform } = displayListViewport({
        pageIndex: 0,
        view: target.cropBox,
        rotate: target.rotate,
        scale: zoom,
        ops: new Uint8Array(),
        blobs: [],
      });
      const corners = [
        apply(transform, box[0], box[1]),
        apply(transform, box[2], box[3]),
        apply(transform, box[0], box[3]),
        apply(transform, box[2], box[1]),
      ];
      const xs = corners.map(([cx]) => cx);
      const ys = corners.map(([, cy]) => cy);
      const viewer = pdfToViewer(target, { zoom }, box);
      return close(
        [viewer.x, viewer.y, viewer.x + viewer.width, viewer.y + viewer.height],
        [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)],
        1e-7 * zoom * (Math.abs(x) + Math.abs(y) + width + height),
      );
    },
  );

  it("swaps the visible size for quarter turns and scales by UserUnit and DPR", () => {
    const sideways = page(30, 40, 600, 800, 1, 2);
    expect(pageSize(sideways)).toEqual({ width: 800, height: 600 });
    const viewer = pdfToViewer(sideways, { zoom: 1.5, devicePixelRatio: 2 }, [30, 40, 130, 90]);
    expect(viewer).toEqual({ x: 0, y: 0, width: 150, height: 300 });
    expect(viewerToDevice({ zoom: 1.5, devicePixelRatio: 2 }, viewer)).toEqual({
      x: 0,
      y: 0,
      width: 300,
      height: 600,
    });
    expect(viewerDelta(sideways, { zoom: 1.5 }, { dx: 30, dy: -6 })).toEqual({ dx: 10, dy: -2 });
  });

  it("maps the visible top-left corner to the right PDF corner", () => {
    const corners = [0, 1, 2, 3].map((turns) => {
      const target = page(100, 200, 400, 600, turns);
      return fromVisible(target, [0, 0, 10, 10]);
    });
    expect(corners).toEqual([
      [100, 790, 110, 800],
      [100, 200, 110, 210],
      [490, 200, 500, 210],
      [490, 790, 500, 800],
    ]);
  });
});

describe("placement editing", () => {
  it.prop(
    "moves stay inside the safe area and keep the size when it fits",
    {
      x: Coordinate,
      y: Coordinate,
      width: Extent,
      height: Extent,
      turns: Rotation,
      dx: Delta,
      dy: Delta,
      a: Fraction,
      b: Fraction,
    },
    ({ x, y, width, height, turns, dx, dy, a, b }) => {
      const target = page(x, y, width, height, turns);
      const start = clampPlacement(target, {
        page: 0,
        rect: fromVisible(target, [a * 30, b * 30, a * 30 + 40, b * 30 + 12]),
      });
      const moved = movePlacement(target, start, { dx, dy });
      const before = visibleOf(target, start);
      const after = visibleOf(target, moved);
      return (
        insideSafeArea(target, moved.rect, 18) &&
        Math.abs(after[2] - after[0] - (before[2] - before[0])) < 1e-9 &&
        Math.abs(after[3] - after[1] - (before[3] - before[1])) < 1e-9
      );
    },
  );

  it.prop(
    "resizing keeps the stamp aspect ratio and the safe area",
    {
      x: Coordinate,
      y: Coordinate,
      width: Extent,
      height: Extent,
      turns: Rotation,
      handle: Handle,
      dx: Delta,
      dy: Delta,
    },
    ({ x, y, width, height, turns, handle, dx, dy }) => {
      const target = page(x, y, width, height, turns);
      const size = stampSize();
      const start = clampPlacement(target, {
        page: 0,
        rect: fromVisible(target, [40, 40, 40 + size.width / 4, 40 + size.height / 4]),
      });
      const aspectRatio = size.width / size.height;
      const resized = resizePlacement(target, start, { handle, dx, dy }, { aspectRatio });
      const [x0, y0, x1, y1] = visibleOf(target, resized);
      return (
        insideSafeArea(target, resized.rect, 18) &&
        Math.abs((x1 - x0) / (y1 - y0) - aspectRatio) < 1e-6
      );
    },
  );

  it("grows from the dragged corner and keeps the opposite corner fixed", () => {
    const target = page(0, 0, 600, 800, 0);
    const start = { page: 0, rect: fromVisible(target, [100, 100, 200, 150]) };
    const grown = resizePlacement(target, start, { handle: "bottomRight", dx: 100, dy: 0 });
    expect(visibleOf(target, grown)).toEqual([100, 100, 300, 200]);
    const shrunk = resizePlacement(target, start, { handle: "topLeft", dx: 50, dy: 0 });
    expect(visibleOf(target, shrunk)).toEqual([150, 125, 200, 150]);
  });

  it("shrinks an oversized placement into the safe area", () => {
    const target = page(0, 0, 300, 200, 0);
    const clamped = clampPlacement(target, { page: 0, rect: [-100, -100, 500, 300] });
    expect(insideSafeArea(target, clamped.rect, 18)).toBe(true);
    const [x0, y0, x1, y1] = clamped.rect;
    expect((x1 - x0) / (y1 - y0)).toBeCloseTo(600 / 400, 9);
  });
});

const letter: PlacementPage = {
  pageIndex: 0,
  mediaBox: [0, 0, 612, 792],
  cropBox: [0, 0, 612, 792],
  rotate: 0,
};

const textAt = (pageIndex: number, text: string, x: number, top: number, width: number) => ({
  page: pageIndex,
  rect: [x, 792 - top - 12, x + width, 792 - top] satisfies PlacementBox,
  text,
});

const contract: PlacementContext = {
  rules: [],
  images: [],
  pages: [letter, { ...letter, pageIndex: 1 }],
  text: [
    textAt(0, "CONTRATO DE PRESTAÇÃO DE SERVIÇOS", 72, 72, 300),
    textAt(0, "A assinatura deste contrato implica aceite das cláusulas.", 72, 100, 420),
    textAt(1, "Cláusula final.", 72, 72, 120),
    textAt(1, "______________________________", 72, 500, 200),
    textAt(1, "Assinatura do contratante", 82, 514, 180),
    textAt(1, "______________________________", 340, 500, 200),
    textAt(1, "Assinatura da contratada", 350, 514, 180),
  ],
  fields: [],
  textPages: [0, 1, 2, 3],
  textLimited: false,
  zones: [],
};

describe("anchors and snapping", () => {
  it("finds signature lines next to labels and ignores body text mentions", () => {
    const anchors = findAnchors(contract);
    expect(anchors.map(({ kind, page: index }) => [kind, index])).toEqual([
      ["signatureLine", 1],
      ["signatureLine", 1],
      ["label", 1],
      ["label", 1],
    ]);
  });

  it("snaps a nearby stamp onto the signature line and leaves distant ones alone", () => {
    const target = contract.pages[1];
    if (target === undefined) return expect.fail("missing page");
    const near = { page: 1, rect: fromVisible(target, [125, 470, 225, 502]) };
    const snapped = snapPlacement(contract, near);
    expect(Option.isSome(snapped.anchor)).toBe(true);
    const [x0, , x1, y1] = visibleOf(target, snapped.placement);
    expect((x0 + x1) / 2).toBeCloseTo(172, 6);
    expect(y1).toBeCloseTo(500 + 12 * 0.8, 6);
    const far = { page: 1, rect: fromVisible(target, [100, 200, 200, 232]) };
    expect(Option.isNone(snapPlacement(contract, far).anchor)).toBe(true);
    expect(snapPlacement(contract, far).placement).toEqual(far);
  });

  it("does not snap outside the safe area", () => {
    const edge: PlacementContext = {
      rules: [],
      images: [],
      pages: [letter],
      text: [textAt(0, "____________________", 0, 2, 140), textAt(0, "Assinatura", 0, 16, 60)],
      fields: [],
      textPages: [0, 1, 2, 3],
      textLimited: false,
      zones: [],
    };
    const result = snapPlacement(edge, { page: 0, rect: fromVisible(letter, [10, 0, 110, 20]) });
    expect(Option.isNone(result.anchor)).toBe(true);
  });
});

describe("placement warnings", () => {
  it("reports overlaps with text, fields and other signers, but not signature lines", () => {
    const context: PlacementContext = {
      ...contract,
      fields: [{ name: "Existing", signed: true, page: 1, rect: [300, 100, 400, 150] }],
      textPages: [0, 1, 2, 3],
      textLimited: false,
      zones: [{ kind: "art", page: 1, rect: [0, 752, 612, 792] }],
    };
    const target = contract.pages[1];
    if (target === undefined) return expect.fail("missing page");
    const onLine = { page: 1, rect: fromVisible(target, [72, 460, 272, 508]) };
    expect(placementWarnings(context, onLine)).toEqual([]);
    const overText = { page: 1, rect: fromVisible(target, [80, 505, 200, 530]) };
    expect(placementWarnings(context, overText).map(({ _tag }) => _tag)).toEqual(["textOverlap"]);
    const overField = { page: 1, rect: [320, 120, 380, 140] satisfies PlacementBox };
    expect(placementWarnings(context, overField)).toEqual([
      { _tag: "fieldOverlap", name: "Existing", signed: true, rect: [300, 100, 400, 150] },
    ]);
    expect(
      placementWarnings(context, onLine, { others: [{ name: "Other", placement: onLine }] }),
    ).toEqual([{ _tag: "placementOverlap", name: "Other", rect: onLine.rect }]);
    expect(placementWarnings(context, { page: 1, rect: [2, 2, 50, 50] })).toEqual([
      { _tag: "outsideSafeArea", margin: 18 },
    ]);
    expect(placementWarnings(context, { page: 1, rect: [-20, 2, 50, 50] })).toEqual([
      { _tag: "outsidePage" },
    ]);
    expect(placementWarnings(context, { page: 7, rect: [2, 2, 50, 50] })).toEqual([
      { _tag: "outsidePage" },
    ]);
    expect(placementWarnings(context, { page: 1, rect: [100, 730, 200, 770] })).toEqual([
      { _tag: "zoneOverlap", zone: { kind: "art", page: 1, rect: [0, 752, 612, 792] } },
    ]);
  });
});

describe("placement suggestions", () => {
  const size = { width: 180, height: 50 };

  it("prefers signature anchors and gives each signer its own line", () => {
    const suggestions = suggestSignerPlacements(contract, { size, signers: 2 });
    expect(suggestions.map(({ _tag }) => _tag)).toEqual(["anchor", "anchor"]);
    const [first, second] = suggestions;
    if (first === undefined || second === undefined) return expect.fail("missing suggestions");
    expect(first.placement.page).toBe(1);
    expect(
      placementWarnings(contract, first.placement, {
        others: [{ name: "second", placement: second.placement }],
      }),
    ).toEqual([]);
  });

  it("falls back to free space after the last text of the last page", () => {
    const plain: PlacementContext = {
      rules: [],
      images: [],
      pages: [letter],
      text: [textAt(0, "Corpo do documento", 72, 72, 300), textAt(0, "1", 300, 760, 8)],
      fields: [],
      textPages: [0, 1, 2, 3],
      textLimited: false,
      zones: [],
    };
    const suggestion = suggestPlacement(plain, { size });
    expect(Option.map(suggestion, ({ _tag }) => _tag)).toEqual(Option.some("freeSpace"));
    const placement = Option.getOrUndefined(suggestion)?.placement;
    if (placement === undefined) return expect.fail("missing placement");
    expect(visibleOf(letter, placement)[1]).toBeGreaterThanOrEqual(72 + 12 + 8);
    expect(placementWarnings(plain, placement)).toEqual([]);
  });

  it("returns nothing when the last page is full", () => {
    const full: PlacementContext = {
      rules: [],
      images: [],
      pages: [letter],
      text: Array.from({ length: 70 }, (_, row) =>
        textAt(0, `Linha ${row}`, 18, 18 + row * 11, 576),
      ),
      textPages: [0],
      textLimited: false,
      fields: [],
      zones: [],
    };
    expect(Option.isNone(suggestPlacement(full, { size }))).toBe(true);
    expect(suggestSignerPlacements(full, { size, signers: 2 })).toEqual([]);
  });

  it("does not place on pages whose text was not extracted", () => {
    const unknown: PlacementContext = { ...contract, text: [], textPages: [], textLimited: true };
    expect(Option.isNone(suggestPlacement(unknown, { size }))).toBe(true);
    expect(rubricPlacements(unknown, { signaturePages: [1] })).toEqual({
      placements: [],
      notices: [{ _tag: "textUnknown", page: 0 }],
    });
    const partial = mergePlacementContext(
      { ...contract, text: [], textPages: [], textLimited: false },
      { ...contract, text: contract.text.filter(({ page }) => page === 1), textPages: [1] },
    );
    expect(partial.textPages).toEqual([1]);
    const suggestion = Option.getOrUndefined(suggestPlacement(partial, { size }));
    expect(suggestion?._tag).toBe("anchor");
    expect(suggestion?.placement.page).toBe(1);
    expect(rubricPlacements(partial, { signaturePages: [1] }).placements).toEqual([]);
  });

  it("keeps planning bounded on dense hostile pages", () => {
    const dense: PlacementContext = {
      rules: [],
      images: [],
      pages: [letter],
      text: Array.from({ length: 10_000 }, (_, index) => {
        const column = index % 100;
        const row = Math.floor(index / 100);
        return textAt(0, index % 2 === 0 ? "Assinatura ____" : "x", column * 6, row * 7.9, 5);
      }),
      textPages: [0],
      textLimited: false,
      fields: [],
      zones: [],
    };
    const started = performance.now();
    suggestSignerPlacements(dense, { size, signers: 3 });
    rubricPlacements(dense, { signaturePages: [] });
    expect(performance.now() - started).toBeLessThan(2_000);
  });
});

describe("letterhead and field zones", () => {
  const zoned: PlacementContext = {
    ...contract,
    fields: [{ name: "Contratante", signed: false, page: 1, rect: [72, 600, 252, 650] }],
    zones: [
      { kind: "signature", name: "Contratante", page: 1, rect: [72, 600, 252, 650] },
      { kind: "signature", page: 1, rect: [340, 600, 520, 650] },
      { kind: "rubric", page: 0, rect: [500, 60, 572, 90] },
      { kind: "rubric", page: 0, rect: [420, 60, 492, 90] },
      { kind: "art", page: 0, rect: [0, 0, 612, 50] },
      { kind: "art", page: 1, rect: [0, 0, 612, 50] },
    ],
  };

  it("suggests empty signature fields and letterhead zones before text anchors", () => {
    const suggestions = suggestSignerPlacements(zoned, { size: stampSize(), signers: 3 });
    expect(suggestions.map(({ _tag }) => _tag)).toEqual(["zone", "zone", "anchor"]);
    const [first, second] = suggestions;
    expect(first?._tag === "zone" ? first.zone.name : undefined).toBe("Contratante");
    expect(first?.placement).toEqual({ page: 1, rect: [72, 600, 252, 650] });
    expect(second?.placement).toEqual({ page: 1, rect: [340, 600, 520, 650] });
  });

  it("snaps into a zone when the stamp center lands inside it", () => {
    const result = snapPlacement(zoned, { page: 1, rect: [100, 610, 160, 630] });
    expect(Option.getOrUndefined(result.zone)?.name).toBe("Contratante");
    expect(result.placement).toEqual({ page: 1, rect: [72, 600, 252, 650] });
    const rubric = snapPlacement(
      zoned,
      { page: 0, rect: [430, 65, 480, 85] },
      { zoneKind: "rubric" },
    );
    expect(rubric.placement).toEqual({ page: 0, rect: [420, 60, 492, 90] });
  });

  it("keeps free space and rubrics out of letterhead art", () => {
    const plain: PlacementContext = {
      rules: [],
      images: [],
      pages: [letter],
      text: [textAt(0, "Corpo", 72, 72, 200)],
      fields: [],
      textPages: [0, 1, 2, 3],
      textLimited: false,
      zones: [{ kind: "art", page: 0, rect: [0, 0, 612, 300] }],
    };
    const placement = Option.getOrUndefined(
      suggestPlacement(plain, { size: stampSize() }),
    )?.placement;
    if (placement === undefined) return expect.fail("missing placement");
    expect(placement.rect[3]).toBeLessThanOrEqual(792 - 72);
    expect(placementWarnings(plain, placement)).toEqual([]);
    expect(rubricPlacements(zoned, { signaturePages: [1], signerIndex: 1 })).toEqual({
      placements: [{ page: 0, rect: [500, 60, 572, 90] }],
      notices: [],
    });
    expect(rubricPlacements(zoned, { signaturePages: [1] }).placements).toEqual([
      { page: 0, rect: [420, 60, 492, 90] },
    ]);
  });
});

describe("rubrics", () => {
  it("places a rubric on every page except the signature page", () => {
    const context: PlacementContext = {
      rules: [],
      images: [],
      pages: [0, 1, 2].map((pageIndex) => ({ ...letter, pageIndex })),
      text: [textAt(0, "rodapé à direita", 450, 745, 140)],
      fields: [],
      textPages: [0, 1, 2, 3],
      textLimited: false,
      zones: [],
    };
    const { placements: rubrics, notices } = rubricPlacements(context, { signaturePages: [2] });
    expect(notices).toEqual([]);
    expect(rubrics.map(({ page: index }) => index)).toEqual([0, 1]);
    const [first, second] = rubrics;
    if (first === undefined || second === undefined) return expect.fail("missing rubrics");
    expect(placementWarnings(context, first)).toEqual([]);
    expect(visibleOf(letter, second)).toEqual([522, 744, 594, 774]);
    const second2 = rubricPlacements(context, { signaturePages: [2], signerIndex: 1 }).placements;
    expect(visibleOf(letter, second2[1] ?? second)).toEqual([446, 744, 518, 774]);
    const moved = rubricPlacements(context, {
      signaturePages: [2],
      overrides: [{ page: 1, rect: [100, 100, 172, 130] }],
    }).placements;
    expect(moved[1]).toEqual({ page: 1, rect: [100, 100, 172, 130] });
    expect(rubricPlacements({ ...context, pages: [letter] }, { signaturePages: [0] })).toEqual({
      placements: [],
      notices: [],
    });
  });

  it("reports pages it could not rubricate or had to rubricate over content", () => {
    const crowded: PlacementContext = {
      rules: [],
      images: [],
      pages: [0, 1].map((pageIndex) => ({ ...letter, pageIndex })),
      text: Array.from({ length: 80 }, (_, row) => textAt(0, `Linha ${row}`, 0, row * 10, 612)),
      textPages: [0, 1],
      textLimited: false,
      fields: [],
      zones: [],
    };
    const crowdedPlan = rubricPlacements(crowded, { signaturePages: [1] });
    const [placed] = crowdedPlan.placements;
    if (placed === undefined) return expect.fail("expected a rubric over content");
    expect(crowdedPlan.notices).toEqual([{ _tag: "overContent", placement: placed }]);
    expect(placementWarnings(crowded, placed).some(({ _tag }) => _tag === "textOverlap")).toBe(
      true,
    );
    const blocked = rubricPlacements(
      { ...crowded, text: [] },
      { signaturePages: [1], avoid: [{ page: 0, rect: [0, 0, 612, 792] }] },
    );
    expect(blocked).toEqual({ placements: [], notices: [{ _tag: "noSpace", page: 0 }] });
    expect(
      rubricPlacements({ ...crowded, textPages: [1] }, { signaturePages: [1] }).notices,
    ).toEqual([{ _tag: "textUnknown", page: 0 }]);
  });
});

describe("signature fields from placements", () => {
  it.effect("builds named fields and rejects duplicates and off-page rectangles", () =>
    Effect.gen(function* () {
      const rotated = { ...letter, rotate: 90 };
      const fields = yield* signatureFieldsFor(
        [letter, { ...rotated, pageIndex: 1 }],
        [
          { name: "Signer1", placement: { page: 0, rect: [300, 50, 72, 100] } },
          { name: "Signer2", placement: { page: 1, rect: [100, 100, 150, 300] } },
        ],
      );
      expect(fields).toEqual([
        { name: "Signer1", page: 0, rect: [72, 50, 300, 100] },
        { name: "Signer2", page: 1, rect: [100, 100, 150, 300] },
      ]);
      const duplicate = yield* Effect.flip(
        signatureFieldsFor(
          [letter],
          [
            { name: "Same", placement: { page: 0, rect: [10, 10, 20, 20] } },
            { name: "Same", placement: { page: 0, rect: [30, 30, 40, 40] } },
          ],
        ),
      );
      expect(duplicate.code).toBe("placementDuplicateName");
      const outside = yield* Effect.flip(
        signatureFieldsFor(
          [letter],
          [{ name: "A", placement: { page: 0, rect: [600, 10, 700, 20] } }],
        ),
      );
      expect(outside.code).toBe("placementRectOutsidePage");
      const missing = yield* Effect.flip(
        signatureFieldsFor(
          [letter],
          [{ name: "A", placement: { page: 3, rect: [10, 10, 20, 20] } }],
        ),
      );
      expect(missing.code).toBe("invalidPageIndex");
    }),
  );
});

describe("placement context", () => {
  it("decodes pdf-core text items and signature widgets", () => {
    const context = placementContextFrom(
      {
        pages: [{ mediaBox: [0, 0, 612, 792], cropBox: [0, 0, 612, 792], rotate: 0 }],
        text: [
          {
            pageIndex: 0,
            rects: new Float64Array([10, 20, 30, 40, 12, 50, 60, 70, 80, 12]),
            text: "AbCd",
            offsets: new Uint32Array([0, 2, 4]),
            styles: new Uint8Array([0, 0]),
          },
        ],
        graphics: [
          {
            pageIndex: 0,
            rulings: new Float64Array([72, 100, 300, 100, 0.5, 10, 10, 10, 60, Infinity]),
            images: new Float64Array([20, 30, 120, 80]),
          },
        ],
      },
      {
        fields: [
          { name: "Sig", signed: false, widgets: [{ page: 0, rect: [1, 2, 3, 4] }, { page: 0 }] },
        ],
        revisions: [],
        rubrics: [],
      },
      { textPages: [3, 0, 0], textLimited: false },
    );
    expect(context).toEqual({
      pages: [{ pageIndex: 0, mediaBox: [0, 0, 612, 792], cropBox: [0, 0, 612, 792], rotate: 0 }],
      text: [
        { page: 0, rect: [10, 20, 30, 40], text: "Ab" },
        { page: 0, rect: [50, 60, 70, 80], text: "Cd" },
      ],
      rules: [{ page: 0, rect: [72, 100, 300, 100], width: 0.5 }],
      images: [{ page: 0, rect: [20, 30, 120, 80] }],
      textPages: [0],
      textLimited: false,
      fields: [{ name: "Sig", signed: false, page: 0, rect: [1, 2, 3, 4] }],
      zones: [{ kind: "signature", name: "Sig", page: 0, rect: [1, 2, 3, 4] }],
    });
  });
});

describe("rubrics for several signers", () => {
  it.each([2, 3, 6])("keeps %i signers' rubrics apart and off text", (signers) => {
    const rubrics = rubricPlacementsFor(contract, { signaturePages: [1], signers });
    expect(rubrics).toHaveLength(signers);
    expect(rubrics.flatMap(({ notices }) => notices)).toEqual([]);
    const all = rubrics.flatMap(({ placements }) => placements);
    expect(all).toHaveLength(signers);
    for (const rubric of all) {
      expect(rubric.page).toBe(0);
      expect(placementWarnings(contract, rubric)).toEqual([]);
    }
    for (const [index, left] of all.entries())
      for (const right of all.slice(index + 1)) {
        const a = toVisible(letter, left.rect);
        const b = toVisible(letter, right.rect);
        const overlap =
          Math.max(0, Math.min(a[2], b[2]) - Math.max(a[0], b[0])) *
          Math.max(0, Math.min(a[3], b[3]) - Math.max(a[1], b[1]));
        expect(overlap).toBe(0);
      }
  });
});
