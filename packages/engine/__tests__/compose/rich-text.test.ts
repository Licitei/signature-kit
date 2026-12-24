import { expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect, Layer } from "effect";
import { Digest } from "effect/crypto";
import { Base64 } from "effect/encoding";
import { readFile } from "node:fs/promises";
import { describe } from "vitest";
import type { ComposeNode } from "../../dist/compose.js";
import { markdownNodes } from "../../dist/markdown.js";
import { compose, composeDocument, ComposeError, Document, Page } from "../../dist/compose.js";
import { composeFileLayer } from "../../dist/wasm/compose.js";
import { pdfCoreFileLayer } from "../../dist/wasm/file.js";
import { fontLibraryFileLayer } from "../../dist/wasm/fonts.js";
import { PdfCore } from "../../dist/wasm/pdf-core.js";
import { richText, richTextImageSources, richTextNodes } from "../../dist/rich-text.js";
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

const engineLayer = Layer.mergeAll(composeFileLayer, pdfCoreFileLayer, fontLibraryFileLayer).pipe(
  Layer.provide([NodeServices.layer, Digest.layerWebCrypto]),
);
const fixture = (path: string) =>
  Effect.promise(() =>
    readFile(new URL(`../../../../crates/${path}`, import.meta.url)).then(
      (buffer) => new Uint8Array(buffer),
    ),
  );
const webpFixture = fixture("compose/tests/fixtures/webp/lossy.webp");

it.effect("sets task list marks on the same line as the task text", () =>
  Effect.gen(function* () {
    const nodes = yield* richText({
      type: "taskList",
      content: [
        {
          type: "taskItem",
          attrs: { checked: true },
          content: [
            paragraph(text("feito ".repeat(40))),
            {
              type: "bulletList",
              content: [{ type: "listItem", content: [paragraph(text("sub"))] }],
            },
          ],
        },
      ],
    });
    const pdf = yield* composeDocument(Document(Page(nodes)));
    const core = yield* PdfCore;
    const { text: pages } = yield* core.inspect(pdf, { text: true, links: false, runs: true });
    const page = pages[0];
    if (page === undefined) return expect.unreachable();
    const items = Array.from({ length: page.offsets.length }, (_, index) => ({
      text: page.text.slice(page.offsets[index], page.offsets[index + 1]),
      left: page.rects[index * 5] ?? 0,
      middle: ((page.rects[index * 5 + 1] ?? 0) + (page.rects[index * 5 + 3] ?? 0)) / 2,
    }));
    const mark = items.find((item) => item.text.includes("[x]"));
    const lines = items.filter((item) => item.text.includes("feito"));
    const [first] = lines;
    if (mark === undefined || first === undefined) return expect.unreachable();
    expect(Math.abs(mark.middle - first.middle)).toBeLessThan(2);
    expect(first.left - mark.left).toBeGreaterThan(18);
    expect(first.left - mark.left).toBeLessThan(30);
    expect(lines.length).toBeGreaterThan(1);
    expect(new Set(lines.map((line) => line.left)).size).toBe(1);
  }).pipe(Effect.provide(engineLayer)),
);

it.effect("breaks long task items across pages with one mark each", () =>
  Effect.gen(function* () {
    const core = yield* PdfCore;
    const task = (words: number, checked: boolean): RichTextNode => ({
      type: "taskItem",
      attrs: { checked },
      content: [paragraph(text(`Inicio ${"feito ".repeat(words)}Fim.`))],
    });
    const pagesOf = Effect.fn(function* (...content: ReadonlyArray<RichTextNode>) {
      const nodes = yield* richText({ type: "taskList", content });
      return yield* core.text(yield* composeDocument(Document(Page(nodes))), {
        dropRunningHeaders: false,
      });
    });
    expect(yield* pagesOf(task(600, true))).toHaveLength(1);
    const pages = yield* pagesOf(task(1400, true), task(3, false));
    expect(pages).toHaveLength(2);
    const count = (pattern: RegExp) => pages.join("\n").match(pattern)?.length;
    expect(count(/feito/g)).toBe(1403);
    expect(count(/\[x\]/g)).toBe(1);
    expect(count(/Fim\./g)).toBe(2);
    expect(pages[0]).toMatch(/^\[x\]\s+Inicio/);
    expect(pages[1]).toMatch(/\[ \]\s+Inicio feito feito feito Fim\.\s*$/);
  }).pipe(Effect.provide(engineLayer)),
);

