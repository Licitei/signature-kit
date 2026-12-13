import { validCnpjDigits } from "./cnpj.js";
import { Match, Schema } from "effect";

import { fromVisible, PlacementBox, toVisible } from "./placement.js";
import type { PlacementContext, PlacementPage } from "./placement.js";
import { normalizedBoxToPdfRect } from "./vision.js";
import type { OcrPageResult } from "./vision.js";

const NonNegativeInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const NonNegative = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0));
const Confidence = Schema.Finite.check(
  Schema.isGreaterThanOrEqualTo(0),
  Schema.isLessThanOrEqualTo(1),
);

export const PiiKindSchema = Schema.Literals(["cpf", "cnpj", "rg", "email", "phone", "cep"]);
export type PiiKind = (typeof PiiKindSchema)["Type"];

export const PiiFindingSchema = Schema.Struct({
  kind: PiiKindSchema,
  pageIndex: NonNegativeInt,
  rect: PlacementBox,
  maskedPreview: Schema.String,
  confidence: Confidence,
  wordIndexes: Schema.Array(NonNegativeInt),
});
export type PiiFinding = (typeof PiiFindingSchema)["Type"];

export const PiiScanOptionsSchema = Schema.Struct({
  kinds: Schema.optional(Schema.Array(PiiKindSchema)),
  allowDigits: Schema.optional(Schema.Array(Schema.String)),
  paddingPt: Schema.optional(NonNegative),
  includeBareCpf: Schema.optional(Schema.Boolean),
});
export type PiiScanOptions = (typeof PiiScanOptionsSchema)["Type"];

export const PiiPageRedactionSchema = Schema.Struct({
  pageIndex: NonNegativeInt,
  rects: Schema.Array(PlacementBox),
});
export type PiiPageRedaction = (typeof PiiPageRedactionSchema)["Type"];

type VisibleRect = readonly [number, number, number, number];

type IndexedWord = {
  readonly wordIndex: number;
  readonly text: string;
  readonly rect: PlacementBox;
  readonly visible: VisibleRect;
  readonly confidence: number;
};

type PlacedSegment = {
  readonly word: IndexedWord;
  readonly start: number;
  readonly end: number;
};

export const TextPiiFindingSchema = Schema.Struct({
  kind: PiiKindSchema,
  start: NonNegativeInt,
  end: NonNegativeInt,
  maskedPreview: Schema.String,
  confidence: Confidence,
});
export type TextPiiFinding = typeof TextPiiFindingSchema.Type;

const defaultPaddingPt = 1.5;
const allKinds: ReadonlyArray<PiiKind> = ["cpf", "cnpj", "rg", "email", "phone", "cep"];
const columnSeparator = "\u001F";

const onlyDigits = (value: string): string => value.replaceAll(/\D/g, "");

const stripDocumentSeparators = (value: string): string => value.replaceAll(/[\s.\-/–]/g, "");

const digitAt = (digits: string, index: number): number => digits.charCodeAt(index) - 48;

export const isValidCpf = (value: string): boolean => {
  const digits = stripDocumentSeparators(value);
  if (!/^\d{11}$/.test(digits)) {
    return false;
  }
  if (/^(\d)\1{10}$/.test(digits)) {
    return false;
  }
  let sumFirst = 0;
  for (let i = 0; i < 9; i += 1) {
    sumFirst += digitAt(digits, i) * (10 - i);
  }
  const remFirst = (sumFirst * 10) % 11;
  const checkFirst = remFirst === 10 ? 0 : remFirst;
  if (checkFirst !== digitAt(digits, 9)) {
    return false;
  }
  let sumSecond = 0;
  for (let i = 0; i < 10; i += 1) {
    sumSecond += digitAt(digits, i) * (11 - i);
  }
  const remSecond = (sumSecond * 10) % 11;
  const checkSecond = remSecond === 10 ? 0 : remSecond;
  return checkSecond === digitAt(digits, 10);
};

export const isValidCnpj = (value: string): boolean => {
  const normalized = stripDocumentSeparators(value).toUpperCase();
  if (!/^[0-9A-Z]{12}\d{2}$/.test(normalized)) {
    return false;
  }
  if (/^([0-9A-Z])\1{13}$/.test(normalized)) {
    return false;
  }
  return validCnpjDigits(normalized);
};

