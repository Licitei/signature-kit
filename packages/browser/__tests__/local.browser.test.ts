import * as BrowserWorker from "@effect/platform-browser/BrowserWorker";
import { Duration, Effect, Layer, Redacted } from "effect";
import * as RpcClient from "effect/rpc/RpcClient";
import { expect, it } from "vitest";
import { commands } from "vitest/browser";
import { createPages, pdfObjects } from "../../../tooling/testing/fixtures/local/pdf.js";
import ecpfUrl from "../../../tooling/testing/fixtures/local/ecpf.p12?inline";
import { LocalClient, localClientLayer } from "../src/client.js";
import { LocalRpcs, PROTOCOL_VERSION } from "@signature-kit/engine/rpc";
import {
  canvasToPdfRect,
  paintPage,
  pdfToCanvasRect,
  textLayer,
  searchPage,
  highlightLayer,
  linkLayer,
} from "@signature-kit/browser/viewer";

const createWorker = () =>
  new Worker(new URL("../src/worker.ts", import.meta.url), { type: "module" });

it("uses the real worker with requests blocked after bootstrap and bounds silent termination", async () => {
  const workers: Array<Worker> = [];
  await Effect.runPromise(
    Effect.gen(function* () {
      const client = yield* LocalClient;
      expect(yield* client.instanceId).toMatch(/^[\da-f-]{36}$/);
      const pfx = yield* Effect.promise(async () => {
        const response = await fetch(ecpfUrl);
        return new Uint8Array(await response.arrayBuffer());
      });

      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* Effect.acquireRelease(
            Effect.promise(() => commands.blockLocalRuntimeNetwork(true)),
            () => Effect.promise(() => commands.blockLocalRuntimeNetwork(false)),
          );
          const probe = yield* Effect.promise(() =>
            fetch("/__local_runtime_offline_probe").then(
              () => true,
              () => false,
            ),
          );
          expect(probe).toBe(false);

          const bytes = Uint8Array.of(1, 2, 3);
          const revision = yield* client.openDocument(bytes.subarray(1));
          expect(bytes).toEqual(Uint8Array.of(1, 2, 3));
          const kept = Uint8Array.of(4, 5, 6);
          const keptRevision = yield* client.openDocument(kept, { transfer: false });
          expect(kept.byteLength).toBe(3);
          yield* client.releaseDocument(keptRevision.handle);
          const moved = Uint8Array.of(7, 8, 9);
          const movedRevision = yield* client.openDocument(moved);
          expect(moved.byteLength).toBe(0);
          expect(yield* client.exportDocument(movedRevision.handle)).toEqual(
            Uint8Array.of(7, 8, 9),
          );
          yield* client.releaseDocument(movedRevision.handle);
          const exported = yield* client.exportDocument(revision.handle);
          expect(exported).toEqual(Uint8Array.of(2, 3));
          exported.fill(0);
          expect(yield* client.exportDocument(revision.handle)).toEqual(Uint8Array.of(2, 3));

          const session = yield* client.openA1({
            pfx: Redacted.make(pfx),
            password: Redacted.make("changeit"),
          });
          expect(session.profile.holderKind).toBe("e-cpf");
          expect(session.profile.notBefore.getTime()).toBeLessThan(
            session.profile.notAfter.getTime(),
          );
          expect(pfx.byteLength).toBe(0);
          yield* client.closeA1();
          yield* client.releaseDocument(revision.handle);
          yield* client.releaseDocument(revision.handle);
          expect(yield* Effect.flip(client.exportDocument(revision.handle))).toMatchObject({
            _tag: "LocalError",
            code: "unknownHandle",
          });
        }),
      );
      workers[0]?.terminate();
      expect(yield* Effect.flip(client.openDocument(Uint8Array.of(1)))).toMatchObject({
        _tag: "LocalError",
        code: "workerTimeout",
        detail: "heavy",
        workerReason: "requestDeadline",
      });
      const recovery = yield* client.openDocument(createPages(1));
      expect((yield* client.inspectPdf(recovery.handle)).pageCount).toBe(1);
      expect(workers).toHaveLength(2);
    }).pipe(
      Effect.provide(
        localClientLayer(
          () => {
            const worker = createWorker();
            workers.push(worker);
            return worker;
          },
          {
            timeouts: { heavy: Duration.seconds(1) },
          },
        ),
      ),
    ),
  );
}, 15_000);

