import { Cursor, lowerBound } from "./cursor.js";
import { LinkUri, PageSchema, ComposeOptionsSchema } from "./composition/schemas.js";
import { withFonts } from "./fonts.js";
import { observeCompose } from "./events.js";
import { absurd, Effect, Result, Schema } from "effect";
import {
  Document,
  Page,
  composeWithRuntime,
  ComposeRuntime,
  Diagram,
  Drawing,
  HardBreak,
  Heading,
  Image,
  InlineLink,
  isSupportedDiagram,
  Link,
  List,
  MathFormula,
  Paragraph,
  PathShape,
  RectShape,
  Row,
  Rule,
  Span,
  Stack,
  Table,
  Text,
} from "./compose.js";
import type { ComposeNode, Inline, Style, TextStyle } from "./compose.js";
import { ComposeError, composeLimits } from "./composition/config.js";
import { readableImage } from "./composition/images.js";
import { uniqueHeading } from "./composition/headings.js";
import { imageLabel, InlineImages, resolveImageBatch } from "./composition/sources.js";
import type { ImageBatchResolver } from "./composition/sources.js";
import * as Traced from "./tracing.js";

const InlineLeaf = Schema.Union([
  Schema.Struct({ kind: Schema.Literals(["text", "code", "math"]), value: Schema.String }),
  Schema.Struct({ kind: Schema.Literals(["softBreak", "hardBreak"]) }),
  Schema.Struct({
    kind: Schema.Literal("image"),
    src: Schema.String,
    alt: Schema.String,
    title: Schema.optional(Schema.String),
  }),
]);
const SpanFields = { kind: Schema.Literals(["emphasis", "strong", "strikethrough"]) };
const LinkFields = {
  kind: Schema.Literal("link"),
  href: Schema.String,
  title: Schema.optional(Schema.String),
};
export type MarkdownInline =
  | typeof InlineLeaf.Type
  | (Schema.Struct.Type<typeof SpanFields> & { readonly children: readonly MarkdownInline[] })
  | (Schema.Struct.Type<typeof LinkFields> & { readonly children: readonly MarkdownInline[] });
const Inlines = Schema.Array(Schema.suspend((): Schema.Codec<MarkdownInline> => MarkdownInline));
export const MarkdownInline: Schema.Codec<MarkdownInline> = Schema.Union([
  InlineLeaf,
  Schema.Struct({ ...SpanFields, children: Inlines }),
  Schema.Struct({ ...LinkFields, children: Inlines }),
]);

export const MarkdownAlignment = Schema.Literals(["none", "left", "center", "right"]);
export type MarkdownAlignment = typeof MarkdownAlignment.Type;
const BlockLeaf = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("heading"),
    level: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 6 })),
    children: Inlines,
  }),
  Schema.Struct({ kind: Schema.Literal("paragraph"), children: Inlines }),
  Schema.Struct({
    kind: Schema.Literal("code"),
    language: Schema.optional(Schema.String),
    value: Schema.String,
  }),
  Schema.Struct({ kind: Schema.Literals(["math", "diagram"]), value: Schema.NonEmptyString }),
  Schema.Struct({ kind: Schema.Literal("thematicBreak") }),
  Schema.Struct({
    kind: Schema.Literal("table"),
    align: Schema.Array(MarkdownAlignment),
    header: Schema.Array(Inlines),
    rows: Schema.Array(Schema.Array(Inlines)),
  }),
]);
const QuoteFields = { kind: Schema.Literal("blockquote") };
const ListFields = {
  kind: Schema.Literal("list"),
  ordered: Schema.Boolean,
  start: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 999_999_999 })),
  tight: Schema.Boolean,
};
const ItemFields = { checked: Schema.optional(Schema.Boolean) };
export type MarkdownListItem = Schema.Struct.Type<typeof ItemFields> & {
  readonly children: readonly MarkdownBlock[];
};
export type MarkdownBlock =
  | typeof BlockLeaf.Type
  | (Schema.Struct.Type<typeof QuoteFields> & { readonly children: readonly MarkdownBlock[] })
  | (Schema.Struct.Type<typeof ListFields> & { readonly items: readonly MarkdownListItem[] });
const Blocks = Schema.Array(Schema.suspend((): Schema.Codec<MarkdownBlock> => MarkdownBlock));
export const MarkdownListItem: Schema.Codec<MarkdownListItem> = Schema.Struct({
  ...ItemFields,
  children: Blocks,
});
export const MarkdownBlock: Schema.Codec<MarkdownBlock> = Schema.Union([
  BlockLeaf,
  Schema.Struct({ ...QuoteFields, children: Blocks }),
  Schema.Struct({ ...ListFields, items: Schema.Array(MarkdownListItem) }),
]);
export const MarkdownDocumentSchema = Schema.Struct({ children: Blocks });
export type MarkdownDocument = typeof MarkdownDocumentSchema.Type;

export const MarkdownMissingImage = Schema.Literals(["error", "alt", "skip"]);
export type MarkdownMissingImage = typeof MarkdownMissingImage.Type;
export const MarkdownInvalidDiagram = Schema.Literals(["error", "codeBlock"]);
export type MarkdownInvalidDiagram = typeof MarkdownInvalidDiagram.Type;
export type MarkdownImageResolver = (src: string) => Uint8Array | undefined;

export const MarkdownComposeOptionsSchema = Schema.Struct({
  images: Schema.optional(Schema.Record(Schema.String, Schema.Uint8Array)),
  resolveImage: Schema.optional(
    Schema.declare((value): value is MarkdownImageResolver => typeof value === "function"),
  ),
  onMissingImage: Schema.optional(MarkdownMissingImage),
  onInvalidDiagram: Schema.optional(MarkdownInvalidDiagram),
});
export type MarkdownComposeOptions = typeof MarkdownComposeOptionsSchema.Type;

type RawItem = { readonly checked: boolean | undefined; readonly children: readonly RawBlock[] };
type RawBlock =
  | { readonly kind: "heading"; readonly level: number; readonly text: string }
  | { readonly kind: "paragraph"; readonly text: string }
  | { readonly kind: "code"; readonly language: string; readonly value: string }
  | { readonly kind: "math" | "diagram"; readonly value: string }
  | { readonly kind: "thematicBreak" }
  | {
      readonly kind: "table";
      readonly align: readonly MarkdownAlignment[];
      readonly header: readonly string[];
      readonly rows: readonly (readonly string[])[];
    }
  | { readonly kind: "blockquote"; readonly children: readonly RawBlock[] }
  | {
      readonly kind: "list";
      readonly ordered: boolean;
      readonly start: number;
      readonly tight: boolean;
      readonly items: readonly RawItem[];
    };
type Reference = { readonly href: string; readonly title: string | undefined };

class Parsing {
  readonly references = new Map<string, Reference>();
  readonly cells = new Cursor();
  #failure: string | undefined;

  get failure(): string | undefined {
    return this.#failure;
  }

  fits(value: number, limit: number, reason: string): boolean {
    if (value > limit) this.#failure ??= reason;
    return value <= limit;
  }

  nests(depth: number): boolean {
    const limit = composeLimits.depth;
    return this.fits(depth, limit, `Markdown must not nest more than ${limit} levels`);
  }
}

const ATX = /^ {0,3}(#{1,6})(?=[ \t]|$)(.*)$/;
const THEMATIC = /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/;
const FENCE = /^( {0,3})(`{3,}(?!`)|~{3,}(?!~))(.*)$/;
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
const SETEXT = /^ {0,3}(=+|-+)[ \t]*$/;
const QUOTE = /^ {0,3}> ?/;
const DISPLAY_MATH = /^ {0,3}\$\$/;
const BULLET = /^( {0,3})([-+*])(?=[ \t]|$)/;
const ORDERED = /^( {0,3})(\d{1,9})([.)])(?=[ \t]|$)/;
const TASK = /^\[([ xX])\](?:[ \t]+|$)/;
const DELIMITERS = /^(?! {4,}\|)[-:| \t]*$/;
const DELIMITER = /^:?-+:?$/;
const DEFINITION =
  /^ {0,3}\[((?:[^\\[\]]|\\.){1,999})\]:[ \t]*(?:<([^<>\n]*)>|(\S+))(?:[ \t]+(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|\(((?:[^()\\]|\\.)*)\)))?[ \t]*$/;
