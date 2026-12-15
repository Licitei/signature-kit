import { LocalError, pdfToViewer } from "@signature-kit/engine/rpc";
import {
  Cause,
  Redacted,
  Effect,
  Exit,
  Option,
  Scope,
  Schema,
  Semaphore,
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
  ValidationError,
  PdfViewport,
  PlacementViewport,
  ViewerRect,
} from "@signature-kit/engine/rpc";
import { fitScale, workerBitmapLimits } from "./bitmap-limits.js";
import { LocalClient } from "./client.js";

import {
  CanvasRect,
  PdfRect,
  createPageTransform,
  transformRectangle,
} from "./placement-controller.js";
import { createControllerStore } from "./controller-store.js";
import { paintPage } from "./page-paint.js";
type Rectangle = readonly [number, number, number, number];

export { paintPage };
export {
  CanvasRect,
  PdfRect,
  VisibleRect,
  createPageTransform,
  createPlacementController,
  toSignatureField,
  toVisibleRect,
  type Placement,
} from "./placement-controller.js";
export { createThumbnailCache } from "./thumbnails.js";

export const pdfToCanvasRect = (viewport: PdfViewport, rectangle: Rectangle): Rectangle =>
  createPageTransform(viewport).pdfToCanvas(PdfRect(rectangle));

export const canvasToPdfRect = (viewport: PdfViewport, rectangle: Rectangle): Rectangle =>
  createPageTransform(viewport).canvasToPdf(CanvasRect(rectangle));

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
type ViewerRuntime = Pick<
  ManagedRuntime.ManagedRuntime<LocalClient, LocalError>,
  "runPromise" | "runPromiseExit"
>;
type PageSource = {
  readonly runtime: Pick<ViewerRuntime, "runPromise">;
  readonly revision: RevisionRef;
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
const pending = new WeakMap<HTMLElement, symbol>();
const mounts = new WeakMap<HTMLElement, { root: HTMLElement; remove: () => void }>();
const defaultRatio = () =>
  typeof window === "undefined" ? 1 : Math.min(window.devicePixelRatio || 1, 2);

const mount = Effect.fn(function* (
  container: HTMLElement,
  { handle }: RevisionRef,
  options: MountPageOptions,
) {
  const {
    pageIndex = 0,
    zoom = options.scale ?? 1,
    devicePixelRatio = defaultRatio(),
    rotation,
    signal,
    onPage = () => undefined,
  } = options;
  const token = Symbol();
  pending.set(container, token);
  const root = container.ownerDocument.createElement("div");
  const canvas = container.ownerDocument.createElement("canvas");
  const highlights = container.ownerDocument.createElement("div");
  root.style.position = "relative";
  root.style.overflow = "hidden";
  canvas.style.display = "block";
  root.append(canvas, highlights);
  const remove = () => {
    signal?.removeEventListener("abort", remove);
    if (pending.get(container) === token) pending.delete(container);
    if (mounts.get(container)?.root === root) mounts.delete(container);
    root.remove();
    canvas.width = canvas.height = 0;
  };
  const close = async () => {
    remove();
  };
  const paint = Effect.gen(function* () {
    const page = yield* LocalClient.use((client) => client.readPage({ handle, pageIndex }));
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
    const viewport = yield* paintPage(canvas, {
      handle,
      pageIndex,
      scale,
      rotation,
      priority: "visible",
    });
    if (pending.get(container) !== token || signal?.aborted === true)
      return yield* Effect.interrupt;
    const bounds = pdfToViewer(
      { ...geometry, rotate: viewport.rotation ?? geometry.rotate },
      { zoom },
      geometry.cropBox,
    );
    const placement = {
      zoom,
      rotation: viewport.rotation,
      matrix: createPageTransform(viewport, bounds).matrix,
    };
    canvas.style.width = root.style.width = bounds.width + "px";
    canvas.style.height = root.style.height = bounds.height + "px";
    root.append(textLayer(page, placement), linkLayer(page, placement, onPage));
    const previous = mounts.get(container);
    if (previous?.root.parentNode === container) previous.root.replaceWith(root);
    else container.append(root);
    pending.delete(container);
    mounts.set(container, { root, remove });
    previous?.remove();
    signal?.addEventListener("abort", remove, { once: true });
    return {
      viewport,
      diagnostics: viewport.diagnostics,
      search: (query, searchOptions) => {
        if (mounts.get(container)?.root !== root) return [];
        const matches = findPageMatches(page, placement, query, searchOptions);
        highlights.replaceChildren(highlightLayer(matches, searchOptions?.activeIndex));
        return matches;
      },
      close,
      [Symbol.asyncDispose]: close,
    } satisfies MountedPage;
  });
  return yield* paint.pipe(Effect.onError(() => Effect.sync(remove)));
});

export const mountPage = (
  container: HTMLElement,
  { runtime, revision }: PageSource,
  options: MountPageOptions = {},
): Promise<MountedPage> =>
  runtime.runPromise(mount(container, revision, options), { signal: options.signal });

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
  readonly status: "idle" | "loading" | "ready" | "passwordRequired" | "error";
  readonly error: LocalError | null;
  readonly viewport: PdfViewport | null;
  readonly validation:
    | { readonly status: "idle" | "loading" }
    | { readonly status: "ready"; readonly report: ValidationReport }
    | { readonly status: "error"; readonly error: LocalError | ValidationError };
};

