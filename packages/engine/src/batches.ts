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
import { finalizeRelease } from "./scoped-pdf.js";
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
  RevisionRef,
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
  readonly revision: RevisionRef;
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
        const admission = yield* Semaphore.make(1);
        const updates = yield* PubSub.sliding<BatchEvent>(config.eventCapacity);
        yield* Effect.addFinalizer(() => PubSub.shutdown(updates));
        const items = new Map<string, BatchItem>(
          input.documents.map(({ itemId }) => [itemId, { itemId, state: "pending" }]),
        );
        const signedCount = MutableRef.make(0);
        const failedCount = MutableRef.make(0);
        const cancelledCount = MutableRef.make(0);
        const counterFor = (state: BatchItem["state"]) =>
          state === "signed"
            ? signedCount
            : state === "failed" || state === "needsAttention"
              ? failedCount
              : state === "cancelled"
                ? cancelledCount
                : undefined;
        const setItem = (item: BatchItem) => {
          const previous = items.get(item.itemId);
          const left = previous === undefined ? undefined : counterFor(previous.state);
          if (left !== undefined) MutableRef.decrement(left);
          const entered = counterFor(item.state);
          if (entered !== undefined) MutableRef.increment(entered);
          items.set(item.itemId, item);
        };
        const owner = Symbol();
        const sources = new Map<string, Source>();
        const maxWorking = MutableRef.make(0);
        const subscribers = MutableRef.make(0);
        const outputs = new Map<string, RevisionRef>();
        const stopped = yield* Deferred.make<void>();
        const lifecycle = yield* Ref.make<Lifecycle>({
          state: "preparing",
          reason: undefined,
          seq: 0,
          released: false,
        });
        const usage = yield* Ref.make({ retained: 0, inFlight: 0, peak: 0 });
        const nextSeq = Ref.modify(
          lifecycle,
          (current: Lifecycle): readonly [number, Lifecycle] => [
            current.seq + 1,
            { ...current, seq: current.seq + 1 },
          ],
        );
        const raisePeak = (extra: number) =>
          Ref.update(usage, (current) => ({
            ...current,
            peak: Math.max(current.peak, current.retained + extra),
          }));
        const releaseWork = (working: number) =>
          Ref.update(usage, (current) => ({ ...current, inFlight: current.inFlight - working }));
        const progress = Ref.get(usage).pipe(
          Effect.map(({ retained, peak }): BatchSnapshot["progress"] => ({
            signed: MutableRef.get(signedCount),
            failed: MutableRef.get(failedCount),
            cancelled: MutableRef.get(cancelledCount),
            total: items.size,
            retainedBytes: retained,
            peakBytes: peak,
          })),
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
          const moved = yield* Ref.modify(
            lifecycle,
            (
              current: Lifecycle,
            ): readonly [
              { readonly state: BatchState; readonly seq: number } | undefined,
              Lifecycle,
            ] => {
              const state = nextBatchState(current.state, event);
              if (state === undefined) return [undefined, current];
              const seq = current.seq + 1;
              return [
                { state, seq },
                { ...current, state, reason: code, seq },
              ];
            },
          );
          if (moved === undefined) return yield* new LocalError({ code: "batchTransition" });
          yield* publish({
            _tag: "batchStateChanged",
            seq: moved.seq,
            state: moved.state,
            reason: code,
          });
        });
        const change = Effect.fn(function* (item: BatchItem) {
          setItem(item);
          const seq = yield* nextSeq;
          if (MutableRef.get(subscribers) > 0)
            yield* publish({ _tag: "itemStateChanged", seq, item });
          if (item.state !== "queued" && item.state !== "signing") yield* publishProgress;
        });
        const account = (delta: number) =>
          Ref.updateAndGet(usage, (current) => {
            const retained = current.retained + delta;
            return {
              ...current,
              retained,
              peak: Math.max(current.peak, retained + current.inFlight),
            };
          }).pipe(Effect.flatMap(({ retained }) => bytes.resize(config.byteBudget - retained)));

        const dropSource = Effect.fn(function* (itemId: string, outputBytes = 0) {
          const source = sources.get(itemId);
          if (source === undefined) return;
          yield* signatures.release(source.preparation.preparationId, owner);
          yield* documents.release(source.preparation.previewRevision.handle);
          yield* documents.release(source.revision.handle);
          sources.delete(itemId);
          if (source.working === MutableRef.get(maxWorking))
            MutableRef.set(
              maxWorking,
              Array.from(sources.values()).reduce(
                (largest, entry) => Math.max(largest, entry.working),
                0,
              ),
            );
          yield* account(outputBytes - source.retained);
        });

        const cleanup = Effect.gen(function* () {
          yield* Effect.forEach(sources.keys(), (itemId) => dropSource(itemId), { discard: true });
          yield* Effect.forEach(outputs.values(), ({ handle }) => documents.release(handle), {
            discard: true,
          });
          outputs.clear();
          yield* account(-(yield* Ref.get(usage)).retained);
        });
        yield* Effect.addFinalizer(() => finalizeRelease(cleanup));

        const reserveReview = (owned: number, working: number, much: number) =>
          admission.withPermit(
            Effect.gen(function* () {
              if (owned + working > config.byteBudget) {
                return yield* new LocalError({ code: "itemExceedsBudget" });
              }
              const largest = Math.max(working, MutableRef.get(maxWorking));
              if ((yield* Ref.get(usage)).retained + much + largest > config.byteBudget) {
                return yield* new LocalError({ code: "batchBudgetFull" });
              }
              yield* account(much);
            }),
          );

        const prepareOne = Effect.fn(function* (
          item: WorkerBatchPrepareInput["documents"][number],
        ) {
          const { itemId, revision, rendered } = item;
          const started = yield* Clock.currentTimeMillis;
          const owned = yield* Ref.make(0);
          const reservedWork = yield* Ref.make(0);
          const retainedSource = yield* Ref.make<RevisionRef | undefined>(undefined);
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
            const sourceBytes = revision.byteLength;
            yield* reserveReview(sourceBytes, 0, sourceBytes);
            yield* Ref.set(owned, sourceBytes);
            const source = yield* documents.retain(revision);
            yield* Ref.set(retainedSource, source);
            const resolved =
              stamp === undefined
                ? yield* resolve(source, options)
                : { ...options, appearance: stamp.appearance, rubric: stamp.rubric };
            const preparation = yield* signatures.prepare(source, resolved, {
              identity: owner,
              nonce: yield* random.uuidV4(),
              reserve: ({
                appendixBytes,
                digestBytes,
                previewBytes,
                contentsCapacity,
                preparedPayloadBytes,
              }) => {
                const additional = preparedPayloadBytes + digestBytes + previewBytes;
                const working = appendixBytes + contentsCapacity * 2 + previewBytes * 2;
                return Effect.gen(function* () {
                  yield* Ref.set(reservedWork, working);
                  yield* reserveReview((yield* Ref.get(owned)) + additional, working, additional);
                  yield* Ref.update(owned, (current) => current + additional);
                  yield* raisePeak(preparedPayloadBytes - previewBytes - digestBytes);
                });
              },
            });
            sources.set(itemId, {
              revision: source,
              preparation,
              retained: yield* Ref.get(owned),
              working: yield* Ref.get(reservedWork),
            });
            const reserved = yield* Ref.get(reservedWork);
            if (reserved > MutableRef.get(maxWorking)) MutableRef.set(maxWorking, reserved);
            return preparation;
          }).pipe(Traced.withSpan("local.batch.item.prepare"), Effect.uninterruptible);
          const result = yield* Effect.result(
            prepare.pipe(
              Effect.onError(() =>
                Effect.gen(function* () {
                  const source = yield* Ref.get(retainedSource);
                  if (source !== undefined)
                    yield* finalizeRelease(documents.release(source.handle));
                  yield* account(-(yield* Ref.get(owned)));
                }),
              ),
            ),
          );
          if (Result.isSuccess(result)) {
            setItem({ itemId, preparation: result.success, state: "ready" });
            return;
          }
          setItem({ itemId, state: "needsAttention", reason: result.failure.code });
        });

        const prepare = Effect.gen(function* () {
          yield* Effect.forEach(input.documents, prepareOne, {
            concurrency: config.concurrency,
            discard: true,
          });
          yield* move("Review");
          if ((yield* progress).signed === items.size) {
            yield* move("Drain");
            yield* move("Complete");
          }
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
              yield* Ref.update(usage, (current) => {
                const inFlight = current.inFlight + source.working;
                return {
                  ...current,
                  inFlight,
                  peak: Math.max(current.peak, current.retained + inFlight),
                };
              });
              return true;
            }),
          );
          const execute = Effect.gen(function* () {
            if (!(yield* begin)) return;
            const working = yield* Ref.make(source.working);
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
                  outputs.set(itemId, receipt.signedRevision);
                  const signed: BatchItem = {
                    itemId,
                    attemptId: item.attemptId,
                    state: "signed",
                    receipt,
                  };
                  yield* releaseWork(yield* Ref.getAndSet(working, 0));
                  yield* dropSource(itemId, receipt.signedRevision.byteLength);
                  yield* change(signed);
                }),
              );
            }).pipe(
              Traced.withSpan("local.batch.item.confirm"),
              Effect.ensuring(lock.withPermit(Effect.flatMap(Ref.get(working), releaseWork))),
            );
          });
          yield* Effect.scoped(
            bytes
              .takeScoped(source.working)
              .pipe(Effect.andThen(execute.pipe(Effect.uninterruptible))),
          );
        });

        const run = Effect.fn(function* (selected: ReadonlyArray<string>, queuedAt: number) {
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
          const result = yield* Effect.exit(
            Effect.all(
              [
                produce,
                Effect.forEach(Array.from({ length: config.concurrency }), () => consume, {
                  concurrency: "unbounded",
                  discard: true,
                }),
              ],
              { concurrency: "unbounded", discard: true },
            ),
          );
          yield* lock.withPermit(
            Effect.gen(function* () {
              if ((yield* Ref.get(lifecycle)).state === "confirming") {
                yield* move("Drain");
              }
              const wasCancelled = yield* Deferred.isDone(stopped);
              for (const item of items.values()) {
                if (item.state === "queued" || item.state === "signing") {
                  yield* dropSource(item.itemId);
                  const next: BatchItem = {
                    itemId: item.itemId,
                    attemptId: item.attemptId,
                    state: wasCancelled ? "cancelled" : "failed",
                    reason: wasCancelled ? undefined : "batchExecutionFailed",
                  };
                  yield* change(next);
                }
              }
              if (Exit.isFailure(result)) {
                const failure = result.cause.reasons.find(Cause.isFailReason);
                yield* move("Fail", failure?.error.code ?? "batchExecutionFailed");
              } else {
                yield* move(wasCancelled ? "Cancel" : "Complete");
              }
            }),
          );
        });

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
          for (const item of skipped) {
            yield* dropSource(item.itemId);
            yield* change(item);
          }
          yield* Effect.forEach(queued, change, { discard: true });
          yield* run(selected, queuedAt).pipe(Effect.forkIn(scope));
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

          const skipped = Array.from(items.values()).flatMap(({ itemId, state }) =>
            state === "ready" && !selectedIds.has(itemId)
              ? [{ itemId, state: "skipped" } satisfies BatchItem]
              : [],
          );
          yield* beginAttempt(ids, "Confirm", skipped);
          return yield* snapshot;
        });

        const cancel = Effect.gen(function* () {
          const { state, released } = yield* Ref.get(lifecycle);
          if (released || terminal(state)) return yield* snapshot;
          const alreadyReviewing = state === "reviewing";
          if (state !== "draining") yield* move("Drain");
          yield* Deferred.succeed(stopped, undefined);
          if (alreadyReviewing) {
            for (const item of items.values()) {
              if (item.state !== "ready") continue;
              yield* dropSource(item.itemId);
              yield* change({ itemId: item.itemId, state: "cancelled" });
            }
            yield* move("Cancel");
          }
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

        const release = Effect.gen(function* () {
          const claimed = yield* Ref.modify(
            lifecycle,
            (current: Lifecycle): readonly [boolean, Lifecycle] =>
              !terminal(current.state) || current.released
                ? [false, current]
                : [true, { ...current, released: true }],
          );
          if (!claimed) return yield* new LocalError({ code: "batchTransition" });
          yield* cleanup;
          return yield* snapshot;
        });

        return {
          scope,
          prepare,
          confirm: (selection: BatchSelection) =>
            lock.withPermit(confirm(selection).pipe(Effect.uninterruptible)),
          cancel: lock.withPermit(cancel.pipe(Effect.uninterruptible)),
          retry: (ids: BatchItemIds) => lock.withPermit(retry(ids).pipe(Effect.uninterruptible)),
          snapshot: lock.withPermit(snapshot),
          events,
          release: lock.withPermit(release),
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
          if (input.template.appearance !== undefined)
            yield* checkAppearanceClaims(input.template.appearance);
          const parsed = yield* Schema.decodeUnknownEffect(WorkerBatchPrepareInputSchema)(
            input,
          ).pipe(Effect.mapError(() => new LocalError({ code: "batchSelection" })));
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
        release: (id) =>
          SynchronizedRef.modifyEffect(batches, (current) =>
            Effect.gen(function* () {
              const batch = current.get(id);
              if (batch === undefined) return yield* new LocalError({ code: "batchUnknown" });
              const released = yield* batch.release;
              const next = new Map(current);
              next.delete(id);
              return [{ batch, released }, next] as const;
            }),
          ).pipe(
            Effect.tap(({ batch }) => Scope.close(batch.scope, Exit.void)),
            Effect.map(({ released }) => released),
            Effect.uninterruptible,
          ),
      });
    }),
  );
