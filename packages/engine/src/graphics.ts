import { textOn } from "./composition/colors.js";
import { Match } from "effect";
import { Box, Row, Span, Stack, Text } from "./compose.js";
import type { ComposeNode, PlotLabel, PlotMark, Style } from "./composition/schemas.js";
import type { NumberFormat } from "./graphics/format.js";
import { axisFormatter, dateValue, numberFormatter, timeLabel } from "./graphics/format.js";
import type { LinearScale } from "./graphics/scales.js";
import { bandScale, linearScale, timeTicks } from "./graphics/scales.js";
import type {
  BarcodeOptions,
  BarChartSpec,
  ChartSpec,
  KpiSpec,
  LineChartSpec,
  PieChartSpec,
  QrCodeOptions,
  ScatterChartSpec,
  SparklineSpec,
} from "./graphics/spec.js";

export {
  formatDate,
  formatNumber,
  IsoDate,
  NumberFormatSchema,
  numberFormatter,
} from "./graphics/format.js";
export type { NumberFormat } from "./graphics/format.js";
export {
  BarcodeOptionsSchema,
  ChartSpecSchema,
  KpiSchema,
  QrCodeOptionsSchema,
  SparklineSchema,
} from "./graphics/spec.js";
export type {
  BarcodeOptions,
  BarChartSpec,
  ChartSpec,
  KpiSpec,
  LineChartSpec,
  PieChartSpec,
  QrCodeOptions,
  ScatterChartSpec,
  SparklineSpec,
} from "./graphics/spec.js";

type Hatch = NonNullable<Extract<PlotMark, { readonly kind: "bar" }>["hatch"]>;
type Color = NonNullable<Style["color"]>;

export const categoricalPalette: readonly Color[] = [
  "#257de0",
  "#f47230",
  "#00b894",
  "#f2a600",
  "#ee7fac",
  "#008a17",
  "#6a4ce2",
  "#ec4647",
];
const monochromePalette: readonly Color[] = ["#26302f", "#6f7b7a", "#a9b3b2", "#d3d9d8"];
const hatchOrder: readonly Hatch[] = ["none", "forward", "backward", "cross", "horizontal"];
const grid: Color = "#e5eae8";
const baseline: Color = "#a7b2b0";
export const Svg = (source: string, style: Style = {}): ComposeNode => ({
  kind: "svg",
  source,
  style,
});

const goodInk: Color = "#0b6b2a";
const badInk: Color = "#b3261e";

interface Paint {
  readonly fill: Color;
  readonly hatch: Hatch;
  readonly inside: Color;
}

const palette = (spec: ChartSpec, count: number): readonly Paint[] => {
  const mono = spec.palette === "monochrome";
  const patterned = mono || spec.patterns === true;
  return Array.from({ length: count }, (_, index) => {
    const fill: Color =
      count === 1 && !mono
        ? "accent"
        : ((mono ? monochromePalette : categoricalPalette)[
            index % (mono ? monochromePalette.length : categoricalPalette.length)
          ] ?? "accent");
    const inside: Color = fill === "accent" ? "onAccent" : textOn(fill, "#142127").strong;
    return {
      fill,
      hatch: patterned ? (hatchOrder[index % hatchOrder.length] ?? "none") : "none",
      inside,
    };
  });
};

const fallbackPaint: Paint = { fill: "accent", hatch: "none", inside: "onAccent" };
const paintAt = (paints: readonly Paint[], index: number): Paint => paints[index] ?? fallbackPaint;

const swatch = (paint: Paint): ComposeNode =>
  paint.hatch === "none"
    ? Box([], { width: 8, height: 8, background: paint.fill, borderRadius: 2 })
    : {
        kind: "plot",
        polar: false,
        aspect: 1,
        left: { ticks: [] },
        bottom: { ticks: [] },
        marks: [{ kind: "bar", bounds: [0, 0, 1, 1], fill: paint.fill, hatch: paint.hatch }],
        labels: [],
        style: { width: 9, height: 9 },
      };

export const Legend = (
  entries: readonly { readonly label: string; readonly paint: Paint }[],
): ComposeNode =>
  Row(
    entries.map(({ label, paint }) =>
      Row(
        [swatch(paint), Text(label, { fontSize: "caption", color: "muted", basis: 1, grow: 1 })],
        {
          gap: 5,
          align: "center",
          maxWidth: 220,
          basis: 18 + label.length * 4.4,
          grow: 0,
          shrink: 0,
        },
      ),
    ),
    { wrap: true, gap: 12 },
  );

