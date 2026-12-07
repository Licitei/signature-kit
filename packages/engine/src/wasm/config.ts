import { Schema } from "effect";

export const PdfCoreErrorCodeSchema = Schema.Literals([
  "pdfCore.WASM_LOAD_FAILED",
  "pdfCore.INVALID_PDF",
  "pdfCore.ENCRYPTED_PDF",
  "pdfCore.LIMIT_EXCEEDED",
  "pdfCore.UNSUPPORTED_FEATURE",
  "pdfCore.INVALID_OPTIONS",
  "pdfCore.PAINT_FAILED",
  "pdfCore.RANGE_READ_FAILED",
  "pdfCore.DOCUMENT_CLOSED",
  "pdfCore.DAMAGED_XREF",
  "pdfCore.SIGNED_PDF",
  "pdfCore.DOCUMENT_LOCKED",
  "pdfCore.FIELD_AMBIGUOUS",
  "pdfCore.FIELD_NOT_FOUND",
  "pdfCore.FIELD_SIGNED",
  "pdfCore.PAGE_OUT_OF_RANGE",
  "pdfCore.INCOMPLETE_REVISION",
]);
export type PdfCoreErrorCode = (typeof PdfCoreErrorCodeSchema)["Type"];

export const PdfCoreErrorCodeValue = {
  wasmLoadFailed: "pdfCore.WASM_LOAD_FAILED",
  invalidPdf: "pdfCore.INVALID_PDF",
  encryptedPdf: "pdfCore.ENCRYPTED_PDF",
  limitExceeded: "pdfCore.LIMIT_EXCEEDED",
  unsupportedFeature: "pdfCore.UNSUPPORTED_FEATURE",
  invalidOptions: "pdfCore.INVALID_OPTIONS",
  paintFailed: "pdfCore.PAINT_FAILED",
  rangeReadFailed: "pdfCore.RANGE_READ_FAILED",
  documentClosed: "pdfCore.DOCUMENT_CLOSED",
  damagedXref: "pdfCore.DAMAGED_XREF",
  signedPdf: "pdfCore.SIGNED_PDF",
  documentLocked: "pdfCore.DOCUMENT_LOCKED",
  fieldAmbiguous: "pdfCore.FIELD_AMBIGUOUS",
  fieldNotFound: "pdfCore.FIELD_NOT_FOUND",
  fieldSigned: "pdfCore.FIELD_SIGNED",
  pageOutOfRange: "pdfCore.PAGE_OUT_OF_RANGE",
  incompleteRevision: "pdfCore.INCOMPLETE_REVISION",
} satisfies Record<string, PdfCoreErrorCode>;

export const PdfCoreErrorMessageLocaleSchema = Schema.Literals(["en-US", "pt-BR"]);
export type PdfCoreErrorMessageLocale = (typeof PdfCoreErrorMessageLocaleSchema)["Type"];
export const PdfCoreErrorMessagesSchema = Schema.Record(
  PdfCoreErrorMessageLocaleSchema,
  Schema.Record(PdfCoreErrorCodeSchema, Schema.String),
);
export type PdfCoreErrorMessages = (typeof PdfCoreErrorMessagesSchema)["Type"];

