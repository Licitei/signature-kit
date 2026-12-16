import { Document, Page, SignatureField } from "@signature-kit/engine/compose";
import { expect, it } from "vitest";
import { LocalClient, localClientLayer, type LifecycleEvent } from "@signature-kit/browser/client";
import type { A1Signer, LocalError, WorkerPrepareOptions } from "@signature-kit/engine/rpc";
import { Deferred, Effect, Exit, Fiber, ManagedRuntime, Redacted, Scheduler, Tracer } from "effect";
import personUrl from "../../../tooling/testing/fixtures/cosign/ecpf.p12?inline";
import { observed } from "./record.js";

const createWorker = () =>
  new Worker(new URL("../src/worker.ts", import.meta.url), { type: "module" });

const tasks: { readonly postTask?: (run: () => void) => Promise<void> } | undefined = Reflect.get(
  globalThis,
  "scheduler",
);
const later = (hops: number, run: () => void): void => {
  if (hops === 0) return run();
  const next = () => later(hops - 1, run);
  if (typeof tasks?.postTask === "function") void tasks.postTask(next);
  else setTimeout(next, 0);
};

type Ended = { readonly name: string; readonly success: boolean };

class EndHookSpan extends Tracer.NativeSpan {
  constructor(
    options: Parameters<Tracer.Tracer["span"]>[0],
    private readonly onEnd: (ended: Ended) => void,
  ) {
    super(options);
  }

  override end(endTime: bigint, exit: Exit.Exit<unknown, unknown>) {
    super.end(endTime, exit);
    this.onEnd({ name: this.name, success: Exit.isSuccess(exit) });
  }
}

const succeeded = (ended: ReadonlyArray<Ended>, names: ReadonlyArray<string>) =>
  ended.filter(
    (span) => span.success && names.some((name) => span.name === `signatureKit.rpc.${name}`),
  ).length;

const balance = (ended: ReadonlyArray<Ended>) => ({
  sessions: succeeded(ended, ["A1Open"]) - succeeded(ended, ["A1Close"]),
  revisions:
    succeeded(ended, ["DocumentsOpen", "PdfPrepare", "PdfConfirm"]) -
    succeeded(ended, ["DocumentsRelease"]),
  preparations: succeeded(ended, ["PdfPrepare"]) - succeeded(ended, ["PdfRelease"]),
});
const settled = { sessions: 0, revisions: 0, preparations: 0 };

const traced = <A, E>(
  effect: Effect.Effect<A, E>,
  interrupt: (ended: ReadonlyArray<Ended>) => boolean,
  hops: number,
  cleanup: (value: A) => Effect.Effect<unknown, LocalError>,
  budget?: number,
) =>
  Effect.gen(function* () {
    const ended: Ended[] = [];
    const holder: { fiber: Fiber.Fiber<A, E> | undefined; armed: boolean } = {
      fiber: undefined,
      armed: true,
    };
    const tracer = Tracer.make({
      span: (options) =>
        new EndHookSpan(options, (span) => {
          ended.push(span);
          if (holder.armed && interrupt(ended)) {
            holder.armed = false;
            later(hops, () => holder.fiber?.interruptUnsafe());
          }
        }),
    });
    const ready = yield* Deferred.make<void>();
    const fiber = yield* Deferred.await(ready).pipe(
      Effect.andThen(
        budget === undefined
          ? effect
          : effect.pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, budget)),
      ),
      Effect.withTracer(tracer),
      Effect.withTracerEnabled(true),
      Effect.forkChild,
    );
    holder.fiber = fiber;
    yield* Deferred.succeed(ready, undefined);
    const exit = yield* Fiber.await(fiber);
    holder.armed = false;
    const points = ended.length;
    if (Exit.isFailure(exit) && !Exit.hasInterrupts(exit)) return yield* Effect.die(exit.cause);
    if (Exit.isSuccess(exit))
      yield* cleanup(exit.value).pipe(
        Effect.withTracer(tracer),
        Effect.withTracerEnabled(true),
        Effect.orDie,
      );
    return { exit, ended, points };
  });

const atSpanEnd = (point: number) => (ended: ReadonlyArray<Ended>) => ended.length === point;

const clientRuntime = (idleTimeoutMs?: number) => {
  const lifecycle: LifecycleEvent[] = [];
  const runtime = ManagedRuntime.make(
    observed(localClientLayer(createWorker, idleTimeoutMs === undefined ? {} : { idleTimeoutMs }), {
      lifecycle: (event) => lifecycle.push(event),
    }),
  );
  const disposed = () =>
    lifecycle.filter(({ type, worker }) => type === "worker.disposed" && worker === "tools").length;
  return { runtime, disposed };
};

