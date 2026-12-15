import { Effect, Layer, Redacted, Stream } from "effect";
import { commands } from "vitest/browser";
import { expect, it } from "vitest";
import ecpfUrl from "../../../tooling/testing/fixtures/local/ecpf.p12?inline";
import { createPages, pdfObjects } from "../../../tooling/testing/fixtures/local/pdf.js";
import { contractDocument } from "../../../tooling/testing/compose-documents.js";
import { LocalTelemetry } from "@signature-kit/engine/rpc";
import type { BatchTemplate } from "@signature-kit/engine/rpc";
import { LocalClient, localClientLayer } from "../src/client.js";
import { batchTelemetry, reviewedSelection } from "./batch-page.js";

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
    expect(client.capabilities).toEqual([]);
    expect(
      yield* Effect.flip(client.readPage({ handle: source.handle, pageIndex: 0 })),
    ).toMatchObject({ code: "operationUnavailable" });
    expect(yield* Effect.flip(client.validatePdf(source, { mode: "offline" }))).toMatchObject({
      code: "operationUnavailable",
    });
    expect(yield* Effect.flip(client.comparePdf(source, source))).toMatchObject({
      code: "operationUnavailable",
    });
    expect(yield* Effect.flip(client.composePdf({ document: contractDocument() }))).toMatchObject({
      code: "operationUnavailable",
    });
    expect(yield* Effect.flip(client.extractZip(new Uint8Array(0)))).toMatchObject({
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
    expect(reviewed.signingWorkers).toBeGreaterThan(0);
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

it("starts helpers on the first batch without offloading a single signature", async () => {
  const program = Effect.gen(function* () {
    yield* Effect.acquireRelease(
      Effect.promise(() => commands.trackLocalRuntimeRequests("start")),
      () => Effect.promise(() => commands.trackLocalRuntimeRequests("stop")),
    );
    const helperRequests = Effect.promise(async () =>
      (await commands.trackLocalRuntimeRequests("read")).filter((url) =>
        new URL(url).pathname.endsWith("/browser/src/signing-helper.ts"),
      ),
    );
    yield* Effect.gen(function* () {
      const client = yield* LocalClient;
      const pfx = yield* Effect.promise(
        async () => new Uint8Array(await (await fetch(ecpfUrl)).arrayBuffer()),
      );
      const session = yield* client.openA1({
        pfx: Redacted.make(pfx),
        password: Redacted.make("changeit"),
      });
      const revision = yield* client.openDocument(createPages(1));
      const template = {
        field: { kind: "create", name: "Approval", page: 0, rect: [32, 28, 192, 80] },
        appearance: { kind: "visible" },
        policy: "cades",
      } satisfies typeof BatchTemplate.Type;
      const preparation = yield* client.preparePdf(revision, { session, ...template });
      yield* client.confirmPdf(preparation.preparationId);
      expect(yield* helperRequests).toHaveLength(0);
      const batch = yield* client.prepareBatch({
        session,
        documents: [{ itemId: "first", revision }],
        template,
      });
      expect(batch.signingWorkers).toBeGreaterThan(0);
      expect(batch.items.every(({ state }) => state === "ready")).toBe(true);
      expect((yield* helperRequests).length).toBeGreaterThan(0);
      yield* client.confirmBatch(batch.batchId, yield* reviewedSelection(batch.items));
      yield* client.batchEvents(batch.batchId).pipe(Stream.runDrain);
      expect((yield* client.batchSnapshot(batch.batchId)).progress.signed).toBe(1);
      yield* client.releaseBatch(batch.batchId);
    }).pipe(Effect.provide(localClientLayer(createSigningWorker)));
  });
  await Effect.runPromise(Effect.scoped(program));
}, 120_000);

it("prewarms on browser idle when explicitly enabled", async () => {
  const program = Effect.gen(function* () {
    const client = yield* LocalClient;
    const telemetry = yield* LocalTelemetry;
    yield* Effect.sleep("2 seconds");
    yield* client.collectTelemetry();
    const { spans } = yield* telemetry.drain;
    expect(spans.some((span) => span.name === "local.pdf.prewarm")).toBe(true);
  });
  await Effect.runPromise(
    Effect.scoped(program).pipe(
      Effect.provide(
        localClientLayer(
          () =>
            new Worker(new URL("./batch-benchmark.worker.ts", import.meta.url), {
              type: "module",
              name: "1",
            }),
          { prewarmOnIdle: true },
        ).pipe(Layer.provideMerge(batchTelemetry)),
      ),
    ),
  );
}, 30_000);
