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

export const cellNoise = (column: number, row: number, seed = 1): number =>
  lattice(column, row, seed);

type SphereShadeInput = {
  readonly light?: readonly [number, number, number];
  readonly ambient?: number;
  readonly radius?: number;
  readonly center?: readonly [number, number];
};

export const sphereShade = (options: SphereShadeInput = {}): Field => {
  const [lx, ly, lz] = options.light ?? [-0.5, -0.6, 0.62];
  const length = Math.hypot(lx, ly, lz) || 1;
  const ambient = options.ambient ?? 0.06;
  const radius = options.radius ?? 0.5;
  const [cx, cy] = options.center ?? [0.5, 0.5];
  return (x, y) => {
    const dx = (x - cx) / radius;
    const dy = (y - cy) / radius;
    const inside = 1 - dx * dx - dy * dy;
    if (inside <= 0) return 0;
    const facing = (dx * lx + dy * ly + Math.sqrt(inside) * lz) / length;
    return ambient + (1 - ambient) * Math.max(0, facing);
  };
};

type DimensionLineInput = {
  readonly length: number;
  readonly color: string;
  readonly width?: number;
  readonly arrow?: number;
  readonly reach?: number;
  readonly vertical?: boolean;
};

export const DimensionLine = (options: DimensionLineInput): VectorShape[] => {
  const { length } = options;
  const arrow = options.arrow ?? 5;
  const reach = options.reach ?? 10;
  const middle = reach * 0.5;
  const point = (along: number, across: number): [number, number] =>
    options.vertical === true ? [across, along] : [along, across];
  const head = (tip: number, back: number): PathSegment[] => [
    { kind: "move", to: point(back, middle - arrow * 0.5) },
    { kind: "line", to: point(tip, middle) },
    { kind: "line", to: point(back, middle + arrow * 0.5) },
  ];
  return [
    {
      kind: "path",
      paint: { stroke: options.color, strokeWidth: options.width ?? 0.5 },
      segments: [
        { kind: "move", to: point(0, 0) },
        { kind: "line", to: point(0, reach) },
        { kind: "move", to: point(length, 0) },
        { kind: "line", to: point(length, reach) },
        { kind: "move", to: point(0, middle) },
        { kind: "line", to: point(length, middle) },
        ...head(0, arrow),
        ...head(length, length - arrow),
      ],
    },
  ];
};

type RegistrationMarksInput = {
  readonly size: Size;
  readonly color: string;
  readonly arm?: number;
  readonly ring?: number;
  readonly width?: number;
};

export const RegistrationMarks = (options: RegistrationMarksInput): VectorShape[] => {
  const [wide, tall] = options.size;
  const arm = options.arm ?? 5;
  const ring = options.ring ?? 0;
  const paint: ShapePaint = { stroke: options.color, strokeWidth: options.width ?? 0.5 };
  const spots: ReadonlyArray<readonly [number, number]> = [
    [0, 0],
    [wide, 0],
    [0, tall],
    [wide, tall],
  ];
  return [
    {
      kind: "path",
      paint,
      segments: spots.flatMap(([x, y]) => [
        ...rule(x - arm, y, x + arm, y),
        ...rule(x, y - arm, x, y + arm),
      ]),
    },
    ...(ring > 0
      ? spots.map(([x, y]): VectorShape => ({
          kind: "ellipse",
          center: [x, y],
          radius: ring,
          paint,
        }))
      : []),
  ];
};

type CellGridInput = {
  readonly columns: number;
  readonly rows: number;
  readonly size: number;
  readonly gap: number;
  readonly stroke: string;
  readonly width?: number;
  readonly lit?: ReadonlyArray<{ readonly cell: number; readonly fill: string }>;
};

export const CellGrid = (options: CellGridInput): VectorShape[] => {
  const step = options.size + options.gap;
  const width = options.width ?? 0.5;
  const fills = new Map((options.lit ?? []).map(({ cell, fill }) => [cell, fill]));
  return Array.from({ length: options.columns * options.rows }, (_, cell): VectorShape => {
    const fill = fills.get(cell);
    return {
      kind: "rect",
      origin: [
        (cell % options.columns) * step + width * 0.5,
        Math.floor(cell / options.columns) * step + width * 0.5,
      ],
      size: [options.size, options.size],
      paint: fill === undefined ? { stroke: options.stroke, strokeWidth: width } : { fill },
    };
  });
};

type StepBlocksInput = {
  readonly steps: readonly number[];
  readonly unit: number;
  readonly fills: readonly string[];
  readonly corner?: "topRight" | "topLeft" | "bottomRight" | "bottomLeft";
  readonly skip?: (column: number, row: number) => boolean;
};

export const StepBlocks = (options: StepBlocksInput): VectorShape[] => {
  const { steps, unit, fills } = options;
  const corner = options.corner ?? "topRight";
  const widest = Math.max(0, ...steps);
  const right = corner === "topRight" || corner === "bottomRight";
  const bottom = corner === "bottomRight" || corner === "bottomLeft";
  return steps.flatMap((count, row) =>
    Array.from({ length: count }, (_, column): VectorShape[] => {
      const fill = fills[(row + column * 2) % Math.max(1, fills.length)];
      return fill === undefined || options.skip?.(column, row) === true
        ? []
        : [
            {
              kind: "rect",
              origin: [
                (right ? widest - column - 1 : column) * unit,
                (bottom ? steps.length - row - 1 : row) * unit,
              ],
              size: [unit, unit],
              paint: { fill },
            },
          ];
    }).flat(),
  );
};

