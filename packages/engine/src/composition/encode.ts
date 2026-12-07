import { Effect } from "effect";
import { ComposeError } from "./config.js";
import type {
  ComposeDocument,
  ComposeFont,
  ComposeNode,
  ComposeOptions,
  Inline,
  PathCommand,
  PlotAxis,
  PlotLabel,
  PlotMark,
  Style,
  TextStyle,
} from "./config.js";

const spacing = { xs: 4, sm: 8, md: 12, lg: 18, xl: 26, xxl: 40 };
const sizes = { caption: 8, small: 9, body: 11, subtitle: 15, title: 24, display: 37 };
const palette = new Map(
  Object.entries({
    ink: 0x142127,
    muted: 0x54666a,
    paper: 0xf6f8f7,
    line: 0xd4dedb,
    accent: 0x126759,
    tint: 0xe8f2ee,
    white: 0xffffff,
  }),
);
const justify = ["start", "center", "end", "space-between", "space-around"];
const align = ["stretch", "start", "center", "end", "baseline"];
const textAlign = ["left", "center", "right", "justify"];
const controls = ["span", "hardBreak", "softBreak", "pageNumber", "totalPages"];
const noColor = 0xffffffff;
const symbologies = ["qr", "code128", "ean13", "itf"];
const levels = ["L", "M", "Q", "H"];
const hatches = ["none", "forward", "backward", "cross", "horizontal"];
const ends = ["none", "top", "right", "bottom", "left"];
const shapes = ["circle", "square", "diamond", "triangle"];
const placements = ["above", "right", "center", "below", "left", "end", "cap", "tip", "middle"];
const utf8 = new TextEncoder();

class Wire {
  private buffer = new Uint8Array(4096);
  private view = new DataView(this.buffer.buffer);
  private offset = 0;

  private take(length: number): number {
    const start = this.offset;
    this.offset += length;
    if (this.offset > this.buffer.length) {
      const next = new Uint8Array(Math.max(this.offset, this.buffer.length * 2));
      next.set(this.buffer);
      this.buffer = next;
      this.view = new DataView(next.buffer);
    }
    return start;
  }

  byte(value: number): void {
    const offset = this.take(1);
    this.view.setUint8(offset, value);
  }

  word(value: number): void {
    const offset = this.take(4);
    this.view.setUint32(offset, value, true);
  }

  number(value: number): void {
    const offset = this.take(8);
    this.view.setFloat64(offset, value, true);
  }

  bytes(value: Uint8Array): void {
    const start = this.take(value.length);
    this.buffer.set(value, start);
  }

  blob(value: Uint8Array): void {
    this.word(value.length);
    this.bytes(value);
  }

  text(value: string): void {
    this.blob(utf8.encode(value));
  }

  finish(): Uint8Array {
    return this.buffer.subarray(0, this.offset);
  }
}

type Space = NonNullable<Style["gap"]>;
const space = (value: Space): number => (typeof value === "number" ? value : spacing[value]);
const color = (colors: ReadonlyMap<string, number>, value: NonNullable<Style["color"]>): number =>
  value.startsWith("#") ? Number.parseInt(value.slice(1), 16) : (colors.get(value) ?? noColor);
const dimension = (value: Style["width"]): number =>
  typeof value === "string" ? -Number.parseFloat(value) : (value ?? 0);
const fontSize = (value: NonNullable<TextStyle["fontSize"]>): number =>
  typeof value === "number" ? value : sizes[value];

function edges(wire: Wire, value: NonNullable<Style["padding"]>): void {
  const values = typeof value === "object" ? value : [value, value, value, value];
  for (const edge of values) wire.number(space(edge));
}

function style(wire: Wire, value: Style, colors: ReadonlyMap<string, number>): void {
  const rotate = value.rotate ?? 0;
  const flags =
    (value.direction === "row" ? 0 : 1) |
    (value.wrap === true ? 2 : 0) |
    (value.keepTogether === true ? 4 : 0) |
    (value.widowsOrphans === true ? 8 : 0) |
    (rotate === 0 ? 0 : 16) |
    (value.fitSingleLine === true ? 32 : 0);
  wire.byte(flags);
  wire.byte(justify.indexOf(value.justify ?? "start"));
  wire.byte(align.indexOf(value.align ?? "stretch"));
  wire.byte(textAlign.indexOf(value.textAlign ?? "left"));
  wire.word(value.background === undefined ? noColor : color(colors, value.background));
  const border = value.borderColor ?? (value.borderWidth === undefined ? undefined : "line");
  wire.word(border === undefined ? noColor : color(colors, border));
  for (const measure of [
    value.width,
    value.height,
    value.minWidth,
    value.maxWidth,
    value.minHeight,
    value.maxHeight,
  ]) {
    wire.number(dimension(measure));
  }
  edges(wire, value.margin ?? 0);
  edges(wire, value.padding ?? 0);
  wire.number(space(value.gap ?? 0));
  wire.number(value.borderRadius ?? 0);
  wire.number(value.borderWidth ?? (value.borderColor === undefined ? 0 : 1));
  wire.number(value.opacity ?? 1);
  wire.number(value.grow ?? 0);
  wire.number(value.shrink ?? 1);
  wire.number(dimension(value.basis));
  wire.number(value.lineHeight ?? 1.24);
  if (rotate !== 0) wire.number(rotate);
}

