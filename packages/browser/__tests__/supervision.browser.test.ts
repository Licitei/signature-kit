import { expect, it, onTestFinished } from "vitest";
import {
  Cause,
  Context,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  Layer,
  ManagedRuntime,
  Predicate,
  Redacted,
  Schema,
  Scope,
  Stream,
} from "effect";
import { Document, Page, Text } from "@signature-kit/engine/compose";
import { isSignatureKitError } from "@signature-kit/engine/errors";
import {
  createPlacementController,
  createThumbnailCache,
  LocalClient,
  PdfRect,
  SignatureKit,
  toVisibleRect,
} from "@signature-kit/browser";
import { Lifecycle, lifecycleLayer, localClientLayer } from "@signature-kit/browser/client";
import { SignatureKitEvents, type SignatureKitEventInput } from "@signature-kit/engine/events";
import { findIn, isHandle } from "./messages.js";
import { observed, recordStream } from "./record.js";
import { createViewerController, paintPage } from "@signature-kit/browser/viewer";
import { lease, runIn, scoped } from "./scoped.js";
import { createPages } from "../../../tooling/testing/fixtures/local/pdf.js";
import pfxUrl from "../../../tooling/testing/fixtures/cosign/ecpf.p12?url&inline";
import lockedUrl from "./locked.pdf?url";
import {
  type Handle,
  type LocalError,
  PdfReadPageInputSchema,
  PreparationId,
  PROTOCOL_VERSION,
} from "@signature-kit/engine/rpc";
import { signatories } from "../../../tooling/testing/cosign.js";
import rootUrl from "../../../tooling/testing/fixtures/cosign/root.der?url&inline";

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

it("keeps a busy tools worker and its open handles when its calls are interrupted", async () => {
  const name = crypto.randomUUID();
  const lifecycle: string[] = [];
  const workers: Array<Worker> = [];
  await using runtime = ManagedRuntime.make(
    observed(
      localClientLayer(() => {
        const worker =
          workers.length === 0
            ? new Worker(new URL("./block-worker.ts", import.meta.url), { type: "module", name })
            : tools();
        workers.push(worker);
        return worker;
      }),
      { lifecycle: ({ type }) => lifecycle.push(type) },
    ),
  );
  const client = await runtime.runPromise(Effect.service(LocalClient));
  const id = await runtime.runPromise(client.instanceId);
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
  expect(await runtime.runPromise(client.instanceId)).toBe(id);
  expect(workers).toHaveLength(1);
  expect(lifecycle).not.toContain("worker.crashed");
  await runtime.runPromise(client.releaseDocument(revision.handle));
}, 20000);

it("interrupts blocked renders and viewer operations promptly and restores viewer state", async () => {
  const name = crypto.randomUUID();
  await using runtime = ManagedRuntime.make(
    localClientLayer(
      () => new Worker(new URL("./block-worker.ts", import.meta.url), { type: "module", name }),
    ),
  );
  const client = await runtime.runPromise(Effect.service(LocalClient));
  const revision = await runtime.runPromise(client.openDocument(createPages(3)));
  const interruptAfterStart = async <A, E>(effect: Effect.Effect<A, E, LocalClient>) => {
    const controller = new AbortController();
    const pending = runtime.runPromiseExit(effect, { signal: controller.signal });
    await new Promise((resolve) => setTimeout(resolve, 50));
    const started = performance.now();
    controller.abort();
    const exit = await pending;
    expect(performance.now() - started).toBeLessThan(500);
    expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
  };
  const canvas = document.createElement("canvas");
  await block(name, 1500);
  await interruptAfterStart(paintPage(canvas, { handle: revision.handle, pageIndex: 0, scale: 1 }));
  expect([canvas.width, canvas.height]).toEqual([300, 150]);
  await using owner = scoped(runtime);
  const host = document.createElement("div");
  const viewer = await owner.run(createViewerController({ revision, container: host }));
  await owner.run(viewer.open);
  expect(await owner.run(viewer.state)).toMatchObject({ status: "ready", pageIndex: 0 });
  await block(name, 1500);
  await interruptAfterStart(viewer.goToPage(2));
  expect(await owner.run(viewer.state)).toMatchObject({
    status: "ready",
    rendering: false,
    mounted: true,
    pageIndex: 0,
  });
  await interruptAfterStart(viewer.validate());
  expect((await owner.run(viewer.state)).validation).toEqual({ status: "idle" });
  await owner.run(viewer.setZoom(1.5));
  expect(await owner.run(viewer.state)).toMatchObject({ status: "ready", pageIndex: 0, zoom: 1.5 });
  await owner.close();
  await runtime.runPromise(client.releaseDocument(revision.handle));
}, 20000);

const isBitmap = (value: unknown): value is ImageBitmap => value instanceof ImageBitmap;

it("releases documents and bitmaps whose response arrives as the caller is interrupted", async () => {
  const responseListeners = new Set<(data: unknown) => void>();
  await using runtime = ManagedRuntime.make(
    localClientLayer(() => {
      const worker = tools();
      worker.addEventListener("message", ({ data }: MessageEvent<unknown>) =>
        responseListeners.forEach((listener) => listener(data)),
      );
      return worker;
    }),
  );
  const client = await runtime.runPromise(Effect.service(LocalClient));
  const interruptOnResponse = async <A, B, E>(
    match: (value: unknown) => value is B,
    effect: Effect.Effect<A, E, LocalClient>,
  ) => {
    const controller = new AbortController();
    const found = Deferred.makeUnsafe<B>();
    const onResponse = (data: unknown) => {
      const value = findIn(data, match);
      if (value === undefined) return;
      responseListeners.delete(onResponse);
      Deferred.doneUnsafe(found, Effect.succeed(value));
      controller.abort();
    };
    responseListeners.add(onResponse);
    const exit = await runtime.runPromiseExit(effect, { signal: controller.signal });
    responseListeners.delete(onResponse);
    expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
    if (!Deferred.isDoneUnsafe(found)) return expect.fail("No matching worker response");
    return Effect.runPromise(Deferred.await(found));
  };
  const unknownHandle = async (handle: string) => {
    await expect
      .poll(() =>
        runtime.runPromise(
          Schema.decodeUnknownEffect(PdfReadPageInputSchema)({ handle, pageIndex: 0 }).pipe(
            Effect.orDie,
            Effect.flatMap((input) => client.exportDocument(input.handle)),
            Effect.match({ onFailure: ({ code }) => code, onSuccess: () => "exported" }),
          ),
        ),
      )
      .toBe("unknownHandle");
  };
  const opener = scoped(runtime);
  const opening = await opener.run(createViewerController({ source: createPages(2) }));
  const opened = await interruptOnResponse(isHandle, opening.open);
  await opener.close();
  await unknownHandle(opened);
  const unlocker = scoped(runtime);
  const locked = await unlocker.run(
    createViewerController({ source: await (await fetch(lockedUrl)).blob() }),
  );
  await unlocker.run(locked.open);
  expect((await unlocker.run(locked.state)).status).toBe("passwordRequired");
  const decrypted = await interruptOnResponse(isHandle, locked.unlock("open-viewer"));
  await unlocker.close();
  await unknownHandle(decrypted);
  const revision = await runtime.runPromise(client.openDocument(createPages(1)));
  const canvas = document.createElement("canvas");
  const bitmap = await interruptOnResponse(
    isBitmap,
    paintPage(canvas, { handle: revision.handle, pageIndex: 0, scale: 1 }),
  );
  await expect.poll(() => bitmap.width).toBe(0);
  expect([canvas.width, canvas.height]).toEqual([300, 150]);
  await runtime.runPromise(client.releaseDocument(revision.handle));
}, 20000);

