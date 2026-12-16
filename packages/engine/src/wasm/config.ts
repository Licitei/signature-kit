import { Schema } from "effect";
import { WasmLoadPhase } from "../composition/config.js";
import { Locale } from "../locale.js";
import * as Transferable from "effect/workers/Transferable";
import { byteOffsetSchema, maxUint32, pageIndexSchema, safeOffsetSchema } from "./integers.js";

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
  "pdfCore.INVALID_RESULT",
  "pdfCore.MEMORY_EXHAUSTED",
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
  invalidResult: "pdfCore.INVALID_RESULT",
  memoryExhausted: "pdfCore.MEMORY_EXHAUSTED",
} satisfies Record<string, PdfCoreErrorCode>;

export const PdfCoreErrorMessagesSchema = Schema.Record(
  Locale,
  Schema.Record(PdfCoreErrorCodeSchema, Schema.String),
);
export type PdfCoreErrorMessages = (typeof PdfCoreErrorMessagesSchema)["Type"];

const pdfCoreErrorMessagesEnUs = {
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
  "pdfCore.FIELD_NOT_FOUND": "The signature field is missing or is not a terminal signature field.",
  "pdfCore.FIELD_SIGNED": "The signature field is already signed.",
  "pdfCore.PAGE_OUT_OF_RANGE": "The page index is outside the PDF document.",
  "pdfCore.INCOMPLETE_REVISION": "The byte offset does not end a complete PDF revision.",
  "pdfCore.INVALID_RESULT": "The WebAssembly engine returned an invalid result.",
  "pdfCore.MEMORY_EXHAUSTED": "The PDF core ran out of WebAssembly memory or document slots.",
} satisfies Record<PdfCoreErrorCode, string>;

export const pdfCoreErrorMessages = {
  "en-US": pdfCoreErrorMessagesEnUs,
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
    "pdfCore.INVALID_RESULT": "O módulo WebAssembly devolveu um resultado inválido.",
    "pdfCore.MEMORY_EXHAUSTED":
      "O núcleo PDF ficou sem memória WebAssembly ou sem vagas para documentos.",
  },
} satisfies Record<Locale, Record<PdfCoreErrorCode, string>>;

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
  "pdfCore.addRubricFields",
  "pdfCore.revisionChanges",
  "pdfCore.readValidationData",
  "pdfCore.addValidationData",
  "pdfCore.prepareDocumentTimestamp",
  "pdfCore.addDocumentTimestamp",
  "pdfCore.revision",
  "pdfCore.document",
  "pdfCore.edit",
  "pdfCore.optimize",
  "pdfCore.optimizeToTargetSize",
  "pdfCore.overlay",
  "pdfCore.redact",
  "pdfCore.embedOcrTextLayer",
  "pdfCore.decryptPdf",
  "pdfCore.diffPdfs",
  "pdfCore.sanitizePdf",
  "pdfCore.merge",
  "pdfCore.transform",
  "pdfCore.split",
  "pdfCore.deflate",
  "pdfCore.create",
  "pdfCore.fontMetrics",
  "pdfCore.pngSize",
  "pdfCore.zipCreate",
  "pdfCore.zipExtract",
]);
export type PdfCoreOperation = (typeof PdfCoreOperationSchema)["Type"];
export const WasmTraceMetricNameValue = {
  spanDuration: "signature_kit.wasm.span.duration",
  spanWork: "signature_kit.wasm.span.work",
} as const;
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
  addRubricFields: "pdfCore.addRubricFields",
  revisionChanges: "pdfCore.revisionChanges",
  readValidationData: "pdfCore.readValidationData",
  addValidationData: "pdfCore.addValidationData",
  prepareDocumentTimestamp: "pdfCore.prepareDocumentTimestamp",
  addDocumentTimestamp: "pdfCore.addDocumentTimestamp",
  revision: "pdfCore.revision",
  document: "pdfCore.document",
  edit: "pdfCore.edit",
  optimize: "pdfCore.optimize",
  optimizeToTargetSize: "pdfCore.optimizeToTargetSize",
  overlay: "pdfCore.overlay",
  redact: "pdfCore.redact",
  embedOcrTextLayer: "pdfCore.embedOcrTextLayer",
  decryptPdf: "pdfCore.decryptPdf",
  diffPdfs: "pdfCore.diffPdfs",
  sanitizePdf: "pdfCore.sanitizePdf",
  merge: "pdfCore.merge",
  transform: "pdfCore.transform",
  split: "pdfCore.split",
  deflate: "pdfCore.deflate",
  create: "pdfCore.create",
  fontMetrics: "pdfCore.fontMetrics",
  pngSize: "pdfCore.pngSize",
  zipCreate: "pdfCore.zipCreate",
  zipExtract: "pdfCore.zipExtract",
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
  "PdfCoreTargetSizeResult",
  "PdfCoreOverlayOptions",
  "PdfCoreRedactionRequest",
  "PdfCoreRedactionReport",
  "PdfCoreOcrLayerPages",
  "PdfCoreOcrLayerOptions",
  "PdfCoreDiffOptions",
  "PdfCoreDiffReport",
  "PdfCoreSanitizeOptions",
  "PdfCoreSanitizeResult",
  "PdfCoreMergeSources",
  "PdfCoreMergeOptions",
  "PdfCoreTransformSteps",
  "PdfCoreTransformOptions",
  "PdfCoreSplitPlan",
  "PdfCoreSplitOptions",
  "PdfCoreCreateOptions",
  "PdfCoreFontName",
  "PdfCoreZipCreateOptions",
  "PdfCoreZipExtractLimits",
  "PdfCoreZipExtractedEntries",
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
  targetSizeResult: "PdfCoreTargetSizeResult",
  overlayOptions: "PdfCoreOverlayOptions",
  redactionRequest: "PdfCoreRedactionRequest",
  redactionReport: "PdfCoreRedactionReport",
  ocrLayerPages: "PdfCoreOcrLayerPages",
  ocrLayerOptions: "PdfCoreOcrLayerOptions",
  diffOptions: "PdfCoreDiffOptions",
  diffReport: "PdfCoreDiffReport",
  sanitizeOptions: "PdfCoreSanitizeOptions",
  sanitizeResult: "PdfCoreSanitizeResult",
  mergeSources: "PdfCoreMergeSources",
  mergeOptions: "PdfCoreMergeOptions",
  transformSteps: "PdfCoreTransformSteps",
  transformOptions: "PdfCoreTransformOptions",
  splitPlan: "PdfCoreSplitPlan",
  splitOptions: "PdfCoreSplitOptions",
  createOptions: "PdfCoreCreateOptions",
  fontName: "PdfCoreFontName",
  zipCreateOptions: "PdfCoreZipCreateOptions",
  zipExtractLimits: "PdfCoreZipExtractLimits",
  zipExtractedEntries: "PdfCoreZipExtractedEntries",
} satisfies Record<string, PdfCoreSchemaName>;

