import { stampingBackendTestLayer } from "./fixtures/pdf-backend.js";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  A1Sessions,
  Documents,
  LocalRuntime,
  localRuntimeLayer,
  pdfEngineLayer,
} from "@signature-kit/engine/engine";
import { PdfSignatures, pdfSignaturesLayer, withA1 } from "@signature-kit/engine/pdf-signatures";
import { stampResolverLayer } from "@signature-kit/engine/pdf-stamps";
import { Handle } from "@signature-kit/engine/rpc-signing";
import type { A1Signer, LocalError, PreparationId } from "@signature-kit/engine/rpc-signing";
import { stampConfig } from "@signature-kit/engine/stamp";
import { PdfCoreError, PdfCoreErrorCodeValue } from "@signature-kit/engine/wasm/config";
import { codecsFileLayer } from "@signature-kit/engine/wasm/file";
import { makeLazyPdfCore } from "@signature-kit/engine/wasm/pdf-core";
import { PdfTools } from "@signature-kit/engine/wasm/pdf-signing-core";
import {
  Context,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Layer,
  Redacted,
  Schedule,
  Scheduler,
  Scope,
  Tracer,
} from "effect";
import { Digest, SecureRandom, Signature } from "effect/crypto";
import { TestClock } from "effect/testing";
import { trustAt } from "../../../tooling/testing/cosign.js";
import { readFile } from "node:fs/promises";
import { localHttpServer } from "../../../tooling/testing/local-http.js";
import type { LocalResponse } from "../../../tooling/testing/local-http.js";

const fixture = (path: string) =>
  Effect.promise(
    async () =>
      new Uint8Array(await readFile(new URL(`../../../tooling/testing/${path}`, import.meta.url))),
  );

const credentials = Effect.map(fixture("fixtures/cosign/ecpf.p12"), (pfx) => ({
  pfx: Redacted.make(pfx),
  password: Redacted.make("changeit"),
}));

const request = Effect.map(
  fixture("fixtures/cosign/sent.pdf"),
  (pdf) =>
    ({
      pdf,
      field: { kind: "create", name: "Interrupted", page: 0, rect: [48, 48, 288, 128] },
      stamp: stampConfig("classic"),
      policy: "cades",
    }) as const,
);

const deterministicRandom = () => {
  const state = { next: 0 };
  const bytesAt = (index: number, size: number) => {
    const bytes = new Uint8Array(size);
    new DataView(bytes.buffer).setUint32(0, index, true);
    bytes[size - 1] = 0xa5;
    return bytes;
  };
  const random = SecureRandom.make((size) => {
    state.next += 1;
    return bytesAt(state.next, size);
  });
  const issued = (from: number) =>
    Effect.suspend(() =>
      Effect.forEach(
        Array.from({ length: state.next - from }, (_, index) => from + index + 1),
        (index) => SecureRandom.make((size) => bytesAt(index, size)).uuidV4(),
      ),
    );
  return { random, issued, state };
};

const runtime = (random: SecureRandom.SecureRandom["Service"], tools?: Layer.Layer<PdfTools>) =>
  stampResolverLayer.pipe(
    Layer.provideMerge(pdfSignaturesLayer),
    Layer.provideMerge(pdfEngineLayer),
    Layer.provideMerge(
      localRuntimeLayer().pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            Digest.layerWebCrypto,
            Signature.layerWebCrypto.pipe(Layer.provide(SecureRandom.layerWebCrypto)),
            Layer.succeed(SecureRandom.SecureRandom, random),
            codecsFileLayer.pipe(Layer.provide(NodeServices.layer)),
          ),
        ),
      ),
    ),
    Layer.provideMerge(
      tools === undefined ? stampingBackendTestLayer : Layer.merge(stampingBackendTestLayer, tools),
    ),
  );

const liveHandles = (issued: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const documents = yield* Documents;
    const { instanceId } = yield* LocalRuntime;
    const alive = yield* Effect.forEach(issued, (id) =>
      Effect.map(Effect.exit(documents.export(Handle.make(`${instanceId}/${id}`))), Exit.isSuccess),
    );
    return alive.filter(Boolean).length;
  });

