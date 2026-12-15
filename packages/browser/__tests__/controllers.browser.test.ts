import { expect, it } from "vitest";
import { userEvent } from "vitest/browser";
import { Effect, ManagedRuntime, Redacted, Stream } from "effect";
import { Document, Page, Text } from "@signature-kit/engine/compose";
import { stampConfig } from "@signature-kit/engine/stamp";
import {
  createAnonymousPostHogSink,
  createSignatureKit,
  createPlacementController,
  createPageTransform,
  PdfRect,
  LocalClient,
  toSignatureField,
  type SignatureKitEvent,
  type RegisteredFont,
} from "@signature-kit/browser";
import { createPages } from "../../../tooling/testing/fixtures/local/pdf.js";
import { renderThumbnail } from "../src/thumbnails.js";
import lockedUrl from "./locked.pdf?url";
import fontUrl from "pdfjs-dist/standard_fonts/LiberationSans-Regular.ttf?url";
import pfxUrl from "../../../tooling/testing/fixtures/cosign/ecpf.p12?url&inline";

const worker = () => new Worker(new URL("../src/worker.ts", import.meta.url), { type: "module" });

it("keeps local lifecycle events at zero sample rate and shares the kit runtime with Effect", async () => {
  const lifecycle: string[] = [];
  const telemetry: string[] = [];
  await using kit = createSignatureKit({ telemetry: { sampleRate: 0, errorSampleRate: 0 } });
  kit.lifecycle.subscribe((event) => lifecycle.push(event.worker + " " + event.type));
  kit.telemetry.subscribe((event) => telemetry.push(event.type));
  const viewer = kit.viewer.create({ source: createPages(2) });
  expect(lifecycle).toEqual([]);
  const statuses: string[] = [];
  const stop = viewer.subscribe((state) => statuses.push(state.status));
  await viewer.open();
  expect(viewer.getState()).toMatchObject({ status: "ready", mounted: false, pageCount: 2 });
  expect(statuses).toEqual(["loading", "ready"]);
  stop();
  await using runtime = ManagedRuntime.make(kit.layer);
  expect((await runtime.runPromise(Effect.service(LocalClient))).capabilities).toContain(
    "PdfRenderPage",
  );
  const first = document.createElement("div");
  const second = document.createElement("div");
  await viewer.attach(first);
  const canvas = first.querySelector("canvas") ?? expect.fail("Missing canvas");
  expect(canvas.width).toBe(Math.round(120 * Math.min(window.devicePixelRatio || 1, 2)));
  await viewer.detach();
  expect(canvas.width).toBe(0);
  expect(first.childElementCount).toBe(0);
  await viewer.attach(second);
  expect(statuses).toEqual(["loading", "ready"]);
  expect(second.querySelector("canvas")).toBeTruthy();
  await kit.dispose();
  expect(second.childElementCount).toBe(0);
  expect(telemetry).toEqual([]);
  for (const name of ["tools", "signer"])
    expect(lifecycle.filter((item) => item.startsWith(name))).toEqual([
      name + " worker.starting",
      name + " worker.ready",
      name + " worker.disposed",
    ]);
}, 15000);

it("cancels a cold attachment and reports document errors to synchronous subscribers", async () => {
  await using kit = createSignatureKit({ workers: worker });
  const viewer = kit.viewer.create({ source: createPages(1) });
  const host = document.createElement("div");
  const attaching = viewer.attach(host);
  await viewer.detach();
  await attaching;
  expect(viewer.getState()).toMatchObject({ mounted: false, rendering: false, status: "idle" });
  expect(host.childElementCount).toBe(0);
  await viewer.attach(host);
  expect(host.childElementCount).toBe(1);
  const invalid = kit.viewer.create({ source: new Uint8Array([1, 2, 3]) });
  const seen: string[] = [];
  invalid.subscribe((state) => seen.push(state.status));
  await expect(invalid.open()).rejects.toBeDefined();
  expect(seen).toEqual(["loading", "error"]);
  expect(invalid.getState().error).toBeDefined();
});

it("retains the locked revision for retries and unlocks it before attaching", async () => {
  await using kit = createSignatureKit({ workers: worker });
  const viewer = kit.viewer.create({ source: await (await fetch(lockedUrl)).blob() });
  await viewer.open();
  expect(viewer.getState().status).toBe("passwordRequired");
  await expect(viewer.unlock("invalid")).rejects.toMatchObject({ code: "pdfWrongPassword" });
  expect(viewer.getState()).toMatchObject({
    status: "passwordRequired",
    error: { code: "pdfWrongPassword" },
  });
  await viewer.unlock("open-viewer");
  expect(viewer.getState()).toMatchObject({ status: "ready", error: null, pageCount: 1 });
  const host = document.createElement("div");
  await viewer.attach(host);
  expect(host.querySelector("canvas")).toBeTruthy();
});

