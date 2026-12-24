import { Effect, Result, Schema, SchemaIssue } from "effect";
import {
  Diagram,
  HardBreak,
  Image,
  isSupportedDiagram,
  List,
  listLabel,
  MathFormula,
  Rule,
  Stack,
  Table,
  Text,
  Row,
} from "./compose.js";
import type { ComposeNode, Inline, ListMarker, Style, TextStyle } from "./compose.js";
import { ComposeError } from "./composition/config.js";
import { readableImage } from "./composition/images.js";
import { imageLabel, InlineImages, resolveImageBatch } from "./composition/sources.js";
import type { ImageBatchResolver } from "./composition/sources.js";
import * as Traced from "./tracing.js";

const Attributes = Schema.Record(Schema.String, Schema.Unknown);

export const RichTextMark = Schema.Struct({
  type: Schema.String,
  attrs: Schema.optional(Schema.NullOr(Attributes)),
});
export type RichTextMark = typeof RichTextMark.Type;

export type RichTextNode = {
  readonly type: string;
  readonly attrs?: Readonly<Record<string, unknown>> | null | undefined;
  readonly content?: ReadonlyArray<RichTextNode> | undefined;
  readonly marks?: ReadonlyArray<RichTextMark> | undefined;
  readonly text?: string | undefined;
};

export const RichTextNode: Schema.Codec<RichTextNode> = Schema.Struct({
  type: Schema.String,
  attrs: Schema.optional(Schema.NullOr(Attributes)),
  content: Schema.optional(
    Schema.Array(Schema.suspend((): Schema.Codec<RichTextNode> => RichTextNode)),
  ),
  marks: Schema.optional(Schema.Array(RichTextMark)),
  text: Schema.optional(Schema.String),
});

export const RichTextOptionsSchema = Schema.Struct({
  fontSize: Schema.optional(Schema.Finite.check(Schema.isBetween({ minimum: 5, maximum: 40 }))),
  lineHeight: Schema.optional(Schema.Finite.check(Schema.isBetween({ minimum: 1, maximum: 3 }))),
  textAlign: Schema.optional(Schema.Literals(["left", "center", "right", "justify"])),
  textIndent: Schema.optional(Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 200 }))),
  paragraphSpacing: Schema.optional(
    Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 60 })),
  ),
  monoFamily: Schema.optional(Schema.NonEmptyString),
  images: Schema.optional(Schema.Record(Schema.String, Schema.Uint8Array)),
  hyphens: Schema.optional(Schema.Literals(["auto", "manual"])),
  onInvalidDiagram: Schema.optional(Schema.Literals(["error", "codeBlock"])),
  plainTextBullets: Schema.optional(Schema.Boolean),
});
export type RichTextOptions = typeof RichTextOptionsSchema.Type;

export type RichTextContent = RichTextNode | ReadonlyArray<RichTextNode>;

export const RichTextContent: Schema.Codec<RichTextContent> = Schema.Union([
  RichTextNode,
  Schema.Array(RichTextNode),
]);

const hex = /^#[0-9a-fA-F]{6}$/;
const alignments: ReadonlyArray<NonNullable<Style["textAlign"]>> = [
  "left",
  "center",
  "right",
  "justify",
];
const bulletMarkers: ReadonlyArray<ListMarker> = ["disc", "dash", "dot"];

const attribute = (
  node: { readonly attrs?: Readonly<Record<string, unknown>> | null | undefined },
  name: string,
) => node.attrs?.[name];

const spanOf = (cell: RichTextNode, name: "colspan" | "rowspan") => {
  const value = attribute(cell, name);
  return typeof value === "number" && Number.isInteger(value) && value > 1 ? value : 1;
};

class Pending<A> {
  #items: A[] = [];

  get size(): number {
    return this.#items.length;
  }

  push(item: A): void {
    this.#items.push(item);
  }

  take(): A[] {
    const items = this.#items;
    this.#items = [];
    return items;
  }
}

type TableSlot = { readonly cell?: RichTextNode; readonly span: number };

type Covering = Map<number, { readonly rows: number; readonly span: number }>;

interface GridRow {
  readonly slots: Array<TableSlot>;
  column: number;
}

const reserve = (grid: GridRow, covering: Covering, at: number): boolean => {
  const cover = covering.get(at);
  if (cover === undefined) return false;
  if (at > grid.column) grid.slots.push({ span: at - grid.column });
  grid.slots.push({ span: cover.span });
  if (cover.rows <= 1) covering.delete(at);
  else covering.set(at, { rows: cover.rows - 1, span: cover.span });
  grid.column = at + cover.span;
  return true;
};

