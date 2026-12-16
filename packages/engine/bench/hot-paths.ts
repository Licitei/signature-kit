import { Effect } from "effect";
import { resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";

import type * as Markdown from "../dist/markdown.js";
import type * as RichText from "../dist/rich-text.js";
import type { RichTextNode } from "../dist/rich-text.js";
import type * as Evidence from "../dist/verification-evidence.js";
import type * as Contents from "../dist/pdf-contents.js";
import type * as Sources from "../dist/composition/sources.js";
import type * as Patterns from "../dist/composition/patterns.js";

const [distArgument = new URL("../dist", import.meta.url).pathname, only] = process.argv.slice(2);
const dist = pathToFileURL(`${resolve(distArgument)}/`);
const load = <A>(path: string): Promise<A> => import(new URL(path, dist).href);

const markdown = await load<typeof Markdown>("markdown.js");
const richText = await load<typeof RichText>("rich-text.js");
const evidence = await load<typeof Evidence>("verification-evidence.js");
const contents = await load<typeof Contents>("pdf-contents.js");
const sources = await load<typeof Sources>("composition/sources.js");
const patterns = await load<typeof Patterns>("composition/patterns.js");

const cell = (value: string, attrs: Record<string, unknown>): RichTextNode => ({
  type: "tableCell",
  attrs,
  content: [{ type: "paragraph", content: [{ type: "text", text: value }] }],
});
const spanningTable = (cells: number): RichTextNode => ({
  type: "doc",
  content: [
    {
      type: "table",
      content: [
        {
          type: "tableRow",
          content: Array.from({ length: cells }, (_, index) => cell(String(index), { rowspan: 2 })),
        },
        { type: "tableRow", content: [cell("last", {})] },
      ],
    },
  ],
});

const links = "[a](x)".repeat(600);
const math = "{a}".repeat(500);
const smallTable = spanningTable(1000);
const largeTable = spanningTable(16_000);
const contiguous = Uint8Array.from({ length: 12_000 }, (_, index) => index & 0xff);
const oneByteParts = Array.from(contiguous, (byte) => Uint8Array.of(byte));
const whitespace = [new Uint8Array(128 * 1024).fill(0x20)];
const signatureHex = new TextEncoder().encode(
  Array.from({ length: 16_384 }, (_, index) =>
    ((index * 37) % 256).toString(16).padStart(2, "0"),
  ).join("") + "0".repeat(32_768),
);
const escapedDataUrl = new URL(`data:application/octet-stream,${"%41%0A".repeat(16_384)}`);
const lit = (column: number, row: number) => (column * 7 + row * 13) % 5 < 3;

const cases: Record<string, () => unknown> = {
  "markdown 600 links": () => markdown.parseMarkdown(links),
  "markdown 500 math groups": () => markdown.inlineMathText(math),
  "richText 1000 rowspan cells": () => Effect.runSync(richText.richText(smallTable)),
  "richText 16000 rowspan cells": () => Effect.runSync(richText.richText(largeTable)),
  "partsHavePrefix 12000 parts": () =>
    evidence.partsHavePrefix(oneByteParts, contiguous.byteLength, [contiguous], 12_000),
  "hasNonWhitespaceFrom 128 KiB": () => evidence.hasNonWhitespaceFrom(whitespace, 0),
  "decodeSignatureContents 64 KiB": () =>
    Effect.runSync(contents.decodeSignatureContents(signatureHex)),
  "data URL 64 KiB escaped": () => Effect.runSync(sources.loadBytes(escapedDataUrl)),
  "PixelGrid 128x128": () =>
    patterns.PixelGrid({ columns: 128, rows: 128, pitch: 2, color: "#000", lit }),
  "noiseProfile 4096": () => patterns.noiseProfile({ count: 4096, levels: 8, seed: 3 }),
};

const measure = (run: () => unknown, repetitions: number) => {
  const started = performance.now();
  for (const _repetition of Array.from({ length: repetitions })) run();
  return (performance.now() - started) / repetitions;
};

const results = Object.fromEntries(
  Object.entries(cases)
    .filter(([name]) => only === undefined || name === only)
    .map(([name, run]) => {
      const repetitions = name.includes("16000") ? 20 : 200;
      measure(run, Math.min(repetitions, 50));
      const samples = Array.from({ length: 7 }, () => measure(run, repetitions)).sort(
        (left, right) => left - right,
      );
      return [name, Number((samples[3] ?? 0).toFixed(4))];
    }),
);

console.log(JSON.stringify(results));