type WindowFrameInput = {
  readonly size: Size;
  readonly bar: number;
  readonly color: string;
  readonly paper?: string;
  readonly status?: number;
  readonly scroll?: number;
  readonly stripes?: number;
  readonly width?: number;
};

export const WindowFrame = (options: WindowFrameInput): VectorShape[] => {
  const [wide, tall] = options.size;
  const { bar, color } = options;
  const width = options.width ?? 1;
  const paper = options.paper ?? "#ffffff";
  const status = options.status ?? 0;
  const scroll = options.scroll ?? 0;
  const stripes = options.stripes ?? 6;
  const box = bar * 0.46;
  const inset = (bar - box) * 0.5;
  const gap = (bar - 8) / Math.max(1, stripes - 1);
  const paint: ShapePaint = { stroke: color, strokeWidth: width };
  return [
    {
      kind: "rect",
      origin: [width * 0.5, width * 0.5],
      size: [wide - width, tall - width],
      paint,
    },
    {
      kind: "path",
      paint,
      segments: [
        ...Array.from({ length: stripes }, (_, line) =>
          rule(inset * 2 + box + 4, 4 + line * gap, wide - 8, 4 + line * gap),
        ).flat(),
        ...rule(0, bar, wide, bar),
        ...(status > 0 ? rule(0, tall - status, wide, tall - status) : []),
        ...(scroll > 0 ? rule(wide - scroll, bar, wide - scroll, tall - status) : []),
      ],
    },
    {
      kind: "rect",
      origin: [inset + 2, inset],
      size: [box, box],
      paint: { ...paint, fill: paper },
    },
    ...(scroll > 0
      ? [
          {
            kind: "rect",
            origin: [wide - scroll + 2.5, bar + (tall - bar - status) * 0.08],
            size: [scroll - 5, (tall - bar - status) * 0.12],
            paint: { ...paint, fill: paper },
          } satisfies VectorShape,
        ]
      : []),
  ];
};

type FeedHolesInput = {
  readonly size: Size;
  readonly strip: number;
  readonly color: string;
  readonly spacing?: number;
  readonly radius?: number;
  readonly width?: number;
};

export const FeedHoles = (options: FeedHolesInput): VectorShape[] => {
  const [wide, tall] = options.size;
  const { strip, color } = options;
  const spacing = options.spacing ?? 36;
  const width = options.width ?? 0.5;
  const count = Math.max(0, Math.floor((tall - spacing) / spacing) + 1);
  return [
    {
      kind: "path",
      paint: { stroke: color, strokeWidth: width, dash: [3, 2.2] },
      segments: [...rule(strip, 0, strip, tall), ...rule(wide - strip, 0, wide - strip, tall)],
    },
    ...Array.from({ length: count }, (_, hole) =>
      [strip * 0.5, wide - strip * 0.5].map((x): VectorShape => ({
        kind: "ellipse",
        center: [x, spacing * 0.5 + hole * spacing],
        radius: options.radius ?? 5.6,
        paint: { stroke: color, strokeWidth: width },
      })),
    ).flat(),
  ];
};

type RulerInput = {
  readonly length: number;
  readonly color: string;
  readonly unit?: number;
  readonly width?: number;
  readonly vertical?: boolean;
};

export const Ruler = (options: RulerInput): VectorShape[] => {
  const unit = options.unit ?? 8.504;
  const mark = (along: number, across: number): PathSegment[] =>
    options.vertical === true ? rule(0, along, across, along) : rule(along, 0, along, across);
  return [
    {
      kind: "path",
      paint: { stroke: options.color, strokeWidth: options.width ?? 0.4 },
      segments: [
        ...mark(0, 0).slice(0, 1),
        options.vertical === true
          ? { kind: "line", to: [0, options.length] }
          : { kind: "line", to: [options.length, 0] },
        ...Array.from({ length: Math.floor(options.length / unit) + 1 }, (_, tick) =>
          mark(tick * unit, tick % 10 === 0 ? 12 : tick % 5 === 0 ? 8 : 4),
        ).flat(),
      ],
    },
  ];
};

type RuleInput = {
  readonly length: number;
  readonly color: string;
  readonly weight?: number;
  readonly style?: "solid" | "dashed" | "dotted";
  readonly pitch?: number;
};

export const RuleLine = (options: RuleInput): VectorShape[] => {
  const weight = options.weight ?? 0.6;
  const pitch = options.pitch ?? (options.style === "dotted" ? weight * 1.5 : 7);
  return [
    {
      kind: "path",
      segments: rule(0, weight, options.length, weight),
      paint: {
        stroke: options.color,
        strokeWidth: weight,
        ...(options.style === "dotted" ? { dash: [0.01, pitch], lineCap: "round" } : {}),
        ...(options.style === "dashed" ? { dash: [pitch * 0.57, pitch * 0.43] } : {}),
      },
    },
  ];
};

type MisregisterInput = {
  readonly size: Size;
  readonly colors: readonly [string, string];
  readonly offset?: readonly [number, number];
};

export const Misregister = (options: MisregisterInput): VectorShape[] => {
  const [under, over] = options.colors;
  const [dx, dy] = options.offset ?? [1.7, 1.7];
  return [
    { kind: "rect", origin: [dx, dy], size: [...options.size], paint: { fill: under } },
    {
      kind: "rect",
      origin: [0, 0],
      size: [...options.size],
      paint: { fill: over, blend: "multiply" },
    },
  ];
};
