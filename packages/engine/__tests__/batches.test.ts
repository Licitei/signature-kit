import { stampingBackendTestLayer } from "./fixtures/pdf-backend.js";
import { expect, it } from "@effect/vitest";
import {
  Cause,
  Context,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Layer,
  MutableRef,
  Queue,
  Redacted,
  Ref,
  Scope,
  Stream,
  Tracer,
} from "effect";
import { FetchHttpClient, HttpClient } from "effect/http";
import { TestClock } from "effect/testing";
import { readFile } from "node:fs/promises";
import { Batches, batchRuntimeLayer, nextBatchState } from "../src/batches.js";
import { A1Keys } from "../src/engine-internals.js";
import { stampResolverLayer } from "../src/pdf-stamps.js";
import {
  A1Sessions,
  Documents,
  localRuntimeLayer,
  webCryptoLayer,
  pdfEngineLayer,
} from "../src/engine.js";
import { PdfSignatures, pdfSignaturesLayer, StampResolver } from "../src/pdf-signatures.js";
import type {
  BatchItem,
  BatchPrepareInput,
  BatchSelection,
  Handle,
  RevisionRef,
} from "../src/rpc.js";
import { localHttpServer } from "../../../tooling/testing/local-http.js";
import { codecsTestLayer } from "./fixtures/codecs.js";
import { rewriteWithQpdf, verifyIndependently } from "../../../tooling/testing/verify-pdf.ts";

const config = { concurrency: 1, queueCapacity: 1, byteBudget: 1024 * 1024, eventCapacity: 2 };
const wasm = stampingBackendTestLayer;
const fixture = (path: string) =>
  Effect.promise(async () => new Uint8Array(await readFile(new URL(path, import.meta.url))));
const prepareInput = Effect.gen(function* () {
  yield* TestClock.setTime(Date.parse("2027-01-01T00:00:00Z"));
  const a1 = yield* A1Sessions;
  const documents = yield* Documents;
  const pfx = yield* fixture("../../../tooling/testing/fixtures/local/ecpf.p12");
  const source = yield* fixture("../../../crates/pdf/tests/fixtures/pdf/helvetica-winansi.pdf");
  const session = yield* a1.open({ pfx: Redacted.make(pfx), password: Redacted.make("changeit") });
  const revision = yield* documents.open(source);
  return {
    session,
    documents: [
      { itemId: "first", revision, anchors: { approval: { page: 0, rect: [32, 28, 192, 76] } } },
      { itemId: "second", revision, anchors: { approval: { page: 0, rect: [32, 28, 192, 76] } } },
      { itemId: "third", revision, anchors: { approval: { page: 0, rect: [32, 28, 192, 76] } } },
    ],
    template: {
      field: { kind: "anchor", name: "Approval", anchor: "approval" },
      appearance: { kind: "visible" },
      policy: "cades",
    },
  } satisfies BatchPrepareInput;
});

const selection = (items: ReadonlyArray<BatchItem>) => {
  const [first, ...rest] = items;
  if (first?.preparation === undefined) return Effect.die("Expected a prepared first item.");
  return Effect.succeed([
    { itemId: first.itemId, preparationId: first.preparation.preparationId },
    ...rest.flatMap(({ itemId, preparation }) =>
      preparation === undefined ? [] : [{ itemId, preparationId: preparation.preparationId }],
    ),
  ] satisfies BatchSelection);
};

const base = (options = config) =>
  batchRuntimeLayer(options).pipe(
    Layer.provideMerge(stampResolverLayer),
    Layer.provideMerge(pdfSignaturesLayer),
    Layer.provideMerge(pdfEngineLayer),
  );

const runtimeLayer = localRuntimeLayer().pipe(
  Layer.provideMerge(Layer.mergeAll(webCryptoLayer, codecsTestLayer)),
);

const batchesOver = <A, R>(wrappers: Layer.Layer<A, never, R>, options = config) =>
  batchRuntimeLayer(options).pipe(
    Layer.provide(wrappers),
    Layer.provideMerge(stampResolverLayer),
    Layer.provideMerge(pdfSignaturesLayer),
    Layer.provideMerge(pdfEngineLayer),
    Layer.provideMerge(runtimeLayer),
    Layer.provide(wasm),
  );

type ReleaseLog = {
  readonly retained: Array<RevisionRef>;
  readonly released: Array<Handle>;
  readonly failNext: MutableRef.MutableRef<boolean>;
};

const releaseLog = (): ReleaseLog => ({
  retained: [],
  released: [],
  failNext: MutableRef.make(false),
});

