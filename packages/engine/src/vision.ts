import { Context, Match, Schema } from "effect";
import type { Effect } from "effect";

import { fromVisible, pageSize, PlacementBox, toVisible } from "./placement.js";
import type {
  PlacementContext,
  PlacementField,
  PlacementImage,
  PlacementPage,
  PlacementRule,
  PlacementZone,
} from "./placement.js";

const PageIndex = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const NonNegativeInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const PositiveInt = Schema.Int.check(Schema.isGreaterThan(0));
const UnitCoord = Schema.Finite.check(
  Schema.isGreaterThanOrEqualTo(0),
  Schema.isLessThanOrEqualTo(1),
);
const Confidence = Schema.Finite.check(
  Schema.isGreaterThanOrEqualTo(0),
  Schema.isLessThanOrEqualTo(1),
);
const PositiveFinite = Schema.Finite.check(Schema.isGreaterThan(0));

export const PageClassSchema = Schema.Literals([
  "digitalOk",
  "garbledEncoding",
  "scannedImage",
  "vectorText",
  "empty",
]);
export type PageClass = (typeof PageClassSchema)["Type"];

export const PageVerdictSchema = Schema.Struct({
  pageIndex: PageIndex,
  class: PageClassSchema,
  unmappedGlyphs: NonNegativeInt,
  textOps: NonNegativeInt,
  pathOps: NonNegativeInt,
  imageCoverage: UnitCoord,
  invisibleTextRatio: UnitCoord,
  reasons: Schema.Array(Schema.String),
});
export type PageVerdict = (typeof PageVerdictSchema)["Type"];

export const NormalizedBoxSchema = Schema.Tuple([UnitCoord, UnitCoord, UnitCoord, UnitCoord]);
export type NormalizedBox = (typeof NormalizedBoxSchema)["Type"];

export const PageOrientationSchema = Schema.Literals([0, 90, 180, 270]);
export type PageOrientation = (typeof PageOrientationSchema)["Type"];

export const VisionBackendSchema = Schema.Literals(["webgpu", "wasm-cpu", "js-cpu"]);
export type VisionBackend = (typeof VisionBackendSchema)["Type"];

export const OcrWordSchema = Schema.Struct({
  text: Schema.String,
  box: NormalizedBoxSchema,
  confidence: Confidence,
});
export type OcrWord = (typeof OcrWordSchema)["Type"];

export const OcrPageInputSchema = Schema.Struct({
  pageIndex: PageIndex,
  width: PositiveInt,
  height: PositiveInt,
  rgba: Schema.Uint8Array,
  dpi: Schema.optional(PositiveFinite),
});
export type OcrPageInput = (typeof OcrPageInputSchema)["Type"];

export const OcrPageResultSchema = Schema.Struct({
  pageIndex: PageIndex,
  words: Schema.Array(OcrWordSchema),
  orientation: PageOrientationSchema,
  orientationConfidence: Schema.optional(Confidence),
  backend: Schema.optional(VisionBackendSchema),
});
export type OcrPageResult = (typeof OcrPageResultSchema)["Type"];

export const VisionDetectionKindSchema = Schema.Literals([
  "signatureSlot",
  "existingSignature",
  "rubricZone",
  "textBlock",
  "stampObstacle",
]);
export type VisionDetectionKind = (typeof VisionDetectionKindSchema)["Type"];

export const VisionDetectionSchema = Schema.Struct({
  kind: VisionDetectionKindSchema,
  pageIndex: PageIndex,
  box: NormalizedBoxSchema,
  rect: Schema.optional(PlacementBox),
  confidence: Confidence,
  label: Schema.optional(Schema.String),
});
export type VisionDetection = (typeof VisionDetectionSchema)["Type"];

export const VisionPageResultSchema = Schema.Struct({
  pageIndex: PageIndex,
  detections: Schema.Array(VisionDetectionSchema),
  orientation: PageOrientationSchema,
  orientationConfidence: Schema.optional(Confidence),
  backend: VisionBackendSchema,
});
export type VisionPageResult = (typeof VisionPageResultSchema)["Type"];

