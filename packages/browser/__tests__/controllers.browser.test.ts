import { expect, it } from "vitest";
import { userEvent } from "vitest/browser";
import {
  Cause,
  Effect,
  Exit,
  Fiber,
  Layer,
  ManagedRuntime,
  Metric,
  Redacted,
  References,
  Scope,
  Stream,
} from "effect";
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
  createThumbnailCache,
  createViewerController,
  createPlacementController,
  createPageTransform,
  PdfRect,
  toVisibleRect,
  LocalClient,
  SignatureKit,
  toSignatureField,
  type RegisteredFont,
} from "@signature-kit/browser";
import { createPages } from "../../../tooling/testing/fixtures/local/pdf.js";
import { localClientLayer } from "@signature-kit/browser/client";
import { lease, observe, runIn, scoped } from "./scoped.js";
import lockedUrl from "./locked.pdf?url";
import fontUrl from "pdfjs-dist/standard_fonts/LiberationSans-Regular.ttf?url";
import pfxUrl from "../../../tooling/testing/fixtures/cosign/ecpf.p12?url&inline";
import { recordStream } from "./record.js";
import { renderThumbnail } from "../src/thumbnails.js";

const worker = () => new Worker(new URL("../src/worker.ts", import.meta.url), { type: "module" });
const kitRuntime = (settings: Parameters<typeof SignatureKit.layer>[0] = { workers: worker }) =>
  ManagedRuntime.make(SignatureKit.layer(settings));
const kit = <A, E>(
  runtime: ReturnType<typeof kitRuntime>,
  use: (service: SignatureKit["Service"]) => Effect.Effect<A, E>,
) => runtime.runPromise(SignatureKit.use(use));

it("keeps local lifecycle events at zero sample rate and closes controllers with the app runtime", async () => {
  const lifecycle: string[] = [];
  const telemetry: string[] = [];
  await using runtime = kitRuntime({ telemetry: { sampleRate: 0, errorSampleRate: 0 } });
  await runtime.runPromise(
    recordStream(
      SignatureKit.use(({ lifecycle }) => lifecycle.subscribe),
      (event) => lifecycle.push(event.worker + " " + event.type),
    ),
  );
  await runtime.runPromise(
    recordStream(
      SignatureKit.use(({ telemetry }) => telemetry.subscribe),
      (event) => telemetry.push(event.type),
    ),
  );
  const run = runIn(runtime);
  const viewer = await run(createViewerController({ source: createPages(2) }));
  expect(lifecycle).toEqual([]);
  const statuses = observe(runtime, viewer.changes);
  await run(viewer.open);
  expect([...lifecycle]).toEqual(["tools worker.starting", "tools worker.ready"]);
  expect(await run(viewer.state)).toMatchObject({ status: "ready", mounted: false, pageCount: 2 });
  await expect
    .poll(() => statuses.map(({ status }) => status))
    .toEqual(["idle", "loading", "ready"]);
  const first = document.createElement("div");
  const second = document.createElement("div");
  await run(viewer.attach(first));
  const canvas = first.querySelector("canvas") ?? expect.fail("Missing canvas");
  expect(canvas.width).toBe(Math.round(120 * Math.min(window.devicePixelRatio || 1, 2)));
  await run(viewer.detach);
  expect(canvas.width).toBe(0);
  expect(first.childElementCount).toBe(0);
  await run(viewer.attach(second));
  expect(second.querySelector("canvas")).toBeTruthy();
  await runtime.dispose();
  expect(second.childElementCount).toBe(0);
  expect(await Effect.runPromise(viewer.state)).toMatchObject({ closed: true, status: "idle" });
  await expect(Effect.runPromise(viewer.open)).rejects.toMatchObject({ code: "runtimeClosed" });
  await expect.poll(() => statuses.at(-1)?.closed).toBe(true);
  expect(telemetry).toEqual([]);
  await expect
    .poll(() => lifecycle)
    .toEqual(["tools worker.starting", "tools worker.ready", "tools worker.disposed"]);
}, 15000);

