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

export const PlacementRule = Schema.Struct({
  page: PageIndex,
  rect: PlacementBox,
  width: NonNegative,
});
export type PlacementRule = typeof PlacementRule.Type;

export const PlacementImage = Schema.Struct({ page: PageIndex, rect: PlacementBox });
export type PlacementImage = typeof PlacementImage.Type;

export const PlacementContext = Schema.Struct({
  pages: Schema.Array(PlacementPage),
  text: Schema.Array(PlacementTextItem),
  rules: Schema.Array(PlacementRule),
  images: Schema.Array(PlacementImage),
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

export const pageSize = (
  page: PlacementPage,
  options?: { readonly includeUserUnit?: boolean },
): PlacementSize => {
  const [x0, y0, x1, y1] = normalizeBox(page.cropBox);
  const unit = options?.includeUserUnit === true ? (page.userUnit ?? 1) : 1;
  return quarterTurns(page.rotate) % 180 === 0
    ? { width: (x1 - x0) * unit, height: (y1 - y0) * unit }
    : { width: (y1 - y0) * unit, height: (x1 - x0) * unit };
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
  inspection: Pick<PdfCoreInspection, "pages" | "text" | "graphics">,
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
  rules: inspection.graphics.flatMap(({ pageIndex, rulings }) =>
    Array.from({ length: Math.floor(rulings.length / 5) }, (_, index) => index * 5).flatMap(
      (at) => {
        const width = rulings[at + 4] ?? 0;
        return Number.isFinite(width)
          ? [
              {
                page: pageIndex,
                rect: [
                  rulings[at] ?? 0,
                  rulings[at + 1] ?? 0,
                  rulings[at + 2] ?? 0,
                  rulings[at + 3] ?? 0,
                ],
                width,
              },
            ]
          : [];
      },
    ),
  ),
  images: inspection.graphics.flatMap(({ pageIndex, images }) =>
    Array.from({ length: Math.floor(images.length / 4) }, (_, index) => ({
      page: pageIndex,
      rect: [
        images[index * 4] ?? 0,
        images[index * 4 + 1] ?? 0,
        images[index * 4 + 2] ?? 0,
        images[index * 4 + 3] ?? 0,
      ],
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
    rules: [...base.rules, ...next.rules.filter((rule) => added.has(rule.page))],
    images: [...base.images, ...next.images.filter((image) => added.has(image.page))],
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
  const images = Arr.groupBy(context.images, (image) => String(image.page));
  const rules = Arr.groupBy(context.rules, (rule) => String(rule.page));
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
    images: (page: number): ReadonlyArray<PlacementImage> => images[String(page)] ?? [],
    rules: (page: number): ReadonlyArray<PlacementRule> => rules[String(page)] ?? [],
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
      ...indexed.images(page.pageIndex).map((image) => toVisible(page, image.rect)),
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
  const { width: pageWidth } = pageSize(page);
  const body = text.rects.filter((rect) => rect[2] - rect[0] < pageWidth * 0.95);
  const left = Math.max(area[0], Math.min(...body.map((rect) => rect[0])));
  const right = Math.min(area[2], Math.max(...body.map((rect) => rect[2])));
  const top = Math.min(...body.map((rect) => rect[1]));
  const bottom =
    Number.isFinite(top) && top > area[1] ? Math.min(area[3], pageHeight - top) : area[3];
  const columns = [
    ...(right - left >= width ? [right - width, (left + right - width) / 2, left] : []),
    area[2] - width,
    (area[0] + area[2] - width) / 2,
    area[0],
  ];
  for (let y = start; y + height <= bottom + 1e-9; y += scanStep) {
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
    readonly corner?: PlacementCorner;
    readonly anchors?: ReadonlyArray<PlacementAnchor>;
  },
): Option.Option<PlacementSuggestion> => {
  const { width, height } = options.size;
  const margin = options.safeMargin ?? defaultSafeMargin;
  const avoid = options.avoid ?? [];
  const indexed = indexContext(context);
  if (options.corner !== undefined) {
    const page = context.pages.at(-1);
    if (page === undefined || !indexed.known(page.pageIndex)) return Option.none();
    const bounds = pageSize(page);
    if (width + 2 * margin > bounds.width || height + 2 * margin > bounds.height)
      return Option.none();
    const area = visible(margin, margin, bounds.width - margin, bounds.height - margin);
    const text = textObstacles(indexed, page);
    const placed = placedObstacles(indexed.fields(page.pageIndex), page, avoid);
    for (const corner of new Set([options.corner, ...PlacementCorner.literals])) {
      const candidate = cornerRect(area, corner, width, height, 0);
      if (isFree(candidate, text, placed, 0))
        return Option.some({
          _tag: "freeSpace",
          placement: { page: page.pageIndex, rect: fromVisible(page, candidate) },
        });
    }
  }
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

type RubricOptions = PlacementOptions & {
  readonly signaturePages: ReadonlyArray<number>;
  readonly size?: PlacementSize;
  readonly signerIndex?: number;
  readonly corners?: ReadonlyArray<PlacementCorner>;
  readonly overrides?: ReadonlyArray<SignaturePlacement>;
  readonly avoid?: ReadonlyArray<SignaturePlacement>;
};

export const rubricPlacements = (context: PlacementContext, options: RubricOptions): RubricPlan =>
  rubricPlan(indexContext(context), options);

const rubricPlan = (indexed: IndexedContext, options: RubricOptions): RubricPlan => {
  const { context } = indexed;
  const { width, height } = options.size ?? defaultRubricSize;
  const margin = options.safeMargin ?? defaultSafeMargin;
  const offset = (options.signerIndex ?? 0) * (width + anchorGap);
  const corners = options.corners ?? ["bottomRight", "topRight", "bottomLeft", "topLeft"];
  const avoidByPage = Arr.groupBy(options.avoid ?? [], (placement) => String(placement.page));
  const signaturePages = new Set(options.signaturePages);
  const pages = context.pages
    .filter((page) => !signaturePages.has(page.pageIndex))
    .map((page): { readonly placement?: SignaturePlacement; readonly notice?: RubricNotice } => {
      const override = options.overrides?.find((placement) => placement.page === page.pageIndex);
      if (override !== undefined) return { placement: clampPlacement(page, override, options) };
      const avoid = avoidByPage[String(page.pageIndex)] ?? [];
      const placed = placedObstacles(indexed.fields(page.pageIndex), page, avoid);
      const zone = [...indexed.zones(page.pageIndex, "rubric")]
        .sort((left, right) =>
          readingOrder(toVisible(page, left.rect), toVisible(page, right.rect)),
        )
        .filter((candidate) =>
          placed.every((rect) => !blocks(toVisible(page, candidate.rect), rect)),
        )[avoid.length > 0 ? 0 : (options.signerIndex ?? 0)];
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

type RubricSignersOptions = PlacementOptions & {
  readonly signaturePages: ReadonlyArray<number>;
  readonly signers: number;
  readonly size?: PlacementSize;
  readonly corners?: ReadonlyArray<PlacementCorner>;
  readonly avoid?: ReadonlyArray<SignaturePlacement>;
};

export const rubricPlacementsFor = (
  context: PlacementContext,
  options: RubricSignersOptions,
): ReadonlyArray<RubricPlan> => signerRubricPlans(indexContext(context), options);

const signerRubricPlans = (
  indexed: IndexedContext,
  options: RubricSignersOptions,
): ReadonlyArray<RubricPlan> =>
  Arr.makeBy(Math.max(0, options.signers), (index) => index).reduce<ReadonlyArray<RubricPlan>>(
    (chosen, signerIndex) => [
      ...chosen,
      rubricPlan(indexed, {
        ...options,
        signerIndex,
        avoid: [...(options.avoid ?? []), ...chosen.flatMap(({ placements }) => placements)],
      }),
    ],
    [],
  );

const SignerIndex = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const Confidence = Schema.Finite.check(
  Schema.isGreaterThanOrEqualTo(0),
  Schema.isLessThanOrEqualTo(1),
);

export const AutoPlaceSigner = Schema.Struct({
  name: Schema.optional(Schema.String.check(Schema.isMaxLength(512))),
  document: Schema.optional(Schema.String.check(Schema.isMaxLength(64))),
  role: Schema.optional(Schema.String.check(Schema.isMaxLength(256))),
});
export type AutoPlaceSigner = typeof AutoPlaceSigner.Type;

export const AutoPlaceOptionsSchema = Schema.Struct({
  size: Schema.optional(PlacementSize),
  rubrics: Schema.optional(Schema.Boolean),
  rubricSize: Schema.optional(PlacementSize),
  safeMargin: Schema.optional(NonNegative),
});
export type AutoPlaceOptions = typeof AutoPlaceOptionsSchema.Type;

export const AutoPlaceSource = Schema.Literals([
  "field",
  "zone",
  "line",
  "cell",
  "label",
  "freeSpace",
]);
export type AutoPlaceSource = typeof AutoPlaceSource.Type;

export const AutoPlaceReason = Schema.Literals([
  "documentMatch",
  "nameMatch",
  "roleMatch",
  "documentOrder",
  "freeSpace",
]);
export type AutoPlaceReason = typeof AutoPlaceReason.Type;

export const AutoPlacement = Schema.Struct({
  signer: SignerIndex,
  placement: SignaturePlacement,
  source: AutoPlaceSource,
  reason: AutoPlaceReason,
  confidence: Confidence,
  line: Schema.optional(PlacementBox),
  field: Schema.optional(Schema.String),
  rubrics: Schema.Array(SignaturePlacement),
});
export type AutoPlacement = typeof AutoPlacement.Type;

export const AutoPlaceWarning = Schema.Union([
  Schema.TaggedStruct("textUnknown", { pages: Schema.Array(PageIndex) }),
  Schema.TaggedStruct("scannedPage", { page: PageIndex }),
  Schema.TaggedStruct("noSignaturePlace", {}),
  Schema.TaggedStruct("signerUnmatched", { signer: SignerIndex }),
  Schema.TaggedStruct("ambiguousSigner", { signer: SignerIndex }),
  Schema.TaggedStruct("noSpace", { signer: SignerIndex }),
  Schema.TaggedStruct("lowConfidence", { signer: SignerIndex, confidence: Confidence }),
  Schema.TaggedStruct("rubric", { signer: SignerIndex, notice: RubricNotice }),
]);
export type AutoPlaceWarning = typeof AutoPlaceWarning.Type;

export const AutoPlan = Schema.Struct({
  placements: Schema.Array(AutoPlacement),
  warnings: Schema.Array(AutoPlaceWarning),
});
export type AutoPlan = typeof AutoPlan.Type;

export const SignerMatch = Schema.Struct({
  kind: Schema.Literals(["document", "name", "role", "none"]),
  score: Confidence,
});
export type SignerMatch = typeof SignerMatch.Type;

const nameStopwords = new Set(["de", "da", "do", "das", "dos", "e", "d"]);

const tokensOf = (value: string) =>
  fold(value)
    .replaceAll(/[^\p{L}\p{N}\s]/gu, " ")
    .split(" ")
    .filter((token) => token.length > 0);

const nameTokens = (value: string) =>
  tokensOf(value).filter((token) => !nameStopwords.has(token) && !/\d/u.test(token));

const roleStem = (word: string) =>
  word.length > 4 && (word.endsWith("a") || word.endsWith("o")) ? word.slice(0, -1) : word;

const documentPattern = /[\d*][\d*.\-/\s]{9,22}[\d*]/gu;

const documentCandidates = (caption: string) =>
  [...caption.matchAll(documentPattern)]
    .map((match) => match[0].replaceAll(/[^\d*]/gu, ""))
    .filter((value) => value.length === 11 || value.length === 14);

const documentScore = (document: string, caption: string) => {
  const digits = document.replaceAll(/\D/gu, "");
  if (digits.length !== 11 && digits.length !== 14) return 0;
  return documentCandidates(caption).reduce((best, candidate) => {
    if (candidate.length !== digits.length) return best;
    const chars = candidate.split("");
    const visibleDigits = chars.filter((char) => char !== "*").length;
    const equal = chars.every((char, index) => char === "*" || char === digits[index]);
    if (!equal || visibleDigits < 5) return best;
    return Math.max(best, visibleDigits === digits.length ? 1 : 0.92);
  }, 0);
};

const nameScore = (name: string, caption: string) => {
  const wanted = nameTokens(name);
  if (wanted.length === 0) return 0;
  const present = new Set(nameTokens(caption));
  const found = wanted.filter((token) => present.has(token));
  const first = wanted[0] ?? "";
  const last = wanted.at(-1) ?? "";
  if (found.length === wanted.length) return wanted.length === 1 ? 0.6 : 0.9;
  if (wanted.length >= 2 && present.has(first) && present.has(last)) return 0.8;
  if (found.length >= 2 && present.has(first)) return 0.7;
  return 0;
};

const roleScore = (role: string, caption: string) => {
  const wanted = tokensOf(role)
    .filter((token) => !nameStopwords.has(token))
    .map(roleStem);
  if (wanted.length === 0) return 0;
  const present = new Set(tokensOf(caption).map(roleStem));
  return wanted.every((token) => present.has(token)) ? 0.75 : 0;
};

export const signerCaptionMatch = (signer: AutoPlaceSigner, caption: string): SignerMatch => {
  const document = signer.document === undefined ? 0 : documentScore(signer.document, caption);
  const name = signer.name === undefined ? 0 : nameScore(signer.name, caption);
  const role = signer.role === undefined ? 0 : roleScore(signer.role, caption);
  if (document > 0) return { kind: "document", score: Math.min(1, document) };
  if (name > 0) return { kind: "name", score: Math.min(1, name + (role > 0 ? 0.05 : 0)) };
  if (role > 0) return { kind: "role", score: role };
  return { kind: "none", score: 0 };
};

type Word = { readonly rect: Visible; readonly text: string; readonly folded: string };
type Segment = { readonly x0: number; readonly x1: number; readonly y: number };

type Slot = {
  readonly source: AutoPlaceSource;
  readonly page: PlacementPage;
  readonly region: Visible;
  readonly line?: Visible;
  readonly field?: string;
  readonly caption: string;
  readonly plausibility: number;
};

const minSegment = 60;
const minRegion = 20;
const axisTolerance = 1.5;
const captionReach = 44;
const captionGap = 16;
const inlineReach = 36;

const signatureWord = /\b(?:assinatura|assinado|assinante|signatario|signature|rubrica|visto)\b/u;
const rolePattern =
  /\b(?:contratante|contratad[ao]|testemunha|representante|procurador[a]?|pregoeir[ao]|equipe de apoio|fiscal|gestor[a]?|locador[a]?|locatari[ao]|comprador[a]?|vendedor[a]?|outorgante|outorgad[ao]|presidente|secretari[ao]|diretor[a]?|socio|responsavel|declarante|requerente|licitante|cedente|cessionari[ao]|fiador[a]?|avalista|interveniente|membro|prefeit[ao]|empresa)\b/u;
const datePattern =
  /(?:\b(?:local|data)\b|\bde (?:20\d\d|19\d\d)\b|\b(?:janeiro|fevereiro|marco|abril|maio|junho|julho|agosto|setembro|outubro|novembro|dezembro)\b|\d{1,2}\/\d{1,2}\/\d{2,4}|_{2,}\s*\/|\bde\s*_{2,})/u;
const formLabel = /:\s*$/u;

const hasDocument = (caption: string) => documentCandidates(caption).length > 0;

const nameLike = (text: string) => {
  const words = text.trim().split(/\s+/u);
  return (
    words.length >= 2 &&
    words.length <= 9 &&
    !/\d/u.test(text) &&
    words.every((word) => /^\p{Lu}/u.test(word) || nameStopwords.has(fold(word)))
  );
};

const pageWords = (indexed: IndexedContext, page: PlacementPage): ReadonlyArray<Word> =>
  indexed
    .text(page.pageIndex)
    .filter((item) => !blankPattern.test(item.text))
    .map((item) => ({
      rect: toVisible(page, item.rect),
      text: item.text,
      folded: fold(item.text),
    }));

const underscoreSegments = (
  indexed: IndexedContext,
  page: PlacementPage,
): ReadonlyArray<Segment & { readonly prefix: string; readonly suffix: string }> =>
  indexed.text(page.pageIndex).flatMap((item) =>
    (item.text.includes("_____") ? [...item.text.matchAll(/_{5,}/gu)] : []).map((match) => {
      const rect = sliceVisible(
        toVisible(page, item.rect),
        Math.max(item.text.length, 1),
        match.index,
        match.index + match[0].length,
      );
      return {
        x0: rect[0],
        x1: rect[2],
        y: rect[3] - (rect[3] - rect[1]) * 0.15,
        prefix: item.text.slice(0, match.index),
        suffix: item.text.slice(match.index + match[0].length),
      };
    }),
  );

const pathSegments = (
  indexed: IndexedContext,
  page: PlacementPage,
): { readonly horizontal: ReadonlyArray<Segment>; readonly vertical: ReadonlyArray<Visible> } => {
  const rules = indexed.rules(page.pageIndex).map((rule) => toVisible(page, rule.rect));
  const horizontal = rules
    .filter((rect) => rect[3] - rect[1] <= axisTolerance + 2 && rect[2] - rect[0] >= minSegment / 2)
    .map((rect) => ({ x0: rect[0], x1: rect[2], y: (rect[1] + rect[3]) / 2 }))
    .sort((left, right) => left.y - right.y || left.x0 - right.x0);
  const merged = horizontal.reduce<Array<Segment>>((out, segment) => {
    const index = out.findIndex(
      (other) =>
        Math.abs(other.y - segment.y) <= 2.5 &&
        segment.x0 <= other.x1 + 1 &&
        segment.x1 >= other.x0 - 1,
    );
    const other = out[index];
    if (other === undefined) out.push(segment);
    else
      out[index] = {
        x0: Math.min(other.x0, segment.x0),
        x1: Math.max(other.x1, segment.x1),
        y: Math.min(other.y, segment.y),
      };
    return out;
  }, []);
  const vertical = rules.filter(
    (rect) => rect[2] - rect[0] <= axisTolerance + 2 && rect[3] - rect[1] >= 6,
  );
  return { horizontal: merged, vertical };
};

const overlapsX = (rect: Visible, x0: number, x1: number, inset = 2) =>
  rect[2] > x0 + inset && rect[0] < x1 - inset;

const ceilingAbove = (
  words: ReadonlyArray<Word>,
  horizontal: ReadonlyArray<Segment>,
  segment: Segment,
  top: number,
) => {
  const span = segment.x1 - segment.x0;
  const fromWords = words
    .filter((word) => overlapsX(word.rect, segment.x0, segment.x1) && word.rect[3] <= segment.y + 1)
    .filter((word) => (word.rect[1] + word.rect[3]) / 2 < segment.y - 2)
    .reduce((ceiling, word) => Math.max(ceiling, word.rect[3]), top);
  return horizontal
    .filter(
      (other) =>
        other.y < segment.y - 2 &&
        Math.min(other.x1, segment.x1) - Math.max(other.x0, segment.x0) >= span * 0.5,
    )
    .reduce((ceiling, other) => Math.max(ceiling, other.y), fromWords);
};

const captionBelow = (words: ReadonlyArray<Word>, segment: Segment, floor: number) => {
  const center = (segment.x0 + segment.x1) / 2;
  const half = (segment.x1 - segment.x0) / 2 + 24;
  const below = words
    .filter((word) => {
      const middle = (word.rect[0] + word.rect[2]) / 2;
      return (
        word.rect[1] >= segment.y - 3 &&
        word.rect[1] <= Math.min(segment.y + captionReach * 2, floor) &&
        Math.abs(middle - center) <= half
      );
    })
    .sort((left, right) => left.rect[1] - right.rect[1]);
  const kept = below.reduce<{ readonly bottom: number; readonly items: ReadonlyArray<Word> }>(
    (state, word) =>
      word.rect[1] - state.bottom > captionGap
        ? state
        : { bottom: Math.max(state.bottom, word.rect[3]), items: [...state.items, word] },
    { bottom: segment.y, items: [] },
  );
  return kept.items.filter((word) => word.rect[1] - segment.y <= captionReach * 2);
};

const sameRow = (words: ReadonlyArray<Word>, segment: Segment) =>
  words.filter((word) => {
    const middle = (word.rect[1] + word.rect[3]) / 2;
    const nearX =
      (word.rect[2] <= segment.x0 + 2 && segment.x0 - word.rect[2] <= inlineReach) ||
      (word.rect[0] >= segment.x1 - 2 && word.rect[0] - segment.x1 <= inlineReach);
    return nearX && middle >= segment.y - 14 && middle <= segment.y + 3;
  });

const segmentSlots = (
  context: PlacementContext,
  indexed: IndexedContext,
  page: PlacementPage,
  margin: number,
  anchors: ReadonlyArray<PlacementAnchor>,
): ReadonlyArray<Slot> => {
  const words = pageWords(indexed, page);
  const { width: pageWidth } = pageSize(page);
  const area = safeArea(page, margin * 0.5);
  const { horizontal, vertical } = pathSegments(indexed, page);
  const crossing = (segment: Segment) =>
    vertical.filter(
      (rect) =>
        rect[0] > segment.x0 - 3 &&
        rect[2] < segment.x1 + 3 &&
        rect[1] <= segment.y + 3 &&
        rect[3] >= segment.y - 3,
    );
  const fromPaths = horizontal.flatMap((segment): ReadonlyArray<Slot> => {
    const walls = crossing(segment);
    const upward = walls.filter((rect) => rect[1] < segment.y - 6);
    if (walls.length >= 2) {
      const xs = [
        ...new Set([segment.x0, ...upward.map((rect) => (rect[0] + rect[2]) / 2), segment.x1]),
      ].sort((left, right) => left - right);
      return xs.slice(1).flatMap((x1, index): ReadonlyArray<Slot> => {
        const x0 = xs[index] ?? segment.x0;
        if (x1 - x0 < minSegment) return [];
        const bounded =
          upward.some((rect) => Math.abs((rect[0] + rect[2]) / 2 - x0) <= 3) &&
          upward.some((rect) => Math.abs((rect[0] + rect[2]) / 2 - x1) <= 3);
        if (!bounded) return [];
        const cell = { x0, x1, y: segment.y };
        const ceiling = ceilingAbove(words, horizontal, cell, area[1]);
        if (cell.y - ceiling < minRegion) return [];
        const row = words.filter(
          (word) =>
            overlapsX(word.rect, segment.x0, segment.x1, 0) &&
            (word.rect[1] + word.rect[3]) / 2 > ceiling &&
            (word.rect[1] + word.rect[3]) / 2 < cell.y,
        );
        const column = words.some(
          (word) =>
            overlapsX(word.rect, x0, x1) &&
            word.rect[3] <= ceiling + 1 &&
            signatureWord.test(word.folded),
        );
        const caption = row.map((word) => word.text).join(" ");
        const folded = fold(caption);
        if (!column && !hasDocument(caption) && !rolePattern.test(folded)) return [];
        return [
          {
            source: "cell",
            page,
            region: visible(x0 + 2, ceiling + 2, x1 - 2, cell.y - 1),
            line: visible(x0, cell.y - 0.5, x1, cell.y + 0.5),
            caption,
            plausibility: 0.55 + (column ? 0.25 : 0) + (hasDocument(caption) ? 0.1 : 0),
          },
        ];
      });
    }
    return lineSlot(words, horizontal, segment, page, area, pageWidth, "", "");
  });
  const fromText = underscoreSegments(indexed, page).flatMap((segment) =>
    lineSlot(
      words,
      horizontal,
      segment,
      page,
      area,
      pageWidth,
      segment.prefix,
      segment.suffix,
      true,
    ),
  );
  const merged = [...fromPaths, ...fromText].reduce<Array<Slot>>((out, slot) => {
    const twin = out.findIndex(
      (other) =>
        other.line !== undefined &&
        slot.line !== undefined &&
        Math.abs(other.line[3] - slot.line[3]) <= 6 &&
        Math.min(other.line[2], slot.line[2]) - Math.max(other.line[0], slot.line[0]) >
          0.5 * Math.min(other.line[2] - other.line[0], slot.line[2] - slot.line[0]),
    );
    const other = out[twin];
    if (other === undefined) out.push(slot);
    else if (slot.plausibility > other.plausibility) out[twin] = slot;
    return out;
  }, []);
  const labels = anchors
    .filter((anchor) => anchor.page === page.pageIndex && anchor.kind === "label")
    .flatMap((anchor): ReadonlyArray<Slot> => {
      const rect = toVisible(page, anchor.rect);
      const near = merged.some(
        (slot) =>
          slot.line !== undefined &&
          Math.abs(slot.line[1] - rect[3]) <= 60 &&
          slot.line[0] - rect[2] <= 120 &&
          rect[0] - slot.line[2] <= 120,
      );
      if (near) return [];
      const free = visible(rect[2] + anchorGap, rect[1] - 40, area[2], rect[3] + 4);
      return [
        {
          source: "label",
          page,
          region: free,
          caption: anchor.text,
          plausibility: 0.45,
        },
      ];
    });
  return [...merged, ...labels];
};

const lineSlot = (
  words: ReadonlyArray<Word>,
  horizontal: ReadonlyArray<Segment>,
  segment: Segment,
  page: PlacementPage,
  area: Visible,
  pageWidth: number,
  prefix: string,
  suffix: string,
  typed = false,
): ReadonlyArray<Slot> => {
  const length = segment.x1 - segment.x0;
  if (length < minSegment || segment.y < area[1] || segment.y > area[3]) return [];
  const row = sameRow(words, segment);
  const inline = [prefix, ...row.map((word) => word.text), suffix].join(" ");
  const inlineFolded = fold(inline);
  if (datePattern.test(inlineFolded)) return [];
  const labelled = signatureWord.test(inlineFolded);
  const roleInline = rolePattern.test(inlineFolded);
  const inlineText = /\p{L}/u.test(inline);
  if (inlineText && !labelled && !roleInline) return [];
  if (inlineText && !labelled && formLabel.test(prefix.trim()) && !roleInline) return [];
  const ceiling = ceilingAbove(words, horizontal, segment, area[1]);
  if (segment.y - ceiling < minRegion) return [];
  const floor = horizontal
    .filter(
      (other) =>
        other.y > segment.y + 4 &&
        overlapsX(visible(other.x0, 0, other.x1, 0), segment.x0, segment.x1),
    )
    .reduce((bottom, other) => Math.min(bottom, other.y), area[3] + 40);
  const below = captionBelow(words, segment, floor);
  const caption = [inline, ...below.map((word) => word.text)].join(" ").trim();
  const folded = fold(caption);
  if (
    below.some((word) => datePattern.test(word.folded) && !rolePattern.test(word.folded)) &&
    !hasDocument(caption)
  )
    return [];
  const above = words.some(
    (word) =>
      overlapsX(word.rect, segment.x0 - 40, segment.x1 + 40) &&
      word.rect[3] <= segment.y &&
      segment.y - word.rect[3] <= 60 &&
      signatureWord.test(word.folded),
  );
  const plausibility =
    0.35 +
    (hasDocument(caption) ? 0.25 : 0) +
    (rolePattern.test(folded) ? 0.2 : 0) +
    (below.some((word) => nameLike(word.text)) ? 0.12 : 0) +
    (labelled || above ? 0.2 : 0) +
    (typed ? 0.05 : 0) -
    (length > pageWidth * 0.62 ? 0.35 : 0) -
    (below.length === 0 && !labelled && !above ? 0.15 : 0);
  return [
    {
      source: "line",
      page,
      region: visible(
        segment.x0,
        Math.max(ceiling + 2, segment.y - 140),
        segment.x1,
        Math.min(
          segment.y - 0.5,
          ...below
            .filter((word) => overlapsX(word.rect, segment.x0, segment.x1, 0))
            .map((word) => word.rect[1] - 0.5),
        ),
      ),
      line: visible(segment.x0, segment.y - 0.5, segment.x1, segment.y + 0.5),
      caption,
      plausibility: Math.max(0, Math.min(0.95, plausibility)),
    },
  ];
};

const fitStamp = (
  region: Visible,
  size: PlacementSize,
  bottomAligned: boolean,
): Option.Option<Visible> => {
  const roomWidth = region[2] - region[0];
  const roomHeight = region[3] - region[1];
  const aspect = size.width / size.height;
  const width = Math.min(size.width, roomWidth, roomHeight * aspect);
  const height = width / aspect;
  if (width < 56 || height < 16) return Option.none();
  const x0 = (region[0] + region[2]) / 2 - width / 2;
  const y1 = bottomAligned ? region[3] : (region[1] + region[3]) / 2 + height / 2;
  return Option.some(visible(x0, y1 - height, x0 + width, y1));
};

const slotPlacement = (slot: Slot, size: PlacementSize): Option.Option<Visible> =>
  Match.value(slot.source).pipe(
    Match.when("field", () => Option.some(slot.region)),
    Match.when("zone", () => Option.some(slot.region)),
    Match.when("label", () => fitStamp(slot.region, size, false)),
    Match.when("cell", () => fitStamp(slot.region, size, false)),
    Match.orElse(() => fitStamp(slot.region, size, true)),
  );

const rowOrder = (left: Slot, right: Slot) => {
  if (left.page.pageIndex !== right.page.pageIndex)
    return left.page.pageIndex - right.page.pageIndex;
  const leftY = left.line?.[1] ?? left.region[3];
  const rightY = right.line?.[1] ?? right.region[3];
  return Math.abs(leftY - rightY) > 24 ? leftY - rightY : left.region[0] - right.region[0];
};

const minPlausibility = 0.3;

const fieldSlots = (context: PlacementContext): ReadonlyArray<Slot> =>
  context.zones.flatMap((zone): ReadonlyArray<Slot> => {
    if (zone.kind !== "signature") return [];
    const page = pageOf(context, zone.page);
    if (page === undefined) return [];
    const field = context.fields.find(
      (candidate) =>
        candidate.page === zone.page &&
        !candidate.signed &&
        candidate.name === zone.name &&
        candidate.rect.every((value, index) => value === zone.rect[index]),
    );
    const region = toVisible(page, zone.rect);
    const caption = [
      zone.name ?? "",
      ...context.text
        .filter((item) => item.page === zone.page)
        .map((item) => ({ item, rect: toVisible(page, item.rect) }))
        .filter(({ rect }) => {
          const middle = (rect[1] + rect[3]) / 2;
          const row = middle >= region[1] - 2 && middle <= region[3] + 2;
          const below =
            overlapsX(rect, region[0] - 24, region[2] + 24, 0) &&
            rect[1] >= region[3] - 2 &&
            rect[1] - region[3] <= captionReach;
          return row || below;
        })
        .map(({ item }) => item.text),
    ].join(" ");
    return [
      field === undefined
        ? { source: "zone", page, region, caption, plausibility: 0.9 }
        : { source: "field", page, region, field: field.name, caption, plausibility: 1 },
    ];
  });

const scanned = (context: PlacementContext, indexed: IndexedContext, page: PlacementPage) => {
  if (!indexed.known(page.pageIndex) || indexed.text(page.pageIndex).length > 0) return false;
  const { width, height } = pageSize(page);
  const covered = context.images
    .filter((image) => image.page === page.pageIndex)
    .reduce((sum, image) => {
      const rect = toVisible(page, image.rect);
      return sum + Math.max(0, rect[2] - rect[0]) * Math.max(0, rect[3] - rect[1]);
    }, 0);
  return covered >= width * height * 0.25;
};

export const autoPlace = (
  context: PlacementContext,
  signers: ReadonlyArray<AutoPlaceSigner>,
  options: AutoPlaceOptions = {},
): AutoPlan => {
  const size = options.size ?? stampSize("full");
  const margin = options.safeMargin ?? defaultSafeMargin;
  const indexed = indexContext(context);
  const unknown = context.pages
    .map((page) => page.pageIndex)
    .filter((page) => !indexed.known(page));
  const scannedPages = context.pages.filter((page) => scanned(context, indexed, page));
  const fields = fieldSlots(context);
  const anchors = anchorsOf(indexed);
  const lines = context.pages
    .filter((page) => indexed.known(page.pageIndex))
    .flatMap((page) => {
      const upright = segmentSlots(context, indexed, page, margin, anchors).filter(
        (slot) => slot.plausibility >= minPlausibility,
      );
      if (quarterTurns(page.rotate) === 0) return upright;
      const unrotated = segmentSlots(
        context,
        indexed,
        { ...page, rotate: 0 },
        margin,
        anchors,
      ).filter((slot) => slot.plausibility >= minPlausibility);
      const weight = (found: ReadonlyArray<Slot>) =>
        found.reduce((sum, slot) => sum + slot.plausibility, 0);
      return weight(unrotated) > weight(upright) ? unrotated : upright;
    })
    .filter(
      (slot) =>
        !fields.some(
          (field) =>
            field.page.pageIndex === slot.page.pageIndex &&
            overlapArea(inflate(field.region, 12), slot.region) > overlapTolerance,
        ),
    );
  const slots = [...[...fields].sort(rowOrder), ...[...lines].sort(rowOrder)];
  const matches = signers.map((signer) =>
    slots.map((slot) => signerCaptionMatch(signer, slot.caption)),
  );
  const pairs = matches
    .flatMap((row, signer) =>
      row.flatMap((match, slot) => (match.score >= 0.5 ? [{ signer, slot, match }] : [])),
    )
    .sort(
      (left, right) =>
        right.match.score - left.match.score ||
        (slots[right.slot]?.plausibility ?? 0) - (slots[left.slot]?.plausibility ?? 0) ||
        left.slot - right.slot,
    );
  const bySigner = new Map<number, { readonly slot: number; readonly match: SignerMatch }>();
  const takenSlots = new Set<number>();
  const assignPairs = (allowed: (slot: number) => boolean) => {
    for (const pair of pairs) {
      if (!allowed(pair.slot) || bySigner.has(pair.signer) || takenSlots.has(pair.slot)) continue;
      bySigner.set(pair.signer, { slot: pair.slot, match: pair.match });
      takenSlots.add(pair.slot);
    }
  };
  const isField = (slot: number) => slot < fields.length;
  const warnings: Array<AutoPlaceWarning> = [];
  assignPairs(isField);
  signers.forEach((signer, index) => {
    if (bySigner.has(index)) return;
    const next = slots.findIndex((_, slot) => isField(slot) && !takenSlots.has(slot));
    if (next < 0) return;
    bySigner.set(index, { slot: next, match: { kind: "none", score: 0 } });
    takenSlots.add(next);
    if (signer.name !== undefined || signer.document !== undefined || signer.role !== undefined)
      warnings.push({ _tag: "signerUnmatched", signer: index });
  });
  assignPairs(() => true);
  if (unknown.length > 0) warnings.push({ _tag: "textUnknown", pages: unknown });
  scannedPages.forEach((page) => warnings.push({ _tag: "scannedPage", page: page.pageIndex }));
  if (slots.length === 0 && signers.length > 0) warnings.push({ _tag: "noSignaturePlace" });
  signers.forEach((signer, index) => {
    const chosen = bySigner.get(index);
    if (chosen === undefined || chosen.match.kind === "none") return;
    const rivals = (matches[index] ?? []).filter(
      (match, slot) =>
        slot !== chosen.slot &&
        !takenSlots.has(slot) &&
        match.kind === chosen.match.kind &&
        chosen.match.score - match.score < 0.05,
    );
    if (rivals.length > 0 && chosen.match.kind !== "role")
      warnings.push({ _tag: "ambiguousSigner", signer: index });
  });
  const described = (signer: AutoPlaceSigner) =>
    signer.name !== undefined || signer.document !== undefined || signer.role !== undefined;
  const ordered = slots
    .map((_, index) => index)
    .filter(
      (index) =>
        (slots[index]?.plausibility ?? 0) >= 0.45 || (slots[index]?.source ?? "line") === "field",
    );
  const fallbackOrder = [
    ...ordered,
    ...slots.map((_, index) => index).filter((index) => !ordered.includes(index)),
  ];
  const placed: Array<AutoPlacement> = [];
  const avoid: Array<SignaturePlacement> = [];
  const place = (
    signer: number,
    slot: Slot,
    reason: AutoPlaceReason,
    confidence: number,
  ): boolean => {
    const rect = slotPlacement(slot, size);
    if (Option.isNone(rect)) return false;
    const occupied = [
      ...avoid.filter((other) => other.page === slot.page.pageIndex),
      ...context.fields.filter((field) => field.signed && field.page === slot.page.pageIndex),
    ].some((other) => blocks(rect.value, toVisible(slot.page, other.rect)));
    if (occupied) return false;
    const placement = { page: slot.page.pageIndex, rect: fromVisible(slot.page, rect.value) };
    placed.push({
      signer,
      placement,
      source: slot.source,
      reason,
      confidence: Math.max(0, Math.min(1, confidence)),
      ...(slot.line === undefined ? {} : { line: fromVisible(slot.page, slot.line) }),
      ...(slot.field === undefined ? {} : { field: slot.field }),
      rubrics: [],
    });
    avoid.push(placement);
    return true;
  };
  const baseConfidence = (slot: Slot) =>
    slot.source === "field" ? 0.97 : slot.source === "zone" ? 0.93 : 0.4 + slot.plausibility * 0.45;
  signers.forEach((_, signer) => {
    const chosen = bySigner.get(signer);
    const slot = chosen === undefined ? undefined : slots[chosen.slot];
    if (chosen === undefined || slot === undefined) return;
    const reason: AutoPlaceReason = Match.value(chosen.match.kind).pipe(
      Match.when("document", (): AutoPlaceReason => "documentMatch"),
      Match.when("name", (): AutoPlaceReason => "nameMatch"),
      Match.when("role", (): AutoPlaceReason => "roleMatch"),
      Match.orElse((): AutoPlaceReason => "documentOrder"),
    );
    const confidence = Math.max(baseConfidence(slot), 0.55 + chosen.match.score * 0.4);
    if (!place(signer, slot, reason, confidence)) {
      takenSlots.delete(chosen.slot);
      bySigner.delete(signer);
    }
  });
  const anyMatched = bySigner.size > 0;
  signers.forEach((signer, index) => {
    if (bySigner.has(index)) return;
    const candidates = fallbackOrder.filter(
      (slotIndex) =>
        !signers.some(
          (other, otherIndex) =>
            otherIndex !== index &&
            !bySigner.has(otherIndex) &&
            (matches[otherIndex]?.[slotIndex]?.score ?? 0) >= 0.5,
        ),
    );
    if (described(signer)) warnings.push({ _tag: "signerUnmatched", signer: index });
    for (const slotIndex of candidates) {
      const slot = slots[slotIndex];
      if (slot === undefined || takenSlots.has(slotIndex)) continue;
      const confidence =
        baseConfidence(slot) * (described(signer) ? 0.7 : 1) * (anyMatched ? 0.9 : 1) -
        (slots.length > signers.length && slot.source !== "field" ? 0.08 : 0);
      if (place(index, slot, "documentOrder", confidence)) {
        takenSlots.add(slotIndex);
        return;
      }
    }
    const last = context.pages.at(-1);
    const fallback =
      last === undefined || !indexed.known(last.pageIndex)
        ? Option.none<SignaturePlacement>()
        : Arr.reduce([1, 0.8, 0.65], Option.none<SignaturePlacement>(), (found, scale) =>
            Option.isSome(found)
              ? found
              : Option.map(
                  freeSpace(indexed, last, size.width * scale, size.height * scale, margin, avoid),
                  (free) => ({ page: last.pageIndex, rect: fromVisible(last, free) }),
                ),
          );
    if (Option.isNone(fallback)) {
      warnings.push({ _tag: "noSpace", signer: index });
      return;
    }
    const lastPage = context.pages.at(-1);
    const onScan =
      lastPage !== undefined && scannedPages.some((page) => page.pageIndex === lastPage.pageIndex);
    placed.push({
      signer: index,
      placement: fallback.value,
      source: "freeSpace",
      reason: "freeSpace",
      confidence: onScan ? 0.5 : slots.length === 0 ? 0.62 : 0.45,
      rubrics: [],
    });
    avoid.push(fallback.value);
  });
  placed.forEach(({ signer, confidence }) => {
    if (confidence < 0.6) warnings.push({ _tag: "lowConfidence", signer, confidence });
  });
  const signaturePages = [...new Set(placed.map(({ placement }) => placement.page))];
  const rubricPlans =
    (options.rubrics ?? true) && context.pages.length > 1 && placed.length > 0
      ? signerRubricPlans(indexed, {
          signaturePages,
          signers: placed.length,
          avoid,
          safeMargin: margin,
          ...(options.rubricSize === undefined ? {} : { size: options.rubricSize }),
        })
      : [];
  const sortedPlacements = placed
    .map((entry, order) => {
      const plan = rubricPlans[order];
      plan?.notices.forEach((notice) =>
        warnings.push({ _tag: "rubric", signer: entry.signer, notice }),
      );
      return { ...entry, rubrics: plan?.placements ?? [] };
    })
    .sort((left, right) => left.signer - right.signer);
  return { placements: sortedPlacements, warnings };
};