const loggedDocuments = (log: ReleaseLog) =>
  Layer.effect(
    Documents,
    Effect.map(Documents, (documents) =>
      Documents.of({
        ...documents,
        retain: (revision) =>
          documents
            .retain(revision)
            .pipe(Effect.tap((retained) => Effect.sync(() => log.retained.push(retained)))),
        release: (handle) =>
          Effect.suspend(() => {
            log.released.push(handle);
            return MutableRef.compareAndSet(log.failNext, true, false)
              ? Effect.die("release defect")
              : documents.release(handle);
          }),
      }),
    ),
  );

const recordingTracer = (spans: Array<Tracer.Span>) =>
  Tracer.make({
    span: (options) => {
      const span = Tracer.nativeTracer.span(options);
      spans.push(span);
      return span;
    },
  });

it.effect(
  "reviews exact selections, rejects direct confirmation, and drains the second admitted signature on cancellation",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const firstEntered = yield* Deferred.make<void>();
        const secondEntered = yield* Deferred.make<void>();
        const firstContinues = yield* Deferred.make<void>();
        const secondContinues = yield* Deferred.make<void>();
        const signs = yield* Ref.make(0);
        const instrumentedA1 = Layer.effect(
          A1Keys,
          Effect.gen(function* () {
            const service = yield* A1Keys;
            return A1Keys.of({
              ...service,
              sign: Effect.fn(function* (id, generation, bytes) {
                const count = yield* Ref.updateAndGet(signs, (value) => value + 1);
                if (count === 1) {
                  yield* Deferred.succeed(firstEntered, undefined);
                  yield* Deferred.await(firstContinues);
                }
                if (count === 2) {
                  yield* Deferred.succeed(secondEntered, undefined);
                  yield* Deferred.await(secondContinues);
                }
                return yield* service.sign(id, generation, bytes);
              }),
            });
          }),
        );
        const layer = base().pipe(
          Layer.provideMerge(instrumentedA1),
          Layer.provideMerge(
            localRuntimeLayer().pipe(
              Layer.provideMerge(Layer.mergeAll(webCryptoLayer, codecsTestLayer)),
            ),
          ),
          Layer.provide(wasm),
        );

        yield* Effect.gen(function* () {
          const batches = yield* Batches;
          const signatures = yield* PdfSignatures;
          const input = yield* prepareInput;
          const reviewed = yield* batches.prepare(input);
          const id = reviewed.batchId;
          expect(reviewed.state).toBe("reviewing");
          expect(yield* Ref.get(signs)).toBe(0);
          const approved = yield* selection(reviewed.items);
          expect(new Set(approved.map(({ preparationId }) => preparationId)).size).toBe(3);
          expect((yield* Effect.flip(signatures.confirm(approved[0].preparationId))).code).toBe(
            "preparationUnknown",
          );
          expect((yield* Effect.flip(batches.confirm(id, [approved[0], approved[0]]))).code).toBe(
            "batchSelection",
          );

          const slowStarted = yield* Deferred.make<void>();
          const slowContinues = yield* Deferred.make<void>();
          const slow = yield* batches.events(id).pipe(
            Stream.tap((event) =>
              event._tag === "snapshot"
                ? Deferred.succeed(slowStarted, undefined).pipe(
                    Effect.andThen(Deferred.await(slowContinues)),
                  )
                : Effect.void,
            ),
            Stream.runCollect,
            Effect.forkScoped,
          );
          yield* Deferred.await(slowStarted);
          const fastStarted = yield* Deferred.make<void>();
          const fast = yield* batches.events(id).pipe(
            Stream.tap((event) =>
              event._tag === "snapshot" ? Deferred.succeed(fastStarted, undefined) : Effect.void,
            ),
            Stream.runCollect,
            Effect.forkScoped,
          );
          yield* Deferred.await(fastStarted);

          yield* batches.confirm(id, approved);
          yield* Deferred.await(firstEntered);
          expect((yield* Effect.flip(batches.confirm(id, approved))).code).toBe("batchTransition");
          expect(yield* Ref.get(signs)).toBe(1);
          yield* Deferred.succeed(firstContinues, undefined);
          yield* Deferred.await(secondEntered);
          expect((yield* batches.cancel(id)).state).toBe("draining");
          expect((yield* batches.cancel(id)).state).toBe("draining");
          yield* Deferred.succeed(secondContinues, undefined);

          const fastEvents = yield* Fiber.join(fast);
          yield* Deferred.succeed(slowContinues, undefined);
          const slowEvents = yield* Fiber.join(slow);
          const final = yield* batches.snapshot(id);
          expect(final.state).toBe("cancelled");
          expect(final.items.map(({ state }) => state)).toEqual(["signed", "signed", "cancelled"]);
          expect(final.progress).toMatchObject({ signed: 2, failed: 0, cancelled: 1, total: 3 });
          expect(yield* Ref.get(signs)).toBe(2);
          expect(fastEvents.at(-1)?.seq).toBe(final.seq);
          expect(
            slowEvents.some(
              (event, index) => index > 0 && event.seq > (slowEvents[index - 1]?.seq ?? 0) + 1,
            ),
          ).toBe(true);
          expect(yield* batches.events(id).pipe(Stream.runCollect)).toEqual([
            { _tag: "snapshot", seq: final.seq, snapshot: final },
          ]);
          const outputBytes = final.items.reduce(
            (sum, { receipt }) => sum + (receipt?.signedRevision.byteLength ?? 0),
            0,
          );
          expect(final.progress.retainedBytes).toBe(outputBytes);
          expect(final.progress.peakBytes).toBeLessThanOrEqual(config.byteBudget);
          expect((yield* batches.release(id)).progress.retainedBytes).toBe(0);
          expect((yield* Effect.flip(batches.snapshot(id))).code).toBe("batchUnknown");
        }).pipe(Effect.provide(layer));
      }),
    ),
);

