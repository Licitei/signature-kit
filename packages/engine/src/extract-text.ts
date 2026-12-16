import { LocalError } from "./contracts/signing.js";
import { observeParser, SignatureKitEvents } from "./events.js";
import { Context, Effect, Option, Schema } from "effect";
import { Parsers, ParsersError } from "./wasm/parsers.js";
import type { ParsersService, XlsxCellValue } from "./wasm/parsers.js";
import { PdfCore } from "./wasm/pdf-signing-core.js";
import * as Traced from "./tracing.js";

export {
  TextFormatSchema,
  ExtractTextOptionsSchema,
  TextSectionSchema,
  ExtractedTextSchema,
} from "./parser-schemas.js";
export type { ExtractTextOptions, ExtractedText, TextSection } from "./parser-schemas.js";
import { ExtractTextOptionsSchema } from "./parser-schemas.js";
import type { ExtractedText, ExtractTextOptions, TextSection } from "./parser-schemas.js";
const SNIFF_BYTES = 4096;
const MAX_EMPTY_COLUMNS = 64;

const sniffSample = (bytes: Uint8Array) => {
  if (bytes.length <= SNIFF_BYTES) return bytes;
  const boundary = bytes
    .subarray(1, SNIFF_BYTES + 1)
    .findLastIndex((byte) => (byte & 0xc0) !== 0x80);
  const head = bytes.subarray(0, boundary + 1);
  const newline = head.lastIndexOf(0x0a);
  return newline > 0 ? head.subarray(0, newline + 1) : head;
};

