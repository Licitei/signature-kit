import { Schema } from "effect";
import {
  MAX_PDF_CORE_SIGNATURE_CONTENTS,
  PdfCoreBoxSchema,
  PdfCoreObjectRefSchema,
} from "./config.js";
import { byteOffsetSchema, maxUint32, pageIndexSchema, safeOffsetSchema } from "./integers.js";

export const PdfCoreTextFormatSchema = Schema.Literals(["text", "markdown"]);
export type PdfCoreTextFormat = (typeof PdfCoreTextFormatSchema)["Type"];

export const PdfCoreTextOptionsSchema = Schema.Struct({
  pageIndexes: Schema.optional(Schema.Array(pageIndexSchema)),
  format: Schema.optional(PdfCoreTextFormatSchema),
  dropRunningHeaders: Schema.optional(Schema.Boolean),
  mergeAcrossPages: Schema.optional(Schema.Boolean),
});
export type PdfCoreTextOptions = (typeof PdfCoreTextOptionsSchema)["Type"];

export const PdfCoreBookRangeSchema = Schema.Struct({
  start: pageIndexSchema,
  end: pageIndexSchema,
});
export type PdfCoreBookRange = (typeof PdfCoreBookRangeSchema)["Type"];

export const PdfCoreBookSchema = Schema.Struct({
  pages: pageIndexSchema,
  nonemptyPages: pageIndexSchema,
  markdown: Schema.String,
});
export type PdfCoreBook = (typeof PdfCoreBookSchema)["Type"];
export const PdfCoreBookPlanSchema = Schema.Struct({
  index: Schema.Uint8Array,
  pageCosts: Schema.Array(Schema.Int),
});
export type PdfCoreBookPlan = (typeof PdfCoreBookPlanSchema)["Type"];

export const PdfCoreTablesOptionsSchema = Schema.Struct({
  dropRunningHeaders: Schema.optional(Schema.Boolean),
  mergeAcrossPages: Schema.optional(Schema.Boolean),
  pageIndexes: Schema.optional(Schema.Array(pageIndexSchema)),
});
export type PdfCoreTablesOptions = (typeof PdfCoreTablesOptionsSchema)["Type"];

export const PdfCorePageDiagnosticsOptionsSchema = Schema.Struct({
  pageIndexes: Schema.optional(Schema.Array(pageIndexSchema)),
});
export type PdfCorePageDiagnosticsOptions = (typeof PdfCorePageDiagnosticsOptionsSchema)["Type"];

export const PdfCoreTextLayerSchema = Schema.Literals(["none", "usable", "weak"]);
export type PdfCoreTextLayer = (typeof PdfCoreTextLayerSchema)["Type"];

export const PdfCorePageDiagnosticsSchema = Schema.Array(
  Schema.Struct({
    pageIndex: pageIndexSchema,
    textLayer: PdfCoreTextLayerSchema,
    glyphs: pageIndexSchema,
    usableChars: pageIndexSchema,
    unmapped: pageIndexSchema,
    imageCount: pageIndexSchema,
  }),
);
export type PdfCorePageDiagnostics = (typeof PdfCorePageDiagnosticsSchema)["Type"];

export const PDF_CORE_DEFAULT_RENDER_SCALE = 150 / 72;
const renderScaleSchema = Schema.Finite.check(
  Schema.isGreaterThan(0),
  Schema.isLessThanOrEqualTo(64),
);

export const PdfCoreRenderOptionsSchema = Schema.Struct({
  pageIndexes: Schema.optional(Schema.Array(pageIndexSchema)),
  scale: Schema.optional(renderScaleSchema),
});
export type PdfCoreRenderOptions = (typeof PdfCoreRenderOptionsSchema)["Type"];

export const PdfCoreImageTypeSchema = Schema.Literals(["image/png", "image/webp", "image/jpeg"]);
export type PdfCoreImageType = (typeof PdfCoreImageTypeSchema)["Type"];
export const PDF_CORE_DEFAULT_PAGE_IMAGE_TYPE: PdfCoreImageType = "image/png";

export const PdfCorePaintOptionsSchema = Schema.Struct({
  scale: Schema.optional(renderScaleSchema),
  type: Schema.optional(PdfCoreImageTypeSchema),
  quality: Schema.optional(Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 }))),
});
export type PdfCorePaintOptions = (typeof PdfCorePaintOptionsSchema)["Type"];

