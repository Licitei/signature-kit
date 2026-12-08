import { Schema } from "effect";

const Measure = Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 14400 }));
const Positive = Measure.check(Schema.isGreaterThan(0));
const Factor = Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 100 }));
const Ratio = Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 }));
const Fraction = Schema.String.check(
  Schema.isPattern(/^(?:100|[1-9]\d?(?:\.\d+)?|0\.\d*[1-9]\d*)%$/),
);
export const Spacing = Schema.Literals(["xs", "sm", "md", "lg", "xl", "xxl"]);
export const TypeScale = Schema.Literals([
  "caption",
  "small",
  "body",
  "subtitle",
  "title",
  "display",
]);
export const Palette = Schema.Literals([
  "ink",
  "muted",
  "paper",
  "line",
  "accent",
  "tint",
  "white",
]);
const Color = Schema.Union([Palette, Schema.String.check(Schema.isPattern(/^#[a-fA-F0-9]{6}$/))]);
const Printable = Schema.String.check(
  Schema.makeFilter((value: string) => {
    for (let index = 0; index < value.length; index++) {
      const code = value.charCodeAt(index);
      if (code < 32 || code === 127) return "Control characters are not allowed";
    }
    return true;
  }),
);
const Dimension = Schema.Union([Positive, Fraction]);
const Space = Schema.Union([Measure, Spacing]);
export const Edges = Schema.Union([Space, Schema.Tuple([Space, Space, Space, Space])]);
const Offset = Schema.Union([
  Schema.Finite.check(Schema.isBetween({ minimum: -14400, maximum: 14400 })),
  Spacing,
]);
const MarginEdges = Schema.Union([Offset, Schema.Tuple([Offset, Offset, Offset, Offset])]);
const FontStyle = Schema.Literals(["normal", "italic"]);
const Weight = Schema.Int.check(Schema.isBetween({ minimum: 100, maximum: 900 }));
export const TextDecoration = Schema.Literals(["underline", "lineThrough"]);
const Hex = Schema.String.check(Schema.isPattern(/^#[a-fA-F0-9]{6}$/));
export const AnchorId = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_.:-]{1,128}$/));
export const LinkUri = Printable.check(
  Schema.isPattern(/^(?:(?:https?:\/\/|mailto:|tel:).+|#[A-Za-z0-9_.:-]{1,128})$/),
);
export const Language = Schema.Literals(["pt-BR", "en-US"]);
export type Language = typeof Language.Type;
export const NumericVariant = Schema.Literals([
  "tabular-nums",
  "proportional-nums",
  "oldstyle-nums",
  "lining-nums",
]);

export const TextStyleSchema = Schema.Struct({
  color: Schema.optional(Color),
  family: Schema.optional(Schema.NonEmptyString),
  fontSize: Schema.optional(Schema.Union([Positive, TypeScale])),
  fontStyle: Schema.optional(FontStyle),
  fontWeight: Schema.optional(Weight),
  letterSpacing: Schema.optional(
    Schema.Finite.check(Schema.isBetween({ minimum: -3, maximum: 20 })),
  ),
  textDecoration: Schema.optional(TextDecoration),
  baselineShift: Schema.optional(
    Schema.Finite.check(Schema.isBetween({ minimum: -100, maximum: 100 })),
  ),
  fontKerning: Schema.optional(Schema.Literals(["normal", "none"])),
  fontVariantCaps: Schema.optional(Schema.Literals(["normal", "small-caps", "all-small-caps"])),
  fontVariantLigatures: Schema.optional(Schema.Literals(["none", "common-ligatures"])),
  fontVariantNumeric: Schema.optional(Schema.Array(NumericVariant)),
  lang: Schema.optional(Language),
});
export type TextStyle = typeof TextStyleSchema.Type;

export const StyleSchema = Schema.Struct({
  ...TextStyleSchema.fields,
  align: Schema.optional(Schema.Literals(["stretch", "start", "center", "end", "baseline"])),
  background: Schema.optional(Color),
  basis: Schema.optional(Dimension),
  borderBottomWidth: Schema.optional(Measure),
  borderColor: Schema.optional(Color),
  borderLeftWidth: Schema.optional(Measure),
  borderRadius: Schema.optional(Measure),
  borderRightWidth: Schema.optional(Measure),
  borderTopWidth: Schema.optional(Measure),
  borderWidth: Schema.optional(Measure),
  direction: Schema.optional(Schema.Literals(["column", "row"])),
  gap: Schema.optional(Space),
  grow: Schema.optional(Factor),
  height: Schema.optional(Dimension),
  justify: Schema.optional(
    Schema.Literals(["start", "center", "end", "space-between", "space-around"]),
  ),
  keepTogether: Schema.optional(Schema.Boolean),
  keepWithNext: Schema.optional(Schema.Boolean),
  lineHeight: Schema.optional(Positive.check(Schema.isLessThanOrEqualTo(10))),
  margin: Schema.optional(MarginEdges),
  maxHeight: Schema.optional(Dimension),
  maxWidth: Schema.optional(Dimension),
  minHeight: Schema.optional(Dimension),
  minWidth: Schema.optional(Dimension),
  opacity: Schema.optional(Ratio),
  padding: Schema.optional(Edges),
  rotate: Schema.optional(Schema.Finite.check(Schema.isBetween({ minimum: -360, maximum: 360 }))),
  shrink: Schema.optional(Factor),
  textAlign: Schema.optional(Schema.Literals(["left", "center", "right", "justify"])),
  textIndent: Schema.optional(Measure),
  widowsOrphans: Schema.optional(Schema.Boolean),
  width: Schema.optional(Dimension),
  wrap: Schema.optional(Schema.Boolean),
  fitSingleLine: Schema.optional(Schema.Boolean),
  fitMinScale: Schema.optional(
    Schema.Finite.check(Schema.isBetween({ minimum: 0.05, maximum: 1 })),
  ),
  hyphens: Schema.optional(Schema.Literals(["auto", "manual"])),
  textWrap: Schema.optional(Schema.Literals(["wrap", "pretty"])),
});
export type Style = typeof StyleSchema.Type;

const Span = Schema.Struct({
  kind: Schema.Literal("span"),
  text: Schema.String,
  style: TextStyleSchema,
  href: Schema.optional(LinkUri),
});
const Control = Schema.Struct({
  kind: Schema.Literals(["hardBreak", "softBreak", "pageNumber", "totalPages"]),
  style: Schema.optional(TextStyleSchema),
});
const PageReference = Schema.Struct({
  kind: Schema.Literal("pageRef"),
  target: AnchorId,
  style: Schema.optional(TextStyleSchema),
});
const Leader = Schema.Struct({
  kind: Schema.Literal("leader"),
  character: Schema.optional(Schema.String.check(Schema.isPattern(/^[^\s]$/u))),
  style: Schema.optional(TextStyleSchema),
});
const FootnoteText = Schema.Union([Schema.String, Span]);
const Footnote = Schema.Struct({
  kind: Schema.Literal("footnote"),
  content: Schema.Array(FootnoteText).check(Schema.isMinLength(1)),
  style: Schema.optional(TextStyleSchema),
});
export const Inline = Schema.Union([Schema.String, Span, Control, PageReference, Leader, Footnote]);
export type Inline = typeof Inline.Type;

const Point = Schema.Tuple([Measure, Measure]);
const Move = Schema.Struct({ kind: Schema.Literals(["move", "line"]), point: Point });
const Curve = Schema.Struct({
  kind: Schema.Literal("curve"),
  via: Schema.Tuple([Point, Point, Point]),
});
const Close = Schema.Struct({ kind: Schema.Literal("close") });
export const PathCommand = Schema.Union([Move, Curve, Close]);
export type PathCommand = typeof PathCommand.Type;

const Unit = Schema.Finite.check(Schema.isBetween({ minimum: -1000, maximum: 1000 }));
const UnitPoint = Schema.Tuple([Unit, Unit]);
const UnitBox = Schema.Tuple([Unit, Unit, Unit, Unit]);
const Stroke = Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 12 }));
const Dash = Schema.Array(Measure).check(Schema.isMaxLength(8));
export const Hatch = Schema.Literals(["none", "forward", "backward", "cross", "horizontal"]);
export const PlotAxisSchema = Schema.Struct({
  ticks: Schema.Array(Schema.Struct({ position: Unit, label: Schema.String })).check(
    Schema.isMaxLength(512),
  ),
  grid: Schema.optional(Schema.Boolean),
  band: Schema.optional(Schema.Boolean),
  wrap: Schema.optional(Schema.Boolean),
  style: Schema.optional(TextStyleSchema),
});
export type PlotAxis = typeof PlotAxisSchema.Type;
export const PlotMarkSchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("bar"),
    bounds: UnitBox,
    fill: Color,
    hatch: Schema.optional(Hatch),
    end: Schema.optional(Schema.Literals(["none", "top", "right", "bottom", "left"])),
    thickness: Schema.optional(Measure),
  }),
  Schema.Struct({
    kind: Schema.Literal("line"),
    points: Schema.Array(UnitPoint),
    color: Color,
    width: Schema.optional(Stroke),
    dash: Schema.optional(Dash),
    smooth: Schema.optional(Schema.Boolean),
  }),
  Schema.Struct({
    kind: Schema.Literal("area"),
    upper: Schema.Array(UnitPoint),
    lower: Schema.Array(UnitPoint),
    fill: Color,
    opacity: Schema.optional(Ratio),
    smooth: Schema.optional(Schema.Boolean),
  }),
  Schema.Struct({
    kind: Schema.Literal("dot"),
    center: UnitPoint,
    radius: Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 48 })),
    fill: Color,
    shape: Schema.optional(Schema.Literals(["circle", "square", "diamond", "triangle"])),
  }),
  Schema.Struct({
    kind: Schema.Literal("rule"),
    orientation: Schema.Literals(["horizontal", "vertical"]),
    position: Unit,
    color: Color,
    width: Schema.optional(Stroke),
    dash: Schema.optional(Dash),
  }),
  Schema.Struct({
    kind: Schema.Literal("wedge"),
    start: Schema.Finite.check(Schema.isBetween({ minimum: -20, maximum: 20 })),
    end: Schema.Finite.check(Schema.isBetween({ minimum: -20, maximum: 20 })),
    inner: Schema.optional(Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 0.95 }))),
    fill: Color,
    hatch: Schema.optional(Hatch),
  }),
]);
export type PlotMark = typeof PlotMarkSchema.Type;
export const LabelPlacement = Schema.Literals([
  "above",
  "right",
  "center",
  "below",
  "left",
  "end",
  "cap",
  "tip",
  "middle",
]);
export const PlotLabelSchema = Schema.Struct({
  anchor: UnitPoint,
  bounds: Schema.optional(UnitBox),
  placement: LabelPlacement,
  text: Printable,
  style: Schema.optional(TextStyleSchema),
  insideColor: Schema.optional(Color),
});
export type PlotLabel = typeof PlotLabelSchema.Type;
export const Symbology = Schema.Literals(["qr", "code128", "ean13", "itf"]);
export type Symbology = typeof Symbology.Type;
export const ErrorCorrection = Schema.Literals(["L", "M", "Q", "H"]);
export type ErrorCorrection = typeof ErrorCorrection.Type;
const Coordinate = Schema.Finite.check(Schema.isBetween({ minimum: -14400, maximum: 14400 }));
const VectorPoint = Schema.Tuple([Coordinate, Coordinate]);
const Radii = Schema.Union([Measure, Schema.Tuple([Measure, Measure])]);
export const PathSegment = Schema.Union([
  Schema.Struct({ kind: Schema.Literals(["move", "line"]), to: VectorPoint }),
  Schema.Struct({
    kind: Schema.Literal("cubic"),
    control1: VectorPoint,
    control2: VectorPoint,
    to: VectorPoint,
  }),
  Schema.Struct({ kind: Schema.Literal("quadratic"), control: VectorPoint, to: VectorPoint }),
  Schema.Struct({
    kind: Schema.Literal("arc"),
    radius: Radii,
    rotation: Schema.optional(
      Schema.Finite.check(Schema.isBetween({ minimum: -360, maximum: 360 })),
    ),
    largeArc: Schema.optional(Schema.Boolean),
    sweep: Schema.optional(Schema.Boolean),
    to: VectorPoint,
  }),
  Schema.Struct({ kind: Schema.Literal("close") }),
]);
export type PathSegment = typeof PathSegment.Type;
export const Matrix = Schema.Tuple([
  Coordinate,
  Coordinate,
  Coordinate,
  Coordinate,
  Coordinate,
  Coordinate,
]);
export type Matrix = typeof Matrix.Type;
const GradientFields = {
  stops: Schema.Array(
    Schema.Struct({ offset: Ratio, color: Color, opacity: Schema.optional(Ratio) }),
  ).check(Schema.isMinLength(2), Schema.isMaxLength(32)),
  transform: Schema.optional(Matrix),
  units: Schema.optional(Schema.Literals(["box", "user"])),
};
export const Gradient = Schema.Union([
  Schema.Struct({
    ...GradientFields,
    kind: Schema.Literal("linear"),
    from: VectorPoint,
    to: VectorPoint,
  }),
  Schema.Struct({
    ...GradientFields,
    kind: Schema.Literal("radial"),
    center: VectorPoint,
    radius: Measure,
    focus: Schema.optional(VectorPoint),
    focusRadius: Schema.optional(Measure),
  }),
]);
export type Gradient = typeof Gradient.Type;
const Ink = Schema.Union([Color, Gradient]);
export const BlendMode = Schema.Literals([
  "normal",
  "multiply",
  "screen",
  "overlay",
  "darken",
  "lighten",
]);
export const ShapePaint = Schema.Struct({
  blend: Schema.optional(BlendMode),
  dash: Schema.optional(Schema.Array(Measure).check(Schema.isMaxLength(16))),
  dashPhase: Schema.optional(Coordinate),
  fill: Schema.optional(Ink),
  fillOpacity: Schema.optional(Ratio),
  fillRule: Schema.optional(Schema.Literals(["nonzero", "evenodd"])),
  lineCap: Schema.optional(Schema.Literals(["butt", "round", "square"])),
  lineJoin: Schema.optional(Schema.Literals(["miter", "round", "bevel"])),
  miterLimit: Schema.optional(Schema.Finite.check(Schema.isBetween({ minimum: 1, maximum: 100 }))),
  stroke: Schema.optional(Ink),
  strokeOpacity: Schema.optional(Ratio),
  strokeWidth: Schema.optional(Measure),
});
export type ShapePaint = typeof ShapePaint.Type;
const PaintField = { paint: ShapePaint };
const Segments = Schema.Array(PathSegment).check(Schema.isMaxLength(100000));
const Figure = Schema.Union([
  Schema.Struct({ ...PaintField, kind: Schema.Literal("path"), segments: Segments }),
  Schema.Struct({
    ...PaintField,
    kind: Schema.Literal("rect"),
    origin: VectorPoint,
    size: Schema.Tuple([Measure, Measure]),
    radius: Schema.optional(Radii),
  }),
  Schema.Struct({
    ...PaintField,
    kind: Schema.Literal("ellipse"),
    center: VectorPoint,
    radius: Radii,
  }),
]);
const GroupFields = {
  kind: Schema.Literal("group"),
  clip: Schema.optional(
    Schema.Struct({
      segments: Segments,
      rule: Schema.optional(Schema.Literals(["nonzero", "evenodd"])),
    }),
  ),
  opacity: Schema.optional(Ratio),
  transform: Schema.optional(Matrix),
};
export type VectorShape =
  | typeof Figure.Type
  | (Schema.Struct.Type<typeof GroupFields> & { readonly children: readonly VectorShape[] });
