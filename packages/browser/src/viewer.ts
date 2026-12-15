import { LocalError, pdfToViewer } from "@signature-kit/engine/rpc";
import {
  Effect,
  Exit,
  Fiber,
  FiberHandle,
  Option,
  Scope,
  Schema,
  Stream,
  type ManagedRuntime,
} from "effect";
import type {
  RevisionRef,
  ValidationReport,
  ValidationOptions,
  ValidationReportPdfOptions,
  PdfPageBitmap,
  PdfReadPageResult,
  PdfRenderInput,
  PdfViewport,
  PlacementViewport,
  ViewerRect,
} from "@signature-kit/engine/rpc";
import { fitScale, workerBitmapLimits } from "./bitmap-limits.js";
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
    Effect.suspend(() => {
      const id = Symbol();
      paintings.set(canvas, id);
      return Effect.acquireUseRelease(
        client.renderPage(input),
        ({ bitmap, ...viewport }) =>
          paintings.get(canvas) !== id
            ? Effect.interrupt
            : Effect.try({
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
      );
    }),
  );

type Page = PdfReadPageResult;

const SearchOptionsSchema = Schema.Struct({
  accentInsensitive: Schema.optional(Schema.Boolean),
  caseInsensitive: Schema.optional(Schema.Boolean),
  activeIndex: Schema.optional(Schema.Int),
});
export type SearchOptions = typeof SearchOptionsSchema.Type;

export type PageMatch = {
  readonly index: number;
  readonly rects: ReadonlyArray<ViewerRect>;
  readonly text: string;
};

type ViewerViewport = PlacementViewport &
  Pick<PdfViewport, "rotation"> & {
    readonly matrix?: DOMMatrixReadOnly;
  };
type Run = Page["runs"][number];

const normalize = ([x0, y0, x1, y1]: Rectangle): Rectangle => [
  Math.min(x0, x1),
  Math.min(y0, y1),
  Math.max(x0, x1),
  Math.max(y0, y1),
];

const intersect = (box: Rectangle, crop: Rectangle): Rectangle | undefined => {
  const [x0, y0, x1, y1] = normalize(box);
  const left = Math.max(x0, crop[0]);
  const bottom = Math.max(y0, crop[1]);
  const right = Math.min(x1, crop[2]);
  const top = Math.min(y1, crop[3]);
  return left < right && bottom < top ? [left, bottom, right, top] : undefined;
};

const pageGeometry = (page: Page, viewport: ViewerViewport) => {
  const media = normalize(page.page.mediaBox);
  return {
    pageIndex: page.pageIndex,
    ...page.page,
    cropBox: intersect(page.page.cropBox, media) ?? media,
    rotate: viewport.rotation ?? page.page.rotate,
  };
};

const project = (
  geometry: ReturnType<typeof pageGeometry>,
  viewport: ViewerViewport,
  rect: Rectangle,
): ViewerRect => {
  if (viewport.matrix === undefined) return pdfToViewer(geometry, viewport, rect);
  const [x, y, right, bottom] = transformRectangle(rect, viewport.matrix);
  return { x, y, width: right - x, height: bottom - y };
};

let measurement: CanvasRenderingContext2D | null | undefined;
const measureFont = (run: Run, height: number) => {
  if (measurement === undefined && typeof document !== "undefined")
    measurement = document.createElement("canvas").getContext("2d");
  const font =
    ((run.style & 2) !== 0 ? "italic " : "") +
    ((run.style & 1) !== 0 ? "bold " : "") +
    height +
    "px sans-serif";
  if (measurement !== null && measurement !== undefined) measurement.font = font;
  return { context: measurement, font };
};

const subRun = (run: Run, from: number, to: number, zoom: number): Rectangle => {
  const { text, rect } = run;
  if (from === 0 && to === text.length) return rect;
  const [left, bottom, right, top] = rect;
  const { context } = measureFont(run, (top - bottom) * zoom);
  const width = context?.measureText(text).width ?? 0;
  const advance = (index: number) =>
    context !== null && context !== undefined && width > 0
      ? context.measureText(text.slice(0, index)).width / width
      : index / text.length;
  return [left + advance(from) * (right - left), bottom, left + advance(to) * (right - left), top];
};

const fold = (text: string) => text.normalize("NFD").replaceAll(/\p{M}/gu, "");

export const findPageMatches = (
  page: Page,
  viewport: ViewerViewport,
  query: string,
  { accentInsensitive = true, caseInsensitive = true }: SearchOptions = {},
): PageMatch[] => {
  const needle = (accentInsensitive ? fold(query) : query).trim();
  if (needle.length === 0) return [];
  const pattern = new RegExp(
    needle.replace(/[.*+?^$()|[\]\\{}]/g, "\\$&").replace(/\s+/g, "\\s+"),
    caseInsensitive ? "giu" : "gu",
  );
  const geometry = pageGeometry(page, viewport);
  const spans: Array<{ start: number; end: number; run: Run }> = [];
  let original = "";
  for (const run of page.runs) {
    const { text, rect } = run;
    if (text.length === 0 || intersect(rect, geometry.cropBox) === undefined) continue;
    const previous = spans.at(-1);
    if (previous !== undefined && !/\s$/.test(original) && !/^\s/.test(text)) {
      const prior = previous.run.rect;
      const height = Math.min(prior[3] - prior[1], rect[3] - rect[1]);
      const newLine = Math.min(prior[3], rect[3]) - Math.max(prior[1], rect[1]) < height / 2;
      if (newLine && /\p{L}[-\u00ad\u2010]$/u.test(original) && /^\p{L}/u.test(text)) {
        original = original.slice(0, -1);
        previous.end--;
      } else if (newLine || rect[0] - prior[2] > height * 0.15) original += " ";
    }
    const start = original.length;
    original += text;
    spans.push({ start, end: original.length, run });
  }
  const offsets: number[] = [0];
  let content = original;
  if (accentInsensitive) {
    content = fold(original);
    if (content.length !== original.length) {
      let end = 0;
      for (const character of original) {
        end += character.length;
        const length = fold(character).length;
        if (length === 0) offsets[offsets.length - 1] = end;
        for (let i = 0; i < length; i++) offsets.push(end);
      }
    }
  }
  const matches: PageMatch[] = [];
  let first = 0;
  for (const match of content.matchAll(pattern)) {
    const from = offsets[match.index] ?? match.index;
    const end = match.index + match[0].length;
    const to = offsets[end] ?? end;
    const rects: ViewerRect[] = [];
    while (first < spans.length && (spans[first]?.end ?? 0) <= from) first++;
    for (let index = first; index < spans.length; index++) {
      const span = spans[index];
      if (span === undefined || span.start >= to) break;
      const rect = intersect(
        subRun(
          span.run,
          Math.max(from, span.start) - span.start,
          Math.min(to, span.end) - span.start,
          viewport.zoom * (geometry.userUnit ?? 1),
        ),
        geometry.cropBox,
      );
      if (rect !== undefined) rects.push(project(geometry, viewport, rect));
    }
    if (rects.length > 0)
      matches.push({ index: matches.length, text: original.slice(from, to), rects });
  }
  return matches;
};

export const searchPage = (
  page: Page,
  viewport: ViewerViewport,
  query: string,
  options?: SearchOptions,
): ReadonlyArray<ViewerRect> =>
  findPageMatches(page, viewport, query, options).flatMap((match) => match.rects);

const position = (element: HTMLElement, { x, y, width, height }: ViewerRect) => {
  Object.assign(element.style, {
    position: "absolute",
    left: x + "px",
    top: y + "px",
    width: width + "px",
    height: height + "px",
  });
};

export const textLayer = (page: Page, viewport: ViewerViewport): DocumentFragment => {
  const fragment = document.createDocumentFragment();
  const geometry = pageGeometry(page, viewport);
  const rotation = ((geometry.rotate % 360) + 360) % 360;
  for (const run of page.runs) {
    if (run.text.length === 0) continue;
    const clipped = intersect(run.rect, geometry.cropBox);
    if (clipped === undefined) continue;
    const rect = project(geometry, viewport, run.rect);
    const span = document.createElement("span");
    span.textContent = run.text;
    const sideways = rotation === 90 || rotation === 270;
    const width = sideways ? rect.height : rect.width;
    const height = sideways ? rect.width : rect.height;
    const { context, font } = measureFont(run, height);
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
    if (clipped.some((value, index) => value !== run.rect[index])) {
      const clip = document.createElement("div");
      const bounds = project(geometry, viewport, clipped);
      position(clip, bounds);
      clip.style.overflow = "hidden";
      span.style.left = rect.x + rect.width / 2 - bounds.x + "px";
      span.style.top = rect.y + rect.height / 2 - bounds.y + "px";
      clip.append(span);
      fragment.append(clip);
    } else fragment.append(span);
  }
  return fragment;
};

export const highlightLayer = (
  matches: ReadonlyArray<ViewerRect | PageMatch>,
  activeIndex?: number,
): DocumentFragment => {
  const fragment = document.createDocumentFragment();
  for (const [index, match] of matches.entries()) {
    const active = ("index" in match ? match.index : index) === activeIndex;
    for (const rect of "rects" in match ? match.rects : [match]) {
      const mark = document.createElement("mark");
      position(mark, rect);
      mark.className = "sk-search-highlight";
      if (active) mark.classList.add("sk-search-highlight-active");
      mark.style.pointerEvents = "none";
      mark.style.opacity = active ? "0.6" : "0.35";
      fragment.append(mark);
    }
  }
  return fragment;
};

const externalUrl = Option.liftThrowable((uri: string) => new URL(uri));

export const linkLayer = (
  page: Page,
  viewport: ViewerViewport,
  onPage: (pageIndex: number) => void,
): DocumentFragment => {
  const fragment = document.createDocumentFragment();
  const geometry = pageGeometry(page, viewport);
  const container = document.createElement("div");
  container.style.pointerEvents = "none";
  fragment.append(container);
  for (const { uri, rect } of page.links) {
    const clipped = intersect(rect, geometry.cropBox);
    if (clipped === undefined) continue;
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
      const url = Option.getOrUndefined(externalUrl(uri));
      if (url === undefined || /[\r\n]|%0[ad]/i.test(uri)) continue;
      if (url.protocol === "https:" || url.protocol === "http:") {
        anchor.target = "_blank";
        anchor.rel = "noopener noreferrer";
      } else if (url.protocol === "tel:") {
        if (
          url.host !== "" ||
          url.search !== "" ||
          url.hash !== "" ||
          !/^\+?[(). -]*\d[\d(). -]*(;ext=\d+)?$/i.test(url.pathname)
        )
          continue;
      } else if (url.protocol === "mailto:") {
        if (url.host !== "" || url.hash !== "" || !/^[^\s@/]+@[^\s@/]+$/.test(url.pathname))
          continue;
      } else continue;
      anchor.href = url.href;
    }
    anchor.setAttribute("aria-label", uri);
    position(anchor, project(geometry, viewport, clipped));
    anchor.style.pointerEvents = "auto";
    anchor.style.cursor = "pointer";
    container.append(anchor);
  }
  return fragment;
};

