import * as BrowserWorker from "@effect/platform-browser/BrowserWorker";
import * as RpcClient from "effect/rpc/RpcClient";
import { expect, it, onTestFinished } from "vitest";
import {
  Cause,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  Layer,
  ManagedRuntime,
  Redacted,
  References,
  Scope,
  Stream,
} from "effect";
import {
  createThumbnailCache,
  createViewerController,
  LocalClient,
  SignatureKit,
  type ViewerState,
} from "@signature-kit/browser";
import { localClientLayer, type LocalClientOptions } from "@signature-kit/browser/client";
import { mountPage, paintPage } from "@signature-kit/browser/viewer";
import { PROTOCOL_VERSION } from "@signature-kit/engine/rpc";
import { BitmapOwner, bitmapProtocolLayer } from "../src/bitmap-delivery.js";
import { rpcClient } from "../src/worker-session.js";
import { createPages } from "../../../tooling/testing/fixtures/local/pdf.js";
import { interruptAtYield } from "../../../tooling/testing/interrupt-at-yield.js";
import pfxUrl from "../../../tooling/testing/fixtures/cosign/ecpf.p12?url&inline";
import lockedUrl from "./locked.pdf?url";
import { findIn, isHandle, payloadBytes } from "./messages.js";
import { observed } from "./record.js";
import { scoped } from "./scoped.js";

const spawn = (entry: string, name?: string) =>
  new Worker(new URL(entry, import.meta.url), {
    type: "module",
    ...(name === undefined ? {} : { name }),
  });
const tools = () => spawn("../src/worker.ts");
const signing = () => spawn("../src/signing-worker.ts");
const isBitmap = (value: unknown): value is ImageBitmap => value instanceof ImageBitmap;
const locked = async () => (await fetch(lockedUrl)).blob();
const credentials = async () => ({
  pfx: Redacted.make(new Uint8Array(await (await fetch(pfxUrl)).arrayBuffer())),
  password: Redacted.make("changeit"),
});

const block = (name: string, milliseconds: number) => {
  const channel = new BroadcastChannel(name);
  onTestFinished(() => channel.close());
  return new Promise<void>((resolve) => {
    channel.addEventListener("message", ({ data }: MessageEvent<unknown>) => {
      if (data !== "busy") return;
      channel.close();
      resolve();
    });
    channel.postMessage(milliseconds);
  });
};

const tracked = (create: () => Worker) => {
  const workers: Array<Worker> = [];
  const bitmaps: Array<ImageBitmap> = [];
  const handles: Array<string> = [];
  const sent: Array<number> = [];
  const arrivals = new Set<() => void>();
  return {
    workers,
    bitmaps,
    handles,
    sent,
    arrivals,
    create: () => {
      const worker = create();
      worker.addEventListener("error", (event) => event.preventDefault());
      worker.addEventListener("message", ({ data }: MessageEvent<unknown>) => {
        const bitmap = findIn(data, isBitmap);
        const handle = findIn(data, isHandle);
        if (handle !== undefined) handles.push(handle);
        sent.push(payloadBytes(data));
        if (bitmap === undefined) return;
        bitmaps.push(bitmap);
        for (const arrived of arrivals) arrived();
      });
      workers.push(worker);
      return worker;
    },
  };
};

const crashable = () => {
  const source = tracked(() => spawn("./crash-worker.ts"));
  return {
    ...source,
    crash: async (client: LocalClient["Service"]) => {
      const id = await Effect.runPromise(client.instanceId);
      source.workers.at(-1)?.postMessage("crash");
      await expect.poll(() => Effect.runPromise(client.instanceId), { timeout: 8000 }).not.toBe(id);
    },
  };
};

const lifecycleRuntime = (
  workers: Parameters<typeof localClientLayer>[0],
  options: LocalClientOptions = {},
) => {
  const lifecycle: string[] = [];
  return {
    lifecycle,
    runtime: ManagedRuntime.make(
      observed(localClientLayer(workers, options), {
        lifecycle: ({ worker, type }) => lifecycle.push(`${worker} ${type.slice(7)}`),
      }),
    ),
  };
};

