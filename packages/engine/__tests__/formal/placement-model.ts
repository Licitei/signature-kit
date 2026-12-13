import type { Algebra } from "../../../../tooling/formal/arith.js";

export type Box<N> = readonly [N, N, N, N];
export type Matrix<N> = readonly [N, N, N, N, N, N];
export type QuarterTurn = 0 | 90 | 180 | 270;
export const quarterTurnCatalog: ReadonlyArray<QuarterTurn> = [0, 90, 180, 270];

export const quarterTurnOf = (rotate: number): QuarterTurn => {
  const degrees = ((rotate % 360) + 360) % 360;
  return degrees === 90 ? 90 : degrees === 180 ? 180 : degrees === 270 ? 270 : 0;
};

export type Handle = "topLeft" | "topRight" | "bottomLeft" | "bottomRight";

export const placementModel = <N, B>(A: Algebra<N, B>) => {
  const box = (x0: N, y0: N, x1: N, y1: N): Box<N> => [x0, y0, x1, y1];
  const normalize = (value: Box<N>): Box<N> =>
    box(
      A.min(value[0], value[2]),
      A.min(value[1], value[3]),
      A.max(value[0], value[2]),
      A.max(value[1], value[3]),
    );
  const sideways = (turn: QuarterTurn) => turn === 90 || turn === 270;

  const pageSize = (turn: QuarterTurn, crop: Box<N>) => {
    const [x0, y0, x1, y1] = normalize(crop);
    return sideways(turn)
      ? { width: A.sub(y1, y0), height: A.sub(x1, x0) }
      : { width: A.sub(x1, x0), height: A.sub(y1, y0) };
  };

  const toVisible = (turn: QuarterTurn, crop: Box<N>, value: Box<N>): Box<N> => {
    const [x0, y0, x1, y1] = normalize(value);
    const [cx0, cy0, cx1, cy1] = normalize(crop);
    if (turn === 90) return box(A.sub(y0, cy0), A.sub(x0, cx0), A.sub(y1, cy0), A.sub(x1, cx0));
    if (turn === 180) return box(A.sub(cx1, x1), A.sub(y0, cy0), A.sub(cx1, x0), A.sub(y1, cy0));
    if (turn === 270) return box(A.sub(cy1, y1), A.sub(cx1, x1), A.sub(cy1, y0), A.sub(cx1, x0));
    return box(A.sub(x0, cx0), A.sub(cy1, y1), A.sub(x1, cx0), A.sub(cy1, y0));
  };

  const fromVisible = (turn: QuarterTurn, crop: Box<N>, rect: Box<N>): Box<N> => {
    const x0 = A.min(rect[0], rect[2]);
    const y0 = A.min(rect[1], rect[3]);
    const x1 = A.max(rect[0], rect[2]);
    const y1 = A.max(rect[1], rect[3]);
    const [cx0, cy0, cx1, cy1] = normalize(crop);
    if (turn === 90) return box(A.add(cx0, y0), A.add(cy0, x0), A.add(cx0, y1), A.add(cy0, x1));
    if (turn === 180) return box(A.sub(cx1, x1), A.add(cy0, y0), A.sub(cx1, x0), A.add(cy0, y1));
    if (turn === 270) return box(A.sub(cx1, y1), A.sub(cy1, x1), A.sub(cx1, y0), A.sub(cy1, x0));
    return box(A.add(cx0, x0), A.sub(cy1, y1), A.add(cx0, x1), A.sub(cy1, y0));
  };

  const pdfToViewer = (turn: QuarterTurn, crop: Box<N>, scale: N, value: Box<N>) => {
    const [x0, y0, x1, y1] = toVisible(turn, crop, value);
    return {
      x: A.mul(x0, scale),
      y: A.mul(y0, scale),
      width: A.mul(A.sub(x1, x0), scale),
      height: A.mul(A.sub(y1, y0), scale),
    };
  };

  const viewerToPdf = (
    turn: QuarterTurn,
    crop: Box<N>,
    scale: N,
    rect: { readonly x: N; readonly y: N; readonly width: N; readonly height: N },
  ) =>
    fromVisible(
      turn,
      crop,
      box(
        A.div(rect.x, scale),
        A.div(rect.y, scale),
        A.div(A.add(rect.x, rect.width), scale),
        A.div(A.add(rect.y, rect.height), scale),
      ),
    );

  const safeArea = (turn: QuarterTurn, crop: Box<N>, margin: N): Box<N> => {
    const { width, height } = pageSize(turn, crop);
    const four = A.num(4);
    const inset = A.max(A.num(0), A.min(A.min(margin, A.div(width, four)), A.div(height, four)));
    return box(inset, inset, A.sub(width, inset), A.sub(height, inset));
  };

  const fitInside = (rect: Box<N>, area: Box<N>): Box<N> => {
    const width = A.sub(rect[2], rect[0]);
    const height = A.sub(rect[3], rect[1]);
    const scale = A.min(
      A.min(A.num(1), A.div(A.sub(area[2], area[0]), width)),
      A.div(A.sub(area[3], area[1]), height),
    );
    const fittedWidth = A.mul(width, scale);
    const fittedHeight = A.mul(height, scale);
    const x0 = A.min(A.max(rect[0], area[0]), A.sub(area[2], fittedWidth));
    const y0 = A.min(A.max(rect[1], area[1]), A.sub(area[3], fittedHeight));
    return box(x0, y0, A.add(x0, fittedWidth), A.add(y0, fittedHeight));
  };

  const clampVisible = (turn: QuarterTurn, crop: Box<N>, value: Box<N>, margin: N): Box<N> => {
    const rect = toVisible(turn, crop, value);
    const area = safeArea(turn, crop, margin);
    const positive = A.and(
      A.lt(A.num(0), A.sub(rect[2], rect[0])),
      A.lt(A.num(0), A.sub(rect[3], rect[1])),
    );
    const sized = box(
      rect[0],
      rect[1],
      A.ite(positive, rect[2], A.add(rect[0], A.num(1))),
      A.ite(positive, rect[3], A.add(rect[1], A.num(1))),
    );
    return fitInside(sized, area);
  };

  const clamp = (turn: QuarterTurn, crop: Box<N>, value: Box<N>, margin: N): Box<N> =>
    fromVisible(turn, crop, clampVisible(turn, crop, value, margin));

  const resizeFrame = (
    turn: QuarterTurn,
    crop: Box<N>,
    value: Box<N>,
    resize: { readonly handle: Handle; readonly dx: N; readonly dy: N },
    margin: N,
    minWidthOption: N,
    aspectRatio?: N,
    targetOverride?: N,
  ): Box<N> => {
    const [x0, y0, x1, y1] = toVisible(turn, crop, value);
    const tiny = A.num(1e-6);
    const width = A.max(A.sub(x1, x0), tiny);
    const height = A.max(A.sub(y1, y0), tiny);
    const aspect = aspectRatio ?? A.div(width, height);
    const right = resize.handle === "topRight" || resize.handle === "bottomRight";
    const bottom = resize.handle === "bottomLeft" || resize.handle === "bottomRight";
    const anchorX = right ? x0 : x1;
    const anchorY = bottom ? y0 : y1;
    const grownWidth = right ? A.add(width, resize.dx) : A.sub(width, resize.dx);
    const grownHeight = bottom ? A.add(height, resize.dy) : A.sub(height, resize.dy);
    const one = A.num(1);
    const magnitude = (value: N) => A.max(value, A.sub(A.num(0), value));
    const byWidth = A.le(
      magnitude(A.sub(A.div(grownHeight, height), one)),
      magnitude(A.sub(A.div(grownWidth, width), one)),
    );
    const area = safeArea(turn, crop, margin);
    const roomX = right ? A.sub(area[2], anchorX) : A.sub(anchorX, area[0]);
    const roomY = bottom ? A.sub(area[3], anchorY) : A.sub(anchorY, area[1]);
    const minWidth = A.min(A.min(minWidthOption, roomX), A.mul(roomY, aspect));
    const target = targetOverride ?? A.ite(byWidth, grownWidth, A.mul(grownHeight, aspect));
    const nextWidth = A.max(minWidth, A.min(A.min(target, roomX), A.mul(roomY, aspect)));
    const nextHeight = A.div(nextWidth, aspect);
    const nx0 = right ? anchorX : A.sub(anchorX, nextWidth);
    const ny0 = bottom ? anchorY : A.sub(anchorY, nextHeight);
    return box(nx0, ny0, A.add(nx0, nextWidth), A.add(ny0, nextHeight));
  };

  const resizeVisible = (
    turn: QuarterTurn,
    crop: Box<N>,
    value: Box<N>,
    resize: { readonly handle: Handle; readonly dx: N; readonly dy: N },
    margin: N,
    minWidth: N,
    aspectRatio?: N,
  ): Box<N> =>
    clampVisible(
      turn,
      crop,
      fromVisible(
        turn,
        crop,
        resizeFrame(turn, crop, value, resize, margin, minWidth, aspectRatio),
      ),
      margin,
    );

  const resize = (
    turn: QuarterTurn,
    crop: Box<N>,
    value: Box<N>,
    change: { readonly handle: Handle; readonly dx: N; readonly dy: N },
    margin: N,
    minWidth: N,
    aspectRatio?: N,
  ): Box<N> =>
    fromVisible(
      turn,
      crop,
      resizeVisible(turn, crop, value, change, margin, minWidth, aspectRatio),
    );

  const displayTransform = (turn: QuarterTurn, view: Box<N>, scale: N): Matrix<N> => {
    const [x0, y0, x1, y1] = view;
    const zero = A.num(0);
    if (turn === 90)
      return [zero, scale, scale, zero, A.mul(A.neg(y0), scale), A.mul(A.neg(x0), scale)];
    if (turn === 180)
      return [A.neg(scale), zero, zero, scale, A.mul(x1, scale), A.mul(A.neg(y0), scale)];
    if (turn === 270)
      return [zero, A.neg(scale), A.neg(scale), zero, A.mul(y1, scale), A.mul(x1, scale)];
    return [scale, zero, zero, A.neg(scale), A.mul(A.neg(x0), scale), A.mul(y1, scale)];
  };

  const contains = (outer: Box<N>, inner: Box<N>) =>
    A.and(
      A.le(outer[0], inner[0]),
      A.le(outer[1], inner[1]),
      A.le(inner[2], outer[2]),
      A.le(inner[3], outer[3]),
    );

  const boxEquals = (left: Box<N>, right: Box<N>) =>
    A.and(
      A.eq(left[0], right[0]),
      A.eq(left[1], right[1]),
      A.eq(left[2], right[2]),
      A.eq(left[3], right[3]),
    );

  return {
    box,
    normalize,
    pageSize,
    toVisible,
    fromVisible,
    pdfToViewer,
    viewerToPdf,
    safeArea,
    fitInside,
    clampVisible,
    clamp,
    resizeFrame,
    resizeVisible,
    resize,
    displayTransform,
    contains,
    boxEquals,
  };
};