const tableGrid = (rows: ReadonlyArray<RichTextNode>): ReadonlyArray<ReadonlyArray<TableSlot>> => {
  const covering: Covering = new Map();
  return rows.map((row) => {
    const grid: GridRow = { slots: [], column: 0 };
    for (const cell of row.content ?? []) {
      while (reserve(grid, covering, grid.column));
      const span = spanOf(cell, "colspan");
      const rowspan = spanOf(cell, "rowspan");
      grid.slots.push({ cell, span });
      if (rowspan > 1) covering.set(grid.column, { rows: rowspan - 1, span });
      grid.column += span;
    }
    const pending = [...covering.keys()].filter((at) => at >= grid.column).sort((a, b) => a - b);
    for (const at of pending) reserve(grid, covering, at);
    return grid.slots;
  });
};

const textAlignOf = (node: RichTextNode): Style["textAlign"] => {
  const value = attribute(node, "textAlign");
  return alignments.find((alignment) => alignment === value);
};

type MarkedStyle = { readonly style: TextStyle; readonly href: string | undefined };

const applyMark = ({ style, href }: MarkedStyle, mark: RichTextMark, mono: string): MarkedStyle => {
  switch (mark.type) {
    case "bold":
    case "strong":
      return { style: { ...style, fontWeight: 700 }, href };
    case "italic":
    case "em":
      return { style: { ...style, fontStyle: "italic" }, href };
    case "underline":
      return {
        style:
          style.textDecoration === "lineThrough"
            ? style
            : { ...style, textDecoration: "underline" },
        href,
      };
    case "strike":
      return { style: { ...style, textDecoration: "lineThrough" }, href };
    case "code":
      return { style: { ...style, family: mono, fontSize: "small" }, href };
    case "textStyle": {
      const color = attribute(mark, "color");
      return typeof color === "string" && hex.test(color)
        ? { style: { ...style, color }, href }
        : { style, href };
    }
    case "link": {
      const target = attribute(mark, "href");
      return typeof target === "string" && /^(https?:\/\/|mailto:|tel:)\S+$/.test(target)
        ? { style: { color: "accent", textDecoration: "underline", ...style }, href: target }
        : { style, href };
    }
  }
  return { style, href };
};

const markStyle = (marks: ReadonlyArray<RichTextMark>, mono: string): MarkedStyle =>
  marks.length === 0
    ? { style: {}, href: undefined }
    : marks.reduce<MarkedStyle>((state, mark) => applyMark(state, mark, mono), {
        style: {},
        href: undefined,
      });

const mentionName = (node: RichTextNode) => {
  const label = attribute(node, "label");
  if (typeof label === "string" && label.trim() !== "") return label.trim();
  const id = attribute(node, "id");
  return typeof id === "string" && id.trim() !== "" ? id.trim() : undefined;
};

type InlineImage = { readonly kind: "inlineImage"; readonly node: RichTextNode };
type Piece = Inline | InlineImage;

const pieces = (nodes: ReadonlyArray<RichTextNode>, mono: string): Piece[] => {
  const out: Piece[] = [];
  for (const node of nodes) {
    if (node.type === "hardBreak") {
      out.push(HardBreak());
      continue;
    }
    if (node.type === "image") {
      out.push({ kind: "inlineImage", node });
      continue;
    }
    const mention = node.type === "mention" ? mentionName(node) : undefined;
    if (mention !== undefined) {
      out.push({ kind: "span", text: `@${mention}`, style: { color: "accent", fontWeight: 500 } });
      continue;
    }
    if (node.type === "text" && node.text !== undefined && node.text.length > 0) {
      const { style, href } = markStyle(node.marks ?? [], mono);
      out.push(
        href === undefined && Object.keys(style).length === 0
          ? node.text
          : { kind: "span", text: node.text, style, ...(href === undefined ? {} : { href }) },
      );
      continue;
    }
    for (const piece of pieces(node.content ?? [], mono)) out.push(piece);
  }
  return out;
};

const isInline = (piece: Piece): piece is Inline =>
  typeof piece === "string" || piece.kind !== "inlineImage";

const inlines = (nodes: ReadonlyArray<RichTextNode>, mono: string): Inline[] =>
  pieces(nodes, mono).filter(isInline);

