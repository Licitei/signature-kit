import type { View } from "@effect/ui";
import type { Html } from "@effect/ui/html";
import { codeBlock } from "./highlight";
import { icon } from "./icons";
import type { IconName } from "./icons";
import { PdfCoreHeroMount } from "./pdf-core-hero";
import { pagePath } from "./routes";
import { landing } from "./styles/landing";
import { pages } from "./styles/pages";
import { shell } from "./styles/shell";
import { cx } from "./styles";

export const pdfCorePath = pagePath("pdf-core");
export const pdfCoreTitle = "pdf-core: motor de PDF em Rust e WebAssembly";
export const pdfCoreDescription =
  "Motor de PDF em Rust, sem dependências, compilado para WebAssembly: texto em ordem de leitura, renderização, escrita incremental e análise de assinaturas.";
const readme =
  "https://github.com/Licitei/signature-kit/blob/e8dff0bd01c4dc83a35d2306b62c502de6e527ed/packages/engine/README.md";
const benchmarks = `${readme}#extraction-benchmarks`;

type ToolPageLink = {
  readonly label: string;
  readonly hint: string;
  readonly href: string;
  readonly kind?: string;
};

const relatedKind = (href: string) =>
  href.startsWith("/blog/") ? "Artigo" : href.startsWith("/docs/") ? "Documentação" : "Ferramenta";

const relatedSection = <Msg>(h: Html.H<Msg>, links: ReadonlyArray<ToolPageLink>) =>
  h.section.attr("class", cx(landing.section)).children(
    h.div
      .attr("class", cx(landing.head))
      .attr("data-reveal", "")
      .children(h.h2.attr("class", cx(landing.sectionTitle)).children("Continue por aqui")),
    h.ul
      .attr("class", cx(landing.related))
      .attr("data-reveal", "")
      .attr("data-reveal-stagger", "")
      .children(
        ...links.map((link) =>
          h.li.key(link.href).children(
            h.a
              .attr("class", cx(landing.relatedCard))
              .attr("href", link.href)
              .attr("target", link.href.startsWith("http") ? "_blank" : undefined)
              .attr("rel", link.href.startsWith("http") ? "noopener" : undefined)
              .children(
                h.span
                  .attr("class", cx(landing.relatedKind))
                  .children(link.kind ?? relatedKind(link.href)),
                h.strong.attr("class", cx(landing.relatedTitle)).children(link.label),
                h.span.attr("class", cx(landing.cellBody)).children(link.hint),
                h.span
                  .attr("class", cx(landing.relatedArrow))
                  .attr("aria-hidden", "true")
                  .children("→"),
              ),
          ),
        ),
      ),
  );

const metrics: ReadonlyArray<{
  value: number;
  decimals: number;
  unit: string;
  label: string;
}> = [
  { value: 2.42, decimals: 2, unit: "ms por página", label: "Markdown do documento inteiro" },
  { value: 5.07, decimals: 2, unit: "ms", label: "Primeira página em Markdown, p50" },
  { value: 98.8, decimals: 1, unit: "%", label: "Trechos de evidência recuperados (248 de 251)" },
  { value: 5435, decimals: 0, unit: "páginas", label: "Corpus de 30 editais de licitação" },
];

const engines: ReadonlyArray<{
  name: string;
  detail: string;
  perPage: number;
  first: string;
  whole: string;
  evidence: string;
  failures: string;
  own: boolean;
}> = [
  {
    name: "SignatureKit pdf-core",
    detail: "Wasm",
    perPage: 2.42,
    first: "5,07 / 18,15 ms",
    whole: "71,92 ms / 1,54 s",
    evidence: "248/251 (98,8%)",
    failures: "0/30",
    own: true,
  },
  {
    name: "LiteParse 2.20.0",
    detail: "PDFium nativo",
    perPage: 13.41,
    first: "22,69 / 56,23 ms",
    whole: "382,55 ms / 9,75 s",
    evidence: "229/251 (91,2%)",
    failures: "0/30",
    own: false,
  },
  {
    name: "PDF Inspector 1.27.0",
    detail: "nativo",
    perPage: 34.68,
    first: "379,84 ms / 13,82 s",
    whole: "1,55 / 19,80 s",
    evidence: "211/251 (84,1%)",
    failures: "1/30",
    own: false,
  },
  {
    name: "PDF Inspector 1.27.0",
    detail: "Wasm",
    perPage: 49.26,
    first: "208,96 ms / 3,69 s",
    whole: "2,25 / 33,32 s",
    evidence: "211/251 (84,1%)",
    failures: "1/30",
    own: false,
  },
];

