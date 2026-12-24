import * as NodeServices from "@effect/platform-node/NodeServices";
import { Digest } from "effect/crypto";
import { expect, layer } from "@effect/vitest";
import { Effect, Layer, Schema } from "effect";
import { Buffer } from "node:buffer";
import { spawnSync } from "node:child_process";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  descriptionFragments,
  DocumentHeader,
  ProposalItems,
  proposalTotals,
  SignatureBlock,
} from "../../dist/pdf-blocks.js";
import type { ProposalItem } from "../../dist/pdf-blocks.js";
import {
  Facts,
  Diagram,
  MathFormula,
  EllipseShape,
  LinearGradient,
  RectShape,
  Text,
} from "../../dist/compose.js";
import type { ComposeNode } from "../../dist/compose.js";
import {
  component,
  composeView,
  renderDocument,
  renderView,
  staticPdf,
} from "../../dist/pdf-ui.js";
import type { H, PdfElement } from "../../dist/pdf-ui.js";

import { SignaturePanel } from "../../dist/pdf-stamps.js";
import { richText } from "../../dist/rich-text.js";
import { composeFileLayer } from "../../dist/wasm/compose.js";
import { pdfCoreFileLayer } from "../../dist/wasm/file.js";
import { fontsFor } from "../../dist/fonts.js";
import { fontLibraryFileLayer } from "../../dist/wasm/fonts.js";
import { PdfCore } from "../../dist/wasm/pdf-core.js";
import { wideLogo } from "./letterhead-fixtures.js";

const testLayer = Layer.mergeAll(composeFileLayer, pdfCoreFileLayer, fontLibraryFileLayer).pipe(
  Layer.provide([NodeServices.layer, Digest.layerWebCrypto]),
);
const tools = ["qpdf", "pdffonts", "pdftotext", "pdftoppm"];
const available = tools.every(
  (name) => spawnSync(name, [name === "qpdf" ? "--version" : "-v"]).status === 0,
);
const run = (name: string, args: string[]) =>
  Effect.sync(() => {
    const result = spawnSync(name, args, { encoding: "utf8", timeout: 20000 });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    return result.stdout;
  });
const directory = Effect.acquireRelease(
  Effect.promise(() => mkdtemp(join(tmpdir(), "signature-kit-pdf-ui-"))),
  (path) => Effect.promise(() => rm(path, { recursive: true })),
);

const Empty = Schema.Struct({});
const view = (render: (h: H<never>) => PdfElement<never, never, "page" | "text">) =>
  component({
    name: "Fixture",
    props: Empty,
    model: Schema.Struct({}),
    message: Schema.Never,
  }).make({
    init: () => ({}),
    update: ($) => $.model,
    view: (h) => h.document(render(h)),
  });

const validate = (pdf: Uint8Array, pages: number) =>
  Effect.gen(function* () {
    const tmp = yield* directory;
    const file = join(tmp, "document.pdf");
    yield* Effect.promise(() => writeFile(file, pdf));
    yield* run("qpdf", ["--check", file]);
    const fonts = yield* run("pdffonts", [file]);
    for (const line of fonts
      .split("\n")
      .slice(2)
      .filter((row) => row.trim().length > 0))
      expect(line).toMatch(/yes\s+yes\s+yes/);
    yield* run("pdftoppm", ["-png", "-r", "24", file, join(tmp, "page")]);
    const rendered = yield* Effect.promise(() => readdir(tmp));
    expect(rendered.filter((name) => name.startsWith("page-"))).toHaveLength(pages);
    return yield* run("pdftotext", ["-layout", file, "-"]);
  });

const items = (count: number): ProposalItem[] =>
  Array.from({ length: count }, (_, index) => ({
    code: String(index + 1).padStart(2, "0"),
    description: `Cadeira giratória modelo ${index + 1} com apoio lombar regulável`,
    detail: index % 4 === 0 ? "Garantia de 24 meses, montagem inclusa" : undefined,
    unit: "UN",
    quantity: 2 + (index % 5),
    unitPrice: 389.9 + index * 12.35,
  }));

