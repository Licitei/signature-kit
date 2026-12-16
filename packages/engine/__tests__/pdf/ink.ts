import { DisplayListReader } from "../display-list-reader.js";
import type { Box } from "./placement-model.js";

type Matrix = readonly [number, number, number, number, number, number];

const VERB_COORDS = [2, 2, 6, 0, 4];

const transformBox = ([a, b, c, d, e, f]: Matrix, [x0, y0, x1, y1]: Box): Box => {
  const corners = [
    [x0, y0],
    [x1, y0],
    [x0, y1],
    [x1, y1],
  ].map(([x = 0, y = 0]) => [a * x + c * y + e, b * x + d * y + f]);
  const xs = corners.map(([x = 0]) => x);
  const ys = corners.map(([, y = 0]) => y);
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
};

const intersect = (left: Box, right: Box | undefined): Box | undefined => {
  if (right === undefined) return left;
  const box: Box = [
    Math.max(left[0], right[0]),
    Math.max(left[1], right[1]),
    Math.min(left[2], right[2]),
    Math.min(left[3], right[3]),
  ];
  return box[0] < box[2] && box[1] < box[3] ? box : undefined;
};

const grow = (box: Box, amount: number): Box => [
  box[0] - amount,
  box[1] - amount,
  box[2] + amount,
  box[3] + amount,
];

export type InkWalk = { readonly ink: ReadonlyArray<Box>; readonly failed: boolean };

type InkOp =
  | { readonly kind: "none" }
  | { readonly kind: "save" }
  | { readonly kind: "restore" }
  | { readonly kind: "transform"; readonly matrix: Matrix }
  | { readonly kind: "path"; readonly bounds: Box | undefined }
  | { readonly kind: "fill" }
  | { readonly kind: "stroke" }
  | { readonly kind: "clip" }
  | { readonly kind: "fillColor"; readonly visible: boolean }
  | { readonly kind: "lineWidth"; readonly width: number }
  | { readonly kind: "image" }
  | { readonly kind: "shading" }
  | { readonly kind: "gradientFill" };

const none: InkOp = { kind: "none" };

const readMatrix = (reader: DisplayListReader): Matrix => [
  reader.f32(),
  reader.f32(),
  reader.f32(),
  reader.f32(),
  reader.f32(),
  reader.f32(),
];