export const VectorShape = Schema.Union([
  Figure,
  Schema.Struct({
    ...GroupFields,
    children: Schema.Array(Schema.suspend((): Schema.Codec<VectorShape> => VectorShape)),
  }),
]);

const StyleField = { style: StyleSchema };
const LayerFields = { ...StyleField, kind: Schema.Literal("layer") };
const ClipFields = { ...StyleField, kind: Schema.Literal("clip"), path: Segments };
const ViewFields = { ...StyleField, kind: Schema.Literal("view") };
const TableFields = { ...StyleField, kind: Schema.Literal("table") };
const LinkFields = {
  ...StyleField,
  kind: Schema.Literal("link"),
  uri: LinkUri,
};
export const ListMarker = Schema.Literals([
  "disc",
  "dot",
  "dash",
  "decimal",
  "lowerAlpha",
  "upperAlpha",
  "lowerRoman",
  "upperRoman",
  "none",
]);
export type ListMarker = typeof ListMarker.Type;
const startsWith = (bytes: Uint8Array, signature: readonly number[], offset = 0) =>
  signature.every((value, index) => bytes[offset + index] === value);
export const PhotoFormat = Schema.Literals(["jpeg", "png", "webp"]);
export type PhotoFormat = typeof PhotoFormat.Type;
export const detectPhotoFormat = (bytes: Uint8Array): PhotoFormat | undefined =>
  startsWith(bytes, [0xff, 0xd8, 0xff])
    ? "jpeg"
    : startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
      ? "png"
      : startsWith(bytes, [0x52, 0x49, 0x46, 0x46]) &&
          startsWith(bytes, [0x57, 0x45, 0x42, 0x50], 8)
        ? "webp"
        : undefined;
