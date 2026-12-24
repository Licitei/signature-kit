import { Component, Renderer, View } from "effect/ui";
import { Duration, Effect, Option, Predicate, Schema, SchemaIssue } from "effect";
import { DocumentSchema } from "./compose.js";
import { composeDecoded } from "./compose-decoded.js";
import { uniqueHeading } from "./composition/headings.js";
import { PageStyleSchema } from "./composition/schemas.js";
import type {
  BookMaster,
  ComposeNode,
  ComposeOptions,
  DitherArt,
  GlyphArt,
  ListMarker,
  PathCommand,
  PathSegment,
  PrintSafe,
  PhotoAdjustments,
  PhotoFocus,
  PhotoSource,
  Style,
  TextStyle,
  VectorShape,
} from "./compose.js";
import { ComposeError } from "./composition/config.js";
import type { ErrorCorrection, Symbology } from "./composition/schemas.js";
import * as Traced from "./tracing.js";

export class PdfVoid<
  out Msg,
  out R = never,
  out Tag extends string = string,
> extends View.ElementBuilder<Msg, R, Record<string, unknown>, unknown, Tag> {
  declare readonly "~With"?: PdfVoid<Msg, R | this["~Add"], Tag>;
  style(value: Style): this {
    return this.prop("style", value);
  }
}

export class PdfElement<out Msg, out R = never, out Tag extends string = string> extends PdfVoid<
  Msg,
  R,
  Tag
> {
  declare readonly "~With"?: PdfElement<Msg, R | this["~Add"], Tag>;
  children<This, const C extends ReadonlyArray<View.Input<Msg, unknown>>>(
    this: This,
    ...inputs: C
  ): View.WithRequirements<This, View.Requirements<C[number]>>;
  children(...inputs: ReadonlyArray<View.Input<Msg, unknown>>): unknown {
    return View.withContent(this, inputs);
  }
}

type Edges = NonNullable<Style["padding"]>;
type PageSize = "A4" | "Letter" | readonly [number, number];

export class RunningHeadElement<out Msg, out R = never> extends PdfVoid<Msg, R, "runningHead"> {
  declare readonly "~With"?: RunningHeadElement<Msg, R | this["~Add"]>;
  level(value: number): this {
    return this.prop("level", value);
  }
}

export class PageElement<out Msg, out R = never> extends PdfElement<Msg, R, "page"> {
  declare readonly "~With"?: PageElement<Msg, R | this["~Add"]>;
  size(value: PageSize): this {
    return this.prop("size", value);
  }
  margins(value: Edges): this {
    return this.prop("margins", value);
  }
  firstMargins(value: Edges): this {
    return this.prop("firstMargins", value);
  }
  book(value: BookMaster): this {
    return this.prop("book", value);
  }
  printSafe(value: PrintSafe): this {
    return this.prop("printSafe", value);
  }
}

export class LinkElement<
  out Msg,
  out R = never,
  out Tag extends string = string,
> extends PdfElement<Msg, R, Tag> {
  declare readonly "~With"?: LinkElement<Msg, R | this["~Add"], Tag>;
  href(value: string): this {
    return this.prop("href", value);
  }
}

export class ListElement<out Msg, out R = never> extends PdfElement<Msg, R, "list"> {
  declare readonly "~With"?: ListElement<Msg, R | this["~Add"]>;
  marker(value: ListMarker): this {
    return this.prop("marker", value);
  }
  start(value: number): this {
    return this.prop("start", value);
  }
  markerWidth(value: number): this {
    return this.prop("markerWidth", value);
  }
  markerStyle(value: TextStyle): this {
    return this.prop("markerStyle", value);
  }
}

export class ImageElement<out Msg, out R = never> extends PdfVoid<Msg, R, "image"> {
  declare readonly "~With"?: ImageElement<Msg, R | this["~Add"]>;
  src(value: Uint8Array): this {
    return this.prop("src", value);
  }
  fit(value: "contain" | "cover"): this {
    return this.prop("fit", value);
  }
}

export class PhotoElement<out Msg, out R = never> extends PdfVoid<Msg, R, "photo"> {
  declare readonly "~With"?: PhotoElement<Msg, R | this["~Add"]>;
  source(value: PhotoSource): this {
    return this.prop("source", value);
  }
  fit(value: "contain" | "cover"): this {
    return this.prop("fit", value);
  }
  focus(value: PhotoFocus): this {
    return this.prop("focus", value);
  }
  dpi(value: number): this {
    return this.prop("dpi", value);
  }
  quality(value: number): this {
    return this.prop("quality", value);
  }
  adjustments(value: PhotoAdjustments): this {
    return this.prop("adjustments", value);
  }
}

