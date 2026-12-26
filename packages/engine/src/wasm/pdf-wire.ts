import { Cursor } from "../cursor.js";
import { Effect, Match, Schema } from "effect";
import {
  PDF_CORE_MAX_PAGES,
  PdfCoreDiffChangeKindSchema,
  PdfCoreError,
  PdfCoreErrorCodeValue,
  PdfCoreOperationValue,
  PdfCoreSchemaNameValue,
} from "./config.js";
import type { PdfCoreObjectRef, PdfCoreOperation } from "./config.js";
import {
  PdfCoreBookRangeSchema,
  PdfCoreDisplayListsSchema,
  PdfCoreDocumentSchema,
  PdfCoreFieldNameFailureSchema,
  PdfCorePageDiagnosticsSchema,
  PdfCoreDiffIncompleteReasonSchema,
  PdfCorePageDiffStatusSchema,
  PdfCoreSignatureSlotFailureSchema,
  PdfCoreTablesSchema,
  PdfCoreTextLayerSchema,
  PdfCoreTextSchema,
} from "./tool-schemas.js";
import type {
  PdfCoreBook,
  PdfCoreBookRange,
  PdfCoreDisplayLists,
  PdfCoreDocument,
  PdfCoreEditOperation,
  PdfCoreEditTarget,
  PdfCoreOptimizeOptions,
  PdfCorePageDiagnostics,
  PdfCorePageNumberPosition,
  PdfCoreSplitDocuments,
  PdfCoreSplitPlan,
  PdfCoreTables,
  PdfCoreText,
  PdfCoreTransformStep,
} from "./tool-schemas.js";
import type { PayloadWriter } from "./signing-payload.js";
import { payloadWriter } from "./signing-payload.js";
import {
  RESULT_HEADER_BYTES,
  invalidOptions,
  invalidResult,
  malformedResult,
  utf8,
} from "./pdf-result.js";
import type { ResultDecoder } from "./pdf-result.js";
import { align8 } from "./result-reader.js";
import { maxUint32 } from "./integers.js";

export const FLAG_MARKDOWN = 8;

export const FLAG_DROP_RUNNING = 16;

export const FLAG_MERGE_TABLES = 64;

export const FLAG_PAGE_LIMIT = 128;

export const FLAG_LAZY_RECOVER = 256;

export const LAZY_ROUND_SLACK = 1024;

export const OPTIMIZE_REQUEST_MAGIC = 0x524f_4450;

export const OPTIMIZE_RESULT_MAGIC = 0x4f50_4450;

export const OPTIMIZE_REQUEST_VERSION = 2;
export const OPTIMIZE_TARGET_REQUEST_VERSION = 3;
export const OPTIMIZE_RESULT_VERSION = 1;
export const OPTIMIZE_TARGET_RESULT_VERSION = 2;
export const OPTIMIZE_RESULT_HEADER = 8 + 24 * 8;

export const OPTIMIZE_TARGET_RESULT_HEADER = 40;

export const OVERLAY_MAGIC = 0x564f_4450;

export const OVERLAY_VERSION = 1;

export const REDACT_MAGIC = 0x4452_4450;

export const REDACT_VERSION = 1;

export const REDACT_RESULT_HEADER = 32;

export const OCR_LAYER_MAGIC = 0x5243_4450;

export const OCR_LAYER_VERSION = 1;

export const DIFF_MAGIC = 0x4644_4450;

export const DIFF_VERSION = 2;

export const DIFF_RESULT_HEADER = 28;

export const SANITIZE_MAGIC = 0x4e53_4450;

export const SANITIZE_VERSION = 1;

export const SANITIZE_RESULT_HEADER = 48;

export const PAGE_NUMBER_POSITIONS = {
  bottomCenter: 0,
  bottomLeft: 1,
  bottomRight: 2,
  topCenter: 3,
  topLeft: 4,
  topRight: 5,
} satisfies Record<PdfCorePageNumberPosition, number>;