const fixtures = async (runtime: ManagedRuntime.ManagedRuntime<LocalClient, never>) => {
  const client = await runtime.runPromise(Effect.service(LocalClient));
  const pfx = new Uint8Array(await (await fetch(personUrl)).arrayBuffer());
  const pdf = await runtime.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const revision = yield* Effect.acquireRelease(
          client.composeDocument(
            Document(Page([SignatureField("signature-one", { width: 208, height: 74 })])),
          ),
          ({ handle }) => client.releaseDocument(handle).pipe(Effect.orDie),
        );
        return yield* client.exportDocument(revision.handle);
      }),
    ),
  );
  const credentials = () => ({
    pfx: Redacted.make(pfx.slice()),
    password: Redacted.make("changeit"),
  });
  return { client, pdf, credentials };
};

const hopSweep = [0, 1, 2, 3, 6, 12];
const deliverySweep = Array.from({ length: 31 }, (_, hops) => hops);
const atResponse = (rpc: string) => (ended: ReadonlyArray<Ended>) =>
  ended.at(-1)?.name === `signatureKit.rpc.${rpc}`;

it("releases every worker resource and lets the worker idle out wherever client.withA1 signing is interrupted", async () => {
  const { runtime, disposed } = clientRuntime(50);
  await using _ = runtime;
  const { client, pdf, credentials } = await fixtures(runtime);
  const signOnce = (
    interrupt: (ended: ReadonlyArray<Ended>) => boolean,
    hops: number,
    budget?: number,
  ) => {
    const holder: { signer: A1Signer | undefined } = { signer: undefined };
    return traced(
      client.withA1(credentials(), (signer) =>
        Effect.sync(() => {
          holder.signer = signer;
        }).pipe(Effect.andThen(signer.signPdf({ pdf, stamp: "classic", signatoryId: "one" }))),
      ),
      interrupt,
      hops,
      () => Effect.void,
      budget,
    ).pipe(Effect.map((attempt) => ({ ...attempt, signer: holder.signer })));
  };
  const check = async (attempt: Effect.Success<ReturnType<typeof signOnce>>, before: number) => {
    await expect.poll(() => balance(attempt.ended), { timeout: 10_000 }).toEqual(settled);
    await expect.poll(disposed, { timeout: 10_000 }).toBeGreaterThan(before);
    if (attempt.signer !== undefined)
      await expect(runtime.runPromise(attempt.signer.details())).rejects.toMatchObject({
        _tag: "LocalError",
      });
  };

  const before = disposed();
  const complete = await runtime.runPromise(signOnce(() => false, 0));
  expect(Exit.isSuccess(complete.exit)).toBe(true);
  await check(complete, before);
  expect(complete.points).toBeGreaterThan(4);
  const outcomes: string[] = [];
  for (const point of Array.from({ length: complete.points }, (_, index) => index + 1))
    for (const hops of hopSweep) {
      const start = disposed();
      const attempt = await runtime.runPromise(signOnce(atSpanEnd(point), hops));
      outcomes.push(Exit.hasInterrupts(attempt.exit) ? "interrupted" : "completed");
      await check(attempt, start);
    }
  for (const rpc of ["DocumentsOpen", "PdfPrepare"])
    for (const hops of deliverySweep) {
      const start = disposed();
      const attempt = await runtime.runPromise(signOnce(atResponse(rpc), hops, 1));
      outcomes.push(Exit.hasInterrupts(attempt.exit) ? "interrupted" : "completed");
      await check(attempt, start);
    }
  expect(outcomes).toContain("interrupted");
}, 600_000);