export const ZipErrorCodeSchema = Schema.Literals([
  "zip.ARCHIVE_TOO_LARGE",
  "zip.COMPRESSION_RATIO_EXCEEDED",
  "zip.CORRUPT_DEFLATE",
  "zip.CRC_MISMATCH",
  "zip.DUPLICATE_ENTRY",
  "zip.ENCRYPTED_ENTRY",
  "zip.ENTRY_NOT_FOUND",
  "zip.INVALID_CENTRAL_DIRECTORY",
  "zip.INVALID_EOCD",
  "zip.INVALID_LOCAL_HEADER",
  "zip.INVALID_PATH",
  "zip.INVALID_ZIP64",
  "zip.LIMIT_EXCEEDED",
  "zip.OVERLAPPING_ENTRIES",
  "zip.SIZE_MISMATCH",
  "zip.TRUNCATED_ARCHIVE",
  "zip.UNSAFE_PATH",
  "zip.UNSUPPORTED_COMPRESSION",
  "zip.UNSUPPORTED_FEATURE",
]);
export type ZipErrorCode = (typeof ZipErrorCodeSchema)["Type"];

export const ZipCompressionModeSchema = Schema.Literals(["auto", "store", "deflate"]);
export type ZipCompressionMode = (typeof ZipCompressionModeSchema)["Type"];

export const ZipCompressionMethodSchema = Schema.Literals(["store", "deflate"]);
export type ZipCompressionMethod = (typeof ZipCompressionMethodSchema)["Type"];

export const ZipCreateOptionsSchema = Schema.Struct({
  timestamp: Schema.optional(Schema.Int),
  defaultCompression: Schema.optional(ZipCompressionModeSchema),
  forceZip64: Schema.optional(Schema.Boolean),
});
export type ZipCreateOptions = (typeof ZipCreateOptionsSchema)["Type"];

