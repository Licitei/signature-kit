import { Effect, Schema } from "effect";
import { Cursor } from "../cursor.js";
import {
  PdfCoreFindTextSchema,
  PdfCoreInspectionSchema,
  PdfCoreOperationValue,
  PdfCoreSchemaNameValue,
  PdfCoreSignatureFailureSchema,
  PdfCoreSignatureReportSchema,
} from "./config.js";
import type {
  PdfCoreFindText,
  PdfCoreInspection,
  PdfCoreSignatureAnalysis,
  PdfCoreSignatureReport,
} from "./config.js";
import { RESULT_HEADER_BYTES, invalidResult, malformedResult } from "./pdf-result.js";
import type { ResultDecoder } from "./pdf-result.js";
import { align8 } from "./result-reader.js";
import type { ResultReader } from "./result-reader.js";

const sequence = <A>(
  count: number,
  start: number,
  read: (cursor: number) => readonly [A, number],
): { readonly items: Array<A>; readonly end: number } => {
  const cursor = new Cursor(start);
  const items = Array.from({ length: count }, () => {
    const [item, next] = read(cursor.position);
    cursor.moveTo(next);
    return item;
  });
  return { items, end: cursor.position };
};
export const FLAG_TEXT = 1;

export const FLAG_LINKS = 2;

export const FLAG_PAGE_INDEXES = 4;

export const FLAG_RUNS = 32;

export const FLAG_GRAPHICS = 512;

export const FLAG_VISIBLE_TEXT = 1024;

export const FIND_CASE_INSENSITIVE_FLAG = 1;

export const FIND_ACCENT_INSENSITIVE_FLAG = 2;

export const FIND_OCCURRENCE_SHIFT = 8;

const FIND_TEXT_MAGIC = 0x5446_4450;

const FIND_TEXT_VERSION = 3;

const FIND_TEXT_PAGE_RECORD_BYTES = 88;

const FIND_TEXT_MATCH_HEADER_BYTES = 16;

const MAGIC = 0x4346_4450;

const VERSION = 4;

const PAGE_RECORD_BYTES = 80;

const LINK_RECORD_BYTES = 48;

const TEXT_PAGE_HEADER_BYTES = 16;

const TEXT_ITEM_FLOATS = 5;

const GRAPHICS_PAGE_HEADER_BYTES = 16;

const RULING_FLOATS = 5;

const IMAGE_FLOATS = 4;

const SIGNATURES_MAGIC = 0x4753_4450;

const SIGNATURES_VERSION = 2;

const SIGNATURES_HEADER_BYTES = 24;

const SIGNATURE_RECORD_BYTES = 80;

export const SIGNATURE_MODES = { scan: 0, dictionaries: 1, verification: 2 } satisfies Record<
  PdfCoreSignatureAnalysis,
  number
>;