export const pdfCoreErrorMessages = {
  "en-US": {
    "pdfCore.WASM_LOAD_FAILED": "The PDF core WebAssembly module could not be loaded.",
    "pdfCore.INVALID_PDF": "Invalid PDF document.",
    "pdfCore.ENCRYPTED_PDF": "The operation could not process this encrypted PDF.",
    "pdfCore.LIMIT_EXCEEDED": "The PDF document exceeds a processing limit.",
    "pdfCore.UNSUPPORTED_FEATURE": "The PDF document uses an unsupported feature.",
    "pdfCore.INVALID_OPTIONS": "Invalid PDF options.",
    "pdfCore.PAINT_FAILED": "The PDF page could not be painted.",
    "pdfCore.RANGE_READ_FAILED": "The PDF byte range could not be read.",
    "pdfCore.DOCUMENT_CLOSED": "The PDF document is closed.",
    "pdfCore.DAMAGED_XREF":
      "The PDF cross-reference chain is damaged, so changes cannot be appended without rewriting the file.",
    "pdfCore.SIGNED_PDF": "The PDF contains signatures, and this operation would invalidate them.",
    "pdfCore.DOCUMENT_LOCKED": "DocMDP or FieldMDP permissions forbid this change.",
    "pdfCore.FIELD_AMBIGUOUS": "The signature field name is already used or ambiguous.",
    "pdfCore.FIELD_NOT_FOUND":
      "The signature field is missing or is not a terminal signature field.",
    "pdfCore.FIELD_SIGNED": "The signature field is already signed.",
    "pdfCore.PAGE_OUT_OF_RANGE": "The page index is outside the PDF document.",
    "pdfCore.INCOMPLETE_REVISION": "The byte offset does not end a complete PDF revision.",
  },
  "pt-BR": {
    "pdfCore.WASM_LOAD_FAILED": "Não foi possível carregar o módulo WebAssembly do núcleo PDF.",
    "pdfCore.INVALID_PDF": "Documento PDF inválido.",
    "pdfCore.ENCRYPTED_PDF": "A operação não pôde processar este PDF criptografado.",
    "pdfCore.LIMIT_EXCEEDED": "O documento PDF excede um limite de processamento.",
    "pdfCore.UNSUPPORTED_FEATURE": "O documento PDF usa um recurso não suportado.",
    "pdfCore.INVALID_OPTIONS": "Opções de PDF inválidas.",
    "pdfCore.PAINT_FAILED": "Não foi possível desenhar a página do PDF.",
    "pdfCore.RANGE_READ_FAILED": "Não foi possível ler o intervalo de bytes do PDF.",
    "pdfCore.DOCUMENT_CLOSED": "O documento PDF está fechado.",
    "pdfCore.DAMAGED_XREF":
      "A tabela de referências cruzadas do PDF está danificada; não é possível acrescentar alterações sem reescrever o arquivo.",
    "pdfCore.SIGNED_PDF": "O PDF contém assinaturas, e esta operação as invalidaria.",
    "pdfCore.DOCUMENT_LOCKED": "As permissões DocMDP ou FieldMDP do PDF impedem esta alteração.",
    "pdfCore.FIELD_AMBIGUOUS": "O nome do campo de assinatura já existe ou é ambíguo.",
    "pdfCore.FIELD_NOT_FOUND":
      "O campo de assinatura não existe ou não é um campo de assinatura terminal.",
    "pdfCore.FIELD_SIGNED": "O campo de assinatura já está assinado.",
    "pdfCore.PAGE_OUT_OF_RANGE": "O índice da página está fora do documento PDF.",
    "pdfCore.INCOMPLETE_REVISION": "O deslocamento não termina uma revisão completa do PDF.",
  },
} satisfies Record<PdfCoreErrorMessageLocale, Record<PdfCoreErrorCode, string>>;

export const PdfCoreOperationSchema = Schema.Literals([
  "pdfCore.load",
  "pdfCore.openLazy",
  "pdfCore.readRange",
  "pdfCore.inspect",
  "pdfCore.text",
  "pdfCore.book",
  "pdfCore.findText",
  "pdfCore.tables",
  "pdfCore.pageDiagnostics",
  "pdfCore.render",
  "pdfCore.paint",
  "pdfCore.signatures",
  "pdfCore.openSigningDocument",
  "pdfCore.sha2",
  "pdfCore.signatureFields",
  "pdfCore.prepareSignature",
  "pdfCore.addSignatureFields",
  "pdfCore.revisionChanges",
  "pdfCore.readValidationData",
  "pdfCore.addValidationData",
  "pdfCore.prepareDocumentTimestamp",
  "pdfCore.addDocumentTimestamp",
  "pdfCore.revision",
  "pdfCore.document",
  "pdfCore.edit",
  "pdfCore.optimize",
  "pdfCore.merge",
  "pdfCore.transform",
  "pdfCore.split",
  "pdfCore.deflate",
  "pdfCore.create",
  "pdfCore.fontMetrics",
  "pdfCore.pngSize",
]);
export type PdfCoreOperation = (typeof PdfCoreOperationSchema)["Type"];
export const PdfCoreOperationValue = {
  load: "pdfCore.load",
  openLazy: "pdfCore.openLazy",
  readRange: "pdfCore.readRange",
  inspect: "pdfCore.inspect",
  text: "pdfCore.text",
  book: "pdfCore.book",
  findText: "pdfCore.findText",
  tables: "pdfCore.tables",
  pageDiagnostics: "pdfCore.pageDiagnostics",
  render: "pdfCore.render",
  paint: "pdfCore.paint",
  signatures: "pdfCore.signatures",
  openSigningDocument: "pdfCore.openSigningDocument",
  sha2: "pdfCore.sha2",
  signatureFields: "pdfCore.signatureFields",
  prepareSignature: "pdfCore.prepareSignature",
  addSignatureFields: "pdfCore.addSignatureFields",
  revisionChanges: "pdfCore.revisionChanges",
  readValidationData: "pdfCore.readValidationData",
  addValidationData: "pdfCore.addValidationData",
  prepareDocumentTimestamp: "pdfCore.prepareDocumentTimestamp",
  addDocumentTimestamp: "pdfCore.addDocumentTimestamp",
  revision: "pdfCore.revision",
  document: "pdfCore.document",
  edit: "pdfCore.edit",
  optimize: "pdfCore.optimize",
  merge: "pdfCore.merge",
  transform: "pdfCore.transform",
  split: "pdfCore.split",
  deflate: "pdfCore.deflate",
  create: "pdfCore.create",
  fontMetrics: "pdfCore.fontMetrics",
  pngSize: "pdfCore.pngSize",
} satisfies Record<string, PdfCoreOperation>;