export const PhotoSource = Schema.Struct({
  bytes: Schema.Uint8Array,
  format: PhotoFormat,
}).check(
  Schema.makeFilter((source: { readonly bytes: Uint8Array; readonly format: PhotoFormat }) =>
    detectPhotoFormat(source.bytes) === source.format
      ? true
      : "Photo bytes do not carry the signature of the declared format",
  ),
);
export type PhotoSource = typeof PhotoSource.Type;
const Signed = Schema.Finite.check(Schema.isBetween({ minimum: -1, maximum: 1 }));
export const PhotoFocus = Schema.Struct({ x: Ratio, y: Ratio });
export type PhotoFocus = typeof PhotoFocus.Type;
export const PhotoAdjustments = Schema.Struct({
  exposure: Schema.optional(Schema.Finite.check(Schema.isBetween({ minimum: -4, maximum: 4 }))),
  brightness: Schema.optional(Signed),
  contrast: Schema.optional(Signed),
  gamma: Schema.optional(Schema.Finite.check(Schema.isBetween({ minimum: 0.1, maximum: 10 }))),
  levels: Schema.optional(Schema.Struct({ black: Ratio, white: Ratio })),
  curve: Schema.optional(
    Schema.Array(Schema.Struct({ x: Ratio, y: Ratio })).check(Schema.isMaxLength(16)),
  ),
  saturation: Schema.optional(Signed),
  grayscale: Schema.optional(Schema.Boolean),
  sharpen: Schema.optional(
    Schema.Struct({
      amount: Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 4 })),
      radius: Schema.optional(Schema.Finite.check(Schema.isBetween({ minimum: 0.5, maximum: 8 }))),
    }),
  ),
  edges: Schema.optional(Ratio),
  blur: Schema.optional(Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 16 }))),
  vignette: Schema.optional(Schema.Struct({ amount: Ratio, softness: Schema.optional(Ratio) })),
  posterize: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 2, maximum: 64 }))),
  tone: Schema.optional(Schema.Array(Color).check(Schema.isMinLength(2), Schema.isMaxLength(3))),
});
export type PhotoAdjustments = typeof PhotoAdjustments.Type;
export const PhotoPlacement = Schema.Struct({
  fit: Schema.optional(Schema.Literals(["cover", "contain"])),
  focus: Schema.optional(PhotoFocus),
  dpi: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 36, maximum: 1200 }))),
  quality: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 }))),
  adjustments: Schema.optional(PhotoAdjustments),
});
export type PhotoPlacement = typeof PhotoPlacement.Type;
const ListFields = {
  ...StyleField,
  kind: Schema.Literal("list"),
  marker: ListMarker,
  start: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 1_000_000 }))),
  markerWidth: Schema.optional(Positive),
  markerStyle: Schema.optional(TextStyleSchema),
};
const Seed = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 0xffffffff }));
const Degrees = Schema.Finite.check(Schema.isBetween({ minimum: -360, maximum: 360 }));
const ArtFace = {
  family: Schema.optional(Schema.NonEmptyString),
  fontWeight: Schema.optional(Weight),
};
const Anchor = Schema.Finite.check(Schema.isBetween({ minimum: -4, maximum: 5 }));
export const DitherSource = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("image"),
    bytes: Schema.Uint8Array,
    fit: Schema.optional(Schema.Literals(["contain", "cover"])),
  }),
  Schema.Struct({ kind: Schema.Literal("linear"), angle: Schema.optional(Degrees) }),
  Schema.Struct({
    kind: Schema.Literal("radial"),
    center: Schema.optional(Schema.Tuple([Anchor, Anchor])),
    radius: Schema.optional(Positive),
  }),
  Schema.Struct({
    kind: Schema.Literal("noise"),
    seed: Schema.optional(Seed),
    scale: Schema.optional(Positive),
    octaves: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 6 }))),
    bands: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 64 }))),
  }),
  Schema.Struct({
    ...ArtFace,
    kind: Schema.Literal("text"),
    text: Printable.check(Schema.isMinLength(1), Schema.isMaxLength(256)),
    align: Schema.optional(Schema.Literals(["left", "center", "right"])),
  }),
]);
export type DitherSource = typeof DitherSource.Type;
export const DitherMethod = Schema.Literals([
  "bayer2",
  "bayer4",
  "bayer8",
  "blueNoise",
  "floydSteinberg",
  "atkinson",
  "halftoneDots",
  "halftoneLines",
]);
export type DitherMethod = typeof DitherMethod.Type;
const ToneFields = {
  brightness: Schema.optional(Schema.Finite.check(Schema.isBetween({ minimum: -1, maximum: 1 }))),
  contrast: Schema.optional(Schema.Finite.check(Schema.isBetween({ minimum: -1, maximum: 4 }))),
  gamma: Schema.optional(Schema.Finite.check(Schema.isBetween({ minimum: 0.1, maximum: 10 }))),
  blend: Schema.optional(BlendMode),
};
const FadeAnchor = Schema.Finite.check(Schema.isBetween({ minimum: -0.9, maximum: 2 }));
const FadeReach = Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 4 }));
const DitherFields = {
  ...ToneFields,
  source: DitherSource,
  palette: Schema.Array(Color).check(Schema.isMinLength(2), Schema.isMaxLength(16)),
  method: Schema.optional(DitherMethod),
  cell: Schema.optional(Schema.Finite.check(Schema.isBetween({ minimum: 0.1, maximum: 200 }))),
  angle: Schema.optional(Degrees),
  period: Schema.optional(Schema.Finite.check(Schema.isBetween({ minimum: 2, maximum: 400 }))),
  fade: Schema.optional(
    Schema.Union([
      Schema.Struct({ angle: Schema.optional(Degrees), from: Ratio, to: Ratio }),
      Schema.Struct({
        center: Schema.Tuple([FadeAnchor, FadeAnchor]),
        radius: Schema.optional(Schema.Tuple([Positive, Positive])),
        from: FadeReach,
        to: FadeReach,
      }),
    ]),
  ),
  knockout: Schema.optional(Schema.Boolean),
};
export const DitherArt = Schema.Struct(DitherFields);
export type DitherArt = typeof DitherArt.Type;
const GlyphText = Printable.check(Schema.isMinLength(1), Schema.isMaxLength(512));
const GlyphStep = Schema.Finite.check(Schema.isBetween({ minimum: 1, maximum: 400 }));
export const GlyphMarks = Schema.Union([
  Schema.Struct({ ...ArtFace, kind: Schema.Literal("characters"), ramp: GlyphText }),
  Schema.Struct({ ...ArtFace, kind: Schema.Literal("sequence"), text: GlyphText }),
  Schema.Struct({ kind: Schema.Literal("dots") }),
  Schema.Struct({ kind: Schema.Literal("squares") }),
]);
export type GlyphMarks = typeof GlyphMarks.Type;
const GlyphFields = {
  ...ToneFields,
  source: DitherSource,
  marks: GlyphMarks,
  palette: Schema.Array(Color).check(Schema.isMinLength(1), Schema.isMaxLength(16)),
  size: GlyphStep,
  pitch: Schema.optional(Schema.Tuple([GlyphStep, GlyphStep])),
  threshold: Schema.optional(Ratio),
  dither: Schema.optional(Schema.Boolean),
};
export const GlyphArt = Schema.Struct(GlyphFields);
export type GlyphArt = typeof GlyphArt.Type;
const Leaf = Schema.Union([
  Schema.Struct({ ...StyleField, kind: Schema.Literal("text"), runs: Schema.Array(Inline) }),
  Schema.Struct({
    ...StyleField,
    kind: Schema.Literal("image"),
    bytes: Schema.Uint8Array,
    fit: Schema.Literals(["contain", "cover"]),
  }),
  Schema.Struct({
    ...StyleField,
    ...PhotoPlacement.fields,
    kind: Schema.Literal("photo"),
    source: PhotoSource,
  }),
  Schema.Struct({ ...StyleField, kind: Schema.Literal("shape"), path: Schema.Array(PathCommand) }),
  Schema.Struct({
    ...StyleField,
    kind: Schema.Literal("anchor"),
    field: Schema.Boolean,
    name: Printable.check(Schema.isPattern(/^[^.]{1,160}$/)),
  }),
  Schema.Struct({
    ...StyleField,
    kind: Schema.Literal("rubric"),
    name: Printable.check(Schema.isPattern(/^[^.]{1,160}$/)),
  }),
  Schema.Struct({ ...StyleField, kind: Schema.Literal("pageBreak") }),
  Schema.Struct({
    ...StyleField,
    kind: Schema.Literal("mark"),
    id: AnchorId,
    level: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 6 }))),
    title: Schema.optional(Printable),
  }),
  Schema.Struct({
    ...StyleField,
    kind: Schema.Literal("field"),
    fieldType: Schema.Literals(["text", "checkbox"]),
    name: Printable.check(Schema.isPattern(/^[^.]{1,160}$/)),
    value: Schema.optional(Printable),
    checked: Schema.optional(Schema.Boolean),
    multiline: Schema.optional(Schema.Boolean),
    fontSize: Schema.optional(Positive.check(Schema.isLessThanOrEqualTo(72))),
  }),
  Schema.Struct({
    ...StyleField,
    kind: Schema.Literal("svg"),
    source: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2 * 1024 * 1024)),
  }),
  Schema.Struct({
    ...StyleField,
    kind: Schema.Literal("code"),
    symbology: Symbology,
    data: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096)),
    errorCorrection: Schema.optional(ErrorCorrection),
    color: Schema.optional(Color),
  }),
  Schema.Struct({
    ...StyleField,
    kind: Schema.Literal("plot"),
    polar: Schema.Boolean,
    aspect: Schema.Finite.check(Schema.isBetween({ minimum: 0.05, maximum: 4 })),
    surface: Schema.optional(Color),
    grid: Schema.optional(Color),
    left: PlotAxisSchema,
    bottom: PlotAxisSchema,
    marks: Schema.Array(PlotMarkSchema).check(Schema.isMaxLength(20000)),
    labels: Schema.Array(PlotLabelSchema).check(Schema.isMaxLength(20000)),
  }),
  Schema.Struct({
    ...StyleField,
    kind: Schema.Literal("drawing"),
    fit: Schema.optional(Schema.Literals(["contain", "cover", "stretch"])),
    shapes: Schema.Array(VectorShape),
    viewBox: Schema.optional(Schema.Tuple([Coordinate, Coordinate, Positive, Positive])),
  }),
  Schema.Struct({ ...StyleField, ...DitherFields, kind: Schema.Literal("dither") }),
  Schema.Struct({ ...StyleField, ...GlyphFields, kind: Schema.Literal("glyphs") }),
]);