it.effect("keeps every label in mixed lists and in tasks that start with a list", () =>
  Effect.gen(function* () {
    const core = yield* PdfCore;
    const item = (...content: ReadonlyArray<RichTextNode>) => ({ type: "listItem", content });
    const task = (...content: ReadonlyArray<RichTextNode>) => ({
      type: "taskItem",
      attrs: { checked: true },
      content,
    });
    const nested = { type: "bulletList", content: [item(paragraph(text("Nested")))] };
    const mixed = [
      item(paragraph(text("First"))),
      task(paragraph(text("Task"))),
      item(paragraph(text("Last"))),
    ];
    const lists = [
      { type: "taskList", content: [task(nested)] },
      { type: "taskList", content: [task({ type: "blockquote", content: [nested] })] },
      { type: "taskList", content: [task(), task(paragraph(text("After")))] },
      { type: "orderedList", attrs: { start: 9 }, content: mixed },
      { type: "bulletList", content: mixed },
    ];
    const printed = yield* Effect.forEach(lists, (list) =>
      Effect.gen(function* () {
        const pdf = yield* composeDocument(Document(Page(yield* richText(list))));
        return (yield* core.text(pdf)).join(" ").split(/\s+/).join(" ");
      }),
    );
    expect(printed).toEqual([
      "[x] – Nested",
      "[x] – Nested",
      "[x] [x] After",
      "9. First [x] Task 11. Last",
      "• First [x] Task • Last",
    ]);
  }).pipe(Effect.provide(engineLayer)),
);

describe("rich text images", () => {
  it.effect("embeds PNG and WebP images from data URIs and supplied bytes", () =>
    Effect.gen(function* () {
      const webp = yield* webpFixture;
      const uri = (type: string, bytes: Uint8Array) =>
        `data:image/${type};base64,${Base64.encode(bytes)}`;
      const content = [
        paragraph(image(uri("png", squareLogo.bytes))),
        paragraph(image(uri("webp", webp))),
        paragraph(image("photo")),
      ];
      const options = { images: { photo: webp } };
      for (const nodes of [
        yield* richText(content, options),
        yield* richText(content, options, () => Effect.die("nothing is missing")),
        richTextNodes(content, options),
      ]) {
        expect(kinds(nodes)).toEqual(["image", "image", "image"]);
        expect(nodes).toMatchObject([
          { bytes: squareLogo.bytes },
          { bytes: webp },
          { bytes: webp },
        ]);
        const pdf = yield* composeDocument(Document(Page(nodes)));
        expect(new TextDecoder("latin1").decode(pdf)).toMatch(/\/Subtype\s*\/Image/);
      }
    }).pipe(Effect.provide(engineLayer)),
  );

  it.effect("reports unreadable images with a typed error instead of dropping them", () =>
    Effect.gen(function* () {
      const gif = new TextEncoder().encode("GIF89a");
      const failures = [
        { source: "a.gif", options: { images: { "a.gif": gif } } },
        { source: `data:image/gif;base64,${Base64.encode(gif)}`, options: {} },
        { source: "data:image/png;base64,@@@", options: {} },
        ...[
          squareLogo.bytes.slice(0, 8),
          squareLogo.bytes.slice(0, -4),
          Uint8Array.of(0xff, 0xd8, 0xff),
          (yield* webpFixture).slice(0, 40),
        ].map((bytes) => ({
          source: `data:image/png;base64,${Base64.encode(bytes)}`,
          options: {},
        })),
      ];
      for (const { source, options } of failures) {
        const content = [paragraph(text("Logo "), image(source))];
        const error = yield* Effect.flip(richText(content, options));
        expect(error).toMatchObject({ code: "unsupportedImage" });
        const late = yield* Effect.flip(compose(Document(Page(richTextNodes(content, options)))));
        expect(late).toMatchObject({ code: "unsupportedImage" });
      }
      const long = yield* Effect.flip(
        richText([image(`data:image/gif;base64,${"R0lG".repeat(20_000)}`)]),
      );
      expect(long.reason.length).toBeLessThan(400);
    }).pipe(Effect.provide(engineLayer)),
  );

  it.effect("checks the size of data URIs before decoding them", () =>
    Effect.gen(function* () {
      const oversized = `data:image/png;base64,${"A".repeat(90_000_000)}`;
      const before = process.memoryUsage().arrayBuffers;
      const error = yield* Effect.flip(richText([image(oversized), image(`${oversized}AAAA`)]));
      expect(error).toMatchObject({ code: "invalidDocument" });
      expect(error.reason).toContain("64 MiB");
      const markdown = yield* Effect.flip(markdownNodes(`![a](${oversized})`));
      expect(markdown).toMatchObject({ code: "invalidDocument" });
      expect(process.memoryUsage().arrayBuffers - before).toBeLessThan(8_000_000);
    }),
  );

  it.effect(
    "counts percent escapes, padding and UTF-8 as they decode",
    () =>
      Effect.gen(function* () {
        const limit = 64 * 1024 * 1024;
        const largest = `${"A".repeat(Math.floor(limit / 3) * 4 + 2)}%3D%3D`;
        const padded = yield* Effect.flip(richText([image(`data:image/png;base64,${largest}`)]));
        expect(padded.code).toBe("unsupportedImage");
        const accents = `${"é".repeat(limit / 2)}a`;
        const wide = yield* Effect.flip(richText([image(`data:image/png,${accents}`)]));
        expect(wide.code).toBe("invalidDocument");
      }),
    30_000,
  );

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