export const PdfCoreSchemaNameSchema = Schema.Literals([
  "PdfCoreExports",
  "PdfCoreLazyOptions",
  "PdfCoreInspectOptions",
  "PdfCoreInspection",
  "PdfCoreTextOptions",
  "PdfCoreText",
  "PdfCoreFindTextOptions",
  "PdfCoreFindText",
  "PdfCoreTablesOptions",
  "PdfCoreTables",
  "PdfCorePageDiagnosticsOptions",
  "PdfCorePageDiagnostics",
  "PdfCoreRenderOptions",
  "PdfCoreDisplayLists",
  "PdfCorePaintOptions",
  "PdfCoreSignatureReport",
  "PdfCoreSignatureFields",
  "PdfCorePrepareSignatureRequest",
  "PdfCorePreparedSignature",
  "PdfCoreRevisionChanges",
  "PdfCoreValidationData",
  "PdfCoreRevisionEnd",
  "PdfCoreDocumentOptions",
  "PdfCoreDocument",
  "PdfCoreEditOperations",
  "PdfCoreEditOptions",
  "PdfCoreOptimizeOptions",
  "PdfCoreOptimizeResult",
  "PdfCoreMergeSources",
  "PdfCoreMergeOptions",
  "PdfCoreTransformSteps",
  "PdfCoreTransformOptions",
  "PdfCoreSplitPlan",
  "PdfCoreSplitOptions",
  "PdfCoreCreateOptions",
  "PdfCoreFontName",
]);
export type PdfCoreSchemaName = (typeof PdfCoreSchemaNameSchema)["Type"];
export const PdfCoreSchemaNameValue = {
  exports: "PdfCoreExports",
  lazyOptions: "PdfCoreLazyOptions",
  inspectOptions: "PdfCoreInspectOptions",
  inspection: "PdfCoreInspection",
  textOptions: "PdfCoreTextOptions",
  text: "PdfCoreText",
  findTextOptions: "PdfCoreFindTextOptions",
  findText: "PdfCoreFindText",
  tablesOptions: "PdfCoreTablesOptions",
  tables: "PdfCoreTables",
  pageDiagnosticsOptions: "PdfCorePageDiagnosticsOptions",
  pageDiagnostics: "PdfCorePageDiagnostics",
  renderOptions: "PdfCoreRenderOptions",
  displayLists: "PdfCoreDisplayLists",
  paintOptions: "PdfCorePaintOptions",
  signatureReport: "PdfCoreSignatureReport",
  signatureFields: "PdfCoreSignatureFields",
  prepareSignatureRequest: "PdfCorePrepareSignatureRequest",
  preparedSignature: "PdfCorePreparedSignature",
  revisionChanges: "PdfCoreRevisionChanges",
  validationData: "PdfCoreValidationData",
  revisionEnd: "PdfCoreRevisionEnd",
  documentOptions: "PdfCoreDocumentOptions",
  document: "PdfCoreDocument",
  editOperations: "PdfCoreEditOperations",
  editOptions: "PdfCoreEditOptions",
  optimizeOptions: "PdfCoreOptimizeOptions",
  optimizeResult: "PdfCoreOptimizeResult",
  mergeSources: "PdfCoreMergeSources",
  mergeOptions: "PdfCoreMergeOptions",
  transformSteps: "PdfCoreTransformSteps",
  transformOptions: "PdfCoreTransformOptions",
  splitPlan: "PdfCoreSplitPlan",
  splitOptions: "PdfCoreSplitOptions",
  createOptions: "PdfCoreCreateOptions",
  fontName: "PdfCoreFontName",
} satisfies Record<string, PdfCoreSchemaName>;

export class PdfCoreError extends Schema.TaggedError<
  PdfCoreError,
  { readonly brand: unique symbol }
>()("PdfCoreError", {
  code: PdfCoreErrorCodeSchema,
  operation: Schema.optional(PdfCoreOperationSchema),
  reason: Schema.optional(Schema.String),
  status: Schema.optional(Schema.Int),
  schemaName: Schema.optional(PdfCoreSchemaNameSchema),
  issueMessage: Schema.optional(Schema.String),
}) {
  get message(): string {
    return this.reason ?? pdfCoreErrorMessages["en-US"][this.code];
  }
}

const maxUint32 = 0xffff_ffff;
const pageIndexSchema = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: maxUint32 }));

export const PdfCoreInspectOptionsSchema = Schema.Struct({
  text: Schema.Boolean,
  links: Schema.Boolean,
  runs: Schema.optional(Schema.Boolean),
  pageIndexes: Schema.optional(Schema.Array(pageIndexSchema)),
});
export type PdfCoreInspectOptions = (typeof PdfCoreInspectOptionsSchema)["Type"];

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
export const PdfCoreTextOccurrenceSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("first") }),
  Schema.Struct({ kind: Schema.Literal("last") }),
  Schema.Struct({ kind: Schema.Literal("all") }),
  Schema.Struct({
    kind: Schema.Literal("index"),
    index: Schema.Int.check(Schema.isGreaterThan(0)),
  }),
]);
export type PdfCoreTextOccurrence = (typeof PdfCoreTextOccurrenceSchema)["Type"];