export const PdfCoreTextSchema = Schema.Array(Schema.String);
export type PdfCoreText = (typeof PdfCoreTextSchema)["Type"];

export const PdfCoreCellSchema = Schema.Struct({
  pageIndex: Schema.optional(pageIndexSchema),
  row: pageIndexSchema,
  col: pageIndexSchema,
  rowSpan: pageIndexSchema,
  colSpan: pageIndexSchema,
  bbox: PdfCoreBoxSchema,
  text: Schema.String,
});
export type PdfCoreCell = (typeof PdfCoreCellSchema)["Type"];

export const PdfCoreTableSchema = Schema.Struct({
  pages: Schema.optional(Schema.Array(pageIndexSchema)),
  pageIndex: pageIndexSchema,
  bbox: PdfCoreBoxSchema,
  rows: pageIndexSchema,
  cols: pageIndexSchema,
  cells: Schema.Array(PdfCoreCellSchema),
});
export type PdfCoreTable = (typeof PdfCoreTableSchema)["Type"];

export const PdfCoreTablesSchema = Schema.Array(PdfCoreTableSchema);
export type PdfCoreTables = (typeof PdfCoreTablesSchema)["Type"];

export const PdfCoreDisplayListSchema = Schema.Struct({
  pageIndex: pageIndexSchema,
  view: PdfCoreBoxSchema,
  rotate: Schema.Int,
  scale: renderScaleSchema,
  ops: Schema.instanceOf(Uint8Array),
  blobs: Schema.Array(Schema.instanceOf(Uint8Array)),
});
export type PdfCoreDisplayList = (typeof PdfCoreDisplayListSchema)["Type"];

export const PdfCoreDisplayListsSchema = Schema.Array(PdfCoreDisplayListSchema);
export type PdfCoreDisplayLists = (typeof PdfCoreDisplayListsSchema)["Type"];

const optimizeCountSchema = Schema.Int.check(
  Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
);

export const PdfCoreOptimizeSanitizeSchema = Schema.Struct({
  embeddedFiles: Schema.optional(Schema.Boolean),
  info: Schema.optional(Schema.Boolean),
  javascript: Schema.optional(Schema.Boolean),
  pieceInfo: Schema.optional(Schema.Boolean),
  thumbnails: Schema.optional(Schema.Boolean),
  xmpMetadata: Schema.optional(Schema.Boolean),
});
export type PdfCoreOptimizeSanitize = (typeof PdfCoreOptimizeSanitizeSchema)["Type"];

export const PdfCoreOptimizeOptionsSchema = Schema.Struct({
  invalidateSignatures: Schema.optional(Schema.Boolean),
  jpegQuality: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 }))),
  maxImageDpi: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 2400 }))),
  sanitize: Schema.optional(PdfCoreOptimizeSanitizeSchema),
});
export type PdfCoreOptimizeOptions = (typeof PdfCoreOptimizeOptionsSchema)["Type"];

export const PdfCoreOptimizeStatsSchema = Schema.Struct({
  duplicateBytesAfter: optimizeCountSchema,
  duplicateBytesBefore: optimizeCountSchema,
  duplicatesMerged: optimizeCountSchema,
  embeddedFilesRemoved: optimizeCountSchema,
  imageBytesAfter: optimizeCountSchema,
  imageBytesBefore: optimizeCountSchema,
  imagesDownsampled: optimizeCountSchema,
  imagesSeen: optimizeCountSchema,
  infoRemoved: optimizeCountSchema,
  inputBytes: optimizeCountSchema,
  javascriptRemoved: optimizeCountSchema,
  metadataBytesBefore: optimizeCountSchema,
  metadataEntriesRemoved: optimizeCountSchema,
  objectsAfter: optimizeCountSchema,
  objectsBefore: optimizeCountSchema,
  objectsDropped: optimizeCountSchema,
  outputBytes: optimizeCountSchema,
  pieceInfoRemoved: optimizeCountSchema,
  recompressedBytesAfter: optimizeCountSchema,
  recompressedBytesBefore: optimizeCountSchema,
  streamsRecompressed: optimizeCountSchema,
  streamsSeen: optimizeCountSchema,
  thumbnailsRemoved: optimizeCountSchema,
  xmpMetadataRemoved: optimizeCountSchema,
});
export type PdfCoreOptimizeStats = (typeof PdfCoreOptimizeStatsSchema)["Type"];

