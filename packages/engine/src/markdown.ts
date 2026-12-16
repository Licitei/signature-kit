import { Cursor } from "./cursor.js";
import { LinkUri, PageSchema, ComposeOptionsSchema } from "./composition/schemas.js";
import { withFonts } from "./fonts.js";
import { observeCompose } from "./events.js";
import { absurd, Effect, Result, Schema } from "effect";
import { Base64 } from "effect/encoding";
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
import { ComposeError, detectPhotoFormat } from "./composition/config.js";
import { resolveImageBatch } from "./composition/sources.js";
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
type References = Map<string, Reference>;

const ATX = /^ {0,3}(#{1,6})(?=[ \t]|$)(.*)$/;
const THEMATIC = /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/;
const FENCE = /^( {0,3})(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
const SETEXT = /^ {0,3}(=+|-+)[ \t]*$/;
const QUOTE = /^ {0,3}> ?/;
const DISPLAY_MATH = /^ {0,3}\$\$/;
const BULLET = /^( {0,3})([-+*])(?=[ \t]|$)/;
const ORDERED = /^( {0,3})(\d{1,9})([.)])(?=[ \t]|$)/;
const TASK = /^\[([ xX])\](?:[ \t]+|$)/;
const DELIMITER_ROW = /^ {0,3}\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/;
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

const blockquote = (cursor: LineCursor, references: References): RawBlock => {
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
  return { kind: "blockquote", children: parseBlocks(inner, references) };
};

type ListMarker = NonNullable<ReturnType<typeof listMarker>>;

const listItem = (
  cursor: LineCursor,
  first: ListMarker,
  marker: ListMarker,
  references: References,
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
      children: parseBlocks(body, references),
    },
    loose: separated || trailing,
  };
};

const list = (cursor: LineCursor, first: ListMarker, references: References): RawBlock => {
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
    items.push(listItem(cursor, first, marker, references));
  }
  return {
    kind: "list",
    ordered: first.ordered,
    start: first.start,
    tight: !items.some((entry) => entry.loose),
    items: items.map((entry) => entry.item),
  };
};

const table = (cursor: LineCursor): RawBlock | undefined => {
  const line = cursor.peek();
  const next = cursor.peek(1);
  if (!line.includes("|") || !next.includes("|") || !DELIMITER_ROW.test(next)) return undefined;
  const header = splitRow(line);
  const delimiters = splitRow(next);
  if (header.length !== delimiters.length) return undefined;
  const rows: string[][] = [];
  cursor.advance(2);
  while (!cursor.done) {
    const row = cursor.peek();
    if (blank(row) || interrupts(row)) break;
    const cells = splitRow(row);
    rows.push(header.map((_, column) => cells[column] ?? ""));
    cursor.advance();
  }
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

const paragraph = (cursor: LineCursor, references: References): RawBlock | undefined => {
  const body = [cursor.peek().trimStart()];
  cursor.advance();
  const level = paragraphLines(cursor, body);
  while (body.length > 0) {
    const definition = DEFINITION.exec(at(body, 0));
    if (definition === null) break;
    const label = normalizeLabel(definition[1] ?? "");
    const title = definition[4] ?? definition[5] ?? definition[6];
    if (label !== "" && !references.has(label)) {
      references.set(label, {
        href: unescape(definition[2] ?? definition[3] ?? ""),
        title: title === undefined ? undefined : unescape(title),
      });
    }
    body.shift();
  }
  const text = body.join("\n").trimEnd();
  if (text === "") return undefined;
  return level === 0 ? { kind: "paragraph", text } : { kind: "heading", level, text };
};

const parseBlock = (cursor: LineCursor, references: References): RawBlock | undefined => {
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
      text: (heading[2] ?? "").replace(/(?:^|[ \t]+)#+[ \t]*$/, "").trim(),
    };
  }
  if (THEMATIC.test(line)) {
    cursor.advance();
    return { kind: "thematicBreak" };
  }
  if (QUOTE.test(line)) return blockquote(cursor, references);
  const first = listMarker(line);
  if (first !== undefined) return list(cursor, first, references);
  return table(cursor) ?? paragraph(cursor, references);
};