const kindPriority = (kind: PiiKind): number =>
  Match.value(kind).pipe(
    Match.when("cnpj", () => 6),
    Match.when("cpf", () => 5),
    Match.when("email", () => 4),
    Match.when("phone", () => 3),
    Match.when("rg", () => 2),
    Match.when("cep", () => 1),
    Match.exhaustive,
  );

const maskCpf = (digits: string): string => `***.${digits.slice(3, 6)}.${digits.slice(6, 9)}-**`;

const maskCnpj = (digits: string): string =>
  `**.***.${digits.slice(5, 8)}/${digits.slice(8, 12)}-**`;

const maskEmail = (email: string): string => {
  const atIndex = email.indexOf("@");
  if (atIndex <= 0) {
    return "***@***";
  }
  const local = email.slice(0, atIndex);
  const domain = email.slice(atIndex + 1);
  const prefixLength = local.length >= 3 ? 2 : local.length === 2 ? 1 : 0;
  return `${local.slice(0, prefixLength)}***@${domain}`;
};

const maskPhone = (digits: string): string => {
  const national = digits.length > 11 && digits.startsWith("55") ? digits.slice(2) : digits;
  const ddd = national.slice(0, 2);
  const tail = national.slice(-4);
  const middleStars = national.length >= 11 ? "*****" : "****";
  return `(${ddd}) ${middleStars}-${tail}`;
};

const maskCep = (digits: string): string => `*****-${digits.slice(5, 8)}`;

const maskRg = (raw: string): string => {
  const masked: Array<string> = [];
  let preserved = 0;
  for (let i = raw.length - 1; i >= 0; i -= 1) {
    const current = raw.charAt(i);
    if (/[0-9A-Za-z]/.test(current)) {
      if (preserved < 2) {
        preserved += 1;
        masked.push(current);
      } else {
        masked.push("*");
      }
    } else {
      masked.push(current);
    }
  }
  return masked.reverse().join("");
};

const isAllowlisted = (digits: string, allowSet: ReadonlySet<string>): boolean => {
  if (digits.length === 0 || allowSet.size === 0) {
    return false;
  }
  if (allowSet.has(digits)) {
    return true;
  }
  if (digits.length > 11 && digits.startsWith("55") && allowSet.has(digits.slice(2))) {
    return true;
  }
  return false;
};

const isDigitBoundary = (text: string, start: number, end: number): boolean => {
  const before = start > 0 ? text.charAt(start - 1) : "";
  const after = end < text.length ? text.charAt(end) : "";
  return !/\d/.test(before) && !/\d/.test(after);
};

const isAlnumBoundary = (text: string, start: number, end: number): boolean => {
  const before = start > 0 ? text.charAt(start - 1) : "";
  const after = end < text.length ? text.charAt(end) : "";
  return !/[0-9A-Za-z]/.test(before) && !/[0-9A-Za-z]/.test(after);
};

const hasKeywordBefore = (text: string, start: number, pattern: RegExp): boolean => {
  const prefix = text.slice(Math.max(0, start - 28), start);
  return pattern.test(prefix);
};

const detectCnpjCandidates = (
  lineText: string,
  allowSet: ReadonlySet<string>,
): ReadonlyArray<TextPiiFinding> => {
  const out: Array<TextPiiFinding> = [];
  const regex = /[0-9A-Z]{2}[\s.]?[0-9A-Z]{3}[\s.]?[0-9A-Z]{3}[\s/]?[0-9A-Z]{4}[\s\-–]?\d{2}/gi;
  for (const match of lineText.matchAll(regex)) {
    const raw = match[0];
    const start = match.index;
    if (start === undefined) {
      continue;
    }
    const end = start + raw.length;
    if (!isAlnumBoundary(lineText, start, end)) {
      continue;
    }
    const normalized = stripDocumentSeparators(raw).toUpperCase();
    if (!isValidCnpj(normalized) || isAllowlisted(normalized, allowSet)) {
      continue;
    }
    const hasLetters = /[A-Z]/.test(normalized);
    const formatted = /[./\-–]/.test(raw);
    const labeled = hasKeywordBefore(lineText, start, /\bcnpj\b[\s:./\-–º°n]*$/i);
    if (hasLetters && !formatted && !labeled) {
      continue;
    }
    const confidence = formatted || labeled ? 0.99 : 0.9;
    out.push({
      kind: "cnpj",
      start,
      end,
      maskedPreview: maskCnpj(normalized),
      confidence,
    });
  }
  return out;
};