it("reports a worker entry load failure separately from a request deadline", async () => {
  const failure = await Effect.runPromise(
    LocalClient.use((client) => client.instanceId).pipe(
      Effect.provide(
        localClientLayer(
          () =>
            new Worker(new URL("/__missing_local_worker_probe", location.href), { type: "module" }),
        ),
      ),
      Effect.flip,
    ),
  );
  expect(failure).toMatchObject({
    code: "workerUnavailable",
    workerReason: "WorkerReceiveError",
  });
});

it("transforms and splits immutable revisions through the real worker", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const client = yield* LocalClient;
      const bytes = createPages(2);
      const original = yield* client.openDocument(bytes.slice());
      const { revision } = yield* client.transformPdf(original, [
        { op: "rotate", degrees: 90, pages: [{ start: 0, end: 0 }] },
      ]);
      expect(revision.handle).not.toBe(original.handle);
      expect((yield* client.inspectPdf(revision.handle)).pages[0]?.rotate).toBe(180);
      const { revisions, overBudget } = yield* client.splitPdf(revision, {
        kind: "maxBytes",
        maxBytes: 1,
      });
      expect(overBudget).toEqual([0, 1]);
      expect(revisions).toHaveLength(2);
      for (const part of revisions) {
        expect((yield* client.inspectPdf(part.handle)).pageCount).toBe(1);
        yield* client.releaseDocument(part.handle);
      }
      expect(yield* client.exportDocument(original.handle)).toEqual(bytes);
      yield* client.releaseDocument(revision.handle);
      yield* client.releaseDocument(original.handle);
    }).pipe(Effect.provide(localClientLayer(createWorker))),
  );
});

it("rejects a skewed Hello and transfers a 16 MiB document over the native RPC protocol", async () => {
  const worker = createWorker();
  const protocol = RpcClient.layerProtocolWorker({ size: 1 }).pipe(
    Layer.provide(BrowserWorker.layer(() => worker)),
  );

  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        yield* Effect.addFinalizer(() => Effect.sync(() => worker.terminate()));
        yield* Effect.gen(function* () {
          const rpc = yield* RpcClient.make(LocalRpcs);
          expect(yield* Effect.flip(rpc.Hello({ version: PROTOCOL_VERSION + 1 }))).toMatchObject({
            _tag: "LocalError",
            code: "protocolMismatch",
          });
          expect((yield* rpc.Hello({ version: PROTOCOL_VERSION })).version).toBe(PROTOCOL_VERSION);

          const byteLength = 16 * 1024 * 1024;
          const bytes = new Uint8Array(byteLength).fill(53);
          const started = performance.now();
          const revision = yield* rpc.DocumentsOpen({ bytes });
          const opened = performance.now();
          expect(bytes.buffer.byteLength).toBe(0);
          expect(revision.byteLength).toBe(byteLength);

          const exported = yield* rpc.DocumentsExport({ handle: revision.handle });
          const finished = performance.now();
          expect(exported.byteLength).toBe(byteLength);
          expect(exported.every((byte) => byte === 53)).toBe(true);
          yield* rpc.DocumentsRelease({ handle: revision.handle });
          console.info({
            documentMiB: byteLength / (1024 * 1024),
            openMilliseconds: opened - started,
            exportMilliseconds: finished - opened,
          });
        }).pipe(Effect.provide(protocol));
      }),
    ).pipe(Effect.timeout("10 seconds")),
  );
}, 15_000);