export class AnchorElement<out Msg, out R = never, out Tag extends string = string> extends PdfVoid<
  Msg,
  R,
  Tag
> {
  declare readonly "~With"?: AnchorElement<Msg, R | this["~Add"], Tag>;
  name(value: string): this {
    return this.prop("name", value);
  }
}

export class ShapeElement<out Msg, out R = never> extends PdfVoid<Msg, R, "shape"> {
  declare readonly "~With"?: ShapeElement<Msg, R | this["~Add"]>;
  path(value: ReadonlyArray<PathCommand>): this {
    return this.prop("path", value);
  }
}

export class ColumnsElement<out Msg, out R = never> extends PdfElement<Msg, R, "columns"> {
  declare readonly "~With"?: ColumnsElement<Msg, R | this["~Add"]>;
  count(value: number): this {
    return this.prop("count", value);
  }
  gap(value: number): this {
    return this.prop("gap", value);
  }
  balance(value: boolean): this {
    return this.prop("balance", value);
  }
}

export class HeadingElement<out Msg, out R = never> extends PdfElement<Msg, R, "heading"> {
  declare readonly "~With"?: HeadingElement<Msg, R | this["~Add"]>;
  id(value: string): this {
    return this.prop("id", value);
  }
  level(value: number): this {
    return this.prop("level", value);
  }
  outline(value: string | boolean): this {
    return this.prop("outline", value);
  }
}

export class TocElement<out Msg, out R = never> extends PdfVoid<Msg, R, "toc"> {
  declare readonly "~With"?: TocElement<Msg, R | this["~Add"]>;
  depth(value: number): this {
    return this.prop("depth", value);
  }
}

export class PageRefElement<out Msg, out R = never> extends PdfVoid<Msg, R, "pageRef"> {
  declare readonly "~With"?: PageRefElement<Msg, R | this["~Add"]>;
  target(value: string): this {
    return this.prop("target", value);
  }
}

export class LeaderElement<out Msg, out R = never> extends PdfVoid<Msg, R, "leader"> {
  declare readonly "~With"?: LeaderElement<Msg, R | this["~Add"]>;
  character(value: string): this {
    return this.prop("character", value);
  }
}

export class MarkElement<out Msg, out R = never> extends PdfVoid<Msg, R, "mark"> {
  declare readonly "~With"?: MarkElement<Msg, R | this["~Add"]>;
  id(value: string): this {
    return this.prop("id", value);
  }
  level(value: number): this {
    return this.prop("level", value);
  }
  title(value: string): this {
    return this.prop("title", value);
  }
}

export class FieldElement<out Msg, out R = never, out Tag extends string = string> extends PdfVoid<
  Msg,
  R,
  Tag
> {
  declare readonly "~With"?: FieldElement<Msg, R | this["~Add"], Tag>;
  name(value: string): this {
    return this.prop("name", value);
  }
  value(value: string): this {
    return this.prop("value", value);
  }
  checked(value: boolean): this {
    return this.prop("checked", value);
  }
  multiline(value: boolean): this {
    return this.prop("multiline", value);
  }
  fontSize(value: number): this {
    return this.prop("fontSize", value);
  }
}

export class SvgElement<
  out Msg,
  out R = never,
  out Tag extends "svg" | "math" | "diagram" = "svg",
> extends PdfVoid<Msg, R, Tag> {
  declare readonly "~With"?: SvgElement<Msg, R | this["~Add"], Tag>;
  source(value: string): this {
    return this.prop("source", value);
  }
}

export class CodeElement<out Msg, out R = never> extends PdfVoid<Msg, R, "code"> {
  declare readonly "~With"?: CodeElement<Msg, R | this["~Add"]>;
  symbology(value: Symbology): this {
    return this.prop("symbology", value);
  }
  data(value: string): this {
    return this.prop("data", value);
  }
  errorCorrection(value: ErrorCorrection): this {
    return this.prop("errorCorrection", value);
  }
  color(value: NonNullable<Style["color"]>): this {
    return this.prop("color", value);
  }
}

export class ClipElement<out Msg, out R = never> extends PdfElement<Msg, R, "clip"> {
  declare readonly "~With"?: ClipElement<Msg, R | this["~Add"]>;
  path(value: ReadonlyArray<PathSegment>): this {
    return this.prop("path", value);
  }
}