const ColumnsFields = {
  ...StyleField,
  kind: Schema.Literal("columns"),
  count: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 6 })),
  columnGap: Schema.optional(Space),
  balance: Schema.optional(Schema.Boolean),
};

export type ComposeNode =
  | typeof Leaf.Type
  | (Schema.Struct.Type<typeof ColumnsFields> & { readonly children: readonly ComposeNode[] })
  | (Schema.Struct.Type<typeof ViewFields> & { readonly children: readonly ComposeNode[] })
  | (Schema.Struct.Type<typeof TableFields> & {
      readonly header: readonly ComposeNode[];
      readonly rows: readonly ComposeNode[];
    })
  | (Schema.Struct.Type<typeof LinkFields> & { readonly children: readonly ComposeNode[] })
  | (Schema.Struct.Type<typeof LayerFields> & { readonly children: readonly ComposeNode[] })
  | (Schema.Struct.Type<typeof ClipFields> & { readonly children: readonly ComposeNode[] })
  | (Schema.Struct.Type<typeof ListFields> & { readonly items: readonly ComposeNode[] });

export const NodeSchema: Schema.Codec<ComposeNode> = Schema.Union([
  Leaf,
  Schema.Struct({
    ...ViewFields,
    children: Schema.Array(Schema.suspend((): Schema.Codec<ComposeNode> => NodeSchema)),
  }),
  Schema.Struct({
    ...TableFields,
    header: Schema.Array(Schema.suspend((): Schema.Codec<ComposeNode> => NodeSchema)),
    rows: Schema.Array(Schema.suspend((): Schema.Codec<ComposeNode> => NodeSchema)),
  }),
  Schema.Struct({
    ...LinkFields,
    children: Schema.Array(Schema.suspend((): Schema.Codec<ComposeNode> => NodeSchema)),
  }),
  Schema.Struct({
    ...LayerFields,
    children: Schema.Array(Schema.suspend((): Schema.Codec<ComposeNode> => NodeSchema)),
  }),
  Schema.Struct({
    ...ClipFields,
    children: Schema.Array(Schema.suspend((): Schema.Codec<ComposeNode> => NodeSchema)),
  }),
  Schema.Struct({
    ...ListFields,
    items: Schema.Array(Schema.suspend((): Schema.Codec<ComposeNode> => NodeSchema)),
  }),
  Schema.Struct({
    ...ColumnsFields,
    children: Schema.Array(Schema.suspend((): Schema.Codec<ComposeNode> => NodeSchema)),
  }),
]);

