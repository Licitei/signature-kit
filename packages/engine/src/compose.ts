import { Effect, Schema, SchemaIssue } from "effect";
import { PathShape } from "./composition/patterns.js";
import { ComposeError, detectPhotoFormat } from "./composition/config.js";
import { ComposeRuntime, composeSignatureBadge, renderComposition } from "./composition/runtime.js";
import type { ComposeRuntimeService } from "./composition/runtime.js";
import {
  ComposeOptionsSchema,
  DocumentSchema,
  takeDecodedDocument,
  takeDecodedOptions,
} from "./composition/schemas.js";
import type {
  ComposeDocument,
  ComposeNode,
  DitherArt,
  GlyphArt,
  ComposeOptions,
  ComposePage,
  Gradient,
  Inline,
  ListMarker,
  Matrix,
  PathCommand,
  PathSegment,
  PhotoPlacement,
  PhotoSource,
  ShapePaint,
  Style,
  TextStyle,
  VectorShape,
} from "./composition/schemas.js";

export {
  ComposeError,
  ComposeErrorCode,
  composeErrorMessages,
  ComposeErrorMessagesSchema,
  PhotoFormat,
  ThemeSchema,
  detectPhotoFormat,
} from "./composition/config.js";
export type { ComposeErrorMessages, DitherMethod, Theme } from "./composition/config.js";
export {
  AttachmentRelationship,
  ComposeAttachment,
  ComposeOptionsSchema,
  Conformance,
  DocumentSchema,
  BookMasterSchema,
  FirstPageSchema,
  PrintSafeSchema,
  LinkUri,
  ListMarker,
  PhotoAdjustments,
  PhotoFocus,
  PhotoPlacement,
  PhotoSource,
  StyleSchema,
  TextDecoration,
} from "./composition/schemas.js";
export type {
  ComposeDocument,
  ComposeFont,
  DitherArt,
  DitherSource,
  GlyphArt,
  GlyphMarks,
  ComposeNode,
  ComposeOptions,
  ComposePage,
  BookMaster,
  FirstPage,
  PrintSafe,
  Gradient,
  Inline,
  Matrix,
  PathCommand,
  PathSegment,
  ShapePaint,
  Style,
  TextStyle,
  VectorShape,
} from "./composition/schemas.js";
export { listLabel, rasterImage } from "./composition/encode.js";
export {
  LineGrid,
  noiseProfile,
  PathShape,
  PixelGrid,
  RadialTicks,
  RegistrationMarks,
  Rosette,
} from "./composition/patterns.js";

export const createStyles = <const T extends Record<string, Style>>(styles: T): T => styles;

export const cx = (...styles: ReadonlyArray<Style | false | null | undefined>): Style => {
  const result: Style = {};
  for (const style of styles)
    if (typeof style === "object" && style !== null) Object.assign(result, style);
  return result;
};

export const Document = (...pages: readonly ComposePage[]): ComposeDocument => ({ pages });

export const Page = (
  children: readonly ComposeNode[],
  options: Partial<Omit<ComposePage, "body">> = {},
): ComposePage => ({
  size: options.size ?? "A4",
  margins: options.margins ?? 52,
  header: options.header ?? Stack([]),
  footer: options.footer ?? Stack([]),
  body: Stack(children),
  ...(options.style === undefined ? {} : { style: options.style }),
  ...(options.book === undefined ? {} : { book: options.book }),
  ...(options.background === undefined ? {} : { background: options.background }),
  ...(options.firstPage === undefined ? {} : { firstPage: options.firstPage }),
  ...(options.printSafe === undefined ? {} : { printSafe: options.printSafe }),
});

export const Box = (children: readonly ComposeNode[], style: Style = {}): ComposeNode => ({
  kind: "view",
  style,
  children,
});

export const Stack = (children: readonly ComposeNode[], style: Style = {}): ComposeNode =>
  Box(children, { ...style, direction: "column" });

export const Row = (children: readonly ComposeNode[], style: Style = {}): ComposeNode =>
  Box(children, { ...style, direction: "row" });