function pathCommand(wire: Wire, command: PathCommand): void {
  switch (command.kind) {
    case "move":
    case "line":
      wire.byte(command.kind === "move" ? 0 : 1);
      for (const position of command.point) wire.number(position);
      break;
    case "curve":
      wire.byte(2);
      for (const point of command.via) for (const position of point) wire.number(position);
      break;
    case "close":
      wire.byte(3);
      break;
  }
}

function faceKey(font: Pick<ComposeFont, "family" | "style" | "weight">): string {
  return `${font.family}/${font.style}/${font.weight}`;
}

class Encoder {
  readonly wire = new Wire();
  readonly fonts: Uint8Array[] = [];
  readonly images: Uint8Array[] = [];
  private readonly fontIndexes = new Map<string, number>();
  private readonly imageIndexes = new Map<Uint8Array, number>();
  private readonly catalog: ReadonlyMap<string, ComposeFont>;
  private readonly colors: ReadonlyMap<string, number>;
  private readonly family: string;

  constructor(fonts: readonly ComposeFont[], colors: ReadonlyMap<string, number>, family: string) {
    this.catalog = new Map(fonts.map((font) => [faceKey(font), font]));
    this.colors = colors;
    this.family = family;
  }

  face(font: Pick<ComposeFont, "family" | "style" | "weight">): number | undefined {
    const key = faceKey(font);
    const previous = this.fontIndexes.get(key);
    if (previous !== undefined) return previous;
    const asset = this.catalog.get(key);
    if (asset === undefined) return undefined;
    const index = this.fonts.length;
    this.fonts.push(asset.bytes);
    this.fontIndexes.set(key, index);
    return index;
  }

  private *run(value: Inline, parent: TextStyle) {
    const { wire } = this;
    const appearance = typeof value === "string" ? parent : { ...parent, ...value.style };
    const family = appearance.family ?? this.family;
    const styleName = appearance.fontStyle ?? "normal";
    const weight = appearance.fontWeight ?? 400;
    const kind = typeof value === "string" ? 0 : controls.indexOf(value.kind);
    const face = kind === 1 || kind === 2 ? 0 : this.face({ family, style: styleName, weight });
    if (face === undefined) {
      return yield* new ComposeError({
        code: "invalidFont",
        reason: `Missing font face ${family} ${weight} ${styleName}`,
      });
    }
    const decoration =
      appearance.textDecoration === "underline"
        ? 1
        : appearance.textDecoration === "lineThrough"
          ? 2
          : 0;
    wire.byte(kind | (decoration === 0 ? 0 : 128));
    if (decoration !== 0) wire.byte(decoration);
    wire.word(face);
    wire.number(fontSize(appearance.fontSize ?? "body"));
    wire.number(appearance.letterSpacing ?? 0);
    wire.word(color(this.colors, appearance.color ?? "ink"));
    wire.text(typeof value === "string" ? value : value.kind === "span" ? value.text : "");
  }

  private image(bytes: Uint8Array): number {
    const prior = this.imageIndexes.get(bytes);
    if (prior !== undefined) return prior;
    const index = this.images.length;
    this.images.push(bytes);
    this.imageIndexes.set(bytes, index);
    return index;
  }

  private *children(nodes: readonly ComposeNode[], parent: TextStyle, depth: number) {
    this.wire.word(nodes.length);
    for (const node of nodes) yield* this.node(node, parent, depth);
  }