it("cancels a cold attachment and publishes document errors to subscribers", async () => {
  await using runtime = kitRuntime();
  await using owner = scoped(runtime);
  const viewer = await owner.run(createViewerController({ source: createPages(1) }));
  const host = document.createElement("div");
  const attaching = owner.run(viewer.attach(host));
  await owner.run(viewer.detach);
  await attaching;
  expect(await owner.run(viewer.state)).toMatchObject({
    mounted: false,
    rendering: false,
    status: "idle",
  });
  expect(host.childElementCount).toBe(0);
  await owner.run(viewer.attach(host));
  expect(host.childElementCount).toBe(1);
  const invalid = await owner.run(createViewerController({ source: new Uint8Array([1, 2, 3]) }));
  const seen = observe(runtime, invalid.changes);
  await expect(owner.run(invalid.open)).rejects.toBeDefined();
  await expect.poll(() => seen.map(({ status }) => status)).toEqual(["idle", "loading", "error"]);
  expect((await owner.run(invalid.state)).error).toBeDefined();
  await owner.close();
  expect(host.childElementCount).toBe(0);
  await expect(owner.run(viewer.attach(host))).rejects.toMatchObject({ code: "runtimeClosed" });
});

it("retains the locked revision for retries and unlocks it before attaching", async () => {
  await using runtime = kitRuntime();
  await using owner = scoped(runtime);
  const viewer = await owner.run(
    createViewerController({ source: await (await fetch(lockedUrl)).blob() }),
  );
  await owner.run(viewer.open);
  expect((await owner.run(viewer.state)).status).toBe("passwordRequired");
  await expect(owner.run(viewer.unlock("invalid"))).rejects.toMatchObject({
    code: "pdfWrongPassword",
  });
  expect(await owner.run(viewer.state)).toMatchObject({
    status: "passwordRequired",
    error: { code: "pdfWrongPassword" },
  });
  await owner.run(viewer.unlock("open-viewer"));
  expect(await owner.run(viewer.state)).toMatchObject({
    status: "ready",
    error: null,
    pageCount: 1,
  });
  const host = document.createElement("div");
  await owner.run(viewer.attach(host));
  expect(host.querySelector("canvas")).toBeTruthy();
});

it("shares concurrent leases and evicts unpinned URLs", async () => {
  const events: string[] = [];
  await using runtime = kitRuntime({
    workers: worker,
    telemetry: { sampleRate: 1 },
  });
  await runtime.runPromise(
    recordStream(
      SignatureKit.use(({ telemetry }) => telemetry.subscribe),
      (event) => events.push(event.type),
    ),
  );
  await using owner = scoped(runtime);
  const source = createPages(2);
  const cache = await owner.run(createThumbnailCache({ source, maxBytes: 1 }));
  const [one, two] = await Promise.all([
    lease(runtime, cache.acquire(0)),
    lease(runtime, cache.acquire(0)),
  ]);
  expect(two.url).toBe(one.url);
  expect([one.width, one.height]).toEqual([30, 45]);
  await one.release();
  await one.release();
  expect((await fetch(two.url)).ok).toBe(true);
  await two.release();
  await expect(fetch(one.url)).rejects.toBeDefined();
  const next = await lease(runtime, cache.acquire(0));
  expect(next.url).not.toBe(one.url);
  await next.release();
  await expect.poll(() => events).toEqual(["pdf.rendered", "pdf.rendered"]);
  await using warmOwner = scoped(runtime);
  const warm = await warmOwner.run(createThumbnailCache({ source }));
  const a = await lease(runtime, warm.acquire(0));
  const size = (await (await fetch(a.url)).blob()).size;
  const lru = await owner.run(createThumbnailCache({ source: createPages(3), maxBytes: 2 * size }));
  const oldest = await lease(runtime, lru.acquire(0));
  await oldest.release();
  const middle = await lease(runtime, lru.acquire(1));
  await middle.release();
  const refreshed = await lease(runtime, lru.acquire(0));
  await refreshed.release();
  const last = await lease(runtime, lru.acquire(2));
  await last.release();
  expect((await fetch(oldest.url)).ok).toBe(true);
  await expect(fetch(middle.url)).rejects.toBeDefined();
  await a.release();
  source.fill(0);
  const hit = await lease(runtime, warm.acquire(0));
  expect(hit.url).toBe(a.url);
  await hit.release();
  const page = await lease(runtime, warm.acquire(1));
  await warmOwner.close();
  expect((await fetch(page.url)).ok).toBe(true);
  await page.release();
  await expect(fetch(page.url)).rejects.toBeDefined();
  await expect(owner.run(warm.acquire(0))).rejects.toMatchObject({ code: "runtimeClosed" });
});