const imageBlock = (node: RichTextNode, { images }: Context, spacing: number) => {
  const source = attribute(node, "src");
  const bytes = typeof source === "string" ? images.get(source) : undefined;
  return bytes === undefined
    ? []
    : [Image(bytes, { maxWidth: "100%", margin: [0, 0, spacing, 0] })];
};

const flow = (
  nodes: ReadonlyArray<RichTextNode>,
  context: Context,
  spacing: number,
  text: (runs: Inline[]) => ComposeNode,
): ComposeNode[] => {
  const out: ComposeNode[] = [];
  const pending = new Pending<Inline>();
  const flush = () => {
    if (pending.size === 0) return;
    const runs = pending.take();
    if (runs.some((run) => typeof run === "string" || run.kind !== "hardBreak"))
      out.push(text(runs));
  };
  for (const piece of pieces(nodes, context.mono)) {
    if (isInline(piece)) {
      pending.push(piece);
      continue;
    }
    for (const image of imageBlock(piece.node, context, spacing)) {
      flush();
      out.push(image);
    }
  }
  flush();
  return out;
};

const plain = (node: RichTextNode): string =>
  node.text ?? (node.content ?? []).map(plain).join(node.type === "paragraph" ? "\n" : "");

type Context = {
  readonly options: RichTextOptions;
  readonly images: Images;
  readonly size: number;
  readonly mono: string;
  readonly depth: number;
  readonly indent: boolean;
};

const headingSizes = [1.6, 1.35, 1.15, 1.05, 1, 1];

const BULLET = /^\s*[•●▪◦‣∙·*\-–—]\s+/u;

const lines = (content: ReadonlyArray<RichTextNode>): RichTextNode[][] => {
  const out: RichTextNode[][] = [[]];
  const push = (node: RichTextNode) => out[out.length - 1]?.push(node);
  for (const node of content) {
    if (node.type === "hardBreak") out.push([]);
    else if (node.type === "text" && node.text?.includes("\n") === true)
      node.text.split("\n").forEach((text, index) => {
        if (index > 0) out.push([]);
        if (text !== "") push({ ...node, text });
      });
    else push(node);
  }
  return out.filter((line) =>
    line.some((node) => node.type !== "text" || node.text?.trim() !== ""),
  );
};

const bulletItems = (node: RichTextNode): RichTextNode[][] | undefined => {
  if (node.type !== "paragraph") return undefined;
  const found = lines(node.content ?? []);
  const items: RichTextNode[][] = [];
  for (const [first, ...rest] of found) {
    const marker = first?.type === "text" ? BULLET.exec(first.text ?? "") : null;
    if (first === undefined || marker === null) return undefined;
    const text = (first.text ?? "").slice(marker[0].length);
    items.push(text === "" ? rest : [{ ...first, text }, ...rest]);
  }
  return items.length === 0 ? undefined : items;
};

const blocks = (nodes: ReadonlyArray<RichTextNode>, context: Context): ComposeNode[] => {
  if (context.options.plainTextBullets !== true)
    return nodes.flatMap((node) => block(node, context));
  const out: ComposeNode[] = [];
  const items = new Pending<RichTextNode[]>();
  const flush = () => {
    if (items.size === 0) return;
    const collected = items.take();
    if (collected.length > 0)
      out.push(
        ...block(
          {
            type: "bulletList",
            content: collected.map((content) => ({
              type: "listItem",
              content: [{ type: "paragraph", content }],
            })),
          },
          context,
        ),
      );
  };
  for (const node of nodes) {
    const found = bulletItems(node);
    if (found === undefined) {
      flush();
      for (const placed of block(node, context)) out.push(placed);
    } else for (const entry of found) items.push(entry);
  }
  flush();
  return out;
};

const startsWithList = ([first]: ReadonlyArray<ComposeNode>): boolean =>
  first === undefined ||
  first.kind === "list" ||
  (first.kind === "view" && startsWithList(first.children));

