import type { PathSegment, ShapePaint, VectorShape } from "./schemas.js";

const avalanche = (hash: number, shift: number, factor: number): number =>
  Math.imul(hash ^ (hash >>> shift), factor);

const lattice = (x: number, y: number, seed: number): number => {
  const hash = avalanche(
    avalanche(
      Math.imul(x, 0x27d4eb2d) ^ Math.imul(y, 0x165667b1) ^ Math.imul(seed, 0x9e3779b1),
      15,
      0x85ebca6b,
    ),
    13,
    0xc2b2ae35,
  );
  return ((hash ^ (hash >>> 16)) >>> 0) / 4294967295;
};

const smooth = (value: number): number => value * value * (3 - 2 * value);

const valueNoise = (x: number, y: number, seed: number): number => {
  const column = Math.floor(x);
  const row = Math.floor(y);
  const across = smooth(x - column);
  const down = smooth(y - row);
  const top =
    lattice(column, row, seed) +
    (lattice(column + 1, row, seed) - lattice(column, row, seed)) * across;
  const bottom =
    lattice(column, row + 1, seed) +
    (lattice(column + 1, row + 1, seed) - lattice(column, row + 1, seed)) * across;
  return top + (bottom - top) * down;
};

const fractalNoise = (x: number, y: number, seed = 1, octaves = 4): number => {
  const { total, weight } = Array.from({ length: Math.ceil(octaves) }).reduce<{
    readonly total: number;
    readonly weight: number;
  }>(
    (sum, _, octave) => {
      const amplitude = 0.5 ** octave;
      const frequency = 2 ** octave;
      return {
        total:
          sum.total + valueNoise(x * frequency, y * frequency, seed + octave * 101) * amplitude,
        weight: sum.weight + amplitude,
      };
    },
    { total: 0, weight: 0 },
  );
  return total / weight;
};

export const PathShape = (segments: readonly PathSegment[], paint: ShapePaint): VectorShape => ({
  kind: "path",
  segments,
  paint,
});

const rule = (x1: number, y1: number, x2: number, y2: number): PathSegment[] => [
  { kind: "move", to: [x1, y1] },
  { kind: "line", to: [x2, y2] },
];

type Point = readonly [number, number];
type Stroke = { readonly color: string; readonly strokeWidth?: number };

export const RegistrationMarks = ({
  points,
  size,
  color,
  strokeWidth = 0.5,
}: Stroke & { readonly points: readonly Point[]; readonly size: number }): VectorShape => {
  const arm = size / 2;
  return PathShape(
    points.flatMap(([x, y]) => [...rule(x - arm, y, x + arm, y), ...rule(x, y - arm, x, y + arm)]),
    { stroke: color, strokeWidth },
  );
};

type Grid = {
  readonly columns: number;
  readonly rows: number;
  readonly pitch: number;
};

export const LineGrid = ({
  columns,
  rows,
  pitch,
  color,
  strokeWidth = 0.35,
}: Grid & Stroke): VectorShape => {
  const segments = [
    ...Array.from({ length: columns + 1 }, (_, x) => rule(x * pitch, 0, x * pitch, rows * pitch)),
    ...Array.from({ length: rows + 1 }, (_, y) => rule(0, y * pitch, columns * pitch, y * pitch)),
  ].flat();
  return PathShape(segments, { stroke: color, strokeWidth });
};

type Circular = Stroke & { readonly center: Point; readonly radius: number };

export const RadialTicks = ({
  center: [x, y],
  radius,
  count,
  length,
  color,
  strokeWidth = 0.4,
}: Circular & { readonly count: number; readonly length: number }): VectorShape => {
  const segments = Array.from({ length: Math.ceil(count) }, (_, i) => {
    const angle = (2 * Math.PI * i) / count;
    const dx = Math.cos(angle);
    const dy = Math.sin(angle);
    return rule(
      x + dx * (radius - length),
      y + dy * (radius - length),
      x + dx * radius,
      y + dy * radius,
    );
  }).flat();
  return PathShape(segments, { stroke: color, strokeWidth });
};

export const Rosette = ({
  center: [x, y],
  radius,
  innerRadius,
  lobes,
  color,
  strokeWidth = 0.4,
}: Circular & { readonly innerRadius: number; readonly lobes: number }): VectorShape => {
  const steps = Math.max(2, Math.floor(lobes)) * 2;
  const angle = (2 * Math.PI) / steps;
  const tangent = (4 / 3) * Math.tan(angle / 4);
  const point = (index: number, offset = 0): Point => {
    const theta = (index % steps) * angle;
    const r = index % 2 === 0 ? radius : innerRadius;
    const dx = r * Math.cos(theta);
    const dy = r * Math.sin(theta);
    return [x + dx - offset * dy, y + dy + offset * dx];
  };
  const segments: PathSegment[] = [
    { kind: "move", to: point(0) },
    ...Array.from({ length: steps }, (_, index): PathSegment => ({
      kind: "cubic",
      control1: point(index, tangent),
      control2: point(index + 1, -tangent),
      to: point(index + 1),
    })),
    { kind: "close" },
  ];
  return PathShape(segments, { stroke: color, strokeWidth: Math.max(0.35, strokeWidth) });
};

type PixelGridInput = Grid & {
  readonly color: string;
  readonly lit: (column: number, row: number) => boolean;
  readonly size?: number;
  readonly shape?: "dot" | "square";
};

export const PixelGrid = (options: PixelGridInput): VectorShape[] => {
  const { columns, rows, pitch } = options;
  const size = options.size ?? pitch * 0.78;
  const square = options.shape === "square";
  const lead = square ? (pitch - size) * 0.5 : pitch * 0.5;
  const reach = square ? size : pitch * 0.5;
  const segments = Array.from({ length: Math.ceil(rows) }, (_, row) => {
    const y = (row + 0.5) * pitch;
    const lit = Array.from(
      { length: columns + 1 },
      (_, column) => column < columns && options.lit(column, row),
    );
    return lit.flatMap((on, start) => {
      const stop = on && lit[start - 1] !== true ? lit.indexOf(false, start) : -1;
      return stop < 0 ? [] : rule(start * pitch + lead, y, (stop - 1) * pitch + lead + reach, y);
    });
  }).flat();
  return segments.length === 0
    ? []
    : [
        PathShape(segments, {
          stroke: options.color,
          strokeWidth: size,
          ...(square ? { dash: [size, pitch - size] } : { dash: [0, pitch], lineCap: "round" }),
        }),
      ];
};

type NoiseProfileInput = {
  readonly count: number;
  readonly levels: number;
  readonly seed?: number;
  readonly lift?: number;
  readonly reach?: number;
  readonly swing?: number;
};

export const noiseProfile = (options: NoiseProfileInput): number[] => {
  const seed = options.seed ?? 1;
  return Array.from({ length: options.count }, (_, index) => {
    const wave = fractalNoise(index / (options.reach ?? 24), seed * 3.7, seed, 4) - 0.5;
    const level = (options.lift ?? 0.5) + wave * (options.swing ?? 1.7);
    return Math.round(options.levels * Math.min(1, Math.max(0, level)));
  });
};