const preparationGone = (preparationId: PreparationId) =>
  PdfSignatures.use((signatures) =>
    Effect.match(signatures.confirm(preparationId), {
      onFailure: ({ code }) => code === "preparationUnknown",
      onSuccess: () => false,
    }),
  );

const liveSessions = (issued: ReadonlyArray<string>, generations: number) =>
  Effect.gen(function* () {
    const sessions = yield* A1Sessions;
    const alive = yield* Effect.forEach(issued, (sessionId) =>
      Effect.forEach(
        Array.from({ length: generations + 1 }, (_, generation) => generation),
        (generation) =>
          Effect.map(Effect.exit(sessions.validate({ sessionId, generation })), Exit.isSuccess),
      ),
    );
    return alive.flat().filter(Boolean).length;
  });

class EndHookSpan extends Tracer.NativeSpan {
  constructor(
    options: Parameters<Tracer.Tracer["span"]>[0],
    private readonly onEnd: () => void,
  ) {
    super(options);
  }

  override end(endTime: bigint, exit: Exit.Exit<unknown, unknown>) {
    super.end(endTime, exit);
    this.onEnd();
  }
}

const interruptAtSpanEnd = <A, E, R>(effect: Effect.Effect<A, E, R>, interruptAt: number) =>
  Effect.gen(function* () {
    const ready = yield* Deferred.make<void>();
    const holder: { fiber: Fiber.Fiber<unknown, unknown> | undefined; ended: number } = {
      fiber: undefined,
      ended: 0,
    };
    const tracer = Tracer.make({
      span: (options) =>
        new EndHookSpan(options, () => {
          holder.ended += 1;
          if (holder.ended === interruptAt) holder.fiber?.interruptUnsafe();
        }),
    });
    const fiber = yield* Deferred.await(ready).pipe(
      Effect.andThen(effect),
      Effect.withTracer(tracer),
      Effect.withTracerEnabled(true),
      Effect.forkChild,
    );
    holder.fiber = fiber;
    yield* Deferred.succeed(ready, undefined);
    return { exit: yield* Fiber.await(fiber), ended: holder.ended };
  });

const signOnce = (interruptAt: number) =>
  Effect.gen(function* () {
    const input = yield* credentials;
    const document = yield* request;
    return yield* interruptAtSpanEnd(
      withA1(input, (signer) => signer.signPdf(document)),
      interruptAt,
    );
  });

it.effect(
  "leaves no revision, preparation or A1 session behind wherever withA1 signing is interrupted",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(trustAt.getTime());
      const { random, issued, state } = deterministicRandom();
      const fresh = (interruptAt: number) =>
        Effect.gen(function* () {
          state.next = 0;
          const attempt = yield* signOnce(interruptAt);
          const ids = yield* issued(0);
          const receipt = Exit.isSuccess(attempt.exit) ? attempt.exit.value.receipt : undefined;
          return { ...attempt, receipt, ids };
        }).pipe(Effect.provide(runtime(random)));
      const complete = yield* fresh(0);
      const repeat = yield* fresh(0);
      expect(complete.receipt).toBeDefined();
      expect(repeat.receipt?.preparationId).toBe(complete.receipt?.preparationId);
      expect(complete.ended).toBeGreaterThan(4);
      const preparationId = complete.receipt?.preparationId;
      if (preparationId === undefined) return;
      const outcomes: Array<"interrupted" | "completed"> = [];
      for (const point of Array.from({ length: complete.ended }, (_, index) => index + 1)) {
        const attempt = yield* Effect.gen(function* () {
          state.next = 0;
          const { exit } = yield* signOnce(point);
          const ids = yield* issued(0);
          return {
            exit,
            handles: yield* liveHandles(ids),
            sessions: yield* liveSessions(ids, 4),
            preparation: yield* preparationGone(preparationId),
          };
        }).pipe(Effect.provide(runtime(random)));
        outcomes.push(Exit.hasInterrupts(attempt.exit) ? "interrupted" : "completed");
        if (Exit.isFailure(attempt.exit) && !Exit.hasInterrupts(attempt.exit))
          expect(attempt.exit).toBeUndefined();
        expect({ point, ...attempt, exit: undefined }).toEqual({
          point,
          exit: undefined,
          handles: 0,
          sessions: 0,
          preparation: true,
        });
      }
      expect(outcomes).toContain("interrupted");
    }),
  180_000,
);