export const PdfCoreOptimizeResultSchema = Schema.Struct({
  bytes: Schema.instanceOf(Uint8Array),
  stats: PdfCoreOptimizeStatsSchema,
});
export type PdfCoreOptimizeResult = (typeof PdfCoreOptimizeResultSchema)["Type"];

export const PdfCoreTargetSizeResultSchema = Schema.Struct({
  achieved: Schema.Boolean,
  appliedDpi: Schema.optional(Schema.Int.check(Schema.isGreaterThan(0))),
  appliedQuality: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 }))),
  bytes: Schema.instanceOf(Uint8Array<ArrayBuffer>),
  finalBytes: optimizeCountSchema,
  originalBytes: optimizeCountSchema,
});
export type PdfCoreTargetSizeResult = (typeof PdfCoreTargetSizeResultSchema)["Type"];

const colorChannelSchema = Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 }));
export const PdfCoreRgbColorSchema = Schema.Struct({
  red: colorChannelSchema,
  green: colorChannelSchema,
  blue: colorChannelSchema,
});
export type PdfCoreRgbColor = (typeof PdfCoreRgbColorSchema)["Type"];

export const PdfCorePageNumberPositionSchema = Schema.Literals([
  "bottomCenter",
  "bottomLeft",
  "bottomRight",
  "topCenter",
  "topLeft",
  "topRight",
]);
export type PdfCorePageNumberPosition = (typeof PdfCorePageNumberPositionSchema)["Type"];

export const PdfCoreOverlayLayerSchema = Schema.Literals(["above", "behind"]);
export type PdfCoreOverlayLayer = (typeof PdfCoreOverlayLayerSchema)["Type"];

const overlayPageRangeSchema = Schema.Struct({
  start: pageIndexSchema,
  end: pageIndexSchema,
});
const overlayPageRangesSchema = Schema.NonEmptyArray(overlayPageRangeSchema);

export const PdfCorePageNumbersOptionsSchema = Schema.Struct({
  bold: Schema.optional(Schema.Boolean),
  color: Schema.optional(PdfCoreRgbColorSchema),
  fontSize: Schema.optional(Schema.Finite.check(Schema.isBetween({ minimum: 4, maximum: 200 }))),
  format: Schema.optional(Schema.NonEmptyString),
  margin: Schema.optional(Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 720 }))),
  opacity: Schema.optional(Schema.Finite.check(Schema.isBetween({ minimum: 0.05, maximum: 1 }))),
  pages: Schema.optional(overlayPageRangesSchema),
  position: Schema.optional(PdfCorePageNumberPositionSchema),
  skipFirstPage: Schema.optional(Schema.Boolean),
  startPage: Schema.optional(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: maxUint32 })),
  ),
});
export type PdfCorePageNumbersOptions = (typeof PdfCorePageNumbersOptionsSchema)["Type"];

export const PdfCoreWatermarkOptionsSchema = Schema.Struct({
  angleDegrees: Schema.optional(
    Schema.Finite.check(Schema.isBetween({ minimum: -360, maximum: 360 })),
  ),
  bold: Schema.optional(Schema.Boolean),
  color: Schema.optional(PdfCoreRgbColorSchema),
  fontSize: Schema.optional(Schema.Finite.check(Schema.isBetween({ minimum: 4, maximum: 500 }))),
  layer: Schema.optional(PdfCoreOverlayLayerSchema),
  opacity: Schema.optional(Schema.Finite.check(Schema.isBetween({ minimum: 0.05, maximum: 1 }))),
  pages: Schema.optional(overlayPageRangesSchema),
  text: Schema.NonEmptyString,
  tiled: Schema.optional(Schema.Boolean),
});
export type PdfCoreWatermarkOptions = (typeof PdfCoreWatermarkOptionsSchema)["Type"];

export const PdfCoreOverlayOptionsSchema = Schema.Struct({
  invalidateSignatures: Schema.optional(Schema.Boolean),
  pageNumbers: Schema.optional(PdfCorePageNumbersOptionsSchema),
  watermark: Schema.optional(PdfCoreWatermarkOptionsSchema),
});
export type PdfCoreOverlayOptions = (typeof PdfCoreOverlayOptionsSchema)["Type"];

export const PdfCorePageRedactionSchema = Schema.Struct({
  pageIndex: pageIndexSchema,
  rects: Schema.Array(PdfCoreBoxSchema),
});
export type PdfCorePageRedaction = (typeof PdfCorePageRedactionSchema)["Type"];

