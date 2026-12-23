import {
  Brand,
  Effect,
  Exit,
  FiberSet,
  MutableRef,
  Option,
  Ref,
  Schema,
  Scope,
  Semaphore,
  Stream,
  SubscriptionRef,
} from "effect";
import {
  clampPlacement,
  fromVisible,
  pageSize,
  toVisible,
  type PlacementPage,
} from "@signature-kit/engine/placement";
import {
  LocalError,
  type A1SignDocument,
  type Matrix,
  type PdfNewSignatureFields,
  type PdfViewport,
} from "@signature-kit/engine/rpc";
import { deviceScale, invert, multiply, transformRectangle } from "./affine.js";

type Rectangle = readonly [number, number, number, number];
export type PdfRect = Rectangle & Brand.Brand<"PdfRect">;
export type VisibleRect = Rectangle & Brand.Brand<"VisibleRect">;
export type CanvasRect = Rectangle & Brand.Brand<"CanvasRect">;
export const PdfRect = Brand.nominal<PdfRect>();
export const VisibleRect = Brand.nominal<VisibleRect>();
export const CanvasRect = Brand.nominal<CanvasRect>();

const inverseOf = (matrix: Matrix): Matrix => {
  const inverse = invert(matrix);
  Schema.asserts(Schema.Array(Schema.Finite), inverse);
  return inverse;
};

export const pdfToCanvasRect = (viewport: PdfViewport, rectangle: Rectangle): Rectangle =>
  transformRectangle(rectangle, viewport.transform);

export const canvasToPdfRect = (viewport: PdfViewport, rectangle: Rectangle): Rectangle =>
  transformRectangle(rectangle, inverseOf(viewport.transform));

