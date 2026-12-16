import { Match, Schema } from "effect";
import type { Effect } from "effect";
import { PdfCoreError, PdfCoreErrorCodeValue, ZipErrorCodeSchema } from "./config.js";
import type {
  ParsersError,
  PdfCoreErrorCode,
  PdfCoreOperation,
  PdfCoreSchemaName,
  ZipErrorCode,
} from "./config.js";
import type { ResultReader } from "./result-reader.js";

export const STATUS_OK = 0;

const failureStatusCodes = new Map<number, PdfCoreErrorCode>([
  [1, PdfCoreErrorCodeValue.invalidPdf],
  [2, PdfCoreErrorCodeValue.encryptedPdf],
  [3, PdfCoreErrorCodeValue.limitExceeded],
  [4, PdfCoreErrorCodeValue.unsupportedFeature],
  [5, PdfCoreErrorCodeValue.invalidOptions],
  [6, PdfCoreErrorCodeValue.damagedXref],
  [7, PdfCoreErrorCodeValue.signedPdf],
  [8, PdfCoreErrorCodeValue.documentLocked],
  [9, PdfCoreErrorCodeValue.fieldAmbiguous],
  [10, PdfCoreErrorCodeValue.fieldNotFound],
  [11, PdfCoreErrorCodeValue.fieldSigned],
  [12, PdfCoreErrorCodeValue.pageOutOfRange],
  [13, PdfCoreErrorCodeValue.incompleteRevision],
  [16, PdfCoreErrorCodeValue.memoryExhausted],
]);

export const RESULT_HEADER_BYTES = 8;

const isZipErrorCode = Schema.is(ZipErrorCodeSchema);

export const zipFailure =
  (operation: PdfCoreOperation) =>
  ({ code, reason }: ParsersError): PdfCoreError =>
    isZipErrorCode(code)
      ? new PdfCoreError({
          code: zipErrorPdfCode(code),
          operation,
          zipCode: code,
          ...(reason === undefined ? {} : { reason }),
        })
      : new PdfCoreError({ code: PdfCoreErrorCodeValue.invalidResult, operation });

const zipErrorPdfCode = (zipCode: ZipErrorCode) =>
  Match.value(zipCode).pipe(
    Match.when(
      (code) =>
        code === "zip.LIMIT_EXCEEDED" ||
        code === "zip.COMPRESSION_RATIO_EXCEEDED" ||
        code === "zip.ARCHIVE_TOO_LARGE",
      () => PdfCoreErrorCodeValue.limitExceeded,
    ),
    Match.when(
      (code) =>
        code === "zip.UNSUPPORTED_COMPRESSION" ||
        code === "zip.UNSUPPORTED_FEATURE" ||
        code === "zip.ENCRYPTED_ENTRY",
      () => PdfCoreErrorCodeValue.unsupportedFeature,
    ),
    Match.orElse(() => PdfCoreErrorCodeValue.invalidOptions),
  );

export const utf8 = new TextDecoder();

export const utf8Encoder = new TextEncoder();

export type Allocation = { readonly pointer: number; readonly length: number };

export type ResultBlock = {
  readonly pointer: number;
  readonly length: number;
};

export type ResultDecoder<A, E = PdfCoreError> = (reader: ResultReader) => Effect.Effect<A, E>;

export type Entry = (
  pdfPointer: number,
  pdfLength: number,
  flags: number,
  pagesPointer: number,
  pagesLength: number,
) => number;

export type BlockReader = <A>(
  operation: PdfCoreOperation,
  entry: Entry,
  flags: number,
  pageIndexes: ReadonlyArray<number>,
  decode: ResultDecoder<A>,
  scale?: number,
  runLazy?: (handle: number) => number,
) => Effect.Effect<A, PdfCoreError>;

export const invalidResult = (operation: PdfCoreOperation): PdfCoreError =>
  new PdfCoreError({ code: PdfCoreErrorCodeValue.invalidResult, operation });

export const failStatus = (operation: PdfCoreOperation, reader: ResultReader): PdfCoreError => {
  const status = reader.u32(4);
  const code = failureStatusCodes.get(status);
  return code === undefined
    ? new PdfCoreError({ code: PdfCoreErrorCodeValue.invalidResult, operation, status })
    : new PdfCoreError({
        code,
        operation,
        status,
        reason: reader.text(RESULT_HEADER_BYTES, reader.length - RESULT_HEADER_BYTES),
      });
};

export const invalidOptions =
  (operation: PdfCoreOperation, schemaName?: PdfCoreSchemaName) =>
  (issue: unknown): PdfCoreError =>
    new PdfCoreError({
      code: PdfCoreErrorCodeValue.invalidOptions,
      operation,
      ...(schemaName === undefined ? {} : { schemaName }),
      issueMessage: String(issue),
    });

export const malformedResult =
  (operation: PdfCoreOperation, schemaName: PdfCoreSchemaName) =>
  (issue: unknown): PdfCoreError =>
    new PdfCoreError({
      code: PdfCoreErrorCodeValue.invalidResult,
      operation,
      schemaName,
      issueMessage: String(issue),
    });
