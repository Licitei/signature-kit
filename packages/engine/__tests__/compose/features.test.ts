import * as NodeServices from "@effect/platform-node/NodeServices";
import { Digest } from "effect/crypto";
import { expect, it, layer } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  compose,
  Document,
  InlineLink,
  List,
  listLabel,
  Page,
  Rect,
  Row,
  SignatureField,
  Span,
  Table,
  Stack,
  Text,
} from "../../dist/compose.js";
import type { ComposeNode, ComposePage, ListMarker } from "../../dist/compose.js";
import { withFonts } from "../../dist/fonts.js";
import { richText } from "../../dist/rich-text.js";
import { composeFileLayer } from "../../dist/wasm/compose.js";
import { pdfCoreFileLayer } from "../../dist/wasm/file.js";
import { fontLibraryFileLayer } from "../../dist/wasm/fonts.js";
import { PdfCore } from "../../dist/wasm/pdf-core.js";
import { inkAt, plainText } from "../fixtures/signable.js";

const testLayer = Layer.mergeAll(composeFileLayer, pdfCoreFileLayer, fontLibraryFileLayer).pipe(
  Layer.provide([NodeServices.layer, Digest.layerWebCrypto]),
);
const directory = Effect.acquireRelease(
  Effect.promise(() => mkdtemp(join(tmpdir(), "signature-kit-compose-features-"))),
  (path) => Effect.promise(() => rm(path, { recursive: true })),
);
const available = ["qpdf", "pdffonts"].every(
  (name) => spawnSync(name, [name === "qpdf" ? "--version" : "-v"]).status === 0,
);
const program = (name: string, args: string[]) =>
  Effect.sync(() => {
    const result = spawnSync(name, args, { encoding: "utf8", timeout: 20000 });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    return result.stdout;
  });

const firstX = (rects: Float64Array, offsets: Uint32Array, text: string, needle: string) => {
  const at = text.indexOf(needle);
  const index = Array.from(offsets).reduce(
    (last, offset, position) => (offset <= at ? position : last),
    -1,
  );
  return rects[index * 5] ?? Number.NaN;
};

it("labels ordered and bulleted list markers", () => {
  expect(
    (
      [
        "disc",
        "dot",
        "dash",
        "decimal",
        "lowerAlpha",
        "upperAlpha",
        "lowerRoman",
        "upperRoman",
      ] satisfies ListMarker[]
    ).map((marker) => listLabel(marker, 4)),
  ).toEqual(["•", "·", "–", "4.", "d)", "D)", "iv.", "IV."]);
  expect(listLabel("lowerAlpha", 28)).toBe("ab)");
  expect(listLabel("none", 2)).toBe("");
});

