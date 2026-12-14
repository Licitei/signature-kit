import { Context, Effect, FileSystem, Layer, Path, Schema, Semaphore } from "effect";
import {
  ParsersError,
  ParsersErrorCode,
  parsersErrorMessages,
  ParsersErrorMessagesSchema,
  ZipCreateOptionsSchema,
  ZipCompressionMethodSchema,
  ZipLimitsSchema,
} from "./config.js";
import type { ParsersErrorMessages, ZipCreateOptions, ZipLimits } from "./config.js";
import { byteOffsetSchema, maxUint32, safeOffsetSchema } from "./integers.js";
import { PayloadReader, payloadWriter } from "./signing-payload.js";
import {
  decodeZipCreate,
  decodeZipExtract,
  writeZipLimits,
  zipCreateRequest,
  zipExtractRequest,
  ZipCreateInputEntry,
} from "./zip.js";

export {
  ParsersError,
  ParsersErrorCode,
  parsersErrorMessages,
  ParsersErrorMessagesSchema,
  ZipCreateInputEntry,
};
export type { ParsersErrorMessages };

const HEADER_LEN = 8;
const STATUS_OK = 0;
const STATUS_FAILED = 1;
const CSV = 1;
const XLSX = 2;
const DOCX = 3;
const RTF = 4;
const ZIP_CREATE = 5;
const ZIP_EXTRACT = 6;
const WRITE_CSV = 7;
const WRITE_XLSX = 8;
const SCAN_XML = 9;
const ZIP_LIST = 10;
const ZIP_READ_ENTRY = 11;
const XML_START = 0;
const XML_EMPTY = 1;
const XML_END = 2;
const XML_TEXT = 3;
const XML_CDATA = 4;
const CELL_BLANK = 0;
const CELL_BOOL = 1;
const CELL_DATE = 2;
const CELL_ERROR = 3;
const CELL_NUMBER = 4;
const CELL_TEXT = 5;
const PARAGRAPH = 0;
const HEADING = 1;
const LIST_ITEM = 2;
const TABLE = 3;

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
export const XlsxWriteWorkbook = Schema.Struct({
  sheets: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      rows: Schema.Array(
        Schema.Struct({ rowNumber: byteOffsetSchema, cells: Schema.Array(writeCell) }),
      ),
      mergedRanges: Schema.optional(Schema.Array(Schema.Struct({ reference: Schema.String }))),
    }),
  ),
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

const optionalText = (reader: PayloadReader) => (reader.u32() === 0 ? undefined : reader.text());
const readStrings = (reader: PayloadReader) => reader.list(4, () => reader.text());
const readCsv = (reader: PayloadReader) => ({
  delimiter: String.fromCharCode(reader.u32()),
  hadBom: reader.u32() !== 0,
  headers: reader.u32() === 0 ? null : readStrings(reader),
  rows: reader.list(4, () => readStrings(reader)),
  diagnostics: reader.list(12, () => ({
    code: reader.text(),
    row: reader.u32(),
    column: reader.u32(),
  })),
});
const readCellValue = (reader: PayloadReader) => {
  switch (reader.u32()) {
    case CELL_BLANK:
      return { kind: "blank" };
    case CELL_BOOL:
      return { kind: "bool", value: reader.u32() !== 0 };
    case CELL_DATE:
      return { kind: "date", value: reader.text() };
    case CELL_ERROR:
      return { kind: "error", value: reader.text() };
    case CELL_NUMBER:
      return { kind: "number", value: reader.text() };
    case CELL_TEXT:
      return { kind: "text", value: reader.text() };
    default:
      return undefined;
  }
};
const readXlsx = (reader: PayloadReader) => ({
  truncated: reader.u32() !== 0,
  sheets: reader.list(16, () => ({
    name: reader.text(),
    truncated: reader.u32() !== 0,
    rows: reader.list(8, () => ({
      rowNumber: reader.u32(),
      cells: reader.list(16, () => ({
        column: reader.u32(),
        reference: reader.text(),
        formula: optionalText(reader),
        value: readCellValue(reader),
      })),
    })),
    mergedRanges: reader.list(20, () => ({
      reference: reader.text(),
      startCol: reader.u32(),
      startRow: reader.u32(),
      endCol: reader.u32(),
      endRow: reader.u32(),
    })),
  })),
  diagnostics: reader.list(16, () => ({
    code: reader.text(),
    detail: reader.text(),
    sheet: optionalText(reader),
    cellRef: optionalText(reader),
  })),
});
const readLinks = (reader: PayloadReader) =>
  reader.list(8, () => ({ text: reader.text(), url: reader.text() }));
