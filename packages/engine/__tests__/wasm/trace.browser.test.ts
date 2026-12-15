import { compose, Document, Page, Text } from "@signature-kit/engine/compose";
import { Parsers, parsersBrowserLayer } from "@signature-kit/engine/parsers";
import { pdfCoreBrowserLayer } from "@signature-kit/engine/wasm/browser";
import { composeBrowserLayer } from "@signature-kit/engine/wasm/compose";
import { PdfCore } from "@signature-kit/engine/wasm/pdf-core";
import { Effect, Layer } from "effect";
import { Digest } from "effect/crypto";
import { expect, it } from "vitest";
import { expectWasmSpanTree, recordSpans, spanNamed } from "./trace-recording.js";

const layer = Layer.mergeAll(pdfCoreBrowserLayer, composeBrowserLayer, parsersBrowserLayer).pipe(
  Layer.provide(Digest.layerWebCrypto),
);

it("emits the same WASM span tree inside a browser runtime", async () => {
  const names = await Effect.runPromise(
    Effect.gen(function* () {
      const composed = yield* recordSpans(
        compose(Document(Page([Text("Observabilidade do núcleo WebAssembly.")]))),
      );
      const pdf = composed.value;
      const core = yield* PdfCore;
      const inspected = yield* recordSpans(core.inspect(pdf, { text: true, links: false }));
      const parsers = yield* Parsers;
      const csv = new TextEncoder().encode("name,amount\nAlice,42");
      const zipped = yield* recordSpans(
        Effect.flatMap(parsers.zipCreate([{ name: "items.csv", parts: [csv] }]), (bundle) =>
          parsers.zipExtract(bundle),
        ),
      );
      const open = spanNamed(expectWasmSpanTree(inspected.spans), "pdf.open")[0];
      expect(open?.attributes.get("signature_kit.wasm.bytes")).toBe(pdf.byteLength);
      return new Set(
        [composed, inspected, zipped].flatMap(({ spans }) =>
          expectWasmSpanTree(spans).map((span) => span.name),
        ),
      );
    }).pipe(Effect.provide(layer)),
  );
  for (const name of [
    "wasm.compose.layout",
    "wasm.compose.paint",
    "wasm.font.subset",
    "wasm.pdf.open",
    "wasm.pdf.xref",
    "wasm.pdf.inspect",
    "wasm.zip.write",
    "wasm.zip.read",
  ]) {
    expect(names.has(name)).toBe(true);
  }
});
