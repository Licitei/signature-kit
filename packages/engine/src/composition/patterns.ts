import type { PathSegment, ShapePaint, VectorShape } from "./config.js";

type Size = readonly [number, number];
type Field = (x: number, y: number) => number;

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

export const fractalNoise = (x: number, y: number, seed = 1, octaves = 4): number => {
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

type DotGridInput = {
  readonly size: Size;
  readonly spacing: number;
  readonly radius: number;
  readonly color: string;
  readonly opacity?: number;
  readonly stagger?: boolean;
};

export const DotGrid = (options: DotGridInput): VectorShape[] => {
  const [width, height] = options.size;
  const { spacing } = options;
  const pitch = options.stagger === true ? spacing * 0.8660254 : spacing;
  const paint = (phase: number): ShapePaint => ({
    stroke: options.color,
    strokeWidth: options.radius * 2,
    lineCap: "round",
    dash: [0.01, spacing - 0.01],
    dashPhase: phase,
    ...(options.opacity === undefined ? {} : { strokeOpacity: options.opacity }),
  });
  const rows = Math.max(0, Math.floor((height - spacing * 0.5) / pitch) + 1);
  const even: PathSegment[] = [];
  const odd: PathSegment[] = [];
  for (let row = 0; row < rows; row += 1) {
    const y = spacing * 0.5 + row * pitch;
    (options.stagger === true && row % 2 === 1 ? odd : even).push(...rule(0, y, width, y));
  }
  const shapes: VectorShape[] = [{ kind: "path", segments: even, paint: paint(spacing * 0.5) }];
  if (odd.length > 0) shapes.push({ kind: "path", segments: odd, paint: paint(0) });
  return shapes;
};

type LineFieldInput = {
  readonly size: Size;
  readonly spacing: number;
  readonly color: string;
  readonly width?: number;
  readonly angle?: number;
  readonly opacity?: number;
  readonly dash?: readonly number[];
};

export const LineField = (options: LineFieldInput): VectorShape[] => {
  const [width, height] = options.size;
  const radians = ((options.angle ?? 0) * Math.PI) / 180;
  const cos = Math.cos(radians);
  const sin = Math.sin(radians);
  const reach = Math.hypot(width, height) * 0.5;
  const count = Math.ceil(reach / options.spacing);
  const segments: PathSegment[] = [];
  for (let index = -count; index <= count; index += 1) {
    const offset = index * options.spacing;
    const cx = width * 0.5 - sin * offset;
    const cy = height * 0.5 + cos * offset;
    segments.push(...rule(cx - cos * reach, cy - sin * reach, cx + cos * reach, cy + sin * reach));
  }
  return [
    {
      kind: "group",
      clip: {
        segments: [
          { kind: "move", to: [0, 0] },
          { kind: "line", to: [width, 0] },
          { kind: "line", to: [width, height] },
          { kind: "line", to: [0, height] },
          { kind: "close" },
        ],
      },
      children: [
        {
          kind: "path",
          segments,
          paint: {
            stroke: options.color,
            strokeWidth: options.width ?? 0.5,
            ...(options.dash === undefined ? {} : { dash: options.dash }),
            ...(options.opacity === undefined ? {} : { strokeOpacity: options.opacity }),
          },
        },
      ],
    },
  ];
};

export const GridLines = (options: Omit<LineFieldInput, "angle">): VectorShape[] => [
  ...LineField({ ...options, angle: 0 }),
  ...LineField({ ...options, angle: 90 }),
];

type ContourInput = {
  readonly size: Size;
  readonly color: string;
  readonly seed?: number;
  readonly scale?: number;
  readonly levels?: number;
  readonly step?: number;
  readonly width?: number;
  readonly opacity?: number;
  readonly field?: Field;
};

const corners = [
  [0, 0],
  [1, 0],
  [1, 1],
  [0, 1],
];
const cases: ReadonlyArray<ReadonlyArray<readonly [number, number]>> = [
  [],
  [[3, 0]],
  [[0, 1]],
  [[3, 1]],
  [[1, 2]],
  [
    [3, 0],
    [1, 2],
  ],
  [[0, 2]],
  [[3, 2]],
  [[2, 3]],
  [[2, 0]],
  [
    [0, 1],
    [2, 3],
  ],
  [[2, 1]],
  [[1, 3]],
  [[1, 0]],
  [[0, 3]],
  [],
];

export const ContourLines = (options: ContourInput): VectorShape[] => {
  const [width, height] = options.size;
  const step = options.step ?? 7;
  const scale = options.scale ?? 160;
  const seed = options.seed ?? 7;
  const field: Field = options.field ?? ((x, y) => fractalNoise(x / scale, y / scale, seed, 3));
  const columns = Math.ceil(width / step);
  const rows = Math.ceil(height / step);
  const stride = columns + 1;
  const values: number[] = [];
  for (let row = 0; row <= rows; row += 1) {
    for (let column = 0; column <= columns; column += 1) {
      values.push(field(column * step, row * step));
    }
  }
  const at = (column: number, row: number): number => values[row * stride + column] ?? 0;
  const low = values.reduce((least, value) => Math.min(least, value), 1);
  const high = values.reduce((most, value) => Math.max(most, value), 0);
  const levels = options.levels ?? 9;
  const segments: PathSegment[] = [];
  for (let index = 1; index <= levels; index += 1) {
    const level = low + ((high - low) * index) / (levels + 1);
    const points = new Map<number, readonly [number, number]>();
    const links = new Map<number, number[]>();
    const edge = (column: number, row: number, side: number): number => {
      const horizontal = side === 0 || side === 2;
      const x = side === 1 ? column + 1 : column;
      const y = side === 2 ? row + 1 : row;
      const id = (y * stride + x) * 2 + (horizontal ? 0 : 1);
      if (!points.has(id)) {
        const [ax, ay] = corners[side] ?? [0, 0];
        const [bx, by] = corners[(side + 1) % 4] ?? [0, 0];
        const first = at(column + (ax ?? 0), row + (ay ?? 0));
        const second = at(column + (bx ?? 0), row + (by ?? 0));
        const along = second === first ? 0.5 : (level - first) / (second - first);
        points.set(id, [
          (column + (ax ?? 0) + ((bx ?? 0) - (ax ?? 0)) * along) * step,
          (row + (ay ?? 0) + ((by ?? 0) - (ay ?? 0)) * along) * step,
        ]);
      }
      return id;
    };
    const link = (from: number, to: number) => {
      const list = links.get(from);
      if (list === undefined) links.set(from, [to]);
      else list.push(to);
    };
    for (let row = 0; row < rows; row += 1) {
      for (let column = 0; column < columns; column += 1) {
        const shape =
          (at(column, row) > level ? 1 : 0) |
          (at(column + 1, row) > level ? 2 : 0) |
          (at(column + 1, row + 1) > level ? 4 : 0) |
          (at(column, row + 1) > level ? 8 : 0);
        for (const [from, to] of cases[shape] ?? []) {
          const start = edge(column, row, from);
          const end = edge(column, row, to);
          link(start, end);
          link(end, start);
        }
      }
    }
    const seen = new Set<number>();
    const walk = (start: number) => {
      const chain: number[] = [start];
      seen.add(start);
      let current = start;
      for (;;) {
        const next = (links.get(current) ?? []).find((candidate) => !seen.has(candidate));
        if (next === undefined) break;
        seen.add(next);
        chain.push(next);
        current = next;
      }
      const closed = chain.length > 2 && (links.get(current) ?? []).includes(start);
      const line = chain.flatMap((id) => {
        const point = points.get(id);
        return point === undefined ? [] : [point];
      });
      const [head, ...rest] = line;
      if (head === undefined || rest.length === 0) return;
      segments.push({ kind: "move", to: [head[0], head[1]] });
      rest.forEach((point, position) => {
        const following = rest[position + 1];
        if (following === undefined) {
          segments.push({ kind: "line", to: [point[0], point[1]] });
          return;
        }
        segments.push({
          kind: "quadratic",
          control: [point[0], point[1]],
          to: [(point[0] + following[0]) * 0.5, (point[1] + following[1]) * 0.5],
        });
      });
      if (closed) segments.push({ kind: "close" });
    };
    for (const [id, list] of links) if (list.length === 1 && !seen.has(id)) walk(id);
    for (const id of links.keys()) if (!seen.has(id)) walk(id);
  }
  return [
    {
      kind: "path",
      segments,
      paint: {
        stroke: options.color,
        strokeWidth: options.width ?? 0.4,
        lineJoin: "round",
        lineCap: "round",
        ...(options.opacity === undefined ? {} : { strokeOpacity: options.opacity }),
      },
    },
  ];
};

type HalftoneInput = {
  readonly size: Size;
  readonly spacing: number;
  readonly color: string;
  readonly tone: Field;
  readonly angle?: number;
  readonly maxRadius?: number;
  readonly steps?: number;
  readonly opacity?: number;
};

export const HalftoneDots = (options: HalftoneInput): VectorShape[] => {
  const [width, height] = options.size;
  const { spacing } = options;
  const steps = options.steps ?? 8;
  const largest = options.maxRadius ?? spacing * 0.5;
  const radians = ((options.angle ?? 45) * Math.PI) / 180;
  const cos = Math.cos(radians);
  const sin = Math.sin(radians);
  const reach = Math.ceil(Math.hypot(width, height) / spacing / 2) + 1;
  const buckets: PathSegment[][] = Array.from({ length: steps }, () => []);
  for (let row = -reach; row <= reach; row += 1) {
    for (let column = -reach; column <= reach; column += 1) {
      const x = width * 0.5 + (column * cos - row * sin) * spacing;
      const y = height * 0.5 + (column * sin + row * cos) * spacing;
      if (x < 0 || y < 0 || x > width || y > height) continue;
      const amount = Math.min(1, Math.max(0, options.tone(x / width, y / height)));
      const bucket = Math.round(Math.sqrt(amount) * steps);
      if (bucket === 0) continue;
      buckets[bucket - 1]?.push(...rule(x, y, x + 0.01, y));
    }
  }
  return buckets.flatMap((segments, index): VectorShape[] =>
    segments.length === 0
      ? []
      : [
          {
            kind: "path",
            segments,
            paint: {
              stroke: options.color,
              strokeWidth: (largest * 2 * (index + 1)) / steps,
              lineCap: "round",
              ...(options.opacity === undefined ? {} : { strokeOpacity: options.opacity }),
            },
          },
        ],
  );
};