it.effect(
  "retries a failed confirmation under a fresh attempt identity and rejects missing anchors before signing",
  () =>
    Effect.gen(function* () {
      const input = yield* prepareInput;
      const batches = yield* Batches;
      const first = input.documents[0];
      const batch = yield* batches.prepare({
        ...input,
        documents: [first, { itemId: "missing", revision: first.revision }],
      });
      expect(batch.items[1]).toMatchObject({ state: "needsAttention", reason: "fieldNotFound" });
      const id = batch.batchId;
      const approved = yield* selection(batch.items);
      yield* TestClock.setTime(Date.parse("2100-01-01T00:00:00Z"));
      yield* batches.confirm(id, approved);
      yield* batches.events(id).pipe(Stream.runDrain);
      const failed = yield* batches.snapshot(id);
      expect(failed.state).toBe("completed");
      expect(failed.items[0]).toMatchObject({ state: "failed", reason: "certificateExpired" });
      yield* TestClock.setTime(Date.parse("2027-01-01T00:00:00Z"));
      yield* batches.retry(id, [first.itemId]);
      yield* batches.events(id).pipe(Stream.runDrain);
      const retried = yield* batches.snapshot(id);
      expect(retried.items[0]?.state).toBe("signed");
      expect(retried.items[0]?.attemptId).not.toBe(failed.items[0]?.attemptId);
      expect(retried.items[1]).toMatchObject({ state: "needsAttention" });
      expect((yield* batches.release(id)).progress.retainedBytes).toBe(0);
    }).pipe(
      Effect.provide(
        base().pipe(
          Layer.provideMerge(
            localRuntimeLayer().pipe(
              Layer.provideMerge(Layer.mergeAll(webCryptoLayer, codecsTestLayer)),
            ),
          ),
          Layer.provide(wasm),
        ),
      ),
    ),
);

it.effect("frees failed items that a cancelled retry left behind", () => {
  const log = releaseLog();
  return Effect.gen(function* () {
    const batches = yield* Batches;
    const input = yield* prepareInput;
    const reviewed = yield* batches.prepare(input);
    const id = reviewed.batchId;
    const approved = yield* selection(reviewed.items);
    yield* TestClock.setTime(Date.parse("2100-01-01T00:00:00Z"));
    yield* batches.confirm(id, approved);
    yield* batches.events(id).pipe(Stream.runDrain);
    const failed = yield* batches.snapshot(id);
    expect(failed.items.map(({ state }) => state)).toEqual(["failed", "failed", "failed"]);
    expect(failed.progress.retainedBytes).toBeGreaterThan(0);
    yield* batches.retry(id, ["first"]);
    yield* batches.cancel(id);
    yield* batches.events(id).pipe(Stream.runDrain);
    const cancelled = yield* batches.snapshot(id);
    expect(cancelled.state).toBe("cancelled");
    expect(cancelled.items.slice(1)).toEqual(failed.items.slice(1));
    expect(cancelled.progress.retainedBytes).toBe(0);
    for (const { handle } of log.retained) expect(log.released).toContain(handle);
    expect((yield* batches.release(id)).progress.retainedBytes).toBe(0);
  }).pipe(Effect.provide(batchesOver(loggedDocuments(log))));
});

