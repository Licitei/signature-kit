import { absurd, Effect, Match } from "effect";
import {
  BlendMode,
  ComposeError,
  composeLimits,
  detectPhotoFormat,
  DitherMethod,
  pageSizes,
  resolveSpaceScale,
  resolveTypeScale,
} from "./config.js";
import type {
  ComposeAttachment,
  ComposeDocument,
  ComposeFont,
  ComposeNode,
  ComposeOptions,
  DitherSource,
  Inline,
  Language,
  ListMarker,
  PathCommand,
  PlotAxis,
  PlotLabel,
  PlotMark,
  Style,
  TextStyle,
} from "./schemas.js";
import { AttachmentRelationship } from "./schemas.js";
import { enclosed, flowing, listItem, withPageBreaks } from "./breaks.js";
import { textOn } from "./colors.js";
import { readableImage } from "./images.js";
import { drawing, segments } from "./vector.js";
import { color, noColor, Wire } from "./wire.js";
import { inputLength } from "../byte-input.js";

type Scales = {
  readonly space: ReturnType<typeof resolveSpaceScale>;
  readonly type: ReturnType<typeof resolveTypeScale>;
};
const palette = new Map(
  Object.entries({
    ink: 0x142127,
    muted: 0x54666a,
    paper: 0xf6f8f7,
    line: 0xd4dedb,
    accent: 0x126759,
    onAccent: 0xffffff,
    tint: 0xe8f2ee,
    white: 0xffffff,
  }),
);
const justify = ["start", "center", "end", "space-between", "space-around"];
const align = ["stretch", "start", "center", "end", "baseline"];
const textAlign = ["left", "center", "right", "justify"];
const controls = [
  "span",
  "hardBreak",
  "softBreak",
  "pageNumber",
  "totalPages",
  "pageRef",
  "leader",
  "runningHead",
];
const languages: Readonly<Record<Language, number>> = { "pt-BR": 1, "en-US": 2 };
const numeric = {
  "tabular-nums": 2,
  "proportional-nums": 4,
  "oldstyle-nums": 8,
  "lining-nums": 16,
};
const features = (style: TextStyle): number =>
  (style.fontVariantLigatures === "common-ligatures" ? 1 : 0) |
  (style.fontVariantNumeric ?? []).reduce((bits, value) => bits | numeric[value], 0) |
  (style.fontVariantCaps === "small-caps" ? 32 : 0) |
  (style.fontVariantCaps === "all-small-caps" ? 96 : 0) |
  (style.fontKerning === "none" ? 128 : 0);
const symbologies = ["qr", "code128", "ean13", "itf"];
const levels = ["L", "M", "Q", "H"];
const hatches = ["none", "forward", "backward", "cross", "horizontal"];
const ends = ["none", "top", "right", "bottom", "left"];
const shapes = ["circle", "square", "diamond", "triangle"];
const placements = ["above", "right", "center", "below", "left", "end", "cap", "tip", "middle"];
const ordered = new Set(["decimal", "lowerAlpha", "upperAlpha", "lowerRoman", "upperRoman"]);
const romans = [
  [1000, "m"],
  [900, "cm"],
  [500, "d"],
  [400, "cd"],
  [100, "c"],
  [90, "xc"],
  [50, "l"],
  [40, "xl"],
  [10, "x"],
  [9, "ix"],
  [5, "v"],
  [4, "iv"],
  [1, "i"],
] satisfies ReadonlyArray<readonly [number, string]>;
const roman = (value: number): string =>
  romans.reduce(
    ({ rest, out }, [amount, letters]) => {
      const count = rest >= amount ? Math.floor(rest / amount) : 0;
      return { rest: rest - count * amount, out: out + letters.repeat(count) };
    },
    { rest: value, out: "" },
  ).out;
const alpha = (value: number): string =>
  value > 0
    ? alpha(Math.floor((value - 1) / 26)) + String.fromCharCode(97 + ((value - 1) % 26))
    : "";
export const rasterImage = (bytes: Uint8Array): boolean => {
  const format = detectPhotoFormat(bytes);
  return format === "png" || format === "jpeg";
};
export const listLabel = (marker: ListMarker, ordinal: number): string =>
  Match.value(marker).pipe(
    Match.when("disc", () => "\u2022"),
    Match.when("dot", () => "\u00b7"),
    Match.when("dash", () => "\u2013"),
    Match.when("decimal", () => `${ordinal}.`),
    Match.when("lowerAlpha", () => `${alpha(ordinal)})`),
    Match.when("upperAlpha", () => `${alpha(ordinal).toUpperCase()})`),
    Match.when("lowerRoman", () => `${roman(ordinal)}.`),
    Match.when("upperRoman", () => `${roman(ordinal).toUpperCase()}.`),
    Match.when("none", () => ""),
    Match.exhaustive,
  );
