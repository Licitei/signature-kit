import { Document, Page, SignatureField } from "@signature-kit/engine/compose";
import { expect, it } from "vitest";
import { LocalClient, localClientLayer } from "@signature-kit/browser/client";
import type { A1Signer } from "@signature-kit/engine/rpc";
import { Deferred, Effect, Exit, Fiber, ManagedRuntime, Redacted, Tracer } from "effect";
import personUrl from "../../../tooling/testing/fixtures/cosign/ecpf.p12?inline";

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

const count = (ended: ReadonlyArray<Ended>, names: ReadonlyArray<string>, success?: boolean) =>
  ended.filter(
    (span) => names.includes(span.name) && (success === undefined || span.success === success),
  ).length;

const balance = (ended: ReadonlyArray<Ended>) => ({
  sessions:
    count(ended, ["signatureKit.rpc.A1Open"], true) - count(ended, ["signatureKit.rpc.A1Close"]),
  revisions:
    count(
      ended,
      [
        "signatureKit.rpc.DocumentsOpen",
        "signatureKit.rpc.PdfPrepare",
        "signatureKit.rpc.PdfConfirm",
      ],
      true,
    ) - count(ended, ["signatureKit.rpc.DocumentsRelease"]),
  preparations:
    count(ended, ["signatureKit.rpc.PdfPrepare"], true) -
    count(ended, ["signatureKit.rpc.PdfRelease"]),
});

it("returns every worker revision and A1 session wherever client.withA1 signing is interrupted", async () => {
  await using runtime = ManagedRuntime.make(localClientLayer(createWorker));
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
  const signOnce = (interruptAt: number, hops = 0) =>
    Effect.gen(function* () {
      const ended: Ended[] = [];
      const holder: {
        fiber: Fiber.Fiber<unknown, unknown> | undefined;
        signer: A1Signer | undefined;
      } = { fiber: undefined, signer: undefined };
      const tracer = Tracer.make({
        span: (options) =>
          new EndHookSpan(options, (span) => {
            ended.push(span);
            if (ended.length === interruptAt) later(hops, () => holder.fiber?.interruptUnsafe());
          }),
      });
      const ready = yield* Deferred.make<void>();
      const fiber = yield* Deferred.await(ready).pipe(
        Effect.andThen(
          client.withA1(
            { pfx: Redacted.make(pfx.slice()), password: Redacted.make("changeit") },
            (signer) =>
              Effect.sync(() => {
                holder.signer = signer;
              }).pipe(
                Effect.andThen(signer.signPdf({ pdf, stamp: "classic", signatoryId: "one" })),
              ),
          ),
        ),
        Effect.withTracer(tracer),
        Effect.withTracerEnabled(true),
        Effect.forkChild,
      );
      holder.fiber = fiber;
      yield* Deferred.succeed(ready, undefined);
      const exit = yield* Fiber.await(fiber);
      return { exit, ended, signer: holder.signer };
    });

  const complete = await runtime.runPromise(signOnce(0));
  expect(Exit.isSuccess(complete.exit)).toBe(true);
  await expect
    .poll(() => balance(complete.ended))
    .toEqual({
      sessions: 0,
      revisions: 0,
      preparations: 0,
    });
  const points = complete.ended.length;
  expect(points).toBeGreaterThan(4);
  const outcomes: string[] = [];
  const sweep = Array.from({ length: points }, (_, index) =>
    Array.from({ length: 13 }, (_, hops) => [index + 1, hops] as const),
  ).flat();
  for (const [point, hops] of sweep) {
    const attempt = await runtime.runPromise(signOnce(point, hops));
    outcomes.push(Exit.hasInterrupts(attempt.exit) ? "interrupted" : "completed");
    if (Exit.isFailure(attempt.exit) && !Exit.hasInterrupts(attempt.exit))
      expect(attempt.exit).toBeUndefined();
    await expect
      .poll(() => balance(attempt.ended), { timeout: 10_000 })
      .toEqual({ sessions: 0, revisions: 0, preparations: 0 });
    if (attempt.signer !== undefined)
      await expect(runtime.runPromise(attempt.signer.details())).rejects.toMatchObject({
        _tag: "LocalError",
      });
  }
  expect(outcomes).toContain("interrupted");
}, 180_000);