const frame = (
  spec: ChartSpec,
  plot: ComposeNode,
  legend: readonly { readonly label: string; readonly paint: Paint }[],
): ComposeNode => {
  const head: ComposeNode[] = [];
  if (spec.title !== undefined)
    head.push(Text(spec.title, { fontSize: 11, fontWeight: 700, color: "ink" }));
  if (spec.subtitle !== undefined)
    head.push(Text(spec.subtitle, { fontSize: "small", color: "muted", lineHeight: 1.3 }));
  const showLegend = spec.legend ?? legend.length > 1;
  return Stack(
    [
      ...(head.length > 0 ? [Stack(head, { gap: 2 })] : []),
      ...(showLegend && legend.length > 0 ? [Legend(legend)] : []),
      plot,
      ...(spec.source === undefined
        ? []
        : [Text(spec.source, { fontSize: "caption", color: "muted" })]),
    ],
    { gap: 8, keepTogether: true },
  );
};

const valueTicks = (scale: LinearScale, format: NumberFormat) => {
  const extent = Math.max(Math.abs(scale.domain[0]), Math.abs(scale.domain[1]));
  const formatter = axisFormatter(format, extent, scale.step);
  return scale.ticks.map((value) => ({ position: scale.unit(value), label: formatter(value) }));
};

const labelFormatter = (format: NumberFormat, values: readonly number[]) =>
  numberFormatter(format, Math.max(0, ...values.map(Math.abs)) >= 100000);

const barChart = (spec: BarChartSpec): ComposeNode => {
  const horizontal = spec.orientation === "horizontal";
  const stacked = spec.layout === "stacked";
  const format = spec.valueFormat ?? {};
  const paints = palette(spec, spec.series.length);
  const count = spec.categories.length;
  const totals = spec.categories.map((_, index): readonly [number, number] => {
    const values = spec.series.map((series) => series.values[index] ?? 0);
    return [
      values.filter((value) => value >= 0).reduce((sum, value) => sum + value, 0),
      values.filter((value) => value < 0).reduce((sum, value) => sum + value, 0),
    ];
  });
  const extents = stacked
    ? totals.flat()
    : spec.series.flatMap((series) => series.values.map((value) => value ?? 0));
  const scale = linearScale(extents, true, horizontal ? 4 : 5);
  const zero = scale.unit(0);
  const band = bandScale(count, stacked || spec.series.length === 1 ? 0.35 : 0.22);
  const marks: PlotMark[] = [];
  const labels: PlotLabel[] = [];
  const formatter = labelFormatter(format, extents);
  const mode = spec.labels ?? "auto";
  const labelEach = mode === "all" || (mode === "auto" && spec.series.length === 1 && count <= 16);
  const place = (
    start: number,
    end: number,
    low: number,
    high: number,
  ): readonly [number, number, number, number] =>
    horizontal ? [low, 1 - end, high, 1 - start] : [start, low, end, high];
  const stacks = spec.categories.map((): [number, number] => [zero, zero]);
  spec.series.forEach((series, seriesIndex) => {
    const paint = paintAt(paints, seriesIndex);
    const width = stacked ? band.bandwidth : band.bandwidth / spec.series.length;
    spec.categories.forEach((_, index) => {
      const value = series.values[index];
      if (value === null || value === undefined) return;
      const start = band.start(index) + (stacked ? 0 : width * seriesIndex);
      const stack: [number, number] = stacks[index] ?? [zero, zero];
      const from = stacked ? (value >= 0 ? stack[0] : stack[1]) : zero;
      const to = from + (scale.unit(value) - zero);
      if (stacked) {
        if (value >= 0) stack[0] = to;
        else stack[1] = to;
      }
      const low = Math.min(from, to);
      const high = Math.max(from, to);
      const outermost =
        !stacked ||
        spec.series
          .slice(seriesIndex + 1)
          .every(
            (next) =>
              Math.sign(next.values[index] ?? 0) !== Math.sign(value) ||
              (next.values[index] ?? 0) === 0,
          );
      const end = !outermost
        ? "none"
        : horizontal
          ? value >= 0
            ? "right"
            : "left"
          : value >= 0
            ? "top"
            : "bottom";
      const bounds = place(start, start + width, low, high);
      marks.push({
        kind: "bar",
        bounds,
        fill: paint.fill,
        hatch: paint.hatch,
        end,
        thickness: stacked || spec.series.length === 1 ? 22 : 14,
      });
      if (labelEach && !stacked) {
        const center = start + width / 2;
        labels.push({
          anchor: horizontal ? [high, 1 - center] : [center, value >= 0 ? high : low],
          bounds,
          placement: horizontal ? "tip" : "cap",
          text: formatter(value),
          insideColor: paint.inside,
        });
      }
    });
  });
  if (stacked && mode !== "none") {
    totals.forEach(([positive], index) => {
      const center = band.center(index);
      const top = scale.unit(positive);
      labels.push({
        anchor: horizontal ? [top, 1 - center] : [center, top],
        placement: horizontal ? "right" : "above",
        text: formatter(positive),
        style: { fontWeight: 600 },
      });
    });
  }
  marks.push({
    kind: "rule",
    orientation: horizontal ? "vertical" : "horizontal",
    position: zero,
    color: baseline,
    width: 0.75,
  });
  const values = valueTicks(scale, format);
  const categories = spec.categories.map((label, index) => ({
    position: horizontal ? 1 - band.center(index) : band.center(index),
    label,
  }));
  const plot: ComposeNode = {
    kind: "plot",
    polar: false,
    aspect: spec.aspect ?? (horizontal ? Math.min(1.4, 0.12 + count * 0.065) : 0.5),
    grid,
    left: horizontal
      ? { ticks: categories, band: true, wrap: true, style: { color: "ink" } }
      : { ticks: values, grid: true },
    bottom: horizontal
      ? { ticks: values, grid: true }
      : { ticks: categories, band: true, wrap: true },
    marks,
    labels,
    style: {},
  };
  return frame(
    spec,
    plot,
    spec.series.map((series, index) => ({ label: series.name, paint: paintAt(paints, index) })),
  );
};