export const VisionErrorCodeSchema = Schema.Literals([
  "vision.MODEL_NOT_LOADED",
  "vision.MODEL_CORRUPT",
  "vision.BACKEND_UNAVAILABLE",
  "vision.INVALID_INPUT",
  "vision.INFERENCE_FAILED",
  "vision.UNSUPPORTED_FORMAT",
]);
export type VisionErrorCode = (typeof VisionErrorCodeSchema)["Type"];

export const VisionOperationSchema = Schema.Literals([
  "ocr.recognizePage",
  "vision.detectPage",
  "vision.loadModel",
]);
export type VisionOperation = (typeof VisionOperationSchema)["Type"];

export const VisionErrorMessageLocaleSchema = Schema.Literals(["en-US", "pt-BR"]);
export type VisionErrorMessageLocale = (typeof VisionErrorMessageLocaleSchema)["Type"];

const visionErrorMessagesEnUs = {
  "vision.MODEL_NOT_LOADED": "The vision model has not been loaded.",
  "vision.MODEL_CORRUPT": "The vision model weights failed integrity verification.",
  "vision.BACKEND_UNAVAILABLE": "The requested vision inference backend is unavailable.",
  "vision.INVALID_INPUT": "The page image input for vision inference is invalid.",
  "vision.INFERENCE_FAILED": "Vision inference failed on the rendered page.",
  "vision.UNSUPPORTED_FORMAT": "The vision model binary format or version is unsupported.",
} satisfies Record<VisionErrorCode, string>;

export const visionErrorMessages = {
  "en-US": visionErrorMessagesEnUs,
  "pt-BR": {
    "vision.MODEL_NOT_LOADED": "O modelo de visão ainda não foi carregado.",
    "vision.MODEL_CORRUPT": "Os pesos do modelo de visão falharam na verificação de integridade.",
    "vision.BACKEND_UNAVAILABLE":
      "O backend de inferência de visão solicitado não está disponível.",
    "vision.INVALID_INPUT": "A imagem de página informada para inferência de visão é inválida.",
    "vision.INFERENCE_FAILED": "A inferência de visão falhou na página renderizada.",
    "vision.UNSUPPORTED_FORMAT":
      "O formato binário ou a versão do modelo de visão não é suportado.",
  },
} satisfies Record<VisionErrorMessageLocale, Record<VisionErrorCode, string>>;

export class VisionError extends Schema.TaggedError<
  VisionError,
  { readonly brand: unique symbol }
>()("VisionError", {
  code: VisionErrorCodeSchema,
  operation: Schema.optional(VisionOperationSchema),
  reason: Schema.optional(Schema.String),
}) {
  get message(): string {
    return this.reason ?? visionErrorMessagesEnUs[this.code];
  }
}

export class OcrEngine extends Context.Service<
  OcrEngine,
  {
    readonly recognizePage: (input: OcrPageInput) => Effect.Effect<OcrPageResult, VisionError>;
  }
>()("@signature-kit/engine/OcrEngine") {}

export class VisionDetector extends Context.Service<
  VisionDetector,
  {
    readonly detectPage: (input: OcrPageInput) => Effect.Effect<VisionPageResult, VisionError>;
  }
>()("@signature-kit/engine/VisionDetector") {}

type VisibleRect = readonly [number, number, number, number];

const fullPageScanThreshold = 0.5;
const overlapTolerance = 0.5;
const thinSlotMaxHeight = 6;
const occupiedLineHeadroom = 36;
const occupiedLineOverlapRatio = 0.25;
const pureUnderscorePattern = /^[\s_]{4,}$/u;

const effectivePage = (page: PlacementPage): PlacementPage => {
  const cropWidth = Math.abs(page.cropBox[2] - page.cropBox[0]);
  const cropHeight = Math.abs(page.cropBox[3] - page.cropBox[1]);
  return cropWidth > 0 && cropHeight > 0 ? page : { ...page, cropBox: page.mediaBox };
};

const rectArea = (rect: VisibleRect): number =>
  Math.max(0, rect[2] - rect[0]) * Math.max(0, rect[3] - rect[1]);

const overlapArea = (left: VisibleRect, right: VisibleRect): number =>
  Math.max(0, Math.min(left[2], right[2]) - Math.max(left[0], right[0])) *
  Math.max(0, Math.min(left[3], right[3]) - Math.max(left[1], right[1]));