const readRichText = (reader: PayloadReader) => ({
  text: reader.text(),
  hyperlinks: readLinks(reader),
});
const readDocx = (reader: PayloadReader) => {
  const truncated = reader.u32() !== 0;
  return {
    truncated,
    hyperlinks: readLinks(reader),
    blocks: reader.list(8, () => {
      switch (reader.u32()) {
        case PARAGRAPH:
          return { kind: "paragraph", ...readRichText(reader), style: optionalText(reader) };
        case HEADING:
          return { kind: "heading", ...readRichText(reader), level: reader.u32() };
        case LIST_ITEM:
          return {
            kind: "listItem",
            ...readRichText(reader),
            level: reader.u32(),
            ordered: reader.u32() !== 0,
          };
        case TABLE:
          return {
            kind: "table",
            rows: reader.list(4, () => ({
              cells: reader.list(20, () => ({
                ...readRichText(reader),
                colIndex: reader.u32(),
                colSpan: reader.u32(),
                rowSpan: reader.u32(),
              })),
            })),
          };
        default:
          return undefined;
      }
    }),
    diagnostics: truncated ? [{ code: "truncatedPart" }] : [],
  };
};
const readRtf = (reader: PayloadReader) => {
  const codepage = reader.u32();
  return {
    codepage,
    text: reader.text(),
    paragraphs: readStrings(reader),
    diagnostics: codepage === 1252 ? [] : [{ code: "unsupportedCodepage", codepage }],
  };
};

const readXml = (reader: PayloadReader) => ({
  events: reader.list(8, () => {
    const tag = reader.u32();
    switch (tag) {
      case XML_START:
      case XML_EMPTY:
        return {
          kind: tag === XML_START ? "start" : "empty",
          name: reader.text(),
          attributes: reader.list(8, () => ({ name: reader.text(), value: reader.text() })),
        };
      case XML_END:
        return { kind: "end", name: reader.text() };
      case XML_TEXT:
        return { kind: "text", text: reader.text() };
      case XML_CDATA:
        return { kind: "cdata", text: reader.text() };
      default:
        return undefined;
    }
  }),
  truncated: reader.u32() !== 0,
});
const readZipList = (reader: PayloadReader) =>
  reader.list(32, () => ({
    name: reader.text(),
    method: ZipCompressionMethodSchema.literals[reader.u32()],
    crc32: reader.u32(),
    compressedSize: reader.u64(),
    uncompressedSize: reader.u64(),
    isDirectory: reader.u32() !== 0,
  }));
const cellTags = {
  blank: CELL_BLANK,
  bool: CELL_BOOL,
  date: CELL_DATE,
  error: CELL_ERROR,
  number: CELL_NUMBER,
  text: CELL_TEXT,
} satisfies Record<typeof XlsxCellValue.Type.kind, number>;
const encodeWorkbook = (input: typeof XlsxWriteWorkbook.Type) => {
  const writer = payloadWriter();
  writer.u32(input.sheets.length);
  for (const sheet of input.sheets) {
    writer.text(sheet.name);
    writer.u32(sheet.rows.length);
    for (const row of sheet.rows) {
      writer.u32(row.rowNumber);
      writer.u32(row.cells.length);
      for (const { column, formula, value } of row.cells) {
        writer.u32(column);
        writer.u32(formula === undefined ? 0 : 1);
        if (formula !== undefined) writer.text(formula);
        writer.u32(cellTags[value.kind]);
        if (value.kind === "bool") writer.u32(value.value ? 1 : 0);
        else if (value.kind !== "blank") writer.text(value.value);
      }
    }
    writer.u32(sheet.mergedRanges?.length ?? 0);
    for (const range of sheet.mergedRanges ?? []) writer.text(range.reference);
  }
  return writer.finish();
};
const binaryRequest = (payload: Uint8Array) => ({
  totalLength: payload.byteLength,
  write: (target: Uint8Array) => target.set(payload),
});
const copyOutput = (payload: Uint8Array) => Effect.succeed(payload.slice());