it("drops superseded renders in the worker instead of finishing them first", async () => {
  const name = crypto.randomUUID();
  const source = tracked(() => spawn("./block-worker.ts", name));
  await using runtime = ManagedRuntime.make(localClientLayer(source.create));
  const client = await runtime.runPromise(Effect.service(LocalClient));
  const revision = await runtime.runPromise(client.openDocument(createPages(12)));
  const page = (pageIndex: number) => ({ handle: revision.handle, pageIndex, scale: 1 });
  await runtime.runPromise(paintPage(document.createElement("canvas"), page(0)));
  source.bitmaps.length = 0;
  await block(name, 600);
  for (const pageIndex of Array.from({ length: 10 }, (_, index) => index)) {
    const controller = new AbortController();
    const exit = runtime.runPromiseExit(
      paintPage(document.createElement("canvas"), page(pageIndex)),
      { signal: controller.signal },
    );
    await new Promise((resolve) => setTimeout(resolve, 5));
    controller.abort();
    expect(Exit.hasInterrupts(await exit)).toBe(true);
  }
  await runtime.runPromise(paintPage(document.createElement("canvas"), page(11)));
  expect(source.bitmaps.length).toBeLessThanOrEqual(2);
  await expect
    .poll(() => source.bitmaps.map(({ width }) => width))
    .toEqual(source.bitmaps.map(() => 0));
}, 20_000);

it("closes the bitmap wherever renderPage is interrupted, at every scheduler yield", async () => {
  const source = tracked(tools);
  await using runtime = ManagedRuntime.make(localClientLayer(source.create));
  const client = await runtime.runPromise(Effect.service(LocalClient));
  const revision = await runtime.runPromise(client.openDocument(createPages(1)));
  const attempt = async (point: number) => {
    source.bitmaps.length = 0;
    const result = await runtime.runPromise(
      interruptAtYield(
        client.renderPage({ handle: revision.handle, pageIndex: 0, scale: 1 }),
        point,
      ),
    );
    if (Exit.isSuccess(result.exit)) {
      expect(result.exit.value.bitmap.width).toBeGreaterThan(0);
      result.exit.value.bitmap.close();
    } else expect(Cause.hasInterruptsOnly(result.exit.cause)).toBe(true);
    return result;
  };
  await attempt(0);
  const { yields } = await attempt(0);
  expect(yields).toBeGreaterThan(5);
  const leaked: number[] = [];
  for (const point of Array.from({ length: yields + 2 }, (_, index) => index + 1)) {
    await attempt(point);
    await runtime.runPromise(client.inspectPdf(revision.handle));
    if (source.bitmaps.some(({ width }) => width > 0)) leaked.push(point);
  }
  expect(leaked).toEqual([]);
}, 60_000);

it("keeps no registration for renders cancelled while every worker slot is taken", async () => {
  const name = crypto.randomUUID();
  const source = tracked(() => spawn("./block-worker.ts", name));
  const owners = new Map<string | number, Scope.Scope>();
  await using runtime = ManagedRuntime.make(
    bitmapProtocolLayer(owners).pipe(
      Layer.provide(
        RpcClient.layerProtocolWorker({
          minSize: 0,
          maxSize: 1,
          concurrency: 16,
          timeToLive: Duration.infinity,
        }),
      ),
      Layer.provide(BrowserWorker.layer(source.create)),
    ),
  );
  await using connection = scoped(runtime);
  const rpc = await connection.run(rpcClient);
  await runtime.runPromise(rpc.Hello({ version: PROTOCOL_VERSION, init: {} }));
  const { handle } = await runtime.runPromise(
    rpc.DocumentsOpen({ bytes: new Uint8Array(createPages(1)) }),
  );
  const render = (owner: Scope.Scope) =>
    rpc
      .PdfRenderPage({ handle, pageIndex: 0, scale: 0.1 })
      .pipe(Effect.provideService(BitmapOwner, owner));
  const abandoned = Scope.makeUnsafe();
  for (const _ of [1, 2]) {
    await block(name, 500);
    const controller = new AbortController();
    const renders = Array.from({ length: 40 }, () =>
      runtime.runPromiseExit(render(abandoned), { signal: controller.signal }),
    );
    await expect.poll(() => owners.size).toBe(40);
    controller.abort();
    expect((await Promise.all(renders)).every(Exit.hasInterrupts)).toBe(true);
    await runtime.runPromise(rpc.PdfInspect({ handle }));
    await runtime.runPromise(rpc.PdfInspect({ handle }));
    expect(owners.size).toBe(0);
  }
  expect(source.bitmaps.filter(({ width }) => width > 0)).toEqual([]);
  const owner = Scope.makeUnsafe();
  const { bitmap } = await runtime.runPromise(render(owner));
  await runtime.runPromise(Scope.close(abandoned, Exit.void));
  expect(bitmap.width).toBeGreaterThan(0);
  expect(owners.size).toBe(0);
  await runtime.runPromise(Scope.close(owner, Exit.void));
  expect(bitmap.width).toBe(0);
}, 20_000);

