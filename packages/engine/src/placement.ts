import { Array as Arr, Match, Option, Schema } from "effect";

import type { PdfCoreInspection, PdfCoreSignatureFields } from "./wasm/config.js";

const Positive = Schema.Finite.check(Schema.isGreaterThan(0));
const NonNegative = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0));
const PageIndex = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

export const PlacementSize = Schema.Struct({ width: Positive, height: Positive });
export type PlacementSize = typeof PlacementSize.Type;

export const PlacementBox = Schema.Tuple([
  Schema.Finite,
  Schema.Finite,
  Schema.Finite,
  Schema.Finite,
]);
export type PlacementBox = typeof PlacementBox.Type;

export const PlacementPage = Schema.Struct({
  pageIndex: PageIndex,
  mediaBox: PlacementBox,
  cropBox: PlacementBox,
  rotate: Schema.Int,
  userUnit: Schema.optional(Positive),
});
export type PlacementPage = typeof PlacementPage.Type;

export const SignaturePlacement = Schema.Struct({ page: PageIndex, rect: PlacementBox });
export type SignaturePlacement = typeof SignaturePlacement.Type;

export const NamedPlacement = Schema.Struct({
  name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096)),
  placement: SignaturePlacement,
});
export type NamedPlacement = typeof NamedPlacement.Type;

export const PlacementViewport = Schema.Struct({
  zoom: Positive,
  devicePixelRatio: Schema.optional(Positive),
});
export type PlacementViewport = typeof PlacementViewport.Type;

export const ViewerRect = Schema.Struct({
  x: Schema.Finite,
  y: Schema.Finite,
  width: NonNegative,
  height: NonNegative,
});
export type ViewerRect = typeof ViewerRect.Type;

export const PlacementTextItem = Schema.Struct({
  page: PageIndex,
  rect: PlacementBox,
  text: Schema.String,
});
export type PlacementTextItem = typeof PlacementTextItem.Type;

export const PlacementField = Schema.Struct({
  name: Schema.String,
  signed: Schema.Boolean,
  page: PageIndex,
  rect: PlacementBox,
});
export type PlacementField = typeof PlacementField.Type;

export const PlacementZoneKind = Schema.Literals(["signature", "rubric", "art"]);
export type PlacementZoneKind = typeof PlacementZoneKind.Type;

export const PlacementZone = Schema.Struct({
  kind: PlacementZoneKind,
  name: Schema.optional(Schema.String),
  page: PageIndex,
  rect: PlacementBox,
});
export type PlacementZone = typeof PlacementZone.Type;

export const PlacementContext = Schema.Struct({
  pages: Schema.Array(PlacementPage),
  text: Schema.Array(PlacementTextItem),
  textPages: Schema.Array(PageIndex),
  textLimited: Schema.Boolean,
  fields: Schema.Array(PlacementField),
  zones: Schema.Array(PlacementZone),
});
export type PlacementContext = typeof PlacementContext.Type;

export const PlacementAnchorKind = Schema.Literals(["signatureLine", "label", "line"]);
export type PlacementAnchorKind = typeof PlacementAnchorKind.Type;

export const PlacementAnchor = Schema.Struct({
  kind: PlacementAnchorKind,
  page: PageIndex,
  rect: PlacementBox,
  text: Schema.String,
});
export type PlacementAnchor = typeof PlacementAnchor.Type;

export const PlacementWarning = Schema.Union([
  Schema.TaggedStruct("outsidePage", {}),
  Schema.TaggedStruct("outsideSafeArea", { margin: NonNegative }),
  Schema.TaggedStruct("textOverlap", { text: Schema.String, rect: PlacementBox }),
  Schema.TaggedStruct("fieldOverlap", {
    name: Schema.String,
    signed: Schema.Boolean,
    rect: PlacementBox,
  }),
  Schema.TaggedStruct("placementOverlap", { name: Schema.String, rect: PlacementBox }),
  Schema.TaggedStruct("zoneOverlap", { zone: PlacementZone }),
]);
export type PlacementWarning = typeof PlacementWarning.Type;

export const PlacementSuggestion = Schema.Union([
  Schema.TaggedStruct("zone", { placement: SignaturePlacement, zone: PlacementZone }),
  Schema.TaggedStruct("anchor", { placement: SignaturePlacement, anchor: PlacementAnchor }),
  Schema.TaggedStruct("freeSpace", { placement: SignaturePlacement }),
]);
export type PlacementSuggestion = typeof PlacementSuggestion.Type;

export const RubricNotice = Schema.Union([
  Schema.TaggedStruct("textUnknown", { page: PageIndex }),
  Schema.TaggedStruct("noSpace", { page: PageIndex }),
  Schema.TaggedStruct("overContent", { placement: SignaturePlacement }),
]);
export type RubricNotice = typeof RubricNotice.Type;

export const RubricPlan = Schema.Struct({
  placements: Schema.Array(SignaturePlacement),
  notices: Schema.Array(RubricNotice),
});
export type RubricPlan = typeof RubricPlan.Type;

export const PlacementCorner = Schema.Literals([
  "bottomRight",
  "bottomLeft",
  "topRight",
  "topLeft",
]);
export type PlacementCorner = typeof PlacementCorner.Type;

