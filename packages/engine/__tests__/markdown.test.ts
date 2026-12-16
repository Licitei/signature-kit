import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it, layer } from "@effect/vitest";
import { Effect, Layer, Result, Schema } from "effect";
import { Digest } from "effect/crypto";
import { Base64 } from "effect/encoding";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compose, Document, Page } from "../dist/compose.js";
import type { ComposeNode } from "../dist/compose.js";
import {
  inlineMathText,
  markdownNodes,
  MarkdownDocumentSchema,
  parseMarkdown,
} from "../dist/markdown.js";
import type { MarkdownBlock, MarkdownDocument, MarkdownInline } from "../dist/markdown.js";
import { withFonts } from "../dist/fonts.js";
import { fontLibraryFileLayer } from "../dist/wasm/fonts.js";
import { composeFileLayer } from "../dist/wasm/compose.js";
import { pdfCoreFileLayer } from "../dist/wasm/file.js";
import { PdfCore } from "../dist/wasm/pdf-core.js";
import { plainText } from "./fixtures/signable.js";
import { PDF_CORE_FIXTURES_DIR } from "./pdf/corpus.ts";

const blocks = (source: string) => parseMarkdown(source).children;
const inlines = (source: string) => {
  const [first] = blocks(source);
  return first?.kind === "paragraph" || first?.kind === "heading" ? first.children : [];
};
const text = (value: string): MarkdownInline => ({ kind: "text", value });
const flat = (nodes: ReadonlyArray<MarkdownInline>): string =>
  nodes
    .map((node) =>
      "value" in node
        ? node.value
        : "children" in node
          ? flat(node.children)
          : node.kind === "image"
            ? node.alt
            : " ",
    )
    .join("");

