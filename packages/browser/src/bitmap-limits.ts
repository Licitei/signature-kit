import { displayListViewport } from "@signature-kit/engine/rpc";

export const workerBitmapLimits = { side: 8192, area: 4096 * 4096 };

export const fitsBitmap = (
  { width, height }: { width: number; height: number },
  { side, area }: typeof workerBitmapLimits,
) => width <= side && height <= side && width * height <= area;

export const fitScale = (
  page: Parameters<typeof displayListViewport>[0],
  limits: typeof workerBitmapLimits,
): number => {
  const viewport = displayListViewport(page);
  if (fitsBitmap(viewport, limits)) return page.scale;
  const { width, height } = viewport;
  const fitted =
    page.scale *
    Math.min(limits.side / width, limits.side / height, Math.sqrt(limits.area / (width * height)));
  return fitsBitmap(displayListViewport(page, fitted), limits) ? fitted : fitted * 0.999;
};