export class DrawingElement<out Msg, out R = never> extends PdfVoid<Msg, R, "drawing"> {
  declare readonly "~With"?: DrawingElement<Msg, R | this["~Add"]>;
  shapes(value: ReadonlyArray<VectorShape>): this {
    return this.prop("shapes", value);
  }
  viewBox(value: readonly [number, number, number, number]): this {
    return this.prop("viewBox", value);
  }
  fit(value: "contain" | "cover" | "stretch"): this {
    return this.prop("fit", value);
  }
}

export class DitherElement<out Msg, out R = never> extends PdfVoid<Msg, R, "dither"> {
  declare readonly "~With"?: DitherElement<Msg, R | this["~Add"]>;
  art(value: DitherArt): this {
    return this.prop("art", value);
  }
}

export class GlyphsElement<out Msg, out R = never> extends PdfVoid<Msg, R, "glyphs"> {
  declare readonly "~With"?: GlyphsElement<Msg, R | this["~Add"]>;
  art(value: GlyphArt): this {
    return this.prop("art", value);
  }
}

export class FragmentElement<out Msg, out R = never> extends PdfVoid<Msg, R, "fragment"> {
  declare readonly "~With"?: FragmentElement<Msg, R | this["~Add"]>;
  nodes(value: ReadonlyArray<ComposeNode>): this {
    return this.prop("nodes", value);
  }
}

const Containers = Schema.Literals([
  "document",
  "header",
  "footer",
  "firstHeader",
  "firstFooter",
  "background",
  "firstBackground",
  "view",
  "row",
  "layer",
  "text",
  "thead",
  "table",
  "item",
  "footnote",
]);
type Container = typeof Containers.Type;
const Voids = Schema.Literals([
  "rule",
  "pageBreak",
  "pageNumber",
  "totalPages",
  "br",
  "softBreak",
  "hyphen",
]);
type Void = typeof Voids.Type;

export type Tags<Msg> = {
  readonly [K in Container]: View.Shorthand<PdfElement<Msg, never, K>>;
} & {
  readonly [K in Void]: PdfVoid<Msg, never, K>;
} & {
  readonly runningHead: RunningHeadElement<Msg>;
  readonly page: View.Shorthand<PageElement<Msg>>;
  readonly link: View.Shorthand<LinkElement<Msg, never, "link">>;
  readonly span: View.Shorthand<LinkElement<Msg, never, "span">>;
  readonly list: View.Shorthand<ListElement<Msg>>;
  readonly clip: View.Shorthand<ClipElement<Msg>>;
  readonly drawing: DrawingElement<Msg>;
  readonly dither: DitherElement<Msg>;
  readonly glyphs: GlyphsElement<Msg>;
  readonly image: ImageElement<Msg>;
  readonly photo: PhotoElement<Msg>;
  readonly anchor: AnchorElement<Msg, never, "anchor">;
  readonly signature: AnchorElement<Msg, never, "signature">;
  readonly rubric: AnchorElement<Msg, never, "rubric">;
  readonly shape: ShapeElement<Msg>;
  readonly svg: SvgElement<Msg>;
  readonly math: SvgElement<Msg, never, "math">;
  readonly diagram: SvgElement<Msg, never, "diagram">;
  readonly code: CodeElement<Msg>;
  readonly fragment: FragmentElement<Msg>;
  readonly columns: View.Shorthand<ColumnsElement<Msg>>;
  readonly heading: View.Shorthand<HeadingElement<Msg>>;
  readonly toc: TocElement<Msg>;
  readonly pageRef: PageRefElement<Msg>;
  readonly leader: LeaderElement<Msg>;
  readonly mark: MarkElement<Msg>;
  readonly textField: FieldElement<Msg, never, "textField">;
  readonly checkbox: FieldElement<Msg, never, "checkbox">;
};

export interface Elements extends View.Elements {
  readonly Tags: Tags<this["Msg"]>;
  readonly Host: never;
}

export type H<Msg> = View.WithTags<Msg, unknown, Elements>;

export const name = "pdf";

const container = <K extends Container>(tag: K) =>
  View.shorthand(new PdfElement<never, never, K>(tag));