export const PdfCoreRedactionRequestSchema = Schema.Struct({
  fillColor: Schema.optional(
    Schema.Tuple([colorChannelSchema, colorChannelSchema, colorChannelSchema]),
  ),
  invalidateSignatures: Schema.optional(Schema.Boolean),
  label: Schema.optional(Schema.String),
  stripMetadata: Schema.optional(Schema.Boolean),
  targets: Schema.Array(PdfCorePageRedactionSchema),
});
export type PdfCoreRedactionRequest = (typeof PdfCoreRedactionRequestSchema)["Type"];

export const PdfCoreRedactionReportSchema = Schema.Struct({
  bytes: Schema.instanceOf(Uint8Array<ArrayBuffer>),
  redactedImageOps: optimizeCountSchema,
  redactedPages: optimizeCountSchema,
  redactedTextOps: optimizeCountSchema,
});
export type PdfCoreRedactionReport = (typeof PdfCoreRedactionReportSchema)["Type"];

export const PdfCoreOcrLayerWordSchema = Schema.Struct({
  rect: PdfCoreBoxSchema,
  text: Schema.String,
});
export type PdfCoreOcrLayerWord = (typeof PdfCoreOcrLayerWordSchema)["Type"];

export const PdfCoreOcrLayerPageSchema = Schema.Struct({
  pageIndex: pageIndexSchema,
  words: Schema.Array(PdfCoreOcrLayerWordSchema),
});
export type PdfCoreOcrLayerPage = (typeof PdfCoreOcrLayerPageSchema)["Type"];

export const PdfCoreOcrLayerPagesSchema = Schema.Array(PdfCoreOcrLayerPageSchema);
export type PdfCoreOcrLayerPages = (typeof PdfCoreOcrLayerPagesSchema)["Type"];

export const PdfCoreOcrLayerOptionsSchema = Schema.Struct({
  invalidateSignatures: Schema.optional(Schema.Boolean),
});
export type PdfCoreOcrLayerOptions = (typeof PdfCoreOcrLayerOptionsSchema)["Type"];

export const PdfCoreDiffOptionsSchema = Schema.Struct({
  checkVisual: Schema.optional(Schema.Boolean),
  pixelTolerance: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 255 }))),
  renderScale: Schema.optional(
    Schema.Finite.check(Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(16)),
  ),
});
export type PdfCoreDiffOptions = (typeof PdfCoreDiffOptionsSchema)["Type"];

export const PdfCoreDiffChangeKindSchema = Schema.Literals(["added", "modified", "removed"]);
export type PdfCoreDiffChangeKind = (typeof PdfCoreDiffChangeKindSchema)["Type"];

export const PdfCoreTextDiffChangeSchema = Schema.Struct({
  hasNumericChange: Schema.Boolean,
  kind: PdfCoreDiffChangeKindSchema,
  leftText: Schema.optional(Schema.String),
  rightText: Schema.optional(Schema.String),
});
export type PdfCoreTextDiffChange = (typeof PdfCoreTextDiffChangeSchema)["Type"];

export const PdfCorePageDiffStatusSchema = Schema.Literals([
  "identical",
  "textChanged",
  "visualOnlyChanged",
  "textAndVisualChanged",
  "addedPage",
  "removedPage",
]);
export type PdfCorePageDiffStatus = (typeof PdfCorePageDiffStatusSchema)["Type"];

export const PdfCorePageDiffSchema = Schema.Struct({
  changedRegions: Schema.Array(PdfCoreBoxSchema),
  pageIndex: pageIndexSchema,
  status: PdfCorePageDiffStatusSchema,
  textChanges: Schema.Array(PdfCoreTextDiffChangeSchema),
  visualDiffRatio: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
});
export type PdfCorePageDiff = (typeof PdfCorePageDiffSchema)["Type"];

export const PdfCoreDiffReportSchema = Schema.Struct({
  identical: Schema.Boolean,
  leftPages: pageIndexSchema,
  pages: Schema.Array(PdfCorePageDiffSchema),
  rightPages: pageIndexSchema,
});
export type PdfCoreDiffReport = (typeof PdfCoreDiffReportSchema)["Type"];