  *node(node: ComposeNode, parent: TextStyle, depth: number): Effect.fn.Return<void, ComposeError> {
    if (depth > 48)
      return yield* new ComposeError({
        code: "invalidDocument",
        reason: "Compose tree is too deep",
      });
    const { wire } = this;
    const appearance = { ...parent, ...node.style };
    switch (node.kind) {
      case "view":
        wire.byte(0);
        style(wire, node.style, this.colors);
        yield* this.children(node.children, appearance, depth + 1);
        return;
      case "text":
        wire.byte(1);
        style(wire, node.style, this.colors);
        wire.word(node.runs.length);
        for (const run of node.runs) yield* this.run(run, appearance);
        return;
      case "image":
        wire.byte(2);
        style(wire, node.style, this.colors);
        wire.word(this.image(node.bytes));
        wire.byte(node.fit === "cover" ? 1 : 0);
        return;
      case "shape":
        wire.byte(3);
        style(wire, node.style, this.colors);
        wire.word(node.path.length);
        for (const command of node.path) pathCommand(wire, command);
        return;
      case "anchor":
        wire.byte(4);
        style(wire, node.style, this.colors);
        wire.text(node.name);
        wire.byte(node.field ? 1 : 0);
        return;
      case "pageBreak":
        wire.byte(5);
        style(wire, node.style, this.colors);
        return;
      case "table":
        wire.byte(6);
        style(wire, node.style, this.colors);
        wire.word(node.header.length);
        yield* this.children([...node.header, ...node.rows], appearance, depth + 1);
        return;
      case "link":
        wire.byte(7);
        style(wire, node.style, this.colors);
        wire.text(node.uri);
        yield* this.children(node.children, appearance, depth + 1);
        return;
      case "svg":
      case "code":
      case "plot":
        wire.byte(20);
        style(wire, node.style, this.colors);
        wire.blob(yield* this.graphic(node, appearance));
        return;
    }
  }

  private *graphic(
    node: Extract<ComposeNode, { readonly kind: "svg" | "code" | "plot" }>,
    appearance: TextStyle,
  ) {
    const payload = new Wire();
    switch (node.kind) {
      case "svg":
        payload.byte(0);
        payload.bytes(utf8.encode(node.source));
        break;
      case "code":
        payload.byte(1);
        payload.byte(symbologies.indexOf(node.symbology));
        payload.byte(levels.indexOf(node.errorCorrection ?? "M"));
        payload.word(color(this.colors, node.color ?? appearance.color ?? "ink"));
        payload.text(node.data);
        break;
      case "plot":
        payload.byte(2);
        payload.byte(node.polar ? 1 : 0);
        payload.number(node.aspect);
        payload.word(color(this.colors, node.surface ?? "white"));
        payload.word(color(this.colors, node.grid ?? "line"));
        yield* this.axis(payload, node.left, appearance);
        yield* this.axis(payload, node.bottom, appearance);
        payload.word(node.marks.length);
        for (const mark of node.marks) this.mark(payload, mark);
        payload.word(node.labels.length);
        for (const label of node.labels) yield* this.label(payload, label, appearance);
        break;
    }
    return payload.finish();
  }

  private *label(payload: Wire, label: PlotLabel, parent: TextStyle) {
    for (const value of label.anchor) payload.number(value);
    for (const value of label.bounds ?? [0, 0, 0, 0]) payload.number(value);
    payload.byte(placements.indexOf(label.placement));
    payload.word(label.insideColor === undefined ? noColor : color(this.colors, label.insideColor));
    yield* this.plain(payload, label.text, {
      ...parent,
      color: "ink",
      fontSize: "caption",
      ...label.style,
    });
  }

  private *axis(payload: Wire, axis: PlotAxis, parent: TextStyle) {
    payload.byte(
      (axis.grid === true ? 1 : 0) | (axis.band === true ? 4 : 0) | (axis.wrap === true ? 8 : 0),
    );
    payload.word(axis.ticks.length);
    for (const tick of axis.ticks) {
      payload.number(tick.position);
      yield* this.plain(payload, tick.label, {
        ...parent,
        color: "muted",
        fontSize: "caption",
        ...axis.style,
      });
    }
  }

  private *plain(payload: Wire, text: string, appearance: TextStyle) {
    const family = appearance.family ?? this.family;
    const fontStyle = appearance.fontStyle ?? "normal";
    const weight = appearance.fontWeight ?? 400;
    const face = this.face({ family, style: fontStyle, weight });
    if (face === undefined) {
      return yield* new ComposeError({
        code: "invalidFont",
        reason: `Missing font face ${family} ${weight} ${fontStyle}`,
      });
    }
    payload.word(face);
    payload.number(fontSize(appearance.fontSize ?? "caption"));
    payload.number(appearance.letterSpacing ?? 0);
    payload.word(color(this.colors, appearance.color ?? "ink"));
    payload.text(text);
  }

  private units(payload: Wire, values: readonly (readonly number[])[]): void {
    payload.word(values.length);
    for (const point of values) for (const value of point) payload.number(value);
  }

  private dash(payload: Wire, values: readonly number[] | undefined): void {
    payload.word(values?.length ?? 0);
    for (const value of values ?? []) payload.number(value);
  }