it.effect(
  "rolls back standalone A1 opens and PDF preparations wherever they are interrupted",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(trustAt.getTime());
      const { random, issued, state } = deterministicRandom();
      yield* Effect.gen(function* () {
        const input = yield* credentials;
        const { pdf } = yield* request;
        const a1 = yield* A1Sessions;
        const documents = yield* Documents;
        const signatures = yield* PdfSignatures;
        const sweep = Effect.fn(function* <A, R>(
          effect: Effect.Effect<A, LocalError, R>,
          release: (value: A) => Effect.Effect<unknown, LocalError, R>,
          check: (
            value: A,
            ids: ReadonlyArray<string>,
            point: number,
          ) => Effect.Effect<void, never, R>,
        ) {
          const from = state.next;
          const complete = yield* interruptAtSpanEnd(effect, 0);
          if (!Exit.isSuccess(complete.exit)) return yield* Effect.die(complete.exit);
          const value = complete.exit.value;
          yield* release(value);
          expect(complete.ended).toBeGreaterThan(0);
          const ids = yield* issued(from);
          for (const point of Array.from({ length: complete.ended }, (_, index) => index + 1)) {
            state.next = from;
            const { exit } = yield* interruptAtSpanEnd(effect, point);
            if (Exit.isSuccess(exit)) yield* release(exit.value);
            else expect(Exit.hasInterrupts(exit)).toBe(true);
            yield* check(value, ids, point);
          }
        });

        yield* sweep(
          a1.open(input),
          ({ generation }) => a1.close(generation),
          (_, ids, point) =>
            Effect.map(liveSessions(ids, point + 2), (alive) => expect(alive).toBe(0)),
        );

        const session = yield* a1.open(input);
        const source = yield* documents.open(pdf);
        yield* sweep(
          signatures.prepare(source, {
            session,
            field: { kind: "create", name: "Interrupted", page: 0, rect: [48, 48, 288, 128] },
            appearance: { kind: "visible" },
            policy: "cades",
          }),
          ({ preparationId, previewRevision }) =>
            signatures
              .release(preparationId)
              .pipe(Effect.andThen(documents.release(previewRevision.handle))),
          ({ preparationId }, ids) =>
            Effect.gen(function* () {
              expect(yield* liveHandles(ids)).toBe(0);
              expect(yield* preparationGone(preparationId)).toBe(true);
            }),
        );
      }).pipe(Effect.provide(runtime(random)));
    }),
  120_000,
);

const interruptAtYield = <A, E, R>(effect: Effect.Effect<A, E, R>, interruptAt: number) =>
  Effect.gen(function* () {
    const context = yield* Effect.context<R>();
    const state: {
      fiber: Fiber.Fiber<A, E> | undefined;
      yielding: boolean;
      yields: number;
      pending: boolean;
      returned: number;
    } = { fiber: undefined, yielding: false, yields: 0, pending: false, returned: 0 };
    const queue: Array<() => void> = [];
    const drain = () => {
      for (const task of queue.splice(0)) task();
    };
    const scheduler: Scheduler.Scheduler = {
      executionMode: "async",
      shouldYield: (fiber) => {
        state.yielding = state.fiber === undefined || fiber === state.fiber;
        return state.yielding;
      },
      makeDispatcher: () => ({
        scheduleTask: (task) => {
          if (state.yielding) {
            state.yielding = false;
            state.yields += 1;
            if (state.yields === interruptAt) {
              if (state.fiber === undefined) state.pending = true;
              else state.fiber.interruptUnsafe();
            }
          }
          if (queue.push(task) === 1) queueMicrotask(drain);
        },
        flush: drain,
      }),
    };
    const fiber = Effect.runForkWith(Context.add(context, Scheduler.Scheduler, scheduler))(
      Effect.map(effect, (value) => {
        state.returned = state.yields;
        return value;
      }),
    );
    state.fiber = fiber;
    if (state.pending) fiber.interruptUnsafe();
    return { exit: yield* Fiber.await(fiber), yields: state.yields, returned: state.returned };
  });

