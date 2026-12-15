import { Schema } from "effect";
import { ZipCompressionMethodSchema, ZipLimitsSchema } from "./wasm/config.js";
import { byteOffsetSchema, maxUint32, safeOffsetSchema } from "./wasm/integers.js";
const limit = Schema.optional(
  Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: maxUint32 - 1 })),
);
const delimiter = Schema.Literals([",", ";", "\t"]);
const strings = Schema.Array(Schema.String);
export const CsvOptions = Schema.Struct({
  delimiter: Schema.optional(delimiter),
  hasHeader: Schema.optional(Schema.Boolean),
  maxBytes: limit,
  maxRows: limit,
  maxColumns: limit,
});
export const CsvDocument = Schema.Struct({
  delimiter,
  hadBom: Schema.Boolean,
  headers: Schema.NullOr(strings),
  rows: Schema.Array(strings),
  diagnostics: Schema.Array(
    Schema.Struct({
      code: Schema.Literals(["malformedQuote", "unterminatedQuote"]),
      row: byteOffsetSchema,
      column: byteOffsetSchema,
    }),
  ),
});
export const CsvWriteOptions = Schema.Struct({
  format: Schema.optional(Schema.Literals(["rfc4180", "excelBr"])),
});
export const XlsxRowsOptions = Schema.Struct({
  values: Schema.optional(Schema.Literals(["text", "raw"])),
  empty: Schema.optional(Schema.String),
  maxCells: Schema.optional(Schema.Int.check(Schema.isGreaterThan(0))),
});
export const XmlLimits = Schema.Struct({
  maxBytes: limit,
  maxDepth: limit,
  maxAttributesPerTag: limit,
  maxTokenBytes: limit,
});
export const OfficeLimits = Schema.Struct({
  zip: Schema.optional(ZipLimitsSchema),
  xml: Schema.optional(XmlLimits),
});
export const ScannedXml = Schema.Struct({
  events: Schema.Array(
    Schema.Union([
      Schema.Struct({
        kind: Schema.Literals(["start", "empty"]),
        name: Schema.String,
        attributes: Schema.Array(Schema.Struct({ name: Schema.String, value: Schema.String })),
      }),
      Schema.Struct({ kind: Schema.Literal("end"), name: Schema.String }),
      Schema.Struct({ kind: Schema.Literals(["text", "cdata"]), text: Schema.String }),
    ]),
  ),
  truncated: Schema.Boolean,
});
export const ZipEntryMetadata = Schema.Struct({
  name: Schema.String,
  method: ZipCompressionMethodSchema,
  crc32: byteOffsetSchema,
  compressedSize: safeOffsetSchema,
  uncompressedSize: safeOffsetSchema,
  isDirectory: Schema.Boolean,
});
export const XlsxCellValue = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("blank") }),
  Schema.Struct({ kind: Schema.Literal("bool"), value: Schema.Boolean }),
  Schema.Struct({
    kind: Schema.Literals(["date", "error", "number", "text"]),
    value: Schema.String,
  }),
]);
const writeCell = Schema.Struct({
  column: byteOffsetSchema,
  formula: Schema.optional(Schema.String),
  value: XlsxCellValue,
});
const xlsxCell = Schema.Struct({ ...writeCell.fields, reference: Schema.String });
const writeMergedRanges = Schema.optional(
  Schema.Array(Schema.Union([Schema.String, Schema.Struct({ reference: Schema.String })])),
);
export const XlsxWriteSheet = Schema.Struct({
  name: Schema.String,
  rows: Schema.Array(
    Schema.Struct({ rowNumber: byteOffsetSchema, cells: Schema.Array(writeCell) }),
  ),
  mergedRanges: writeMergedRanges,
});
export const XlsxMatrixValue = Schema.Union([
  Schema.String,
  Schema.Finite,
  Schema.Boolean,
  Schema.Null,
  Schema.Undefined,
  XlsxCellValue,
]);
export const XlsxMatrixSheet = Schema.Struct({
  name: Schema.String,
  rows: Schema.Array(Schema.Array(XlsxMatrixValue)),
  mergedRanges: writeMergedRanges,
});
export const XlsxWriteWorkbook = Schema.Struct({
  sheets: Schema.Array(Schema.Union([XlsxWriteSheet, XlsxMatrixSheet])),
});
const mergedRange = Schema.Struct({
  reference: Schema.String,
  startCol: byteOffsetSchema,
  startRow: byteOffsetSchema,
  endCol: byteOffsetSchema,
  endRow: byteOffsetSchema,
});
export const XlsxWorkbook = Schema.Struct({
  truncated: Schema.Boolean,
  sheets: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      truncated: Schema.Boolean,
      rows: Schema.Array(
        Schema.Struct({ rowNumber: byteOffsetSchema, cells: Schema.Array(xlsxCell) }),
      ),
      mergedRanges: Schema.Array(mergedRange),
    }),
  ),
  diagnostics: Schema.Array(
    Schema.Struct({
      code: Schema.Literals(["missingWorksheetPart", "sharedStringOutOfBounds", "truncatedPart"]),
      detail: Schema.String,
      sheet: Schema.optional(Schema.String),
      cellRef: Schema.optional(Schema.String),
    }),
  ),
});
const hyperlinks = Schema.Array(Schema.Struct({ text: Schema.String, url: Schema.String }));
const richText = { text: Schema.String, hyperlinks };
const tableCell = Schema.Struct({
  ...richText,
  colIndex: byteOffsetSchema,
  colSpan: byteOffsetSchema,
  rowSpan: byteOffsetSchema,
});
export const DocxDocument = Schema.Struct({
  truncated: Schema.Boolean,
  hyperlinks,
  blocks: Schema.Array(
    Schema.Union([
      Schema.Struct({
        kind: Schema.Literal("paragraph"),
        ...richText,
        style: Schema.optional(Schema.String),
      }),
      Schema.Struct({ kind: Schema.Literal("heading"), ...richText, level: byteOffsetSchema }),
      Schema.Struct({
        kind: Schema.Literal("listItem"),
        ...richText,
        level: byteOffsetSchema,
        ordered: Schema.Boolean,
      }),
      Schema.Struct({
        kind: Schema.Literal("table"),
        rows: Schema.Array(Schema.Struct({ cells: Schema.Array(tableCell) })),
      }),
    ]),
  ),
  diagnostics: Schema.Array(Schema.Struct({ code: Schema.Literal("truncatedPart") })),
});
export const RtfLimits = Schema.Struct({ maxBytes: limit, maxDepth: limit });
export const RtfDocument = Schema.Struct({
  codepage: byteOffsetSchema,
  text: Schema.String,
  paragraphs: strings,
  diagnostics: Schema.Array(
    Schema.Struct({ code: Schema.Literal("unsupportedCodepage"), codepage: byteOffsetSchema }),
  ),
});