it("clears the canvas of a thumbnail after a successful and after a failed render", async () => {
  await using runtime = kitRuntime();
  const client = await runtime.runPromise(Effect.service(LocalClient));
  const revision = await runtime.runPromise(client.openDocument(createPages(1)));
  const canvas = document.createElement("canvas");
  const image = await runtime.runPromise(renderThumbnail(client, canvas, revision, 0, 1));
  expect(image.blob.size).toBeGreaterThan(0);
  expect([canvas.width, canvas.height]).toEqual([0, 0]);
  canvas.width = canvas.height = 100;
  await expect(
    runtime.runPromise(renderThumbnail(client, canvas, revision, 4, 1)),
  ).rejects.toBeDefined();
  expect([canvas.width, canvas.height]).toEqual([0, 0]);
});

const blockWorker = (name: string) =>
  ManagedRuntime.make(
    localClientLayer(
      () => new Worker(new URL("./block-worker.ts", import.meta.url), { type: "module", name }),
    ),
  );
const block = (name: string, milliseconds: number) => {
  const channel = new BroadcastChannel(name);
  return new Promise<void>((resolve) => {
    channel.addEventListener("message", ({ data }: MessageEvent<unknown>) => {
      if (data !== "busy") return;
      channel.close();
      resolve();
    });
    channel.postMessage(milliseconds);
  });
};
const abandon = async <A, E, R>(
  runtime: ManagedRuntime.ManagedRuntime<R, unknown>,
  effect: Effect.Effect<A, E, R>,
) => {
  const controller = new AbortController();
  const pending = runtime.runPromiseExit(effect, { signal: controller.signal });
  await new Promise((resolve) => setTimeout(resolve, 50));
  controller.abort();
  return pending;
};
const fiberTracker = () => {
  const live = { size: 0 };
  const metrics: Metric.FiberRuntimeMetricsService = {
    recordFiberStart: () => {
      live.size += 1;
    },
    recordFiberEnd: () => {
      live.size -= 1;
    },
  };
  return {
    live,
    supervised: <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      Effect.provideService(effect, Metric.FiberRuntimeMetrics, metrics),
  };
};

it("never fails a thumbnail lease admitted before its cache closes with staleHandle", async () => {
  await using runtime = kitRuntime();
  const source = createPages(1);
  for (const yields of Array.from({ length: 24 }, (_, index) => index)) {
    const exit = await runtime.runPromise(
      Effect.gen(function* () {
        const owner = yield* Scope.make();
        const caller = yield* Scope.make();
        const cache = yield* createThumbnailCache({ source }).pipe(Scope.provide(owner));
        const fiber = yield* cache.acquire(0).pipe(Scope.provide(caller), Effect.forkChild);
        yield* Effect.forEach(Array.from({ length: yields }), () => Effect.yieldNow, {
          discard: true,
        });
        yield* Scope.close(owner, Exit.void);
        const exit = yield* Fiber.await(fiber);
        if (Exit.isSuccess(exit)) {
          const response = yield* Effect.promise(() => fetch(exit.value.url));
          expect(response.ok).toBe(true);
        }
        yield* Scope.close(caller, Exit.void);
        return exit;
      }).pipe(Effect.provideService(References.MaxOpsBeforeYield, 1)),
    );
    if (Exit.isFailure(exit))
      expect(Cause.squash(exit.cause)).toMatchObject({ code: "runtimeClosed" });
  }
});

