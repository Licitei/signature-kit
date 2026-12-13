import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { pdfCoreFileLayer } from "@signature-kit/engine/wasm/file";
import { Effect, Layer } from "effect";
import { expect } from "vitest";
import { createPages } from "../../../tooling/testing/fixtures/local/pdf.js";
import {
  Documents,
  PdfEngine,
  localRuntimeLayer,
  pdfEngineLayer,
  webCryptoLayer,
} from "../src/engine.js";
import { codecsTestLayer } from "./fixtures/codecs.js";

const coreLayer = pdfCoreFileLayer.pipe(Layer.provide(NodeServices.layer));
const runtimeLayer = pdfEngineLayer.pipe(
  Layer.provide(
    localRuntimeLayer().pipe(
      Layer.provideMerge(Layer.mergeAll(webCryptoLayer, codecsTestLayer, coreLayer)),
    ),
  ),
  Layer.provideMerge(coreLayer),
);

const crc32Table = Array.from({ length: 256 }, (_, index) => {
  let value = index;
  for (let bit = 0; bit < 8; bit += 1) {
    value = (value & 1) !== 0 ? 0xedb8_8320 ^ (value >>> 1) : value >>> 1;
  }
  return value >>> 0;
});

const crc32 = (bytes: Uint8Array): number => {
  let crc = 0xffff_ffff;
  for (const byte of bytes) {
    crc = (crc32Table[(crc ^ byte) & 0xff] ?? 0) ^ (crc >>> 8);
  }
  return (crc ^ 0xffff_ffff) >>> 0;
};

const rawStoredZip = (rawName: string, data: Uint8Array): Uint8Array => {
  const nameBytes = new TextEncoder().encode(rawName);
  const checksum = crc32(data);
  const lfhSize = 30 + nameBytes.byteLength;
  const cdOffset = lfhSize + data.byteLength;
  const cdSize = 46 + nameBytes.byteLength;
  const out = new Uint8Array(cdOffset + cdSize + 22);
  const view = new DataView(out.buffer);

  view.setUint32(0, 0x0403_4b50, true);
  view.setUint16(4, 20, true);
  view.setUint16(6, 1 << 11, true);
  view.setUint16(8, 0, true);
  view.setUint16(10, 0, true);
  view.setUint16(12, 0x0021, true);
  view.setUint32(14, checksum, true);
  view.setUint32(18, data.byteLength, true);
  view.setUint32(22, data.byteLength, true);
  view.setUint16(26, nameBytes.byteLength, true);
  view.setUint16(28, 0, true);
  out.set(nameBytes, 30);
  out.set(data, lfhSize);

  view.setUint32(cdOffset, 0x0201_4b50, true);
  view.setUint16(cdOffset + 4, 0x0314, true);
  view.setUint16(cdOffset + 6, 20, true);
  view.setUint16(cdOffset + 8, 1 << 11, true);
  view.setUint16(cdOffset + 10, 0, true);
  view.setUint16(cdOffset + 12, 0, true);
  view.setUint16(cdOffset + 14, 0x0021, true);
  view.setUint32(cdOffset + 16, checksum, true);
  view.setUint32(cdOffset + 20, data.byteLength, true);
  view.setUint32(cdOffset + 24, data.byteLength, true);
  view.setUint16(cdOffset + 28, nameBytes.byteLength, true);
  view.setUint16(cdOffset + 30, 0, true);
  view.setUint16(cdOffset + 32, 0, true);
  view.setUint16(cdOffset + 34, 0, true);
  view.setUint16(cdOffset + 36, 0, true);
  view.setUint32(cdOffset + 38, 0x81a4_0000, true);
  view.setUint32(cdOffset + 42, 0, true);
  out.set(nameBytes, cdOffset + 46);

  const eocdOffset = cdOffset + cdSize;
  view.setUint32(eocdOffset, 0x0605_4b50, true);
  view.setUint16(eocdOffset + 4, 0, true);
  view.setUint16(eocdOffset + 6, 0, true);
  view.setUint16(eocdOffset + 8, 1, true);
  view.setUint16(eocdOffset + 10, 1, true);
  view.setUint32(eocdOffset + 12, cdSize, true);
  view.setUint32(eocdOffset + 16, cdOffset, true);
  view.setUint16(eocdOffset + 20, 0, true);
  return out;
};

it.effect("exports a 50-PDF batch directly from resident Documents handles and round-trips", () =>
  Effect.gen(function* () {
    const documents = yield* Documents;
    const pdf = yield* PdfEngine;
    const sources = Array.from({ length: 50 }, (_, index) => {
      const base = createPages(1 + (index % 3));
      const tag = new TextEncoder().encode(`\n% doc-${String(index + 1).padStart(2, "0")}\n`);
      const combined = new Uint8Array(base.byteLength + tag.byteLength);
      combined.set(base, 0);
      combined.set(tag, base.byteLength);
      return {
        name: `lote/documento-${String(index + 1).padStart(2, "0")}.pdf`,
        bytes: combined,
      };
    });
    const revisions = yield* Effect.forEach(sources, ({ bytes }) => documents.open(bytes));
    const entries = revisions.map((revision, index) => ({
      handle: revision.handle,
      name: sources[index]?.name ?? "fallback.pdf",
    }));

    const zipBytes = yield* documents.exportZip(entries, { timestamp: 1_776_000_000 });
    const zipBytesRepeat = yield* documents.exportZip(entries, { timestamp: 1_776_000_000 });
    expect(zipBytes).toEqual(zipBytesRepeat);

    const extracted = yield* pdf.extractZip(zipBytes);
    expect(extracted).toHaveLength(50);
    for (let index = 0; index < 50; index += 1) {
      const entry = extracted[index];
      const expected = sources[index];
      expect(entry?.name).toBe(expected?.name);
      expect(entry?.method).toBe("store");
      expect(entry?.uncompressedSize).toBe(expected?.bytes.byteLength);
      expect(entry?.bytes).toEqual(expected?.bytes);
    }
  }).pipe(Effect.provide(runtimeLayer)),
);

