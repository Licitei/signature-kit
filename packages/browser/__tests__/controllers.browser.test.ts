import { expect, it } from "vitest";
import { userEvent } from "vitest/browser";
import { Effect, ManagedRuntime, Redacted, Stream } from "effect";
import { Document, Page, Text } from "@signature-kit/engine/compose";
import { stampConfig } from "@signature-kit/engine/stamp";
import {
  fromVisible,
  pageSize,
  toVisible,
  type PlacementPage,
} from "@signature-kit/engine/placement";
import { displayListViewport } from "@signature-kit/engine/rpc";
import { signatureFieldsFor } from "@signature-kit/engine/signature-placement";
import {
  createAnonymousPostHogSink,
  createSignatureKit,
  createPlacementController,
  createPageTransform,
  PdfRect,
  toVisibleRect,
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
  expect(lifecycle).toEqual([
    "tools worker.starting",
    "tools worker.ready",
    "tools worker.disposed",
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
    page: { pageIndex: 2, mediaBox: [0, 0, 300, 300], cropBox: [20, 10, 120, 210], rotate: 90 },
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

const placementViewport = {
  width: 200,
  height: 100,
  transform: [1, 0, 0, -1, 0, 100],
} satisfies Parameters<typeof createPageTransform>[0];
const placementPage = {
  pageIndex: 0,
  mediaBox: [0, 0, 200, 100],
  cropBox: [0, 0, 200, 100],
  rotate: 0,
} satisfies PlacementPage;

const placementHost = (
  onTestFinished: (cleanup: () => void) => void,
  { width, height } = { width: 400, height: 200 },
) => {
  const host = document.body.appendChild(document.createElement("div"));
  onTestFinished(() => host.remove());
  host.style.cssText = `width:${width}px;height:${height}px`;
  return host;
};

const expectRect = (actual: readonly number[], expected: readonly number[]) => {
  expect(actual).toHaveLength(expected.length);
  for (const [index, value] of expected.entries()) expect(actual[index]).toBeCloseTo(value, 6);
};

const pointer = (target: Element, type: string, clientX: number, clientY: number) =>
  target.dispatchEvent(
    new PointerEvent(type, {
      bubbles: true,
      composed: true,
      pointerId: 7,
      pointerType: "touch",
      isPrimary: true,
      button: type === "pointermove" ? -1 : 0,
      clientX,
      clientY,
    }),
  );

it("nudges a focused placement with arrow keys in PDF points and clamps at the page edge", async ({
  onTestFinished,
}) => {
  const host = placementHost(onTestFinished);
  await using controller = createPlacementController({
    viewport: placementViewport,
    page: placementPage,
    initial: { name: "Owner", pageIndex: 0, rect: PdfRect([10, 10, 50, 30]) },
    label: "Owner stamp",
  });
  controller.attach(host);
  const overlay = host.querySelector<HTMLElement>("[aria-label='Owner stamp']");
  if (overlay === null) return expect.fail("Missing labelled placement");
  expect(overlay.getAttribute("role")).toBe("button");
  expect(overlay.tabIndex).toBe(0);
  const updates: (readonly number[])[] = [];
  const stop = controller.subscribe((value) => updates.push(value.rect));
  onTestFinished(stop);
  const changes = Effect.runPromise(Stream.runCollect(Stream.take(controller.changes, 3)));
  await userEvent.tab();
  expect(document.activeElement).toBe(overlay);
  await userEvent.keyboard("{ArrowRight}");
  expectRect(controller.getState().rect, [11, 10, 51, 30]);
  await userEvent.keyboard("{Shift>}{ArrowUp}{/Shift}");
  expectRect(controller.getState().rect, [11, 20, 51, 40]);
  expect(Array.from(await changes)).toHaveLength(3);
  await userEvent.keyboard("{Shift>}{ArrowLeft}{ArrowLeft}{/Shift}");
  expectRect(controller.getState().rect, [0, 20, 40, 40]);
  const count = updates.length;
  await userEvent.keyboard("{ArrowLeft}");
  expect(updates).toHaveLength(count);
  for (const _ of Array.from({ length: 7 })) await userEvent.keyboard("{Shift>}{ArrowUp}{/Shift}");
  expectRect(controller.getState().rect, [0, 80, 40, 100]);
  expect(overlay.style.left).toBe("0%");
  expect(overlay.style.top).toBe("0%");
});

it.for([0, 90])(
  "keeps clicks, arrows and drags inside the exact page at fractional scale (rotate %i)",
  async (rotate, { onTestFinished }) => {
    const page = {
      pageIndex: 0,
      mediaBox: [0, 0, 595, 842],
      cropBox: [0, 0, 595, 842],
      rotate,
    } satisfies PlacementPage;
    const viewport = displayListViewport({ view: page.cropBox, rotate, scale: 1.25 }, 1.25);
    const host = placementHost(onTestFinished, viewport);
    await using controller = createPlacementController({
      viewport,
      page,
      initial: { name: "Edge", pageIndex: 0, rect: PdfRect([100, 100, 320, 170]) },
      clickToPlace: true,
      resizable: false,
    });
    controller.attach(host);
    const overlay = host.firstElementChild ?? expect.fail("Missing placement");
    const valid = () =>
      Effect.runPromise(
        signatureFieldsFor(
          [page],
          [{ name: "Edge", placement: { page: 0, rect: controller.getState().rect } }],
        ),
      );
    const visible = () => toVisible(page, controller.getState().rect);
    const { width, height } = pageSize(page);
    await userEvent.click(host, { position: { x: viewport.width - 1, y: viewport.height - 1 } });
    expect(visible()[2]).toBeCloseTo(width, 6);
    expect(visible()[3]).toBeCloseTo(height, 6);
    await expect(valid()).resolves.toHaveLength(1);
    await userEvent.click(host, { position: { x: 1, y: 1 } });
    expectRect(visible().slice(0, 2), [0, 0]);
    await expect(valid()).resolves.toHaveLength(1);
    for (const _ of Array.from({ length: 90 }))
      await userEvent.keyboard("{Shift>}{ArrowRight}{ArrowDown}{/Shift}");
    expect(visible()[2]).toBeCloseTo(width, 6);
    expect(visible()[3]).toBeCloseTo(height, 6);
    await expect(valid()).resolves.toHaveLength(1);
    await userEvent.dragAndDrop(overlay, host, {
      sourcePosition: { x: 2, y: 2 },
      targetPosition: { x: 1, y: 1 },
    });
    expect(visible()[0]).toBeGreaterThanOrEqual(0);
    expect(visible()[1]).toBeGreaterThanOrEqual(0);
    await expect(valid()).resolves.toHaveLength(1);
  },
);

it("renders a fixed-size placement without a resize handle when resizable is false", async ({
  onTestFinished,
}) => {
  const host = placementHost(onTestFinished);
  const rect = PdfRect([20, 20, 60, 40]);
  await using controller = createPlacementController({
    viewport: placementViewport,
    page: placementPage,
    initial: { name: "ICP", pageIndex: 0, rect },
    resizable: false,
  });
  controller.attach(host);
  const overlay = host.firstElementChild ?? expect.fail("Missing placement");
  expect(overlay.getAttribute("aria-label")).toBe("Signature placement");
  expect(overlay.childElementCount).toBe(0);
  const [x0, y0, x1, y1] = rect;
  await userEvent.dragAndDrop(overlay, host);
  const [left, bottom, right, top] = controller.getState().rect;
  expect(controller.getState().rect).not.toEqual(rect);
  expect(right - left).toBeCloseTo(x1 - x0, 6);
  expect(top - bottom).toBeCloseTo(y1 - y0, 6);
});

it("moves the placement to a tapped point only when clickToPlace is enabled", async ({
  onTestFinished,
}) => {
  const host = placementHost(onTestFinished);
  const rect = PdfRect([10, 10, 50, 30]);
  await using fixed = createPlacementController({
    viewport: placementViewport,
    page: placementPage,
    initial: { name: "Fixed", pageIndex: 0, rect },
  });
  const detach = fixed.attach(host);
  await userEvent.click(host, { position: { x: 300, y: 40 } });
  expect(fixed.getState().rect).toEqual(rect);
  detach();
  await using controller = createPlacementController({
    viewport: placementViewport,
    page: placementPage,
    initial: { name: "Client", pageIndex: 0, rect },
    clickToPlace: true,
  });
  controller.attach(host);
  const overlay = host.firstElementChild ?? expect.fail("Missing placement");
  const updates: (readonly number[])[] = [];
  onTestFinished(controller.subscribe((value) => updates.push(value.rect)));
  await userEvent.click(host, { position: { x: 300, y: 40 } });
  expectRect(controller.getState().rect, [130, 70, 170, 90]);
  expect(document.activeElement).toBe(overlay);
  await userEvent.click(host, { position: { x: 398, y: 198 } });
  expectRect(controller.getState().rect, [160, 0, 200, 20]);
  await userEvent.click(host, { position: { x: 2, y: 2 } });
  expectRect(controller.getState().rect, [0, 80, 40, 100]);
  expect(updates).toHaveLength(3);
  const count = updates.length;
  await userEvent.click(overlay);
  expect(updates).toHaveLength(count);
});

it("ignores cancelled taps, page drags and placement gestures for clickToPlace", async ({
  onTestFinished,
}) => {
  const host = placementHost(onTestFinished);
  const rect = PdfRect([10, 10, 50, 30]);
  await using controller = createPlacementController({
    viewport: placementViewport,
    page: placementPage,
    initial: { name: "Client", pageIndex: 0, rect },
    clickToPlace: true,
  });
  controller.attach(host);
  const overlay = host.firstElementChild ?? expect.fail("Missing placement");
  const resize = overlay.firstElementChild ?? expect.fail("Missing resize handle");
  const updates: (readonly number[])[] = [];
  onTestFinished(controller.subscribe((value) => updates.push(value.rect)));
  const box = host.getBoundingClientRect();
  pointer(host, "pointerdown", box.left + 300, box.top + 40);
  pointer(host, "pointercancel", box.left + 300, box.top + 40);
  pointer(host, "pointerup", box.left + 300, box.top + 40);
  expect(controller.getState().rect).toEqual(rect);
  await userEvent.dragAndDrop(host, host, {
    sourcePosition: { x: 300, y: 40 },
    targetPosition: { x: 200, y: 150 },
  });
  expect(controller.getState().rect).toEqual(rect);
  expect(updates).toHaveLength(0);
  await userEvent.dragAndDrop(overlay, host, {
    sourcePosition: { x: 4, y: 4 },
    targetPosition: { x: 204, y: 104 },
  });
  const [left, bottom, right, top] = controller.getState().rect;
  expect(right - left).toBeCloseTo(40, 6);
  expect(top - bottom).toBeCloseTo(20, 6);
  expect(Math.abs(left - 100)).toBeLessThan(2);
  expect(Math.abs(top - 50)).toBeLessThan(2);
  const moved = controller.getState().rect;
  await userEvent.dragAndDrop(resize, host, { targetPosition: { x: 380, y: 190 } });
  const resized = controller.getState().rect;
  expect(resized[0]).toBeCloseTo(moved[0], 6);
  expect(resized[3]).toBeCloseTo(moved[3], 6);
  expect(resized[2]).toBeGreaterThan(moved[2]);
  expect(resized[1]).toBeLessThan(moved[1]);
});

it.for([
  [0, 0, 0],
  [0, 90, 90],
  [90, 0, 90],
  [90, 90, 180],
] as const)(
  "places, nudges and exports in the viewer frame (intrinsic %i, viewer %i)",
  async ([intrinsic, , rotation], { onTestFinished }) => {
    const page = {
      pageIndex: 0,
      mediaBox: [0, 0, 200, 100],
      cropBox: [0, 0, 200, 100],
      rotate: intrinsic,
    } satisfies PlacementPage;
    const viewport = {
      ...displayListViewport({ view: page.cropBox, rotate: rotation, scale: 1 }, 1),
      rotation,
    };
    const host = placementHost(onTestFinished, viewport);
    await using controller = createPlacementController({
      viewport,
      page,
      initial: { name: "Turned", pageIndex: 0, rect: PdfRect([10, 10, 50, 30]) },
      clickToPlace: true,
    });
    controller.attach(host);
    const overlay = host.firstElementChild ?? expect.fail("Missing placement");
    await userEvent.click(host, { position: { x: 50, y: 60 } });
    const box = host.getBoundingClientRect();
    const drawn = (): readonly [number, number, number, number] => {
      const rect = overlay.getBoundingClientRect();
      return [
        rect.left - box.left,
        rect.top - box.top,
        rect.right - box.left,
        rect.bottom - box.top,
      ];
    };
    const [left, top, right, bottom] = drawn();
    expect((left + right) / 2).toBeCloseTo(50, 0);
    expect((top + bottom) / 2).toBeCloseTo(60, 0);
    const field = toVisibleRect(controller.getState(), page);
    expect(controller.toVisibleRect()).toEqual(field);
    const exported = createPageTransform(viewport).pdfToCanvas(
      PdfRect(fromVisible(page, [field.x, field.y, field.x + field.width, field.y + field.height])),
    );
    for (const [index, value] of drawn().entries()) expect(exported[index]).toBeCloseTo(value, 0);
    const [x0, y0, x1, y1] = toVisible(page, controller.getState().rect);
    expect(field).toMatchObject({ x: x0, y: y0, width: x1 - x0, height: y1 - y0 });
    await expect(
      Effect.runPromise(
        signatureFieldsFor(
          [page],
          [{ name: "Turned", placement: { page: 0, rect: controller.getState().rect } }],
        ),
      ),
    ).resolves.toHaveLength(1);
    await userEvent.keyboard("{Shift>}{ArrowRight}{/Shift}");
    const moved = drawn();
    expect(moved[0] - left).toBeCloseTo(10, 0);
    expect(moved[1] - top).toBeCloseTo(0, 0);
  },
);

it("rejects fixed stamps larger than the page and fits resizable ones inside it", async ({
  onTestFinished,
}) => {
  const host = placementHost(onTestFinished);
  const initial = { name: "Wide", pageIndex: 0, rect: PdfRect([0, 10, 220, 80]) };
  expect(() =>
    createPlacementController({
      viewport: placementViewport,
      page: placementPage,
      initial,
      resizable: false,
    }),
  ).toThrow();
  await using controller = createPlacementController({
    viewport: placementViewport,
    page: placementPage,
    initial,
  });
  const [x0, y0, x1, y1] = controller.getState().rect;
  expect(x0).toBeGreaterThanOrEqual(0);
  expect(x1).toBeLessThanOrEqual(200);
  expect((x1 - x0) / (y1 - y0)).toBeCloseTo(220 / 70, 6);
  const valid = () =>
    Effect.runPromise(
      signatureFieldsFor(
        [placementPage],
        [{ name: "Wide", placement: { page: 0, rect: controller.getState().rect } }],
      ),
    );
  await expect(valid()).resolves.toHaveLength(1);
  controller.attach(host);
  await userEvent.tab();
  await userEvent.keyboard("{ArrowUp}{ArrowRight}");
  await expect(valid()).resolves.toHaveLength(1);
});

it("drops a pending tap once the pointer leaves the slop, even if it returns", async ({
  onTestFinished,
}) => {
  const host = placementHost(onTestFinished);
  const rect = PdfRect([10, 10, 50, 30]);
  await using controller = createPlacementController({
    viewport: placementViewport,
    page: placementPage,
    initial: { name: "Client", pageIndex: 0, rect },
    clickToPlace: true,
  });
  controller.attach(host);
  const overlay = host.firstElementChild ?? expect.fail("Missing placement");
  const box = host.getBoundingClientRect();
  pointer(host, "pointerdown", box.left + 300, box.top + 40);
  pointer(document.body, "pointermove", box.left + 600, box.top + 400);
  pointer(host, "pointermove", box.left + 302, box.top + 42);
  pointer(host, "pointerup", box.left + 302, box.top + 42);
  expect(controller.getState().rect).toEqual(rect);
  expect(document.activeElement).not.toBe(overlay);
  pointer(host, "pointerdown", box.left + 300, box.top + 40);
  pointer(host, "pointermove", box.left + 303, box.top + 43);
  pointer(host, "pointerup", box.left + 303, box.top + 43);
  expect(controller.getState().rect).not.toEqual(rect);
  expect(document.activeElement).toBe(overlay);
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
  const sink = createAnonymousPostHogSink({ apiKey: "public", host, allowInsecureLocalhost: true });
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