const utf8 = new TextEncoder();

type Space = NonNullable<Style["gap"]>;
const space = (value: Space, scales: Scales): number =>
  typeof value === "number" ? value : scales.space[value];
const dimension = (value: Style["width"]): number =>
  typeof value === "string" ? -Number.parseFloat(value) : (value ?? 0);
const fontSize = (value: NonNullable<TextStyle["fontSize"]>, scales: Scales): number =>
  typeof value === "number" ? value : scales.type[value];

function edges(wire: Wire, value: NonNullable<Style["padding"]>, scales: Scales): void {
  const values = typeof value === "object" ? value : [value, value, value, value];
  for (const edge of values) wire.number(space(edge, scales));
}

function writeStyle(
  wire: Wire,
  value: Style,
  colors: ReadonlyMap<string, number>,
  scales: Scales,
  inheritedLineHeight?: number,
): boolean {
  const rotate = value.rotate ?? 0;
  const sides = [
    value.borderTopWidth,
    value.borderRightWidth,
    value.borderBottomWidth,
    value.borderLeftWidth,
  ];
  const sided = sides.some((side) => side !== undefined && side > 0);
  const indent = value.textIndent ?? 0;
  const hyphens = value.hyphens === "auto";
  const pretty = value.textWrap === "pretty";
  const lines = value.widows !== undefined || value.orphans !== undefined;
  const typography =
    (hyphens ? 1 : 0) |
    (pretty ? 2 : 0) |
    (value.hangingPunctuation === true ? 4 : 0) |
    (lines ? 8 : 0);
  const extended = sided || indent > 0 || typography !== 0;
  const flags =
    (value.direction === "row" ? 0 : 1) |
    (value.wrap === true ? 2 : 0) |
    (value.keepTogether === true ? 4 : 0) |
    (value.widowsOrphans === true ? 8 : 0) |
    (rotate === 0 ? 0 : 16) |
    (value.fitSingleLine === true ? 32 : 0) |
    (extended ? 64 : 0) |
    (value.keepWithNext === true ? 128 : 0);
  wire.byte(flags);
  wire.byte(justify.indexOf(value.justify ?? "start"));
  wire.byte(align.indexOf(value.align ?? "stretch"));
  wire.byte(textAlign.indexOf(value.textAlign ?? "left"));
  wire.word(value.background === undefined ? noColor : color(colors, value.background));
  const border = value.borderColor ?? ((value.borderWidth ?? 0) > 0 || sided ? "line" : undefined);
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
  edges(wire, value.margin ?? 0, scales);
  edges(wire, value.padding ?? 0, scales);
  wire.number(space(value.gap ?? 0, scales));
  wire.number(value.borderRadius ?? 0);
  wire.number(sided ? 0 : (value.borderWidth ?? (value.borderColor === undefined ? 0 : 1)));
  wire.number(value.opacity ?? 1);
  wire.number(value.grow ?? 0);
  wire.number(value.shrink ?? 1);
  wire.number(dimension(value.basis));
  wire.number(value.lineHeight ?? inheritedLineHeight ?? 1.24);
  if (rotate !== 0) wire.number(rotate);
  if (value.fitSingleLine === true) wire.number(value.fitMinScale ?? 0.8);
  if (extended) {
    for (const side of sides) wire.number(side ?? 0);
    wire.number(indent);
    wire.byte(typography);
    if (lines) {
      wire.byte(value.widows ?? 0);
      wire.byte(value.orphans ?? 0);
    }
  }
  return typography !== 0;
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
    default:
      absurd(command);
  }
}

function faceKey(font: Pick<ComposeFont, "family" | "style" | "weight">): string {
  return `${font.family}/${font.style}/${font.weight}`;
}

type ArtNode = Extract<ComposeNode, { kind: "dither" | "glyphs" }>;
type ArtFace = Pick<TextStyle, "family" | "fontWeight">;
type FaceRequest = Pick<ComposeFont, "family" | "style" | "weight">;

export const nearestFace = <F extends FaceRequest>(
  faces: Iterable<F>,
  request: FaceRequest,
): F | undefined => {
  const score = (face: F) =>
    (face.style === request.style ? 0 : 10_000) +
    Math.abs(face.weight - request.weight) +
    (face.weight > request.weight === request.weight >= 500 ? 0 : 0.5);
  return [...faces]
    .filter((face) => face.family === request.family)
    .reduce<F | undefined>(
      (best, face) => (best === undefined || score(face) < score(best) ? face : best),
      undefined,
    );
};