  private mark(payload: Wire, mark: PlotMark): void {
    const { colors } = this;
    switch (mark.kind) {
      case "bar":
        payload.byte(0);
        for (const value of mark.bounds) payload.number(value);
        payload.word(color(colors, mark.fill));
        payload.byte(hatches.indexOf(mark.hatch ?? "none"));
        payload.byte(ends.indexOf(mark.end ?? "none"));
        payload.number(mark.thickness ?? 0);
        return;
      case "line":
        payload.byte(1);
        this.units(payload, mark.points);
        payload.word(color(colors, mark.color));
        payload.number(mark.width ?? 1.5);
        this.dash(payload, mark.dash);
        payload.byte(mark.smooth === true ? 1 : 0);
        return;
      case "area":
        payload.byte(2);
        this.units(payload, mark.upper);
        this.units(payload, mark.lower);
        payload.word(color(colors, mark.fill));
        payload.number(mark.opacity ?? 0.12);
        payload.byte(mark.smooth === true ? 1 : 0);
        return;
      case "dot":
        payload.byte(3);
        for (const value of mark.center) payload.number(value);
        payload.number(mark.radius);
        payload.word(color(colors, mark.fill));
        payload.byte(shapes.indexOf(mark.shape ?? "circle"));
        return;
      case "rule":
        payload.byte(4);
        payload.byte(mark.orientation === "vertical" ? 1 : 0);
        payload.number(mark.position);
        payload.word(color(colors, mark.color));
        payload.number(mark.width ?? 0.75);
        this.dash(payload, mark.dash);
        return;
      case "wedge":
        payload.byte(5);
        payload.number(mark.start);
        payload.number(mark.end);
        payload.number(mark.inner ?? 0);
        payload.word(color(colors, mark.fill));
        payload.byte(hatches.indexOf(mark.hatch ?? "none"));
        return;
    }
  }
}

const themed = (theme: ComposeOptions["theme"]): ReadonlyMap<string, number> => {
  if (theme === undefined) return palette;
  const next = new Map(palette);
  const paint = (name: string, value: string | undefined) => {
    if (value !== undefined) next.set(name, Number.parseInt(value.slice(1), 16));
  };
  paint("accent", theme.accent);
  paint("ink", theme.ink);
  paint("line", theme.line);
  paint("muted", theme.muted);
  paint("paper", theme.paper);
  paint("tint", theme.tint);
  paint("white", theme.white);
  return next;
};

export const encodeComposition = Effect.fn(function* (
  document: ComposeDocument,
  defaults: readonly ComposeFont[],
  options: ComposeOptions,
) {
  const family = options.theme?.fontFamily ?? "Plex Sans";
  const encoder = new Encoder(
    [...defaults, ...(options.fonts ?? [])],
    themed(options.theme),
    family,
  );
  if (encoder.face({ family, weight: 400, style: "normal" }) === undefined) {
    return yield* new ComposeError({
      code: "invalidFont",
      reason: "The default font face is unavailable",
    });
  }
  const { wire } = encoder;
  const { metadata = {} } = options;
  wire.text(metadata.title ?? "");
  wire.text(metadata.author ?? "");
  wire.text(metadata.createdAt ?? "");
  wire.word(document.pages.length);
  for (const page of document.pages) {
    const dimensions =
      page.size === "A4" ? [595.2756, 841.8898] : page.size === "Letter" ? [612, 792] : page.size;
    for (const measure of dimensions) wire.number(measure);
    edges(wire, page.margins);
    yield* encoder.node(page.header, {}, 0);
    yield* encoder.node(page.footer, {}, 0);
    yield* encoder.node(page.body, {}, 0);
    const first = page.firstPage;
    const hasFirst =
      first !== undefined &&
      (first.background !== undefined ||
        first.footer !== undefined ||
        first.header !== undefined ||
        first.margins !== undefined);
    wire.byte((page.background === undefined ? 0 : 1) | (hasFirst ? 2 : 0));
    if (page.background !== undefined) yield* encoder.node(page.background, {}, 0);
    if (first !== undefined && hasFirst) {
      wire.byte(
        (first.margins === undefined ? 0 : 1) |
          (first.header === undefined ? 0 : 2) |
          (first.footer === undefined ? 0 : 4) |
          (first.background === undefined ? 0 : 8),
      );
      if (first.margins !== undefined) edges(wire, first.margins);
      if (first.header !== undefined) yield* encoder.node(first.header, {}, 0);
      if (first.footer !== undefined) yield* encoder.node(first.footer, {}, 0);
      if (first.background !== undefined) yield* encoder.node(first.background, {}, 0);
    }
  }
  if (encoder.images.length > 256) {
    return yield* new ComposeError({ code: "invalidDocument", reason: "Too many image assets" });
  }
  const result = new Wire();
  result.bytes(utf8.encode("SKC2"));
  const assets = [...encoder.fonts, ...encoder.images];
  result.word(encoder.fonts.length);
  result.word(encoder.images.length);
  for (let index = 0; index < assets.length; index++) result.word(0);
  result.bytes(wire.finish());
  return { request: result.finish(), assets };
});