export type ViewerSettings = {
  readonly container?: HTMLElement;
  readonly initialPage?: number;
  readonly zoom?: number;
  readonly devicePixelRatio?: number;
  readonly rotation?: Rotation;
} & ({ readonly revision: RevisionRef } | { readonly source: Uint8Array | Blob });

export const createViewerController = (
  settings: ViewerSettings & { readonly runtime: ViewerRuntime },
) => {
  const {
    runtime,
    initialPage = 0,
    zoom = 1,
    devicePixelRatio = defaultRatio(),
    rotation = 0,
  } = settings;
  let container = settings.container;
  const store = createControllerStore<ViewerState>({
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
    status: "idle",
    error: null,
    viewport: null,
    validation: { status: "idle" },
  });
  const scope = Scope.makeUnsafe();
  type Slot = { controller?: AbortController | undefined; running?: Promise<unknown> };
  const paints: Slot = {};
  const searches: Slot = {};
  const validations: Slot = {};
  const latest = async <A, E>(slot: Slot, work: Effect.Effect<A, E, LocalClient>) => {
    slot.controller?.abort();
    const controller = new AbortController();
    slot.controller = controller;
    const running = runtime.runPromiseExit(work, { signal: controller.signal });
    slot.running = running;
    const exit = await running;
    if (slot.controller === controller) slot.controller = undefined;
    if (Exit.isSuccess(exit)) return exit.value;
    if (Cause.hasInterruptsOnly(exit.cause)) return undefined;
    return Promise.reject(Cause.squash(exit.cause));
  };
  const clear = (slot: Slot) => {
    slot.controller?.abort();
    slot.controller = undefined;
    return slot.running ?? Promise.resolve();
  };
  let holding = false;
  const owned = (client: LocalClient["Service"], work: Effect.Effect<RevisionRef, LocalError>) =>
    Effect.acquireRelease(
      work.pipe(Effect.tap(() => Effect.sync(() => (holding = true)))),
      ({ handle }) => client.releaseDocument(handle).pipe(Effect.ignore),
    ).pipe(Scope.provide(scope));
  const opening = Semaphore.makeUnsafe(1);
  let opened: RevisionRef | undefined;
  let unlocked: RevisionRef | undefined;
  let secret: Redacted.Redacted<string> | undefined;
  const original = Effect.gen(function* () {
    if ("revision" in settings) return settings.revision;
    if (opened !== undefined) return opened;
    const client = yield* LocalClient;
    const revision = yield* owned(
      client,
      client.openDocument(settings.source, { transfer: false }),
    );
    opened = revision;
    return revision;
  }).pipe(opening.withPermits(1));
  const current = Effect.gen(function* () {
    if (unlocked !== undefined) return unlocked;
    const base = yield* original;
    if (secret === undefined) return base;
    const client = yield* LocalClient;
    const revision = yield* owned(client, client.decryptPdf(base, secret));
    unlocked = revision;
    return revision;
  });
  const forget = (stale: RevisionRef) =>
    Effect.sync(() => {
      if ("revision" in settings) return false;
      if (unlocked?.handle === stale.handle) unlocked = undefined;
      else if (opened?.handle !== stale.handle) return false;
      opened = undefined;
      unlocked = undefined;
      return true;
    });
  const withCurrent = <A, E>(use: (revision: RevisionRef) => Effect.Effect<A, E, LocalClient>) =>
    Effect.flatMap(current, (revision) =>
      use(revision).pipe(
        Effect.catchIf(
          (error) => Schema.is(LocalError)(error) && error.code === "staleHandle",
          (error) =>
            Effect.flatMap(forget(revision), (reopen) =>
              reopen ? Effect.flatMap(current, use) : Effect.fail(error),
            ),
        ),
      ),
    );
  const { getState } = store;
  const update = (change: Partial<ViewerState>) => store.set({ ...getState(), ...change });
  let page: MountedPage | undefined;
  type View = Pick<ViewerState, "pageIndex" | "zoom" | "rotation">;
  let painting: View | undefined;
  let searchOptions: SearchOptions = {};
  const highlight = (pageIndex = getState().pageIndex) => {
    const active = getState().matches[getState().activeMatchIndex];
    page?.search(getState().query, {
      ...searchOptions,
      activeIndex: active?.pageIndex === pageIndex ? active.index : undefined,
    });
  };
  const render = async (change: Partial<View>, password?: Redacted.Redacted<string>) => {
    if (getState().closed) return Promise.reject(new LocalError({ code: "runtimeClosed" }));
    const { pageIndex, zoom, rotation } = painting ?? getState();
    const target = { pageIndex, zoom, rotation, ...change };
    if (
      !Number.isInteger(target.pageIndex) ||
      target.pageIndex < 0 ||
      (getState().pageCount > 0 && target.pageIndex >= getState().pageCount)
    )
      return Promise.reject(new LocalError({ code: "invalidPageIndex" }));
    if (![target.zoom, devicePixelRatio].every((n) => Number.isFinite(n) && n > 0))
      return Promise.reject(
        new RangeError("Zoom and device pixel ratio must be finite and positive"),
      );
    painting = target;
    const host = container;
    update({
      rendering: true,
      status: "loading",
      error: null,
      ...(page === undefined ? { mounted: false, diagnostics: null, viewport: null } : {}),
    });
    const draw = (client: LocalClient["Service"], revision: RevisionRef) =>
      Effect.gen(function* () {
        const count =
          getState().pageCount > 0
            ? getState().pageCount
            : (yield* client.inspectPdf(revision.handle)).pageCount;
        if (target.pageIndex >= count) return yield* new LocalError({ code: "invalidPageIndex" });
        const mounted =
          host === undefined
            ? undefined
            : yield* mount(host, revision, {
                ...target,
                devicePixelRatio,
                onPage: (pageIndex) => {
                  if (pageIndex < count) void goToPage(pageIndex);
                },
              });
        page = mounted;
        painting = undefined;
        highlight(target.pageIndex);
        update({
          ...target,
          pageCount: count,
          mounted: mounted !== undefined,
          rendering: false,
          status: "ready",
          error: null,
          diagnostics: mounted?.diagnostics ?? null,
          viewport: mounted?.viewport ?? null,
        });
      });
    const paint = Effect.gen(function* () {
      const client = yield* LocalClient;
      if (password !== undefined && unlocked === undefined) {
        unlocked = yield* owned(client, client.decryptPdf(yield* original, password));
        secret = password;
      }
      return yield* withCurrent((revision) => draw(client, revision));
    });
    await latest(
      paints,
      paint.pipe(
        Effect.catch((error) => {
          painting = undefined;
          const locked =
            error.pdfCode === "pdfCore.ENCRYPTED_PDF" ||
            error.code === "pdfPasswordRequired" ||
            error.code === "pdfWrongPassword";
          update({ status: locked ? "passwordRequired" : "error", rendering: false, error });
          return locked && password === undefined ? Effect.void : Effect.fail(error);
        }),
      ),
    );
  };
  const goToPage = (pageIndex: number) => render({ pageIndex });
  const select = async (index: number) => {
    if (getState().closed) return Promise.reject(new LocalError({ code: "runtimeClosed" }));
    if (getState().matches.length === 0) return;
    const activeMatchIndex = (index + getState().matches.length) % getState().matches.length;
    const match = getState().matches[activeMatchIndex];
    if (match === undefined) return;
    update({ activeMatchIndex });
    if (match.pageIndex !== getState().pageIndex || page === undefined || getState().rendering)
      await goToPage(match.pageIndex);
    else highlight();
    if (
      getState().matches[getState().activeMatchIndex] !== match ||
      getState().pageIndex !== match.pageIndex
    )
      return;
    const active = container?.querySelector(".sk-search-highlight-active");
    active?.scrollIntoView({
      block: "center",
      inline: "nearest",
      behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth",
    });
  };
  const clearSearch = () => {
    if (getState().closed) return;
    void clear(searches);
    update({ query: "", matches: [], activeMatchIndex: -1 });
    highlight();
  };
  const search = async (
    input: string,
    options: SearchOptions = {},
  ): Promise<ReadonlyArray<ViewerMatch>> => {
    if (getState().closed) return Promise.reject(new LocalError({ code: "runtimeClosed" }));
    clearSearch();
    const query = input.trim();
    if (query.length === 0) return [];
    const matches: ViewerMatch[] = [];
    let pageCount = getState().pageCount;
    const scan = withCurrent((revision) =>
      LocalClient.use((client) =>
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
      ),
    );
    const found = await latest(
      searches,
      scan.pipe(
        Effect.map(() => {
          searchOptions = options;
          update({ query, matches, pageCount });
          return matches;
        }),
      ),
    );
    if (found === undefined || getState().matches !== found) return [];
    await select(options.activeIndex ?? 0);
    return matches;
  };
  const validate = async (
    options: ValidationOptions = { mode: "offline" },
  ): Promise<ValidationReport> => {
    if (getState().closed) return Promise.reject(new LocalError({ code: "runtimeClosed" }));
    update({ validation: { status: "loading" } });
    const validation = await latest(
      validations,
      withCurrent((revision) =>
        LocalClient.use((client) => client.validatePdf(revision, options)),
      ).pipe(
        Effect.tap((report) =>
          Effect.sync(() => update({ validation: { status: "ready", report } })),
        ),
        Effect.tapError((error) =>
          Effect.sync(() => update({ validation: { status: "error", error } })),
        ),
      ),
    );
    if (validation === undefined)
      return Promise.reject(new DOMException("Validation interrupted", "AbortError"));
    return validation;
  };
  const exportValidationReport = async (
    options: ValidationReportPdfOptions = { locale: "pt-BR" },
  ) => {
    if (getState().closed) return Promise.reject(new LocalError({ code: "runtimeClosed" }));
    const validation = getState().validation;
    const report = validation.status === "ready" ? validation.report : await validate();
    return runtime.runPromise(
      LocalClient.use((client) => client.validationReportPdf(report, options)),
    );
  };
  const releaseView = async (closed: boolean) => {
    painting = undefined;
    const clearing = Promise.all([paints, searches, validations].map(clear));
    const removing = page?.close();
    page = undefined;
    const { validation, status, pageCount } = getState();
    update({
      mounted: false,
      rendering: false,
      diagnostics: null,
      viewport: null,
      closed,
      status: closed
        ? "idle"
        : status === "loading"
          ? pageCount === 0
            ? "idle"
            : "ready"
          : status,
      validation: validation.status === "loading" ? { status: "idle" } : validation,
    });
    await Promise.all([removing, clearing]);
  };
  const release = (closed: boolean) => {
    if (getState().closed) return Promise.resolve();
    const released = releaseView(closed);
    if (!closed) return released;
    const finish = () =>
      (holding ? runtime.runPromiseExit(Scope.close(scope, Exit.void)) : Promise.resolve()).then(
        () => store.close(),
      );
    return released.then(finish, (error: unknown) => finish().then(() => Promise.reject(error)));
  };
  let closing: Promise<void> | undefined;
  const close = () => {
    container = undefined;
    return (closing ??= release(true));
  };
  const detach = () => {
    container = undefined;
    return release(false);
  };
  return {
    open: () => render({}),
    unlock: (password: string | Redacted.Redacted<string>) =>
      render({}, typeof password === "string" ? Redacted.make(password) : password),
    attach: (element: HTMLElement) => {
      if (getState().closed) return Promise.reject(new LocalError({ code: "runtimeClosed" }));
      if (container !== element) {
        void page?.close();
        page = undefined;
        container = element;
      }
      return render({});
    },
    detach,
    mount: () => render({}),
    unmount: () => release(false),
    close,
    [Symbol.asyncDispose]: close,
    goToPage,
    nextPage: () =>
      goToPage(
        Math.min(
          (painting?.pageIndex ?? getState().pageIndex) + 1,
          Math.max(0, getState().pageCount - 1),
        ),
      ),
    prevPage: () => goToPage(Math.max(0, (painting?.pageIndex ?? getState().pageIndex) - 1)),
    setZoom: (zoom: number) => render({ zoom }),
    setRotation: (rotation: Rotation) => render({ rotation }),
    search,
    clearSearch,
    nextMatch: () => select(getState().activeMatchIndex + 1),
    prevMatch: () => select(getState().activeMatchIndex - 1),
    validate,
    exportValidationReport,
    getState,
    changes: store.changes,
    subscribe: (listener: (state: ViewerState) => void) =>
      getState().closed ? () => {} : store.subscribe(listener),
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
    ({ handle }) => client.releaseDocument(handle).pipe(Effect.ignore),
  );
  return yield* paintPage(canvas, { handle, pageIndex, scale, rotation, priority: "thumbnail" });
}, Effect.scoped);

export const openViewer = async ({
  signal,
  onStateChange,
  ...options
}: Parameters<typeof createViewerController>[0] & {
  readonly signal?: AbortSignal;
  readonly onStateChange?: (state: ViewerState) => void;
}) => {
  const viewer = createViewerController(options);
  if (onStateChange !== undefined) viewer.subscribe(onStateChange);
  const close = () => {
    signal?.removeEventListener("abort", abort);
    return viewer.close();
  };
  const abort = () => {
    void close();
  };
  signal?.addEventListener("abort", abort, { once: true });
  const open = async () => {
    if (signal?.aborted !== true) await viewer.open();
    if (signal?.aborted === true) return Promise.reject(signal.reason);
    return { ...viewer, close, [Symbol.asyncDispose]: close };
  };
  return open().catch(async (error: unknown) => {
    await close();
    return Promise.reject(error);
  });
};