const tags: Tags<never> = {
  document: container("document"),
  header: container("header"),
  footer: container("footer"),
  firstHeader: container("firstHeader"),
  firstFooter: container("firstFooter"),
  background: container("background"),
  firstBackground: container("firstBackground"),
  view: container("view"),
  row: container("row"),
  layer: container("layer"),
  text: container("text"),
  thead: container("thead"),
  table: container("table"),
  item: container("item"),
  footnote: container("footnote"),
  rule: new PdfVoid("rule"),
  softBreak: new PdfVoid("softBreak"),
  hyphen: new PdfVoid("hyphen"),
  pageBreak: new PdfVoid("pageBreak"),
  runningHead: new RunningHeadElement("runningHead"),
  pageNumber: new PdfVoid("pageNumber"),
  totalPages: new PdfVoid("totalPages"),
  br: new PdfVoid("br"),
  page: View.shorthand(new PageElement("page")),
  link: View.shorthand(new LinkElement("link")),
  span: View.shorthand(new LinkElement("span")),
  list: View.shorthand(new ListElement("list")),
  clip: View.shorthand(new ClipElement("clip")),
  drawing: new DrawingElement("drawing"),
  dither: new DitherElement("dither"),
  glyphs: new GlyphsElement("glyphs"),
  image: new ImageElement("image"),
  photo: new PhotoElement("photo"),
  anchor: new AnchorElement("anchor"),
  signature: new AnchorElement("signature"),
  rubric: new AnchorElement("rubric"),
  shape: new ShapeElement("shape"),
  svg: new SvgElement("svg"),
  math: new SvgElement("math"),
  diagram: new SvgElement("diagram"),
  code: new CodeElement("code"),
  fragment: new FragmentElement("fragment"),
  columns: View.shorthand(new ColumnsElement("columns")),
  heading: View.shorthand(new HeadingElement("heading")),
  toc: new TocElement("toc"),
  pageRef: new PageRefElement("pageRef"),
  leader: new LeaderElement("leader"),
  mark: new MarkElement("mark"),
  textField: new FieldElement("textField"),
  checkbox: new FieldElement("checkbox"),
};

export const vocabulary: View.Vocabulary<Elements> = { name, tags };

export const component: Component.Define<Elements> = Component.withElements(vocabulary);

type Tree = Renderer.ServerNode;
type Record_ = Readonly<Record<string, unknown>>;

const record = (value: unknown): Record_ => (Predicate.isReadonlyObject(value) ? value : {});

const flatten = (nodes: ReadonlyArray<Tree>): Tree[] =>
  nodes.flatMap((node) => (node._tag === "Range" ? flatten(node.children) : [node]));

const elements = (nodes: ReadonlyArray<Tree>) =>
  flatten(nodes).filter((node) => node._tag === "Element");

const invalid = (reason: string) => new ComposeError({ code: "invalidDocument", reason });

const optional = (key: string, value: unknown) => (value === undefined ? {} : { [key]: value });

const stack = (style: unknown, children: ReadonlyArray<unknown>) => ({
  kind: "view",
  style: { ...record(style), direction: "column" },
  children,
});

const inlineControls: Readonly<Record<string, string>> = {
  pageNumber: "pageNumber",
  totalPages: "totalPages",
  br: "hardBreak",
  softBreak: "softBreak",
};

const inlines = (
  nodes: ReadonlyArray<Tree>,
  style: Record_,
  href: unknown,
  out: unknown[],
): Effect.Effect<void, ComposeError> =>
  Effect.gen(function* () {
    for (const node of flatten(nodes)) {
      if (node._tag === "Text") {
        if (node.text.length === 0) continue;
        out.push(
          Object.keys(style).length === 0 && href === undefined
            ? node.text
            : { kind: "span", text: node.text, style, ...optional("href", href) },
        );
        continue;
      }
      if (node._tag !== "Element") continue;
      const control = inlineControls[node.tag];
      if (control !== undefined) {
        out.push({ kind: control, style: { ...style, ...record(node.props.style) } });
        continue;
      }
      if (node.tag === "hyphen") {
        out.push("\u00ad");
        continue;
      }
      if (node.tag === "runningHead") {
        out.push({
          kind: "runningHead",
          level: node.props.level ?? 1,
          style: { ...style, ...record(node.props.style) },
        });
        continue;
      }
      if (node.tag === "pageRef") {
        out.push({
          kind: "pageRef",
          target: node.props.target,
          style: { ...style, ...record(node.props.style) },
        });
        continue;
      }
      if (node.tag === "leader") {
        out.push({
          kind: "leader",
          style: { ...style, ...record(node.props.style) },
          ...optional("character", node.props.character),
        });
        continue;
      }
      if (node.tag === "footnote") {
        const content: unknown[] = [];
        yield* inlines(node.children, record(node.props.style), undefined, content);
        out.push({ kind: "footnote", content, style: { ...style } });
        continue;
      }
      if (node.tag !== "span" && node.tag !== "link") {
        return yield* invalid(`<${node.tag}> cannot be placed inside text`);
      }
      yield* inlines(
        node.children,
        { ...style, ...record(node.props.style) },
        node.props.href ?? href,
        out,
      );
    }
  });

