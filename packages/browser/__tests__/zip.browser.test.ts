import { Effect, Redacted, Stream } from "effect";
import { commands } from "vitest/browser";
import { expect, it } from "vitest";
import ecpfUrl from "../../../tooling/testing/fixtures/local/ecpf.p12?inline";
import { createPages } from "../../../tooling/testing/fixtures/local/pdf.js";
import { LocalClient, localClientLayer } from "../src/client.js";
import { reviewedSelection } from "./batch-page.js";

const createSigningWorker = () =>
  new Worker(new URL("../src/signing-worker.ts", import.meta.url), { type: "module" });

const createToolsWorker = () =>
  new Worker(new URL("../src/worker.ts", import.meta.url), { type: "module" });

const base64 = (bytes: Uint8Array) =>
  btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(""));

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
  view.setUint16(12, 0x0021, true);
  view.setUint32(14, checksum, true);
  view.setUint32(18, data.byteLength, true);
  view.setUint32(22, data.byteLength, true);
  view.setUint16(26, nameBytes.byteLength, true);
  out.set(nameBytes, 30);
  out.set(data, lfhSize);

  view.setUint32(cdOffset, 0x0201_4b50, true);
  view.setUint16(cdOffset + 4, 0x0314, true);
  view.setUint16(cdOffset + 6, 20, true);
  view.setUint16(cdOffset + 8, 1 << 11, true);
  view.setUint16(cdOffset + 14, 0x0021, true);
  view.setUint32(cdOffset + 16, checksum, true);
  view.setUint32(cdOffset + 20, data.byteLength, true);
  view.setUint32(cdOffset + 24, data.byteLength, true);
  view.setUint16(cdOffset + 28, nameBytes.byteLength, true);
  view.setUint32(cdOffset + 38, 0x81a4_0000, true);
  out.set(nameBytes, cdOffset + 46);

  const eocdOffset = cdOffset + cdSize;
  view.setUint32(eocdOffset, 0x0605_4b50, true);
  view.setUint16(eocdOffset + 8, 1, true);
  view.setUint16(eocdOffset + 10, 1, true);
  view.setUint32(eocdOffset + 12, cdSize, true);
  view.setUint32(eocdOffset + 16, cdOffset, true);
  return out;
};

it("signs a batch in the Chromium signing worker, exports one ZIP directly from resident handles, and verifies every extracted PDF", async () => {
  const zipBytes = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const client = yield* LocalClient;
        const pfx = yield* Effect.promise(async () => {
          const response = await fetch(ecpfUrl);
          return new Uint8Array(await response.arrayBuffer());
        });
        const session = yield* client.openA1({
          pfx: Redacted.make(pfx),
          password: Redacted.make("changeit"),
        });

        const documents = yield* Effect.forEach([1, 2, 3, 4], (index) =>
          client
            .openDocument(createPages(1 + (index % 2)))
            .pipe(Effect.map((revision) => ({ itemId: `doc-${index}`, revision }))),
        );
        const [first, ...rest] = documents;
        if (first === undefined) return yield* Effect.die("Expected batch documents.");

        const reviewed = yield* client.prepareBatch({
          session,
          documents: [first, ...rest],
          template: {
            field: { kind: "create", name: "Approval", page: 0, rect: [32, 28, 192, 76] },
            appearance: { kind: "badge" },
            policy: "cades",
          },
        });
        yield* client.confirmBatch(reviewed.batchId, yield* reviewedSelection(reviewed.items));
        yield* client.batchEvents(reviewed.batchId).pipe(Stream.runDrain);
        const completed = yield* client.batchSnapshot(reviewed.batchId);
        expect(completed.progress.signed).toBe(4);

        const signedEntries = completed.items.map((item, index) => {
          const receipt = item.receipt;
          if (receipt === undefined) return undefined;
          const names = [
            "Declaração de Habilitação.pdf",
            "contrato.pdf",
            "contrato.pdf",
            "anexos/ação_2026.pdf",
          ];
          return {
            handle: receipt.signedRevision.handle,
            name: names[index] ?? `doc-${index}.pdf`,
          };
        });
        const validEntries = signedEntries.filter((entry) => entry !== undefined);
        expect(validEntries).toHaveLength(4);

        const archive = yield* client.exportZip(validEntries, { timestamp: 1_776_000_000 });
        expect(archive.byteLength).toBeGreaterThan(0);

        const unavailable = yield* Effect.flip(client.zipExtract(archive));
        expect(unavailable).toMatchObject({ code: "operationUnavailable" });

        yield* client.releaseBatch(reviewed.batchId);
        return archive;
      }),
    ).pipe(Effect.provide(localClientLayer(createSigningWorker))),
  );

  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const client = yield* LocalClient;
        const extracted = yield* client.zipExtract(zipBytes.slice());
        expect(extracted.map(({ name }) => name)).toEqual([
          "Declaração de Habilitação.pdf",
          "contrato.pdf",
          "contrato (2).pdf",
          "anexos/ação_2026.pdf",
        ]);

        for (const entry of extracted) {
          expect(entry.method).toBe("store");
          expect(entry.uncompressedSize).toBe(entry.bytes.byteLength);
          const opened = yield* client.openDocument(entry.bytes, { transfer: false });
          const report = yield* client.verifyPdf(opened);
          expect(report.signatures).toHaveLength(1);
          expect(report.signatures[0]?.integrity).toBe("valid");
          expect(report.signatures[0]?.coverage.kind).toBe("wholeFile");
          yield* Effect.promise(() => commands.verifyPdfIndependently(base64(entry.bytes), 1));
          yield* client.releaseDocument(opened.handle);
        }

        const slipFailure = yield* Effect.flip(
          client.zipExtract(rawStoredZip("../escape.pdf", new TextEncoder().encode("nope"))),
        );
        expect(slipFailure).toMatchObject({
          code: "zipExtractFailed",
          zipCode: "zip.UNSAFE_PATH",
        });

        const limitFailure = yield* Effect.flip(client.zipExtract(zipBytes, { maxEntries: 2 }));
        expect(limitFailure).toMatchObject({
          code: "zipExtractFailed",
          zipCode: "zip.LIMIT_EXCEEDED",
        });
      }),
    ).pipe(Effect.provide(localClientLayer(createToolsWorker))),
  );
}, 120_000);