const lineChart = (spec: LineChartSpec): ComposeNode => {
  const format = spec.valueFormat ?? {};
  const area = spec.type === "area";
  const stacked = area && spec.stacked === true;
  const paints = palette(spec, spec.series.length);
  const length = spec.x.kind === "time" ? spec.x.dates.length : spec.x.categories.length;
  const times = spec.x.kind === "time" ? spec.x.dates.map(dateValue) : [];
  const first = times.length > 0 ? Math.min(...times) : 0;
  const last = times.length > 0 ? Math.max(...times) : 1;
  const across = (index: number): number =>
    spec.x.kind === "time"
      ? ((times[index] ?? first) - first) / Math.max(1, last - first)
      : length <= 1
        ? 0.5
        : index / (length - 1);
  const sums = Array.from({ length }, () => 0);
  const layers = spec.series.map((series) =>
    Array.from({ length }, (_, index) => {
      const value = series.values[index];
      if (value === null || value === undefined) return undefined;
      const base = stacked ? (sums[index] ?? 0) : 0;
      if (stacked) sums[index] = base + value;
      return { base, top: base + value, value };
    }),
  );
  const extents = layers.flatMap((layer) =>
    layer.flatMap((point) => (point === undefined ? [] : [point.top, point.base])),
  );
  const targets = spec.targets ?? [];
  const scale = linearScale(
    [...extents, ...targets.map((target) => target.value)],
    spec.zero ?? area,
    5,
  );
  const marks: PlotMark[] = [];
  const labels: PlotLabel[] = [];
  const formatter = labelFormatter(format, extents);
  const direct = spec.series.length <= 4 && (spec.labels ?? "auto") !== "none";
  layers.forEach((layer, seriesIndex) => {
    const paint = paintAt(paints, seriesIndex);
    const runs: { u: number; top: number; base: number; value: number }[][] = [[]];
    layer.forEach((point, index) => {
      const run = runs[runs.length - 1];
      if (point === undefined) {
        if (run !== undefined && run.length > 0) runs.push([]);
        return;
      }
      run?.push({
        u: across(index),
        top: scale.unit(point.top),
        base: scale.unit(point.base),
        value: point.value,
      });
    });
    for (const run of runs) {
      if (run.length === 0) continue;
      if (area)
        marks.push({
          kind: "area",
          upper: run.map((point) => [point.u, point.top]),
          lower: run.map((point) => [point.u, point.base]),
          fill: paint.fill,
          opacity: stacked ? 0.78 : 0.12,
          smooth: spec.smooth ?? false,
        });
      if (run.length > 1)
        marks.push({
          kind: "line",
          points: run.map((point) => [point.u, point.top]),
          color: paint.fill,
          width: 1.5,
          smooth: spec.smooth ?? false,
        });
    }
    const trailing = [...layer].reverse().findIndex((entry) => entry !== undefined);
    const end = trailing < 0 ? 0 : layer.length - 1 - trailing;
    const point = layer[end];
    if (point === undefined) return;
    const anchor: readonly [number, number] = [across(end), scale.unit(point.top)];
    marks.push({ kind: "dot", center: anchor, radius: 2.6, fill: paint.fill });
    if (direct) {
      const value = formatter(point.value);
      const name = spec.series[seriesIndex]?.name ?? "";
      labels.push({
        anchor,
        placement: "end",
        text: spec.series.length > 1 && name.length <= 18 ? `${name} ${value}` : value,
        style: { color: "ink", fontWeight: 600 },
      });
    }
  });
  for (const target of targets) {
    const position = scale.unit(target.value);
    marks.push({
      kind: "rule",
      orientation: "horizontal",
      position,
      color: "muted",
      width: 0.75,
      dash: [3, 2],
    });
    if (target.label !== undefined)
      labels.push({
        anchor: [0.01, position],
        placement: "above",
        text: target.label,
        style: { color: "muted" },
      });
  }
  if (scale.domain[0] <= 0 && scale.domain[1] >= 0)
    marks.push({
      kind: "rule",
      orientation: "horizontal",
      position: scale.unit(0),
      color: baseline,
      width: 0.75,
    });
  const bottom =
    spec.x.kind === "time"
      ? timeTicks(first, last, 6).map((tick, index) => ({
          position: (tick.time - first) / Math.max(1, last - first),
          label: timeLabel(tick.time, tick.unit, index === 0),
        }))
      : spec.x.categories.map((label, index) => ({ position: across(index), label }));
  const plot: ComposeNode = {
    kind: "plot",
    polar: false,
    aspect: spec.aspect ?? 0.5,
    grid,
    left: { ticks: valueTicks(scale, format), grid: true },
    bottom: { ticks: bottom },
    marks,
    labels,
    style: {},
  };
  return frame(
    spec,
    plot,
    spec.series.map((series, index) => ({ label: series.name, paint: paintAt(paints, index) })),
  );
};

