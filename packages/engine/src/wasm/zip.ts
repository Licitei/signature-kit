import { Effect, Schema } from "effect";
import {
  ZipCompressionMethodSchema,
  ZipCompressionModeSchema,
  ZipErrorCodeSchema,
  ZipExtractedEntrySchema,
  ParsersError,
} from "./config.js";
import type { ZipLimits, ZipCreateOptions, ZipCompressionMode } from "./config.js";
import { writeU64 } from "./integers.js";
import { PayloadReader } from "./signing-payload.js";

const utf8Encoder = new TextEncoder();
const CREATE_FLAG_TIMESTAMP = 1;
const CREATE_FLAG_FORCE_ZIP64 = 2;
const ZIP_CREATE_MAGIC = 0x5a43_4450;

const ZIP_CREATE_VERSION = 1;

const ZIP_COMPRESSION_MODES = { auto: 0, store: 1, deflate: 2 } satisfies Record<
  ZipCompressionMode,
  number
>;

const EXTRACT_FLAG_MAX_ENTRIES = 1;
const EXTRACT_FLAG_MAX_ENTRY_BYTES = 2;
const EXTRACT_FLAG_MAX_TOTAL_BYTES = 4;
const EXTRACT_FLAG_MAX_RATIO = 8;
const EXTRACT_FLAG_RATIO_THRESHOLD = 16;
const EXTRACT_FLAG_MAX_PATH_BYTES = 32;
const EXTRACT_FLAG_REJECT_DUPLICATES = 64;
const EXTRACT_FLAG_REJECT_DUPLICATES_VALUE = 128;
const ZIP_EXTRACT_MAGIC = 0x5a58_4450;

const ZIP_EXTRACT_VERSION = 1;

const ZIP_EXTRACT_HEADER_BYTES = 56;

export const ZipCreateInputEntry = Schema.Struct({
  name: Schema.String,
  parts: Schema.Array(Schema.Uint8Array),
  compression: Schema.optional(ZipCompressionModeSchema),
});
export type ZipCreateInputEntry = typeof ZipCreateInputEntry.Type;

export const ZipCreateDataEntry = Schema.Struct({
  name: Schema.String,
  data: Schema.Union([Schema.Uint8Array, Schema.String]),
  compression: ZipCreateInputEntry.fields.compression,
});
export type ZipCreateDataEntry = typeof ZipCreateDataEntry.Type;
export const ZipCreateEntry = Schema.Union([ZipCreateInputEntry, ZipCreateDataEntry]);
export type ZipCreateEntry = typeof ZipCreateEntry.Type;

const isDataEntry = Schema.is(ZipCreateDataEntry);
export const zipParts = (entry: ZipCreateEntry): ZipCreateInputEntry => {
  if (!isDataEntry(entry)) return entry;
  const { data, ...rest } = entry;
  return { ...rest, parts: [typeof data === "string" ? utf8Encoder.encode(data) : data] };
};

export const zipCreateRequest = (
  entries: readonly ZipCreateInputEntry[],
  options: ZipCreateOptions,
) => {
  const prepared = entries.map((entry) => {
    const nameBytes = utf8Encoder.encode(entry.name);
    const dataLength = entry.parts.reduce((sum, part) => sum + part.byteLength, 0);
    return {
      nameBytes,
      dataLength,
      parts: entry.parts,
      compression: entry.compression === undefined ? 3 : ZIP_COMPRESSION_MODES[entry.compression],
    };
  });
  const totalLength = prepared.reduce(
    (sum, item) => sum + 12 + item.nameBytes.byteLength + item.dataLength,
    28,
  );

  return {
    totalLength,
    write: (memoryBytes: Uint8Array) => {
      const view = new DataView(memoryBytes.buffer, memoryBytes.byteOffset, memoryBytes.byteLength);
      const flags =
        (options.timestamp === undefined ? 0 : CREATE_FLAG_TIMESTAMP) |
        (options.forceZip64 === true ? CREATE_FLAG_FORCE_ZIP64 : 0);
      view.setUint32(0, ZIP_CREATE_MAGIC, true);
      view.setUint32(4, ZIP_CREATE_VERSION, true);
      view.setUint32(8, flags, true);
      view.setBigInt64(12, BigInt(options.timestamp ?? 0), true);
      view.setUint32(20, ZIP_COMPRESSION_MODES[options.defaultCompression ?? "auto"], true);
      view.setUint32(24, prepared.length, true);
      let offset = 28;
      for (const item of prepared) {
        view.setUint32(offset, item.compression, true);
        offset += 4;
        view.setUint32(offset, item.nameBytes.byteLength, true);
        offset += 4;
        memoryBytes.set(item.nameBytes, offset);
        offset += item.nameBytes.byteLength;
        view.setUint32(offset, item.dataLength, true);
        offset += 4;
        for (const part of item.parts) {
          memoryBytes.set(part, offset);
          offset += part.byteLength;
        }
      }
    },
  };
};