export const PdfCoreFindTextOptionsSchema = Schema.Struct({
  query: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096)),
  caseInsensitive: Schema.optional(Schema.Boolean),
  accentInsensitive: Schema.optional(Schema.Boolean),
  occurrence: Schema.optional(PdfCoreTextOccurrenceSchema),
  pageIndexes: Schema.optional(Schema.Array(pageIndexSchema)),
});
export type PdfCoreFindTextOptions = (typeof PdfCoreFindTextOptionsSchema)["Type"];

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

export const PdfCoreBoxSchema = Schema.Tuple([
  Schema.Finite,
  Schema.Finite,
  Schema.Finite,
  Schema.Finite,
]);
export type PdfCoreBox = (typeof PdfCoreBoxSchema)["Type"];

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

export const PdfCorePageSchema = Schema.Struct({
  mediaBox: PdfCoreBoxSchema,
  cropBox: PdfCoreBoxSchema,
  rotate: Schema.Int,
});
export type PdfCorePage = (typeof PdfCorePageSchema)["Type"];

export const PdfCoreLinkSchema = Schema.Struct({
  pageIndex: pageIndexSchema,
  uri: Schema.String,
  rect: PdfCoreBoxSchema,
});
export type PdfCoreLink = (typeof PdfCoreLinkSchema)["Type"];

export const PdfCoreTextPageSchema = Schema.Struct({
  pageIndex: pageIndexSchema,
  rects: Schema.instanceOf(Float64Array),
  text: Schema.String,
  offsets: Schema.instanceOf(Uint32Array),
  styles: Schema.instanceOf(Uint8Array),
});
export type PdfCoreTextPage = (typeof PdfCoreTextPageSchema)["Type"];

export const PdfCoreTextMatchSchema = Schema.Struct({
  pageIndex: pageIndexSchema,
  quads: Schema.Array(PdfCoreBoxSchema).check(Schema.isMinLength(1)),
});
export type PdfCoreTextMatch = (typeof PdfCoreTextMatchSchema)["Type"];

export const PdfCoreFindTextPageSchema = Schema.Struct({
  ...PdfCorePageSchema.fields,
  pageIndex: pageIndexSchema,
});
export type PdfCoreFindTextPage = (typeof PdfCoreFindTextPageSchema)["Type"];

export const PdfCoreFindTextSchema = Schema.Struct({
  pageCount: pageIndexSchema,
  pages: Schema.Array(PdfCoreFindTextPageSchema),
  matches: Schema.Array(PdfCoreTextMatchSchema),
});
export type PdfCoreFindText = (typeof PdfCoreFindTextSchema)["Type"];

export const PdfCoreInspectionSchema = Schema.Struct({
  pages: Schema.Array(PdfCorePageSchema),
  links: Schema.Array(PdfCoreLinkSchema),
  text: Schema.Array(PdfCoreTextPageSchema),
});
export type PdfCoreInspection = (typeof PdfCoreInspectionSchema)["Type"];

const isAllocFunction = (value: unknown): value is (length: number) => number =>
  typeof value === "function" && value.length === 1;
const isFreeFunction = (value: unknown): value is (pointer: number, length: number) => void =>
  typeof value === "function" && value.length === 2;
const isInspectFunction = (
  value: unknown,
): value is (
  pdfPointer: number,
  pdfLength: number,
  flags: number,
  pagesPointer: number,
  pagesLength: number,
) => number => typeof value === "function" && value.length === 5;
const isBookFunction = (
  value: unknown,
): value is (pdfPointer: number, pdfLength: number, start: number, end: number) => number =>
  typeof value === "function" && value.length === 4;
const isBookPlannedFunction = (
  value: unknown,
): value is (
  pdfPointer: number,
  pdfLength: number,
  planPointer: number,
  planLength: number,
  start: number,
  end: number,
) => number => typeof value === "function" && value.length === 6;
const isLazyBookFunction = (
  value: unknown,
): value is (handle: number, start: number, end: number) => number =>
  typeof value === "function" && value.length === 3;
const isTextFunction = isInspectFunction;
const isFindTextFunction = (
  value: unknown,
): value is (
  pdfPointer: number,
  pdfLength: number,
  flags: number,
  pagesPointer: number,
  pagesLength: number,
  queryPointer: number,
  queryLength: number,
  occurrence: number,
) => number => typeof value === "function" && value.length === 8;
const isRenderFunction = (
  value: unknown,
): value is (
  pdfPointer: number,
  pdfLength: number,
  flags: number,
  pagesPointer: number,
  pagesLength: number,
  scale: number,
) => number => typeof value === "function" && value.length === 6;
const isBufferFunction = (value: unknown): value is (pointer: number, length: number) => number =>
  typeof value === "function" && value.length === 2;
