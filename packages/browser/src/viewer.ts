import { Effect } from "effect";
import { LocalError, pdfToViewer } from "@signature-kit/engine/rpc";
import type {
  PdfPageBitmap,
  PdfReadPageResult,
  PdfRenderInput,
  PdfViewport,
  PlacementViewport,
  ViewerRect,
} from "@signature-kit/engine/rpc";
import { LocalClient } from "./client.js";

type Rectangle = readonly [number, number, number, number];

const transformRectangle = (rectangle: Rectangle, matrix: DOMMatrixReadOnly): Rectangle => {
  const [x0, y0, x1, y1] = rectangle;
  const corners = [
    matrix.transformPoint({ x: x0, y: y0 }),
    matrix.transformPoint({ x: x0, y: y1 }),
    matrix.transformPoint({ x: x1, y: y0 }),
    matrix.transformPoint({ x: x1, y: y1 }),
  ];
  const x = corners.map((point) => point.x);
  const y = corners.map((point) => point.y);
  return [Math.min(...x), Math.min(...y), Math.max(...x), Math.max(...y)];
};

export const pdfToCanvasRect = (viewport: PdfViewport, rectangle: Rectangle): Rectangle =>
  transformRectangle(rectangle, new DOMMatrixReadOnly([...viewport.transform]));

export const canvasToPdfRect = (viewport: PdfViewport, rectangle: Rectangle): Rectangle =>
  transformRectangle(rectangle, new DOMMatrixReadOnly([...viewport.transform]).inverse());

export const paintPage = (
  canvas: HTMLCanvasElement | OffscreenCanvas,
  input: PdfRenderInput,
): Effect.Effect<Omit<PdfPageBitmap, "bitmap">, LocalError, LocalClient> =>
  LocalClient.use((client) =>
    Effect.acquireUseRelease(
      client.renderPage(input),
      ({ bitmap, ...viewport }) =>
        Effect.try({
          try: () => {
            const context = canvas.getContext("2d", { alpha: false });
            if (context === null) return null;
            canvas.width = viewport.width;
            canvas.height = viewport.height;
            context.drawImage(bitmap, 0, 0);
            return viewport;
          },
          catch: () => new LocalError({ code: "canvasUnavailable" }),
        }).pipe(
          Effect.filterOrFail(
            (viewport) => viewport !== null,
            () => new LocalError({ code: "canvasUnavailable" }),
          ),
        ),
      ({ bitmap }) => Effect.sync(() => bitmap.close()),
    ),
  );

type Page = PdfReadPageResult;

export const searchPage = (
  page: Page,
  viewport: PlacementViewport,
  query: string,
): ReadonlyArray<ViewerRect> => {
  if (query.length === 0) return [];
  const pattern = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "giu");
  const geometry = { pageIndex: page.pageIndex, ...page.page };
  return page.runs.flatMap(({ text, rect: [left, bottom, right, top] }) => {
    const unit = (right - left) / text.length;
    return Array.from(text.matchAll(pattern), (match) =>
      pdfToViewer(geometry, viewport, [
        left + unit * match.index,
        bottom,
        left + unit * (match.index + match[0].length),
        top,
      ]),
    );
  });
};

const position = (element: HTMLElement, { x, y, width, height }: ViewerRect) => {
  Object.assign(element.style, {
    position: "absolute",
    left: x + "px",
    top: y + "px",
    width: width + "px",
    height: height + "px",
  });
};

export const textLayer = (page: Page, viewport: PlacementViewport): DocumentFragment => {
  const fragment = document.createDocumentFragment();
  const geometry = { pageIndex: page.pageIndex, ...page.page };
  const rotation = ((geometry.rotate % 360) + 360) % 360;
  const context = document.createElement("canvas").getContext("2d");
  for (const run of page.runs) {
    if (run.text.length === 0) continue;
    const rect = pdfToViewer(geometry, viewport, run.rect);
    const span = document.createElement("span");
    span.textContent = run.text;
    const sideways = rotation === 90 || rotation === 270;
    const width = sideways ? rect.height : rect.width;
    const height = sideways ? rect.width : rect.height;
    const font = height + "px sans-serif";
    if (context !== null) context.font = font;
    const measured = context?.measureText(run.text).width ?? width;
    position(span, {
      x: rect.x + rect.width / 2,
      y: rect.y + rect.height / 2,
      width: measured,
      height,
    });
    Object.assign(span.style, {
      whiteSpace: "pre",
      userSelect: "text",
      color: "transparent",
      font,
      lineHeight: "1",
      transform:
        "translate(-50%, -50%) rotate(" +
        rotation +
        "deg) scaleX(" +
        (measured > 0 ? width / measured : 1) +
        ")",
    });
    fragment.append(span);
  }
  return fragment;
};

export const highlightLayer = (matches: ReadonlyArray<ViewerRect>): DocumentFragment => {
  const fragment = document.createDocumentFragment();
  for (const match of matches) {
    const mark = document.createElement("mark");
    position(mark, match);
    mark.style.pointerEvents = "none";
    mark.style.opacity = "0.35";
    fragment.append(mark);
  }
  return fragment;
};

export const linkLayer = (
  page: Page,
  viewport: PlacementViewport,
  onPage: (pageIndex: number) => void,
): DocumentFragment => {
  const fragment = document.createDocumentFragment();
  const geometry = { pageIndex: page.pageIndex, ...page.page };
  for (const { uri, rect } of page.links) {
    const anchor = document.createElement("a");
    if (/^#page=[1-9]\d*$/.test(uri)) {
      const number = Number(uri.slice(6));
      if (!Number.isSafeInteger(number)) continue;
      anchor.href = uri;
      anchor.onclick = (event) => {
        event.preventDefault();
        onPage(number - 1);
      };
    } else {
      const url = URL.parse(uri);
      if (url === null || (url.protocol !== "https:" && url.protocol !== "http:")) continue;
      anchor.href = url.href;
      anchor.target = "_blank";
      anchor.rel = "noopener noreferrer";
    }
    anchor.setAttribute("aria-label", uri);
    position(anchor, pdfToViewer(geometry, viewport, rect));
    fragment.append(anchor);
  }
  return fragment;
};