export const PdfCoreSanitizeOptionsSchema = Schema.Struct({
  invalidateSignatures: Schema.optional(Schema.Boolean),
  stripActions: Schema.optional(Schema.Boolean),
  stripAttachments: Schema.optional(Schema.Boolean),
  stripHiddenText: Schema.optional(Schema.Boolean),
  stripJavascript: Schema.optional(Schema.Boolean),
  stripMetadata: Schema.optional(Schema.Boolean),
});
export type PdfCoreSanitizeOptions = (typeof PdfCoreSanitizeOptionsSchema)["Type"];

export const PdfCoreSanitizeStatsSchema = Schema.Struct({
  actionsRemoved: optimizeCountSchema,
  attachmentsRemoved: optimizeCountSchema,
  hiddenTextOpsRemoved: optimizeCountSchema,
  javascriptRemoved: optimizeCountSchema,
  metadataRemoved: optimizeCountSchema,
});
export type PdfCoreSanitizeStats = (typeof PdfCoreSanitizeStatsSchema)["Type"];

export const PdfCoreSanitizeResultSchema = Schema.Struct({
  bytes: Schema.instanceOf(Uint8Array<ArrayBuffer>),
  stats: PdfCoreSanitizeStatsSchema,
});
export type PdfCoreSanitizeResult = (typeof PdfCoreSanitizeResultSchema)["Type"];

export const PDF_CORE_MAX_LAZY_BYTES = 512 * 1024 * 1024;
export const PdfCoreLazyOptionsSchema = Schema.Struct({
  allowFullRead: Schema.optional(Schema.Boolean),
  maxCachedBytes: Schema.optional(
    Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: PDF_CORE_MAX_LAZY_BYTES })),
  ),
  pageLimit: Schema.optional(pageIndexSchema),
  probeBytes: Schema.optional(
    Schema.Int.check(Schema.isBetween({ minimum: 128, maximum: 1024 * 1024 })),
  ),
  gapBytes: Schema.optional(
    Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 1024 * 1024 })),
  ),
  maxRoundBytes: Schema.optional(
    Schema.Int.check(Schema.isBetween({ minimum: 128, maximum: 64 * 1024 * 1024 })),
  ),
});
export type PdfCoreLazyOptions = (typeof PdfCoreLazyOptionsSchema)["Type"];
export const PdfCoreLazyStatsSchema = Schema.Struct({
  bytesRead: Schema.Int,
  cachedBytes: Schema.Int,
  rounds: Schema.Int,
  strategy: Schema.Literals(["lazy", "fallback"]),
});
export type PdfCoreLazyStats = (typeof PdfCoreLazyStatsSchema)["Type"];

export const PdfCoreRangeSizeSchema = safeOffsetSchema;

export const PdfCoreDocumentOptionsSchema = Schema.Struct({
  annotationPages: Schema.optional(Schema.Array(pageIndexSchema)),
  fieldNamePrefix: Schema.optional(Schema.String.check(Schema.isMinLength(1))),
});
export type PdfCoreDocumentOptions = (typeof PdfCoreDocumentOptionsSchema)["Type"];

export const PdfCoreDocumentPageSchema = Schema.Struct({
  ref: Schema.optional(PdfCoreObjectRefSchema),
  mediaBox: PdfCoreBoxSchema,
  cropBox: PdfCoreBoxSchema,
  rotate: Schema.Int,
  userUnit: Schema.optional(Schema.Finite.check(Schema.isGreaterThan(0))),
  annotationCount: byteOffsetSchema,
});
export type PdfCoreDocumentPage = (typeof PdfCoreDocumentPageSchema)["Type"];

export const PdfCoreFieldTargetSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("widget") }),
  Schema.Struct({ kind: Schema.Literal("widgetParent") }),
  Schema.Struct({ kind: Schema.Literal("object"), ref: PdfCoreObjectRefSchema }),
]);
export type PdfCoreFieldTarget = (typeof PdfCoreFieldTargetSchema)["Type"];

export const PdfCoreSignatureSlotFailureSchema = Schema.Literals([
  "cyclic",
  "invalidParent",
  "depth",
]);
export type PdfCoreSignatureSlotFailure = (typeof PdfCoreSignatureSlotFailureSchema)["Type"];

export const PdfCoreSignatureSlotSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("none") }),
  Schema.Struct({ kind: Schema.Literal("open"), field: PdfCoreFieldTargetSchema }),
  Schema.Struct({
    kind: Schema.Literal("malformed"),
    reason: PdfCoreSignatureSlotFailureSchema,
  }),
]);
export type PdfCoreSignatureSlot = (typeof PdfCoreSignatureSlotSchema)["Type"];