const block = (node: RichTextNode, context: Context): ComposeNode[] => {
  const { options, size, mono } = context;
  const lineHeight = options.lineHeight ?? 1.45;
  const spacing = options.paragraphSpacing ?? size * 0.6;
  switch (node.type) {
    case "doc":
      return blocks(node.content ?? [], context);
    case "paragraph": {
      const align = textAlignOf(node) ?? options.textAlign;
      const content = flow(node.content ?? [], context, spacing, (runs) =>
        Text(runs, {
          fontSize: size,
          lineHeight,
          widowsOrphans: true,
          margin: [0, 0, spacing, 0],
          ...(align === undefined ? {} : { textAlign: align }),
          ...(options.hyphens === undefined ? {} : { hyphens: options.hyphens }),
          ...(context.indent && options.textIndent !== undefined && options.textIndent > 0
            ? { textIndent: options.textIndent }
            : {}),
        }),
      );
      return content.length === 0
        ? [Text("", { fontSize: size, lineHeight, margin: [0, 0, spacing * 0.5, 0] })]
        : content;
    }
    case "heading": {
      const level = attribute(node, "level");
      const index = typeof level === "number" && level >= 1 && level <= 6 ? level - 1 : 1;
      const scale = headingSizes[index] ?? 1;
      const align = textAlignOf(node);
      const look: Style = {
        fontSize: size * scale,
        fontWeight: 700,
        lineHeight: 1.25,
        keepWithNext: true,
        margin: [index === 0 ? size * 1.2 : size * 0.9, 0, size * 0.45, 0],
        ...(align === undefined ? {} : { textAlign: align }),
      };
      const content = flow(node.content ?? [], context, spacing, (runs) => Text(runs, look));
      return content.length === 0 ? [Text([], look)] : content;
    }
    case "bulletList":
    case "orderedList":
    case "taskList": {
      const attr = attribute(node, "start");
      const ordered = node.type === "orderedList";
      const start =
        ordered && typeof attr === "number" && Number.isInteger(attr) && attr >= 0 ? attr : 1;
      const marker = ordered
        ? "decimal"
        : (bulletMarkers[context.depth % bulletMarkers.length] ?? "disc");
      const nested = { ...context, depth: context.depth + 1, indent: false };
      const items = node.content ?? [];
      const label = (item: RichTextNode, index: number) =>
        item.type !== "taskItem"
          ? listLabel(marker, start + index)
          : attribute(item, "checked") === true
            ? "[x]"
            : "[ ]";
      const body = (item: RichTextNode) => {
        const content = blocks(item.content ?? [], nested);
        return item.type === "taskItem" && startsWithList(content)
          ? [Text("", { fontSize: size, lineHeight, keepWithNext: true }), ...content]
          : content;
      };
      return [
        List(
          items.map((item) => Stack(body(item), { gap: spacing * 0.35 })),
          {
            marker,
            ...(items.some((item) => item.type === "taskItem")
              ? {
                  markers: items.map(label),
                  markerStyle: { family: mono },
                  markerWidth: size * 2.4,
                }
              : {}),
            ...(start === 1 ? {} : { start }),
            style: { gap: spacing * 0.35, margin: [0, 0, spacing, 0], fontSize: size },
          },
        ),
      ];
    }
    case "listItem":
    case "taskItem":
      return blocks(node.content ?? [], { ...context, indent: false });
    case "blockquote":
      return [
        Stack(blocks(node.content ?? [], { ...context, indent: false }), {
          borderLeftWidth: 2,
          borderColor: "line",
          padding: [2, 0, 2, size],
          margin: [0, 0, spacing, 0],
          color: "muted",
        }),
      ];
    case "codeBlock": {
      const text = plain(node);
      const language = attribute(node, "language");
      const source = text.trim();
      if (language === "mermaid" && source !== "") {
        if (options.onInvalidDiagram !== "codeBlock" || isSupportedDiagram(source))
          return [Diagram(source, { margin: [0, 0, spacing, 0] })];
      }
      if ((language === "math" || language === "latex") && source !== "")
        return [MathFormula(source, { margin: [0, 0, spacing, 0] })];
      const short = text.split("\n").length <= 30;
      return [
        Text(text, {
          family: mono,
          fontSize: size * 0.85,
          lineHeight: 1.4,
          padding: [6, 8, 6, 8],
          margin: [0, 0, spacing, 0],
          ...(short ? { background: "paper", borderRadius: 3 } : {}),
        }),
      ];
    }
    case "horizontalRule":
      return [Rule({ margin: [spacing * 0.5, 0, spacing, 0] })];
    case "image":
      return imageBlock(node, context, spacing);
    case "table": {
      const rows = node.content ?? [];
      const header = rows.filter(
        (row, index) =>
          index === 0 &&
          (row.content ?? []).length > 0 &&
          (row.content ?? []).every((cell) => cell.type === "tableHeader"),
      );
      const grid = tableGrid(rows);
      const cellSize = Math.max(6, size * 0.9);
      const row = (slots: ReadonlyArray<TableSlot>, heading: boolean) =>
        Row(
          slots.map(({ cell, span }) =>
            Stack(
              cell === undefined
                ? []
                : blocks(cell.content ?? [], {
                    ...context,
                    size: cellSize,
                    indent: false,
                    options: { ...options, paragraphSpacing: 2 },
                  }),
              {
                grow: span,
                basis: 1,
                padding: [4, 5, 4, 5],
                ...(heading ? { background: "paper", fontWeight: 700 } : {}),
              },
            ),
          ),
          { borderBottomWidth: 0.6, borderColor: "line", keepTogether: true },
        );
      return [
        Table(
          grid.slice(0, header.length).map((slots) => row(slots, true)),
          grid.slice(header.length).map((slots) => row(slots, false)),
          { margin: [0, 0, spacing, 0] },
        ),
      ];
    }
    case "text":
    case "hardBreak": {
      const runs = inlines([node], context.mono);
      return runs.length === 0 ? [] : [Text(runs, { fontSize: size, lineHeight })];
    }
    default:
      return blocks(node.content ?? [], context);
  }
};

