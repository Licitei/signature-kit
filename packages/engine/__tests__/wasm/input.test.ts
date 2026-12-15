import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { Effect, Layer, Option } from "effect";
import { Digest } from "effect/crypto";
import { createHash } from "node:crypto";
import { inflateSync } from "node:zlib";
import { Document, Page, Text } from "../../dist/compose.js";
import { encodeComposition } from "../../dist/composition/encode.js";
import { Wire } from "../../dist/composition/wire.js";
import { Codecs } from "../../dist/wasm/codecs.js";
import { ComposeRuntime, composeFileLayer } from "../../dist/wasm/compose.js";
import { codecsFileLayer, pdfCoreFileLayer } from "../../dist/wasm/file.js";
import { sha2Plan } from "../../dist/wasm/hash.js";
import { Parsers, parsersFileLayer } from "../../dist/wasm/parsers.js";
import { PdfCore } from "../../dist/wasm/pdf-core.js";
import { payloadWriter } from "../../dist/wasm/signing-payload.js";
import { zipCreateRequest, zipExtractRequest } from "../../dist/wasm/zip.js";

class CachedLength extends Uint8Array<ArrayBuffer> {
  constructor(buffer: ArrayBuffer, offset = 0) {
    super(buffer, offset);
    Object.defineProperties(this, {
      byteLength: { value: this.byteLength },
      length: { value: this.length },
    });
  }
}

const stale = (data: Uint8Array) => {
  const buffer = new ArrayBuffer(data.byteLength + 11, { maxByteLength: data.byteLength + 11 });
  const view = new CachedLength(buffer, 3);
  view.set(data);
  buffer.resize(data.byteLength + 3);
  return view;
};

it.effect("rejects short ZIP and SHA-256 writes even when the reported size stays unchanged", () =>
  Effect.gen(function* () {
    const buffer = new ArrayBuffer(12, { maxByteLength: 12 });
    const part = new CachedLength(buffer);
    const create = zipCreateRequest([{ name: "x", parts: [part] }], {});
    const extract = zipExtractRequest(part, {});
    const hash = yield* sha2Plan("sha256", undefined, part, undefined, true);
    buffer.resize(4);
    expect(part.byteLength).toBe(12);
    expect(new Uint8Array(part)).toHaveLength(4);
    expect.soft(create.write(new Uint8Array(create.totalLength).fill(77))).toBe(false);
    expect.soft(extract.write(new Uint8Array(extract.totalLength).fill(77))).toBe(false);
    expect.soft(hash.write(new Uint8Array(hash.allocationBytes).fill(77))).toBe(false);
  }),
);

it.effect("parses and archives only the actual bytes of a length-tracking subclass", () =>
  Effect.gen(function* () {
    const parsers = yield* Parsers;
    const data = new TextEncoder().encode("a,b");
    const bytes = stale(data);
    expect((yield* parsers.parseCsv(bytes, { maxBytes: 3 })).headers).toEqual(["a", "b"]);
    const archive = yield* parsers.zipCreate([{ name: "entry", parts: [bytes] }]);
    expect(yield* parsers.zipReadEntry(stale(archive), "entry")).toEqual(data);
    expect((yield* parsers.zipExtract(stale(archive)))[0]?.bytes).toEqual(data);
  }).pipe(Effect.provide(parsersFileLayer), Effect.provide(NodeServices.layer)),
);

it.effect("encodes the actual CMS imprint and nonce lengths", () =>
  Effect.gen(function* () {
    const codecs = yield* Codecs;
    const imprint = new Uint8Array(32).fill(7);
    const nonce = new Uint8Array(16).fill(9);
    expect(yield* codecs.timestampRequest("sha256", stale(imprint), stale(nonce))).toEqual(
      yield* codecs.timestampRequest("sha256", imprint, nonce),
    );
  }).pipe(Effect.provide(codecsFileLayer), Effect.provide(NodeServices.layer)),
);

it.effect("passes only actual request and font bytes to the composition engine", () =>
  Effect.gen(function* () {
    const runtime = yield* ComposeRuntime;
    const encoded = yield* encodeComposition(
      Document(Page([Text("Intrinsic size")])),
      yield* runtime.fonts,
      {},
    );
    const rendered = yield* runtime.render({
      ...encoded,
      request: stale(encoded.request),
      assets: encoded.assets.map(stale),
    });
    expect(new TextDecoder().decode(rendered.subarray(0, 5))).toBe("%PDF-");
  }).pipe(
    Effect.provide(composeFileLayer),
    Effect.provide(Layer.merge(NodeServices.layer, Digest.layerWebCrypto)),
  ),
);

it.effect("copies only actual bytes to PDF and resident signing buffers", () =>
  Effect.gen(function* () {
    const core = yield* PdfCore;
    const data = Uint8Array.of(1, 2, 3, 4);
    const bytes = stale(data);
    expect.soft(new Uint8Array(inflateSync(yield* core.deflate(bytes)))).toEqual(data);
    const document = yield* core.openSigningDocument([bytes], 16);
    const digest = yield* document.digestUpdate("sha256", bytes, bytes);
    const expected = new Uint8Array(
      createHash("sha256").update(data).update(data).update(data).digest(),
    );
    expect.soft(digest).toEqual(Option.some(expected));
    const state = yield* core.sha2("sha256", undefined, bytes, undefined, false);
    expect(yield* core.sha2("sha256", stale(state), bytes, bytes)).toEqual(expected);
  }).pipe(Effect.scoped, Effect.provide(pdfCoreFileLayer), Effect.provide(NodeServices.layer)),
);

it("uses the copied byte count in signing and composition length prefixes", () => {
  const data = Uint8Array.of(1, 2, 3, 4);
  const bytes = stale(data);
  const writer = payloadWriter();
  const wire = new Wire();
  writer.bytes(bytes);
  wire.blob(bytes);
  const expected = Uint8Array.of(4, 0, 0, 0, ...data);
  expect.soft(writer.finish()).toEqual(expected);
  expect(wire.finish()).toEqual(expected);
});