const isSignaturesFunction = (
  value: unknown,
): value is (pdfPointer: number, pdfLength: number, mode: number) => number =>
  typeof value === "function" && value.length === 3;
const isDocumentFunction = (
  value: unknown,
): value is (
  pdfPointer: number,
  pdfLength: number,
  flags: number,
  pagesPointer: number,
  pagesLength: number,
  prefixPointer: number,
  prefixLength: number,
) => number => typeof value === "function" && value.length === 7;
const isEditFunction = (
  value: unknown,
): value is (
  pdfPointer: number,
  pdfLength: number,
  operationsPointer: number,
  operationsLength: number,
) => number => typeof value === "function" && value.length === 4;

const isLazyOpenFunction = (
  value: unknown,
): value is (size: number, probe: number, gap: number, roundBytes: number) => number =>
  typeof value === "function" && value.length === 4;
const isLazyCloseFunction = (value: unknown): value is (handle: number) => void =>
  typeof value === "function" && value.length === 1;
const isLazyFullBytesFunction = (value: unknown): value is (handle: number) => number =>
  typeof value === "function" && value.length === 1;
const isLazyTrimFunction = (value: unknown): value is (handle: number, limit: number) => number =>
  typeof value === "function" && value.length === 2;
const isLazyFeedFunction = (
  value: unknown,
): value is (handle: number, offset: number, pointer: number, length: number) => number =>
  typeof value === "function" && value.length === 4;
const isLazyPlanFunction = (
  value: unknown,
): value is (
  handle: number,
  flags: number,
  pages: number,
  count: number,
  profile: number,
) => number => typeof value === "function" && value.length === 5;
const isLazyRunFunction = (
  value: unknown,
): value is (handle: number, profile: number, flags: number, scale: number) => number =>
  typeof value === "function" && value.length === 4;

const isSha2BlocksFunction = (
  value: unknown,
): value is (
  wide: number,
  statePointer: number,
  inputPointer: number,
  inputLength: number,
) => number => typeof value === "function" && value.length === 4;

export const PdfSigningExportsSchema = Schema.Struct({
  memory: Schema.instanceOf(WebAssembly.Memory),
  pdf_core_alloc: Schema.declare(isAllocFunction, { identifier: "pdf_core_alloc" }),
  pdf_core_free: Schema.declare(isFreeFunction, { identifier: "pdf_core_free" }),
  pdf_core_sha2: Schema.declare(isSha2BlocksFunction, {
    identifier: "pdf_core_sha2",
  }),
  pdf_core_inspect: Schema.declare(isInspectFunction, { identifier: "pdf_core_inspect" }),
  pdf_core_find_text: Schema.optional(
    Schema.declare(isFindTextFunction, { identifier: "pdf_core_find_text" }),
  ),
  pdf_core_signatures: Schema.declare(isSignaturesFunction, { identifier: "pdf_core_signatures" }),
  pdf_core_signature_fields: Schema.optional(
    Schema.declare(isBufferFunction, { identifier: "pdf_core_signature_fields" }),
  ),
  pdf_core_add_signature_fields: Schema.optional(
    Schema.declare(isEditFunction, { identifier: "pdf_core_add_signature_fields" }),
  ),
  pdf_core_prepare_signature_update: Schema.optional(
    Schema.declare(isEditFunction, { identifier: "pdf_core_prepare_signature_update" }),
  ),
  pdf_core_prepare_signature: Schema.optional(
    Schema.declare(isEditFunction, { identifier: "pdf_core_prepare_signature" }),
  ),
  pdf_core_revision_changes: Schema.optional(
    Schema.declare(isSignaturesFunction, { identifier: "pdf_core_revision_changes" }),
  ),
  pdf_core_add_document_timestamp: Schema.optional(
    Schema.declare(isEditFunction, { identifier: "pdf_core_add_document_timestamp" }),
  ),
  pdf_core_prepare_document_timestamp: Schema.optional(
    Schema.declare(isBufferFunction, { identifier: "pdf_core_prepare_document_timestamp" }),
  ),
  pdf_core_add_validation_data: Schema.optional(
    Schema.declare(isEditFunction, { identifier: "pdf_core_add_validation_data" }),
  ),
  pdf_core_read_validation_data: Schema.optional(
    Schema.declare(isBufferFunction, { identifier: "pdf_core_read_validation_data" }),
  ),
  pdf_core_revision_complete: Schema.declare(isSignaturesFunction, {
    identifier: "pdf_core_revision_complete",
  }),
});
export type PdfSigningExports = typeof PdfSigningExportsSchema.Type;