const PageRenderOptionsSchema = Schema.Struct({
  pageIndex: Schema.optional(Schema.Int),
  scale: Schema.optional(Schema.Finite),
  rotation: Schema.optional(Schema.Literals([0, 90, 180, 270])),
  signal: Schema.optional(Schema.instanceOf(AbortSignal)),
});
export type PageRenderOptions = typeof PageRenderOptionsSchema.Type;
type ViewerRuntime = Pick<ManagedRuntime.ManagedRuntime<LocalClient, LocalError>, "runPromise">;
type PageSource = { readonly runtime: ViewerRuntime; readonly revision: RevisionRef };
export type MountedPage = {
  readonly diagnostics: PdfPageBitmap["diagnostics"];
  readonly viewport: PdfViewport;
  readonly search: (query: string, options?: SearchOptions) => PageMatch[];
  readonly close: () => Promise<void>;
  readonly [Symbol.asyncDispose]: () => Promise<void>;
};
const MountPageOptionsSchema = Schema.Struct({
  ...PageRenderOptionsSchema.fields,
  zoom: Schema.optional(Schema.Finite),
  devicePixelRatio: Schema.optional(Schema.Finite),
  onPage: Schema.optional(
    Schema.declare((value): value is (pageIndex: number) => void => typeof value === "function"),
  ),
});
export type MountPageOptions = typeof MountPageOptionsSchema.Type;
const paintings = new WeakMap<HTMLCanvasElement | OffscreenCanvas, symbol>();

