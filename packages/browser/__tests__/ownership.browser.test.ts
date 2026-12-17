import { expect, it, onTestFinished } from "vitest";
import {
  Cause,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Layer,
  ManagedRuntime,
  Predicate,
  Redacted,
  References,
  Stream,
} from "effect";
import {
  Lifecycle,
  LocalClient,
  lifecycleLayer,
  localClientLayer,
} from "@signature-kit/browser/client";
import {
  eventsLayer,
  SignatureKitEvents,
  type SignatureKitEventInput,
} from "@signature-kit/engine/events";
import { Handle, type LocalError } from "@signature-kit/engine/rpc";
import { createPages } from "../../../tooling/testing/fixtures/local/pdf.js";
import pfxUrl from "../../../tooling/testing/fixtures/cosign/ecpf.p12?url&inline";
import { findIn, isHandle } from "./messages.js";
import { recordStream } from "./record.js";

const credentials = async () => ({
  pfx: Redacted.make(new Uint8Array(await (await fetch(pfxUrl)).arrayBuffer())),
  password: Redacted.make("changeit"),
});
const worker = (entry: string, name?: string) =>
  new Worker(new URL(entry, import.meta.url), {
    type: "module",
    ...(name === undefined ? {} : { name }),
  });
const tools = () => worker("../src/worker.ts");
const signing = () => worker("../src/signing-worker.ts");

const isReceipt = (value: unknown): value is { readonly receiptId: unknown } =>
  Predicate.hasProperty(value, "receiptId");

const heldReceipts = () => {
  const held: Array<{ readonly handle: Handle; readonly deliver: () => void }> = [];
  return {
    create: () => {
      const target = tools();
      const delivering = new Set<unknown>();
      target.addEventListener("message", (event: MessageEvent<unknown>) => {
        const receipt = findIn(event.data, isReceipt);
        if (receipt === undefined || delivering.has(event.data)) return;
        event.stopImmediatePropagation();
        held.push({
          handle: Handle.make(
            findIn(receipt, isHandle) ?? expect.fail("The receipt has no handle"),
          ),
          deliver: () => {
            delivering.add(event.data);
            target.dispatchEvent(new MessageEvent("message", { data: event.data }));
          },
        });
      });
      return target;
    },
    arrived: (count: number) => expect.poll(() => held.length, { timeout: 10_000 }).toBe(count),
    deliver: (index: number) => (held[index] ?? expect.fail("No held receipt")).deliver(),
    handle: (index: number) => (held[index] ?? expect.fail("No held receipt")).handle,
  };
};

const blockedEvents = (type: SignatureKitEventInput["type"], armed = () => true) => {
  const reached = Deferred.makeUnsafe<void>();
  return {
    reached: Effect.runPromise(Deferred.await(reached)),
    layer: Layer.succeed(SignatureKitEvents, {
      enabled: true,
      emit: (input: SignatureKitEventInput) =>
        Effect.suspend(() =>
          input.type === type && armed() && Deferred.doneUnsafe(reached, Effect.void)
            ? Effect.never
            : Effect.succeed(true),
        ),
      events: Stream.empty,
      subscribe: Effect.succeed(Stream.empty),
    }),
  };
};

const recorded = <A, E, R>(layer: Layer.Layer<A, E, R>, lifecycle: string[]) =>
  layer.pipe(
    Layer.provide(
      Layer.effectDiscard(
        recordStream(
          Lifecycle.use(({ subscribe }) => subscribe),
          ({ type }) => lifecycle.push(type),
        ),
      ),
    ),
    Layer.provideMerge(lifecycleLayer),
  );

const prepare = async (runtime: ManagedRuntime.ManagedRuntime<LocalClient, LocalError>) => {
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
  await runtime.runPromise(client.releaseDocument(source.handle));
  return { client, session, prepared };
};

const exported = (client: LocalClient["Service"], handle: Handle) =>
  client
    .exportDocument(handle)
    .pipe(Effect.match({ onFailure: ({ code }) => code, onSuccess: () => "exported" }));
const interrupted = (exit: Exit.Exit<unknown, unknown>) =>
  Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause);

