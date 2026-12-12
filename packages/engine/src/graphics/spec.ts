import { Schema } from "effect";
import { ErrorCorrection, StyleSchema, TextStyleSchema } from "../composition/schemas.js";
import { IsoDate, NumberFormatSchema } from "./format.js";

const Label = Schema.String.check(Schema.isMaxLength(200));
const Value = Schema.Finite;
const Gap = Schema.NullOr(Value);

const SeriesSchema = Schema.Struct({
  name: Schema.NonEmptyString.check(Schema.isMaxLength(120)),
  values: Schema.Array(Gap).check(Schema.isMaxLength(2000)),
});

const common = {
  title: Schema.optional(Label),
  subtitle: Schema.optional(Label),
  source: Schema.optional(Label),
  aspect: Schema.optional(Schema.Finite.check(Schema.isBetween({ minimum: 0.1, maximum: 2 }))),
  valueFormat: Schema.optional(NumberFormatSchema),
  palette: Schema.optional(Schema.Literals(["categorical", "monochrome"])),
  patterns: Schema.optional(Schema.Boolean),
  legend: Schema.optional(Schema.Boolean),
  labels: Schema.optional(Schema.Literals(["auto", "all", "none"])),
};

const Series = Schema.Array(SeriesSchema).check(Schema.isMinLength(1), Schema.isMaxLength(8));
const Categories = Schema.Array(Label).check(Schema.isMinLength(1), Schema.isMaxLength(400));

const BarChartSchema = Schema.Struct({
  ...common,
  type: Schema.Literal("bar"),
  orientation: Schema.optional(Schema.Literals(["vertical", "horizontal"])),
  layout: Schema.optional(Schema.Literals(["grouped", "stacked"])),
  categories: Categories,
  series: Series,
});

const XAxisSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("category"), categories: Categories }),
  Schema.Struct({
    kind: Schema.Literal("time"),
    dates: Schema.Array(IsoDate).check(Schema.isMinLength(1), Schema.isMaxLength(2000)),
  }),
]);

const TargetSchema = Schema.Struct({ value: Value, label: Schema.optional(Label) });

const LineChartSchema = Schema.Struct({
  ...common,
  type: Schema.Literals(["line", "area"]),
  x: XAxisSchema,
  series: Series,
  stacked: Schema.optional(Schema.Boolean),
  smooth: Schema.optional(Schema.Boolean),
  zero: Schema.optional(Schema.Boolean),
  targets: Schema.optional(Schema.Array(TargetSchema).check(Schema.isMaxLength(4))),
});

const PieChartSchema = Schema.Struct({
  ...common,
  type: Schema.Literals(["pie", "donut"]),
  slices: Schema.Array(
    Schema.Struct({
      label: Schema.NonEmptyString.check(Schema.isMaxLength(120)),
      value: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
    }),
  ).check(Schema.isMinLength(1), Schema.isMaxLength(12)),
  center: Schema.optional(Schema.Struct({ value: Label, caption: Schema.optional(Label) })),
});

const ScatterChartSchema = Schema.Struct({
  ...common,
  type: Schema.Literal("scatter"),
  xFormat: Schema.optional(NumberFormatSchema),
  xLabel: Schema.optional(Label),
  yLabel: Schema.optional(Label),
  series: Schema.Array(
    Schema.Struct({
      name: Schema.NonEmptyString.check(Schema.isMaxLength(120)),
      points: Schema.Array(
        Schema.Struct({ x: Value, y: Value, label: Schema.optional(Label) }),
      ).check(Schema.isMaxLength(5000)),
    }),
  ).check(Schema.isMinLength(1), Schema.isMaxLength(3)),
});

export const ChartSpecSchema = Schema.Union([
  BarChartSchema,
  LineChartSchema,
  PieChartSchema,
  ScatterChartSchema,
]);
export type ChartSpec = typeof ChartSpecSchema.Type;
export type BarChartSpec = typeof BarChartSchema.Type;
export type LineChartSpec = typeof LineChartSchema.Type;
export type PieChartSpec = typeof PieChartSchema.Type;
export type ScatterChartSpec = typeof ScatterChartSchema.Type;

export const SparklineSchema = Schema.Struct({
  values: Schema.Array(Value).check(Schema.isMinLength(2), Schema.isMaxLength(2000)),
  color: Schema.optional(Schema.String),
  area: Schema.optional(Schema.Boolean),
  aspect: Schema.optional(Schema.Finite.check(Schema.isBetween({ minimum: 0.05, maximum: 1 }))),
});
export type SparklineSpec = typeof SparklineSchema.Type;

export const KpiSchema = Schema.Struct({
  label: Label,
  value: Value,
  format: Schema.optional(NumberFormatSchema),
  delta: Schema.optional(Value),
  deltaFormat: Schema.optional(NumberFormatSchema),
  deltaCaption: Schema.optional(Label),
  goodWhen: Schema.optional(Schema.Literals(["up", "down"])),
  trend: Schema.optional(Schema.Array(Value).check(Schema.isMinLength(2), Schema.isMaxLength(500))),
});
export type KpiSpec = typeof KpiSchema.Type;

export const QrCodeOptionsSchema = Schema.Struct({
  errorCorrection: Schema.optional(ErrorCorrection),
  color: StyleSchema.fields.color,
  style: Schema.optional(StyleSchema),
});
export type QrCodeOptions = typeof QrCodeOptionsSchema.Type;

export const BarcodeOptionsSchema = Schema.Struct({
  symbology: Schema.optional(Schema.Literals(["code128", "ean13", "itf"])),
  height: Schema.optional(Schema.Finite.check(Schema.isGreaterThan(0))),
  humanReadable: Schema.optional(Schema.Boolean),
  color: StyleSchema.fields.color,
  style: Schema.optional(StyleSchema),
  textStyle: Schema.optional(TextStyleSchema),
});
export type BarcodeOptions = typeof BarcodeOptionsSchema.Type;