const pieChart = (spec: PieChartSpec): ComposeNode => {
  const paints = palette(spec, Math.max(2, spec.slices.length));
  const total = spec.slices.reduce((sum, slice) => sum + slice.value, 0);
  const inner = spec.type === "donut" ? 0.58 : 0;
  const percent = numberFormatter({ style: "percent", fractionDigits: 0 });
  const value = numberFormatter(spec.valueFormat ?? {});
  const marks: PlotMark[] = [];
  const labels: PlotLabel[] = [];
  const sweeps = spec.slices.map((slice) => (total > 0 ? (slice.value / total) * Math.PI * 2 : 0));
  const ends = sweeps.reduce<number[]>((angles, sweep) => {
    angles.push((angles.at(-1) ?? 0) + sweep);
    return angles;
  }, []);
  spec.slices.forEach((slice, index) => {
    const sweep = sweeps[index] ?? 0;
    const angle = ends[index - 1] ?? 0;
    const paint = paintAt(paints, index);
    if (sweep > 0) {
      marks.push({
        kind: "wedge",
        start: angle,
        end: angle + sweep,
        inner,
        fill: paint.fill,
        hatch: paint.hatch,
      });
      const middle = angle + sweep / 2;
      const radius = (inner + 1) / 2;
      if ((spec.labels ?? "auto") !== "none")
        labels.push({
          anchor: [0.5 + 0.5 * radius * Math.sin(middle), 0.5 + 0.5 * radius * Math.cos(middle)],
          bounds: [angle, angle + sweep, inner, 1],
          placement: "center",
          text: percent(slice.value / total),
          style: { fontWeight: 600 },
          insideColor: paint.inside,
        });
    }
  });
  if (spec.center !== undefined && inner > 0) {
    labels.push({
      anchor: [0.5, spec.center.caption === undefined ? 0.5 : 0.54],
      placement: "middle",
      text: spec.center.value,
      style: { fontSize: 14, fontWeight: 700, color: "ink" },
    });
    if (spec.center.caption !== undefined)
      labels.push({
        anchor: [0.5, 0.43],
        placement: "middle",
        text: spec.center.caption,
        style: { color: "muted" },
      });
  }
  const plot: ComposeNode = {
    kind: "plot",
    polar: true,
    aspect: 1,
    left: { ticks: [] },
    bottom: { ticks: [] },
    marks,
    labels,
    style: { width: "32%" },
  };
  const valueWidth = 6 + Math.max(...spec.slices.map((slice) => value(slice.value).length)) * 4.8;
  const legend = Stack(
    spec.slices.map((slice, index) =>
      Row(
        [
          swatch(paintAt(paints, index)),
          Text(slice.label, { fontSize: "small", color: "ink", grow: 1, shrink: 1, basis: 1 }),
          Text(value(slice.value), {
            fontSize: "small",
            color: "muted",
            textAlign: "right",
            width: valueWidth,
          }),
          Text(total > 0 ? percent(slice.value / total) : "–", {
            fontSize: "small",
            fontWeight: 600,
            textAlign: "right",
            width: 36,
          }),
        ],
        { gap: 6, align: "center" },
      ),
    ),
    { gap: 5, grow: 1, basis: 1 },
  );
  return frame({ ...spec, legend: false }, Row([plot, legend], { gap: 18, align: "center" }), []);
};

