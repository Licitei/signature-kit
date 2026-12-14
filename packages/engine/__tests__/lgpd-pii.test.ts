import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";

import {
  isValidCnpj,
  isValidCpf,
  PiiFindingSchema,
  PiiPageRedactionSchema,
  PiiScanOptionsSchema,
  scanOcrPagesForPii,
  scanPlacementContextForPii,
  scanTextForPii,
  toPageRedactions,
} from "../src/lgpd-pii.js";
import type { PlacementContext, PlacementPage } from "../src/placement.js";
import type { OcrPageResult } from "../src/vision.js";

const a4: PlacementPage = {
  pageIndex: 0,
  mediaBox: [0, 0, 595, 842],
  cropBox: [0, 0, 595, 842],
  rotate: 0,
};

const makeContext = (
  pages: ReadonlyArray<PlacementPage>,
  text: PlacementContext["text"],
): PlacementContext => ({
  pages: [...pages],
  text,
  rules: [],
  images: [],
  textPages: pages.map((page) => page.pageIndex),
  textLimited: false,
  fields: [],
  zones: [],
});

describe("lgpd-pii mathematical validation", () => {
  it("validates CPF Mod-11 check digits and rejects repeated sequences", () => {
    expect(isValidCpf("529.982.247-25")).toBe(true);
    expect(isValidCpf("52998224725")).toBe(true);
    expect(isValidCpf("111.444.777-35")).toBe(true);
    expect(isValidCpf("123.456.789-09")).toBe(true);

    expect(isValidCpf("529.982.247-26")).toBe(false);
    expect(isValidCpf("123.456.789-00")).toBe(false);
    expect(isValidCpf("000.000.000-00")).toBe(false);
    expect(isValidCpf("111.111.111-11")).toBe(false);
    expect(isValidCpf("999.999.999-99")).toBe(false);
    expect(isValidCpf("1234567890")).toBe(false);
    expect(isValidCpf("123456789012")).toBe(false);
    expect(isValidCpf("529.982.247-2a")).toBe(false);
  });

  it("validates CNPJ Mod-11 check digits and rejects repeated sequences", () => {
    expect(isValidCnpj("11.222.333/0001-81")).toBe(true);
    expect(isValidCnpj("11222333000181")).toBe(true);
    expect(isValidCnpj("12.345.678/0001-95")).toBe(true);
    expect(isValidCnpj("11.444.777/0001-61")).toBe(true);

    expect(isValidCnpj("11.222.333/0001-82")).toBe(false);
    expect(isValidCnpj("12.345.678/0001-99")).toBe(false);
    expect(isValidCnpj("00.000.000/0000-00")).toBe(false);
    expect(isValidCnpj("11.111.111/1111-11")).toBe(false);
    expect(isValidCnpj("1122233300018")).toBe(false);
    expect(isValidCnpj("11.222.333/0001-8x")).toBe(false);
    expect(isValidCnpj("12.ABC.345/01DE-35")).toBe(true);
    expect(isValidCnpj("12abc34501de35")).toBe(true);
    expect(isValidCnpj("12.ABC.345/01DE-36")).toBe(false);
    expect(isValidCnpj("12.ABC.345/01DE-3A")).toBe(false);
    expect(isValidCnpj("AA.AAA.AAA/AAAA-AA")).toBe(false);
  });
});

