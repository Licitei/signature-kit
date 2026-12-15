import { LinkUri, PageSchema, ComposeOptionsSchema } from "./composition/schemas.js";
import { withFonts } from "./fonts.js";
import { observeCompose } from "./events.js";
import { Effect, Result, Schema } from "effect";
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

const expandTabs = (line: string) => {
  const lead = /^[ \t]*/.exec(line)?.[0] ?? "";
  if (!lead.includes("\t")) return line;
  let column = 0;
  for (const character of lead)
    column = character === "\t" ? column + 4 - (column % 4) : column + 1;
  return " ".repeat(column) + line.slice(lead.length);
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
  let column = prefix.length;
  for (const character of gap) column = character === "\t" ? column + 4 - (column % 4) : column + 1;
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
  let text = line.trim();
  if (text.startsWith("|")) text = text.slice(1);
  if (text.endsWith("|") && !text.endsWith("\\|")) text = text.slice(0, -1);
  const cells: string[] = [];
  let cell = "";
  for (let index = 0; index < text.length; index++) {
    const character = text.charAt(index);
    if (character === "\\" && text.charAt(index + 1) === "|") {
      cell += "|";
      index++;
    } else if (character === "|") {
      cells.push(cell.trim());
      cell = "";
    } else {
      cell += character;
    }
  }
  cells.push(cell.trim());
  return cells;
};

const alignment = (cell: string): MarkdownAlignment => {
  const left = cell.startsWith(":");
  const right = cell.endsWith(":");
  return left && right ? "center" : right ? "right" : left ? "left" : "none";
};