it.effect("classifies an oversized source immediately without reserving bytes", () =>
  Effect.gen(function* () {
    const input = yield* prepareInput;
    const batches = yield* Batches;
    const batch = yield* batches.prepare(input);
    expect(batch.items.map(({ reason }) => reason)).toEqual(
      Array.from({ length: 3 }, () => "itemExceedsBudget"),
    );
    expect(batch.progress.retainedBytes).toBe(0);
    expect(batch.progress.peakBytes).toBe(0);
    yield* batches.cancel(batch.batchId);
    expect((yield* batches.release(batch.batchId)).progress.retainedBytes).toBe(0);
  }).pipe(
    Effect.provide(
      base({ ...config, byteBudget: 1 }).pipe(
        Layer.provideMerge(
          localRuntimeLayer().pipe(
            Layer.provideMerge(Layer.mergeAll(webCryptoLayer, codecsTestLayer)),
          ),
        ),
        Layer.provide(wasm),
      ),
    ),
  ),
);

it.effect(
  "holds the next signing worker until the first worker releases its byte reservation",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const runtime = localRuntimeLayer().pipe(
          Layer.provideMerge(Layer.mergeAll(webCryptoLayer, codecsTestLayer)),
        );
        const docLayer = runtime.pipe(Layer.provideMerge(wasm));
        const shared = yield* Layer.build(docLayer);
        const input = yield* prepareInput.pipe(Effect.provide(shared));
        const entered = yield* Queue.unbounded<number>();
        const unblocks = yield* Deferred.make<void>();
        const calls = yield* Ref.make(0);
        const instrumented = Layer.effect(
          A1Keys,
          Effect.gen(function* () {
            const runtimeA1 = yield* A1Keys;
            return A1Keys.of({
              ...runtimeA1,
              sign: Effect.fn(function* (session, generation, bytes) {
                const call = yield* Ref.updateAndGet(calls, (value) => value + 1);
                yield* Queue.offer(entered, call);
                if (call === 1) yield* Deferred.await(unblocks);
                return yield* runtimeA1.sign(session, generation, bytes);
              }),
            });
          }),
        );
        const standard = base().pipe(Layer.provideMerge(Layer.succeedContext(shared)));
        const { retained, execution } = yield* Effect.gen(function* () {
          const batches = yield* Batches;
          const reference = yield* batches.prepare(input);
          yield* batches.cancel(reference.batchId);
          yield* batches.release(reference.batchId);
          const single = yield* batches.prepare({ ...input, documents: [input.documents[0]] });
          const singleSelection = yield* selection(single.items);
          yield* batches.confirm(single.batchId, singleSelection);
          yield* batches.events(single.batchId).pipe(Stream.runDrain);
          const singleResult = yield* batches.release(single.batchId);
          return {
            retained: reference.progress.retainedBytes,
            execution: singleResult.progress.peakBytes - single.progress.retainedBytes,
          };
        }).pipe(Effect.provide(standard));

        const byteBudget = retained + execution;
        const restricted = base({ ...config, concurrency: 2, byteBudget }).pipe(
          Layer.provide(instrumented),
          Layer.provide(Layer.succeedContext(shared)),
        );
        yield* Effect.gen(function* () {
          const batches = yield* Batches;
          const reviewed = yield* batches.prepare(input);
          expect(reviewed.items.every(({ state }) => state === "ready")).toBe(true);
          yield* batches.confirm(reviewed.batchId, yield* selection(reviewed.items));
          expect(yield* Queue.take(entered)).toBe(1);
          yield* TestClock.adjust("1 millis");
          const active = yield* batches.snapshot(reviewed.batchId);
          expect(active.items.map(({ state }) => state)).toEqual(["signing", "queued", "queued"]);
          expect(active.progress.peakBytes).toBe(byteBudget);
          yield* Deferred.succeed(unblocks, undefined);
          expect(yield* Queue.take(entered)).toBe(2);
          yield* batches.events(reviewed.batchId).pipe(Stream.runDrain);
          const released = yield* batches.release(reviewed.batchId);
          expect(released.progress.signed).toBe(3);
          expect(released.progress.retainedBytes).toBe(0);
        }).pipe(Effect.provide(restricted));
      }),
    ),
);

it.effect("marks a text placement miss as needsAttention with its typed reason", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const layer = base().pipe(
        Layer.provideMerge(
          localRuntimeLayer().pipe(
            Layer.provideMerge(Layer.mergeAll(webCryptoLayer, codecsTestLayer)),
          ),
        ),
        Layer.provide(wasm),
      );
      yield* Effect.gen(function* () {
        const batches = yield* Batches;
        const input = yield* prepareInput;
        const reviewed = yield* batches.prepare({
          ...input,
          documents: [input.documents[0]],
          template: {
            ...input.template,
            field: {
              kind: "text",
              name: "Approval",
              text: "missing batch anchor",
              position: "below",
              size: { width: 120, height: 36 },
            },
          },
        });
        expect(reviewed.items[0]).toMatchObject({
          state: "needsAttention",
          reason: "placementNoMatch",
        });
      }).pipe(Effect.provide(layer));
    }),
  ),
);

