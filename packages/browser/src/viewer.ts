import { LocalError, pdfToViewer } from "@signature-kit/engine/rpc";
import {
  Cause,
  Context,
  Effect,
  Exit,
  Fiber,
  FiberHandle,
  FiberSet,
  Layer,
  Option,
  Redacted,
  Ref,
  Schema,
  Scope,
  ScopedRef,
  Semaphore,
  Stream,
  SubscriptionRef,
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
import { claim, paintPage, paintWith, releaseQuietly } from "./page-paint.js";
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

const measurementContexts = new WeakMap<Document, CanvasRenderingContext2D | null>();
const measurementContext = (): CanvasRenderingContext2D | null | undefined => {
  if (typeof document === "undefined") return undefined;
  if (!measurementContexts.has(document))
    measurementContexts.set(document, document.createElement("canvas").getContext("2d"));
  return measurementContexts.get(document);
};

const measureFont = (run: Run, height: number) => {
  const measurement = measurementContext();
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

type TextSpan = { readonly start: number; end: number; readonly run: Run };

const joinSeparator = (previous: TextSpan, joined: string, rect: Rectangle, text: string) => {
  const prior = previous.run.rect;
  const height = Math.min(prior[3] - prior[1], rect[3] - rect[1]);
  const newLine = Math.min(prior[3], rect[3]) - Math.max(prior[1], rect[1]) < height / 2;
  if (newLine && /\p{L}[-\u00ad\u2010]$/u.test(joined) && /^\p{L}/u.test(text)) {
    previous.end -= 1;
    return joined.slice(0, -1);
  }
  return newLine || rect[0] - prior[2] > height * 0.15 ? joined + " " : joined;
};

const foldedOffsets = (original: string): number[] => {
  const offsets = [0];
  Array.from(original).reduce((end, character) => {
    const next = end + character.length;
    const length = fold(character).length;
    if (length === 0) offsets[offsets.length - 1] = next;
    offsets.push(...Array.from({ length }, () => next));
    return next;
  }, 0);
  return offsets;
};

const lowerBound = <A>(
  items: ReadonlyArray<A>,
  isAfter: (item: A) => boolean,
  low = 0,
  high = items.length,
): number => {
  if (low >= high) return low;
  const middle = (low + high) >>> 1;
  const item = items[middle];
  return item !== undefined && isAfter(item)
    ? lowerBound(items, isAfter, low, middle)
    : lowerBound(items, isAfter, middle + 1, high);
};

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
  const spans: Array<TextSpan> = [];
  const original = page.runs.reduce((joined, run) => {
    const { text, rect } = run;
    if (text.length === 0 || intersect(rect, geometry.cropBox) === undefined) return joined;
    const previous = spans.at(-1);
    const separated =
      previous === undefined || /\s$/.test(joined) || /^\s/.test(text)
        ? joined
        : joinSeparator(previous, joined, rect, text);
    spans.push({ start: separated.length, end: separated.length + text.length, run });
    return separated + text;
  }, "");
  const content = accentInsensitive ? fold(original) : original;
  const offsets = content.length === original.length ? [0] : foldedOffsets(original);
  return Array.from(content.matchAll(pattern), (match) => {
    const from = offsets[match.index] ?? match.index;
    const end = match.index + match[0].length;
    const to = offsets[end] ?? end;
    const first = lowerBound(spans, (span) => span.end > from);
    const last = lowerBound(spans, (span) => span.start >= to);
    const rects = spans.slice(first, Math.max(first, last)).flatMap((span) => {
      const rect = intersect(
        subRun(
          span.run,
          Math.max(from, span.start) - span.start,
          Math.min(to, span.end) - span.start,
          viewport.zoom * (geometry.userUnit ?? 1),
        ),
        geometry.cropBox,
      );
      return rect === undefined ? [] : [project(geometry, viewport, rect)];
    });
    return { text: original.slice(from, to), rects };
  })
    .filter((match) => match.rects.length > 0)
    .map((match, index) => ({ index, ...match }));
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
});
export type PageRenderOptions = typeof PageRenderOptionsSchema.Type;
export type MountedPage = {
  readonly diagnostics: PdfPageBitmap["diagnostics"];
  readonly viewport: PdfViewport;
  readonly search: (query: string, options?: SearchOptions) => PageMatch[];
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
const pageRootAttribute = "data-signature-kit-page";
const defaultRatio = () =>
  typeof window === "undefined" ? 1 : Math.min(window.devicePixelRatio || 1, 2);

const preparePage = Effect.fnUntraced(function* (
  client: LocalClient["Service"],
  container: HTMLElement,
  { handle }: RevisionRef,
  input: MountPageOptions,
) {
  const options = yield* Schema.decodeUnknownEffect(MountPageOptionsSchema)(input).pipe(
    Effect.orDie,
  );
  const {
    pageIndex = 0,
    zoom = options.scale ?? 1,
    devicePixelRatio = defaultRatio(),
    rotation,
    onPage = () => undefined,
  } = options;
  const { root, canvas, highlights } = yield* Effect.acquireRelease(
    Effect.sync(() => {
      const root = container.ownerDocument.createElement("div");
      const canvas = container.ownerDocument.createElement("canvas");
      const highlights = container.ownerDocument.createElement("div");
      root.setAttribute(pageRootAttribute, "");
      root.style.position = "relative";
      root.style.overflow = "hidden";
      canvas.style.display = "block";
      root.append(canvas, highlights);
      return { root, canvas, highlights };
    }),
    ({ root, canvas }) =>
      Effect.sync(() => {
        root.remove();
        canvas.width = canvas.height = 0;
      }),
  );
  const page = yield* client.readPage({ handle, pageIndex });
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
  const viewport = yield* paintWith(client, canvas, {
    handle,
    pageIndex,
    scale,
    rotation,
    priority: "visible",
  });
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
  yield* Effect.sync(() => {
    canvas.style.width = root.style.width = bounds.width + "px";
    canvas.style.height = root.style.height = bounds.height + "px";
    root.append(textLayer(page, placement), linkLayer(page, placement, onPage));
  });
  const mounted: MountedPage = {
    viewport,
    diagnostics: viewport.diagnostics,
    search: (query, searchOptions) => {
      if (root.parentNode !== container) return [];
      const matches = findPageMatches(page, placement, query, searchOptions);
      highlights.replaceChildren(highlightLayer(matches, searchOptions?.activeIndex));
      return matches;
    },
  };
  return { root, mounted };
});

const insertPage = (container: HTMLElement, root: HTMLElement) => {
  const previous = Array.from(container.children).find(
    (child) => child !== root && child.hasAttribute(pageRootAttribute),
  );
  if (previous === undefined) return container.append(root);
  previous.replaceWith(root);
  for (const canvas of previous.querySelectorAll("canvas")) canvas.width = canvas.height = 0;
};

export class PageMounts extends Context.Service<
  PageMounts,
  {
    readonly claim: (container: HTMLElement) => Effect.Effect<symbol>;
    readonly install: (
      container: HTMLElement,
      claim: symbol,
      root: HTMLElement,
    ) => Effect.Effect<boolean>;
  }
>()("@signature-kit/browser/PageMounts") {
  static readonly layer = Layer.sync(PageMounts, () => {
    const claims = new WeakMap<HTMLElement, symbol>();
    return PageMounts.of({
      claim: (container) =>
        Effect.sync(() => {
          const claim = Symbol();
          claims.set(container, claim);
          return claim;
        }),
      install: (container, claim, root) =>
        Effect.sync(() => {
          if (claims.get(container) !== claim) return false;
          claims.delete(container);
          insertPage(container, root);
          return true;
        }),
    });
  });
}

export const mountPage = (
  container: HTMLElement,
  revision: RevisionRef,
  options: MountPageOptions = {},
): Effect.Effect<MountedPage, LocalError, LocalClient | PageMounts | Scope.Scope> =>
  Effect.gen(function* () {
    const client = yield* LocalClient;
    const mounts = yield* PageMounts;
    const claim = yield* mounts.claim(container);
    const { root, mounted } = yield* preparePage(client, container, revision, options);
    if (!(yield* mounts.install(container, claim, root))) return yield* Effect.interrupt;
    return mounted;
  });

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

export type Viewer = {
  readonly state: Effect.Effect<ViewerState>;
  readonly changes: Stream.Stream<ViewerState>;
  readonly open: Effect.Effect<void, LocalError>;
  readonly unlock: (
    password: string | Redacted.Redacted<string>,
  ) => Effect.Effect<void, LocalError>;
  readonly attach: (element: HTMLElement) => Effect.Effect<void, LocalError>;
  readonly detach: Effect.Effect<void>;
  readonly goToPage: (pageIndex: number) => Effect.Effect<void, LocalError>;
  readonly nextPage: Effect.Effect<void, LocalError>;
  readonly prevPage: Effect.Effect<void, LocalError>;
  readonly setZoom: (zoom: number) => Effect.Effect<void, LocalError>;
  readonly setRotation: (rotation: Rotation) => Effect.Effect<void, LocalError>;
  readonly search: (
    query: string,
    options?: SearchOptions,
  ) => Effect.Effect<ReadonlyArray<ViewerMatch>, LocalError>;
  readonly clearSearch: Effect.Effect<void>;
  readonly nextMatch: Effect.Effect<void, LocalError>;
  readonly prevMatch: Effect.Effect<void, LocalError>;
  readonly validate: (
    options?: ValidationOptions,
  ) => Effect.Effect<ValidationReport, LocalError | ValidationError>;
  readonly exportValidationReport: (
    options?: ValidationReportPdfOptions,
  ) => Effect.Effect<Uint8Array<ArrayBuffer>, LocalError | ValidationError>;
};

type View = Pick<ViewerState, "pageIndex" | "zoom" | "rotation">;

const isLocalError = Schema.is(LocalError);

const latest = <A, E>(
  handle: FiberHandle.FiberHandle<unknown, unknown>,
  work: Effect.Effect<A, E>,
): Effect.Effect<Option.Option<A>, E> =>
  Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const fiber = yield* FiberHandle.run(handle, restore(work));
      const exit = yield* restore(Fiber.await(fiber)).pipe(
        Effect.onInterrupt(() => Fiber.interrupt(fiber)),
      );
      if (Exit.isSuccess(exit)) return Option.some(exit.value);
      if (Cause.hasInterruptsOnly(exit.cause)) return Option.none<A>();
      return yield* Effect.failCause(exit.cause);
    }),
  );