const ESCAPABLE = /\\([!-/:-@[-`{-~])/g;
const ENTITY = /&(?:#[xX]([0-9a-fA-F]{1,6})|#(\d{1,7})|([A-Za-z][A-Za-z0-9]{1,31}));/g;
const NAMED: Readonly<Record<string, string>> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  copy: "©",
  reg: "®",
  trade: "™",
  hellip: "…",
  mdash: "—",
  ndash: "–",
  laquo: "«",
  raquo: "»",
  ordm: "º",
  ordf: "ª",
  deg: "°",
  middot: "·",
  sect: "§",
  euro: "€",
};

const at = (lines: readonly string[], index: number) => lines[index] ?? "";
const blank = (line: string) => /^[ \t]*$/.test(line);
const indentOf = (line: string) => /^ */.exec(line)?.[0].length ?? 0;

const advanceColumn = (column: number, gap: string) =>
  gap.includes("\t")
    ? gap
        .split("")
        .reduce(
          (current, character) => (character === "\t" ? current + 4 - (current % 4) : current + 1),
          column,
        )
    : column + gap.length;

const expandTabs = (line: string) => {
  const lead = /^[ \t]*/.exec(line)?.[0] ?? "";
  if (!lead.includes("\t")) return line;
  return " ".repeat(advanceColumn(0, lead)) + line.slice(lead.length);
};

const decodeEntities = (text: string) =>
  text.replace(ENTITY, (match, hex?: string, decimal?: string, name?: string) => {
    const code =
      hex === undefined ? (decimal === undefined ? undefined : Number(decimal)) : parseInt(hex, 16);
    if (code !== undefined) {
      return code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff)
        ? String.fromCodePoint(code)
        : "�";
    }
    return (name === undefined ? undefined : NAMED[name]) ?? match;
  });

const unescape = (text: string) => decodeEntities(text.replace(ESCAPABLE, "$1"));
const normalizeLabel = (label: string) => label.trim().replace(/\s+/g, " ").toLowerCase();

const fence = (line: string) => {
  const match = FENCE.exec(line);
  if (match === null) return undefined;
  const marker = match[2] ?? "";
  const info = (match[3] ?? "").trim();
  if (marker.startsWith("`") && info.includes("`")) return undefined;
  return { indent: (match[1] ?? "").length, marker, info: unescape(info) };
};

const listMarker = (line: string) => {
  const bullet = BULLET.exec(line);
  const ordered = bullet === null ? ORDERED.exec(line) : null;
  const match = bullet ?? ordered;
  if (match === null) return undefined;
  const prefix = match[0];
  const rest = line.slice(prefix.length);
  const gap = /^[ \t]*/.exec(rest)?.[0] ?? "";
  const column = advanceColumn(prefix.length, gap);
  const spaces = column - prefix.length;
  const content = rest.slice(gap.length);
  const empty = blank(content);
  const width = empty || spaces > 4 ? prefix.length + 1 : column;
  return {
    ordered: ordered !== null,
    symbol: bullet === null ? (ordered?.[3] ?? ".") : (bullet[2] ?? "-"),
    start: ordered === null ? 1 : Number(ordered[2]),
    width,
    empty,
    content: empty ? "" : spaces > 4 ? " ".repeat(spaces - 1) + content : content,
  };
};

const interrupts = (line: string) => {
  if (ATX.test(line) || THEMATIC.test(line) || QUOTE.test(line) || DISPLAY_MATH.test(line)) {
    return true;
  }
  if (fence(line) !== undefined) return true;
  const marker = listMarker(line);
  return marker !== undefined && !marker.empty && (!marker.ordered || marker.start === 1);
};

const splitRow = (line: string): string[] => {
  const trimmed = line.trim();
  const opened = trimmed.startsWith("|") ? trimmed.slice(1) : trimmed;
  const text = opened.endsWith("|") && !opened.endsWith("\\|") ? opened.slice(0, -1) : opened;
  return text.split(/(?<!\\)\|/).map((cell) => cell.replaceAll("\\|", "|").trim());
};

const alignment = (cell: string): MarkdownAlignment => {
  const left = cell.startsWith(":");
  const right = cell.endsWith(":");
  return left && right ? "center" : right ? "right" : left ? "left" : "none";
};

class LineCursor {
  #index = 0;
  constructor(readonly lines: readonly string[]) {}
  get index() {
    return this.#index;
  }
  get done() {
    return this.#index >= this.lines.length;
  }
  peek(offset = 0) {
    return at(this.lines, this.#index + offset);
  }
  advance(count = 1) {
    this.#index += count;
  }
}

const indentedCode = (cursor: LineCursor): RawBlock => {
  const body: string[] = [];
  while (!cursor.done) {
    const next = cursor.peek();
    if (blank(next)) body.push(next.slice(Math.min(4, indentOf(next))));
    else if (indentOf(next) >= 4) body.push(next.slice(4));
    else break;
    cursor.advance();
  }
  while (body.length > 0 && blank(at(body, body.length - 1))) body.pop();
  return { kind: "code", language: "", value: body.join("\n") };
};

const fencedCode = (
  cursor: LineCursor,
  opening: { readonly indent: number; readonly marker: string; readonly info: string },
): RawBlock => {
  cursor.advance();
  const body: string[] = [];
  while (!cursor.done) {
    const next = cursor.peek();
    const close = FENCE_CLOSE.exec(next)?.[1];
    cursor.advance();
    if (
      close !== undefined &&
      close.charAt(0) === opening.marker.charAt(0) &&
      close.length >= opening.marker.length
    ) {
      break;
    }
    body.push(next.slice(Math.min(opening.indent, indentOf(next))));
  }
  const language = opening.info.split(/[ \t]/)[0] ?? "";
  const value = body.join("\n");
  const kind = language.toLowerCase();
  return (kind === "mermaid" || kind === "math") && value.trim() !== ""
    ? { kind: kind === "mermaid" ? "diagram" : "math", value: value.trim() }
    : { kind: "code", language, value };
};

const displayMath = (cursor: LineCursor): RawBlock | undefined => {
  const first = cursor.peek().trim().slice(2);
  const body: string[] = [];
  cursor.advance();
  if (first.length >= 2 && first.endsWith("$$")) {
    body.push(first.slice(0, -2));
  } else {
    body.push(first);
    while (!cursor.done) {
      const next = cursor.peek().trim();
      cursor.advance();
      if (next.endsWith("$$")) {
        body.push(next.slice(0, -2));
        break;
      }
      body.push(next);
    }
  }
  const value = body.join("\n").trim();
  return value === "" ? undefined : { kind: "math", value };
};

const blockquote = (cursor: LineCursor, parsing: Parsing, depth: number): RawBlock => {
  const inner: string[] = [];
  while (!cursor.done) {
    const next = cursor.peek();
    const quote = QUOTE.exec(next);
    if (quote !== null) {
      inner.push(expandTabs(next.slice(quote[0].length)));
    } else if (
      !blank(next) &&
      inner.length > 0 &&
      !blank(at(inner, inner.length - 1)) &&
      !interrupts(next)
    ) {
      inner.push(next);
    } else {
      break;
    }
    cursor.advance();
  }
  return { kind: "blockquote", children: parseBlocks(inner, parsing, depth + 1) };
};

type ListMarker = NonNullable<ReturnType<typeof listMarker>>;

const listItem = (
  cursor: LineCursor,
  first: ListMarker,
  marker: ListMarker,
  parsing: Parsing,
  depth: number,
): { readonly item: RawItem; readonly loose: boolean } => {
  const start = cursor.index;
  const body = [marker.content];
  cursor.advance();
  while (!cursor.done) {
    const next = cursor.peek();
    if (blank(next)) {
      if (marker.empty && body.length === 1) break;
      body.push("");
    } else if (indentOf(next) >= marker.width) {
      body.push(expandTabs(next.slice(marker.width)));
    } else if (
      !blank(cursor.peek(-1)) &&
      listMarker(next) === undefined &&
      !interrupts(next) &&
      !blank(at(body, body.length - 1))
    ) {
      body.push(next.trimStart());
    } else {
      break;
    }
    cursor.advance();
  }
  const separated = cursor.lines
    .slice(start + 1, cursor.index)
    .some(
      (line, offset) =>
        !blank(line) && indentOf(line) === marker.width && blank(at(cursor.lines, start + offset)),
    );
  const trailing = blank(cursor.peek(-1)) && listMarker(cursor.peek())?.symbol === first.symbol;
  while (body.length > 1 && blank(at(body, body.length - 1))) body.pop();
  const task = TASK.exec(at(body, 0));
  if (task !== null) body[0] = at(body, 0).slice(task[0].length);
  return {
    item: {
      checked: task === null ? undefined : task[1] !== " ",
      children: parseBlocks(body, parsing, depth + 1),
    },
    loose: separated || trailing,
  };
};

const list = (cursor: LineCursor, first: ListMarker, parsing: Parsing, depth: number): RawBlock => {
  const items: { readonly item: RawItem; readonly loose: boolean }[] = [];
  while (!cursor.done) {
    const marker = listMarker(cursor.peek());
    if (
      marker === undefined ||
      marker.ordered !== first.ordered ||
      marker.symbol !== first.symbol
    ) {
      break;
    }
    items.push(listItem(cursor, first, marker, parsing, depth));
  }
  return {
    kind: "list",
    ordered: first.ordered,
    start: first.start,
    tight: !items.some((entry) => entry.loose),
    items: items.map((entry) => entry.item),
  };
};

const maxCells = 500_000;

const table = (cursor: LineCursor, parsing: Parsing): RawBlock | undefined => {
  const line = cursor.peek();
  const next = cursor.peek(1);
  if (!line.includes("|") || !next.includes("|") || !DELIMITERS.test(next)) return undefined;
  const header = splitRow(line);
  const delimiters = splitRow(next);
  if (header.length !== delimiters.length || !delimiters.every((cell) => DELIMITER.test(cell)))
    return undefined;
  const rows: string[][] = [];
  cursor.advance(2);
  while (!cursor.done) {
    const row = cursor.peek();
    if (blank(row) || interrupts(row)) break;
    rows.push(splitRow(row));
    cursor.advance();
  }
  const { cells } = parsing;
  cells.advance(header.length * (rows.length + 1));
  if (!parsing.fits(cells.position, maxCells, `Markdown tables must not exceed ${maxCells} cells`))
    return { kind: "thematicBreak" };
  return { kind: "table", align: delimiters.map(alignment), header, rows };
};

const paragraphLines = (cursor: LineCursor, body: string[]): number => {
  while (!cursor.done) {
    const following = cursor.peek();
    if (blank(following)) return 0;
    const setext = SETEXT.exec(following);
    if (setext !== null) {
      cursor.advance();
      return setext[1]?.startsWith("=") === true ? 1 : 2;
    }
    if (interrupts(following)) return 0;
    body.push(following.trimStart());
    cursor.advance();
  }
  return 0;
};

const paragraph = (cursor: LineCursor, parsing: Parsing): RawBlock | undefined => {
  const body = [cursor.peek().trimStart()];
  cursor.advance();
  const level = paragraphLines(cursor, body);
  const first = new Cursor();
  while (first.position < body.length) {
    const definition = DEFINITION.exec(at(body, first.position));
    if (definition === null) break;
    const label = normalizeLabel(definition[1] ?? "");
    const title = definition[4] ?? definition[5] ?? definition[6];
    if (label !== "" && !parsing.references.has(label)) {
      parsing.references.set(label, {
        href: unescape(definition[2] ?? definition[3] ?? ""),
        title: title === undefined ? undefined : unescape(title),
      });
    }
    first.advance();
  }
  const text = body.slice(first.position).join("\n").trimEnd();
  if (text === "") return undefined;
  return level === 0 ? { kind: "paragraph", text } : { kind: "heading", level, text };
};

const trailStart = (text: string, characters: string) => {
  const cursor = new Cursor(text.length);
  while (cursor.position > 0 && characters.includes(text.charAt(cursor.position - 1)))
    cursor.advance(-1);
  return cursor.position;
};

const headingText = (text: string) => {
  const line = text.slice(0, trailStart(text, " \t"));
  const hashes = trailStart(line, "#");
  return (/[^ \t]/.test(line.charAt(hashes - 1)) ? line : line.slice(0, hashes)).trim();
};

const parseBlock = (cursor: LineCursor, parsing: Parsing, depth: number): RawBlock | undefined => {
  const line = cursor.peek();
  if (blank(line)) {
    cursor.advance();
    return undefined;
  }
  if (indentOf(line) >= 4) return indentedCode(cursor);
  const opening = fence(line);
  if (opening !== undefined) return fencedCode(cursor, opening);
  if (DISPLAY_MATH.test(line)) return displayMath(cursor);
  const heading = ATX.exec(line);
  if (heading !== null) {
    cursor.advance();
    return {
      kind: "heading",
      level: (heading[1] ?? "#").length,
      text: headingText(heading[2] ?? ""),
    };
  }
  if (THEMATIC.test(line)) {
    cursor.advance();
    return { kind: "thematicBreak" };
  }
  if (QUOTE.test(line)) return blockquote(cursor, parsing, depth);
  const first = listMarker(line);
  if (first !== undefined) return list(cursor, first, parsing, depth);
  return table(cursor, parsing) ?? paragraph(cursor, parsing);
};

const parseBlocks = (lines: readonly string[], parsing: Parsing, depth = 0): RawBlock[] => {
  if (!parsing.nests(depth)) return [];
  const cursor = new LineCursor(lines);
  const blocks: RawBlock[] = [];
  while (!cursor.done) {
    const block = parseBlock(cursor, parsing, depth);
    if (block !== undefined) blocks.push(block);
  }
  return blocks;
};

type Delimiter = {
  readonly type: "delimiter";
  readonly character: "*" | "_" | "~";
  readonly length: number;
  readonly open: boolean;
  readonly close: boolean;
  count: number;
};
type Token =
  | { readonly type: "text"; readonly value: string }
  | { readonly type: "node"; readonly node: MarkdownInline; readonly depth: number }
  | Delimiter;
type Bracket = { readonly index: number; readonly start: number; readonly image: boolean };

const whitespace = (character: string) => character === "" || /\s/u.test(character);
const punctuation = (character: string) => /[\p{P}\p{S}]/u.test(character);

class TextBuffer {
  #text = "";

  get text(): string {
    return this.#text;
  }

  append(value: string): void {
    this.#text += value;
  }

  replace(value: string): void {
    this.#text = value;
  }

  take(): string {
    const value = this.#text;
    this.#text = "";
    return value;
  }
}

const toInlines = (tokens: readonly Token[]): MarkdownInline[] => {
  const nodes: MarkdownInline[] = [];
  const text = new TextBuffer();
  for (const token of tokens) {
    if (token.type === "node") {
      if (text.text !== "") nodes.push({ kind: "text", value: text.take() });
      nodes.push(token.node);
    } else {
      text.append(token.type === "text" ? token.value : token.character.repeat(token.count));
    }
  }
  if (text.text !== "") nodes.push({ kind: "text", value: text.text });
  return nodes;
};

const matches = (opener: Delimiter, closer: Delimiter) =>
  opener.character === "~"
    ? opener.count === closer.count
    : !(
        (opener.close || closer.open) &&
        (opener.length + closer.length) % 3 === 0 &&
        !(opener.length % 3 === 0 && closer.length % 3 === 0)
      );

const opens = (candidate: Token | undefined, closer: Delimiter) =>
  candidate?.type === "delimiter" &&
  candidate.character === closer.character &&
  candidate.open &&
  candidate.count > 0 &&
  matches(candidate, closer);

const nested = (tokens: readonly Token[], parsing: Parsing) => {
  const depth = tokens.reduce(
    (deepest, token) => (token.type === "node" ? Math.max(deepest, token.depth) : deepest),
    0,
  );
  return { depth: depth + 1, children: parsing.nests(depth + 1) ? toInlines(tokens) : [] };
};

const closeEmphasis = (
  stack: Token[],
  closer: Delimiter,
  bottoms: Map<string, number>,
  parsing: Parsing,
) => {
  while (closer.count > 0) {
    const top = stack.length - 1;
    const key = `${closer.character}${closer.open ? 1 : 0}${closer.length % 3}`;
    const bottom = bottoms.get(key) ?? -1;
    const scan = new Cursor(top - 1);
    while (scan.position > bottom && !opens(stack[scan.position], closer)) scan.advance(-1);
    const index = scan.position;
    const opener = index > bottom ? stack[index] : undefined;
    if (opener?.type !== "delimiter") {
      bottoms.set(key, top - 1);
      return;
    }
    const used =
      closer.character === "~" ? closer.count : opener.count >= 2 && closer.count >= 2 ? 2 : 1;
    const { children, depth } = nested(stack.splice(index + 1, top - index - 1), parsing);
    const kind = closer.character === "~" ? "strikethrough" : used === 2 ? "strong" : "emphasis";
    stack.splice(index + 1, 0, { type: "node", node: { kind, children }, depth });
    opener.count -= used;
    closer.count -= used;
    for (const [name, value] of bottoms) if (value > index) bottoms.set(name, index);
    if (opener.count === 0) stack.splice(index, 1);
  }
  stack.pop();
};

const resolveEmphasis = (tokens: readonly Token[], parsing: Parsing): readonly Token[] => {
  if (!tokens.some((token) => token.type === "delimiter")) return tokens;
  const bottoms = new Map<string, number>();
  const stack: Token[] = [];
  for (const token of tokens) {
    stack.push(token);
    if (token.type === "delimiter" && token.close && token.count > 0) {
      closeEmphasis(stack, token, bottoms, parsing);
    }
  }
  return stack;
};

const AUTOLINK = /<([A-Za-z][A-Za-z0-9+.-]{1,31}:[^\s<>]*)>/y;
const EMAIL =
  /<([A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*)>/y;
const BARE_LINK = /(?:https?:\/\/|www\.)/y;
const UNSPACED = /[^\s<]*/y;
const ENTITY_AT = /&(?:#[xX][0-9a-fA-F]{1,6}|#\d{1,7}|[A-Za-z][A-Za-z0-9]{1,31});/y;
const CURRENCY = /[-+]?\d/y;
const REFERENCE = /\[((?:[^\\[\]]|\\.){0,999})\]/y;

const matchAt = (pattern: RegExp, text: string, position: number) => {
  pattern.lastIndex = position;
  return pattern.exec(text);
};

const runEnd = (text: string, from: number, character: string) => {
  const cursor = new Cursor(from);
  while (text.charAt(cursor.position) === character) cursor.advance();
  return cursor.position;
};

const AUTOLINK_TRAIL = "?!.,:*_~'\"";

class BareLinks {
  readonly #from = new Cursor();
  readonly #excess = new Cursor();
  #run: { readonly end: number; readonly trimmed: number; readonly cuts: ReadonlyArray<number> } = {
    end: 0,
    trimmed: 0,
    cuts: [],
  };

  constructor(readonly text: string) {}

  at(position: number): string {
    if (matchAt(BARE_LINK, this.text, position) === null) return "";
    if (position >= this.#run.end) this.#scan(position);
    this.#discount(position);
    const { trimmed, cuts } = this.#run;
    const removed = Math.min(this.#excess.position, cuts.length);
    const end = removed <= 0 ? trimmed : (cuts[cuts.length - removed] ?? trimmed);
    return this.text.slice(position, end);
  }

  #scan(position: number) {
    const run = matchAt(UNSPACED, this.text, position)?.[0] ?? "";
    const link = run.slice(0, trailStart(run, AUTOLINK_TRAIL));
    const tail = trailStart(link, `)${AUTOLINK_TRAIL}`);
    this.#run = {
      end: position + run.length,
      trimmed: position + link.length,
      cuts: Array.from(
        link.slice(tail).matchAll(/\)/g),
        ({ index }) => position + trailStart(link.slice(0, tail + index), AUTOLINK_TRAIL),
      ),
    };
    this.#from.moveTo(position);
    this.#excess.moveTo(link.split(")").length - link.split("(").length);
  }

  #discount(position: number) {
    while (this.#from.position < position) {
      const character = this.text.charAt(this.#from.position);
      if (character === ")") this.#excess.advance(-1);
      if (character === "(") this.#excess.advance();
      this.#from.advance();
    }
  }
}

class TextCursor {
  #position: number;
  constructor(
    readonly text: string,
    position = 0,
  ) {
    this.#position = position;
  }
  get position() {
    return this.#position;
  }
  get done() {
    return this.#position >= this.text.length;
  }
  char(offset = 0) {
    return this.text.charAt(this.#position + offset);
  }
  advance(count = 1) {
    this.#position += count;
  }
  seek(position: number) {
    this.#position = position;
  }
  skip(pattern: RegExp) {
    while (!this.done && pattern.test(this.char())) this.#position++;
  }
}

const SPACING = /[ \t\n]/;

const destination = (text: string, start: number, closers: Closers) => {
  if (text.charAt(start) !== "(") return undefined;
  const from = closers.gap(start + 1);
  const angle = text.charAt(from) === "<";
  const end = angle ? closers.next(">", from) : closers.destination(from);
  if (end < 0) return undefined;
  const href = text.slice(angle ? from + 1 : from, end);
  if (angle && /[<\n]/.test(href)) return undefined;
  const after = angle ? end + 1 : end;
  const open = closers.gap(after);
  const quote = text.charAt(open);
  const quoted = open > after && (quote === '"' || quote === "'" || quote === "(");
  const close = quoted ? closers.next(quote === "(" ? ")" : quote, open + 1) : open;
  if (close < 0) return undefined;
  const last = quoted ? closers.gap(close + 1) : open;
  return text.charAt(last) === ")"
    ? {
        href: unescape(href),
        title: quoted ? unescape(text.slice(open + 1, close)) : undefined,
        end: last + 1,
      }
    : undefined;
};

const plain = (nodes: readonly MarkdownInline[]): string =>
  nodes
    .map((node) => {
      switch (node.kind) {
        case "text":
        case "code":
          return node.value;
        case "math":
          return inlineMathText(node.value);
        case "softBreak":
        case "hardBreak":
          return " ";
        case "image":
          return node.alt;
        case "emphasis":
        case "strong":
        case "strikethrough":
        case "link":
          return plain(node.children);
      }
    })
    .join("");

const titled = (title: string | undefined) => (title === undefined ? {} : { title });

const PLAIN_DESTINATION = /[^\\()\s\0-\x20]*/y;
const DESTINATION_STOP = /\\[^]|[()]|[\0-\x20]|\s/g;

const CLOSER = {
  $: /(?<![\\\s])\$(?!\d)/g,
  $$: /(?<![\\\s])\$(?=\$)/g,
  ">": />/g,
  '"': /\\[^]|"/g,
  "'": /\\[^]|'/g,
  ")": /\\[^]|\)/g,
  "`": /`+/g,
} as const;

class Closers {
  readonly #positions = new Map<string, Map<string, number[]>>();
  readonly #gaps = new Map<number, number>();
  readonly #destinations = new Map<number, number>();
  readonly #scanned = new Cursor(-1);

  constructor(readonly text: string) {}

  next(kind: keyof typeof CLOSER, from: number, closer: string = kind): number {
    const positions = (this.#positions.get(kind) ?? this.#index(kind)).get(closer) ?? [];
    return positions[lowerBound(positions, (position) => position < from)] ?? -1;
  }

  gap(from: number): number {
    if (!SPACING.test(this.text.charAt(from))) return from;
    const known = this.#gaps.get(from);
    if (known !== undefined) return known;
    const cursor = new TextCursor(this.text, from);
    cursor.skip(SPACING);
    this.#gaps.set(from, cursor.position);
    return cursor.position;
  }

  destination(from: number): number {
    const end = from + (matchAt(PLAIN_DESTINATION, this.text, from)?.[0].length ?? 0);
    if (!"(\\".includes(this.text.charAt(end)) || end === this.text.length) return end;
    if (from > this.#scanned.position) this.#scanDestinations(from);
    return this.#destinations.get(from) ?? -1;
  }

  #index(kind: keyof typeof CLOSER) {
    const closers = new Map<string, number[]>();
    this.#positions.set(kind, closers);
    for (const { index, 0: found } of this.text.matchAll(CLOSER[kind])) {
      if (found.startsWith("\\")) continue;
      const key = kind === "`" ? found : kind;
      const positions = closers.get(key);
      if (positions === undefined) closers.set(key, [index]);
      else positions.push(index);
    }
    return closers;
  }

  #scanDestinations(from: number) {
    const open = [from];
    const close = (end: number) => {
      const start = open.pop();
      if (start !== undefined) this.#destinations.set(start, end);
    };
    this.#scanned.moveTo(this.text.length);
    DESTINATION_STOP.lastIndex = from;
    for (const { index, 0: stop } of this.text.matchAll(DESTINATION_STOP)) {
      if (stop === "(") open.push(index + 1);
      else if (stop === ")") close(index);
      else if (stop.length === 1) {
        this.#scanned.moveTo(index);
        break;
      }
    }
    close(this.#scanned.position);
  }
}

type LinkTarget = {
  readonly href: string;
  readonly title: string | undefined;
  readonly end: number;
};

const linkTarget = (
  text: string,
  position: number,
  label: string | undefined,
  parsing: Parsing,
  closers: Closers,
): LinkTarget | undefined => {
  const inline = destination(text, position + 1, closers);
  if (inline !== undefined) return inline;
  const { references } = parsing;
  if (references.size === 0) return undefined;
  const reference = matchAt(REFERENCE, text, position + 1);
  const name = reference?.[1] || label;
  const found = name === undefined ? undefined : references.get(normalizeLabel(name));
  return found === undefined
    ? undefined
    : { ...found, end: position + 1 + (reference === null ? 0 : reference[0].length) };
};

const MARKED = /[\\`$![\]<*_~\n&]|https?:\/\/|www\./;
const PLAIN_RUN = /[^\\`$![\]<*_~\n&hw]+/y;
const PLAIN_STOPS = new Set("\\`$![]<*_~\n&hw");

const parseInlines = (text: string, parsing: Parsing): MarkdownInline[] => {
  if (!MARKED.test(text)) return text === "" ? [] : [{ kind: "text", value: text }];
  const tokens: Token[] = [];
  const brackets: Bracket[] = [];
  const buffer = new TextBuffer();
  const cursor = new TextCursor(text);
  const closers = new Closers(text);
  const bareLinks = new BareLinks(text);
  const lastBracket = new Cursor(-1);
  const retired = new Cursor();
  const flush = () => {
    if (buffer.text !== "") tokens.push({ type: "text", value: buffer.take() });
  };
  const push = (node: MarkdownInline) => {
    flush();
    tokens.push({ type: "node", node, depth: 0 });
  };
  while (!cursor.done) {
    const position = cursor.position;
    PLAIN_RUN.lastIndex = position;
    const plainRun = PLAIN_STOPS.has(text.charAt(position)) ? undefined : PLAIN_RUN.exec(text)?.[0];
    if (plainRun !== undefined) {
      buffer.append(plainRun);
      cursor.advance(plainRun.length);
      continue;
    }
    const character = cursor.char();
    if (character === "\\") {
      const next = cursor.char(1);
      if (next === "\n") {
        push({ kind: "hardBreak" });
        cursor.advance(2);
        cursor.skip(/ /);
      } else if (/[!-/:-@[-`{-~]/.test(next) && next !== "") {
        buffer.append(next);
        cursor.advance(2);
      } else {
        buffer.append(character);
        cursor.advance();
      }
      continue;
    }
    if (character === "`") {
      const ticks = text.slice(position, runEnd(text, position, "`"));
      const run = ticks.length;
      const from = position + run;
      const near = from + text.slice(from, from + 256).indexOf(ticks);
      const close =
        near >= from && text.charAt(near + run) !== "`" ? near : closers.next("`", from, ticks);
      if (close < 0) {
        buffer.append(ticks);
        cursor.advance(run);
        continue;
      }
      const code = text.slice(from, close).replace(/\n/g, " ");
      const padded = code.startsWith(" ") && code.endsWith(" ") && /[^ ]/.test(code);
      push({ kind: "code", value: padded ? code.slice(1, -1) : code });
      cursor.seek(close + run);
      continue;
    }
    if (character === "$") {
      const display = cursor.char(1) === "$";
      const open = display ? 2 : 1;
      const first = cursor.char(open);
      const currency =
        !display &&
        (/[A-Za-z]/.test(text.charAt(position - 1)) ||
          matchAt(CURRENCY, text, position + 1) !== null);
      const close =
        !currency && !whitespace(first) && first !== "$"
          ? closers.next(display ? "$$" : "$", position + open)
          : -1;
      if (close > position + open) {
        push({ kind: "math", value: text.slice(position + open, close).replace(/\\\$/g, "$") });
        cursor.seek(close + open);
      } else {
        buffer.append("$".repeat(open));
        cursor.advance(open);
      }
      continue;
    }
    if (character === "!" && cursor.char(1) === "[") {
      flush();
      tokens.push({ type: "text", value: "![" });
      brackets.push({ index: tokens.length - 1, start: position + 2, image: true });
      lastBracket.moveTo(position + 1);
      cursor.advance(2);
      continue;
    }
    if (character === "[") {
      flush();
      tokens.push({ type: "text", value: "[" });
      brackets.push({ index: tokens.length - 1, start: position + 1, image: false });
      lastBracket.moveTo(position);
      cursor.advance();
      continue;
    }
    if (character === "]") {
      flush();
      const bracket = brackets.pop();
      retired.moveTo(Math.min(retired.position, brackets.length));
      const label =
        bracket === undefined || lastBracket.position >= bracket.start
          ? undefined
          : text.slice(bracket.start, position);
      const target =
        bracket === undefined ? undefined : linkTarget(text, position, label, parsing, closers);
      lastBracket.moveTo(position);
      if (bracket === undefined || target === undefined) {
        tokens.push({ type: "text", value: "]" });
        cursor.advance();
        continue;
      }
      const { children, depth } = nested(
        resolveEmphasis(tokens.splice(bracket.index + 1), parsing),
        parsing,
      );
      tokens.pop();
      tokens.push({
        type: "node",
        depth,
        node: bracket.image
          ? { kind: "image", src: target.href, alt: plain(children), ...titled(target.title) }
          : { kind: "link", href: target.href, children, ...titled(target.title) },
      });
      if (!bracket.image) {
        for (const opener of brackets.splice(retired.position))
          if (opener.image) brackets.push(opener);
        retired.moveTo(brackets.length);
      }
      cursor.seek(target.end);
      continue;
    }
    if (character === "<") {
      const uri = matchAt(AUTOLINK, text, position);
      const email = uri === null ? matchAt(EMAIL, text, position) : null;
      const address = uri?.[1] ?? email?.[1];
      if (address !== undefined) {
        push({
          kind: "link",
          href: uri === null ? `mailto:${address}` : address,
          children: [{ kind: "text", value: address }],
        });
        cursor.advance((uri ?? email)?.[0].length ?? 1);
        continue;
      }
    }
    if (character === "*" || character === "_" || character === "~") {
      const length = runEnd(text, position, character) - position;
      if (character === "~" && length > 2) {
        buffer.append(character.repeat(length));
        cursor.advance(length);
        continue;
      }
      const before = position === 0 ? "" : text.charAt(position - 1);
      const after = text.charAt(position + length);
      const left =
        !whitespace(after) && (!punctuation(after) || whitespace(before) || punctuation(before));
      const right =
        !whitespace(before) && (!punctuation(before) || whitespace(after) || punctuation(after));
      flush();
      tokens.push({
        type: "delimiter",
        character,
        length,
        count: length,
        open: character === "_" ? left && (!right || punctuation(before)) : left,
        close: character === "_" ? right && (!left || punctuation(after)) : right,
      });
      cursor.advance(length);
      continue;
    }
    if (character === "\n") {
      const line = buffer.text;
      const end = trailStart(line, " ");
      buffer.replace(line.slice(0, end));
      push({ kind: line.length - end >= 2 ? "hardBreak" : "softBreak" });
      cursor.advance();
      cursor.skip(/ /);
      continue;
    }
    if (character === "&") {
      const entity = matchAt(ENTITY_AT, text, position);
      if (entity !== null) {
        buffer.append(decodeEntities(entity[0]));
        cursor.advance(entity[0].length);
        continue;
      }
    }
    if ((character === "h" || character === "w") && /^$|[\s(*_~]/.test(text.charAt(position - 1))) {
      const link = bareLinks.at(position);
      if (link.length > (link.startsWith("www.") ? 4 : 8) && /[A-Za-z0-9]/.test(link.slice(-1))) {
        push({
          kind: "link",
          href: link.startsWith("www.") ? `http://${link}` : link,
          children: [{ kind: "text", value: link }],
        });
        cursor.advance(link.length);
        continue;
      }
    }
    buffer.append(character);
    cursor.advance();
  }
  flush();
  return toInlines(resolveEmphasis(tokens, parsing));
};

const resolveBlock = (block: RawBlock, parsing: Parsing): MarkdownBlock => {
  switch (block.kind) {
    case "heading":
      return {
        kind: "heading",
        level: block.level,
        children: parseInlines(block.text, parsing),
      };
    case "paragraph":
      return { kind: "paragraph", children: parseInlines(block.text, parsing) };
    case "code":
      return block.language === ""
        ? { kind: "code", value: block.value }
        : { kind: "code", language: block.language, value: block.value };
    case "math":
    case "diagram":
    case "thematicBreak":
      return block;
    case "table":
      return {
        kind: "table",
        align: block.align,
        header: block.header.map((cell) => parseInlines(cell, parsing)),
        rows: block.rows.map((row) =>
          block.header.map((_, column) => parseInlines(row[column] ?? "", parsing)),
        ),
      };
    case "blockquote":
      return {
        kind: "blockquote",
        children: block.children.map((child) => resolveBlock(child, parsing)),
      };
    case "list":
      return {
        kind: "list",
        ordered: block.ordered,
        start: block.start,
        tight: block.tight,
        items: block.items.map((item) => ({
          ...(item.checked === undefined ? {} : { checked: item.checked }),
          children: item.children.map((child) => resolveBlock(child, parsing)),
        })),
      };
  }
};

const parseDocument = (source: string): Result.Result<MarkdownDocument, ComposeError> => {
  const lines = source
    .replace(/\r\n?/g, "\n")
    .replaceAll("\u0000", "\ufffd")
    .split("\n")
    .map(expandTabs);
  const parsing = new Parsing();
  const raw = parseBlocks(lines, parsing);
  const children =
    parsing.failure === undefined ? raw.map((block) => resolveBlock(block, parsing)) : [];
  return parsing.failure === undefined
    ? Result.succeed({ children })
    : Result.fail(new ComposeError({ code: "invalidDocument", reason: parsing.failure }));
};

export const parseMarkdown = (source: string): MarkdownDocument =>
  Result.getOrThrow(parseDocument(source));

const isLink = Schema.is(LinkUri);
const MONO = "Plex Mono";
const BODY_SIZE = 11;
const HEADING_SIZES = [22, 17, 14, 12.5, 11.5, 11];

const slug = (title: string) =>
  title
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[^a-z0-9_ -]/g, "")
    .replaceAll(" ", "-")
    .slice(0, 128) || "section";

const MATH_SYMBOLS: Readonly<Record<string, string>> = {
  alpha: "α",
  beta: "β",
  gamma: "γ",
  delta: "δ",
  epsilon: "ε",
  varepsilon: "ε",
  zeta: "ζ",
  eta: "η",
  theta: "θ",
  vartheta: "ϑ",
  iota: "ι",
  kappa: "κ",
  lambda: "λ",
  mu: "μ",
  nu: "ν",
  xi: "ξ",
  omicron: "ο",
  pi: "π",
  rho: "ρ",
  sigma: "σ",
  tau: "τ",
  upsilon: "υ",
  phi: "φ",
  varphi: "ϕ",
  chi: "χ",
  psi: "ψ",
  omega: "ω",
  Gamma: "Γ",
  Delta: "Δ",
  Theta: "Θ",
  Lambda: "Λ",
  Xi: "Ξ",
  Pi: "Π",
  Sigma: "Σ",
  Upsilon: "Υ",
  Phi: "Φ",
  Psi: "Ψ",
  Omega: "Ω",
  sum: "∑",
  int: "∫",
  prod: "∏",
  partial: "∂",
  infty: "∞",
  ldots: "…",
  cdots: "…",
  dots: "…",
  prime: "′",
  quad: " ",
  qquad: " ",
};
const MATH_OPERATORS: Readonly<Record<string, string>> = {
  times: "×",
  cdot: "·",
  div: "÷",
  pm: "±",
  le: "≤",
  leq: "≤",
  ge: "≥",
  geq: "≥",
  ne: "≠",
  neq: "≠",
  approx: "≈",
  to: "→",
  rightarrow: "→",
  leftarrow: "←",
  leftrightarrow: "↔",
};
const MATH_TEXT = new Set(["text", "textrm", "textit", "textbf", "mbox", "operatorname"]);
const MATH_STYLE = new Set(["mathrm", "mathit", "mathbf", "mathsf", "mathtt", "mathcal"]);
const MATH_SIZING = /^(?:left|right|[bB]igg?[lr]?|displaystyle|textstyle|limits|nolimits)$/;
const SUPERSCRIPT = "⁰¹²³⁴⁵⁶⁷⁸⁹";
const SUBSCRIPT = "₀₁₂₃₄₅₆₇₈₉";

type MathScript = "base" | "sup" | "sub";
type MathPiece = { readonly text: string; readonly script: MathScript };
type MathAtom = { readonly text: string; readonly end: number };

class GroupScan {
  #index: number;
  #depth = 1;

  constructor(
    readonly source: string,
    start: number,
  ) {
    this.#index = start + 1;
    while (this.#index < source.length && this.#depth > 0) this.#step();
  }

  get index(): number {
    return this.#index;
  }

  get closed(): boolean {
    return this.#depth === 0;
  }

  #step(): void {
    const code = this.source.charCodeAt(this.#index);
    if (code === 0x5c) this.#index += 1;
    else if (code === 0x7b) this.#depth += 1;
    else if (code === 0x7d) this.#depth -= 1;
    this.#index += 1;
  }
}

const mathGroup = (source: string, start: number): MathAtom => {
  const scan = new GroupScan(source, start);
  return {
    text: source.slice(start + 1, scan.closed ? scan.index - 1 : scan.index),
    end: scan.index,
  };
};

const fractionPart = (text: string) =>
  /^[\p{L}\p{N}.,′]+$/u.test(text) || /^\(.*\)$/.test(text) ? text : `(${text})`;

const SPACES = / */y;
const MATH_DEGREE = /\[[^[\]]*\]/y;

const skipSpaces = (source: string, from: number) => {
  SPACES.lastIndex = from;
  return from + (SPACES.exec(source)?.[0].length ?? 0);
};

const mathArgument = (source: string, from: number, depth: number): MathAtom => {
  const start = skipSpaces(source, from);
  return start >= source.length ? { text: "", end: start } : mathAtom(source, start, depth + 1);
};

const mathAtom = (source: string, start: number, depth: number): MathAtom => {
  if (depth > composeLimits.depth) return { text: source.slice(start), end: source.length };
  const character = source.charAt(start);
  if (character === "{") {
    const group = mathGroup(source, start);
    return { text: mathText(group.text, depth + 1), end: group.end };
  }
  if (character !== "\\") {
    const point = source.codePointAt(start) ?? 0;
    return { text: String.fromCodePoint(point), end: start + (point > 0xffff ? 2 : 1) };
  }
  const name = /^[A-Za-z]+/.exec(source.slice(start + 1))?.[0];
  if (name === undefined) {
    const escaped = source.charAt(start + 1);
    return { text: /[,;:! ]/.test(escaped) ? " " : escaped, end: start + 2 };
  }
  const end = skipSpaces(source, start + 1 + name.length);
  if (MATH_TEXT.has(name) && source.charAt(end) === "{") {
    const group = mathGroup(source, end);
    return { text: group.text, end: group.end };
  }
  if (MATH_STYLE.has(name)) return mathArgument(source, end, depth);
  if (name === "frac" || name === "dfrac" || name === "tfrac") {
    const numerator = mathArgument(source, end, depth);
    const denominator = mathArgument(source, numerator.end, depth);
    return {
      text: `${fractionPart(numerator.text)}/${fractionPart(denominator.text)}`,
      end: denominator.end,
    };
  }
  if (name === "sqrt") {
    const radicand = mathArgument(
      source,
      end + (matchAt(MATH_DEGREE, source, end)?.[0].length ?? 0),
      depth,
    );
    const text = radicand.text;
    return { text: `√${text.length > 1 ? `(${text})` : text}`, end: radicand.end };
  }
  if (MATH_SIZING.test(name)) return { text: "", end };
  const operator = MATH_OPERATORS[name];
  if (operator !== undefined) return { text: ` ${operator} `, end };
  return { text: MATH_SYMBOLS[name] ?? name, end };
};

const scriptDigits = (text: string, script: Exclude<MathScript, "base">) =>
  /^\d+$/.test(text)
    ? text.replace(
        /\d/g,
        (digit) => (script === "sup" ? SUPERSCRIPT : SUBSCRIPT)[Number(digit)] ?? digit,
      )
    : undefined;

const mathPieces = (source: string, depth = 0): MathPiece[] => {
  const pieces: MathPiece[] = [];
  const emit = (text: string, script: MathScript) => {
    if (text === "") return;
    const last = pieces.at(-1);
    if (last?.script === script) pieces[pieces.length - 1] = { text: last.text + text, script };
    else pieces.push({ text, script });
  };
  const cursor = new TextCursor(source);
  while (!cursor.done) {
    const character = cursor.char();
    if ((character === "^" || character === "_") && cursor.position + 1 < source.length) {
      const script = character === "^" ? "sup" : "sub";
      const atom = mathAtom(source, cursor.position + 1, depth);
      const text = atom.text.replace(/\s+/g, "");
      const digits = scriptDigits(text, script);
      if (digits === undefined) emit(text, script);
      else emit(digits, "base");
      cursor.seek(atom.end);
      continue;
    }
    const atom = mathAtom(source, cursor.position, depth);
    emit(atom.text, "base");
    cursor.seek(atom.end);
  }
  const tidy = pieces.map((piece) => ({ ...piece, text: piece.text.replace(/ {2,}/g, " ") }));
  const first = tidy[0];
  if (first?.script === "base") tidy[0] = { ...first, text: first.text.trimStart() };
  const last = tidy.at(-1);
  if (last?.script === "base") tidy[tidy.length - 1] = { ...last, text: last.text.trimEnd() };
  return tidy.filter((piece) => piece.text !== "");
};

const mathText = (latex: string, depth = 0): string =>
  mathPieces(latex, depth)
    .map((piece) =>
      piece.script === "base"
        ? piece.text
        : `${piece.script === "sup" ? "^" : "_"}${piece.text.length > 1 ? `(${piece.text})` : piece.text}`,
    )
    .join("");

export const inlineMathText = (latex: string): string => mathText(latex);

type Part =
  | Inline
  | {
      readonly kind: "image";
      readonly src: string;
      readonly alt: string;
      readonly href: string | undefined;
    };

const linkOf = (href: string, links: Compilation["links"]) => {
  if (!links.has(href))
    links.set(
      href,
      href.startsWith("#") && href.length > 1
        ? `#${slug(href.slice(1))}`
        : isLink(href)
          ? href
          : undefined,
    );
  return links.get(href);
};

const runs = (
  nodes: readonly MarkdownInline[],
  style: TextStyle,
  href: string | undefined,
  size: number,
  links: Compilation["links"],
): Part[] =>
  nodes.flatMap((node): Part[] => {
    const span = (text: string, look: TextStyle) =>
      href === undefined ? Span(text, look) : InlineLink(text, href, look);
    switch (node.kind) {
      case "text":
        return [span(node.value, style)];
      case "code":
        return [span(node.value, { ...style, family: MONO })];
      case "math": {
        const look: TextStyle = { ...style, family: "Plex Serif", fontStyle: "italic" };
        return mathPieces(node.value).map((piece) =>
          span(
            piece.text,
            piece.script === "base"
              ? look
              : {
                  ...look,
                  fontSize: Math.round(size * 70) / 100,
                  baselineShift: Math.round(size * (piece.script === "sup" ? 36 : -14)) / 100,
                },
          ),
        );
      }
      case "softBreak":
        return [span(" ", style)];
      case "hardBreak":
        return [HardBreak()];
      case "image":
        return [{ kind: "image", src: node.src, alt: node.alt, href }];
      case "emphasis":
        return runs(node.children, { ...style, fontStyle: "italic" }, href, size, links);
      case "strong":
        return runs(node.children, { ...style, fontWeight: 700 }, href, size, links);
      case "strikethrough":
        return runs(node.children, { ...style, textDecoration: "lineThrough" }, href, size, links);
      case "link":
        return runs(
          node.children,
          { ...style, color: "accent", textDecoration: "underline" },
          linkOf(node.href, links) ?? href,
          size,
          links,
        );
    }
  });

const INLINE_IMAGE = /^data:image\/(?:png|jpe?g|webp)[;,]/i;

const imageBytes = (source: string, { options, inline }: Compilation) => {
  const found = INLINE_IMAGE.test(source)
    ? inline.decode(source)
    : Result.succeed(options.images?.[source] ?? options.resolveImage?.(source));
  if (Result.isSuccess(found) && found.success !== undefined && readableImage(found.success))
    return Effect.succeed(found.success);
  if (options.onMissingImage === "alt" || options.onMissingImage === "skip")
    return Effect.succeed(undefined);
  return Effect.fail(
    Result.isFailure(found)
      ? found.failure
      : new ComposeError({
          code: "unsupportedImage",
          reason: `Markdown image "${imageLabel(source)}" needs PNG, JPEG or WebP bytes in options.images, options.resolveImage or a base64 data URI`,
        }),
  );
};

type Compilation = {
  readonly options: MarkdownComposeOptions;
  readonly images: Map<string, Uint8Array | undefined>;
  readonly links: Map<string, string | undefined>;
  readonly inline: InlineImages;
  readonly headings: Map<string, number>;
};

const spacing = (gap: number): Style["margin"] => [0, 0, gap, 0];

const richText = Effect.fnUntraced(function* (
  nodes: readonly MarkdownInline[],
  context: Compilation,
  text: (content: Inline[]) => ComposeNode,
  style: Style,
  look: TextStyle = {},
  size = BODY_SIZE,
) {
  const pieces: ComposeNode[] = [];
  const pending: Inline[] = [];
  const flush = () => {
    const content = pending.splice(0);
    if (content.some((part) => typeof part === "string" || part.kind !== "hardBreak"))
      pieces.push(text(content));
  };
  for (const part of runs(nodes, look, undefined, size, context.links)) {
    if (typeof part === "string" || part.kind !== "image") {
      pending.push(part);
      continue;
    }
    if (!context.images.has(part.src))
      context.images.set(part.src, yield* imageBytes(part.src, context));
    const bytes = context.images.get(part.src);
    if (bytes === undefined) {
      if (context.options.onMissingImage === "alt" && part.alt !== "") {
        const alt = { ...look, fontStyle: "italic", color: "muted" } satisfies TextStyle;
        pending.push(
          part.href === undefined ? Span(part.alt, alt) : InlineLink(part.alt, part.href, alt),
        );
      }
      continue;
    }
    flush();
    const image = Image(bytes, { maxWidth: "100%", align: "start" });
    pieces.push(part.href === undefined ? image : Link(part.href, [image]));
  }
  flush();
  const [only] = pieces;
  return pieces.length === 1 && only !== undefined
    ? { ...only, style: { ...only.style, ...style } }
    : Stack(pieces, { gap: 4, ...style });
});

const checkbox = (checked: boolean) =>
  Drawing(
    [
      RectShape([0.5, 0.5], [8, 8], { stroke: "muted", strokeWidth: 0.8 }, 1.5),
      ...(checked
        ? [
            PathShape(
              [
                { kind: "move", to: [2, 4.6] },
                { kind: "line", to: [3.8, 6.4] },
                { kind: "line", to: [7, 2.4] },
              ],
              { stroke: "accent", strokeWidth: 1.2, lineCap: "round", lineJoin: "round" },
            ),
          ]
        : []),
    ],
    { width: 9, height: 9, margin: [3, 0, 0, 0] },
    { viewBox: [0, 0, 9, 9] },
  );

const percent = (value: number): `${number}%` => `${Number(Math.min(100, value).toFixed(3))}%`;

const codeBlock = (value: string, margin: Style["margin"]) =>
  Stack(
    [
      Text(
        value
          .split("\n")
          .flatMap((line, index): Inline[] => [
            ...(index === 0 ? [] : [HardBreak()]),
            line === "" ? " " : line.replace(/^ +/, (lead) => " ".repeat(lead.length)),
          ]),
        { family: MONO, fontSize: 9, lineHeight: 1.4 },
      ),
    ],
    { background: "paper", borderRadius: 3, padding: [8, 10, 8, 10], margin },
  );

const cellStyle = (align: MarkdownAlignment | undefined, width: `${number}%`): Style => ({
  width,
  padding: [4, 6, 4, 6],
  textAlign: align === "center" || align === "right" ? align : "left",
});

const compileBlocks = (
  blocks: readonly MarkdownBlock[],
  context: Compilation,
  gap: number,
): Effect.Effect<ComposeNode[], ComposeError> =>
  Effect.gen(function* () {
    const nodes: ComposeNode[] = [];
    for (const block of blocks) {
      if (block.kind !== "heading") {
        nodes.push(yield* compileBlock(block, context, gap));
        continue;
      }
      const title = plain(block.children).replace(/\s+/g, " ").trim();
      const id = uniqueHeading(context.headings, slug(title));
      nodes.push(
        { kind: "mark", id, title, level: block.level, style: { keepWithNext: true } },
        yield* richText(
          block.children,
          context,
          (content) =>
            Heading(content, {
              fontSize: HEADING_SIZES[block.level - 1] ?? 11,
              lineHeight: 1.2,
              ...(block.level === 6 ? { color: "muted" } : {}),
            }),
          { keepWithNext: true, margin: [block.level <= 2 ? 6 : 2, 0, gap, 0] },
          {},
          HEADING_SIZES[block.level - 1] ?? 11,
        ),
      );
    }
    return nodes;
  });

const compileBlock = Effect.fnUntraced(function* (
  block: Exclude<MarkdownBlock, { kind: "heading" }>,
  context: Compilation,
  gap: number,
) {
  const margin = spacing(gap);
  switch (block.kind) {
    case "paragraph":
      return yield* richText(block.children, context, Paragraph, { margin });
    case "code":
      return codeBlock(block.value, margin);
    case "math":
      return MathFormula(block.value, { margin });
    case "diagram":
      return context.options.onInvalidDiagram === "codeBlock" && !isSupportedDiagram(block.value)
        ? codeBlock(block.value, margin)
        : Diagram(block.value, { margin });
    case "thematicBreak":
      return Rule({ margin: [4, 0, gap + 4, 0] });
    case "table": {
      const columns = Math.max(1, block.header.length);
      const share = Number((100 / columns).toFixed(3));
      const row = Effect.fnUntraced(function* (
        cells: readonly (readonly MarkdownInline[])[],
        style: TextStyle,
      ) {
        const nodes = yield* Effect.forEach(cells, (cell, column) =>
          richText(cell, context, Text, cellStyle(block.align[column], percent(share)), style, 10),
        );
        const missing = columns - cells.length;
        if (missing > 0) nodes.push(Stack([], { width: percent(missing * share) }));
        return nodes;
      });
      return Table(
        [
          Row(yield* row(block.header, { fontWeight: 700 }), {
            background: "tint",
            borderBottomWidth: 1,
            borderColor: "line",
          }),
        ],
        yield* Effect.forEach(
          block.rows,
          Effect.fnUntraced(function* (cells) {
            const filled = cells.findLastIndex((cell) => cell.length > 0) + 1;
            return Row(yield* row(cells.slice(0, Math.max(1, filled)), {}), {
              borderBottomWidth: 0.5,
              borderColor: "line",
            });
          }),
        ),
        { margin, fontSize: 10 },
      );
    }
    case "blockquote":
      return Stack(yield* compileBlocks(block.children, context, 6), {
        borderLeftWidth: 2,
        borderColor: "line",
        padding: [2, 0, 2, 10],
        color: "muted",
        margin,
      });
    case "list": {
      const inner = block.tight ? 2 : 6;
      const tasks = block.items.every((item) => item.checked !== undefined);
      return List(
        yield* Effect.forEach(
          block.items,
          Effect.fnUntraced(function* (item) {
            const body = Stack(yield* compileBlocks(item.children, context, inner), {
              grow: 1,
              shrink: 1,
            });
            return item.checked === undefined
              ? body
              : Row([checkbox(item.checked), body], { gap: 6, align: "start" });
          }),
        ),
        {
          marker: tasks ? "none" : block.ordered ? "decimal" : "disc",
          ...(block.ordered ? { start: block.start } : {}),
          style: { margin, gap: inner },
        },
      );
    }
  }
});

const inlineImages = (nodes: readonly MarkdownInline[], found: Set<string>): void => {
  for (const node of nodes) {
    if (node.kind === "image") found.add(node.src);
    else if ("children" in node) inlineImages(node.children, found);
  }
};

const blockImages = (blocks: readonly MarkdownBlock[], found: Set<string>): void => {
  for (const block of blocks) {
    switch (block.kind) {
      case "heading":
      case "paragraph":
        inlineImages(block.children, found);
        break;
      case "table":
        for (const cells of [block.header, ...block.rows])
          for (const cell of cells) inlineImages(cell, found);
        break;
      case "blockquote":
        blockImages(block.children, found);
        break;
      case "list":
        for (const item of block.items) blockImages(item.children, found);
        break;
      case "code":
      case "math":
      case "diagram":
      case "thematicBreak":
        break;
      default:
        absurd(block);
    }
  }
};

export const markdownImageSources = (document: MarkdownDocument): ReadonlyArray<string> => {
  const found = new Set<string>();
  blockImages(document.children, found);
  return [...found];
};

export const markdownNodes = Effect.fn(function* (
  source: string,
  options: MarkdownComposeOptions = {},
  resolveImages?: ImageBatchResolver,
) {
  const document = yield* Effect.fromResult(parseDocument(source));
  const settings =
    resolveImages === undefined
      ? options
      : {
          ...options,
          images: yield* resolveImageBatch(
            markdownImageSources(document),
            options.images ?? {},
            resolveImages,
          ),
        };
  const nodes: ReadonlyArray<ComposeNode> = yield* compileBlocks(
    document.children,
    {
      options: settings,
      images: new Map(),
      links: new Map(),
      inline: new InlineImages(),
      headings: new Map(),
    },
    10,
  );
  return nodes;
}, Traced.withSpan("markdownNodes"));

export const MarkdownPdfOptionsSchema = Schema.Struct({
  ...MarkdownComposeOptionsSchema.fields,
  page: Schema.optional(
    Schema.Struct({
      size: Schema.optionalKey(PageSchema.fields.size),
      margins: Schema.optionalKey(PageSchema.fields.margins),
    }),
  ),
  compose: Schema.optional(ComposeOptionsSchema),
});
export type MarkdownPdfOptions = typeof MarkdownPdfOptionsSchema.Type;

export const markdownToPdf = Effect.fn(
  function* (
    source: string,
    { page, compose = {}, ...options }: MarkdownPdfOptions = {},
    resolveImages?: ImageBatchResolver,
  ) {
    const nodes = yield* markdownNodes(source, options, resolveImages);
    const document = Document(Page([...nodes], page));
    return yield* composeWithRuntime(
      yield* ComposeRuntime,
      document,
      yield* withFonts(document, compose),
    );
  },
  (effect, _source, options?, _resolveImages?) =>
    observeCompose(effect, "markdown", options?.compose?.conformance),
);
