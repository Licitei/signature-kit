import {
  Cause,
  Clock,
  Context,
  Deferred,
  Effect,
  Exit,
  Layer,
  Match,
  Option,
  PubSub,
  Queue,
  Ref,
  Result,
  Schema,
  Scope,
  Semaphore,
  Stream,
} from "effect";
import { SecureRandom } from "effect/crypto";
import { A1Sessions, Documents } from "./engine.js";
import { PdfSignatures } from "./pdf-signatures.js";
import { resolveStampOptions } from "./pdf-stamps.js";
import { ComposeRuntime } from "./compose.js";
import { FontLibrary } from "./fonts.js";
import { PdfCore } from "./wasm/pdf-signing-core.js";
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
  WorkerPrepareOptions,
  StampFacts,
  PdfPrepareOptions,
  RevisionRef,
} from "./rpc-signing.js";

export class StampResolver extends Context.Service<
  StampResolver,
  (
    revision: RevisionRef,
    options: WorkerPrepareOptions,
    facts?: StampFacts,
  ) => Effect.Effect<PdfPrepareOptions, LocalError>
>()("@signature-kit/engine/StampResolver") {}

export const makePrepareOptions = Effect.gen(function* () {
  const resolveStamp = Option.getOrUndefined(yield* Effect.serviceOption(StampResolver));
  return (
    revision: RevisionRef,
    options: WorkerPrepareOptions,
  ): Effect.Effect<PdfPrepareOptions, LocalError> => {
    const { appearance, rubric } = options;
    if (
      appearance.kind !== "stampConfig" &&
      (rubric === undefined ||
        rubric === false ||
        (typeof rubric === "object" && !("kind" in rubric)))
    )
      return Effect.succeed({
        ...options,
        appearance,
        rubric: rubric === false ? undefined : rubric,
      });
    if (resolveStamp === undefined)
      return Effect.fail(new LocalError({ code: "operationUnavailable" }));
    return resolveStamp(revision, options);
  };
});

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

export const batchesLayer = (options?: BatchConfig) =>
  batchRuntimeLayer(
    Effect.gen(function* () {
      const compose = yield* Effect.serviceOption(ComposeRuntime);
      const fonts = yield* Effect.serviceOption(FontLibrary);
      const core = yield* Effect.serviceOption(PdfCore);
      if (Option.isNone(compose) || Option.isNone(fonts) || Option.isNone(core))
        return yield* makePrepareOptions;
      const signatures = yield* PdfSignatures;
      const services = Context.make(ComposeRuntime, compose.value).pipe(
        Context.add(FontLibrary, fonts.value),
        Context.add(PdfCore, core.value),
      );
      return StampResolver.of((revision, settings) =>
        resolveStampOptions(signatures, revision, settings).pipe(Effect.provideContext(services)),
      );
    }),
    options,
  );