export const ZipLimitsSchema = Schema.Struct({
  maxEntries: Schema.optional(
    Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: maxUint32 })),
  ),
  maxPathBytes: Schema.optional(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: maxUint32 })),
  ),
  maxEntryUncompressedBytes: Schema.optional(safeOffsetSchema),
  maxTotalUncompressedBytes: Schema.optional(safeOffsetSchema),
  maxCompressionRatio: Schema.optional(Schema.NullOr(Schema.Int.check(Schema.isGreaterThan(0)))),
  compressionRatioThresholdBytes: Schema.optional(safeOffsetSchema),
  rejectDuplicateNames: Schema.optional(Schema.Boolean),
});
export type ZipLimits = (typeof ZipLimitsSchema)["Type"];

export const ZipExtractedEntrySchema = Schema.Struct({
  name: Schema.String,
  bytes: Transferable.Uint8Array,
  uncompressedSize: safeOffsetSchema,
  method: ZipCompressionMethodSchema,
  crc32: byteOffsetSchema,
});
export type ZipExtractedEntry = (typeof ZipExtractedEntrySchema)["Type"];

export const ParsersErrorCode = Schema.Literals([
  "invalidUtf8",
  "unsupportedFormat",
  "pdfCoreRequired",
  "wasmLoadFailed",
  "invalidOptions",
  "invalidResult",
  "limitExceeded",
  "memoryExhausted",
  "csv.DOCUMENT_TOO_LARGE",
  "csv.INVALID_UTF8",
  "csv.TOO_MANY_COLUMNS",
  "csv.TOO_MANY_ROWS",
  "docx.EMPTY_DOCUMENT",
  "docx.INVALID_PACKAGE",
  "docx.INVALID_XML",
  "docx.MISSING_DOCUMENT_PART",
  "rtf.DOCUMENT_TOO_LARGE",
  "rtf.EMPTY_DOCUMENT",
  "rtf.INVALID_HEADER",
  "rtf.MAX_DEPTH_EXCEEDED",
  "xml.DOCUMENT_TOO_LARGE",
  "xml.DTD_FORBIDDEN",
  "xml.INVALID_ATTRIBUTE",
  "xml.INVALID_UTF8",
  "xml.MALFORMED_TAG",
  "xml.MAX_ATTRIBUTES_EXCEEDED",
  "xml.MAX_DEPTH_EXCEEDED",
  "xlsx.EMPTY_WORKBOOK",
  "xlsx.INVALID_PACKAGE",
  "xlsx.INVALID_XML",
  "xlsx.MISSING_WORKBOOK_PART",
  ...ZipErrorCodeSchema.literals,
]);

export type ParsersErrorCode = (typeof ParsersErrorCode)["Type"];
export const ParsersErrorMessagesSchema = Schema.Record(
  Locale,
  Schema.Record(ParsersErrorCode, Schema.String),
);
export type ParsersErrorMessages = (typeof ParsersErrorMessagesSchema)["Type"];