const detectCpfCandidates = (
  lineText: string,
  allowSet: ReadonlySet<string>,
  includeBareCpf: boolean,
): ReadonlyArray<TextPiiFinding> => {
  const out: Array<TextPiiFinding> = [];
  const regex = /\d{3}[\s.]?\d{3}[\s.]?\d{3}[\s\-–]?\d{2}/g;
  for (const match of lineText.matchAll(regex)) {
    const raw = match[0];
    const start = match.index;
    if (start === undefined) {
      continue;
    }
    const end = start + raw.length;
    if (!isDigitBoundary(lineText, start, end)) {
      continue;
    }
    const digits = onlyDigits(raw);
    if (!isValidCpf(digits) || isAllowlisted(digits, allowSet)) {
      continue;
    }
    const formatted = /[.\-–]/.test(raw);
    const labeled = hasKeywordBefore(lineText, start, /\bcpf\b[\s:./\-–º°n]*$/i);
    if (!formatted && !labeled && !includeBareCpf) {
      continue;
    }
    out.push({
      kind: "cpf",
      start,
      end,
      maskedPreview: maskCpf(digits),
      confidence: formatted && labeled ? 0.99 : formatted ? 0.97 : labeled ? 0.94 : 0.88,
    });
  }
  return out;
};

const detectEmailCandidates = (lineText: string): ReadonlyArray<TextPiiFinding> => {
  const out: Array<TextPiiFinding> = [];
  const regex = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g;
  for (const match of lineText.matchAll(regex)) {
    const raw = match[0];
    const start = match.index;
    if (start === undefined) {
      continue;
    }
    const end = start + raw.length;
    out.push({
      kind: "email",
      start,
      end,
      maskedPreview: maskEmail(raw),
      confidence: 0.98,
    });
  }
  return out;
};

const detectPhoneCandidates = (
  lineText: string,
  allowSet: ReadonlySet<string>,
): ReadonlyArray<TextPiiFinding> => {
  const out: Array<TextPiiFinding> = [];
  const regex =
    /(?:\+?55[\s.\-–]*)?(?:\([1-9][1-9]\)|[1-9][1-9])[\s.\-–]*(?:9[\s.\-–]?\d{4}|\d{4})[\s.\-–]?\d{4}/g;
  for (const match of lineText.matchAll(regex)) {
    const raw = match[0];
    const start = match.index;
    if (start === undefined) {
      continue;
    }
    const end = start + raw.length;
    if (!isDigitBoundary(lineText, start, end)) {
      continue;
    }
    const digits = onlyDigits(raw);
    const national = digits.length > 11 && digits.startsWith("55") ? digits.slice(2) : digits;
    if (national.length !== 10 && national.length !== 11) {
      continue;
    }
    if (national.length === 11 && isValidCpf(national)) {
      continue;
    }
    const hasParensOrPlus = raw.includes("(") || raw.includes("+");
    const hasHyphen = /[-–]/.test(raw);
    const labeled = hasKeywordBefore(
      lineText,
      start,
      /\b(?:tel(?:efone)?|cel(?:ular)?|fone|whatsapp|contato)\b[\s:./\-–]*$/i,
    );
    if (!hasParensOrPlus && !hasHyphen && !labeled) {
      continue;
    }
    if (isAllowlisted(digits, allowSet)) {
      continue;
    }
    out.push({
      kind: "phone",
      start,
      end,
      maskedPreview: maskPhone(digits),
      confidence: hasParensOrPlus || labeled ? 0.95 : 0.88,
    });
  }
  return out;
};

const detectRgCandidates = (
  lineText: string,
  allowSet: ReadonlySet<string>,
): ReadonlyArray<TextPiiFinding> => {
  const out: Array<TextPiiFinding> = [];
  const regex =
    /(?:\bR\.?G\.?(?:\s*[:\-–º°.]|\s+n[º°.]?)?|\bRegistro\s+Geral\s*[:\-–]?|\bIdentidade\s*[:\-–]?)\s*(\d{1,2}\.?\d{3}\.?\d{3}[\s\-–]?[\dXx]|\d{7,9}(?:[\s\-–]?[\dXx])?)/gi;
  for (const match of lineText.matchAll(regex)) {
    const full = match[0];
    const value = match[1];
    const fullStart = match.index;
    if (value === undefined || fullStart === undefined) {
      continue;
    }
    const valueOffset = full.lastIndexOf(value);
    if (valueOffset < 0) {
      continue;
    }
    const start = fullStart + valueOffset;
    const end = start + value.length;
    if (!isDigitBoundary(lineText, start, end)) {
      continue;
    }
    const digits = onlyDigits(value);
    if (digits.length < 7 || isAllowlisted(digits, allowSet)) {
      continue;
    }
    out.push({
      kind: "rg",
      start,
      end,
      maskedPreview: maskRg(value),
      confidence: 0.92,
    });
  }
  return out;
};

