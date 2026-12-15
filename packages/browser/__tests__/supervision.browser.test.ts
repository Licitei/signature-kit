import { expect, it } from "vitest";
import { Duration, Effect, Exit, ManagedRuntime, Redacted } from "effect";
import { Document, Page, Text } from "@signature-kit/engine/compose";
import { isSignatureKitError } from "@signature-kit/engine/errors";
import {
  createSignatureKit,
  createPlacementController,
  LocalClient,
  PdfRect,
  SignatureKit,
  toVisibleRect,
} from "@signature-kit/browser";
import { localClientLayer } from "@signature-kit/browser/client";
import { createViewerController, paintPage } from "@signature-kit/browser/viewer";
import { createPages } from "../../../tooling/testing/fixtures/local/pdf.js";
import pfxUrl from "../../../tooling/testing/fixtures/cosign/ecpf.p12?url&inline";

const tools = () => new Worker(new URL("../src/worker.ts", import.meta.url), { type: "module" });
const twoWorkers = {
  createToolsWorker: tools,
  createSignerWorker: () =>
    new Worker(new URL("../src/signing-worker.ts", import.meta.url), { type: "module" }),
};
const credentials = async () => ({
  pfx: Redacted.make(new Uint8Array(await (await fetch(pfxUrl)).arrayBuffer())),
  password: Redacted.make("changeit"),
});
const block = (name: string, milliseconds: number) =>
  new Promise<void>((resolve) => {
    const channel = new BroadcastChannel(name);
    channel.addEventListener("message", ({ data }: MessageEvent<unknown>) => {
      if (data !== "busy") return;
      channel.close();
      resolve();
    });
    channel.postMessage(milliseconds);
  });

it("keeps a busy tools worker and its open handles when its calls are interrupted", async () => {
  const name = crypto.randomUUID();
  const lifecycle: string[] = [];
  let starts = 0;
  await using runtime = ManagedRuntime.make(
    localClientLayer(
      () =>
        starts++ === 0
          ? new Worker(new URL("./block-worker.ts", import.meta.url), { type: "module", name })
          : tools(),
      { onLifecycle: ({ type }) => lifecycle.push(type) },
    ),
  );
  const client = await runtime.runPromise(Effect.service(LocalClient));
  const id = client.instanceId;
  const revision = await runtime.runPromise(client.openDocument(createPages(2)));
  await block(name, 1500);
  const contested = runtime.runPromise(client.inspectPdf(revision.handle));
  const first = new AbortController();
  const interrupted = runtime.runPromiseExit(
    client.readPage({ handle: revision.handle, pageIndex: 0 }),
    { signal: first.signal },
  );
  first.abort();
  expect(Exit.hasInterrupts(await interrupted)).toBe(true);
  expect((await contested).pageCount).toBe(2);
  await block(name, 1500);
  const second = new AbortController();
  const alone = runtime.runPromiseExit(client.readPage({ handle: revision.handle, pageIndex: 1 }), {
    signal: second.signal,
  });
  second.abort();
  expect(Exit.hasInterrupts(await alone)).toBe(true);
  await new Promise((resolve) => setTimeout(resolve, 2500));
  expect((await runtime.runPromise(client.inspectPdf(revision.handle))).pageCount).toBe(2);
  expect(client.instanceId).toBe(id);
  expect(starts).toBe(1);
  expect(lifecycle).not.toContain("worker.crashed");
  await runtime.runPromise(client.releaseDocument(revision.handle));
}, 20000);

it("releases handles from replaced workers as no-ops and reopens viewer sources", async () => {
  const crashing = new Worker(new URL("./crash-worker.ts", import.meta.url), { type: "module" });
  crashing.addEventListener("error", (error) => error.preventDefault());
  let starts = 0;
  await using runtime = ManagedRuntime.make(
    localClientLayer(() => (starts++ === 0 ? crashing : tools())),
  );
  const client = await runtime.runPromise(Effect.service(LocalClient));
  const id = client.instanceId;
  const revision = await runtime.runPromise(client.openDocument(createPages(1)));
  const viewer = createViewerController({ runtime, source: createPages(2) });
  await viewer.open();
  expect(viewer.getState()).toMatchObject({ status: "ready", pageCount: 2 });
  crashing.postMessage("crash");
  await expect.poll(() => client.instanceId, { timeout: 8000 }).not.toBe(id);
  await runtime.runPromise(client.releaseDocument(revision.handle));
  await runtime.runPromise(client.releaseDocument(revision.handle));
  const host = document.createElement("div");
  await viewer.attach(host);
  expect(viewer.getState()).toMatchObject({ status: "ready", mounted: true, pageCount: 2 });
  expect(host.querySelector("canvas")).toBeTruthy();
  await viewer.close();
  expect(host.childElementCount).toBe(0);
  expect(starts).toBe(2);
}, 20000);