const parsersErrorMessagesEnUs = {
  invalidUtf8: "The text is not valid UTF-8.",
  unsupportedFormat: "The file format is not supported.",
  pdfCoreRequired: "Reading PDF text needs the PDF core.",
  wasmLoadFailed: "The parsers WebAssembly module could not be loaded.",
  invalidOptions: "Invalid parser options.",
  invalidResult: "The parser returned an invalid result.",
  limitExceeded: "The file exceeds a parser limit.",
  memoryExhausted: "The parser ran out of WebAssembly memory.",
  "csv.DOCUMENT_TOO_LARGE": "The CSV file is too large.",
  "csv.INVALID_UTF8": "The CSV file is not valid UTF-8.",
  "csv.TOO_MANY_COLUMNS": "The CSV file has too many columns.",
  "csv.TOO_MANY_ROWS": "The CSV file has too many rows.",
  "docx.EMPTY_DOCUMENT": "The Word document is empty.",
  "docx.INVALID_PACKAGE": "The Word document package is invalid.",
  "docx.INVALID_XML": "The Word document contains invalid XML.",
  "docx.MISSING_DOCUMENT_PART": "The Word document has no main document part.",
  "rtf.DOCUMENT_TOO_LARGE": "The RTF document is too large.",
  "rtf.EMPTY_DOCUMENT": "The RTF document is empty.",
  "rtf.INVALID_HEADER": "The RTF document header is invalid.",
  "rtf.MAX_DEPTH_EXCEEDED": "The RTF document nests groups too deeply.",
  "xml.DOCUMENT_TOO_LARGE": "The XML document is too large.",
  "xml.DTD_FORBIDDEN": "XML documents with a DTD are not accepted.",
  "xml.INVALID_ATTRIBUTE": "The XML document has an invalid attribute.",
  "xml.INVALID_UTF8": "The XML document is not valid UTF-8.",
  "xml.MALFORMED_TAG": "The XML document has a malformed tag.",
  "xml.MAX_ATTRIBUTES_EXCEEDED": "An XML element has too many attributes.",
  "xml.MAX_DEPTH_EXCEEDED": "The XML document nests elements too deeply.",
  "xlsx.EMPTY_WORKBOOK": "The spreadsheet has no worksheets.",
  "xlsx.INVALID_PACKAGE": "The spreadsheet package is invalid.",
  "xlsx.INVALID_XML": "The spreadsheet contains invalid XML.",
  "xlsx.MISSING_WORKBOOK_PART": "The spreadsheet has no workbook part.",
  "zip.ARCHIVE_TOO_LARGE": "The ZIP archive is too large.",
  "zip.COMPRESSION_RATIO_EXCEEDED": "A ZIP entry exceeds the allowed compression ratio.",
  "zip.CORRUPT_DEFLATE": "A ZIP entry has corrupt compressed data.",
  "zip.CRC_MISMATCH": "A ZIP entry failed its checksum.",
  "zip.DUPLICATE_ENTRY": "The ZIP archive repeats an entry name.",
  "zip.ENCRYPTED_ENTRY": "The ZIP archive has an encrypted entry.",
  "zip.ENTRY_NOT_FOUND": "The ZIP entry was not found.",
  "zip.INVALID_CENTRAL_DIRECTORY": "The ZIP central directory is invalid.",
  "zip.INVALID_EOCD": "The ZIP end-of-central-directory record is invalid.",
  "zip.INVALID_LOCAL_HEADER": "A ZIP local header is invalid.",
  "zip.INVALID_PATH": "A ZIP entry path is invalid.",
  "zip.INVALID_ZIP64": "The ZIP64 data is invalid.",
  "zip.LIMIT_EXCEEDED": "The ZIP archive exceeds a processing limit.",
  "zip.OVERLAPPING_ENTRIES": "ZIP entries overlap.",
  "zip.SIZE_MISMATCH": "A ZIP entry size does not match its header.",
  "zip.TRUNCATED_ARCHIVE": "The ZIP archive is truncated.",
  "zip.UNSAFE_PATH": "A ZIP entry path is unsafe.",
  "zip.UNSUPPORTED_COMPRESSION": "A ZIP entry uses an unsupported compression method.",
  "zip.UNSUPPORTED_FEATURE": "The ZIP archive uses an unsupported feature.",
} satisfies Record<ParsersErrorCode, string>;

