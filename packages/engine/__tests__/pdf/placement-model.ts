export type Box = readonly [number, number, number, number];
export type Matrix = readonly [number, number, number, number, number, number];
export type QuarterTurn = 0 | 90 | 180 | 270;
export const quarterTurnCatalog: ReadonlyArray<QuarterTurn> = [0, 90, 180, 270];

export const quarterTurnOf = (rotate: number): QuarterTurn => {
  const degrees = ((rotate % 360) + 360) % 360;
  return degrees === 90 ? 90 : degrees === 180 ? 180 : degrees === 270 ? 270 : 0;
};

type Handle = "topLeft" | "topRight" | "bottomLeft" | "bottomRight";

const box = (x0: number, y0: number, x1: number, y1: number): Box => [x0, y0, x1, y1];
const normalize = (value: Box): Box =>
  box(
    Math.min(value[0], value[2]),
    Math.min(value[1], value[3]),
    Math.max(value[0], value[2]),
    Math.max(value[1], value[3]),
  );
const sideways = (turn: QuarterTurn) => turn === 90 || turn === 270;

const pageSize = (turn: QuarterTurn, crop: Box) => {
  const [x0, y0, x1, y1] = normalize(crop);
  return sideways(turn) ? { width: y1 - y0, height: x1 - x0 } : { width: x1 - x0, height: y1 - y0 };
};

const toVisible = (turn: QuarterTurn, crop: Box, value: Box): Box => {
  const [x0, y0, x1, y1] = normalize(value);
  const [cx0, cy0, cx1, cy1] = normalize(crop);
  if (turn === 90) return box(y0 - cy0, x0 - cx0, y1 - cy0, x1 - cx0);
  if (turn === 180) return box(cx1 - x1, y0 - cy0, cx1 - x0, y1 - cy0);
  if (turn === 270) return box(cy1 - y1, cx1 - x1, cy1 - y0, cx1 - x0);
  return box(x0 - cx0, cy1 - y1, x1 - cx0, cy1 - y0);
};

const fromVisible = (turn: QuarterTurn, crop: Box, rect: Box): Box => {
  const x0 = Math.min(rect[0], rect[2]);
  const y0 = Math.min(rect[1], rect[3]);
  const x1 = Math.max(rect[0], rect[2]);
  const y1 = Math.max(rect[1], rect[3]);
  const [cx0, cy0, cx1, cy1] = normalize(crop);
  if (turn === 90) return box(cx0 + y0, cy0 + x0, cx0 + y1, cy0 + x1);
  if (turn === 180) return box(cx1 - x1, cy0 + y0, cx1 - x0, cy0 + y1);
  if (turn === 270) return box(cx1 - y1, cy1 - x1, cx1 - y0, cy1 - x0);
  return box(cx0 + x0, cy1 - y1, cx0 + x1, cy1 - y0);
};

const pdfToViewer = (turn: QuarterTurn, crop: Box, scale: number, value: Box) => {
  const [x0, y0, x1, y1] = toVisible(turn, crop, value);
  return {
    x: x0 * scale,
    y: y0 * scale,
    width: (x1 - x0) * scale,
    height: (y1 - y0) * scale,
  };
};

const viewerToPdf = (
  turn: QuarterTurn,
  crop: Box,
  scale: number,
  rect: { readonly x: number; readonly y: number; readonly width: number; readonly height: number },
) =>
  fromVisible(
    turn,
    crop,
    box(
      rect.x / scale,
      rect.y / scale,
      (rect.x + rect.width) / scale,
      (rect.y + rect.height) / scale,
    ),
  );

const safeArea = (turn: QuarterTurn, crop: Box, margin: number): Box => {
  const { width, height } = pageSize(turn, crop);

  const inset = Math.max(0, Math.min(Math.min(margin, width / 4), height / 4));
  return box(inset, inset, width - inset, height - inset);
};