const maxImages = 256;
const maxPhotos = 64;
const headerLength = (assets: number) => 16 + assets * 4;

class Encoder {
  readonly wire: Wire;
  readonly fonts: Uint8Array[] = [];
  readonly images: Uint8Array[] = [];
  art = false;
  readonly photos: Uint8Array[] = [];
  private readonly fontIndexes = new Map<string, number>();
  private readonly imageIndexes = new Map<Uint8Array, number>();
  private readonly photoIndexes = new Map<Uint8Array, number>();
  readonly notes: ComposeNode[] = [];
  readonly noteStyles: TextStyle[] = [];
  private readonly catalog: ReadonlyMap<string, ComposeFont>;
  private readonly colors: ReadonlyMap<string, number>;
  private readonly family: string;
  private readonly language: Language | undefined;
  readonly scales: Scales;

  constructor(
    fonts: readonly ComposeFont[],
    colors: ReadonlyMap<string, number>,
    family: string,
    language: Language | undefined,
    scales: Scales,
  ) {
    this.catalog = new Map(fonts.map((font) => [faceKey(font), font]));
    this.wire = new Wire(
      composeLimits.requestBytes,
      4096,
      headerLength(this.catalog.size + maxImages + maxPhotos),
    );
    this.colors = colors;
    this.family = family;
    this.language = language;
    this.scales = scales;
  }

  private style(value: Style, inheritedLineHeight?: number): void {
    if (writeStyle(this.wire, value, this.colors, this.scales, inheritedLineHeight))
      this.art = true;
  }

  face(font: Pick<ComposeFont, "family" | "style" | "weight">): number | undefined {
    const key = faceKey(font);
    const previous = this.fontIndexes.get(key);
    if (previous !== undefined) return previous;
    const asset = this.catalog.get(key) ?? nearestFace(this.catalog.values(), font);
    if (asset === undefined) return undefined;
    const resolved = faceKey(asset);
    const known = this.fontIndexes.get(resolved);
    if (known !== undefined) {
      this.fontIndexes.set(key, known);
      return known;
    }
    const index = this.fonts.length;
    this.fonts.push(asset.bytes);
    this.fontIndexes.set(key, index);
    this.fontIndexes.set(resolved, index);
    return index;
  }

  fallbacks(): void {
    this.face({ family: "Plex Sans", style: "normal", weight: 400 });
    this.face({ family: "Plex Serif", style: "normal", weight: 400 });
  }

  private *artFace(face: ArtFace, fallback: string) {
    const family = face.family ?? fallback;
    const weight = face.fontWeight ?? 400;
    const index = this.face({ family, style: "normal", weight });
    if (index === undefined) {
      return yield* new ComposeError({
        code: "invalidFont",
        reason: `Missing font face ${family} ${weight} normal`,
      });
    }
    return index;
  }

  private *source(source: DitherSource) {
    if (source.kind === "image" && !rasterImage(source.bytes)) {
      return yield* new ComposeError({
        code: "unsupportedImage",
        reason:
          "Dither sources must be PNG or JPEG bytes; convert other formats at the application edge",
      });
    }
    return undefined;
  }

  private *tone(node: ArtNode) {
    const { wire } = this;
    const { source } = node;
    switch (source.kind) {
      case "image":
        wire.byte(0);
        wire.word(yield* this.asset(this.images, this.imageIndexes, source.bytes));
        wire.byte(source.fit === "contain" ? 0 : 1);
        break;
      case "linear":
        wire.byte(1);
        wire.number(source.angle ?? 90);
        break;
      case "radial":
        wire.byte(2);
        wire.number(source.center?.[0] ?? 0.5);
        wire.number(source.center?.[1] ?? 0.5);
        wire.number(source.radius ?? 0.5);
        break;
      case "noise":
        wire.byte(3);
        wire.word(source.seed ?? 1);
        wire.number(source.scale ?? 48);
        wire.byte(source.octaves ?? 4);
        wire.byte(source.bands ?? 0);
        break;
      case "text":
        wire.byte(4);
        wire.word(yield* this.artFace(source, this.family));
        wire.byte(["left", "center", "right"].indexOf(source.align ?? "left"));
        wire.text(source.text);
        break;
      default:
        absurd(source);
    }
    if (node.kind === "dither") {
      wire.byte(DitherMethod.literals.indexOf(node.method ?? "blueNoise"));
      wire.number(node.cell ?? 1.5);
      wire.number(node.angle ?? 45);
      wire.number(node.period ?? 6);
    }
    wire.number(node.brightness ?? 0);
    wire.number(node.contrast ?? 0);
    wire.number(node.gamma ?? 1);
  }

