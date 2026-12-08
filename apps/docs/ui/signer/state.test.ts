import { stampSize } from "@signature-kit/engine/placement";
import type { PlacementContext, PlacementPage } from "@signature-kit/engine/placement";
import { Option } from "effect";
import { describe, expect, it } from "vitest";
import {
  automaticPlacement,
  describePlacement,
  dragPlacement,
  fieldSpec,
  initialPlacement,
  markerStyle,
  nudgePlacement,
  placeAt,
  placeAtCenter,
} from "./state";
import type { Placement } from "./state";

const page: PlacementPage = {
  pageIndex: 0,
  mediaBox: [0, 0, 595, 842],
  cropBox: [0, 0, 595, 842],
  rotate: 0,
};

const context: PlacementContext = {
  pages: [page],
  text: [
    { page: 0, rect: [52, 500, 540, 512], text: "Cláusula primeira do contrato de prestação" },
    { page: 0, rect: [180, 120, 320, 132], text: "______________" },
    { page: 0, rect: [200, 100, 260, 112], text: "Assinatura" },
  ],
  fields: [],
  zones: [],
};

const empty: PlacementContext = { ...context, text: [] };

const widthOf = (placement: Placement) => placement.rect[2] - placement.rect[0];
const heightOf = (placement: Placement) => placement.rect[3] - placement.rect[1];

const placed = (source: PlacementContext, point: { x: number; y: number; width: number }) => {
  const placement = placeAt({ context: source, placement: null }, 0, point);
  if (placement === null) return expect.fail("Missing placement");
  return placement;
};

describe("signer placement", () => {
  it("centres the stamp on the pressed point with the stamp size", () => {
    const placement = placed(empty, { x: 297.5, y: 421, width: 595 });
    const { width, height } = stampSize();
    expect(placement.snap).toBeNull();
    expect(widthOf(placement)).toBeCloseTo(width, 6);
    expect(heightOf(placement)).toBeCloseTo(height, 6);
    expect((placement.rect[0] + placement.rect[2]) / 2).toBeCloseTo(297.5, 6);
    expect((placement.rect[1] + placement.rect[3]) / 2).toBeCloseTo(421, 6);
  });

  it("reads the zoom from the rendered width", () => {
    const placement = placed(empty, { x: 595, y: 842, width: 1190 });
    expect((placement.rect[0] + placement.rect[2]) / 2).toBeCloseTo(297.5, 6);
    expect((placement.rect[1] + placement.rect[3]) / 2).toBeCloseTo(421, 6);
    const moved = dragPlacement({ context: empty, placement }, placement, {
      handle: "move",
      dx: 20,
      dy: 10,
      width: 1190,
    });
    expect(moved.rect[0] - placement.rect[0]).toBeCloseTo(10, 6);
    expect(moved.rect[1] - placement.rect[1]).toBeCloseTo(-5, 6);
  });

  it("snaps onto a signature line under the pointer", () => {
    const placement = placed(context, { x: 250, y: 684, width: 595 });
    expect(placement.snap).toBe("signatureLine");
    expect(describePlacement({ context, placement }, placement).snap).toBe(
      "Encaixado na linha de assinatura",
    );
  });

  it("warns in Portuguese when the stamp covers body text", () => {
    const placement = placed(context, { x: 297.5, y: 336, width: 595 });
    const summary = describePlacement({ context, placement }, placement);
    expect(summary.snap).toBeNull();
    expect(summary.warnings).toEqual(["Sobrepõe texto do documento"]);
  });

  it("moves with arrows and resizes with Shift keeping the stamp aspect", () => {
    const placement = placed(empty, { x: 297.5, y: 421, width: 595 });
    const source = { context: empty, placement };
    const right = nudgePlacement(source, placement, {
      key: "ArrowRight",
      shift: false,
      alt: false,
    });
    expect(right?.rect[0]).toBeCloseTo(placement.rect[0] + 2, 6);
    expect(widthOf(right ?? placement)).toBeCloseTo(widthOf(placement), 6);
    const grown = nudgePlacement(source, placement, { key: "ArrowRight", shift: true, alt: false });
    if (grown === null) return expect.fail("Missing resize");
    expect(widthOf(grown)).toBeCloseTo(widthOf(placement) + 2, 6);
    expect(widthOf(grown) / heightOf(grown)).toBeCloseTo(stampSize().width / stampSize().height, 6);
    expect(grown.rect[0]).toBeCloseTo(placement.rect[0], 6);
    expect(grown.rect[3]).toBeCloseTo(placement.rect[3], 6);
    expect(nudgePlacement(source, placement, { key: "a", shift: false, alt: false })).toBeNull();
  });

  it("follows page rotation for the marker overlay", () => {
    const rotated: PlacementPage = { ...page, rotate: 90 };
    const source = { context: { ...empty, pages: [rotated] }, placement: null };
    const placement: Placement = { existing: null, snap: null, page: 0, rect: [0, 0, 100, 50] };
    expect(markerStyle(source, placement)).toEqual({
      left: "0%",
      top: "0%",
      width: `${(50 / 842) * 100}%`,
      height: `${(100 / 595) * 100}%`,
    });
    const centered = placeAtCenter(source, 0);
    if (centered === null) return expect.fail("Missing centred placement");
    expect(centered.rect[3] - centered.rect[1]).toBeCloseTo(stampSize().width, 6);
  });

  it("reuses an empty signature field as the existing field", () => {
    const withField: PlacementContext = {
      ...empty,
      fields: [{ name: "Contratante", signed: false, page: 0, rect: [300, 80, 500, 140] }],
      zones: [{ kind: "signature", name: "Contratante", page: 0, rect: [300, 80, 500, 140] }],
    };
    const automatic = Option.getOrNull(automaticPlacement(withField));
    expect(automatic).toEqual({
      existing: "Contratante",
      snap: "zone",
      page: 0,
      rect: [300, 80, 500, 140],
    });
    if (automatic === null) return expect.fail("Missing automatic placement");
    expect(fieldSpec(automatic)).toEqual({ kind: "existing", name: "Contratante" });
    expect(describePlacement({ context: withField, placement: automatic }, automatic)).toEqual({
      snap: "Encaixado no campo de assinatura Contratante",
      warnings: [],
      position: "Página 1, 300 pt da esquerda e 702 pt do topo, 200 por 60 pt",
    });
    const moved = dragPlacement({ context: withField, placement: automatic }, automatic, {
      handle: "move",
      dx: -40,
      dy: 0,
      width: 595,
    });
    expect(moved.existing).toBeNull();
    expect(fieldSpec(moved)).toEqual({
      kind: "create",
      name: "SignatureKit",
      page: 0,
      rect: moved.rect,
    });
  });

  it("falls back to the last page footer and gives nothing without pages", () => {
    const crowded: PlacementContext = {
      ...empty,
      text: Array.from({ length: 80 }, (_, index) => ({
        page: 0,
        rect: [18, 18 + index * 10, 577, 27 + index * 10],
        text: `Linha ${index}`,
      })),
    };
    const fallback = initialPlacement(crowded);
    expect(fallback?.snap).toBeNull();
    expect(fallback?.page).toBe(0);
    expect(fallback === null ? 0 : widthOf(fallback)).toBeCloseTo(stampSize().width, 6);
    expect(initialPlacement({ ...empty, pages: [] })).toBeNull();
  });
});
