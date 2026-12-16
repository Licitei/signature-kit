import { Effect, Layer, Redacted } from "effect";
import { expect, it } from "vitest";
import {
  openA1RawSigner,
  openA1RawSignerFromBundle,
  readA1Certificate,
} from "@signature-kit/engine/a1-raw";
import { A1Sessions, localRuntimeLayer, webCryptoLayer } from "@signature-kit/engine/engine";
import { Codecs } from "@signature-kit/engine/wasm/codecs";
import { SigningPdfCore } from "@signature-kit/engine/wasm/pdf-signing-core";
import { parsersZipBrowserLayer } from "@signature-kit/engine/wasm/parsers-zip";
import {
  codecsBrowserLayer,
  signingWorkerModuleLoaderLayer,
} from "@signature-kit/engine/wasm/signing-browser";
import ecpfUrl from "../../../tooling/testing/fixtures/local/ecpf.p12?inline";
import { createPages } from "../../../tooling/testing/fixtures/local/pdf.js";
import { LocalClient, localClientLayer } from "../src/client.js";

const createSigningWorker = () =>
  new Worker(new URL("../src/signing-worker.ts", import.meta.url), { type: "module" });

const pageLayer = localRuntimeLayer().pipe(
  Layer.provideMerge(signingWorkerModuleLoaderLayer),
  Layer.provideMerge(Layer.mergeAll(codecsBrowserLayer, webCryptoLayer, parsersZipBrowserLayer)),
);

it("refuses private keys on the page and signs through the dedicated worker", async () => {
  const pfx = new Uint8Array(await (await fetch(ecpfUrl)).arrayBuffer());
  const password = Redacted.make("changeit");
  const page = await Effect.runPromise(
    Effect.gen(function* () {
      const codecs = yield* Codecs;
      const a1 = yield* A1Sessions;
      const core = yield* SigningPdfCore;
      yield* codecs.load;
      return {
        codecs: yield* Effect.flip(codecs.pkcs12(pfx, password)),
        raw: yield* Effect.flip(openA1RawSigner({ pfx, password })),
        bundle: yield* Effect.flip(
          openA1RawSignerFromBundle({
            certificateDer: new Uint8Array([0x30, 0x00]),
            privateKeyPkcs8Der: new Uint8Array([0x30, 0x00]),
          }),
        ),
        certificate: yield* Effect.flip(readA1Certificate({ pfx, password })),
        session: yield* Effect.flip(a1.open({ pfx: Redacted.make(pfx), password })),
        core: yield* Effect.flip(core),
      };
    }).pipe(Effect.provide(pageLayer)),
  );
  expect(page.codecs).toMatchObject({ _tag: "CryptoError", code: "crypto.UNAVAILABLE_CONTEXT" });
  for (const failure of [page.raw, page.bundle, page.certificate, page.session])
    expect(failure).toMatchObject({ _tag: "LocalError", code: "operationUnavailable" });
  expect(page.core).toMatchObject({ _tag: "PdfCoreError", code: "pdfCore.UNSUPPORTED_FEATURE" });

  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const client = yield* LocalClient;
        const session = yield* client.openA1({
          pfx: Redacted.make(new Uint8Array(pfx)),
          password,
        });
        const source = yield* client.openDocument(createPages(1));
        const preparation = yield* client.preparePdf(source, {
          session,
          field: { kind: "create", name: "Approval", page: 0, rect: [32, 28, 192, 76] },
          appearance: { kind: "badge" },
          policy: "cades",
        });
        const receipt = yield* client.confirmPdf(preparation.preparationId);
        expect(receipt.signedRevision.byteLength).toBeGreaterThan(source.byteLength);
      }),
    ).pipe(Effect.provide(localClientLayer(createSigningWorker))),
  );
}, 60_000);
