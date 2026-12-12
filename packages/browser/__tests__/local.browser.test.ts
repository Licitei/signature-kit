import * as BrowserWorker from "@effect/platform-browser/BrowserWorker";
import { Duration, Effect, Layer, Redacted } from "effect";
import * as RpcClient from "effect/rpc/RpcClient";
import { expect, it } from "vitest";
import { commands } from "vitest/browser";
import { createPages } from "../../../tooling/testing/fixtures/local/pdf.js";
import ecpfUrl from "../../../tooling/testing/fixtures/local/ecpf.p12?inline";
import { LocalClient, localClientLayer } from "../src/client.js";
import { LocalRpcs, PROTOCOL_VERSION } from "@signature-kit/engine/rpc";
import { canvasToPdfRect, paintPage, pdfToCanvasRect } from "@signature-kit/browser/viewer";

const createWorker = () =>
  new Worker(new URL("../src/worker.ts", import.meta.url), { type: "module" });

it("uses the real worker with requests blocked after bootstrap and bounds silent termination", async () => {
  const worker = createWorker();
  await Effect.runPromise(
    Effect.gen(function* () {
      const client = yield* LocalClient;
      expect(client.instanceId).toMatch(/^[\da-f-]{36}$/);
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
          const keptRevision = yield* client.openDocument(kept);
          expect(kept.byteLength).toBe(3);
          yield* client.releaseDocument(keptRevision.handle);
          const moved = Uint8Array.of(7, 8, 9);
          const movedRevision = yield* client.openDocument(moved, { transfer: true });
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
          expect(pfx.byteLength).toBeGreaterThan(0);
          yield* client.closeA1();
          yield* client.releaseDocument(revision.handle);
          yield* client.releaseDocument(revision.handle);
          expect(yield* Effect.flip(client.exportDocument(revision.handle))).toMatchObject({
            _tag: "LocalError",
            code: "unknownHandle",
          });

          worker.terminate();
          expect(yield* Effect.flip(client.openDocument(Uint8Array.of(1)))).toMatchObject({
            _tag: "LocalError",
            code: "workerUnavailable",
            workerReason: "requestDeadline",
          });
        }),
      );
    }).pipe(
      Effect.provide(localClientLayer(() => worker, { requestTimeout: Duration.seconds(3) })),
    ),
  );
}, 15_000);

it("reports a worker entry load failure separately from a request deadline", async () => {
  const failure = await Effect.runPromise(
    Effect.service(LocalClient).pipe(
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
          const hello = yield* rpc.Hello({ version: PROTOCOL_VERSION });
          expect(hello.telemetry).toBe(false);
          expect(yield* rpc.TelemetryDrain(undefined)).toEqual({
            spans: [],
            bytes: 0,
            droppedSpans: 0,
            droppedAttributes: 0,
          });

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
      yield* Effect.acquireRelease(
        Effect.promise(() => commands.blockLocalRuntimeNetwork(true)),
        () => Effect.promise(() => commands.blockLocalRuntimeNetwork(false)),
      );
      const source = yield* client.openDocument(pdf);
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