export const TargetMaxBytesSchema = Schema.Int.check(
  Schema.isBetween({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
);

export const OPTIMIZE_INVALIDATE_SIGNATURES = 1;

export const OPTIMIZE_REMOVE_INFO = 2;

export const OPTIMIZE_REMOVE_XMP = 4;

export const OPTIMIZE_REMOVE_PIECE_INFO = 8;

export const OPTIMIZE_REMOVE_THUMBNAILS = 16;

export const OPTIMIZE_REMOVE_JAVASCRIPT = 32;

export const OPTIMIZE_REMOVE_EMBEDDED_FILES = 64;

export const TEXT_MAGIC = 0x5854_4450;

export const TEXT_VERSION = 1;

export const TEXT_HEADER_BYTES = 16;

export const TABLES_MAGIC = 0x4254_4450;

export const TABLES_VERSION = 2;

export const TABLES_HEADER_BYTES = 16;

export const TABLE_RECORD_BYTES = 56;

export const CELL_RECORD_BYTES = 64;

export const DIAGNOSTICS_MAGIC = 0x4744_4450;

export const DIAGNOSTICS_VERSION = 1;

export const DIAGNOSTICS_RECORD_BYTES = 24;

export const RENDER_MAGIC = 0x4c52_4450;

export const RENDER_VERSION = 2;

export const RENDER_HEADER_BYTES = 16;

export const RENDER_PAGE_HEADER_BYTES = 64;

export const DOCUMENT_MAGIC = 0x4944_4450;

export const DOCUMENT_VERSION = 3;

export const DOCUMENT_HEADER_BYTES = 32;

export const DOCUMENT_PAGE_RECORD_BYTES = 88;

export const DOCUMENT_ANNOTATION_RECORD_BYTES = 72;

export const EDIT_MAGIC = 0x4445_4450;

export const EDIT_VERSION = 1;

export const EDIT_INCREMENTAL = 1;

export const EDIT_REWRITE = 2;

export const EDIT_FLAG_OBJECT_STREAMS = 4;
export const EDIT_FLAG_INVALIDATE_SIGNATURES = 8;
export const MERGE_INVALIDATE_SIGNATURES = 4;

export const METRICS_MAGIC = 0x4d46_4450;

export const METRICS_VERSION = 1;

export const METRICS_PAYLOAD_BYTES = 8 + 256 * 4;

export const MERGE_DROP_WIDGETS = 1;

export const MERGE_OBJECT_STREAMS = 2;

export const ALL_PAGES = maxUint32;

export const EDIT_OPCODES = {
  setObject: 1,
  setStream: 2,
  set: 3,
  remove: 4,
  append: 5,
  removeItem: 6,
  setFlags: 7,
  appendContent: 8,
  addResource: 9,
  image: 10,
  standardFont: 11,
  signature: 12,
  repairCatalog: 13,
  png: 14,
} satisfies Record<PdfCoreEditOperation["op"], number>;

export const writeRef = (writer: PayloadWriter, ref: PdfCoreObjectRef | undefined): void => {
  writer.u32(ref?.number ?? 0);
  writer.u32(ref?.generation ?? 0);
};

export const writeTarget = (writer: PayloadWriter, target: PdfCoreEditTarget): void => {
  const base = target.base;
  Match.value(base).pipe(
    Match.when({ kind: "catalog" }, () => {
      writer.u32(0);
      writer.u32(0);
      writer.u32(0);
    }),
    Match.when({ kind: "page" }, (page) => {
      writer.u32(1);
      writer.u32(page.pageIndex);
      writer.u32(0);
    }),
    Match.when({ kind: "object" }, (object) => {
      writer.u32(2);
      writer.u32(object.ref.number);
      writer.u32(object.ref.generation);
    }),
    Match.exhaustive,
  );
  const path = target.path ?? [];
  writer.u32(path.length);
  for (const step of path) {
    if (typeof step === "string") {
      writer.u32(0);
      writer.text(step);
    } else {
      writer.u32(1);
      writer.u32(step);
    }
  }
};

export const writeOperation = (writer: PayloadWriter, operation: PdfCoreEditOperation): void => {
  writer.u32(EDIT_OPCODES[operation.op]);
  Match.value(operation).pipe(
    Match.when({ op: "setObject" }, (value) => {
      writeRef(writer, value.ref);
      writer.text(value.value);
    }),
    Match.when({ op: "setStream" }, (value) => {
      writeRef(writer, value.ref);
      writer.text(value.dict);
      writer.bytes(value.data);
      writer.u32(value.compress === true ? 1 : 0);
    }),
    Match.when({ op: "set" }, (value) => {
      writeTarget(writer, value.target);
      writer.text(value.key);
      writer.text(value.value);
    }),
    Match.when({ op: "remove" }, (value) => {
      writeTarget(writer, value.target);
      writer.text(value.key);
    }),
    Match.when({ op: "append" }, (value) => {
      writeTarget(writer, value.target);
      writer.text(value.key);
      writer.text(value.value);
    }),
    Match.when({ op: "removeItem" }, (value) => {
      writeTarget(writer, value.target);
      writer.text(value.key);
      writer.text(value.value);
    }),
    Match.when({ op: "setFlags" }, (value) => {
      writeTarget(writer, value.target);
      writer.text(value.key);
      writer.u32(value.flags);
    }),
    Match.when({ op: "appendContent" }, (value) => {
      writer.u32(value.pageIndex);
      writeRef(writer, value.ref);
      writeRef(writer, value.wrapRef);
      writer.bytes(value.data);
      writer.u32(value.compress === true ? 1 : 0);
    }),
    Match.when({ op: "addResource" }, (value) => {
      writer.u32(value.pageIndex);
      writer.text(value.category);
      writer.text(value.name);
      writer.text(value.value);
    }),
    Match.when({ op: "image" }, (value) => {
      writeRef(writer, value.ref);
      writeRef(writer, value.softMaskRef);
      writer.u32(value.width);
      writer.u32(value.height);
      writer.u32(value.colorSpace === "rgb" ? 3 : 1);
      writer.u32(value.alpha ? 1 : 0);
      writer.bytes(value.samples);
    }),
    Match.when({ op: "png" }, (value) => {
      writeRef(writer, value.ref);
      writeRef(writer, value.softMaskRef);
      writer.bytes(value.png);
    }),
    Match.when({ op: "standardFont" }, (value) => {
      writeRef(writer, value.ref);
      writer.text(value.baseFont);
    }),
    Match.when({ op: "signature" }, (value) => {
      writeRef(writer, value.ref);
      writer.u32(value.contentsLength);
      writer.text(value.entries);
    }),
    Match.when({ op: "repairCatalog" }, () => undefined),
    Match.exhaustive,
  );
};

export const lazyProfiles = {
  [PdfCoreOperationValue.text]: 0,
  [PdfCoreOperationValue.tables]: 1,
  [PdfCoreOperationValue.render]: 2,
  [PdfCoreOperationValue.pageDiagnostics]: 3,
  [PdfCoreOperationValue.book]: 4,
  [PdfCoreOperationValue.inspect]: 5,
  [PdfCoreOperationValue.findText]: 6,
};

export const SPLIT_MAGIC = 0x5453_4450;

export const SPLIT_VERSION = 2;

export const writeRanges = (
  writer: PayloadWriter,
  ranges: ReadonlyArray<{ readonly end: number; readonly start: number }>,
) => {
  writer.u32(ranges.length);
  for (const range of ranges) {
    writer.u32(range.start);
    writer.u32(range.end);
  }
};

export const writeStep = (writer: PayloadWriter, step: PdfCoreTransformStep) => {
  Match.value(step).pipe(
    Match.when({ op: "crop" }, (value) => {
      writer.u32(5);
      for (const edge of value.rectangle) writer.f64(edge);
      writeRanges(writer, value.pages);
    }),
    Match.when({ op: "delete" }, (value) => {
      writer.u32(2);
      writeRanges(writer, value.ranges);
    }),
    Match.when({ op: "flatten" }, () => {
      writer.u32(6);
    }),
    Match.when({ op: "insertBlank" }, (value) => {
      writer.u32(7);
      writer.u32(value.at);
      const size = value.size;
      writer.u32(size === undefined ? 0 : 1);
      if (size !== undefined) {
        writer.f64(size.width);
        writer.f64(size.height);
      }
    }),
    Match.when({ op: "reorder" }, (value) => {
      writer.u32(3);
      writer.u32(value.order.length);
      for (const index of value.order) writer.u32(index);
    }),
    Match.when({ op: "rotate" }, (value) => {
      writer.u32(4);
      writer.u32(value.degrees);
      writeRanges(writer, value.pages);
    }),
    Match.when({ op: "select" }, (value) => {
      writer.u32(1);
      writeRanges(writer, value.ranges);
    }),
    Match.exhaustive,
  );
};

export const writeSplitPlan = (writer: PayloadWriter, plan: PdfCoreSplitPlan) => {
  Match.value(plan).pipe(
    Match.when({ kind: "everyPages" }, (value) => {
      writer.u32(1);
      writer.u32(value.pages);
    }),
    Match.when({ kind: "maxBytes" }, (value) => {
      writer.u32(3);
      writer.u64(value.maxBytes);
    }),
    Match.when({ kind: "ranges" }, (value) => {
      writer.u32(2);
      writeRanges(writer, value.ranges);
    }),
    Match.exhaustive,
  );
};

export const optimizeRequest = (options: PdfCoreOptimizeOptions, targetMaxBytes?: number) => {
  const sanitize = options.sanitize ?? {};
  const flags =
    (options.invalidateSignatures === true ? OPTIMIZE_INVALIDATE_SIGNATURES : 0) |
    (sanitize.info === true ? OPTIMIZE_REMOVE_INFO : 0) |
    (sanitize.xmpMetadata === true ? OPTIMIZE_REMOVE_XMP : 0) |
    (sanitize.pieceInfo === true ? OPTIMIZE_REMOVE_PIECE_INFO : 0) |
    (sanitize.thumbnails === true ? OPTIMIZE_REMOVE_THUMBNAILS : 0) |
    (sanitize.javascript === true ? OPTIMIZE_REMOVE_JAVASCRIPT : 0) |
    (sanitize.embeddedFiles === true ? OPTIMIZE_REMOVE_EMBEDDED_FILES : 0);
  const writer = payloadWriter();
  writer.u32(OPTIMIZE_REQUEST_MAGIC);
  writer.u32(
    targetMaxBytes === undefined ? OPTIMIZE_REQUEST_VERSION : OPTIMIZE_TARGET_REQUEST_VERSION,
  );
  writer.u32(flags);
  writer.u32(options.maxImageDpi ?? 0);
  writer.u32(options.jpegQuality ?? 0);
  if (targetMaxBytes !== undefined) writer.u64(targetMaxBytes);
  return { request: writer.finish(), flags };
};

export const splitParts = (bytes: Uint8Array): PdfCoreSplitDocuments | undefined => {
  if (bytes.byteLength < 12) return undefined;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0, true) !== SPLIT_MAGIC || view.getUint32(4, true) !== SPLIT_VERSION) {
    return undefined;
  }
  const count = view.getUint32(8, true);
  if (count * 8 > bytes.byteLength - 12) return undefined;
  const parsed = Array.from({ length: count }).reduce<
    { readonly offset: number; readonly parts: Array<PdfCoreSplitDocuments[number]> } | undefined
  >(
    (state) => {
      if (state === undefined || state.offset + 8 > bytes.byteLength) return undefined;
      const start = state.offset + 4;
      const end = start + view.getUint32(state.offset, true);
      if (end + 4 > bytes.byteLength) return undefined;
      const overBudget = view.getUint32(end, true);
      if (overBudget > 1) return undefined;
      state.parts.push({ bytes: bytes.slice(start, end), overBudget: overBudget === 1 });
      return { offset: end + 4, parts: state.parts };
    },
    { offset: 12, parts: [] },
  );
  if (parsed === undefined || parsed.offset !== bytes.byteLength) return undefined;
  const [first, ...rest] = parsed.parts;
  return first === undefined ? undefined : [first, ...rest];
};