const parseBlocks = (lines: readonly string[], references: References): RawBlock[] => {
  const cursor = new LineCursor(lines);
  const blocks: RawBlock[] = [];
  while (!cursor.done) {
    const block = parseBlock(cursor, references);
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
  | { readonly type: "node"; readonly node: MarkdownInline }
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

const closeEmphasis = (stack: Token[], closer: Delimiter, bottoms: Map<string, number>) => {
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
    const children = toInlines(stack.splice(index + 1, top - index - 1));
    const kind = closer.character === "~" ? "strikethrough" : used === 2 ? "strong" : "emphasis";
    stack.splice(index + 1, 0, { type: "node", node: { kind, children } });
    opener.count -= used;
    closer.count -= used;
    for (const [name, value] of bottoms) if (value > index) bottoms.set(name, index);
    if (opener.count === 0) stack.splice(index, 1);
  }
  stack.pop();
};

const resolveEmphasis = (tokens: readonly Token[]): MarkdownInline[] => {
  if (!tokens.some((token) => token.type === "delimiter")) return toInlines(tokens);
  const bottoms = new Map<string, number>();
  const stack: Token[] = [];
  for (const token of tokens) {
    stack.push(token);
    if (token.type === "delimiter" && token.close && token.count > 0) {
      closeEmphasis(stack, token, bottoms);
    }
  }
  return toInlines(stack);
};

const AUTOLINK = /^<([A-Za-z][A-Za-z0-9+.-]{1,31}:[^\s<>]*)>/;
const EMAIL =
  /^<([A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*)>/;
const BARE_LINK = /^(?:https?:\/\/|www\.)[^\s<]*/;

const AUTOLINK_TRAIL = /[?!.,:*_~'"]+$/;

const trimAutolink = (candidate: string) => {
  const link = candidate.replace(AUTOLINK_TRAIL, "");
  const excess = link.split(")").length - link.split("(").length;
  const tail = /[)?!.,:*_~'"]*$/.exec(link)?.[0] ?? "";
  const closers = [...tail.matchAll(/\)/g)];
  const removed = Math.min(excess, closers.length);
  const cut = closers[closers.length - removed]?.index;
  return removed <= 0 || cut === undefined
    ? link
    : link.slice(0, link.length - tail.length + cut).replace(AUTOLINK_TRAIL, "");
};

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
  rest() {
    return this.text.slice(this.#position);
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

const WHITESPACE = /\s/;

class DestinationScan {
  #index: number;
  #depth = 0;

  constructor(
    readonly text: string,
    from: number,
  ) {
    this.#index = from;
    while (this.#index < text.length && this.#step());
  }

  get index(): number {
    return this.#index;
  }

  get balanced(): boolean {
    return this.#depth === 0;
  }

  #step(): boolean {
    const code = this.text.charCodeAt(this.#index);
    if (code === 0x5c && this.#index + 1 < this.text.length) {
      this.#index += 2;
      return true;
    }
    if (code <= 32 || (code >= 0xa0 && WHITESPACE.test(this.text.charAt(this.#index))))
      return false;
    if (code === 0x28) this.#depth += 1;
    if (code === 0x29) {
      if (this.#depth === 0) return false;
      this.#depth -= 1;
    }
    this.#index += 1;
    return true;
  }
}

const rawDestination = (cursor: TextCursor): string | undefined => {
  const scan = new DestinationScan(cursor.text, cursor.position);
  if (!scan.balanced) return undefined;
  const href = cursor.text.slice(cursor.position, scan.index);
  cursor.seek(scan.index);
  return href;
};

const angleDestination = (cursor: TextCursor): string | undefined => {
  const close = cursor.text.indexOf(">", cursor.position);
  if (close < 0) return undefined;
  const href = cursor.text.slice(cursor.position + 1, close);
  if (/[<\n]/.test(href)) return undefined;
  cursor.seek(close + 1);
  return href;
};

const titleEnd = (text: string, start: number, end: string) => {
  const cursor = new TextCursor(text, start);
  while (!cursor.done && cursor.char() !== end) cursor.advance(cursor.char() === "\\" ? 2 : 1);
  return cursor.position;
};

const SPACING = /[ \t\n]/;

const destination = (text: string, start: number) => {
  if (text.charAt(start) !== "(") return undefined;
  const cursor = new TextCursor(text, start + 1);
  cursor.skip(SPACING);
  const href = cursor.char() === "<" ? angleDestination(cursor) : rawDestination(cursor);
  if (href === undefined) return undefined;
  const beforeTitle = cursor.position;
  cursor.skip(SPACING);
  const quote = cursor.char();
  const quoted = cursor.position > beforeTitle && (quote === '"' || quote === "'" || quote === "(");
  const close = quoted ? titleEnd(text, cursor.position + 1, quote === "(" ? ")" : quote) : 0;
  if (quoted && close >= text.length) return undefined;
  const title = quoted ? unescape(text.slice(cursor.position + 1, close)) : undefined;
  if (quoted) {
    cursor.seek(close + 1);
    cursor.skip(SPACING);
  }
  if (cursor.char() !== ")") return undefined;
  return { href: unescape(href), title, end: cursor.position + 1 };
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

const codeSpanClose = (text: string, from: number, run: number) => {
  const cursor = new TextCursor(text, from);
  while (!cursor.done) {
    const found = text.indexOf("`", cursor.position);
    if (found < 0) return -1;
    const length = /^`+/.exec(text.slice(found))?.[0].length ?? 1;
    if (length === run) return found;
    cursor.seek(found + length);
  }
  return -1;
};

const mathClose = (text: string, from: number, display: boolean) => {
  const cursor = new TextCursor(text, from);
  while (!cursor.done) {
    const found = text.indexOf(display ? "$$" : "$", cursor.position);
    if (found < 0) return -1;
    const escaped = text.charAt(found - 1) === "\\";
    const spaced = whitespace(text.charAt(found - 1));
    const digit = /\d/.test(text.charAt(found + (display ? 2 : 1)));
    if (!escaped && !spaced && (display || !digit)) return found;
    cursor.seek(found + 1);
  }
  return -1;
};

type LinkTarget = {
  readonly href: string;
  readonly title: string | undefined;
  readonly end: number;
};

const linkTarget = (
  text: string,
  position: number,
  label: string,
  references: References,
): LinkTarget | undefined => {
  const inline = destination(text, position + 1);
  if (inline !== undefined) return inline;
  const reference = /^\[((?:[^\\[\]]|\\.){0,999})\]/.exec(text.slice(position + 1));
  const key = normalizeLabel(
    reference === null || reference[1] === "" ? label : (reference[1] ?? ""),
  );
  const found = references.get(key);
  return found === undefined
    ? undefined
    : { ...found, end: position + 1 + (reference === null ? 0 : reference[0].length) };
};

const PLAIN_RUN = /[^\\`$![\]<*_~\n&hw]+/y;
const PLAIN_STOPS = new Set("\\`$![]<*_~\n&hw");

const parseInlines = (text: string, references: References): MarkdownInline[] => {
  const tokens: Token[] = [];
  const brackets: Bracket[] = [];
  const buffer = new TextBuffer();
  const cursor = new TextCursor(text);
  const flush = () => {
    if (buffer.text !== "") tokens.push({ type: "text", value: buffer.take() });
  };
  const push = (node: MarkdownInline) => {
    flush();
    tokens.push({ type: "node", node });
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
    const rest = cursor.rest();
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
      const run = /^`+/.exec(rest)?.[0].length ?? 1;
      const close = codeSpanClose(text, position + run, run);
      if (close < 0) {
        buffer.append("`".repeat(run));
        cursor.advance(run);
        continue;
      }
      const code = text.slice(position + run, close).replace(/\n/g, " ");
      push({ kind: "code", value: /^ [^]*[^ ][^]* $/.test(code) ? code.slice(1, -1) : code });
      cursor.seek(close + run);
      continue;
    }
    if (character === "$") {
      const display = cursor.char(1) === "$";
      const open = display ? 2 : 1;
      const first = cursor.char(open);
      const currency =
        !display &&
        (/[A-Za-z]/.test(text.charAt(position - 1)) || /^[-+]?\d/.test(text.slice(position + 1)));
      const close =
        !currency && !whitespace(first) && first !== "$"
          ? mathClose(text, position + open, display)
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
      cursor.advance(2);
      continue;
    }
    if (character === "[") {
      flush();
      tokens.push({ type: "text", value: "[" });
      brackets.push({ index: tokens.length - 1, start: position + 1, image: false });
      cursor.advance();
      continue;
    }
    if (character === "]") {
      flush();
      const bracket = brackets.pop();
      const target =
        bracket === undefined
          ? undefined
          : linkTarget(text, position, text.slice(bracket.start, position), references);
      if (bracket === undefined || target === undefined) {
        tokens.push({ type: "text", value: "]" });
        cursor.advance();
        continue;
      }
      const children = resolveEmphasis(tokens.splice(bracket.index + 1));
      tokens.pop();
      tokens.push({
        type: "node",
        node: bracket.image
          ? { kind: "image", src: target.href, alt: plain(children), ...titled(target.title) }
          : { kind: "link", href: target.href, children, ...titled(target.title) },
      });
      if (!bracket.image) {
        const scan = new Cursor(brackets.length - 1);
        while (scan.position >= 0) {
          if (brackets[scan.position]?.image === false) brackets.splice(scan.position, 1);
          scan.advance(-1);
        }
      }
      cursor.seek(target.end);
      continue;
    }
    if (character === "<") {
      const uri = AUTOLINK.exec(rest);
      const email = uri === null ? EMAIL.exec(rest) : null;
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
      const count = (character === "*" ? /^\*+/ : character === "_" ? /^_+/ : /^~+/).exec(rest)?.[0]
        .length;
      const length = count ?? 1;
      if (character === "~" && length > 2) {
        buffer.append(rest.slice(0, length));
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
      buffer.replace(line.replace(/ +$/, ""));
      push({ kind: / {2,}$/.test(line) ? "hardBreak" : "softBreak" });
      cursor.advance();
      cursor.skip(/ /);
      continue;
    }
    if (character === "&") {
      const entity = /^&(?:#[xX][0-9a-fA-F]{1,6}|#\d{1,7}|[A-Za-z][A-Za-z0-9]{1,31});/.exec(rest);
      if (entity !== null) {
        buffer.append(decodeEntities(entity[0]));
        cursor.advance(entity[0].length);
        continue;
      }
    }
    if ((character === "h" || character === "w") && /^$|[\s(*_~]/.test(text.charAt(position - 1))) {
      const bare = BARE_LINK.exec(rest);
      const link = bare === null ? "" : trimAutolink(bare[0]);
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
  return resolveEmphasis(tokens);
};

const resolveBlock = (block: RawBlock, references: References): MarkdownBlock => {
  switch (block.kind) {
    case "heading":
      return {
        kind: "heading",
        level: block.level,
        children: parseInlines(block.text, references),
      };
    case "paragraph":
      return { kind: "paragraph", children: parseInlines(block.text, references) };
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
        header: block.header.map((cell) => parseInlines(cell, references)),
        rows: block.rows.map((row) => row.map((cell) => parseInlines(cell, references))),
      };
    case "blockquote":
      return {
        kind: "blockquote",
        children: block.children.map((child) => resolveBlock(child, references)),
      };
    case "list":
      return {
        kind: "list",
        ordered: block.ordered,
        start: block.start,
        tight: block.tight,
        items: block.items.map((item) => ({
          ...(item.checked === undefined ? {} : { checked: item.checked }),
          children: item.children.map((child) => resolveBlock(child, references)),
        })),
      };
  }
};

export const parseMarkdown = (source: string): MarkdownDocument => {
  const lines = source
    .replace(/\r\n?/g, "\n")
    .replaceAll("\u0000", "\ufffd")
    .split("\n")
    .map(expandTabs);
  const references: References = new Map();
  const raw = parseBlocks(lines, references);
  return { children: raw.map((block) => resolveBlock(block, references)) };
};

const isLink = Schema.is(LinkUri);
const MONO = "Plex Mono";
const BODY_SIZE = 11;
const HEADING_SIZES = [22, 17, 14, 12.5, 11.5, 11];
const DATA_IMAGE = /^data:image\/(?:png|jpeg|jpg);base64,([A-Za-z0-9+/=\s]+)$/;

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

const skipSpaces = (source: string, from: number) => {
  SPACES.lastIndex = from;
  return from + (SPACES.exec(source)?.[0].length ?? 0);
};

const mathArgument = (source: string, from: number): MathAtom => {
  const start = skipSpaces(source, from);
  return start >= source.length ? { text: "", end: start } : mathAtom(source, start);
};

const mathAtom = (source: string, start: number): MathAtom => {
  const character = source.charAt(start);
  if (character === "{") {
    const group = mathGroup(source, start);
    return { text: inlineMathText(group.text), end: group.end };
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
  if (MATH_STYLE.has(name)) return mathArgument(source, end);
  if (name === "frac" || name === "dfrac" || name === "tfrac") {
    const numerator = mathArgument(source, end);
    const denominator = mathArgument(source, numerator.end);
    return {
      text: `${fractionPart(numerator.text)}/${fractionPart(denominator.text)}`,
      end: denominator.end,
    };
  }
  if (name === "sqrt") {
    const radicand = mathArgument(
      source,
      source.charAt(end) === "[" ? Math.max(end, source.indexOf("]", end) + 1) : end,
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

const mathPieces = (source: string): MathPiece[] => {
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
      const atom = mathAtom(source, cursor.position + 1);
      const text = atom.text.replace(/\s+/g, "");
      const digits = scriptDigits(text, script);
      if (digits === undefined) emit(text, script);
      else emit(digits, "base");
      cursor.seek(atom.end);
      continue;
    }
    const atom = mathAtom(source, cursor.position);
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

export const inlineMathText = (latex: string): string =>
  mathPieces(latex)
    .map((piece) =>
      piece.script === "base"
        ? piece.text
        : `${piece.script === "sup" ? "^" : "_"}${piece.text.length > 1 ? `(${piece.text})` : piece.text}`,
    )
    .join("");

type Part =
  | Inline
  | {
      readonly kind: "image";
      readonly src: string;
      readonly alt: string;
      readonly href: string | undefined;
    };

const runs = (
  nodes: readonly MarkdownInline[],
  style: TextStyle,
  href: string | undefined,
  size: number,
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
        return runs(node.children, { ...style, fontStyle: "italic" }, href, size);
      case "strong":
        return runs(node.children, { ...style, fontWeight: 700 }, href, size);
      case "strikethrough":
        return runs(node.children, { ...style, textDecoration: "lineThrough" }, href, size);
      case "link":
        return runs(
          node.children,
          { ...style, color: "accent", textDecoration: "underline" },
          node.href.startsWith("#") && node.href.length > 1
            ? "#" + slug(node.href.slice(1))
            : isLink(node.href)
              ? node.href
              : href,
          size,
        );
    }
  });

const imageBytes = (source: string, options: MarkdownComposeOptions) => {
  const encoded = DATA_IMAGE.exec(source)?.[1];
  const decoded = encoded === undefined ? undefined : Base64.decode(encoded.replace(/\s+/g, ""));
  const bytes =
    decoded === undefined
      ? (options.images?.[source] ?? options.resolveImage?.(source))
      : Result.isSuccess(decoded)
        ? decoded.success
        : undefined;
  const format = bytes === undefined ? undefined : detectPhotoFormat(bytes);
  if (bytes !== undefined && (format === "png" || format === "jpeg")) return Effect.succeed(bytes);
  return options.onMissingImage === "alt" || options.onMissingImage === "skip"
    ? Effect.succeed(undefined)
    : Effect.fail(
        new ComposeError({
          code: "unsupportedImage",
          reason: `Markdown image "${source}" needs PNG or JPEG bytes in options.images, options.resolveImage or a base64 data URI`,
        }),
      );
};

type Compilation = {
  readonly options: MarkdownComposeOptions;
  readonly images: Map<string, Uint8Array>;
  readonly headings: Map<string, number>;
};

const headingId = (base: string, index: number) => {
  const suffix = `-${index}`;
  return base.slice(0, 128 - suffix.length) + suffix;
};

const uniqueHeading = (
  headings: ReadonlyMap<string, number>,
  base: string,
): { readonly id: string; readonly index: number } => {
  const used = headings.get(base) ?? 0;
  if (!headings.has(base)) return { id: base, index: used };
  const index = Array.from({ length: headings.size + 1 }, (_, offset) => used + 1 + offset).find(
    (candidate) => !headings.has(headingId(base, candidate)),
  );
  return index === undefined ? { id: base, index: used } : { id: headingId(base, index), index };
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
  for (const part of runs(nodes, look, undefined, size)) {
    if (typeof part === "string" || part.kind !== "image") {
      pending.push(part);
      continue;
    }
    const bytes = context.images.get(part.src) ?? (yield* imageBytes(part.src, context.options));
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
    context.images.set(part.src, bytes);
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

const percent = (count: number): `${number}%` => `${Number((100 / count).toFixed(3))}%`;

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
      const base = slug(title);
      const { id, index } = uniqueHeading(context.headings, base);
      context.headings.set(base, index);
      context.headings.set(id, 0);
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
      const width = percent(Math.max(1, block.header.length));
      const row = (cells: readonly (readonly MarkdownInline[])[], style: TextStyle) =>
        Effect.forEach(cells, (cell, column) =>
          richText(cell, context, Text, cellStyle(block.align[column], width), style, 10),
        );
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
            return Row(yield* row(cells, {}), { borderBottomWidth: 0.5, borderColor: "line" });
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
  const document = parseMarkdown(source);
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
    { options: settings, images: new Map(), headings: new Map() },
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