const detectCepCandidates = (
  lineText: string,
  allowSet: ReadonlySet<string>,
): ReadonlyArray<TextPiiFinding> => {
  const out: Array<TextPiiFinding> = [];
  const regex = /\d{2}\.?\d{3}[\s\-–]?\d{3}/g;
  for (const match of lineText.matchAll(regex)) {
    const raw = match[0];
    const start = match.index;
    if (start === undefined) {
      continue;
    }
    const end = start + raw.length;
    if (!isDigitBoundary(lineText, start, end)) {
      continue;
    }
    const digits = onlyDigits(raw);
    if (digits.length !== 8 || isAllowlisted(digits, allowSet)) {
      continue;
    }
    const hasHyphen = /[-–]/.test(raw);
    const labeled = hasKeywordBefore(lineText, start, /\bc\.?e\.?p\.?\b[\s:./\-–]*$/i);
    if (!hasHyphen && !labeled) {
      continue;
    }
    out.push({
      kind: "cep",
      start,
      end,
      maskedPreview: maskCep(digits),
      confidence: labeled ? 0.96 : 0.86,
    });
  }
  return out;
};

const detectCandidatesForKind = (
  kind: PiiKind,
  lineText: string,
  allowSet: ReadonlySet<string>,
  includeBareCpf: boolean,
): ReadonlyArray<TextPiiFinding> =>
  Match.value(kind).pipe(
    Match.when("cnpj", () => detectCnpjCandidates(lineText, allowSet)),
    Match.when("cpf", () => detectCpfCandidates(lineText, allowSet, includeBareCpf)),
    Match.when("email", () => detectEmailCandidates(lineText)),
    Match.when("phone", () => detectPhoneCandidates(lineText, allowSet)),
    Match.when("rg", () => detectRgCandidates(lineText, allowSet)),
    Match.when("cep", () => detectCepCandidates(lineText, allowSet)),
    Match.exhaustive,
  );

const resolveOverlaps = (
  candidates: ReadonlyArray<TextPiiFinding>,
): ReadonlyArray<TextPiiFinding> => {
  const sorted = [...candidates].sort((left, right) => {
    const priorityDiff = kindPriority(right.kind) - kindPriority(left.kind);
    if (priorityDiff !== 0) {
      return priorityDiff;
    }
    const lenDiff = right.end - right.start - (left.end - left.start);
    if (lenDiff !== 0) {
      return lenDiff;
    }
    return left.start - right.start;
  });
  const accepted: Array<TextPiiFinding> = [];
  for (const candidate of sorted) {
    const overlaps = accepted.some(
      (existing) => candidate.start < existing.end && existing.start < candidate.end,
    );
    if (!overlaps) {
      accepted.push(candidate);
    }
  }
  return accepted.sort((left, right) => left.start - right.start);
};

const effectivePage = (page: PlacementPage): PlacementPage => {
  const cropWidth = Math.abs(page.cropBox[2] - page.cropBox[0]);
  const cropHeight = Math.abs(page.cropBox[3] - page.cropBox[1]);
  return cropWidth > 0 && cropHeight > 0 ? page : { ...page, cropBox: page.mediaBox };
};

const normalizeRect = (rect: PlacementBox): PlacementBox => [
  Math.min(rect[0], rect[2]),
  Math.min(rect[1], rect[3]),
  Math.max(rect[0], rect[2]),
  Math.max(rect[1], rect[3]),
];

const clampToBox = (rect: PlacementBox, bounds: PlacementBox): PlacementBox => {
  const [bx0, by0, bx1, by1] = normalizeRect(bounds);
  const [x0, y0, x1, y1] = normalizeRect(rect);
  return [
    Math.max(bx0, Math.min(x0, bx1)),
    Math.max(by0, Math.min(y0, by1)),
    Math.max(bx0, Math.min(x1, bx1)),
    Math.max(by0, Math.min(y1, by1)),
  ];
};