export const diffIncompleteReasons = (bits: number) =>
  PdfCoreDiffIncompleteReasonSchema.literals.filter((_, index) => (bits & (1 << index)) !== 0);

export const diffPages = (result: Uint8Array, view: DataView, pageCount: number) => {
  const cursor = new Cursor(DIFF_RESULT_HEADER);
  const fits = (length: number) => cursor.position + length <= result.byteLength;
  const text = (present: boolean): string | undefined | false => {
    if (!present) return undefined;
    if (!fits(4)) return false;
    const length = view.getUint32(cursor.position, true);
    cursor.advance(4);
    if (!fits(length)) return false;
    const value = utf8.decode(result.subarray(cursor.position, cursor.position + length));
    cursor.advance(length);
    return value;
  };
  const pages = [];
  while (pages.length < pageCount) {
    if (!fits(24)) return undefined;
    const at = cursor.position;
    const regionCount = view.getUint32(at + 20, true);
    cursor.advance(24);
    if (!fits(regionCount * 32 + 4)) return undefined;
    const regionsAt = cursor.position;
    const changedRegions = Array.from({ length: regionCount }, (_, region) => [
      view.getFloat64(regionsAt + region * 32, true),
      view.getFloat64(regionsAt + region * 32 + 8, true),
      view.getFloat64(regionsAt + region * 32 + 16, true),
      view.getFloat64(regionsAt + region * 32 + 24, true),
    ]);
    cursor.advance(regionCount * 32);
    const changeCount = view.getUint32(cursor.position, true);
    cursor.advance(4);
    const textChanges = [];
    while (textChanges.length < changeCount) {
      if (!fits(8)) return undefined;
      const kind = PdfCoreDiffChangeKindSchema.literals[view.getUint32(cursor.position, true)];
      const changeFlags = view.getUint32(cursor.position + 4, true);
      cursor.advance(8);
      const leftText = text((changeFlags & 2) !== 0);
      if (leftText === false) return undefined;
      const rightText = text((changeFlags & 4) !== 0);
      if (rightText === false) return undefined;
      textChanges.push({
        kind,
        hasNumericChange: (changeFlags & 1) !== 0,
        ...(leftText === undefined ? {} : { leftText }),
        ...(rightText === undefined ? {} : { rightText }),
      });
    }
    pages.push({
      pageIndex: view.getUint32(at, true),
      status: PdfCorePageDiffStatusSchema.literals[view.getUint32(at + 4, true)],
      incompleteReasons: diffIncompleteReasons(view.getUint32(at + 8, true)),
      visualDiffRatio: view.getFloat64(at + 12, true),
      changedRegions,
      textChanges,
    });
  }
  return cursor.position === result.byteLength ? pages : undefined;
};

