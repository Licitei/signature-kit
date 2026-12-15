import type { BinarySource, BrowserClient, PdfDocument } from "./promise.js";
import { Effect, Option, Schema } from "effect";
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

type ViewerViewport = PlacementViewport & Pick<PdfViewport, "rotation">;
const pageGeometry = (page: Page, viewport: ViewerViewport) => ({
  pageIndex: page.pageIndex,
  ...page.page,
  rotate: viewport.rotation ?? page.page.rotate,
});

const fold = (text: string) => text.normalize("NFD").replaceAll(/\p{M}/gu, "");

export const findPageMatches = (
  page: Page,
  viewport: ViewerViewport,
  query: string,
  { accentInsensitive = true, caseInsensitive = true }: SearchOptions = {},
): PageMatch[] => {
  const needle = accentInsensitive ? fold(query) : query;
  if (needle.length === 0) return [];
  const pattern = new RegExp(
    needle.replace(/[.*+?^$()|[\]\\{}]/g, "\\$&").replace(/\s+/g, "\\s+"),
    caseInsensitive ? "giu" : "gu",
  );
  const geometry = pageGeometry(page, viewport);
  const spans: Array<{ start: number; end: number; rect: Rectangle }> = [];
  let original = "";
  for (const { text, rect } of page.runs) {
    if (text.length === 0) continue;
    if (original.length > 0 && !/\s$/.test(original) && !/^\s/.test(text)) original += " ";
    const start = original.length;
    original += text;
    spans.push({ start, end: original.length, rect });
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
      const [left, bottom, right, top] = span.rect;
      const unit = (right - left) / (span.end - span.start);
      rects.push(
        pdfToViewer(geometry, viewport, [
          left + unit * (Math.max(from, span.start) - span.start),
          bottom,
          left + unit * (Math.min(to, span.end) - span.start),
          top,
        ]),
      );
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

let measurement: CanvasRenderingContext2D | null | undefined;

export const textLayer = (page: Page, viewport: ViewerViewport): DocumentFragment => {
  const fragment = document.createDocumentFragment();
  const geometry = pageGeometry(page, viewport);
  const rotation = ((geometry.rotate % 360) + 360) % 360;
  if (measurement === undefined) measurement = document.createElement("canvas").getContext("2d");
  const context = measurement;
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
      if (url === undefined || (url.protocol !== "https:" && url.protocol !== "http:")) continue;
      anchor.href = url.href;
      anchor.target = "_blank";
      anchor.rel = "noopener noreferrer";
    }
    anchor.setAttribute("aria-label", uri);
    position(anchor, pdfToViewer(geometry, viewport, rect));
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
type PageSource = {
  readonly renderPage: (options: PageRenderOptions) => Promise<PdfPageBitmap>;
  readonly readPage: (pageIndex: number, signal?: AbortSignal) => Promise<Page>;
};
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

export const paintPageToCanvas = async (
  canvas: HTMLCanvasElement | OffscreenCanvas,
  document: Pick<PageSource, "renderPage">,
  options: PageRenderOptions = {},
): Promise<Omit<PdfPageBitmap, "bitmap">> => {
  options.signal?.throwIfAborted();
  const id = Symbol();
  paintings.set(canvas, id);
  const { bitmap, ...viewport } = await document.renderPage(options);
  return Promise.resolve()
    .then(() => {
      options.signal?.throwIfAborted();
      if (paintings.get(canvas) !== id)
        return Promise.reject(new DOMException("Page superseded", "AbortError"));
      const context = canvas.getContext("2d", { alpha: false });
      if (context === null) return Promise.reject(new LocalError({ code: "canvasUnavailable" }));
      canvas.width = viewport.width;
      canvas.height = viewport.height;
      context.drawImage(bitmap, 0, 0);
      return viewport;
    })
    .finally(() => bitmap.close());
};

const mounts = new WeakMap<HTMLElement, AbortController>();

export const mountPage = async (
  container: HTMLElement,
  document: PageSource,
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
  mounts.get(container)?.abort();
  const controller = new AbortController();
  mounts.set(container, controller);
  const root = container.ownerDocument.createElement("div");
  const canvas = container.ownerDocument.createElement("canvas");
  const highlights = container.ownerDocument.createElement("div");
  root.style.position = "relative";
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
      if (mounts.get(container) === controller) mounts.delete(container);
      root.remove();
      canvas.width = canvas.height = 0;
    },
    { once: true },
  );
  signal?.addEventListener("abort", abort, { once: true });
  return Promise.all([
    paintPageToCanvas(canvas, document, {
      pageIndex,
      scale: zoom * devicePixelRatio,
      rotation,
      signal: controller.signal,
    }),
    document.readPage(pageIndex, controller.signal),
  ])
    .then(([viewport, page]): MountedPage => {
      controller.signal.throwIfAborted();
      const placement = { zoom, rotation: viewport.rotation };
      canvas.style.width = root.style.width = viewport.width / devicePixelRatio + "px";
      canvas.style.height = root.style.height = viewport.height / devicePixelRatio + "px";
      root.append(textLayer(page, placement), linkLayer(page, placement, onPage));
      container.append(root);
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
    })
    .catch((error: unknown) => {
      controller.abort();
      return Promise.reject(error);
    });
};

