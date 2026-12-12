import { stampSize } from "@signature-kit/engine/placement";
import type { AutoPlan, PlacementContext, PlacementPage } from "@signature-kit/engine/placement";
import { describe, expect, it } from "vitest";
import {
  applyAutoPlan,
  autoBadgeText,
  autoNotes,
  autoReasonText,
  autoSigners,
  autoWarningText,
  dragPlacement,
  fieldSpec,
  needsPageText,
  placeDocument,
  summarizePlacement,
  uniqueFieldName,
  withPageText,
  hintLabel,
  initialDocument,
  markerStyle,
  nudgePlacement,
  placeAt,
  placeAtCenter,
  planDocument,
  signerFromSubject,
} from "./state";
import type { Placement, SignerDocument } from "./state";

const page: PlacementPage = {
  pageIndex: 0,
  mediaBox: [0, 0, 595, 842],
  cropBox: [0, 0, 595, 842],
  rotate: 0,
};

const context: PlacementContext = {
  pages: [page],
  rules: [],
  images: [],
  textPages: [0],
  textLimited: false,
  text: [
    { page: 0, rect: [52, 500, 540, 512], text: "Cláusula primeira do contrato de prestação" },
    { page: 0, rect: [180, 120, 320, 132], text: "______________" },
    { page: 0, rect: [200, 100, 260, 112], text: "Assinatura" },
  ],
  fields: [],
  zones: [],
};

const empty: PlacementContext = { ...context, text: [] };