describe("parseMarkdown", () => {
  it("parses ATX and setext headings", () => {
    expect(blocks("# One\n## Two ##\n###### Six\n#7 no\n####### seven")).toEqual([
      { kind: "heading", level: 1, children: [text("One")] },
      { kind: "heading", level: 2, children: [text("Two")] },
      { kind: "heading", level: 6, children: [text("Six")] },
      {
        kind: "paragraph",
        children: [text("#7 no"), { kind: "softBreak" }, text("####### seven")],
      },
    ]);
    expect(blocks("Title\n=====\n\nSub\n---")).toEqual([
      { kind: "heading", level: 1, children: [text("Title")] },
      { kind: "heading", level: 2, children: [text("Sub")] },
    ]);
  });

  it("separates paragraphs and keeps soft and hard breaks", () => {
    expect(blocks("a\nb  \nc\\\nd\n\ne")).toEqual([
      {
        kind: "paragraph",
        children: [
          text("a"),
          { kind: "softBreak" },
          text("b"),
          { kind: "hardBreak" },
          text("c"),
          { kind: "hardBreak" },
          text("d"),
        ],
      },
      { kind: "paragraph", children: [text("e")] },
    ]);
  });

  it("parses emphasis, strong, combined, strikethrough and code spans", () => {
    expect(inlines("*a* **b** ***c*** ~~d~~ `e` _f_ __g__")).toEqual([
      { kind: "emphasis", children: [text("a")] },
      text(" "),
      { kind: "strong", children: [text("b")] },
      text(" "),
      { kind: "emphasis", children: [{ kind: "strong", children: [text("c")] }] },
      text(" "),
      { kind: "strikethrough", children: [text("d")] },
      text(" "),
      { kind: "code", value: "e" },
      text(" "),
      { kind: "emphasis", children: [text("f")] },
      text(" "),
      { kind: "strong", children: [text("g")] },
    ]);
    expect(inlines("snake_case_name and 2 * 3 * 4")).toEqual([
      text("snake_case_name and 2 * 3 * 4"),
    ]);
    expect(inlines("*outer **inner** tail*")).toEqual([
      {
        kind: "emphasis",
        children: [text("outer "), { kind: "strong", children: [text("inner")] }, text(" tail")],
      },
    ]);
    expect(inlines("`` a ` b ``")).toEqual([{ kind: "code", value: "a ` b" }]);
    expect(inlines("a ~~~not strike~~~")).toEqual([text("a ~~~not strike~~~")]);
  });

  it("parses links, images, autolinks, references, escapes and entities", () => {
    expect(
      inlines('[site](https://a.dev "T") ![logo](logo.png) <https://b.dev> <x@y.com> www.c.dev.'),
    ).toEqual([
      { kind: "link", href: "https://a.dev", title: "T", children: [text("site")] },
      text(" "),
      { kind: "image", src: "logo.png", alt: "logo" },
      text(" "),
      { kind: "link", href: "https://b.dev", children: [text("https://b.dev")] },
      text(" "),
      { kind: "link", href: "mailto:x@y.com", children: [text("x@y.com")] },
      text(" "),
      { kind: "link", href: "http://www.c.dev", children: [text("www.c.dev")] },
      text("."),
    ]);
    expect(inlines("[**bold** link](<https://d.dev/a b>)")).toEqual([
      {
        kind: "link",
        href: "https://d.dev/a b",
        children: [{ kind: "strong", children: [text("bold")] }, text(" link")],
      },
    ]);
    expect(blocks("[Ref]: https://r.dev 'Title'\n\n[one][ref], [Ref][] and [ref].")).toEqual([
      {
        kind: "paragraph",
        children: [
          { kind: "link", href: "https://r.dev", title: "Title", children: [text("one")] },
          text(", "),
          { kind: "link", href: "https://r.dev", title: "Title", children: [text("Ref")] },
          text(" and "),
          { kind: "link", href: "https://r.dev", title: "Title", children: [text("ref")] },
          text("."),
        ],
      },
    ]);
    expect(inlines("\\*not\\* \\[x] &amp; &copy; &#65; &#x42; &bogus;")).toEqual([
      text("*not* [x] & © A B &bogus;"),
    ]);
    expect(inlines("[unclosed](https://e.dev and [missing]")).toEqual([
      text("[unclosed]("),
      { kind: "link", href: "https://e.dev", children: [text("https://e.dev")] },
      text(" and [missing]"),
    ]);
  });

  it("nests unordered, ordered and task lists and detects looseness", () => {
    expect(blocks("- a\n  - b\n    1. c\n- [x] done\n- [ ] todo")).toEqual([
      {
        kind: "list",
        ordered: false,
        start: 1,
        tight: true,
        items: [
          {
            children: [
              { kind: "paragraph", children: [text("a")] },
              {
                kind: "list",
                ordered: false,
                start: 1,
                tight: true,
                items: [
                  {
                    children: [
                      { kind: "paragraph", children: [text("b")] },
                      {
                        kind: "list",
                        ordered: true,
                        start: 1,
                        tight: true,
                        items: [{ children: [{ kind: "paragraph", children: [text("c")] }] }],
                      },
                    ],
                  },
                ],
              },
            ],
          },
          { checked: true, children: [{ kind: "paragraph", children: [text("done")] }] },
          { checked: false, children: [{ kind: "paragraph", children: [text("todo")] }] },
        ],
      },
    ]);
    const [ordered] = blocks("3) three\n4) four\n\n5) five");
    expect(ordered).toMatchObject({ kind: "list", ordered: true, start: 3, tight: false });
    expect(ordered?.kind === "list" ? ordered.items : []).toHaveLength(3);
    expect(blocks("- a\n+ b").map((block) => block.kind)).toEqual(["list", "list"]);
    expect(blocks("- item\nlazy line")).toEqual([
      {
        kind: "list",
        ordered: false,
        start: 1,
        tight: true,
        items: [
          {
            children: [
              {
                kind: "paragraph",
                children: [text("item"), { kind: "softBreak" }, text("lazy line")],
              },
            ],
          },
        ],
      },
    ]);
  });

  it("nests blockquotes with lazy continuation", () => {
    expect(blocks("> quote\nlazy\n> > deep\n\nafter")).toEqual([
      {
        kind: "blockquote",
        children: [
          { kind: "paragraph", children: [text("quote"), { kind: "softBreak" }, text("lazy")] },
          { kind: "blockquote", children: [{ kind: "paragraph", children: [text("deep")] }] },
        ],
      },
      { kind: "paragraph", children: [text("after")] },
    ]);
  });

  it("parses fenced, tilde, indented and unterminated code blocks", () => {
    expect(
      blocks("```ts title\nconst a = 1;\n\n  b();\n```\n~~~\n```\n~~~\n    x = 1\n\n    y"),
    ).toEqual([
      { kind: "code", language: "ts", value: "const a = 1;\n\n  b();" },
      { kind: "code", value: "```" },
      { kind: "code", value: "x = 1\n\ny" },
    ]);
    expect(blocks("````\nopen")).toEqual([{ kind: "code", value: "open" }]);
    expect(blocks("```js\nnot `closed` here")).toEqual([
      { kind: "code", language: "js", value: "not `closed` here" },
    ]);
  });

  it("parses GFM tables with alignment, escaped pipes and ragged rows", () => {
    expect(
      blocks("| L | C | R | N |\n|:--|:-:|--:|---|\n| a \\| b | **c** |\n| 1 | 2 | 3 | 4 | 5 |"),
    ).toEqual([
      {
        kind: "table",
        align: ["left", "center", "right", "none"],
        header: [[text("L")], [text("C")], [text("R")], [text("N")]],
        rows: [
          [[text("a | b")], [{ kind: "strong", children: [text("c")] }], [], []],
          [[text("1")], [text("2")], [text("3")], [text("4")]],
        ],
      },
    ]);
    expect(blocks("a | b\n--|--\n1 | 2\n\nnext").map((block) => block.kind)).toEqual([
      "table",
      "paragraph",
    ]);
    expect(blocks("| a |\n| b |").map((block) => block.kind)).toEqual(["paragraph"]);
  });

  it("parses thematic breaks without confusing setext or list markers", () => {
    expect(blocks("***\n- - -\n___\n\npara\n---").map((block) => block.kind)).toEqual([
      "thematicBreak",
      "thematicBreak",
      "thematicBreak",
      "heading",
    ]);
  });

  it("parses long runs of contiguous links and math groups", () => {
    const links = inlines("[a](x)".repeat(600));
    expect(links).toHaveLength(600);
    expect(links.every((node) => node.kind === "link" && node.href === "x")).toBe(true);
    expect(inlineMathText("{a}".repeat(500))).toBe("a".repeat(500));
    expect(inlineMathText("x^{2}_{\\{}\\frac{a}{b")).toBe("x²_{a/b");
  });

  it("parses inline and display TeX math and mermaid diagrams", () => {
    expect(inlines("Energy $E=mc^2$ costs R$ 10 or $5 and US$ 3.")).toEqual([
      text("Energy "),
      { kind: "math", value: "E=mc^2" },
      text(" costs R$ 10 or $5 and US$ 3."),
    ]);
    expect(blocks("$$\n\\int_0^1 x\\,dx\n$$\n\n$$a^2+b^2$$\n\n```math\nc^2\n```")).toEqual([
      { kind: "math", value: "\\int_0^1 x\\,dx" },
      { kind: "math", value: "a^2+b^2" },
      { kind: "math", value: "c^2" },
    ]);
    expect(blocks("```mermaid\nflowchart LR\n  A --> B\n```")).toEqual([
      { kind: "diagram", value: "flowchart LR\n  A --> B" },
    ]);
  });

  it("keeps Brazilian and signed currency amounts out of inline math", () => {
    expect(blocks("Desconto de R$-100,00 até R$-200,00.")).toEqual([
      { kind: "paragraph", children: [text("Desconto de R$-100,00 até R$-200,00.")] },
    ]);
    expect(inlines("De US$5 a CA$7, ou $-100 e $+50, mas $x$ é fórmula.")).toEqual([
      text("De US$5 a CA$7, ou $-100 e $+50, mas "),
      { kind: "math", value: "x" },
      text(" é fórmula."),
    ]);
  });

  it("renders common inline TeX as Unicode math", () => {
    expect(inlineMathText("\\sum_{i=1}^n x_i^2 \\le \\alpha")).toBe("∑_(i=1)^n x_i² ≤ α");
    expect(inlineMathText("\\frac{a+b}{2} \\neq \\pi r^{2}")).toBe("(a+b)/2 ≠ πr²");
    expect(inlineMathText("\\int_0^1 f(x)\\,dx \\approx \\Delta")).toBe("∫₀¹ f(x) dx ≈ Δ");
    expect(inlineMathText("a \\times b \\cdot c \\pm \\infty \\to 0")).toBe("a × b · c ± ∞ → 0");
    expect(inlineMathText("\\prod \\Sigma \\Pi \\omega \\ge \\rightarrow \\sqrt{x^2+1}")).toBe(
      "∏ΣΠω ≥ → √(x²+1)",
    );
  });

  it("normalizes line endings, tabs and NUL characters", () => {
    expect(blocks("\tcode\r\n\r\n-\ta\r\n\r\n\tnext\r\rx\u0000y")).toEqual([
      { kind: "code", value: "code" },
      {
        kind: "list",
        ordered: false,
        start: 1,
        tight: false,
        items: [
          {
            children: [
              { kind: "paragraph", children: [text("a")] },
              { kind: "paragraph", children: [text("next")] },
            ],
          },
        ],
      },
      { kind: "paragraph", children: [text("x\ufffdy")] },
    ]);
  });

  it("produces documents that satisfy the MarkdownDocument schema", () => {
    const source = readFileSync(join(PDF_CORE_FIXTURES_DIR, "markdown-nested-lists.md"), "utf8");
    const document = parseMarkdown(source);
    expect(Schema.is(MarkdownDocumentSchema)(document)).toBe(true);
    expect(parseMarkdown("")).toEqual({ children: [] });
  });

  it("stays linear on adversarial delimiter runs", () => {
    const started = performance.now();
    const document = parseMarkdown(`${"*a ".repeat(20_000)}${"_".repeat(20_000)}[`.repeat(2));
    expect(document.children).toHaveLength(1);
    expect(performance.now() - started).toBeLessThan(5_000);
  });
});