  private *footnote(
    value: Extract<Inline, { readonly kind: "footnote" }>,
    parent: TextStyle,
  ): Effect.fn.Return<void, ComposeError> {
    const number = this.notes.length + 1;
    const size = fontSize(parent.fontSize ?? "body", this.scales);
    const marker: TextStyle = {
      ...parent,
      ...value.style,
      fontSize: Math.max(4, size * 0.62),
      baselineShift: size * 0.34,
    };
    this.notes.push({
      kind: "text",
      style: { hyphens: "auto", lineHeight: 1.28, textIndent: 0 },
      runs: [
        {
          kind: "span",
          text: `${number}`,
          style: { fontSize: 5.4, baselineShift: 2.9, color: parent.color ?? "ink" },
        },
        "\u2002",
        ...value.content,
      ],
    });
    this.noteStyles.push({
      ...(parent.family === undefined ? {} : { family: parent.family }),
      ...(parent.lang === undefined ? {} : { lang: parent.lang }),
      fontSize: 8.4,
      color: "muted",
    });
    yield* this.run({ kind: "span", text: `${number}`, style: marker }, parent, number);
  }

  private *run(value: Inline, parent: TextStyle, note = 0): Effect.fn.Return<void, ComposeError> {
    const { wire } = this;
    if (typeof value === "object" && value.kind === "footnote") {
      return yield* this.footnote(value, parent);
    }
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
    const href = typeof value === "object" && value.kind === "span" ? value.href : undefined;
    const bits = features(appearance);
    const lang = appearance.lang ?? this.language;
    const language = lang === undefined ? 0 : languages[lang];
    const rise = appearance.baselineShift ?? 0;
    const extended = bits !== 0 || language !== 0 || rise !== 0 || note !== 0;
    const text =
      typeof value === "string"
        ? value
        : value.kind === "span"
          ? value.text
          : value.kind === "pageRef"
            ? value.target
            : value.kind === "runningHead"
              ? String(value.level)
              : value.kind === "leader"
                ? (value.character ?? ".")
                : "";
    if (bits !== 0 || rise !== 0 || note !== 0 || kind > 4 || text.includes("\u00ad")) {
      this.art = true;
    }
    wire.byte(
      kind | (extended ? 32 : 0) | (decoration === 0 ? 0 : 128) | (href === undefined ? 0 : 64),
    );
    if (decoration !== 0) wire.byte(decoration);
    if (href !== undefined) wire.text(href);
    if (extended) {
      wire.byte(bits);
      wire.byte(language);
      wire.number(rise);
      wire.word(note);
    }
    wire.word(face);
    wire.number(fontSize(appearance.fontSize ?? "body", this.scales));
    wire.number(appearance.letterSpacing ?? 0);
    wire.word(color(this.colors, appearance.color ?? "ink"));
    wire.text(text);
  }

  private *asset(list: Uint8Array[], indexes: Map<Uint8Array, number>, bytes: Uint8Array) {
    const prior = indexes.get(bytes);
    if (prior !== undefined) return prior;
    if (!readableImage(bytes))
      return yield* new ComposeError({
        code: "unsupportedImage",
        reason: "Images must be complete PNG, JPEG or WebP files",
      });
    indexes.set(bytes, list.length);
    return list.push(bytes) - 1;
  }

  private *count(count: number, limit: number, name: string) {
    if (count > limit)
      return yield* new ComposeError({
        code: "invalidDocument",
        reason: `A node has ${count} ${name}, above the limit of ${limit}`,
      });
    return this.wire.word(count);
  }

  private *children(nodes: readonly ComposeNode[], parent: Style, depth: number, flow = false) {
    const placed = flow ? withPageBreaks(nodes) : nodes;
    yield* this.count(placed.length, composeLimits.children, "children");
    for (const node of placed) yield* this.node(node, parent, depth, flow);
  }