const lowerAll = (
  nodes: ReadonlyArray<Tree>,
  out: unknown[] = [],
): Effect.Effect<unknown[], ComposeError> =>
  Effect.gen(function* () {
    for (const node of flatten(nodes)) {
      if (node._tag === "Text") {
        if (node.text.trim().length > 0) out.push({ kind: "text", style: {}, runs: [node.text] });
        continue;
      }
      if (node._tag !== "Element") continue;
      if (node.tag === "fragment") {
        const nodes: unknown = node.props.nodes;
        if (Array.isArray(nodes)) for (const item of nodes) out.push(item);
        continue;
      }
      out.push(yield* lower(node));
    }
    return out;
  });

const lower = (
  node: Extract<Tree, { readonly _tag: "Element" }>,
): Effect.Effect<unknown, ComposeError> =>
  Effect.gen(function* () {
    const { props } = node;
    const style = record(props.style);
    switch (node.tag) {
      case "view":
      case "item":
        return stack(style, yield* lowerAll(node.children));
      case "row":
        return {
          kind: "view",
          style: { ...style, direction: "row" },
          children: yield* lowerAll(node.children),
        };
      case "layer":
        return { kind: "layer", style, children: yield* lowerAll(node.children) };
      case "clip":
        return {
          kind: "clip",
          style,
          path: props.path ?? [],
          children: yield* lowerAll(node.children),
        };
      case "drawing":
        return {
          kind: "drawing",
          style,
          shapes: props.shapes ?? [],
          ...optional("viewBox", props.viewBox),
          ...optional("fit", props.fit),
        };
      case "dither":
        return { kind: "dither", style, ...record(props.art) };
      case "glyphs":
        return { kind: "glyphs", style, ...record(props.art) };
      case "text": {
        const runs: unknown[] = [];
        yield* inlines(node.children, {}, undefined, runs);
        return { kind: "text", style, runs };
      }
      case "link":
        return {
          kind: "link",
          uri: props.href,
          style,
          children: yield* lowerAll(node.children),
        };
      case "table": {
        const header: unknown[] = [];
        const rows: unknown[] = [];
        for (const child of elements(node.children)) {
          if (child.tag === "thead") yield* lowerAll(child.children, header);
          else yield* lowerAll([child], rows);
        }
        return { kind: "table", style, header, rows };
      }
      case "list": {
        const items = yield* lowerAll(elements(node.children));
        return {
          kind: "list",
          style,
          marker: props.marker ?? "disc",
          items,
          ...optional("start", props.start),
          ...optional("markerWidth", props.markerWidth),
          ...optional("markerStyle", props.markerStyle),
        };
      }
      case "image":
        return { kind: "image", style, bytes: props.src, fit: props.fit ?? "contain" };
      case "photo":
        return {
          kind: "photo",
          style,
          source: props.source,
          ...optional("fit", props.fit),
          ...optional("focus", props.focus),
          ...optional("dpi", props.dpi),
          ...optional("quality", props.quality),
          ...optional("adjustments", props.adjustments),
        };
      case "shape":
        return { kind: "shape", style, path: props.path ?? [] };
      case "math":
      case "diagram":
      case "svg":
        return { kind: node.tag, style, source: props.source };
      case "code":
        return {
          kind: "code",
          style,
          symbology: props.symbology,
          data: props.data,
          ...optional("errorCorrection", props.errorCorrection),
          ...optional("color", props.color),
        };
      case "rule":
        return { kind: "shape", style: { background: "line", height: 1, ...style }, path: [] };
      case "anchor":
      case "signature":
        return {
          kind: "anchor",
          name: props.name,
          field: node.tag === "signature",
          style: node.tag === "signature" ? { height: 48, ...style } : style,
        };
      case "rubric":
        return { kind: "rubric", name: props.name, style: { height: 22, ...style } };
      case "pageBreak":
        return { kind: "pageBreak", style };
      case "columns":
        return {
          kind: "columns",
          style,
          count: props.count ?? 2,
          ...optional("columnGap", props.gap),
          ...optional("balance", props.balance),
          children: yield* lowerAll(node.children),
        };
      case "mark":
        return {
          kind: "mark",
          style: {},
          id: props.id,
          ...optional("level", props.level),
          ...optional("title", props.title),
        };
      case "heading": {
        const runs: unknown[] = [];
        yield* inlines(node.children, {}, undefined, runs);
        const level = typeof props.level === "number" ? props.level : 1;
        const title =
          typeof props.outline === "string"
            ? props.outline
            : runs.map((run) => (typeof run === "string" ? run : text(run))).join("");
        const { breakBefore, ...look } = style;
        return {
          kind: "view",
          style: {
            direction: "column",
            keepTogether: true,
            keepWithNext: true,
            ...optional("breakBefore", breakBefore),
          },
          children: [
            {
              kind: "mark",
              style: {},
              ...optional("id", props.id),
              level,
              title: title.trim(),
              [headingMark]:
                props.outline === true || typeof props.outline === "string"
                  ? "outline"
                  : props.id === undefined
                    ? "style"
                    : "anchor",
            },
            { kind: "text", style: { ...headingStyle(level), ...look }, runs },
          ],
        };
      }
      case "toc":
        return { kind: "toc", depth: props.depth ?? 2, style };
      case "textField":
      case "checkbox":
        return {
          kind: "field",
          fieldType: node.tag === "checkbox" ? "checkbox" : "text",
          name: props.name,
          style:
            node.tag === "checkbox"
              ? { width: 12, height: 12, ...style }
              : { height: 22, ...style },
          ...optional("value", props.value),
          ...optional("checked", props.checked),
          ...optional("multiline", props.multiline),
          ...optional("fontSize", props.fontSize),
        };
      default:
        return yield* invalid(`<${node.tag}> is not a block element`);
    }
  });

