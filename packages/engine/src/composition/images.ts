import { detectPhotoFormat } from "./config.js";
import { Cursor } from "../cursor.js";
import type { PhotoFormat } from "./config.js";

const swapsOrientation = (orientation: number | undefined): boolean =>
  orientation !== undefined && orientation >= 5 && orientation <= 8;

const readTiffOrientation = (
  bytes: Uint8Array,
  start: number,
  length: number,
): number | undefined => {
  const end = start + length;
  if (start < 0 || end > bytes.byteLength || length < 8) return undefined;
  const tiff =
    length >= 14 &&
    bytes[start] === 0x45 &&
    bytes[start + 1] === 0x78 &&
    bytes[start + 2] === 0x69 &&
    bytes[start + 3] === 0x66 &&
    bytes[start + 4] === 0x00 &&
    bytes[start + 5] === 0x00
      ? start + 6
      : start;
  if (tiff + 8 > end) return undefined;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const little = view.getUint16(tiff, false) === 0x4949;
  const big = view.getUint16(tiff, false) === 0x4d4d;
  if (!little && !big) return undefined;
  if (view.getUint16(tiff + 2, little) !== 42) return undefined;
  const ifdOffset = view.getUint32(tiff + 4, little);
  const ifd = tiff + ifdOffset;
  if (ifd + 2 > end) return undefined;
  const count = Math.min(view.getUint16(ifd, little), Math.floor((end - ifd - 2) / 12));
  const entry = Array.from({ length: count }, (_, index) => ifd + 2 + index * 12).find(
    (at) => view.getUint16(at, little) === 0x0112,
  );
  if (entry === undefined) return undefined;
  const fieldType = view.getUint16(entry + 2, little);
  const valueCount = view.getUint32(entry + 4, little);
  return fieldType !== 3 || valueCount === 0 ? undefined : view.getUint16(entry + 8, little);
};

type PngChunk = { readonly name: string; readonly start: number; readonly length: number };

function* pngChunks(bytes: Uint8Array): Generator<PngChunk> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const cursor = new Cursor(8);
  while (cursor.position + 12 <= bytes.byteLength) {
    const start = cursor.position + 8;
    const length = view.getUint32(start - 8, false);
    if (start + length + 4 > bytes.byteLength) return;
    const name = String.fromCharCode(...bytes.subarray(start - 4, start));
    yield { name, start, length };
    if (name === "IEND") return;
    cursor.moveTo(start + length + 4);
  }
}

const readPngExifOrientation = (bytes: Uint8Array): number | undefined => {
  for (const { name, start, length } of pngChunks(bytes))
    if (name === "eXIf") return readTiffOrientation(bytes, start, length);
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

type JpegSegment = { readonly marker: number; readonly offset: number; readonly length: number };

function* jpegSegments(bytes: Uint8Array): Generator<JpegSegment> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const cursor = new Cursor(2);
  while (cursor.position < bytes.byteLength) {
    if (bytes[cursor.position] !== 0xff) {
      cursor.advance();
      continue;
    }
    while (cursor.position < bytes.byteLength && bytes[cursor.position] === 0xff) cursor.advance();
    const marker = bytes[cursor.position];
    if (marker === undefined) return;
    cursor.advance();
    if (marker === 0xd9 || marker === 0xda) return;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
    const offset = cursor.position;
    if (offset + 2 > bytes.byteLength) return;
    const length = view.getUint16(offset, false);
    if (length < 2 || offset + length > bytes.byteLength) return;
    yield { marker, offset, length };
    cursor.advance(length);
  }
}

const jpegExif = (bytes: Uint8Array, { marker, offset, length }: JpegSegment) =>
  marker === 0xe1 &&
  length >= 8 &&
  bytes[offset + 2] === 0x45 &&
  bytes[offset + 3] === 0x78 &&
  bytes[offset + 4] === 0x69 &&
  bytes[offset + 5] === 0x66 &&
  bytes[offset + 6] === 0x00 &&
  bytes[offset + 7] === 0x00;

const readJpegDimensions = (bytes: Uint8Array): readonly [number, number] | undefined => {
  if (bytes.byteLength < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return undefined;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const exif: Array<JpegSegment> = [];
  for (const segment of jpegSegments(bytes)) {
    const { marker, offset, length } = segment;
    if (exif.length === 0 && jpegExif(bytes, segment)) exif.push(segment);
    if (!isSofMarker(marker) || length < 7) continue;
    const height = view.getUint16(offset + 3, false);
    const width = view.getUint16(offset + 5, false);
    if (width <= 0 || height <= 0) return undefined;
    const swapped = exif.some((found) =>
      swapsOrientation(readTiffOrientation(bytes, found.offset + 8, found.length - 8)),
    );
    return swapped ? [height, width] : [width, height];
  }
  return undefined;
};

const readWebpExifOrientation = (bytes: Uint8Array): number | undefined => {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const cursor = new Cursor(12);
  while (cursor.position + 8 <= bytes.byteLength) {
    const offset = cursor.position;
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
    cursor.moveTo(dataStart + length + (length & 1));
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
  const stored = ((): readonly [number, number] | undefined => {
    if (c0 === 0x56 && c1 === 0x50 && c2 === 0x38 && c3 === 0x20) {
      const width = view.getUint16(26, true) & 0x3fff;
      const height = view.getUint16(28, true) & 0x3fff;
      return width > 0 && height > 0 ? [width, height] : undefined;
    }
    if (c0 === 0x56 && c1 === 0x50 && c2 === 0x38 && c3 === 0x4c && bytes[20] === 0x2f) {
      const bits = view.getUint32(21, true);
      return [(bits & 0x3fff) + 1, ((bits >> 14) & 0x3fff) + 1];
    }
    if (c0 === 0x56 && c1 === 0x50 && c2 === 0x38 && c3 === 0x58) {
      const w0 = bytes[24] ?? 0;
      const w1 = bytes[25] ?? 0;
      const w2 = bytes[26] ?? 0;
      const h0 = bytes[27] ?? 0;
      const h1 = bytes[28] ?? 0;
      const h2 = bytes[29] ?? 0;
      return [(w0 | (w1 << 8) | (w2 << 16)) + 1, (h0 | (h1 << 8) | (h2 << 16)) + 1];
    }
    return undefined;
  })();
  if (stored === undefined) return undefined;
  const [width, height] = stored;
  return swapsOrientation(readWebpExifOrientation(bytes)) ? [height, width] : [width, height];
};

export type ImageDimensions = {
  readonly width: number;
  readonly height: number;
  readonly format: PhotoFormat;
};

export const readImageDimensions = (bytes: Uint8Array): ImageDimensions | undefined => {
  const format = detectPhotoFormat(bytes);
  const size =
    format === "png"
      ? readPngDimensions(bytes)
      : format === "jpeg"
        ? readJpegDimensions(bytes)
        : format === "webp"
          ? readWebpDimensions(bytes)
          : undefined;
  return format === undefined || size === undefined
    ? undefined
    : { width: size[0], height: size[1], format };
};

const endsChunks = (bytes: Uint8Array): boolean => {
  for (const { name } of pngChunks(bytes)) if (name === "IEND") return true;
  return false;
};

const complete = (format: PhotoFormat, bytes: Uint8Array): boolean => {
  if (format === "jpeg") return true;
  if (format === "png") return endsChunks(bytes);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return view.getUint32(4, true) + 8 <= bytes.byteLength;
};

export const readableImage = (bytes: Uint8Array): boolean => {
  const image = readImageDimensions(bytes);
  return image !== undefined && complete(image.format, bytes);
};
