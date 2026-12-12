import { MAX_PDF_CORE_SIGNATURE_CONTENTS } from "./wasm/config.js";
import type {
  PdfCorePreparedSignature,
  PdfCorePreparedUpdate,
  PdfCoreSignatureDictionary,
} from "./wasm/config.js";
import { Effect } from "effect";
import { LocalError } from "./rpc-signing.js";

export const validUpdateRange = (
  {
    appendix,
    byteRange: [start, firstLength, secondStart, secondLength],
    contentsStart,
    contentsEnd,
  }: PdfCorePreparedUpdate,
  sourceLength: number,
) =>
  start === 0 &&
  contentsStart > sourceLength &&
  contentsEnd > contentsStart &&
  firstLength === contentsStart - 1 &&
  secondStart === contentsEnd + 1 &&
  secondStart + secondLength === sourceLength + appendix.byteLength;

export const signedPartsBytes = (
  parts: ReadonlyArray<Uint8Array>,
  range: PdfCorePreparedSignature["byteRange"],
): Uint8Array<ArrayBuffer> => {
  const [start, firstLength, secondStart, secondLength] = range;
  const content = new Uint8Array(firstLength + secondLength);
  copyRangeFromParts(parts, start, start + firstLength, content, 0);
  copyRangeFromParts(parts, secondStart, secondStart + secondLength, content, firstLength);
  return content;
};

const copyRangeFromParts = (
  parts: ReadonlyArray<Uint8Array>,
  start: number,
  end: number,
  target: Uint8Array,
  targetOffset: number,
) => {
  let cursor = targetOffset;
  let offset = 0;
  for (const part of parts) {
    const partEnd = offset + part.byteLength;
    if (partEnd > start && offset < end) {
      const localStart = Math.max(0, start - offset);
      const localEnd = Math.min(part.byteLength, end - offset);
      target.set(part.subarray(localStart, localEnd), cursor);
      cursor += localEnd - localStart;
    }
    offset = partEnd;
    if (offset >= end) break;
  }
};

export const sliceParts = (
  parts: ReadonlyArray<Uint8Array>,
  start: number,
  end: number,
): Uint8Array => {
  if (end <= start) return new Uint8Array(0);
  let offset = 0;
  for (const part of parts) {
    const partEnd = offset + part.byteLength;
    if (start >= offset && end <= partEnd) {
      return part.subarray(start - offset, end - offset);
    }
    offset = partEnd;
    if (offset >= end) break;
  }
  const out = new Uint8Array(end - start);
  copyRangeFromParts(parts, start, end, out, 0);
  return out;
};

export const signedBytes = (pdf: Uint8Array, range: PdfCorePreparedSignature["byteRange"]) => {
  const [start, firstLength, secondStart, secondLength] = range;
  const content = new Uint8Array(firstLength + secondLength);
  content.set(pdf.subarray(start, start + firstLength));
  content.set(pdf.subarray(secondStart, secondStart + secondLength), firstLength);
  return content;
};

export const isPdfWhitespace = (byte: number): boolean =>
  byte === 0 || byte === 9 || byte === 10 || byte === 12 || byte === 13 || byte === 32;

const hexNibble = (byte: number): number => {
  if (byte >= 48 && byte <= 57) return byte - 48;
  const lower = byte | 32;
  return lower >= 97 && lower <= 102 ? lower - 87 : -1;
};

export const signaturePartsContents = Effect.fnUntraced(function* (
  parts: ReadonlyArray<Uint8Array>,
  byteLength: number,
  { byteRangeValues, contents }: PdfCoreSignatureDictionary,
) {
  if (byteRangeValues === undefined || contents === undefined) {
    return yield* new LocalError({ code: "pdfReadFailed" });
  }

  const [start, firstLength, secondStart, secondLength] = byteRangeValues;
  const gapStart = start + firstLength;
  const revisionEnd = secondStart + secondLength;
  const { valueStart, valueEnd } = contents;
  if (
    gapStart > valueStart ||
    valueEnd > secondStart ||
    valueEnd - valueStart < 3 ||
    revisionEnd > byteLength ||
    secondStart - gapStart > MAX_PDF_CORE_SIGNATURE_CONTENTS * 4
  ) {
    return yield* new LocalError({ code: "pdfReadFailed" });
  }
  const gap = sliceParts(parts, gapStart, secondStart);
  const localValueStart = valueStart - gapStart;
  const localValueEnd = valueEnd - gapStart;
  if (
    gap[localValueStart] !== 0x3c ||
    gap[localValueEnd - 1] !== 0x3e ||
    !gap.subarray(0, localValueStart).every(isPdfWhitespace) ||
    !gap.subarray(localValueEnd).every(isPdfWhitespace)
  ) {
    return yield* new LocalError({ code: "pdfReadFailed" });
  }

  return gap.subarray(localValueStart + 1, localValueEnd - 1);
});

export const signatureContents = (pdf: Uint8Array, dictionary: PdfCoreSignatureDictionary) =>
  signaturePartsContents([pdf], pdf.byteLength, dictionary);

export const decodeSignatureContents = Effect.fnUntraced(function* (contents: Uint8Array) {
  const padded = new Uint8Array(
    Math.min(MAX_PDF_CORE_SIGNATURE_CONTENTS, Math.ceil(contents.byteLength / 2)),
  );
  let length = 0;
  let high = -1;
  for (const byte of contents) {
    if (isPdfWhitespace(byte)) continue;
    const nibble = hexNibble(byte);
    if (nibble < 0 || length === padded.byteLength) {
      return yield* new LocalError({ code: "pdfReadFailed" });
    }
    if (high < 0) {
      high = nibble;
    } else {
      padded[length++] = high * 16 + nibble;
      high = -1;
    }
  }
  if (high >= 0) padded[length++] = high * 16;
  return padded.subarray(0, length);
});

export const embedPreparedSignature = Effect.fnUntraced(function* (
  {
    pdf,
    contentsStart,
    contentsEnd,
  }: Pick<PdfCorePreparedSignature, "pdf" | "contentsStart" | "contentsEnd">,
  cms: Uint8Array,
) {
  if (cms.byteLength * 2 > contentsEnd - contentsStart) {
    return yield* new LocalError({ code: "signatureTooLarge" });
  }
  const signed = new Uint8Array(pdf);
  const hex = "0123456789abcdef";
  for (const [index, byte] of cms.entries()) {
    signed[contentsStart + index * 2] = hex.charCodeAt(byte >> 4);
    signed[contentsStart + index * 2 + 1] = hex.charCodeAt(byte & 15);
  }
  return signed;
});
