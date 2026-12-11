import { Effect, Match, Schema, SchemaIssue } from "effect";
import { compose, Document, Page, Photo, photoSource } from "./compose.js";
import { ComposeError } from "./composition/config.js";
import { ComposeMetadata } from "./composition/schemas.js";
import type { ComposePage } from "./composition/schemas.js";

const A4_SHORT = 595.2756;
const A4_LONG = 841.8898;
const LETTER_SHORT = 612;
const LETTER_LONG = 792;
const MAX_PAGE_SIDE = 14_400;

export const ImagePageSize = Schema.Literals(["a4", "letter", "auto"]);
export type ImagePageSize = typeof ImagePageSize.Type;

export const ImageOrientation = Schema.Literals(["auto", "portrait", "landscape"]);
export type ImageOrientation = typeof ImageOrientation.Type;

export const ImageFit = Schema.Literals(["contain", "cover"]);
export type ImageFit = typeof ImageFit.Type;

export const ImagesToPdfInputSchema = Schema.Array(Schema.Uint8Array).check(
  Schema.isMinLength(1),
  Schema.isMaxLength(64),
);
export type ImagesToPdfInput = typeof ImagesToPdfInputSchema.Type;

export const ImagesToPdfOptionsSchema = Schema.Struct({
  pageSize: Schema.optional(ImagePageSize),
  orientation: Schema.optional(ImageOrientation),
  margin: Schema.optional(Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 360 }))),
  fit: Schema.optional(ImageFit),
  dpi: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 36, maximum: 1200 }))),
  quality: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 }))),
  metadata: Schema.optional(ComposeMetadata),
});
export type ImagesToPdfOptions = typeof ImagesToPdfOptionsSchema.Type;

const formatIssue = (issue: SchemaIssue.Issue) => SchemaIssue.makeFormatterDefault()(issue);

const swapsOrientation = (orientation: number | undefined): boolean =>
  orientation !== undefined && orientation >= 5 && orientation <= 8;

const readTiffOrientation = (
  bytes: Uint8Array,
  start: number,
  length: number,
): number | undefined => {
  const end = start + length;
  if (start < 0 || end > bytes.byteLength || length < 8) return undefined;
  let tiff = start;
  if (
    length >= 14 &&
    bytes[start] === 0x45 &&
    bytes[start + 1] === 0x78 &&
    bytes[start + 2] === 0x69 &&
    bytes[start + 3] === 0x66 &&
    bytes[start + 4] === 0x00 &&
    bytes[start + 5] === 0x00
  ) {
    tiff = start + 6;
  }
  if (tiff + 8 > end) return undefined;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const little = view.getUint16(tiff, false) === 0x4949;
  const big = view.getUint16(tiff, false) === 0x4d4d;
  if (!little && !big) return undefined;
  if (view.getUint16(tiff + 2, little) !== 42) return undefined;
  const ifdOffset = view.getUint32(tiff + 4, little);
  const ifd = tiff + ifdOffset;
  if (ifd + 2 > end) return undefined;
  const count = view.getUint16(ifd, little);
  for (let index = 0; index < count; index++) {
    const entry = ifd + 2 + index * 12;
    if (entry + 12 > end) break;
    if (view.getUint16(entry, little) === 0x0112) {
      const fieldType = view.getUint16(entry + 2, little);
      const valueCount = view.getUint32(entry + 4, little);
      if (fieldType !== 3 || valueCount === 0) return undefined;
      return view.getUint16(entry + 8, little);
    }
  }
  return undefined;
};

const readPngExifOrientation = (bytes: Uint8Array): number | undefined => {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 8;
  while (offset + 12 <= bytes.byteLength) {
    const length = view.getUint32(offset, false);
    const dataStart = offset + 8;
    const next = dataStart + length + 4;
    if (next > bytes.byteLength) break;
    const t0 = bytes[offset + 4];
    const t1 = bytes[offset + 5];
    const t2 = bytes[offset + 6];
    const t3 = bytes[offset + 7];
    if (t0 === 0x65 && t1 === 0x58 && t2 === 0x49 && t3 === 0x66) {
      return readTiffOrientation(bytes, dataStart, length);
    }
    if (t0 === 0x49 && t1 === 0x45 && t2 === 0x4e && t3 === 0x44) break;
    offset = next;
  }
  return undefined;
};

