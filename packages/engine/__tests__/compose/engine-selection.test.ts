import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, layer } from "@effect/vitest";
import { Effect, Layer, Schema } from "effect";
import { Digest } from "effect/crypto";
import {
  ComposeRuntime,
  Diagram,
  Dither,
  Document,
  Glyphs,
  MathFormula,
  Page,
  Paragraph,
  Stack,
  Table,
  Text,
} from "../../dist/compose.js";
import { withFonts } from "../../dist/fonts.js";
import { fontLibraryFileLayer } from "../../dist/wasm/fonts.js";
import { Letterhead } from "../../dist/pdf-letterheads.js";
import type { LetterheadDesign } from "../../dist/pdf-letterheads.js";
import { component, renderDocument } from "../../dist/pdf-ui.js";
import type { H } from "../../dist/pdf-ui.js";
import { composeFileLayer } from "../../dist/wasm/compose.js";
import { encodeComposition } from "../../src/composition/encode.js";
import { brands } from "./letterhead-fixtures.js";
import type {
  ComposeDocument,
  ComposeNode,
  ComposeOptions,
  Inline,
  Style,
} from "../../src/composition/schemas.js";

const testLayer = Layer.merge(composeFileLayer, fontLibraryFileLayer).pipe(
  Layer.provide([NodeServices.layer, Digest.layerWebCrypto]),
);

const page = (body: ComposeNode): ComposeDocument => Document(Page([body], { margins: 36 }));
const paragraph = (style: Style, content: Inline | readonly Inline[] = "Cláusula primeira.") =>
  page(Paragraph(content, style));

const plain = page(
  Stack([
    Text("Contrato de prestação de serviços", { fontSize: "title", fontWeight: 700 }),
    Paragraph(
      "As partes ajustam entre si o fornecimento de mobiliário corporativo, conforme as especificações, as quantidades e os prazos definidos no termo de referência anexo, que integra este instrumento para todos os efeitos.",
      { textAlign: "justify", textIndent: 18 },
    ),
    Table(
      [Text("Item"), Text("Valor")],
      [Text("Cadeira"), Text("R$ 1.200,00"), Text("Mesa"), Text("R$ 2.400,00")],
    ),
  ]),
);

const typographic: ReadonlyArray<readonly [string, ComposeDocument, ComposeOptions | undefined]> = [
  ["automatic hyphenation", paragraph({ hyphens: "auto" }), undefined],
  ["optimal line breaking", paragraph({ textAlign: "justify", textWrap: "pretty" }), undefined],
  ["ligatures", paragraph({ fontVariantLigatures: "common-ligatures" }), undefined],
  ["numeric variants", paragraph({ fontVariantNumeric: ["tabular-nums"] }), undefined],
  ["small caps", paragraph({ fontVariantCaps: "small-caps" }), undefined],
  ["baseline shift", paragraph({ baselineShift: 3 }), undefined],
  ["soft hyphen", paragraph({}, "contra­tação"), undefined],
  [
    "page reference",
    page(
      Stack([
        { kind: "mark", id: "anexo", style: {} },
        Paragraph([{ kind: "pageRef", target: "anexo" }]),
      ]),
    ),
    undefined,
  ],
  ["leader", paragraph({}, ["Sumário", { kind: "leader" }, "3"]), undefined],
  ["footnote", paragraph({}, ["Prazo", { kind: "footnote", content: ["Dias úteis."] }]), undefined],
  [
    "columns",
    page({ kind: "columns", count: 2, style: {}, children: [Text("Coluna")] }),
    undefined,
  ],
  ["outline mark", page({ kind: "mark", id: "anexo", title: "Anexo", style: {} }), undefined],
  [
    "form field",
    page({ kind: "field", fieldType: "text", name: "nome", style: { width: 120, height: 18 } }),
    undefined,
  ],
  [
    "attachment",
    plain,
    { attachments: [{ name: "planilha.csv", bytes: new Uint8Array([49]), mediaType: "text/csv" }] },
  ],
  ["graphics", page({ kind: "code", symbology: "qr", data: "SK", style: {} }), undefined],
  ["PDF/A-3b conformance", plain, { conformance: "pdfa-3b" }],
];

const artistic: ReadonlyArray<readonly [string, ComposeDocument]> = [
  ["TeX", page(MathFormula("x^2"))],
  ["Mermaid", page(Diagram("flowchart LR\nA --> B"))],
  [
    "dither",
    page(
      Dither(
        {
          source: { kind: "linear", angle: 90 },
          method: "bayer4",
          palette: ["#10344a", "#fafaf7"],
        },
        { width: 120, height: 60 },
      ),
    ),
  ],
  [
    "glyph art",
    page(
      Glyphs(
        {
          source: { kind: "linear", angle: 0 },
          marks: { kind: "dots" },
          palette: ["#10344a"],
          size: 6,
          pitch: [6, 6],
        },
        { width: 120, height: 60 },
      ),
    ),
  ],
  [
    "print-safe guard",
    Document(Page([Text("Proposta")], { margins: 36, printSafe: { coverage: 0.08 } })),
  ],
];