export const PdfCoreExportsSchema = Schema.Struct({
  ...PdfSigningExportsSchema.fields,
  pdf_core_text: Schema.optional(Schema.declare(isTextFunction, { identifier: "pdf_core_text" })),
  pdf_core_book: Schema.optional(Schema.declare(isBookFunction, { identifier: "pdf_core_book" })),
  pdf_core_book_plan: Schema.optional(
    Schema.declare(isBufferFunction, { identifier: "pdf_core_book_plan" }),
  ),
  pdf_core_book_planned: Schema.optional(
    Schema.declare(isBookPlannedFunction, { identifier: "pdf_core_book_planned" }),
  ),
  pdf_core_tables: Schema.optional(
    Schema.declare(isTextFunction, { identifier: "pdf_core_tables" }),
  ),
  pdf_core_page_diagnostics: Schema.optional(
    Schema.declare(isTextFunction, {
      identifier: "pdf_core_page_diagnostics",
    }),
  ),
  pdf_core_render: Schema.optional(
    Schema.declare(isRenderFunction, { identifier: "pdf_core_render" }),
  ),
  pdf_core_document: Schema.optional(
    Schema.declare(isDocumentFunction, { identifier: "pdf_core_document" }),
  ),
  pdf_core_edit: Schema.optional(Schema.declare(isEditFunction, { identifier: "pdf_core_edit" })),
  pdf_core_optimize: Schema.optional(
    Schema.declare(isEditFunction, { identifier: "pdf_core_optimize" }),
  ),
  pdf_core_merge: Schema.optional(
    Schema.declare(isSignaturesFunction, { identifier: "pdf_core_merge" }),
  ),
  pdf_core_transform: Schema.optional(
    Schema.declare(isEditFunction, { identifier: "pdf_core_transform" }),
  ),
  pdf_core_split: Schema.optional(Schema.declare(isEditFunction, { identifier: "pdf_core_split" })),
  pdf_core_deflate: Schema.optional(
    Schema.declare(isBufferFunction, { identifier: "pdf_core_deflate" }),
  ),
  pdf_core_create: Schema.optional(
    Schema.declare(isBufferFunction, { identifier: "pdf_core_create" }),
  ),
  pdf_core_font_metrics: Schema.optional(
    Schema.declare(isBufferFunction, { identifier: "pdf_core_font_metrics" }),
  ),
  pdf_core_png_size: Schema.optional(
    Schema.declare(isBufferFunction, { identifier: "pdf_core_png_size" }),
  ),
  pdf_core_lazy_open: Schema.optional(
    Schema.declare(isLazyOpenFunction, { identifier: "pdf_core_lazy_open" }),
  ),
  pdf_core_lazy_close: Schema.optional(
    Schema.declare(isLazyCloseFunction, { identifier: "pdf_core_lazy_close" }),
  ),
  pdf_core_lazy_full_bytes: Schema.optional(
    Schema.declare(isLazyFullBytesFunction, {
      identifier: "pdf_core_lazy_full_bytes",
    }),
  ),
  pdf_core_lazy_feed: Schema.optional(
    Schema.declare(isLazyFeedFunction, { identifier: "pdf_core_lazy_feed" }),
  ),
  pdf_core_lazy_plan: Schema.optional(
    Schema.declare(isLazyPlanFunction, { identifier: "pdf_core_lazy_plan" }),
  ),
  pdf_core_lazy_book: Schema.optional(
    Schema.declare(isLazyBookFunction, { identifier: "pdf_core_lazy_book" }),
  ),
  pdf_core_lazy_run: Schema.optional(
    Schema.declare(isLazyRunFunction, { identifier: "pdf_core_lazy_run" }),
  ),
  pdf_core_lazy_trim: Schema.optional(
    Schema.declare(isLazyTrimFunction, { identifier: "pdf_core_lazy_trim" }),
  ),
});
export type PdfCoreExports = (typeof PdfCoreExportsSchema)["Type"];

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

const byteOffsetSchema = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: maxUint32 }));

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

const safeOffsetSchema = Schema.Int.check(
  Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
);
export const PdfCoreRangeSizeSchema = safeOffsetSchema;

export const PdfCoreSignatureAnalysisSchema = Schema.Literals([
  "scan",
  "dictionaries",
  "verification",
]);
export type PdfCoreSignatureAnalysis = (typeof PdfCoreSignatureAnalysisSchema)["Type"];

export const PdfCoreSignatureFailureSchema = Schema.Literals([
  "streamEnd",
  "revisionLengths",
  "indirectLengths",
  "lengthBudget",
  "dictionaryParse",
  "revisionStructure",
  "crossReferenceStream",
  "objectStream",
  "traversalBudget",
  "invalidByteRange",
]);
export type PdfCoreSignatureFailure = (typeof PdfCoreSignatureFailureSchema)["Type"];

export const PdfCoreFieldSpanSchema = Schema.Struct({
  keyStart: byteOffsetSchema,
  valueStart: byteOffsetSchema,
  valueEnd: byteOffsetSchema,
});
export type PdfCoreFieldSpan = (typeof PdfCoreFieldSpanSchema)["Type"];

export const PdfCoreSignatureDictionaryKindSchema = Schema.Literals([
  "signature",
  "documentTimestamp",
]);
export type PdfCoreSignatureDictionaryKind = (typeof PdfCoreSignatureDictionaryKindSchema)["Type"];