export const createPageTransform = (
  viewport: PdfViewport,
  visible: Pick<PdfViewport, "width" | "height"> = viewport,
) => {
  Schema.asserts(Schema.Array(Schema.Finite.check(Schema.isGreaterThan(0))), [
    visible.width,
    visible.height,
    viewport.width,
    viewport.height,
  ]);
  const canvas = viewport.transform;
  const matrix = multiply(canvas, [
    visible.width / viewport.width,
    0,
    0,
    visible.height / viewport.height,
    0,
    0,
  ]);
  const canvasInverse = inverseOf(canvas);
  const inverse = inverseOf(matrix);
  return {
    matrix: new DOMMatrixReadOnly([...matrix]),
    pdfToCanvas: (rect: PdfRect) => CanvasRect(transformRectangle(rect, canvas)),
    canvasToPdf: (rect: CanvasRect) => PdfRect(transformRectangle(rect, canvasInverse)),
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
export const toVisibleRect = (
  { name, pageIndex, rect }: Placement,
  page: PlacementPage,
): VisibleRectField => {
  const [x0, y0, x1, y1] = toVisible(page, rect);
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

export type PlacementController = {
  readonly state: Effect.Effect<Placement>;
  readonly changes: Stream.Stream<Placement>;
  readonly attach: (container: HTMLElement) => Effect.Effect<void, LocalError, Scope.Scope>;
  readonly detach: Effect.Effect<void>;
  readonly toVisibleRect: Effect.Effect<VisibleRectField>;
};

export const createPlacementController = Effect.fnUntraced(function* ({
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
}) {
  Schema.asserts(Schema.Literal(initial.pageIndex), page.pageIndex);
  if (!resizable) {
    const [cx0, cy0, cx1, cy1] = page.cropBox;
    const [x0, y0, x1, y1] = initial.rect;
    const fits = (limit: number) => Schema.Finite.check(Schema.isLessThanOrEqualTo(limit + 1e-9));
    Schema.asserts(fits(Math.abs(cx1 - cx0)), Math.abs(x1 - x0));
    Schema.asserts(fits(Math.abs(cy1 - cy0)), Math.abs(y1 - y0));
  }
  const state = yield* SubscriptionRef.make<Placement>({
    ...initial,
    rect: PdfRect(
      clampPlacement(page, { page: initial.pageIndex, rect: initial.rect }, { safeMargin: 0 }).rect,
    ),
  });
  const closed = yield* Ref.make(false);
  const active = yield* Ref.make(Option.none<Scope.Closeable>());
  const permit = (yield* Semaphore.make(1)).withPermits(1);
  const release = Effect.uninterruptible(
    Effect.flatMap(Ref.getAndSet(active, Option.none()), (current) =>
      Option.isSome(current) ? Scope.close(current.value, Exit.void) : Effect.void,
    ),
  );
  const rollback = (scope: Scope.Closeable) =>
    Effect.andThen(
      Ref.update(active, (current) =>
        Option.isSome(current) && current.value === scope ? Option.none() : current,
      ),
      Scope.close(scope, Exit.void),
    );
  const detach = permit(release);
  yield* Effect.addFinalizer(() => permit(Effect.andThen(Ref.set(closed, true), release)));
  const transform = createPageTransform(viewport);
  const pointScale = deviceScale(viewport.transform);
  const { width, height } = viewport;
  const view = { ...page, rotate: viewport.rotation ?? page.rotate };
  const bounds = pageSize(view);
  const visibleRect = () => toVisible(view, SubscriptionRef.getUnsafe(state).rect);
  const mount = (container: HTMLElement, run: (effect: Effect.Effect<void>) => unknown) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const commit = (next: Rectangle) => {
          const rect = PdfRect(fromVisible(view, next));
          const current = SubscriptionRef.getUnsafe(state);
          if (rect.every((value, index) => value === current.rect[index])) return;
          run(SubscriptionRef.set(state, { ...current, rect }));
        };
        const moveTo = ([x, y, right, bottom]: Rectangle, left: number, top: number) => {
          const clampedLeft = Math.max(0, Math.min(bounds.width - right + x, left));
          const clampedTop = Math.max(0, Math.min(bounds.height - bottom + y, top));
          commit([clampedLeft, clampedTop, clampedLeft + right - x, clampedTop + bottom - y]);
        };
        const overlay = container.ownerDocument.createElement("div");
        const resize = resizable ? container.ownerDocument.createElement("div") : undefined;
        const originalPosition = container.style.position;
        if (getComputedStyle(container).position === "static")
          container.style.position = "relative";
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
        const pointsPerPixel = () => {
          const box = container.getBoundingClientRect();
          return box.width === 0 || box.height === 0
            ? undefined
            : { box, x: width / (box.width * pointScale), y: height / (box.height * pointScale) };
        };
        const dragRef = MutableRef.make<
          | {
              readonly pointer: number;
              readonly x: number;
              readonly y: number;
              readonly rect: Rectangle;
              readonly resize: boolean;
            }
          | undefined
        >(undefined);
        overlay.onpointerdown = (event) => {
          if (MutableRef.get(dragRef) !== undefined || event.button !== 0) return;
          overlay.setPointerCapture(event.pointerId);
          MutableRef.set(dragRef, {
            pointer: event.pointerId,
            x: event.clientX,
            y: event.clientY,
            rect: visibleRect(),
            resize: resize !== undefined && event.target === resize,
          });
          event.preventDefault();
          overlay.focus({ preventScroll: true });
        };
        overlay.onpointermove = (event) => {
          const drag = MutableRef.get(dragRef);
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
          MutableRef.set(dragRef, undefined);
        };
        overlay.onkeydown = (event) => {
          if (event.altKey || event.ctrlKey || event.metaKey || !isArrowKey(event.key)) return;
          event.preventDefault();
          const [stepX, stepY] = arrowSteps[event.key];
          const step = event.shiftKey ? 10 : 1;
          const rect = visibleRect();
          moveTo(rect, rect[0] + stepX * step, rect[1] + stepY * step);
        };
        const tapRef = MutableRef.make<
          { readonly pointer: number; readonly x: number; readonly y: number } | undefined
        >(undefined);
        const tapStart = (event: PointerEvent) => {
          MutableRef.set(
            tapRef,
            event.isPrimary && event.button === 0 && !event.composedPath().includes(overlay)
              ? { pointer: event.pointerId, x: event.clientX, y: event.clientY }
              : undefined,
          );
        };
        const tapCancel = (event: PointerEvent) => {
          if (MutableRef.get(tapRef)?.pointer === event.pointerId)
            MutableRef.set(tapRef, undefined);
        };
        const tapMove = (event: PointerEvent) => {
          const tap = MutableRef.get(tapRef);
          if (tap?.pointer !== event.pointerId) return;
          if (Math.hypot(event.clientX - tap.x, event.clientY - tap.y) > tapSlop)
            MutableRef.set(tapRef, undefined);
        };
        const tapEnd = (event: PointerEvent) => {
          const start = MutableRef.getAndSet(tapRef, undefined);
          if (start?.pointer !== event.pointerId || MutableRef.get(dragRef) !== undefined) return;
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
          overlay.onpointerdown = overlay.onpointermove = overlay.onlostpointercapture = null;
          overlay.onkeydown = null;
          container.removeEventListener("pointerdown", tapStart);
          container.removeEventListener("pointerup", tapEnd);
          container.removeEventListener("pointercancel", tapCancel);
          container.ownerDocument.removeEventListener("pointermove", tapMove);
          overlay.remove();
          container.style.position = originalPosition;
        };
        return { overlay, remove };
      }),
      ({ remove }) => Effect.sync(remove),
    );
  const attach = Effect.fn(
    function* (container: HTMLElement) {
      if (yield* Ref.get(closed)) return yield* new LocalError({ code: "runtimeClosed" });
      yield* release;
      const scope = yield* Scope.fork(yield* Scope.Scope);
      yield* Ref.set(active, Option.some(scope));
      yield* Effect.gen(function* () {
        const run = yield* FiberSet.makeRuntime<never, void, never>();
        const { overlay } = yield* mount(container, run);
        const draw = ({ rect }: Placement) =>
          Effect.sync(() => {
            const [x, y, right, bottom] = transform.pdfToCanvas(rect);
            Object.assign(overlay.style, {
              left: (x / width) * 100 + "%",
              top: (y / height) * 100 + "%",
              width: ((right - x) / width) * 100 + "%",
              height: ((bottom - y) / height) * 100 + "%",
            });
          });
        yield* Effect.flatMap(SubscriptionRef.get(state), draw);
        yield* SubscriptionRef.changes(state).pipe(Stream.runForEach(draw), Effect.forkScoped);
      }).pipe(
        Scope.provide(scope),
        Effect.onError(() => rollback(scope)),
      );
    },
    (effect) => permit(effect),
  );
  return {
    state: SubscriptionRef.get(state),
    changes: SubscriptionRef.changes(state),
    attach,
    detach,
    toVisibleRect: Effect.map(SubscriptionRef.get(state), (placement) =>
      toVisibleRect(placement, page),
    ),
  } satisfies PlacementController;
});