const isFullPageImage = (page: PlacementPage, image: PlacementImage): boolean => {
  const resolved = effectivePage(page);
  const { width, height } = pageSize(resolved);
  const pageArea = width * height;
  if (pageArea <= 0) return false;
  return rectArea(toVisible(resolved, image.rect)) >= pageArea * fullPageScanThreshold;
};

const lineOccupiedBy = (lineRect: VisibleRect, obstacles: ReadonlyArray<VisibleRect>): boolean => {
  const width = Math.max(lineRect[2] - lineRect[0], 1);
  const regionTop = Math.max(0, lineRect[1] - occupiedLineHeadroom);
  const regionBottom = lineRect[3] + 4;
  return obstacles.some((obstacle) => {
    const xOverlap = Math.max(
      0,
      Math.min(lineRect[2], obstacle[2]) - Math.max(lineRect[0], obstacle[0]),
    );
    const yOverlap = Math.max(
      0,
      Math.min(regionBottom, obstacle[3]) - Math.max(regionTop, obstacle[1]),
    );
    return xOverlap >= width * occupiedLineOverlapRatio && yOverlap >= 4;
  });
};

const unrotateNormalizedBox = (box: NormalizedBox, orientation: PageOrientation): NormalizedBox => {
  const u0 = Math.min(box[0], box[2]);
  const v0 = Math.min(box[1], box[3]);
  const u1 = Math.max(box[0], box[2]);
  const v1 = Math.max(box[1], box[3]);
  return Match.value(orientation).pipe(
    Match.when(0, (): NormalizedBox => [u0, v0, u1, v1]),
    Match.when(90, (): NormalizedBox => [v0, 1 - u1, v1, 1 - u0]),
    Match.when(180, (): NormalizedBox => [1 - u1, 1 - v1, 1 - u0, 1 - v0]),
    Match.when(270, (): NormalizedBox => [1 - v1, u0, 1 - v0, u1]),
    Match.exhaustive,
  );
};

export const normalizedBoxToPdfRect = (
  page: PlacementPage,
  box: NormalizedBox,
  orientation: PageOrientation = 0,
): PlacementBox => {
  const resolved = effectivePage(page);
  const { width, height } = pageSize(resolved);
  const oriented = unrotateNormalizedBox(box, orientation);
  const x0 = oriented[0] * width;
  const y0 = oriented[1] * height;
  const x1 = oriented[2] * width;
  const y1 = oriented[3] * height;
  return fromVisible(resolved, [x0, y0, x1, y1]);
};

const verdictNeedsOcr = (pageClass: PageClass): boolean =>
  Match.value(pageClass).pipe(
    Match.when("scannedImage", () => true),
    Match.when("garbledEncoding", () => true),
    Match.when("vectorText", () => true),
    Match.when("digitalOk", () => false),
    Match.when("empty", () => false),
    Match.exhaustive,
  );

export const needsOcrPages = (
  context: PlacementContext,
  verdicts?: ReadonlyArray<PageVerdict>,
): ReadonlyArray<number> => {
  const verdictByPage =
    verdicts === undefined
      ? undefined
      : new Map(verdicts.map((verdict) => [verdict.pageIndex, verdict]));
  const pagesWithText = new Set(
    context.text.filter((item) => item.text.trim().length > 0).map((item) => item.page),
  );
  const pagesWithRenderContent = new Set([
    ...context.images.map((image) => image.page),
    ...context.rules.map((rule) => rule.page),
  ]);
  return [
    ...new Set(
      context.pages
        .map((page) => page.pageIndex)
        .filter((pageIndex) => {
          const verdict = verdictByPage?.get(pageIndex);
          if (verdict !== undefined) {
            return verdictNeedsOcr(verdict.class);
          }
          return !pagesWithText.has(pageIndex) && pagesWithRenderContent.has(pageIndex);
        }),
    ),
  ].sort((left, right) => left - right);
};