export const Span = (text: string, style: TextStyle = {}): Inline => ({
  kind: "span",
  text,
  style,
});
export const InlineLink = (text: string, href: string, style: TextStyle = {}): Inline => ({
  kind: "span",
  text,
  style,
  href,
});
export const SoftBreak = (): Inline => ({ kind: "softBreak" });
export const HardBreak = (): Inline => ({ kind: "hardBreak" });
export const RunningHead = (level = 1, style: TextStyle = {}): Inline => ({
  kind: "runningHead",
  level,
  style,
});
export const PageNumber = (style: TextStyle = {}): Inline => ({ kind: "pageNumber", style });
export const TotalPages = (style: TextStyle = {}): Inline => ({ kind: "totalPages", style });

export const Text = (content: Inline | readonly Inline[], style: Style = {}): ComposeNode => ({
  kind: "text",
  style,
  runs: typeof content === "string" || "kind" in content ? [content] : content,
});

export const Heading = (content: Inline | readonly Inline[], style: Style = {}): ComposeNode =>
  Text(content, { fontSize: "title", fontWeight: 700, keepTogether: true, ...style });

export const Paragraph = (content: Inline | readonly Inline[], style: Style = {}): ComposeNode =>
  Text(content, { fontSize: "body", lineHeight: 1.45, widowsOrphans: true, ...style });

export const Table = (
  header: readonly ComposeNode[],
  rows: readonly ComposeNode[],
  style: Style = {},
): ComposeNode => ({ kind: "table", style, header, rows });

export type DataTableColumn<Row> = {
  readonly key?: keyof Row;
  readonly label: string;
  readonly width?: number;
  readonly grow?: number;
  readonly align?: "left" | "center" | "right";
  readonly headerStyle?: Style;
  readonly cellStyle?: Style;
  readonly render?: (row: Row, index: number) => ComposeNode | string | number;
};

export type DataTableProps<Row> = {
  readonly columns: ReadonlyArray<DataTableColumn<Row>>;
  readonly rows: ReadonlyArray<Row>;
  readonly headerStyle?: Style;
  readonly cellStyle?: Style;
  readonly rowStyle?: Style | ((row: Row, index: number) => Style | undefined);
  readonly zebra?: boolean | string;
  readonly repeatHeader?: boolean;
  readonly style?: Style;
};

export const DataTable = <Row>({
  columns,
  rows,
  headerStyle,
  cellStyle,
  rowStyle,
  zebra,
  repeatHeader = true,
  style,
}: DataTableProps<Row>): ComposeNode => {
  const cells = columns.map((column) => {
    const { width, grow, align } = column;
    const layout: Style = {
      ...(width === undefined ? { grow: grow ?? 1, basis: 1 } : { width, shrink: 0 }),
      ...(align === undefined ? {} : { textAlign: align }),
    };
    return {
      column,
      header: Text(column.label, cx(headerStyle, column.headerStyle, layout)),
      body: cx(cellStyle, column.cellStyle, layout),
    };
  });
  const header = Row(cells.map((cell) => cell.header));
  const body = rows.map((row, index) =>
    Row(
      cells.map(({ column, body }) => {
        const value =
          column.render === undefined
            ? String(column.key === undefined ? "" : (row[column.key] ?? ""))
            : column.render(row, index);
        return typeof value === "object"
          ? { ...value, style: cx(value.style, body) }
          : Text(String(value), body);
      }),
      cx(
        zebra !== undefined && zebra !== false && index % 2 === 1
          ? { background: zebra === true ? "tint" : zebra }
          : undefined,
        typeof rowStyle === "function" ? rowStyle(row, index) : rowStyle,
      ),
    ),
  );
  return repeatHeader ? Table([header], body, style) : Table([], [header, ...body], style);
};

export const Image = (
  bytes: Uint8Array,
  style: Style = {},
  fit: "contain" | "cover" = "contain",
): ComposeNode => ({ kind: "image", bytes, fit, style });

export const photoSource = (bytes: Uint8Array): Effect.Effect<PhotoSource, ComposeError> => {
  const format = detectPhotoFormat(bytes);
  return format === undefined
    ? Effect.fail(
        new ComposeError({
          code: "unsupportedImage",
          reason: "Photos must be JPEG, PNG or WebP bytes",
        }),
      )
    : Effect.succeed({ bytes, format });
};

export const Photo = (
  source: PhotoSource,
  options: PhotoPlacement = {},
  style: Style = {},
): ComposeNode => ({ kind: "photo", source, style, ...options });

export const Path = (path: readonly PathCommand[], style: Style): ComposeNode => ({
  kind: "shape",
  style,
  path,
});