it.effect(
  "never leaves an interrupted A1 open, document open, retain or PDF preparation alive at any yield",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(trustAt.getTime());
      const { random, issued, state } = deterministicRandom();
      yield* Effect.gen(function* () {
        const input = yield* credentials;
        const { pdf } = yield* request;
        const a1 = yield* A1Sessions;
        const documents = yield* Documents;
        const signatures = yield* PdfSignatures;
        const sweep = Effect.fn(function* <A, R>(
          effect: Effect.Effect<A, LocalError, R>,
          release: (value: A) => Effect.Effect<unknown, LocalError, R>,
          alive: (
            value: A,
            ids: ReadonlyArray<string>,
            point: number,
          ) => Effect.Effect<boolean, never, R>,
        ) {
          const from = state.next;
          const cold = yield* interruptAtYield(effect, 0);
          if (Exit.isSuccess(cold.exit)) yield* release(cold.exit.value);
          state.next = from;
          const complete = yield* interruptAtYield(effect, 0);
          if (!Exit.isSuccess(complete.exit)) return yield* Effect.die(complete.exit);
          const value = complete.exit.value;
          const ids = yield* issued(from);
          expect(yield* alive(value, ids, 0)).toBe(true);
          yield* release(value);
          expect(complete.yields).toBeGreaterThan(10);
          const leaks: Array<number> = [];
          const interrupted: Array<number> = [];
          for (const point of Array.from({ length: complete.yields }, (_, index) => index + 1)) {
            state.next = from;
            const { exit } = yield* interruptAtYield(effect, point);
            if (Exit.isSuccess(exit)) {
              expect(yield* alive(exit.value, ids, point)).toBe(true);
              yield* release(exit.value);
            } else {
              expect(Exit.hasInterrupts(exit)).toBe(true);
              interrupted.push(point);
              if (yield* alive(value, ids, point)) {
                leaks.push(point);
                yield* release(value);
              }
            }
            expect(yield* alive(value, ids, point)).toBe(false);
          }
          expect(interrupted.length).toBeGreaterThan(complete.yields / 2);
          expect(complete.returned).toBeGreaterThan(complete.yields - 3);
          return leaks.filter((point) => point < complete.returned);
        });

        const opened = yield* sweep(
          a1.open(input),
          () => a1.close(),
          (_, ids, point) => Effect.map(liveSessions(ids, 3 * point + 10), (count) => count > 0),
        );
        expect(opened).toEqual([]);

        const read = yield* sweep(
          documents.open(pdf),
          ({ handle }) => documents.release(handle),
          ({ handle }) => Effect.map(Effect.exit(documents.export(handle)), Exit.isSuccess),
        );
        expect(read).toEqual([]);

        const blob = yield* sweep(
          documents.openBlob(new Blob([pdf])),
          ({ handle }) => documents.release(handle),
          ({ handle }) => Effect.map(Effect.exit(documents.export(handle)), Exit.isSuccess),
        );
        expect(blob).toEqual([]);

        const session = yield* a1.open(input);
        const source = yield* documents.open(pdf);
        const retained = yield* sweep(
          documents.retain(source),
          ({ handle }) => documents.release(handle),
          ({ handle }) => Effect.map(Effect.exit(documents.export(handle)), Exit.isSuccess),
        );
        expect(retained).toEqual([]);

        const prepared = yield* sweep(
          signatures.prepare(source, {
            session,
            field: { kind: "create", name: "Interrupted", page: 0, rect: [48, 48, 288, 128] },
            appearance: { kind: "visible" },
            policy: "cades",
          }),
          ({ preparationId, previewRevision }) =>
            signatures
              .release(preparationId)
              .pipe(Effect.andThen(documents.release(previewRevision.handle))),
          ({ preparationId, previewRevision }) =>
            Effect.gen(function* () {
              const preview = yield* Effect.exit(documents.export(previewRevision.handle));
              return Exit.isSuccess(preview) || !(yield* preparationGone(preparationId));
            }),
        );
        expect(prepared).toEqual([]);
      }).pipe(Effect.provide(runtime(random)));
    }),
  600_000,
);