export const FirstPageSchema = Schema.Struct({
  background: Schema.optional(NodeSchema),
  footer: Schema.optional(NodeSchema),
  header: Schema.optional(NodeSchema),
  margins: Schema.optional(Edges),
});
export type FirstPage = typeof FirstPageSchema.Type;

export const PrintSafeSchema = Schema.Struct({
  edge: Schema.optional(Measure),
  coverage: Schema.optional(Ratio),
});
export type PrintSafe = typeof PrintSafeSchema.Type;

export const PageSchema = Schema.Struct({
  background: Schema.optional(NodeSchema),
  body: NodeSchema,
  firstPage: Schema.optional(FirstPageSchema),
  footer: NodeSchema,
  header: NodeSchema,
  margins: Edges,
  printSafe: Schema.optional(PrintSafeSchema),
  size: Schema.Union([Schema.Literals(["A4", "Letter"]), Schema.Tuple([Positive, Positive])]),
});
export type ComposePage = typeof PageSchema.Type;

export const DocumentSchema = Schema.Struct({
  pages: Schema.Array(PageSchema).check(Schema.isMinLength(1), Schema.isMaxLength(1000)),
});
export type ComposeDocument = typeof DocumentSchema.Type;

const PdfDate = Schema.String.check(Schema.isPattern(/^D:\d{14}Z$/));
export const ComposeMetadata = Schema.Struct({
  title: Schema.optional(Schema.String),
  author: Schema.optional(Schema.String),
  createdAt: Schema.optional(PdfDate),
  subject: Schema.optional(Schema.String),
  keywords: Schema.optional(Schema.Array(Printable)),
  language: Schema.optional(Language),
});
export const ComposeAttachment = Schema.Struct({
  name: Printable.check(Schema.isPattern(/^[^/\\]{1,160}$/)),
  bytes: Schema.Uint8Array,
  mediaType: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9.+-]+\/[A-Za-z0-9.+-]+$/)),
  description: Schema.optional(Printable),
  modifiedAt: Schema.optional(PdfDate),
});
export type ComposeAttachment = typeof ComposeAttachment.Type;
export const ComposeFont = Schema.Struct({
  family: Schema.NonEmptyString,
  weight: Weight,
  style: FontStyle,
  bytes: Schema.Uint8Array,
});
export type ComposeFont = typeof ComposeFont.Type;
export const ThemeSchema = Schema.Struct({
  accent: Schema.optional(Hex),
  fontFamily: Schema.optional(Schema.NonEmptyString),
  ink: Schema.optional(Hex),
  line: Schema.optional(Hex),
  muted: Schema.optional(Hex),
  paper: Schema.optional(Hex),
  tint: Schema.optional(Hex),
  white: Schema.optional(Hex),
});
export type Theme = typeof ThemeSchema.Type;

