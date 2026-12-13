import type { PdfCoreDisplayList } from "./tool-schemas.js";

export type Matrix = readonly [number, number, number, number, number, number];

export const displayListViewport = (
  list: Pick<PdfCoreDisplayList, "view" | "rotate" | "scale">,
  scale: number = list.scale,
): { readonly width: number; readonly height: number; readonly transform: Matrix } => {
  const [x0, y0, x1, y1] = list.view;
  const rotate = ((list.rotate % 360) + 360) % 360;
  const pageWidth = (x1 - x0) * scale;
  const pageHeight = (y1 - y0) * scale;
  const sideways = rotate === 90 || rotate === 270;
  const transform: Matrix =
    rotate === 90
      ? [0, scale, scale, 0, -y0 * scale, -x0 * scale]
      : rotate === 180
        ? [-scale, 0, 0, scale, x1 * scale, -y0 * scale]
        : rotate === 270
          ? [0, -scale, -scale, 0, y1 * scale, x1 * scale]
          : [scale, 0, 0, -scale, -x0 * scale, y1 * scale];
  return {
    width: Math.max(1, Math.ceil(sideways ? pageHeight : pageWidth)),
    height: Math.max(1, Math.ceil(sideways ? pageWidth : pageHeight)),
    transform,
  };
};
