import { Effect, Option, Schema } from "effect";
import {
  CsvDocument,
  DocxDocument,
  Parsers,
  ParsersError,
  RtfDocument,
  XlsxWorkbook,
} from "./wasm/parsers.js";
import type { ParsersService, XlsxCellValue } from "./wasm/parsers.js";
import { PdfCore } from "./wasm/pdf-signing-core.js";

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

const sniff = Effect.fnUntraced(function* (bytes: Uint8Array, parsers: ParsersService) {
  const sample = new TextDecoder().decode(bytes.subarray(0, 4096)).trimStart();
  if (sample.startsWith("%PDF-")) return "pdf";
  if (sample.startsWith("{\\rtf")) return "rtf";
  if (sample.startsWith("PK\x03\x04") || sample.startsWith("PK\x05\x06")) {
    const entries = yield* parsers.zipList(bytes);
    if (entries.some((entry) => entry.name === "xl/workbook.xml")) return "xlsx";
    if (entries.some((entry) => entry.name === "word/document.xml")) return "docx";
    if (entries.some((entry) => entry.name === "[Content_Types].xml")) {
      const types = yield* parsers.scanXml(
        yield* parsers.zipReadEntry(bytes, "[Content_Types].xml"),
      );
      for (const event of types.events) {
        if (!("attributes" in event)) continue;
        const contentType =
          event.attributes.find((attr) => attr.name === "ContentType")?.value ?? "";
        if (contentType.endsWith("spreadsheetml.sheet.main+xml")) return "xlsx";
        if (contentType.endsWith("wordprocessingml.document.main+xml")) return "docx";
      }
    }
    return yield* new ParsersError({ code: "unsupportedFormat" });
  }
  if (sample.startsWith("<")) return "xml";
  if (/^(?:#{1,6}[ \t]|\x60{3}|~~~|[-*+] \[[ xX]\])/m.test(sample)) return "md";
  if (/[,;]/.test(sample) && /[\r\n]/.test(sample)) {
    const { headers, rows } = yield* parsers.parseCsv(new TextEncoder().encode(sample));
    if (headers !== null && headers.length > 1 && rows.some((row) => row.length === headers.length))
      return "csv";
  }
  return "txt";
});

const cellText = (value: typeof XlsxCellValue.Type) => {
  switch (value.kind) {
    case "blank":
      return "";
    case "bool":
      return value.value ? "TRUE" : "FALSE";
    case "date":
    case "error":
    case "text":
    case "number":
      return value.value;
  }
};

export const extractText = Effect.fn("extractText")(function* (
  bytes: Uint8Array,
  options: ExtractTextOptions = {},
) {
  if (!Schema.is(Schema.Uint8Array)(bytes) || !Schema.is(ExtractTextOptionsSchema)(options))
    return yield* new ParsersError({ code: "invalidOptions" });
  const parsers = yield* Parsers;
  const format = options.format ?? (yield* sniff(bytes, parsers));
  const sections: Array<TextSection> = [];
  let truncated = false;
  let diagnostics: ExtractedText["diagnostics"] = [];
  switch (format) {
    case "pdf": {
      const core = yield* Effect.serviceOption(PdfCore);
      if (Option.isNone(core)) return yield* new ParsersError({ code: "pdfCoreRequired" });
      const pages = yield* core.value.text(bytes);
      pages.forEach((text, pageIndex) => sections.push({ kind: "page", pageIndex, text }));
      break;
    }
    case "docx": {
      const doc = yield* parsers.parseDocx(bytes);
      truncated = doc.truncated;
      diagnostics = doc.diagnostics;
      for (const block of doc.blocks) {
        const text =
          block.kind === "table"
            ? block.rows.map((row) => row.cells.map((cell) => cell.text).join("\t")).join("\n")
            : block.text;
        sections.push({ kind: block.kind, text });
      }
      break;
    }
    case "xlsx": {
      const workbook = yield* parsers.parseXlsx(bytes);
      truncated = workbook.truncated;
      diagnostics = workbook.diagnostics;
      for (const sheet of workbook.sheets) {
        const rows: string[] = [];
        for (const row of sheet.rows) {
          const fields: string[] = [];
          for (const cell of row.cells) {
            if (cell.column >= 16384)
              return yield* new ParsersError({ code: "xlsx.INVALID_PACKAGE" });
            fields[cell.column] = cellText(cell.value);
          }
          rows.push(fields.join("\t"));
        }
        const text = rows.join("\n");
        sections.push({ kind: "sheet", name: sheet.name, text });
      }
      break;
    }
    case "csv": {
      const doc = yield* parsers.parseCsv(bytes, { hasHeader: false });
      diagnostics = doc.diagnostics;
      for (const row of doc.rows) sections.push({ kind: "row", text: row.join("\t") });
      break;
    }
    case "rtf": {
      const doc = yield* parsers.parseRtf(bytes);
      diagnostics = doc.diagnostics;
      for (const text of doc.paragraphs) sections.push({ kind: "paragraph", text });
      break;
    }
    case "xml": {
      const doc = yield* parsers.scanXml(bytes);
      truncated = doc.truncated;
      let current = "";
      for (const event of doc.events) {
        if ("text" in event) current += event.text;
        else {
          if (current.trim().length > 0) sections.push({ kind: "text", text: current });
          current = "";
        }
      }
      if (current.trim().length > 0) sections.push({ kind: "text", text: current });
      break;
    }
    case "txt":
    case "md": {
      const text = yield* Effect.try({
        try: () => new TextDecoder("utf-8", { fatal: true }).decode(bytes),
        catch: () => new ParsersError({ code: "invalidUtf8" }),
      });
      if (text.includes("\0")) return yield* new ParsersError({ code: "unsupportedFormat" });
      sections.push({ kind: "text", text });
      break;
    }
  }
  const document: ExtractedText = {
    format,
    text: sections.map((section) => section.text).join("\n"),
    sections,
    truncated,
    diagnostics,
  };
  return document;
});