export const ComposeOptionsSchema = Schema.Struct({
  attachments: Schema.optional(Schema.Array(ComposeAttachment).check(Schema.isMaxLength(64))),
  fonts: Schema.optional(Schema.Array(ComposeFont).check(Schema.isMaxLength(60))),
  metadata: Schema.optional(ComposeMetadata),
  theme: Schema.optional(ThemeSchema),
});
export type ComposeOptions = typeof ComposeOptionsSchema.Type;

export const ComposeErrorCode = Schema.Literals([
  "invalidDocument",
  "invalidFont",
  "assetLoadFailed",
  "wasmFailed",
  "composeFailed",
  "unsupportedImage",
  "printEdgeExceeded",
  "printCoverageExceeded",
]);
export type ComposeErrorCode = (typeof ComposeErrorCode)["Type"];

export const ComposeErrorMessageLocale = Schema.Literals(["en-US", "pt-BR"]);
export type ComposeErrorMessageLocale = (typeof ComposeErrorMessageLocale)["Type"];
export const ComposeErrorMessagesSchema = Schema.Record(
  ComposeErrorMessageLocale,
  Schema.Record(ComposeErrorCode, Schema.String),
);
export type ComposeErrorMessages = (typeof ComposeErrorMessagesSchema)["Type"];