const pageStyleKeys: ReadonlySet<string> = new Set(Object.keys(PageStyleSchema.fields));

const section = (
  page: Extract<Tree, { readonly _tag: "Element" }>,
): Effect.Effect<unknown, ComposeError> =>
  Effect.gen(function* () {
    const bands: Record<string, unknown> = {};
    const body: Tree[] = [];
    for (const child of flatten(page.children)) {
      if (
        child._tag === "Element" &&
        [
          "header",
          "footer",
          "firstHeader",
          "firstFooter",
          "background",
          "firstBackground",
        ].includes(child.tag)
      ) {
        if (bands[child.tag] !== undefined)
          return yield* invalid(`Duplicate <${child.tag}> on page`);
        bands[child.tag] = stack(child.props.style, yield* lowerAll(child.children));
      } else body.push(child);
    }
    const first = {
      ...optional("header", bands.firstHeader),
      ...optional("footer", bands.firstFooter),
      ...optional("background", bands.firstBackground),
      ...optional("margins", page.props.firstMargins),
    };
    const style = Object.entries(record(page.props.style));
    const inherited = style.filter(([key]) => pageStyleKeys.has(key));
    return {
      size: page.props.size ?? "A4",
      margins: page.props.margins ?? 52,
      header: bands.header ?? stack({}, []),
      footer: bands.footer ?? stack({}, []),
      body: stack(
        Object.fromEntries(style.filter(([key]) => !pageStyleKeys.has(key))),
        yield* lowerAll(body),
      ),
      ...(inherited.length === 0 ? {} : { style: Object.fromEntries(inherited) }),
      ...optional("background", bands.background),
      ...optional("printSafe", page.props.printSafe),
      ...optional("book", page.props.book),
      ...(Object.keys(first).length === 0 ? {} : { firstPage: first }),
    };
  });

const text = (run: unknown): string => {
  const value = record(run);
  return typeof value.text === "string" ? value.text : "";
};

const slug = (title: string): string =>
  `h-${
    title
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 96) || "section"
  }`;

const headingStyle = (level: number): Record<string, unknown> =>
  level <= 1
    ? { fontSize: 17, fontWeight: 600, lineHeight: 1.2, margin: [14, 0, 6, 0] }
    : level === 2
      ? { fontSize: 13, fontWeight: 600, lineHeight: 1.25, margin: [10, 0, 4, 0] }
      : { fontSize: 11, fontWeight: 600, lineHeight: 1.3, margin: [6, 0, 2, 0] };

type Entry = { readonly id: string; readonly level: number; readonly title: string };

const visit = (value: unknown, found: Entry[]): void => {
  if (Array.isArray(value)) {
    for (const item of value) visit(item, found);
    return;
  }
  if (!Predicate.isReadonlyObject(value)) return;
  const node = record(value);
  if (
    node.kind === "mark" &&
    typeof node.id === "string" &&
    typeof node.level === "number" &&
    node.level > 0
  ) {
    found.push({
      id: node.id,
      level: node.level,
      title: typeof node.title === "string" ? node.title : node.id,
    });
  }
  for (const key of ["children", "items", "header", "rows"]) visit(node[key], found);
};