const proseLine = (line: string) =>
  /[.!?…]["')\]]?$/.test(line) || (/[,;] /.test(line) && !/[,;](?! )/.test(line));

const utf8 = new TextDecoder();
const strictUtf8 = new TextDecoder("utf-8", { fatal: true });

const tabular = Effect.fnUntraced(function* (sample: Uint8Array, parsers: ParsersService) {
  const lines = utf8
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
  const sample = utf8.decode(head).trimStart();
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

const rowText = (cells: ReadonlyArray<{ readonly column: number; readonly text: string }>) =>
  cells
    .map(({ column, text }, index) => {
      const gap = column - (cells[index - 1]?.column ?? 0);
      return "\t".repeat(gap > MAX_EMPTY_COLUMNS ? 1 : gap) + text;
    })
    .join("");

type Extraction = {
  readonly sections: ReadonlyArray<TextSection>;
  readonly truncated: boolean;
  readonly diagnostics: ExtractedText["diagnostics"];
};

const xmlSections = (events: ReadonlyArray<object>): Array<TextSection> =>
  events
    .reduce<string[]>(
      (groups, event) => {
        if ("text" in event && typeof event.text === "string") {
          groups[groups.length - 1] += event.text;
        } else groups.push("");
        return groups;
      },
      [""],
    )
    .filter((text) => text.trim().length > 0)
    .map((text) => ({ kind: "text", text }));

type XlsxSheet = Effect.Success<ReturnType<ParsersService["parseXlsx"]>>["sheets"][number];

const sheetText = Effect.fnUntraced(function* (sheet: XlsxSheet) {
  const rows: string[] = [];
  for (const row of sheet.rows) {
    const fields = new Map<number, string>();
    for (const cell of row.cells) {
      if (cell.column >= 16384) return yield* new ParsersError({ code: "xlsx.INVALID_PACKAGE" });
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
  return rows.join("\n");
});

const extractSections = Effect.fnUntraced(function* (
  bytes: Uint8Array,
  format: NonNullable<ExtractTextOptions["format"]>,
  core: Option.Option<PdfCore["Service"]>,
  parsers: ParsersService,
) {
  switch (format) {
    case "pdf": {
      if (Option.isNone(core)) return yield* new ParsersError({ code: "pdfCoreRequired" });
      const pages = yield* core.value
        .text(bytes)
        .pipe(Effect.mapError(LocalError.fromPdfCore("pdfReadFailed")));
      return {
        sections: pages.map((text, pageIndex): TextSection => ({ kind: "page", pageIndex, text })),
        truncated: false,
        diagnostics: [],
      } satisfies Extraction;
    }
    case "docx": {
      const doc = yield* parsers.parseDocx(bytes);
      return {
        sections: doc.blocks.map((block): TextSection => ({
          kind: block.kind,
          text:
            block.kind === "table"
              ? block.rows.map((row) => row.cells.map((cell) => cell.text).join("\t")).join("\n")
              : block.text,
        })),
        truncated: doc.truncated,
        diagnostics: doc.diagnostics,
      } satisfies Extraction;
    }
    case "xlsx": {
      const workbook = yield* parsers.parseXlsx(bytes);
      const sections = yield* Effect.forEach(workbook.sheets, (sheet) =>
        Effect.map(sheetText(sheet), (text): TextSection => ({
          kind: "sheet",
          name: sheet.name,
          text,
        })),
      );
      return {
        sections,
        truncated: workbook.truncated,
        diagnostics: workbook.diagnostics,
      } satisfies Extraction;
    }
    case "csv": {
      const doc = yield* parsers.parseCsv(bytes, { hasHeader: false });
      return {
        sections: doc.rows.map((row): TextSection => ({ kind: "row", text: row.join("\t") })),
        truncated: false,
        diagnostics: doc.diagnostics,
      } satisfies Extraction;
    }
    case "rtf": {
      const doc = yield* parsers.parseRtf(bytes);
      return {
        sections: doc.paragraphs.map((text): TextSection => ({ kind: "paragraph", text })),
        truncated: false,
        diagnostics: doc.diagnostics,
      } satisfies Extraction;
    }
    case "xml": {
      const doc = yield* parsers.scanXml(bytes);
      return {
        sections: xmlSections(doc.events),
        truncated: doc.truncated,
        diagnostics: [],
      } satisfies Extraction;
    }
    case "txt":
    case "md": {
      const text = yield* Effect.try({
        try: () => strictUtf8.decode(bytes),
        catch: () => new ParsersError({ code: "invalidUtf8" }),
      });
      if (text.includes("\0")) return yield* new ParsersError({ code: "unsupportedFormat" });
      return {
        sections: [{ kind: "text", text }],
        truncated: false,
        diagnostics: [],
      } satisfies Extraction;
    }
  }
});

const extractWith = Effect.fnUntraced(function* (
  bytes: Uint8Array,
  options: ExtractTextOptions,
  core: Option.Option<PdfCore["Service"]>,
) {
  yield* Schema.decodeUnknownEffect(Schema.Uint8Array)(bytes).pipe(
    Effect.mapError(
      (error) =>
        new ParsersError({
          code: "invalidOptions",
          schemaName: "ExtractTextBytes",
          issueMessage: String(error),
        }),
    ),
  );
  yield* Schema.decodeUnknownEffect(ExtractTextOptionsSchema)(options).pipe(
    Effect.mapError(
      (error) =>
        new ParsersError({
          code: "invalidOptions",
          schemaName: "ExtractTextOptions",
          issueMessage: String(error),
        }),
    ),
  );
  const parsers = yield* Parsers;
  const format = options.format ?? (yield* sniff(bytes, parsers));
  const { sections, truncated, diagnostics } = yield* extractSections(bytes, format, core, parsers);
  const document: ExtractedText = {
    format,
    text: sections.map((section) => section.text).join("\n"),
    sections,
    truncated,
    diagnostics,
  };
  return document;
});

const ownParserEvents = <A, E>(effect: Effect.Effect<A, E, Parsers>) =>
  Effect.updateContext(effect, (context: Context.Context<Parsers>) =>
    Context.omit(SignatureKitEvents)(context),
  );

export const extractText = Effect.fn(
  function* (bytes: Uint8Array, options: ExtractTextOptions = {}) {
    return yield* ownParserEvents(extractWith(bytes, options, Option.none()));
  },
  (effect, bytes, options?) => observeParser(effect, options?.format, bytes, (value) => value),
  Traced.withSpan("extractText"),
);

export const extractTextWithPdf = Effect.fn(
  function* (bytes: Uint8Array, options: ExtractTextOptions = {}) {
    return yield* ownParserEvents(extractWith(bytes, options, Option.some(yield* PdfCore)));
  },
  (effect, bytes, options?) => observeParser(effect, options?.format, bytes, (value) => value),
  Traced.withSpan("extractTextWithPdf"),
);