const shapes: readonly NonNullable<Extract<PlotMark, { readonly kind: "dot" }>["shape"]>[] = [
  "circle",
  "square",
  "diamond",
];

const scatterChart = (spec: ScatterChartSpec): ComposeNode => {
  const paints = palette(spec, spec.series.length);
  const points = spec.series.flatMap((series) => series.points);
  const xs = linearScale(
    points.map((point) => point.x),
    false,
    5,
  );
  const ys = linearScale(
    points.map((point) => point.y),
    false,
    5,
  );
  const marks: PlotMark[] = [];
  const labels: PlotLabel[] = [];
  spec.series.forEach((series, index) => {
    const paint = paintAt(paints, index);
    for (const point of series.points) {
      const center: readonly [number, number] = [xs.unit(point.x), ys.unit(point.y)];
      marks.push({
        kind: "dot",
        center,
        radius: 3,
        fill: paint.fill,
        shape: shapes[index % shapes.length] ?? "circle",
      });
      if (point.label !== undefined && (spec.labels ?? "auto") !== "none")
        labels.push({
          anchor: center,
          placement: "right",
          text: point.label,
          style: { color: "muted" },
        });
    }
  });
  const plot: ComposeNode = {
    kind: "plot",
    polar: false,
    aspect: spec.aspect ?? 0.6,
    grid,
    left: { ticks: valueTicks(ys, spec.valueFormat ?? {}), grid: true },
    bottom: { ticks: valueTicks(xs, spec.xFormat ?? {}), grid: true },
    marks,
    labels,
    style: {},
  };
  const axes: ComposeNode[] = [];
  if (spec.yLabel !== undefined)
    axes.push(Text(spec.yLabel, { fontSize: "caption", color: "muted" }));
  axes.push(plot);
  if (spec.xLabel !== undefined)
    axes.push(Text(spec.xLabel, { fontSize: "caption", color: "muted", textAlign: "right" }));
  return frame(
    spec,
    Stack(axes, { gap: 3 }),
    spec.series.map((series, index) => ({ label: series.name, paint: paintAt(paints, index) })),
  );
};

export const Chart = (spec: ChartSpec): ComposeNode =>
  Match.value(spec).pipe(
    Match.when({ type: "bar" }, barChart),
    Match.when({ type: "line" }, lineChart),
    Match.when({ type: "area" }, lineChart),
    Match.when({ type: "pie" }, pieChart),
    Match.when({ type: "donut" }, pieChart),
    Match.when({ type: "scatter" }, scatterChart),
    Match.exhaustive,
  );