type Rotation = NonNullable<PageRenderOptions["rotation"]>;
type ValidationReport = Awaited<ReturnType<PdfDocument["validate"]>>;
export type ViewerMatch = Pick<PageMatch, "index" | "text"> & { readonly pageIndex: number };
export type ViewerState = {
  readonly mounted: boolean;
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
  document,
  client,
  initialPage = 0,
  zoom = 1,
  devicePixelRatio = 1,
  rotation = 0,
}: {
  readonly container: HTMLElement;
  readonly document: PdfDocument;
  readonly client?: Pick<BrowserClient, "validationReportPdf">;
  readonly initialPage?: number;
  readonly zoom?: number;
  readonly devicePixelRatio?: number;
  readonly rotation?: Rotation;
}) => {
  const listeners = new Set<(state: ViewerState) => void>();
  let state: ViewerState = {
    mounted: false,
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
  let painting: AbortController | undefined;
  let searching: AbortController | undefined;
  let validating: AbortController | undefined;
  let searchOptions: SearchOptions = {};
  const update = (change: Partial<ViewerState>) => {
    state = { ...state, ...change };
    for (const listener of listeners) listener(state);
  };
  const highlight = () => {
    const active = state.matches[state.activeMatchIndex];
    page?.search(state.query, {
      ...searchOptions,
      activeIndex: active?.pageIndex === state.pageIndex ? active.index : undefined,
    });
  };
  const render = async (change: Partial<Pick<ViewerState, "pageIndex" | "zoom" | "rotation">>) => {
    if (state.closed) return Promise.reject(new LocalError({ code: "runtimeClosed" }));
    const target = { ...state, ...change };
    if (
      !Number.isInteger(target.pageIndex) ||
      target.pageIndex < 0 ||
      (target.pageCount > 0 && target.pageIndex >= target.pageCount)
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
    painting?.abort();
    const controller = new AbortController();
    painting = controller;
    const { signal } = controller;
    page = undefined;
    update({ ...change, mounted: false });
    const paint = async () => {
      const count = target.pageCount > 0 ? target.pageCount : (await document.inspect()).pageCount;
      signal.throwIfAborted();
      if (target.pageIndex >= count)
        return Promise.reject(new LocalError({ code: "invalidPageIndex" }));
      const mounted = await mountPage(container, document, {
        pageIndex: target.pageIndex,
        zoom: target.zoom,
        rotation: target.rotation,
        devicePixelRatio,
        signal,
        onPage: (pageIndex) => {
          if (pageIndex < count) void goToPage(pageIndex);
        },
      });
      signal.throwIfAborted();
      page = mounted;
      highlight();
      update({ pageCount: count, mounted: true });
    };
    await paint().catch((error: unknown) => (signal.aborted ? undefined : Promise.reject(error)));
  };
  const goToPage = (pageIndex: number) => render({ pageIndex });
  const select = async (index: number) => {
    if (state.closed) return Promise.reject(new LocalError({ code: "runtimeClosed" }));
    if (state.matches.length === 0) return;
    const activeMatchIndex = (index + state.matches.length) % state.matches.length;
    const match = state.matches[activeMatchIndex];
    if (match === undefined) return;
    update({ activeMatchIndex });
    if (match.pageIndex !== state.pageIndex || page === undefined) await goToPage(match.pageIndex);
    else highlight();
  };
  const clearSearch = () => {
    searching?.abort();
    if (state.closed) return;
    update({ query: "", matches: [], activeMatchIndex: -1 });
    highlight();
  };
  const search = async (
    query: string,
    options: SearchOptions = {},
  ): Promise<ReadonlyArray<ViewerMatch>> => {
    if (state.closed) return Promise.reject(new LocalError({ code: "runtimeClosed" }));
    clearSearch();
    if (query.length === 0) return [];
    const controller = new AbortController();
    searching = controller;
    const { signal } = controller;
    const scan = async () => {
      const count = state.pageCount > 0 ? state.pageCount : (await document.inspect()).pageCount;
      const matches: ViewerMatch[] = [];
      for (let pageIndex = 0; pageIndex < count; pageIndex++) {
        signal.throwIfAborted();
        const read = await document.readPage(pageIndex, signal);
        for (const { index, text } of findPageMatches(read, { zoom: 1 }, query, options))
          matches.push({ pageIndex, index, text });
      }
      signal.throwIfAborted();
      searchOptions = options;
      update({ query, matches, pageCount: count });
      await select(options.activeIndex ?? 0);
      return matches;
    };
    return scan().catch((error: unknown) => (signal.aborted ? [] : Promise.reject(error)));
  };
  const validate: PdfDocument["validate"] = async (options) => {
    if (state.closed) return Promise.reject(new LocalError({ code: "runtimeClosed" }));
    validating?.abort();
    const controller = new AbortController();
    validating = controller;
    const validation = await document.validate(options);
    controller.signal.throwIfAborted();
    update({ validation });
    return validation;
  };
  const exportValidationReport = async (
    options?: Parameters<BrowserClient["validationReportPdf"]>[1],
  ) => {
    if (state.closed) return Promise.reject(new LocalError({ code: "runtimeClosed" }));
    if (client === undefined)
      return Promise.reject(new LocalError({ code: "operationUnavailable" }));
    return client.validationReportPdf(state.validation ?? (await validate()), options);
  };
  const release = async (closed: boolean) => {
    if (state.closed) return;
    painting?.abort();
    searching?.abort();
    validating?.abort();
    page = undefined;
    update({ mounted: false, closed });
    if (closed) listeners.clear();
  };
  const close = () => release(true);
  return {
    mount: () => render({}),
    unmount: () => release(false),
    close,
    [Symbol.asyncDispose]: close,
    goToPage,
    nextPage: () => goToPage(Math.min(state.pageIndex + 1, Math.max(0, state.pageCount - 1))),
    prevPage: () => goToPage(Math.max(0, state.pageIndex - 1)),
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

type ViewerSource = {
  readonly client: BrowserClient;
  readonly source: BinarySource;
  readonly signal?: AbortSignal;
};

export const paintThumbnail = async (
  canvas: HTMLCanvasElement | OffscreenCanvas,
  { client, source, ...options }: ViewerSource & PageRenderOptions,
) => {
  options.signal?.throwIfAborted();
  await using document = await client.openDocument(source);
  return await paintPageToCanvas(canvas, document, options);
};

export const openViewer = async ({
  client,
  source,
  signal,
  onStateChange,
  ...options
}: ViewerSource &
  Omit<Parameters<typeof createViewerController>[0], "document" | "client"> & {
    readonly onStateChange?: (state: ViewerState) => void;
  }) => {
  signal?.throwIfAborted();
  const document = await client.openDocument(source);
  const viewer = createViewerController({ ...options, client, document });
  let closing: Promise<void> | undefined;
  const release = async () => {
    signal?.removeEventListener("abort", abort);
    await using _owned = document;
    await viewer.close();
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