export const PdfCoreAnnotationSchema = Schema.Struct({
  pageIndex: pageIndexSchema,
  index: byteOffsetSchema,
  ref: Schema.optional(PdfCoreObjectRefSchema),
  widget: Schema.Boolean,
  titled: Schema.Boolean,
  rect: Schema.optional(PdfCoreBoxSchema),
  uri: Schema.optional(Schema.String),
  signatureSlot: PdfCoreSignatureSlotSchema,
});
export type PdfCoreAnnotation = (typeof PdfCoreAnnotationSchema)["Type"];

export const PdfCoreFieldNameFailureSchema = Schema.Literals([
  "depth",
  "nodeBudget",
  "cyclic",
  "nameLength",
  "qualifiedNameLength",
  "characterBudget",
]);
export type PdfCoreFieldNameFailure = (typeof PdfCoreFieldNameFailureSchema)["Type"];

export const PdfCoreFieldNameSchema = Schema.Union([
  Schema.Struct({ _tag: Schema.Literal("available"), name: Schema.String }),
  Schema.Struct({ _tag: Schema.Literal("failed"), reason: PdfCoreFieldNameFailureSchema }),
]);
export type PdfCoreFieldName = (typeof PdfCoreFieldNameSchema)["Type"];

export const PdfCoreDocumentSchema = Schema.Struct({
  nextObjectNumber: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: maxUint32 })),
  acroForm: Schema.Boolean,
  pages: Schema.Array(PdfCoreDocumentPageSchema),
  annotations: Schema.Array(PdfCoreAnnotationSchema),
  fieldName: Schema.optional(PdfCoreFieldNameSchema),
});
export type PdfCoreDocument = (typeof PdfCoreDocumentSchema)["Type"];

const pdfKeySchema = Schema.String.check(Schema.isMinLength(1));

export const PdfCoreEditTargetSchema = Schema.Struct({
  base: Schema.Union([
    Schema.Struct({ kind: Schema.Literal("catalog") }),
    Schema.Struct({ kind: Schema.Literal("page"), pageIndex: pageIndexSchema }),
    Schema.Struct({ kind: Schema.Literal("object"), ref: PdfCoreObjectRefSchema }),
  ]),
  path: Schema.optional(Schema.Array(Schema.Union([pdfKeySchema, byteOffsetSchema]))),
});
export type PdfCoreEditTarget = (typeof PdfCoreEditTargetSchema)["Type"];

export const PdfCoreResourceCategorySchema = Schema.Literals([
  "Font",
  "XObject",
  "ExtGState",
  "ColorSpace",
  "Pattern",
  "Shading",
  "Properties",
]);
export type PdfCoreResourceCategory = (typeof PdfCoreResourceCategorySchema)["Type"];

export const PdfCoreStandardFontSchema = Schema.Literals([
  "Courier",
  "Courier-Bold",
  "Courier-BoldOblique",
  "Courier-Oblique",
  "Helvetica",
  "Helvetica-Bold",
  "Helvetica-BoldOblique",
  "Helvetica-Oblique",
  "Times-Roman",
  "Times-Bold",
  "Times-BoldItalic",
  "Times-Italic",
  "Symbol",
  "ZapfDingbats",
]);
export type PdfCoreStandardFont = (typeof PdfCoreStandardFontSchema)["Type"];