export const Sparkline = (spec: SparklineSpec, style: Style = {}): ComposeNode => {
  const low = Math.min(...spec.values);
  const span = Math.max(...spec.values) - low || 1;
  const points = spec.values.map((value, index): readonly [number, number] => [
    index / Math.max(1, spec.values.length - 1),
    0.08 + ((value - low) / span) * 0.84,
  ]);
  const color: Color = spec.color?.startsWith("#") === true ? spec.color : "accent";
  const marks: PlotMark[] = [];
  if (spec.area === true)
    marks.push({
      kind: "area",
      upper: points,
      lower: points.map(([across]): readonly [number, number] => [across, 0]),
      fill: color,
      opacity: 0.12,
      smooth: true,
    });
  marks.push({ kind: "line", points, color, width: 1.25, smooth: true });
  marks.push({
    kind: "dot",
    center: points[points.length - 1] ?? [1, 0.5],
    radius: 2,
    fill: color,
  });
  return {
    kind: "plot",
    polar: false,
    aspect: spec.aspect ?? 0.28,
    left: { ticks: [] },
    bottom: { ticks: [] },
    marks,
    labels: [],
    style,
  };
};

export const KpiTile = (spec: KpiSpec, style: Style = {}): ComposeNode => {
  const full = numberFormatter(spec.format ?? {})(spec.value);
  const value =
    full.length > 10
      ? numberFormatter({ ...spec.format, fractionDigits: 1 }, true)(spec.value)
      : full;
  const children: ComposeNode[] = [
    Text(spec.label, { fontSize: "caption", color: "muted", fontWeight: 600, letterSpacing: 0.2 }),
    Text(value, {
      fontSize: 19,
      fontWeight: 700,
      color: "ink",
      lineHeight: 1.1,
      fitSingleLine: true,
    }),
  ];
  if (spec.delta !== undefined) {
    const improving = (spec.goodWhen ?? "up") === "up" ? spec.delta >= 0 : spec.delta <= 0;
    const ink = improving ? goodInk : badInk;
    const shape =
      spec.delta > 0 ? "M5 1.5 9 8.5H1z" : spec.delta < 0 ? "M1 1.5h8L5 8.5z" : "M1.5 3.5h7v3h-7z";
    const delta = numberFormatter(spec.deltaFormat ?? { style: "percent", fractionDigits: 1 })(
      Math.abs(spec.delta),
    );
    children.push(
      Row(
        [
          Svg(
            `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><path d="${shape}" fill="${ink}"/></svg>`,
            {
              width: 7,
              height: 7,
            },
          ),
          Text(
            [
              Span(delta, { color: ink, fontWeight: 600 }),
              Span(` ${spec.deltaCaption ?? "vs. anterior"}`, { color: "muted" }),
            ],
            { fontSize: "caption", grow: 1 },
          ),
        ],
        { gap: 4, align: "center" },
      ),
    );
  }
  if (spec.trend !== undefined)
    children.push(Sparkline({ values: spec.trend, area: true }, { margin: [4, 0, 0, 0] }));
  return Stack(children, {
    gap: 4,
    padding: [10, 12, 10, 12],
    borderWidth: 0.75,
    borderColor: "line",
    borderRadius: 6,
    background: "white",
    keepTogether: true,
    ...style,
  });
};

export const QrCode = (data: string, options: QrCodeOptions = {}): ComposeNode => ({
  kind: "code",
  symbology: "qr",
  data,
  ...(options.errorCorrection === undefined ? {} : { errorCorrection: options.errorCorrection }),
  ...(options.color === undefined ? {} : { color: options.color }),
  style: { width: 96, ...options.style },
});

const ean13Digits = (data: string): string => {
  if (!/^\d{12}$/.test(data)) return data;
  const sum = Array.from({ length: 12 }, (_, index) => index).reduce(
    (total, index) => total + Number(data.charAt(index)) * (index % 2 === 0 ? 1 : 3),
    0,
  );
  return `${data}${(10 - (sum % 10)) % 10}`;
};

export const Barcode = (data: string, options: BarcodeOptions = {}): ComposeNode => {
  const symbology = options.symbology ?? "code128";
  const code: ComposeNode = {
    kind: "code",
    symbology,
    data,
    ...(options.color === undefined ? {} : { color: options.color }),
    style: { height: options.height ?? 42 },
  };
  if (options.humanReadable === false) return Stack([code], { width: 200, ...options.style });
  const text = symbology === "ean13" ? ean13Digits(data) : data;
  return Stack(
    [
      code,
      Text(text, {
        fontSize: "caption",
        letterSpacing: symbology === "code128" ? 0 : 1.2,
        textAlign: "center",
        color: options.color ?? "ink",
        ...options.textStyle,
      }),
    ],
    { gap: 2, width: 200, keepTogether: true, ...options.style },
  );
};