export const mergeOcrIntoPlacementContext = (
  context: PlacementContext,
  ocrPages: ReadonlyArray<OcrPageResult>,
  verdicts?: ReadonlyArray<PageVerdict>,
): PlacementContext => {
  if (ocrPages.length === 0) return context;
  const pageByIndex = new Map(context.pages.map((page) => [page.pageIndex, page]));
  const verdictByPage =
    verdicts === undefined
      ? undefined
      : new Map(verdicts.map((verdict) => [verdict.pageIndex, verdict]));
  const pagesWithText = new Set(
    context.text.filter((item) => item.text.trim().length > 0).map((item) => item.page),
  );
  const mergedPages = new Set<number>();
  const replacedNativePages = new Set<number>();
  const addedText = ocrPages.flatMap((ocrPage) => {
    if (mergedPages.has(ocrPage.pageIndex)) return [];
    const verdict = verdictByPage?.get(ocrPage.pageIndex);
    if (verdict !== undefined) {
      if (!verdictNeedsOcr(verdict.class)) return [];
    } else if (pagesWithText.has(ocrPage.pageIndex)) {
      return [];
    }
    const page = pageByIndex.get(ocrPage.pageIndex);
    if (page === undefined) return [];
    mergedPages.add(ocrPage.pageIndex);
    if (verdict?.class === "garbledEncoding") {
      replacedNativePages.add(ocrPage.pageIndex);
    }
    return ocrPage.words.flatMap((word) =>
      word.text.trim().length === 0
        ? []
        : [
            {
              page: ocrPage.pageIndex,
              rect: normalizedBoxToPdfRect(page, word.box, ocrPage.orientation),
              text: word.text,
            },
          ],
    );
  });
  if (mergedPages.size === 0) return context;
  const keptText =
    replacedNativePages.size === 0
      ? context.text
      : context.text.filter((item) => !replacedNativePages.has(item.page));
  const keptImages = context.images.filter((image) => {
    if (!mergedPages.has(image.page)) return true;
    const page = pageByIndex.get(image.page);
    return page === undefined ? true : !isFullPageImage(page, image);
  });
  return {
    ...context,
    text: [...keptText, ...addedText],
    images: keptImages,
    textPages: [...new Set([...context.textPages, ...mergedPages])].sort(
      (left, right) => left - right,
    ),
  };
};