const capabilities: ReadonlyArray<{ glyph: IconName; title: string; body: string }> = [
  {
    glyph: "list",
    title: "Texto em ordem de leitura",
    body: "Colunas lidas uma de cada vez, títulos que atravessam colunas antes delas e notas de rodapé no fim da página.",
  },
  {
    glyph: "file",
    title: "Markdown e tabelas",
    body: "Parágrafos, títulos, listas e tabelas GFM. A hifenização de fim de linha é resolvida sem dicionário.",
  },
  {
    glyph: "pen",
    title: "Trechos com estilo e links",
    body: "inspect devolve retângulos, tamanho da fonte, negrito, itálico e as anotações de link de cada página.",
  },
  {
    glyph: "sparkles",
    title: "Renderização",
    body: "Display lists compactas pintadas com Canvas 2D no navegador, em janelas e em workers.",
  },
  {
    glyph: "copy",
    title: "Escrita",
    body: "Atualização incremental que preserva assinaturas anteriores, reescrita completa, união de páginas e documentos novos.",
  },
  {
    glyph: "signature",
    title: "Assinaturas e revisões",
    body: "Dicionários de assinatura, ByteRange e revisões completas, com limites de trabalho definidos.",
  },
  {
    glyph: "zap",
    title: "Leitura por faixas",
    body: "openLazy lê só os bytes das páginas pedidas de um arquivo, Blob ou API com Range.",
  },
  {
    glyph: "search",
    title: "Diagnóstico para OCR",
    body: "pageDiagnostics indica quais páginas têm camada de texto utilizável antes de você chamar um OCR.",
  },
  {
    glyph: "lock",
    title: "PDFs criptografados",
    body: "Abre arquivos do Standard Security com senha de abertura vazia (RC4, AESV2 e AESV3).",
  },
];

const promiseSnippet = `import { loadPdfCoreBrowser } from "@signature-kit/engine/wasm/promise"

const core = await loadPdfCoreBrowser()

// pdf: Uint8Array com os bytes do arquivo
const pages = await core.text(pdf, { format: "markdown" })
const tables = await core.tables(pdf, { pageIndexes: [0] })`;

const effectSnippet = `import { NodeServices } from "@effect/platform-node"
import { PdfCore } from "@signature-kit/engine/wasm/pdf-core"
import { pdfCoreFileLayer } from "@signature-kit/engine/wasm/file"
import { Effect, Layer } from "effect"

const program = Effect.gen(function* () {
  const core = yield* PdfCore
  const inspection = yield* core.inspect(pdf, { text: true, links: true })
  return inspection.pages.map((page) => page.mediaBox)
})

program.pipe(Effect.provide(pdfCoreFileLayer.pipe(Layer.provide(NodeServices.layer))))`;

export const pdfCoreStructuredData = (origin: string) => ({
  "@context": "https://schema.org",
  "@type": "SoftwareSourceCode",
  name: "@signature-kit/engine",
  description: pdfCoreDescription,
  url: `${origin}${pdfCorePath}`,
  codeRepository: readme,
  programmingLanguage: ["Rust", "TypeScript", "WebAssembly"],
  runtimePlatform: ["Node.js", "Bun", "Navegador"],
  license: "https://github.com/Licitei/signature-kit/blob/main/LICENSE",
  author: { "@type": "Organization", name: "Licitei", url: "https://licitei.com.br" },
});

const largest = Math.max(...engines.map((engine) => engine.perPage));