export const PdfCoreSignatureDictionarySchema = Schema.Struct({
  kind: PdfCoreSignatureDictionaryKindSchema,
  objectNumber: byteOffsetSchema,
  generation: byteOffsetSchema,
  objectStart: byteOffsetSchema,
  byteRange: Schema.optional(PdfCoreFieldSpanSchema),
  byteRangeValues: Schema.optional(
    Schema.Tuple([safeOffsetSchema, safeOffsetSchema, safeOffsetSchema, safeOffsetSchema]),
  ),
  contents: Schema.optional(PdfCoreFieldSpanSchema),
  unsignedPlaceholder: Schema.Boolean,
  subFilter: Schema.optional(Schema.String),
});
export type PdfCoreSignatureDictionary = (typeof PdfCoreSignatureDictionarySchema)["Type"];

export const PdfCoreSignatureReportSchema = Schema.Struct({
  failure: Schema.optional(PdfCoreSignatureFailureSchema),
  parseFailed: Schema.Boolean,
  streamFailed: Schema.Boolean,
  streamUncertain: Schema.Boolean,
  limitExceeded: Schema.Boolean,
  dictionaries: Schema.Array(PdfCoreSignatureDictionarySchema),
});
export type PdfCoreSignatureReport = (typeof PdfCoreSignatureReportSchema)["Type"];

export const PdfCoreObjectRefSchema = Schema.Struct({
  number: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: maxUint32 })),
  generation: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 65_535 })),
});
export type PdfCoreObjectRef = (typeof PdfCoreObjectRefSchema)["Type"];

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

export const MAX_PDF_CORE_SIGNATURE_CONTENTS = 16 * 1024 * 1024;

const pdfSignatureNameSchema = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096));
const pdfSignaturePermissionSchema = Schema.Literals([1, 2, 3]);
const pdfSignatureColorComponentSchema = Schema.Finite.check(
  Schema.isBetween({ minimum: 0, maximum: 1 }),
);
const pdfSignatureColorSchema = Schema.Union([
  Schema.Tuple([pdfSignatureColorComponentSchema]),
  Schema.Tuple([
    pdfSignatureColorComponentSchema,
    pdfSignatureColorComponentSchema,
    pdfSignatureColorComponentSchema,
  ]),
]);
const pdfSignaturePositiveSizeSchema = Schema.Finite.check(
  Schema.isGreaterThan(0),
  Schema.isLessThanOrEqualTo(1_000_000),
);
const pdfSignaturePositionSchema = Schema.Finite.check(
  Schema.isBetween({ minimum: 0, maximum: 1_000_000 }),
);
const pdfSignatureLockSchema = Schema.Union([
  Schema.Struct({ action: Schema.Literal("All") }),
  Schema.Struct({
    action: Schema.Literals(["Include", "Exclude"]),
    fields: Schema.Array(pdfSignatureNameSchema).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(10_000),
    ),
  }),
]);
const pdfSignatureAppearanceSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("none") }),
  Schema.Struct({
    kind: Schema.Literal("visible"),
    lines: Schema.Array(
      Schema.Struct({
        text: Schema.String,
        font: Schema.Literals(["Helvetica", "Helvetica-Bold"]),
        size: pdfSignaturePositiveSizeSchema,
        position: Schema.Tuple([pdfSignaturePositionSchema, pdfSignaturePositionSchema]),
        color: pdfSignatureColorSchema,
      }),
    ).check(Schema.isMaxLength(1024)),
    border: Schema.optional(
      Schema.Struct({
        width: pdfSignaturePositiveSizeSchema,
        color: pdfSignatureColorSchema,
      }),
    ),
    image: Schema.optional(
      Schema.Struct({
        png: Schema.Uint8Array,
        rect: PdfCoreBoxSchema,
      }),
    ),
  }),
  Schema.Struct({ kind: Schema.Literal("vector"), pdf: Schema.Uint8Array }),
]);

const pdfSignaturePlacement = {
  name: pdfSignatureNameSchema,
  page: pageIndexSchema,
  rect: PdfCoreBoxSchema,
};
export const PdfCoreNewSignatureFieldsSchema = Schema.NonEmptyArray(
  Schema.Struct({
    ...pdfSignaturePlacement,
    lock: Schema.optional(pdfSignatureLockSchema),
  }),
).check(Schema.isMaxLength(10_000));
export type PdfCoreNewSignatureFields = (typeof PdfCoreNewSignatureFieldsSchema)["Type"];