export const decodeText: ResultDecoder<PdfCoreText> = (reader) => {
  const operation = PdfCoreOperationValue.text;
  const base = RESULT_HEADER_BYTES;
  if (!reader.header(base, TEXT_MAGIC, TEXT_VERSION)) {
    return Effect.fail(invalidResult(operation));
  }
  const offsetsAt = base + TEXT_HEADER_BYTES;
  const pageCount = reader.count(reader.u32(base + 8), 4, offsetsAt + 4);
  const blobAt = align8(offsetsAt + (pageCount + 1) * Uint32Array.BYTES_PER_ELEMENT);
  const textBytes = reader.u32(base + 12);
  reader.require(
    reader.u32(offsetsAt) === 0 &&
      reader.u32(offsetsAt + pageCount * 4) === textBytes &&
      align8(blobAt + textBytes) === reader.length,
  );
  const pages = Array.from({ length: reader.valid ? pageCount : 0 }, (_, index) => {
    const start = reader.u32(offsetsAt + index * 4);
    const end = reader.u32(offsetsAt + (index + 1) * 4);
    return reader.require(end >= start) ? reader.text(blobAt + start, end - start) : "";
  });
  return Schema.decodeUnknownEffect(PdfCoreTextSchema)(pages).pipe(
    Effect.mapError(malformedResult(operation, PdfCoreSchemaNameValue.text)),
  );
};

