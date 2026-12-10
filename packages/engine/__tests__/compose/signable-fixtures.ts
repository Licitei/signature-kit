import { Schema } from "effect";
import { Brand } from "../../dist/letterheads.js";
import { LetterheadDesign } from "../../dist/pdf-letterheads.js";
import { Contract, Declaration, Minutes, Proposal } from "../../dist/pdf-models.js";
import type {
  ContractProps,
  DeclarationProps,
  MinutesProps,
  ProposalProps,
} from "../../dist/pdf-models.js";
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

export const proposalProps = (count: number, rows = 9): ProposalProps => ({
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
  addressee: "À Comissão Permanente de Licitação",
  opening: [
    "Apresentamos nossa proposta para o objeto do edital em referência, declarando pleno conhecimento e aceitação de todas as suas condições e de seus anexos.",
  ],
  items: {
    items: Array.from({ length: rows }, (_, row) => ({
      code: `1.${row + 1}`,
      description: `Manutenção preventiva e corretiva — lote ${row + 1}`,
      detail: "Inclui materiais, ferramental, deslocamento e relatório fotográfico mensal.",
      unit: "mês",
      quantity: 12,
      unitPrice: 12_480 + row * 1_215.5,
    })),
    discount: 4_200,
    totalNote: "Preços em reais, com todos os tributos e encargos incluídos.",
  },
  conditions: [
    { label: "Prazo de execução", value: "12 meses, prorrogáveis" },
    { label: "Pagamento", value: "30 dias após o atesto" },
    { label: "Garantia", value: "5% do valor contratado" },
    { label: "Reajuste", value: "IPCA, após 12 meses" },
  ],
  closing: [
    "Declaramos que nos preços propostos estão incluídos todos os custos diretos e indiretos necessários ao cumprimento integral do objeto.",
  ],
  signatories: signers(count),
  place,
});

export const declarationProps = (count: number): DeclarationProps => ({
  title: "Declaração de inexistência de fato impeditivo",
  reference: "PREGÃO ELETRÔNICO Nº 90.042/2026",
  declarant: {
    role: "Declarante",
    name: "Axen Engenharia e Construções Ltda.",
    document: "11.222.333/0001-81",
    address: "Av. Paulista, 1000, 12º andar — São Paulo/SP",
    representative: "Maria Aparecida de Souza, sócia-administradora",
  },
  paragraphs: [
    "A empresa acima qualificada, por intermédio de seu representante legal, declara, sob as penas da lei, que até a presente data inexistem fatos impeditivos para sua habilitação no presente processo licitatório, ciente da obrigatoriedade de declarar ocorrências posteriores.",
    "Declara, ainda, que não emprega menor de dezoito anos em trabalho noturno, perigoso ou insalubre e não emprega menor de dezesseis anos, salvo na condição de aprendiz, a partir de quatorze anos, nos termos do art. 7º, XXXIII, da Constituição Federal.",
    "Por ser expressão da verdade, firma a presente declaração para que produza seus efeitos legais.",
  ],
  signatories: signers(count),
  place,
});

export const contractProps = (count: number, clauses = 9, depth = 2): ContractProps => ({
  title: "Contrato de prestação de serviços",
  reference: "CONTRATO Nº 118/2026 · PREGÃO ELETRÔNICO Nº 90.042/2026",
  meta: [
    { label: "Vigência", value: "12 meses" },
    { label: "Valor global", value: "R$ 1.842.360,00" },
  ],
  parties: [
    {
      role: "Contratante",
      name: "Município de São José dos Campos",
      document: "46.643.466/0001-06",
      address: "Rua José de Alencar, 123 — São José dos Campos/SP",
      representative: "Maria Aparecida de Souza, Secretária de Gestão",
    },
    {
      role: "Contratada",
      name: "Axen Engenharia e Construções Ltda.",
      document: "11.222.333/0001-81",
      address: "Av. Paulista, 1000, 12º andar — São Paulo/SP",
      representative: "João Batista Ferreira, sócio-administrador",
    },
  ],
  preamble: [
    "As partes acima qualificadas celebram o presente contrato, que se regerá pela Lei nº 14.133/2021, pelo edital e pelas cláusulas a seguir.",
  ],
  clauses: Array.from({ length: clauses }, (_, index) => ({
    title:
      [
        "Do objeto",
        "Do prazo de vigência",
        "Do preço e do pagamento",
        "Das obrigações da contratada",
        "Das obrigações da contratante",
        "Da fiscalização",
        "Das sanções",
        "Da rescisão",
        "Do foro",
      ][index % 9] ?? "Das disposições gerais",
    paragraphs: Array.from({ length: depth }, () => sentence),
  })),
  signatories: signers(count),
  place,
});

export const minutesProps = (count: number, sections = 4): MinutesProps => ({
  title: "Ata da sessão pública",
  reference: "PREGÃO ELETRÔNICO Nº 90.042/2026 · SESSÃO DE 12/12/2026",
  summary: "Registro da abertura, da fase de lances, da habilitação e da adjudicação do objeto.",
  meta: [
    { label: "Abertura", value: "12/12/2026, 9h30" },
    { label: "Encerramento", value: "12/12/2026, 11h48" },
    { label: "Pregoeira", value: "Ana Luíza Prado" },
    { label: "Plataforma", value: "Compras.gov.br" },
  ],
  attendees: [
    { name: "Ana Luíza Prado", role: "Pregoeira", detail: "Prefeitura" },
    { name: "Carlos Eduardo Nogueira", role: "Equipe de apoio", detail: "Prefeitura" },
    { name: "João Batista Ferreira", role: "Representante legal", detail: "Axen Engenharia" },
    { name: "Beatriz Helena Azevedo", role: "Representante legal", detail: "Horizonte Serviços" },
  ],
  sections: Array.from({ length: sections }, (_, index) => ({
    title: ["Abertura", "Fase de lances", "Habilitação", "Recursos e adjudicação"][index % 4] ?? "",
    paragraphs: [
      "Aberta a sessão, a pregoeira verificou a conformidade das propostas com os requisitos do edital, registrando no sistema as ocorrências e as manifestações dos licitantes presentes.",
      sentence,
    ],
  })),
  outcomes: Array.from({ length: 5 }, (_, index) => ({
    label: `Lote ${index + 1} — manutenção predial`,
    detail: "Axen Engenharia e Construções Ltda.",
    value: `R$ ${(148_600 + index * 12_350).toLocaleString("pt-BR")},00`,
    status: index === 3 ? "Fracassado" : "Adjudicado",
  })),
  closing: [
    "Nada mais havendo a tratar, a sessão foi encerrada e lavrada a presente ata, que segue assinada digitalmente pelos presentes.",
  ],
  signatories: signers(count),
  place,
});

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
    const { kind, design, brand, size } = h.props;
    const count = h.props.signatories.length;
    const letterhead = { design, brand };
    if (kind === "proposal")
      return h.document(Proposal(h, { ...proposalProps(count, size), letterhead }));
    if (kind === "declaration")
      return h.document(Declaration(h, { ...declarationProps(count), letterhead }));
    if (kind === "contract")
      return h.document(Contract(h, { ...contractProps(count, size), letterhead }));
    return h.document(Minutes(h, { ...minutesProps(count, size), letterhead }));
  },
});