export const PlacementOptionsSchema = Schema.Struct({
  safeMargin: Schema.optional(NonNegative),
  minWidth: Schema.optional(Positive),
});
export type PlacementOptions = typeof PlacementOptionsSchema.Type;

export const defaultSafeMargin = 18;
const defaultMinWidth = 36;
const defaultSnapDistance = 18;
const anchorGap = 4;
const contentGap = 8;
const scanStep = 4;
const overlapTolerance = 0.5;

export const stampSize = (variant: "full" | "compact" = "full"): PlacementSize =>
  variant === "full" ? { width: 220, height: 70 } : { width: 155, height: 48 };

type Visible = readonly [number, number, number, number];

const visible = (x0: number, y0: number, x1: number, y1: number): Visible => [x0, y0, x1, y1];

const normalizeBox = (box: PlacementBox): PlacementBox => [
  Math.min(box[0], box[2]),
  Math.min(box[1], box[3]),
  Math.max(box[0], box[2]),
  Math.max(box[1], box[3]),
];

const quarterTurns = (rotate: number) => {
  const degrees = ((rotate % 360) + 360) % 360;
  return degrees % 90 === 0 ? degrees : 0;
};

export const pageSize = (page: PlacementPage): PlacementSize => {
  const [x0, y0, x1, y1] = normalizeBox(page.cropBox);
  return quarterTurns(page.rotate) % 180 === 0
    ? { width: x1 - x0, height: y1 - y0 }
    : { width: y1 - y0, height: x1 - x0 };
};

export const toVisible = (page: PlacementPage, box: PlacementBox): Visible => {
  const [x0, y0, x1, y1] = normalizeBox(box);
  const [cx0, cy0, cx1, cy1] = normalizeBox(page.cropBox);
  return Match.value(quarterTurns(page.rotate)).pipe(
    Match.when(90, () => visible(y0 - cy0, x0 - cx0, y1 - cy0, x1 - cx0)),
    Match.when(180, () => visible(cx1 - x1, y0 - cy0, cx1 - x0, y1 - cy0)),
    Match.when(270, () => visible(cy1 - y1, cx1 - x1, cy1 - y0, cx1 - x0)),
    Match.orElse(() => visible(x0 - cx0, cy1 - y1, x1 - cx0, cy1 - y0)),
  );
};

export const fromVisible = (page: PlacementPage, rect: Visible): PlacementBox => {
  const x0 = Math.min(rect[0], rect[2]);
  const y0 = Math.min(rect[1], rect[3]);
  const x1 = Math.max(rect[0], rect[2]);
  const y1 = Math.max(rect[1], rect[3]);
  const [cx0, cy0, cx1, cy1] = normalizeBox(page.cropBox);
  return Match.value(quarterTurns(page.rotate)).pipe(
    Match.when(90, () => visible(cx0 + y0, cy0 + x0, cx0 + y1, cy0 + x1)),
    Match.when(180, () => visible(cx1 - x1, cy0 + y0, cx1 - x0, cy0 + y1)),
    Match.when(270, () => visible(cx1 - y1, cy1 - x1, cx1 - y0, cy1 - x0)),
    Match.orElse(() => visible(cx0 + x0, cy1 - y1, cx0 + x1, cy1 - y0)),
  );
};

export const viewerScale = (page: PlacementPage, viewport: PlacementViewport) =>
  viewport.zoom * (page.userUnit ?? 1);

export const pdfToViewer = (
  page: PlacementPage,
  viewport: PlacementViewport,
  box: PlacementBox,
): ViewerRect => {
  const scale = viewerScale(page, viewport);
  const [x0, y0, x1, y1] = toVisible(page, box);
  return { x: x0 * scale, y: y0 * scale, width: (x1 - x0) * scale, height: (y1 - y0) * scale };
};

export const viewerToPdf = (
  page: PlacementPage,
  viewport: PlacementViewport,
  rect: ViewerRect,
): PlacementBox => {
  const scale = viewerScale(page, viewport);
  return fromVisible(
    page,
    visible(
      rect.x / scale,
      rect.y / scale,
      (rect.x + rect.width) / scale,
      (rect.y + rect.height) / scale,
    ),
  );
};

export const viewerToDevice = (viewport: PlacementViewport, rect: ViewerRect): ViewerRect => {
  const ratio = viewport.devicePixelRatio ?? 1;
  return {
    x: rect.x * ratio,
    y: rect.y * ratio,
    width: rect.width * ratio,
    height: rect.height * ratio,
  };
};

export const viewerDelta = (
  page: PlacementPage,
  viewport: PlacementViewport,
  delta: { readonly dx: number; readonly dy: number },
) => {
  const scale = viewerScale(page, viewport);
  return { dx: delta.dx / scale, dy: delta.dy / scale };
};