export const PdfCoreEditOperationSchema = Schema.Union([
  Schema.Struct({
    op: Schema.Literal("setObject"),
    ref: PdfCoreObjectRefSchema,
    value: Schema.String,
  }),
  Schema.Struct({
    op: Schema.Literal("setStream"),
    ref: PdfCoreObjectRefSchema,
    dict: Schema.String,
    data: Schema.Uint8Array,
    compress: Schema.optional(Schema.Boolean),
  }),
  Schema.Struct({
    op: Schema.Literal("set"),
    target: PdfCoreEditTargetSchema,
    key: pdfKeySchema,
    value: Schema.String,
  }),
  Schema.Struct({
    op: Schema.Literal("remove"),
    target: PdfCoreEditTargetSchema,
    key: pdfKeySchema,
  }),
  Schema.Struct({
    op: Schema.Literal("append"),
    target: PdfCoreEditTargetSchema,
    key: pdfKeySchema,
    value: Schema.String,
  }),
  Schema.Struct({
    op: Schema.Literal("removeItem"),
    target: PdfCoreEditTargetSchema,
    key: pdfKeySchema,
    value: Schema.String,
  }),
  Schema.Struct({
    op: Schema.Literal("setFlags"),
    target: PdfCoreEditTargetSchema,
    key: pdfKeySchema,
    flags: byteOffsetSchema,
  }),
  Schema.Struct({
    op: Schema.Literal("appendContent"),
    pageIndex: pageIndexSchema,
    ref: PdfCoreObjectRefSchema,
    wrapRef: Schema.optional(PdfCoreObjectRefSchema),
    data: Schema.Uint8Array,
    compress: Schema.optional(Schema.Boolean),
  }),
  Schema.Struct({
    op: Schema.Literal("addResource"),
    pageIndex: pageIndexSchema,
    category: PdfCoreResourceCategorySchema,
    name: pdfKeySchema,
    value: Schema.String,
  }),
  Schema.Struct({
    op: Schema.Literal("image"),
    ref: PdfCoreObjectRefSchema,
    softMaskRef: Schema.optional(PdfCoreObjectRefSchema),
    width: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: maxUint32 })),
    height: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: maxUint32 })),
    colorSpace: Schema.Literals(["gray", "rgb"]),
    alpha: Schema.Boolean,
    samples: Schema.Uint8Array,
  }),
  Schema.Struct({
    op: Schema.Literal("png"),
    ref: PdfCoreObjectRefSchema,
    softMaskRef: Schema.optional(PdfCoreObjectRefSchema),
    png: Schema.Uint8Array,
  }),
  Schema.Struct({
    op: Schema.Literal("standardFont"),
    ref: PdfCoreObjectRefSchema,
    baseFont: PdfCoreStandardFontSchema,
  }),
  Schema.Struct({
    op: Schema.Literal("signature"),
    ref: PdfCoreObjectRefSchema,
    contentsLength: Schema.Int.check(
      Schema.isBetween({ minimum: 1, maximum: MAX_PDF_CORE_SIGNATURE_CONTENTS }),
    ),
    entries: Schema.String,
  }),
  Schema.Struct({ op: Schema.Literal("repairCatalog") }),
]);
export type PdfCoreEditOperation = (typeof PdfCoreEditOperationSchema)["Type"];

export const PdfCoreEditOperationsSchema = Schema.Array(PdfCoreEditOperationSchema);
export type PdfCoreEditOperations = (typeof PdfCoreEditOperationsSchema)["Type"];

export const PdfCoreWriteModeSchema = Schema.Literals(["auto", "incremental", "rewrite"]);
export type PdfCoreWriteMode = (typeof PdfCoreWriteModeSchema)["Type"];

export const PdfCoreEditOptionsSchema = Schema.Struct({
  mode: Schema.optional(PdfCoreWriteModeSchema),
  objectStreams: Schema.optional(Schema.Boolean),
});
export type PdfCoreEditOptions = (typeof PdfCoreEditOptionsSchema)["Type"];

export const PdfCoreMergeSourceSchema = Schema.Struct({
  pdf: Schema.Uint8Array,
  pageIndexes: Schema.optional(Schema.Array(pageIndexSchema)),
});
export type PdfCoreMergeSource = (typeof PdfCoreMergeSourceSchema)["Type"];

export const PdfCoreMergeSourcesSchema = Schema.Array(PdfCoreMergeSourceSchema).check(
  Schema.isMinLength(1),
);
export type PdfCoreMergeSources = (typeof PdfCoreMergeSourcesSchema)["Type"];

export const PdfCoreMergeOptionsSchema = Schema.Struct({
  dropWidgets: Schema.optional(Schema.Boolean),
  objectStreams: Schema.optional(Schema.Boolean),
});
export type PdfCoreMergeOptions = (typeof PdfCoreMergeOptionsSchema)["Type"];

export const MAX_PDF_CORE_PAGE_SIDE = 14_400;

const pageSideSchema = Schema.Finite.check(
  Schema.isGreaterThan(0),
  Schema.isLessThanOrEqualTo(MAX_PDF_CORE_PAGE_SIDE),
);

