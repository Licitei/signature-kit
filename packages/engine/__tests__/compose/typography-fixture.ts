import { Schema } from "effect";
import { component } from "../../dist/pdf-ui.js";
import type { H } from "../../dist/pdf-ui.js";
import type { ComposeOptions, Style } from "../../dist/compose.js";

const serif = "Plex Serif";
const sans = "Plex Sans";

const body: Style = {
  family: serif,
  fontSize: 10.2,
  lineHeight: 1.45,
  textAlign: "justify",
  textWrap: "pretty",
  hyphens: "auto",
  fontVariantLigatures: "common-ligatures",
  widowsOrphans: true,
  color: "#1d2a2e",
};
const paragraph: Style = { ...body, textIndent: 16, margin: [0, 0, 5, 0] };
const lead: Style = { ...body, margin: [0, 0, 5, 0] };
const caption: Style = {
  family: sans,
  fontSize: 7.4,
  fontWeight: 600,
  letterSpacing: 1.1,
  color: "accent",
};

const glossary = [
  [
    "Adjudicação",
    "ato pelo qual a autoridade competente atribui o objeto da licitação à licitante vencedora, após a análise de eventuais recursos.",
  ],
  [
    "Agente de contratação",
    "servidor designado para conduzir o certame, decidir sobre a aceitabilidade das propostas e impulsionar o procedimento licitatório.",
  ],
  [
    "Assinatura eletrônica",
    "gênero que abrange as modalidades simples, avançada e qualificada previstas na Lei nº 14.063/2020; a assinatura digital com certificado ICP-Brasil é a espécie qualificada.",
  ],
  [
    "Certificado A1",
    "certificado digital armazenado em arquivo de software (.pfx ou .p12), protegido por senha e utilizado diretamente no computador do signatário.",
  ],
  [
    "Homologação",
    "ato de controle pelo qual a autoridade superior confirma a regularidade de todo o procedimento e o torna apto a produzir efeitos.",
  ],
  [
    "Lance",
    "proposta sucessiva de preço apresentada durante a fase competitiva, sempre inferior ao último valor ofertado pela própria licitante.",
  ],
  [
    "Matriz de riscos",
    "cláusula contratual que define a alocação de riscos e responsabilidades entre as partes e caracteriza o equilíbrio econômico-financeiro inicial.",
  ],
  [
    "Signatário",
    "pessoa natural que assina o documento em nome próprio ou como representante legal de pessoa jurídica regularmente constituída.",
  ],
  [
    "Termo de referência",
    "documento que reúne os elementos necessários e suficientes para caracterizar o objeto, a forma de execução e os critérios de medição.",
  ],
  [
    "Sobrepreço",
    "preço orçado ou contratado em valor expressivamente superior aos preços referenciais de mercado, apurado pela pesquisa de preços.",
  ],
] satisfies ReadonlyArray<readonly [string, string]>;

const items = [
  ["01", "Cadeira giratória com apoio lombar regulável e braços 3D", "UN", 120, 1189.9],
  ["02", "Mesa de trabalho em L com tampo de 25 mm e calha passa-cabos", "UN", 64, 1874.5],
  ["03", "Armário alto com duas portas, chave e quatro prateleiras", "UN", 40, 1395.0],
  ["04", "Gaveteiro volante com três gavetas e fechadura central", "UN", 80, 689.75],
  ["05", "Estação de trabalho compartilhada para quatro pessoas", "CJ", 12, 6420.0],
  ["06", "Poltrona de espera em longarina com três lugares", "CJ", 18, 2310.4],
] satisfies ReadonlyArray<readonly [string, string, string, number, number]>;

const money = new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" });
const plain = new Intl.NumberFormat("pt-BR");

export const typographyOptions: ComposeOptions = {
  metadata: {
    title: "Edital do Pregão Eletrônico nº 12/2026",
    author: "Secretaria Municipal de Administração",
    subject: "Aquisição de mobiliário corporativo para as unidades administrativas",
    keywords: ["edital", "pregão eletrônico", "licitação", "Lei 14.133/2021"],
    language: "pt-BR",
    createdAt: "D:20261207120000Z",
  },
  attachments: [
    {
      name: "planilha-de-precos.csv",
      mediaType: "text/csv",
      description: "Planilha de formação de preços (modelo editável)",
      modifiedAt: "D:20261207120000Z",
      bytes: new TextEncoder().encode(
        [
          "item;descricao;unidade;quantidade;preco_unitario",
          ...items.map((row) => row.join(";")),
        ].join("\n"),
      ),
    },
  ],
};

