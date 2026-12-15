import { pdfCoreBrowserLayer } from "@signature-kit/engine/wasm/browser";
import { Effect, Redacted } from "effect";
import { expect, it } from "vitest";
import { commands } from "vitest/browser";
import { LocalClient, localClientLayer } from "../src/client.js";
import { PdfCore } from "@signature-kit/engine/wasm/pdf-core";
import ecpfUrl from "../../../tooling/testing/fixtures/local/ecpf.p12?inline";
import { signingCorpus, signingOptions } from "../../../tooling/testing/pdf-signing-benchmark.js";

const base64 = (bytes: Uint8Array) => {
  let binary = "";
  for (let offset = 0; offset < bytes.byteLength; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  return btoa(binary);
};

const createWorker = () =>
  new Worker(new URL("../src/worker.ts", import.meta.url), { type: "module" });

it("verifies warm-session signing through the Chromium worker", async () => {
  const documents = await Effect.runPromise(
    Effect.gen(function* () {
      const selected = signingCorpus(yield* PdfCore).filter(
        ({ name }) => name === "synthetic-1" || name === "synthetic-21mib",
      );
      expect(selected).toHaveLength(2);
      return yield* Effect.forEach(selected, ({ name, pdf }) =>
        pdf.pipe(Effect.map((bytes) => ({ name, bytes }))),
      );
    }).pipe(Effect.provide(pdfCoreBrowserLayer)),
  );
  const pfx = new Uint8Array(await (await fetch(ecpfUrl)).arrayBuffer());

  const runWorker = Effect.gen(function* () {
    const client = yield* LocalClient;
    const session = yield* client.openA1({
      pfx: Redacted.make(pfx),
      password: Redacted.make("changeit"),
    });

    for (const { bytes } of documents) {
      const source = yield* client.openDocument(bytes, { transfer: false });
      const preparation = yield* client.preparePdf(source, signingOptions(session));
      const receipt = yield* client.confirmPdf(preparation.preparationId);
      const signed = yield* client.exportDocument(receipt.signedRevision.handle);
      expect(signed.subarray(0, bytes.byteLength)).toEqual(bytes);
      yield* Effect.promise(() => commands.verifyPdfIndependently(base64(signed), 1));
      yield* client.releasePdf(preparation.preparationId);
      yield* client.releaseDocument(preparation.previewRevision.handle);
      yield* client.releaseDocument(receipt.signedRevision.handle);
      yield* client.releaseDocument(source.handle);
    }
  });
  await Effect.runPromise(runWorker.pipe(Effect.provide(localClientLayer(createWorker))));
}, 300_000);
