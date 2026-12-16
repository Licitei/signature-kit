import type { ParserFormat } from "../events.js";
import { observeParser } from "../events.js";
import type {
  XlsxCellValue,
  XlsxMatrixValue,
  XlsxRowsOptions,
  XlsxWriteSheet,
} from "../parser-schemas.js";
import {
  XlsxMatrixSheet,
  CsvOptions,
  CsvDocument,
  CsvWriteOptions,
  XmlLimits,
  OfficeLimits,
  ScannedXml,
  ZipEntryMetadata,
  XlsxWriteWorkbook,
  XlsxWorkbook,
  DocxDocument,
  RtfLimits,
  RtfDocument,
} from "../parser-schemas.js";
export {
  CsvOptions,
  CsvDocument,
  CsvWriteOptions,
  XmlLimits,
  OfficeLimits,
  ScannedXml,
  ZipEntryMetadata,
  XlsxCellValue,
  XlsxMatrixSheet,
  XlsxMatrixValue,
  XlsxRowsOptions,
  XlsxWriteSheet,
  XlsxWriteWorkbook,
  XlsxWorkbook,
  DocxDocument,
  RtfLimits,
  RtfDocument,
} from "../parser-schemas.js";
import { Clock, Context, Effect, FileSystem, Layer, Path, RcRef, Schema, Semaphore } from "effect";
import {
  ParsersError,
  ParsersErrorCode,
  parsersErrorMessages,
  ParsersErrorMessagesSchema,
  ZipCreateOptionsSchema,
  ZipCompressionMethodSchema,
  ZipLimitsSchema,
} from "./config.js";
import type {
  ParsersErrorMessages,
  ParsersSchemaName,
  ZipCreateOptions,
  ZipLimits,
} from "./config.js";
import { wasmFn } from "./abi.js";
import { makeWasmHost, withinMemory } from "./host.js";
import type { WasmHost } from "./host.js";
import { fetchWasmModule, readWasmModule, wasmInstanceRef, withWasmInstance } from "./instance.js";
import type { WasmLoadFailure } from "./instance.js";
import { inputDataView, inputLength, inputView } from "../byte-input.js";
import { maxUint32 } from "./integers.js";
import { makeWasmTrace, wasmTraceImports } from "./trace.js";
import type { WasmTrace } from "./trace.js";
import { PayloadReader, payloadWriter } from "./signing-payload.js";
import {
  decodeZipCreate,
  decodeZipExtract,
  writeZipLimits,
  zipCreateRequest,
  zipExtractRequest,
  ZipCreateDataEntry,
  ZipCreateEntry,
  ZipCreateInputEntry,
  zipParts,
} from "./zip.js";

export {
  ParsersError,
  ParsersErrorCode,
  parsersErrorMessages,
  ParsersErrorMessagesSchema,
  ZipCreateDataEntry,
  ZipCreateEntry,
  ZipCreateInputEntry,
};

type CellValue = typeof XlsxCellValue.Type;
type WriteRows = XlsxWriteSheet["rows"];

const isMatrixSheet = Schema.is(XlsxMatrixSheet);
const matrixCell = (value: XlsxMatrixValue): CellValue | undefined => {
  if (value === undefined) return undefined;
  if (value === null) return { kind: "blank" };
  if (typeof value === "string") return { kind: "text", value };
  if (typeof value === "number") return { kind: "number", value: String(value) };
  if (typeof value === "boolean") return { kind: "bool", value };
  return value;
};
const writeSheet = (
  sheet: XlsxWriteSheet | XlsxMatrixSheet,
): {
  readonly name: string;
  readonly rows: WriteRows;
  readonly mergedRanges: ReadonlyArray<string>;
} => ({
  name: sheet.name,
  rows: isMatrixSheet(sheet)
    ? sheet.rows.flatMap((values, index) => {
        const cells = Array.from(values, (value, column) => {
          const cell = matrixCell(value);
          return cell === undefined ? [] : [{ column, value: cell }];
        }).flat();
        return cells.length === 0 ? [] : [{ rowNumber: index + 1, cells }];
      })
    : sheet.rows,
  mergedRanges: (sheet.mergedRanges ?? []).map((range) =>
    typeof range === "string" ? range : range.reference,
  ),
});