export const batchRuntimeLayer = (
  resolver: Effect.Effect<StampResolver["Service"], never, PdfSignatures>,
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
      const resolve = yield* resolver;
      const runtimeScope = yield* Effect.scope;
      const registryLock = yield* Semaphore.make(1);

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
        let signedCount = 0;
        let failedCount = 0;
        let cancelledCount = 0;
        const setItem = (item: BatchItem) => {
          const previous = items.get(item.itemId);
          if (previous !== undefined) {
            if (previous.state === "signed") signedCount--;
            else if (previous.state === "failed" || previous.state === "needsAttention")
              failedCount--;
            else if (previous.state === "cancelled") cancelledCount--;
          }
          if (item.state === "signed") signedCount++;
          else if (item.state === "failed" || item.state === "needsAttention") failedCount++;
          else if (item.state === "cancelled") cancelledCount++;
          items.set(item.itemId, item);
        };
        const owner = Symbol();
        const sources = new Map<string, Source>();
        let maxWorking = 0;
        let subscribers = 0;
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
            signed: signedCount,
            failed: failedCount,
            cancelled: cancelledCount,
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
          subscribers === 0 ? Effect.void : PubSub.publish(updates, event).pipe(Effect.asVoid);
        const publishProgress = Effect.gen(function* () {
          const seq = yield* nextSeq;
          if (subscribers === 0) return;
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
          if (subscribers > 0) yield* publish({ _tag: "itemStateChanged", seq, item });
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

        const recomputeMaxWorking = () => {
          let largest = 0;
          for (const entry of sources.values()) largest = Math.max(largest, entry.working);
          maxWorking = largest;
        };

        const dropSource = Effect.fn(function* (itemId: string, outputBytes = 0) {
          const source = sources.get(itemId);
          if (source === undefined) return;
          yield* signatures.release(source.preparation.preparationId, owner);
          yield* documents.release(source.preparation.previewRevision.handle);
          yield* documents.release(source.revision.handle);
          sources.delete(itemId);
          if (source.working === maxWorking) recomputeMaxWorking();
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
        yield* Effect.addFinalizer(() => cleanup.pipe(Effect.orDie));

        const reserveReview = (owned: number, working: number, much: number) =>
          admission.withPermit(
            Effect.gen(function* () {
              if (owned + working > config.byteBudget) {
                return yield* new LocalError({ code: "itemExceedsBudget" });
              }
              const largest = Math.max(working, maxWorking);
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
          let owned = 0;
          let working = 0;
          let source: RevisionRef | undefined;
          const prepare = Effect.gen(function* () {
            yield* Effect.annotateCurrentSpan(
              "queueWaitMs",
              Math.max(0, (yield* Clock.currentTimeMillis) - started),
            );
            const options = batchSigningOptions(input, item);
            if (options === undefined) return yield* new LocalError({ code: "fieldNotFound" });
            if (Schema.is(LocalError)(rendered)) return yield* rendered;
            const sourceBytes = revision.byteLength;
            yield* reserveReview(sourceBytes, 0, sourceBytes);
            owned = sourceBytes;
            source = yield* documents.retain(revision);
            const resolved =
              rendered === undefined
                ? yield* resolve(source, options)
                : { ...options, appearance: rendered.appearance, rubric: rendered.rubric };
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
                return Effect.gen(function* () {
                  working = appendixBytes + contentsCapacity * 2 + previewBytes * 2;
                  yield* reserveReview(owned + additional, working, additional);
                  owned += additional;
                  yield* raisePeak(preparedPayloadBytes - previewBytes - digestBytes);
                });
              },
            });
            sources.set(itemId, { revision: source, preparation, retained: owned, working });
            if (working > maxWorking) maxWorking = working;
            return preparation;
          }).pipe(Effect.withSpan("local.batch.item.prepare"), Effect.uninterruptible);
          const result = yield* Effect.result(
            prepare.pipe(
              Effect.onError(() =>
                Effect.gen(function* () {
                  if (source !== undefined)
                    yield* documents.release(source.handle).pipe(Effect.orDie);
                  yield* account(-owned);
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
            let working = source.working;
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
                  yield* releaseWork(working);
                  working = 0;
                  yield* dropSource(itemId, receipt.signedRevision.byteLength);
                  yield* change(signed);
                }),
              );
            }).pipe(
              Effect.withSpan("local.batch.item.confirm"),
              Effect.ensuring(lock.withPermit(Effect.suspend(() => releaseWork(working)))),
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
                      Effect.tap(() => Effect.sync(() => (subscribers += 1))),
                    ),
                    () => Effect.sync(() => (subscribers -= 1)),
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

      const batches = yield* Ref.make(
        new Map<string, Effect.Success<ReturnType<typeof makeBatch>>>(),
      );
      const find = (id: string) =>
        Ref.get(batches).pipe(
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
              yield* registryLock.withPermit(
                Ref.update(batches, (current) => new Map(current).set(id, exit.value.batch)),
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
          registryLock.withPermit(
            Effect.gen(function* () {
              const batch = yield* find(id);
              const released = yield* batch.release;
              yield* Ref.update(batches, (current) => {
                const next = new Map(current);
                next.delete(id);
                return next;
              });
              yield* Scope.close(batch.scope, Exit.void);
              return released;
            }).pipe(Effect.uninterruptible),
          ),
      });
    }),
  );