export const placementContextFrom = (
  inspection: Pick<PdfCoreInspection, "pages" | "text">,
  fields: PdfCoreSignatureFields,
  extraction: { readonly textPages: ReadonlyArray<number>; readonly textLimited: boolean },
): PlacementContext => ({
  pages: inspection.pages.map((page, pageIndex) => ({ pageIndex, ...page })),
  textPages: [...new Set(extraction.textPages)]
    .filter((page) => page >= 0 && page < inspection.pages.length)
    .sort((left, right) => left - right),
  textLimited: extraction.textLimited,
  text: inspection.text.flatMap(({ pageIndex, rects, text, offsets }) =>
    Array.from({ length: Math.max(offsets.length - 1, 0) }, (_, index) => ({
      page: pageIndex,
      rect: [
        rects[index * 5] ?? 0,
        rects[index * 5 + 1] ?? 0,
        rects[index * 5 + 2] ?? 0,
        rects[index * 5 + 3] ?? 0,
      ],
      text: text.slice(offsets[index], offsets[index + 1]),
    })),
  ),
  fields: fields.fields.flatMap(({ name, signed, widgets }) =>
    widgets.flatMap(({ page, rect }) =>
      page === undefined || rect === undefined ? [] : [{ name, signed, page, rect }],
    ),
  ),
  zones: fields.fields.flatMap(({ name, signed, widgets }) =>
    signed
      ? []
      : widgets.flatMap(({ page, rect }) => {
          const kind: PlacementZoneKind = "signature";
          return page === undefined || rect === undefined ? [] : [{ kind, name, page, rect }];
        }),
  ),
});

const safeArea = (page: PlacementPage, margin: number): Visible => {
  const { width, height } = pageSize(page);
  const inset = Math.max(0, Math.min(margin, width / 4, height / 4));
  return visible(inset, inset, width - inset, height - inset);
};

const fitInside = (rect: Visible, area: Visible): Visible => {
  const width = rect[2] - rect[0];
  const height = rect[3] - rect[1];
  const scale = Math.min(1, (area[2] - area[0]) / width, (area[3] - area[1]) / height);
  const fittedWidth = width * scale;
  const fittedHeight = height * scale;
  const x0 = Math.min(Math.max(rect[0], area[0]), area[2] - fittedWidth);
  const y0 = Math.min(Math.max(rect[1], area[1]), area[3] - fittedHeight);
  return visible(x0, y0, x0 + fittedWidth, y0 + fittedHeight);
};

const contains = (outer: Visible, inner: Visible, tolerance = 1e-6) =>
  inner[0] >= outer[0] - tolerance &&
  inner[1] >= outer[1] - tolerance &&
  inner[2] <= outer[2] + tolerance &&
  inner[3] <= outer[3] + tolerance;

const overlapArea = (left: Visible, right: Visible) =>
  Math.max(0, Math.min(left[2], right[2]) - Math.max(left[0], right[0])) *
  Math.max(0, Math.min(left[3], right[3]) - Math.max(left[1], right[1]));

const inflate = (rect: Visible, amount: number): Visible =>
  visible(rect[0] - amount, rect[1] - amount, rect[2] + amount, rect[3] + amount);

const pageOf = (context: PlacementContext, index: number) =>
  context.pages.find((page) => page.pageIndex === index);

export const clampPlacement = (
  page: PlacementPage,
  placement: SignaturePlacement,
  options: PlacementOptions = {},
): SignaturePlacement => {
  const rect = toVisible(page, placement.rect);
  const area = safeArea(page, options.safeMargin ?? defaultSafeMargin);
  const sized =
    rect[2] - rect[0] > 0 && rect[3] - rect[1] > 0
      ? rect
      : visible(rect[0], rect[1], rect[0] + 1, rect[1] + 1);
  return { page: placement.page, rect: fromVisible(page, fitInside(sized, area)) };
};

export const movePlacement = (
  page: PlacementPage,
  placement: SignaturePlacement,
  delta: { readonly dx: number; readonly dy: number },
  options: PlacementOptions = {},
): SignaturePlacement => {
  const [x0, y0, x1, y1] = toVisible(page, placement.rect);
  return clampPlacement(
    page,
    {
      page: placement.page,
      rect: fromVisible(page, visible(x0 + delta.dx, y0 + delta.dy, x1 + delta.dx, y1 + delta.dy)),
    },
    options,
  );
};

export const PlacementHandle = Schema.Literals([
  "topLeft",
  "topRight",
  "bottomLeft",
  "bottomRight",
]);
export type PlacementHandle = typeof PlacementHandle.Type;