export const Rect = (style: Style): ComposeNode => Path([], style);
export const Rule = (style: Style = {}): ComposeNode =>
  Rect({ background: "line", height: 1, ...style });

export const Badge = (label: string, style: Style = {}): ComposeNode =>
  Text(label, {
    color: "accent",
    fontSize: "caption",
    fontWeight: 700,
    background: "tint",
    borderRadius: 4,
    padding: [3, 7, 3, 7],
    keepTogether: true,
    ...style,
  });

export const Link = (
  uri: string,
  children: readonly ComposeNode[],
  style: Style = {},
): ComposeNode => ({ kind: "link", uri, children, style });

export const List = (
  items: readonly ComposeNode[],
  options: {
    readonly marker?: ListMarker;
    readonly start?: number;
    readonly markerWidth?: number;
    readonly markerStyle?: TextStyle;
    readonly style?: Style;
  } = {},
): ComposeNode => ({
  kind: "list",
  marker: options.marker ?? "disc",
  items,
  style: options.style ?? {},
  ...(options.start === undefined ? {} : { start: options.start }),
  ...(options.markerWidth === undefined ? {} : { markerWidth: options.markerWidth }),
  ...(options.markerStyle === undefined ? {} : { markerStyle: options.markerStyle }),
});

export const Anchor = (name: string, style: Style = {}): ComposeNode => ({
  kind: "anchor",
  name,
  field: false,
  style,
});

export const SignatureField = (
  name: string,
  { placeholder = "", ...style }: Style & { readonly placeholder?: string } = {},
): ComposeNode => ({
  kind: "anchor",
  name,
  field: true,
  placeholder,
  style: { height: 48, ...style },
});

export const Rubric = (name: string, style: Style = {}): ComposeNode => ({
  kind: "rubric",
  name,
  style: { height: 22, ...style },
});

export const Layer = (children: readonly ComposeNode[], style: Style = {}): ComposeNode => ({
  kind: "layer",
  style,
  children,
});

export const Clip = (
  children: readonly ComposeNode[],
  style: Style = {},
  path: readonly PathSegment[] = [],
): ComposeNode => ({ kind: "clip", style, path, children });

type DrawingFrame = Pick<Extract<ComposeNode, { kind: "drawing" }>, "fit" | "viewBox">;

export const Drawing = (
  shapes: readonly VectorShape[],
  style: Style = {},
  frame: DrawingFrame = {},
): ComposeNode => ({ kind: "drawing", style, shapes, ...frame });

export const Dither = (art: DitherArt, style: Style = {}): ComposeNode => ({
  kind: "dither",
  style,
  ...art,
});

export const Glyphs = (art: GlyphArt, style: Style = {}): ComposeNode => ({
  kind: "glyphs",
  style,
  ...art,
});

type Radii = number | readonly [number, number];

export const RectShape = (
  origin: readonly [number, number],
  size: readonly [number, number],
  paint: ShapePaint,
  radius: Radii = 0,
): VectorShape => ({ kind: "rect", origin, size, radius, paint });

export const EllipseShape = (
  center: readonly [number, number],
  radius: Radii,
  paint: ShapePaint,
): VectorShape => ({ kind: "ellipse", center, radius, paint });

export const LineShape = (
  from: readonly [number, number],
  to: readonly [number, number],
  paint: ShapePaint,
): VectorShape =>
  PathShape(
    [
      { kind: "move", to: from },
      { kind: "line", to },
    ],
    paint,
  );

export const PolygonShape = (
  points: readonly (readonly [number, number])[],
  paint: ShapePaint,
): VectorShape =>
  PathShape(
    [
      ...points.map((to, index): PathSegment => ({ kind: index === 0 ? "move" : "line", to })),
      { kind: "close" },
    ],
    paint,
  );

type GroupOptions = Omit<Extract<VectorShape, { kind: "group" }>, "children" | "kind">;

export const GroupShape = (
  children: readonly VectorShape[],
  options: GroupOptions = {},
): VectorShape => ({ kind: "group", children, ...options });

type GradientStops = Gradient["stops"];
type GradientOptions = Pick<Gradient, "transform" | "units">;

export const LinearGradient = (
  from: readonly [number, number],
  to: readonly [number, number],
  stops: GradientStops,
  options: GradientOptions = {},
): Gradient => ({ kind: "linear", from, to, stops, ...options });