it("prepares, confirms, exports, and verifies in the real worker with network blocked", async () => {
  const sourceUrl = new URL(
    "../../../crates/pdf/tests/fixtures/pdf/helvetica-winansi.pdf",
    import.meta.url,
  );
  await Effect.runPromise(
    Effect.gen(function* () {
      const client = yield* LocalClient;
      const load = (url: URL | string) =>
        Effect.promise(async () => new Uint8Array(await (await fetch(url)).arrayBuffer()));
      const [pdf, pfx] = yield* Effect.all([load(sourceUrl), load(ecpfUrl)]);
      yield* client.instanceId;
      yield* Effect.acquireRelease(
        Effect.promise(() => commands.blockLocalRuntimeNetwork(true)),
        () => Effect.promise(() => commands.blockLocalRuntimeNetwork(false)),
      );
      const source = yield* client.openDocument(pdf, { transfer: false });
      const session = yield* client.openA1({
        pfx: Redacted.make(pfx),
        password: Redacted.make("changeit"),
      });
      const prepared = yield* client.preparePdf(source, {
        session,
        field: { kind: "create", name: "Approval", page: 0, rect: [40, 40, 260, 88] },
        appearance: { kind: "visible" },
        policy: "cades",
      });
      expect(prepared.widget).toEqual({ kind: "visible", page: 0, rect: [40, 40, 260, 88] });
      if (prepared.widget.kind !== "visible")
        return yield* Effect.die("Expected a visible widget.");
      const canvas = document.createElement("canvas");
      const viewport = yield* paintPage(canvas, {
        handle: prepared.previewRevision.handle,
        pageIndex: prepared.widget.page,
        scale: 2,
        rotation: 90,
      });
      const widgetPixels = pdfToCanvasRect(viewport, prepared.widget.rect);
      expect(canvasToPdfRect(viewport, widgetPixels)).toEqual(prepared.widget.rect);
      const [left, top, right, bottom] = widgetPixels;
      expect(left).toBeGreaterThanOrEqual(0);
      expect(top).toBeGreaterThanOrEqual(0);
      expect(right).toBeLessThanOrEqual(canvas.width);
      expect(bottom).toBeLessThanOrEqual(canvas.height);
      const region = canvas.getContext("2d")?.getImageData(left, top, right - left, bottom - top);
      expect(region?.data.some((channel, index) => index % 4 !== 3 && channel < 100)).toBe(true);
      const preview = yield* client.exportDocument(prepared.previewRevision.handle);
      const receipt = yield* client.confirmPdf(prepared.preparationId);
      expect(yield* client.confirmPdf(prepared.preparationId)).toEqual(receipt);
      const signed = yield* client.exportDocument(receipt.signedRevision.handle);
      expect(signed.byteLength).toBe(preview.byteLength);
      expect(signed.subarray(0, pdf.byteLength)).toEqual(pdf);
      expect((yield* client.verifyPdf(receipt.signedRevision)).signatures).toMatchObject([
        {
          fieldName: "Approval",
          integrity: "valid",
          coverage: { kind: "wholeFile", bytesAfter: 0 },
          signer: { holderKind: "e-cpf" },
          trust: "notEvaluated",
        },
      ]);
      yield* client.releasePdf(prepared.preparationId);
      yield* client.releasePdf(prepared.preparationId);
      expect(yield* Effect.flip(client.confirmPdf(prepared.preparationId))).toMatchObject({
        code: "preparationUnknown",
      });
    }).pipe(Effect.scoped, Effect.provide(localClientLayer(createWorker))),
  );
}, 30_000);

