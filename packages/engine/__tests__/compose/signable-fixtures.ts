import { Schema } from "effect";
import { Brand } from "../../dist/letterheads.js";
import { Facts } from "../../dist/compose.js";
import { DocumentHeader, ProposalItems } from "../../dist/pdf-blocks.js";
import { Letterhead, LetterheadDesign } from "../../dist/pdf-letterheads.js";
import { SignaturePanel } from "../../dist/pdf-stamps.js";
import { component } from "../../dist/pdf-ui.js";
import { Signatories } from "../../dist/signatories.js";
import type { Signatory } from "../../dist/signatories.js";

export const people = [
  {
    id: "contratante",
    name: "Maria Aparecida de Souza",
    role: "Contratante",
    organization: "Prefeitura de São José dos Campos",
    document: "123.456.789-09",
  },
  {
    id: "contratada",
    name: "Axen Engenharia e Construções Ltda.",
    role: "Contratada",
    document: "11.222.333/0001-81",
  },
  {
    id: "gestor",
    name: "João Batista Ferreira",
    role: "Gestor do contrato",
    document: "98765432100",
  },
  { id: "fiscal", name: "Ana Luíza Prado", role: "Fiscal técnica", document: "11144477735" },
  { id: "testemunha-1", name: "Carlos Eduardo Nogueira", role: "Testemunha" },
  { id: "testemunha-2", name: "Beatriz Helena Azevedo Montenegro", role: "Testemunha" },
] satisfies ReadonlyArray<Signatory>;

export const signers = (count: number) => people.slice(0, count);

const place = "São José dos Campos, 8 de dezembro de 2026";

const sentence =
  "A contratada executará os serviços com pessoal próprio, devidamente uniformizado e identificado, observando as normas técnicas aplicáveis, as instruções da fiscalização e os prazos definidos no cronograma físico-financeiro aprovado.";

export const SignableKind = Schema.Literals(["proposal", "declaration", "contract", "minutes"]);
export type SignableKind = typeof SignableKind.Type;

export const Signable = component({
  name: "Signable",
  props: Schema.Struct({
    kind: SignableKind,
    design: LetterheadDesign,
    brand: Brand,
    signatories: Signatories,
    size: Schema.Finite,
  }),
  model: Schema.Struct({}),
  message: Schema.Never,
}).make({
  init: () => ({}),
  update: ($) => $.model,
  view: (h) => {
    const { kind, design, brand, size, signatories } = h.props;
    const page = Letterhead(h, { design, brand, signatories });
    const panel = SignaturePanel(h, { signatories, place });
    const header = (title: string) =>
      DocumentHeader(h, {
        title,
        reference: "PREGÃO ELETRÔNICO Nº 90.042/2026 · PROCESSO 18.774/2026",
        meta: [
          { label: "Órgão", value: "Prefeitura de São José dos Campos" },
          { label: "Vigência", value: "12 meses" },
        ],
      });
    const paragraph = (text: string) =>
      h.text
        .style({
          fontSize: 10.5,
          lineHeight: 1.42,
          lang: "pt-BR",
          textAlign: "justify",
          widowsOrphans: true,
          margin: [0, 0, 8, 0],
        })
        .children(text);
    if (kind === "proposal")
      return h.document(
        page.children(
          DocumentHeader(h, {
            title: "Proposta de preços",
            reference: "PREGÃO ELETRÔNICO Nº 90.042/2026 · PROCESSO 18.774/2026",
            summary:
              "Contratação de serviços continuados de manutenção predial preventiva e corretiva, com fornecimento de materiais e mão de obra.",
            meta: [
              { label: "Órgão", value: "Prefeitura de São José dos Campos" },
              { label: "Sessão pública", value: "12/12/2026, 9h30" },
              { label: "Validade da proposta", value: "90 dias" },
              { label: "Critério", value: "Menor preço global" },
            ],
          }),
          paragraph("À Comissão Permanente de Licitação"),
          paragraph(
            "Apresentamos nossa proposta para o objeto do edital em referência, declarando pleno conhecimento e aceitação de todas as suas condições e de seus anexos.",
          ),
          ProposalItems(h, {
            items: Array.from({ length: size }, (_, row) => ({
              code: `1.${row + 1}`,
              description: `Manutenção preventiva e corretiva — lote ${row + 1}`,
              detail: "Inclui materiais, ferramental, deslocamento e relatório fotográfico mensal.",
              unit: "mês",
              quantity: 12,
              unitPrice: 12_480 + row * 1_215.5,
            })),
            discount: 4_200,
            totalNote: "Preços em reais, com todos os tributos e encargos incluídos.",
          }),
          h.text
            .style({ fontSize: 11.5, fontWeight: 700, margin: [14, 0, 10, 0], keepWithNext: true })
            .children("Condições comerciais"),
          h.fragment.nodes([
            Facts([
              { label: "Prazo de execução", value: "12 meses, prorrogáveis" },
              { label: "Pagamento", value: "30 dias após o atesto" },
              { label: "Garantia", value: "5% do valor contratado" },
              { label: "Reajuste", value: "IPCA, após 12 meses" },
            ]),
          ]),
          paragraph(
            "Declaramos que nos preços propostos estão incluídos todos os custos diretos e indiretos necessários ao cumprimento integral do objeto.",
          ),
          panel,
        ),
      );
    if (kind === "declaration")
      return h.document(
        page.children(
          header("Declaração de inexistência de fato impeditivo"),
          paragraph(
            "A empresa declara, sob as penas da lei, que até a presente data inexistem fatos impeditivos para sua habilitação no presente processo licitatório.",
          ),
          paragraph(
            "Por ser expressão da verdade, firma a presente declaração para que produza seus efeitos legais.",
          ),
          panel,
        ),
      );
    const minutes = kind === "minutes";
    return h.document(
      page.children(
        header(minutes ? "Ata da sessão pública" : "Contrato de prestação de serviços"),
        h.fragment.nodes([
          Facts(
            signatories.map(({ name, role }) => ({ label: role ?? "Participante", value: name })),
          ),
        ]),
        paragraph(
          minutes
            ? "Aberta a sessão, a pregoeira verificou a conformidade das propostas."
            : "As partes celebram o presente contrato, que se regerá pelo edital e pelas cláusulas a seguir.",
        ),
        ...Array.from({ length: size }, (_, index) =>
          h.view.children(
            h.text
              .style({
                fontSize: 11.5,
                fontWeight: 700,
                margin: [14, 0, 10, 0],
                keepWithNext: true,
              })
              .children(
                `${minutes ? "Deliberação" : "Cláusula"} ${index + 1} — Da execução dos serviços`,
              ),
            paragraph(sentence),
            paragraph(sentence),
          ),
        ),
        minutes
          ? h.view.children(
              h.fragment.nodes([
                Facts(
                  Array.from({ length: 5 }, (_, index) => ({
                    label: `Lote ${index + 1}`,
                    value: index === 3 ? "Fracassado" : "Adjudicado",
                  })),
                  { columns: 1 },
                ),
              ]),
              paragraph(
                "Nada mais havendo a tratar, a sessão foi encerrada e lavrada a presente ata, que segue assinada digitalmente pelos presentes.",
              ),
            )
          : undefined,
        panel,
      ),
    );
  },
});