const padRect = (
  rect: PlacementBox,
  paddingPt: number,
  page: PlacementPage | undefined,
): PlacementBox => {
  const [x0, y0, x1, y1] = normalizeRect(rect);
  const expanded: PlacementBox = [x0 - paddingPt, y0 - paddingPt, x1 + paddingPt, y1 + paddingPt];
  return page === undefined ? expanded : clampToBox(expanded, effectivePage(page).cropBox);
};

const groupWordsIntoLines = (
  words: ReadonlyArray<IndexedWord>,
): ReadonlyArray<ReadonlyArray<IndexedWord>> => {
  if (words.length === 0) {
    return [];
  }
  const sorted = [...words].sort((left, right) => {
    const leftY = (left.visible[1] + left.visible[3]) * 0.5;
    const rightY = (right.visible[1] + right.visible[3]) * 0.5;
    if (Math.abs(leftY - rightY) > 1) {
      return leftY - rightY;
    }
    return left.visible[0] - right.visible[0];
  });
  const lines: Array<{
    y0: number;
    y1: number;
    words: Array<IndexedWord>;
  }> = [];
  for (const word of sorted) {
    const wy0 = word.visible[1];
    const wy1 = word.visible[3];
    const wordHeight = Math.max(wy1 - wy0, 1);
    const wordCenter = (wy0 + wy1) * 0.5;
    const target = lines.find((line) => {
      const lineHeight = Math.max(line.y1 - line.y0, 1);
      const overlap = Math.min(line.y1, wy1) - Math.max(line.y0, wy0);
      const lineCenter = (line.y0 + line.y1) * 0.5;
      return (
        overlap >= Math.min(wordHeight, lineHeight) * 0.35 ||
        Math.abs(wordCenter - lineCenter) <= Math.max(wordHeight, lineHeight) * 0.45
      );
    });
    if (target !== undefined) {
      target.words.push(word);
      target.y0 = Math.min(target.y0, wy0);
      target.y1 = Math.max(target.y1, wy1);
    } else {
      lines.push({ y0: wy0, y1: wy1, words: [word] });
    }
  }
  return lines.map((line) =>
    [...line.words].sort((left, right) => left.visible[0] - right.visible[0]),
  );
};

const buildLineText = (
  lineWords: ReadonlyArray<IndexedWord>,
): { readonly text: string; readonly segments: ReadonlyArray<PlacedSegment> } => {
  const parts: Array<string> = [];
  const segments: Array<PlacedSegment> = [];
  let cursor = 0;
  for (let i = 0; i < lineWords.length; i += 1) {
    const word = lineWords[i];
    if (word === undefined) {
      continue;
    }
    if (i > 0) {
      const previous = lineWords[i - 1];
      const gap = previous === undefined ? 0 : word.visible[0] - previous.visible[2];
      const lineHeight = Math.max(
        word.visible[3] - word.visible[1],
        previous === undefined ? 0 : previous.visible[3] - previous.visible[1],
        6,
      );
      const separator = gap > lineHeight * 6 ? columnSeparator : " ";
      parts.push(separator);
      cursor += separator.length;
    }
    const start = cursor;
    parts.push(word.text);
    cursor += word.text.length;
    segments.push({ word, start, end: cursor });
  }
  return { text: parts.join(""), segments };
};

const segmentSliceVisibleRect = (
  segment: PlacedSegment,
  matchStart: number,
  matchEnd: number,
): VisibleRect => {
  const [vx0, vy0, vx1, vy1] = segment.word.visible;
  const textLength = segment.word.text.length;
  if (textLength <= 0 || (matchStart <= segment.start && matchEnd >= segment.end)) {
    return segment.word.visible;
  }
  const localStart = Math.max(0, matchStart - segment.start);
  const localEnd = Math.min(textLength, matchEnd - segment.start);
  const width = vx1 - vx0;
  return [vx0 + (localStart / textLength) * width, vy0, vx0 + (localEnd / textLength) * width, vy1];
};

const unionVisibleRects = (rects: ReadonlyArray<VisibleRect>): VisibleRect => {
  const first = rects[0];
  if (first === undefined) {
    return [0, 0, 0, 0];
  }
  let x0 = first[0];
  let y0 = first[1];
  let x1 = first[2];
  let y1 = first[3];
  for (let i = 1; i < rects.length; i += 1) {
    const rect = rects[i];
    if (rect === undefined) {
      continue;
    }
    x0 = Math.min(x0, rect[0]);
    y0 = Math.min(y0, rect[1]);
    x1 = Math.max(x1, rect[2]);
    y1 = Math.max(y1, rect[3]);
  }
  return [x0, y0, x1, y1];
};

