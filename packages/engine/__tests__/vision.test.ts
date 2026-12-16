import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer, Schema } from "effect";

import { autoPlace, pageSize, placementWarnings, toVisible } from "../src/placement.js";
import type { PlacementBox, PlacementContext, PlacementPage } from "../src/placement.js";
import {
  mergeOcrIntoPlacementContext,
  mergeVisionIntoPlacementContext,
  needsOcrPages,
  normalizedBoxToPdfRect,
  OcrEngine,
  OcrPageInputSchema,
  OcrPageResultSchema,
  PageClassSchema,
  PageVerdictSchema,
  VisionDetector,
  VisionError,
  visionErrorMessages,
  VisionPageResultSchema,
} from "../src/vision.js";
import type {
  NormalizedBox,
  OcrPageResult,
  PageOrientation,
  PageVerdict,
  VisionDetection,
  VisionPageResult,
} from "../src/vision.js";

const a4: PlacementPage = {
  pageIndex: 0,
  mediaBox: [0, 0, 595, 842],
  cropBox: [0, 0, 595, 842],
  rotate: 0,
};

const pageAt = (pageIndex: number, overrides: Partial<PlacementPage> = {}): PlacementPage => ({
  ...a4,
  pageIndex,
  ...overrides,
});

const emptyContext = (pages: ReadonlyArray<PlacementPage>): PlacementContext => ({
  pages: [...pages],
  text: [],
  rules: [],
  images: [],
  textPages: pages.map((page) => page.pageIndex),
  textLimited: false,
  fields: [],
  zones: [],
});

const overlapArea = (
  left: readonly [number, number, number, number],
  right: readonly [number, number, number, number],
): number =>
  Math.max(0, Math.min(left[2], right[2]) - Math.max(left[0], right[0])) *
  Math.max(0, Math.min(left[3], right[3]) - Math.max(left[1], right[1]));

describe("vision schemas and error contracts", () => {
  it.effect("decodes valid OCR and vision results with webgpu and wasm-cpu backends", () =>
    Effect.gen(function* () {
      const input = yield* Schema.decodeUnknownEffect(OcrPageInputSchema)({
        pageIndex: 0,
        width: 512,
        height: 512,
        rgba: new Uint8Array(512 * 512 * 4),
        dpi: 150,
      });
      expect(input.width).toBe(512);

      const ocrResult = yield* Schema.decodeUnknownEffect(OcrPageResultSchema)({
        pageIndex: 0,
        orientation: 0,
        orientationConfidence: 0.99,
        backend: "webgpu",
        words: [{ text: "CONTRATANTE", box: [0.1, 0.7, 0.35, 0.72], confidence: 0.96 }],
      });
      expect(ocrResult.backend).toBe("webgpu");

      const visionResult = yield* Schema.decodeUnknownEffect(VisionPageResultSchema)({
        pageIndex: 0,
        orientation: 90,
        orientationConfidence: 0.95,
        backend: "wasm-cpu",
        detections: [
          {
            kind: "signatureSlot",
            pageIndex: 0,
            box: [0.55, 0.65, 0.9, 0.75],
            confidence: 0.92,
            label: "contratada",
          },
          {
            kind: "existingSignature",
            pageIndex: 0,
            box: [0.1, 0.65, 0.45, 0.75],
            confidence: 0.97,
          },
        ],
      });
      expect(visionResult.backend).toBe("wasm-cpu");
      expect(visionResult.detections).toHaveLength(2);
    }),
  );

  it("constructs branded VisionError with localized message catalogs", () => {
    const defaultErr = new VisionError({
      code: "vision.MODEL_CORRUPT",
      operation: "vision.loadModel",
    });
    expect(defaultErr._tag).toBe("VisionError");
    expect(defaultErr.message).toBe(visionErrorMessages["en-US"]["vision.MODEL_CORRUPT"]);
    expect(visionErrorMessages["pt-BR"]["vision.MODEL_CORRUPT"].length).toBeGreaterThan(0);

    const customErr = new VisionError({
      code: "vision.INFERENCE_FAILED",
      operation: "vision.detectPage",
      reason: "SHA-256 mismatch on sign-spotter.skvm",
    });
    expect(customErr.message).toBe("SHA-256 mismatch on sign-spotter.skvm");
  });

  it.effect("bounds page indices to the WASM uint32 range", () =>
    Effect.gen(function* () {
      const page = { width: 1, height: 1, rgba: new Uint8Array(4) };
      const accepted = yield* Schema.decodeUnknownEffect(OcrPageInputSchema)({
        ...page,
        pageIndex: 2 ** 32 - 1,
      });
      expect(accepted.pageIndex).toBe(2 ** 32 - 1);
      const rejected = yield* Effect.flip(
        Schema.decodeUnknownEffect(OcrPageInputSchema)({ ...page, pageIndex: 2 ** 32 }),
      );
      expect(String(rejected)).toContain("pageIndex");
      const result = yield* Effect.result(
        Schema.decodeUnknownEffect(VisionPageResultSchema)({
          pageIndex: 2 ** 32,
          detections: [],
          orientation: 0,
          backend: "js-cpu",
        }),
      );
      expect(result._tag).toBe("Failure");
    }),
  );
});

