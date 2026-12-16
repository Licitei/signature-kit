import {
  Cause,
  Clock,
  Context,
  Deferred,
  Effect,
  Exit,
  Layer,
  Match,
  MutableRef,
  PubSub,
  Queue,
  Ref,
  Result,
  Schema,
  Scope,
  Semaphore,
  Stream,
  SynchronizedRef,
} from "effect";
import { SecureRandom } from "effect/crypto";
import { A1Sessions, Documents } from "./engine.js";
import { PdfSignatures, StampResolver } from "./pdf-signatures.js";
import { toEventErrorCode } from "./events.js";
import { failures, finalizeRelease } from "./scoped-pdf.js";
import { checkAppearanceClaims } from "./contracts/signing.js";
import {
  batchSigningOptions,
  BatchConfigSchema,
  BatchEventSchema,
  WorkerBatchPrepareInputSchema,
  LocalError,
} from "./rpc-signing.js";
import type {
  BatchConfig,
  BatchEvent,
  WorkerBatchPrepareInput,
  BatchItem,
  BatchItemIds,
  BatchSelection,
  BatchSnapshot,
  BatchState,
  PdfPreparation,
} from "./rpc-signing.js";
import * as Traced from "./tracing.js";

export class Batches extends Context.Service<
  Batches,
  {
    readonly prepare: (input: WorkerBatchPrepareInput) => Effect.Effect<BatchSnapshot, LocalError>;
    readonly confirm: (
      id: string,
      selection: BatchSelection,
    ) => Effect.Effect<BatchSnapshot, LocalError>;
    readonly cancel: (id: string) => Effect.Effect<BatchSnapshot, LocalError>;
    readonly retry: (id: string, itemIds: BatchItemIds) => Effect.Effect<BatchSnapshot, LocalError>;
    readonly snapshot: (id: string) => Effect.Effect<BatchSnapshot, LocalError>;
    readonly events: (id: string) => Stream.Stream<BatchEvent, LocalError>;
    readonly release: (id: string) => Effect.Effect<BatchSnapshot, LocalError>;
  }
>()("@signature-kit/engine/Batches") {}

type Source = {
  readonly scope: Scope.Closeable;
  readonly preparation: PdfPreparation;
  readonly retained: number;
  readonly working: number;
};

const terminal = (state: BatchState) =>
  state === "completed" || state === "failed" || state === "cancelled";

export const BatchTransitionSchema = Schema.Literals([
  "Review",
  "Confirm",
  "Drain",
  "Complete",
  "Cancel",
  "Fail",
  "Retry",
]);
export type BatchTransition = typeof BatchTransitionSchema.Type;

export const nextBatchState = (state: BatchState, event: BatchTransition): BatchState | undefined =>
  Match.value(state).pipe(
    Match.when("preparing", () =>
      event === "Review" ? "reviewing" : event === "Fail" ? "failed" : undefined,
    ),
    Match.when("reviewing", () =>
      event === "Confirm" ? "confirming" : event === "Drain" ? "draining" : undefined,
    ),
    Match.when("confirming", () => (event === "Drain" ? "draining" : undefined)),
    Match.when("draining", () =>
      event === "Complete"
        ? "completed"
        : event === "Cancel"
          ? "cancelled"
          : event === "Fail"
            ? "failed"
            : undefined,
    ),
    Match.when("completed", () => (event === "Retry" ? "confirming" : undefined)),
    Match.when("cancelled", () => undefined),
    Match.when("failed", () => undefined),
    Match.exhaustive,
  );

type Lifecycle = {
  readonly state: BatchState;
  readonly reason: LocalError["code"] | undefined;
  readonly seq: number;
  readonly released: boolean;
  readonly signed: number;
  readonly failed: number;
  readonly cancelled: number;
};

type Tally = "signed" | "failed" | "cancelled";

const tallyOf = (state: BatchItem["state"] | undefined): Tally | undefined =>
  state === "signed"
    ? "signed"
    : state === "failed" || state === "needsAttention"
      ? "failed"
      : state === "cancelled"
        ? "cancelled"
        : undefined;

