import {
  Badge,
  Document,
  Heading,
  KeepTogether,
  Link,
  Page,
  PageNumber,
  Paragraph,
  Path,
  Row,
  Rule,
  SignatureField,
  Span,
  Stack,
  Table,
  Text,
  TotalPages,
} from "../../packages/engine/dist/compose.js";
import type { ComposeNode, PathCommand, Style } from "../../packages/engine/dist/compose.js";

const LabelStyle = {
  color: "accent",
  fontSize: "caption",
  fontWeight: 700,
  letterSpacing: 1.1,
} satisfies Style;
const labels = (text: string, style: Style = {}) => Text(text, { ...LabelStyle, ...style });
const small = (text: string, style: Style = {}) =>
  Text(text, { fontSize: "small", color: "muted", ...style });

const footer = (identity: string) =>
  Stack(
    [
      Rule(),
      Row([
        small(identity),
        Text([PageNumber(), "  /  ", TotalPages()], {
          color: "muted",
          fontSize: "caption",
          textAlign: "right",
        }),
      ]),
    ],
    { gap: "sm", margin: [18, 0, 0, 0] },
  );

const heading = (index: string, title: string, summary: string): ComposeNode =>
  Stack(
    [
      Rule({ height: 3, width: 29, background: "accent" }),
      labels(index),
      Heading(title, { fontSize: "display", lineHeight: 1.04 }),
      Paragraph(summary, { color: "muted", fontStyle: "italic" }),
    ],
    { gap: "sm" },
  );

const card = (nodes: readonly ComposeNode[], style: Style = {}): ComposeNode =>
  Stack(nodes, { padding: "lg", background: "paper", borderRadius: 5, gap: "sm", ...style });

const clause = (number: string, title: string, body: string): ComposeNode =>
  KeepTogether(
    [
      Row(
        [
          labels(number, { width: 36, shrink: 0 }),
          Heading(title, { fontSize: "subtitle", grow: 1 }),
        ],
        { align: "baseline" },
      ),
      Paragraph(body, { textAlign: "justify" }),
    ],
    { gap: "xs" },
  );

const signatureArea = (field: string, label: string, name: string) =>
  Stack(
    [
      SignatureField(field, { height: 52, background: "paper", borderRadius: 4 }),
      Rule({ background: "accent" }),
      labels(label),
      small(name),
    ],
    { gap: 5 },
  );

export const contractDocument = (pageCount = 2) => {
  const first = [
    heading(
      "ACORDO  •  CTS–2026–014",
      "Contrato de\nprestação de serviços",
      "Desenvolvimento e entrega de um portal de atendimento para a Aurora Editorial.",
    ),
    card([
      Row(
        [
          Stack(
            [
              labels("CONTRATANTE"),
              Text("Aurora Editorial Ltda.", { fontWeight: 700 }),
              small("CNPJ 00.000.000/0001-00"),
            ],
            { gap: 5 },
          ),
          Stack(
            [
              labels("CONTRATADA"),
              Text("Estúdio Campo Digital Ltda.", { fontWeight: 700 }),
              small("CNPJ 00.000.000/0002-00"),
            ],
            { gap: 5 },
          ),
        ],
        { gap: "lg" },
      ),
    ]),
    clause(
      "01",
      "Objeto",
      "A contratada desenvolverá um portal responsivo de atendimento, incluindo pesquisa, prototipação, implementação e documentação para a equipe da contratante.",
    ),
    clause(
      "02",
      "Prazo e entregas",
      "O trabalho será concluído em 60 dias corridos, contados da reunião inicial. As entregas serão apresentadas em três etapas: projeto visual, versão de homologação e publicação.",
    ),
    clause(
      "03",
      "Preço e pagamento",
      "O valor total é de R$ 24.800,00. Serão pagos 40% na assinatura, 30% na homologação e 30% após a entrega final, mediante emissão de nota fiscal.",
    ),
  ];
  const continuation = [
    clause(
      "04",
      "Aceite e revisões",
      "A contratante terá cinco dias úteis para avaliar cada entrega. Correções relacionadas ao escopo serão registradas por escrito e concluídas no ciclo seguinte.",
    ),
    clause(
      "05",
      "Confidencialidade",
      "As partes manterão em sigilo os materiais e dados aos quais tiverem acesso para executar este contrato. O dever de confidencialidade continua após o encerramento.",
    ),
    clause(
      "06",
      "Direitos sobre as entregas",
      "Após a quitação integral, a contratante poderá utilizar e adaptar as entregas. Ferramentas e bibliotecas preexistentes continuam regidas por suas respectivas licenças.",
    ),
  ];
  const sign = KeepTogether(
    [
      Rule(),
      Heading("Assinaturas", { fontSize: "subtitle" }),
      small("São Paulo, 25 de novembro de 2026"),
      Row(
        [
          signatureArea("assinatura-contratante", "CONTRATANTE", "Aurora Editorial Ltda."),
          signatureArea("assinatura-contratada", "CONTRATADA", "Estúdio Campo Digital Ltda."),
        ],
        { gap: "lg" },
      ),
    ],
    { gap: "sm" },
  );
  const bands = {
    header: Stack([small("AURORA EDITORIAL     /     INSTRUMENTO PARTICULAR"), Rule()], {
      gap: "sm",
      margin: [0, 0, 24, 0],
    }),
    footer: footer("CTS–2026–014   /   PRESTAÇÃO DE SERVIÇOS"),
  };
  if (pageCount === 1) return Document(Page([Stack([...first, sign], { gap: "md" })], bands));
  const remaining = (index: number, last: boolean) =>
    Stack(
      [
        KeepTogether(
          [
            heading(
              index === 0 ? "CONDIÇÕES GERAIS" : "ANEXO CONTRATUAL",
              index === 0 ? "Execução e aceite" : `Registro de execução ${index}`,
              index === 0
                ? "Condições de trabalho, responsabilidades e assinatura das partes."
                : "Acompanhamento das etapas acordadas entre as partes.",
            ),
            ...continuation.slice(0, 1),
          ],
          { gap: "lg" },
        ),
        ...continuation.slice(1),
        ...(last ? [sign] : []),
      ],
      { gap: "lg" },
    );
  return Document(
    Page([Stack(first, { gap: "xl" }), remaining(0, pageCount === 2)], bands),
    ...Array.from({ length: pageCount - 2 }, (_, index) =>
      Page([remaining(index + 1, index === pageCount - 3)], bands),
    ),
  );
};