const readPathBounds = (reader: DisplayListReader, view: DataView): Box | undefined => {
  const verbCount = reader.u32();
  const verbsAt = reader.claim(verbCount);
  const coordCount = reader.u32();
  const coordsAt = reader.claim(coordCount * 4);
  if (verbsAt === undefined || coordsAt === undefined) return undefined;
  const needs = Array.from(
    { length: verbCount },
    (_, index) => VERB_COORDS[view.getUint8(verbsAt + index)] ?? 0,
  );
  const starts = needs.reduce<ReadonlyArray<number>>(
    (list, needed, index) => [...list, (list[index] ?? coordsAt) + needed * 4],
    [coordsAt],
  );
  const points = needs.flatMap((needed, index) =>
    Array.from({ length: needed / 2 }, (_, pair) => {
      const at = (starts[index] ?? coordsAt) + pair * 2 * 4;
      return [view.getFloat32(at, true), view.getFloat32(at + 4, true)] as const;
    }),
  );
  const xs = points.map(([x]) => x);
  const ys = points.map(([, y]) => y);
  return xs.length === 0
    ? undefined
    : [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
};

const skipGradient = (reader: DisplayListReader, withMatrix: boolean) => {
  reader.claim(1 + 6 * 4 + (withMatrix ? 6 * 4 : 0));
  reader.claim(reader.u32() * 8);
};

const readInkOp = (reader: DisplayListReader, ops: Uint8Array, view: DataView): InkOp => {
  switch (reader.u8()) {
    case 1:
      return { kind: "save" };
    case 2:
      return { kind: "restore" };
    case 3:
      return { kind: "transform", matrix: readMatrix(reader) };
    case 4:
      return { kind: "path", bounds: readPathBounds(reader, view) };
    case 5:
      reader.claim(1);
      return { kind: "fill" };
    case 6:
      return { kind: "stroke" };
    case 7:
      reader.claim(1);
      return { kind: "clip" };
    case 8: {
      const at = reader.claim(4);
      return {
        kind: "fillColor",
        visible:
          at !== undefined &&
          (ops[at + 3] ?? 0) > 0 &&
          !((ops[at] ?? 0) === 255 && (ops[at + 1] ?? 0) === 255 && (ops[at + 2] ?? 0) === 255),
      };
    }
    case 9:
    case 13:
      reader.claim(4);
      return none;
    case 10:
      return { kind: "lineWidth", width: reader.f32() };
    case 11:
    case 12:
    case 15:
      reader.claim(1);
      return none;
    case 14:
      reader.claim(reader.u32() * 4 + 4);
      return none;
    case 16:
      reader.u32();
      readPathBounds(reader, view);
      return none;
    case 17:
      reader.claim(1 + 4 + 24);
      return none;
    case 18:
      return none;
    case 19:
      reader.claim(1 + 24 + 4);
      reader.claim(reader.u32());
      return none;
    case 20:
      reader.claim(1 + 1 + 4 * 6 + 3 + 1);
      return { kind: "image" };
    case 21:
      skipGradient(reader, false);
      return { kind: "shading" };
    case 22:
      skipGradient(reader, true);
      return { kind: "gradientFill" };
    case 23:
      skipGradient(reader, true);
      return none;
    default:
      reader.fail();
      return none;
  }
};

type State = {
  readonly ctm: Matrix;
  readonly clip: Box | undefined;
  readonly visibleFill: boolean;
  readonly lineWidth: number;
};

type Painting = {
  readonly state: State;
  readonly stack: ReadonlyArray<State>;
  readonly path: Box | undefined;
  readonly ink: Array<Box>;
};

const paint = (painting: Painting, box: Box | undefined): Painting => {
  const clipped = box === undefined ? undefined : intersect(box, painting.state.clip);
  if (clipped !== undefined) painting.ink.push(clipped);
  return painting;
};

const applyInkOp = (painting: Painting, op: InkOp): Painting => {
  const { state, path } = painting;
  switch (op.kind) {
    case "save":
      return { ...painting, stack: [...painting.stack, state] };
    case "restore":
      return {
        ...painting,
        state: painting.stack.at(-1) ?? state,
        stack: painting.stack.slice(0, -1),
      };
    case "transform":
      return { ...painting, state: { ...state, ctm: op.matrix } };
    case "path":
      return {
        ...painting,
        path: op.bounds === undefined ? undefined : transformBox(state.ctm, op.bounds),
      };
    case "fill":
      return state.visibleFill ? paint(painting, path) : painting;
    case "stroke": {
      const scale = Math.max(
        Math.hypot(state.ctm[0], state.ctm[1]),
        Math.hypot(state.ctm[2], state.ctm[3]),
      );
      return paint(
        painting,
        path === undefined ? undefined : grow(path, (state.lineWidth * scale) / 2),
      );
    }
    case "clip":
      return {
        ...painting,
        state: {
          ...state,
          clip: path === undefined ? state.clip : (intersect(path, state.clip) ?? [0, 0, 0, 0]),
        },
      };
    case "fillColor":
      return { ...painting, state: { ...state, visibleFill: op.visible } };
    case "lineWidth":
      return { ...painting, state: { ...state, lineWidth: op.width } };
    case "image":
      return paint(painting, transformBox(state.ctm, [0, 0, 1, 1]));
    case "shading":
      return paint(painting, state.clip);
    case "gradientFill":
      return { ...painting, state: { ...state, visibleFill: true } };
    case "none":
      return painting;
  }
};

export const paintedInk = (ops: Uint8Array, page: Box): InkWalk => {
  const view = new DataView(ops.buffer, ops.byteOffset, ops.byteLength);
  const reader = new DisplayListReader(ops);
  const decoded: InkOp[] = [];
  while (!reader.done) decoded.push(readInkOp(reader, ops, view));
  const painted = decoded.reduce(applyInkOp, {
    state: { ctm: [1, 0, 0, 1, 0, 0], clip: page, visibleFill: true, lineWidth: 1 },
    stack: [],
    path: undefined,
    ink: [],
  });
  return { ink: painted.ink, failed: reader.failed };
};