const fitInside = (rect: Box, area: Box): Box => {
  const width = rect[2] - rect[0];
  const height = rect[3] - rect[1];
  const scale = Math.min(Math.min(1, (area[2] - area[0]) / width), (area[3] - area[1]) / height);
  const fittedWidth = width * scale;
  const fittedHeight = height * scale;
  const x0 = Math.min(Math.max(rect[0], area[0]), area[2] - fittedWidth);
  const y0 = Math.min(Math.max(rect[1], area[1]), area[3] - fittedHeight);
  return box(x0, y0, x0 + fittedWidth, y0 + fittedHeight);
};

const clampVisible = (turn: QuarterTurn, crop: Box, value: Box, margin: number): Box => {
  const rect = toVisible(turn, crop, value);
  const area = safeArea(turn, crop, margin);
  const positive = 0 < rect[2] - rect[0] && 0 < rect[3] - rect[1];
  const sized = box(
    rect[0],
    rect[1],
    positive ? rect[2] : rect[0] + 1,
    positive ? rect[3] : rect[1] + 1,
  );
  return fitInside(sized, area);
};

const clamp = (turn: QuarterTurn, crop: Box, value: Box, margin: number): Box =>
  fromVisible(turn, crop, clampVisible(turn, crop, value, margin));

const resize = (
  turn: QuarterTurn,
  crop: Box,
  value: Box,
  resize: { readonly handle: Handle; readonly dx: number; readonly dy: number },
  margin: number,
  minWidthOption: number,
): Box => {
  const [x0, y0, x1, y1] = toVisible(turn, crop, value);
  const tiny = 1e-6;
  const width = Math.max(x1 - x0, tiny);
  const height = Math.max(y1 - y0, tiny);
  const aspect = width / height;
  const right = resize.handle === "topRight" || resize.handle === "bottomRight";
  const bottom = resize.handle === "bottomLeft" || resize.handle === "bottomRight";
  const anchorX = right ? x0 : x1;
  const anchorY = bottom ? y0 : y1;
  const grownWidth = right ? width + resize.dx : width - resize.dx;
  const grownHeight = bottom ? height + resize.dy : height - resize.dy;

  const byWidth = Math.abs(grownHeight / height - 1) <= Math.abs(grownWidth / width - 1);
  const area = safeArea(turn, crop, margin);
  const roomX = right ? area[2] - anchorX : anchorX - area[0];
  const roomY = bottom ? area[3] - anchorY : anchorY - area[1];
  const minWidth = Math.min(Math.min(minWidthOption, roomX), roomY * aspect);
  const target = byWidth ? grownWidth : grownHeight * aspect;
  const nextWidth = Math.max(minWidth, Math.min(Math.min(target, roomX), roomY * aspect));
  const nextHeight = nextWidth / aspect;
  const nx0 = right ? anchorX : anchorX - nextWidth;
  const ny0 = bottom ? anchorY : anchorY - nextHeight;
  const frame = box(nx0, ny0, nx0 + nextWidth, ny0 + nextHeight);
  return clamp(turn, crop, fromVisible(turn, crop, frame), margin);
};

const displayTransform = (turn: QuarterTurn, view: Box, scale: number): Matrix => {
  const [x0, y0, x1, y1] = view;

  if (turn === 90) return [0, scale, scale, 0, -y0 * scale, -x0 * scale];
  if (turn === 180) return [-scale, 0, 0, scale, x1 * scale, -y0 * scale];
  if (turn === 270) return [0, -scale, -scale, 0, y1 * scale, x1 * scale];
  return [scale, 0, 0, -scale, -x0 * scale, y1 * scale];
};

const contains = (outer: Box, inner: Box) =>
  outer[0] <= inner[0] && outer[1] <= inner[1] && inner[2] <= outer[2] && inner[3] <= outer[3];

const boxEquals = (left: Box, right: Box) =>
  left[0] === right[0] && left[1] === right[1] && left[2] === right[2] && left[3] === right[3];

export const exact = {
  box,
  normalize,
  pageSize,
  toVisible,
  fromVisible,
  pdfToViewer,
  viewerToPdf,
  safeArea,
  clamp,
  resize,
  displayTransform,
  contains,
  boxEquals,
};