const Props = Schema.Struct({});

const sectionText = <M>(h: H<M>, texts: readonly string[]) =>
  texts.map((text, index) => h.text.style(index === 0 ? lead : paragraph).children(text));

const metaRow = <M>(h: H<M>, label: string, value: string) =>
  h.row
    .style({ gap: 10, padding: [5, 0, 5, 0], borderBottomWidth: 0.5, borderColor: "line" })
    .children(
      h.text.style({ ...caption, width: 150, color: "muted" }).children(label.toUpperCase()),
      h.text.style({ family: sans, fontSize: 9.4, grow: 1, color: "ink" }).children(value),
    );

const itemsTable = <M>(h: H<M>) => {
  const cell = (style: Style = {}): Style => ({
    family: sans,
    fontSize: 8.6,
    lineHeight: 1.3,
    fontVariantNumeric: ["tabular-nums"],
    ...style,
  });
  const header = (label: string, style: Style = {}) =>
    h.text.style(cell({ ...caption, fontSize: 6.8, ...style })).children(label);
  const total = items.reduce((sum, [, , , quantity, price]) => sum + quantity * price, 0);
  return h.table
    .style({ margin: [6, 0, 10, 0] })
    .children(
      h.thead(
        h.row
          .style({ gap: 8, padding: [0, 0, 5, 0], borderBottomWidth: 0.8, borderColor: "accent" })
          .children(
            header("ITEM", { width: 30 }),
            header("DESCRIÇÃO", { grow: 1 }),
            header("UN.", { width: 26 }),
            header("QTD.", { width: 34, textAlign: "right" }),
            header("PREÇO MÁXIMO", { width: 74, textAlign: "right" }),
            header("TOTAL", { width: 80, textAlign: "right" }),
          ),
      ),
      ...items.map(([code, description, unit, quantity, price]) =>
        h.row
          .style({ gap: 8, padding: [5, 0, 5, 0], borderBottomWidth: 0.4, borderColor: "line" })
          .children(
            h.text.style(cell({ width: 30, color: "muted" })).children(code),
            h.text.style(cell({ grow: 1 })).children(description),
            h.text.style(cell({ width: 26, color: "muted" })).children(unit),
            h.text.style(cell({ width: 34, textAlign: "right" })).children(plain.format(quantity)),
            h.text.style(cell({ width: 74, textAlign: "right" })).children(money.format(price)),
            h.text
              .style(cell({ width: 80, textAlign: "right" }))
              .children(money.format(quantity * price)),
          ),
      ),
      h.row
        .style({ gap: 8, padding: [7, 0, 0, 0] })
        .children(
          h.text.style(cell({ grow: 1, fontWeight: 600 })).children("Valor global estimado"),
          h.text
            .style(cell({ width: 120, textAlign: "right", fontWeight: 600 }))
            .children(money.format(total)),
        ),
    );
};

const signatureCard = <M>(h: H<M>, role: string, name: string, field: string) =>
  h.view
    .style({ grow: 1, basis: 1, gap: 4 })
    .children(
      h.signature.name(field).style({ height: 58, borderBottomWidth: 0.8, borderColor: "ink" }),
      h.text.style({ family: sans, fontSize: 9, fontWeight: 600 }).children(name),
      h.text.style({ family: sans, fontSize: 7.6, color: "muted" }).children(role),
    );