export const decodeBook: ResultDecoder<PdfCoreBook> = (reader) => {
  const payload = RESULT_HEADER_BYTES + 8;
  const pages = reader.u32(RESULT_HEADER_BYTES);
  const nonemptyPages = reader.u32(RESULT_HEADER_BYTES + 4);
  if (!reader.require(nonemptyPages <= pages)) {
    return Effect.fail(invalidResult(PdfCoreOperationValue.book));
  }
  return Effect.succeed({
    pages,
    nonemptyPages,
    markdown: reader.text(payload, reader.length - payload),
  });
};

export const decodeBookRange = (range: PdfCoreBookRange) =>
  Schema.decodeUnknownEffect(PdfCoreBookRangeSchema)(range).pipe(
    Effect.mapError(invalidOptions(PdfCoreOperationValue.book)),
    Effect.filterOrFail(
      ({ start, end }) => start < end,
      () =>
        new PdfCoreError({
          code: PdfCoreErrorCodeValue.invalidOptions,
          operation: PdfCoreOperationValue.book,
          reason: "The book page range must contain at least one page.",
        }),
    ),
  );

export const decodeTables: ResultDecoder<PdfCoreTables> = (reader) => {
  const operation = PdfCoreOperationValue.tables;
  const base = RESULT_HEADER_BYTES;
  if (!reader.header(base, TABLES_MAGIC, TABLES_VERSION)) {
    return Effect.fail(invalidResult(operation));
  }
  const recordsAt = base + TABLES_HEADER_BYTES;
  const tableCount = reader.u32(base + 8);
  const cellCount = reader.u32(base + 12);
  const blobAt = recordsAt + tableCount * TABLE_RECORD_BYTES + cellCount * CELL_RECORD_BYTES;
  reader.require(blobAt <= reader.length);
  const cursor = new Cursor(recordsAt);
  const spanned = new Cursor(0);
  const text = new Cursor(blobAt);
  const tables = Array.from({ length: reader.valid ? tableCount : 0 }, () => {
    const at = cursor.position;
    const cellsAt = at + TABLE_RECORD_BYTES;
    const cellsInTable = reader.count(reader.u32(at + 12), CELL_RECORD_BYTES, cellsAt);
    const pageIndex = reader.u32(at);
    const lastPageIndex = reader.u32(at + 48);
    const span = lastPageIndex > pageIndex ? lastPageIndex - pageIndex + 1 : 0;
    spanned.advance(span);
    const pages =
      span > 0 && reader.require(spanned.position <= PDF_CORE_MAX_PAGES)
        ? Array.from({ length: span }, (_, offset) => pageIndex + offset)
        : undefined;
    const cells = Array.from({ length: cellsInTable }, (_, cell) => {
      const cellAt = cellsAt + cell * CELL_RECORD_BYTES;
      const textAt = text.position;
      reader.require(blobAt + reader.u32(cellAt + 48) === textAt);
      const cellPage = reader.u32(cellAt + 56);
      reader.require(pages === undefined || (cellPage >= pageIndex && cellPage <= lastPageIndex));
      const textLength = reader.u32(cellAt + 52);
      text.advance(textLength);
      return {
        ...(pages === undefined ? {} : { pageIndex: cellPage }),
        row: reader.u32(cellAt),
        col: reader.u32(cellAt + 4),
        rowSpan: reader.u32(cellAt + 8),
        colSpan: reader.u32(cellAt + 12),
        bbox: reader.box(cellAt + 16),
        text: reader.text(textAt, textLength),
      };
    });
    cursor.moveTo(cellsAt + cellsInTable * CELL_RECORD_BYTES);
    return {
      pageIndex,
      ...(pages === undefined ? {} : { pages }),
      rows: reader.u32(at + 4),
      cols: reader.u32(at + 8),
      bbox: reader.box(at + 16),
      cells,
    };
  });
  return reader.require(cursor.position === blobAt && align8(text.position) === reader.length)
    ? Schema.decodeUnknownEffect(PdfCoreTablesSchema)(tables).pipe(
        Effect.mapError(malformedResult(operation, PdfCoreSchemaNameValue.tables)),
      )
    : Effect.fail(invalidResult(operation));
};