const readPngDimensions = (bytes: Uint8Array): readonly [number, number] | undefined => {
  if (bytes.byteLength < 24) return undefined;
  if (bytes[12] !== 0x49 || bytes[13] !== 0x48 || bytes[14] !== 0x44 || bytes[15] !== 0x52) {
    return undefined;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const width = view.getUint32(16, false);
  const height = view.getUint32(20, false);
  if (width <= 0 || height <= 0) return undefined;
  return swapsOrientation(readPngExifOrientation(bytes)) ? [height, width] : [width, height];
};

const isSofMarker = (marker: number): boolean =>
  (marker >= 0xc0 && marker <= 0xc3) ||
  (marker >= 0xc5 && marker <= 0xc7) ||
  (marker >= 0xc9 && marker <= 0xcb) ||
  (marker >= 0xcd && marker <= 0xcf);

const readJpegDimensions = (bytes: Uint8Array): readonly [number, number] | undefined => {
  if (bytes.byteLength < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return undefined;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 2;
  let foundExif = false;
  let swapped = false;
  while (offset < bytes.byteLength) {
    if (bytes[offset] !== 0xff) {
      offset++;
      continue;
    }
    while (offset < bytes.byteLength && bytes[offset] === 0xff) offset++;
    if (offset >= bytes.byteLength) break;
    const marker = bytes[offset];
    if (marker === undefined) break;
    offset++;
    if (marker === 0xd9 || marker === 0xda) break;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
    if (offset + 2 > bytes.byteLength) break;
    const segmentLength = view.getUint16(offset, false);
    if (segmentLength < 2 || offset + segmentLength > bytes.byteLength) break;
    if (marker === 0xe1 && !foundExif && segmentLength >= 8) {
      const headerStart = offset + 2;
      if (
        bytes[headerStart] === 0x45 &&
        bytes[headerStart + 1] === 0x78 &&
        bytes[headerStart + 2] === 0x69 &&
        bytes[headerStart + 3] === 0x66 &&
        bytes[headerStart + 4] === 0x00 &&
        bytes[headerStart + 5] === 0x00
      ) {
        foundExif = true;
        swapped = swapsOrientation(readTiffOrientation(bytes, headerStart + 6, segmentLength - 8));
      }
    }
    if (isSofMarker(marker) && segmentLength >= 7) {
      const height = view.getUint16(offset + 3, false);
      const width = view.getUint16(offset + 5, false);
      if (width > 0 && height > 0) {
        return swapped ? [height, width] : [width, height];
      }
      return undefined;
    }
    offset += segmentLength;
  }
  return undefined;
};

const readWebpExifOrientation = (bytes: Uint8Array): number | undefined => {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 12;
  while (offset + 8 <= bytes.byteLength) {
    const length = view.getUint32(offset + 4, true);
    const dataStart = offset + 8;
    if (dataStart + length > bytes.byteLength) break;
    if (
      bytes[offset] === 0x45 &&
      bytes[offset + 1] === 0x58 &&
      bytes[offset + 2] === 0x49 &&
      bytes[offset + 3] === 0x46
    ) {
      return readTiffOrientation(bytes, dataStart, length);
    }
    offset = dataStart + length + (length & 1);
  }
  return undefined;
};

const readWebpDimensions = (bytes: Uint8Array): readonly [number, number] | undefined => {
  if (bytes.byteLength < 30) return undefined;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const c0 = bytes[12];
  const c1 = bytes[13];
  const c2 = bytes[14];
  const c3 = bytes[15];
  let stored: readonly [number, number] | undefined;
  if (c0 === 0x56 && c1 === 0x50 && c2 === 0x38 && c3 === 0x20) {
    const width = view.getUint16(26, true) & 0x3fff;
    const height = view.getUint16(28, true) & 0x3fff;
    stored = width > 0 && height > 0 ? [width, height] : undefined;
  } else if (c0 === 0x56 && c1 === 0x50 && c2 === 0x38 && c3 === 0x4c && bytes[20] === 0x2f) {
    const bits = view.getUint32(21, true);
    const width = (bits & 0x3fff) + 1;
    const height = ((bits >> 14) & 0x3fff) + 1;
    stored = [width, height];
  } else if (c0 === 0x56 && c1 === 0x50 && c2 === 0x38 && c3 === 0x58) {
    const w0 = bytes[24] ?? 0;
    const w1 = bytes[25] ?? 0;
    const w2 = bytes[26] ?? 0;
    const h0 = bytes[27] ?? 0;
    const h1 = bytes[28] ?? 0;
    const h2 = bytes[29] ?? 0;
    const width = (w0 | (w1 << 8) | (w2 << 16)) + 1;
    const height = (h0 | (h1 << 8) | (h2 << 16)) + 1;
    stored = [width, height];
  }
  if (stored === undefined) return undefined;
  const [width, height] = stored;
  return swapsOrientation(readWebpExifOrientation(bytes)) ? [height, width] : [width, height];
};

const orientFixed = (
  shortSide: number,
  longSide: number,
  orientation: ImageOrientation,
  imageWidth: number,
  imageHeight: number,
): readonly [number, number] =>
  Match.value(orientation).pipe(
    Match.when("portrait", (): readonly [number, number] => [shortSide, longSide]),
    Match.when("landscape", (): readonly [number, number] => [longSide, shortSide]),
    Match.when("auto", (): readonly [number, number] =>
      imageWidth > imageHeight ? [longSide, shortSide] : [shortSide, longSide],
    ),
    Match.exhaustive,
  );

const resolvePageSize = (
  pageSize: ImagePageSize,
  orientation: ImageOrientation,
  margin: number,
  imageWidth: number,
  imageHeight: number,
  dpi: number,
): readonly [number, number] =>
  Match.value(pageSize).pipe(
    Match.when("a4", () => orientFixed(A4_SHORT, A4_LONG, orientation, imageWidth, imageHeight)),
    Match.when("letter", () =>
      orientFixed(LETTER_SHORT, LETTER_LONG, orientation, imageWidth, imageHeight),
    ),
    Match.when("auto", (): readonly [number, number] => {
      const pointsWidth = (imageWidth * 72) / dpi;
      const pointsHeight = (imageHeight * 72) / dpi;
      const maxContent = MAX_PAGE_SIDE - margin * 2;
      const largest = Math.max(pointsWidth, pointsHeight);
      const scale = largest > maxContent ? maxContent / largest : 1;
      const width = pointsWidth * scale + margin * 2;
      const height = pointsHeight * scale + margin * 2;
      return Match.value(orientation).pipe(
        Match.when("auto", (): readonly [number, number] => [width, height]),
        Match.when("portrait", (): readonly [number, number] =>
          width > height ? [height, width] : [width, height],
        ),
        Match.when("landscape", (): readonly [number, number] =>
          width < height ? [height, width] : [width, height],
        ),
        Match.exhaustive,
      );
    }),
    Match.exhaustive,
  );

export const imagesToPdf = Effect.fn("imagesToPdf")(function* (
  images: ImagesToPdfInput,
  options: ImagesToPdfOptions = {},
) {
  const validatedImages = yield* Schema.decodeUnknownEffect(ImagesToPdfInputSchema)(images).pipe(
    Effect.mapError(
      ({ issue }) => new ComposeError({ code: "invalidDocument", reason: formatIssue(issue) }),
    ),
  );
  const settings = yield* Schema.decodeUnknownEffect(ImagesToPdfOptionsSchema, {
    onExcessProperty: "error",
  })(options).pipe(
    Effect.mapError(
      ({ issue }) => new ComposeError({ code: "invalidDocument", reason: formatIssue(issue) }),
    ),
  );
  const pageSize = settings.pageSize ?? "a4";
  const orientation = settings.orientation ?? "auto";
  const margin = settings.margin ?? (pageSize === "auto" ? 0 : 24);
  const fit = settings.fit ?? "contain";
  const dpi = settings.dpi ?? 200;
  const quality = settings.quality ?? 85;
  const pages: ComposePage[] = [];
  for (const bytes of validatedImages) {
    const source = yield* photoSource(bytes);
    const dimensions = Match.value(source.format).pipe(
      Match.when("png", () => readPngDimensions(bytes)),
      Match.when("jpeg", () => readJpegDimensions(bytes)),
      Match.when("webp", () => readWebpDimensions(bytes)),
      Match.exhaustive,
    );
    if (dimensions === undefined) {
      return yield* new ComposeError({
        code: "unsupportedImage",
        reason: "Could not read image dimensions from header",
      });
    }
    const [imageWidth, imageHeight] = dimensions;
    const [pageWidth, pageHeight] = resolvePageSize(
      pageSize,
      orientation,
      margin,
      imageWidth,
      imageHeight,
      dpi,
    );
    const contentWidth = pageWidth - margin * 2;
    const contentHeight = pageHeight - margin * 2;
    if (contentWidth <= 0 || contentHeight <= 0) {
      return yield* new ComposeError({
        code: "invalidDocument",
        reason: "Margin exceeds available page dimensions",
      });
    }
    pages.push(
      Page(
        [
          Photo(
            source,
            {
              fit,
              focus: { x: 0.5, y: 0.5 },
              dpi,
              quality,
            },
            { width: contentWidth, height: contentHeight },
          ),
        ],
        {
          size: [pageWidth, pageHeight],
          margins: margin,
        },
      ),
    );
  }
  return yield* compose(
    Document(...pages),
    settings.metadata === undefined ? {} : { metadata: settings.metadata },
  );
});