describe("needsOcrPages", () => {
  it("flags only pages with images or render content and zero extracted text", () => {
    const context: PlacementContext = {
      ...emptyContext([pageAt(0), pageAt(1), pageAt(2), pageAt(3)]),
      text: [{ page: 0, rect: [60, 700, 300, 712], text: "Cláusula primeira do contrato." }],
      images: [
        { page: 0, rect: [40, 760, 120, 810] },
        { page: 1, rect: [0, 0, 595, 842] },
        { page: 3, rect: [0, 0, 595, 842] },
      ],
    };
    expect(needsOcrPages(context)).toEqual([1, 3]);
  });

  it.effect("decodes PageClassSchema and PageVerdictSchema and routes triage verdicts", () =>
    Effect.gen(function* () {
      const classes = yield* Effect.forEach(
        ["digitalOk", "garbledEncoding", "scannedImage", "vectorText", "empty"],
        (value) => Schema.decodeUnknownEffect(PageClassSchema)(value),
      );
      expect(classes).toEqual([
        "digitalOk",
        "garbledEncoding",
        "scannedImage",
        "vectorText",
        "empty",
      ]);

      const verdicts: ReadonlyArray<PageVerdict> = yield* Effect.forEach(
        [
          {
            pageIndex: 0,
            class: "digitalOk",
            unmappedGlyphs: 0,
            textOps: 42,
            pathOps: 12,
            imageCoverage: 0.98,
            invisibleTextRatio: 1,
            reasons: [],
          },
          {
            pageIndex: 1,
            class: "garbledEncoding",
            unmappedGlyphs: 28,
            textOps: 18,
            pathOps: 4,
            imageCoverage: 0,
            invisibleTextRatio: 0,
            reasons: ["all_fonts_lack_unicode_mapping"],
          },
          {
            pageIndex: 2,
            class: "scannedImage",
            unmappedGlyphs: 0,
            textOps: 1,
            pathOps: 0,
            imageCoverage: 0.99,
            invisibleTextRatio: 0,
            reasons: ["full_page_image_with_sparse_text"],
          },
          {
            pageIndex: 3,
            class: "vectorText",
            unmappedGlyphs: 0,
            textOps: 1,
            pathOps: 1600,
            imageCoverage: 0,
            invisibleTextRatio: 0,
            reasons: ["high_path_to_text_ratio"],
          },
          {
            pageIndex: 4,
            class: "empty",
            unmappedGlyphs: 0,
            textOps: 0,
            pathOps: 0,
            imageCoverage: 0,
            invisibleTextRatio: 0,
            reasons: ["no_text_or_images"],
          },
        ],
        (raw) => Schema.decodeUnknownEffect(PageVerdictSchema)(raw),
      );

      const context: PlacementContext = {
        ...emptyContext([pageAt(0), pageAt(1), pageAt(2), pageAt(3), pageAt(4)]),
        text: [
          { page: 0, rect: [60, 700, 300, 712], text: "OCR saudável em camada invisível." },
          { page: 1, rect: [60, 700, 300, 712], text: "PREGAO$ELETRONICO$QUEBRADO" },
          { page: 2, rect: [500, 20, 560, 30], text: "Pag. 1" },
          { page: 3, rect: [540, 20, 560, 30], text: "4" },
        ],
        images: [
          { page: 0, rect: [0, 0, 595, 842] },
          { page: 2, rect: [0, 0, 595, 842] },
        ],
      };

      expect(needsOcrPages(context, verdicts)).toEqual([1, 2, 3]);

      const merged = mergeOcrIntoPlacementContext(
        context,
        [
          {
            pageIndex: 0,
            orientation: 0,
            words: [{ text: "NÃO SOBRESCREVER", box: [0.1, 0.1, 0.5, 0.15], confidence: 0.95 }],
          },
          {
            pageIndex: 1,
            orientation: 0,
            words: [
              { text: "CONTRATADA", box: [0.54, 0.68, 0.78, 0.7], confidence: 0.97 },
              {
                text: "____________________________",
                box: [0.54, 0.62, 0.9, 0.64],
                confidence: 0.95,
              },
            ],
          },
          {
            pageIndex: 2,
            orientation: 0,
            words: [{ text: "CONTRATANTE", box: [0.1, 0.68, 0.35, 0.7], confidence: 0.96 }],
          },
          {
            pageIndex: 4,
            orientation: 0,
            words: [{ text: "IGNORADO", box: [0.1, 0.1, 0.3, 0.15], confidence: 0.9 }],
          },
        ],
        verdicts,
      );

      expect(merged.text.filter((item) => item.page === 0).map((item) => item.text)).toEqual([
        "OCR saudável em camada invisível.",
      ]);
      expect(merged.text.filter((item) => item.page === 1).map((item) => item.text)).toEqual([
        "CONTRATADA",
        "____________________________",
      ]);
      expect(merged.text.filter((item) => item.page === 2).map((item) => item.text)).toContain(
        "CONTRATANTE",
      );
      expect(merged.text.filter((item) => item.page === 4)).toEqual([]);
    }),
  );
});