const letterhead = (design: LetterheadDesign) =>
  renderDocument(
    component({
      name: "SelectedLetterhead",
      props: Schema.Struct({}),
      model: Schema.Struct({}),
      message: Schema.Never,
    }).make({
      init: () => ({}),
      update: ($) => $.model,
      view: (h) =>
        h.document(
          Letterhead(h, { design, brand: { ...brands.logo, typography: undefined } }).children(
            h.text.children("Proposta de preços"),
          ),
        ),
    }),
    {},
  );

type Headings = "plain" | "anchored" | "outlined" | "toc";

const proposalBody = <M>(h: H<M>, headings: Headings) => {
  const heading = (level: number, title: string, id: string) => {
    const base = h.heading.level(level);
    const element =
      headings === "outlined" ? base.outline(true) : headings === "anchored" ? base.id(id) : base;
    return element.children(title);
  };
  const cell = (value: string) => h.text.style({ grow: 1 }).children(value);
  return h.document(
    h.page.children(
      ...(headings === "toc" ? [h.toc.depth(2)] : []),
      heading(1, "Proposta comercial", "proposta"),
      h.text
        .style({ textAlign: "justify" })
        .children(
          "Apresentamos a proposta para o fornecimento de mobiliário corporativo, conforme as especificações do termo de referência e as condições do edital.",
        ),
      heading(2, "Itens", "itens"),
      h.table.children(
        h.thead(h.row.children(cell("Item"), cell("Valor"))),
        h.row.children(cell("Cadeira"), cell("R$ 1.200,00")),
        h.row.children(cell("Mesa"), cell("R$ 2.400,00")),
      ),
      heading(2, "Validade", "validade"),
      h.text.style({ textAlign: "justify" }).children("A proposta é válida por sessenta dias."),
    ),
  );
};

const proposal = (headings: Headings) =>
  renderDocument(
    component({
      name: "Proposal",
      props: Schema.Struct({}),
      model: Schema.Struct({}),
      message: Schema.Never,
    }).make({
      init: () => ({}),
      update: ($) => $.model,
      view: (h) => proposalBody(h, headings),
    }),
    {},
  );

const proposalOptions: ComposeOptions = {
  metadata: {
    title: "Proposta comercial",
    subject: "Pregão eletrônico 12/2026",
    keywords: ["proposta", "pregão"],
    language: "pt-BR",
    createdAt: "D:20261207000000Z",
  },
};

const encode = (document: ComposeDocument, options: ComposeOptions = {}) =>
  Effect.gen(function* () {
    const runtime = yield* ComposeRuntime;
    return yield* encodeComposition(document, yield* runtime.fonts, options);
  });