const statusStyles = {
  success: { color: "accent", background: "tint" },
  neutral: { color: "muted", background: "#ebeef0" },
  warning: { color: "#7a410c", background: "#fff0d5" },
  danger: { color: "#9c252c", background: "#fae7e7" },
} satisfies Record<string, Style>;

const status = (name: string, label: string, tone: keyof typeof statusStyles) =>
  Stack([small(name), Badge(label, { ...statusStyles[tone], textAlign: "center" })], {
    gap: "xs",
  });

const signerCard = (
  index: number,
  name: string,
  certificate: string,
  detail: string,
  badges: readonly ComposeNode[],
) =>
  card(
    [
      Row([
        Stack(
          [labels(`SIGNATÁRIO ${String(index).padStart(2, "0")}`), Text(name, { fontWeight: 700 })],
          { gap: "xs" },
        ),
        Stack(
          [
            Text(certificate, { color: "accent", fontWeight: 700, textAlign: "right" }),
            small(detail, { textAlign: "right" }),
          ],
          { gap: "xs" },
        ),
      ]),
      Rule(),
      Row(badges.slice(0, 4), { gap: "sm" }),
      Row(badges.slice(4), { gap: "sm" }),
    ],
    { padding: 13 },
  );

export const evidenceDocument = () =>
  Document(
    Page(
      [
        Stack(
          [
            heading(
              "CADERNO DE EVIDÊNCIAS  •  R01",
              "Relatório de assinaturas",
              "Identidade do documento, validação por signatário e histórico de revisões.",
            ),
            card(
              [
                labels("DOCUMENTO ANALISADO"),
                Text("Contrato de prestação de serviços.pdf", {
                  fontWeight: 700,
                  fontSize: "subtitle",
                }),
                Row(
                  [
                    small("SHA-256", { width: 60, shrink: 0 }),
                    Text("1f6a9db5c7e2f498e7402418477cbda43f1cd6ae05dd7c0f495b8c8264917216e2", {
                      fontSize: "caption",
                      letterSpacing: 0.32,
                      grow: 1,
                    }),
                  ],
                  { align: "center", gap: "sm" },
                ),
              ],
              { background: "tint", padding: 13 },
            ),
            Heading("Signatários", { fontSize: "subtitle" }),
            signerCard(
              1,
              "Marina Ferreira",
              "e-CPF",
              "assinatura-contratante · 25 nov. 2026, 10:42 BRT",
              [
                status("Cobertura", "revisão parcial", "neutral"),
                status("Integridade", "íntegra", "success"),
                status("Confiança", "confiável", "success"),
                status("Revogação", "evidência embutida", "warning"),
                status("Carimbo do tempo", "não verificado", "warning"),
                status("Certificação", "respeitada", "success"),
                status("Longo prazo", "PAdES B-B", "neutral"),
                status("Após a assinatura", "2 desconhecidas de 3", "warning"),
              ],
            ),
            signerCard(
              2,
              "Estúdio Campo Digital Ltda.",
              "e-CNPJ",
              "assinatura-contratada · 25 nov. 2026, 11:08 BRT",
              [
                status("Cobertura", "arquivo inteiro", "success"),
                status("Integridade", "íntegra", "success"),
                status("Confiança", "confiável", "success"),
                status("Revogação", "válida", "success"),
                status("Carimbo do tempo", "verificado", "success"),
                status("Certificação", "sem restrição", "neutral"),
                status("Longo prazo", "PAdES B-LTA", "success"),
                status("Após a assinatura", "nenhuma alteração", "neutral"),
              ],
            ),
            Table(
              [Heading("Linha do tempo", { fontSize: "subtitle", margin: [0, 0, 6, 0] })],
              [
                { time: "25 nov. · 10:30", detail: "Revisão 0  ·  documento original criado" },
                {
                  time: "25 nov. · 10:42",
                  detail: "Revisão 1  ·  assinatura da contratante adicionada",
                },
                {
                  time: "25 nov. · 11:08",
                  detail: "Revisão 2  ·  assinatura da contratada adicionada",
                },
              ].map(({ time, detail }) =>
                Stack(
                  [
                    Rule(),
                    Row(
                      [
                        small(time, { width: 117, shrink: 0 }),
                        Text(detail, { grow: 1, fontSize: "small" }),
                      ],
                      { gap: "sm" },
                    ),
                  ],
                  { gap: 6 },
                ),
              ),
              { gap: 6 },
            ),
          ],
          { gap: 10 },
        ),
      ],
      { footer: footer("RELATÓRIO DE ASSINATURAS  /  R01") },
    ),
  );

