import { Brand, Schema } from "effect";
import { toVisible, type PlacementPage } from "@signature-kit/engine/placement";
import type { A1SignDocument, PdfNewSignatureFields, PdfViewport } from "@signature-kit/engine/rpc";
import { createControllerStore } from "./controller-store.js";

type Rectangle = readonly [number, number, number, number];
export type PdfRect = Rectangle & Brand.Brand<"PdfRect">;
export type VisibleRect = Rectangle & Brand.Brand<"VisibleRect">;
export type CanvasRect = Rectangle & Brand.Brand<"CanvasRect">;
export const PdfRect = Brand.nominal<PdfRect>();
export const VisibleRect = Brand.nominal<VisibleRect>();
export const CanvasRect = Brand.nominal<CanvasRect>();

export const transformRectangle = (rectangle: Rectangle, matrix: DOMMatrixReadOnly): Rectangle => {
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

export const createPageTransform = (
  viewport: PdfViewport,
  visible: Pick<PdfViewport, "width" | "height"> = viewport,
) => {
  const canvas = new DOMMatrixReadOnly([...viewport.transform]);
  const matrix = new DOMMatrixReadOnly()
    .scale(visible.width / viewport.width, visible.height / viewport.height)
    .multiply(canvas);
  const inverse = matrix.inverse();
  Schema.asserts(Schema.Array(Schema.Finite.check(Schema.isGreaterThan(0))), [
    visible.width,
    visible.height,
    viewport.width,
    viewport.height,
  ]);
  Schema.asserts(Schema.Finite, inverse.a);
  return {
    matrix,
    pdfToCanvas: (rect: PdfRect) => CanvasRect(transformRectangle(rect, canvas)),
    canvasToPdf: (rect: CanvasRect) => PdfRect(transformRectangle(rect, canvas.inverse())),
    pdfToVisible: (rect: PdfRect) => VisibleRect(transformRectangle(rect, matrix)),
    visibleToPdf: (rect: VisibleRect) => PdfRect(transformRectangle(rect, inverse)),
  };
};

export type Placement = {
  readonly name: string;
  readonly pageIndex: number;
  readonly rect: PdfRect;
};
export const toSignatureField = ({
  name,
  pageIndex,
  rect,
}: Placement): PdfNewSignatureFields[number] => ({ name, page: pageIndex, rect });

export type VisibleRectField = Extract<
  NonNullable<A1SignDocument["field"]>,
  { readonly kind: "visibleRect" }
>;
const viewportVisible = (viewport: PdfViewport, rect: PdfRect): Rectangle => {
  const [a, b, c, d] = viewport.transform;
  const scale = Math.sqrt(Math.abs(a * d - b * c));
  const [x0, y0, x1, y1] = createPageTransform(viewport).pdfToCanvas(rect);
  return [x0 / scale, y0 / scale, x1 / scale, y1 / scale];
};
export const toVisibleRect = (
  { name, pageIndex, rect }: Placement,
  geometry: PdfViewport | PlacementPage,
): VisibleRectField => {
  const [x0, y0, x1, y1] =
    "cropBox" in geometry ? toVisible(geometry, rect) : viewportVisible(geometry, rect);
  return { kind: "visibleRect", name, pageIndex, x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
};

export const createPlacementController = ({
  viewport,
  initial,
}: {
  readonly viewport: PdfViewport;
  readonly initial: Placement;
}) => {
  const store = createControllerStore(initial);
  const transform = createPageTransform(viewport);
  let detach = () => {};
  let closed = false;
  const attach = (container: HTMLElement) => {
    if (closed) return () => {};
    detach();
    const overlay = container.ownerDocument.createElement("div");
    const resize = container.ownerDocument.createElement("div");
    const originalPosition = container.style.position;
    if (getComputedStyle(container).position === "static") container.style.position = "relative";
    overlay.style.cssText =
      "position:absolute;box-sizing:border-box;border:2px solid currentColor;cursor:move;touch-action:none;user-select:none";
    resize.style.cssText =
      "position:absolute;right:-2px;bottom:-2px;width:14px;height:14px;background:currentColor;cursor:nwse-resize";
    overlay.append(resize);
    container.append(overlay);
    const { width, height } = viewport;
    const draw = ({ rect }: Placement) => {
      const [x, y, right, bottom] = transform.pdfToCanvas(rect);
      Object.assign(overlay.style, {
        left: (x / width) * 100 + "%",
        top: (y / height) * 100 + "%",
        width: ((right - x) / width) * 100 + "%",
        height: ((bottom - y) / height) * 100 + "%",
      });
    };
    draw(store.getState());
    const unsubscribe = store.subscribe(draw);
    let drag:
      | { pointer: number; x: number; y: number; rect: CanvasRect; resize: boolean }
      | undefined;
    overlay.onpointerdown = (event) => {
      if (drag !== undefined || event.button !== 0) return;
      overlay.setPointerCapture(event.pointerId);
      drag = {
        pointer: event.pointerId,
        x: event.clientX,
        y: event.clientY,
        rect: transform.pdfToCanvas(store.getState().rect),
        resize: event.target === resize,
      };
      event.preventDefault();
    };
    overlay.onpointermove = (event) => {
      if (drag?.pointer !== event.pointerId) return;
      const bounds = container.getBoundingClientRect();
      if (bounds.width === 0 || bounds.height === 0) return;
      const dx = ((event.clientX - drag.x) * width) / bounds.width;
      const dy = ((event.clientY - drag.y) * height) / bounds.height;
      const [x, y, right, bottom] = drag.rect;
      const left = Math.max(0, Math.min(width - right + x, x + dx));
      const top = Math.max(0, Math.min(height - bottom + y, y + dy));
      const next = drag.resize
        ? CanvasRect([
            x,
            y,
            Math.min(width, Math.max(x + 1, right + dx)),
            Math.min(height, Math.max(y + 1, bottom + dy)),
          ])
        : CanvasRect([left, top, left + right - x, top + bottom - y]);
      store.set({ ...store.getState(), rect: transform.canvasToPdf(next) });
    };
    overlay.onlostpointercapture = () => {
      drag = undefined;
    };
    const remove = () => {
      if (detach !== remove) return;
      unsubscribe();
      overlay.onpointerdown = overlay.onpointermove = overlay.onlostpointercapture = null;
      overlay.remove();
      container.style.position = originalPosition;
      detach = () => {};
    };
    detach = remove;
    return remove;
  };
  const close = () => {
    closed = true;
    detach();
    return store.close();
  };
  return {
    attach,
    detach: () => detach(),
    getState: store.getState,
    toVisibleRect: () => toVisibleRect(store.getState(), viewport),
    subscribe: store.subscribe,
    changes: store.changes,
    close,
    [Symbol.asyncDispose]: close,
  };
};