it.effect(
  "keeps a shared preparation confirmable when the acquisition that stored it rolls back",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(trustAt.getTime());
      const { random } = deterministicRandom();
      yield* Effect.gen(function* () {
        const input = yield* credentials;
        const { pdf } = yield* request;
        const a1 = yield* A1Sessions;
        const documents = yield* Documents;
        const signatures = yield* PdfSignatures;
        const session = yield* a1.open(input);
        const source = yield* documents.open(pdf);
        const options = {
          session,
          field: { kind: "create", name: "Shared", page: 0, rect: [48, 48, 288, 128] },
          appearance: { kind: "visible" },
          policy: "cades",
        } as const;
        const first = yield* Scope.make();
        const second = yield* Scope.make();
        const stored = yield* signatures.prepare(source, options, undefined, first);
        const joined = yield* signatures.prepare(source, options, undefined, second);
        expect(joined.preparationId).toBe(stored.preparationId);
        expect(joined.previewRevision.handle).not.toBe(stored.previewRevision.handle);
        yield* Scope.close(first, Exit.interrupt(undefined));
        expect(yield* Effect.flip(documents.export(stored.previewRevision.handle))).toMatchObject({
          code: "unknownHandle",
        });
        const receipt = yield* signatures.confirm(joined.preparationId);
        expect(receipt.preparationId).toBe(joined.preparationId);

        const third = yield* Scope.make();
        const fourth = yield* Scope.make();
        const again = yield* signatures.prepare(
          source,
          { ...options, field: { ...options.field, name: "Again" } },
          undefined,
          third,
        );
        yield* signatures.prepare(
          source,
          { ...options, field: { ...options.field, name: "Again" } },
          undefined,
          fourth,
        );
        yield* Scope.close(third, Exit.interrupt(undefined));
        yield* Scope.close(fourth, Exit.interrupt(undefined));
        expect(yield* preparationGone(again.preparationId)).toBe(true);
      }).pipe(Effect.provide(runtime(random)));
    }),
);

it.live(
  "interrupts withA1 promptly while stamp resolution waits for the tools module",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const server = yield* localHttpServer(() => new Promise<LocalResponse>(() => undefined));
        const tools = Layer.effect(
          PdfTools,
          Effect.map(
            makeLazyPdfCore(
              Effect.tryPromise({
                try: (signal) =>
                  fetch(new URL("/signature-kit.wasm", server.baseUrl), { signal })
                    .then((response) => response.arrayBuffer())
                    .then((bytes) => WebAssembly.compile(bytes)),
                catch: () => new PdfCoreError({ code: PdfCoreErrorCodeValue.wasmLoadFailed }),
              }),
            ),
            (load) => ({ _tag: "Available" as const, load }),
          ),
        );
        const { random, issued } = deterministicRandom();
        yield* Effect.gen(function* () {
          const input = yield* credentials;
          const document = yield* request;
          const holder: { signer: A1Signer | undefined } = { signer: undefined };
          const fiber = yield* withA1(input, (signer) =>
            Effect.sync(() => {
              holder.signer = signer;
            }).pipe(Effect.andThen(signer.signPdf(document))),
          ).pipe(Effect.forkChild);
          yield* Effect.suspend(() =>
            server.requests.length > 0 ? Effect.void : Effect.fail("pending" as const),
          ).pipe(Effect.retry(Schedule.spaced("10 millis")));
          yield* Fiber.interrupt(fiber).pipe(
            Effect.timeoutOrElse({
              duration: "5 seconds",
              orElse: () => Effect.die("withA1 did not observe the interruption"),
            }),
          );
          const ids = yield* issued(0);
          expect(yield* liveHandles(ids)).toBe(0);
          expect(yield* liveSessions(ids, 2)).toBe(0);
          expect(holder.signer).toBeDefined();
          if (holder.signer !== undefined)
            expect(yield* Effect.flip(holder.signer.details())).toMatchObject({
              _tag: "LocalError",
            });
        }).pipe(Effect.provide(runtime(random, tools)));
      }),
    ),
  60_000,
);
