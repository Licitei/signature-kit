import { pdfCoreBrowserLayer } from "@signature-kit/engine/wasm/browser";
import { Effect, Layer, Option, Redacted, Schema } from "effect";
import { expect, it } from "vitest";
import { commands } from "vitest/browser";
import { LocalClient, localClientLayer } from "../src/client.js";
import { PdfCore } from "@signature-kit/engine/wasm/pdf-core";
import { LocalTelemetry, TelemetryBatch } from "@signature-kit/engine/rpc";
import { localTelemetryLayer } from "@signature-kit/engine/telemetry";
import ecpfUrl from "../../../tooling/testing/fixtures/local/ecpf.p12?inline";
import { signingCorpus, signingOptions } from "../../../tooling/testing/pdf-signing-benchmark.js";

const encodeBatch = Schema.encodeEffect(TelemetryBatch);

const base64 = (bytes: Uint8Array) => {
  let binary = "";
  for (let offset = 0; offset < bytes.byteLength; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  return btoa(binary);
};

const createWorker = () =>
  new Worker(new URL("../src/worker.ts", import.meta.url), { type: "module" });
const createTelemetryWorker = () =>
  new Worker(new URL("../src/worker-telemetry.ts", import.meta.url), { type: "module" });

it("verifies warm-session signing and telemetry copy counts through the Chromium worker", async () => {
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
    const telemetry = Option.getOrUndefined(yield* Effect.serviceOption(LocalTelemetry));
    const session = yield* client.openA1({
      pfx: Redacted.make(pfx),
      password: Redacted.make("changeit"),
    });

    for (const { bytes } of documents) {
      const source = yield* client.openDocument(bytes);
      if (telemetry === undefined) {
        const preparation = yield* client.preparePdf(source, signingOptions(session));
        const receipt = yield* client.confirmPdf(preparation.preparationId);
        const signed = yield* client.exportDocument(receipt.signedRevision.handle);
        expect(signed.subarray(0, bytes.byteLength)).toEqual(bytes);
        yield* Effect.promise(() => commands.verifyPdfIndependently(base64(signed), 1));
        yield* client.releasePdf(preparation.preparationId);
        yield* client.releaseDocument(preparation.previewRevision.handle);
        yield* client.releaseDocument(receipt.signedRevision.handle);
      } else {
        const signOnce = Effect.gen(function* () {
          const preparation = yield* client.preparePdf(source, signingOptions(session));
          const receipt = yield* client.confirmPdf(preparation.preparationId);
          yield* client.releasePdf(preparation.preparationId);
          yield* client.releaseDocument(preparation.previewRevision.handle);
          yield* client.releaseDocument(receipt.signedRevision.handle);
        });
        yield* signOnce;
        yield* client.collectTelemetry();
        yield* telemetry.drain;
        yield* signOnce;
        yield* client.collectTelemetry();
        const batch = yield* telemetry.drain;
        yield* encodeBatch(batch);
        const { spans } = batch;
        const copyIn = spans.filter(({ name }) => name === "pdfCore.wasm.copyIn");
        const copyOut = spans.filter(({ name }) => name === "pdfCore.wasm.copyOut");
        expect(copyIn).toHaveLength(1);
        expect(copyOut).toHaveLength(2);
        expect(spans.find(({ name }) => name === "local.pdf.prepare")?.attributes).toContainEqual([
          "policy",
          "cades",
        ]);
      }
      yield* client.releaseDocument(source.handle);
    }
  });
  await Effect.runPromise(runWorker.pipe(Effect.provide(localClientLayer(createWorker))));
  await Effect.runPromise(
    runWorker.pipe(
      Effect.provide(
        localClientLayer(createTelemetryWorker).pipe(Layer.provideMerge(localTelemetryLayer())),
      ),
    ),
  );
}, 300_000);