const parseBlocks = (lines: readonly string[], references: References): RawBlock[] => {
  const blocks: RawBlock[] = [];
  let index = 0;
  while (index < lines.length) {
    const line = at(lines, index);
    if (blank(line)) {
      index++;
      continue;
    }
    if (indentOf(line) >= 4) {
      const body: string[] = [];
      while (index < lines.length) {
        const next = at(lines, index);
        if (blank(next)) body.push(next.slice(Math.min(4, indentOf(next))));
        else if (indentOf(next) >= 4) body.push(next.slice(4));
        else break;
        index++;
      }
      while (body.length > 0 && blank(at(body, body.length - 1))) body.pop();
      blocks.push({ kind: "code", language: "", value: body.join("\n") });
      continue;
    }
    const opening = fence(line);
    if (opening !== undefined) {
      index++;
      const body: string[] = [];
      while (index < lines.length) {
        const next = at(lines, index);
        const close = FENCE_CLOSE.exec(next)?.[1];
        index++;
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
      if ((kind === "mermaid" || kind === "math") && value.trim() !== "") {
        blocks.push({ kind: kind === "mermaid" ? "diagram" : "math", value: value.trim() });
      } else {
        blocks.push({ kind: "code", language, value });
      }
      continue;
    }
    if (DISPLAY_MATH.test(line)) {
      const first = line.trim().slice(2);
      const body: string[] = [];
      index++;
      if (first.length >= 2 && first.endsWith("$$")) {
        body.push(first.slice(0, -2));
      } else {
        body.push(first);
        while (index < lines.length) {
          const next = at(lines, index).trim();
          index++;
          if (next.endsWith("$$")) {
            body.push(next.slice(0, -2));
            break;
          }
          body.push(next);
        }
      }
      const value = body.join("\n").trim();
      if (value !== "") blocks.push({ kind: "math", value });
      continue;
    }
    const heading = ATX.exec(line);
    if (heading !== null) {
      blocks.push({
        kind: "heading",
        level: (heading[1] ?? "#").length,
        text: (heading[2] ?? "").replace(/(?:^|[ \t]+)#+[ \t]*$/, "").trim(),
      });
      index++;
      continue;
    }
    if (THEMATIC.test(line)) {
      blocks.push({ kind: "thematicBreak" });
      index++;
      continue;
    }
    if (QUOTE.test(line)) {
      const inner: string[] = [];
      while (index < lines.length) {
        const next = at(lines, index);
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
        index++;
      }
      blocks.push({ kind: "blockquote", children: parseBlocks(inner, references) });
      continue;
    }
    const first = listMarker(line);
    if (first !== undefined) {
      const items: RawItem[] = [];
      let tight = true;
      while (index < lines.length) {
        const marker = listMarker(at(lines, index));
        if (
          marker === undefined ||
          marker.ordered !== first.ordered ||
          marker.symbol !== first.symbol
        ) {
          break;
        }
        const body = [marker.content];
        index++;
        let blanks = 0;
        while (index < lines.length) {
          const next = at(lines, index);
          if (blank(next)) {
            if (marker.empty && body.length === 1) break;
            body.push("");
            blanks++;
            index++;
            continue;
          }
          if (indentOf(next) >= marker.width) {
            if (blanks > 0 && indentOf(next) === marker.width) tight = false;
            body.push(expandTabs(next.slice(marker.width)));
          } else if (
            blanks === 0 &&
            listMarker(next) === undefined &&
            !interrupts(next) &&
            !blank(at(body, body.length - 1))
          ) {
            body.push(next.trimStart());
          } else {
            break;
          }
          blanks = 0;
          index++;
        }
        while (body.length > 1 && blank(at(body, body.length - 1))) body.pop();
        if (blanks > 0 && listMarker(at(lines, index))?.symbol === first.symbol) tight = false;
        const task = TASK.exec(at(body, 0));
        if (task !== null) body[0] = at(body, 0).slice(task[0].length);
        items.push({
          checked: task === null ? undefined : task[1] !== " ",
          children: parseBlocks(body, references),
        });
      }
      blocks.push({ kind: "list", ordered: first.ordered, start: first.start, tight, items });
      continue;
    }
    const next = at(lines, index + 1);
    if (line.includes("|") && next.includes("|") && DELIMITER_ROW.test(next)) {
      const header = splitRow(line);
      const delimiters = splitRow(next);
      if (header.length === delimiters.length) {
        const rows: string[][] = [];
        index += 2;
        while (index < lines.length) {
          const row = at(lines, index);
          if (blank(row) || interrupts(row)) break;
          const cells = splitRow(row);
          rows.push(header.map((_, column) => cells[column] ?? ""));
          index++;
        }
        blocks.push({ kind: "table", align: delimiters.map(alignment), header, rows });
        continue;
      }
    }
    const body = [line.trimStart()];
    let level = 0;
    index++;
    while (index < lines.length) {
      const following = at(lines, index);
      if (blank(following)) break;
      const setext = SETEXT.exec(following);
      if (setext !== null) {
        level = setext[1]?.startsWith("=") === true ? 1 : 2;
        index++;
        break;
      }
      if (interrupts(following)) break;
      body.push(following.trimStart());
      index++;
    }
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
    if (text === "") continue;
    blocks.push(level === 0 ? { kind: "paragraph", text } : { kind: "heading", level, text });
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

const toInlines = (tokens: readonly Token[]): MarkdownInline[] => {
  const nodes: MarkdownInline[] = [];
  let text = "";
  for (const token of tokens) {
    if (token.type === "node") {
      if (text !== "") nodes.push({ kind: "text", value: text });
      text = "";
      nodes.push(token.node);
    } else {
      text += token.type === "text" ? token.value : token.character.repeat(token.count);
    }
  }
  if (text !== "") nodes.push({ kind: "text", value: text });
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

const resolveEmphasis = (tokens: Token[]): MarkdownInline[] => {
  const bottoms = new Map<string, number>();
  let position = 0;
  while (position < tokens.length) {
    const closer = tokens[position];
    if (closer?.type !== "delimiter" || !closer.close || closer.count === 0) {
      position++;
      continue;
    }
    const key = `${closer.character}${closer.open ? 1 : 0}${closer.length % 3}`;
    const bottom = bottoms.get(key) ?? -1;
    let index = position - 1;
    let opener: Delimiter | undefined;
    for (; index > bottom; index--) {
      const candidate = tokens[index];
      if (
        candidate?.type === "delimiter" &&
        candidate.character === closer.character &&
        candidate.open &&
        candidate.count > 0 &&
        matches(candidate, closer)
      ) {
        opener = candidate;
        break;
      }
    }
    if (opener === undefined) {
      bottoms.set(key, position - 1);
      position++;
      continue;
    }
    const used =
      closer.character === "~" ? closer.count : opener.count >= 2 && closer.count >= 2 ? 2 : 1;
    const children = toInlines(tokens.splice(index + 1, position - index - 1));
    const kind = closer.character === "~" ? "strikethrough" : used === 2 ? "strong" : "emphasis";
    tokens.splice(index + 1, 0, { type: "node", node: { kind, children } });
    opener.count -= used;
    closer.count -= used;
    for (const [name, value] of bottoms) if (value > index) bottoms.set(name, index);
    position = index + 2;
    if (opener.count === 0) {
      tokens.splice(index, 1);
      position--;
    }
    if (closer.count === 0) tokens.splice(position, 1);
  }
  return toInlines(tokens);
};

const AUTOLINK = /^<([A-Za-z][A-Za-z0-9+.-]{1,31}:[^\s<>]*)>/;
const EMAIL =
  /^<([A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*)>/;
const BARE_LINK = /^(?:https?:\/\/|www\.)[^\s<]*/;

const trimAutolink = (candidate: string) => {
  let link = candidate.replace(/[?!.,:*_~'"]+$/, "");
  while (link.endsWith(")")) {
    const opened = link.split("(").length;
    const closed = link.split(")").length;
    if (closed <= opened) break;
    link = link.slice(0, -1).replace(/[?!.,:*_~'"]+$/, "");
  }
  return link;
};

const destination = (text: string, start: number) => {
  if (text.charAt(start) !== "(") return undefined;
  let index = start + 1;
  const skip = () => {
    while (/[ \t\n]/.test(text.charAt(index)) && index < text.length) index++;
  };
  skip();
  let href = "";
  if (text.charAt(index) === "<") {
    const close = text.indexOf(">", index);
    if (close < 0) return undefined;
    href = text.slice(index + 1, close);
    if (/[<\n]/.test(href)) return undefined;
    index = close + 1;
  } else {
    let depth = 0;
    const from = index;
    while (index < text.length) {
      const character = text.charAt(index);
      if (character === "\\" && index + 1 < text.length) {
        index += 2;
        continue;
      }
      if (character.charCodeAt(0) <= 32 || /\s/.test(character)) break;
      if (character === "(") depth++;
      if (character === ")") {
        if (depth === 0) break;
        depth--;
      }
      index++;
    }
    if (depth !== 0) return undefined;
    href = text.slice(from, index);
  }
  const beforeTitle = index;
  skip();
  let title: string | undefined;
  const quote = text.charAt(index);
  if (index > beforeTitle && (quote === '"' || quote === "'" || quote === "(")) {
    const end = quote === "(" ? ")" : quote;
    let cursor = index + 1;
    while (cursor < text.length && text.charAt(cursor) !== end) {
      cursor += text.charAt(cursor) === "\\" ? 2 : 1;
    }
    if (cursor >= text.length) return undefined;
    title = unescape(text.slice(index + 1, cursor));
    index = cursor + 1;
    skip();
  }
  if (text.charAt(index) !== ")") return undefined;
  return { href: unescape(href), title, end: index + 1 };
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

const parseInlines = (text: string, references: References): MarkdownInline[] => {
  const tokens: Token[] = [];
  const brackets: Bracket[] = [];
  let buffer = "";
  let position = 0;
  const flush = () => {
    if (buffer !== "") tokens.push({ type: "text", value: buffer });
    buffer = "";
  };
  const push = (node: MarkdownInline) => {
    flush();
    tokens.push({ type: "node", node });
  };
  const skipIndent = () => {
    while (text.charAt(position) === " ") position++;
  };
  while (position < text.length) {
    const character = text.charAt(position);
    const rest = text.slice(position);
    if (character === "\\") {
      const next = text.charAt(position + 1);
      if (next === "\n") {
        push({ kind: "hardBreak" });
        position += 2;
        skipIndent();
      } else if (/[!-/:-@[-`{-~]/.test(next) && next !== "") {
        buffer += next;
        position += 2;
      } else {
        buffer += character;
        position++;
      }
      continue;
    }
    if (character === "`") {
      const run = /^`+/.exec(rest)?.[0].length ?? 1;
      let search = position + run;
      let close = -1;
      while (search < text.length) {
        const found = text.indexOf("`", search);
        if (found < 0) break;
        const length = /^`+/.exec(text.slice(found))?.[0].length ?? 1;
        if (length === run) {
          close = found;
          break;
        }
        search = found + length;
      }
      if (close < 0) {
        buffer += "`".repeat(run);
        position += run;
        continue;
      }
      let code = text.slice(position + run, close).replace(/\n/g, " ");
      if (/^ [^]*[^ ][^]* $/.test(code)) code = code.slice(1, -1);
      push({ kind: "code", value: code });
      position = close + run;
      continue;
    }
    if (character === "$") {
      const display = text.charAt(position + 1) === "$";
      const open = display ? 2 : 1;
      const first = text.charAt(position + open);
      const currency =
        !display &&
        (/[A-Za-z]/.test(text.charAt(position - 1)) || /^[-+]?\d/.test(text.slice(position + 1)));
      let close = -1;
      if (!currency && !whitespace(first) && first !== "$") {
        let search = position + open;
        while (search < text.length) {
          const found = text.indexOf(display ? "$$" : "$", search);
          if (found < 0) break;
          const escaped = text.charAt(found - 1) === "\\";
          const spaced = whitespace(text.charAt(found - 1));
          const digit = /\d/.test(text.charAt(found + open));
          if (!escaped && !spaced && (display || !digit)) {
            close = found;
            break;
          }
          search = found + 1;
        }
      }
      if (close > position + open) {
        push({ kind: "math", value: text.slice(position + open, close).replace(/\\\$/g, "$") });
        position = close + open;
      } else {
        buffer += "$".repeat(open);
        position += open;
      }
      continue;
    }
    if (character === "!" && text.charAt(position + 1) === "[") {
      flush();
      tokens.push({ type: "text", value: "![" });
      brackets.push({ index: tokens.length - 1, start: position + 2, image: true });
      position += 2;
      continue;
    }
    if (character === "[") {
      flush();
      tokens.push({ type: "text", value: "[" });
      brackets.push({ index: tokens.length - 1, start: position + 1, image: false });
      position++;
      continue;
    }
    if (character === "]") {
      flush();
      const bracket = brackets.pop();
      if (bracket === undefined) {
        tokens.push({ type: "text", value: "]" });
        position++;
        continue;
      }
      const label = text.slice(bracket.start, position);
      let target: { href: string; title: string | undefined; end: number } | undefined =
        destination(text, position + 1);
      if (target === undefined) {
        const reference = /^\[((?:[^\\[\]]|\\.){0,999})\]/.exec(text.slice(position + 1));
        const key = normalizeLabel(
          reference === null || reference[1] === "" ? label : (reference[1] ?? ""),
        );
        const found = references.get(key);
        if (found !== undefined) {
          target = {
            ...found,
            end: position + 1 + (reference === null ? 0 : reference[0].length),
          };
        }
      }
      if (target === undefined) {
        tokens.push({ type: "text", value: "]" });
        position++;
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
        for (let index = brackets.length - 1; index >= 0; index--) {
          if (brackets[index]?.image === false) brackets.splice(index, 1);
        }
      }
      position = target.end;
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
        position += (uri ?? email)?.[0].length ?? 1;
        continue;
      }
    }
    if (character === "*" || character === "_" || character === "~") {
      const count = (character === "*" ? /^\*+/ : character === "_" ? /^_+/ : /^~+/).exec(rest)?.[0]
        .length;
      const length = count ?? 1;
      if (character === "~" && length > 2) {
        buffer += rest.slice(0, length);
        position += length;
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
      position += length;
      continue;
    }
    if (character === "\n") {
      const hard = / {2,}$/.test(buffer);
      buffer = buffer.replace(/ +$/, "");
      push({ kind: hard ? "hardBreak" : "softBreak" });
      position++;
      skipIndent();
      continue;
    }
    if (character === "&") {
      const entity = /^&(?:#[xX][0-9a-fA-F]{1,6}|#\d{1,7}|[A-Za-z][A-Za-z0-9]{1,31});/.exec(rest);
      if (entity !== null) {
        buffer += decodeEntities(entity[0]);
        position += entity[0].length;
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
        position += link.length;
        continue;
      }
    }
    buffer += character;
    position++;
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

const mathGroup = (source: string, start: number): MathAtom => {
  let depth = 1;
  let index = start + 1;
  while (index < source.length && depth > 0) {
    const character = source.charAt(index);
    if (character === "\\") index++;
    else if (character === "{") depth++;
    else if (character === "}") depth--;
    index++;
  }
  return { text: source.slice(start + 1, depth === 0 ? index - 1 : index), end: index };
};

const fractionPart = (text: string) =>
  /^[\p{L}\p{N}.,′]+$/u.test(text) || /^\(.*\)$/.test(text) ? text : `(${text})`;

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
  let end = start + 1 + name.length;
  while (source.charAt(end) === " ") end++;
  const argument = () => {
    while (source.charAt(end) === " ") end++;
    if (end >= source.length) return "";
    const next = mathAtom(source, end);
    end = next.end;
    return next.text;
  };
  if (MATH_TEXT.has(name) && source.charAt(end) === "{") {
    const group = mathGroup(source, end);
    return { text: group.text, end: group.end };
  }
  if (MATH_STYLE.has(name)) return { text: argument(), end };
  if (name === "frac" || name === "dfrac" || name === "tfrac") {
    const numerator = argument();
    const denominator = argument();
    return { text: `${fractionPart(numerator)}/${fractionPart(denominator)}`, end };
  }
  if (name === "sqrt") {
    if (source.charAt(end) === "[") end = Math.max(end, source.indexOf("]", end) + 1);
    const radicand = argument();
    return { text: `√${radicand.length > 1 ? `(${radicand})` : radicand}`, end };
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
  let index = 0;
  while (index < source.length) {
    const character = source.charAt(index);
    if ((character === "^" || character === "_") && index + 1 < source.length) {
      const script = character === "^" ? "sup" : "sub";
      const atom = mathAtom(source, index + 1);
      const text = atom.text.replace(/\s+/g, "");
      const digits = scriptDigits(text, script);
      if (digits === undefined) emit(text, script);
      else emit(digits, "base");
      index = atom.end;
      continue;
    }
    const atom = mathAtom(source, index);
    emit(atom.text, "base");
    index = atom.end;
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
  let pending: Inline[] = [];
  const flush = () => {
    if (pending.some((part) => typeof part === "string" || part.kind !== "hardBreak"))
      pieces.push(text(pending));
    pending = [];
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
      let id = base;
      let index = context.headings.get(base) ?? 0;
      while (context.headings.has(id)) {
        const suffix = "-" + ++index;
        id = base.slice(0, 128 - suffix.length) + suffix;
      }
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