it("releases handles from replaced workers as no-ops and reopens viewer sources", async () => {
  const crash = () => {
    const crashing = new Worker(new URL("./crash-worker.ts", import.meta.url), {
      type: "module",
    });
    crashing.addEventListener("error", (error) => error.preventDefault());
    return crashing;
  };
  const workers: Array<Worker> = [];
  await using runtime = ManagedRuntime.make(
    localClientLayer(() => {
      const worker = workers.length === 0 ? crash() : tools();
      workers.push(worker);
      return worker;
    }),
  );
  const client = await runtime.runPromise(Effect.service(LocalClient));
  const id = await runtime.runPromise(client.instanceId);
  const revision = await runtime.runPromise(client.openDocument(createPages(1)));
  await using owner = scoped(runtime);
  const viewer = await owner.run(createViewerController({ source: createPages(2) }));
  await owner.run(viewer.open);
  expect(await owner.run(viewer.state)).toMatchObject({ status: "ready", pageCount: 2 });
  workers[0]?.postMessage("crash");
  await expect.poll(() => runtime.runPromise(client.instanceId), { timeout: 8000 }).not.toBe(id);
  await runtime.runPromise(client.releaseDocument(revision.handle));
  await runtime.runPromise(client.releaseDocument(revision.handle));
  const host = document.createElement("div");
  await owner.run(viewer.attach(host));
  expect(await owner.run(viewer.state)).toMatchObject({
    status: "ready",
    mounted: true,
    pageCount: 2,
  });
  expect(host.querySelector("canvas")).toBeTruthy();
  await owner.close();
  expect(host.childElementCount).toBe(0);
  expect(workers).toHaveLength(2);
}, 20000);

