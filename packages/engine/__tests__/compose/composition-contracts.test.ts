import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it, layer } from "@effect/vitest";
import { Effect, Layer, Schema } from "effect";
import { Digest } from "effect/crypto";
import {
  ComposeAttachment,
  compose,
  ComposeRuntime,
  Document,
  Page,
  Paragraph,
  Stack,
} from "../../dist/compose.js";
import type { ComposeNode } from "../../dist/compose.js";
import { PdfComposeDocumentInputSchema } from "../../dist/contracts/rpc.js";
import { PdfPrepareOptionsSchema } from "../../dist/contracts/signing.js";
import { composeFileLayer } from "../../dist/wasm/compose.js";
import { composeLimits } from "../../src/composition/config.js";
import { encodeComposition } from "../../src/composition/encode.js";
import { Wire } from "../../src/composition/wire.js";

const testLayer = composeFileLayer.pipe(Layer.provide([NodeServices.layer, Digest.layerWebCrypto]));
const document = Document(Page([Paragraph("Contrato de prestação de serviços.")]));
const attachment = (bytes: Uint8Array, index = 0) => ({
  name: `anexo-${index}.bin`,
  bytes,
  mediaType: "application/octet-stream",
});
const oversized = (count: number) => {
  const bytes = new Uint8Array(Math.ceil(composeLimits.requestBytes / count) + 1);
  return Array.from({ length: count }, (_, index) => attachment(bytes, index));
};

layer(testLayer)("composition contracts", (it) => {
  it.effect("rejects attachments over the aggregate byte budget before composing", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(compose(document, { attachments: oversized(3) }));
      expect(error).toMatchObject({ code: "invalidDocument" });
      expect(error.reason).toContain("128 MiB");
    }),
  );

  it.effect("accounts the whole request before copying attachment bytes", () =>
    Effect.gen(function* () {
      const bytes = new Uint8Array(composeLimits.requestBytes - 64);
      const before = process.memoryUsage().arrayBuffers;
      const error = yield* Effect.flip(
        encodeComposition(document, yield* (yield* ComposeRuntime).fonts, {
          attachments: [attachment(bytes)],
          metadata: { subject: "Anexo" },
        }),
      );
      const grown = process.memoryUsage().arrayBuffers - before;
      expect(error).toMatchObject({
        code: "invalidDocument",
        reason: expect.stringContaining("128 MiB"),
      });
      expect(grown).toBeLessThan(16 * 1024 * 1024);
    }),
  );

  it.effect("rejects a graphic whose nested payload exceeds the request budget", () =>
    Effect.gen(function* () {
      const svg: ComposeNode = {
        kind: "svg",
        style: {},
        source: "a".repeat(composeLimits.requestBytes + 1),
      };
      const error = yield* Effect.flip(
        encodeComposition(Document(Page([Stack([svg])])), yield* (yield* ComposeRuntime).fonts, {}),
      );
      expect(error).toMatchObject({
        code: "invalidDocument",
        reason: expect.stringContaining("svg graphic exceeds"),
      });
    }),
  );

  it.effect("revalidates a decoded document mutated in place after RPC decoding", () =>
    Effect.gen(function* () {
      const decoded = yield* Schema.decodeUnknownEffect(PdfComposeDocumentInputSchema)({
        document,
      });
      if (!("document" in decoded)) return expect.unreachable();
      expect((yield* compose(decoded.document)).byteLength).toBeGreaterThan(0);
      const [page] = decoded.document.pages;
      if (page === undefined) return expect.unreachable();
      expect(Reflect.set(page, "width", 1)).toBe(true);
      expect(yield* Effect.flip(compose(decoded.document))).toMatchObject({
        code: "invalidDocument",
      });
    }),
  );
});

it("bounds wire growth at its byte limit", () => {
  const wire = new Wire(16, 8);
  wire.bytes(new Uint8Array(12));
  expect(wire.overflowed).toBe(false);
  wire.bytes(new Uint8Array(8));
  wire.word(1);
  expect(wire.overflowed).toBe(true);
  expect(wire.length).toBe(12);
  expect(wire.finish().buffer.byteLength).toBeLessThanOrEqual(16);
  const reserved = new Wire(64, 4);
  reserved.reserve(40);
  reserved.bytes(new Uint8Array(40));
  expect(reserved.finish().buffer.byteLength).toBe(40);
});

it("prefixes a header and measures blobs in place without copying the body", () => {
  const wire = new Wire(16, 8, 6);
  const blob = wire.openBlob();
  wire.bytes(new Uint8Array([7, 8, 9]));
  wire.closeBlob(blob);
  expect(wire.length).toBe(7);
  const request = wire.finish(new Uint8Array([1, 2, 3, 4]));
  expect([...request]).toEqual([1, 2, 3, 4, 3, 0, 0, 0, 7, 8, 9]);
  expect(request.buffer).toBe(wire.finish().buffer);
  wire.bytes(new Uint8Array(9));
  expect(wire.overflowed).toBe(false);
  wire.byte(1);
  expect(wire.overflowed).toBe(true);
  expect(wire.length).toBe(16);
});

it.effect("keeps the public JSON codec as Base64 and round-trips it", () =>
  Effect.gen(function* () {
    const codec = Schema.toCodecJson(ComposeAttachment);
    const encoded = yield* Schema.encodeUnknownEffect(codec)(
      attachment(new Uint8Array([49, 50, 51])),
    );
    expect(encoded).toMatchObject({ bytes: "MTIz" });
    const text = JSON.stringify(encoded);
    const decoded = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(codec))(text);
    expect(decoded.bytes).toEqual(new Uint8Array([49, 50, 51]));
  }),
);

it.effect("sends worker payload bytes as dedicated exact buffers", () =>
  Effect.gen(function* () {
    const backing = new Uint8Array(4096);
    backing.set([49, 50], 10);
    const shared = new Uint8Array(new SharedArrayBuffer(4));
    shared.set([1, 2, 3, 4]);
    const encoded = yield* Schema.encodeUnknownEffect(
      Schema.toCodecJson(PdfComposeDocumentInputSchema),
    )({
      document,
      options: {
        attachments: [attachment(backing.subarray(10, 12)), attachment(shared, 1)],
      },
    });
    const cloned = structuredClone(encoded);
    shared[0] = 9;
    const decoded = yield* Schema.decodeUnknownEffect(
      Schema.toCodecJson(PdfComposeDocumentInputSchema),
    )(cloned);
    if (!("options" in decoded) || decoded.options === undefined) return expect.unreachable();
    const [sliced, copied] = decoded.options.attachments ?? [];
    expect(sliced?.bytes).toEqual(new Uint8Array([49, 50]));
    expect(sliced?.bytes.buffer.byteLength).toBe(2);
    expect(copied?.bytes).toEqual(new Uint8Array([1, 2, 3, 4]));
    expect(Object.prototype.toString.call(copied?.bytes.buffer)).toBe("[object ArrayBuffer]");
    const logo = new Uint8Array([137, 80, 78, 71]);
    const appearance = yield* Schema.encodeUnknownEffect(
      Schema.toCodecJson(PdfPrepareOptionsSchema.fields.appearance),
    )({ kind: "badge", logo });
    expect(appearance).toMatchObject({ logo: "iVBORw==" });
  }),
);
