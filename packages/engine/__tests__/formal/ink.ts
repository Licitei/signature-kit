import type { Box } from "./placement-model.js";

type Matrix = readonly [number, number, number, number, number, number];

const VERB_COORDS = [2, 2, 6, 0, 4];

const transformBox = ([a, b, c, d, e, f]: Matrix, [x0, y0, x1, y1]: Box<number>): Box<number> => {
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

const intersect = (left: Box<number>, right: Box<number> | undefined): Box<number> | undefined => {
  if (right === undefined) return left;
  const box: Box<number> = [
    Math.max(left[0], right[0]),
    Math.max(left[1], right[1]),
    Math.min(left[2], right[2]),
    Math.min(left[3], right[3]),
  ];
  return box[0] < box[2] && box[1] < box[3] ? box : undefined;
};

const grow = (box: Box<number>, amount: number): Box<number> => [
  box[0] - amount,
  box[1] - amount,
  box[2] + amount,
  box[3] + amount,
];

export type InkWalk = { readonly ink: ReadonlyArray<Box<number>>; readonly failed: boolean };

export const paintedInk = (ops: Uint8Array, page: Box<number>): InkWalk => {
  const view = new DataView(ops.buffer, ops.byteOffset, ops.byteLength);
  let offset = 0;
  let failed = false;
  const claim = (length: number) => {
    const at = offset;
    if (failed || at + length > ops.byteLength) {
      failed = true;
      offset = ops.byteLength;
      return undefined;
    }
    offset = at + length;
    return at;
  };
  const u8 = () => {
    const at = claim(1);
    return at === undefined ? 0 : view.getUint8(at);
  };
  const u32 = () => {
    const at = claim(4);
    return at === undefined ? 0 : view.getUint32(at, true);
  };
  const f32 = () => {
    const at = claim(4);
    return at === undefined ? 0 : view.getFloat32(at, true);
  };
  const matrix = (): Matrix => [f32(), f32(), f32(), f32(), f32(), f32()];
  const pathBounds = (): Box<number> | undefined => {
    const verbCount = u32();
    const verbsAt = claim(verbCount);
    const coordCount = u32();
    const coordsAt = claim(coordCount * 4);
    if (verbsAt === undefined || coordsAt === undefined) return undefined;
    const xs: Array<number> = [];
    const ys: Array<number> = [];
    let cursor = coordsAt;
    for (let index = 0; index < verbCount; index += 1) {
      const needed = VERB_COORDS[view.getUint8(verbsAt + index)] ?? 0;
      for (let pair = 0; pair < needed; pair += 2) {
        xs.push(view.getFloat32(cursor + pair * 4, true));
        ys.push(view.getFloat32(cursor + (pair + 1) * 4, true));
      }
      cursor += needed * 4;
    }
    return xs.length === 0
      ? undefined
      : [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
  };
  const gradient = (withMatrix: boolean) => {
    claim(1 + 6 * 4 + (withMatrix ? 6 * 4 : 0));
    claim(u32() * 8);
  };
  type State = {
    ctm: Matrix;
    clip: Box<number> | undefined;
    visibleFill: boolean;
    lineWidth: number;
  };
  const stack: Array<State> = [];
  let state: State = { ctm: [1, 0, 0, 1, 0, 0], clip: page, visibleFill: true, lineWidth: 1 };
  let path: Box<number> | undefined;
  const ink: Array<Box<number>> = [];
  const paint = (box: Box<number> | undefined) => {
    const clipped = box === undefined ? undefined : intersect(box, state.clip);
    if (clipped !== undefined) ink.push(clipped);
  };
  while (offset < ops.byteLength && !failed) {
    const code = u8();
    switch (code) {
      case 1:
        stack.push({ ...state });
        break;
      case 2:
        state = stack.pop() ?? state;
        break;
      case 3:
        state.ctm = matrix();
        break;
      case 4: {
        const bounds = pathBounds();
        path = bounds === undefined ? undefined : transformBox(state.ctm, bounds);
        break;
      }
      case 5:
        claim(1);
        if (state.visibleFill) paint(path);
        break;
      case 6: {
        const scale = Math.max(
          Math.hypot(state.ctm[0], state.ctm[1]),
          Math.hypot(state.ctm[2], state.ctm[3]),
        );
        paint(path === undefined ? undefined : grow(path, (state.lineWidth * scale) / 2));
        break;
      }
      case 7:
        claim(1);
        state.clip =
          path === undefined ? state.clip : (intersect(path, state.clip) ?? [0, 0, 0, 0]);
        break;
      case 8: {
        const at = claim(4);
        state.visibleFill =
          at !== undefined &&
          (ops[at + 3] ?? 0) > 0 &&
          !((ops[at] ?? 0) === 255 && (ops[at + 1] ?? 0) === 255 && (ops[at + 2] ?? 0) === 255);
        break;
      }
      case 9:
        claim(4);
        break;
      case 10:
        state.lineWidth = f32();
        break;
      case 11:
      case 12:
      case 15:
        claim(1);
        break;
      case 13:
        claim(4);
        break;
      case 14:
        claim(u32() * 4 + 4);
        break;
      case 16:
        u32();
        pathBounds();
        break;
      case 17:
        claim(1 + 4 + 24);
        break;
      case 18:
        break;
      case 19:
        claim(1 + 24 + 4);
        claim(u32());
        break;
      case 20:
        claim(1 + 1 + 4 * 6 + 3 + 1);
        paint(transformBox(state.ctm, [0, 0, 1, 1]));
        break;
      case 21:
        gradient(false);
        paint(state.clip);
        break;
      case 22:
        gradient(true);
        state.visibleFill = true;
        break;
      case 23:
        gradient(true);
        break;
      default:
        failed = true;
    }
  }
  return { ink, failed };
};
