import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";

import {
  analyzeCertidaoOcrPages,
  analyzeCertidaoPages,
  analyzeCertidaoPlacementContext,
  analyzeCertidaoText,
  CertidaoAnalysisSchema,
  parseCertidao,
  suggestCertidaoFilename,
} from "../src/certidoes.js";
import type { PlacementContext } from "../src/placement.js";
import type { OcrPageResult } from "../src/vision.js";

const referenceDate = "2026-04-10";

describe("certidoes classification and metadata extraction", () => {
  it.effect("classifies all 7 Brazilian procurement certificate types and validates schemas", () =>
    Effect.gen(function* () {
      const cndFederal = analyzeCertidaoText(
        `MINISTÉRIO DA FAZENDA
         Secretaria Especial da Receita Federal do Brasil
         Procuradoria-Geral da Fazenda Nacional
         CERTIDÃO NEGATIVA DE DÉBITOS RELATIVOS AOS TRIBUTOS FEDERAIS E À DÍVIDA ATIVA DA UNIÃO
         CNPJ: 12.345.678/0001-95
         Emitida às 14:22:10 do dia 01/04/2026.
         Válida até 28/09/2026.
         Código de controle da certidão: A1B2.C3D4.E5F6.7890`,
        { referenceDate },
      );
      yield* Schema.decodeUnknownEffect(CertidaoAnalysisSchema)(cndFederal);
      expect(cndFederal.kind).toBe("cndFederalPgfn");
      expect(cndFederal.cnpj).toBe("12345678000195");
      expect(cndFederal.issuedAt).toBe("2026-04-01");
      expect(cndFederal.validUntil).toBe("2026-09-28");
      expect(cndFederal.status).toBe("valid");
      expect(cndFederal.daysRemaining).toBe(171);
      expect(cndFederal.authenticityCode).toBe("A1B2.C3D4.E5F6.7890");
      expect(cndFederal.suggestedFilename).toBe(
        "CND_Federal_PGFN_12345678000195_val_2026-09-28.pdf",
      );

      const crfFgts = analyzeCertidaoText(
        `CAIXA ECONÔMICA FEDERAL
         Certificado de Regularidade do FGTS - CRF
         Inscrição: 11.222.333/0001-81
         Validade: 01/04/2026 a 20/04/2026
         Certificação Número: 20260401102030405060`,
        { referenceDate },
      );
      yield* Schema.decodeUnknownEffect(CertidaoAnalysisSchema)(crfFgts);
      expect(crfFgts.kind).toBe("crfFgts");
      expect(crfFgts.cnpj).toBe("11222333000181");
      expect(crfFgts.issuedAt).toBe("2026-04-01");
      expect(crfFgts.validUntil).toBe("2026-04-20");
      expect(crfFgts.status).toBe("expiringSoon");
      expect(crfFgts.daysRemaining).toBe(10);
      expect(crfFgts.authenticityCode).toBe("20260401102030405060");
      expect(crfFgts.suggestedFilename).toBe("CRF_FGTS_11222333000181_val_2026-04-20.pdf");

      const cndt = analyzeCertidaoText(
        `PODER JUDICIÁRIO - JUSTIÇA DO TRABALHO
         TRIBUNAL SUPERIOR DO TRABALHO
         CERTIDÃO NEGATIVA DE DÉBITOS TRABALHISTAS (CNDT)
         CNPJ: 11.444.777/0001-61
         Número da Certidão: 98765432/2026
         Emissão: 10/10/2025
         Validade: 08/04/2026`,
        { referenceDate },
      );
      yield* Schema.decodeUnknownEffect(CertidaoAnalysisSchema)(cndt);
      expect(cndt.kind).toBe("cndtTrabalhista");
      expect(cndt.cnpj).toBe("11444777000161");
      expect(cndt.issuedAt).toBe("2025-10-10");
      expect(cndt.validUntil).toBe("2026-04-08");
      expect(cndt.status).toBe("expired");
      expect(cndt.daysRemaining).toBe(-2);
      expect(cndt.authenticityCode).toBe("98765432/2026");
      expect(cndt.suggestedFilename).toBe("CNDT_Trabalhista_11444777000161_val_2026-04-08.pdf");

      const cndEstadual = analyzeCertidaoText(
        `SECRETARIA DE ESTADO DA FAZENDA - SEFAZ/SP
         Certidão Negativa de Débitos Tributários Não Inscritos na Dívida Ativa Estadual
         Tributos Estaduais (ICMS)
         CNPJ: 12.345.678/0001-95
         Data de Emissão: 01 de abril de 2026
         Válida até 30 de setembro de 2026
         Código de Verificação: EST-2026-889911`,
        { referenceDate },
      );
      yield* Schema.decodeUnknownEffect(CertidaoAnalysisSchema)(cndEstadual);
      expect(cndEstadual.kind).toBe("cndEstadual");
      expect(cndEstadual.issuedAt).toBe("2026-04-01");
      expect(cndEstadual.validUntil).toBe("2026-09-30");
      expect(cndEstadual.status).toBe("valid");
      expect(cndEstadual.authenticityCode).toBe("EST-2026-889911");
      expect(cndEstadual.suggestedFilename).toBe("CND_Estadual_12345678000195_val_2026-09-30.pdf");

      const cndMunicipal = analyzeCertidaoText(
        `PREFEITURA DO MUNICÍPIO DE SÃO PAULO
         SECRETARIA MUNICIPAL DA FAZENDA
         Certidão Conjunta de Débitos de Tributos Mobiliários e Tributos Municipais (ISS)
         CNPJ: 11.222.333/0001-81
         Emitida em 15 de março de 2026
         Vencimento: 15 de setembro de 2026
         Código de Autenticidade: MUN99887766`,
        { referenceDate },
      );
      yield* Schema.decodeUnknownEffect(CertidaoAnalysisSchema)(cndMunicipal);
      expect(cndMunicipal.kind).toBe("cndMunicipal");
      expect(cndMunicipal.issuedAt).toBe("2026-03-15");
      expect(cndMunicipal.validUntil).toBe("2026-09-15");
      expect(cndMunicipal.status).toBe("valid");
      expect(cndMunicipal.suggestedFilename).toBe(
        "CND_Municipal_11222333000181_val_2026-09-15.pdf",
      );

      const cartaoCnpj = analyzeCertidaoText(
        `REPÚBLICA FEDERATIVA DO BRASIL
         CADASTRO NACIONAL DA PESSOA JURÍDICA
         COMPROVANTE DE INSCRIÇÃO E DE SITUAÇÃO CADASTRAL
         NÚMERO DE INSCRIÇÃO: 11.222.333/0001-81
         DATA DE ABERTURA: 10/02/2018
         SITUAÇÃO CADASTRAL: ATIVA
         Data da consulta: 10/04/2026`,
        { referenceDate },
      );
      yield* Schema.decodeUnknownEffect(CertidaoAnalysisSchema)(cartaoCnpj);
      expect(cartaoCnpj.kind).toBe("cartaoCnpj");
      expect(cartaoCnpj.cnpj).toBe("11222333000181");
      expect(cartaoCnpj.issuedAt).toBe("2026-04-10");
      expect(cartaoCnpj.validUntil).toBeUndefined();
      expect(cartaoCnpj.status).toBe("unknown");
      expect(cartaoCnpj.suggestedFilename).toBe("Cartao_CNPJ_11222333000181_em_2026-04-10.pdf");

      const falencia = analyzeCertidaoText(
        `TRIBUNAL DE JUSTIÇA DO ESTADO DE MINAS GERAIS
         CERTIDÃO ESTADUAL DE DISTRIBUIÇÃO CÍVEL
         AÇÕES DE FALÊNCIA, CONCORDATA E RECUPERAÇÃO JUDICIAL E EXTRAJUDICIAL
         CNPJ: 12.345.678/0001-95
         Expedida em 1º de abril de 2026
         Validade: 30/06/2026
         Chave de Autenticação: TJMG-4455-6677`,
        { referenceDate },
      );
      yield* Schema.decodeUnknownEffect(CertidaoAnalysisSchema)(falencia);
      expect(falencia.kind).toBe("falenciaRecuperacao");
      expect(falencia.cnpj).toBe("12345678000195");
      expect(falencia.issuedAt).toBe("2026-04-01");
      expect(falencia.validUntil).toBe("2026-06-30");
      expect(falencia.status).toBe("valid");
      expect(falencia.authenticityCode).toBe("TJMG-4455-6677");
      expect(falencia.suggestedFilename).toBe(
        "Certidao_Falencia_Recuperacao_12345678000195_val_2026-06-30.pdf",
      );

      const unknown = analyzeCertidaoText("Contrato de prestação de serviços de software.", {
        referenceDate,
      });
      yield* Schema.decodeUnknownEffect(CertidaoAnalysisSchema)(unknown);
      expect(unknown.kind).toBe("unknown");
      expect(unknown.status).toBe("unknown");
      expect(unknown.cnpj).toBeUndefined();
      expect(unknown.suggestedFilename).toBe("Certidao.pdf");
    }),
  );

  it("handles expiringSoon threshold boundaries and rejects invalid CNPJs and impossible dates", () => {
    const expired = analyzeCertidaoText("Validade: 09/04/2026", { referenceDate: "2026-04-10" });
    expect(expired.status).toBe("expired");
    expect(expired.daysRemaining).toBe(-1);

    const today = analyzeCertidaoText("Validade: 10/04/2026", { referenceDate: "2026-04-10" });
    expect(today.status).toBe("expiringSoon");
    expect(today.daysRemaining).toBe(0);

    const boundary = analyzeCertidaoText("Validade: 25/04/2026", { referenceDate: "2026-04-10" });
    expect(boundary.status).toBe("expiringSoon");
    expect(boundary.daysRemaining).toBe(15);

    const beyond = analyzeCertidaoText("Validade: 26/04/2026", { referenceDate: "2026-04-10" });
    expect(beyond.status).toBe("valid");
    expect(beyond.daysRemaining).toBe(16);

    const customWindow = analyzeCertidaoText("Validade: 26/04/2026", {
      referenceDate: "2026-04-10",
      expiringSoonDays: 30,
    });
    expect(customWindow.status).toBe("expiringSoon");

    const invalidCnpjAndDate = analyzeCertidaoText(
      "PGFN Tributos Federais e Dívida Ativa da União CNPJ 12.345.678/0001-99 Válida até 31/02/2026",
      { referenceDate: "2026-04-10" },
    );
    expect(invalidCnpjAndDate.kind).toBe("cndFederalPgfn");
    expect(invalidCnpjAndDate.cnpj).toBeUndefined();
    expect(invalidCnpjAndDate.validUntil).toBeUndefined();
    expect(invalidCnpjAndDate.status).toBe("unknown");
    expect(invalidCnpjAndDate.suggestedFilename).toBe("CND_Federal_PGFN.pdf");
  });

  it("analyzes OcrPageResult streams, page arrays, and PlacementContext", () => {
    const ocrPages: ReadonlyArray<OcrPageResult> = [
      {
        pageIndex: 0,
        orientation: 0,
        words: [
          { text: "PROCURADORIA-GERAL", box: [0.1, 0.1, 0.4, 0.12], confidence: 0.96 },
          { text: "DA", box: [0.41, 0.1, 0.45, 0.12], confidence: 0.99 },
          { text: "FAZENDA", box: [0.46, 0.1, 0.6, 0.12], confidence: 0.95 },
          { text: "NACIONAL", box: [0.61, 0.1, 0.78, 0.12], confidence: 0.97 },
          { text: "CNPJ:", box: [0.1, 0.2, 0.18, 0.22], confidence: 0.98 },
          { text: "11.222.333/0001-81", box: [0.2, 0.2, 0.45, 0.22], confidence: 0.94 },
          { text: "Válida", box: [0.1, 0.3, 0.2, 0.32], confidence: 0.95 },
          { text: "até", box: [0.21, 0.3, 0.26, 0.32], confidence: 0.95 },
          { text: "31", box: [0.27, 0.3, 0.31, 0.32], confidence: 0.98 },
          { text: "de", box: [0.32, 0.3, 0.35, 0.32], confidence: 0.99 },
          { text: "dezembro", box: [0.36, 0.3, 0.5, 0.32], confidence: 0.95 },
          { text: "de", box: [0.51, 0.3, 0.54, 0.32], confidence: 0.99 },
          { text: "2026", box: [0.55, 0.3, 0.62, 0.32], confidence: 0.99 },
        ],
      },
    ];

    const fromOcr = analyzeCertidaoOcrPages(ocrPages, { referenceDate: "2026-04-10" });
    expect(fromOcr.kind).toBe("cndFederalPgfn");
    expect(fromOcr.cnpj).toBe("11222333000181");
    expect(fromOcr.validUntil).toBe("2026-12-31");
    expect(fromOcr.status).toBe("valid");
    expect(fromOcr.suggestedFilename).toBe("CND_Federal_PGFN_11222333000181_val_2026-12-31.pdf");

    const fromPages = analyzeCertidaoPages(
      ["CAIXA ECONÔMICA FEDERAL", "Certificado de Regularidade do FGTS CNPJ 12.345.678/0001-95"],
      { referenceDate: "2026-04-10" },
    );
    expect(fromPages.kind).toBe("crfFgts");
    expect(fromPages.cnpj).toBe("12345678000195");

    const context: PlacementContext = {
      pages: [{ pageIndex: 0, mediaBox: [0, 0, 595, 842], cropBox: [0, 0, 595, 842], rotate: 0 }],
      text: [
        { page: 0, rect: [50, 750, 450, 764], text: "CERTIDÃO NEGATIVA DE DÉBITOS TRABALHISTAS" },
        {
          page: 0,
          rect: [50, 720, 260, 734],
          text: "CNPJ 11.444.777/0001-61 Validade: 30/08/2026",
        },
      ],
      rules: [],
      images: [],
      textPages: [0],
      textLimited: false,
      fields: [],
      zones: [],
    };
    const fromContext = analyzeCertidaoPlacementContext(context, { referenceDate: "2026-04-10" });
    expect(fromContext.kind).toBe("cndtTrabalhista");
    expect(fromContext.cnpj).toBe("11444777000161");
    expect(fromContext.validUntil).toBe("2026-08-30");
    expect(fromContext.status).toBe("valid");

    expect(
      suggestCertidaoFilename({
        kind: "cndFederalPgfn",
        cnpj: "12345678000199",
        validUntil: "2026-12-31",
      }),
    ).toBe("CND_Federal_PGFN_12345678000199_val_2026-12-31.pdf");
  });

  it.effect("extracts and validates 2026 alphanumeric CNPJs in certidoes", () =>
    Effect.gen(function* () {
      const analysis = analyzeCertidaoText(
        `REPÚBLICA FEDERATIVA DO BRASIL
         CADASTRO NACIONAL DA PESSOA JURÍDICA
         COMPROVANTE DE INSCRIÇÃO E DE SITUAÇÃO CADASTRAL
         NÚMERO DE INSCRIÇÃO: 12.ABC.345/01DE-35
         SITUAÇÃO CADASTRAL: ATIVA
         Data da consulta: 15/07/2026`,
        { referenceDate: "2026-07-15" },
      );
      yield* Schema.decodeUnknownEffect(CertidaoAnalysisSchema)(analysis);
      expect(analysis.kind).toBe("cartaoCnpj");
      expect(analysis.cnpj).toBe("12ABC34501DE35");
      expect(analysis.suggestedFilename).toBe("Cartao_CNPJ_12ABC34501DE35_em_2026-07-15.pdf");

      const labeled = analyzeCertidaoText(
        `PROCURADORIA-GERAL DA FAZENDA NACIONAL
         CERTIDÃO NEGATIVA DE DÉBITOS RELATIVOS AOS TRIBUTOS FEDERAIS E À DÍVIDA ATIVA DA UNIÃO
         CNPJ: 12abc34501de35
         Válida até 31/12/2026`,
        { referenceDate: "2026-07-15" },
      );
      yield* Schema.decodeUnknownEffect(CertidaoAnalysisSchema)(labeled);
      expect(labeled.cnpj).toBe("12ABC34501DE35");
      expect(labeled.suggestedFilename).toBe("CND_Federal_PGFN_12ABC34501DE35_val_2026-12-31.pdf");
    }),
  );

  it.effect("checks validity ranges, holder CNPJs and wrapped CNDT titles", () =>
    Effect.gen(function* () {
      expect(parseCertidao).toBe(analyzeCertidaoText);
      const future = parseCertidao(
        `CERTIDÃO NEGATIVA DE DÉBITOS RELATIVOS AOS TRIBUTOS FEDERAIS E À DÍVIDA ATIVA DA UNIÃO
         Procuradoria-Geral da Fazenda Nacional
         Validade: 01/05/2026 a 30/10/2026`,
        { referenceDate },
      );
      yield* Schema.decodeUnknownEffect(CertidaoAnalysisSchema)(future);
      expect(future).toMatchObject({
        status: "notYetValid",
        validFrom: "2026-05-01",
        validUntil: "2026-10-30",
      });
      const current = parseCertidao(`PGFN Validade: 01/04/2026 a 30/10/2026`, { referenceDate });
      expect(current.status).toBe("valid");
      for (const range of ["30/10/2026 a 01/04/2026", "31/02/2026 a 30/10/2026"]) {
        const rejected = parseCertidao(`PGFN Validade: ${range}`, { referenceDate });
        yield* Schema.decodeUnknownEffect(CertidaoAnalysisSchema)(rejected);
        expect(rejected.status, range).toBe("unknown");
        expect(rejected.validUntil, range).toBeUndefined();
        expect(rejected.validFrom, range).toBeUndefined();
      }

      const holder = parseCertidao(
        `Certidão Negativa de Débitos
Trabalhistas
         Emissor: 11.222.333/0001-81
         CNPJ: 34785515000166
         Válida até 30/09/2026`,
        { referenceDate },
      );
      expect(holder.kind).toBe("cndtTrabalhista");
      expect(holder.cnpj).toBe("34785515000166");
      expect(
        parseCertidao(`CNDT\nEmissor: 11.222.333/0001-81\nCNPJ: 34.785.515/0001-66`, {
          referenceDate,
        }).cnpj,
      ).toBe("34785515000166");
      expect(parseCertidao(`CNDT CNPJ: 11.222.333/0001-81`, { referenceDate }).cnpj).toBe(
        "11222333000181",
      );
    }),
  );
});
