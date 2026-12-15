import { Effect, Redacted, Stream } from "effect";
import { commands } from "vitest/browser";
import { expect, it } from "vitest";
import ecpfUrl from "../../../tooling/testing/fixtures/local/ecpf.p12?inline";
import { createPages, pdfObjects } from "../../../tooling/testing/fixtures/local/pdf.js";
import { contractDocument } from "../../../tooling/testing/compose-documents.js";
import { LocalClient, localClientLayer } from "../src/client.js";
import { reviewedSelection } from "./batch-page.js";

const createSigningWorker = () =>
  new Worker(new URL("../src/signing-worker.ts", import.meta.url), { type: "module" });

const base64 = (bytes: Uint8Array) =>
  btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(""));

const anchoredPdf = () => {
  const content = "BT /F1 14 Tf 72 600 Td (Signature here) Tj ET";
  return pdfObjects([
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Count 2 /Kids [3 0 R 4 0 R] >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << >> >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 5 0 R /Resources << /Font << /F1 6 0 R >> >> >>",
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ]);
};

it("signs documents and batches with vector badges offline on the signing-only worker", async () => {
  const program = Effect.gen(function* () {
    const client = yield* LocalClient;
    const pfx = yield* Effect.promise(async () => {
      const response = await fetch(ecpfUrl);
      return new Uint8Array(await response.arrayBuffer());
    });
    yield* client.prewarm();
    yield* Effect.acquireRelease(
      Effect.promise(() => commands.blockLocalRuntimeNetwork(true)),
      () => Effect.promise(() => commands.blockLocalRuntimeNetwork(false)),
    );
    const session = yield* client.openA1({
      pfx: Redacted.make(pfx),
      password: Redacted.make("changeit"),
    });
    const source = yield* client.openDocument(anchoredPdf());
    expect(yield* client.capabilities).toEqual([]);
    expect(
      yield* Effect.flip(client.readPage({ handle: source.handle, pageIndex: 0 })),
    ).toMatchObject({ code: "operationUnavailable" });
    expect(yield* Effect.flip(client.validatePdf(source, { mode: "offline" }))).toMatchObject({
      code: "operationUnavailable",
    });
    expect(yield* Effect.flip(client.comparePdf(source, source))).toMatchObject({
      code: "operationUnavailable",
    });
    expect(
      yield* Effect.flip(client.composeDocument({ document: contractDocument() })),
    ).toMatchObject({
      code: "operationUnavailable",
    });
    expect(yield* Effect.flip(client.zipExtract(new Uint8Array(0)))).toMatchObject({
      code: "operationUnavailable",
    });
    expect(yield* Effect.flip(client.verifyPdf(source))).toMatchObject({
      code: "operationUnavailable",
    });
    expect(
      yield* Effect.flip(client.renderPage({ handle: source.handle, pageIndex: 0, scale: 1 })),
    ).toMatchObject({ code: "operationUnavailable" });
    expect(yield* Effect.flip(client.optimizePdf(source))).toMatchObject({
      code: "operationUnavailable",
    });
    expect(
      yield* Effect.flip(
        client.transformPdf(source, [{ op: "rotate", degrees: 90, pages: [{ start: 0, end: 0 }] }]),
      ),
    ).toMatchObject({ code: "operationUnavailable" });
    expect(
      yield* Effect.flip(client.splitPdf(source, { kind: "maxBytes", maxBytes: 1024 })),
    ).toMatchObject({ code: "operationUnavailable" });
    expect((yield* client.inspectPdf(source.handle)).pageCount).toBe(2);
    const overrides = {
      verificationUrl: "https://validar.iti.gov.br",
      signerName: "Márcia Gonçalves",
      legalBasis: "Assinatura digital qualificada ICP-Brasil",
    };
    const freeLines = { kind: "visible" as const, lines: ["Márcia Gonçalves"] };
    for (const appearance of [{ kind: "badge" as const, content: overrides }, freeLines])
      expect(
        yield* Effect.flip(
          client.preparePdf(source, {
            session,
            field: { kind: "create", name: "Forged", page: 0, rect: [32, 28, 192, 76] },
            appearance,
            policy: "cades",
          }),
        ),
      ).toMatchObject({ code: "stampIdentityMismatch" });
    expect(
      yield* Effect.flip(
        client.prepareBatch({
          session,
          documents: [{ itemId: "forged", revision: source }],
          template: {
            field: { kind: "create", name: "Forged", page: 0, rect: [32, 28, 192, 76] },
            appearance: { kind: "badge", content: overrides },
            policy: "cades",
          },
        }),
      ),
    ).toMatchObject({ code: "stampIdentityMismatch" });
    const preparation = yield* client.preparePdf(source, {
      session,
      field: {
        kind: "text",
        name: "Approval",
        text: "Signature here",
        position: "below",
        size: { width: 160, height: 48 },
      },
      appearance: { kind: "badge" },
      policy: "icpBrasilAdRbV11",
    });
    expect(preparation.widget).toMatchObject({ kind: "visible", page: 1 });
    const receipt = yield* client.confirmPdf(preparation.preparationId);
    const signed = yield* client.exportDocument(receipt.signedRevision.handle);
    yield* Effect.promise(() => commands.verifyPdfIndependently(base64(signed), 1));

    const documents = yield* Effect.forEach([1, 2, 3, 4, 5, 6], (index) =>
      client
        .openDocument(createPages(1 + (index % 2)))
        .pipe(Effect.map((revision) => ({ itemId: String(index), revision }))),
    );
    const [first, ...rest] = documents;
    if (first === undefined) return yield* Effect.die("Expected batch documents.");
    const reviewed = yield* client.prepareBatch({
      session,
      documents: [first, ...rest],
      template: {
        field: { kind: "create", name: "Batch", page: 0, rect: [32, 28, 192, 76] },
        appearance: { kind: "badge" },
        policy: "cades",
      },
    });
    yield* client.confirmBatch(reviewed.batchId, yield* reviewedSelection(reviewed.items));
    yield* client.batchEvents(reviewed.batchId).pipe(Stream.runDrain);
    const completed = yield* client.batchSnapshot(reviewed.batchId);
    expect(completed.progress.signed).toBe(6);
    const batchReceipt = completed.items[0]?.receipt;
    if (batchReceipt === undefined) return yield* Effect.die("Expected a batch receipt.");
    const batchSigned = yield* client.exportDocument(batchReceipt.signedRevision.handle);
    yield* Effect.promise(() => commands.verifyPdfIndependently(base64(batchSigned), 1));
    yield* client.releaseBatch(reviewed.batchId);
  });
  await Effect.runPromise(
    Effect.scoped(program).pipe(Effect.provide(localClientLayer(createSigningWorker))),
  );
}, 120_000);