const square = (x: number, y: number, n: number): readonly PathCommand[] => [
  { kind: "move", point: [x, y] },
  { kind: "line", point: [x + n, y] },
  { kind: "line", point: [x + n, y + n] },
  { kind: "line", point: [x, y + n] },
  { kind: "close" },
];
const mark = Path(
  [
    ...square(0, 0, 18),
    ...square(24, 0, 18),
    ...square(0, 24, 18),
    ...square(24, 24, 6),
    ...square(36, 36, 6),
    ...square(24, 36, 6),
    ...square(36, 24, 6),
  ],
  { background: "accent", height: 42, width: 42, shrink: 0 },
);

const invoiceLine = (description: string, quantity: string, amount: string, header = false) => {
  const cellStyle = {
    fontSize: header ? "caption" : "body",
    fontWeight: header ? 700 : 400,
  } satisfies Style;
  return Stack(
    [
      Row(
        [
          Text(description, { ...cellStyle, grow: 1 }),
          Text(quantity, { ...cellStyle, textAlign: "right", width: 55 }),
          Text(amount, { ...cellStyle, textAlign: "right", width: 95 }),
        ],
        { gap: "md", padding: [8, 12, 8, 12] },
      ),
      ...(!header ? [Rule()] : []),
    ],
    {
      background: header ? "tint" : "white",
      borderRadius: header ? 4 : 0,
    },
  );
};

export const receiptDocument = () =>
  Document(
    Page(
      [
        Stack(
          [
            heading(
              "ESTÚDIO CAMPO  •  FINANCEIRO",
              "Recibo de serviços",
              "Referência  2026–014  /  Primeira parcela do projeto Aurora",
            ),
            Row(
              [
                card([
                  labels("RECEBEMOS DE"),
                  Text("Aurora Editorial Ltda.", { fontWeight: 700 }),
                  small("CNPJ 00.000.000/0001-00"),
                ]),
                card([
                  labels("EMISSÃO"),
                  Text("25 de novembro de 2026", { fontWeight: 700 }),
                  small("São Paulo, SP"),
                ]),
              ],
              { gap: "md" },
            ),
            Heading("Detalhamento", { fontSize: "subtitle" }),
            Table(
              [invoiceLine("DESCRIÇÃO", "QTD.", "VALOR", true)],
              [
                invoiceLine("Pesquisa e levantamento de requisitos", "1", "R$ 3.200,00"),
                invoiceLine("Projeto visual e prototipação", "1", "R$ 4.800,00"),
                invoiceLine("Configuração inicial do ambiente", "1", "R$ 1.920,00"),
              ],
            ),
            card(
              [
                Row(
                  [
                    Stack([labels("TOTAL RECEBIDO"), small("Pagamento via transferência")], {
                      gap: "xs",
                    }),
                    Heading("R$ 9.920,00", { color: "accent", textAlign: "right" }),
                  ],
                  { align: "center" },
                ),
              ],
              { background: "tint" },
            ),
            Rule(),
            Row(
              [
                mark,
                Stack(
                  [
                    Text([Span("ESTÚDIO CAMPO DIGITAL LTDA.", { fontWeight: 700 })], {
                      fontSize: "small",
                    }),
                    small("CNPJ 00.000.000/0002-00  ·  Recibo demonstrativo"),
                    Link("https://signaturekit.dev", [
                      small("signaturekit.dev", { color: "accent" }),
                    ]),
                  ],
                  { grow: 1, gap: "xs" },
                ),
              ],
              { align: "center", gap: "md" },
            ),
          ],
          { gap: "lg" },
        ),
      ],
      { footer: footer("RECIBO 2026–014  /  VIA DO CLIENTE") },
    ),
  );