type XlsxSheetValues = (typeof XlsxWorkbook.Type)["sheets"][number];
type XlsxRawValue = string | number | boolean;

const cellText = (value: CellValue, empty: string): string =>
  value.kind === "blank"
    ? empty
    : value.kind === "bool"
      ? value.value
        ? "TRUE"
        : "FALSE"
      : value.value;

const cellRaw = (value: CellValue, empty: string): XlsxRawValue =>
  value.kind === "blank" ? empty : value.kind === "number" ? Number(value.value) : value.value;

export type XlsxSparseRow<A> = {
  readonly rowNumber: number;
  readonly cells: ReadonlyArray<{ readonly column: number; readonly value: A }>;
};

export function xlsxSparseRows(
  sheet: XlsxSheetValues,
  options?: Omit<XlsxRowsOptions, "maxCells"> & { readonly values?: "text" },
): Iterable<XlsxSparseRow<string>>;
export function xlsxSparseRows(
  sheet: XlsxSheetValues,
  options: Omit<XlsxRowsOptions, "maxCells"> & { readonly values: "raw" },
): Iterable<XlsxSparseRow<XlsxRawValue>>;
export function* xlsxSparseRows(
  sheet: XlsxSheetValues,
  { values = "text", empty = "" }: Omit<XlsxRowsOptions, "maxCells"> = {},
): Iterable<XlsxSparseRow<XlsxRawValue>> {
  const read = values === "raw" ? cellRaw : cellText;
  for (const row of sheet.rows)
    yield {
      rowNumber: row.rowNumber,
      cells: row.cells.map((cell) => ({ column: cell.column, value: read(cell.value, empty) })),
    };
}

export function xlsxRows(
  sheet: XlsxSheetValues,
  options?: XlsxRowsOptions & { readonly values?: "text" },
): Effect.Effect<ReadonlyArray<ReadonlyArray<string>>, ParsersError>;
export function xlsxRows(
  sheet: XlsxSheetValues,
  options: XlsxRowsOptions & { readonly values: "raw" },
): Effect.Effect<ReadonlyArray<ReadonlyArray<XlsxRawValue>>, ParsersError>;
export function xlsxRows(
  sheet: XlsxSheetValues,
  { values = "text", empty = "", maxCells = 1_000_000 }: XlsxRowsOptions = {},
): Effect.Effect<ReadonlyArray<ReadonlyArray<XlsxRawValue>>, ParsersError> {
  const read = values === "raw" ? cellRaw : cellText;
  const height = sheet.rows.reduce((max, row) => Math.max(max, row.rowNumber), 0);
  const width = sheet.rows.reduce(
    (max, row) => row.cells.reduce((rowMax, cell) => Math.max(rowMax, cell.column + 1), max),
    0,
  );
  if (height * Math.max(width, 1) > maxCells)
    return Effect.fail(new ParsersError({ code: "limitExceeded" }));
  const grid = Array.from({ length: height }, (): XlsxRawValue[] =>
    Array.from({ length: width }, () => empty),
  );
  for (const row of sheet.rows) {
    const line = grid[row.rowNumber - 1];
    if (line !== undefined)
      for (const cell of row.cells) line[cell.column] = read(cell.value, empty);
  }
  return Effect.succeed(grid);
}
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

type TagReader = (reader: PayloadReader) => unknown;
type TagReaders = Readonly<Partial<Record<number, TagReader>>>;
const readTagged = (reader: PayloadReader, cases: TagReaders): unknown =>
  cases[reader.u32()]?.(reader);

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
const cellTags = {
  blank: CELL_BLANK,
  bool: CELL_BOOL,
  date: CELL_DATE,
  error: CELL_ERROR,
  number: CELL_NUMBER,
  text: CELL_TEXT,
} satisfies Record<typeof XlsxCellValue.Type.kind, number>;
const readCellText =
  (kind: "date" | "error" | "number" | "text"): TagReader =>
  (reader) => ({ kind, value: reader.text() });