export const TextFormatSchema = Schema.Literals([
  "pdf",
  "docx",
  "xlsx",
  "csv",
  "rtf",
  "xml",
  "txt",
  "md",
]);
export const ExtractTextOptionsSchema = Schema.Struct({
  format: Schema.optional(TextFormatSchema),
});
export type ExtractTextOptions = typeof ExtractTextOptionsSchema.Type;
export const TextSectionSchema = Schema.Struct({
  kind: Schema.Literals([
    "page",
    "sheet",
    "row",
    "paragraph",
    "heading",
    "listItem",
    "table",
    "text",
  ]),
  text: Schema.String,
  name: Schema.optional(Schema.String),
  pageIndex: Schema.optional(Schema.Int),
});
export type TextSection = typeof TextSectionSchema.Type;
export const ExtractedTextSchema = Schema.Struct({
  format: TextFormatSchema,
  text: Schema.String,
  sections: Schema.Array(TextSectionSchema),
  truncated: Schema.Boolean,
  diagnostics: Schema.Union([
    XlsxWorkbook.fields.diagnostics,
    DocxDocument.fields.diagnostics,
    CsvDocument.fields.diagnostics,
    RtfDocument.fields.diagnostics,
  ]),
});
export type ExtractedText = typeof ExtractedTextSchema.Type;

export type CsvOptions = Schema.Schema.Type<typeof CsvOptions>;
export type CsvDocument = Schema.Schema.Type<typeof CsvDocument>;
export type CsvWriteOptions = Schema.Schema.Type<typeof CsvWriteOptions>;
export type OfficeLimits = Schema.Schema.Type<typeof OfficeLimits>;
export type XlsxWorkbook = Schema.Schema.Type<typeof XlsxWorkbook>;
export type XlsxWriteWorkbook = Schema.Schema.Type<typeof XlsxWriteWorkbook>;
export type XlsxWriteSheet = Schema.Schema.Type<typeof XlsxWriteSheet>;
export type XlsxMatrixSheet = Schema.Schema.Type<typeof XlsxMatrixSheet>;
export type XlsxMatrixValue = Schema.Schema.Type<typeof XlsxMatrixValue>;
export type XlsxRowsOptions = Schema.Schema.Type<typeof XlsxRowsOptions>;
export type DocxDocument = Schema.Schema.Type<typeof DocxDocument>;
export type RtfDocument = Schema.Schema.Type<typeof RtfDocument>;
export type RtfLimits = Schema.Schema.Type<typeof RtfLimits>;
export type XmlLimits = Schema.Schema.Type<typeof XmlLimits>;
export type ScannedXml = Schema.Schema.Type<typeof ScannedXml>;
export type ZipEntryMetadata = Schema.Schema.Type<typeof ZipEntryMetadata>;