export const resizePlacement = (
  page: PlacementPage,
  placement: SignaturePlacement,
  resize: { readonly handle: PlacementHandle; readonly dx: number; readonly dy: number },
  options: PlacementOptions & { readonly aspectRatio?: number } = {},
): SignaturePlacement => {
  const [x0, y0, x1, y1] = toVisible(page, placement.rect);
  const width = Math.max(x1 - x0, 1e-6);
  const height = Math.max(y1 - y0, 1e-6);
  const aspect = options.aspectRatio ?? width / height;
  const right = resize.handle === "topRight" || resize.handle === "bottomRight";
  const bottom = resize.handle === "bottomLeft" || resize.handle === "bottomRight";
  const anchorX = right ? x0 : x1;
  const anchorY = bottom ? y0 : y1;
  const grownWidth = width + (right ? resize.dx : -resize.dx);
  const grownHeight = height + (bottom ? resize.dy : -resize.dy);
  const byWidth = Math.abs(grownWidth / width - 1) >= Math.abs(grownHeight / height - 1);
  const area = safeArea(page, options.safeMargin ?? defaultSafeMargin);
  const roomX = right ? area[2] - anchorX : anchorX - area[0];
  const roomY = bottom ? area[3] - anchorY : anchorY - area[1];
  const minWidth = Math.min(options.minWidth ?? defaultMinWidth, roomX, roomY * aspect);
  const target = byWidth ? grownWidth : grownHeight * aspect;
  const nextWidth = Math.max(minWidth, Math.min(target, roomX, roomY * aspect));
  const nextHeight = nextWidth / aspect;
  const nx0 = right ? anchorX : anchorX - nextWidth;
  const ny0 = bottom ? anchorY : anchorY - nextHeight;
  return clampPlacement(
    page,
    {
      page: placement.page,
      rect: fromVisible(page, visible(nx0, ny0, nx0 + nextWidth, ny0 + nextHeight)),
    },
    options,
  );
};

const fold = (value: string) =>
  value.normalize("NFD").replaceAll(/\p{M}/gu, "").toLowerCase().replaceAll(/\s+/g, " ").trim();

const labelPattern =
  /^(?:assinatura|assinado (?:digitalmente )?por|assinante|signatario|signature|signed by|rubrica)\b/u;
const labelPrefix = /^\s*(?:assin|signat|signed|rubrica)/iu;
const linePattern = /_{4,}/g;
const blankPattern = /^[\s_.…-]*$/u;
const longLine = 15;

const sliceVisible = (rect: Visible, length: number, start: number, end: number): Visible => {
  const width = rect[2] - rect[0];
  return visible(
    rect[0] + (width * start) / length,
    rect[1],
    rect[0] + (width * end) / length,
    rect[3],
  );
};

export const mergePlacementContext = (
  base: PlacementContext,
  next: PlacementContext,
): PlacementContext => {
  const added = new Set(next.textPages.filter((page) => !base.textPages.includes(page)));
  return {
    ...base,
    text: [...base.text, ...next.text.filter((item) => added.has(item.page))],
    textPages: [...base.textPages, ...added].sort((left, right) => left - right),
    textLimited: base.textLimited || next.textLimited,
  };
};

export const textKnown = (context: PlacementContext, page: number) =>
  context.textPages.includes(page);

const readingOrder = (left: Visible, right: Visible) => left[1] - right[1] || left[0] - right[0];

const kindRank = (kind: PlacementAnchorKind) =>
  Match.value(kind).pipe(
    Match.when("signatureLine", () => 0),
    Match.when("label", () => 1),
    Match.when("line", () => 2),
    Match.exhaustive,
  );

const indexContext = (context: PlacementContext) => {
  const text = Arr.groupBy(context.text, (item) => String(item.page));
  const fields = Arr.groupBy(context.fields, (field) => String(field.page));
  const zones = Arr.groupBy(context.zones, (zone) => `${zone.page}:${zone.kind}`);
  const known = new Set(context.textPages);
  const built = new Map<number, Obstacles>();
  return {
    context,
    known: (page: number) => known.has(page),
    obstacles: (page: PlacementPage, build: () => Obstacles): Obstacles => {
      const cached = built.get(page.pageIndex);
      if (cached !== undefined) return cached;
      const fresh = build();
      built.set(page.pageIndex, fresh);
      return fresh;
    },
    text: (page: number): ReadonlyArray<PlacementTextItem> => text[String(page)] ?? [],
    fields: (page: number): ReadonlyArray<PlacementField> => fields[String(page)] ?? [],
    zones: (page: number, kind: PlacementZoneKind): ReadonlyArray<PlacementZone> =>
      zones[`${page}:${kind}`] ?? [],
  };
};
type IndexedContext = ReturnType<typeof indexContext>;

const maxLabelLength = 80;

const anchorsOf = (indexed: IndexedContext): ReadonlyArray<PlacementAnchor> =>
  indexed.context.pages.flatMap((page) => {
    const items = indexed.text(page.pageIndex);
    const labels = items.flatMap((item) => {
      if (item.text.length > maxLabelLength * 2 || !labelPrefix.test(item.text)) return [];
      const text = fold(item.text);
      return text.length <= maxLabelLength && labelPattern.test(text)
        ? [{ text: item.text.trim(), rect: toVisible(page, item.rect) }]
        : [];
    });
    const lines = items.flatMap((item) =>
      (item.text.includes("____") ? [...item.text.matchAll(linePattern)] : []).map((match) => ({
        text: match[0],
        rect: sliceVisible(
          toVisible(page, item.rect),
          Math.max(item.text.length, 1),
          match.index,
          match.index + match[0].length,
        ),
        alone: blankPattern.test(item.text),
      })),
    );
    const nearLabel = (line: Visible) =>
      labels.some(({ rect }) => {
        const lineHeight = Math.max(line[3] - line[1], rect[3] - rect[1], 1);
        const horizontal = Math.min(line[2], rect[2]) - Math.max(line[0], rect[0]) > 0;
        const below = rect[1] >= line[1] && rect[1] - line[3] <= lineHeight * 2;
        const above = line[1] >= rect[1] && line[1] - rect[3] <= lineHeight * 2;
        const before =
          Math.abs((rect[1] + rect[3]) / 2 - (line[1] + line[3]) / 2) <= lineHeight &&
          rect[2] <= line[0] + 1 &&
          line[0] - rect[2] <= lineHeight * 4;
        return (horizontal && (below || above)) || before;
      });
    const anchors: ReadonlyArray<{
      readonly kind: PlacementAnchorKind;
      readonly text: string;
      readonly rect: Visible;
    }> = [
      ...lines.flatMap((line) => {
        const kind: ReadonlyArray<PlacementAnchorKind> = nearLabel(line.rect)
          ? ["signatureLine"]
          : line.alone && line.text.length >= longLine
            ? ["line"]
            : [];
        return kind.map((value) => ({ kind: value, text: line.text, rect: line.rect }));
      }),
      ...labels.map((label) => {
        const kind: PlacementAnchorKind = "label";
        return { kind, ...label };
      }),
    ];
    return [...anchors]
      .sort((left, right) => readingOrder(left.rect, right.rect))
      .map((anchor) => ({
        kind: anchor.kind,
        page: page.pageIndex,
        rect: fromVisible(page, anchor.rect),
        text: anchor.text,
      }));
  });