export const decodeDocument: ResultDecoder<PdfCoreDocument> = (reader) => {
  const operation = PdfCoreOperationValue.document;
  const base = RESULT_HEADER_BYTES;
  if (!reader.header(base, DOCUMENT_MAGIC, DOCUMENT_VERSION)) {
    return Effect.fail(invalidResult(operation));
  }
  const nextObjectNumber = reader.u32(base + 16);
  const flags = reader.u32(base + 20);
  const fieldFailure = reader.u32(base + 24);
  const nameLength = reader.u32(base + 28);
  const ref = (at: number) => {
    const number = reader.u32(at);
    return number === 0 ? {} : { ref: { number, generation: reader.u32(at + 4) } };
  };
  const pagesAt = base + DOCUMENT_HEADER_BYTES;
  const pageCount = reader.count(reader.u32(base + 8), DOCUMENT_PAGE_RECORD_BYTES, pagesAt);
  const pages = Array.from({ length: pageCount }, (_, index) => {
    const at = pagesAt + index * DOCUMENT_PAGE_RECORD_BYTES;
    return {
      mediaBox: reader.box(at),
      cropBox: reader.box(at + 32),
      rotate: reader.i32(at + 64),
      ...ref(at + 68),
      annotationCount: reader.u32(at + 76),
      userUnit: reader.f64(at + 80),
    };
  });
  const annotationsAt = pagesAt + pageCount * DOCUMENT_PAGE_RECORD_BYTES;
  const annotationCount = reader.count(
    reader.u32(base + 12),
    DOCUMENT_ANNOTATION_RECORD_BYTES,
    annotationsAt,
  );
  const urisAt = annotationsAt + annotationCount * DOCUMENT_ANNOTATION_RECORD_BYTES;
  const uriBytes = Array.from({ length: annotationCount }).reduce<number>(
    (total, _, index) =>
      total + reader.u32(annotationsAt + index * DOCUMENT_ANNOTATION_RECORD_BYTES + 68),
    0,
  );
  const annotations = Array.from({ length: annotationCount }, (_, index) => {
    const at = annotationsAt + index * DOCUMENT_ANNOTATION_RECORD_BYTES;
    const annotationFlags = reader.u32(at + 16);
    const slot = reader.u32(at + 20);
    const first = reader.u32(at + 24);
    const second = reader.u32(at + 28);
    const uriOffset = reader.u32(at + 64);
    const uriLength = reader.u32(at + 68);
    const signatureSlot = Match.value(slot).pipe(
      Match.when(1, () => ({ kind: "open", field: { kind: "widget" } })),
      Match.when(2, () => ({
        kind: "open",
        field: { kind: "object", ref: { number: first, generation: second } },
      })),
      Match.when(3, () => ({ kind: "open", field: { kind: "widgetParent" } })),
      Match.when(4, () => ({
        kind: "malformed",
        reason: PdfCoreSignatureSlotFailureSchema.literals[first - 1],
      })),
      Match.orElse(() => ({ kind: "none" })),
    );
    return {
      pageIndex: reader.u32(at),
      index: reader.u32(at + 4),
      ...ref(at + 8),
      widget: (annotationFlags & 1) !== 0,
      titled: (annotationFlags & 4) !== 0,
      ...((annotationFlags & 2) === 0 ? {} : { rect: reader.box(at + 32) }),
      ...((annotationFlags & 8) === 0
        ? {}
        : {
            uri: reader.fitsWithin(uriOffset, uriLength, uriBytes)
              ? reader.text(urisAt + uriOffset, uriLength)
              : "",
          }),
      signatureSlot,
    };
  });
  const nameAt = urisAt + uriBytes;
  const fieldName =
    (flags & 2) !== 0
      ? { _tag: "available", name: reader.text(nameAt, nameLength) }
      : (flags & 4) !== 0
        ? {
            _tag: "failed",
            reason: PdfCoreFieldNameFailureSchema.literals[fieldFailure - 1],
          }
        : undefined;
  return Schema.decodeUnknownEffect(PdfCoreDocumentSchema)({
    nextObjectNumber,
    acroForm: (flags & 1) !== 0,
    pages,
    annotations,
    ...(fieldName === undefined ? {} : { fieldName }),
  }).pipe(Effect.mapError(malformedResult(operation, PdfCoreSchemaNameValue.document)));
};