export const parsersErrorMessages = {
  "en-US": parsersErrorMessagesEnUs,
  "pt-BR": {
    invalidUtf8: "O texto não está em UTF-8 válido.",
    unsupportedFormat: "O formato do arquivo não é suportado.",
    pdfCoreRequired: "Ler o texto de um PDF exige o núcleo PDF.",
    wasmLoadFailed: "Não foi possível carregar o módulo WebAssembly dos leitores.",
    invalidOptions: "Opções de leitura inválidas.",
    invalidResult: "O leitor devolveu um resultado inválido.",
    limitExceeded: "O arquivo excede um limite de leitura.",
    memoryExhausted: "O leitor ficou sem memória WebAssembly.",
    "csv.DOCUMENT_TOO_LARGE": "O arquivo CSV é grande demais.",
    "csv.INVALID_UTF8": "O arquivo CSV não está em UTF-8 válido.",
    "csv.TOO_MANY_COLUMNS": "O arquivo CSV tem colunas demais.",
    "csv.TOO_MANY_ROWS": "O arquivo CSV tem linhas demais.",
    "docx.EMPTY_DOCUMENT": "O documento Word está vazio.",
    "docx.INVALID_PACKAGE": "O pacote do documento Word é inválido.",
    "docx.INVALID_XML": "O documento Word contém XML inválido.",
    "docx.MISSING_DOCUMENT_PART": "O documento Word não tem a parte principal.",
    "rtf.DOCUMENT_TOO_LARGE": "O documento RTF é grande demais.",
    "rtf.EMPTY_DOCUMENT": "O documento RTF está vazio.",
    "rtf.INVALID_HEADER": "O cabeçalho do documento RTF é inválido.",
    "rtf.MAX_DEPTH_EXCEEDED": "O documento RTF aninha grupos demais.",
    "xml.DOCUMENT_TOO_LARGE": "O documento XML é grande demais.",
    "xml.DTD_FORBIDDEN": "Documentos XML com DTD não são aceitos.",
    "xml.INVALID_ATTRIBUTE": "O documento XML tem um atributo inválido.",
    "xml.INVALID_UTF8": "O documento XML não está em UTF-8 válido.",
    "xml.MALFORMED_TAG": "O documento XML tem uma tag malformada.",
    "xml.MAX_ATTRIBUTES_EXCEEDED": "Um elemento XML tem atributos demais.",
    "xml.MAX_DEPTH_EXCEEDED": "O documento XML aninha elementos demais.",
    "xlsx.EMPTY_WORKBOOK": "A planilha não tem abas.",
    "xlsx.INVALID_PACKAGE": "O pacote da planilha é inválido.",
    "xlsx.INVALID_XML": "A planilha contém XML inválido.",
    "xlsx.MISSING_WORKBOOK_PART": "A planilha não tem a parte do livro.",
    "zip.ARCHIVE_TOO_LARGE": "O arquivo ZIP é grande demais.",
    "zip.COMPRESSION_RATIO_EXCEEDED": "Uma entrada do ZIP excede a taxa de compressão permitida.",
    "zip.CORRUPT_DEFLATE": "Uma entrada do ZIP tem dados compactados corrompidos.",
    "zip.CRC_MISMATCH": "Uma entrada do ZIP falhou na verificação de integridade.",
    "zip.DUPLICATE_ENTRY": "O arquivo ZIP repete o nome de uma entrada.",
    "zip.ENCRYPTED_ENTRY": "O arquivo ZIP tem uma entrada criptografada.",
    "zip.ENTRY_NOT_FOUND": "A entrada do ZIP não foi encontrada.",
    "zip.INVALID_CENTRAL_DIRECTORY": "O diretório central do ZIP é inválido.",
    "zip.INVALID_EOCD": "O registro de fim do diretório central do ZIP é inválido.",
    "zip.INVALID_LOCAL_HEADER": "Um cabeçalho local do ZIP é inválido.",
    "zip.INVALID_PATH": "O caminho de uma entrada do ZIP é inválido.",
    "zip.INVALID_ZIP64": "Os dados ZIP64 são inválidos.",
    "zip.LIMIT_EXCEEDED": "O arquivo ZIP excede um limite de processamento.",
    "zip.OVERLAPPING_ENTRIES": "Entradas do ZIP se sobrepõem.",
    "zip.SIZE_MISMATCH": "O tamanho de uma entrada do ZIP não confere com o cabeçalho.",
    "zip.TRUNCATED_ARCHIVE": "O arquivo ZIP está truncado.",
    "zip.UNSAFE_PATH": "O caminho de uma entrada do ZIP é inseguro.",
    "zip.UNSUPPORTED_COMPRESSION": "Uma entrada do ZIP usa um método de compressão não suportado.",
    "zip.UNSUPPORTED_FEATURE": "O arquivo ZIP usa um recurso não suportado.",
  },
} satisfies Record<Locale, Record<ParsersErrorCode, string>>;

export const ParsersSchemaName = Schema.Literals([
  "ExtractTextBytes",
  "ExtractTextOptions",
  "ParserBytes",
  "CsvOptions",
  "CsvWriteRows",
  "CsvWriteOptions",
  "XlsxWriteWorkbook",
  "XmlLimits",
  "OfficeLimits",
  "RtfLimits",
  "ZipLimits",
  "ZipEntryName",
  "ZipCreateEntries",
  "ZipCreateOptions",
]);
export type ParsersSchemaName = typeof ParsersSchemaName.Type;

export class ParsersError extends Schema.TaggedError<
  ParsersError,
  { readonly brand: unique symbol }
>()("ParsersError", {
  code: ParsersErrorCode,
  reason: Schema.optional(Schema.String),
  schemaName: Schema.optional(ParsersSchemaName),
  issueMessage: Schema.optional(Schema.String),
  status: Schema.optional(Schema.Int),
  phase: Schema.optional(WasmLoadPhase),
}) {
  get message(): string {
    return this.reason ?? parsersErrorMessagesEnUs[this.code];
  }
}

