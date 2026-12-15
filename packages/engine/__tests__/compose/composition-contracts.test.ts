import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it, layer } from "@effect/vitest";
import { Effect, Layer, Schema } from "effect";
import { Digest } from "effect/crypto";
import { compose, Document, Page, Paragraph } from "../../dist/compose.js";
import { PdfComposeDocumentInputSchema } from "../../dist/contracts/rpc.js";
import { PdfPrepareOptionsSchema } from "../../dist/contracts/signing.js";
import { composeFileLayer } from "../../dist/wasm/compose.js";
import { composeLimits } from "../../src/composition/config.js";
import { encodeComposition } from "../../src/composition/encode.js";
import { Wire } from "../../src/composition/wire.js";

const testLayer = composeFileLayer.pipe(Layer.provide([NodeServices.layer, Digest.layerWebCrypto]));
const document = Document(Page([Paragraph("Contrato de prestação de serviços.")]));
const oversized = (count: number) => {
  const bytes = new Uint8Array(Math.ceil(composeLimits.requestBytes / count) + 1);
  return Array.from({ length: count }, (_, index) => ({
    name: `anexo-${index}.bin`,
    bytes,
    mediaType: "application/octet-stream",
  }));
};

layer(testLayer)("composition contracts", (it) => {
  it.effect("rejects attachments over the aggregate byte budget before composing", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(compose(document, { attachments: oversized(3) }));
      expect(error).toMatchObject({ code: "invalidDocument" });
      expect(error.reason).toContain("128 MiB");
    }),
  );

  it.effect("rejects oversized attachments before the encoder materializes them", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        encodeComposition(document, [], { attachments: oversized(2) }),
      );
      expect(error).toMatchObject({
        code: "invalidDocument",
        reason: expect.stringContaining("128 MiB"),
      });
    }),
  );

  it.effect("revalidates a decoded document mutated after RPC decoding", () =>
    Effect.gen(function* () {
      const decoded = yield* Schema.decodeUnknownEffect(PdfComposeDocumentInputSchema)({
        document,
      });
      if (!("document" in decoded)) return expect.unreachable();
      const mutated = { ...decoded.document, pages: [] };
      expect(yield* Effect.flip(compose(mutated))).toMatchObject({ code: "invalidDocument" });
      expect((yield* compose(decoded.document)).byteLength).toBeGreaterThan(0);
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

it.effect("keeps composition and appearance bytes binary in the worker JSON codec", () =>
  Effect.gen(function* () {
    const bytes = new Uint8Array([49, 50, 51]);
    const encoded = yield* Schema.encodeUnknownEffect(
      Schema.toCodecJson(PdfComposeDocumentInputSchema),
    )({
      document: Document(Page([Paragraph("Anexo")])),
      options: { attachments: [{ name: "planilha.csv", bytes, mediaType: "text/csv" }] },
    });
    expect(encoded).toMatchObject({ options: { attachments: [{ bytes }] } });
    const logo = new Uint8Array([137, 80, 78, 71]);
    const appearance = yield* Schema.encodeUnknownEffect(
      Schema.toCodecJson(PdfPrepareOptionsSchema.fields.appearance),
    )({ kind: "badge", logo });
    expect(appearance).toMatchObject({ logo });
  }),
);
