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

const SNIFF_BYTES = 4096;
const MAX_EMPTY_COLUMNS = 64;

const sniffSample = (bytes: Uint8Array) => {
  if (bytes.length <= SNIFF_BYTES) return bytes;
  let end = SNIFF_BYTES;
  while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end--;
  const head = bytes.subarray(0, end);
  const newline = head.lastIndexOf(0x0a);
  return newline > 0 ? head.subarray(0, newline + 1) : head;
};

const proseLine = (line: string) =>
  /[.!?…]["')\]]?$/.test(line) || (/[,;] /.test(line) && !/[,;](?! )/.test(line));

const tabular = Effect.fnUntraced(function* (sample: Uint8Array, parsers: ParsersService) {
  const lines = new TextDecoder()
    .decode(sample)
    .split(/\r\n?|\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "");
  if (lines.length < 2) return false;
  const { rows } = yield* parsers.parseCsv(sample, { hasHeader: false });
  const counts = new Map<number, number>();
  for (const row of rows) counts.set(row.length, (counts.get(row.length) ?? 0) + 1);
  const [columns, matching] = [...counts].reduce<readonly [number, number]>(
    (best, entry) => (entry[1] > best[1] ? entry : best),
    [0, 0],
  );
  if (columns < 2 || matching * 2 <= rows.length) return false;
  const prose = lines.filter(proseLine).length;
  return rows.length >= 3 ? prose * 2 < lines.length : prose === 0;
});

const sniff = Effect.fnUntraced(function* (bytes: Uint8Array, parsers: ParsersService) {
  const head = sniffSample(bytes);
  const sample = new TextDecoder().decode(head).trimStart();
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
  if (/[,;\t]/.test(sample) && /[\r\n]/.test(sample) && (yield* tabular(head, parsers)))
    return "csv";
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

const rowText = (cells: ReadonlyArray<{ readonly column: number; readonly text: string }>) => {
  let line = "";
  let previous = 0;
  for (const { column, text } of cells) {
    const gap = column - previous;
    line += "\t".repeat(gap > MAX_EMPTY_COLUMNS ? 1 : gap) + text;
    previous = column;
  }
  return line;
};

const extractWith = Effect.fnUntraced(function* (
  bytes: Uint8Array,
  options: ExtractTextOptions,
  core: Option.Option<PdfCore["Service"]>,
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
          const fields = new Map<number, string>();
          for (const cell of row.cells) {
            if (cell.column >= 16384)
              return yield* new ParsersError({ code: "xlsx.INVALID_PACKAGE" });
            fields.set(cell.column, cellText(cell.value));
          }
          rows.push(
            rowText(
              [...fields]
                .filter(([, text]) => text !== "")
                .sort(([left], [right]) => left - right)
                .map(([column, text]) => ({ column, text })),
            ),
          );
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

export const extractText = Effect.fn("extractText")(function* (
  bytes: Uint8Array,
  options: ExtractTextOptions = {},
) {
  return yield* extractWith(bytes, options, yield* Effect.serviceOption(PdfCore));
});

export const extractTextWithPdf = Effect.fn("extractTextWithPdf")(function* (
  bytes: Uint8Array,
  options: ExtractTextOptions = {},
) {
  return yield* extractWith(bytes, options, Option.some(yield* PdfCore));
});