export const findAnchors = (context: PlacementContext): ReadonlyArray<PlacementAnchor> =>
  anchorsOf(indexContext(context));

const anchorCandidates = (
  page: PlacementPage,
  anchor: PlacementAnchor,
  width: number,
  height: number,
): ReadonlyArray<Visible> => {
  const [x0, y0, x1, y1] = toVisible(page, anchor.rect);
  return Match.value(anchor.kind).pipe(
    Match.when("label", () => {
      const middle = (y0 + y1) / 2;
      const right = visible(
        x1 + anchorGap,
        middle - height / 2,
        x1 + anchorGap + width,
        middle + height / 2,
      );
      const above = visible(x0, y0 - anchorGap - height, x0 + width, y0 - anchorGap);
      const below = visible(x0, y1 + anchorGap, x0 + width, y1 + anchorGap + height);
      return anchor.text.trim().endsWith(":") ? [right, above, below] : [above, below, right];
    }),
    Match.orElse(() => {
      const center = (x0 + x1) / 2;
      const baseline = y1 - (y1 - y0) * 0.2;
      return [visible(center - width / 2, baseline - height, center + width / 2, baseline)];
    }),
  );
};

const center = (rect: Visible): readonly [number, number] => [
  (rect[0] + rect[2]) / 2,
  (rect[1] + rect[3]) / 2,
];

export const snapPlacement = (
  context: PlacementContext,
  placement: SignaturePlacement,
  options: PlacementOptions & {
    readonly distance?: number;
    readonly anchors?: ReadonlyArray<PlacementAnchor>;
    readonly zoneKind?: PlacementZoneKind;
  } = {},
): {
  readonly placement: SignaturePlacement;
  readonly anchor: Option.Option<PlacementAnchor>;
  readonly zone: Option.Option<PlacementZone>;
} => {
  const page = pageOf(context, placement.page);
  const unchanged = { placement, anchor: Option.none(), zone: Option.none() };
  if (page === undefined) return unchanged;
  const rect = toVisible(page, placement.rect);
  const width = rect[2] - rect[0];
  const height = rect[3] - rect[1];
  const [cx, cy] = center(rect);
  const area = safeArea(page, options.safeMargin ?? defaultSafeMargin);
  const limit = options.distance ?? defaultSnapDistance;
  const indexed = indexContext(context);
  const zone = indexed
    .zones(placement.page, options.zoneKind ?? "signature")
    .map((candidate) => {
      const box = toVisible(page, candidate.rect);
      const [x, y] = center(box);
      const inside = cx >= box[0] && cx <= box[2] && cy >= box[1] && cy <= box[3];
      return { zone: candidate, distance: inside ? 0 : Math.hypot(x - cx, y - cy) };
    })
    .filter(({ distance }) => distance <= limit)
    .reduce<{ readonly zone: PlacementZone; readonly distance: number } | undefined>(
      (current, next) =>
        current === undefined || next.distance < current.distance ? next : current,
      undefined,
    );
  if (zone !== undefined)
    return {
      placement: { page: placement.page, rect: normalizeBox(zone.zone.rect) },
      anchor: Option.none(),
      zone: Option.some(zone.zone),
    };
  const best = (options.anchors ?? anchorsOf(indexed))
    .filter((anchor) => anchor.page === placement.page)
    .flatMap((anchor) =>
      anchorCandidates(page, anchor, width, height)
        .filter((candidate) => contains(area, candidate))
        .map((candidate) => {
          const [x, y] = center(candidate);
          return { anchor, candidate, distance: Math.hypot(x - cx, y - cy) };
        }),
    )
    .reduce<
      | { readonly anchor: PlacementAnchor; readonly candidate: Visible; readonly distance: number }
      | undefined
    >(
      (current, next) =>
        current === undefined || next.distance < current.distance ? next : current,
      undefined,
    );
  if (best === undefined || best.distance > limit) return unchanged;
  return {
    placement: { page: placement.page, rect: fromVisible(page, best.candidate) },
    anchor: Option.some(best.anchor),
    zone: Option.none(),
  };
};