const pending = new WeakMap<HTMLElement, AbortController>();
const mounts = new WeakMap<HTMLElement, { root: HTMLElement; controller: AbortController }>();

export const mountPage = async (
  container: HTMLElement,
  { runtime, revision: { handle } }: PageSource,
  options: MountPageOptions = {},
): Promise<MountedPage> => {
  const {
    pageIndex = 0,
    zoom = options.scale ?? 1,
    devicePixelRatio = 1,
    rotation,
    signal,
    onPage = () => undefined,
  } = options;
  signal?.throwIfAborted();
  pending.get(container)?.abort();
  const controller = new AbortController();
  pending.set(container, controller);
  const root = container.ownerDocument.createElement("div");
  const canvas = container.ownerDocument.createElement("canvas");
  const highlights = container.ownerDocument.createElement("div");
  root.style.position = "relative";
  root.style.overflow = "hidden";
  canvas.style.display = "block";
  root.append(canvas, highlights);
  const abort = () => controller.abort(signal?.reason);
  const close = () => {
    controller.abort();
    return Promise.resolve();
  };
  controller.signal.addEventListener(
    "abort",
    () => {
      signal?.removeEventListener("abort", abort);
      if (pending.get(container) === controller) pending.delete(container);
      if (mounts.get(container)?.controller === controller) mounts.delete(container);
      root.remove();
      canvas.width = canvas.height = 0;
    },
    { once: true },
  );
  signal?.addEventListener("abort", abort, { once: true });
  const paint = async (): Promise<MountedPage> => {
    const page = await runtime.runPromise(
      LocalClient.use((client) => client.readPage({ handle, pageIndex })),
      { signal: controller.signal },
    );
    controller.signal.throwIfAborted();
    const geometry = pageGeometry(page, { zoom });
    const cssScale = zoom * (geometry.userUnit ?? 1);
    const scale = fitScale(
      {
        view: geometry.cropBox,
        rotate: geometry.rotate,
        scale: Math.min(64, cssScale * devicePixelRatio),
      },
      workerBitmapLimits,
    );
    const viewport = await runtime.runPromise(
      paintPage(canvas, { handle, pageIndex, scale, rotation, priority: "thumbnail" }),
      { signal: controller.signal },
    );
    controller.signal.throwIfAborted();
    const bounds = pdfToViewer(
      { ...geometry, rotate: viewport.rotation ?? geometry.rotate },
      { zoom },
      geometry.cropBox,
    );
    const placement = {
      zoom,
      rotation: viewport.rotation,
      matrix: new DOMMatrixReadOnly()
        .scale(bounds.width / viewport.width, bounds.height / viewport.height)
        .multiply(new DOMMatrixReadOnly([...viewport.transform])),
    };
    canvas.style.width = root.style.width = bounds.width + "px";
    canvas.style.height = root.style.height = bounds.height + "px";
    root.append(textLayer(page, placement), linkLayer(page, placement, onPage));
    const previous = mounts.get(container);
    if (previous?.root.parentNode === container) previous.root.replaceWith(root);
    else container.append(root);
    pending.delete(container);
    mounts.set(container, { root, controller });
    previous?.controller.abort();
    return {
      viewport,
      diagnostics: viewport.diagnostics,
      search: (query, searchOptions) => {
        controller.signal.throwIfAborted();
        const matches = findPageMatches(page, placement, query, searchOptions);
        highlights.replaceChildren(highlightLayer(matches, searchOptions?.activeIndex));
        return matches;
      },
      close,
      [Symbol.asyncDispose]: close,
    };
  };
  return paint().catch((error: unknown) => {
    controller.abort();
    return Promise.reject(error);
  });
};

