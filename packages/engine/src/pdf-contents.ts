import { MAX_PDF_CORE_SIGNATURE_CONTENTS } from "./wasm/config.js";
import type {
  PdfCorePreparedSignature,
  PdfCorePreparedUpdate,
  PdfCoreSignatureDictionary,
} from "./wasm/config.js";
import { Effect, Result } from "effect";
import { Hex } from "effect/encoding";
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

const partOffsets = (parts: ReadonlyArray<Uint8Array>) =>
  parts.reduce<number[]>(
    (offsets, part) => {
      offsets.push((offsets.at(-1) ?? 0) + part.byteLength);
      return offsets;
    },
    [0],
  );

const copyRangeFromParts = (
  parts: ReadonlyArray<Uint8Array>,
  start: number,
  end: number,
  target: Uint8Array,
  targetOffset: number,
) => {
  const offsets = partOffsets(parts);
  parts.forEach((part, index) => {
    const offset = offsets[index] ?? 0;
    if (offset + part.byteLength <= start || offset >= end) return;
    const localStart = Math.max(0, start - offset);
    const localEnd = Math.min(part.byteLength, end - offset);
    target.set(part.subarray(localStart, localEnd), targetOffset + offset + localStart - start);
  });
};

export const sliceParts = (
  parts: ReadonlyArray<Uint8Array>,
  start: number,
  end: number,
): Uint8Array => {
  if (end <= start) return new Uint8Array(0);
  const offsets = partOffsets(parts);
  const index = parts.findIndex(
    (part, at) => start >= (offsets[at] ?? 0) && end <= (offsets[at] ?? 0) + part.byteLength,
  );
  const containing = parts[index];
  if (containing !== undefined) {
    const offset = offsets[index] ?? 0;
    return containing.subarray(start - offset, end - offset);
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

const latin1 = new TextDecoder("latin1");
const PDF_WHITESPACE = /[\0\t\n\f\r ]/gu;
const HEX_DIGITS = /^[\dA-Fa-f]*$/u;

const PDF_CONTENT = /[^\0\t\n\f\r ]/u;

export const hasPdfContent = (bytes: Uint8Array): boolean => PDF_CONTENT.test(latin1.decode(bytes));

export const isPdfWhitespace = (byte: number): boolean =>
  byte === 0 || byte === 9 || byte === 10 || byte === 12 || byte === 13 || byte === 32;

export const signaturePartsContents = /*#__PURE__*/ Effect.fnUntraced(function* (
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

export const decodeSignatureContents = /*#__PURE__*/ Effect.fnUntraced(function* (
  contents: Uint8Array,
) {
  const capacity = Math.min(MAX_PDF_CORE_SIGNATURE_CONTENTS, Math.ceil(contents.byteLength / 2));
  const digits = latin1.decode(contents).replace(PDF_WHITESPACE, "");
  if (digits.length > capacity * 2 || !HEX_DIGITS.test(digits)) {
    return yield* new LocalError({ code: "pdfReadFailed" });
  }
  const decoded = Hex.decode(digits.length % 2 === 0 ? digits : `${digits}0`);
  if (Result.isFailure(decoded)) return yield* new LocalError({ code: "pdfReadFailed" });
  return decoded.success;
});

export const embedPreparedSignature = /*#__PURE__*/ Effect.fnUntraced(function* (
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
