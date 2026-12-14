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
import { BatchPlan, BatchStorage } from "./batch-storage.js";
import { A1Sessions, Documents } from "./engine.js";
import { PdfSignatures } from "./pdf-signatures.js";
import { SignaturePool, localComputeBytes } from "./signature-compute.js";
import {
  BatchConfigSchema,
  BatchEventSchema,
  BatchPrepareInputSchema,
  LocalError,
} from "./rpc-signing.js";
import type {
  BatchConfig,
  BatchEvent,
  BatchPrepareInput,
  BatchItem,
  BatchItemIds,
  BatchSelection,
  BatchSnapshot,
  BatchState,
  PdfPreparation,
  RevisionRef,
} from "./rpc-signing.js";

export class Batches extends Context.Service<
  Batches,
  {
    readonly prepare: (input: BatchPrepareInput) => Effect.Effect<BatchSnapshot, LocalError>;
    readonly confirm: (
      id: string,
      selection: BatchSelection,
    ) => Effect.Effect<BatchSnapshot, LocalError>;
    readonly cancel: (id: string) => Effect.Effect<BatchSnapshot, LocalError>;
    readonly retry: (id: string, itemIds: BatchItemIds) => Effect.Effect<BatchSnapshot, LocalError>;
    readonly snapshot: (id: string) => Effect.Effect<BatchSnapshot, LocalError>;
    readonly events: (id: string) => Stream.Stream<BatchEvent, LocalError>;
    readonly release: (id: string) => Effect.Effect<BatchSnapshot, LocalError>;
    readonly delete: (id: string) => Effect.Effect<void, LocalError>;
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
const encodePlan = Schema.encodeEffect(Schema.fromJsonString(BatchPlan));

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

export const batchesLayer = (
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
      const storage = Option.getOrUndefined(yield* Effect.serviceOption(BatchStorage));
      const pool = Option.getOrUndefined(yield* Effect.serviceOption(SignaturePool));
      const runtimeScope = yield* Effect.scope;
      const registryLock = yield* Semaphore.make(1);

      const makeBatch = Effect.fn(function* (
        id: string,
        input: BatchPrepareInput,
        scope: Scope.Closeable,
      ) {
        const persistence = input.resumeId === undefined ? undefined : storage;
        const needsHelpers = input.documents.some(
          ({ revision }) => revision.byteLength < localComputeBytes,
        );
        const signingWorkers =
          pool === undefined || !needsHelpers ? Effect.succeed(0) : pool.available;
        const compute = pool;
        const lock = yield* Semaphore.make(1);
        const bytes = yield* Semaphore.make(config.byteBudget);
        const admission = yield* Semaphore.make(1);
        const updates = yield* PubSub.sliding<BatchEvent>(config.eventCapacity);
        yield* Effect.addFinalizer(() => PubSub.shutdown(updates));
        const items = new Map<string, BatchItem>(
          input.documents.map(({ itemId }) => [itemId, { itemId, state: "pending" }]),
        );
        const owner = Symbol();
        const sources = new Map<string, Source>();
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
          Effect.map(({ retained, peak }): BatchSnapshot["progress"] => {
            let signed = 0;
            let failed = 0;
            let cancelled = 0;
            for (const item of items.values()) {
              if (item.state === "signed") signed++;
              if (item.state === "failed" || item.state === "needsAttention") failed++;
              if (item.state === "cancelled") cancelled++;
            }
            return {
              signed,
              failed,
              cancelled,
              total: items.size,
              retainedBytes: retained,
              peakBytes: peak,
            };
          }),
        );
        const snapshot = Effect.all([Ref.get(lifecycle), progress, signingWorkers]).pipe(
          Effect.map(([{ seq, state, reason }, current, workers]): BatchSnapshot => ({
            batchId: id,
            seq,
            state,
            signingWorkers: workers,
            items: Array.from(items.values()),
            progress: current,
            reason,
          })),
        );
        const publishProgress = Effect.gen(function* () {
          const seq = yield* nextSeq;
          yield* PubSub.publish(updates, { _tag: "progress", seq, progress: yield* progress });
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
          yield* PubSub.publish(updates, {
            _tag: "batchStateChanged",
            seq: moved.seq,
            state: moved.state,
            reason: code,
          });
        });
        const save = (item: BatchItem, outputDigest?: string) => {
          const { preparation: _preparation, ...stored } = item;
          return (
            persistence?.writeItem(id, {
              ...stored,
              version: 1,
              ...(outputDigest === undefined ? {} : { outputDigest }),
            }) ?? Effect.void
          );
        };
        const change = Effect.fn(function* (item: BatchItem) {
          items.set(item.itemId, item);
          yield* PubSub.publish(updates, { _tag: "itemStateChanged", seq: yield* nextSeq, item });
          yield* publishProgress;
        });
        const update = Effect.fn(function* (item: BatchItem) {
          yield* save(item);
          yield* change(item);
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
              let largest = working;
              for (const source of sources.values()) largest = Math.max(largest, source.working);
              if ((yield* Ref.get(usage)).retained + much + largest > config.byteBudget) {
                return yield* new LocalError({ code: "batchBudgetFull" });
              }
              yield* account(much);
            }),
          );

        const prepareOne = Effect.fn(function* ({
          itemId,
          revision,
          anchors,
        }: BatchPrepareInput["documents"][number]) {
          const saved = yield* persistence?.readItem(id, itemId) ?? Effect.succeed(undefined);
          const receipt = saved?.receipt;
          if (saved?.state === "signed" && persistence !== undefined) {
            if (receipt === undefined || saved.outputDigest === undefined) {
              return yield* new LocalError({ code: "batchStorageCorrupt" });
            }
            const length = receipt.signedRevision.byteLength;
            yield* reserveReview(length, length, length);
            const output = yield* persistence.readOutput(id, itemId);
            if (output?.byteLength !== length) {
              return yield* new LocalError({ code: "batchStorageCorrupt" });
            }
            yield* raisePeak(length);
            const restored = yield* documents.open(output);
            outputs.set(itemId, restored);
            if ((yield* documents.digest(restored)) !== saved.outputDigest) {
              return yield* new LocalError({ code: "batchStorageCorrupt" });
            }
            return yield* change({
              itemId,
              attemptId: saved.attemptId,
              state: "signed",
              receipt: { ...receipt, signedRevision: restored },
            });
          }
          const { field, ...template } = input.template;
          const started = yield* Clock.currentTimeMillis;
          let owned = 0;
          let working = 0;
          let source: RevisionRef | undefined;
          const prepare = Effect.gen(function* () {
            yield* Effect.annotateCurrentSpan(
              "queueWaitMs",
              Math.max(0, (yield* Clock.currentTimeMillis) - started),
            );
            const placement =
              field.kind === "anchor" &&
              anchors !== undefined &&
              Object.hasOwn(anchors, field.anchor)
                ? anchors[field.anchor]
                : undefined;
            if (field.kind === "anchor" && placement === undefined) {
              return yield* new LocalError({ code: "fieldNotFound" });
            }
            const helperCopy =
              revision.byteLength >= localComputeBytes || (yield* signingWorkers) === 0
                ? 0
                : revision.byteLength;
            const sourceBytes = revision.byteLength + helperCopy;
            yield* reserveReview(sourceBytes, 0, sourceBytes);
            owned = sourceBytes;
            source = yield* documents.retain(revision);
            const preparation = yield* signatures.prepare(
              source,
              {
                ...template,
                session: input.session,
                field:
                  field.kind === "anchor" && placement !== undefined
                    ? { kind: "create", name: field.name, ...placement }
                    : field.kind === "anchor"
                      ? { kind: "existing", name: field.name }
                      : field,
              },
              {
                identity: owner,
                nonce: yield* random.uuidV4(),
                compute,
                reserve: ({
                  appendixBytes,
                  digestBytes,
                  previewBytes,
                  contentsCapacity,
                  preparedPayloadBytes,
                }) => {
                  const additional = preparedPayloadBytes + digestBytes + previewBytes;
                  return Effect.gen(function* () {
                    working =
                      appendixBytes +
                      contentsCapacity * 2 +
                      previewBytes * (persistence === undefined ? 2 : 3);
                    yield* reserveReview(owned + additional, working, additional);
                    owned += additional;
                    yield* raisePeak(preparedPayloadBytes - previewBytes - digestBytes);
                  });
                },
              },
            );
            sources.set(itemId, { revision: source, preparation, retained: owned, working });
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
            return yield* update({ itemId, preparation: result.success, state: "ready" });
          }
          yield* update({ itemId, state: "needsAttention", reason: result.failure.code });
        });

        const prepare = Effect.gen(function* () {
          if (persistence !== undefined) {
            const { profile } = yield* a1.certificate(input.session);
            const plan = BatchPlan.make({
              version: 2,
              signerFingerprint: profile.fingerprintSha256,
              template: input.template,
              documents: yield* Effect.forEach(input.documents, ({ itemId, revision, anchors }) =>
                documents.digest(revision).pipe(
                  Effect.map((digest) => ({
                    itemId,
                    digest,
                    anchors:
                      anchors === undefined
                        ? undefined
                        : Object.fromEntries(
                            Object.entries(anchors).sort(([left], [right]) =>
                              left.localeCompare(right),
                            ),
                          ),
                  })),
                ),
              ),
            });
            yield* Scope.provide(persistence.lock(id), scope);
            const existing = yield* persistence.readPlan(id);
            if (existing === undefined) {
              yield* persistence.writePlan(id, plan);
            } else {
              const stored = existing.template.appearance;
              const next = plan.template.appearance;
              const refreshed =
                stored.kind === "stamp" &&
                next.kind === "stamp" &&
                stored.timeZone === next.timeZone;
              const before = yield* encodePlan(
                refreshed
                  ? { ...existing, template: { ...existing.template, appearance: next } }
                  : existing,
              ).pipe(Effect.orDie);
              const after = yield* encodePlan(plan).pipe(Effect.orDie);
              if (before !== after) return yield* new LocalError({ code: "batchResumeMismatch" });
              if (refreshed) yield* persistence.writePlan(id, plan);
            }
          }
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
              yield* update({ ...item, state: "signing" });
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
                    yield* update({ ...item, state: "failed", reason: result.failure.code });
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
                  if (persistence !== undefined) {
                    const output = yield* documents.export(receipt.signedRevision.handle);
                    yield* persistence.writeOutput(id, itemId, output);
                    yield* save(signed, yield* documents.digest(receipt.signedRevision));
                  }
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
              let storageCode: LocalError["code"] | undefined;
              for (const item of items.values()) {
                if (item.state === "queued" || item.state === "signing") {
                  yield* dropSource(item.itemId);
                  const next: BatchItem = {
                    itemId: item.itemId,
                    attemptId: item.attemptId,
                    state: wasCancelled ? "cancelled" : "failed",
                    reason: wasCancelled ? undefined : "batchExecutionFailed",
                  };
                  const persisted = yield* Effect.result(save(next));
                  if (Result.isFailure(persisted)) storageCode ??= persisted.failure.code;
                  yield* change(next);
                }
              }
              if (Exit.isFailure(result)) {
                const failure = result.cause.reasons.find(Cause.isFailReason);
                yield* move("Fail", failure?.error.code ?? "batchExecutionFailed");
              } else if (storageCode !== undefined) {
                yield* move("Fail", storageCode);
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
          yield* Effect.forEach([...skipped, ...queued], (item) => save(item), { discard: true });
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
          if (
            new Set(ids).size !== ids.length ||
            selection.some(({ itemId, preparationId }) => {
              const item = items.get(itemId);
              return item?.state !== "ready" || item.preparation?.preparationId !== preparationId;
            })
          )
            return yield* new LocalError({ code: "batchSelection" });

          const skipped = Array.from(items.values()).flatMap(({ itemId, state }) =>
            state === "ready" && !ids.includes(itemId)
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
            let storageCode: LocalError["code"] | undefined;
            for (const item of items.values()) {
              if (item.state !== "ready") continue;
              yield* dropSource(item.itemId);
              const cancelled: BatchItem = { itemId: item.itemId, state: "cancelled" };
              const persisted = yield* Effect.result(save(cancelled));
              if (Result.isFailure(persisted)) storageCode ??= persisted.failure.code;
              yield* change(cancelled);
            }
            yield* storageCode === undefined ? move("Cancel") : move("Fail", storageCode);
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
                return {
                  subscription: yield* Scope.provide(PubSub.subscribe(updates), observerScope),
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
      const preparing = yield* Ref.make<ReadonlySet<string>>(new Set());
      const occupied = (id: string) =>
        Effect.all([Ref.get(batches), Ref.get(preparing)]).pipe(
          Effect.map(([current, pending]) => current.has(id) || pending.has(id)),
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
          const parsed = yield* Schema.decodeUnknownEffect(BatchPrepareInputSchema)(input).pipe(
            Effect.mapError(() => new LocalError({ code: "batchSelection" })),
          );
          if (
            new Set(parsed.documents.map(({ itemId }) => itemId)).size !== parsed.documents.length
          ) {
            return yield* new LocalError({ code: "batchSelection" });
          }
          if (parsed.resumeId !== undefined && storage === undefined) {
            return yield* new LocalError({ code: "batchResumeUnavailable" });
          }
          yield* a1.validate(parsed.session);
          const id = parsed.resumeId ?? (yield* random.uuidV4());
          return yield* Effect.uninterruptibleMask((restore) =>
            Effect.gen(function* () {
              yield* registryLock.withPermit(
                Effect.gen(function* () {
                  if (yield* occupied(id)) return yield* new LocalError({ code: "batchLocked" });
                  yield* Ref.update(preparing, (current) => new Set(current).add(id));
                }),
              );
              const scope = yield* Scope.fork(runtimeScope);
              const exit = yield* Effect.exit(
                restore(
                  Effect.gen(function* () {
                    const batch = yield* Scope.provide(makeBatch(id, parsed, scope), scope);
                    return { batch, snapshot: yield* batch.prepare };
                  }),
                ),
              );
              if (Exit.isFailure(exit)) yield* Scope.close(scope, exit);
              yield* registryLock.withPermit(
                Effect.gen(function* () {
                  yield* Ref.update(preparing, (current) => {
                    const next = new Set(current);
                    next.delete(id);
                    return next;
                  });
                  if (Exit.isSuccess(exit)) {
                    yield* Ref.update(batches, (current) =>
                      new Map(current).set(id, exit.value.batch),
                    );
                  }
                }),
              );
              if (Exit.isFailure(exit)) return yield* Effect.failCause(exit.cause);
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
        delete: (id) =>
          registryLock.withPermit(
            Effect.scoped(
              Effect.gen(function* () {
                if (storage === undefined)
                  return yield* new LocalError({ code: "batchResumeUnavailable" });
                if (yield* occupied(id)) return yield* new LocalError({ code: "batchLocked" });
                yield* storage.lock(id);
                yield* storage.delete(id);
              }),
            ),
          ),
      });
    }),
  );