export const decodeInspection: ResultDecoder<PdfCoreInspection> = (reader) => {
  const operation = PdfCoreOperationValue.inspect;
  const base = RESULT_HEADER_BYTES;
  if (!reader.header(base, MAGIC, VERSION)) return Effect.fail(invalidResult(operation));
  const pageCount = reader.u32(base + 8);
  const linkCount = reader.u32(base + 12);
  const textCount = reader.u32(base + 16);
  const pagesStart = base + reader.u32(base + 20);
  const linksStart = base + reader.u32(base + 24);
  const textStart = base + reader.u32(base + 28);
  reader.require(
    pagesStart === base + 32 &&
      linksStart === pagesStart + pageCount * PAGE_RECORD_BYTES &&
      linksStart <= textStart &&
      textStart <= reader.length,
  );

  const pages = Array.from(
    { length: reader.count(pageCount, PAGE_RECORD_BYTES, pagesStart) },
    (_, index) => {
      const at = pagesStart + index * PAGE_RECORD_BYTES;
      return {
        mediaBox: reader.box(at),
        cropBox: reader.box(at + 32),
        rotate: reader.i32(at + 64),
        userUnit: reader.f64(at + 72),
      };
    },
  );

  const uriStart = linksStart + linkCount * LINK_RECORD_BYTES;
  const links = Array.from(
    { length: reader.count(linkCount, LINK_RECORD_BYTES, linksStart) },
    (_, index) => {
      const at = linksStart + index * LINK_RECORD_BYTES;
      return {
        rect: reader.box(at),
        pageIndex: reader.u32(at + 32),
        uri: reader.fitsWithin(uriStart + reader.u32(at + 36), reader.u32(at + 40), textStart)
          ? reader.text(uriStart + reader.u32(at + 36), reader.u32(at + 40))
          : "",
      };
    },
  );

  const { items: text, end: textEnd } = sequence(
    reader.count(textCount, TEXT_PAGE_HEADER_BYTES, textStart),
    textStart,
    (cursor) => {
      const itemCount = reader.u32(cursor + 4);
      const textLength = reader.u32(cursor + 8);
      const rectsAt = cursor + TEXT_PAGE_HEADER_BYTES;
      const offsetsAt = rectsAt + itemCount * TEXT_ITEM_FLOATS * Float64Array.BYTES_PER_ELEMENT;
      const stylesAt = align8(offsetsAt + (itemCount + 1) * Uint32Array.BYTES_PER_ELEMENT);
      const blobAt = align8(stylesAt + itemCount);
      const page = {
        pageIndex: reader.u32(cursor),
        rects: reader.f64s(rectsAt, itemCount * TEXT_ITEM_FLOATS),
        offsets: reader.u32s(offsetsAt, itemCount + 1),
        styles: reader.copy(stylesAt, itemCount),
        text: reader.text(blobAt, textLength),
      };
      return [page, align8(blobAt + textLength)] as const;
    },
  );

  const graphicsStart = textEnd + 8;
  const graphicsCount = textEnd < reader.length ? reader.u32(textEnd) : 0;
  const { items: graphics, end: graphicsEnd } = sequence(
    reader.count(graphicsCount, GRAPHICS_PAGE_HEADER_BYTES, graphicsStart),
    graphicsStart,
    (cursor) => {
      const rulingCount = reader.u32(cursor + 4);
      const imageCount = reader.u32(cursor + 8);
      const rulingsAt = cursor + GRAPHICS_PAGE_HEADER_BYTES;
      const imagesAt = rulingsAt + rulingCount * RULING_FLOATS * Float64Array.BYTES_PER_ELEMENT;
      const page = {
        pageIndex: reader.u32(cursor),
        rulings: reader.f64s(rulingsAt, rulingCount * RULING_FLOATS),
        images: reader.f64s(imagesAt, imageCount * IMAGE_FLOATS),
      };
      return [page, imagesAt + imageCount * IMAGE_FLOATS * Float64Array.BYTES_PER_ELEMENT] as const;
    },
  );

  reader.require((graphicsCount > 0 ? graphicsEnd : textEnd) === reader.length);

  return Schema.decodeUnknownEffect(PdfCoreInspectionSchema)({
    pages,
    links,
    text,
    graphics,
  }).pipe(Effect.mapError(malformedResult(operation, PdfCoreSchemaNameValue.inspection)));
};

export const decodeFindText: ResultDecoder<PdfCoreFindText> = (reader) => {
  const operation = PdfCoreOperationValue.findText;
  const base = RESULT_HEADER_BYTES;
  if (!reader.header(base, FIND_TEXT_MAGIC, FIND_TEXT_VERSION)) {
    return Effect.fail(invalidResult(operation));
  }
  const pageCount = reader.u32(base + 8);
  const matchCount = reader.u32(base + 12);
  const searchPageCount = reader.u32(base + 16);
  const pagesStart = base + reader.u32(base + 20);
  const matchesStart = base + reader.u32(base + 24);
  reader.require(
    pagesStart === base + 32 &&
      matchesStart === pagesStart + searchPageCount * FIND_TEXT_PAGE_RECORD_BYTES,
  );
  const pages = Array.from(
    { length: reader.count(searchPageCount, FIND_TEXT_PAGE_RECORD_BYTES, pagesStart) },
    (_, index) => {
      const at = pagesStart + index * FIND_TEXT_PAGE_RECORD_BYTES;
      return {
        pageIndex: reader.u32(at),
        mediaBox: reader.box(at + 8),
        cropBox: reader.box(at + 40),
        rotate: reader.i32(at + 72),
        userUnit: reader.f64(at + 80),
      };
    },
  );
  const { items: matches, end } = sequence(
    reader.count(matchCount, FIND_TEXT_MATCH_HEADER_BYTES, matchesStart),
    matchesStart,
    (cursor) => {
      const pageIndex = reader.u32(cursor);
      const quadsAt = cursor + FIND_TEXT_MATCH_HEADER_BYTES;
      const quadCount = reader.count(reader.u32(cursor + 4), 32, quadsAt);
      const quads = Array.from({ length: quadCount }, (_, quadIndex) =>
        reader.box(quadsAt + quadIndex * 32),
      );
      const length = reader.u32(cursor + 8);
      const at = quadsAt + quadCount * 32;
      const text = reader.text(at, length);
      return [{ pageIndex, quads, text }, align8(at + length)] as const;
    },
  );
  reader.require(end === reader.length);
  return Schema.decodeUnknownEffect(PdfCoreFindTextSchema)({
    pageCount,
    pages,
    matches,
  }).pipe(Effect.mapError(malformedResult(operation, PdfCoreSchemaNameValue.findText)));
};