it.each([
  { callers: 2, interrupts: [1] },
  { callers: 2, interrupts: [0] },
  { callers: 3, interrupts: [0] },
  { callers: 3, interrupts: [1] },
  { callers: 3, interrupts: [2] },
  { callers: 3, interrupts: [0, 1] },
  { callers: 3, interrupts: [1, 2] },
])(
  "keeps a delivered receipt after releasePdf when callers $interrupts of $callers are cleaned up later",
  async ({ callers, interrupts }) => {
    const lifecycle: string[] = [];
    const receipts = heldReceipts();
    await using runtime = ManagedRuntime.make(
      recorded(localClientLayer(receipts.create, { idleTimeoutMs: 100 }), lifecycle),
    );
    const { client, prepared } = await prepare(runtime);
    await runtime.runPromise(client.releaseDocument(prepared.previewRevision.handle));
    const confirmations = Array.from({ length: callers }, () => {
      const controller = new AbortController();
      return {
        controller,
        exit: runtime.runPromiseExit(client.confirmPdf(prepared.preparationId), {
          signal: controller.signal,
        }),
      };
    });
    await receipts.arrived(callers);
    for (const index of interrupts) confirmations[index]?.controller.abort();
    for (const index of interrupts)
      expect(interrupted((await confirmations[index]?.exit) ?? Exit.void)).toBe(true);
    const survivors = confirmations.flatMap((_, index) =>
      interrupts.includes(index) ? [] : [index],
    );
    for (const index of survivors) {
      receipts.deliver(index);
      expect(Exit.isSuccess((await confirmations[index]?.exit) ?? Exit.interrupt())).toBe(true);
    }
    const handle = receipts.handle(survivors[0] ?? 0);
    await runtime.runPromise(client.releasePdf(prepared.preparationId));
    for (const index of interrupts) receipts.deliver(index);
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(await runtime.runPromise(exported(client, handle))).toBe("exported");
    expect(lifecycle).not.toContain("worker.disposed");
    await runtime.runPromise(client.releaseDocument(handle));
    await expect.poll(() => lifecycle, { timeout: 5000 }).toContain("worker.disposed");
    expect(lifecycle.filter((type) => type === "worker.starting")).toHaveLength(1);
  },
  30_000,
);

it.each([1, 3])(
  "releases the signed revision and the preparation once all %i confirmations were interrupted",
  async (callers) => {
    const receipts = heldReceipts();
    await using runtime = ManagedRuntime.make(localClientLayer(receipts.create));
    const { client, prepared } = await prepare(runtime);
    const controller = new AbortController();
    const exits = Array.from({ length: callers }, () =>
      runtime.runPromiseExit(client.confirmPdf(prepared.preparationId), {
        signal: controller.signal,
      }),
    );
    await receipts.arrived(callers);
    controller.abort();
    expect((await Promise.all(exits)).every(interrupted)).toBe(true);
    const handle = receipts.handle(0);
    for (const index of Array.from({ length: callers - 1 }, (_, index) => index)) {
      receipts.deliver(index);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(await runtime.runPromise(exported(client, handle))).toBe("exported");
    }
    receipts.deliver(callers - 1);
    await expect.poll(() => runtime.runPromise(exported(client, handle))).toBe("unknownHandle");
    await expect(
      runtime.runPromise(client.confirmPdf(prepared.preparationId)),
    ).rejects.toMatchObject({ code: "preparationUnknown" });
  },
  30_000,
);

it("gives a confirmation made during an interrupted one's cleanup its own receipt", async () => {
  const receipts = heldReceipts();
  await using runtime = ManagedRuntime.make(localClientLayer(receipts.create));
  const { client, prepared } = await prepare(runtime);
  const controller = new AbortController();
  const first = runtime.runPromiseExit(client.confirmPdf(prepared.preparationId), {
    signal: controller.signal,
  });
  await receipts.arrived(1);
  controller.abort();
  expect(interrupted(await first)).toBe(true);
  const second = runtime.runPromise(client.confirmPdf(prepared.preparationId));
  await receipts.arrived(2);
  receipts.deliver(0);
  receipts.deliver(1);
  const receipt = await second;
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(await runtime.runPromise(exported(client, receipt.signedRevision.handle))).toBe(
    "exported",
  );
}, 30_000);