const ParserExports = Schema.Struct({
  memory: Schema.instanceOf(WebAssembly.Memory),
  parsers_alloc: Schema.declare(
    (fn): fn is (length: number) => number => typeof fn === "function" && fn.length === 1,
  ),
  parsers_free: Schema.declare(
    (fn): fn is (pointer: number, length: number) => void =>
      typeof fn === "function" && fn.length === 2,
  ),
  parsers_run: Schema.declare(
    (fn): fn is (operation: number, pointer: number, length: number) => number =>
      typeof fn === "function" && fn.length === 3,
  ),
});
const loadFailed = () => new ParsersError({ code: "wasmLoadFailed" });
const invalidResult = () => new ParsersError({ code: "invalidResult" });
const invalidOptions = () => new ParsersError({ code: "invalidOptions" });

const documentRequest = (
  bytes: Uint8Array,
  options: ReadonlyArray<number | undefined>,
  zip?: ZipLimits,
) => {
  const start = zip === undefined ? 0 : 44;
  const offset = start + 4 * options.length;
  return {
    totalLength: offset + 4 + bytes.byteLength,
    write: (target: Uint8Array) => {
      const view = new DataView(target.buffer, target.byteOffset, target.byteLength);
      if (zip !== undefined)
        writeZipLimits(
          new DataView(target.buffer, target.byteOffset + 4 * options.length, 44),
          zip,
        );
      options.forEach((value, index) => view.setUint32(4 * index, value ?? maxUint32, true));
      view.setUint32(offset, bytes.byteLength, true);
      target.set(bytes, offset + 4);
    },
  };
};
const xmlOptions = (xml?: typeof XmlLimits.Type) => [
  xml?.maxBytes,
  xml?.maxDepth,
  xml?.maxAttributesPerTag,
  xml?.maxTokenBytes,
];
const officeRequest = (bytes: Uint8Array, { xml, zip }: typeof OfficeLimits.Type) =>
  documentRequest(bytes, xmlOptions(xml), zip ?? {});

