import { Schema } from "effect";
import { ComparisonReport } from "./contracts/rpc.js";

export * from "./contracts/rpc.js";
export * from "./rpc-signing.js";
export * from "./validation/report.js";
export { PdfLtvLevel } from "./validation/config.js";
export type { ValidationReportPdfOptions } from "./validation/report-options.js";
export type {
  ExtractTextOptions,
  ExtractedText,
  CsvOptions,
  CsvDocument,
  CsvWriteOptions,
  OfficeLimits,
  XlsxWorkbook,
  XlsxWriteWorkbook,
  DocxDocument,
  RtfDocument,
  RtfLimits,
  XmlLimits,
  ScannedXml,
  ZipEntryMetadata,
} from "./parser-schemas.js";
export type { ParsersService } from "./wasm/parsers.js";
export type { ZipCreateEntry, ZipCreateInputEntry } from "./contracts/zip.js";
export {
  ParsersError,
  PdfCoreError,
  PdfCoreErrorCodeValue,
  PdfCoreOperationValue,
  PdfCoreSchemaNameValue,
} from "./wasm/config.js";
export {
  PDF_CORE_DEFAULT_PAGE_IMAGE_TYPE,
  PdfCorePaintOptionsSchema,
} from "./wasm/tool-schemas.js";
export type { PdfCoreDisplayList, PdfCorePaintOptions } from "./wasm/tool-schemas.js";
export { displayListViewport } from "./wasm/display-list.js";
export { isArrayBufferBytes } from "./composition/config.js";
export type { Matrix } from "./wasm/display-list.js";
export { pdfToViewer } from "./placement.js";
export type { PlacementViewport, ViewerRect } from "./placement.js";
export { makeFitPdf, makeWithA1 } from "./scoped-pdf.js";
export { settleAll, withRollback } from "./rpc-ownership.js";
export { PdfFitOptionsSchema } from "./pdf-fit-options.js";
export type { PdfFitOptions } from "./pdf-fit-options.js";
export * as Traced from "./tracing.js";
export {
  makeObserver,
  SignatureKitEvents,
  signFailed,
  a1Failed,
  classifyUnsupportedFeature,
  toByteBucket,
  toPageBucket,
} from "./events.js";

export const exportComparisonReport = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.suspend(() => Schema.toCodecJson(ComparisonReport)),
    { space: 2 },
  ),
);
