import { Cursor } from "../cursor.js";
import { Match, Schema } from "effect";
import { PdfCoreOperationValue, PdfCoreDiffChangeKindSchema } from "./config.js";
import { PdfCorePageDiffStatusSchema } from "./tool-schemas.js";
import type { PdfCoreObjectRef } from "./config.js";
import type {
  PdfCoreEditOperation,
  PdfCoreEditTarget,
  PdfCoreOptimizeOptions,
  PdfCorePageNumberPosition,
  PdfCoreSplitDocuments,
  PdfCoreSplitPlan,
  PdfCoreTransformStep,
} from "./tool-schemas.js";
import type { PayloadWriter } from "./signing-payload.js";
import { payloadWriter } from "./signing-payload.js";
import { utf8 } from "./pdf-bindings.js";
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

export const DIFF_VERSION = 1;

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

export const diffPages = (result: Uint8Array, view: DataView, pageCount: number) => {
  const cursor = new Cursor(24);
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
    if (!fits(20)) return undefined;
    const at = cursor.position;
    const regionCount = view.getUint32(at + 16, true);
    cursor.advance(20);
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
      visualDiffRatio: view.getFloat64(at + 8, true),
      changedRegions,
      textChanges,
    });
  }
  return pages;
};