it.effect(
  "signs the healthy documents of a mixed batch and flags encrypted and certified ones",
  () =>
    Effect.gen(function* () {
      const input = yield* prepareInput;
      const releaseDocument = (ref: RevisionRef) =>
        Effect.flatMap(Documents, (documents) => documents.release(ref.handle)).pipe(Effect.ignore);
      const batches = yield* Batches;
      const documents = yield* Documents;
      const signatures = yield* PdfSignatures;
      const [good] = input.documents;
      const source = yield* documents.export(good.revision.handle);
      const encrypted = yield* Effect.acquireRelease(
        documents.open(yield* rewriteWithQpdf(source, ["--encrypt", "", "owner", "256", "--"])),
        releaseDocument,
      );
      const certification = yield* signatures.prepare(good.revision, {
        session: input.session,
        field: { kind: "create", name: "Certification", page: 0, rect: [200, 28, 360, 76] },
        appearance: { kind: "none" },
        policy: "cades",
        docMdp: 1,
      });
      const certified = yield* Effect.acquireRelease(
        signatures
          .confirm(certification.preparationId)
          .pipe(Effect.map(({ signedRevision }) => signedRevision)),
        releaseDocument,
      );
      const anchors = good.anchors;
      const reviewed = yield* Effect.acquireRelease(
        batches.prepare({
          ...input,
          documents: [
            { itemId: "good-1", revision: good.revision, anchors },
            { itemId: "encrypted", revision: encrypted, anchors },
            { itemId: "certified", revision: certified, anchors },
            { itemId: "good-2", revision: good.revision, anchors },
          ],
        }),
        ({ batchId }) =>
          batches
            .cancel(batchId)
            .pipe(Effect.ignore, Effect.andThen(batches.release(batchId)), Effect.ignore),
      );
      expect(reviewed.items.map(({ itemId, state, reason }) => [itemId, state, reason])).toEqual([
        ["good-1", "ready", undefined],
        ["encrypted", "needsAttention", "pdfPrepareFailed"],
        ["certified", "needsAttention", "documentLocked"],
        ["good-2", "ready", undefined],
      ]);
      yield* batches.confirm(reviewed.batchId, yield* selection(reviewed.items));
      yield* batches.events(reviewed.batchId).pipe(Stream.runDrain);
      const final = yield* batches.snapshot(reviewed.batchId);
      expect(final.items.map(({ state }) => state)).toEqual([
        "signed",
        "needsAttention",
        "needsAttention",
        "signed",
      ]);
      expect(final.progress).toMatchObject({ signed: 2, failed: 2, cancelled: 0, total: 4 });
      for (const { receipt } of final.items) {
        if (receipt !== undefined)
          yield* verifyIndependently(yield* documents.export(receipt.signedRevision.handle), 1);
      }
      expect((yield* batches.release(reviewed.batchId)).progress.retainedBytes).toBe(0);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        base({ ...config, byteBudget: 8 * 1024 * 1024 }).pipe(
          Layer.provideMerge(
            localRuntimeLayer().pipe(
              Layer.provideMerge(Layer.mergeAll(webCryptoLayer, codecsTestLayer)),
            ),
          ),
          Layer.provide(wasm),
        ),
      ),
    ),
  30_000,
);

it.effect("rejects invalid batch transitions and advances valid ones", () =>
  Effect.sync(() => {
    expect(nextBatchState("preparing", "Confirm")).toBeUndefined();
    expect(nextBatchState("preparing", "Review")).toBe("reviewing");
    expect(nextBatchState("reviewing", "Confirm")).toBe("confirming");
    expect(nextBatchState("confirming", "Complete")).toBeUndefined();
    expect(nextBatchState("confirming", "Drain")).toBe("draining");
    expect(nextBatchState("draining", "Complete")).toBe("completed");
    expect(nextBatchState("completed", "Retry")).toBe("confirming");
    expect(nextBatchState("cancelled", "Retry")).toBeUndefined();
    expect(nextBatchState("failed", "Retry")).toBeUndefined();
  }),
);

const singleRun = (document: BatchPrepareInput["documents"][number], input: BatchPrepareInput) =>
  Effect.gen(function* () {
    const batches = yield* Batches;
    const prepared = yield* batches.prepare({ ...input, documents: [document] });
    yield* batches.confirm(prepared.batchId, yield* selection(prepared.items));
    yield* batches.events(prepared.batchId).pipe(Stream.runDrain);
    const signed = yield* batches.release(prepared.batchId);
    return {
      retained: prepared.progress.retainedBytes,
      working: signed.progress.peakBytes - prepared.progress.retainedBytes,
    };
  });