it("closes the thumbnail store and ends every cache fiber once the last lease is released", async () => {
  const name = crypto.randomUUID();
  await using runtime = blockWorker(name);
  const client = await runtime.runPromise(Effect.service(LocalClient));
  await runtime.runPromise(client.instanceId);
  const { live, supervised } = fiberTracker();
  const owner = scoped(runtime);
  const cache = await owner.run(
    supervised(createThumbnailCache({ source: createPages(3), maxBytes: 1 })),
  );
  const first = await lease(runtime, supervised(cache.acquire(0)));
  await first.release();
  const held = await lease(runtime, supervised(cache.acquire(1)));
  await block(name, 1000);
  const abandoned = await abandon(runtime, supervised(Effect.scoped(cache.acquire(2))));
  expect(Exit.hasInterrupts(abandoned)).toBe(true);
  await expect.poll(() => live.size).toBe(0);
  await owner.close();
  expect((await fetch(held.url)).ok).toBe(true);
  await held.release();
  await expect(fetch(held.url)).rejects.toBeDefined();
  await expect.poll(() => live.size).toBe(0);
  await expect(owner.run(cache.acquire(0))).rejects.toMatchObject({ code: "runtimeClosed" });
});

it("cancels a thumbnail its last borrower abandons without waiting and keeps it for the others", async () => {
  const name = crypto.randomUUID();
  const events: string[] = [];
  await using runtime = kitRuntime({
    workers: () =>
      new Worker(new URL("./block-worker.ts", import.meta.url), { type: "module", name }),
    telemetry: { sampleRate: 1 },
  });
  await runtime.runPromise(
    recordStream(
      SignatureKit.use(({ telemetry }) => telemetry.subscribe),
      (event) => events.push(event.type),
    ),
  );
  await using owner = scoped(runtime);
  const cache = await owner.run(createThumbnailCache({ source: createPages(3) }));
  const first = await lease(runtime, cache.acquire(0));
  await first.release();
  await block(name, 1000);
  const answered = { gate: false };
  const channel = new BroadcastChannel(name);
  channel.addEventListener("message", ({ data }: MessageEvent<unknown>) => {
    if (typeof data === "number") answered.gate = true;
  });
  const alone = await abandon(runtime, Effect.scoped(cache.acquire(1)));
  const staying = lease(runtime, cache.acquire(2));
  const leaving = await abandon(runtime, Effect.scoped(cache.acquire(2)));
  expect(answered.gate).toBe(false);
  expect([alone, leaving].every(Exit.hasInterrupts)).toBe(true);
  const kept = await staying;
  expect((await fetch(kept.url)).ok).toBe(true);
  const shared = await lease(runtime, cache.acquire(2));
  expect(shared.url).toBe(kept.url);
  await kept.release();
  await shared.release();
  channel.close();
  const client = await runtime.runPromise(Effect.service(LocalClient));
  await runtime.runPromise(client.instanceId);
  await expect.poll(() => events).toEqual(["pdf.rendered", "pdf.rendered"]);
});