export const mergeVisionIntoPlacementContext = (
  context: PlacementContext,
  detections: ReadonlyArray<VisionDetection>,
): PlacementContext => {
  if (detections.length === 0) return context;
  const pageByIndex = new Map(context.pages.map((page) => [page.pageIndex, page]));
  const resolved = detections.flatMap((detection, index) => {
    const page = pageByIndex.get(detection.pageIndex);
    if (page === undefined) return [];
    const pageRef = effectivePage(page);
    const pdfRect = detection.rect ?? normalizedBoxToPdfRect(pageRef, detection.box);
    return [
      {
        index,
        detection,
        page: pageRef,
        pdfRect,
        visibleRect: toVisible(pageRef, pdfRect),
      },
    ];
  });
  if (resolved.length === 0) return context;
  const touchedPages = new Set(resolved.map(({ page }) => page.pageIndex));

  const addedObstaclesByPage = new Map<number, Array<VisibleRect>>();
  const pushObstacle = (pageIndex: number, rect: VisibleRect) => {
    const existing = addedObstaclesByPage.get(pageIndex);
    if (existing === undefined) addedObstaclesByPage.set(pageIndex, [rect]);
    else existing.push(rect);
  };

  const addedImages: Array<PlacementImage> = [];
  const addedFields: Array<PlacementField> = [];
  const addedZones: Array<PlacementZone> = [];
  const addedRules: Array<PlacementRule> = [];

  for (const item of resolved) {
    Match.value(item.detection.kind).pipe(
      Match.when("existingSignature", () => {
        pushObstacle(item.page.pageIndex, item.visibleRect);
        addedImages.push({ page: item.page.pageIndex, rect: item.pdfRect });
        addedFields.push({
          name:
            item.detection.label ?? `vision:existingSignature:${item.page.pageIndex}:${item.index}`,
          signed: true,
          page: item.page.pageIndex,
          rect: item.pdfRect,
        });
      }),
      Match.when("stampObstacle", () => {
        pushObstacle(item.page.pageIndex, item.visibleRect);
        addedImages.push({ page: item.page.pageIndex, rect: item.pdfRect });
        addedZones.push({
          kind: "art",
          ...(item.detection.label === undefined ? {} : { name: item.detection.label }),
          page: item.page.pageIndex,
          rect: item.pdfRect,
        });
      }),
      Match.when("textBlock", () => {
        addedImages.push({ page: item.page.pageIndex, rect: item.pdfRect });
      }),
      Match.when("signatureSlot", () => undefined),
      Match.when("rubricZone", () => undefined),
      Match.exhaustive,
    );
  }

  const allObstaclesFor = (pageIndex: number): ReadonlyArray<VisibleRect> => {
    const page = pageByIndex.get(pageIndex);
    const pageRef = page === undefined ? undefined : effectivePage(page);
    const existingSigned =
      pageRef === undefined
        ? []
        : context.fields
            .filter((field) => field.page === pageIndex && field.signed)
            .map((field) => toVisible(pageRef, field.rect));
    const existingArt =
      pageRef === undefined
        ? []
        : context.zones
            .filter((zone) => zone.page === pageIndex && zone.kind === "art")
            .map((zone) => toVisible(pageRef, zone.rect));
    return [...existingSigned, ...existingArt, ...(addedObstaclesByPage.get(pageIndex) ?? [])];
  };

  const blocked = (pageIndex: number, rect: VisibleRect): boolean =>
    allObstaclesFor(pageIndex).some((obstacle) => overlapArea(rect, obstacle) > overlapTolerance);

  for (const item of resolved) {
    Match.value(item.detection.kind).pipe(
      Match.when("signatureSlot", () => {
        if (blocked(item.page.pageIndex, item.visibleRect)) return;
        const height = item.visibleRect[3] - item.visibleRect[1];
        if (height <= thinSlotMaxHeight) {
          addedRules.push({ page: item.page.pageIndex, rect: item.pdfRect, width: 1 });
        } else {
          addedZones.push({
            kind: "signature",
            ...(item.detection.label === undefined ? {} : { name: item.detection.label }),
            page: item.page.pageIndex,
            rect: item.pdfRect,
          });
        }
      }),
      Match.when("rubricZone", () => {
        if (blocked(item.page.pageIndex, item.visibleRect)) return;
        addedZones.push({
          kind: "rubric",
          ...(item.detection.label === undefined ? {} : { name: item.detection.label }),
          page: item.page.pageIndex,
          rect: item.pdfRect,
        });
      }),
      Match.when("existingSignature", () => undefined),
      Match.when("stampObstacle", () => undefined),
      Match.when("textBlock", () => undefined),
      Match.exhaustive,
    );
  }

  const keptImages = context.images.filter((image) => {
    if (!touchedPages.has(image.page)) return true;
    const page = pageByIndex.get(image.page);
    return page === undefined ? true : !isFullPageImage(page, image);
  });

  const keptZones = context.zones.filter((zone) => {
    if (zone.kind === "art") return true;
    const obstacles = addedObstaclesByPage.get(zone.page);
    if (obstacles === undefined || obstacles.length === 0) return true;
    const page = pageByIndex.get(zone.page);
    if (page === undefined) return true;
    const zoneRect = toVisible(effectivePage(page), zone.rect);
    return !obstacles.some((obstacle) => overlapArea(zoneRect, obstacle) > overlapTolerance);
  });

  const keptRules = context.rules.filter((rule) => {
    const obstacles = addedObstaclesByPage.get(rule.page);
    if (obstacles === undefined || obstacles.length === 0) return true;
    const page = pageByIndex.get(rule.page);
    if (page === undefined) return true;
    return !lineOccupiedBy(toVisible(effectivePage(page), rule.rect), obstacles);
  });

  const keptText = context.text.filter((item) => {
    if (!pureUnderscorePattern.test(item.text)) return true;
    const obstacles = addedObstaclesByPage.get(item.page);
    if (obstacles === undefined || obstacles.length === 0) return true;
    const page = pageByIndex.get(item.page);
    if (page === undefined) return true;
    return !lineOccupiedBy(toVisible(effectivePage(page), item.rect), obstacles);
  });

  return {
    ...context,
    text: keptText,
    rules: [...keptRules, ...addedRules],
    images: [...keptImages, ...addedImages],
    fields: [...context.fields, ...addedFields],
    zones: [...keptZones, ...addedZones],
    textPages: [...new Set([...context.textPages, ...touchedPages])].sort(
      (left, right) => left - right,
    ),
  };
};