it("releases a signer revision without respawning the evicted tools worker that held its copy", async () => {
  const { lifecycle, runtime } = lifecycleRuntime(
    { createToolsWorker: tools, createSignerWorker: signing },
    { idleTimeoutMs: 100 },
  );
  await using _ = runtime;
  const client = await runtime.runPromise(Effect.service(LocalClient));
  const session = await runtime.runPromise(client.openA1(await credentials()));
  const source = await runtime.runPromise(client.openDocument(createPages(1)));
  const prepared = await runtime.runPromise(
    client.preparePdf(source, {
      session,
      field: { kind: "create", name: "Approval", page: 0, rect: [20, 20, 180, 60] },
      appearance: { kind: "visible" },
      policy: "cades",
    }),
  );
  const { handle } = prepared.previewRevision;
  await runtime.runPromise(client.inspectPdf(handle));
  await runtime.runPromise(client.releaseDocument(source.handle));
  await expect.poll(() => lifecycle, { timeout: 5000 }).toContain("tools disposed");
  const starts = () => lifecycle.filter((event) => event === "tools starting").length;
  const before = starts();
  await runtime.runPromise(client.releaseDocument(handle));
  await runtime.dispose();
  expect(starts()).toBe(before);
}, 20_000);

it("unlocks a viewer whose worker crashed while it waited for the password", async () => {
  const source = crashable();
  await using runtime = ManagedRuntime.make(localClientLayer(source.create));
  const client = await runtime.runPromise(Effect.service(LocalClient));
  await using owner = scoped(runtime);
  const viewer = await owner.run(createViewerController({ source: await locked() }));
  await owner.run(viewer.open);
  expect((await owner.run(viewer.state)).status).toBe("passwordRequired");
  await source.crash(client);
  await owner.run(viewer.unlock("open-viewer"));
  expect(await owner.run(viewer.state)).toMatchObject({ status: "ready", pageCount: 1 });
}, 20_000);

it("recovers concurrent viewer operations from one crash with a single reopened revision", async () => {
  const source = crashable();
  await using runtime = ManagedRuntime.make(localClientLayer(source.create));
  const client = await runtime.runPromise(Effect.service(LocalClient));
  await using owner = scoped(runtime);
  const viewer = await owner.run(createViewerController({ source: await locked() }));
  await owner.run(viewer.open);
  await owner.run(viewer.unlock("open-viewer"));
  for (const _ of [0, 1, 2]) {
    await source.crash(client);
    source.handles.length = 0;
    const exits = await Promise.all([
      owner.run(Effect.exit(viewer.setZoom(1.5))),
      owner.run(Effect.exit(viewer.validate())),
      owner.run(Effect.exit(viewer.search("page"))),
    ]);
    expect(exits.map(({ _tag }) => _tag)).toEqual(["Success", "Success", "Success"]);
    expect(new Set(source.handles).size).toBe(2);
  }
}, 40_000);

it("shares one document between concurrent thumbnails of a new or replaced source", async () => {
  const source = tracked(tools);
  await using runtime = ManagedRuntime.make(localClientLayer(source.create));
  await using owner = scoped(runtime);
  const cache = await owner.run(createThumbnailCache());
  for (const bytes of [createPages(4), createPages(4), createPages(4)]) {
    source.handles.length = 0;
    const thumbnails = await Promise.all(
      [0, 1, 2, 3].map((pageIndex) => owner.run(cache.acquireFor("strip", bytes, pageIndex))),
    );
    expect(new Set(thumbnails.map(({ url }) => url)).size).toBe(4);
    expect(new Set(source.handles).size).toBe(1);
  }
}, 20_000);

const publishedStale = (states: ReadonlyArray<ViewerState>, newest: number) => {
  const [, newer] = states.flatMap(({ status }, index) => (status === "loading" ? [index] : []));
  return (
    newer !== undefined &&
    states.slice(newer).some(({ status, pageIndex }) => status === "ready" && pageIndex !== newest)
  );
};