it.effect(
  "admits a second item only while the largest pending working set still fits the budget",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const shared = yield* Layer.build(runtimeLayer.pipe(Layer.provideMerge(wasm)));
        const prepared = yield* prepareInput.pipe(Effect.provide(shared));
        const documents = Context.get(shared, Documents);
        const larger = yield* documents.open(
          yield* fixture("../../../crates/pdf/tests/fixtures/pdf/react-pdf-declaration.pdf"),
        );
        const anchors = prepared.documents[0].anchors;
        const big = { itemId: "big", revision: larger, anchors };
        const small = { itemId: "small", revision: prepared.documents[0].revision, anchors };
        const input = { ...prepared, documents: [big, small] } satisfies BatchPrepareInput;
        const standard = base().pipe(Layer.provideMerge(Layer.succeedContext(shared)));
        const reference = yield* Effect.all([singleRun(big, input), singleRun(small, input)]).pipe(
          Effect.provide(standard),
        );
        const [bigCost, smallCost] = reference;
        expect(smallCost.working).toBeLessThan(bigCost.working);

        const bigReserved = yield* Deferred.make<void>();
        const ordered = Layer.effect(
          PdfSignatures,
          Effect.map(PdfSignatures, (signatures) =>
            PdfSignatures.of({
              ...signatures,
              prepare: (revision, options, allocation, rollback) =>
                allocation === undefined
                  ? signatures.prepare(revision, options, allocation, rollback)
                  : revision.byteLength === small.revision.byteLength
                    ? Deferred.await(bigReserved).pipe(
                        Effect.andThen(signatures.prepare(revision, options, allocation, rollback)),
                      )
                    : signatures.prepare(
                        revision,
                        options,
                        {
                          ...allocation,
                          reserve: (sizes) =>
                            allocation
                              .reserve(sizes)
                              .pipe(Effect.ensuring(Deferred.succeed(bigReserved, undefined))),
                        },
                        rollback,
                      ),
            }),
          ),
        );
        const byteBudget = smallCost.retained + bigCost.retained + bigCost.working - 1;
        yield* Effect.gen(function* () {
          const batches = yield* Batches;
          const reviewed = yield* batches.prepare(input);
          expect(
            reviewed.items.map(({ itemId, state, reason }) => [itemId, state, reason]),
          ).toEqual([
            ["big", "ready", undefined],
            ["small", "needsAttention", "batchBudgetFull"],
          ]);
          yield* batches.confirm(reviewed.batchId, yield* selection(reviewed.items));
          yield* batches.events(reviewed.batchId).pipe(Stream.runDrain);
          const released = yield* batches.release(reviewed.batchId);
          expect(released.state).toBe("completed");
          expect(released.items[0]?.state).toBe("signed");
          expect(released.progress.peakBytes).toBeLessThanOrEqual(byteBudget);
          expect(released.progress.retainedBytes).toBe(0);
        }).pipe(
          Effect.provide(
            batchRuntimeLayer({ ...config, concurrency: 2, byteBudget }).pipe(
              Layer.provide(ordered),
              Layer.provideMerge(stampResolverLayer),
              Layer.provideMerge(pdfSignaturesLayer),
              Layer.provideMerge(pdfEngineLayer),
              Layer.provide(Layer.succeedContext(shared)),
            ),
          ),
        );
      }),
    ),
  60_000,
);

it.effect(
  "releases every batch resource once even when one release dies, then forgets the batch",
  () => {
    const log = releaseLog();
    return Effect.gen(function* () {
      const batches = yield* Batches;
      const documents = yield* Documents;
      const reviewed = yield* batches.prepare(yield* prepareInput);
      yield* batches.confirm(reviewed.batchId, yield* selection(reviewed.items));
      yield* batches.events(reviewed.batchId).pipe(Stream.runDrain);
      const signed = yield* batches.snapshot(reviewed.batchId);
      const outputs = signed.items.flatMap(({ receipt }) =>
        receipt === undefined ? [] : [receipt.signedRevision],
      );
      expect(outputs).toHaveLength(3);
      const before = log.released.length;
      MutableRef.set(log.failNext, true);
      const exit = yield* Effect.exit(batches.release(reviewed.batchId));
      const failed = log.released[before];
      expect(Exit.isFailure(exit) && Cause.hasDies(exit.cause)).toBe(true);
      expect((yield* Effect.flip(batches.release(reviewed.batchId))).code).toBe("batchUnknown");
      expect((yield* Effect.flip(batches.snapshot(reviewed.batchId))).code).toBe("batchUnknown");
      expect(outputs.every(({ handle }) => log.released.includes(handle))).toBe(true);
      const rest = outputs.filter(({ handle }) => handle !== failed);
      expect(rest).toHaveLength(2);
      for (const revision of rest) {
        expect((yield* Effect.flip(documents.read(revision))).code).toBe("unknownHandle");
      }
      expect(failed).toBeDefined();
      const counts = new Map<Handle, number>();
      for (const handle of log.released) counts.set(handle, (counts.get(handle) ?? 0) + 1);
      expect(Array.from(counts.values()).every((count) => count === 1)).toBe(true);
      expect(log.retained.every(({ handle }) => counts.get(handle) === 1)).toBe(true);
    }).pipe(Effect.provide(batchesOver(loggedDocuments(log))));
  },
  30_000,
);