export const decodeRender =
  (scale: number, collectCopySizes: boolean): ResultDecoder<PdfCoreDisplayLists> =>
  (reader) => {
    const operation = PdfCoreOperationValue.render;
    const base = RESULT_HEADER_BYTES;
    if (!reader.header(base, RENDER_MAGIC, RENDER_VERSION)) {
      return Effect.fail(invalidResult(operation));
    }
    const pagesAt = base + RENDER_HEADER_BYTES;
    const pageCount = reader.count(reader.u32(base + 8), RENDER_PAGE_HEADER_BYTES, pagesAt);
    const pageCursor = new Cursor(pagesAt);
    const pages = Array.from({ length: pageCount }, () => {
      const cursor = pageCursor.position;
      const pageBytes = reader.u32(cursor + 48);
      const pageEnd = cursor + pageBytes;
      const opsLength = reader.u32(cursor + 8);
      const opsAt = cursor + RENDER_PAGE_HEADER_BYTES;
      const tableAt = align8(opsAt + opsLength);
      const blobsAt = align8(tableAt + reader.u32(cursor + 12) * 8);
      const blobCount = reader.fitsWithin(cursor, pageBytes, reader.length)
        ? reader.count(reader.u32(cursor + 12), 8, tableAt)
        : 0;
      const blobEnd = new Cursor(blobsAt);
      const blobs = Array.from({ length: blobCount }, (_, blob) => {
        const at = blobsAt + reader.u32(tableAt + blob * 8);
        const length = reader.u32(tableAt + blob * 8 + 4);
        const ordered = reader.require(at >= blobEnd.position);
        blobEnd.moveTo(at + length);
        return ordered && reader.fitsWithin(at, length, pageEnd)
          ? reader.copy(at, length)
          : new Uint8Array(0);
      });
      const ops = reader.fitsWithin(opsAt, opsLength, pageEnd)
        ? reader.copy(opsAt, opsLength)
        : new Uint8Array(0);
      const unsupported = reader.u32(cursor + 60);
      reader.require(unsupported < 8 && reader.u32(cursor + 52) < 2);
      pageCursor.moveTo(reader.require(pageBytes >= RENDER_PAGE_HEADER_BYTES) ? pageEnd : cursor);
      return {
        diagnostics: {
          truncated: reader.u32(cursor + 52) !== 0,
          substitutedImages: reader.u32(cursor + 56),
          unsupportedFeatures: ["contentStream", "xObject", "shading"].filter(
            (_, bit) => (unsupported & (1 << bit)) !== 0,
          ),
        },
        pageIndex: reader.u32(cursor),
        rotate: reader.i32(cursor + 4),
        view: reader.box(cursor + 16),
        scale,
        ops,
        blobs,
      };
    });
    const decoded = Schema.decodeUnknownEffect(PdfCoreDisplayListsSchema)(pages).pipe(
      Effect.mapError(malformedResult(operation, PdfCoreSchemaNameValue.displayLists)),
    );
    if (!collectCopySizes) return decoded;
    const copiedBytes = pages.reduce(
      (total, { ops, blobs }) =>
        total + ops.byteLength + blobs.reduce((sum, blob) => sum + blob.byteLength, 0),
      0,
    );
    return Effect.andThen(
      Effect.annotateCurrentSpan("signature_kit.wasm.output_bytes", copiedBytes),
      decoded,
    );
  };