describe("lgpd-pii detection, masking, allowlisting, and redaction conversion", () => {
  it.effect(
    "detects multi-word PII spans, computes exact union rects, and never leaks raw PII",
    () =>
      Effect.gen(function* () {
        const options = yield* Schema.decodeUnknownEffect(PiiScanOptionsSchema)({
          paddingPt: 2,
        });
        const context = makeContext(
          [a4],
          [
            { page: 0, rect: [50, 740, 82, 752], text: "CPF:" },
            { page: 0, rect: [86, 740, 170, 752], text: "529.982.247-25" },
            { page: 0, rect: [50, 710, 76, 722], text: "(11)" },
            { page: 0, rect: [80, 710, 152, 722], text: "98765-4321" },
            { page: 0, rect: [50, 680, 72, 692], text: "RG:" },
            { page: 0, rect: [76, 680, 148, 692], text: "12.345.678-9" },
            { page: 0, rect: [50, 650, 220, 662], text: "joao.silva@empresa.com.br" },
            { page: 0, rect: [50, 620, 78, 632], text: "CEP:" },
            { page: 0, rect: [82, 620, 138, 632], text: "01310-100" },
            { page: 0, rect: [50, 590, 190, 602], text: "11.222.333/0001-81" },
            { page: 0, rect: [50, 560, 190, 572], text: "CPF: 123.456.789-00" },
            { page: 0, rect: [50, 530, 190, 542], text: "CNPJ: 11.222.333/0001-99" },
          ],
        );

        const findings = scanPlacementContextForPii(context, options);
        for (const finding of findings) {
          yield* Schema.decodeUnknownEffect(PiiFindingSchema)(finding);
        }

        expect(findings.map((finding) => finding.kind)).toEqual([
          "cpf",
          "phone",
          "rg",
          "email",
          "cep",
          "cnpj",
        ]);

        const cpf = findings[0];
        expect(cpf?.maskedPreview).toBe("***.982.247-**");
        expect(cpf?.wordIndexes).toEqual([1]);
        expect(cpf?.rect).toEqual([84, 738, 172, 754]);

        const phone = findings[1];
        expect(phone?.maskedPreview).toBe("(11) *****-4321");
        expect(phone?.wordIndexes).toEqual([2, 3]);
        expect(phone?.rect).toEqual([48, 708, 154, 724]);

        const rg = findings[2];
        expect(rg?.maskedPreview).toBe("**.***.**8-9");
        expect(rg?.wordIndexes).toEqual([5]);
        expect(rg?.rect).toEqual([74, 678, 150, 694]);

        const email = findings[3];
        expect(email?.maskedPreview).toBe("jo***@empresa.com.br");
        expect(email?.wordIndexes).toEqual([6]);

        const cep = findings[4];
        expect(cep?.maskedPreview).toBe("*****-100");
        expect(cep?.wordIndexes).toEqual([8]);

        const cnpj = findings[5];
        expect(cnpj?.maskedPreview).toBe("**.***.333/0001-**");
        expect(cnpj?.wordIndexes).toEqual([9]);

        for (const finding of findings) {
          expect(finding.maskedPreview).not.toContain("529.982.247-25");
          expect(finding.maskedPreview).not.toContain("98765");
          expect(finding.maskedPreview).not.toContain("12.345.678");
          expect(finding.maskedPreview).not.toContain("joao.silva");
          expect(finding.maskedPreview).not.toContain("01310");
          expect(finding.maskedPreview).not.toContain("11.222");
        }

        const redactions = toPageRedactions(findings);
        expect(redactions).toHaveLength(1);
        expect(redactions[0]?.pageIndex).toBe(0);
        expect(redactions[0]?.rects).toHaveLength(6);
        for (const entry of redactions) {
          yield* Schema.decodeUnknownEffect(PiiPageRedactionSchema)(entry);
        }
      }),
  );

  it("allowlists company CNPJ via allowDigits while scrubbing personal PII", () => {
    const context = makeContext(
      [a4],
      [
        {
          page: 0,
          rect: [50, 700, 500, 714],
          text: "Empresa XYZ CNPJ 11.222.333/0001-81 representada por CPF 529.982.247-25 e contato maria.souza@cliente.com.br",
        },
      ],
    );

    const findings = scanPlacementContextForPii(context, {
      allowDigits: ["11.222.333/0001-81"],
      paddingPt: 0,
    });

    expect(findings.map((finding) => finding.kind)).toEqual(["cpf", "email"]);
    expect(findings[0]?.maskedPreview).toBe("***.982.247-**");
    expect(findings[1]?.maskedPreview).toBe("ma***@cliente.com.br");
    expect((findings[0]?.rect[2] ?? 0) < (findings[1]?.rect[0] ?? 0)).toBe(true);
  });

  it("scans OCR words on scanned pages and converts normalized boxes into PDF rects", () => {
    const page0: PlacementPage = a4;
    const page1: PlacementPage = {
      pageIndex: 1,
      mediaBox: [0, 0, 595, 842],
      cropBox: [0, 0, 595, 842],
      rotate: 90,
    };
    const ocrPages: ReadonlyArray<OcrPageResult> = [
      {
        pageIndex: 0,
        orientation: 0,
        words: [
          { text: "CPF:", box: [0.1, 0.2, 0.16, 0.22], confidence: 0.99 },
          { text: "111.444.777-35", box: [0.17, 0.2, 0.35, 0.22], confidence: 0.91 },
          { text: "(21)", box: [0.1, 0.3, 0.15, 0.32], confidence: 0.93 },
          { text: "99887-6655", box: [0.16, 0.3, 0.31, 0.32], confidence: 0.87 },
        ],
      },
      {
        pageIndex: 1,
        orientation: 90,
        words: [{ text: "ana.lima@gov.br", box: [0.2, 0.1, 0.45, 0.13], confidence: 0.94 }],
      },
    ];

    const findings = scanOcrPagesForPii([page0, page1], ocrPages, { paddingPt: 1 });
    expect(findings).toHaveLength(3);

    const ocrCpf = findings[0];
    expect(ocrCpf?.pageIndex).toBe(0);
    expect(ocrCpf?.kind).toBe("cpf");
    expect(ocrCpf?.wordIndexes).toEqual([1]);
    expect(ocrCpf?.confidence).toBeCloseTo(0.91, 4);
    expect(ocrCpf?.rect[0]).toBeCloseTo(0.17 * 595 - 1, 2);
    expect(ocrCpf?.rect[2]).toBeCloseTo(0.35 * 595 + 1, 2);

    const ocrPhone = findings[1];
    expect(ocrPhone?.pageIndex).toBe(0);
    expect(ocrPhone?.kind).toBe("phone");
    expect(ocrPhone?.wordIndexes).toEqual([2, 3]);
    expect(ocrPhone?.confidence).toBeCloseTo(0.87, 4);
    expect(ocrPhone?.maskedPreview).toBe("(21) *****-6655");

    const ocrEmail = findings[2];
    expect(ocrEmail?.pageIndex).toBe(1);
    expect(ocrEmail?.kind).toBe("email");
    expect(ocrEmail?.maskedPreview).toBe("an***@gov.br");

    const grouped = toPageRedactions(findings);
    expect(grouped.map((entry) => entry.pageIndex)).toEqual([0, 1]);
    expect(grouped[0]?.rects).toHaveLength(2);
    expect(grouped[1]?.rects).toHaveLength(1);
  });

  it("supports filtering to selected PII kinds only", () => {
    const context = makeContext(
      [a4],
      [
        {
          page: 0,
          rect: [40, 700, 480, 714],
          text: "CPF 529.982.247-25 CEP 01310-100 email dev@licitei.com.br",
        },
      ],
    );
    const onlyEmail = scanPlacementContextForPii(context, { kinds: ["email"] });
    expect(onlyEmail.map((finding) => finding.kind)).toEqual(["email"]);
  });

  it("detects 2026 alphanumeric CNPJs and supports allowlisting and optional bare 11-digit CPFs", () => {
    const context = makeContext(
      [a4],
      [
        {
          page: 0,
          rect: [40, 740, 500, 754],
          text: "Fornecedor 12.ABC.345/01DE-35 e filial CNPJ 12ABC34501DE35",
        },
        {
          page: 0,
          rect: [40, 700, 500, 714],
          text: "Responsavel 52998224725 protocolo 12345678900 codigo 12ABC34501DE35",
        },
      ],
    );

    const defaultFindings = scanPlacementContextForPii(context, { paddingPt: 0 });
    expect(defaultFindings.map((finding) => finding.kind)).toEqual(["cnpj", "cnpj"]);
    expect(defaultFindings[0]?.maskedPreview).toBe("**.***.345/01DE-**");
    expect(defaultFindings[1]?.maskedPreview).toBe("**.***.345/01DE-**");

    const withBareCpf = scanPlacementContextForPii(context, {
      paddingPt: 0,
      includeBareCpf: true,
      allowDigits: ["12.ABC.345/01DE-35"],
    });
    expect(withBareCpf.map((finding) => finding.kind)).toEqual(["cpf"]);
    expect(withBareCpf[0]?.maskedPreview).toBe("***.982.247-**");
  });

  it("detects unmasked CNPJ and RG values right after their labels", () => {
    expect(isValidCnpj("34785515000166")).toBe(true);
    const cnpj = scanTextForPii("CNPJ 34785515000166");
    expect(cnpj.map(({ kind, start, end }) => ({ kind, start, end }))).toEqual([
      { kind: "cnpj", start: 5, end: 19 },
    ]);
    expect(scanTextForPii("CNPJ:34785515000166").map(({ kind }) => kind)).toEqual(["cnpj"]);
    const rg = scanTextForPii("RG 1234567890", { kinds: ["rg"] });
    expect(rg.map(({ kind, start, end }) => ({ kind, start, end }))).toEqual([
      { kind: "rg", start: 3, end: 13 },
    ]);
    expect(scanTextForPii("RG 12.345.678-9", { kinds: ["rg"] })).toHaveLength(1);
    expect(scanTextForPii("XCNPJ34785515000166Z")).toEqual([]);
  });
});