layer(testLayer)((it) => {
  it.effect("repeats the header of a rounded bordered table on each page", () =>
    Effect.gen(function* () {
      const core = yield* PdfCore;
      const rows = Array.from({ length: 100 }, (_, i) => `item${i}`);
      const table = Table(
        [Text("Header")],
        rows.map((value) => Text(value)),
        {
          borderWidth: 0.75,
          borderRadius: 4,
          padding: 6,
        },
      );
      const pages = yield* core.text(yield* compose(Document(Page([table]))), {
        dropRunningHeaders: false,
      });
      expect(pages.length).toBeGreaterThan(1);
      expect(pages.every((page) => page.startsWith("Header"))).toBe(true);
      expect(pages.join(" ").match(/item\d+/g)).toEqual(rows);
    }),
  );

  it.effect("reports the node and heights for an oversized atomic block", () =>
    Effect.gen(function* () {
      const page = Page([Rect({ height: 920 })], { size: [500, 750], margins: 20 });
      expect((yield* Effect.flip(compose(Document(page)))).reason).toMatch(
        /Shape.*920\.0pt.*710\.0pt/i,
      );
    }),
  );

  it.effect("keeps technical signature names out of page text", () =>
    Effect.gen(function* () {
      const core = yield* PdfCore;
      const pdf = yield* compose(
        Document(
          Page([
            Text("Proposta"),
            SignatureField("signature-proposta"),
            SignatureField("approval", { placeholder: "Assine aqui" }),
          ]),
        ),
      );
      expect(yield* core.text(pdf)).toEqual(["Proposta"]);
      const { fields } = yield* core.signatureFields(pdf);
      expect(fields.map(({ name }) => name)).toEqual(["approval", "signature-proposta"]);
      const extracted = yield* plainText(pdf);
      for (const field of fields) {
        expect(extracted).not.toContain(field.name);
        const rect = field.widgets[0]?.rect;
        if (rect === undefined) return yield* Effect.die("Missing signature widget");
        const ink = yield* inkAt(pdf, 0, rect);
        if (field.name === "approval") expect(ink).toBeGreaterThan(0);
        else expect(ink).toBe(0);
      }
    }),
  );

  it.effect("flows list items with markers aligned to their first line", () =>
    Effect.gen(function* () {
      const core = yield* PdfCore;
      const pdf = yield* compose(
        Document(
          Page(
            [
              List(
                [
                  Text("Primeiro"),
                  Stack([Text("Segundo"), List([Text("aninhado")], { marker: "dash" })]),
                ],
                { marker: "decimal", start: 3 },
              ),
            ],
            { size: [300, 200], margins: 20 },
          ),
        ),
      );
      const inspection = yield* core.inspect(pdf, { text: true, runs: true, links: false });
      const page = inspection.text[0];
      expect(page?.text.replace(/\s+/g, "")).toBe("3.Primeiro4.Segundo–aninhado");
      if (page === undefined) return;
      expect(firstX(page.rects, page.offsets, page.text, "Primeiro")).toBeGreaterThan(
        firstX(page.rects, page.offsets, page.text, "3."),
      );
      expect(firstX(page.rects, page.offsets, page.text, "aninhado")).toBeGreaterThan(
        firstX(page.rects, page.offsets, page.text, "Segundo"),
      );
    }),
  );

  it.effect("indents the first paragraph line and keeps headings with the next block", () =>
    Effect.gen(function* () {
      const core = yield* PdfCore;
      const words = Array.from({ length: 40 }, (_, index) => `palavra${index}`).join(" ");
      const indented = yield* compose(
        Document(Page([Text(words, { textIndent: 30 })], { size: [240, 300], margins: 20 })),
      );
      const page = (yield* core.inspect(indented, { text: true, runs: true, links: false }))
        .text[0];
      expect(page).toBeDefined();
      if (page === undefined) return;
      expect(firstX(page.rects, page.offsets, page.text, "palavra0 ")).toBeCloseTo(50, 0);
      const starts = Array.from(
        { length: page.offsets.length - 1 },
        (_, index) => page.rects[index * 5] ?? 0,
      );
      expect(Math.min(...starts)).toBeCloseTo(20, 0);

      const filler = Text("Preenchimento", { height: 120 });
      const kept = yield* core.text(
        yield* compose(
          Document(
            Page(
              [
                filler,
                Text("Título mantido", { keepWithNext: true, fontSize: 14 }),
                Text("Corpo que não cabe", { height: 40 }),
              ],
              { size: [240, 200], margins: 20 },
            ),
          ),
        ),
      );
      expect(kept).toHaveLength(2);
      expect(kept[1]).toContain("Título mantido");
    }),
  );

  it.effect("moves a kept block whole when it fits and breaks it honestly when it does not", () =>
    Effect.gen(function* () {
      const core = yield* PdfCore;
      const lines = (count: number, prefix: string) =>
        Array.from({ length: count }, (_, index) => Text(`${prefix} ${index + 1}`));
      const page = (children: ReturnType<typeof Text>[]) =>
        Document(Page(children, { size: [240, 200], margins: 20 }));
      const fits = yield* core.text(
        yield* compose(
          page([
            Text("Abertura", { height: 110 }),
            Stack(lines(4, "bloco"), { keepTogether: true }),
          ]),
        ),
      );
      expect(fits).toHaveLength(2);
      expect(fits[0]).not.toContain("bloco");
      expect(fits[1]).toContain("bloco 1");
      const oversized = yield* core.text(
        yield* compose(
          page([
            Text("Abertura", { height: 40 }),
            Stack(lines(30, "linha"), { keepTogether: true }),
          ]),
        ),
      );
      expect(oversized.length).toBeGreaterThan(2);
      expect(oversized.join(" ")).toContain("linha 30");
    }),
  );

  it.effect("honors breakBefore on page bodies, columns children and row children", () =>
    Effect.gen(function* () {
      const core = yield* PdfCore;
      const pagesOf = Effect.fn(function* (...pages: ReadonlyArray<ComposePage>) {
        const pdf = yield* compose(Document(...pages));
        const { text } = yield* core.inspect(pdf, { text: true, links: false });
        return text.map((page) =>
          Array.from(page.offsets, (start, index) =>
            page.text.slice(start, page.offsets[index + 1]).trim(),
          ).filter((item) => item !== ""),
        );
      });
      const chapter = Text("Capitulo", { breakBefore: "odd" });
      const columns = {
        kind: "columns",
        count: 2,
        style: {},
        children: [Text("Um"), Text("Dois"), chapter, Text("Fim")],
      } satisfies ComposeNode;
      expect(yield* pagesOf(Page([Text("Capa"), columns]))).toEqual([
        ["Capa", "Um", "Dois"],
        [],
        ["Capitulo", "Fim"],
      ]);
      expect(
        yield* pagesOf(Page([Text("Capa"), Row([Text("Numero"), chapter], { gap: 4 })])),
      ).toEqual([["Capa"], [], ["Numero", "Capitulo"]]);
      const inside = [
        List([Text("Um"), chapter], { marker: "decimal" }),
        Table([Text("Titulo")], [Text("Um"), Row([chapter])]),
        Stack([Text("Um"), Stack([chapter])], { keepTogether: true }),
        Stack([Text("Um"), Stack([chapter])]),
        List([List([Text("Um"), chapter], { marker: "decimal" }), Text("Fim")], { marker: "dash" }),
        List([List([chapter, Text("Um")], { marker: "decimal" })], { marker: "dash" }),
        List([Stack([Text("Um"), chapter])], { marker: "dash", style: { background: "paper" } }),
        List([Text("Um"), chapter], { marker: "dash", style: { padding: 4 } }),
        List([Stack([Text("Um"), chapter])], { marker: "dash", style: { borderWidth: 0 } }),
      ];
      expect(yield* Effect.forEach(inside, (node) => pagesOf(Page([Text("Capa"), node])))).toEqual([
        [["Capa", "1. Um"], [], ["2. Capitulo"]],
        [["Capa", "Titulo", "Um"], [], ["Titulo", "Capitulo"]],
        [["Capa"], [], ["Um", "Capitulo"]],
        [["Capa", "Um"], [], ["Capitulo"]],
        [["Capa", "1. Um"], [], ["2. Capitulo", "– Fim"]],
        [["Capa"], [], ["1. Capitulo", "2. Um"]],
        [["Capa"], [], ["– Um", "Capitulo"]],
        [["Capa"], [], ["– Um", "– Capitulo"]],
        [["Capa", "– Um"], [], ["Capitulo"]],
      ]);
      const second = Page([Text("Capitulo")]);
      expect(
        yield* pagesOf(Page([Text("Capa")]), {
          ...second,
          body: { ...second.body, style: { ...second.body.style, breakBefore: "odd" } },
        }),
      ).toEqual([["Capa"], [], ["Capitulo"]]);
    }),
  );

  it.effect("writes inline link annotations for web, mail and phone targets", () =>
    Effect.gen(function* () {
      const core = yield* PdfCore;
      const pdf = yield* compose(
        Document(
          Page(
            [
              Text([
                "Site ",
                InlineLink("exemplo.com", "https://exemplo.com/contato"),
                ", e-mail ",
                InlineLink("contato@exemplo.com", "mailto:contato@exemplo.com"),
                " e telefone ",
                InlineLink("(61) 3000-0000", "tel:+556130000000"),
                ".",
              ]),
            ],
            { size: [400, 200], margins: 20 },
          ),
        ),
      );
      const inspection = yield* core.inspect(pdf, { text: false, runs: false, links: true });
      expect([...new Set(inspection.links.map(({ uri }) => uri))]).toEqual([
        "https://exemplo.com/contato",
        "mailto:contato@exemplo.com",
        "tel:+556130000000",
      ]);
      for (const { rect } of inspection.links) expect(rect[2] - rect[0]).toBeGreaterThan(10);
      const rejected = yield* Effect.flip(
        compose(Document(Page([Text([InlineLink("x", "javascript:alert(1)")])]))),
      );
      expect(rejected).toMatchObject({ code: "invalidDocument" });
    }),
  );

  it.effect("paints only the requested border sides", () =>
    Effect.gen(function* () {
      const core = yield* PdfCore;
      const render = (style: Parameters<typeof Stack>[1]) =>
        compose(
          Document(Page([Stack([Text("Borda")], style)], { size: [200, 120], margins: 20 })),
        ).pipe(Effect.flatMap((pdf) => core.renderPages(pdf, { pageIndexes: [0] })));
      const left = yield* render({ borderLeftWidth: 4, borderColor: "#000000", padding: 8 });
      const none = yield* render({ padding: 8 });
      expect(left).not.toEqual(none);
      const all = yield* render({ borderWidth: 4, borderColor: "#000000", padding: 8 });
      expect(all).not.toEqual(left);
    }),
  );

  it.effect.skipIf(!available)("embeds serif, mono and grotesque families on demand", () =>
    Effect.gen(function* () {
      const document = Document(
        Page([
          Text("Título serifado", { family: "Plex Serif", fontWeight: 600 }),
          Text([
            "Corpo ",
            Span("monoespaçado", { family: "Plex Mono" }),
            " e ",
            Span("Geist", { family: "Geist", fontWeight: 800 }),
          ]),
        ]),
      );
      const options = yield* withFonts(document);
      expect(
        (options.fonts ?? []).map(({ family, weight, style }) => `${family}/${weight}/${style}`),
      ).toEqual(["Plex Serif/600/normal", "Plex Mono/400/normal", "Geist/700/normal"]);
      const pdf = yield* compose(document, options);
      const tmp = yield* directory;
      const file = join(tmp, "fonts.pdf");
      yield* Effect.promise(() => writeFile(file, pdf));
      yield* program("qpdf", ["--check", file]);
      const fonts = yield* program("pdffonts", [file]);
      expect(fonts.match(/CID TrueType\s+Identity-H\s+yes\s+yes\s+yes/g)).toHaveLength(4);
      const missing = yield* Effect.flip(compose(document));
      expect(missing).toMatchObject({ code: "invalidFont" });
    }),
  );

  it.effect("converts Tiptap JSON with every supported node and mark", () =>
    Effect.gen(function* () {
      const core = yield* PdfCore;
      const nodes = yield* richText(
        {
          type: "doc",
          content: [
            { type: "heading", attrs: { level: 1 }, content: [{ type: "text", text: "Objeto" }] },
            {
              type: "paragraph",
              attrs: { textAlign: "justify" },
              content: [
                { type: "text", text: "Texto " },
                { type: "text", text: "forte", marks: [{ type: "bold" }] },
                { type: "text", text: " ", marks: [] },
                { type: "text", text: "itálico", marks: [{ type: "italic" }] },
                { type: "text", text: " " },
                { type: "text", text: "riscado", marks: [{ type: "strike" }] },
                { type: "hardBreak" },
                { type: "text", text: "código", marks: [{ type: "code" }] },
                { type: "text", text: " " },
                {
                  type: "text",
                  text: "edital",
                  marks: [{ type: "link", attrs: { href: "https://exemplo.com/edital" } }],
                },
              ],
            },
            {
              type: "orderedList",
              attrs: { start: 2 },
              content: [
                {
                  type: "listItem",
                  content: [{ type: "paragraph", content: [{ type: "text", text: "dois" }] }],
                },
              ],
            },
            {
              type: "bulletList",
              content: [
                {
                  type: "listItem",
                  content: [{ type: "paragraph", content: [{ type: "text", text: "marcador" }] }],
                },
              ],
            },
            {
              type: "taskList",
              content: [
                {
                  type: "taskItem",
                  attrs: { checked: true },
                  content: [{ type: "paragraph", content: [{ type: "text", text: "feito" }] }],
                },
              ],
            },
            {
              type: "blockquote",
              content: [{ type: "paragraph", content: [{ type: "text", text: "citação" }] }],
            },
            { type: "codeBlock", content: [{ type: "text", text: "consta=1;" }] },
            { type: "horizontalRule" },
            {
              type: "table",
              content: [
                {
                  type: "tableRow",
                  content: [
                    {
                      type: "tableHeader",
                      content: [{ type: "paragraph", content: [{ type: "text", text: "Item" }] }],
                    },
                    {
                      type: "tableHeader",
                      content: [{ type: "paragraph", content: [{ type: "text", text: "Valor" }] }],
                    },
                  ],
                },
                {
                  type: "tableRow",
                  content: [
                    {
                      type: "tableCell",
                      content: [{ type: "paragraph", content: [{ type: "text", text: "Papel" }] }],
                    },
                    {
                      type: "tableCell",
                      content: [{ type: "paragraph", content: [{ type: "text", text: "R$ 10" }] }],
                    },
                  ],
                },
              ],
            },
            { type: "image", attrs: { src: "ausente.png" } },
            { type: "mention", content: [{ type: "text", text: "desconhecido" }] },
          ],
        },
        { textIndent: 20 },
      );
      const document = Document(Page(nodes));
      const pdf = yield* compose(document, yield* withFonts(document));
      const inspection = yield* core.inspect(pdf, { text: true, runs: false, links: true });
      const text = inspection.text
        .map((page) => page.text)
        .join("")
        .replace(/\s+/g, "");
      for (const fragment of [
        "Objeto",
        "forte",
        "itálico",
        "riscado",
        "código",
        "2.dois",
        "•marcador",
        "[x]feito",
        "citação",
        "consta=1;",
        "ItemValor",
        "PapelR$10",
        "desconhecido",
      ])
        expect(text).toContain(fragment);
      expect(inspection.links.map(({ uri }) => uri)).toEqual(["https://exemplo.com/edital"]);

      const invalid = yield* Effect.flip(richText({ content: [] }));
      expect(invalid).toMatchObject({ code: "invalidDocument" });
      const badOptions = yield* Effect.flip(richText({ type: "doc" }, { fontSize: 1 }));
      expect(badOptions).toMatchObject({ code: "invalidDocument" });
    }),
  );

  it.effect("renders TipTap diagrams, formulas, mentions and hyphenated paragraphs", () =>
    Effect.gen(function* () {
      const source = {
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [
              { type: "text", text: "Responsável: " },
              { type: "mention", attrs: { id: "u-17", label: "Maria" } },
              { type: "text", text: " e " },
              { type: "mention", attrs: { id: "u-18" } },
            ],
          },
          {
            type: "codeBlock",
            attrs: { language: "mermaid" },
            content: [{ type: "text", text: "flowchart LR\n  A[Edital] --> B[Proposta]" }],
          },
          {
            type: "codeBlock",
            attrs: { language: "math" },
            content: [{ type: "text", text: "\\sum_{i=1}^{n} v_i" }],
          },
          {
            type: "codeBlock",
            attrs: { language: "latex" },
            content: [{ type: "text", text: "x^2" }],
          },
          {
            type: "codeBlock",
            attrs: { language: "mermaid" },
            content: [{ type: "text", text: 'pie\n  "A": 1' }],
          },
        ],
      };
      const nodes = yield* richText(source, { hyphens: "auto", onInvalidDiagram: "codeBlock" });
      expect(nodes.map(({ kind }) => kind)).toEqual(["text", "diagram", "math", "math", "text"]);
      const [paragraph] = nodes;
      expect(paragraph).toMatchObject({
        style: { hyphens: "auto" },
        runs: [
          "Responsável: ",
          { kind: "span", text: "@Maria", style: { color: "accent", fontWeight: 500 } },
          " e ",
          { kind: "span", text: "@u-18" },
        ],
      });
      const strict = yield* richText(source);
      expect(strict.map(({ kind }) => kind)).toEqual([
        "text",
        "diagram",
        "math",
        "math",
        "diagram",
      ]);
      expect(yield* Effect.flip(richText(source, { hyphens: "always" }))).toMatchObject({
        code: "invalidDocument",
      });
      const document = Document(Page(nodes));
      const pdf = yield* compose(document, yield* withFonts(document));
      const text = (yield* (yield* PdfCore).text(pdf)).join("").replace(/\s+/g, "");
      for (const fragment of ["@Maria", "@u-18", "Edital", "Proposta", "pie"])
        expect(text).toContain(fragment);
    }),
  );
});