const tocEntry = (entry: Entry, style: Record_) => ({
  kind: "text",
  style: {
    padding: [0, 0, 0, (entry.level - 1) * 14],
    margin: [entry.level === 1 ? 5 : 1, 0, 0, 0],
    fontWeight: entry.level === 1 ? 600 : 400,
    fontVariantNumeric: ["tabular-nums"],
    ...style,
  },
  runs: [
    { kind: "span", text: entry.title, style: {}, href: `#${entry.id}` },
    "\u2002",
    { kind: "leader", style: { color: "muted", fontWeight: 400 } },
    "\u2002",
    { kind: "pageRef", target: entry.id, style: { fontWeight: 400 } },
  ],
});

const fillToc = (value: unknown, entries: readonly Entry[]): unknown => {
  if (Array.isArray(value)) return value.map((item) => fillToc(item, entries));
  if (!Predicate.isReadonlyObject(value)) return value;
  const node = record(value);
  if (node.kind === "toc") {
    const depth = typeof node.depth === "number" ? node.depth : 2;
    return {
      kind: "view",
      style: { direction: "column", gap: 2 },
      children: entries
        .filter((entry) => entry.level <= depth)
        .map((entry) => tocEntry(entry, record(node.style))),
    };
  }
  const next: Record<string, unknown> = { ...node };
  for (const key of ["children", "items", "header", "rows"]) {
    if (key in node) next[key] = fillToc(node[key], entries);
  }
  return next;
};

const headingMark = "~heading";
const nested = ["children", "items", "header", "rows", "body", "footer", "background", "firstPage"];

const survey = (value: unknown, ids: Map<string, number>): boolean => {
  if (Array.isArray(value)) return value.map((item) => survey(item, ids)).includes(true);
  if (!Predicate.isReadonlyObject(value)) return false;
  const node = record(value);
  if (node.kind === "mark" && typeof node.id === "string") ids.set(node.id, 0);
  return nested.map((key) => survey(node[key], ids)).includes(true) || node.kind === "toc";
};

type Destinations = { readonly ids: Map<string, number>; readonly used: Set<string> };

const destinationId = (node: Record_, { ids, used }: Destinations): unknown => {
  if (typeof node.id !== "string") return node.id;
  const id = used.has(node.id) ? uniqueHeading(ids, node.id) : node.id;
  used.add(id);
  return id;
};

const settle = (value: unknown, toc: boolean, destinations: Destinations): unknown => {
  if (Array.isArray(value)) {
    return value
      .map((item) => settle(item, toc, destinations))
      .filter((item) => item !== undefined);
  }
  if (!Predicate.isReadonlyObject(value)) return value;
  const { [headingMark]: role, ...node } = record(value);
  if (role === "style" && !toc) return undefined;
  if (node.kind === "mark")
    return {
      ...node,
      id:
        role !== undefined && node.id === undefined
          ? uniqueHeading(destinations.ids, slug(String(node.title)))
          : destinationId(node, destinations),
      ...(role === "anchor" && !toc ? { level: 0 } : {}),
    };
  const next: Record<string, unknown> = { ...node };
  for (const key of nested) {
    if (key in node) next[key] = settle(node[key], toc, destinations);
  }
  return next;
};

const formatIssue = SchemaIssue.makeFormatterDefault();

export const lowerTree = Effect.fn(function* (nodes: ReadonlyArray<Tree>) {
  const pages: unknown[] = [];
  const roots = flatten(nodes).flatMap((node) =>
    node._tag === "Element" && node.tag === "document" ? flatten(node.children) : [node],
  );
  for (const node of roots) {
    if (node._tag !== "Element") continue;
    if (node.tag !== "page") return yield* invalid(`<${node.tag}> must be inside a page`);
    pages.push(yield* section(node));
  }
  const ids = new Map<string, number>();
  const toc = survey(pages, ids);
  const destinations = { ids, used: new Set<string>() };
  const settled = pages.map((page) => settle(page, toc, destinations));
  const entries: Entry[] = [];
  for (const page of settled) visit(record(page).body, entries);
  return yield* Schema.decodeUnknownEffect(DocumentSchema, { onExcessProperty: "error" })({
    pages: settled.map((page) => {
      const value = record(page);
      return { ...value, body: fillToc(value.body, entries) };
    }),
  }).pipe(Effect.mapError(({ issue }) => invalid(formatIssue(issue))));
}, Traced.withSpan("lowerTree"));