it("shares concurrent leases, evicts unpinned URLs and clears the canvas on success and failure", async () => {
  const events: string[] = [];
  await using kit = createSignatureKit({
    workers: worker,
    telemetry: { sampleRate: 1, onEvent: (event) => events.push(event.type) },
  });
  const source = createPages(2);
  const cache = kit.thumbnails.create({ source, maxBytes: 1 });
  const [one, two] = await Promise.all([cache.acquire(0), cache.acquire(0)]);
  expect(two.url).toBe(one.url);
  expect([one.width, one.height]).toEqual([30, 45]);
  one.release();
  one.release();
  expect((await fetch(two.url)).ok).toBe(true);
  two.release();
  await expect(fetch(one.url)).rejects.toBeDefined();
  const next = await cache.acquire(0);
  expect(next.url).not.toBe(one.url);
  next.release();
  expect(events).toEqual(["pdf.rendered", "pdf.rendered"]);
  const warm = kit.thumbnails.create({ source });
  const a = await warm.acquire(0);
  const size = (await (await fetch(a.url)).blob()).size;
  const lru = kit.thumbnails.create({ source: createPages(3), maxBytes: 2 * size });
  const oldest = await lru.acquire(0);
  oldest.release();
  const middle = await lru.acquire(1);
  middle.release();
  const refreshed = await lru.acquire(0);
  refreshed.release();
  const last = await lru.acquire(2);
  last.release();
  expect((await fetch(oldest.url)).ok).toBe(true);
  await expect(fetch(middle.url)).rejects.toBeDefined();
  a.release();
  source.fill(0);
  const hit = await warm.acquire(0);
  expect(hit.url).toBe(a.url);
  hit.release();
  const page = await warm.acquire(1);
  page.release();
  await warm.close();
  await expect(fetch(page.url)).rejects.toBeDefined();
  await using runtime = ManagedRuntime.make(kit.layer);
  const client = await runtime.runPromise(Effect.service(LocalClient));
  const revision = await runtime.runPromise(client.openDocument(createPages(1)));
  const canvas = document.createElement("canvas");
  const image = await runtime.runPromise(renderThumbnail(canvas, revision, 0, 1));
  URL.revokeObjectURL(image.url);
  expect([canvas.width, canvas.height]).toEqual([0, 0]);
  canvas.width = canvas.height = 100;
  await expect(runtime.runPromise(renderThumbnail(canvas, revision, 4, 1))).rejects.toBeDefined();
  expect([canvas.width, canvas.height]).toEqual([0, 0]);
  await runtime.runPromise(client.releaseDocument(revision.handle));
});

it("round trips branded boxes through rotation and drags and resizes in CSS pixels", async ({
  onTestFinished,
}) => {
  const viewport = {
    width: 400,
    height: 200,
    transform: [0, 2, 2, 0, -20, -40],
  } satisfies Parameters<typeof createPageTransform>[0];
  const transform = createPageTransform(viewport, { width: 200, height: 100 });
  const rect = PdfRect([30, 30, 60, 90]);
  expect(transform.pdfToVisible(rect)).toEqual([20, 10, 80, 40]);
  expect(transform.visibleToPdf(transform.pdfToVisible(rect))).toEqual(rect);
  expect(transform.canvasToPdf(transform.pdfToCanvas(rect))).toEqual(rect);
  const host = document.body.appendChild(document.createElement("div"));
  onTestFinished(() => host.remove());
  host.style.cssText = "width:200px;height:100px";
  await using controller = createPlacementController({
    viewport,
    initial: { name: "Client", pageIndex: 2, rect },
  });
  const detach = controller.attach(host);
  const overlay = host.firstElementChild ?? expect.fail("Missing placement");
  const resize = overlay.firstElementChild ?? expect.fail("Missing resize handle");
  const updates: unknown[] = [];
  const stop = controller.subscribe((value) => updates.push(value.rect));
  await userEvent.dragAndDrop(overlay, host);
  const moved = controller.getState();
  expect(moved.rect).not.toEqual(rect);
  expect(updates.length).toBeGreaterThan(0);
  stop();
  const count = updates.length;
  await userEvent.dragAndDrop(resize, host);
  expect(controller.getState().rect).not.toEqual(moved.rect);
  expect(updates).toHaveLength(count);
  expect(toSignatureField(controller.getState())).toEqual({
    name: "Client",
    page: 2,
    rect: controller.getState().rect,
  });
  detach();
  expect(host.childElementCount).toBe(0);
});

it("transfers a custom font once and reuses the worker face for repeated compositions", async () => {
  await using kit = createSignatureKit({ workers: worker });
  const bytes = new Uint8Array(await (await fetch(fontUrl)).arrayBuffer());
  const font = { family: "Brand", weight: 400, style: "normal", bytes } satisfies RegisteredFont;
  const bounds = (pdf: Uint8Array) =>
    new TextDecoder().decode(pdf).match(/\/FontBBox \[[^\]]+\]/)?.[0];
  const document = Document(Page([Text("Hello")]));
  const theme = { fontFamily: "Brand" };
  const expected = bounds(
    await kit.documents.compose({ document, options: { theme, fonts: [font] } }),
  );
  expect(expected).toBeDefined();
  expect(bounds(await kit.documents.compose({ document }))).not.toEqual(expected);
  await kit.documents.registerFonts([font]);
  expect(bytes.byteLength).toBe(0);
  for (const text of ["Hello", "Again"]) {
    const pdf = await kit.documents.compose({
      document: Document(Page([Text(text)])),
      options: { theme: { fontFamily: "Brand" } },
    });
    expect(bounds(pdf)).toEqual(expected);
  }
});