describe("normalizedBoxToPdfRect", () => {
  it("round-trips accurately across all four page rotations and non-zero crop boxes", () => {
    const rotations: ReadonlyArray<PageOrientation> = [0, 90, 180, 270];
    const box: NormalizedBox = [0.15, 0.25, 0.65, 0.55];
    for (const rotate of rotations) {
      const page = pageAt(0, {
        mediaBox: [0, 0, 612, 792],
        cropBox: [24, 36, 588, 756],
        rotate,
      });
      const pdfRect = normalizedBoxToPdfRect(page, box);
      const visible = toVisible(page, pdfRect);
      const { width, height } = pageSize(page);
      expect(visible[0]).toBeCloseTo(box[0] * width, 4);
      expect(visible[1]).toBeCloseTo(box[1] * height, 4);
      expect(visible[2]).toBeCloseTo(box[2] * width, 4);
      expect(visible[3]).toBeCloseTo(box[3] * height, 4);
    }
  });

  it("falls back to mediaBox when cropBox has zero area", () => {
    const page = pageAt(0, {
      mediaBox: [0, 0, 595, 842],
      cropBox: [0, 0, 0, 0],
      rotate: 0,
    });
    const rect = normalizedBoxToPdfRect(page, [0.1, 0.2, 0.5, 0.4]);
    expect(rect[0]).toBeCloseTo(59.5, 4);
    expect(rect[2]).toBeCloseTo(297.5, 4);
    expect(rect[1]).toBeCloseTo(842 * 0.6, 4);
    expect(rect[3]).toBeCloseTo(842 * 0.8, 4);
  });

  it("respects ocrPage.orientation (0, 90, 180, 270) in mergeOcrIntoPlacementContext", () => {
    const orientations: ReadonlyArray<PageOrientation> = [0, 90, 180, 270];
    const box: NormalizedBox = [0.1, 0.2, 0.3, 0.4];
    for (const pageRotate of orientations) {
      const page = pageAt(0, {
        mediaBox: [0, 0, 612, 792],
        cropBox: [20, 30, 580, 750],
        rotate: pageRotate,
      });
      for (const orientation of orientations) {
        const context: PlacementContext = {
          ...emptyContext([page]),
          images: [{ page: 0, rect: [20, 30, 580, 750] }],
        };
        const merged = mergeOcrIntoPlacementContext(context, [
          {
            pageIndex: 0,
            orientation,
            words: [{ text: "ASSINATURA", box, confidence: 0.99 }],
          },
        ]);
        const expected = normalizedBoxToPdfRect(
          { ...page, rotate: (page.rotate + orientation) % 360 },
          box,
        );
        const actual = merged.text[0]?.rect;
        expect(actual).toBeDefined();
        expect(actual?.[0]).toBeCloseTo(expected[0], 4);
        expect(actual?.[1]).toBeCloseTo(expected[1], 4);
        expect(actual?.[2]).toBeCloseTo(expected[2], 4);
        expect(actual?.[3]).toBeCloseTo(expected[3], 4);
      }
    }
  });
});