it.effect(
  "reaches a terminal failed state when a consumer dies and its cleanup dies too",
  () => {
    const log = releaseLog();
    const spans: Array<Tracer.Span> = [];
    const dying = Layer.effect(
      PdfSignatures,
      Effect.map(PdfSignatures, (signatures) =>
        PdfSignatures.of({
          ...signatures,
          confirm: () =>
            Effect.sync(() => MutableRef.set(log.failNext, true)).pipe(
              Effect.andThen(Effect.die("consumer defect")),
            ),
        }),
      ),
    );
    return Effect.gen(function* () {
      const batches = yield* Batches;
      const input = yield* prepareInput;
      const reviewed = yield* batches.prepare({
        ...input,
        documents: [input.documents[0], input.documents[1]],
      });
      yield* batches.confirm(reviewed.batchId, yield* selection(reviewed.items));
      const events = yield* batches.events(reviewed.batchId).pipe(Stream.runCollect);
      expect(events.at(-1)).toMatchObject({
        _tag: "batchStateChanged",
        state: "failed",
        reason: "batchExecutionFailed",
      });
      const final = yield* batches.snapshot(reviewed.batchId);
      expect(final.items.map(({ state, reason }) => [state, reason])).toEqual([
        ["failed", "batchExecutionFailed"],
        ["failed", "batchExecutionFailed"],
      ]);
      const released = yield* batches.release(reviewed.batchId);
      expect(released.progress.retainedBytes).toBe(0);
      const run = spans.find(({ name }) => name === "local.batch.run");
      expect(run?.status._tag).toBe("Ended");
      const exit = run?.status._tag === "Ended" ? run.status.exit : undefined;
      expect(exit !== undefined && Exit.isFailure(exit)).toBe(true);
      if (exit !== undefined && Exit.isFailure(exit))
        expect(Cause.squash(exit.cause)).toMatchObject({
          name: "UnexpectedError",
          message: "unexpected",
        });
    }).pipe(
      Effect.provideService(Tracer.Tracer, recordingTracer(spans)),
      Effect.provide(batchesOver(Layer.mergeAll(loggedDocuments(log), dying))),
    );
  },
  30_000,
);

it.effect("interrupts a batch stalled on a stamp asset and releases what it retained", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const log = releaseLog();
      const requested = yield* Deferred.make<void>();
      const aborted = yield* Deferred.make<void>();
      const server = yield* localHttpServer(async () => {
        Deferred.doneUnsafe(requested, Effect.void);
        return {
          status: 200,
          body: "partial",
          keepOpen: true,
          onClose: () => {
            Deferred.doneUnsafe(aborted, Effect.void);
          },
        };
      });
      const stalled = Layer.effect(
        StampResolver,
        Effect.gen(function* () {
          const resolve = yield* StampResolver;
          const client = HttpClient.withScope(yield* HttpClient.HttpClient);
          return (revision, options, facts) =>
            client.get(`${server.baseUrl}/font.ttf`).pipe(
              Effect.flatMap((response) => response.arrayBuffer),
              Effect.scoped,
              Effect.orDie,
              Effect.andThen(resolve(revision, options, facts)),
            );
        }),
      ).pipe(Layer.provide(FetchHttpClient.layer));
      yield* Effect.gen(function* () {
        const batches = yield* Batches;
        const documents = yield* Documents;
        const input = yield* prepareInput;
        const pending = yield* Effect.forkChild(batches.prepare(input));
        yield* Deferred.await(requested);
        yield* Fiber.interrupt(pending);
        expect(Exit.hasInterrupts(yield* Fiber.await(pending))).toBe(true);
        yield* Deferred.await(aborted);
        expect(log.retained.length).toBeGreaterThan(0);
        for (const revision of log.retained) {
          expect((yield* Effect.flip(documents.read(revision))).code).toBe("unknownHandle");
        }
      }).pipe(Effect.provide(batchesOver(Layer.mergeAll(loggedDocuments(log), stalled))));
    }),
  ),
);