const printBudget = Duration.seconds(2);
const LayerStatuses = Schema.Record(Schema.String, Schema.String);
const DeferredPaths = Schema.Array(Schema.String);
const isLayerStatuses = Schema.is(LayerStatuses);
const isDeferredPaths = Schema.is(DeferredPaths);

const QueryEntry = Schema.Union([
  Schema.Tuple([Schema.String, Schema.Literal(0), Schema.Unknown, Schema.Finite]),
  Schema.Tuple([Schema.String, Schema.Literal(1), Schema.Array(Schema.Unknown), Schema.Finite]),
]);
const QueryState = Schema.Record(Schema.String, Schema.Array(QueryEntry));
const decodeQueryState = Schema.decodeUnknownOption(QueryState);

const structuralSegments = (path: string, at: number): string => {
  if (at >= path.length) return "";
  const open = path.indexOf("[", at);
  if (open === -1) return path.slice(at);
  const close = path.indexOf("]/", open + 1);
  const head = `${path.slice(at, open + 1)}]`;
  return close === -1 ? head : head + structuralSegments(path, close + 1);
};

const structuralPath = (path: string): string => structuralSegments(path, 0);

const unsettledPath = (state: Renderer.State): string | undefined => {
  const deferred = state["~deferred"];
  if (isDeferredPaths(deferred) && deferred[0] !== undefined) return structuralPath(deferred[0]);
  const statuses = state["~status"];
  const path = isLayerStatuses(statuses) ? Object.keys(statuses)[0] : undefined;
  return path === undefined ? undefined : structuralPath(path);
};

const failedQuery = (state: Renderer.State): string | undefined => {
  const queries = state["~query"];
  if (queries === undefined) return undefined;
  const decoded = decodeQueryState(queries);
  if (Option.isNone(decoded)) return "~query";
  for (const [query, entries] of Object.entries(decoded.value)) {
    const failed = entries.findIndex((entry) => entry[1] === 1);
    if (failed !== -1) return `${query} entry ${failed}`;
  }
  return undefined;
};

export const renderDocument = Effect.fn(function* <
  Name extends string,
  Props,
  Model,
  Msg,
  Events,
  R,
>(
  view: Component.Members<Name, Props, Model, Msg, Events, R, Elements, unknown>,
  props: Component.PropsInput<Props>,
) {
  const rendered = yield* Renderer.prerender(view, props, {
    elements: [name],
    budget: Duration.infinity,
  }).pipe(
    Effect.timeoutOrElse({
      duration: printBudget,
      orElse: () =>
        Effect.fail(
          new ComposeError({
            code: "invalidDocument",
            reason: `The document view did not finish loading within ${Duration.format(printBudget)}`,
          }),
        ),
    }),
  );
  const [failure] = rendered.failures;
  if (failure !== undefined) {
    return yield* new ComposeError({
      code: "invalidDocument",
      reason: `The document view failed at ${structuralPath(failure.path)} in ${failure.in}`,
    });
  }
  const query = failedQuery(rendered.state);
  if (query !== undefined) {
    return yield* new ComposeError({
      code: "invalidDocument",
      reason: `The document view query failed at ${query}`,
    });
  }
  const unsettled = unsettledPath(rendered.state);
  if (unsettled !== undefined) {
    return yield* new ComposeError({
      code: "invalidDocument",
      reason: `The document view could not be printed completely at ${unsettled}`,
    });
  }
  return yield* lowerTree(rendered.nodes);
}, Traced.withSpan("renderDocument"));

export const composeView = Effect.fn(function* <Name extends string, Props, Model, Msg, Events, R>(
  view: Component.Members<Name, Props, Model, Msg, Events, R, Elements, unknown>,
  props: Component.PropsInput<Props>,
  options: ComposeOptions = {},
) {
  const document = yield* renderDocument(view, props);
  return yield* composeDecoded(document, options, "view");
}, Traced.withSpan("composeView"));

const StaticModel = Schema.Struct({});

export type StaticPdfRender<R = never> = (h: H<never>) => View.Content<never, R>;

export const staticPdf = <R = never>(render: StaticPdfRender<R>) =>
  component({
    name: "StaticPdf",
    props: StaticModel,
    model: StaticModel,
    message: Schema.Never,
  }).make({
    init: () => ({}),
    update: ($) => $.model,
    view: (h) => render(h),
  });

export const renderView = <R = never>(render: StaticPdfRender<R>) =>
  renderDocument(staticPdf(render), {});
