import { Brand, Schema } from "effect";
import {
  clampPlacement,
  fromVisible,
  pageSize,
  toVisible,
  type PlacementPage,
} from "@signature-kit/engine/placement";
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

const arrowSteps = {
  ArrowLeft: [-1, 0],
  ArrowRight: [1, 0],
  ArrowUp: [0, -1],
  ArrowDown: [0, 1],
} as const satisfies Record<string, readonly [number, number]>;
const isArrowKey = (key: string): key is keyof typeof arrowSteps => Object.hasOwn(arrowSteps, key);

const tapSlop = 8;

export const createPlacementController = ({
  viewport,
  page,
  initial,
  resizable = true,
  clickToPlace = false,
  label = "Signature placement",
}: {
  readonly viewport: PdfViewport;
  readonly page: PlacementPage;
  readonly initial: Placement;
  readonly resizable?: boolean;
  readonly clickToPlace?: boolean;
  readonly label?: string;
}) => {
  Schema.asserts(Schema.Literal(initial.pageIndex), page.pageIndex);
  if (!resizable) {
    const [cx0, cy0, cx1, cy1] = page.cropBox;
    const [x0, y0, x1, y1] = initial.rect;
    const fits = (limit: number) => Schema.Finite.check(Schema.isLessThanOrEqualTo(limit + 1e-9));
    Schema.asserts(fits(Math.abs(cx1 - cx0)), Math.abs(x1 - x0));
    Schema.asserts(fits(Math.abs(cy1 - cy0)), Math.abs(y1 - y0));
  }
  const store = createControllerStore({
    ...initial,
    rect: PdfRect(
      clampPlacement(page, { page: initial.pageIndex, rect: initial.rect }, { safeMargin: 0 }).rect,
    ),
  });
  const transform = createPageTransform(viewport);
  const [a, b, c, d] = viewport.transform;
  const pointScale = Math.sqrt(Math.abs(a * d - b * c));
  const { width, height } = viewport;
  const view = { ...page, rotate: viewport.rotation ?? page.rotate };
  const bounds = pageSize(view);
  const commit = (next: Rectangle) => {
    const rect = PdfRect(fromVisible(view, next));
    const current = store.getState();
    if (rect.every((value, index) => value === current.rect[index])) return;
    store.set({ ...current, rect });
  };
  const moveTo = ([x, y, right, bottom]: Rectangle, left: number, top: number) => {
    const clampedLeft = Math.max(0, Math.min(bounds.width - right + x, left));
    const clampedTop = Math.max(0, Math.min(bounds.height - bottom + y, top));
    commit([clampedLeft, clampedTop, clampedLeft + right - x, clampedTop + bottom - y]);
  };
  const visibleRect = () => toVisible(view, store.getState().rect);
  let detach = () => {};
  let closed = false;
  const attach = (container: HTMLElement) => {
    if (closed) return () => {};
    detach();
    const overlay = container.ownerDocument.createElement("div");
    const resize = resizable ? container.ownerDocument.createElement("div") : undefined;
    const originalPosition = container.style.position;
    if (getComputedStyle(container).position === "static") container.style.position = "relative";
    overlay.style.cssText =
      "position:absolute;box-sizing:border-box;border:2px solid currentColor;cursor:move;touch-action:none;user-select:none";
    overlay.tabIndex = 0;
    overlay.setAttribute("role", "button");
    overlay.setAttribute("aria-roledescription", "draggable");
    overlay.setAttribute("aria-label", label);
    overlay.setAttribute("aria-keyshortcuts", "ArrowUp ArrowDown ArrowLeft ArrowRight");
    if (resize !== undefined) {
      resize.style.cssText =
        "position:absolute;right:-2px;bottom:-2px;width:14px;height:14px;background:currentColor;cursor:nwse-resize";
      overlay.append(resize);
    }
    container.append(overlay);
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
    const pointsPerPixel = () => {
      const box = container.getBoundingClientRect();
      return box.width === 0 || box.height === 0
        ? undefined
        : { box, x: width / (box.width * pointScale), y: height / (box.height * pointScale) };
    };
    let drag:
      | { pointer: number; x: number; y: number; rect: Rectangle; resize: boolean }
      | undefined;
    overlay.onpointerdown = (event) => {
      if (drag !== undefined || event.button !== 0) return;
      overlay.setPointerCapture(event.pointerId);
      drag = {
        pointer: event.pointerId,
        x: event.clientX,
        y: event.clientY,
        rect: visibleRect(),
        resize: resize !== undefined && event.target === resize,
      };
      event.preventDefault();
      overlay.focus({ preventScroll: true });
    };
    overlay.onpointermove = (event) => {
      if (drag?.pointer !== event.pointerId) return;
      const scale = pointsPerPixel();
      if (scale === undefined) return;
      const dx = (event.clientX - drag.x) * scale.x;
      const dy = (event.clientY - drag.y) * scale.y;
      const [x, y, right, bottom] = drag.rect;
      if (!drag.resize) return moveTo(drag.rect, x + dx, y + dy);
      const minimum = 1 / pointScale;
      commit([
        x,
        y,
        Math.min(bounds.width, Math.max(x + minimum, right + dx)),
        Math.min(bounds.height, Math.max(y + minimum, bottom + dy)),
      ]);
    };
    overlay.onlostpointercapture = () => {
      drag = undefined;
    };
    overlay.onkeydown = (event) => {
      if (event.altKey || event.ctrlKey || event.metaKey || !isArrowKey(event.key)) return;
      event.preventDefault();
      const [stepX, stepY] = arrowSteps[event.key];
      const step = event.shiftKey ? 10 : 1;
      const rect = visibleRect();
      moveTo(rect, rect[0] + stepX * step, rect[1] + stepY * step);
    };
    let tap: { pointer: number; x: number; y: number } | undefined;
    const tapStart = (event: PointerEvent) => {
      tap =
        event.isPrimary && event.button === 0 && !event.composedPath().includes(overlay)
          ? { pointer: event.pointerId, x: event.clientX, y: event.clientY }
          : undefined;
    };
    const tapCancel = (event: PointerEvent) => {
      if (tap?.pointer === event.pointerId) tap = undefined;
    };
    const tapMove = (event: PointerEvent) => {
      if (tap?.pointer !== event.pointerId) return;
      if (Math.hypot(event.clientX - tap.x, event.clientY - tap.y) > tapSlop) tap = undefined;
    };
    const tapEnd = (event: PointerEvent) => {
      const start = tap;
      tap = undefined;
      if (start?.pointer !== event.pointerId || drag !== undefined) return;
      if (Math.hypot(event.clientX - start.x, event.clientY - start.y) > tapSlop) return;
      const scale = pointsPerPixel();
      if (scale === undefined) return;
      const rect = visibleRect();
      const [x, y, right, bottom] = rect;
      const pointerX = (event.clientX - scale.box.left) * scale.x;
      const pointerY = (event.clientY - scale.box.top) * scale.y;
      moveTo(rect, pointerX - (right - x) / 2, pointerY - (bottom - y) / 2);
      overlay.focus({ preventScroll: true });
    };
    if (clickToPlace) {
      container.addEventListener("pointerdown", tapStart);
      container.addEventListener("pointerup", tapEnd);
      container.addEventListener("pointercancel", tapCancel);
      container.ownerDocument.addEventListener("pointermove", tapMove);
    }
    const remove = () => {
      if (detach !== remove) return;
      unsubscribe();
      overlay.onpointerdown = overlay.onpointermove = overlay.onlostpointercapture = null;
      overlay.onkeydown = null;
      container.removeEventListener("pointerdown", tapStart);
      container.removeEventListener("pointerup", tapEnd);
      container.removeEventListener("pointercancel", tapCancel);
      container.ownerDocument.removeEventListener("pointermove", tapMove);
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
    toVisibleRect: () => toVisibleRect(store.getState(), page),
    subscribe: store.subscribe,
    changes: store.changes,
    close,
    [Symbol.asyncDispose]: close,
  };
};
