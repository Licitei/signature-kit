import { Effect, Schema, SchemaIssue } from "effect";
import {
  Diagram,
  HardBreak,
  Image,
  isSupportedDiagram,
  List,
  MathFormula,
  Rule,
  Stack,
  Table,
  Text,
  Row,
} from "./compose.js";
import type { ComposeNode, Inline, ListMarker, Style, TextStyle } from "./compose.js";
import { ComposeError } from "./composition/config.js";
import { rasterImage } from "./composition/encode.js";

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
});
export type RichTextOptions = typeof RichTextOptionsSchema.Type;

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

const textAlignOf = (node: RichTextNode): Style["textAlign"] => {
  const value = attribute(node, "textAlign");
  return alignments.find((alignment) => alignment === value);
};

const markStyle = (marks: ReadonlyArray<RichTextMark>, mono: string) => {
  let style: TextStyle = {};
  let href: string | undefined;
  for (const mark of marks) {
    switch (mark.type) {
      case "bold":
      case "strong":
        style = { ...style, fontWeight: 700 };
        break;
      case "italic":
      case "em":
        style = { ...style, fontStyle: "italic" };
        break;
      case "underline":
        style =
          style.textDecoration === "lineThrough"
            ? style
            : { ...style, textDecoration: "underline" };
        break;
      case "strike":
        style = { ...style, textDecoration: "lineThrough" };
        break;
      case "code":
        style = { ...style, family: mono, fontSize: "small" };
        break;
      case "textStyle": {
        const color = attribute(mark, "color");
        if (typeof color === "string" && hex.test(color)) style = { ...style, color };
        break;
      }
      case "link": {
        const target = attribute(mark, "href");
        if (typeof target === "string" && /^(https?:\/\/|mailto:|tel:)\S+$/.test(target)) {
          href = target;
          style = { color: "accent", textDecoration: "underline", ...style };
        }
        break;
      }
    }
  }
  return { style, href };
};

const mentionName = (node: RichTextNode) => {
  const label = attribute(node, "label");
  if (typeof label === "string" && label.trim() !== "") return label.trim();
  const id = attribute(node, "id");
  return typeof id === "string" && id.trim() !== "" ? id.trim() : undefined;
};