const unionPdfRects = (rects: ReadonlyArray<PlacementBox>): PlacementBox => {
  const first = rects[0];
  if (first === undefined) {
    return [0, 0, 0, 0];
  }
  const normalized = normalizeRect(first);
  let x0 = normalized[0];
  let y0 = normalized[1];
  let x1 = normalized[2];
  let y1 = normalized[3];
  for (let i = 1; i < rects.length; i += 1) {
    const current = rects[i];
    if (current === undefined) {
      continue;
    }
    const box = normalizeRect(current);
    x0 = Math.min(x0, box[0]);
    y0 = Math.min(y0, box[1]);
    x1 = Math.max(x1, box[2]);
    y1 = Math.max(y1, box[3]);
  }
  return [x0, y0, x1, y1];
};

const scanLine = (
  text: string,
  kinds: ReadonlyArray<PiiKind>,
  allowSet: ReadonlySet<string>,
  includeBareCpf: boolean,
) =>
  resolveOverlaps(
    kinds.flatMap((kind) => detectCandidatesForKind(kind, text, allowSet, includeBareCpf)),
  );

const scanIndexedPageWords = (
  pageIndex: number,
  page: PlacementPage | undefined,
  words: ReadonlyArray<IndexedWord>,
  enabledKinds: ReadonlyArray<PiiKind>,
  allowSet: ReadonlySet<string>,
  paddingPt: number,
  includeBareCpf: boolean,
): ReadonlyArray<PiiFinding> => {
  const lines = groupWordsIntoLines(words);
  const findings: Array<PiiFinding> = [];
  for (const lineWords of lines) {
    const { text: lineText, segments } = buildLineText(lineWords);
    const winners = scanLine(lineText, enabledKinds, allowSet, includeBareCpf);
    for (const winner of winners) {
      const covered = segments.filter(
        (segment) => segment.start < winner.end && winner.start < segment.end,
      );
      if (covered.length === 0) {
        continue;
      }
      const isPartial = covered.some(
        (segment) => winner.start > segment.start || winner.end < segment.end,
      );
      const rawRect: PlacementBox =
        page !== undefined && isPartial
          ? fromVisible(
              effectivePage(page),
              unionVisibleRects(
                covered.map((segment) =>
                  segmentSliceVisibleRect(segment, winner.start, winner.end),
                ),
              ),
            )
          : unionPdfRects(covered.map((segment) => segment.word.rect));
      const minWordConfidence = covered.reduce(
        (min, segment) => Math.min(min, segment.word.confidence),
        1,
      );
      findings.push({
        kind: winner.kind,
        pageIndex,
        rect: padRect(rawRect, paddingPt, page),
        maskedPreview: winner.maskedPreview,
        confidence: Math.min(winner.confidence, minWordConfidence),
        wordIndexes: covered
          .map((segment) => segment.word.wordIndex)
          .sort((left, right) => left - right),
      });
    }
  }
  return findings;
};

const resolveScanConfig = (options: PiiScanOptions | undefined) => {
  const enabledKinds = options?.kinds !== undefined ? [...new Set(options.kinds)] : allKinds;
  const allowSet = new Set<string>();
  for (const entry of options?.allowDigits ?? []) {
    const digits = onlyDigits(entry);
    if (digits.length > 0) {
      allowSet.add(digits);
    }
    const alnum = stripDocumentSeparators(entry).toUpperCase();
    if (/^[0-9A-Z]+$/.test(alnum) && alnum.length > 0) {
      allowSet.add(alnum);
    }
  }
  const paddingPt = options?.paddingPt ?? defaultPaddingPt;
  const includeBareCpf = options?.includeBareCpf === true;
  return { enabledKinds, allowSet, paddingPt, includeBareCpf };
};

export const scanTextForPii = (
  text: string,
  options?: PiiScanOptions,
): ReadonlyArray<TextPiiFinding> => {
  const { enabledKinds, allowSet, includeBareCpf } = resolveScanConfig(options);
  const findings: Array<TextPiiFinding> = [];
  for (const line of text.matchAll(/[^\r\n]+/g)) {
    for (const finding of scanLine(line[0], enabledKinds, allowSet, includeBareCpf)) {
      findings.push({
        ...finding,
        start: line.index + finding.start,
        end: line.index + finding.end,
      });
    }
  }
  return findings;
};