const kinds = (nodes: ReadonlyArray<ComposeNode>) => nodes.map((node) => node.kind);
const PIXEL =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const decoded = Base64.decode(PIXEL);
const png = Result.isSuccess(decoded) ? decoded.success : new Uint8Array();

describe("markdownNodes", () => {
  it.effect("compiles every block kind to compose primitives", () =>
    Effect.gen(function* () {
      const nodes = yield* markdownNodes(
        [
          "# Proposta",
          "Texto com **negrito**, [link](https://licitei.com.br) e [relativo](docs/a.md).",
          "3. três\n4. quatro",
          "- [x] feito",
          "> citação",
          "```sh\n  echo oi\n```",
          "$$x^2$$",
          "```mermaid\nflowchart LR\nA --> B\n```",
          "| a | b |\n|---|--:|\n| 1 | 2 |",
          "---",
          `![pixel](data:image/png;base64,${PIXEL})`,
        ].join("\n\n"),
      );
      expect(kinds(nodes)).toEqual([
        "mark",
        "text",
        "text",
        "list",
        "list",
        "view",
        "view",
        "math",
        "diagram",
        "table",
        "shape",
        "image",
      ]);
      const [, heading, paragraph, ordered, tasks, , code] = nodes;
      expect(heading).toMatchObject({ style: { fontWeight: 700, fontSize: 22 } });
      const runs = paragraph?.kind === "text" ? paragraph.runs : [];
      expect(runs).toContainEqual({
        kind: "span",
        text: "link",
        href: "https://licitei.com.br",
        style: { color: "accent", textDecoration: "underline" },
      });
      expect(runs).toContainEqual({
        kind: "span",
        text: "relativo",
        style: { color: "accent", textDecoration: "underline" },
      });
      expect(runs).toContainEqual({ kind: "span", text: "negrito", style: { fontWeight: 700 } });
      expect(ordered).toMatchObject({ kind: "list", marker: "decimal", start: 3 });
      expect(tasks).toMatchObject({ kind: "list", marker: "none" });
      expect(code?.kind === "view" ? code.children[0] : undefined).toMatchObject({
        kind: "text",
        style: { family: "Plex Mono" },
        runs: ["  echo oi"],
      });
    }),
  );

  it.effect("fails with a typed error when image bytes are missing or unsupported", () =>
    Effect.gen(function* () {
      for (const source of [
        "[![x](lost)](https://example.org)",
        "**![x](lost)**",
        "# ![x](lost)",
        "| ![x](lost) |\n| --- |",
      ]) {
        expect((yield* Effect.flip(markdownNodes(source))).code).toBe("unsupportedImage");
      }
      const missing = yield* Effect.flip(markdownNodes("![x](logo.png)"));
      expect(missing.code).toBe("unsupportedImage");
      const gif = yield* Effect.flip(
        markdownNodes("![x](a.gif)", { images: { "a.gif": new TextEncoder().encode("GIF89a") } }),
      );
      expect(gif.code).toBe("unsupportedImage");
      const supplied = yield* markdownNodes("![x](logo.png)", { images: { "logo.png": png } });
      expect(kinds(supplied)).toEqual(["image"]);
    }),
  );

  it.effect("resolves, replaces or skips missing images and degrades unsupported diagrams", () =>
    Effect.gen(function* () {
      const requested: string[] = [];
      const resolved = yield* markdownNodes("![logo](logo.png)", {
        resolveImage: (src) => {
          requested.push(src);
          return src === "logo.png" ? png : undefined;
        },
      });
      expect(kinds(resolved)).toEqual(["image"]);
      expect(requested).toEqual(["logo.png"]);
      const [alt] = yield* markdownNodes("Veja ![mapa do local](lost.png) agora", {
        onMissingImage: "alt",
      });
      expect(alt?.kind === "text" ? alt.runs : []).toContainEqual({
        kind: "span",
        text: "mapa do local",
        style: { fontStyle: "italic", color: "muted" },
      });
      const [skipped] = yield* markdownNodes("Veja ![x](lost.png) agora", {
        onMissingImage: "skip",
      });
      expect(skipped?.kind === "text" ? skipped.runs : []).toEqual([
        { kind: "span", text: "Veja ", style: {} },
        { kind: "span", text: " agora", style: {} },
      ]);
      const pie = '```mermaid\npie title Pets\n  "Dogs" : 386\n```';
      expect(kinds(yield* markdownNodes(pie))).toEqual(["diagram"]);
      const degraded = yield* markdownNodes(`${pie}\n\n\`\`\`mermaid\ngraph LR\nA --> B\n\`\`\``, {
        onInvalidDiagram: "codeBlock",
      });
      expect(kinds(degraded)).toEqual(["view", "diagram"]);
    }),
  );

  it.effect("sets inline math scripts on a shifted baseline", () =>
    Effect.gen(function* () {
      const [paragraph] = yield* markdownNodes("Soma $\\sum_{i=1}^n x_i$.");
      const runs = paragraph?.kind === "text" ? paragraph.runs : [];
      expect(runs).toContainEqual({
        kind: "span",
        text: "i=1",
        style: { family: "Plex Serif", fontStyle: "italic", fontSize: 7.7, baselineShift: -1.54 },
      });
      expect(runs).toContainEqual({
        kind: "span",
        text: "n",
        style: { family: "Plex Serif", fontStyle: "italic", fontSize: 7.7, baselineShift: 3.96 },
      });
    }),
  );
});