it.effect("rejects a malformed direct prepare before touching any document", () => {
  const log = releaseLog();
  return Effect.gen(function* () {
    const batches = yield* Batches;
    const input: BatchPrepareInput = { ...(yield* prepareInput) };
    Reflect.deleteProperty(input, "template");
    const rejected = yield* Effect.flip(batches.prepare(input));
    expect(rejected.code).toBe("batchSelection");
    expect(log.retained).toHaveLength(0);
  }).pipe(Effect.provide(batchesOver(loggedDocuments(log))));
});

it.effect("reports a malformed anchor without echoing the caller's anchor key", () => {
  const log = releaseLog();
  return Effect.gen(function* () {
    const batches = yield* Batches;
    const input = yield* prepareInput;
    const marker = "review-marker@example.invalid";
    const document = { ...input.documents[0] };
    Reflect.set(document, "anchors", { [marker]: { page: "first", rect: [0, 0, 10, 10] } });
    const rejected = yield* Effect.flip(batches.prepare({ ...input, documents: [document] }));
    expect(rejected).toMatchObject({
      code: "batchSelection",
      schemaName: "WorkerBatchPrepareInput",
      issueMessage: expect.stringContaining('["documents"][0]["anchors"][<key>]["page"]'),
    });
    expect(JSON.stringify(rejected)).not.toContain(marker);
    expect(String(rejected.issueMessage)).not.toContain(marker);
    expect(log.retained).toHaveLength(0);
  }).pipe(Effect.provide(batchesOver(loggedDocuments(log))));
});

it.effect("fails the batch without signing when discarding an unselected item dies", () => {
  const log = releaseLog();
  return Effect.gen(function* () {
    const batches = yield* Batches;
    const input = yield* prepareInput;
    const reviewed = yield* batches.prepare({
      ...input,
      documents: [input.documents[0], input.documents[1]],
    });
    const [first] = yield* selection(reviewed.items);
    MutableRef.set(log.failNext, true);
    const exit = yield* Effect.exit(batches.confirm(reviewed.batchId, [first]));
    expect(Exit.isFailure(exit) && Cause.hasDies(exit.cause)).toBe(true);
    const final = yield* batches.snapshot(reviewed.batchId);
    expect(final).toMatchObject({ state: "failed", reason: "batchExecutionFailed" });
    expect(final.items.map(({ state }) => state)).toEqual(["failed", "skipped"]);
    expect(final.items.every(({ receipt }) => receipt === undefined)).toBe(true);
    expect(yield* batches.events(reviewed.batchId).pipe(Stream.runCollect)).toEqual([
      { _tag: "snapshot", seq: final.seq, snapshot: final },
    ]);
    expect((yield* batches.release(reviewed.batchId)).progress.retainedBytes).toBe(0);
  }).pipe(Effect.provide(batchesOver(loggedDocuments(log))));
});

it.effect("delivers the terminal state to a slow consumer after the batch is released", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const batches = yield* Batches;
      const reviewed = yield* batches.prepare(yield* prepareInput);
      const started = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      const slow = yield* batches.events(reviewed.batchId).pipe(
        Stream.tap((event) =>
          event._tag === "snapshot"
            ? Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(resume)))
            : Effect.void,
        ),
        Stream.runCollect,
        Effect.forkScoped,
      );
      yield* Deferred.await(started);
      const cancelled = yield* batches.cancel(reviewed.batchId);
      expect(cancelled.state).toBe("cancelled");
      yield* batches.release(reviewed.batchId);
      yield* Deferred.succeed(resume, undefined);
      const events = yield* Fiber.join(slow);
      expect(events.at(-1)).toEqual({
        _tag: "batchStateChanged",
        seq: cancelled.seq,
        state: "cancelled",
        reason: undefined,
      });
    }),
  ).pipe(Effect.provide(batchesOver(Layer.empty))),
);

it.effect("reaches a terminal state when the runtime closes right after confirmation", () =>
  Effect.gen(function* () {
    const runtime = yield* Scope.make();
    const context = yield* Layer.buildWithScope(batchesOver(Layer.empty), runtime);
    const batches = Context.get(context, Batches);
    const input = yield* prepareInput.pipe(Effect.provide(context));
    const reviewed = yield* batches.prepare(input);
    const [first] = yield* selection(reviewed.items);
    yield* batches.confirm(reviewed.batchId, [first]);
    yield* Scope.close(runtime, Exit.void);
    const final = yield* batches.snapshot(reviewed.batchId);
    expect(["completed", "failed"]).toContain(final.state);
    if (final.state === "failed") expect(final.reason).toBe("runtimeClosed");
    expect(
      final.items.some(
        ({ state }) => state === "queued" || state === "signing" || state === "ready",
      ),
    ).toBe(false);
    expect(final.progress.retainedBytes).toBe(0);
  }),
);