export const scanPlacementContextForPii = (
  context: PlacementContext,
  options?: PiiScanOptions,
): ReadonlyArray<PiiFinding> => {
  const { enabledKinds, allowSet, paddingPt, includeBareCpf } = resolveScanConfig(options);
  if (enabledKinds.length === 0 || context.text.length === 0) {
    return [];
  }
  const pageByIndex = new Map(context.pages.map((page) => [page.pageIndex, page]));
  const wordsByPage = new Map<number, Array<IndexedWord>>();
  for (let i = 0; i < context.text.length; i += 1) {
    const item = context.text[i];
    if (item === undefined || item.text.trim().length === 0) {
      continue;
    }
    const page = pageByIndex.get(item.page);
    const normalized = normalizeRect(item.rect);
    const visible: VisibleRect =
      page !== undefined
        ? toVisible(effectivePage(page), normalized)
        : [normalized[0], -normalized[3], normalized[2], -normalized[1]];
    const bucket = wordsByPage.get(item.page);
    const indexed: IndexedWord = {
      wordIndex: i,
      text: item.text,
      rect: normalized,
      visible,
      confidence: 1,
    };
    if (bucket !== undefined) {
      bucket.push(indexed);
    } else {
      wordsByPage.set(item.page, [indexed]);
    }
  }
  const pageIndexes = [...wordsByPage.keys()].sort((left, right) => left - right);
  const findings: Array<PiiFinding> = [];
  for (const pageIndex of pageIndexes) {
    const words = wordsByPage.get(pageIndex);
    if (words === undefined) {
      continue;
    }
    findings.push(
      ...scanIndexedPageWords(
        pageIndex,
        pageByIndex.get(pageIndex),
        words,
        enabledKinds,
        allowSet,
        paddingPt,
        includeBareCpf,
      ),
    );
  }
  return findings;
};

export const scanOcrPagesForPii = (
  pages: ReadonlyArray<PlacementPage>,
  ocrPages: ReadonlyArray<OcrPageResult>,
  options?: PiiScanOptions,
): ReadonlyArray<PiiFinding> => {
  const { enabledKinds, allowSet, paddingPt, includeBareCpf } = resolveScanConfig(options);
  if (enabledKinds.length === 0 || ocrPages.length === 0) {
    return [];
  }
  const pageByIndex = new Map(pages.map((page) => [page.pageIndex, page]));
  const sortedOcrPages = [...ocrPages].sort((left, right) => left.pageIndex - right.pageIndex);
  const findings: Array<PiiFinding> = [];
  for (const ocrPage of sortedOcrPages) {
    const page = pageByIndex.get(ocrPage.pageIndex);
    if (page === undefined) {
      continue;
    }
    const resolved = effectivePage(page);
    const indexedWords: Array<IndexedWord> = [];
    for (let i = 0; i < ocrPage.words.length; i += 1) {
      const word = ocrPage.words[i];
      if (word === undefined || word.text.trim().length === 0) {
        continue;
      }
      const rect = normalizeRect(normalizedBoxToPdfRect(resolved, word.box, ocrPage.orientation));
      indexedWords.push({
        wordIndex: i,
        text: word.text,
        rect,
        visible: toVisible(resolved, rect),
        confidence: word.confidence,
      });
    }
    findings.push(
      ...scanIndexedPageWords(
        ocrPage.pageIndex,
        resolved,
        indexedWords,
        enabledKinds,
        allowSet,
        paddingPt,
        includeBareCpf,
      ),
    );
  }
  return findings;
};

export const toPageRedactions = (
  findings: ReadonlyArray<PiiFinding>,
): ReadonlyArray<PiiPageRedaction> => {
  const byPage = new Map<number, Array<PlacementBox>>();
  for (const finding of findings) {
    const bucket = byPage.get(finding.pageIndex);
    if (bucket !== undefined) {
      bucket.push(finding.rect);
    } else {
      byPage.set(finding.pageIndex, [finding.rect]);
    }
  }
  return [...byPage.keys()]
    .sort((left, right) => left - right)
    .flatMap((pageIndex) => {
      const rects = byPage.get(pageIndex);
      return rects !== undefined && rects.length > 0 ? [{ pageIndex, rects }] : [];
    });
};