export const decodePageDiagnostics: ResultDecoder<PdfCorePageDiagnostics> = (reader) => {
  const operation = PdfCoreOperationValue.pageDiagnostics;
  const base = RESULT_HEADER_BYTES;
  const records = base + 16;
  const count = reader.count(reader.u32(base + 8), DIAGNOSTICS_RECORD_BYTES, records);
  if (
    !reader.header(base, DIAGNOSTICS_MAGIC, DIAGNOSTICS_VERSION) ||
    reader.length !== records + count * DIAGNOSTICS_RECORD_BYTES
  ) {
    return Effect.fail(invalidResult(operation));
  }
  const pages = Array.from({ length: count }, (_, index) => {
    const at = records + index * DIAGNOSTICS_RECORD_BYTES;
    return {
      pageIndex: reader.u32(at),
      textLayer: PdfCoreTextLayerSchema.literals[reader.u32(at + 4)],
      glyphs: reader.u32(at + 8),
      usableChars: reader.u32(at + 12),
      unmapped: reader.u32(at + 16),
      imageCount: reader.u32(at + 20),
    };
  });
  return Schema.decodeUnknownEffect(PdfCorePageDiagnosticsSchema)(pages).pipe(
    Effect.mapError(malformedResult(operation, PdfCoreSchemaNameValue.pageDiagnostics)),
  );
};

export type PdfCoreLazyPlan = {
  readonly status: number;
  readonly ranges: ReadonlyArray<{ readonly offset: number; readonly length: number }>;
};

export const decodeLazyPlan =
  (
    operation: PdfCoreOperation,
    size: number,
    maxRoundBytes: number,
  ): ResultDecoder<PdfCoreLazyPlan> =>
  (reader) => {
    const payload = reader.length - RESULT_HEADER_BYTES;
    const status = payload >= 4 ? reader.u32(RESULT_HEADER_BYTES) : -1;
    if ((status === 0 || status === 2) && payload === 4) {
      return Effect.succeed({ status, ranges: [] });
    }
    if ((status !== 1 && status !== 3) || payload < 12 || (payload - 4) % 8 !== 0) {
      return Effect.fail(invalidResult(operation));
    }
    const ranges = Array.from({ length: (payload - 4) / 8 }, (_, index) => ({
      offset: reader.u32(RESULT_HEADER_BYTES + 4 + index * 8),
      length: reader.u32(RESULT_HEADER_BYTES + 8 + index * 8),
    }));
    const orderedEnd = ranges.reduce<number | undefined>(
      (previousEnd, { offset, length }) =>
        previousEnd !== undefined &&
        length !== 0 &&
        offset >= previousEnd &&
        offset + length <= size
          ? offset + length
          : undefined,
      0,
    );
    const totalBytes = ranges.reduce((total, { length }) => total + length, 0);
    return orderedEnd === undefined || totalBytes > maxRoundBytes
      ? Effect.fail(invalidResult(operation))
      : Effect.succeed({ status, ranges });
  };
