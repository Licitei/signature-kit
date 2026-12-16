import { expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { describe } from "vitest";
import type { ComposeNode } from "../../dist/compose.js";
import { markdownNodes } from "../../dist/markdown.js";
import { ComposeError } from "../../dist/compose.js";
import { richText, richTextImageSources } from "../../dist/rich-text.js";
import type { RichTextNode } from "../../dist/rich-text.js";
import { squareLogo, wideLogo } from "./letterhead-fixtures.js";

const kinds = (nodes: ReadonlyArray<ComposeNode>) => nodes.map((node) => node.kind);

const textOf = (node: ComposeNode | undefined): string =>
  node === undefined
    ? ""
    : node.kind === "text"
      ? node.runs
          .map((run) => (typeof run === "string" ? run : run.kind === "span" ? run.text : ""))
          .join("")
      : node.kind === "list"
        ? node.items.map(textOf).join("|")
        : "children" in node
          ? node.children.map(textOf).join("|")
          : "";

const image = (src: string): RichTextNode => ({ type: "image", attrs: { src } });
const text = (value: string): RichTextNode => ({ type: "text", text: value });
const paragraph = (...content: RichTextNode[]): RichTextNode => ({ type: "paragraph", content });

describe("rich text images", () => {
  it.effect("keeps inline images inside paragraphs in reading order", () =>
    Effect.gen(function* () {
      const nodes = yield* richText(
        {
          type: "doc",
          content: [
            paragraph(text("Antes "), image("logo"), text(" depois")),
            paragraph(image("logo")),
            { type: "heading", attrs: { level: 2 }, content: [text("Título "), image("wide")] },
            paragraph(text("Sem bytes "), image("missing")),
          ],
        },
        { images: { logo: squareLogo.bytes, wide: wideLogo.bytes } },
      );
      expect(kinds(nodes)).toEqual(["text", "image", "text", "image", "text", "image", "text"]);
      expect(textOf(nodes[0])).toBe("Antes ");
      expect(nodes[1]).toMatchObject({ kind: "image", bytes: squareLogo.bytes });
      expect(textOf(nodes[2])).toBe(" depois");
      expect(nodes[4]).toMatchObject({ style: { fontWeight: 700 } });
      expect(nodes[5]).toMatchObject({ bytes: wideLogo.bytes });
      expect(textOf(nodes[6])).toBe("Sem bytes ");
    }),
  );

  it("resolves every unique image source across the tree in one batch", async () => {
    const content: ReadonlyArray<RichTextNode> = [
      paragraph(text("Logo "), image("https://cdn.test/a.png")),
      {
        type: "bulletList",
        content: [{ type: "listItem", content: [paragraph(image("https://cdn.test/b.png"))] }],
      },
      {
        type: "table",
        content: [
          {
            type: "tableRow",
            content: [
              { type: "tableCell", content: [paragraph(image("https://cdn.test/a.png"))] },
              { type: "tableCell", content: [paragraph(image("known"))] },
            ],
          },
        ],
      },
      { type: "blockquote", content: [image("https://cdn.test/c.png")] },
    ];
    expect(richTextImageSources(content)).toEqual([
      "https://cdn.test/a.png",
      "https://cdn.test/b.png",
      "known",
      "https://cdn.test/c.png",
    ]);
    const calls: Array<ReadonlyArray<string>> = [];
    const nodes = await Effect.runPromise(
      richText(
        content,
        {
          images: { known: wideLogo.bytes },
        },
        (sources) =>
          Effect.sync(() => {
            calls.push(sources);
            return Object.fromEntries(sources.map((source) => [source, squareLogo.bytes]));
          }),
      ),
    );
    expect(calls).toEqual([
      ["https://cdn.test/a.png", "https://cdn.test/b.png", "https://cdn.test/c.png"],
    ]);
    expect(JSON.stringify(nodes).match(/"kind":"image"/g)).toHaveLength(5);
    const single = await Effect.runPromise(
      richText({ type: "paragraph", content: [text("Nó solto")] }),
    );
    expect(textOf(single[0])).toBe("Nó solto");
    const untouched: Array<ReadonlyArray<string>> = [];
    await Effect.runPromise(
      richText([paragraph(text("Sem imagens"))], {}, (sources) =>
        Effect.sync(() => {
          untouched.push(sources);
          return {};
        }),
      ),
    );
    expect(untouched).toEqual([]);
  });

  it("reports resolver rejections and malformed resolver results as compose errors", async () => {
    const content = [paragraph(image("x"))];
    const rejected = await Effect.runPromise(
      richText(content, {}, () =>
        Effect.fail(new ComposeError({ code: "assetLoadFailed", reason: "cdn down" })),
      ),
    ).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(rejected).toMatchObject({ code: "assetLoadFailed" });
    const malformed = await Effect.runPromise(
      richText(content, {}, () => Effect.succeed(JSON.parse('{"x":[1,2]}'))),
    ).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(malformed).toMatchObject({ code: "invalidDocument" });
  });
});

describe("plain-text bullets", () => {
  const typed: RichTextNode = {
    type: "doc",
    content: [
      paragraph(text("Itens do objeto:")),
      paragraph(text("• Cadeiras")),
      paragraph(text("- Mesas "), { type: "text", text: "grandes", marks: [{ type: "bold" }] }),
      paragraph(text("* Armários"), { type: "hardBreak" }, text("– Estantes")),
      paragraph(text("Fim da lista")),
      paragraph(text("· Linha um\n· Linha dois")),
      paragraph(text("-sem espaço não é marcador")),
    ],
  };

  it.effect("turns typed bullet lines into lists only when asked", () =>
    Effect.gen(function* () {
      const plain = yield* richText(typed);
      expect(kinds(plain)).toEqual(["text", "text", "text", "text", "text", "text", "text"]);
      const listed = yield* richText(typed, { plainTextBullets: true });
      expect(kinds(listed)).toEqual(["text", "list", "text", "list", "text"]);
      expect(textOf(listed[1])).toBe("Cadeiras|Mesas grandes|Armários|Estantes");
      expect(listed[1]).toMatchObject({ kind: "list", marker: "disc" });
      expect(textOf(listed[3])).toBe("Linha um|Linha dois");
      expect(textOf(listed[4])).toBe("-sem espaço não é marcador");
    }),
  );
});

describe("rich text tables", () => {
  it.effect("reserves thousands of row-spanning cells without recursion", () =>
    Effect.gen(function* () {
      const cell = (value: string, attrs: Record<string, unknown> = {}): RichTextNode => ({
        type: "tableCell",
        attrs,
        content: [paragraph(text(value))],
      });
      const [table] = yield* richText({
        type: "doc",
        content: [
          {
            type: "table",
            content: [
              {
                type: "tableRow",
                content: Array.from({ length: 16_000 }, (_, index) =>
                  cell(String(index), { rowspan: 2 }),
                ),
              },
              { type: "tableRow", content: [cell("last")] },
            ],
          },
        ],
      });
      if (table?.kind !== "table") return yield* Effect.die("Missing table.");
      const [first, second] = table.rows.map((row) => ("children" in row ? row.children : []));
      expect(first).toHaveLength(16_000);
      expect(second).toHaveLength(16_001);
      expect(textOf(second?.at(-1))).toBe("last");
    }),
  );

  it.effect("keeps cells under their columns when earlier rows span several rows", () =>
    Effect.gen(function* () {
      const cell = (value: string, attrs: Record<string, unknown> = {}): RichTextNode => ({
        type: "tableCell",
        attrs,
        content: [paragraph(text(value))],
      });
      const [table] = yield* richText({
        type: "doc",
        content: [
          {
            type: "table",
            content: [
              { type: "tableRow", content: [cell("A", { rowspan: 3 }), cell("B"), cell("C")] },
              { type: "tableRow", content: [cell("D", { colspan: 2 })] },
              { type: "tableRow", content: [cell("E"), cell("F", { rowspan: 2 })] },
              { type: "tableRow", content: [cell("G"), cell("H")] },
            ],
          },
        ],
      });
      if (table?.kind !== "table") return yield* Effect.die("Missing table.");
      const columns = table.rows.map((row) =>
        "children" in row
          ? row.children.map((slot) => [
              textOf(slot),
              "style" in slot ? (slot.style?.grow ?? 1) : 1,
            ])
          : [],
      );
      expect(columns).toEqual([
        [
          ["A", 1],
          ["B", 1],
          ["C", 1],
        ],
        [
          ["", 1],
          ["D", 2],
        ],
        [
          ["", 1],
          ["E", 1],
          ["F", 1],
        ],
        [
          ["G", 1],
          ["H", 1],
          ["", 1],
        ],
      ]);
    }),
  );
});

describe("markdown image batches", () => {
  it("collects images from lists, tables, links and quotes in one resolver call", async () => {
    const source = [
      "![a](https://cdn.test/a.png)",
      "",
      "- item ![b](https://cdn.test/b.png)",
      "  - nested [![c](https://cdn.test/c.png)](https://example.com)",
      "",
      "| col |",
      "| --- |",
      "| ![a](https://cdn.test/a.png) ![known](known.png) |",
      "",
      "> quote ![d](https://cdn.test/d.png)",
    ].join("\n");
    const calls: Array<ReadonlyArray<string>> = [];
    const nodes = await Effect.runPromise(
      markdownNodes(
        source,
        {
          images: { "known.png": wideLogo.bytes },
        },
        (sources) =>
          Effect.sync(() => {
            calls.push(sources);
            return Object.fromEntries(sources.map((src) => [src, squareLogo.bytes]));
          }),
      ),
    );
    expect(calls).toEqual([
      [
        "https://cdn.test/a.png",
        "https://cdn.test/b.png",
        "https://cdn.test/c.png",
        "https://cdn.test/d.png",
      ],
    ]);
    expect(JSON.stringify(nodes).match(/"kind":"image"/g)).toHaveLength(6);
    const missing = await Effect.runPromise(
      markdownNodes(
        "![x](https://cdn.test/x.png)",
        {
          onMissingImage: "skip",
        },
        () => Effect.succeed({}),
      ),
    );
    expect(JSON.stringify(missing)).not.toContain('"kind":"image"');
  });
});