it("rolls back standalone openDocument, openA1 and preparePdf wherever they are interrupted", async () => {
  const { runtime, disposed } = clientRuntime(50);
  await using _ = runtime;
  const { client, pdf, credentials } = await fixtures(runtime);
  const sweep = async <A>(
    rpc: string,
    effect: () => Effect.Effect<A, LocalError>,
    cleanup: (value: A) => Effect.Effect<unknown, LocalError>,
    idles: boolean,
  ) => {
    const complete = await runtime.runPromise(traced(effect(), () => false, 0, cleanup));
    expect(Exit.isSuccess(complete.exit)).toBe(true);
    expect(complete.points).toBeGreaterThan(0);
    const outcomes: string[] = [];
    for (const point of Array.from({ length: complete.points }, (_, index) => index + 1))
      for (const hops of hopSweep) {
        const start = disposed();
        const attempt = await runtime.runPromise(traced(effect(), atSpanEnd(point), hops, cleanup));
        outcomes.push(Exit.hasInterrupts(attempt.exit) ? "interrupted" : "completed");
        await expect.poll(() => balance(attempt.ended), { timeout: 10_000 }).toEqual(settled);
        if (idles) await expect.poll(disposed, { timeout: 10_000 }).toBeGreaterThan(start);
      }
    for (const hops of deliverySweep) {
      const start = disposed();
      const attempt = await runtime.runPromise(traced(effect(), atResponse(rpc), hops, cleanup, 1));
      outcomes.push(Exit.hasInterrupts(attempt.exit) ? "interrupted" : "completed");
      await expect.poll(() => balance(attempt.ended), { timeout: 10_000 }).toEqual(settled);
      if (idles) await expect.poll(disposed, { timeout: 10_000 }).toBeGreaterThan(start);
    }
    expect(outcomes).toContain("interrupted");
  };

  await sweep(
    "DocumentsOpen",
    () => client.openDocument(pdf.slice()),
    ({ handle }) => client.releaseDocument(handle),
    true,
  );
  await sweep(
    "A1Open",
    () => client.openA1(credentials()),
    ({ generation }) => client.closeA1(generation),
    true,
  );

  const session = await runtime.runPromise(client.openA1(credentials()));
  const source = await runtime.runPromise(client.openDocument(pdf.slice()));
  const options: WorkerPrepareOptions = {
    session,
    field: { kind: "create", name: "Interrupted", page: 0, rect: [48, 48, 288, 128] },
    appearance: { kind: "visible" },
    policy: "cades",
  };
  await sweep(
    "PdfPrepare",
    () => client.preparePdf(source, options),
    ({ preparationId, previewRevision }) =>
      client
        .releasePdf(preparationId)
        .pipe(Effect.andThen(client.releaseDocument(previewRevision.handle))),
    false,
  );
  const start = disposed();
  await runtime.runPromise(
    client.releaseDocument(source.handle).pipe(Effect.andThen(client.closeA1(session.generation))),
  );
  await expect.poll(disposed, { timeout: 10_000 }).toBeGreaterThan(start);
}, 600_000);

it("keeps a delivered preparation when an equivalent duplicate prepare is cancelled", async () => {
  const { runtime } = clientRuntime();
  await using _ = runtime;
  const { client, pdf, credentials } = await fixtures(runtime);
  const session = await runtime.runPromise(client.openA1(credentials()));
  const source = await runtime.runPromise(client.openDocument(pdf.slice()));
  const options: WorkerPrepareOptions = {
    session,
    field: { kind: "create", name: "Duplicate", page: 0, rect: [48, 48, 288, 128] },
    appearance: { kind: "visible" },
    policy: "cades",
  };
  const verified: number[] = [];
  for (const hops of [0, 0, 1, 1, 2, 3, 0, 1]) {
    await new Promise((resolve) => setTimeout(resolve, 1005 - (Date.now() % 1000)));
    const first = await runtime.runPromise(client.preparePdf(source, options));
    const duplicate = await runtime.runPromise(
      traced(
        client.preparePdf(source, options),
        (ended) => ended.at(-1)?.name === "signatureKit.rpc.PdfPrepare",
        hops,
        ({ previewRevision }) => client.releaseDocument(previewRevision.handle),
      ),
    );
    await expect
      .poll(() => succeeded(duplicate.ended, ["DocumentsRelease"]), { timeout: 10_000 })
      .toBe(1);
    await new Promise((resolve) => setTimeout(resolve, 100));
    const receipt = await runtime.runPromise(client.confirmPdf(first.preparationId));
    const probe = await runtime.runPromise(client.preparePdf(source, options));
    await runtime.runPromise(
      Effect.forEach(
        [first.previewRevision.handle, probe.previewRevision.handle, receipt.signedRevision.handle],
        (handle) => client.releaseDocument(handle),
        { discard: true },
      ).pipe(Effect.andThen(client.releasePdf(first.preparationId))),
    );
    if (Exit.hasInterrupts(duplicate.exit) && probe.preparationId === first.preparationId)
      verified.push(hops);
  }
  expect(verified.length).toBeGreaterThan(0);
  await runtime.runPromise(client.releaseDocument(source.handle));
}, 120_000);