it.effect("deduplicates colliding names, preserves Portuguese UTF-8, and handles compression", () =>
  Effect.gen(function* () {
    const documents = yield* Documents;
    const pdf = yield* PdfEngine;
    const pdfA = createPages(1);
    const pdfB = createPages(2);
    const repetitive = new TextEncoder().encode(
      "Declaração de Habilitação — repetição ".repeat(200),
    );

    const revA = yield* documents.open(pdfA);
    const revB = yield* documents.open(pdfB);
    const revText = yield* documents.open(repetitive);

    const zipBytes = yield* documents.exportZip([
      { handle: revA.handle, name: "Declaração.pdf" },
      { handle: revB.handle, name: "Declaração.pdf" },
      { handle: revA.handle, name: "Declaração.pdf" },
      { handle: revText.handle, name: "ação/relatório_2026.txt", compression: "deflate" },
      { handle: revText.handle, name: "sem-compressão.txt", compression: "store" },
    ]);

    const extracted = yield* pdf.extractZip(zipBytes);
    expect(extracted.map(({ name }) => name)).toEqual([
      "Declaração.pdf",
      "Declaração (2).pdf",
      "Declaração (3).pdf",
      "ação/relatório_2026.txt",
      "sem-compressão.txt",
    ]);
    expect(extracted[0]?.method).toBe("store");
    expect(extracted[0]?.bytes).toEqual(pdfA);
    expect(extracted[1]?.bytes).toEqual(pdfB);
    expect(extracted[3]?.method).toBe("deflate");
    expect(extracted[3]?.bytes).toEqual(repetitive);
    expect(extracted[4]?.method).toBe("store");
    expect(extracted[4]?.bytes).toEqual(repetitive);

    yield* documents.release(revA.handle);
    const missing = yield* Effect.flip(
      documents.exportZip([{ handle: revA.handle, name: "missing.pdf" }]),
    );
    expect(missing).toMatchObject({ code: "unknownHandle" });
  }).pipe(Effect.provide(runtimeLayer)),
);

it.effect("rejects zip-slip paths, zip-bombs, limits, and CRC mismatches with typed zipCode", () =>
  Effect.gen(function* () {
    const documents = yield* Documents;
    const pdf = yield* PdfEngine;

    const slipArchive = rawStoredZip("../etc/passwd", new TextEncoder().encode("root:x:0:0"));
    const slipFailure = yield* Effect.flip(pdf.extractZip(slipArchive));
    expect(slipFailure).toMatchObject({
      code: "zipExtractFailed",
      zipCode: "zip.UNSAFE_PATH",
    });

    const payload = new Uint8Array(128 * 1024).fill(65);
    const rev = yield* documents.open(payload);
    const bombArchive = yield* documents.exportZip([
      { handle: rev.handle, name: "bomb.txt", compression: "deflate" },
    ]);

    const ratioFailure = yield* Effect.flip(
      pdf.extractZip(bombArchive, {
        maxCompressionRatio: 5,
        compressionRatioThresholdBytes: 1024,
      }),
    );
    expect(ratioFailure).toMatchObject({
      code: "zipExtractFailed",
      zipCode: "zip.COMPRESSION_RATIO_EXCEEDED",
    });

    const totalLimitFailure = yield* Effect.flip(
      pdf.extractZip(bombArchive, {
        maxTotalUncompressedBytes: 1024,
        maxCompressionRatio: null,
      }),
    );
    expect(totalLimitFailure).toMatchObject({
      code: "zipExtractFailed",
      zipCode: "zip.LIMIT_EXCEEDED",
    });

    const entriesLimitFailure = yield* Effect.flip(pdf.extractZip(bombArchive, { maxEntries: 0 }));
    expect(entriesLimitFailure).toMatchObject({
      code: "zipExtractFailed",
      zipCode: "zip.LIMIT_EXCEEDED",
    });

    const storedValid = rawStoredZip("integrity.txt", new TextEncoder().encode("hello world"));
    const corrupted = new Uint8Array(storedValid);
    const dataOffset = 30 + "integrity.txt".length;
    corrupted[dataOffset] = (corrupted[dataOffset] ?? 0) ^ 0xff;
    const crcFailure = yield* Effect.flip(pdf.extractZip(corrupted));
    expect(crcFailure).toMatchObject({
      code: "zipExtractFailed",
      zipCode: "zip.CRC_MISMATCH",
    });
  }).pipe(Effect.provide(runtimeLayer)),
);