it("selects and searches worker text, filters links and reports degraded previews", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const client = yield* LocalClient;
      expect(yield* client.capabilities).toContain("PdfReadPage");
      const content =
        "BT /F 16 Tf 10 60 Td (Hello hello) Tj ET BT /F 10 Tf 10 35 Td (Valor) Tj ET BT /F 10 Tf 75 35 Td (total) Tj ET BT /F 10 Tf 10 12 Td (devido hoje) Tj ET q 10 0 0 10 0 0 cm BI /W 100000 /H 100000 /CS /G /BPC 8 /F /AHx ID 80> EI Q";
      const source = yield* client.openDocument(
        pdfObjects([
          "<< /Type /Catalog /Pages 2 0 R >>",
          "<< /Type /Pages /Count 2 /Kids [3 0 R 6 0 R] >>",
          "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] /Resources << /Font << /F 4 0 R >> >> /Contents 5 0 R /Annots [7 0 R 8 0 R 9 0 R] >>",
          "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
          `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
          "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] >>",
          "<< /Subtype /Link /Rect [10 10 40 20] /A << /S /URI /URI (https://example.org/) >> >>",
          "<< /Subtype /Link /Rect [50 10 80 20] /Dest [6 0 R /Fit] >>",
          "<< /Subtype /Link /Rect [90 10 110 20] /A << /S /URI /URI (javascript:bad) >> >>",
        ]),
      );
      const input = { handle: source.handle, pageIndex: 0, scale: 2 };
      const page = yield* client.readPage({ handle: source.handle, pageIndex: 0 });
      expect(page.diagnostics.glyphs).toBeGreaterThan(0);
      const canvas = document.createElement("canvas");
      const painted = yield* paintPage(canvas, input);
      expect(painted.diagnostics.substitutedImages).toBe(1);
      const unavailable = document.createElement("canvas");
      unavailable.transferControlToOffscreen();
      expect((yield* Effect.flip(paintPage(unavailable, input))).code).toBe("canvasUnavailable");
      const container = yield* Effect.acquireRelease(
        Effect.sync(() => document.body.appendChild(document.createElement("div"))),
        (node) => Effect.sync(() => node.remove()),
      );
      container.style.position = "relative";
      const viewport = { zoom: 2 };
      container.append(textLayer(page, viewport));
      const selection = window.getSelection();
      selection?.selectAllChildren(container);
      expect(selection?.toString()).toContain("Hello hello");
      selection?.removeAllRanges();
      const matches = searchPage(page, viewport, "hELLo");
      expect(matches).toHaveLength(2);
      expect(matches[0]?.x).toBeCloseTo(20);
      expect(page.runs.slice(1).map((run) => run.text)).toEqual(["Valor", "total", "devido hoje"]);
      const first = searchPage(page, viewport, "VALOR total");
      expect(first.map(({ x }) => x)).toEqual([20, 150]);
      const wrapped = searchPage(page, viewport, "total devido");
      expect(wrapped.map(({ x }) => x)).toEqual([150, 20]);
      expect(wrapped[0]?.y).not.toBe(wrapped[1]?.y);
      const selectedWidth = (index: number, from: number, to: number) => {
        const text =
          container.querySelectorAll("span")[index]?.firstChild ?? expect.fail("Missing text run");
        const range = document.createRange();
        range.setStart(text, from);
        range.setEnd(text, to);
        return range.getBoundingClientRect().width;
      };
      expect(wrapped[1]?.width).toBeCloseTo(selectedWidth(3, 0, 6), 1);
      const partial = searchPage(page, viewport, "lor   to");
      expect(partial).toHaveLength(2);
      expect(partial[0]?.width).toBeCloseTo(selectedWidth(1, 2, 5), 1);
      expect(partial[1]?.width).toBeCloseTo(selectedWidth(2, 0, 2), 1);
      expect(searchPage(page, viewport, "Valor devido")).toEqual([]);
      const destinations: Array<number> = [];
      container.append(
        highlightLayer(matches),
        linkLayer(page, viewport, (index) => {
          destinations.push(index);
        }),
      );
      expect(container.querySelectorAll("mark")).toHaveLength(2);
      const links = container.querySelectorAll("a");
      expect(links).toHaveLength(2);
      expect(links[0]?.href).toBe("https://example.org/");
      expect(links[0]?.style.top).toBe("160px");
      links[1]?.click();
      expect(destinations).toEqual([1]);
    }).pipe(Effect.scoped, Effect.provide(localClientLayer(createWorker))),
  );
});

it("rewrites immutable worker revisions and rejects stale input", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const client = yield* LocalClient;
      const revision = yield* client.openDocument(createPages(2));
      const merged = yield* client.mergePdfs([{ revision }, { revision, pageIndexes: [1] }]);
      expect((yield* client.inspectPdf(merged.handle)).pageCount).toBe(3);
      const sanitized = yield* client.sanitizePdf(merged, { stripMetadata: true });
      const redacted = yield* client.redactPdf(sanitized.revision, {
        targets: [{ pageIndex: 0, rects: [[40, 30, 100, 65]] }],
      });
      expect(redacted.redactedPages).toBe(1);
      const optimized = yield* client.optimizePdfToTarget(redacted.revision, 100000);
      expect(optimized.achieved).toBe(true);
      const decrypted = yield* client.decryptPdf(optimized.revision, Redacted.make(""));
      expect((yield* client.inspectPdf(decrypted.handle)).pageCount).toBe(3);
      expect((yield* client.inspectPdf(revision.handle)).pageCount).toBe(2);
      expect(
        (yield* Effect.flip(client.mergePdfs([{ revision: { ...revision, byteLength: 1 } }]))).code,
      ).toBe("preparationStale");
    }).pipe(Effect.provide(localClientLayer(createWorker))),
  );
});