export const composeErrorMessages = {
  "en-US": {
    invalidDocument: "The document is not a valid composition.",
    invalidFont: "A font is missing or cannot be used.",
    assetLoadFailed: "A compose asset could not be loaded.",
    wasmFailed: "The compose engine failed to run.",
    composeFailed: "The document could not be composed.",
    unsupportedImage: "The image format is not supported.",
    printEdgeExceeded: "Background art extends beyond the print-safe edge.",
    printCoverageExceeded: "Background art inks too much of the page body to print safely.",
  },
  "pt-BR": {
    invalidDocument: "O documento não é uma composição válida.",
    invalidFont: "Uma fonte está ausente ou não pode ser usada.",
    assetLoadFailed: "Não foi possível carregar um recurso da composição.",
    wasmFailed: "O motor de composição falhou ao executar.",
    composeFailed: "Não foi possível compor o documento.",
    unsupportedImage: "O formato da imagem não é suportado.",
    printEdgeExceeded: "A arte de fundo ultrapassa a margem segura de impressão.",
    printCoverageExceeded:
      "A arte de fundo cobre tinta demais na área do texto para uma impressão segura.",
  },
} satisfies ComposeErrorMessages;

export class ComposeError extends Schema.TaggedError<
  ComposeError,
  { readonly brand: unique symbol }
>()("ComposeError", {
  code: ComposeErrorCode,
  reason: Schema.String,
  status: Schema.optional(Schema.Int),
}) {
  get message(): string {
    return this.reason;
  }
}