const Proposal = component({
  name: "ProposalFixture",
  props: Schema.Struct({ count: Schema.Finite }),
  model: Schema.Struct({}),
  message: Schema.Never,
}).make({
  init: () => ({}),
  update: ($) => $.model,
  view: (h) => {
    const { count } = h.props;
    return h.document(
      h.page.margins(48).children(
        h.footer(
          h.text
            .style({ fontSize: 7.5, textAlign: "right", color: "muted" })
            .children(h.pageNumber, "/", h.totalPages),
        ),
        DocumentHeader(h, {
          reference: "Pregão eletrônico 12/2026",
          title: "Proposta de preços",
          issuer: {
            name: "Móveis Exemplo Ltda.",
            logo: wideLogo,
            details: ["CNPJ 11.222.333/0001-81"],
          },
          meta: [
            { label: "Órgão", value: "Secretaria de Administração" },
            { label: "Validade", value: "60 dias" },
            { label: "Entrega", value: "30 dias corridos" },
          ],
        }),
        ProposalItems(h, {
          items: items(count),
          discount: 150,
          totalNote: "Valor global com desconto comercial aplicado",
        }),
        SignatureBlock(h, {
          anchor: "assinatura-proponente",
          name: "Maria Exemplo",
          role: "Representante legal",
          place: "Brasília, 7 de dezembro de 2026",
        }),
      ),
    );
  },
});