it("never publishes an older render after a newer one started", async () => {
  const source = tracked(tools);
  await using runtime = ManagedRuntime.make(localClientLayer(source.create));
  await using owner = scoped(runtime);
  const viewer = await owner.run(
    createViewerController({ source: createPages(3), container: document.createElement("div") }),
  );
  await owner.run(viewer.open);
  const stale: number[] = [];
  for (const yields of Array.from({ length: 80 }, (_, index) => index)) {
    await owner.run(viewer.goToPage(0));
    const states = await owner.run(
      Effect.gen(function* () {
        const states: ViewerState[] = [];
        const recording = yield* viewer.changes.pipe(
          Stream.runForEach((state) => Effect.sync(() => states.push(state))),
          Effect.forkChild({ startImmediately: true }),
        );
        const arrived = yield* Deferred.make<void>();
        const listener = () => void Deferred.doneUnsafe(arrived, Effect.void);
        source.arrivals.add(listener);
        const older = yield* Effect.forkChild(Effect.exit(viewer.goToPage(1)));
        yield* Deferred.await(arrived);
        source.arrivals.delete(listener);
        yield* Effect.forEach(Array.from({ length: yields }), () => Effect.yieldNow, {
          discard: true,
        });
        yield* viewer.goToPage(2);
        yield* Fiber.join(older);
        while (states.at(-1)?.status !== "ready") yield* Effect.yieldNow;
        yield* Fiber.interrupt(recording);
        return states;
      }).pipe(Effect.provideService(References.MaxOpsBeforeYield, 1)),
    );
    expect(states.at(-1)).toMatchObject({ pageIndex: 2, rendering: false });
    if (publishedStale(states, 2)) stale.push(yields);
  }
  expect(stale).toEqual([]);
}, 60_000);

it("reports a killed worker as crashed before disposed and announces its replacement", async () => {
  const name = crypto.randomUUID();
  const workers: Array<Worker> = [];
  const { lifecycle, runtime } = lifecycleRuntime(
    () => {
      const worker = workers.length === 0 ? spawn("./block-worker.ts", name) : tools();
      workers.push(worker);
      return worker;
    },
    { timeouts: { interactive: Duration.millis(200) } },
  );
  await using _ = runtime;
  const client = await runtime.runPromise(Effect.service(LocalClient));
  const revision = await runtime.runPromise(client.openDocument(createPages(1)));
  await block(name, 3000);
  const error = runtime.runPromise(Effect.flip(client.inspectPdf(revision.handle)));
  expect(await error).toMatchObject({ code: "workerTimeout" });
  await runtime.runPromise(client.instanceId);
  await expect.poll(() => lifecycle).toContain("tools respawned");
  expect(lifecycle).toEqual([
    "tools starting",
    "tools ready",
    "tools crashed",
    "tools disposed",
    "tools starting",
    "tools respawned",
    "tools ready",
  ]);
}, 20_000);

const retained = ({ state }: Scope.Scope) =>
  state._tag === "Open" ? (state.finalizers?.size ?? 1) : 0;

it("releases a superseded mount while its caller stays open", async () => {
  const name = crypto.randomUUID();
  const source = tracked(() => spawn("./block-worker.ts", name));
  await using runtime = ManagedRuntime.make(SignatureKit.layer({ workers: source.create }));
  const client = await runtime.runPromise(Effect.service(LocalClient));
  const revision = await runtime.runPromise(client.openDocument(createPages(2)));
  const host = document.createElement("div");
  const caller = Scope.makeUnsafe();
  await using owner = scoped(runtime);
  await block(name, 300);
  const older = runtime.runPromiseExit(
    mountPage(host, revision, { pageIndex: 0 }).pipe(Scope.provide(caller)),
  );
  const mounted = await owner.run(mountPage(host, revision, { pageIndex: 1 }));
  expect(Exit.hasInterrupts(await older)).toBe(true);
  expect(retained(caller)).toBe(0);
  expect(source.bitmaps.map(({ width }) => width)).toEqual(source.bitmaps.map(() => 0));
  const canvas = host.querySelector("canvas") ?? expect.fail("Missing canvas");
  expect(host.childElementCount).toBe(1);
  expect(canvas.width).toBe(mounted.viewport.width);
  await owner.close();
  expect(host.childElementCount).toBe(0);
  expect([canvas.width, canvas.height]).toEqual([0, 0]);
}, 20_000);

const hasMediaBox = (value: unknown): value is { readonly mediaBox: unknown } =>
  typeof value === "object" && value !== null && "mediaBox" in value;