const rootOf = (content: RichTextContent): RichTextNode =>
  "type" in content ? content : { type: "doc", content };

const collectImages = (node: RichTextNode, found: Set<string>) => {
  const source = node.type === "image" ? attribute(node, "src") : undefined;
  if (typeof source === "string" && source !== "") found.add(source);
  for (const child of node.content ?? []) collectImages(child, found);
};

export const richTextImageSources = (content: RichTextContent): ReadonlyArray<string> => {
  const found = new Set<string>();
  collectImages(rootOf(content), found);
  return [...found];
};

type Images = ReadonlyMap<string, Uint8Array>;

const imagesOf = (
  sources: ReadonlyArray<string>,
  known: Readonly<Record<string, Uint8Array>>,
): Result.Result<Images, ComposeError> => {
  const images = new Map<string, Uint8Array>();
  const inline = new InlineImages();
  for (const source of sources) {
    const own = Object.hasOwn(known, source) ? known[source] : undefined;
    const found =
      own === undefined && source.startsWith("data:") ? inline.decode(source) : Result.succeed(own);
    if (Result.isFailure(found)) return Result.fail(found.failure);
    if (found.success === undefined) continue;
    if (!readableImage(found.success))
      return Result.fail(
        new ComposeError({
          code: "unsupportedImage",
          reason: `Rich text image "${imageLabel(source)}" must be a complete PNG, JPEG or WebP file`,
        }),
      );
    images.set(source, found.success);
  }
  return Result.succeed(images);
};

const nodesOf = (content: RichTextContent, options: RichTextOptions, images: Images) =>
  block(rootOf(content), {
    options,
    images,
    size: options.fontSize ?? 10,
    mono: options.monoFamily ?? "Plex Mono",
    depth: 0,
    indent: true,
  });

export const richTextNodes = (
  content: RichTextContent,
  options: RichTextOptions = {},
): ComposeNode[] => {
  const sources = richTextImageSources(content);
  const images = Result.getOrElse(
    imagesOf(sources, options.images ?? {}),
    () => new Map(sources.map((source) => [source, new Uint8Array()])),
  );
  return nodesOf(content, options, images);
};

const formatIssue = SchemaIssue.makeFormatterDefault();

const invalid = ({ issue }: Schema.SchemaError) =>
  new ComposeError({ code: "invalidDocument", reason: formatIssue(issue) });

export const richText = Effect.fn(function* (
  input: unknown,
  options: unknown = {},
  resolveImages?: ImageBatchResolver,
) {
  const content = yield* Schema.decodeUnknownEffect(RichTextContent)(input).pipe(
    Effect.mapError(invalid),
  );
  const settings = yield* Schema.decodeUnknownEffect(RichTextOptionsSchema)(options).pipe(
    Effect.mapError(invalid),
  );
  const sources = richTextImageSources(content);
  const known =
    resolveImages === undefined
      ? (settings.images ?? {})
      : yield* resolveImageBatch(sources, settings.images ?? {}, resolveImages);
  const images = yield* Effect.fromResult(imagesOf(sources, known));
  return nodesOf(content, settings, images);
}, Traced.withSpan("richText"));