export const RadialGradient = (
  center: readonly [number, number],
  radius: number,
  stops: GradientStops,
  options: GradientOptions & { focus?: readonly [number, number]; focusRadius?: number } = {},
): Gradient => ({ kind: "radial", center, radius, stops, ...options });

export const translate = (x: number, y: number): Matrix => [1, 0, 0, 1, x, y];
export const scale = (x: number, y: number = x): Matrix => [x, 0, 0, y, 0, 0];
export const rotate = (degrees: number, center: readonly [number, number] = [0, 0]): Matrix => {
  const angle = (degrees * Math.PI) / 180;
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  const [x, y] = center;
  return [cos, sin, -sin, cos, x - cos * x + sin * y, y - sin * x - cos * y];
};
export const multiply = (first: Matrix, then: Matrix): Matrix => [
  first[0] * then[0] + first[1] * then[2],
  first[0] * then[1] + first[1] * then[3],
  first[2] * then[0] + first[3] * then[2],
  first[2] * then[1] + first[3] * then[3],
  first[4] * then[0] + first[5] * then[2] + then[4],
  first[4] * then[1] + first[5] * then[3] + then[5],
];

export const PageBreak = (breakBefore?: Style["breakBefore"]): ComposeNode => ({
  kind: "pageBreak",
  style: breakBefore === undefined ? {} : { breakBefore },
});
export const MathFormula = (source: string, style: Style = {}): ComposeNode => ({
  kind: "math",
  source,
  style,
});
export const Diagram = (source: string, style: Style = {}): ComposeNode => ({
  kind: "diagram",
  source,
  style,
});

const MERMAID_DIRECTIONS = new Set(["TD", "TB", "LR"]);

export const isSupportedDiagram = (source: string) => {
  const header =
    source
      .split("\n")
      .map((line) => line.replace(/%%.*$/, "").trim())
      .find((line) => line !== "") ?? "";
  const [kind = "", direction = "TD"] = header.split(/\s+/);
  return (
    kind === "sequenceDiagram" ||
    kind === "gantt" ||
    ((kind === "flowchart" || kind === "graph") &&
      MERMAID_DIRECTIONS.has(direction.replace(/;+$/, "")))
  );
};

export const KeepTogether = (children: readonly ComposeNode[], style: Style = {}): ComposeNode =>
  Stack(children, { ...style, keepTogether: true });

export { ComposeRuntime, composeSignatureBadge };
export type { ComposeRuntimeService };

const formatIssue = (issue: SchemaIssue.Issue) => SchemaIssue.makeFormatterDefault()(issue);

const emptyOptions: ComposeOptions = {};

const decodeOptions = (options: ComposeOptions) =>
  options === emptyOptions || takeDecodedOptions(options)
    ? Effect.succeed(options)
    : Schema.decodeUnknownEffect(ComposeOptionsSchema, {
        onExcessProperty: "error",
      })(options).pipe(
        Effect.mapError(
          ({ issue }) => new ComposeError({ code: "invalidDocument", reason: formatIssue(issue) }),
        ),
      );

export const composeWithRuntime = Effect.fn(function* (
  runtime: ComposeRuntimeService,
  document: ComposeDocument,
  options: ComposeOptions = emptyOptions,
) {
  const tree = takeDecodedDocument(document)
    ? document
    : yield* Schema.decodeUnknownEffect(DocumentSchema, { onExcessProperty: "error" })(
        document,
      ).pipe(
        Effect.mapError(
          ({ issue }) => new ComposeError({ code: "invalidDocument", reason: formatIssue(issue) }),
        ),
      );
  const settings = yield* decodeOptions(options);
  return yield* renderComposition(runtime, tree, settings, runtime.fonts);
});

export const composeDecoded = Effect.fn("composeDecoded")(function* (
  document: ComposeDocument,
  options: ComposeOptions = emptyOptions,
) {
  const runtime = yield* ComposeRuntime;
  const settings = yield* decodeOptions(options);
  return yield* renderComposition(runtime, document, settings, runtime.fonts);
});

export const compose = Effect.fn(function* (
  document: ComposeDocument,
  options: ComposeOptions = emptyOptions,
) {
  const runtime = yield* ComposeRuntime;
  return yield* composeWithRuntime(runtime, document, options);
});