it.each([
  { moment: "before its page paints", reached: (data: unknown) => findIn(data, hasMediaBox) },
  { moment: "as its bitmap is handed over", reached: (data: unknown) => findIn(data, isBitmap) },
])(
  "leaves nothing mounted when its scope closes $moment",
  async ({ reached }) => {
    const signal = { arrived: () => {} };
    const source = tracked(() => {
      const worker = tools();
      worker.addEventListener("message", ({ data }: MessageEvent<unknown>) => {
        if (reached(data) !== undefined) signal.arrived();
      });
      return worker;
    });
    await using runtime = ManagedRuntime.make(SignatureKit.layer({ workers: source.create }));
    const client = await runtime.runPromise(Effect.service(LocalClient));
    const revision = await runtime.runPromise(client.openDocument(createPages(1)));
    const live: Array<number> = [];
    for (const yields of Array.from({ length: 60 }, (_, index) => index - 1)) {
      const host = document.createElement("div");
      const canvases = new Set<HTMLCanvasElement>();
      const owner = Scope.makeUnsafe();
      const close = () => Effect.runFork(Scope.close(owner, Exit.void));
      await runtime.runPromise(
        Effect.gen(function* () {
          const arrived = yield* Deferred.make<void>();
          signal.arrived = () => {
            if (yields < 0) close();
            Deferred.doneUnsafe(arrived, Effect.void);
          };
          const mounting = yield* mountPage(host, revision).pipe(
            Scope.provide(owner),
            Effect.exit,
            Effect.forkChild,
          );
          yield* Deferred.await(arrived);
          for (const _ of Array.from({ length: Math.max(0, yields) })) yield* Effect.yieldNow;
          for (const canvas of host.querySelectorAll("canvas")) canvases.add(canvas);
          yield* Scope.close(owner, Exit.void);
          yield* Fiber.join(mounting);
          for (const canvas of host.querySelectorAll("canvas")) canvases.add(canvas);
        }).pipe(Effect.provideService(References.MaxOpsBeforeYield, 1)),
      );
      if (host.childElementCount > 0 || [...canvases].some(({ width }) => width > 0))
        live.push(yields);
    }
    expect(live).toEqual([]);
    await runtime.runPromise(client.inspectPdf(revision.handle));
    expect(source.bitmaps.filter(({ width }) => width > 0)).toEqual([]);
  },
  60_000,
);

it("composes the stamp of a signer revision and zips signer documents without copying them to tools", async () => {
  const toolsWorker = tracked(tools);
  const signer = tracked(signing);
  await using runtime = ManagedRuntime.make(
    localClientLayer({
      createToolsWorker: toolsWorker.create,
      createSignerWorker: signer.create,
    }),
  );
  const client = await runtime.runPromise(Effect.service(LocalClient));
  const total = ({ sent }: typeof signer) => sent.reduce((sum, bytes) => sum + bytes, 0);
  const pdf = createPages(400);
  const signed = await runtime.runPromise(
    Effect.gen(function* () {
      const session = yield* client.openA1(yield* Effect.promise(credentials));
      const source = yield* client.openDocument(pdf, { transfer: false });
      const sign = Effect.fnUntraced(function* (revision: typeof source, name: string) {
        const { preparationId } = yield* client.preparePdf(revision, {
          session,
          field: { kind: "create", name, page: 0, rect: [20, 20, 180, 60] },
          appearance: { kind: "stampConfig", config: { layout: "horizontal", fields: ["name"] } },
          policy: "cades",
        });
        return (yield* client.confirmPdf(preparationId)).signedRevision;
      });
      const first = yield* sign(source, "First");
      toolsWorker.handles.length = signer.sent.length = 0;
      const second = yield* sign(first, "Second");
      expect(total(signer)).toBeLessThan(pdf.byteLength / 10);
      return [first, second];
    }),
  );
  signer.sent.length = 0;
  const archive = await runtime.runPromise(
    client.exportZip(
      signed.map(({ handle }, index) => ({ handle, name: `document-${index}.pdf` })),
    ),
  );
  expect(total(signer)).toBe(archive.byteLength);
  expect(toolsWorker.handles).toEqual([]);
  const entries = await runtime.runPromise(client.zipExtract(archive));
  expect(entries.map(({ name }) => name)).toEqual(["document-0.pdf", "document-1.pdf"]);
}, 30_000);