it("releases a signed revision whose only caller is interrupted while pdf.signed is emitted", async () => {
  const lifecycle: string[] = [];
  const receipts = heldReceipts();
  const events = blockedEvents("pdf.signed");
  await using runtime = ManagedRuntime.make(
    recorded(localClientLayer(receipts.create, { idleTimeoutMs: 100 }), lifecycle).pipe(
      Layer.provideMerge(events.layer),
    ),
  );
  const { client, prepared } = await prepare(runtime);
  const controller = new AbortController();
  const confirming = runtime.runPromiseExit(client.confirmPdf(prepared.preparationId), {
    signal: controller.signal,
  });
  await receipts.arrived(1);
  receipts.deliver(0);
  await events.reached;
  controller.abort();
  expect(interrupted(await confirming)).toBe(true);
  expect(await runtime.runPromise(exported(client, receipts.handle(0)))).toBe("unknownHandle");
  await expect(runtime.runPromise(client.confirmPdf(prepared.preparationId))).rejects.toMatchObject(
    { code: "preparationUnknown" },
  );
  await runtime.runPromise(client.releaseDocument(prepared.previewRevision.handle));
  await expect.poll(() => lifecycle, { timeout: 5000 }).toContain("worker.disposed");
}, 30_000);

it.each(["before", "after"])(
  "keeps another caller's receipt when a caller is interrupted while pdf.signed is emitted %s releasePdf",
  async (order) => {
    const lifecycle: string[] = [];
    const receipts = heldReceipts();
    const events = blockedEvents("pdf.signed");
    await using runtime = ManagedRuntime.make(
      recorded(localClientLayer(receipts.create, { idleTimeoutMs: 100 }), lifecycle).pipe(
        Layer.provideMerge(events.layer),
      ),
    );
    const { client, prepared } = await prepare(runtime);
    await runtime.runPromise(client.releaseDocument(prepared.previewRevision.handle));
    const controller = new AbortController();
    const emitting = runtime.runPromiseExit(client.confirmPdf(prepared.preparationId), {
      signal: controller.signal,
    });
    await receipts.arrived(1);
    receipts.deliver(0);
    await events.reached;
    const confirming = runtime.runPromise(client.confirmPdf(prepared.preparationId));
    await receipts.arrived(2);
    receipts.deliver(1);
    const receipt = await confirming;
    if (order === "after") await runtime.runPromise(client.releasePdf(prepared.preparationId));
    controller.abort();
    expect(interrupted(await emitting)).toBe(true);
    if (order === "before") await runtime.runPromise(client.releasePdf(prepared.preparationId));
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(await runtime.runPromise(exported(client, receipt.signedRevision.handle))).toBe(
      "exported",
    );
    await runtime.runPromise(client.releaseDocument(receipt.signedRevision.handle));
    await expect.poll(() => lifecycle, { timeout: 5000 }).toContain("worker.disposed");
    expect(lifecycle.filter((type) => type === "worker.starting")).toHaveLength(1);
  },
  30_000,
);

it("drops tools copies of a released batch when releaseBatch is interrupted while progress is emitted", async () => {
  const releasing = new AbortController();
  const armed = new Set<string>();
  const events = blockedEvents("batch.progress", () => armed.size > 0);
  await using runtime = ManagedRuntime.make(
    localClientLayer({ createToolsWorker: tools, createSignerWorker: signing }).pipe(
      Layer.provideMerge(events.layer),
    ),
  );
  const client = await runtime.runPromise(Effect.service(LocalClient));
  const session = await runtime.runPromise(client.openA1(await credentials()));
  const source = await runtime.runPromise(client.openDocument(createPages(1)));
  const batch = await runtime.runPromise(
    client.prepareBatch({
      session,
      documents: [{ itemId: "one", revision: source }],
      template: {
        field: { kind: "create", name: "Batch", page: 0, rect: [20, 20, 180, 60] },
        appearance: { kind: "visible" },
        policy: "cades",
      },
    }),
  );
  const preview =
    batch.items[0]?.preparation?.previewRevision ?? expect.fail(JSON.stringify(batch.items));
  expect((await runtime.runPromise(client.inspectPdf(preview.handle))).pageCount).toBe(1);
  await runtime.runPromise(client.cancelBatch(batch.batchId));
  armed.add(batch.batchId);
  const exit = runtime.runPromiseExit(client.releaseBatch(batch.batchId), {
    signal: releasing.signal,
  });
  await events.reached;
  releasing.abort();
  expect(interrupted(await exit)).toBe(true);
  await expect(runtime.runPromise(client.inspectPdf(preview.handle))).rejects.toMatchObject({
    code: "unknownHandle",
  });
}, 30_000);