it("keeps an idle tools worker alive while documents are open and evicts it once released", async () => {
  const lifecycle: string[] = [];
  await using runtime = ManagedRuntime.make(
    localClientLayer(tools, {
      idleTimeoutMs: 100,
      onLifecycle: ({ type }) => lifecycle.push(type),
    }),
  );
  const client = await runtime.runPromise(Effect.service(LocalClient));
  const revision = await runtime.runPromise(client.openDocument(createPages(1)));
  await new Promise((resolve) => setTimeout(resolve, 500));
  expect(lifecycle).not.toContain("worker.disposed");
  expect((await runtime.runPromise(client.inspectPdf(revision.handle))).pageCount).toBe(1);
  await runtime.runPromise(client.releaseDocument(revision.handle));
  await expect.poll(() => lifecycle, { timeout: 5000 }).toContain("worker.disposed");
  await runtime.runPromise(client.releaseDocument(revision.handle));
  expect(lifecycle.filter((type) => type === "worker.starting")).toHaveLength(1);
}, 15000);

it("retries thumbnails after a failed open and serves keyed sources with abort signals", async () => {
  const failed = tools();
  let starts = 0;
  await using kit = createSignatureKit({
    workers: () => (starts++ === 0 ? failed : tools()),
    timeouts: { heavy: Duration.seconds(1) },
  });
  await kit.runPromise(Effect.void);
  failed.terminate();
  const single = kit.thumbnails.create({ source: createPages(1) });
  await expect(single.acquire(0)).rejects.toMatchObject({ code: "workerTimeout" });
  const recovered = await single.acquire(0);
  expect([recovered.width, recovered.height]).toEqual([30, 45]);
  recovered.release();
  expect(starts).toBe(2);
  const cache = kit.thumbnails.create({});
  await expect(cache.acquire(0)).rejects.toMatchObject({ code: "operationUnavailable" });
  const one = createPages(1);
  const two = createPages(2);
  const [a, b] = await Promise.all([
    cache.acquireFor("one", one, 0),
    cache.acquireFor("two", two, 1, { scale: 0.5 }),
  ]);
  expect(a.url).not.toBe(b.url);
  expect([b.width, b.height]).toEqual([60, 90]);
  const again = await cache.acquireFor("one", one, 0);
  expect(again.url).toBe(a.url);
  again.release();
  const aborted = new AbortController();
  aborted.abort();
  await expect(cache.acquireFor("two", two, 0, { signal: aborted.signal })).rejects.toMatchObject({
    name: "AbortError",
  });
  const controller = new AbortController();
  const pending = cache.acquireFor("two", two, 0, { signal: controller.signal });
  controller.abort();
  await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  const retried = await cache.acquireFor("two", two, 0);
  expect([retried.width, retried.height]).toEqual([30, 45]);
  retried.release();
  a.release();
  await cache.releaseSource("one");
  await expect(fetch(a.url)).rejects.toBeDefined();
  expect((await fetch(b.url)).ok).toBe(true);
  b.release();
  await cache.close();
  await expect(fetch(b.url)).rejects.toBeDefined();
}, 20000);

it("starts the signer worker only for signing and shares one runtime with Effect callers", async () => {
  const lifecycle: string[] = [];
  await using kit = createSignatureKit({
    workers: twoWorkers,
    onLifecycle: ({ worker, type }) => lifecycle.push(worker + " " + type),
  });
  const pdf = await kit.documents.compose({ document: Document(Page([Text("Only tools")])) });
  expect(new TextDecoder().decode(pdf.subarray(0, 5))).toBe("%PDF-");
  const rows = await kit.runPromise(
    LocalClient.use((client) => client.parseCsv(new TextEncoder().encode("a,b\n1,2"))),
  );
  expect(rows).toBeDefined();
  const composed = await kit.runPromise(
    SignatureKit.use(({ documents }) => documents.compose(Document(Page([Text("Effect")])))),
  );
  expect(composed.byteLength).toBeGreaterThan(0);
  expect(lifecycle.filter((event) => event.startsWith("signer"))).toEqual([]);
  expect(kit.runtime).toBeDefined();
  const details = await kit.signer.readA1(await credentials());
  expect(details.cpf).toBeTruthy();
  expect(lifecycle).toContain("signer worker.ready");
  await kit.dispose();
  expect(lifecycle).toContain("signer worker.disposed");
}, 20000);

