import { inputLength, inputView } from "../byte-input.js";
import { Effect } from "effect";
import { PdfCoreError, PdfCoreErrorCodeValue, PdfCoreOperationValue } from "./config.js";
export type PdfCoreRangeSource = {
  readonly size: number;
  readonly read: (offset: number, length: number) => Effect.Effect<Uint8Array, PdfCoreError>;
};

export const pdfCoreBytesSource = (bytes: Uint8Array): PdfCoreRangeSource => ({
  size: inputLength(bytes),
  read: (offset, length) => Effect.sync(() => inputView(bytes).subarray(offset, offset + length)),
});

export const pdfCoreBlobSource = (blob: Blob): PdfCoreRangeSource => ({
  size: blob.size,
  read: (offset, length) =>
    Effect.tryPromise({
      try: async () => new Uint8Array(await blob.slice(offset, offset + length).arrayBuffer()),
      catch: () =>
        new PdfCoreError({
          code: PdfCoreErrorCodeValue.rangeReadFailed,
          operation: PdfCoreOperationValue.readRange,
          reason: "The PDF Blob range could not be read.",
        }),
    }),
});