const makeParsers = Effect.fnUntraced(function* (module: WebAssembly.Module) {
  const instance = yield* Effect.tryPromise({
    try: () => WebAssembly.instantiate(module),
    catch: loadFailed,
  });
  const core = yield* Schema.decodeUnknownEffect(ParserExports)(instance.exports).pipe(
    Effect.mapError(loadFailed),
  );
  const semaphore = yield* Semaphore.make(1);
  const run = <A>(
    operation: number,
    request: ReturnType<typeof documentRequest>,
    decode: (bytes: Uint8Array) => Effect.Effect<A, ParsersError>,
  ) => {
    const length = request.totalLength;
    if (length > maxUint32) return Effect.fail(new ParsersError({ code: "limitExceeded" }));
    return semaphore.withPermit(
      Effect.acquireUseRelease(
        Effect.acquireUseRelease(
          Effect.try({ try: () => core.parsers_alloc(length) >>> 0, catch: invalidResult }),
          (pointer) =>
            Effect.try({
              try: () => {
                if (pointer === 0) return undefined;
                request.write(new Uint8Array(core.memory.buffer, pointer, length));
                const result = core.parsers_run(operation, pointer, length) >>> 0;
                if (result === 0) return undefined;
                const header = new DataView(core.memory.buffer, result, HEADER_LEN);
                const total = header.getUint32(0, true);
                return {
                  result,
                  total,
                  status: header.getUint32(4, true),
                  bytes: new Uint8Array(
                    core.memory.buffer,
                    result + HEADER_LEN,
                    total - HEADER_LEN,
                  ),
                };
              },
              catch: invalidResult,
            }),
          (pointer) =>
            Effect.sync(() => {
              if (pointer !== 0) core.parsers_free(pointer, length);
            }),
        ),
        (block) => {
          if (block === undefined) return Effect.fail(new ParsersError({ code: "limitExceeded" }));
          if (block.status === STATUS_OK) return decode(block.bytes);
          if (block.status !== STATUS_FAILED) return Effect.fail(invalidResult());
          const reader = new PayloadReader(block.bytes);
          const code = reader.text();
          return Effect.fail(
            reader.done() && Schema.is(ParsersErrorCode)(code)
              ? new ParsersError({ code })
              : invalidResult(),
          );
        },
        (block) =>
          Effect.sync(() => {
            if (block !== undefined) core.parsers_free(block.result, block.total);
          }),
      ),
    );
  };
  const parse = <O, A>(
    operation: number,
    options: Schema.Decoder<O>,
    request: (bytes: Uint8Array, options: O) => ReturnType<typeof documentRequest>,
    schema: Schema.Decoder<A>,
    read: (reader: PayloadReader) => unknown,
  ) =>
    Effect.fn(function* (bytes: Uint8Array, raw?: O) {
      if (!Schema.is(Schema.Uint8Array)(bytes)) return yield* invalidOptions();
      const values = yield* Schema.decodeUnknownEffect(options)(raw === undefined ? {} : raw).pipe(
        Effect.mapError(invalidOptions),
      );
      return yield* run(operation, request(bytes, values), (payload) => {
        const reader = new PayloadReader(payload);
        const result = read(reader);
        return reader.done()
          ? Schema.decodeUnknownEffect(schema)(result).pipe(Effect.mapError(invalidResult))
          : Effect.fail(invalidResult());
      });
    });
  return {
    writeCsv: Effect.fn(function* (
      rows: ReadonlyArray<ReadonlyArray<string>>,
      options: typeof CsvWriteOptions.Type = {},
    ) {
      const input = yield* Schema.decodeUnknownEffect(Schema.Array(strings))(rows).pipe(
        Effect.mapError(invalidOptions),
      );
      const { format } = yield* Schema.decodeUnknownEffect(CsvWriteOptions)(options).pipe(
        Effect.mapError(invalidOptions),
      );
      const writer = payloadWriter();
      writer.u32(format === "excelBr" ? 1 : 0);
      writer.u32(input.length);
      for (const row of input) {
        writer.u32(row.length);
        row.forEach(writer.text);
      }
      return yield* run(WRITE_CSV, binaryRequest(writer.finish()), copyOutput);
    }),
    writeXlsx: Effect.fn(function* (workbook: typeof XlsxWriteWorkbook.Type) {
      const input = yield* Schema.decodeUnknownEffect(XlsxWriteWorkbook)(workbook).pipe(
        Effect.mapError(invalidOptions),
      );
      return yield* run(WRITE_XLSX, binaryRequest(encodeWorkbook(input)), copyOutput);
    }),
    scanXml: parse(
      SCAN_XML,
      XmlLimits,
      (bytes, limits) => documentRequest(bytes, xmlOptions(limits)),
      ScannedXml,
      readXml,
    ),
    zipList: parse(
      ZIP_LIST,
      ZipLimitsSchema,
      (bytes, limits) => documentRequest(bytes, [], limits),
      Schema.Array(ZipEntryMetadata),
      readZipList,
    ),
    zipReadEntry: Effect.fn(function* (bytes: Uint8Array, name: string, limits: ZipLimits = {}) {
      if (!Schema.is(Schema.Uint8Array)(bytes) || typeof name !== "string")
        return yield* invalidOptions();
      const validated = yield* Schema.decodeUnknownEffect(ZipLimitsSchema)(limits).pipe(
        Effect.mapError(invalidOptions),
      );
      const writer = payloadWriter();
      writer.text(name);
      const prefix = writer.finish();
      const archive = documentRequest(bytes, [], validated);
      return yield* run(
        ZIP_READ_ENTRY,
        {
          totalLength: prefix.byteLength + archive.totalLength,
          write: (target) => {
            target.set(prefix);
            archive.write(target.subarray(prefix.byteLength));
          },
        },
        copyOutput,
      );
    }),
    parseCsv: parse(
      CSV,
      CsvOptions,
      (bytes, options) =>
        documentRequest(bytes, [
          options.delimiter?.charCodeAt(0) ?? 0,
          options.hasHeader === false ? 0 : 1,
          options.maxBytes,
          options.maxRows,
          options.maxColumns,
        ]),
      CsvDocument,
      readCsv,
    ),
    parseDocx: parse(DOCX, OfficeLimits, officeRequest, DocxDocument, readDocx),
    parseXlsx: parse(XLSX, OfficeLimits, officeRequest, XlsxWorkbook, readXlsx),
    parseRtf: parse(
      RTF,
      RtfLimits,
      (bytes, limits) => documentRequest(bytes, [limits.maxBytes, limits.maxDepth]),
      RtfDocument,
      readRtf,
    ),
    zipCreate: Effect.fn(function* (
      entries: ReadonlyArray<ZipCreateInputEntry>,
      options: ZipCreateOptions = {},
    ) {
      const input = yield* Schema.decodeUnknownEffect(Schema.Array(ZipCreateInputEntry))(
        entries,
      ).pipe(Effect.mapError(invalidOptions));
      const validated = yield* Schema.decodeUnknownEffect(ZipCreateOptionsSchema)(options).pipe(
        Effect.mapError(invalidOptions),
      );
      return yield* run(ZIP_CREATE, zipCreateRequest(input, validated), decodeZipCreate);
    }),
    zipExtract: Effect.fn(function* (bytes: Uint8Array, limits: ZipLimits = {}) {
      if (!Schema.is(Schema.Uint8Array)(bytes)) return yield* invalidOptions();
      const validated = yield* Schema.decodeUnknownEffect(ZipLimitsSchema)(limits).pipe(
        Effect.mapError(invalidOptions),
      );
      return yield* run(ZIP_EXTRACT, zipExtractRequest(bytes, validated), decodeZipExtract);
    }),
  };
});