export const pdfCoreView = <Msg>(h: Html.H<Msg>, demo: View.Input<Msg>): View.Input<Msg> => [
  h.section.attr("class", cx(landing.signHero, pages.engineHero)).children(
    h.canvas
      .attr("class", cx(pages.engineCanvas))
      .attr("data-pdf-core-hero", "")
      .attr("aria-hidden", "true")
      .onMount(PdfCoreHeroMount({})),
    h.div.attr("class", cx(pages.engineInner)).children(
      h.div
        .attr("class", cx(landing.signCopy, pages.engineCopy))
        .attr("data-enter", "")
        .children(
          h.p.attr("class", cx(pages.engineEyebrow)).children("@signature-kit/engine"),
          h.h1.attr("class", cx(landing.signTitle)).children("O motor de PDF do SignatureKit."),
          h.p
            .attr("class", cx(landing.signLead, pages.engineLead))
            .children(
              "Escrito em Rust, sem dependências externas, e compilado para WebAssembly. Extrai texto em ordem de leitura, renderiza páginas, escreve atualizações incrementais e analisa assinaturas, no servidor e no navegador.",
            ),
          h.div
            .attr("class", cx(landing.heroActions))
            .children(
              h.a
                .attr("class", cx(shell.primary))
                .attr("href", "#demo")
                .children("Testar com um PDF"),
              h.a
                .attr("class", cx(shell.outlineLight))
                .attr("href", readme)
                .children("Ver no GitHub"),
            ),
        ),
      h.dl
        .attr("class", cx(pages.metrics))
        .attr("data-enter", "")
        .children(
          ...metrics.map((metric) =>
            h.div
              .key(metric.label)
              .attr("class", cx(pages.metric))
              .children(
                h.dt.attr("class", cx(pages.metricLabel)).children(metric.label),
                h.dd.attr("class", cx(pages.metricValue)).children(
                  h.span
                    .attr("data-count", String(metric.value))
                    .attr("data-count-decimals", String(metric.decimals))
                    .children(
                      metric.value.toLocaleString("pt-BR", {
                        minimumFractionDigits: metric.decimals,
                        maximumFractionDigits: metric.decimals,
                      }),
                    ),
                  h.span.attr("class", cx(pages.metricUnit)).children(metric.unit),
                ),
              ),
          ),
        ),
      h.p
        .attr("class", cx(pages.engineNote))
        .children(
          "Medições publicadas no README do pacote: 30 documentos de licitação com texto selecionável, 5.435 páginas, Bun 1.4.5 em Linux x64.",
        ),
    ),
  ),
  h.section
    .attr("class", cx(pages.engineBand))
    .attr("id", "demo")
    .children(
      h.div.attr("class", cx(pages.engineSection)).children(
        h.div
          .attr("class", cx(landing.head))
          .attr("data-reveal", "")
          .children(
            h.h2
              .attr("class", cx(landing.sectionTitle, pages.onDark))
              .children("Teste com um PDF seu"),
            h.p
              .attr("class", cx(landing.lead, pages.onDarkMuted))
              .children(
                "O WebAssembly só é carregado quando você escolhe um arquivo. O PDF fica no seu navegador e o tempo exibido é o da extração no seu dispositivo.",
              ),
          ),
        h.div.attr("data-reveal", "").children(demo),
      ),
    ),
  h.section.attr("class", cx(landing.section)).children(
    h.div
      .attr("class", cx(landing.head))
      .attr("data-reveal", "")
      .children(
        h.h2.attr("class", cx(landing.sectionTitle)).children("Comparação em editais de licitação"),
        h.p
          .attr("class", cx(landing.lead))
          .children(
            "Milissegundos por página para converter o documento inteiro em Markdown. Barras menores são melhores.",
          ),
      ),
    h.ol
      .attr("class", cx(pages.bars))
      .attr("data-reveal", "")
      .children(
        ...engines.map((engine) =>
          h.li
            .key(`${engine.name}-${engine.detail}`)
            .attr("class", cx(pages.barRow))
            .children(
              h.span
                .attr("class", cx(pages.barName))
                .children(
                  engine.name,
                  h.span.attr("class", cx(pages.barDetail)).children(` ${engine.detail}`),
                ),
              h.span.attr("class", cx(pages.barTrack)).children(
                h.span
                  .attr("class", cx(pages.bar, engine.own && pages.barOwn))
                  .style({ width: `${((engine.perPage / largest) * 100).toFixed(2)}%` })
                  .attr("data-grow", ""),
              ),
              h.span
                .attr("class", cx(pages.barValue))
                .children(
                  `${engine.perPage.toLocaleString("pt-BR", { minimumFractionDigits: 2 })} ms`,
                ),
            ),
        ),
      ),
    h.div
      .attr("class", cx(pages.tableWrap))
      .attr("data-reveal", "")
      .children(
        h.table.attr("class", cx(pages.table)).children(
          h.thead.children(
            h.tr.children(
              ...[
                "Motor",
                "Primeira página, p50 / p90",
                "Documento inteiro, p50 / p90",
                "ms por página",
                "Evidências encontradas",
                "Falhas",
              ].map((label) =>
                h.th.key(label).attr("scope", "col").attr("class", cx(pages.th)).children(label),
              ),
            ),
          ),
          h.tbody.children(
            ...engines.map((engine) =>
              h.tr
                .key(`${engine.name}-${engine.detail}`)
                .attr("class", cx(engine.own && pages.rowOwn))
                .children(
                  h.th
                    .attr("scope", "row")
                    .attr("class", cx(pages.td, pages.tdName))
                    .children(`${engine.name} (${engine.detail})`),
                  h.td.attr("class", cx(pages.td)).children(engine.first),
                  h.td.attr("class", cx(pages.td)).children(engine.whole),
                  h.td
                    .attr("class", cx(pages.td))
                    .children(engine.perPage.toLocaleString("pt-BR", { minimumFractionDigits: 2 })),
                  h.td.attr("class", cx(pages.td)).children(engine.evidence),
                  h.td.attr("class", cx(pages.td)).children(engine.failures),
                ),
            ),
          ),
        ),
      ),
    h.div
      .attr("class", cx(pages.method))
      .attr("data-reveal", "")
      .children(
        h.h3.attr("class", cx(landing.cellTitle)).children("Como foi medido"),
        h.p
          .attr("class", cx(landing.cellBody))
          .children(
            "Trinta documentos de licitações públicas brasileiras com texto selecionável, de 15 a 697 páginas cada. O mesmo processo Bun 1.4.5, em Linux x64, chamou a API pública de cada motor em ordem rotativa, com os bytes já em memória, sem OCR e sem contar a inicialização. Tempos e evidências usam os 29 arquivos que todos os motores processaram com saída não vazia. As evidências são trechos literais do gabarito do corpus, como data de abertura e valor do contrato, procurados no Markdown gerado.",
          ),
        h.p
          .attr("class", cx(landing.cellBody))
          .children(
            "O corpus de licitações é mantido fora do repositório. O README não registra o hardware nem a data da execução, então trate os números como referência e repita a medição com o runner, que roda as fixtures públicas com as mesmas versões dos motores.",
          ),
        h.a
          .attr("class", cx(landing.textLink))
          .attr("href", benchmarks)
          .children("Ver metodologia e runner no README →"),
      ),
  ),
  h.section.attr("class", cx(landing.section, pages.tight)).children(
    h.div
      .attr("class", cx(landing.head))
      .attr("data-reveal", "")
      .children(
        h.h2.attr("class", cx(landing.sectionTitle)).children("O que o pdf-core faz"),
        h.p
          .attr("class", cx(landing.lead))
          .children(
            "Um único módulo WebAssembly lê, desenha e escreve PDF, com a mesma API no Node, no Bun e no navegador.",
          ),
      ),
    h.ul
      .attr("class", cx(pages.features))
      .attr("data-reveal", "")
      .attr("data-reveal-stagger", "")
      .children(
        ...capabilities.map((item) =>
          h.li
            .key(item.title)
            .attr("class", cx(pages.feature))
            .children(
              h.span.attr("class", cx(pages.featureIcon)).children(icon(h, item.glyph)),
              h.h3.attr("class", cx(landing.cellTitle)).children(item.title),
              h.p.attr("class", cx(landing.cellBody)).children(item.body),
            ),
        ),
      ),
  ),
  h.section.attr("class", cx(landing.section)).children(
    h.div
      .attr("class", cx(landing.head))
      .attr("data-reveal", "")
      .children(
        h.h2.attr("class", cx(landing.sectionTitle)).children("Com Promises ou com Effect"),
        h.p
          .attr("class", cx(landing.lead))
          .children(
            "O cliente com Promises atende apps sem Effect. O serviço PdfCore entra em programas Effect como qualquer outra dependência.",
          ),
      ),
    h.div
      .attr("class", cx(pages.snippets))
      .attr("data-reveal", "")
      .children(
        codeBlock(h, { label: "navegador.ts", source: promiseSnippet, language: "ts" }),
        codeBlock(h, { label: "servidor.ts", source: effectSnippet, language: "ts" }),
      ),
  ),
  relatedSection(h, [
    {
      kind: "Código",
      label: "README do pdf-core",
      hint: "API completa, limites, ABI do Wasm e benchmarks.",
      href: readme,
    },
    {
      kind: "Documentação",
      label: "Começar com o SignatureKit v2",
      hint: "Como instalar o workspace e usar o runtime local.",
      href: pagePath("docs"),
    },
    {
      kind: "Notas de versão",
      label: "Ordem de leitura com colunas",
      hint: "Como as colunas e o fluxo de texto são detectados.",
      href: pagePath("changelog/pdf-core-reading-order"),
    },
    {
      kind: "Notas de versão",
      label: "Extração mais rápida",
      hint: "Páginas selecionadas e Markdown.",
      href: pagePath("changelog/pdf-extraction-performance"),
    },
  ]),
];