export const placementWarnings = (
  context: PlacementContext,
  placement: SignaturePlacement,
  options: PlacementOptions & { readonly others?: ReadonlyArray<NamedPlacement> } = {},
): ReadonlyArray<PlacementWarning> => {
  const page = pageOf(context, placement.page);
  if (page === undefined) return [{ _tag: "outsidePage" }];
  const rect = toVisible(page, placement.rect);
  const margin = options.safeMargin ?? defaultSafeMargin;
  const bounds = safeArea(page, 0);
  const onPage = (box: PlacementBox) => toVisible(page, box);
  const position: ReadonlyArray<PlacementWarning> = !contains(bounds, rect, 0.01)
    ? [{ _tag: "outsidePage" }]
    : !contains(safeArea(page, margin), rect, 0.01)
      ? [{ _tag: "outsideSafeArea", margin }]
      : [];
  const indexed = indexContext(context);
  const claimed = indexed
    .zones(placement.page, "signature")
    .map((zone) => onPage(zone.rect))
    .filter((zone) => overlapArea(rect, zone) > overlapTolerance);
  const text: ReadonlyArray<PlacementWarning> = indexed
    .text(placement.page)
    .filter((item) => {
      const box = onPage(item.rect);
      return (
        !blankPattern.test(item.text) &&
        overlapArea(rect, box) > overlapTolerance &&
        !claimed.some((zone) => contains(zone, box, 1))
      );
    })
    .map((item) => ({ _tag: "textOverlap", text: item.text, rect: item.rect }));
  const fields: ReadonlyArray<PlacementWarning> = indexed
    .fields(placement.page)
    .filter(
      (field) =>
        overlapArea(rect, onPage(field.rect)) > overlapTolerance &&
        (field.signed || !contains(onPage(field.rect), rect, 0.5)),
    )
    .map((field) => ({
      _tag: "fieldOverlap",
      name: field.name,
      signed: field.signed,
      rect: field.rect,
    }));
  const others: ReadonlyArray<PlacementWarning> = (options.others ?? [])
    .filter(
      (other) =>
        other.placement.page === placement.page &&
        overlapArea(rect, onPage(other.placement.rect)) > overlapTolerance,
    )
    .map((other) => ({ _tag: "placementOverlap", name: other.name, rect: other.placement.rect }));
  const zones: ReadonlyArray<PlacementWarning> = indexed
    .zones(placement.page, "art")
    .filter((zone) => overlapArea(rect, onPage(zone.rect)) > overlapTolerance)
    .map((zone) => ({ _tag: "zoneOverlap", zone }));
  return [...position, ...text, ...fields, ...others, ...zones];
};

const bandHeight = 32;

type Obstacles = {
  readonly rects: ReadonlyArray<Visible>;
  readonly bands: ReadonlyMap<number, ReadonlyArray<number>>;
};

const obstacleIndex = (page: PlacementPage, rects: ReadonlyArray<Visible>): Obstacles => {
  const { height } = pageSize(page);
  const last = Math.max(0, Math.floor(height / bandHeight));
  const bands = new Map<number, Array<number>>();
  rects.forEach((rect, index) => {
    const from = Math.max(0, Math.floor(rect[1] / bandHeight));
    const to = Math.min(last, Math.floor(rect[3] / bandHeight));
    for (let band = from; band <= to; band += 1) {
      const members = bands.get(band);
      if (members === undefined) bands.set(band, [index]);
      else members.push(index);
    }
  });
  return { rects, bands };
};

const textObstacles = (indexed: IndexedContext, page: PlacementPage) =>
  indexed.obstacles(page, () =>
    obstacleIndex(page, [
      ...indexed
        .text(page.pageIndex)
        .filter((item) => !blankPattern.test(item.text))
        .map((item) => toVisible(page, item.rect)),
      ...indexed.zones(page.pageIndex, "art").map((zone) => toVisible(page, zone.rect)),
    ]),
  );

const placedObstacles = (
  fields: ReadonlyArray<PlacementField>,
  page: PlacementPage,
  avoid: ReadonlyArray<SignaturePlacement>,
) => [
  ...fields.map((field) => toVisible(page, field.rect)),
  ...avoid
    .filter((placement) => placement.page === page.pageIndex)
    .map((placement) => toVisible(page, placement.rect)),
];

const blocks = (candidate: Visible, rect: Visible) =>
  overlapArea(candidate, rect) > overlapTolerance;

const isFree = (
  candidate: Visible,
  text: Obstacles,
  placed: ReadonlyArray<Visible>,
  gap: number,
  own?: Visible,
) => {
  const grown = inflate(candidate, gap);
  if (placed.some((rect) => blocks(grown, rect))) return false;
  const from = Math.max(0, Math.floor(grown[1] / bandHeight));
  const to = Math.floor(grown[3] / bandHeight);
  const seen = new Set<number>();
  for (let band = from; band <= to; band += 1)
    for (const index of text.bands.get(band) ?? []) {
      if (seen.has(index)) continue;
      seen.add(index);
      const rect = text.rects[index];
      if (rect === undefined || (own !== undefined && blocks(own, rect))) continue;
      if (blocks(grown, rect)) return false;
    }
  return true;
};