const span = (reader: ResultReader, at: number, present: boolean) =>
  present
    ? {
        keyStart: reader.u32(at),
        valueStart: reader.u32(at + 4),
        valueEnd: reader.u32(at + 8),
      }
    : undefined;

export const decodeSignatures: ResultDecoder<PdfCoreSignatureReport> = (reader) => {
  const operation = PdfCoreOperationValue.signatures;
  const base = RESULT_HEADER_BYTES;
  if (!reader.header(base, SIGNATURES_MAGIC, SIGNATURES_VERSION)) {
    return Effect.fail(invalidResult(operation));
  }
  const failureCode = reader.u32(base + 8);
  const flags = reader.u32(base + 12);
  reader.require(failureCode <= PdfCoreSignatureFailureSchema.literals.length && flags < 16);
  const recordsAt = base + SIGNATURES_HEADER_BYTES;
  const count = reader.count(reader.u32(base + 16), SIGNATURE_RECORD_BYTES, recordsAt);
  const names = new Cursor(recordsAt + count * SIGNATURE_RECORD_BYTES);
  const dictionaries = Array.from({ length: count }, (_, index) => {
    const at = recordsAt + index * SIGNATURE_RECORD_BYTES;
    const recordFlags = reader.u32(at + 12);
    reader.require(recordFlags < 64);
    const byteRange = span(reader, at + 16, (recordFlags & 2) !== 0);
    const contents = span(reader, at + 28, (recordFlags & 4) !== 0);
    const subFilterOffset = reader.u32(at + 72);
    const subFilterLength = reader.u32(at + 76);
    const subFilter =
      subFilterOffset === 0 || !reader.require(base + subFilterOffset === names.position)
        ? undefined
        : reader.text(names.position, subFilterLength);
    names.advance(subFilterLength);
    return {
      kind:
        (recordFlags & 32) !== 0
          ? "usageRights"
          : (recordFlags & 1) !== 0
            ? "documentTimestamp"
            : "signature",
      objectNumber: reader.u32(at),
      generation: reader.u32(at + 4),
      objectStart: reader.u32(at + 8),
      ...(byteRange === undefined ? {} : { byteRange }),
      ...((recordFlags & 8) === 0
        ? {}
        : {
            byteRangeValues: [
              reader.f64(at + 40),
              reader.f64(at + 48),
              reader.f64(at + 56),
              reader.f64(at + 64),
            ],
          }),
      ...(contents === undefined ? {} : { contents }),
      unsignedPlaceholder: (recordFlags & 16) !== 0,
      ...(subFilter === undefined ? {} : { subFilter }),
    };
  });
  reader.require(align8(names.position) === reader.length);
  const failure =
    failureCode === 0 ? undefined : PdfCoreSignatureFailureSchema.literals[failureCode - 1];
  return Schema.decodeUnknownEffect(PdfCoreSignatureReportSchema)({
    ...(failure === undefined ? {} : { failure }),
    parseFailed: (flags & 1) !== 0,
    streamFailed: (flags & 2) !== 0,
    streamUncertain: (flags & 4) !== 0,
    limitExceeded: (flags & 8) !== 0,
    dictionaries,
  }).pipe(Effect.mapError(malformedResult(operation, PdfCoreSchemaNameValue.signatureReport)));
};