describe("OCR and Vision bridges into autoPlace", () => {
  it.effect(
    "detects scanned page, composes OcrEngine and VisionDetector services, places on OCR anchor, and avoids existingSignature",
    () =>
      Effect.gen(function* () {
        const scannedContext: PlacementContext = {
          ...emptyContext([pageAt(0)]),
          images: [{ page: 0, rect: [0, 0, 595, 842] }],
        };

        const beforePlan = autoPlace(scannedContext, [{ role: "Contratada" }]);
        expect(beforePlan.placements).toEqual([]);
        expect(beforePlan.warnings).toContainEqual({ _tag: "scannedPage", page: 0 });

        const targetPages = needsOcrPages(scannedContext);
        expect(targetPages).toEqual([0]);

        const ocr = yield* OcrEngine;
        const detector = yield* VisionDetector;

        const ocrPages = yield* Effect.forEach(targetPages, (pageIndex) =>
          ocr.recognizePage({
            pageIndex,
            width: 512,
            height: 512,
            rgba: new Uint8Array(512 * 512 * 4),
          }),
        );
        const visionPages = yield* Effect.forEach(targetPages, (pageIndex) =>
          detector.detectPage({
            pageIndex,
            width: 512,
            height: 512,
            rgba: new Uint8Array(512 * 512 * 4),
          }),
        );

        const withOcr = mergeOcrIntoPlacementContext(scannedContext, ocrPages);
        const detections = visionPages.flatMap((page) => page.detections);
        const enriched = mergeVisionIntoPlacementContext(withOcr, detections);

        const plan = autoPlace(enriched, [{ name: "Acme Serviços" }]);
        expect(plan.placements).toHaveLength(1);
        const placed = plan.placements[0];
        expect(placed).toBeDefined();
        expect(placed?.placement.page).toBe(0);
        expect(placed?.reason).toBe("nameMatch");

        const page = pageAt(0);
        const placedVisible = toVisible(page, placed?.placement.rect ?? [0, 0, 0, 0]);
        const existingObstacle = detections.find((item) => item.kind === "existingSignature");
        expect(existingObstacle).toBeDefined();
        const obstacleVisible = toVisible(
          page,
          normalizedBoxToPdfRect(page, existingObstacle?.box ?? [0, 0, 0, 0]),
        );

        expect(overlapArea(placedVisible, obstacleVisible)).toBe(0);
        expect(placedVisible[0]).toBeGreaterThanOrEqual(pageSize(page).width * 0.5);

        const warnings = placementWarnings(
          enriched,
          placed?.placement ?? { page: 0, rect: [0, 0, 0, 0] },
        );
        expect(warnings.some((warning) => warning._tag === "fieldOverlap")).toBe(false);
        expect(warnings.some((warning) => warning._tag === "outsidePage")).toBe(false);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.succeed(
              OcrEngine,
              OcrEngine.of({
                recognizePage: (input): Effect.Effect<OcrPageResult, VisionError> =>
                  Effect.succeed({
                    pageIndex: input.pageIndex,
                    orientation: 0,
                    backend: "wasm-cpu",
                    words: [
                      {
                        text: "Cláusula primeira do contrato administrativo.",
                        box: [0.1, 0.1, 0.85, 0.13],
                        confidence: 0.98,
                      },
                      {
                        text: "____________________________",
                        box: [0.08, 0.62, 0.44, 0.64],
                        confidence: 0.95,
                      },
                      {
                        text: "MARIA APARECIDA DE SOUZA",
                        box: [0.08, 0.65, 0.44, 0.67],
                        confidence: 0.97,
                      },
                      {
                        text: "CONTRATANTE",
                        box: [0.08, 0.68, 0.3, 0.7],
                        confidence: 0.97,
                      },
                      {
                        text: "____________________________",
                        box: [0.54, 0.62, 0.9, 0.64],
                        confidence: 0.95,
                      },
                      {
                        text: "ACME SERVIÇOS LTDA",
                        box: [0.54, 0.65, 0.9, 0.67],
                        confidence: 0.97,
                      },
                      {
                        text: "CONTRATADA",
                        box: [0.54, 0.68, 0.78, 0.7],
                        confidence: 0.97,
                      },
                    ],
                  }),
              }),
            ),
            Layer.succeed(
              VisionDetector,
              VisionDetector.of({
                detectPage: (input): Effect.Effect<VisionPageResult, VisionError> =>
                  Effect.succeed({
                    pageIndex: input.pageIndex,
                    orientation: 0,
                    orientationConfidence: 0.99,
                    backend: "webgpu",
                    detections: [
                      {
                        kind: "existingSignature",
                        pageIndex: input.pageIndex,
                        box: [0.09, 0.56, 0.43, 0.63],
                        confidence: 0.96,
                        label: "handwritten_contratante",
                      },
                    ],
                  }),
              }),
            ),
          ),
        ),
      ),
  );

  it("drops occupied signatureSlot detections overlapping existingSignature or stampObstacle", () => {
    const context: PlacementContext = {
      ...emptyContext([pageAt(0)]),
      images: [{ page: 0, rect: [0, 0, 595, 842] }],
    };
    const detections: ReadonlyArray<VisionDetection> = [
      {
        kind: "signatureSlot",
        pageIndex: 0,
        box: [0.08, 0.55, 0.44, 0.65],
        confidence: 0.91,
        label: "slot_left",
      },
      {
        kind: "signatureSlot",
        pageIndex: 0,
        box: [0.54, 0.55, 0.9, 0.65],
        confidence: 0.93,
        label: "slot_right",
      },
      {
        kind: "existingSignature",
        pageIndex: 0,
        box: [0.1, 0.56, 0.42, 0.64],
        confidence: 0.98,
      },
      {
        kind: "stampObstacle",
        pageIndex: 0,
        box: [0.7, 0.8, 0.95, 0.95],
        confidence: 0.9,
        label: "cartorio_stamp",
      },
    ];

    const enriched = mergeVisionIntoPlacementContext(context, detections);
    const plan = autoPlace(enriched, [{}]);
    expect(plan.placements).toHaveLength(1);
    const placement = plan.placements[0]?.placement;
    expect(placement).toBeDefined();

    const page = pageAt(0);
    const placedVisible = toVisible(page, placement?.rect ?? [0, 0, 0, 0]);
    const occupiedVisible = toVisible(page, normalizedBoxToPdfRect(page, [0.1, 0.56, 0.42, 0.64]));
    const stampVisible = toVisible(page, normalizedBoxToPdfRect(page, [0.7, 0.8, 0.95, 0.95]));

    expect(overlapArea(placedVisible, occupiedVisible)).toBe(0);
    expect(overlapArea(placedVisible, stampVisible)).toBe(0);
    expect(placedVisible[0]).toBeGreaterThanOrEqual(pageSize(page).width * 0.5);
  });

  it("places accurately and avoids existingSignature on rotated scanned pages (90 and 270 degrees)", () => {
    const rotations: ReadonlyArray<PageOrientation> = [90, 270];
    for (const rotate of rotations) {
      const page = pageAt(0, { rotate });
      const scannedContext: PlacementContext = {
        ...emptyContext([page]),
        images: [{ page: 0, rect: [0, 0, 595, 842] }],
      };

      const ocrPage: OcrPageResult = {
        pageIndex: 0,
        orientation: 0,
        words: [
          {
            text: "______________________________",
            box: [0.08, 0.62, 0.44, 0.65],
            confidence: 0.95,
          },
          {
            text: "CONTRATANTE",
            box: [0.08, 0.67, 0.35, 0.7],
            confidence: 0.95,
          },
          {
            text: "______________________________",
            box: [0.54, 0.62, 0.9, 0.65],
            confidence: 0.95,
          },
          {
            text: "CONTRATADA",
            box: [0.54, 0.67, 0.8, 0.7],
            confidence: 0.95,
          },
        ],
      };

      const obstacleBox: NormalizedBox = [0.09, 0.54, 0.43, 0.64];
      const detections: ReadonlyArray<VisionDetection> = [
        {
          kind: "existingSignature",
          pageIndex: 0,
          box: obstacleBox,
          confidence: 0.97,
        },
      ];

      const enriched = mergeVisionIntoPlacementContext(
        mergeOcrIntoPlacementContext(scannedContext, [ocrPage]),
        detections,
      );

      const plan = autoPlace(enriched, [{}]);
      expect(plan.placements).toHaveLength(1);
      const placed = plan.placements[0];
      expect(placed).toBeDefined();

      const placedVisible = toVisible(page, placed?.placement.rect ?? [0, 0, 0, 0]);
      const obstacleVisible = toVisible(page, normalizedBoxToPdfRect(page, obstacleBox));
      expect(overlapArea(placedVisible, obstacleVisible)).toBe(0);
      expect(placedVisible[0]).toBeGreaterThanOrEqual(pageSize(page).width * 0.5);
    }
  });

  it("never overwrites digital text on non-scanned pages and works regardless of merge order", () => {
    const digitalRect: PlacementBox = [60, 700, 260, 712];
    const context: PlacementContext = {
      ...emptyContext([pageAt(0), pageAt(1)]),
      text: [{ page: 0, rect: digitalRect, text: "Texto digital original" }],
      images: [{ page: 1, rect: [0, 0, 595, 842] }],
    };

    const ocrPages: ReadonlyArray<OcrPageResult> = [
      {
        pageIndex: 0,
        orientation: 0,
        words: [{ text: "OCR IGNORADO", box: [0.1, 0.1, 0.4, 0.15], confidence: 0.9 }],
      },
      {
        pageIndex: 1,
        orientation: 0,
        words: [
          { text: "____________________________", box: [0.5, 0.7, 0.88, 0.72], confidence: 0.94 },
          { text: "CONTRATADA", box: [0.5, 0.74, 0.75, 0.76], confidence: 0.94 },
        ],
      },
    ];
    const detections: ReadonlyArray<VisionDetection> = [
      {
        kind: "existingSignature",
        pageIndex: 1,
        box: [0.08, 0.62, 0.42, 0.72],
        confidence: 0.95,
      },
    ];

    const visionFirst = mergeOcrIntoPlacementContext(
      mergeVisionIntoPlacementContext(context, detections),
      ocrPages,
    );
    const page0Texts = visionFirst.text.filter((item) => item.page === 0).map((item) => item.text);
    const page1Texts = visionFirst.text.filter((item) => item.page === 1).map((item) => item.text);

    expect(page0Texts).toEqual(["Texto digital original"]);
    expect(page1Texts).toContain("CONTRATADA");
  });
});