const freeSpace = (
  indexed: IndexedContext,
  page: PlacementPage,
  width: number,
  height: number,
  margin: number,
  avoid: ReadonlyArray<SignaturePlacement>,
): Option.Option<Visible> => {
  const area = safeArea(page, margin);
  if (area[2] - area[0] < width || area[3] - area[1] < height) return Option.none();
  const text = textObstacles(indexed, page);
  const placed = placedObstacles(indexed.fields(page.pageIndex), page, avoid);
  const { height: pageHeight } = pageSize(page);
  const start = [...text.rects, ...placed]
    .filter((rect) => rect[3] <= pageHeight * 0.85)
    .reduce((bottom, rect) => Math.max(bottom, rect[3] + contentGap), area[1]);
  const columns = [area[2] - width, (area[0] + area[2] - width) / 2, area[0]];
  for (let y = start; y + height <= area[3] + 1e-9; y += scanStep) {
    for (const x of columns) {
      const candidate = visible(x, y, x + width, y + height);
      if (isFree(candidate, text, placed, contentGap / 2)) return Option.some(candidate);
    }
  }
  return Option.none();
};

const maxAnchors = 64;

export const suggestPlacement = (
  context: PlacementContext,
  options: PlacementOptions & {
    readonly size: PlacementSize;
    readonly avoid?: ReadonlyArray<SignaturePlacement>;
    readonly anchors?: ReadonlyArray<PlacementAnchor>;
  },
): Option.Option<PlacementSuggestion> => {
  const { width, height } = options.size;
  const margin = options.safeMargin ?? defaultSafeMargin;
  const avoid = options.avoid ?? [];
  const indexed = indexContext(context);
  const taken = (zone: PlacementZone) => {
    const page = pageOf(context, zone.page);
    return (
      page === undefined ||
      placedObstacles([], page, avoid).some(
        (rect) => overlapArea(rect, toVisible(page, zone.rect)) > overlapTolerance,
      )
    );
  };
  const zone = [...context.zones]
    .filter((candidate) => candidate.kind === "signature" && !taken(candidate))
    .sort((left, right) => {
      const leftPage = pageOf(context, left.page);
      const rightPage = pageOf(context, right.page);
      return (
        left.page - right.page ||
        (leftPage === undefined || rightPage === undefined
          ? 0
          : readingOrder(toVisible(leftPage, left.rect), toVisible(rightPage, right.rect)))
      );
    })[0];
  if (zone !== undefined)
    return Option.some({
      _tag: "zone",
      zone,
      placement: { page: zone.page, rect: normalizeBox(zone.rect) },
    });
  const anchors = [...(options.anchors ?? anchorsOf(indexed))]
    .filter((anchor) => indexed.known(anchor.page))
    .sort((left, right) => kindRank(left.kind) - kindRank(right.kind) || right.page - left.page)
    .slice(0, maxAnchors);
  for (const anchor of anchors) {
    const page = pageOf(context, anchor.page);
    if (page === undefined) continue;
    const area = safeArea(page, margin);
    const own = toVisible(page, anchor.rect);
    const text = textObstacles(indexed, page);
    const placed = placedObstacles(indexed.fields(page.pageIndex), page, avoid);
    const candidate = anchorCandidates(page, anchor, width, height).find(
      (rect) => contains(area, rect) && isFree(rect, text, placed, 0, own),
    );
    if (candidate !== undefined)
      return Option.some({
        _tag: "anchor",
        anchor,
        placement: { page: page.pageIndex, rect: fromVisible(page, candidate) },
      });
  }
  const last = context.pages.at(-1);
  if (last === undefined || !indexed.known(last.pageIndex)) return Option.none();
  return freeSpace(indexed, last, width, height, margin, avoid).pipe(
    Option.map((free) => ({
      _tag: "freeSpace",
      placement: { page: last.pageIndex, rect: fromVisible(last, free) },
    })),
  );
};

export const suggestSignerPlacements = (
  context: PlacementContext,
  options: PlacementOptions & {
    readonly size: PlacementSize;
    readonly signers: number;
  },
): ReadonlyArray<PlacementSuggestion> => {
  const anchors = findAnchors(context);
  const step = (chosen: ReadonlyArray<PlacementSuggestion>): ReadonlyArray<PlacementSuggestion> => {
    if (chosen.length >= options.signers) return chosen;
    const next = suggestPlacement(context, {
      ...options,
      anchors,
      avoid: chosen.map((suggestion) => suggestion.placement),
    });
    return Option.isNone(next) ? chosen : step([...chosen, next.value]);
  };
  return step([]);
};

const cornerRect = (
  area: Visible,
  corner: PlacementCorner,
  width: number,
  height: number,
  offset: number,
): Visible =>
  Match.value(corner).pipe(
    Match.when("bottomRight", () =>
      visible(area[2] - width - offset, area[3] - height, area[2] - offset, area[3]),
    ),
    Match.when("bottomLeft", () =>
      visible(area[0] + offset, area[3] - height, area[0] + offset + width, area[3]),
    ),
    Match.when("topRight", () =>
      visible(area[2] - width - offset, area[1], area[2] - offset, area[1] + height),
    ),
    Match.when("topLeft", () =>
      visible(area[0] + offset, area[1], area[0] + offset + width, area[1] + height),
    ),
    Match.exhaustive,
  );