it("rejects a non-positive zoom with a schema defect and settles a cancelled render as ready", async () => {
  await using runtime = kitRuntime();
  await using owner = scoped(runtime);
  const viewer = await owner.run(createViewerController({ source: createPages(2) }));
  await owner.run(viewer.open);
  const exit = await owner.run(Effect.exit(viewer.setZoom(0)));
  expect(Exit.isFailure(exit) && Cause.hasDies(exit.cause)).toBe(true);
  expect(Exit.isFailure(exit) && String(Cause.squash(exit.cause))).toContain("greater than 0");
  expect(await owner.run(viewer.state)).toMatchObject({ status: "ready", zoom: 1 });
  const host = document.createElement("div");
  const attaching = owner.run(viewer.attach(host));
  expect((await owner.run(viewer.state)).status).toBe("loading");
  await owner.run(viewer.detach);
  await attaching;
  expect(await owner.run(viewer.state)).toMatchObject({
    status: "ready",
    rendering: false,
    mounted: false,
    pageCount: 2,
  });
  expect(host.childElementCount).toBe(0);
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
  await using runtime = ManagedRuntime.make(Layer.empty);
  await using owner = scoped(runtime);
  const controller = await owner.run(
    createPlacementController({
      viewport,
      page: { pageIndex: 2, mediaBox: [0, 0, 300, 300], cropBox: [20, 10, 120, 210], rotate: 90 },
      initial: { name: "Client", pageIndex: 2, rect },
    }),
  );
  await using attachment = scoped(runtime);
  await attachment.run(controller.attach(host));
  const overlay = host.firstElementChild ?? expect.fail("Missing placement");
  const resize = overlay.firstElementChild ?? expect.fail("Missing resize handle");
  const updates = observe(runtime, controller.changes);
  await userEvent.dragAndDrop(overlay, host);
  await expect.poll(() => updates.length).toBeGreaterThan(1);
  const moved = await owner.run(controller.state);
  expect(moved.rect).not.toEqual(rect);
  await userEvent.dragAndDrop(resize, host);
  await expect.poll(async () => (await owner.run(controller.state)).rect).not.toEqual(moved.rect);
  const placed = await owner.run(controller.state);
  expect(toSignatureField(placed)).toEqual({ name: "Client", page: 2, rect: placed.rect });
  await attachment.close();
  expect(host.childElementCount).toBe(0);
  await owner.close();
  await expect(attachment.run(controller.attach(host))).rejects.toMatchObject({
    code: "runtimeClosed",
  });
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

const placement = async (options: Parameters<typeof createPlacementController>[0]) => {
  const runtime = ManagedRuntime.make(Layer.empty);
  const owner = scoped(runtime);
  const attachment = scoped(runtime);
  const controller = await owner.run(createPlacementController(options)).catch(async (error) => {
    await owner.close();
    await runtime.dispose();
    return Promise.reject(error);
  });
  return {
    changes: controller.changes,
    attach: (host: HTMLElement) => attachment.run(controller.attach(host)),
    detach: () => attachment.run(controller.detach),
    getState: () => Effect.runSync(controller.state),
    toVisibleRect: () => Effect.runSync(controller.toVisibleRect),
    subscribe: (listener: (value: Effect.Success<typeof controller.state>) => void) => {
      const fiber = Effect.runFork(
        Stream.runForEach(Stream.drop(controller.changes, 1), (value) =>
          Effect.sync(() => listener(value)),
        ),
      );
      return () => {
        Effect.runFork(Fiber.interrupt(fiber));
      };
    },
    [Symbol.asyncDispose]: async () => {
      await attachment.close();
      await owner.close();
      await runtime.dispose();
    },
  };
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
  await using controller = await placement({
    viewport: placementViewport,
    page: placementPage,
    initial: { name: "Owner", pageIndex: 0, rect: PdfRect([10, 10, 50, 30]) },
    label: "Owner stamp",
  });
  await controller.attach(host);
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
    await using controller = await placement({
      viewport,
      page,
      initial: { name: "Edge", pageIndex: 0, rect: PdfRect([100, 100, 320, 170]) },
      clickToPlace: true,
      resizable: false,
    });
    await controller.attach(host);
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

it("serializes concurrent placement attaches into one overlay and rejects attaches after close", async ({
  onTestFinished,
}) => {
  const host = placementHost(onTestFinished);
  await using runtime = ManagedRuntime.make(Layer.empty);
  const owner = scoped(runtime);
  await using attachment = scoped(runtime);
  const controller = await owner.run(
    createPlacementController({
      viewport: placementViewport,
      page: placementPage,
      initial: { name: "ICP", pageIndex: 0, rect: PdfRect([20, 20, 60, 40]) },
      clickToPlace: true,
    }),
  );
  await attachment.run(
    Effect.all([controller.attach(host), controller.attach(host), controller.attach(host)], {
      concurrency: "unbounded",
      discard: true,
    }).pipe(Effect.provideService(References.MaxOpsBeforeYield, 1)),
  );
  expect(host.querySelectorAll("[role=button]")).toHaveLength(1);
  const [racing, closing, late] = await Promise.allSettled([
    attachment.run(controller.attach(host)),
    owner.close(),
    attachment.run(controller.attach(host)),
  ]);
  expect(closing.status).toBe("fulfilled");
  if (racing.status === "rejected") expect(racing.reason).toMatchObject({ code: "runtimeClosed" });
  expect(late).toMatchObject({ status: "rejected", reason: { code: "runtimeClosed" } });
  expect(host.childElementCount).toBe(0);
  expect(host.style.position).toBe("");
});

it("keeps one placement overlay when detach is interrupted at any step", async ({
  onTestFinished,
}) => {
  const host = placementHost(onTestFinished);
  await using runtime = ManagedRuntime.make(Layer.empty);
  await using owner = scoped(runtime);
  await using attachment = scoped(runtime);
  const controller = await owner.run(
    createPlacementController({
      viewport: placementViewport,
      page: placementPage,
      initial: { name: "ICP", pageIndex: 0, rect: PdfRect([20, 20, 60, 40]) },
    }),
  );
  const points = Array.from({ length: 6 * 40 }, (_, index) => ({
    pad: index % 6,
    steps: Math.floor(index / 6),
  }));
  const overlays = await attachment.run(
    Effect.forEach(points, ({ pad, steps }) =>
      Effect.gen(function* () {
        yield* controller.attach(host);
        const detaching = yield* Effect.forkChild(
          Array.from({ length: pad }).reduce<Effect.Effect<void>>(
            (effect) => Effect.andThen(Effect.void, effect),
            controller.detach,
          ),
        );
        yield* Effect.forEach(Array.from({ length: steps }), () => Effect.yieldNow, {
          discard: true,
        });
        yield* Fiber.interrupt(detaching);
        yield* controller.attach(host);
        return host.querySelectorAll("[role=button]").length;
      }).pipe(Effect.provideService(References.MaxOpsBeforeYield, 1)),
    ),
  );
  expect(new Set(overlays)).toEqual(new Set([1]));
  await attachment.run(controller.detach);
  expect(host.childElementCount).toBe(0);
});

it("renders a fixed-size placement without a resize handle when resizable is false", async ({
  onTestFinished,
}) => {
  const host = placementHost(onTestFinished);
  const rect = PdfRect([20, 20, 60, 40]);
  await using controller = await placement({
    viewport: placementViewport,
    page: placementPage,
    initial: { name: "ICP", pageIndex: 0, rect },
    resizable: false,
  });
  await controller.attach(host);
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
  await using fixed = await placement({
    viewport: placementViewport,
    page: placementPage,
    initial: { name: "Fixed", pageIndex: 0, rect },
  });
  await fixed.attach(host);
  await userEvent.click(host, { position: { x: 300, y: 40 } });
  expect(fixed.getState().rect).toEqual(rect);
  await fixed.detach();
  await using controller = await placement({
    viewport: placementViewport,
    page: placementPage,
    initial: { name: "Client", pageIndex: 0, rect },
    clickToPlace: true,
  });
  await controller.attach(host);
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
  await using controller = await placement({
    viewport: placementViewport,
    page: placementPage,
    initial: { name: "Client", pageIndex: 0, rect },
    clickToPlace: true,
  });
  await controller.attach(host);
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
    await using controller = await placement({
      viewport,
      page,
      initial: { name: "Turned", pageIndex: 0, rect: PdfRect([10, 10, 50, 30]) },
      clickToPlace: true,
    });
    await controller.attach(host);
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
  await expect(
    placement({
      viewport: placementViewport,
      page: placementPage,
      initial,
      resizable: false,
    }),
  ).rejects.toThrow("Schema validation failed");
  await using controller = await placement({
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
  await controller.attach(host);
  await userEvent.tab();
  await userEvent.keyboard("{ArrowUp}{ArrowRight}");
  await expect(valid()).resolves.toHaveLength(1);
});

it("drops a pending tap once the pointer leaves the slop, even if it returns", async ({
  onTestFinished,
}) => {
  const host = placementHost(onTestFinished);
  const rect = PdfRect([10, 10, 50, 30]);
  await using controller = await placement({
    viewport: placementViewport,
    page: placementPage,
    initial: { name: "Client", pageIndex: 0, rect },
    clickToPlace: true,
  });
  await controller.attach(host);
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
  await using runtime = kitRuntime();
  const bytes = new Uint8Array(await (await fetch(fontUrl)).arrayBuffer());
  const font = { family: "Brand", weight: 400, style: "normal", bytes } satisfies RegisteredFont;
  const bounds = (pdf: Uint8Array) =>
    new TextDecoder().decode(pdf).match(/\/FontBBox \[[^\]]+\]/)?.[0];
  const document = Document(Page([Text("Hello")]));
  const theme = { fontFamily: "Brand" };
  const expected = bounds(
    await kit(runtime, ({ documents }) =>
      documents.compose({ document, options: { theme, fonts: [font] } }),
    ),
  );
  expect(expected).toBeDefined();
  expect(
    bounds(await kit(runtime, ({ documents }) => documents.compose({ document }))),
  ).not.toEqual(expected);
  await kit(runtime, ({ documents }) => documents.registerFonts([font]));
  expect(bytes.byteLength).toBe(0);
  for (const text of ["Hello", "Again"]) {
    const pdf = await kit(runtime, ({ documents }) =>
      documents.compose({
        document: Document(Page([Text(text)])),
        options: { theme: { fontFamily: "Brand" } },
      }),
    );
    expect(bounds(pdf)).toEqual(expected);
  }
});

it("ends the viewer change stream when its scope closes", async () => {
  await using runtime = kitRuntime();
  const owner = scoped(runtime);
  const viewer = await owner.run(createViewerController({ source: createPages(1) }));
  const changes = runtime.runPromise(Stream.runCollect(viewer.changes));
  await owner.run(viewer.open);
  await owner.close();
  const statuses = Array.from(await changes, ({ status, closed }) => [status, closed]);
  expect(statuses.at(-1)).toEqual(["idle", true]);
  expect(statuses.map(([status]) => status)).toContain("ready");
  await expect(runtime.runPromise(viewer.open)).rejects.toMatchObject({ code: "runtimeClosed" });
});

it("registers font aliases that share one backing buffer without detaching it", async () => {
  await using runtime = kitRuntime();
  const bytes = new Uint8Array(await (await fetch(fontUrl)).arrayBuffer());
  const fonts = [
    { family: "Alias One", weight: 400, style: "normal", bytes },
    { family: "Alias Two", weight: 400, style: "normal", bytes },
  ] satisfies ReadonlyArray<RegisteredFont>;
  await kit(runtime, ({ documents }) => documents.registerFonts(fonts));
  expect(bytes.byteLength).toBeGreaterThan(0);
  const bounds = (pdf: Uint8Array) =>
    new TextDecoder().decode(pdf).match(/\/FontBBox \[[^\]]+\]/)?.[0];
  const [one, two] = await Promise.all(
    ["Alias One", "Alias Two"].map((fontFamily) =>
      kit(runtime, ({ documents }) =>
        documents.compose({
          document: Document(Page([Text("Hello")])),
          options: { theme: { fontFamily } },
        }),
      ),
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
  await using runtime = kitRuntime({ workers: twoWorkers });
  const [fontBytes, pfx] = await Promise.all([
    fetch(fontUrl).then((response) =>
      response.arrayBuffer().then((buffer) => new Uint8Array(buffer)),
    ),
    fetch(pfxUrl).then((response) =>
      response.arrayBuffer().then((buffer) => new Uint8Array(buffer)),
    ),
  ]);
  await kit(runtime, ({ documents }) =>
    documents.registerFonts([
      { family: "BrandCustom", weight: 400, style: "normal", bytes: fontBytes },
      { family: "BrandCustom", weight: 700, style: "normal", bytes: fontBytes },
    ]),
  );
  const pdf = await kit(runtime, ({ documents }) =>
    documents.compose({
      document: Document(Page([Text("Contrato")])),
      options: { theme: { fontFamily: "BrandCustom" } },
    }),
  );
  const signed = await kit(runtime, ({ signer }) =>
    signer.signPdf(
      { pfx: Redacted.make(pfx), password: Redacted.make("changeit") },
      {
        pdf,
        field: { kind: "lastPage", size: { width: 220, height: 70 } },
        stamp: { ...stampConfig("classic"), fontFamily: "BrandCustom" },
      },
    ),
  );
  expect(signed.pdf.byteLength).toBeGreaterThan(pdf.byteLength);
  expect(signed.receipt.fieldName).toBeDefined();
});
