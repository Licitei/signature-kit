import type { PathSegment, VectorShape } from "./schemas.js";

const lattice = (x: number, y: number, seed: number): number => {
  let hash = Math.imul(x, 0x27d4eb2d) ^ Math.imul(y, 0x165667b1) ^ Math.imul(seed, 0x9e3779b1);
  hash = Math.imul(hash ^ (hash >>> 15), 0x85ebca6b);
  hash = Math.imul(hash ^ (hash >>> 13), 0xc2b2ae35);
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
  let total = 0;
  let weight = 0;
  let amplitude = 1;
  let frequency = 1;
  for (let octave = 0; octave < octaves; octave += 1) {
    total += valueNoise(x * frequency, y * frequency, seed + octave * 101) * amplitude;
    weight += amplitude;
    amplitude *= 0.5;
    frequency *= 2;
  }
  return total / weight;
};
const rule = (x1: number, y1: number, x2: number, y2: number): PathSegment[] => [
  { kind: "move", to: [x1, y1] },
  { kind: "line", to: [x2, y2] },
];

type PixelGridInput = {
  readonly columns: number;
  readonly rows: number;
  readonly pitch: number;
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
  const segments: PathSegment[] = [];
  for (let row = 0; row < rows; row += 1) {
    let start = -1;
    for (let column = 0; column <= columns; column += 1) {
      const on = column < columns && options.lit(column, row);
      if (on && start < 0) start = column;
      if (!on && start >= 0) {
        const y = (row + 0.5) * pitch;
        const reach = square ? size - lead : 0.02 - lead;
        segments.push(...rule(start * pitch + lead, y, (column - 1) * pitch + lead + reach, y));
        start = -1;
      }
    }
  }
  return segments.length === 0
    ? []
    : [
        {
          kind: "path",
          segments,
          paint: square
            ? { stroke: options.color, strokeWidth: size, dash: [size, pitch - size] }
            : { stroke: options.color, strokeWidth: size, dash: [0.01, pitch], lineCap: "round" },
        },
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