  *node(
    node: ComposeNode,
    parent: Style,
    depth: number,
    flow = true,
  ): Effect.fn.Return<void, ComposeError> {
    if (depth > composeLimits.depth)
      return yield* new ComposeError({
        code: "invalidDocument",
        reason: "Compose tree is too deep",
      });
    const { wire } = this;
    const appearance = { ...parent, ...node.style };
    switch (node.kind) {
      case "view":
        wire.byte(0);
        this.style(node.style);
        yield* this.children(node.children, appearance, depth + 1, flow && flowing(node));
        return;
      case "text":
        wire.byte(1);
        this.style(
          node.style.hyphens === undefined && parent.hyphens !== undefined
            ? { ...node.style, hyphens: parent.hyphens }
            : node.style,
          parent.lineHeight,
        );
        yield* this.count(node.runs.length, composeLimits.items, "text runs");
        for (const run of node.runs) yield* this.run(run, appearance);
        return;
      case "image":
        if (detectPhotoFormat(node.bytes) === "webp") {
          return yield* this.node(
            {
              kind: "photo",
              source: { bytes: node.bytes, format: "webp" },
              fit: node.fit ?? "contain",
              style: node.style,
            },
            parent,
            depth,
          );
        }
        wire.byte(2);
        this.style(node.style);
        wire.word(yield* this.asset(this.images, this.imageIndexes, node.bytes));
        wire.byte(node.fit === "cover" ? 1 : 0);
        return;
      case "photo": {
        wire.byte(37);
        this.style(node.style);
        wire.word(yield* this.asset(this.photos, this.photoIndexes, node.source.bytes));
        wire.byte(node.fit === "contain" ? 0 : 1);
        wire.number(node.focus?.x ?? 0.5);
        wire.number(node.focus?.y ?? 0.5);
        wire.number(node.dpi ?? 200);
        wire.byte(node.quality ?? 82);
        const adjust = node.adjustments ?? {};
        wire.number(adjust.exposure ?? 0);
        wire.number(adjust.brightness ?? 0);
        wire.number(adjust.contrast ?? 0);
        wire.number(adjust.gamma ?? 1);
        wire.number(adjust.levels?.black ?? 0);
        wire.number(adjust.levels?.white ?? 1);
        wire.number(adjust.saturation ?? 0);
        wire.byte(adjust.grayscale === true ? 1 : 0);
        wire.number(adjust.sharpen?.amount ?? 0);
        wire.number(adjust.sharpen?.radius ?? 1);
        wire.number(adjust.edges ?? 0);
        wire.number(adjust.blur ?? 0);
        wire.number(adjust.vignette?.amount ?? 0);
        wire.number(adjust.vignette?.softness ?? 0.5);
        wire.byte(adjust.posterize ?? 0);
        const curve = adjust.curve ?? [];
        wire.word(curve.length);
        for (const point of curve) {
          wire.number(point.x);
          wire.number(point.y);
        }
        const tone = adjust.tone ?? [];
        wire.word(tone.length);
        for (const value of tone) wire.word(color(this.colors, value));
        return;
      }
      case "shape":
        wire.byte(3);
        this.style(node.style);
        wire.word(node.path.length);
        for (const command of node.path) pathCommand(wire, command);
        return;
      case "anchor":
        wire.byte(4);
        this.style(node.style);
        wire.text(node.name);
        if (node.field && node.placeholder !== undefined && node.placeholder.length > 0) {
          wire.byte(3);
          wire.text(node.placeholder);
        } else wire.byte(node.field ? 1 : 0);
        return;
      case "rubric":
        this.art = true;
        wire.byte(4);
        this.style(node.style);
        wire.text(node.name);
        wire.byte(2);
        return;
      case "pageBreak":
        wire.byte(node.style.breakBefore === undefined ? 5 : 51);
        this.style(node.style);
        if (node.style.breakBefore !== undefined) {
          this.art = true;
          wire.byte(node.style.breakBefore === "odd" ? 1 : 2);
        }
        return;
      case "table":
        wire.byte(6);
        this.style(node.style);
        wire.word(node.header.length);
        yield* this.children([...node.header, ...node.rows], appearance, depth + 1);
        return;
      case "layer":
        wire.byte(32);
        this.style(node.style);
        yield* this.children(node.children, appearance, depth + 1);
        return;
      case "clip":
        wire.byte(33);
        this.style(node.style);
        segments(wire, node.path);
        yield* this.children(node.children, appearance, depth + 1);
        return;
      case "drawing":
        wire.byte(34);
        this.style(node.style);
        drawing(wire, node, this.colors);
        return;
      case "dither": {
        this.art = true;
        yield* this.source(node.source);
        wire.byte(35);
        this.style(node.style);
        yield* this.tone(node);
        if (node.fade === undefined) wire.byte(0);
        else {
          wire.byte(1);
          const round = "center" in node.fade ? node.fade : undefined;
          wire.number("center" in node.fade ? node.fade.center[0] : (node.fade.angle ?? 90));
          wire.number(node.fade.from);
          wire.number(node.fade.to);
          wire.number(round === undefined ? 0 : round.center[1] + 1);
          wire.number(round?.radius?.[0] ?? 1);
          wire.number(round?.radius?.[1] ?? 1);
        }
        wire.byte(node.knockout === true ? 1 : 0);
        wire.byte(BlendMode.literals.indexOf(node.blend ?? "normal"));
        wire.word(node.palette.length);
        for (const entry of node.palette) wire.word(color(this.colors, entry) & 0xffffff);
        return;
      }
      case "glyphs": {
        this.art = true;
        const { marks } = node;
        yield* this.source(node.source);
        wire.byte(36);
        this.style(node.style);
        yield* this.tone(node);
        switch (marks.kind) {
          case "characters":
            wire.byte(0);
            wire.word(yield* this.artFace(marks, "Plex Mono"));
            wire.text(marks.ramp);
            break;
          case "sequence":
            wire.byte(1);
            wire.word(yield* this.artFace(marks, "Plex Mono"));
            wire.text(marks.text);
            break;
          case "dots":
            wire.byte(2);
            break;
          case "squares":
            wire.byte(3);
            break;
          default:
            absurd(marks);
        }
        wire.number(node.size);
        wire.number(node.pitch?.[0] ?? node.size * 0.6);
        wire.number(node.pitch?.[1] ?? node.size);
        wire.number(node.threshold ?? 0.5);
        wire.byte(node.dither === true ? 1 : 0);
        wire.byte(BlendMode.literals.indexOf(node.blend ?? "normal"));
        wire.word(node.palette.length);
        for (const entry of node.palette) wire.word(color(this.colors, entry) & 0xffffff);
        return;
      }
      case "link":
        wire.byte(7);
        this.style(node.style);
        wire.text(node.uri);
        yield* this.children(node.children, appearance, depth + 1);
        return;
      case "columns":
        this.art = true;
        wire.byte(48);
        this.style(node.style);
        wire.byte(node.count);
        wire.number(space(node.columnGap ?? "lg", this.scales));
        wire.byte(node.balance === false ? 0 : 1);
        yield* this.children(node.children, appearance, depth + 1);
        return;
      case "mark":
        this.art = true;
        wire.byte(49);
        this.style(node.style);
        wire.text(node.id);
        wire.byte(node.level ?? 0);
        wire.text(node.title ?? "");
        return;
      case "field":
        this.art = true;
        wire.byte(50);
        this.style(node.style);
        wire.byte(node.fieldType === "checkbox" ? 1 : 0);
        wire.byte((node.multiline === true ? 1 : 0) | (node.checked === true ? 2 : 0));
        wire.text(node.name);
        wire.text(node.value ?? "");
        wire.number(node.fontSize ?? 10);
        return;
      case "list": {
        wire.byte(8);
        this.style(node.style);
        const size = fontSize(appearance.fontSize ?? "body", this.scales);
        const start = node.start ?? 1;
        const width =
          node.markerWidth ??
          size *
            (node.marker === "none"
              ? 0.6
              : ordered.has(node.marker)
                ? Math.max(1.6, String(start + node.items.length - 1).length * 0.62 + 1)
                : 1.5);
        wire.number(width);
        yield* this.count(node.items.length, composeLimits.items, "list items");
        const inherited: TextStyle = {
          ...(appearance.color === undefined ? {} : { color: appearance.color }),
          ...(appearance.family === undefined ? {} : { family: appearance.family }),
          ...(appearance.fontSize === undefined ? {} : { fontSize: appearance.fontSize }),
          ...(appearance.fontWeight === undefined ? {} : { fontWeight: appearance.fontWeight }),
          ...node.markerStyle,
        };
        const labelStyle: Style = {
          textAlign: ordered.has(node.marker) ? "right" : "left",
          padding: [0, ordered.has(node.marker) ? size * 0.45 : 0, 0, 0],
          lineHeight: appearance.lineHeight ?? 1.24,
        };
        const flows = flow && flowing(node);
        for (const [index, item] of node.items.entries()) {
          yield* this.node(
            {
              kind: "text",
              style: labelStyle,
              runs: [node.markers?.[index] ?? listLabel(node.marker, start + index)],
            },
            inherited,
            depth + 1,
          );
          yield* this.node(flows ? listItem(item) : item, appearance, depth + 1, flows);
        }
        return;
      }
      case "math":
      case "diagram":
      case "svg":
      case "code":
      case "plot":
        this.art = true;
        wire.byte(20);
        this.style(node.style);
        yield* this.graphic(node, appearance);
        return;
    }
  }