it("keeps an idle tools worker alive while documents are open and evicts it once released", async () => {
  const lifecycle: string[] = [];
  await using runtime = ManagedRuntime.make(
    observed(localClientLayer(tools, { idleTimeoutMs: 100 }), {
      lifecycle: ({ type }) => lifecycle.push(type),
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

it("keeps open documents across executor pauses longer than the idle timeout", async () => {
  const lifecycle: string[] = [];
  await using runtime = ManagedRuntime.make(
    observed(localClientLayer(tools, { idleTimeoutMs: 100 }), {
      lifecycle: ({ type }) => lifecycle.push(type),
    }),
  );
  const client = await runtime.runPromise(Effect.service(LocalClient));
  const pause = () => {
    const until = performance.now() + 220;
    while (performance.now() < until);
  };
  const revision = await runtime.runPromise(
    client.openDocument(createPages(1)).pipe(Effect.tap(() => Effect.sync(pause))),
  );
  for (const round of Array.from({ length: 12 }, (_, index) => index)) {
    await new Promise((resolve) => setTimeout(resolve, round * 10));
    pause();
  }
  expect(
    (await runtime.runPromise(client.exportDocument(revision.handle))).byteLength,
  ).toBeGreaterThan(0);
  expect(lifecycle).not.toContain("worker.disposed");
  await runtime.runPromise(client.releaseDocument(revision.handle));
  await expect.poll(() => lifecycle, { timeout: 5000 }).toContain("worker.disposed");
}, 15000);

it("spawns a fresh worker after a worker that never completes its handshake", async () => {
  const workers: Array<Worker> = [];
  const silentWorker = URL.createObjectURL(new Blob([""], { type: "text/javascript" }));
  onTestFinished(() => URL.revokeObjectURL(silentWorker));
  await using runtime = ManagedRuntime.make(
    localClientLayer(
      () => {
        const worker = workers.length === 0 ? new Worker(silentWorker) : tools();
        workers.push(worker);
        return worker;
      },
      {
        timeouts: { control: Duration.seconds(4) },
      },
    ),
  );
  const client = await runtime.runPromise(Effect.service(LocalClient));
  await expect(runtime.runPromise(client.instanceId)).rejects.toMatchObject({
    code: "workerTimeout",
    detail: "control",
  });
  expect(await runtime.runPromise(client.instanceId)).toEqual(expect.any(String));
  expect((await runtime.runPromise(client.capabilities)).length).toBeGreaterThan(0);
  expect(
    await runtime.runPromise(client.parseCsv(new TextEncoder().encode("a,b\n1,2\n"))),
  ).toBeTruthy();
  expect(workers).toHaveLength(2);
}, 15000);

it("fails calls queued behind a crash instead of sending them to the replacement worker", async () => {
  const name = crypto.randomUUID();
  const workers: Array<Worker> = [];
  await using runtime = ManagedRuntime.make(
    localClientLayer(() => {
      const worker =
        workers.length > 0
          ? tools()
          : new Worker(new URL("./block-worker.ts", import.meta.url), { type: "module", name });
      if (workers.length === 0) worker.addEventListener("error", (error) => error.preventDefault());
      workers.push(worker);
      return worker;
    }),
  );
  const client = await runtime.runPromise(Effect.service(LocalClient));
  const id = await runtime.runPromise(client.instanceId);
  await block(name, 800);
  workers[0]?.postMessage("crash");
  const opens = Array.from({ length: 20 }, () =>
    runtime.runPromiseExit(client.openDocument(createPages(1))),
  );
  const exits = await Promise.all(opens);
  const replacement = await runtime.runPromise(client.instanceId);
  expect(replacement).not.toBe(id);
  const opened = exits.filter(Exit.isSuccess).map(({ value }) => value);
  for (const revision of opened) expect(revision.handle.startsWith(id + "/")).toBe(true);
  for (const exit of exits.filter(Exit.isFailure))
    expect(Cause.squash(exit.cause)).toMatchObject({ code: "workerUnavailable" });
  expect(exits.filter(Exit.isFailure).length).toBeGreaterThan(0);
  for (const revision of opened) {
    await expect(runtime.runPromise(client.exportDocument(revision.handle))).rejects.toMatchObject({
      code: "staleHandle",
    });
    await runtime.runPromise(client.releaseDocument(revision.handle));
  }
  expect(workers).toHaveLength(2);
}, 20000);

it("keeps revisions returned by tools open after their source is released", async () => {
  const lifecycle: string[] = [];
  await using runtime = ManagedRuntime.make(
    observed(localClientLayer(tools, { idleTimeoutMs: 100 }), {
      lifecycle: ({ type }) => lifecycle.push(type),
    }),
  );
  const client = await runtime.runPromise(Effect.service(LocalClient));
  const source = await runtime.runPromise(client.openDocument(createPages(2)));
  const optimized = await runtime.runPromise(client.optimizePdf(source));
  const { revisions } = await runtime.runPromise(
    client.splitPdf(source, { kind: "everyPages", pages: 1 }),
  );
  expect(revisions).toHaveLength(2);
  await runtime.runPromise(client.releaseDocument(source.handle));
  await new Promise((resolve) => setTimeout(resolve, 400));
  expect(lifecycle).not.toContain("worker.disposed");
  expect((await runtime.runPromise(client.inspectPdf(optimized.revision.handle))).pageCount).toBe(
    2,
  );
  for (const revision of revisions)
    expect((await runtime.runPromise(client.inspectPdf(revision.handle))).pageCount).toBe(1);
  await runtime.runPromise(client.releaseDocument(optimized.revision.handle));
  for (const revision of revisions)
    await runtime.runPromise(client.releaseDocument(revision.handle));
  await expect.poll(() => lifecycle, { timeout: 5000 }).toContain("worker.disposed");
}, 15000);

it.each([
  ["one worker", tools],
  ["split workers", twoWorkers],
] as const)(
  "keeps revisions appended to tools-owned documents open after their source is released (%s)",
  async (_, workers) => {
    const lifecycle: string[] = [];
    await using runtime = ManagedRuntime.make(
      observed(localClientLayer(workers, { idleTimeoutMs: 100 }), {
        lifecycle: ({ worker, type }) => lifecycle.push(worker + " " + type),
      }),
    );
    const client = await runtime.runPromise(Effect.service(LocalClient));
    const root = new Uint8Array(await (await fetch(rootUrl)).arrayBuffer());
    const idle = () => new Promise((resolve) => setTimeout(resolve, 400));
    const source = await runtime.runPromise(client.openDocument(createPages(1)));
    const withFields = await runtime.runPromise(client.addPdfSignatureFields(source, signatories));
    expect(withFields.handle).not.toBe(source.handle);
    await runtime.runPromise(client.releaseDocument(source.handle));
    await idle();
    expect(lifecycle).not.toContain("tools worker.disposed");
    const withData = await runtime.runPromise(
      client.addPdfValidationData(withFields, { certificates: [root], ocsp: [], crls: [] }),
    );
    expect(withData.handle).not.toBe(withFields.handle);
    await runtime.runPromise(client.releaseDocument(withFields.handle));
    await idle();
    expect(lifecycle).not.toContain("tools worker.disposed");
    expect(
      (await runtime.runPromise(client.exportDocument(withData.handle))).byteLength,
    ).toBeGreaterThan(0);
    const unchanged = await runtime.runPromise(
      client.addPdfValidationData(withData, { certificates: [], ocsp: [], crls: [] }),
    );
    expect(unchanged).toEqual(withData);
    await idle();
    expect(lifecycle).not.toContain("tools worker.disposed");
    await runtime.runPromise(client.releaseDocument(withData.handle));
    await expect.poll(() => lifecycle, { timeout: 5000 }).toContain("tools worker.disposed");
  },
  20000,
);

it("keeps signing previews and receipts open past the idle timeout until they are released", async () => {
  const lifecycle: string[] = [];
  await using runtime = ManagedRuntime.make(
    observed(localClientLayer(tools, { idleTimeoutMs: 100 }), {
      lifecycle: ({ type }) => lifecycle.push(type),
    }),
  );
  const client = await runtime.runPromise(Effect.service(LocalClient));
  const idle = () => new Promise((resolve) => setTimeout(resolve, 400));
  const source = await runtime.runPromise(client.openDocument(createPages(1)));
  const session = await runtime.runPromise(client.openA1(await credentials()));
  const prepared = await runtime.runPromise(
    client.preparePdf(source, {
      session,
      field: { kind: "create", name: "Approval", page: 0, rect: [20, 20, 180, 60] },
      appearance: { kind: "visible" },
      policy: "cades",
    }),
  );
  await runtime.runPromise(client.releaseDocument(source.handle));
  await idle();
  expect(lifecycle).not.toContain("worker.disposed");
  const preview = await runtime.runPromise(client.exportDocument(prepared.previewRevision.handle));
  const receipt = await runtime.runPromise(client.confirmPdf(prepared.preparationId));
  await runtime.runPromise(client.releaseDocument(prepared.previewRevision.handle));
  await idle();
  expect(lifecycle).not.toContain("worker.disposed");
  expect(
    (await runtime.runPromise(client.exportDocument(receipt.signedRevision.handle))).byteLength,
  ).toBe(preview.byteLength);
  await runtime.runPromise(client.releaseDocument(receipt.signedRevision.handle));
  expect(await runtime.runPromise(client.confirmPdf(prepared.preparationId))).toEqual(receipt);
  await expect(
    runtime.runPromise(client.confirmPdf(PreparationId.make("0".repeat(64)))),
  ).rejects.toMatchObject({ code: "preparationUnknown" });
  await runtime.runPromise(client.releasePdf(prepared.preparationId));
  await expect.poll(() => lifecycle, { timeout: 5000 }).toContain("worker.disposed");
  expect(lifecycle.filter((type) => type === "worker.starting")).toHaveLength(1);
}, 20000);

const batchTemplate = {
  field: { kind: "create", name: "Batch", page: 0, rect: [20, 20, 180, 60] },
  appearance: { kind: "badge" },
  policy: "cades",
} as const;

it("rolls back a prepared batch whose caller is interrupted before the snapshot is delivered", async () => {
  const lifecycle: string[] = [];
  const reached = Deferred.makeUnsafe<void>();
  const blockingEvents = Layer.succeed(SignatureKitEvents, {
    enabled: true,
    emit: (input: SignatureKitEventInput) =>
      input.type === "batch.progress"
        ? Deferred.succeed(reached, undefined).pipe(Effect.andThen(Effect.never))
        : Effect.succeed(true),
    events: Stream.empty,
    subscribe: Effect.succeed(Stream.empty),
  });
  await using runtime = ManagedRuntime.make(
    localClientLayer(tools, { idleTimeoutMs: 100 }).pipe(
      Layer.provide(
        Layer.effectDiscard(
          recordStream(
            Lifecycle.use(({ subscribe }) => subscribe),
            ({ type }) => lifecycle.push(type),
          ),
        ),
      ),
      Layer.provideMerge(Layer.merge(blockingEvents, lifecycleLayer)),
    ),
  );
  const client = await runtime.runPromise(Effect.service(LocalClient));
  const session = await runtime.runPromise(client.openA1(await credentials()));
  const source = await runtime.runPromise(client.openDocument(createPages(1)));
  const controller = new AbortController();
  const preparing = runtime.runPromiseExit(
    client.prepareBatch({
      session,
      documents: [{ itemId: "one", revision: source }],
      template: batchTemplate,
    }),
    { signal: controller.signal },
  );
  await Effect.runPromise(Deferred.await(reached));
  controller.abort();
  const exit = await preparing;
  expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
  await runtime.runPromise(client.releaseDocument(source.handle));
  await expect.poll(() => lifecycle, { timeout: 5000 }).toContain("worker.disposed");
}, 30000);

it("drops the batch hold when releaseBatch is interrupted as its response arrives", async () => {
  const lifecycle: string[] = [];
  const responseListeners = new Set<(data: unknown) => void>();
  await using runtime = ManagedRuntime.make(
    observed(
      localClientLayer(
        () => {
          const worker = tools();
          worker.addEventListener("message", ({ data }: MessageEvent<unknown>) =>
            responseListeners.forEach((listener) => listener(data)),
          );
          return worker;
        },
        { idleTimeoutMs: 100 },
      ),
      { lifecycle: ({ type }) => lifecycle.push(type) },
    ),
  );
  const client = await runtime.runPromise(Effect.service(LocalClient));
  const session = await runtime.runPromise(client.openA1(await credentials()));
  const source = await runtime.runPromise(client.openDocument(createPages(1)));
  const batch = await runtime.runPromise(
    client.prepareBatch({
      session,
      documents: [{ itemId: "one", revision: source }],
      template: batchTemplate,
    }),
  );
  await runtime.runPromise(client.releaseDocument(source.handle));
  await runtime.runPromise(client.cancelBatch(batch.batchId));
  const controller = new AbortController();
  const seen = Deferred.makeUnsafe<void>();
  const isReleased = (value: unknown): value is { readonly batchId: string } =>
    Predicate.hasProperty(value, "batchId") && value.batchId === batch.batchId;
  const onResponse = (data: unknown) => {
    if (findIn(data, isReleased) === undefined) return;
    responseListeners.delete(onResponse);
    Deferred.doneUnsafe(seen, Effect.void);
    controller.abort();
  };
  responseListeners.add(onResponse);
  const exit = await runtime.runPromiseExit(client.releaseBatch(batch.batchId), {
    signal: controller.signal,
  });
  responseListeners.delete(onResponse);
  expect(Deferred.isDoneUnsafe(seen)).toBe(true);
  expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
  await expect.poll(() => lifecycle, { timeout: 5000 }).toContain("worker.disposed");
  await expect(runtime.runPromise(client.releaseBatch(batch.batchId))).rejects.toMatchObject({
    code: "batchUnknown",
  });
}, 30000);

it("drains an admitted releaseBatch on a blocked worker before the client layer closes", async () => {
  const name = crypto.randomUUID();
  const pfx = await credentials();
  const released = await Effect.runPromise(
    Effect.gen(function* () {
      const scope = yield* Scope.make();
      const context = yield* Layer.buildWithScope(
        localClientLayer(
          () => new Worker(new URL("./block-worker.ts", import.meta.url), { type: "module", name }),
          { idleTimeoutMs: 100 },
        ),
        scope,
      );
      const client = Context.get(context, LocalClient);
      const session = yield* client.openA1(pfx);
      const source = yield* client.openDocument(createPages(1));
      const batch = yield* client.prepareBatch({
        session,
        documents: [{ itemId: "one", revision: source }],
        template: batchTemplate,
      });
      yield* client.cancelBatch(batch.batchId);
      yield* Effect.promise(() => block(name, 800));
      const releasing = yield* Effect.forkDetach(client.releaseBatch(batch.batchId));
      yield* Effect.sleep("20 millis");
      yield* Scope.close(scope, Exit.void);
      return yield* Fiber.await(releasing);
    }),
  );
  expect(Exit.isSuccess(released) ? released.value.state : String(released)).toBe("cancelled");
}, 30000);

it("releases a composed revision whose caller is interrupted while its event is emitted", async () => {
  const lifecycle: string[] = [];
  const reached = Deferred.makeUnsafe<void>();
  const blockingEvents = Layer.succeed(SignatureKitEvents, {
    enabled: true,
    emit: (input: SignatureKitEventInput) =>
      input.type === "pdf.composed"
        ? Deferred.succeed(reached, undefined).pipe(Effect.andThen(Effect.never))
        : Effect.succeed(true),
    events: Stream.empty,
    subscribe: Effect.succeed(Stream.empty),
  });
  await using runtime = ManagedRuntime.make(
    localClientLayer(tools, { idleTimeoutMs: 100 }).pipe(
      Layer.provide(
        Layer.effectDiscard(
          recordStream(
            Lifecycle.use(({ subscribe }) => subscribe),
            ({ type }) => lifecycle.push(type),
          ),
        ),
      ),
      Layer.provideMerge(Layer.merge(blockingEvents, lifecycleLayer)),
    ),
  );
  const client = await runtime.runPromise(Effect.service(LocalClient));
  const controller = new AbortController();
  const composing = runtime.runPromiseExit(
    client.composeDocument({ document: Document(Page([Text("Rollback")])) }),
    { signal: controller.signal },
  );
  await Effect.runPromise(Deferred.await(reached));
  controller.abort();
  expect(Exit.hasInterrupts(await composing)).toBe(true);
  await expect.poll(() => lifecycle, { timeout: 5000 }).toContain("worker.disposed");
}, 30000);

it("keeps a single worker with a live batch past the idle timeout until the batch is released", async () => {
  const lifecycle: string[] = [];
  await using runtime = ManagedRuntime.make(
    observed(localClientLayer(tools, { idleTimeoutMs: 100 }), {
      lifecycle: ({ type }) => lifecycle.push(type),
    }),
  );
  const client = await runtime.runPromise(Effect.service(LocalClient));
  const idle = () => new Promise((resolve) => setTimeout(resolve, 400));
  const session = await runtime.runPromise(client.openA1(await credentials()));
  const source = await runtime.runPromise(client.openDocument(createPages(1)));
  const batch = await runtime.runPromise(
    client.prepareBatch({
      session,
      documents: [{ itemId: "one", revision: source }],
      template: {
        field: { kind: "create", name: "Batch", page: 0, rect: [20, 20, 180, 60] },
        appearance: { kind: "badge" },
        policy: "cades",
      },
    }),
  );
  await runtime.runPromise(client.releaseDocument(source.handle));
  await idle();
  expect(lifecycle).not.toContain("worker.disposed");
  const prepared = batch.items[0]?.preparation ?? expect.fail(JSON.stringify(batch.items));
  await runtime.runPromise(
    client.confirmBatch(batch.batchId, [{ itemId: "one", preparationId: prepared.preparationId }]),
  );
  await runtime.runPromise(Stream.runDrain(client.batchEvents(batch.batchId)));
  await idle();
  expect(lifecycle).not.toContain("worker.disposed");
  const completed = await runtime.runPromise(client.batchSnapshot(batch.batchId));
  expect(completed.state).toBe("completed");
  expect(completed.items[0]?.receipt).toBeDefined();
  await runtime.runPromise(client.releaseBatch(batch.batchId));
  await expect.poll(() => lifecycle, { timeout: 5000 }).toContain("worker.disposed");
  expect(lifecycle.filter((type) => type === "worker.starting")).toHaveLength(1);
  await expect(runtime.runPromise(client.releaseBatch(batch.batchId))).rejects.toMatchObject({
    code: "batchUnknown",
  });
}, 30000);

const scriptedSigner = (name: string) => () =>
  new Worker(new URL("./scripted-signer.worker.ts", import.meta.url), { type: "module", name });
const signerScript = (name: string) => {
  const channel = new BroadcastChannel(name);
  onTestFinished(() => channel.close());
  const received: Array<unknown> = [];
  channel.addEventListener("message", ({ data }: MessageEvent<unknown>) => received.push(data));
  return {
    received,
    arrived: (count: number, request = "confirming") =>
      expect
        .poll(() => received.filter((data) => data === request).length, { timeout: 8000 })
        .toBe(count),
    answer: (request = "confirming") => channel.postMessage(`answer ${request}`),
    crash: () => channel.postMessage("crash"),
    settled: () => {
      const sender = new BroadcastChannel(name);
      return new Promise<void>((resolve) => {
        const receive = ({ data }: MessageEvent<unknown>) => {
          if (data !== "settled") return;
          channel.removeEventListener("message", receive);
          sender.close();
          resolve();
        };
        channel.addEventListener("message", receive);
        sender.postMessage("settled");
      });
    },
  };
};
const repeatedPreparation = PreparationId.make("a".repeat(64));

it("retains each worker generation's receipt when a preparation id repeats across generations", async () => {
  const name = crypto.randomUUID();
  const lifecycle: string[] = [];
  await using runtime = ManagedRuntime.make(
    observed(localClientLayer(scriptedSigner(name), { idleTimeoutMs: 100 }), {
      lifecycle: ({ type }) => lifecycle.push(type),
    }),
  );
  const client = await runtime.runPromise(Effect.service(LocalClient));
  const script = signerScript(name);
  const confirm = async (count: number) => {
    const pending = runtime.runPromise(client.confirmPdf(repeatedPreparation));
    await script.arrived(count);
    script.answer();
    return pending;
  };
  const first = await confirm(1);
  await runtime.runPromise(client.releaseDocument(first.signedRevision.handle));
  await expect.poll(() => lifecycle, { timeout: 5000 }).toContain("worker.disposed");
  const second = await confirm(2);
  expect(second.preparationId).toBe(first.preparationId);
  expect(second.signedRevision.handle).not.toBe(first.signedRevision.handle);
  await new Promise((resolve) => setTimeout(resolve, 400));
  expect(await runtime.runPromise(client.exportDocument(second.signedRevision.handle))).toEqual(
    new Uint8Array([1, 2, 3]),
  );
  expect(lifecycle.filter((type) => type === "worker.starting")).toHaveLength(2);
  await runtime.runPromise(client.releaseDocument(second.signedRevision.handle));
  await expect
    .poll(() => lifecycle.filter((type) => type === "worker.disposed"), { timeout: 5000 })
    .toHaveLength(2);
}, 20000);

it("does not retain a receipt again when a concurrent confirmation answers after its release", async () => {
  const name = crypto.randomUUID();
  const lifecycle: string[] = [];
  await using runtime = ManagedRuntime.make(
    observed(localClientLayer(scriptedSigner(name), { idleTimeoutMs: 100 }), {
      lifecycle: ({ type }) => lifecycle.push(type),
    }),
  );
  const client = await runtime.runPromise(Effect.service(LocalClient));
  const script = signerScript(name);
  const first = runtime.runPromise(client.confirmPdf(repeatedPreparation));
  const second = runtime.runPromise(client.confirmPdf(repeatedPreparation));
  await script.arrived(2);
  script.answer();
  const receipt = await first;
  await runtime.runPromise(client.releaseDocument(receipt.signedRevision.handle));
  script.answer();
  expect((await second).signedRevision.handle).toBe(receipt.signedRevision.handle);
  await expect.poll(() => lifecycle, { timeout: 5000 }).toContain("worker.disposed");
  expect(lifecycle.filter((type) => type === "worker.starting")).toHaveLength(1);
}, 20000);

const preparations = async () => {
  const name = crypto.randomUUID();
  const lifecycle: string[] = [];
  const runtime = ManagedRuntime.make(
    observed(
      localClientLayer(() => {
        const worker = scriptedSigner(name)();
        worker.addEventListener("error", (event) => event.preventDefault());
        return worker;
      }),
      { lifecycle: ({ type }) => lifecycle.push(type) },
    ),
  );
  onTestFinished(() => runtime.dispose());
  const client = await runtime.runPromise(Effect.service(LocalClient));
  const script = signerScript(name);
  const signed: Array<Handle> = [];
  const prepare = (signal?: AbortSignal) =>
    Effect.gen(function* () {
      const pending = yield* Effect.forkChild(client.confirmPdf(repeatedPreparation));
      yield* Effect.promise(() =>
        expect.poll(() => script.received.at(-1), { timeout: 8000 }).toBe("confirming"),
      );
      script.answer();
      const { signedRevision } = yield* Fiber.join(pending);
      signed.push(signedRevision.handle);
      return yield* client.preparePdf(signedRevision, {
        session: { sessionId: crypto.randomUUID(), generation: 1 },
        field: { kind: "existing", name: "Approval" },
        appearance: { kind: "none" },
        policy: "cades",
      });
    }).pipe((effect) => runtime.runPromiseExit(effect, { signal }));
  const answered = () =>
    runtime.runPromise(client.exportDocument(signed.at(-1) ?? expect.fail("Missing revision")));
  return { answered, lifecycle, prepare, script };
};

it("releases an abandoned preparation whose id a dead worker generation also prepared", async () => {
  const { lifecycle, prepare, script } = await preparations();
  const first = prepare();
  await script.arrived(1, "preparing");
  script.answer("preparing");
  expect(Exit.isSuccess(await first)).toBe(true);
  script.crash();
  await expect.poll(() => lifecycle).toContain("worker.disposed");
  const controller = new AbortController();
  const second = prepare(controller.signal);
  await script.arrived(2, "preparing");
  controller.abort();
  expect(Exit.hasInterrupts(await second)).toBe(true);
  script.answer("preparing");
  await script.arrived(1, "released");
}, 20000);

it("does not respawn a crashed worker to release a preparation that died with it", async () => {
  const { answered, lifecycle, prepare, script } = await preparations();
  const controller = new AbortController();
  const abandoned = prepare(controller.signal);
  await script.arrived(1, "preparing");
  const pending = prepare();
  await script.arrived(2, "preparing");
  controller.abort();
  expect(Exit.hasInterrupts(await abandoned)).toBe(true);
  script.answer("preparing");
  await script.arrived(1, "document released");
  await answered();
  script.crash();
  expect(Exit.isFailure(await pending)).toBe(true);
  await expect.poll(() => lifecycle).toContain("worker.disposed");
  for (const _ of Array.from({ length: 50 })) await script.settled();
  expect(lifecycle.filter((type) => type === "worker.starting")).toHaveLength(1);
}, 20000);

it("creates no worker for a call interrupted before its worker starts", async () => {
  const workers: Array<Worker> = [];
  await using runtime = ManagedRuntime.make(
    localClientLayer(() => {
      const worker = tools();
      workers.push(worker);
      return worker;
    }),
  );
  const client = await runtime.runPromise(Effect.service(LocalClient));
  const controller = new AbortController();
  const pending = runtime.runPromiseExit(client.instanceId, { signal: controller.signal });
  controller.abort();
  expect(Exit.hasInterrupts(await pending)).toBe(true);
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(workers).toHaveLength(0);
  expect(await runtime.runPromise(client.instanceId)).toEqual(expect.any(String));
  expect(workers).toHaveLength(1);
}, 15000);

it("closes a bitmap that arrives after its caller was interrupted and the client disposed", async () => {
  const name = crypto.randomUUID();
  const bitmaps: Array<ImageBitmap> = [];
  const runtime = ManagedRuntime.make(
    localClientLayer(() => {
      const worker = new Worker(new URL("./block-worker.ts", import.meta.url), {
        type: "module",
        name,
      });
      worker.addEventListener("message", ({ data }: MessageEvent<unknown>) => {
        const bitmap = findIn(data, isBitmap);
        if (bitmap !== undefined) bitmaps.push(bitmap);
      });
      return worker;
    }),
  );
  onTestFinished(() => runtime.dispose());
  const client = await runtime.runPromise(Effect.service(LocalClient));
  const revision = await runtime.runPromise(client.openDocument(createPages(1)));
  await block(name, 1000);
  const controller = new AbortController();
  const canvas = document.createElement("canvas");
  const pending = runtime.runPromiseExit(
    paintPage(canvas, { handle: revision.handle, pageIndex: 0, scale: 1 }),
    { signal: controller.signal },
  );
  await new Promise((resolve) => setTimeout(resolve, 50));
  const started = performance.now();
  controller.abort();
  const exit = await pending;
  expect(performance.now() - started).toBeLessThan(500);
  expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
  await runtime.dispose();
  await new Promise((resolve) => setTimeout(resolve, 1500));
  expect(bitmaps.map(({ width }) => width)).toEqual(bitmaps.map(() => 0));
  expect([canvas.width, canvas.height]).toEqual([300, 150]);
}, 20000);

it("rejects handles from a crashed worker locally without dispatching them", async () => {
  const name = crypto.randomUUID();
  const workers: Array<Worker> = [];
  await using runtime = ManagedRuntime.make(
    localClientLayer(() => {
      const worker =
        workers.length > 0
          ? new Worker(new URL("./block-worker.ts", import.meta.url), { type: "module", name })
          : new Worker(new URL("./crash-worker.ts", import.meta.url), { type: "module" });
      if (workers.length === 0) worker.addEventListener("error", (error) => error.preventDefault());
      workers.push(worker);
      return worker;
    }),
  );
  const client = await runtime.runPromise(Effect.service(LocalClient));
  const id = await runtime.runPromise(client.instanceId);
  const revision = await runtime.runPromise(client.openDocument(createPages(1)));
  workers[0]?.postMessage("crash");
  await expect.poll(() => runtime.runPromise(client.instanceId), { timeout: 8000 }).not.toBe(id);
  await block(name, 3000);
  const started = performance.now();
  const stale = <A>(attempt: Effect.Effect<A, LocalError>) =>
    expect(runtime.runPromise(attempt)).rejects.toMatchObject({ code: "staleHandle" });
  await stale(client.inspectPdf(revision.handle));
  await stale(client.readPage({ handle: revision.handle, pageIndex: 0 }));
  await stale(client.optimizePdf(revision));
  expect(performance.now() - started).toBeLessThan(1000);
}, 20000);

it("reports a worker factory that throws after idle eviction as workerUnavailable", async () => {
  const lifecycle: string[] = [];
  const attempts: Array<number> = [];
  await using runtime = ManagedRuntime.make(
    observed(
      localClientLayer(
        () => {
          attempts.push(attempts.length);
          if (attempts.length === 2) throw new Error("factory failed");
          return tools();
        },
        { idleTimeoutMs: 100 },
      ),
      { lifecycle: ({ type }) => lifecycle.push(type) },
    ),
  );
  const client = await runtime.runPromise(Effect.service(LocalClient));
  const id = await runtime.runPromise(client.instanceId);
  await expect.poll(() => lifecycle, { timeout: 5000 }).toContain("worker.disposed");
  await expect(runtime.runPromise(client.instanceId)).rejects.toMatchObject({
    code: "workerUnavailable",
    workerReason: "WorkerSpawnError",
  });
  expect(await runtime.runPromise(client.instanceId)).not.toBe(id);
  expect(attempts).toHaveLength(3);
}, 15000);

it("replaces a worker that fails to spawn or answers a skewed Hello and terminates the rejected one", async () => {
  const name = crypto.randomUUID();
  const lifecycle: string[] = [];
  const attempts: Array<string> = [];
  await using runtime = ManagedRuntime.make(
    observed(
      localClientLayer(() => {
        attempts.push(attempts.length === 0 ? "throw" : attempts.length === 1 ? "skewed" : "tools");
        if (attempts.length === 1) throw new Error("factory failed");
        return attempts.length === 2
          ? new Worker(new URL("./skewed-hello.worker.ts", import.meta.url), {
              type: "module",
              name,
            })
          : tools();
      }),
      { lifecycle: ({ type }) => lifecycle.push(type) },
    ),
  );
  const client = await runtime.runPromise(Effect.service(LocalClient));
  await expect(runtime.runPromise(client.instanceId)).rejects.toMatchObject({
    code: "workerUnavailable",
    workerReason: "WorkerSpawnError",
  });
  await expect(runtime.runPromise(client.instanceId)).rejects.toMatchObject({
    code: "protocolMismatch",
  });
  const channel = new BroadcastChannel(name);
  onTestFinished(() => channel.close());
  const replies: unknown[] = [];
  channel.addEventListener("message", ({ data }: MessageEvent<unknown>) => replies.push(data));
  channel.postMessage("ping");
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect(replies).toEqual([]);
  expect(await runtime.runPromise(client.instanceId)).toEqual(expect.any(String));
  expect(attempts).toEqual(["throw", "skewed", "tools"]);
  expect(lifecycle.filter((type) => type === "worker.starting")).toHaveLength(3);
  expect(lifecycle.filter((type) => type === "worker.ready")).toHaveLength(1);
}, 15000);

it("rejects a worker that still announces protocol 24", async () => {
  expect(PROTOCOL_VERSION).toBe(25);
  await using runtime = ManagedRuntime.make(
    localClientLayer(
      () =>
        new Worker(new URL("./skewed-hello.worker.ts", import.meta.url), {
          type: "module",
          name: `${crypto.randomUUID()}:24`,
        }),
    ),
  );
  const client = await runtime.runPromise(Effect.service(LocalClient));
  await expect(runtime.runPromise(client.instanceId)).rejects.toMatchObject({
    code: "protocolMismatch",
  });
}, 15000);

it("retries thumbnails after a failed open and serves keyed sources with interruption", async () => {
  const workers: Array<Worker> = [];
  await using runtime = ManagedRuntime.make(
    SignatureKit.layer({
      workers: () => {
        const worker = tools();
        workers.push(worker);
        return worker;
      },
      timeouts: { heavy: Duration.seconds(1) },
    }),
  );
  await runtime.runPromise(LocalClient.use((client) => client.instanceId));
  workers[0]?.terminate();
  await using owner = scoped(runtime);
  const single = await owner.run(createThumbnailCache({ source: createPages(1) }));
  await expect(lease(runtime, single.acquire(0))).rejects.toMatchObject({
    code: "workerTimeout",
  });
  const recovered = await lease(runtime, single.acquire(0));
  expect([recovered.width, recovered.height]).toEqual([30, 45]);
  await recovered.release();
  expect(workers).toHaveLength(2);
  const cache = await owner.run(createThumbnailCache());
  await expect(lease(runtime, cache.acquire(0))).rejects.toMatchObject({
    code: "operationUnavailable",
  });
  const one = createPages(1);
  const two = createPages(2);
  const [a, b] = await Promise.all([
    lease(runtime, cache.acquireFor("one", one, 0)),
    lease(runtime, cache.acquireFor("two", two, 1, { scale: 0.5 })),
  ]);
  expect(a.url).not.toBe(b.url);
  expect([b.width, b.height]).toEqual([60, 90]);
  const again = await lease(runtime, cache.acquireFor("one", one, 0));
  expect(again.url).toBe(a.url);
  await again.release();
  const controller = new AbortController();
  const pending = runtime.runPromiseExit(Effect.scoped(cache.acquireFor("two", two, 0)), {
    signal: controller.signal,
  });
  controller.abort();
  const interrupted = await pending;
  expect(Exit.isFailure(interrupted) && Cause.hasInterruptsOnly(interrupted.cause)).toBe(true);
  const retried = await lease(runtime, cache.acquireFor("two", two, 0));
  expect([retried.width, retried.height]).toEqual([30, 45]);
  await retried.release();
  await a.release();
  await owner.run(cache.releaseSource("one"));
  await expect(fetch(a.url)).rejects.toBeDefined();
  expect((await fetch(b.url)).ok).toBe(true);
  await b.release();
  await owner.close();
  await expect(fetch(b.url)).rejects.toBeDefined();
}, 20000);

it("starts the signer worker only for signing and shares one runtime with Effect callers", async () => {
  const lifecycle: string[] = [];
  await using runtime = ManagedRuntime.make(SignatureKit.layer({ workers: twoWorkers }));
  await runtime.runPromise(
    recordStream(
      SignatureKit.use(({ lifecycle }) => lifecycle.subscribe),
      ({ worker, type }) => lifecycle.push(worker + " " + type),
    ),
  );
  const pdf = await runtime.runPromise(
    SignatureKit.use(({ documents }) =>
      documents.compose({ document: Document(Page([Text("Only tools")])) }),
    ),
  );
  expect(new TextDecoder().decode(pdf.subarray(0, 5))).toBe("%PDF-");
  const rows = await runtime.runPromise(
    LocalClient.use((client) => client.parseCsv(new TextEncoder().encode("a,b\n1,2"))),
  );
  expect(rows).toBeDefined();
  expect(lifecycle.filter((event) => event.startsWith("signer"))).toEqual([]);
  const input = await credentials();
  const details = await runtime.runPromise(SignatureKit.use(({ signer }) => signer.readA1(input)));
  expect(details.cpf).toBeTruthy();
  await expect.poll(() => lifecycle).toContain("signer worker.ready");
  await runtime.dispose();
  await expect.poll(() => lifecycle).toContain("signer worker.disposed");
}, 20000);

it("provides the Effect-native service from SignatureKit.layer", async () => {
  await using runtime = ManagedRuntime.make(SignatureKit.layer({ workers: tools }));
  const pdf = await runtime.runPromise(
    SignatureKit.use(({ documents }) => documents.compose(Document(Page([Text("Layer")])))),
  );
  expect(new TextDecoder().decode(pdf.subarray(0, 5))).toBe("%PDF-");
  const capabilities = await runtime.runPromise(LocalClient.use((client) => client.capabilities));
  expect(capabilities).toContain("PdfRenderPage");
});

it("closes controllers on disposed app runtimes with runtimeClosed and rejects attachments after close", async () => {
  await using runtime = ManagedRuntime.make(SignatureKit.layer({ workers: tools }));
  const run = runIn(runtime);
  const placement = await run(
    createPlacementController({
      viewport: { width: 100, height: 100, transform: [1, 0, 0, -1, 0, 100] },
      page: { pageIndex: 0, mediaBox: [0, 0, 100, 100], cropBox: [0, 0, 100, 100], rotate: 0 },
      initial: { name: "Signer", pageIndex: 0, rect: PdfRect([10, 10, 50, 30]) },
    }),
  );
  const viewer = await run(createViewerController({ source: createPages(1) }));
  const host = document.createElement("div");
  await run(viewer.attach(host));
  expect(host.childElementCount).toBe(1);
  await runtime.dispose();
  expect((await Effect.runPromise(viewer.state)).closed).toBe(true);
  expect(host.childElementCount).toBe(0);
  const error = await Effect.runPromise(Effect.flip(viewer.open));
  expect(isSignatureKitError(error)).toBe(true);
  expect(error).toMatchObject({ _tag: "LocalError", code: "runtimeClosed" });
  await expect(Effect.runPromise(Effect.scoped(placement.attach(host)))).rejects.toMatchObject({
    code: "runtimeClosed",
  });
  const closed = await Effect.runPromise(
    Effect.scoped(
      createPlacementController({
        viewport: { width: 100, height: 100, transform: [1, 0, 0, -1, 0, 100] },
        page: { pageIndex: 0, mediaBox: [0, 0, 100, 100], cropBox: [0, 0, 100, 100], rotate: 0 },
        initial: { name: "Signer", pageIndex: 0, rect: PdfRect([10, 10, 50, 30]) },
      }),
    ),
  );
  await expect(Effect.runPromise(Effect.scoped(closed.attach(host)))).rejects.toMatchObject({
    code: "runtimeClosed",
  });
  expect(host.childElementCount).toBe(0);
});

it("converts placements to visibleRect fields that sign at the same PDF rectangle", async () => {
  await using runtime = ManagedRuntime.make(SignatureKit.layer({ workers: twoWorkers }));
  const client = await runtime.runPromise(Effect.service(LocalClient));
  const pdf = createPages(1);
  const revision = await runtime.runPromise(client.openDocument(pdf, { transfer: false }));
  const viewport = await runtime.runPromise(
    paintPage(document.createElement("canvas"), {
      handle: revision.handle,
      pageIndex: 0,
      scale: 2,
      rotation: 90,
    }),
  );
  const read = await runtime.runPromise(client.readPage({ handle: revision.handle, pageIndex: 0 }));
  expect(viewport.rotation).toBe((read.page.rotate + 90) % 360);
  await runtime.runPromise(client.releaseDocument(revision.handle));
  const placement = { name: "Visible", pageIndex: 0, rect: PdfRect([40, 20, 140, 120]) };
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
  expect(
    await runtime.runPromise(
      Effect.scoped(
        Effect.flatMap(
          createPlacementController({
            viewport,
            page: { pageIndex: read.pageIndex, ...read.page },
            initial: placement,
          }),
          (controller) => controller.toVisibleRect,
        ),
      ),
    ),
  ).toEqual(fromPage);
  const input = await credentials();
  const signed = await runtime.runPromise(
    SignatureKit.use(({ signer }) => signer.signPdf(input, { pdf, field: fromPage })),
  );
  const output = await runtime.runPromise(client.openDocument(signed.pdf));
  const report = await runtime.runPromise(client.pdfSignatureFields(output));
  const widget = report.fields.find((field) => field.name === "Visible")?.widgets[0]?.rect;
  expect(widget).toBeDefined();
  for (const [index, value] of placement.rect.entries())
    expect(widget?.[index]).toBeCloseTo(value, 3);
}, 30000);