export type ParsersService = Effect.Success<ReturnType<typeof makeParsers>>;
export class Parsers extends Context.Service<Parsers, ParsersService>()(
  "@signature-kit/engine/Parsers",
) {}
export const parsersLayer = <R>(
  load: Effect.Effect<WebAssembly.Module, ParsersError, R>,
): Layer.Layer<Parsers, ParsersError, R> =>
  Layer.effect(Parsers, Effect.flatMap(load, makeParsers));
const compile = (bytes: Uint8Array) =>
  Effect.tryPromise({ try: () => WebAssembly.compile(new Uint8Array(bytes)), catch: loadFailed });
export const parsersModuleLayer = (module: WebAssembly.Module) =>
  parsersLayer(Effect.succeed(module));

export const parsersBytesLayer = (bytes: Uint8Array) => parsersLayer(compile(bytes));
const wasm = new URL("./parsers.wasm", import.meta.url);
export const parsersFileLayer = parsersLayer(
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const fs = yield* FileSystem.FileSystem;
    const location = yield* path.fromFileUrl(wasm).pipe(Effect.mapError(loadFailed));
    return yield* compile(yield* fs.readFile(location).pipe(Effect.mapError(loadFailed)));
  }),
);
export const parsersBrowserLayer = parsersLayer(
  Effect.tryPromise({
    try: async (signal) => {
      const response = await fetch(wasm, { signal });
      if (!response.ok) {
        await response.body?.cancel();
        return undefined;
      }
      return response.headers.get("content-type") === "application/wasm"
        ? WebAssembly.compileStreaming(response)
        : WebAssembly.compile(await response.arrayBuffer());
    },
    catch: loadFailed,
  }).pipe(Effect.filterOrFail((module) => module !== undefined, loadFailed)),
);