export class PdfCoreError extends Schema.TaggedError<
  PdfCoreError,
  { readonly brand: unique symbol }
>()("PdfCoreError", {
  code: PdfCoreErrorCodeSchema,
  operation: Schema.optional(PdfCoreOperationSchema),
  reason: Schema.optional(Schema.String),
  status: Schema.optional(Schema.Int),
  phase: Schema.optional(WasmLoadPhase),
  zipCode: Schema.optional(ZipErrorCodeSchema),
  schemaName: Schema.optional(PdfCoreSchemaNameSchema),
  issueMessage: Schema.optional(Schema.String),
}) {
  get message(): string {
    return this.reason ?? pdfCoreErrorMessagesEnUs[this.code];
  }
}

export const PdfCoreInspectOptionsSchema = Schema.Struct({
  text: Schema.Boolean,
  links: Schema.Boolean,
  runs: Schema.optional(Schema.Boolean),
  graphics: Schema.optional(Schema.Boolean),
  pageIndexes: Schema.optional(Schema.Array(pageIndexSchema)),
});
export type PdfCoreInspectOptions = (typeof PdfCoreInspectOptionsSchema)["Type"];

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

export const PdfCoreBoxSchema = Schema.Tuple([
  Schema.Finite,
  Schema.Finite,
  Schema.Finite,
  Schema.Finite,
]);
export type PdfCoreBox = (typeof PdfCoreBoxSchema)["Type"];

export const PdfCorePageSchema = Schema.Struct({
  mediaBox: PdfCoreBoxSchema,
  cropBox: PdfCoreBoxSchema,
  rotate: Schema.Int,
  userUnit: Schema.optional(Schema.Finite.check(Schema.isGreaterThan(0))),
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

export const PdfCoreGraphicsPageSchema = Schema.Struct({
  pageIndex: pageIndexSchema,
  rulings: Schema.instanceOf(Float64Array),
  images: Schema.instanceOf(Float64Array),
});
export type PdfCoreGraphicsPage = (typeof PdfCoreGraphicsPageSchema)["Type"];

export const PdfCoreTextMatchSchema = Schema.Struct({
  text: Schema.String,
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
  graphics: Schema.Array(PdfCoreGraphicsPageSchema),
});
export type PdfCoreInspection = (typeof PdfCoreInspectionSchema)["Type"];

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

export const PdfCoreDiffChangeKindSchema = Schema.Literals(["added", "modified", "removed"]);
export type PdfCoreDiffChangeKind = (typeof PdfCoreDiffChangeKindSchema)["Type"];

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

export const MAX_PDF_CORE_SIGNATURE_CONTENTS = 16 * 1024 * 1024;
export const PDF_CORE_MAX_PDF_BYTES = 512 * 1024 * 1024;
export const PDF_CORE_MAX_PAGES = 1_000_000;

const pdfSignatureNameSchema = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096));
const pdfSignaturePermissionSchema = Schema.Literals([1, 2, 3]);
export const PdfCoreColorChannelSchema = Schema.Finite.check(
  Schema.isBetween({ minimum: 0, maximum: 1 }),
);
const pdfSignatureColorSchema = Schema.Union([
  Schema.Tuple([PdfCoreColorChannelSchema]),
  Schema.Tuple([PdfCoreColorChannelSchema, PdfCoreColorChannelSchema, PdfCoreColorChannelSchema]),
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
  rubric: Schema.optional(
    Schema.Struct({
      name: pdfSignatureNameSchema,
      caption: Schema.String.check(Schema.isMaxLength(64)),
      marks: Schema.Array(
        Schema.Struct({ width: Schema.Finite, height: Schema.Finite, pdf: Schema.Uint8Array }),
      ),
    }),
  ),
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
  rubrics: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      stamped: Schema.Boolean,
      revisionEnd: Schema.optional(byteOffsetSchema),
      widgets: Schema.Array(
        Schema.Struct({
          ref: Schema.optional(PdfCoreObjectRefSchema),
          page: Schema.optional(pageIndexSchema),
          rect: Schema.optional(PdfCoreBoxSchema),
        }),
      ),
    }),
  ),
  rotatedPages: Schema.optional(
    Schema.Array(Schema.Struct({ page: pageIndexSchema, rotate: Schema.Literals([90, 180, 270]) })),
  ),
  otherNames: Schema.optional(Schema.Array(Schema.String)),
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
  "link",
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
      change: PdfCoreDiffChangeKindSchema,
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