layer(testLayer)((it) => {
  it.effect("renders and composes static views without component boilerplate", () =>
    Effect.gen(function* () {
      const render = (h: H<never>) =>
        h.document(
          h.page.margins(48).children(
            DocumentHeader(h, {
              reference: "Pregão eletrônico 12/2026",
              title: "Ata de sessão",
              issuer: { name: "Móveis Exemplo Ltda.", details: ["CNPJ 11.222.333/0001-81"] },
              meta: [],
            }),
            h.text("Sessão aberta às 9h."),
          ),
        );
      const document = yield* renderView(render);
      expect(document).toEqual(yield* renderDocument(staticPdf(render), {}));
      expect(document.pages).toHaveLength(1);
      const pdf = yield* composeView(staticPdf(render), {});
      expect(new TextDecoder().decode(pdf.subarray(0, 5))).toBe("%PDF-");
      if (available) yield* validate(pdf, 1);
    }),
  );
  it.effect("typesets vector TeX and Mermaid blocks with selectable text", () =>
    Effect.gen(function* () {
      const formula = "\\frac{a+b}{c}";
      const diagram = "flowchart LR\nA[Entrada] --> B[Saída]";
      const Art = view((h) => h.page.children(h.math.source(formula), h.diagram.source(diagram)));
      const document = yield* renderDocument(Art, {});
      expect(document.pages[0]?.body).toMatchObject({
        children: [MathFormula(formula), Diagram(diagram)],
      });
      const pdf = yield* composeView(Art, {});
      const core = yield* PdfCore;
      const pages = yield* core.text(pdf, { dropRunningHeaders: false });
      expect(pages).toHaveLength(1);
      for (const part of ["a", "+", "b", "c", "Entrada", "Saída"]) expect(pages[0]).toContain(part);
      if (available) expect(yield* validate(pdf, 1)).toContain("Entrada");
      for (const bad of [
        view((h) => h.page(h.math.source("\\frac{a}"))),
        view((h) => h.page(h.diagram.source("invalid"))),
      ]) {
        expect(yield* Effect.flip(composeView(bad, {}))).toMatchObject({ _tag: "ComposeError" });
      }
    }),
  );

  it.effect("honors odd and even breaks, soft opportunities and paragraph controls", () =>
    Effect.gen(function* () {
      const Book = view((h) =>
        h.page(
          h.text
            .style({ width: 44, hangingPunctuation: true, widows: 2, orphans: 3 })
            .children("Texto", h.softBreak, "legal"),
          h.text.style({ breakBefore: "odd" }).children("Terceira"),
          h.pageBreak.style({ breakBefore: "even" }),
          h.text("Quarta"),
        ),
      );
      const pdf = yield* composeView(Book, {});
      const pages = yield* (yield* PdfCore).text(pdf, { dropRunningHeaders: false });
      expect(pages).toHaveLength(4);
      expect(pages[0]).toMatch(/Texto\s+legal/);
      expect(pages[1]?.trim()).toBe("");
      expect(pages[2]).toContain("Terceira");
      expect(pages[3]).toContain("Quarta");
    }),
  );

  it.effect(
    "refuses more children than a node can hold with a typed error",
    () =>
      Effect.gen(function* () {
        const breaks = Array.from({ length: 150_000 }, (): ComposeNode => ({
          kind: "pageBreak",
          style: {},
        }));
        for (const Flat of [
          view((h) => h.page(h.fragment.nodes(breaks))),
          view((h) => h.page(h.table(h.thead(h.fragment.nodes(breaks))))),
        ]) {
          const error = yield* Effect.flip(composeView(Flat, {}));
          expect(error).toMatchObject({ _tag: "ComposeError", code: "invalidDocument" });
          expect(error.message).toContain("150000 children");
        }
      }),
    30_000,
  );

  it.effect("inherits the page text style in every band and keeps box styles on the body", () =>
    Effect.gen(function* () {
      const Styled = view((h) =>
        h.page
          .style({ family: "Plex Serif", lang: "pt-BR", hyphens: "auto", lineHeight: 1.6, gap: 9 })
          .children(h.header(h.text("Cabecalho")), h.footer(h.text("Rodape")), h.text("Corpo")),
      );
      const document = yield* renderDocument(Styled, {});
      expect(document.pages[0]?.style).toEqual({
        family: "Plex Serif",
        lang: "pt-BR",
        hyphens: "auto",
        lineHeight: 1.6,
      });
      expect(document.pages[0]?.body.style).toEqual({ gap: 9, direction: "column" });
      const fonts = yield* fontsFor(document);
      expect(fonts.map(({ family, weight }) => [family, weight])).toEqual([["Plex Serif", 400]]);
      yield* composeView(Styled, {});
    }),
  );

  it.effect("gives repeated headings their own destinations", () =>
    Effect.gen(function* () {
      const Report = view((h) =>
        h.page.children(
          h.toc.depth(1),
          h.heading("Resumo"),
          h.pageBreak,
          h.heading.id("h-resumo-1").children("Resumo executivo"),
          h.pageBreak,
          h.heading("Resumo"),
          h.pageBreak,
          h.heading("Resumo"),
        ),
      );
      const document = yield* renderDocument(Report, {});
      const marks = (node: ComposeNode): ReadonlyArray<string> =>
        node.kind === "mark" ? [node.id] : "children" in node ? node.children.flatMap(marks) : [];
      expect(document.pages.flatMap(({ body }) => marks(body))).toEqual([
        "h-resumo",
        "h-resumo-1",
        "h-resumo-2",
        "h-resumo-3",
      ]);
      const pdf = yield* composeView(Report, {});
      const [toc = ""] = yield* (yield* PdfCore).text(pdf, { dropRunningHeaders: false });
      const targets = [...toc.matchAll(/^Resumo(?: executivo)?[\s.]+(\d+)$/gm)];
      expect(targets.map(([, page]) => page)).toEqual(["1", "2", "3", "4"]);
    }),
  );

  it.effect("keeps the first of two equal explicit ids and renames the later one", () =>
    Effect.gen(function* () {
      const pdf = yield* composeView(
        view((h) =>
          h.page.children(
            h.toc.depth(1),
            h.heading.id("abc").children("Primeiro"),
            h.pageBreak,
            h.heading.id("abc").children("Segundo"),
            h.pageBreak,
            h.heading.id("abc-1").children("Terceiro"),
          ),
        ),
        {},
      );
      const [toc = ""] = yield* (yield* PdfCore).text(pdf, { dropRunningHeaders: false });
      const targets = [...toc.matchAll(/^(?:Primeiro|Segundo|Terceiro)[\s.]+(\d+)$/gm)];
      expect(targets.map(([, page]) => page)).toEqual(["1", "2", "3"]);
    }),
  );

  it.effect("moves a heading and its destination together when it opens an odd page", () =>
    Effect.gen(function* () {
      const Chapter = view((h) =>
        h.page.children(
          h.text("Capa"),
          h.heading.outline(true).style({ breakBefore: "odd" }).children("Capitulo"),
        ),
      );
      const pdf = yield* composeView(Chapter, {});
      const { text } = yield* (yield* PdfCore).inspect(pdf, { text: true, links: false });
      expect(text.map((page) => page.text.trim())).toEqual(["Capa", "", "Capitulo"]);
      const document = yield* renderDocument(Chapter, {});
      const heading = document.pages[0]?.body;
      const box = heading !== undefined && "children" in heading ? heading.children[1] : undefined;
      expect(box).toMatchObject({
        style: { breakBefore: "odd" },
        children: [{ kind: "mark" }, { kind: "text" }],
      });
    }),
  );

  it.effect("accepts compose fragments as table rows and list items", () =>
    Effect.gen(function* () {
      const Mixed = view((h) =>
        h.page.children(
          h.table.children(
            h.thead(h.fragment.nodes([Text("Titulo")])),
            h.fragment.nodes([Text("Linha A"), Text("Linha B")]),
            h.row(h.text("Linha C")),
          ),
          h.list
            .marker("decimal")
            .children(h.fragment.nodes([Text("Item A"), Text("Item B")]), h.item(h.text("Item C"))),
        ),
      );
      const { pages } = yield* renderDocument(Mixed, {});
      const body = pages[0]?.body;
      const [table, list] = body !== undefined && "children" in body ? body.children : [];
      expect(table?.kind === "table" ? [table.header.length, table.rows.length] : []).toEqual([
        1, 3,
      ]);
      expect(list?.kind === "list" ? list.items.length : 0).toBe(3);
      const pdf = yield* composeView(Mixed, {});
      const [page] = yield* (yield* PdfCore).text(pdf, { dropRunningHeaders: false });
      expect(page).toMatch(/3\.\s*Item C/);
    }),
  );

  it.effect("rejects duplicate page bands", () =>
    Effect.gen(function* () {
      const bands = Schema.Literals([
        "header",
        "footer",
        "firstHeader",
        "firstFooter",
        "background",
        "firstBackground",
      ]);
      for (const band of bands.literals) {
        const Duplicate = view((h) => {
          const element: PdfElement<never> = h[band];
          return h.page(element.children(h.text("A")), element.children(h.text("B")));
        });
        expect(yield* Effect.flip(renderDocument(Duplicate, {}))).toMatchObject({
          code: "invalidDocument",
          reason: expect.stringContaining(band),
        });
      }
    }),
  );

  it.effect("keeps cent-rounded prices, the final item and totals on the same page", () =>
    Effect.gen(function* () {
      const item = { description: "Último lote", quantity: 1, unitPrice: 1.005 };
      expect(
        proposalTotals({ items: [item, { ...item, quantity: 2.5 }], discount: 0.005 }),
      ).toEqual({ subtotal: 3.54, discount: 0.01, total: 3.53 });
      const Quote = view((h) =>
        h.page
          .size([520, 200])
          .margins(20)
          .children(ProposalItems(h, { items: [...items(8), item], discount: 0.005 })),
      );
      const pdf = yield* composeView(Quote, {});
      const pages = yield* (yield* PdfCore).text(pdf, { dropRunningHeaders: false });
      expect(pages.length).toBeGreaterThan(1);
      const last = pages.at(-1);
      expect(last).toContain("Último lote");
      expect(last?.match(/1,01/g)).toHaveLength(2);
      expect(last).toContain("Valor global");
    }),
  );

  it.effect(
    "prints item codes and multiplies at unit precision before rounding currency totals",
    () =>
      Effect.gen(function* () {
        const quote = {
          items: [{ code: "K42", description: "Peça", quantity: 100, unitPrice: 1.23456 }],
          unitPriceDigits: 4,
        };
        expect(proposalTotals(quote).total).toBe(123.46);
        expect(proposalTotals({ ...quote, unitPriceDigits: 3 }).total).toBe(123.5);
        expect(proposalTotals({ ...quote, unitPriceDigits: 2 }).total).toBe(123);
        const Quote = view((h) => h.page.children(ProposalItems(h, quote)));
        const pdf = yield* composeView(Quote, {});
        const [page] = yield* (yield* PdfCore).text(pdf, { dropRunningHeaders: false });
        expect(page).toContain("K42");
        expect(page).toContain("1,2346");
        expect(page).toContain("123,46");
      }),
  );

  it("splits long item descriptions on word boundaries", () => {
    const words = Array.from({ length: 400 }, (_, index) => `termo${index}`).join(" ");
    const parts = descriptionFragments(words);
    expect(parts.length).toBeGreaterThan(1);
    for (const part of parts) expect(part.length).toBeLessThanOrEqual(480);
    expect(parts.join(" ")).toBe(words);
    expect(descriptionFragments("x".repeat(1000)).map((part) => part.length)).toEqual([
      480, 480, 40,
    ]);
    expect(descriptionFragments("Cadeira")).toEqual(["Cadeira"]);
    expect(descriptionFragments("")).toEqual([""]);
  });

  it.effect("breaks a very long item description across pages and totals it once", () =>
    Effect.gen(function* () {
      const description = Array.from({ length: 360 }, (_, index) => `especificação${index}`).join(
        " ",
      );
      expect(description.length).toBeGreaterThan(2_366);
      const item = { code: "77", description, unit: "UN", quantity: 3, unitPrice: 1234.5 };
      const Quote = view((h) =>
        h.page
          .size([520, 320])
          .margins(20)
          .children(ProposalItems(h, { items: [item] })),
      );
      const pdf = yield* composeView(Quote, {});
      const pages = yield* (yield* PdfCore).text(pdf, { dropRunningHeaders: false });
      expect(pages.length).toBeGreaterThan(1);
      const all = pages.join(" ");
      expect(all).toContain("especificação0 ");
      expect(all).toContain("especificação359");
      expect(all.match(/3\.703,50/gu)?.length).toBeGreaterThanOrEqual(1);
      expect(pages.slice(0, -1).join(" ")).not.toContain("Valor global");
      expect(pages.at(-1)).toContain("Valor global");
      expect(pages.at(-1)).toContain("especificação359");
    }),
  );

  it.effect(
    "prints quantities at the precision used for totals and honours currency minor units",
    () =>
      Effect.gen(function* () {
        const tiny = { description: "Insumo", quantity: 0.00004, unitPrice: 100_000 };
        expect(proposalTotals({ items: [tiny] })).toEqual({ subtotal: 4, discount: 0, total: 4 });
        expect(
          proposalTotals({
            items: [{ description: "Serviço", quantity: 3, unitPrice: 1.2345 }],
            currency: "KWD",
            locale: "en-US",
          }),
        ).toEqual({ subtotal: 3.705, discount: 0, total: 3.705 });
        expect(
          proposalTotals({
            items: [{ description: "Peça", quantity: 1, unitPrice: 999.5 }],
            currency: "JPY",
            locale: "ja-JP",
          }).total,
        ).toBe(1000);
        const Quote = view((h) =>
          h.page
            .size([520, 260])
            .margins(20)
            .children(
              ProposalItems(h, {
                items: [{ description: "Serviço", quantity: 3, unitPrice: 1.2345 }, tiny],
                currency: "KWD",
                locale: "en-US",
              }),
            ),
        );
        const pdf = yield* composeView(Quote, {});
        const text = (yield* (yield* PdfCore).text(pdf, { dropRunningHeaders: false })).join(" ");
        expect(text).toContain("0.00004");
        expect(text).toMatch(/KWD\s*1\.235/);
        expect(text).toMatch(/KWD\s*3\.705/);
        expect(text).toMatch(/KWD\s*4\.000/);
      }),
  );

  it.effect("paginates whole signature rows after a facts block", () =>
    Effect.gen(function* () {
      const signatories = Array.from({ length: 6 }, (_, index) => ({
        id: String(index),
        name: `Pessoa ${index}`,
        role: "Diretoria",
        organization: `Empresa ${index}`,
        document: "12ABC34501DE35",
      }));
      const Panel = view((h) =>
        h.page
          .size([540, 264])
          .margins(16)
          .children(
            h.fragment.nodes([Facts([{ label: "Deliberação", value: "Aprovada" }])]),
            SignaturePanel(h, { signatories }),
          ),
      );
      const pdf = yield* composeView(Panel, {});
      const pages = yield* (yield* PdfCore).text(pdf, { dropRunningHeaders: false });
      expect(pages[0]).toContain("Aprovada");
      expect(pages).toHaveLength(3);
      for (const [index, page] of pages.entries()) {
        for (const n of [2 * index, 2 * index + 1]) {
          expect(page).toContain(`Pessoa ${n}`);
          expect(page).toContain(`Empresa ${n}`);
        }
        expect(page).toContain("CNPJ 12.ABC.345/01DE-35");
      }
    }),
  );

  it.effect("stacks signature cells in one column on pages narrower than two cells", () =>
    Effect.gen(function* () {
      const signatories = [
        { id: "ana", name: "Ana Prado" },
        { id: "bruno", name: "Bruno Lima" },
      ];
      const fieldsAt = Effect.fn(function* (width: number) {
        const Panel = view((h) =>
          h.page.size([width, 520]).margins(24).children(SignaturePanel(h, { signatories })),
        );
        const { fields } = yield* (yield* PdfCore).signatureFields(yield* composeView(Panel, {}));
        return fields.flatMap(({ widgets }) =>
          widgets.flatMap(({ rect }) => (rect === undefined ? [] : [rect])),
        );
      });
      const narrow = yield* fieldsAt(320);
      expect(narrow).toHaveLength(2);
      const [top, bottom] = [...narrow].sort((left, right) => right[1] - left[1]);
      if (top === undefined || bottom === undefined) return yield* Effect.die("Missing fields.");
      expect(bottom[3]).toBeLessThanOrEqual(top[1]);
      for (const rect of narrow) {
        expect(rect[0]).toBeGreaterThanOrEqual(24);
        expect(rect[2]).toBeLessThanOrEqual(296);
      }
      const wide = yield* fieldsAt(560);
      expect(new Set(wide.map((rect) => Math.round(rect[1]))).size).toBe(1);
    }),
  );

  it.effect.skipIf(!available)(
    "renders a multi-page proposal with repeated headers and a findable anchor",
    () =>
      Effect.gen(function* () {
        const pdf = yield* composeView(Proposal, { count: 36 });
        const core = yield* PdfCore;
        const pages = yield* core.text(pdf, { dropRunningHeaders: false });
        expect(pages.length).toBe(3);
        for (const page of pages) expect(page).toContain("Descrição");
        const text = yield* validate(pdf, pages.length);
        expect(text).toContain("Valor global");
        expect(text).toMatch(/R\$\s?[\d.]+,\d{2}/);
        expect(text).toContain("3/3");
        const found = yield* Effect.scoped(
          Effect.gen(function* () {
            const session = yield* core.openSigningDocument([pdf]);
            return yield* session.findText({ query: "assinatura-proponente" });
          }),
        );
        expect(found.matches.map(({ pageIndex }) => pageIndex)).toEqual([2]);
      }),
  );

  it.effect("renders a three-page proposal fast", () =>
    Effect.gen(function* () {
      const props = { count: 36 };
      for (const _index of Array.from({ length: 3 }, (_, index) => index))
        yield* composeView(Proposal, props);
      const samples: number[] = [];
      for (const _index of Array.from({ length: 9 }, (_, index) => index)) {
        const start = performance.now();
        yield* composeView(Proposal, props);
        samples.push(performance.now() - start);
      }
      samples.sort((left, right) => left - right);
      expect(samples[4]).toBeLessThan(250);
    }),
  );

  it.effect.skipIf(!available)(
    "renders a one-page statement with indented justified paragraphs",
    () =>
      Effect.gen(function* () {
        const Statement = view((h) =>
          h.page.margins(72).children(
            h.text
              .style({
                fontSize: 14,
                fontWeight: 700,
                textAlign: "center",
                margin: [0, 0, 24, 0],
              })
              .children("Declaração de cumprimento de requisitos"),
            ...[1, 2, 3].map((index) =>
              h.text
                .style({
                  textAlign: "justify",
                  textIndent: 40,
                  lineHeight: 1.6,
                  margin: [0, 0, 10, 0],
                })
                .children(
                  `Parágrafo ${index}: a licitante declara, sob as penas da lei, que cumpre plenamente os requisitos de habilitação e que as informações prestadas são verdadeiras.`,
                ),
            ),
            SignatureBlock(h, {
              anchor: "assinatura-declarante",
              name: "João Exemplo",
              field: true,
            }),
          ),
        );
        const pdf = yield* composeView(Statement, {});
        const text = yield* validate(pdf, 1);
        expect(text).toContain("Parágrafo 3");
        const core = yield* PdfCore;
        const fields = yield* core.signatureFields(pdf);
        expect(fields.fields.map(({ name }) => name)).toEqual(["assinatura-declarante"]);
      }),
  );

  it.effect.skipIf(!available)(
    "renders a legal piece from Tiptap JSON inside an Effect UI page",
    () =>
      Effect.gen(function* () {
        const nodes = yield* richText({
          type: "doc",
          content: [
            {
              type: "heading",
              attrs: { level: 1 },
              content: [{ type: "text", text: "Recurso administrativo" }],
            },
            ...Array.from({ length: 24 }, (_, index) => ({
              type: "paragraph",
              content: [
                { type: "text", text: `${index + 1}. `, marks: [{ type: "bold" }] },
                {
                  type: "text",
                  text: "A decisão recorrida contraria o edital e a jurisprudência consolidada, razão pela qual deve ser reformada para restabelecer a isonomia entre os licitantes.",
                },
              ],
            })),
            {
              type: "orderedList",
              content: ["Conhecer o recurso", "Dar-lhe provimento"].map((text) => ({
                type: "listItem",
                content: [{ type: "paragraph", content: [{ type: "text", text }] }],
              })),
            },
          ],
        });
        const Legal = view((h) => h.page.margins(64).children(h.fragment.nodes(nodes)));
        const pdf = yield* composeView(Legal, {});
        const core = yield* PdfCore;
        const pages = yield* core.text(pdf, { dropRunningHeaders: false });
        expect(pages.length).toBeGreaterThan(1);
        const text = yield* validate(pdf, pages.length);
        expect(text).toContain("2. Dar-lhe provimento");
      }),
  );

  it.effect.skipIf(!available)(
    "renders a session report with KPI cards and a repeated table header",
    () =>
      Effect.gen(function* () {
        const Report = view((h) =>
          h.page
            .size("A4")
            .margins(40)
            .children(
              DocumentHeader(h, { reference: "Sessão pública", title: "Relatório da disputa" }),
              h.row.style({ gap: 10, margin: [0, 0, 16, 0] }).children(
                ...["Lances: 412", "Participantes: 18", "Economia: 23,4%"].map((label) =>
                  h.view
                    .style({
                      basis: 1,
                      grow: 1,
                      padding: 10,
                      background: "paper",
                      borderRadius: 4,
                    })
                    .children(h.text.style({ fontWeight: 700 }).children(label)),
                ),
              ),
              h.table.children(
                h.thead(
                  h.row
                    .style({ background: "paper", padding: 4 })
                    .children(
                      h.text.style({ basis: 1, grow: 1, fontWeight: 700 }).children("Fornecedor"),
                      h.text
                        .style({ width: 120, textAlign: "right", fontWeight: 700 })
                        .children("Lance"),
                    ),
                ),
                ...Array.from({ length: 90 }, (_, index) =>
                  h.row
                    .style({ padding: 4, borderBottomWidth: 0.5, borderColor: "line" })
                    .children(
                      h.text.style({ basis: 1, grow: 1 }).children(`Fornecedor ${index + 1}`),
                      h.text
                        .style({ width: 120, textAlign: "right" })
                        .children(`R$ ${1000 - index},00`),
                    ),
                ),
              ),
            ),
        );
        const pdf = yield* composeView(Report, {});
        const core = yield* PdfCore;
        const pages = yield* core.text(pdf, { dropRunningHeaders: false });
        expect(pages.length).toBeGreaterThan(2);
        for (const page of pages) expect(page).toMatch(/Fornecedor\s+Lance/);
        yield* validate(pdf, pages.length);
      }),
  );

  it.effect.skipIf(!available)(
    "renders a contract with clauses, lists and two signature fields",
    () =>
      Effect.gen(function* () {
        const Contract = view((h) =>
          h.page.margins(56).children(
            DocumentHeader(h, { title: "Contrato de licença de software" }),
            ...Array.from({ length: 9 }, (_, index) =>
              h.view
                .style({ gap: 4, margin: [0, 0, 12, 0] })
                .children(
                  h.text
                    .style({ fontWeight: 700, keepWithNext: true })
                    .children(`Cláusula ${index + 1}ª`),
                  h.text
                    .style({ textAlign: "justify" })
                    .children(
                      "As partes ajustam as obrigações a seguir, que serão cumpridas de boa-fé durante toda a vigência deste instrumento, com observância da legislação aplicável.",
                    ),
                  h.list
                    .marker("lowerAlpha")
                    .children(
                      h.item(h.text("disponibilizar o acesso à plataforma")),
                      h.item(h.text("prestar suporte em dias úteis")),
                    ),
                ),
            ),
            h.row.style({ gap: 24 }).children(
              h.view.style({ basis: 1, grow: 1 }).children(
                SignatureBlock(h, {
                  anchor: "contratante",
                  name: "Contratante",
                  field: true,
                }),
              ),
              h.view
                .style({ basis: 1, grow: 1 })
                .children(
                  SignatureBlock(h, { anchor: "contratada", name: "Contratada", field: true }),
                ),
            ),
          ),
        );
        const pdf = yield* composeView(Contract, {});
        const core = yield* PdfCore;
        const pages = yield* core.text(pdf, { dropRunningHeaders: false });
        const text = yield* validate(pdf, pages.length);
        expect(text).toContain("b) prestar suporte");
        const fields = yield* core.signatureFields(pdf);
        expect(fields.fields.map(({ name }) => name).sort()).toEqual(["contratada", "contratante"]);
      }),
  );

  it.effect("renders a weekly agenda with linked events", () =>
    Effect.gen(function* () {
      const Agenda = view((h) =>
        h.page
          .margins(48)
          .children(
            DocumentHeader(h, { title: "Agenda da semana" }),
            ...["Segunda", "Terça", "Quarta"].map((day, index) =>
              h.view
                .style({ margin: [0, 0, 10, 0] })
                .children(
                  h.text.style({ fontWeight: 700, keepWithNext: true }).children(day),
                  h.text.children(
                    "Sessão pública às 9h — ",
                    h.link
                      .href(`https://exemplo.gov.br/pregao/${index + 1}`)
                      .children("abrir edital"),
                  ),
                ),
            ),
          ),
      );
      const pdf = yield* composeView(Agenda, {});
      const core = yield* PdfCore;
      const inspection = yield* core.inspect(pdf, { text: false, links: true });
      expect(inspection.links.map(({ uri }) => uri)).toEqual([
        "https://exemplo.gov.br/pregao/1",
        "https://exemplo.gov.br/pregao/2",
        "https://exemplo.gov.br/pregao/3",
      ]);
    }),
  );

  it.effect.skipIf(!available)("lowers layers, clips and drawings to the vector nodes", () =>
    Effect.gen(function* () {
      const shapes = [
        RectShape([0, 0], [100, 40], {
          fill: LinearGradient(
            [0, 0],
            [100, 0],
            [
              { offset: 0, color: "#0b5275" },
              { offset: 1, color: "#f66013" },
            ],
          ),
        }),
        EllipseShape([50, 20], [12, 12], { fill: "#ffffff", fillOpacity: 0.6 }),
      ];
      const Art = view((h) =>
        h.page
          .margins(48)
          .children(
            h.background(
              h.layer(
                h.drawing
                  .style({ width: 595, height: 120 })
                  .shapes(shapes)
                  .viewBox([0, 0, 100, 40])
                  .fit("stretch"),
                h.clip
                  .style({ width: 80, height: 80, margin: [140, 0, 0, 48], borderRadius: 40 })
                  .children(h.view.style({ height: 80, background: "#0b5275" }).children()),
              ),
            ),
            h.text("Conteúdo sobre a arte"),
          ),
      );
      const document = yield* renderDocument(Art, {});
      const [background] =
        document.pages[0]?.background?.kind === "view" ? document.pages[0].background.children : [];
      expect(background).toMatchObject({
        kind: "layer",
        children: [
          { kind: "drawing", fit: "stretch", viewBox: [0, 0, 100, 40], shapes },
          { kind: "clip", path: [], children: [{ kind: "view" }] },
        ],
      });
      const pdf = yield* composeView(Art, {});
      expect(yield* validate(pdf, 1)).toContain("Conteúdo sobre a arte");
      expect(Buffer.from(pdf).toString("latin1")).toContain("/ShadingType 2");
    }),
  );

  it.effect("rejects invalid nesting and content outside a page", () =>
    Effect.gen(function* () {
      const Nested = view((h) => h.page.children(h.text.children(h.view(h.text("dentro")))));
      const nested = yield* Effect.flip(renderDocument(Nested, {}));
      expect(nested).toMatchObject({ code: "invalidDocument" });
      expect(nested.reason).toContain("<view> cannot be placed inside text");
      const Loose = view((h) => h.text("solto"));
      const loose = yield* Effect.flip(renderDocument(Loose, {}));
      expect(loose.reason).toContain("<text> must be inside a page");
      const BadStyle = view((h) => h.page.children(h.text.style({ fontSize: -4 }).children("x")));
      expect(yield* Effect.flip(renderDocument(BadStyle, {}))).toMatchObject({
        code: "invalidDocument",
      });
    }),
  );
});