type Rotation = NonNullable<PageRenderOptions["rotation"]>;

export type ViewerMatch = Pick<PageMatch, "index" | "text"> & { readonly pageIndex: number };
export type ViewerState = {
  readonly mounted: boolean;
  readonly rendering: boolean;
  readonly diagnostics: MountedPage["diagnostics"] | null;
  readonly closed: boolean;
  readonly pageIndex: number;
  readonly pageCount: number;
  readonly zoom: number;
  readonly rotation: Rotation;
  readonly query: string;
  readonly matches: ReadonlyArray<ViewerMatch>;
  readonly activeMatchIndex: number;
  readonly validation?: ValidationReport;
};

export const createViewerController = ({
  container,
  revision,
  runtime,
  initialPage = 0,
  zoom = 1,
  devicePixelRatio = 1,
  rotation = 0,
}: PageSource & {
  readonly container: HTMLElement;
  readonly initialPage?: number;
  readonly zoom?: number;
  readonly devicePixelRatio?: number;
  readonly rotation?: Rotation;
}) => {
  const listeners = new Set<(state: ViewerState) => void>();
  let state: ViewerState = {
    mounted: false,
    rendering: false,
    diagnostics: null,
    closed: false,
    pageIndex: initialPage,
    pageCount: 0,
    zoom,
    rotation,
    query: "",
    matches: [],
    activeMatchIndex: -1,
  };
  let page: MountedPage | undefined;
  type View = Pick<ViewerState, "pageIndex" | "zoom" | "rotation">;
  let painting: { controller: AbortController; target: View } | undefined;
  const searchScope = Scope.makeUnsafe();
  let searches: Promise<FiberHandle.FiberHandle<void, LocalError>> | undefined;
  let searchGeneration = 0;
  const cancelSearch = () => {
    searchGeneration++;
    if (searches !== undefined)
      void searches.then((handle) => runtime.runPromise(FiberHandle.clear(handle)));
  };
  let validating: AbortController | undefined;
  let searchOptions: SearchOptions = {};
  const update = (change: Partial<ViewerState>) => {
    state = { ...state, ...change };
    for (const listener of listeners) listener(state);
  };
  const highlight = (pageIndex = state.pageIndex) => {
    const active = state.matches[state.activeMatchIndex];
    page?.search(state.query, {
      ...searchOptions,
      activeIndex: active?.pageIndex === pageIndex ? active.index : undefined,
    });
  };
  const render = async (change: Partial<View>) => {
    if (state.closed) return Promise.reject(new LocalError({ code: "runtimeClosed" }));
    const { pageIndex, zoom, rotation } = painting?.target ?? state;
    const target = { pageIndex, zoom, rotation, ...change };
    if (
      !Number.isInteger(target.pageIndex) ||
      target.pageIndex < 0 ||
      (state.pageCount > 0 && target.pageIndex >= state.pageCount)
    )
      return Promise.reject(new LocalError({ code: "invalidPageIndex" }));
    if (
      !(
        Number.isFinite(target.zoom) &&
        target.zoom > 0 &&
        Number.isFinite(devicePixelRatio) &&
        devicePixelRatio > 0
      )
    )
      return Promise.reject(
        new RangeError("Zoom and device pixel ratio must be finite and positive"),
      );
    painting?.controller.abort();
    const controller = new AbortController();
    painting = { controller, target };
    const { signal } = controller;
    update({ rendering: true });
    const paint = async () => {
      const count =
        state.pageCount > 0
          ? state.pageCount
          : (
              await runtime.runPromise(
                LocalClient.use((client) => client.inspectPdf(revision.handle)),
                { signal },
              )
            ).pageCount;
      signal.throwIfAborted();
      if (target.pageIndex >= count)
        return Promise.reject(new LocalError({ code: "invalidPageIndex" }));
      const mounted = await mountPage(
        container,
        { revision, runtime },
        {
          pageIndex: target.pageIndex,
          zoom: target.zoom,
          rotation: target.rotation,
          devicePixelRatio,
          signal,
          onPage: (pageIndex) => {
            if (pageIndex < count) void goToPage(pageIndex);
          },
        },
      );
      signal.throwIfAborted();
      page = mounted;
      painting = undefined;
      highlight(target.pageIndex);
      update({
        ...target,
        pageCount: count,
        mounted: true,
        rendering: false,
        diagnostics: mounted.diagnostics,
      });
    };
    await paint().catch((error: unknown) => {
      if (signal.aborted) return;
      painting = undefined;
      update({ rendering: false });
      return Promise.reject(error);
    });
  };
  const goToPage = (pageIndex: number) => render({ pageIndex });
  const select = async (index: number) => {
    if (state.closed) return Promise.reject(new LocalError({ code: "runtimeClosed" }));
    if (state.matches.length === 0) return;
    const activeMatchIndex = (index + state.matches.length) % state.matches.length;
    const match = state.matches[activeMatchIndex];
    if (match === undefined) return;
    update({ activeMatchIndex });
    if (match.pageIndex !== state.pageIndex || page === undefined || state.rendering)
      await goToPage(match.pageIndex);
    else highlight();
    if (state.matches[state.activeMatchIndex] !== match || state.pageIndex !== match.pageIndex)
      return;
    const active = container.querySelector(".sk-search-highlight-active");
    active?.scrollIntoView({
      block: "center",
      inline: "nearest",
      behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth",
    });
  };
  const clearSearch = () => {
    cancelSearch();
    if (state.closed) return;
    update({ query: "", matches: [], activeMatchIndex: -1 });
    highlight();
  };
  const search = async (
    input: string,
    options: SearchOptions = {},
  ): Promise<ReadonlyArray<ViewerMatch>> => {
    if (state.closed) return Promise.reject(new LocalError({ code: "runtimeClosed" }));
    clearSearch();
    const query = input.trim();
    if (query.length === 0) return [];
    const generation = searchGeneration;
    const handle = await (searches ??= runtime.runPromise(
      FiberHandle.make<void, LocalError>().pipe(Scope.provide(searchScope)),
    ));
    if (generation !== searchGeneration) return [];
    const matches: ViewerMatch[] = [];
    let pageCount = state.pageCount;
    const scan = LocalClient.use((client) =>
      client
        .findText({
          handle: revision.handle,
          query,
          caseInsensitive: options.caseInsensitive ?? true,
          accentInsensitive: options.accentInsensitive ?? true,
        })
        .pipe(
          Stream.runForEach((page) =>
            Effect.sync(() => {
              pageCount = page.pageCount;
              for (const [index, text] of page.matches.entries())
                matches.push({ pageIndex: page.pageIndex, index, text });
            }),
          ),
        ),
    );
    const result = await runtime.runPromise(
      FiberHandle.run(handle, scan).pipe(Effect.flatMap(Fiber.await)),
    );
    if (generation !== searchGeneration) return [];
    if (Exit.isFailure(result)) return runtime.runPromise(Effect.failCause(result.cause));
    searchOptions = options;
    update({ query, matches, pageCount });
    await select(options.activeIndex ?? 0);
    return matches;
  };
  const validate = async (options: ValidationOptions = { mode: "offline" }) => {
    if (state.closed) return Promise.reject(new LocalError({ code: "runtimeClosed" }));
    validating?.abort();
    const controller = new AbortController();
    validating = controller;
    const validation = await runtime.runPromise(
      LocalClient.use((client) => client.validatePdf(revision, options)),
      { signal: controller.signal },
    );
    controller.signal.throwIfAborted();
    update({ validation });
    return validation;
  };
  const exportValidationReport = async (
    options: ValidationReportPdfOptions = { locale: "pt-BR" },
  ) => {
    if (state.closed) return Promise.reject(new LocalError({ code: "runtimeClosed" }));
    const report = state.validation ?? (await validate());
    return runtime.runPromise(
      LocalClient.use((client) => client.validationReportPdf(report, options)),
    );
  };
  const release = async (closed: boolean) => {
    if (state.closed) return;
    painting?.controller.abort();
    cancelSearch();
    validating?.abort();
    painting = undefined;
    const closing = page?.close();
    page = undefined;
    update({ mounted: false, rendering: false, diagnostics: null, closed });
    await closing;
    if (closed) {
      listeners.clear();
      if (searches !== undefined) await runtime.runPromise(Scope.close(searchScope, Exit.void));
    }
  };
  const close = () => release(true);
  return {
    mount: () => render({}),
    unmount: () => release(false),
    close,
    [Symbol.asyncDispose]: close,
    goToPage,
    nextPage: () =>
      goToPage(
        Math.min(
          (painting?.target.pageIndex ?? state.pageIndex) + 1,
          Math.max(0, state.pageCount - 1),
        ),
      ),
    prevPage: () => goToPage(Math.max(0, (painting?.target.pageIndex ?? state.pageIndex) - 1)),
    setZoom: (zoom: number) => render({ zoom }),
    setRotation: (rotation: Rotation) => render({ rotation }),
    search,
    clearSearch,
    nextMatch: () => select(state.activeMatchIndex + 1),
    prevMatch: () => select(state.activeMatchIndex - 1),
    validate,
    exportValidationReport,
    getState: () => state,
    subscribe: (listener: (snapshot: ViewerState) => void) => {
      if (!state.closed) listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
};

export const paintThumbnail = Effect.fn(function* (
  canvas: HTMLCanvasElement | OffscreenCanvas,
  {
    source,
    pageIndex = 0,
    scale = 1,
    rotation,
  }: { readonly source: Uint8Array | Blob } & Omit<PageRenderOptions, "signal">,
) {
  const client = yield* LocalClient;
  const { handle } = yield* Effect.acquireRelease(
    client.openDocument(source, { transfer: false }),
    ({ handle }) => client.releaseDocument(handle).pipe(Effect.orDie),
  );
  return yield* paintPage(canvas, { handle, pageIndex, scale, rotation, priority: "thumbnail" });
}, Effect.scoped);

export const openViewer = async ({
  runtime,
  source,
  signal,
  onStateChange,
  ...options
}: Omit<Parameters<typeof createViewerController>[0], "revision"> & {
  readonly source: Uint8Array | Blob;
  readonly signal?: AbortSignal;
  readonly onStateChange?: (state: ViewerState) => void;
}) => {
  signal?.throwIfAborted();
  const revision = await runtime.runPromise(
    LocalClient.use((client) => client.openDocument(source, { transfer: false })),
  );
  const viewer = createViewerController({ ...options, runtime, revision });
  let closing: Promise<void> | undefined;
  const release = async () => {
    signal?.removeEventListener("abort", abort);
    await runtime.runPromise(
      Effect.promise(viewer.close).pipe(
        Effect.ensuring(
          LocalClient.use((client) => client.releaseDocument(revision.handle)).pipe(Effect.orDie),
        ),
      ),
    );
  };
  const close = () => (closing ??= release());
  const abort = () => {
    void close();
  };
  signal?.addEventListener("abort", abort, { once: true });
  const mount = async () => {
    signal?.throwIfAborted();
    if (onStateChange !== undefined) viewer.subscribe(onStateChange);
    await viewer.mount();
    signal?.throwIfAborted();
    return { ...viewer, close, [Symbol.asyncDispose]: close };
  };
  return mount().catch(async (error: unknown) => {
    await close();
    return Promise.reject(error);
  });
};