it("interrupts a cross-worker copy promptly and releases the copy that arrives late", async () => {
  const name = crypto.randomUUID();
  const copies: Handle[] = [];
  const read = Deferred.makeUnsafe<void>();
  const armed = new Set<string>();
  await using runtime = ManagedRuntime.make(
    localClientLayer({
      createToolsWorker: () => {
        const created = worker("./block-worker.ts", name);
        created.addEventListener("message", ({ data }: MessageEvent<unknown>) => {
          const handle = armed.size > 0 ? findIn(data, isHandle) : undefined;
          if (handle !== undefined) copies.push(Handle.make(handle));
        });
        return created;
      },
      createSignerWorker: () => {
        const created = signing();
        created.addEventListener("message", ({ data }: MessageEvent<unknown>) => {
          const bytes = findIn(data, (value) => value instanceof Uint8Array);
          if (armed.size > 0 && bytes !== undefined) Deferred.doneUnsafe(read, Effect.void);
        });
        return created;
      },
    }),
  );
  const { client, prepared } = await prepare(runtime);
  const channel = new BroadcastChannel(name);
  onTestFinished(() => channel.close());
  const finished = Deferred.makeUnsafe<void>();
  const busy = new Promise<void>((resolve) => {
    channel.addEventListener("message", ({ data }: MessageEvent<unknown>) => {
      if (data === "busy") resolve();
      else Deferred.doneUnsafe(finished, Effect.void);
    });
  });
  channel.postMessage(2000);
  await busy;
  armed.add(prepared.preparationId);
  const { handle } = prepared.previewRevision;
  const controller = new AbortController();
  const inspecting = runtime.runPromiseExit(client.inspectPdf(handle), {
    signal: controller.signal,
  });
  await Effect.runPromise(Deferred.await(read));
  await new Promise((resolve) => setTimeout(resolve, 50));
  controller.abort();
  expect(interrupted(await inspecting)).toBe(true);
  expect(Deferred.isDoneUnsafe(finished)).toBe(false);
  await expect.poll(() => copies.length, { timeout: 10_000 }).toBe(1);
  await expect
    .poll(() => runtime.runPromise(exported(client, copies[0] ?? expect.fail("No copy"))))
    .toBe("unknownHandle");
  expect((await runtime.runPromise(client.inspectPdf(handle))).pageCount).toBe(1);
}, 30_000);

it("leaves no signed revision behind wherever an interrupt from a pdf.signed subscriber lands", async () => {
  const receipts: string[] = [];
  const state: { abort: (() => void) | undefined } = { abort: undefined };
  await using runtime = ManagedRuntime.make(
    localClientLayer(() => {
      const created = tools();
      created.addEventListener("message", ({ data }: MessageEvent<unknown>) => {
        const receipt = findIn(data, isReceipt);
        if (receipt !== undefined) receipts.push(findIn(receipt, isHandle) ?? "");
      });
      return created;
    }).pipe(
      Layer.provide(
        Layer.effectDiscard(
          recordStream(
            SignatureKitEvents.use(({ subscribe }) => subscribe),
            (event) => {
              if (event.type === "pdf.signed") state.abort?.();
            },
          ),
        ),
      ),
      Layer.provideMerge(
        eventsLayer({ sampleRate: 1, dedupeWindowMs: 0, maxEventsPerMinute: 10_000 }),
      ),
    ),
  );
  const client = await runtime.runPromise(Effect.service(LocalClient));
  const session = await runtime.runPromise(client.openA1(await credentials()));
  const source = await runtime.runPromise(client.openDocument(createPages(1)));
  const outcomes: string[] = [];
  for (const yields of Array.from({ length: 48 }, (_, index) => index)) {
    const prepared = await runtime.runPromise(
      client.preparePdf(source, {
        session,
        field: { kind: "create", name: `Approval${yields}`, page: 0, rect: [20, 20, 180, 60] },
        appearance: { kind: "visible" },
        policy: "cades",
      }),
    );
    const exit = await runtime.runPromise(
      Effect.gen(function* () {
        const signed = yield* Deferred.make<void>();
        state.abort = () => Deferred.doneUnsafe(signed, Effect.void);
        const fiber = yield* Effect.forkChild(client.confirmPdf(prepared.preparationId));
        yield* Deferred.await(signed);
        yield* Effect.forEach(Array.from({ length: yields }), () => Effect.yieldNow, {
          discard: true,
        });
        yield* Fiber.interrupt(fiber);
        return yield* Fiber.await(fiber);
      }).pipe(Effect.provideService(References.MaxOpsBeforeYield, 1)),
    );
    const handle = Handle.make(receipts.at(-1) ?? "");
    const found = await runtime.runPromise(exported(client, handle));
    outcomes.push(`${Exit.isSuccess(exit) ? "delivered" : "interrupted"} ${found}`);
  }
  expect(new Set(outcomes)).toEqual(new Set(["interrupted unknownHandle", "delivered exported"]));
}, 60_000);