const inlines = (nodes: ReadonlyArray<RichTextNode>, mono: string): Inline[] => {
  const out: Inline[] = [];
  for (const node of nodes) {
    if (node.type === "hardBreak") {
      out.push(HardBreak());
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
    if (node.content !== undefined) out.push(...inlines(node.content, mono));
  }
  return out;
};

const plain = (node: RichTextNode): string =>
  node.text ?? (node.content ?? []).map(plain).join(node.type === "paragraph" ? "\n" : "");

type Context = {
  readonly options: RichTextOptions;
  readonly size: number;
  readonly mono: string;
  readonly depth: number;
  readonly indent: boolean;
};

const headingSizes = [1.6, 1.35, 1.15, 1.05, 1, 1];

const blocks = (nodes: ReadonlyArray<RichTextNode>, context: Context): ComposeNode[] =>
  nodes.flatMap((node) => block(node, context));

const block = (node: RichTextNode, context: Context): ComposeNode[] => {
  const { options, size, mono } = context;
  const lineHeight = options.lineHeight ?? 1.45;
  const spacing = options.paragraphSpacing ?? size * 0.6;
  switch (node.type) {
    case "doc":
      return blocks(node.content ?? [], context);
    case "paragraph": {
      const runs = inlines(node.content ?? [], mono);
      const align = textAlignOf(node) ?? options.textAlign;
      if (runs.length === 0)
        return [Text("", { fontSize: size, lineHeight, margin: [0, 0, spacing * 0.5, 0] })];
      return [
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
      ];
    }
    case "heading": {
      const level = attribute(node, "level");
      const index = typeof level === "number" && level >= 1 && level <= 6 ? level - 1 : 1;
      const scale = headingSizes[index] ?? 1;
      const align = textAlignOf(node);
      return [
        Text(inlines(node.content ?? [], mono), {
          fontSize: size * scale,
          fontWeight: 700,
          lineHeight: 1.25,
          keepWithNext: true,
          margin: [index === 0 ? size * 1.2 : size * 0.9, 0, size * 0.45, 0],
          ...(align === undefined ? {} : { textAlign: align }),
        }),
      ];
    }
    case "bulletList":
    case "orderedList":
    case "taskList": {
      const ordered = node.type === "orderedList";
      const start = attribute(node, "start");
      const nested = { ...context, depth: context.depth + 1, indent: false };
      const items = (node.content ?? []).map((item) => {
        const children = blocks(item.content ?? [], nested);
        if (item.type !== "taskItem") return Stack(children, { gap: spacing * 0.35 });
        const mark = attribute(item, "checked") === true ? "[x] " : "[ ] ";
        return Stack([Text(mark, { fontSize: size, family: mono }), ...children], {
          direction: "row",
          gap: 2,
        });
      });
      return [
        List(items, {
          marker: ordered
            ? "decimal"
            : node.type === "taskList"
              ? "none"
              : (bulletMarkers[context.depth % bulletMarkers.length] ?? "disc"),
          ...(ordered && typeof start === "number" && Number.isInteger(start) && start >= 0
            ? { start }
            : {}),
          style: { gap: spacing * 0.35, margin: [0, 0, spacing, 0], fontSize: size },
        }),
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
    case "image": {
      const source = attribute(node, "src");
      const bytes = typeof source === "string" ? options.images?.[source] : undefined;
      if (bytes === undefined || !rasterImage(bytes)) return [];
      return [Image(bytes, { maxWidth: "100%", margin: [0, 0, spacing, 0] })];
    }
    case "table": {
      const rows = node.content ?? [];
      const header = rows.filter(
        (row, index) =>
          index === 0 &&
          (row.content ?? []).length > 0 &&
          (row.content ?? []).every((cell) => cell.type === "tableHeader"),
      );
      const body = rows.slice(header.length);
      const cellSize = Math.max(6, size * 0.9);
      const row = (source: RichTextNode, heading: boolean) =>
        Row(
          (source.content ?? []).map((cell) => {
            const span = attribute(cell, "colspan");
            const weight = typeof span === "number" && span > 1 ? span : 1;
            return Stack(
              blocks(cell.content ?? [], {
                ...context,
                size: cellSize,
                indent: false,
                options: { ...options, paragraphSpacing: 2 },
              }),
              {
                grow: weight,
                basis: 1,
                padding: [4, 5, 4, 5],
                ...(heading ? { background: "paper", fontWeight: 700 } : {}),
              },
            );
          }),
          { borderBottomWidth: 0.6, borderColor: "line", keepTogether: true },
        );
      return [
        Table(
          header.map((source) => row(source, true)),
          body.map((source) => row(source, false)),
          { margin: [0, 0, spacing, 0] },
        ),
      ];
    }
    case "text":
    case "hardBreak": {
      const runs = inlines([node], mono);
      return runs.length === 0 ? [] : [Text(runs, { fontSize: size, lineHeight })];
    }
    default:
      return blocks(node.content ?? [], context);
  }
};

export const richTextNodes = (
  document: RichTextNode,
  options: RichTextOptions = {},
): ComposeNode[] =>
  block(document, {
    options,
    size: options.fontSize ?? 10,
    mono: options.monoFamily ?? "Plex Mono",
    depth: 0,
    indent: true,
  });

const formatIssue = SchemaIssue.makeFormatterDefault();

export const richText = Effect.fn("richText")(
  function* (input: unknown, options: unknown = {}) {
    const document = yield* Schema.decodeUnknownEffect(RichTextNode)(input);
    const settings = yield* Schema.decodeUnknownEffect(RichTextOptionsSchema)(options);
    return richTextNodes(document, settings);
  },
  Effect.mapError(
    ({ issue }) => new ComposeError({ code: "invalidDocument", reason: formatIssue(issue) }),
  ),
);