export const writeZipLimits = (view: DataView, limits: ZipLimits) => {
  const flags =
    (limits.maxEntries === undefined ? 0 : EXTRACT_FLAG_MAX_ENTRIES) |
    (limits.maxEntryUncompressedBytes === undefined ? 0 : EXTRACT_FLAG_MAX_ENTRY_BYTES) |
    (limits.maxTotalUncompressedBytes === undefined ? 0 : EXTRACT_FLAG_MAX_TOTAL_BYTES) |
    (limits.maxCompressionRatio === undefined ? 0 : EXTRACT_FLAG_MAX_RATIO) |
    (limits.compressionRatioThresholdBytes === undefined ? 0 : EXTRACT_FLAG_RATIO_THRESHOLD) |
    (limits.maxPathBytes === undefined ? 0 : EXTRACT_FLAG_MAX_PATH_BYTES) |
    (limits.rejectDuplicateNames === undefined ? 0 : EXTRACT_FLAG_REJECT_DUPLICATES) |
    (limits.rejectDuplicateNames === true ? EXTRACT_FLAG_REJECT_DUPLICATES_VALUE : 0);
  view.setUint32(0, flags, true);
  view.setUint32(4, limits.maxEntries ?? 0, true);
  view.setUint32(8, limits.maxPathBytes ?? 0, true);
  writeU64(view, 12, limits.maxEntryUncompressedBytes ?? 0);
  writeU64(view, 20, limits.maxTotalUncompressedBytes ?? 0);
  writeU64(
    view,
    28,
    limits.maxCompressionRatio === undefined || limits.maxCompressionRatio === null
      ? 0
      : limits.maxCompressionRatio,
  );
  writeU64(view, 36, limits.compressionRatioThresholdBytes ?? 0);
};

export const zipExtractRequest = (zip: Uint8Array, limits: ZipLimits) => ({
  totalLength: ZIP_EXTRACT_HEADER_BYTES + zip.byteLength,
  write: (memoryBytes: Uint8Array) => {
    const view = new DataView(memoryBytes.buffer, memoryBytes.byteOffset, memoryBytes.byteLength);
    view.setUint32(0, ZIP_EXTRACT_MAGIC, true);
    view.setUint32(4, ZIP_EXTRACT_VERSION, true);
    writeZipLimits(new DataView(memoryBytes.buffer, memoryBytes.byteOffset + 8, 44), limits);
    view.setUint32(52, zip.byteLength, true);
    memoryBytes.set(zip, ZIP_EXTRACT_HEADER_BYTES);
  },
});

const decodeZip =
  <A>(
    magic: number,
    version: number,
    schema: Schema.Decoder<A>,
    read: (reader: PayloadReader) => unknown,
  ) =>
  (bytes: Uint8Array) =>
    Effect.gen(function* () {
      const reader = new PayloadReader(bytes);
      if (reader.u32() !== magic || reader.u32() !== version)
        return yield* new ParsersError({ code: "invalidResult" });
      const status = reader.u32();
      if (status === 1) {
        const code = reader.text();
        const reason = reader.text();
        if (!reader.done() || !Schema.is(ZipErrorCodeSchema)(code))
          return yield* new ParsersError({ code: "invalidResult" });
        return yield* new ParsersError({ code, reason });
      }
      if (status !== 0) return yield* new ParsersError({ code: "invalidResult" });
      const result = read(reader);
      if (!reader.done()) return yield* new ParsersError({ code: "invalidResult" });
      return yield* Schema.decodeUnknownEffect(schema)(result).pipe(
        Effect.mapError(() => new ParsersError({ code: "invalidResult" })),
      );
    });

export const decodeZipCreate = decodeZip(
  ZIP_CREATE_MAGIC,
  ZIP_CREATE_VERSION,
  Schema.declare(
    (value): value is Uint8Array<ArrayBuffer> =>
      Schema.is(Schema.Uint8Array)(value) &&
      Schema.is(Schema.instanceOf(ArrayBuffer))(value.buffer),
  ),
  (reader) => reader.raw(reader.u32()).slice(),
);
export const decodeZipExtract = decodeZip(
  ZIP_EXTRACT_MAGIC,
  ZIP_EXTRACT_VERSION,
  Schema.Array(ZipExtractedEntrySchema),
  (reader) =>
    reader.list(24, () => ({
      name: reader.text(),
      method: ZipCompressionMethodSchema.literals[reader.u32()],
      crc32: reader.u32(),
      uncompressedSize: reader.u64(),
      bytes: reader.raw(reader.u32()).slice(),
    })),
);