export const PdfCorePrepareSignatureRequestSchema = Schema.Struct({
  field: Schema.Union([
    Schema.Struct({
      kind: Schema.Literal("existing"),
      name: pdfSignatureNameSchema,
    }),
    Schema.Struct({
      kind: Schema.Literal("create"),
      ...pdfSignaturePlacement,
    }),
  ]),
  appearance: pdfSignatureAppearanceSchema,
  date: Schema.String,
  contentsCapacity: Schema.Int.check(
    Schema.isBetween({ minimum: 1, maximum: MAX_PDF_CORE_SIGNATURE_CONTENTS }),
  ),
  subFilter: Schema.optional(Schema.Literals(["ETSI.CAdES.detached", "adbe.pkcs7.detached"])),
  reason: Schema.optional(Schema.String),
  location: Schema.optional(Schema.String),
  contactInfo: Schema.optional(Schema.String),
  docMdp: Schema.optional(pdfSignaturePermissionSchema),
  lock: Schema.optional(pdfSignatureLockSchema),
  sha512: Schema.optional(Schema.Boolean),
});
export type PdfCorePrepareSignatureRequest = (typeof PdfCorePrepareSignatureRequestSchema)["Type"];

const pdfSignatureByteRangeSchema = Schema.Tuple([
  safeOffsetSchema,
  safeOffsetSchema,
  safeOffsetSchema,
  safeOffsetSchema,
]);

export const PdfCorePreparedSignatureSchema = Schema.Struct({
  pdf: Schema.Uint8Array,
  byteRange: pdfSignatureByteRangeSchema,
  contentsStart: byteOffsetSchema,
  contentsEnd: byteOffsetSchema,
  sha256: Schema.Uint8Array,
  sha512: Schema.optional(Schema.Uint8Array),
});
export type PdfCorePreparedSignature = (typeof PdfCorePreparedSignatureSchema)["Type"];

export const PdfCorePreparedUpdateSchema = Schema.Struct({
  appendix: Schema.Uint8Array,
  byteRange: pdfSignatureByteRangeSchema,
  contentsStart: byteOffsetSchema,
  contentsEnd: byteOffsetSchema,
});
export type PdfCorePreparedUpdate = (typeof PdfCorePreparedUpdateSchema)["Type"];

export const PdfCoreSignatureFieldsSchema = Schema.Struct({
  fields: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      ref: Schema.optional(PdfCoreObjectRefSchema),
      signed: Schema.Boolean,
      widgets: Schema.Array(
        Schema.Struct({
          ref: Schema.optional(PdfCoreObjectRefSchema),
          page: Schema.optional(pageIndexSchema),
          rect: Schema.optional(PdfCoreBoxSchema),
        }),
      ),
      lock: Schema.optional(
        Schema.Struct({
          action: Schema.optional(Schema.String),
          fields: Schema.Array(Schema.String),
        }),
      ),
      signature: Schema.optional(
        Schema.Struct({
          byteRange: Schema.optional(pdfSignatureByteRangeSchema),
          subFilter: Schema.optional(Schema.String),
          revisionEnd: Schema.optional(byteOffsetSchema),
        }),
      ),
    }),
  ),
  docMdp: Schema.optional(pdfSignaturePermissionSchema),
  revisions: Schema.Array(byteOffsetSchema),
});
export type PdfCoreSignatureFields = (typeof PdfCoreSignatureFieldsSchema)["Type"];

export const PdfCoreRevisionChangeKindSchema = Schema.Literals([
  "signature",
  "signatureField",
  "widgetAppearance",
  "acroForm",
  "dss",
  "docTimeStamp",
  "annotation",
  "pageContent",
  "catalogOther",
  "unknown",
  "formValue",
]);
export const PdfCoreSigningChangeKindSchema = PdfCoreRevisionChangeKindSchema.pick([
  "signature",
  "signatureField",
  "widgetAppearance",
  "acroForm",
]);
export const isSigningChangeKind = Schema.is(PdfCoreSigningChangeKindSchema);
const ValidationEntries = Schema.Array(
  Schema.Uint8Array.check(Schema.isMinLength(1), Schema.isMaxLength(16 * 1024 * 1024)),
).check(Schema.isMaxLength(1024));
export const PdfCoreValidationDataSchema = Schema.Struct({
  certificates: ValidationEntries,
  ocsp: ValidationEntries,
  crls: ValidationEntries,
});
export type PdfCoreValidationData = (typeof PdfCoreValidationDataSchema)["Type"];

export const PdfCoreRevisionEndSchema = byteOffsetSchema;
export const PdfCoreRevisionChangesSchema = Schema.Struct({
  fromRevisionIndex: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  changes: Schema.Array(
    Schema.Struct({
      ref: PdfCoreObjectRefSchema,
      kind: PdfCoreRevisionChangeKindSchema,
      change: Schema.Literals(["added", "modified", "removed"]),
      revisionEnd: byteOffsetSchema,
      fieldNames: Schema.Array(Schema.String),
    }),
  ),
  policies: Schema.Array(
    Schema.Struct({
      byteRange: pdfSignatureByteRangeSchema,
      docMdp: Schema.optional(pdfSignaturePermissionSchema),
      fieldName: Schema.String,
      fieldLocks: Schema.Array(
        Schema.Struct({
          action: Schema.optional(Schema.String),
          fields: Schema.Array(Schema.String),
        }),
      ),
    }),
  ),
  pageContentChanged: Schema.Boolean,
});
export type PdfCoreRevisionChanges = (typeof PdfCoreRevisionChangesSchema)["Type"];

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