it("posts via fetch without same-origin credentials or a referrer", async ({ onTestFinished }) => {
  const host = location.origin;
  document.cookie = "kitCookie=private; Path=/";
  onTestFinished(() => {
    document.cookie = "kitCookie=; Path=/; Max-Age=0";
  });
  expect(document.cookie).toContain("kitCookie=private");
  const sink = createAnonymousPostHogSink({ apiKey: "public", host });
  const event: SignatureKitEvent = {
    type: "pdf.rendered",
    schemaVersion: 1,
    engineVersion: "2",
    operationId: "secret",
    timestamp: 1,
    durationMs: 10,
    pageBucket: "1",
  };
  const types: unknown[] = [];
  const observer = new PerformanceObserver((list) => {
    for (const entry of list.getEntriesByName(host + "/capture/"))
      if ("initiatorType" in entry) types.push(entry.initiatorType);
  });
  observer.observe({ type: "resource" });
  onTestFinished(() => observer.disconnect());
  await sink(event);
  await expect.poll(() => types).toEqual(["fetch"]);
});

it("closes the viewer store and change stream even when a subscriber throws", async () => {
  await using kit = createSignatureKit({ workers: worker });
  const viewer = kit.viewer.create({ source: createPages(1) });
  const statuses: string[] = [];
  viewer.subscribe(() => {
    throw new Error("subscriber failed");
  });
  viewer.subscribe((state) => statuses.push(state.status));
  const changes = Effect.runPromise(Stream.runCollect(viewer.changes));
  await viewer.open();
  await viewer.close();
  expect(statuses).toEqual(["loading", "ready", "idle"]);
  expect(viewer.getState()).toMatchObject({ closed: true, status: "idle" });
  await expect(changes).resolves.toBeDefined();
  await expect(viewer.open()).rejects.toMatchObject({ code: "runtimeClosed" });
});

it("registers font aliases that share one backing buffer without detaching it", async () => {
  await using kit = createSignatureKit({ workers: worker });
  const bytes = new Uint8Array(await (await fetch(fontUrl)).arrayBuffer());
  const fonts = [
    { family: "Alias One", weight: 400, style: "normal", bytes },
    { family: "Alias Two", weight: 400, style: "normal", bytes },
  ] satisfies ReadonlyArray<RegisteredFont>;
  await kit.documents.registerFonts(fonts);
  expect(bytes.byteLength).toBeGreaterThan(0);
  const bounds = (pdf: Uint8Array) =>
    new TextDecoder().decode(pdf).match(/\/FontBBox \[[^\]]+\]/)?.[0];
  const [one, two] = await Promise.all(
    ["Alias One", "Alias Two"].map((fontFamily) =>
      kit.documents.compose({
        document: Document(Page([Text("Hello")])),
        options: { theme: { fontFamily } },
      }),
    ),
  );
  expect(bounds(one ?? expect.fail("missing pdf"))).toBeDefined();
  expect(bounds(one ?? expect.fail("missing pdf"))).toEqual(
    bounds(two ?? expect.fail("missing pdf")),
  );
});

it("signs PDFs with a custom registered stamp fontFamily across the two-worker kit", async () => {
  const twoWorkers = {
    createToolsWorker: () =>
      new Worker(new URL("../src/worker.ts", import.meta.url), { type: "module" }),
    createSignerWorker: () =>
      new Worker(new URL("../src/signing-worker.ts", import.meta.url), { type: "module" }),
  };
  await using kit = createSignatureKit({ workers: twoWorkers });
  const [fontBytes, pfx] = await Promise.all([
    fetch(fontUrl).then((response) =>
      response.arrayBuffer().then((buffer) => new Uint8Array(buffer)),
    ),
    fetch(pfxUrl).then((response) =>
      response.arrayBuffer().then((buffer) => new Uint8Array(buffer)),
    ),
  ]);
  await kit.documents.registerFonts([
    { family: "BrandCustom", weight: 400, style: "normal", bytes: fontBytes },
    { family: "BrandCustom", weight: 700, style: "normal", bytes: fontBytes },
  ]);
  const pdf = await kit.documents.compose({
    document: Document(Page([Text("Contrato")])),
    options: { theme: { fontFamily: "BrandCustom" } },
  });
  const signed = await kit.signer.signPdf(
    { pfx: Redacted.make(pfx), password: Redacted.make("changeit") },
    {
      pdf,
      field: { kind: "lastPage", size: { width: 220, height: 70 } },
      stamp: { ...stampConfig("classic"), fontFamily: "BrandCustom" },
    },
  );
  expect(signed.pdf.byteLength).toBeGreaterThan(pdf.byteLength);
  expect(signed.receipt.fieldName).toBeDefined();
});
