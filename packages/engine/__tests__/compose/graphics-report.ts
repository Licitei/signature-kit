import { Schema } from "effect";
import * as Graphics from "../../dist/graphics.js";
import type { BarcodeOptions, ChartSpec, KpiSpec, QrCodeOptions } from "../../dist/graphics.js";
import { component } from "../../dist/pdf-ui.js";
import type { H } from "../../dist/pdf-ui.js";

const Chart = <M>(h: H<M>, spec: ChartSpec) => h.fragment.nodes([Graphics.Chart(spec)]);
const KpiTile = <M>(h: H<M>, spec: KpiSpec, style: Parameters<typeof Graphics.KpiTile>[1] = {}) =>
  h.fragment.nodes([Graphics.KpiTile(spec, style)]);
const QrCode = <M>(h: H<M>, data: string, options: QrCodeOptions = {}) =>
  h.fragment.nodes([Graphics.QrCode(data, options)]);
const Barcode = <M>(h: H<M>, data: string, options: BarcodeOptions = {}) =>
  h.fragment.nodes([Graphics.Barcode(data, options)]);

export const companyLogo = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 220 48" width="220" height="48">
  <defs>
    <linearGradient id="sky" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#1f6f5c"/>
      <stop offset="1" stop-color="#3fb38f"/>
    </linearGradient>
  </defs>
  <rect x="2" y="4" width="40" height="40" rx="9" fill="url(#sky)"/>
  <path d="M10 34 L19 18 L25 27 L29 21 L35 34 Z" fill="#ffffff"/>
  <circle cx="31" cy="13" r="3.2" fill="#ffffff" opacity="0.85"/>
  <path d="M54 15h6.2c4.6 0 7.4 2.2 7.4 5.9 0 3.8-2.8 6.1-7.4 6.1h-2.6v6.9H54z M57.6 18.2v5.6h2.5c2.4 0 3.8-1 3.8-2.8 0-1.8-1.4-2.8-3.8-2.8z" fill="#142127"/>
  <path d="M72 15h3.6v15.7h8.3v3.2H72z" fill="#142127"/>
  <path d="M88 15h12.6v3.2h-9v4.2h8.1v3.1h-8.1v5.2h9.2v3.2H88z" fill="#142127"/>
  <path d="M104 15h3.4l8.4 12.2V15h3.5v18.9h-3.3l-8.5-12.3v12.3H104z" fill="#142127"/>
  <path d="M124 15h3.6v18.9H124z" fill="#142127"/>
  <path d="M132 15h3.6v7.6h8.4V15h3.6v18.9H144v-8.1h-8.4v8.1H132z" fill="#142127"/>
  <path d="M152 15h12.6v3.2h-9v4.2h8.1v3.1h-8.1v5.2h9.2v3.2H152z" fill="#142127"/>
  <path d="M168 15h3.6l4.4 13.6L180.4 15h3.6l-6.4 18.9h-3.3z" fill="#1f6f5c"/>
  <line x1="54" y1="40" x2="184" y2="40" stroke="#3fb38f" stroke-width="1.6" stroke-linecap="round" stroke-dasharray="6 3"/>