export const Edital = component({
  name: "EditalTypography",
  props: Props,
  model: Schema.Struct({}),
  message: Schema.Never,
}).make({
  init: () => ({}),
  update: ($) => $.model,
  view: (h) =>
    h.document(
      h.page
        .size("A4")
        .margins([62, 64, 54, 64])
        .firstMargins([70, 64, 54, 64])
        .children(
          h.header(
            h.row
              .style({
                padding: [0, 0, 6, 0],
                borderBottomWidth: 0.5,
                borderColor: "line",
                margin: [0, 0, 18, 0],
              })
              .children(
                h.text
                  .style({ ...caption, grow: 1, color: "muted" })
                  .children("EDITAL · PREGÃO ELETRÔNICO Nº 12/2026"),
                h.text
                  .style({ ...caption, color: "muted", textAlign: "right" })
                  .children("PROCESSO 2026.0412.0087"),
              ),
          ),
          h.firstHeader(h.view.style({ height: 1 })),
          h.footer(
            h.row
              .style({
                margin: [14, 0, 0, 0],
                padding: [6, 0, 0, 0],
                borderTopWidth: 0.5,
                borderColor: "line",
              })
              .children(
                h.text
                  .style({ family: sans, fontSize: 7.4, color: "muted", grow: 1 })
                  .children("Secretaria Municipal de Administração · Departamento de Compras"),
                h.text
                  .style({
                    family: sans,
                    fontSize: 7.4,
                    color: "muted",
                    textAlign: "right",
                    fontVariantNumeric: ["tabular-nums"],
                  })
                  .children("Página ", h.pageNumber, " de ", h.totalPages),
              ),
          ),
          h.text
            .style({ ...caption, margin: [0, 0, 10, 0] })
            .children("SECRETARIA MUNICIPAL DE ADMINISTRAÇÃO"),
          h.text
            .style({
              family: sans,
              fontSize: 25,
              fontWeight: 600,
              lineHeight: 1.12,
              color: "ink",
              margin: [0, 0, 8, 0],
              letterSpacing: -0.3,
            })
            .children("Edital do Pregão Eletrônico nº 12/2026"),
          h.text
            .style({
              family: serif,
              fontSize: 12.5,
              lineHeight: 1.4,
              color: "muted",
              margin: [0, 0, 22, 0],
              fontStyle: "italic",
            })
            .children(
              "Registro de preços para a aquisição de mobiliário corporativo destinado às unidades administrativas do município",
            ),
          h.view
            .style({ margin: [0, 0, 26, 0], borderTopWidth: 0.8, borderColor: "ink" })
            .children(
              metaRow(h, "Modalidade", "Pregão, na forma eletrônica"),
              metaRow(h, "Critério de julgamento", "Menor preço por item"),
              metaRow(
                h,
                "Abertura da sessão",
                "15 de janeiro de 2027, às 9h30 (horário de Brasília)",
              ),
              metaRow(
                h,
                "Fundamento legal",
                "Lei nº 14.133/2021 e Decreto Municipal nº 1.204/2023",
              ),
              metaRow(
                h,
                "Valor global estimado",
                money.format(items.reduce((sum, [, , , q, p]) => sum + q * p, 0)),
              ),
            ),
          h.text.style({ ...caption, margin: [0, 0, 8, 0] }).children("SUMÁRIO"),
          h.toc.depth(2).style({ family: sans, fontSize: 9.2, lineHeight: 1.5, color: "ink" }),
          h.pageBreak,
          h.heading
            .id("preambulo")
            .level(1)
            .style({ family: sans, color: "ink" })
            .children("1. Preâmbulo"),
          ...sectionText(h, [
            "O Município, por intermédio da Secretaria Municipal de Administração, torna público que realizará licitação na modalidade pregão, na forma eletrônica, para registro de preços, com critério de julgamento pelo menor preço por item, nos termos da legislação vigente e das condições estabelecidas neste edital e em seus anexos.",
            "A sessão pública será conduzida pelo agente de contratação designado, com o apoio da equipe de apoio, e ocorrerá integralmente em ambiente eletrônico, assegurada a publicidade dos atos e a rastreabilidade das decisões tomadas em cada etapa do procedimento.",
          ]),
          h.text
            .style(paragraph)
            .children(
              "Todas as referências de tempo observam o horário oficial de Brasília, e os documentos eletrônicos produzidos no curso do certame serão assinados com certificado digital",
              h.footnote.children(
                "Admite-se assinatura eletrônica avançada para atos internos; para contratos e atas exige-se assinatura qualificada com certificado ICP-Brasil, conforme a Lei nº 14.063/2020 e a MP nº 2.200-2/2001.",
              ),
              ", garantindo autenticidade, integridade e validade jurídica aos atos praticados pelas partes.",
            ),
          h.heading
            .id("objeto")
            .level(1)
            .style({ family: sans, color: "ink" })
            .children("2. Do objeto"),
          ...sectionText(h, [
            "Constitui objeto desta licitação o registro de preços para a eventual aquisição de mobiliário corporativo, conforme as especificações, quantidades estimadas e exigências estabelecidas no termo de referência, que integra este edital como anexo independentemente de transcrição.",
            "A existência de preços registrados não obriga a administração a firmar as contratações que deles poderão advir, facultando-se a realização de licitação específica para a aquisição pretendida, assegurada a preferência ao fornecedor registrado em igualdade de condições.",
          ]),
          h.heading
            .id("itens")
            .level(2)
            .style({ family: sans, color: "ink" })
            .children("2.1 Quadro de itens e preços máximos"),
          h.text
            .style(lead)
            .children(
              "Os preços máximos aceitáveis decorrem de ampla pesquisa de mercado",
              h.footnote.children(
                "Pesquisa realizada no Painel de Preços, em contratações similares de outros entes públicos e com fornecedores do ramo, nos termos do art. 23 da Lei nº 14.133/2021.",
              ),
              " e estão consolidados no quadro a seguir, que também acompanha este edital como planilha editável anexada ao arquivo.",
            ),
          itemsTable(h),
          h.heading
            .id("participacao")
            .level(1)
            .style({ family: sans, color: "ink" })
            .children("3. Das condições de participação"),
          ...sectionText(h, [
            "Poderão participar deste pregão os interessados cujo ramo de atividade seja compatível com o objeto desta licitação e que estejam previamente credenciados no sistema eletrônico utilizado para a realização do certame.",
            "Não poderão disputar esta licitação o autor do anteprojeto ou do termo de referência, a empresa da qual o autor seja dirigente, gerente, controlador, acionista ou detentor de mais de cinco por cento do capital com direito a voto, nem a pessoa física ou jurídica que se encontre impedida de licitar e contratar com a administração.",
            "A participação de cooperativas fica condicionada à demonstração de que os serviços ou fornecimentos poderão ser executados com autonomia pelos cooperados, sem relação de subordinação entre a cooperativa e os cooperados, nem entre a administração e os cooperados.",
            "Será assegurado às microempresas e empresas de pequeno porte o tratamento favorecido previsto na legislação complementar, inclusive quanto ao empate ficto e à regularização tardia de documentos fiscais e trabalhistas.",
          ]),
          h.heading
            .id("proposta")
            .level(1)
            .style({ family: sans, color: "ink" })
            .children("4. Da apresentação da proposta"),
          ...sectionText(h, [
            "A licitante deverá encaminhar a proposta exclusivamente por meio do sistema, até a data e o horário estabelecidos para a abertura da sessão pública, quando então encerrar-se-á automaticamente a etapa de envio dessa documentação.",
            "A proposta deverá conter a descrição detalhada do objeto, a indicação da marca e do modelo, o prazo de validade não inferior a sessenta dias, o prazo de entrega e o preço unitário e total de cada item, expressos em moeda corrente nacional, com no máximo duas casas decimais.",
            "Os preços propostos serão de exclusiva responsabilidade da licitante, não lhe assistindo o direito de pleitear qualquer alteração sob a alegação de erro, omissão ou qualquer outro pretexto, ressalvadas as hipóteses de reequilíbrio econômico-financeiro devidamente comprovadas.",
            "A licitante poderá retirar ou substituir a proposta e os documentos de habilitação anteriormente inseridos no sistema até a abertura da sessão pública, sendo vedada qualquer alteração após esse momento, salvo as diligências promovidas pelo agente de contratação.",
          ]),
          h.heading
            .id("julgamento")
            .level(2)
            .style({ family: sans, color: "ink" })
            .children("4.1 Do julgamento e da aceitabilidade"),
          ...sectionText(h, [
            "Encerrada a etapa de lances, o agente de contratação verificará a conformidade da proposta classificada em primeiro lugar quanto à adequação ao objeto e à compatibilidade do preço em relação ao máximo estipulado para a contratação.",
            "Será desclassificada a proposta que contiver vícios insanáveis, não obedecer às especificações técnicas pormenorizadas no edital, apresentar preços inexequíveis ou permanecer acima do orçamento estimado para a contratação, ou ainda que não tiver sua exequibilidade demonstrada quando exigido pela administração.",
          ]),
          h.heading
            .id("habilitacao")
            .level(1)
            .style({ family: sans, color: "ink" })
            .children("5. Da habilitação"),
          h.text
            .style(lead)
            .children(
              "Para fins de habilitação, a licitante deverá comprovar, por meio de documentação válida e eficaz",
              h.footnote.children(
                "Os documentos emitidos eletronicamente terão sua autenticidade conferida nos sítios oficiais dos órgãos emissores, dispensada a apresentação de cópias autenticadas.",
              ),
              ", o atendimento aos requisitos a seguir relacionados:",
            ),
          h.list
            .marker("lowerAlpha")
            .style({ ...body, gap: 3, margin: [2, 0, 8, 12] })
            .children(
              h.item(
                h.text
                  .style(body)
                  .children(
                    "habilitação jurídica, mediante ato constitutivo, estatuto ou contrato social em vigor, devidamente registrado;",
                  ),
              ),
              h.item(
                h.text
                  .style(body)
                  .children(
                    "regularidade fiscal, social e trabalhista, inclusive perante a Seguridade Social e o Fundo de Garantia do Tempo de Serviço;",
                  ),
              ),
              h.item(
                h.text
                  .style(body)
                  .children(
                    "qualificação técnica, por meio de atestados de capacidade compatíveis em características, quantidades e prazos com o objeto;",
                  ),
              ),
              h.item(
                h.text
                  .style(body)
                  .children(
                    "qualificação econômico-financeira, com certidão negativa de falência e índices contábeis iguais ou superiores a um.",
                  ),
              ),
            ),
          ...sectionText(h, [
            "A verificação pelo órgão ou entidade promotora do certame nos sítios eletrônicos oficiais de órgãos e entidades emissores de certidões constitui meio legal de prova, para fins de habilitação, e dispensa a juntada de documentos complementares.",
            "Na hipótese de a licitante não atender às exigências de habilitação, o agente de contratação examinará a proposta subsequente e assim sucessivamente, na ordem de classificação, até a seleção da proposta que melhor atenda a este edital.",
          ]),
          h.heading
            .id("recursos")
            .level(1)
            .style({ family: sans, color: "ink" })
            .children("6. Dos recursos"),
          ...sectionText(h, [
            "Qualquer licitante poderá, durante o prazo concedido na sessão pública, de forma imediata e motivada, em campo próprio do sistema, manifestar sua intenção de recorrer, sob pena de preclusão, ficando a autoridade superior autorizada a adjudicar o objeto à licitante declarada vencedora.",
            "As razões do recurso deverão ser apresentadas no prazo de três dias úteis, contado da data de intimação ou de lavratura da ata, ficando os demais licitantes, desde logo, intimados para, querendo, apresentarem suas contrarrazões em igual prazo, assegurada vista imediata dos elementos indispensáveis à defesa de seus interesses.",
            "O acolhimento do recurso implicará a invalidação apenas dos atos insuscetíveis de aproveitamento, e o recurso terá efeito suspensivo do ato ou da decisão recorrida até que sobrevenha decisão final da autoridade competente.",
          ]),
          h.heading
            .id("sancoes")
            .level(1)
            .style({ family: sans, color: "ink" })
            .children("7. Das sanções administrativas"),
          h.text
            .style(lead)
            .children(
              "Comete infração administrativa a licitante que, com dolo ou culpa, deixar de entregar a documentação exigida, não mantiver a proposta, apresentar declaração falsa ou praticar ato fraudulento na execução do contrato",
              h.footnote.children(
                "As infrações e as respectivas sanções estão tipificadas nos arts. 155 a 163 da Lei nº 14.133/2021, observados o contraditório e a ampla defesa.",
              ),
              ", sujeitando-se às sanções de advertência, multa, impedimento de licitar e contratar e declaração de inidoneidade, aplicadas isolada ou cumulativamente.",
            ),
          ...sectionText(h, [
            "Na aplicação das sanções serão considerados a natureza e a gravidade da infração cometida, as peculiaridades do caso concreto, as circunstâncias agravantes ou atenuantes, os danos que dela provierem para a administração pública e a implantação ou o aperfeiçoamento de programa de integridade.",
            "A multa será calculada na forma deste edital ou do contrato, não poderá ser inferior a meio por cento nem superior a trinta por cento do valor do contrato licitado e será descontada da garantia prestada, quando houver, ou cobrada judicialmente.",
          ]),
          h.heading
            .id("glossario")
            .level(1)
            .style({ family: sans, color: "ink" })
            .children("8. Glossário"),
          h.text
            .style(lead)
            .children(
              "Para a correta interpretação deste edital e de seus anexos, adotam-se as definições a seguir, dispostas em ordem alfabética e em duas colunas balanceadas.",
            ),
          h.columns
            .count(2)
            .gap(22)
            .style({ margin: [4, 0, 10, 0] })
            .children(
              ...glossary.map(([term, definition]) =>
                h.text
                  .style({ ...body, fontSize: 9.2, lineHeight: 1.4, margin: [0, 0, 6, 0] })
                  .children(
                    h.span
                      .style({ family: sans, fontWeight: 600, fontSize: 8.8, color: "accent" })
                      .children(term),
                    " — ",
                    definition,
                  ),
              ),
            ),
          h.heading
            .id("disposicoes")
            .level(1)
            .style({ family: sans, color: "ink" })
            .children("9. Das disposições gerais"),
          ...sectionText(h, [
            "Será divulgada ata da sessão pública no sistema eletrônico, contendo o registro das licitantes participantes, das propostas apresentadas, da análise da documentação de habilitação e dos recursos interpostos, bem como da decisão sobre cada um deles.",
            "Não havendo expediente ou ocorrendo qualquer fato superveniente que impeça a realização do certame na data marcada, a sessão será automaticamente transferida para o primeiro dia útil subsequente, no mesmo horário anteriormente estabelecido, desde que não haja comunicação em contrário.",
            "As normas disciplinadoras da licitação serão sempre interpretadas em favor da ampliação da disputa entre os interessados, desde que não comprometam o interesse da administração, o princípio da isonomia, a finalidade e a segurança da contratação.",
            "Os casos omissos serão resolvidos pelo agente de contratação, com fundamento na legislação aplicável, nos princípios gerais do direito administrativo e nas orientações dos órgãos de controle, cabendo recurso à autoridade superior.",
            "Para dirimir quaisquer questões decorrentes deste edital, não resolvidas na esfera administrativa, fica eleito o foro da comarca do município, com renúncia expressa a qualquer outro, por mais privilegiado que seja.",
          ]),
          h.text
            .style(paragraph)
            .children(
              "Os pedidos de esclarecimento podem ser protocolados em https://compras.example.gov.br/pregao-12-2026 ou enviados ao endereço eletrônico compras@prefeitura.example.gov.br, sempre informando o CNPJ 12.345.678/0001-90 da interessada; consulte também a seção ",
              h.span
                .href("#habilitacao")
                .style({ color: "accent", textDecoration: "underline" })
                .children("5. Da habilitação"),
              ", na página ",
              h.pageRef.target("habilitacao"),
              ".",
            ),
          h.pageBreak,
          h.heading
            .id("anexo-contrato")
            .level(1)
            .style({ family: sans, color: "ink" })
            .children("Anexo I — Minuta do contrato"),
          ...sectionText(h, [
            "Pelo presente instrumento, de um lado o Município, doravante denominado contratante, e de outro a pessoa jurídica qualificada no preâmbulo da ata de registro de preços, doravante denominada contratada, resolvem celebrar o presente contrato, que se regerá pelas cláusulas e condições seguintes.",
          ]),
          h.heading
            .id("clausula-primeira")
            .level(2)
            .style({ family: sans, color: "ink" })
            .children("Cláusula primeira — do objeto e da vigência"),
          ...sectionText(h, [
            "O objeto do presente contrato é o fornecimento dos itens adjudicados, nas condições estabelecidas no termo de referência e na proposta vencedora, documentos que integram este instrumento independentemente de transcrição.",
            "O prazo de vigência da contratação é de doze meses, contados da assinatura, prorrogável na forma da lei, desde que a contratada mantenha as condições de habilitação e a vantajosidade dos preços seja demonstrada.",
          ]),
          h.heading
            .id("clausula-segunda")
            .level(2)
            .style({ family: sans, color: "ink" })
            .children("Cláusula segunda — do pagamento e do reajuste"),
          ...sectionText(h, [
            "O pagamento será efetuado no prazo de até trinta dias, contados do recebimento definitivo, mediante a apresentação da nota fiscal devidamente atestada pelo fiscal do contrato, por meio de ordem bancária creditada na conta corrente indicada pela contratada.",
            "Os preços são fixos e irreajustáveis no prazo de um ano contado da data do orçamento estimado; após esse período, serão reajustados pela variação do índice oficial previsto no edital, mediante requerimento da contratada.",
          ]),
          h.heading
            .id("clausula-terceira")
            .level(2)
            .style({ family: sans, color: "ink" })
            .children("Cláusula terceira — das obrigações das partes"),
          ...sectionText(h, [
            "São obrigações da contratada entregar os bens no prazo e no local indicados, em perfeitas condições, acompanhados da respectiva nota fiscal, responsabilizando-se pelos vícios e danos decorrentes do produto, de acordo com o Código de Defesa do Consumidor.",
            "São obrigações da contratante receber o objeto no prazo e nas condições estabelecidas, verificar minuciosamente a conformidade dos bens recebidos com as especificações, comunicar à contratada as imperfeições encontradas e efetuar o pagamento no prazo previsto.",
            "A fiscalização da execução será exercida por representante designado pela contratante, ao qual competirá dirimir as dúvidas que surgirem no curso da execução e dar ciência de tudo à autoridade competente, sem prejuízo da responsabilidade da contratada.",
          ]),
          h.view.style({ keepTogether: true }).children(
            h.heading
              .id("aceite")
              .level(1)
              .style({ family: sans, color: "ink" })
              .children("Termo de aceite e assinaturas"),
            h.text
              .style(lead)
              .children(
                "As partes declaram que leram e concordam com todas as cláusulas deste instrumento. Os campos abaixo podem ser preenchidos no próprio arquivo antes da assinatura digital.",
              ),
            h.view
              .style({
                gap: 8,
                margin: [6, 0, 14, 0],
                padding: [12, 14, 12, 14],
                background: "tint",
                borderRadius: 3,
              })
              .children(
                h.row
                  .style({ gap: 14 })
                  .children(
                    h.view
                      .style({ grow: 1, basis: 1, gap: 3 })
                      .children(
                        h.text
                          .style({ ...caption, color: "muted" })
                          .children("REPRESENTANTE LEGAL"),
                        h.textField.name("representante").style({ height: 22 }),
                      ),
                    h.view
                      .style({ width: 160, gap: 3 })
                      .children(
                        h.text.style({ ...caption, color: "muted" }).children("CNPJ DA CONTRATADA"),
                        h.textField.name("cnpj").value("12.345.678/0001-90").style({ height: 22 }),
                      ),
                  ),
                h.row
                  .style({ gap: 8, align: "center" })
                  .children(
                    h.checkbox.name("declaracao").style({ width: 11, height: 11 }),
                    h.text
                      .style({ family: sans, fontSize: 8.6, grow: 1, color: "ink" })
                      .children(
                        "Declaro, sob as penas da lei, que as informações prestadas são verdadeiras.",
                      ),
                  ),
              ),
            h.row
              .style({ gap: 28, margin: [20, 0, 0, 0], keepTogether: true })
              .children(
                signatureCard(
                  h,
                  "Contratante · Secretário Municipal de Administração",
                  "Ana Beatriz Correia",
                  "assinatura-contratante",
                ),
                signatureCard(
                  h,
                  "Contratada · Representante legal",
                  "Carlos Eduardo Nogueira",
                  "assinatura-contratada",
                ),
              ),
          ),
        ),
    ),
});