layer(testLayer)("compose engine selection", (it) => {
  it.effect("lowers book masters and running heads from the PDF UI", () =>
    Effect.gen(function* () {
      const book = yield* renderDocument(
        component({
          name: "RunningHeads",
          props: Schema.Struct({}),
          model: Schema.Struct({}),
          message: Schema.Never,
        }).make({
          init: () => ({}),
          update: ($) => $.model,
          view: (h) =>
            h.document(
              h.page
                .book({ inside: 52, outside: 24, binding: "right", pageBreak: "odd" })
                .children(
                  h.header(h.text.children(h.runningHead.level(2))),
                  h.mark.id("second").level(2).title("Section"),
                  h.text.children("Body"),
                ),
            ),
        }),
        {},
      );
      expect(book.pages[0]?.book).toMatchObject({ binding: "right", inside: 52, pageBreak: "odd" });
      expect((yield* encode(book)).full).toBe(true);
    }),
  );

  it.effect("keeps documents without typography features on the base engine", () =>
    Effect.gen(function* () {
      const { full } = yield* encode(plain);
      expect(full).toBe(false);
    }),
  );

  it.effect.each(typographic)("selects the full engine for %s", ([, document, options]) =>
    Effect.gen(function* () {
      const { art, full } = yield* encode(document, options);
      expect(full).toBe(true);
      expect(art).toBe(false);
    }),
  );

  it.effect.each(artistic)("selects the art engine for %s", ([, document]) =>
    Effect.gen(function* () {
      const { art } = yield* encode(document);
      expect(art).toBe(true);
    }),
  );

  it.effect.each(artistic)(
    "rejects %s on the base and full engines with a typed failure",
    ([, document]) =>
      Effect.gen(function* () {
        const runtime = yield* ComposeRuntime;
        const input = yield* encode(document);
        for (const full of [false, true]) {
          const error = yield* Effect.flip(runtime.render({ ...input, art: false, full }));
          expect(error._tag).toBe("ComposeError");
          expect(error.code).toBe("composeFailed");
        }
        const pdf = yield* runtime.render(input);
        expect(new TextDecoder("latin1").decode(pdf.subarray(0, 5))).toBe("%PDF-");
      }),
  );

  it.effect("selects the art engine for an art letterhead", () =>
    Effect.gen(function* () {
      const runtime = yield* ComposeRuntime;
      const input = yield* encode(yield* letterhead("horizon"));
      expect(input.art).toBe(true);
      const pdf = yield* runtime.render(input);
      expect(new TextDecoder("latin1").decode(pdf.subarray(0, 5))).toBe("%PDF-");
    }),
  );

  it.effect.each(["classic", "corner", "formal", "topBand"] satisfies LetterheadDesign[])(
    "renders the %s letterhead on the base engine",
    (design) =>
      Effect.gen(function* () {
        const document = yield* letterhead(design);
        const input = yield* encode(document, yield* withFonts(document));
        expect(input.art).toBe(false);
        expect(input.full).toBe(false);
        const pdf = yield* (yield* ComposeRuntime).render(input);
        expect(new TextDecoder().decode(pdf.subarray(0, 5))).toBe("%PDF-");
      }),
  );

  it.effect("keeps a document with a table of contents on the full engine", () =>
    Effect.gen(function* () {
      const { art, full } = yield* encode(yield* proposal("toc"), proposalOptions);
      expect(full).toBe(true);
      expect(art).toBe(false);
    }),
  );

  it.effect("renders base documents identically on both engines", () =>
    Effect.gen(function* () {
      const runtime = yield* ComposeRuntime;
      const input = yield* encode(plain, { metadata: { createdAt: "D:20261207000000Z" } });
      const base = yield* runtime.render(input);
      const full = yield* runtime.render({ ...input, full: true });
      expect(new TextDecoder("latin1").decode(base.subarray(0, 5))).toBe("%PDF-");
      expect(full).toEqual(base);
    }),
  );

  it.effect("keeps a typical proposal with headings, a table and pt-BR metadata on base", () =>
    Effect.gen(function* () {
      const runtime = yield* ComposeRuntime;
      const input = yield* encode(yield* proposal("plain"), proposalOptions);
      expect(input.full).toBe(false);
      expect(input.art).toBe(false);
      const base = yield* runtime.render(input);
      const full = yield* runtime.render({ ...input, full: true });
      expect(full).toEqual(base);
      const pdf = new TextDecoder("latin1").decode(base);
      expect(pdf).toContain("/Lang (pt-BR)");
      expect(pdf).not.toContain("/Outlines");
    }),
  );

  it.effect("keeps foreign-language runs on base with identical output", () =>
    Effect.gen(function* () {
      const runtime = yield* ComposeRuntime;
      const input = yield* encode(
        paragraph({}, [
          "Cláusula ",
          { kind: "span", text: "force majeure", style: { lang: "en-US" } },
        ]),
        proposalOptions,
      );
      expect(input.full).toBe(false);
      const base = yield* runtime.render(input);
      expect(yield* runtime.render({ ...input, full: true })).toEqual(base);
      expect(new TextDecoder("latin1").decode(base)).toContain("/Lang (pt-BR)");
    }),
  );

  it.effect.each(["outlined", "anchored", "toc"] satisfies Headings[])(
    "selects the full engine for %s headings",
    (headings) =>
      Effect.gen(function* () {
        const { full } = yield* encode(yield* proposal(headings), proposalOptions);
        expect(full).toBe(true);
      }),
  );

  it.effect("writes bookmarks only for outlined headings", () =>
    Effect.gen(function* () {
      const runtime = yield* ComposeRuntime;
      const outlined = new TextDecoder("latin1").decode(
        yield* runtime.render(yield* encode(yield* proposal("outlined"), proposalOptions)),
      );
      expect(outlined).toContain("/Outlines");
      const anchored = new TextDecoder("latin1").decode(
        yield* runtime.render(yield* encode(yield* proposal("anchored"), proposalOptions)),
      );
      expect(anchored).not.toContain("/Outlines");
    }),
  );

  it.effect.each(typographic)(
    "rejects %s on the base engine with a typed failure",
    ([, document, options]) =>
      Effect.gen(function* () {
        const runtime = yield* ComposeRuntime;
        const input = yield* encode(document, options);
        const error = yield* Effect.flip(runtime.render({ ...input, full: false }));
        expect(error._tag).toBe("ComposeError");
        expect(error.code).toBe("composeFailed");
      }),
  );

  it.effect.each(typographic)("composes %s on the full engine", ([, document, options]) =>
    Effect.gen(function* () {
      const runtime = yield* ComposeRuntime;
      const pdf = yield* runtime.render(yield* encode(document, options));
      expect(new TextDecoder("latin1").decode(pdf.subarray(0, 5))).toBe("%PDF-");
    }),
  );
});