const cellCases: TagReaders = {
  [CELL_BLANK]: () => ({ kind: "blank" }),
  [CELL_BOOL]: (reader) => ({ kind: "bool", value: reader.u32() !== 0 }),
  [CELL_DATE]: readCellText("date"),
  [CELL_ERROR]: readCellText("error"),
  [CELL_NUMBER]: readCellText("number"),
  [CELL_TEXT]: readCellText("text"),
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
        value: readTagged(reader, cellCases),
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
const docxCases: TagReaders = {
  [PARAGRAPH]: (reader) => ({
    kind: "paragraph",
    ...readRichText(reader),
    style: optionalText(reader),
  }),
  [HEADING]: (reader) => ({ kind: "heading", ...readRichText(reader), level: reader.u32() }),
  [LIST_ITEM]: (reader) => ({
    kind: "listItem",
    ...readRichText(reader),
    level: reader.u32(),
    ordered: reader.u32() !== 0,
  }),
  [TABLE]: (reader) => ({
    kind: "table",
    rows: reader.list(4, () => ({
      cells: reader.list(20, () => ({
        ...readRichText(reader),
        colIndex: reader.u32(),
        colSpan: reader.u32(),
        rowSpan: reader.u32(),
      })),
    })),
  }),
};
const readDocx = (reader: PayloadReader) => {
  const truncated = reader.u32() !== 0;
  return {
    truncated,
    hyperlinks: readLinks(reader),
    blocks: reader.list(8, () => readTagged(reader, docxCases)),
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

const xmlElement =
  (kind: "start" | "empty"): TagReader =>
  (reader) => ({
    kind,
    name: reader.text(),
    attributes: reader.list(8, () => ({ name: reader.text(), value: reader.text() })),
  });
const xmlText =
  (kind: "text" | "cdata"): TagReader =>
  (reader) => ({ kind, text: reader.text() });
const xmlCases: TagReaders = {
  [XML_START]: xmlElement("start"),
  [XML_EMPTY]: xmlElement("empty"),
  [XML_END]: (reader) => ({ kind: "end", name: reader.text() }),
  [XML_TEXT]: xmlText("text"),
  [XML_CDATA]: xmlText("cdata"),
};
const readXml = (reader: PayloadReader) => ({
  events: reader.list(8, () => readTagged(reader, xmlCases)),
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
const encodeWorkbook = (input: typeof XlsxWriteWorkbook.Type) => {
  const writer = payloadWriter();
  writer.u32(input.sheets.length);
  for (const sheet of input.sheets.map(writeSheet)) {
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
    writer.u32(sheet.mergedRanges.length);
    for (const range of sheet.mergedRanges) writer.text(range);
  }
  return writer.finish();
};
const binaryRequest = (payload: Uint8Array) => ({
  totalLength: inputLength(payload),
  write: (target: Uint8Array) => {
    if (inputLength(payload) !== inputLength(target)) return false;
    target.set(payload);
    return true;
  },
});
const copyOutput = (payload: Uint8Array<ArrayBuffer>) => Effect.succeed(payload.slice());

const ParsersExportsSchema = Schema.Struct({
  memory: Schema.instanceOf(WebAssembly.Memory),
  sk_alloc: wasmFn<(length: number) => number>(1, "sk_alloc"),
  sk_free: wasmFn<(pointer: number, length: number) => void>(2, "sk_free"),
  parsers_run: wasmFn<(operation: number, pointer: number, length: number) => number>(
    3,
    "parsers_run",
  ),
  sk_trace_enable: Schema.optional(wasmFn<(level: number) => void>(1, "sk_trace_enable")),
  sk_trace_drain: Schema.optional(wasmFn<() => number>(0, "sk_trace_drain")),
});
type ParsersCore = typeof ParsersExportsSchema.Type & {
  readonly host: WasmHost;
  readonly trace: WasmTrace;
};
const loadFailed = () => new ParsersError({ code: "wasmLoadFailed" });
const moduleFailed: WasmLoadFailure<ParsersError> = (phase, status) =>
  new ParsersError({ code: "wasmLoadFailed", phase, status });
const invalidResult = () => new ParsersError({ code: "invalidResult" });
const limitExceeded = () => new ParsersError({ code: "limitExceeded" });
const memoryExhausted = () => new ParsersError({ code: "memoryExhausted" });
const changedInput = () => new ParsersError({ code: "invalidOptions" });
const invalidOptions = (schemaName: ParsersSchemaName) => (issue: unknown) =>
  new ParsersError({ code: "invalidOptions", schemaName, issueMessage: String(issue) });
const decodeBytes = (bytes: Uint8Array) =>
  Schema.decodeUnknownEffect(Schema.Uint8Array)(bytes).pipe(
    Effect.mapError(invalidOptions("ParserBytes")),
  );

const documentRequest = (
  bytes: Uint8Array,
  options: ReadonlyArray<number | undefined>,
  zip?: ZipLimits,
) => {
  const start = zip === undefined ? 0 : 44;
  const offset = start + 4 * options.length;
  return {
    totalLength: offset + 4 + inputLength(bytes),
    write: (target: Uint8Array) => {
      const view = inputDataView(target);
      if (zip !== undefined) writeZipLimits(inputDataView(target, 4 * options.length), zip);
      options.forEach((value, index) => view.setUint32(4 * index, value ?? maxUint32, true));
      const length = inputLength(bytes);
      if (offset + 4 + length !== inputLength(target)) return false;
      view.setUint32(offset, length, true);
      target.set(inputView(bytes), offset + 4);
      return true;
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

const instantiate = (module: WebAssembly.Module) =>
  Effect.flatMap(Clock.Clock, (clock) =>
    Effect.tryPromise({
      try: () => WebAssembly.instantiate(module, wasmTraceImports(clock)),
      catch: loadFailed,
    }),
  ).pipe(
    Effect.flatMap((instance) =>
      Schema.decodeUnknownEffect(ParsersExportsSchema)(instance.exports).pipe(
        Effect.mapError(loadFailed),
      ),
    ),
    Effect.map((core): ParsersCore => {
      const host = makeWasmHost();
      return { ...core, host, trace: makeWasmTrace(core, host) };
    }),
  );

const isParsersErrorCode = Schema.is(ParsersErrorCode);

const allocate = (core: ParsersCore, length: number) =>
  core.trace
    .run(() => core.sk_alloc(length) >>> 0, invalidResult)
    .pipe(
      Effect.flatMap((pointer) => {
        if (pointer === 0) return Effect.fail(memoryExhausted());
        if (withinMemory(pointer, length, core.memory.buffer.byteLength))
          return Effect.succeed(pointer);
        core.host.poison();
        return Effect.fail(invalidResult());
      }),
    );

const invoke = (core: ParsersCore, operation: number, pointer: number, length: number) =>
  core.trace
    .run(() => core.parsers_run(operation, pointer, length) >>> 0, invalidResult)
    .pipe(
      Effect.flatMap((result) => {
        if (result === 0) return Effect.fail(memoryExhausted());
        const view = new DataView(core.memory.buffer);
        const total = withinMemory(result, HEADER_LEN, view.byteLength)
          ? view.getUint32(result, true)
          : Number.NaN;
        if (total >= HEADER_LEN && withinMemory(result, total, view.byteLength))
          return Effect.succeed({ result, total, status: view.getUint32(result + 4, true) });
        core.host.poison();
        return Effect.fail(invalidResult());
      }),
    );

const release = (core: ParsersCore, pointer: number, length: number) =>
  Effect.try({
    try: () => core.host.release(() => core.sk_free(pointer, length)),
    catch: invalidResult,
  });

const execute = <A>(
  core: ParsersCore,
  operation: number,
  request: ReturnType<typeof documentRequest>,
  decode: (bytes: Uint8Array<ArrayBuffer>) => Effect.Effect<A, ParsersError>,
): Effect.Effect<A, ParsersError> => {
  const length = request.totalLength;
  return Effect.acquireUseRelease(
    allocate(core, length),
    (pointer) =>
      Effect.try({
        try: () => request.write(new Uint8Array(core.memory.buffer, pointer, length)),
        catch: changedInput,
      }).pipe(
        Effect.filterOrFail((complete) => complete, changedInput),
        Effect.andThen(
          Effect.acquireUseRelease(
            invoke(core, operation, pointer, length),
            ({ result, total, status }) => {
              const bytes = new Uint8Array(
                core.memory.buffer,
                result + HEADER_LEN,
                total - HEADER_LEN,
              );
              if (status === STATUS_OK) return decode(bytes);
              if (status !== STATUS_FAILED) return Effect.fail(invalidResult());
              const reader = new PayloadReader(bytes);
              const code = reader.text();
              return Effect.fail(
                reader.done() && isParsersErrorCode(code)
                  ? new ParsersError({ code })
                  : invalidResult(),
              );
            },
            ({ result, total }) => release(core, result, total),
          ),
        ),
      ),
    (pointer) => release(core, pointer, length),
  );
};

const makeParsers = Effect.fnUntraced(function* (module: WebAssembly.Module) {
  const instance = yield* wasmInstanceRef(instantiate(module));
  const semaphore = yield* Semaphore.make(1);
  const run = <A>(
    operation: number,
    request: ReturnType<typeof documentRequest>,
    decode: (bytes: Uint8Array<ArrayBuffer>) => Effect.Effect<A, ParsersError>,
  ) =>
    request.totalLength > maxUint32
      ? Effect.fail(limitExceeded())
      : semaphore.withPermit(
          withWasmInstance(instance, (core) =>
            execute(core, operation, request, decode).pipe(
              Effect.ensuring(
                Effect.suspend(() =>
                  core.host.poisoned() ? RcRef.invalidate(instance) : Effect.void,
                ),
              ),
            ),
          ),
        );
  const parse = <O, A>(
    format: ParserFormat,
    operation: number,
    options: Schema.Decoder<O>,
    schemaName: ParsersSchemaName,
    request: (bytes: Uint8Array, options: O) => ReturnType<typeof documentRequest>,
    schema: Schema.Decoder<A>,
    read: (reader: PayloadReader) => unknown,
  ) =>
    Effect.fn(
      function* (bytes: Uint8Array, raw?: O) {
        const input = yield* decodeBytes(bytes);
        const values = yield* Schema.decodeUnknownEffect(options)(
          raw === undefined ? {} : raw,
        ).pipe(Effect.mapError(invalidOptions(schemaName)));
        return yield* run(operation, request(input, values), (payload) => {
          const reader = new PayloadReader(payload);
          const result = read(reader);
          return reader.done()
            ? Schema.decodeUnknownEffect(schema)(result).pipe(Effect.mapError(invalidResult))
            : Effect.fail(invalidResult());
        });
      },
      (effect, bytes, _raw?) => observeParser(effect, format, bytes),
    );
  return {
    writeCsv: Effect.fn(
      function* (
        rows: ReadonlyArray<ReadonlyArray<string>>,
        options: typeof CsvWriteOptions.Type = {},
      ) {
        const input = yield* Schema.decodeUnknownEffect(Schema.Array(Schema.Array(Schema.String)))(
          rows,
        ).pipe(Effect.mapError(invalidOptions("CsvWriteRows")));
        const { format } = yield* Schema.decodeUnknownEffect(CsvWriteOptions)(options).pipe(
          Effect.mapError(invalidOptions("CsvWriteOptions")),
        );
        const writer = payloadWriter();
        writer.u32(format === "excelBr" ? 1 : 0);
        writer.u32(input.length);
        for (const row of input) {
          writer.u32(row.length);
          row.forEach(writer.text);
        }
        return yield* run(WRITE_CSV, binaryRequest(writer.finish()), copyOutput);
      },
      (effect, _rows, _options?) => observeParser(effect, "csv"),
    ),
    writeXlsx: Effect.fn(
      function* (workbook: typeof XlsxWriteWorkbook.Type) {
        const input = yield* Schema.decodeUnknownEffect(XlsxWriteWorkbook)(workbook).pipe(
          Effect.mapError(invalidOptions("XlsxWriteWorkbook")),
        );
        return yield* run(WRITE_XLSX, binaryRequest(encodeWorkbook(input)), copyOutput);
      },
      (effect, _workbook) => observeParser(effect, "xlsx"),
    ),
    scanXml: parse(
      "xml",
      SCAN_XML,
      XmlLimits,
      "XmlLimits",
      (bytes, limits) => documentRequest(bytes, xmlOptions(limits)),
      ScannedXml,
      readXml,
    ),
    zipList: parse(
      "zip",
      ZIP_LIST,
      ZipLimitsSchema,
      "ZipLimits",
      (bytes, limits) => documentRequest(bytes, [], limits),
      Schema.Array(ZipEntryMetadata),
      readZipList,
    ),
    zipReadEntry: Effect.fn(
      function* (bytes: Uint8Array, name: string, limits: ZipLimits = {}) {
        const input = yield* decodeBytes(bytes);
        const entryName = yield* Schema.decodeUnknownEffect(Schema.String)(name).pipe(
          Effect.mapError(invalidOptions("ZipEntryName")),
        );
        const validated = yield* Schema.decodeUnknownEffect(ZipLimitsSchema)(limits).pipe(
          Effect.mapError(invalidOptions("ZipLimits")),
        );
        const writer = payloadWriter();
        writer.text(entryName);
        const prefix = writer.finish();
        const prefixLength = inputLength(prefix);
        const archive = documentRequest(input, [], validated);
        return yield* run(
          ZIP_READ_ENTRY,
          {
            totalLength: prefixLength + archive.totalLength,
            write: (target) => {
              target.set(prefix);
              return archive.write(target.subarray(prefixLength));
            },
          },
          copyOutput,
        );
      },
      (effect, bytes, _name, _limits?) => observeParser(effect, "zip", bytes),
    ),
    parseCsv: parse(
      "csv",
      CSV,
      CsvOptions,
      "CsvOptions",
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
    parseDocx: parse(
      "docx",
      DOCX,
      OfficeLimits,
      "OfficeLimits",
      officeRequest,
      DocxDocument,
      readDocx,
    ),
    parseXlsx: parse(
      "xlsx",
      XLSX,
      OfficeLimits,
      "OfficeLimits",
      officeRequest,
      XlsxWorkbook,
      readXlsx,
    ),
    parseRtf: parse(
      "rtf",
      RTF,
      RtfLimits,
      "RtfLimits",
      (bytes, limits) => documentRequest(bytes, [limits.maxBytes, limits.maxDepth]),
      RtfDocument,
      readRtf,
    ),
    zipCreate: Effect.fn(
      function* (entries: ReadonlyArray<ZipCreateEntry>, options: ZipCreateOptions = {}) {
        const input = yield* Schema.decodeUnknownEffect(Schema.Array(ZipCreateEntry))(entries).pipe(
          Effect.mapError(invalidOptions("ZipCreateEntries")),
        );
        const validated = yield* Schema.decodeUnknownEffect(ZipCreateOptionsSchema)(options).pipe(
          Effect.mapError(invalidOptions("ZipCreateOptions")),
        );
        return yield* run(
          ZIP_CREATE,
          zipCreateRequest(input.map(zipParts), validated),
          decodeZipCreate,
        );
      },
      (effect, _entries, _options?) => observeParser(effect, "zip"),
    ),
    zipExtract: Effect.fn(
      function* (bytes: Uint8Array, limits: ZipLimits = {}) {
        const input = yield* decodeBytes(bytes);
        const validated = yield* Schema.decodeUnknownEffect(ZipLimitsSchema)(limits).pipe(
          Effect.mapError(invalidOptions("ZipLimits")),
        );
        return yield* run(ZIP_EXTRACT, zipExtractRequest(input, validated), decodeZipExtract);
      },
      (effect, bytes, _limits?) => observeParser(effect, "zip", bytes),
    ),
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
  Effect.tryPromise({
    try: () => WebAssembly.compile(new Uint8Array(bytes)),
    catch: () => moduleFailed("compile"),
  });
export const parsersModuleLayer = (module: WebAssembly.Module) =>
  parsersLayer(Effect.succeed(module));

export const parsersBytesLayer = (bytes: Uint8Array) => parsersLayer(compile(bytes));
const wasm = new URL("./parsers.wasm", import.meta.url);
export const parsersFileLayer = parsersLayer(
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    return yield* readWasmModule(fileSystem, path, wasm, moduleFailed);
  }),
);
export const parsersBrowserLayer = parsersLayer(fetchWasmModule(wasm, moduleFailed));