</svg>`;

const months = [
  "2026-01-01",
  "2026-02-01",
  "2026-03-01",
  "2026-04-01",
  "2026-05-01",
  "2026-06-01",
  "2026-07-01",
  "2026-08-01",
  "2026-09-01",
  "2026-10-01",
  "2026-11-01",
  "2026-12-01",
];

const rows = [
  ["PE 041/2026", "Pavimentação de vias urbanas", "Pref. Rio Claro", "R$ 2,4 mi", "Vencida"],
  ["CC 007/2026", "Reforma do bloco cirúrgico", "Hosp. Central", "R$ 1,1 mi", "Em recurso"],
  ["PE 112/2026", "Manutenção predial preventiva", "UF Planalto", "R$ 860 mil", "Vencida"],
  ["DE 019/2026", "Drenagem pluvial emergencial", "Saneamento", "R$ 430 mil", "Perdida"],
];
const widths = [62, 190, 86, 80, 76];

const tableRow = <M>(h: H<M>, cells: readonly string[], header: boolean) =>
  h.row
    .style({
      gap: 8,
      padding: [5, 0, 5, 0],
      ...(header ? {} : { borderBottomWidth: 0.5, borderColor: "line" }),
    })
    .children(
      ...cells.map((cell, index) =>
        h.text
          .style({
            fontSize: header ? "caption" : "small",
            fontWeight: header ? 700 : index === 1 ? 600 : 400,
            color: header ? "muted" : "ink",
            width: widths[index],
            grow: index === 1 ? 1 : 0,
            textAlign: index >= 3 ? "right" : "left",
          })
          .children(cell),
      ),
    );

const heading = <M>(h: H<M>, title: string, caption: string) =>
  h.view
    .style({ gap: 2 })
    .children(
      h.text.style({ fontSize: 13, fontWeight: 700, color: "ink" }).children(title),
      h.text.style({ fontSize: "small", color: "muted" }).children(caption),
    );

const bands = <M>(h: H<M>) => [
  h.header.children(
    h.row
      .style({
        align: "center",
        gap: 12,
        padding: [0, 0, 10, 0],
        margin: [0, 0, 14, 0],
        borderColor: "line",
        borderBottomWidth: 0.75,
      })
      .children(
        h.svg.source(companyLogo).style({ width: 150 }),
        h.view
          .style({ grow: 1, gap: 2 })
          .children(
            h.text
              .style({ fontSize: 15, fontWeight: 700, textAlign: "right" })
              .children("Relatório de Licitações"),
            h.text
              .style({ fontSize: "small", color: "muted", textAlign: "right" })
              .children("Exercício 2026 · consolidado em 07/12/2026"),
          ),
      ),
  ),
  h.footer.children(
    h.row
      .style({ align: "center" })
      .children(
        h.text
          .style({ fontSize: "caption", color: "muted", grow: 1 })
          .children("Relatório sintético · dados inventados para demonstração"),
        h.text
          .style({ fontSize: "caption", color: "muted", textAlign: "right", width: 120 })
          .children("Página ", h.pageNumber, " de ", h.totalPages),
      ),
  ),
];

const report = <M>(h: H<M>) => {
  const kpi = (spec: KpiSpec) => KpiTile(h, spec, { basis: 1, grow: 1 });
  const kpis = h.row.style({ gap: 10 }).children(
    kpi({
      label: "Licitações disputadas",
      value: 148,
      delta: 0.124,
      trend: [8, 9, 11, 10, 12, 13, 12, 14, 13, 15, 16, 15],
    }),
    kpi({
      label: "Taxa de vitória",
      value: 0.236,
      format: { style: "percent", fractionDigits: 1 },
      delta: 2.1,
      deltaFormat: { style: "number", fractionDigits: 1, suffix: " p.p." },
      trend: [0.18, 0.19, 0.2, 0.21, 0.2, 0.22, 0.23, 0.22, 0.24, 0.23, 0.25, 0.24],
    }),
    kpi({
      label: "Valor adjudicado",
      value: 18_420_000,
      format: { style: "currency", fractionDigits: 0 },
      delta: 0.083,
      trend: [1.1, 1.3, 1.2, 1.4, 1.5, 1.4, 1.6, 1.7, 1.5, 1.8, 1.9, 2.0],
    }),
    kpi({
      label: "Prazo médio",
      value: 4.2,
      format: { fractionDigits: 1, suffix: " dias" },
      delta: -0.6,
      deltaFormat: { fractionDigits: 1, suffix: " dia" },
      goodWhen: "down",
      trend: [5.4, 5.2, 5.1, 5.0, 4.9, 4.8, 4.8, 4.6, 4.5, 4.4, 4.3, 4.2],
    }),
  );
  const line = Chart(h, {
    type: "area",
    title: "Valor adjudicado por mês",
    subtitle: "Contratos homologados em 2026, em reais",
    x: { kind: "time", dates: months },
    series: [
      {
        name: "Obras",
        values: [820, 910, 1040, 980, 1210, 1180, 1320, 1290, 1460, 1510, 1630, 1720].map(
          (value) => value * 1000,
        ),
      },
      {
        name: "Serviços",
        values: [410, 380, 450, 520, 480, 560, 590, 610, 580, 640, 700, 690].map(
          (value) => value * 1000,
        ),
      },
    ],
    smooth: true,
    valueFormat: { style: "currency" },
    targets: [{ value: 1_500_000, label: "Meta mensal de obras" }],
    aspect: 0.36,
    source: "Fonte: portais de compras públicas (dados sintéticos).",
  });
  const modalities = Chart(h, {
    type: "bar",
    title: "Propostas por modalidade",
    subtitle: "Quantidade de propostas enviadas",
    categories: [
      "Pregão eletrônico",
      "Concorrência",
      "Dispensa eletrônica",
      "Credenciamento",
      "Leilão",
    ],
    series: [
      { name: "2025", values: [64, 22, 31, 9, 4] },
      { name: "2026", values: [79, 27, 26, 12, 4] },
    ],
    labels: "all",
    aspect: 0.62,
  });
  const agencies = Chart(h, {
    type: "bar",
    orientation: "horizontal",
    title: "Maiores órgãos por valor adjudicado",
    categories: [
      "Secretaria de Infraestrutura do Estado",
      "Prefeitura Municipal de Rio Claro",
      "Universidade Federal do Planalto",
      "Companhia de Saneamento Regional",
      "Hospital Universitário Central",
    ],
    series: [{ name: "Valor", values: [5_240_000, 3_910_000, 2_870_000, 1_960_000, 1_120_000] }],
    aspect: 0.3,
    valueFormat: { style: "currency" },
  });
  const outcomes = Chart(h, {
    type: "donut",
    title: "Resultado das disputas",
    slices: [
      { label: "Vencidas", value: 35 },
      { label: "Perdidas", value: 71 },
      { label: "Desclassificadas", value: 18 },
      { label: "Em andamento", value: 24 },
    ],
    center: { value: "148", caption: "disputas" },
  });
  const quarters = Chart(h, {
    type: "bar",
    layout: "stacked",
    title: "Situação das propostas por trimestre",
    categories: ["1º tri", "2º tri", "3º tri", "4º tri"],
    series: [
      { name: "Habilitadas", values: [18, 22, 25, 29] },
      { name: "Em recurso", values: [6, 5, 7, 4] },
      { name: "Inabilitadas", values: [5, 6, 4, 3] },
    ],
    patterns: true,
    aspect: 0.62,
  });
  const discounts = Chart(h, {
    type: "scatter",
    title: "Desconto ofertado × concorrentes",
    subtitle: "Cada ponto é uma disputa vencida",
    yLabel: "Desconto sobre o valor estimado",
    xLabel: "Número de concorrentes",
    valueFormat: { style: "percent" },
    series: [
      {
        name: "Obras",
        points: [
          { x: 3, y: 0.042 },
          { x: 5, y: 0.071 },
          { x: 7, y: 0.096 },
          { x: 9, y: 0.12, label: "Ponte do Ribeirão" },
          { x: 4, y: 0.055 },
          { x: 11, y: 0.138 },
        ],
      },
      {
        name: "Serviços",
        points: [
          { x: 6, y: 0.11 },
          { x: 8, y: 0.15 },
          { x: 12, y: 0.21, label: "Limpeza hospitalar" },
          { x: 10, y: 0.18 },
          { x: 14, y: 0.24 },
          { x: 2, y: 0.03 },
        ],
      },
    ],
    aspect: 0.42,
  });
  const verification = h.row
    .style({
      gap: 16,
      align: "start",
      padding: 10,
      borderColor: "line",
      borderWidth: 0.75,
      borderRadius: 6,
      keepTogether: true,
    })
    .children(
      QrCode(h, "https://verifica.exemplo.com.br/relatorio/2026-RL-0148?h=9f2c41ab", {
        errorCorrection: "M",
        style: { width: 64 },
      }),
      h.view
        .style({ gap: 5, grow: 1, basis: 1 })
        .children(
          h.text
            .style({ fontSize: "small", fontWeight: 700 })
            .children("Verifique a autenticidade"),
          h.text
            .style({ fontSize: "caption", color: "muted", lineHeight: 1.35 })
            .children(
              "Aponte a câmera para o QR Code ou acesse verifica.exemplo.com.br e informe o protocolo abaixo.",
            ),
          Barcode(h, "RL2026-0148-9F2C", { height: 22, style: { width: 170 } }),
        ),
      h.view.style({ gap: 5, width: 200 }).children(
        h.text
          .style({ fontSize: "small", fontWeight: 700 })
          .children("Boleto da taxa de inscrição"),
        Barcode(h, "23793381286008301234567890123456789012345678", {
          symbology: "itf",
          height: 24,
          humanReadable: false,
          style: { width: 190 },
        }),
        Barcode(h, "789100031550", { symbology: "ean13", height: 24, style: { width: 120 } }),
      ),
    );
  const margins: readonly [number, number, number, number] = [36, 40, 34, 40];
  return h.document(
    h.page
      .margins(margins)
      .style({ gap: 22 })
      .children(...bands(h), kpis, line, h.row.style({ gap: 22 }).children(modalities, quarters)),
    h.page
      .margins(margins)
      .style({ gap: 16 })
      .children(
        ...bands(h),
        agencies,
        h.row.style({ gap: 22, align: "start" }).children(outcomes, discounts),
        h.view
          .style({ gap: 6 })
          .children(
            heading(h, "Disputas recentes", "Últimos editais acompanhados"),
            h.table.children(
              h.thead.children(
                tableRow(h, ["Edital", "Objeto", "Órgão", "Estimado", "Resultado"], true),
              ),
              ...rows.map((cells) => tableRow(h, cells, false)),
            ),
          ),
        verification,
      ),
  );
};

export const GraphicsReport = component({
  name: "GraphicsReport",
  props: Schema.Struct({}),
  model: Schema.Struct({}),
  message: Schema.Never,
}).make({
  init: () => ({}),
  update: ($) => $.model,
  view: (h) => report(h),
});