  private *graphic(
    node: Extract<ComposeNode, { readonly kind: "math" | "diagram" | "svg" | "code" | "plot" }>,
    appearance: TextStyle,
  ) {
    const payload = this.wire;
    const start = payload.openBlob();
    switch (node.kind) {
      case "math":
      case "diagram":
        this.art = true;
        if (node.kind === "math") this.fallbacks();
        payload.byte(node.kind === "math" ? 3 : 4);
        yield* this.plain(payload, node.source, {
          fontSize: node.kind === "math" ? 16 : 10,
          ...appearance,
        });
        break;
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
      default:
        absurd(node);
    }
    if (payload.overflowed) {
      return yield* new ComposeError({
        code: "invalidDocument",
        reason: `The ${node.kind} graphic exceeds the 128 MiB compose request budget`,
      });
    }
    payload.closeBlob(start);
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
    payload.number(fontSize(appearance.fontSize ?? "caption", this.scales));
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
  if (theme.accent !== undefined)
    paint("onAccent", textOn(theme.accent, theme.ink ?? "#142127").strong);
  paint("ink", theme.ink);
  paint("line", theme.line);
  paint("muted", theme.muted);
  paint("paper", theme.paper);
  paint("tint", theme.tint);
  paint("white", theme.white);
  return next;
};

const requestSize = (encoder: Encoder, body: number): number =>
  [...encoder.fonts, ...encoder.images, ...encoder.photos].reduce(
    (size, asset) => size + 4 + inputLength(asset),
    16 + body,
  );

const extension = Effect.fnUntraced(function* (
  encoder: Encoder,
  metadata: NonNullable<ComposeOptions["metadata"]>,
  attachments: readonly ComposeAttachment[],
  conformance: ComposeOptions["conformance"],
) {
  const extended =
    encoder.notes.length > 0 ||
    attachments.length > 0 ||
    conformance !== undefined ||
    metadata.subject !== undefined ||
    metadata.keywords !== undefined ||
    metadata.language !== undefined;
  if (!extended) return;
  if (encoder.notes.length > 0 || attachments.length > 0 || conformance !== undefined) {
    encoder.art = true;
  }
  const { wire } = encoder;
  wire.bytes(utf8.encode("SKX1"));
  wire.text(metadata.subject ?? "");
  wire.text((metadata.keywords ?? []).join(", "));
  wire.text(metadata.language ?? "");
  wire.word(encoder.notes.length);
  for (const [index, note] of encoder.notes.entries()) {
    yield* encoder.node(note, encoder.noteStyles[index] ?? {}, 1);
  }
  const entries = attachments.map((attachment) => ({
    bytes: attachment.bytes,
    texts: [
      attachment.name,
      attachment.mediaType,
      attachment.description ?? "",
      attachment.modifiedAt ??
        (conformance === undefined ? "" : (metadata.createdAt ?? "D:19700101000000Z")),
    ].map((text) => utf8.encode(text)),
    relationship: AttachmentRelationship.literals.indexOf(attachment.relationship ?? "Supplement"),
  }));
  const tail = entries.reduce(
    (size, entry) =>
      size +
      4 +
      inputLength(entry.bytes) +
      entry.texts.reduce((total, text) => total + 4 + text.length, 0) +
      1,
    4 + (conformance === "pdfa-3b" ? 1 : 0),
  );
  if (requestSize(encoder, wire.length + tail) > composeLimits.requestBytes) {
    return yield* new ComposeError({
      code: "invalidDocument",
      reason: "Compose request and its assets exceed 128 MiB",
    });
  }
  wire.reserve(tail);
  wire.word(entries.length);
  for (const entry of entries) {
    wire.blob(entry.bytes);
    for (const text of entry.texts) wire.blob(text);
    wire.byte(entry.relationship);
  }
  if (conformance === "pdfa-3b") wire.byte(1);
});

export const encodeComposition = Effect.fn(function* (
  document: ComposeDocument,
  defaults: readonly ComposeFont[],
  options: ComposeOptions,
) {
  const attachmentBytes = (options.attachments ?? []).reduce(
    (size, attachment) => size + inputLength(attachment.bytes),
    0,
  );
  if (attachmentBytes > composeLimits.requestBytes) {
    return yield* new ComposeError({
      code: "invalidDocument",
      reason: "Compose attachments exceed 128 MiB",
    });
  }
  const family = options.theme?.fontFamily ?? "Plex Sans";
  const encoder = new Encoder(
    [...defaults, ...(options.fonts ?? [])],
    themed(options.theme),
    family,
    options.metadata?.language,
    {
      space: resolveSpaceScale(options.theme?.space),
      type: resolveTypeScale(options.theme?.type),
    },
  );
  if (encoder.face({ family, weight: 400, style: "normal" }) === undefined) {
    return yield* new ComposeError({
      code: "invalidFont",
      reason: "The default font face is unavailable",
    });
  }
  if (family !== "Plex Sans") encoder.fallbacks();
  const { wire } = encoder;
  const { metadata = {} } = options;
  wire.text(metadata.title ?? "");
  wire.text(metadata.author ?? "");
  wire.text(metadata.createdAt ?? "");
  wire.word(document.pages.length);
  for (const page of document.pages) {
    const dimensions = typeof page.size === "string" ? pageSizes[page.size] : page.size;
    for (const measure of dimensions) wire.number(measure);
    edges(wire, page.margins, encoder.scales);
    const parent = page.style ?? {};
    yield* encoder.node(page.header, parent, 0);
    yield* encoder.node(page.footer, parent, 0);
    yield* encoder.node(enclosed(page.body), parent, 0);
    const first = page.firstPage;
    const hasFirst =
      first !== undefined &&
      (first.background !== undefined ||
        first.footer !== undefined ||
        first.header !== undefined ||
        first.margins !== undefined);
    const guard = page.printSafe;
    wire.byte(
      (page.background === undefined ? 0 : 1) |
        (hasFirst ? 2 : 0) |
        (guard === undefined ? 0 : 4) |
        (page.book === undefined ? 0 : 8),
    );
    if (page.background !== undefined) yield* encoder.node(page.background, parent, 0);
    if (first !== undefined && hasFirst) {
      wire.byte(
        (first.margins === undefined ? 0 : 1) |
          (first.header === undefined ? 0 : 2) |
          (first.footer === undefined ? 0 : 4) |
          (first.background === undefined ? 0 : 8),
      );
      if (first.margins !== undefined) edges(wire, first.margins, encoder.scales);
      if (first.header !== undefined) yield* encoder.node(first.header, parent, 0);
      if (first.footer !== undefined) yield* encoder.node(first.footer, parent, 0);
      if (first.background !== undefined) yield* encoder.node(first.background, parent, 0);
    }
    if (guard !== undefined) {
      wire.number(guard.edge ?? -14_400);
      wire.number(guard.coverage ?? -1);
      encoder.art = true;
    }
    const book = page.book;
    if (book !== undefined) {
      encoder.art = true;
      wire.byte(book.binding === "right" ? 1 : 0);
      wire.byte(book.pageBreak === "odd" ? 1 : book.pageBreak === "even" ? 2 : 0);
      wire.number(book.inside);
      wire.number(book.outside);
      wire.byte(
        (book.suppressOpenerHeader === true ? 1 : 0) |
          (book.versoHeader === undefined ? 0 : 2) |
          (book.rectoHeader === undefined ? 0 : 4),
      );
      if (book.versoHeader !== undefined) yield* encoder.node(book.versoHeader, parent, 0);
      if (book.rectoHeader !== undefined) yield* encoder.node(book.rectoHeader, parent, 0);
    }
  }
  yield* extension(encoder, options.metadata ?? {}, options.attachments ?? [], options.conformance);
  if (encoder.images.length > maxImages) {
    return yield* new ComposeError({ code: "invalidDocument", reason: "Too many image assets" });
  }
  if (encoder.photos.length > maxPhotos) {
    return yield* new ComposeError({ code: "invalidDocument", reason: "Too many photo assets" });
  }
  const assets = [...encoder.fonts, ...encoder.images, ...encoder.photos];
  if (wire.overflowed || requestSize(encoder, wire.length) > composeLimits.requestBytes) {
    return yield* new ComposeError({
      code: "invalidDocument",
      reason: "Compose request and its assets exceed 128 MiB",
    });
  }
  const header = new Uint8Array(headerLength(assets.length));
  header.set(utf8.encode("SKC2"));
  const counts = new DataView(header.buffer);
  counts.setUint32(4, encoder.fonts.length, true);
  counts.setUint32(8, encoder.images.length, true);
  counts.setUint32(12, encoder.photos.length, true);
  return {
    request: wire.finish(header),
    assets,
    art: encoder.art || encoder.photos.length > 0,
  };
});