const pdfCorePageRangeSchema = Schema.Struct({
  end: pageIndexSchema,
  start: pageIndexSchema,
});
const pdfCorePageRangesSchema = Schema.NonEmptyArray(pdfCorePageRangeSchema);
const pdfCorePositivePageCountSchema = Schema.Int.check(
  Schema.isBetween({ minimum: 1, maximum: maxUint32 }),
);

export const PdfCoreTransformStepSchema = Schema.Union([
  Schema.Struct({
    op: Schema.Literal("crop"),
    pages: pdfCorePageRangesSchema,
    rectangle: PdfCoreBoxSchema,
  }),
  Schema.Struct({ op: Schema.Literal("delete"), ranges: pdfCorePageRangesSchema }),
  Schema.Struct({ op: Schema.Literal("flatten") }),
  Schema.Struct({
    at: pageIndexSchema,
    op: Schema.Literal("insertBlank"),
    size: Schema.optional(Schema.Struct({ height: pageSideSchema, width: pageSideSchema })),
  }),
  Schema.Struct({ op: Schema.Literal("reorder"), order: Schema.NonEmptyArray(pageIndexSchema) }),
  Schema.Struct({
    degrees: Schema.Literals([90, 180, 270]),
    op: Schema.Literal("rotate"),
    pages: pdfCorePageRangesSchema,
  }),
  Schema.Struct({ op: Schema.Literal("select"), ranges: pdfCorePageRangesSchema }),
]);
export type PdfCoreTransformStep = (typeof PdfCoreTransformStepSchema)["Type"];

export const PdfCoreTransformStepsSchema = Schema.Array(PdfCoreTransformStepSchema);
export type PdfCoreTransformSteps = (typeof PdfCoreTransformStepsSchema)["Type"];

export const PdfCoreTransformOptionsSchema = Schema.Struct({
  invalidateSignatures: Schema.optional(Schema.Boolean),
});
export type PdfCoreTransformOptions = (typeof PdfCoreTransformOptionsSchema)["Type"];

export const PdfCoreSplitPlanSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("everyPages"), pages: pdfCorePositivePageCountSchema }),
  Schema.Struct({
    kind: Schema.Literal("maxBytes"),
    maxBytes: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER })),
  }),
  Schema.Struct({ kind: Schema.Literal("ranges"), ranges: pdfCorePageRangesSchema }),
]);
export type PdfCoreSplitPlan = (typeof PdfCoreSplitPlanSchema)["Type"];

export const PdfCoreSplitOptionsSchema = Schema.Struct({
  invalidateSignatures: Schema.optional(Schema.Boolean),
});
export type PdfCoreSplitOptions = (typeof PdfCoreSplitOptionsSchema)["Type"];

export const PdfCoreSplitDocumentsSchema = Schema.NonEmptyArray(
  Schema.Struct({
    bytes: Schema.instanceOf(Uint8Array<ArrayBuffer>),
    overBudget: Schema.Boolean,
  }),
);
export type PdfCoreSplitDocuments = (typeof PdfCoreSplitDocumentsSchema)["Type"];

export const PdfCoreCreateOptionsSchema = Schema.Struct({
  pages: Schema.NonEmptyArray(
    Schema.Struct({ width: pageSideSchema, height: pageSideSchema }),
  ).check(Schema.isMaxLength(10_000)),
});
export type PdfCoreCreateOptions = (typeof PdfCoreCreateOptionsSchema)["Type"];

export const PdfCoreWinAnsiFontSchema = Schema.Literals([
  "Courier",
  "Courier-Bold",
  "Courier-BoldOblique",
  "Courier-Oblique",
  "Helvetica",
  "Helvetica-Bold",
  "Helvetica-BoldOblique",
  "Helvetica-Oblique",
  "Times-Roman",
  "Times-Bold",
  "Times-BoldItalic",
  "Times-Italic",
]);
export type PdfCoreWinAnsiFont = (typeof PdfCoreWinAnsiFontSchema)["Type"];

export const PdfCoreFontMetricsSchema = Schema.Struct({
  baseFont: PdfCoreWinAnsiFontSchema,
  unicode: Schema.instanceOf(Uint16Array),
  widths: Schema.instanceOf(Uint16Array),
});
export type PdfCoreFontMetrics = (typeof PdfCoreFontMetricsSchema)["Type"];

export const PdfCorePngSizeSchema = Schema.Struct({
  width: Schema.Int,
  height: Schema.Int,
});
export type PdfCorePngSize = (typeof PdfCorePngSizeSchema)["Type"];