const recount = (current: Lifecycle, previous: Tally | undefined, next: Tally | undefined) => {
  const count = (tally: Tally) =>
    current[tally] - (previous === tally ? 1 : 0) + (next === tally ? 1 : 0);
  return {
    ...current,
    signed: count("signed"),
    failed: count("failed"),
    cancelled: count("cancelled"),
  };
};

type Ledger = {
  readonly retained: number;
  readonly inFlight: number;
  readonly peak: number;
};

const stopReason = (cause: Cause.Cause<LocalError>): LocalError["code"] => {
  const error = Cause.findErrorOption(cause);
  if (error._tag === "Some") return error.value.code;
  return Cause.hasInterruptsOnly(cause) ? "runtimeClosed" : "batchExecutionFailed";
};

export const batchRuntimeLayer = (
  options: BatchConfig = {
    concurrency: 2,
    queueCapacity: 4,
    byteBudget: 64 * 1024 * 1024,
    eventCapacity: 128,
  },
) =>
  Layer.effect(
    Batches,
    Effect.gen(function* () {
      const random = yield* SecureRandom.SecureRandom;
      const config = yield* Schema.decodeUnknownEffect(BatchConfigSchema)(options).pipe(
        Effect.orDie,
      );
      const documents = yield* Documents;
      const a1 = yield* A1Sessions;
      const signatures = yield* PdfSignatures;
      const resolve = yield* StampResolver;
      const runtimeScope = yield* Effect.scope;

      const makeBatch = Effect.fn(function* (
        id: string,
        input: WorkerBatchPrepareInput,
        scope: Scope.Closeable,
      ) {
        const lock = yield* Semaphore.make(1);
        const bytes = yield* Semaphore.make(config.byteBudget);
        const updates = yield* PubSub.sliding<BatchEvent>(config.eventCapacity);
        const items = new Map<string, BatchItem>(
          input.documents.map(({ itemId }) => [itemId, { itemId, state: "pending" }]),
        );
        const owner = Symbol();
        const sources = new Map<string, Source>();
        const working = new Map<string, number>();
        const subscribers = MutableRef.make(0);
        const stopped = yield* Deferred.make<void>();
        const lifecycle = yield* Ref.make<Lifecycle>({
          state: "preparing",
          reason: undefined,
          seq: 0,
          released: false,
          signed: 0,
          failed: 0,
          cancelled: 0,
        });
        const ledger = yield* SynchronizedRef.make<Ledger>({ retained: 0, inFlight: 0, peak: 0 });
        yield* Effect.addFinalizer(() =>
          Effect.flatMap(Ref.get(lifecycle), ({ state, seq, reason }) =>
            terminal(state)
              ? PubSub.end(updates, { _tag: "batchStateChanged", seq, state, reason })
              : PubSub.shutdown(updates),
          ),
        );

        const settle = (update: (current: Ledger) => Ledger) =>
          SynchronizedRef.updateEffect(ledger, (current) => {
            const next = update(current);
            return bytes.resize(config.byteBudget - next.retained).pipe(Effect.as(next));
          }).pipe(Effect.uninterruptible);
        const account = (delta: number, itemId?: string) =>
          settle((current) => {
            if (itemId !== undefined) working.delete(itemId);
            const retained = current.retained + delta;
            return {
              ...current,
              retained,
              peak: Math.max(current.peak, retained + current.inFlight),
            };
          });
        const admit = (
          itemId: string,
          owned: MutableRef.MutableRef<number>,
          additionalRetainedBytes: number,
          workingBytes: number,
        ) =>
          SynchronizedRef.updateEffect(ledger, (current) => {
            if (MutableRef.get(owned) + additionalRetainedBytes + workingBytes > config.byteBudget)
              return Effect.fail(new LocalError({ code: "itemExceedsBudget" }));
            const largest = Math.max(workingBytes, ...working.values());
            if (current.retained + additionalRetainedBytes + largest > config.byteBudget)
              return Effect.fail(new LocalError({ code: "batchBudgetFull" }));
            working.set(itemId, Math.max(working.get(itemId) ?? 0, workingBytes));
            MutableRef.update(owned, (value) => value + additionalRetainedBytes);
            const retained = current.retained + additionalRetainedBytes;
            return bytes.resize(config.byteBudget - retained).pipe(
              Effect.as({
                ...current,
                retained,
                peak: Math.max(current.peak, retained + current.inFlight),
              }),
            );
          }).pipe(Effect.uninterruptible);
        const raisePeak = (extra: number) =>
          SynchronizedRef.update(ledger, (current) => ({
            ...current,
            peak: Math.max(current.peak, current.retained + extra),
          }));
        const shiftWork = (delta: number) =>
          SynchronizedRef.update(ledger, (current) => {
            const inFlight = current.inFlight + delta;
            return {
              ...current,
              inFlight,
              peak: Math.max(current.peak, current.retained + inFlight),
            };
          });
        yield* Effect.addFinalizer(() =>
          settle((current) => {
            sources.clear();
            working.clear();
            return { ...current, retained: 0 };
          }),
        );

        const nextSeq = Ref.modify(lifecycle, (current) => [
          current.seq + 1,
          { ...current, seq: current.seq + 1 },
        ]);
        const progress = Effect.all([Ref.get(lifecycle), SynchronizedRef.get(ledger)]).pipe(
          Effect.map(
            ([{ signed, failed, cancelled }, { retained, peak }]): BatchSnapshot["progress"] => ({
              signed,
              failed,
              cancelled,
              total: items.size,
              retainedBytes: retained,
              peakBytes: peak,
            }),
          ),
        );
        const snapshot = Effect.all([Ref.get(lifecycle), progress]).pipe(
          Effect.map(([{ seq, state, reason }, current]): BatchSnapshot => ({
            batchId: id,
            seq,
            state,
            items: Array.from(items.values()),
            progress: current,
            reason,
          })),
        );
        const publish = (event: BatchEvent) =>
          MutableRef.get(subscribers) === 0
            ? Effect.void
            : PubSub.publish(updates, event).pipe(Effect.asVoid);
        const publishProgress = Effect.gen(function* () {
          const seq = yield* nextSeq;
          if (MutableRef.get(subscribers) === 0) return;
          yield* publish({ _tag: "progress", seq, progress: yield* progress });
        });
        const move = Effect.fn(function* (event: BatchTransition, code?: LocalError["code"]) {
          const moved = yield* Ref.modify(lifecycle, (current) => {
            const state = nextBatchState(current.state, event);
            if (state === undefined) return [undefined, current];
            const seq = current.seq + 1;
            return [
              { state, seq },
              { ...current, state, reason: code, seq },
            ];
          });
          if (moved === undefined) return yield* new LocalError({ code: "batchTransition" });
          yield* publish({
            _tag: "batchStateChanged",
            seq: moved.seq,
            state: moved.state,
            reason: code,
          });
        });
        const record = (item: BatchItem) => {
          const previous = tallyOf(items.get(item.itemId)?.state);
          items.set(item.itemId, item);
          return Ref.update(lifecycle, (current) =>
            recount(current, previous, tallyOf(item.state)),
          );
        };
        const change = Effect.fn(function* (item: BatchItem) {
          const previous = tallyOf(items.get(item.itemId)?.state);
          items.set(item.itemId, item);
          const seq = yield* Ref.modify(lifecycle, (current) => [
            current.seq + 1,
            { ...recount(current, previous, tallyOf(item.state)), seq: current.seq + 1 },
          ]);
          if (MutableRef.get(subscribers) > 0)
            yield* publish({ _tag: "itemStateChanged", seq, item });
          if (item.state !== "queued" && item.state !== "signing") yield* publishProgress;
        });

        const dropSource = (itemId: string, outputBytes = 0) =>
          Effect.suspend(() => {
            const source = sources.get(itemId);
            if (source === undefined) return Effect.void;
            sources.delete(itemId);
            return Scope.close(source.scope, Exit.void).pipe(
              Effect.ensuring(account(outputBytes - source.retained, itemId)),
            );
          }).pipe(Effect.uninterruptible);
        const dropEach = (
          dropped: ReadonlyArray<BatchItem>,
          next: (item: BatchItem) => BatchItem,
        ) =>
          Effect.forEach(dropped, (item) =>
            Effect.exit(dropSource(item.itemId)).pipe(Effect.tap(() => change(next(item)))),
          ).pipe(Effect.map(failures));

        const prepareOne = Effect.fn(function* (
          item: WorkerBatchPrepareInput["documents"][number],
        ) {
          const { itemId, revision, rendered } = item;
          const started = yield* Clock.currentTimeMillis;
          const itemScope = yield* Scope.fork(scope, "sequential");
          const owned = MutableRef.make(0);
          const prepare = Effect.gen(function* () {
            yield* Effect.annotateCurrentSpan(
              "queueWaitMs",
              Math.max(0, (yield* Clock.currentTimeMillis) - started),
            );
            const options = batchSigningOptions(input, item);
            if (options === undefined) return yield* new LocalError({ code: "fieldNotFound" });
            const stamp =
              rendered === undefined
                ? undefined
                : yield* Result.match(rendered, {
                    onSuccess: Effect.succeed,
                    onFailure: Effect.fail,
                  });
            yield* admit(itemId, owned, revision.byteLength, 0);
            const source = yield* Scope.provide(
              Effect.acquireRelease(documents.retain(revision), ({ handle }) =>
                finalizeRelease(documents.release(handle)),
              ),
              itemScope,
            );
            const resolved =
              stamp === undefined
                ? yield* resolve(source, options)
                : { ...options, appearance: stamp.appearance, rubric: stamp.rubric };
            const nonce = yield* random.uuidV4();
            const preparation = yield* signatures.prepare(
              source,
              resolved,
              {
                identity: owner,
                nonce,
                reserve: ({
                  appendixBytes,
                  digestBytes,
                  previewBytes,
                  contentsCapacity,
                  preparedPayloadBytes,
                }) =>
                  admit(
                    itemId,
                    owned,
                    preparedPayloadBytes + digestBytes + previewBytes,
                    appendixBytes + contentsCapacity * 2 + previewBytes * 2,
                  ).pipe(
                    Effect.andThen(raisePeak(preparedPayloadBytes - previewBytes - digestBytes)),
                  ),
              },
              itemScope,
            );
            sources.set(itemId, {
              scope: itemScope,
              preparation,
              retained: MutableRef.get(owned),
              working: working.get(itemId) ?? 0,
            });
            return preparation;
          }).pipe(Traced.withSpan("local.batch.item.prepare"));
          const rollback = Effect.suspend(() => {
            sources.delete(itemId);
            return Scope.close(itemScope, Exit.void).pipe(
              Effect.ensuring(Effect.suspend(() => account(-MutableRef.get(owned), itemId))),
            );
          });
          const result = yield* Effect.result(prepare.pipe(Effect.onError(() => rollback)));
          yield* record(
            Result.isSuccess(result)
              ? { itemId, preparation: result.success, state: "ready" }
              : { itemId, state: "needsAttention", reason: result.failure.code },
          );
        });

        const prepare = Effect.gen(function* () {
          yield* Effect.forEach(input.documents, prepareOne, {
            concurrency: config.concurrency,
            discard: true,
          });
          yield* move("Review");
          return yield* snapshot;
        });

        const sign = Effect.fn(function* (itemId: string, queuedAt: number) {
          const item = items.get(itemId);
          const source = sources.get(itemId);
          if (item === undefined || item.state !== "queued" || source === undefined) {
            return yield* Effect.die("Expected a queued item with a batch-owned preparation.");
          }
          const begin = lock.withPermit(
            Effect.gen(function* () {
              if (yield* Deferred.isDone(stopped)) return false;
              yield* change({ ...item, state: "signing" });
              yield* shiftWork(source.working);
              return true;
            }),
          );
          const execute = Effect.gen(function* () {
            if (!(yield* begin)) return;
            const inFlight = yield* Ref.make(source.working);
            const releaseWork = Effect.flatMap(Ref.getAndSet(inFlight, 0), (amount) =>
              shiftWork(-amount),
            );
            yield* Effect.gen(function* () {
              yield* Effect.annotateCurrentSpan(
                "queueWaitMs",
                Math.max(0, (yield* Clock.currentTimeMillis) - queuedAt),
              );
              const result = yield* Effect.result(
                signatures.confirm(source.preparation.preparationId, owner),
              );
              yield* lock.withPermit(
                Effect.gen(function* () {
                  if (Result.isFailure(result)) {
                    yield* change({ ...item, state: "failed", reason: result.failure.code });
                    return;
                  }
                  const receipt = result.success;
                  yield* Scope.addFinalizer(
                    scope,
                    finalizeRelease(documents.release(receipt.signedRevision.handle)),
                  );
                  yield* releaseWork;
                  yield* dropSource(itemId, receipt.signedRevision.byteLength).pipe(
                    Effect.ensuring(
                      change({ itemId, attemptId: item.attemptId, state: "signed", receipt }),
                    ),
                  );
                }),
              );
            }).pipe(
              Traced.withSpan("local.batch.item.confirm"),
              Effect.ensuring(lock.withPermit(releaseWork)),
            );
          });
          yield* Effect.scoped(
            Effect.gen(function* () {
              const admitted = yield* Effect.raceFirst(
                bytes.takeScoped(source.working).pipe(Effect.as(true)),
                Deferred.await(stopped).pipe(Effect.as(false)),
              );
              if (admitted) yield* execute.pipe(Effect.uninterruptible);
            }),
          );
        });

        const finish = (exit: Exit.Exit<void, LocalError>) =>
          lock
            .withPermit(
              Effect.gen(function* () {
                const stop = yield* Deferred.isDone(stopped);
                const reason =
                  Exit.isSuccess(exit) || (stop && Cause.hasInterruptsOnly(exit.cause))
                    ? undefined
                    : stopReason(exit.cause);
                if ((yield* Ref.get(lifecycle)).state === "confirming") yield* move("Drain");
                const pending = Array.from(items.values()).filter(
                  ({ state }) => state === "queued" || state === "signing",
                );
                const leaks = yield* dropEach(pending, ({ itemId, attemptId }) => ({
                  itemId,
                  attemptId,
                  state: reason === undefined ? "cancelled" : "failed",
                  reason,
                }));
                yield* move(reason !== undefined ? "Fail" : stop ? "Cancel" : "Complete", reason);
                yield* leaks;
              }),
            )
            .pipe(Effect.uninterruptible);

        const signAll = Effect.fn(
          function* (selected: ReadonlyArray<string>, queuedAt: number) {
            const queue = yield* Queue.bounded<string, Cause.Done>(config.queueCapacity);
            const offer = Effect.forEach(selected, (itemId) => Queue.offer(queue, itemId), {
              discard: true,
            });
            const produce = Effect.raceFirst(offer, Deferred.await(stopped)).pipe(
              Effect.ensuring(Queue.end(queue)),
            );
            const consume = Queue.take(queue).pipe(
              Effect.flatMap((itemId) => sign(itemId, queuedAt)),
              Effect.forever,
              Effect.catchTag("Done", () => Effect.void),
            );
            yield* Effect.all(
              [
                produce,
                Effect.forEach(Array.from({ length: config.concurrency }), () => consume, {
                  concurrency: "unbounded",
                  discard: true,
                }),
              ],
              { concurrency: "unbounded", discard: true },
            );
          },
          Effect.tapCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.void
              : Effect.logDebug("SignatureKit batch run stopped").pipe(
                  Effect.annotateLogs("signatureKit.code", toEventErrorCode(Cause.squash(cause))),
                ),
          ),
          Traced.withSpan("local.batch.run"),
        );
        const run = (selected: ReadonlyArray<string>, queuedAt: number) =>
          Effect.uninterruptibleMask((restore) =>
            restore(signAll(selected, queuedAt)).pipe(Effect.onExit(finish)),
          );

        const beginAttempt = Effect.fn(function* (
          selected: ReadonlyArray<string>,
          event: "Confirm" | "Retry",
          skipped: ReadonlyArray<BatchItem> = [],
        ) {
          const queuedAt = yield* Clock.currentTimeMillis;
          const queued = yield* Effect.forEach(selected, (itemId) => {
            const item = items.get(itemId);
            if (item === undefined) return Effect.die("Expected a selected batch item.");
            return random.uuidV4().pipe(
              Effect.map(
                (attemptId) =>
                  ({
                    ...item,
                    state: "queued",
                    reason: undefined,
                    attemptId,
                  }) satisfies BatchItem,
              ),
            );
          });
          yield* move(event);
          const discarded = yield* Effect.exit(
            Effect.flatten(dropEach(skipped, ({ itemId }) => ({ itemId, state: "skipped" }))),
          );
          if (Exit.isFailure(discarded)) {
            const halted = yield* Effect.exit(
              Effect.flatten(
                dropEach(queued, ({ itemId }) => ({
                  itemId,
                  state: "failed",
                  reason: "batchExecutionFailed",
                })),
              ),
            );
            yield* move("Drain");
            yield* move("Fail", "batchExecutionFailed");
            return yield* failures([discarded, halted]);
          }
          yield* Effect.forEach(queued, change, { discard: true });
          yield* run(selected, queuedAt).pipe(Effect.forkIn(scope, { startImmediately: true }));
        });

        const confirm = Effect.fn(function* (selection: BatchSelection) {
          const current = yield* Ref.get(lifecycle);
          if (current.state !== "reviewing" || current.released)
            return yield* new LocalError({ code: "batchTransition" });
          const ids = selection.map(({ itemId }) => itemId);
          const selectedIds = new Set(ids);
          if (
            selectedIds.size !== ids.length ||
            selection.some(({ itemId, preparationId }) => {
              const item = items.get(itemId);
              return item?.state !== "ready" || item.preparation?.preparationId !== preparationId;
            })
          )
            return yield* new LocalError({ code: "batchSelection" });

          const skipped = Array.from(items.values()).filter(
            ({ itemId, state }) => state === "ready" && !selectedIds.has(itemId),
          );
          yield* beginAttempt(ids, "Confirm", skipped);
          return yield* snapshot;
        });

        const cancel = Effect.gen(function* () {
          const { state, released } = yield* Ref.get(lifecycle);
          if (released || terminal(state)) return yield* snapshot;
          if (state !== "draining") yield* move("Drain");
          yield* Deferred.succeed(stopped, undefined);
          if (state !== "reviewing") return yield* snapshot;
          const ready = Array.from(items.values()).filter((item) => item.state === "ready");
          const leaks = yield* dropEach(ready, ({ itemId }) => ({ itemId, state: "cancelled" }));
          yield* move("Cancel");
          yield* leaks;
          return yield* snapshot;
        });

        const retry = Effect.fn(function* (itemIds: BatchItemIds) {
          const current = yield* Ref.get(lifecycle);
          if (current.state !== "completed" || current.released)
            return yield* new LocalError({ code: "batchTransition" });
          if (
            new Set(itemIds).size !== itemIds.length ||
            itemIds.some((itemId) => items.get(itemId)?.state !== "failed" || !sources.has(itemId))
          )
            return yield* new LocalError({ code: "batchSelection" });
          yield* beginAttempt(itemIds, "Retry");
          return yield* snapshot;
        });

        const events = Stream.unwrap(
          Effect.gen(function* () {
            const observerScope = yield* Effect.scope;
            const { initial, subscription } = yield* lock.withPermit(
              Effect.gen(function* () {
                if ((yield* Ref.get(lifecycle)).released) {
                  return yield* new LocalError({ code: "batchUnknown" });
                }
                const subscription = yield* Scope.provide(
                  Effect.acquireRelease(
                    PubSub.subscribe(updates).pipe(
                      Effect.tap(() => Effect.sync(() => MutableRef.increment(subscribers))),
                    ),
                    () => Effect.sync(() => MutableRef.decrement(subscribers)),
                  ),
                  observerScope,
                );
                return {
                  subscription,
                  initial: yield* snapshot,
                };
              }),
            );
            const first = Stream.succeed(
              BatchEventSchema.make({ _tag: "snapshot", seq: initial.seq, snapshot: initial }),
            );
            if (terminal(initial.state)) return first;
            return Stream.concat(
              first,
              Stream.fromSubscription(subscription).pipe(
                Stream.takeUntil(
                  (event) => event._tag === "batchStateChanged" && terminal(event.state),
                ),
              ),
            );
          }),
        );

        const claimRelease = Ref.modify(lifecycle, (current) =>
          !terminal(current.state) || current.released
            ? [false, current]
            : [true, { ...current, released: true }],
        ).pipe(
          Effect.flatMap((claimed) =>
            claimed ? Effect.void : Effect.fail(new LocalError({ code: "batchTransition" })),
          ),
        );

        return {
          scope,
          prepare,
          confirm: (selection: BatchSelection) =>
            lock.withPermit(confirm(selection).pipe(Effect.uninterruptible)),
          cancel: lock.withPermit(cancel.pipe(Effect.uninterruptible)),
          retry: (ids: BatchItemIds) => lock.withPermit(retry(ids).pipe(Effect.uninterruptible)),
          snapshot: lock.withPermit(snapshot),
          events,
          claimRelease: lock.withPermit(claimRelease),
        };
      });

      const batches = yield* SynchronizedRef.make(
        new Map<string, Effect.Success<ReturnType<typeof makeBatch>>>(),
      );
      const find = (id: string) =>
        SynchronizedRef.get(batches).pipe(
          Effect.flatMap((current) => {
            const batch = current.get(id);
            return batch === undefined
              ? Effect.fail(new LocalError({ code: "batchUnknown" }))
              : Effect.succeed(batch);
          }),
        );
      return Batches.of({
        prepare: Effect.fn(function* (input) {
          const parsed = yield* Schema.decodeUnknownEffect(WorkerBatchPrepareInputSchema)(
            input,
          ).pipe(Effect.mapError(() => new LocalError({ code: "batchSelection" })));
          if (parsed.template.appearance !== undefined)
            yield* checkAppearanceClaims(input.template.appearance ?? parsed.template.appearance);
          if (
            new Set(parsed.documents.map(({ itemId }) => itemId)).size !== parsed.documents.length
          ) {
            return yield* new LocalError({ code: "batchSelection" });
          }
          yield* a1.validate(parsed.session);
          const id = yield* random.uuidV4();
          return yield* Effect.uninterruptibleMask((restore) =>
            Effect.gen(function* () {
              const scope = yield* Scope.fork(runtimeScope);
              const exit = yield* Effect.exit(
                restore(
                  Effect.gen(function* () {
                    const batch = yield* Scope.provide(makeBatch(id, parsed, scope), scope);
                    return { batch, snapshot: yield* batch.prepare };
                  }),
                ),
              );
              if (Exit.isFailure(exit)) {
                yield* Scope.close(scope, exit);
                return yield* Effect.failCause(exit.cause);
              }
              yield* SynchronizedRef.update(batches, (current) =>
                new Map(current).set(id, exit.value.batch),
              );
              return exit.value.snapshot;
            }),
          );
        }),
        confirm: (id, selection) =>
          find(id).pipe(Effect.flatMap((batch) => batch.confirm(selection))),
        cancel: (id) => find(id).pipe(Effect.flatMap((batch) => batch.cancel)),
        retry: (id, ids) => find(id).pipe(Effect.flatMap((batch) => batch.retry(ids))),
        snapshot: (id) => find(id).pipe(Effect.flatMap((batch) => batch.snapshot)),
        events: (id) => Stream.unwrap(find(id).pipe(Effect.map((batch) => batch.events))),
        release: Effect.fn(function* (id) {
          const batch = yield* SynchronizedRef.modifyEffect(
            batches,
            Effect.fnUntraced(function* (current) {
              const batch = current.get(id);
              if (batch === undefined) return yield* new LocalError({ code: "batchUnknown" });
              yield* batch.claimRelease;
              const next = new Map(current);
              next.delete(id);
              return [batch, next] as const;
            }),
          );
          yield* Scope.close(batch.scope, Exit.void);
          return yield* batch.snapshot;
        }, Effect.uninterruptible),
      });
    }),
  );