it("provides the Effect-native service from SignatureKit.layer", async () => {
  await using runtime = ManagedRuntime.make(SignatureKit.layer({ workers: tools }));
  const pdf = await runtime.runPromise(
    SignatureKit.use(({ documents }) => documents.compose(Document(Page([Text("Layer")])))),
  );
  expect(new TextDecoder().decode(pdf.subarray(0, 5))).toBe("%PDF-");
  const capabilities = await runtime.runPromise(
    SignatureKit.use(({ client }) => Effect.succeed(client.capabilities)),
  );
  expect(capabilities).toContain("PdfRenderPage");
});

it("rejects work on disposed kits with runtimeClosed and ignores attachments after close", async () => {
  const kit = createSignatureKit({ workers: tools });
  const placement = kit.placement.create({
    viewport: { width: 100, height: 100, transform: [1, 0, 0, -1, 0, 100] },
    page: { pageIndex: 0, mediaBox: [0, 0, 100, 100], cropBox: [0, 0, 100, 100], rotate: 0 },
    initial: { name: "Signer", pageIndex: 0, rect: PdfRect([10, 10, 50, 30]) },
  });
  await kit.dispose();
  const host = document.createElement("div");
  expect(placement.attach(host)).toBeTypeOf("function");
  expect(host.childElementCount).toBe(0);
  const error = await kit.documents.compose({ document: Document(Page([Text("Closed")])) }).then(
    () => undefined,
    (cause: unknown) => cause,
  );
  expect(isSignatureKitError(error)).toBe(true);
  expect(error).toMatchObject({ _tag: "LocalError", code: "runtimeClosed" });
  await expect(kit.viewer.create({ source: createPages(1) }).open()).rejects.toMatchObject({
    code: "runtimeClosed",
  });
  const closed = createPlacementController({
    viewport: { width: 100, height: 100, transform: [1, 0, 0, -1, 0, 100] },
    page: { pageIndex: 0, mediaBox: [0, 0, 100, 100], cropBox: [0, 0, 100, 100], rotate: 0 },
    initial: { name: "Signer", pageIndex: 0, rect: PdfRect([10, 10, 50, 30]) },
  });
  await closed.close();
  expect(closed.attach(host)).toBeTypeOf("function");
  expect(host.childElementCount).toBe(0);
});

it("converts placements to visibleRect fields that sign at the same PDF rectangle", async () => {
  await using kit = createSignatureKit({ workers: twoWorkers });
  const client = await kit.runPromise(Effect.service(LocalClient));
  const pdf = createPages(1);
  const revision = await kit.runPromise(client.openDocument(pdf, { transfer: false }));
  const viewport = await kit.runPromise(
    paintPage(document.createElement("canvas"), {
      handle: revision.handle,
      pageIndex: 0,
      scale: 2,
    }),
  );
  const read = await kit.runPromise(client.readPage({ handle: revision.handle, pageIndex: 0 }));
  await kit.runPromise(client.releaseDocument(revision.handle));
  const placement = { name: "Visible", pageIndex: 0, rect: PdfRect([40, 20, 140, 120]) };
  const fromViewport = toVisibleRect(placement, viewport);
  const fromPage = toVisibleRect(placement, { pageIndex: read.pageIndex, ...read.page });
  expect(fromPage).toEqual({
    kind: "visibleRect",
    name: "Visible",
    pageIndex: 0,
    x: 10,
    y: 20,
    width: 100,
    height: 100,
  });
  const keys: ReadonlyArray<"x" | "y" | "width" | "height"> = ["x", "y", "width", "height"];
  for (const key of keys) expect(fromViewport[key]).toBeCloseTo(fromPage[key], 6);
  const controller = createPlacementController({
    viewport,
    page: { pageIndex: read.pageIndex, ...read.page },
    initial: placement,
  });
  expect(controller.toVisibleRect()).toEqual(fromViewport);
  await controller.close();
  const signed = await kit.signer.signPdf(await credentials(), { pdf, field: fromPage });
  const output = await kit.runPromise(client.openDocument(signed.pdf));
  const report = await kit.runPromise(client.pdfSignatureFields(output));
  const widget = report.fields.find((field) => field.name === "Visible")?.widgets[0]?.rect;
  expect(widget).toBeDefined();
  for (const [index, value] of placement.rect.entries())
    expect(widget?.[index]).toBeCloseTo(value, 3);
}, 30000);