const unplaced = (
  source: PlacementContext,
): Pick<SignerDocument, "context" | "placement" | "summary" | "auto" | "suggestions"> => ({
  context: source,
  placement: null,
  summary: null,
  auto: null,
  suggestions: [],
});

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
    expect(summarizePlacement(context, placement)).toMatchObject({
      tone: "success",
      text: "Encaixado na linha de assinatura.",
      notice: null,
    });
  });

  it("warns in Portuguese when the stamp covers body text", () => {
    const placement = placed(context, { x: 297.5, y: 336, width: 595 });
    expect(summarizePlacement(context, placement)).toMatchObject({
      tone: "warning",
      text: "Sobrepõe texto do documento.",
      notice: null,
    });
    expect(summarizePlacement(empty, placement)).toMatchObject({
      tone: "info",
      text: "Sem sobreposições.",
    });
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
    const automatic = planDocument(unplaced(withField), {}).placement;
    expect(automatic).toEqual({
      existing: "Contratante",
      snap: "zone",
      page: 0,
      rect: [300, 80, 500, 140],
    });
    if (automatic === null) return expect.fail("Missing automatic placement");
    expect(fieldSpec(automatic, "SignatureKit")).toEqual({
      kind: "existing",
      name: "Contratante",
    });
    expect(summarizePlacement(withField, automatic)).toEqual({
      tone: "success",
      text: "Encaixado no campo de assinatura Contratante.",
      position: "Página 1, 300 pt da esquerda e 702 pt do topo, 200 por 60 pt",
      notice: null,
    });
    const moved = dragPlacement({ context: withField, placement: automatic }, automatic, {
      handle: "move",
      dx: -40,
      dy: 0,
      width: 595,
    });
    expect(moved.existing).toBeNull();
    expect(fieldSpec(moved, "SignatureKit-2")).toEqual({
      kind: "create",
      name: "SignatureKit-2",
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
    const fallback = initialDocument(unplaced(crowded), {}).placement;
    expect(fallback?.snap).toBeNull();
    expect(fallback?.page).toBe(0);
    expect(fallback === null ? 0 : widthOf(fallback)).toBeCloseTo(stampSize().width, 6);
    expect(initialDocument(unplaced({ ...empty, pages: [] }), {}).placement).toBeNull();
  });

  it("does not claim a clear page when its text was not analysed", () => {
    const unknown: PlacementContext = { ...context, text: [], textPages: [], textLimited: true };
    const placement = placed(empty, { x: 297.5, y: 336, width: 595 });
    const summary = summarizePlacement(unknown, placement);
    expect(summary.notice).toBe("textUnavailable");
    expect(summary.tone).toBe("warning");
    expect(summary.text).toBe(
      "Texto da página não analisado; alertas de sobreposição indisponíveis.",
    );
    expect(summary.text).not.toContain("Sem sobreposições");
    const source: Pick<SignerDocument, "context" | "placement" | "summary" | "scanned" | "auto"> = {
      context: unknown,
      placement: null,
      summary: null,
      scanned: [0],
      auto: null,
    };
    const document = placeDocument(source, placement);
    expect(document.summary?.notice).toBe("textUnavailable");
    const analysed = withPageText(document, context, [0]);
    expect(analysed.summary).toMatchObject({ text: "Sobrepõe texto do documento.", notice: null });
    expect(needsPageText(analysed, 0)).toBe(false);
    expect(needsPageText(analysed, 1)).toBe(true);
  });

  it("names a new signature field apart from the fields already in the PDF", () => {
    expect(uniqueFieldName([])).toBe("SignatureKit");
    expect(uniqueFieldName(["Contratante"])).toBe("SignatureKit");
    expect(uniqueFieldName(["SignatureKit"])).toBe("SignatureKit-2");
    expect(uniqueFieldName(["SignatureKit", "SignatureKit-2", "SignatureKit-4"])).toBe(
      "SignatureKit-3",
    );
  });
  it("reads the holder name and CPF or CNPJ from an ICP-Brasil common name", () => {
    expect(signerFromSubject("NOME DA PESSOA:12345678900")).toEqual({
      name: "NOME DA PESSOA",
      document: "12345678900",
    });
    expect(signerFromSubject(" EMPRESA EXEMPLO LTDA : 12345678000199 ")).toEqual({
      name: "EMPRESA EXEMPLO LTDA",
      document: "12345678000199",
    });
    expect(signerFromSubject("SignatureKit synthetic e-CPF")).toEqual({
      name: "SignatureKit synthetic e-CPF",
    });
    expect(signerFromSubject("NOME:123")).toEqual({ name: "NOME:123" });
    expect(signerFromSubject("   ")).toEqual({});
    expect(signerFromSubject(null)).toEqual({});
    expect(autoSigners({ name: "A" })).toEqual([{ name: "A" }, {}, {}, {}]);
  });

  it("explains the automatic placement in Portuguese", () => {
    expect(
      autoBadgeText({ source: "line", reason: "nameMatch", confidence: 0.914, notes: [] }),
    ).toBe("91% · pelo nome");
    expect(autoReasonText({ source: "line", reason: "documentMatch" })).toBe("pelo CPF");
    expect(autoReasonText({ source: "cell", reason: "roleMatch" })).toBe("pelo papel");
    expect(autoReasonText({ source: "line", reason: "documentOrder" })).toBe(
      "pela ordem do documento",
    );
    expect(autoReasonText({ source: "field", reason: "documentOrder" })).toBe(
      "campo de assinatura existente",
    );
    expect(autoReasonText({ source: "freeSpace", reason: "freeSpace" })).toBe("espaço livre");
    expect(hintLabel({ signer: 1, page: 0, rect: [0, 0, 1, 1], confidence: 0.736 })).toBe(
      "Signatário 2 · 74%",
    );
  });

  it("turns the holder's warnings into short status notes", () => {
    expect(autoWarningText({ _tag: "lowConfidence", signer: 0, confidence: 0.4 }, 0)).toBe(
      "Confiança baixa: confirme a posição antes de assinar",
    );
    expect(autoWarningText({ _tag: "lowConfidence", signer: 2, confidence: 0.4 }, 0)).toBeNull();
    expect(autoWarningText({ _tag: "scannedPage", page: 1 }, 1)).toBe(
      "Página digitalizada: confira a posição",
    );
    expect(autoWarningText({ _tag: "scannedPage", page: 1 }, 0)).toBeNull();
    expect(autoWarningText({ _tag: "noSpace", signer: 0 }, 0)).toBeNull();
    expect(autoWarningText({ _tag: "textUnknown", pages: [1] }, 0)).toBeNull();
    expect(autoWarningText({ _tag: "signerUnmatched", signer: 0 }, 0)).toBe(
      "Seu nome não aparece junto às linhas de assinatura",
    );
    expect(autoWarningText({ _tag: "ambiguousSigner", signer: 0 }, 0)).toBe(
      "Seu nome aparece em mais de um lugar: confira a posição",
    );
    expect(autoWarningText({ _tag: "noSignaturePlace" }, 0)).toBe(
      "Nenhuma linha ou campo de assinatura encontrado",
    );
    const plan: AutoPlan = {
      placements: [],
      warnings: [
        { _tag: "lowConfidence", signer: 0, confidence: 0.4 },
        { _tag: "lowConfidence", signer: 0, confidence: 0.4 },
        { _tag: "scannedPage", page: 0 },
        { _tag: "lowConfidence", signer: 1, confidence: 0.3 },
      ],
    };
    expect(autoNotes(plan, 0)).toEqual([
      "Confiança baixa: confirme a posição antes de assinar",
      "Página digitalizada: confira a posição",
    ]);
  });

  it("maps a plan to the editable holder stamp and ghost hints", () => {
    const withField: PlacementContext = {
      ...empty,
      fields: [{ name: "Contratante", signed: false, page: 0, rect: [300, 80, 500, 140] }],
      zones: [{ kind: "signature", name: "Contratante", page: 0, rect: [300, 80, 500, 140] }],
    };
    const plan: AutoPlan = {
      placements: [
        {
          signer: 0,
          placement: { page: 0, rect: [300, 80, 500, 140] },
          source: "field",
          reason: "nameMatch",
          confidence: 0.95,
          field: "Contratante",
          rubrics: [],
        },
        {
          signer: 1,
          placement: { page: 0, rect: [60, 300, 280, 370] },
          source: "line",
          reason: "documentOrder",
          confidence: 0.74,
          line: [40, 299, 300, 300],
          rubrics: [],
        },
        {
          signer: 2,
          placement: { page: 0, rect: [60, 500, 280, 570] },
          source: "freeSpace",
          reason: "freeSpace",
          confidence: 0.45,
          rubrics: [],
        },
      ],
      warnings: [{ _tag: "lowConfidence", signer: 2, confidence: 0.45 }],
    };
    const mapped = applyAutoPlan(unplaced(withField), plan);
    expect(mapped.placement).toEqual({
      existing: "Contratante",
      snap: "zone",
      page: 0,
      rect: [300, 80, 500, 140],
    });
    expect(mapped.auto).toEqual({
      source: "field",
      reason: "nameMatch",
      confidence: 0.95,
      notes: [],
    });
    expect(mapped.suggestions).toEqual([
      { signer: 1, page: 0, rect: [60, 300, 280, 370], confidence: 0.74 },
    ]);
    expect(mapped.summary?.text).toBe(
      "Posicionado automaticamente (95%, pelo nome). Encaixado no campo de assinatura Contratante.",
    );
    const moved = placeDocument(
      mapped,
      dragPlacement(mapped, mapped.placement ?? expect.fail("Missing placement"), {
        handle: "move",
        dx: 10,
        dy: 0,
        width: 595,
      }),
    );
    expect(moved.auto).toBeNull();
    expect(moved.suggestions).toEqual(mapped.suggestions);
    const kept = applyAutoPlan(mapped, {
      placements: [],
      warnings: [{ _tag: "noSpace", signer: 0 }],
    });
    expect(kept.placement).toEqual(mapped.placement);
    expect(kept.auto).toBeNull();
    expect(kept.suggestions).toEqual([]);
  });

  it("places the holder on the line captioned with their CPF and hints the other line", () => {
    const lines: PlacementContext = {
      ...empty,
      rules: [
        { page: 0, rect: [80, 300, 280, 301], width: 1 },
        { page: 0, rect: [320, 300, 520, 301], width: 1 },
      ],
      text: [
        { page: 0, rect: [120, 286, 240, 296], text: "Maria Souza Lima" },
        { page: 0, rect: [150, 274, 210, 284], text: "Contratada" },
        { page: 0, rect: [370, 286, 470, 296], text: "JOAO DA SILVA" },
        { page: 0, rect: [370, 274, 470, 284], text: "CPF 123.456.789-09" },
      ],
    };
    const planned = planDocument(unplaced(lines), {
      name: "JOAO DA SILVA",
      document: "12345678909",
    });
    const placement = planned.placement ?? expect.fail("Missing placement");
    expect(planned.auto?.reason).toBe("documentMatch");
    expect(placement.snap).toBe("signatureLine");
    expect((placement.rect[0] + placement.rect[2]) / 2).toBeCloseTo(420, 3);
    expect(placement.rect[1]).toBeCloseTo(301, 0);
    expect(planned.suggestions.map((hint) => hint.signer)).toEqual([1]);
    const ghost = planned.suggestions[0] ?? expect.fail("Missing ghost");
    expect((ghost.rect[0] + ghost.rect[2]) / 2).toBeCloseTo(180, 3);
  });
});