const edgeSweep = (area: Visible, width: number, height: number): ReadonlyArray<Visible> => {
  const across = Math.max(0, Math.floor((area[2] - area[0] - width) / scanStep));
  const down = Math.max(0, Math.floor((area[3] - area[1] - height) / scanStep));
  const rows = Arr.makeBy(across + 1, (step) => area[2] - width - step * scanStep).flatMap((x) => [
    visible(x, area[3] - height, x + width, area[3]),
    visible(x, area[1], x + width, area[1] + height),
  ]);
  const columns = Arr.makeBy(down + 1, (step) => area[3] - height - step * scanStep).flatMap(
    (y) => [
      visible(area[2] - width, y, area[2], y + height),
      visible(area[0], y, area[0] + width, y + height),
    ],
  );
  return [...rows, ...columns];
};

export const defaultRubricSize: PlacementSize = { width: 72, height: 30 };

export const rubricPlacements = (
  context: PlacementContext,
  options: PlacementOptions & {
    readonly signaturePages: ReadonlyArray<number>;
    readonly size?: PlacementSize;
    readonly signerIndex?: number;
    readonly corners?: ReadonlyArray<PlacementCorner>;
    readonly overrides?: ReadonlyArray<SignaturePlacement>;
    readonly avoid?: ReadonlyArray<SignaturePlacement>;
  },
): RubricPlan => {
  const { width, height } = options.size ?? defaultRubricSize;
  const margin = options.safeMargin ?? defaultSafeMargin;
  const offset = (options.signerIndex ?? 0) * (width + anchorGap);
  const corners = options.corners ?? ["bottomRight", "topRight", "bottomLeft", "topLeft"];
  const avoid = options.avoid ?? [];
  const indexed = indexContext(context);
  const signaturePages = new Set(options.signaturePages);
  const pages = context.pages
    .filter((page) => !signaturePages.has(page.pageIndex))
    .map((page): { readonly placement?: SignaturePlacement; readonly notice?: RubricNotice } => {
      const override = options.overrides?.find((placement) => placement.page === page.pageIndex);
      if (override !== undefined) return { placement: clampPlacement(page, override, options) };
      const placed = placedObstacles(indexed.fields(page.pageIndex), page, avoid);
      const zone = [...indexed.zones(page.pageIndex, "rubric")]
        .sort((left, right) =>
          readingOrder(toVisible(page, left.rect), toVisible(page, right.rect)),
        )
        .filter((candidate) =>
          placed.every((rect) => !blocks(toVisible(page, candidate.rect), rect)),
        )[
        avoid.some((placement) => placement.page === page.pageIndex)
          ? 0
          : (options.signerIndex ?? 0)
      ];
      if (zone !== undefined)
        return { placement: { page: page.pageIndex, rect: normalizeBox(zone.rect) } };
      if (!indexed.known(page.pageIndex))
        return { notice: { _tag: "textUnknown", page: page.pageIndex } };
      const area = safeArea(page, margin);
      const text = textObstacles(indexed, page);
      const cornerCandidates = corners.map((name) =>
        fitInside(cornerRect(area, name, width, height, offset), area),
      );
      const free = (candidate: Visible) => isFree(candidate, text, placed, 0);
      const clear = (candidate: Visible) => placed.every((rect) => !blocks(candidate, rect));
      const sweep = () => edgeSweep(area, width, height);
      const spot = cornerCandidates.find(free) ?? sweep().find(free);
      if (spot !== undefined)
        return { placement: { page: page.pageIndex, rect: fromVisible(page, spot) } };
      const crowded = cornerCandidates.find(clear) ?? sweep().find(clear);
      if (crowded === undefined) return { notice: { _tag: "noSpace", page: page.pageIndex } };
      const placement = { page: page.pageIndex, rect: fromVisible(page, crowded) };
      return { placement, notice: { _tag: "overContent", placement } };
    });
  return {
    placements: pages.flatMap(({ placement }) => (placement === undefined ? [] : [placement])),
    notices: pages.flatMap(({ notice }) => (notice === undefined ? [] : [notice])),
  };
};

export const rubricPlacementsFor = (
  context: PlacementContext,
  options: PlacementOptions & {
    readonly signaturePages: ReadonlyArray<number>;
    readonly signers: number;
    readonly size?: PlacementSize;
    readonly corners?: ReadonlyArray<PlacementCorner>;
    readonly avoid?: ReadonlyArray<SignaturePlacement>;
  },
): ReadonlyArray<RubricPlan> =>
  Arr.makeBy(Math.max(0, options.signers), (index) => index).reduce<ReadonlyArray<RubricPlan>>(
    (chosen, signerIndex) => [
      ...chosen,
      rubricPlacements(context, {
        ...options,
        signerIndex,
        avoid: [...(options.avoid ?? []), ...chosen.flatMap(({ placements }) => placements)],
      }),
    ],
    [],
  );