const testLayer = Layer.mergeAll(composeFileLayer, pdfCoreFileLayer, fontLibraryFileLayer).pipe(
  Layer.provide([NodeServices.layer, Digest.layerWebCrypto]),
);
const qpdf = spawnSync("qpdf", ["--version"]).status === 0;
const words = (value: string) => value.replace(/\s+/g, " ").trim();
const paragraphs = (document: MarkdownDocument): ReadonlyArray<string> =>
  document.children.flatMap(function visit(block: MarkdownBlock): ReadonlyArray<string> {
    switch (block.kind) {
      case "heading":
      case "paragraph":
        return [words(flat(block.children))];
      case "blockquote":
        return block.children.flatMap(visit);
      case "list":
        return block.items.flatMap((item) => item.children.flatMap(visit));
      case "table":
        return [...block.header, ...block.rows.flat()].map((cell) => words(flat(cell)));
      case "code":
      case "math":
      case "diagram":
        return [block.value];
      case "thematicBreak":
        return [];
    }
  });

const pageOf = (nodes: ReadonlyArray<ComposeNode>) => Document(Page(nodes));

layer(testLayer)("markdown round trip", (it) => {
  const check = (pdf: Uint8Array) =>
    Effect.gen(function* () {
      expect(new TextDecoder("latin1").decode(pdf.subarray(0, 8))).toBe("%PDF-1.7");
      if (!qpdf) return;
      const folder = yield* Effect.acquireRelease(
        Effect.promise(() => mkdtemp(join(tmpdir(), "signature-kit-markdown-"))),
        (path) => Effect.promise(() => rm(path, { recursive: true })),
      );
      const file = join(folder, "round-trip.pdf");
      yield* Effect.promise(() => writeFile(file, pdf));
      const result = spawnSync("qpdf", ["--check", file], { encoding: "utf8" });
      expect(result.status, result.stdout + result.stderr).toBe(0);
    }).pipe(Effect.scoped);

  it.effect.each(["code", "blockquote"])("paginates a decorated Markdown %s", (kind) =>
    Effect.gen(function* () {
      const core = yield* PdfCore;
      const lines = Array.from({ length: kind === "code" ? 100 : 80 }, (_, i) => `item${i}`);
      const source =
        kind === "code"
          ? ["~~~", ...lines, "~~~"].join("\n")
          : lines.map((line) => `> ${line}  `).join("\n");
      const document = pageOf(yield* markdownNodes(source));
      const pdf = yield* compose(document, yield* withFonts(document));
      yield* check(pdf);
      const pages = yield* core.text(pdf, { dropRunningHeaders: false });
      expect(pages.length).toBeGreaterThan(1);
      expect(pages.join(" ").match(/item\d+/g)).toEqual(lines);
      expect((yield* plainText(pdf)).match(/item\d+/g)).toEqual(lines);
    }),
  );

  it.effect(
    "resolves repeated heading links and renders images inside links, emphasis and headings",
    () =>
      Effect.gen(function* () {
        const nodes = yield* markdownNodes(
          [
            "[Jump](#summary) [Again](#summary-1) [End](#summary-2)",
            "# Summary",
            "## **Summary**!",
            "### Summary",
            "[![x](pixel)](https://example.org)",
            "*![y](pixel)*",
            "## Figure ![z](pixel)",
          ].join("\n\n"),
          { images: { pixel: png } },
        );
        expect(nodes.flatMap((node) => (node.kind === "mark" ? [node.id] : []))).toEqual([
          "summary",
          "summary-1",
          "summary-2",
          "figure-z",
        ]);
        expect(nodes).toContainEqual(
          expect.objectContaining({
            kind: "link",
            uri: "https://example.org",
            children: [expect.objectContaining({ kind: "image" })],
          }),
        );
        expect(nodes).toContainEqual(expect.objectContaining({ kind: "image" }));
        expect(nodes.at(-1)).toMatchObject({
          kind: "view",
          children: [{ kind: "text" }, { kind: "image" }],
        });
        const pdf = yield* compose(pageOf(nodes));
        yield* check(pdf);
        expect(new TextDecoder("latin1").decode(pdf)).toContain("/Dests");
      }),
  );

  it.effect("composes extracted Markdown from a corpus PDF back into a valid PDF", () =>
    Effect.gen(function* () {
      const core = yield* PdfCore;
      const source = new Uint8Array(
        readFileSync(join(PDF_CORE_FIXTURES_DIR, "markdown-basics.pdf")),
      );
      const extracted = (yield* core.text(source, {
        format: "markdown",
        dropRunningHeaders: false,
      }))
        .filter((page) => page !== "")
        .join("\n\n");
      const document = parseMarkdown(extracted);
      expect(document.children.map((block) => block.kind)).toEqual(
        expect.arrayContaining(["heading", "paragraph", "list", "table"]),
      );
      const pdf = yield* compose(pageOf(yield* markdownNodes(extracted)));
      yield* check(pdf);
      const again = parseMarkdown(
        (yield* core.text(pdf, { format: "markdown", dropRunningHeaders: false })).join("\n\n"),
      );
      const recovered = paragraphs(again).join(" ");
      for (const phrase of paragraphs(document)) expect(recovered).toContain(phrase);
    }),
  );

  it.effect("round-trips authored Markdown through compose and PDF extraction", () =>
    Effect.gen(function* () {
      const source = [
        "# Termo de referência",
        "O objeto é a **aquisição** de mobiliário, conforme o *edital* e a [lei](https://www.planalto.gov.br/ccivil_03/_ato2019-2022/2021/lei/l14133.htm).",
        "## Itens",
        "- Cadeira giratória\n- Mesa de reunião\n  - tampo em MDF",
        "1. Entrega\n2. Instalação",
        "| Item | Quantidade |\n| :-- | --: |\n| Cadeira | 40 |\n| Mesa | 6 |",
        "> Prazo de entrega de trinta dias.",
        "$$\\sum_{i=1}^{n} v_i$$",
        "```mermaid\nflowchart LR\n  Pedido --> Entrega\n```",
      ].join("\n\n");
      const pdf = yield* compose(pageOf(yield* markdownNodes(source)));
      yield* check(pdf);
      const core = yield* PdfCore;
      const extracted = (yield* core.text(pdf, {
        format: "markdown",
        dropRunningHeaders: false,
      })).join("\n\n");
      const document = parseMarkdown(extracted);
      const recovered = paragraphs(document).join(" ");
      for (const phrase of [
        "Termo de referência",
        "aquisição de mobiliário",
        "Cadeira giratória",
        "tampo em MDF",
        "Instalação",
        "Prazo de entrega de trinta dias.",
      ]) {
        expect(recovered).toContain(phrase);
      }
      expect(document.children.map((block) => block.kind)).toContain("heading");
      const recomposed = yield* compose(pageOf(yield* markdownNodes(extracted)));
      yield* check(recomposed);
      expect(words((yield* core.text(recomposed)).join(" "))).toContain("Cadeira giratória");
    }),
  );
});