export const createViewerController = Effect.fnUntraced(function* (settings: ViewerSettings) {
  const client = yield* LocalClient;
  const owner = yield* Scope.Scope;
  const { initialPage = 0, zoom = 1, devicePixelRatio = defaultRatio(), rotation = 0 } = settings;
  const state = yield* SubscriptionRef.make<ViewerState>({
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
  const container = yield* Ref.make(Option.fromNullishOr(settings.container));
  const painting = yield* Ref.make(Option.none<View>());
  const generation = yield* Ref.make(0);
  const checks = yield* Ref.make(0);
  const searchOptions = yield* Ref.make<SearchOptions>({});
  const secret = yield* Ref.make(Option.none<Redacted.Redacted<string>>());
  const page = yield* ScopedRef.make(() => Option.none<MountedPage>());
  const opened = yield* ScopedRef.make(() =>
    "revision" in settings ? Option.some(settings.revision) : Option.none<RevisionRef>(),
  );
  const unlocked = yield* ScopedRef.make(() => Option.none<RevisionRef>());
  const opening = yield* Semaphore.make(1);
  const run = yield* FiberSet.makeRuntime<never, void, never>();
  const paints = yield* FiberHandle.make();
  const searches = yield* FiberHandle.make();
  const validations = yield* FiberHandle.make();
  const get = SubscriptionRef.get(state);
  const update = (change: Partial<ViewerState>) =>
    SubscriptionRef.update(state, (current) => ({ ...current, ...change }));
  yield* Effect.addFinalizer(() =>
    SubscriptionRef.update(state, (current): ViewerState => ({
      ...current,
      mounted: false,
      rendering: false,
      diagnostics: null,
      viewport: null,
      closed: true,
      status: "idle",
      validation: current.validation.status === "loading" ? { status: "idle" } : current.validation,
    })),
  );
  const live = <A, E>(effect: Effect.Effect<A, E>): Effect.Effect<A, E | LocalError> =>
    Effect.flatMap(get, ({ closed }): Effect.Effect<A, E | LocalError> =>
      closed ? Effect.fail(new LocalError({ code: "runtimeClosed" })) : effect,
    );
  const install = (
    ref: ScopedRef.ScopedRef<Option.Option<RevisionRef>>,
    work: Effect.Effect<RevisionRef, LocalError>,
  ) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const scope = yield* Scope.fork(owner);
        const acquired = yield* Effect.exit(
          restore(claim(work, (revision) => releaseQuietly(client, revision))).pipe(
            Scope.provide(scope),
          ),
        );
        if (Exit.isFailure(acquired)) {
          yield* Scope.close(scope, Exit.void);
          return yield* Effect.failCause(acquired.cause);
        }
        yield* ScopedRef.set(
          ref,
          Effect.acquireRelease(Effect.succeedSome(acquired.value), () =>
            Scope.close(scope, Exit.void),
          ),
        );
        return acquired.value;
      }),
    );
  const original = Effect.gen(function* () {
    const current = yield* ScopedRef.get(opened);
    if (Option.isSome(current)) return current.value;
    if ("revision" in settings) return settings.revision;
    return yield* install(opened, client.openDocument(settings.source, { transfer: false }));
  }).pipe(opening.withPermits(1));
  const current = Effect.gen(function* () {
    const decrypted = yield* ScopedRef.get(unlocked);
    if (Option.isSome(decrypted)) return decrypted.value;
    const base = yield* original;
    const password = yield* Ref.get(secret);
    if (Option.isNone(password)) return base;
    return yield* install(unlocked, client.decryptPdf(base, password.value));
  });
  const forget = (stale: RevisionRef) =>
    Effect.gen(function* () {
      if ("revision" in settings) return false;
      const decrypted = yield* ScopedRef.get(unlocked);
      const base = yield* ScopedRef.get(opened);
      const matches = (revision: Option.Option<RevisionRef>) =>
        Option.isSome(revision) && revision.value.handle === stale.handle;
      if (!matches(decrypted) && !matches(base)) return false;
      yield* ScopedRef.set(unlocked, Effect.succeedNone);
      yield* ScopedRef.set(opened, Effect.succeedNone);
      return true;
    });
  const withCurrent = <A, E>(use: (revision: RevisionRef) => Effect.Effect<A, E>) =>
    Effect.flatMap(current, (revision) =>
      use(revision).pipe(
        Effect.catchIf(
          (error) => isLocalError(error) && error.code === "staleHandle",
          (error) =>
            Effect.flatMap(forget(revision), (reopen) =>
              reopen ? Effect.flatMap(current, use) : Effect.fail(error),
            ),
        ),
      ),
    );
  const highlight = (pageIndex?: number) =>
    Effect.gen(function* () {
      const { matches, activeMatchIndex, query, pageIndex: currentPage } = yield* get;
      const mounted = yield* ScopedRef.get(page);
      const options = yield* Ref.get(searchOptions);
      const active = matches[activeMatchIndex];
      if (Option.isNone(mounted)) return;
      mounted.value.search(query, {
        ...options,
        activeIndex: active?.pageIndex === (pageIndex ?? currentPage) ? active.index : undefined,
      });
    });
  const settle = (ticket: number) =>
    Effect.gen(function* () {
      if ((yield* Ref.get(generation)) !== ticket) return;
      yield* Ref.set(painting, Option.none());
      yield* SubscriptionRef.update(state, (current): ViewerState => ({
        ...current,
        rendering: false,
        status:
          current.status === "loading"
            ? current.pageCount === 0
              ? "idle"
              : "ready"
            : current.status,
      }));
    });
  const render = (
    change: Partial<View>,
    password?: Redacted.Redacted<string>,
  ): Effect.Effect<void, LocalError> =>
    live(
      Effect.gen(function* () {
        const snapshot = yield* get;
        const base = Option.getOrElse(yield* Ref.get(painting), () => snapshot);
        const target: View = {
          pageIndex: base.pageIndex,
          zoom: base.zoom,
          rotation: base.rotation,
          ...change,
        };
        if (
          !Number.isInteger(target.pageIndex) ||
          target.pageIndex < 0 ||
          (snapshot.pageCount > 0 && target.pageIndex >= snapshot.pageCount)
        )
          return yield* new LocalError({ code: "invalidPageIndex" });
        if (![target.zoom, devicePixelRatio].every((n) => Number.isFinite(n) && n > 0))
          return yield* Effect.die(
            new RangeError("Zoom and device pixel ratio must be finite and positive"),
          );
        const ticket = yield* Ref.updateAndGet(generation, (value) => value + 1);
        return yield* Effect.gen(function* () {
          yield* Ref.set(painting, Option.some(target));
          const host = yield* Ref.get(container);
          const mounted = yield* ScopedRef.get(page);
          yield* update({
            rendering: true,
            status: "loading",
            error: null,
            ...(Option.isNone(mounted)
              ? { mounted: false, diagnostics: null, viewport: null }
              : {}),
          });
          const draw = (revision: RevisionRef) =>
            Effect.gen(function* () {
              const known = (yield* get).pageCount;
              const count =
                known > 0 ? known : (yield* client.inspectPdf(revision.handle)).pageCount;
              if (target.pageIndex >= count)
                return yield* new LocalError({ code: "invalidPageIndex" });
              const next = yield* Effect.uninterruptibleMask((restore) =>
                Effect.gen(function* () {
                  const scope = yield* Scope.fork(owner);
                  const prepared = yield* Effect.exit(
                    restore(
                      Option.isNone(host)
                        ? Effect.succeedNone
                        : Effect.asSome(
                            preparePage(client, host.value, revision, {
                              ...target,
                              devicePixelRatio,
                              onPage: (pageIndex) => {
                                if (pageIndex < count) run(Effect.ignore(goToPage(pageIndex)));
                              },
                            }),
                          ),
                    ).pipe(Scope.provide(scope)),
                  );
                  if (Exit.isFailure(prepared) || (yield* Ref.get(generation)) !== ticket) {
                    yield* Scope.close(scope, Exit.void);
                    return yield* Exit.isFailure(prepared)
                      ? Effect.failCause(prepared.cause)
                      : Effect.interrupt;
                  }
                  const value = prepared.value;
                  if (Option.isSome(host) && Option.isSome(value))
                    yield* Effect.sync(() => insertPage(host.value, value.value.root));
                  yield* ScopedRef.set(
                    page,
                    Effect.acquireRelease(
                      Effect.succeed(Option.map(value, ({ mounted }) => mounted)),
                      () => Scope.close(scope, Exit.void),
                    ),
                  );
                  return Option.map(value, ({ mounted }) => mounted);
                }),
              );
              yield* Ref.set(painting, Option.none());
              yield* highlight(target.pageIndex);
              yield* update({
                ...target,
                pageCount: count,
                mounted: Option.isSome(next),
                rendering: false,
                status: "ready",
                error: null,
                diagnostics: Option.isSome(next) ? next.value.diagnostics : null,
                viewport: Option.isSome(next) ? next.value.viewport : null,
              });
            });
          const paint = Effect.gen(function* () {
            if (password !== undefined && Option.isNone(yield* ScopedRef.get(unlocked))) {
              const base = yield* original;
              yield* install(unlocked, client.decryptPdf(base, password));
              yield* Ref.set(secret, Option.some(password));
            }
            return yield* withCurrent(draw);
          }).pipe(
            Effect.catch((error) =>
              Effect.gen(function* () {
                yield* Ref.set(painting, Option.none());
                const locked =
                  error.pdfCode === "pdfCore.ENCRYPTED_PDF" ||
                  error.code === "pdfPasswordRequired" ||
                  error.code === "pdfWrongPassword";
                yield* update({
                  status: locked ? "passwordRequired" : "error",
                  rendering: false,
                  error,
                });
                if (!locked || password !== undefined) return yield* error;
              }),
            ),
          );
          yield* latest(paints, paint);
        }).pipe(Effect.onInterrupt(() => settle(ticket)));
      }),
    );
  const goToPage = (pageIndex: number) => render({ pageIndex });
  const step = (offset: number) =>
    Effect.gen(function* () {
      const snapshot = yield* get;
      const { pageIndex } = Option.getOrElse(yield* Ref.get(painting), () => snapshot);
      return yield* goToPage(
        Math.max(0, Math.min(pageIndex + offset, Math.max(0, snapshot.pageCount - 1))),
      );
    });
  const select = (index: number): Effect.Effect<void, LocalError> =>
    live(
      Effect.gen(function* () {
        const snapshot = yield* get;
        if (snapshot.matches.length === 0) return;
        const activeMatchIndex = (index + snapshot.matches.length) % snapshot.matches.length;
        const match = snapshot.matches[activeMatchIndex];
        if (match === undefined) return;
        yield* update({ activeMatchIndex });
        const mounted = yield* ScopedRef.get(page);
        if (match.pageIndex !== snapshot.pageIndex || Option.isNone(mounted) || snapshot.rendering)
          yield* goToPage(match.pageIndex);
        else yield* highlight();
        const after = yield* get;
        if (after.matches[after.activeMatchIndex] !== match || after.pageIndex !== match.pageIndex)
          return;
        const host = yield* Ref.get(container);
        yield* Effect.sync(() => {
          const active = Option.getOrUndefined(host)?.querySelector(".sk-search-highlight-active");
          active?.scrollIntoView({
            block: "center",
            inline: "nearest",
            behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches
              ? "auto"
              : "smooth",
          });
        });
      }),
    );
  const clearSearch = Effect.gen(function* () {
    if ((yield* get).closed) return;
    yield* FiberHandle.clear(searches);
    yield* update({ query: "", matches: [], activeMatchIndex: -1 });
    yield* highlight();
  });
  const search = (
    input: string,
    options: SearchOptions = {},
  ): Effect.Effect<ReadonlyArray<ViewerMatch>, LocalError> =>
    live(
      Effect.gen(function* () {
        const decoded = yield* Schema.decodeUnknownEffect(SearchOptionsSchema)(options).pipe(
          Effect.orDie,
        );
        yield* clearSearch;
        const query = input.trim();
        if (query.length === 0) return [];
        const known = (yield* get).pageCount;
        const scan = withCurrent((revision) =>
          client
            .findText({
              handle: revision.handle,
              query,
              caseInsensitive: decoded.caseInsensitive ?? true,
              accentInsensitive: decoded.accentInsensitive ?? true,
            })
            .pipe(
              Stream.runFold(
                (): { pageCount: number; matches: Array<ViewerMatch> } => ({
                  pageCount: known,
                  matches: [],
                }),
                (found, page) => {
                  page.matches.forEach((text, index) =>
                    found.matches.push({ pageIndex: page.pageIndex, index, text }),
                  );
                  found.pageCount = page.pageCount;
                  return found;
                },
              ),
            ),
        );
        const found = yield* latest(
          searches,
          scan.pipe(
            Effect.tap(({ pageCount, matches }) =>
              Effect.andThen(
                Ref.set(searchOptions, decoded),
                update({ query, matches, pageCount }),
              ),
            ),
          ),
        );
        if (Option.isNone(found) || (yield* get).matches !== found.value.matches) return [];
        yield* select(decoded.activeIndex ?? 0);
        return found.value.matches;
      }),
    );
  const validate = (
    options: ValidationOptions = { mode: "offline" },
  ): Effect.Effect<ValidationReport, LocalError | ValidationError> =>
    live(
      Effect.gen(function* () {
        const ticket = yield* Ref.updateAndGet(checks, (value) => value + 1);
        yield* update({ validation: { status: "loading" } });
        const report = yield* latest(
          validations,
          withCurrent((revision) => client.validatePdf(revision, options)).pipe(
            Effect.tap((report) => update({ validation: { status: "ready", report } })),
            Effect.tapError((error) => update({ validation: { status: "error", error } })),
          ),
        ).pipe(
          Effect.onInterrupt(() =>
            Effect.gen(function* () {
              if ((yield* Ref.get(checks)) !== ticket) return;
              yield* SubscriptionRef.update(state, (current): ViewerState => ({
                ...current,
                validation:
                  current.validation.status === "loading" ? { status: "idle" } : current.validation,
              }));
            }),
          ),
        );
        if (Option.isNone(report)) return yield* Effect.interrupt;
        return report.value;
      }),
    );
  const exportValidationReport = (options: ValidationReportPdfOptions = { locale: "pt-BR" }) =>
    live(
      Effect.gen(function* () {
        const { validation } = yield* get;
        const report = validation.status === "ready" ? validation.report : yield* validate();
        return yield* client.validationReportPdf(report, options);
      }),
    );
  const detach = Effect.gen(function* () {
    if ((yield* get).closed) return;
    yield* Ref.set(container, Option.none());
    yield* Ref.set(painting, Option.none());
    yield* Ref.update(generation, (value) => value + 1);
    yield* Effect.forEach([paints, searches, validations], FiberHandle.clear, { discard: true });
    yield* ScopedRef.set(page, Effect.succeedNone);
    yield* SubscriptionRef.update(state, (current): ViewerState => ({
      ...current,
      mounted: false,
      rendering: false,
      diagnostics: null,
      viewport: null,
      status:
        current.status === "loading"
          ? current.pageCount === 0
            ? "idle"
            : "ready"
          : current.status,
      validation: current.validation.status === "loading" ? { status: "idle" } : current.validation,
    }));
  });
  const attach = (element: HTMLElement) =>
    live(
      Effect.gen(function* () {
        const previous = yield* Ref.get(container);
        if (Option.isNone(previous) || previous.value !== element) {
          yield* Ref.update(generation, (value) => value + 1);
          yield* ScopedRef.set(page, Effect.succeedNone);
          yield* Ref.set(container, Option.some(element));
        }
        return yield* render({});
      }),
    );
  return {
    state: get,
    changes: SubscriptionRef.changes(state).pipe(Stream.takeUntil(({ closed }) => closed)),
    open: render({}),
    unlock: (password) =>
      render({}, typeof password === "string" ? Redacted.make(password) : password),
    attach,
    detach,
    goToPage,
    nextPage: step(1),
    prevPage: step(-1),
    setZoom: (value) => render({ zoom: value }),
    setRotation: (value) => render({ rotation: value }),
    search,
    clearSearch,
    nextMatch: Effect.flatMap(get, ({ activeMatchIndex }) => select(activeMatchIndex + 1)),
    prevMatch: Effect.flatMap(get, ({ activeMatchIndex }) => select(activeMatchIndex - 1)),
    validate,
    exportValidationReport,
  } satisfies Viewer;
});

export const openViewer = Effect.fnUntraced(function* (settings: ViewerSettings) {
  const scope = yield* Scope.fork(yield* Scope.Scope);
  const viewer = yield* createViewerController(settings).pipe(Scope.provide(scope));
  yield* viewer.open.pipe(Effect.onError(() => Scope.close(scope, Exit.void)));
  return viewer;
});

export const paintThumbnail = Effect.fn(function* (
  canvas: HTMLCanvasElement | OffscreenCanvas,
  {
    source,
    pageIndex = 0,
    scale = 1,
    rotation,
  }: { readonly source: Uint8Array | Blob } & PageRenderOptions,
) {
  const client = yield* LocalClient;
  const revision = yield* Effect.acquireRelease(
    client.openDocument(source, { transfer: false }),
    (opened) => releaseQuietly(client, opened),
  );
  return yield* paintWith(client, canvas, {
    handle: revision.handle,
    pageIndex,
    scale,
    rotation,
    priority: "thumbnail",
  });
}, Effect.scoped);
