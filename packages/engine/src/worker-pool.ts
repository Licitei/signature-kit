import {
  Clock,
  Context,
  Deferred,
  Duration,
  Effect,
  Exit,
  Layer,
  Option,
  Ref,
  Schema,
} from "effect";
import type { Scope } from "effect";

import { Count } from "./rpc-signing.js";
import { PoolSaturationReasonSchema, TelemetrySink, WorkerLaneSchema } from "./telemetry.js";
import type { ObservabilityEvent, PoolSaturationReason, WorkerLane } from "./telemetry.js";

export { PoolSaturationReasonSchema, WorkerLaneSchema };
export type { PoolSaturationReason, WorkerLane };

export const DEFAULT_POOL_BYTE_BUDGET = 64 * 1024 * 1024;
export const DEFAULT_IDLE_SHUTDOWN_MS = 30_000;

export const WorkerLaneLimitsSchema = Schema.Struct({
  maxSlots: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 64 })),
  maxQueue: Schema.optional(Count),
});
export type WorkerLaneLimits = (typeof WorkerLaneLimitsSchema)["Type"];

export const WorkerPoolLimitsSchema = Schema.Struct({
  byteBudget: Schema.optional(Count),
  idleShutdownMs: Schema.optional(Count),
  lanes: Schema.Struct({
    signing: WorkerLaneLimitsSchema,
    pdf: WorkerLaneLimitsSchema,
    vision: WorkerLaneLimitsSchema,
    zip: WorkerLaneLimitsSchema,
  }),
});
export type WorkerPoolLimits = (typeof WorkerPoolLimitsSchema)["Type"];

export const LaneSnapshotSchema = Schema.Struct({
  activeSlots: Count,
  busySlots: Count,
  queuedJobs: Count,
  maxSlots: Count,
  maxQueue: Count,
});
export type LaneSnapshot = (typeof LaneSnapshotSchema)["Type"];

export const WorkerPoolSnapshotSchema = Schema.Struct({
  reservedBytes: Count,
  byteBudget: Count,
  lanes: Schema.Struct({
    signing: LaneSnapshotSchema,
    pdf: LaneSnapshotSchema,
    vision: LaneSnapshotSchema,
    zip: LaneSnapshotSchema,
  }),
});
export type WorkerPoolSnapshot = (typeof WorkerPoolSnapshotSchema)["Type"];

export class PoolSaturated extends Schema.TaggedError<
  PoolSaturated,
  { readonly brand: unique symbol }
>()("PoolSaturated", {
  reason: PoolSaturationReasonSchema,
  lane: WorkerLaneSchema,
  activeSlots: Count,
  queuedJobs: Count,
  reservedBytes: Count,
  requestedBytes: Count,
}) {
  get message(): string {
    return this.reason === "byteBudget"
      ? `Worker pool byte budget exceeded on ${this.lane} lane.`
      : `Worker pool queue full on ${this.lane} lane.`;
  }
}

export type WorkerSlot<H> = {
  readonly handle: H;
  readonly isAlive: Effect.Effect<boolean>;
  readonly shutdown: Effect.Effect<void>;
};

export type SpawnSlot<H, SE = never> = (
  lane: WorkerLane,
  slotIndex: number,
) => Effect.Effect<WorkerSlot<H>, SE>;

export type WorkerPoolService<H = unknown, SE = never> = {
  readonly run: <A, E, R = never>(
    lane: WorkerLane,
    bytes: number,
    task: (handle: H) => Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E | SE | PoolSaturated, R>;
  readonly markDead: (lane: WorkerLane, handle: H) => Effect.Effect<void>;
  readonly snapshot: Effect.Effect<WorkerPoolSnapshot>;
  readonly shutdownIdle: Effect.Effect<void>;
};

export class WorkerPool extends Context.Service<WorkerPool, WorkerPoolService<unknown>>()(
  "@signature-kit/engine/WorkerPool",
) {}

type LiveSlot<H> = {
  readonly id: number;
  readonly slotIndex: number;
  readonly slot: WorkerSlot<H>;
  readonly busy: boolean;
  readonly dead: boolean;
  readonly idleGeneration: number;
};

type WaitGrant<H> =
  | { readonly _tag: "Slot"; readonly slot: LiveSlot<H> }
  | { readonly _tag: "Spawn"; readonly slotIndex: number; readonly respawn: boolean };

type Waiter<H> = {
  readonly id: number;
  readonly deferred: Deferred.Deferred<WaitGrant<H>>;
};

type LaneState<H> = {
  readonly maxSlots: number;
  readonly maxQueue: number;
  readonly slots: ReadonlyArray<LiveSlot<H>>;
  readonly waiters: ReadonlyArray<Waiter<H>>;
  readonly spawning: number;
  readonly deadCount: number;
};

type PoolState<H> = {
  readonly nextId: number;
  readonly reservedBytes: number;
  readonly lanes: {
    readonly signing: LaneState<H>;
    readonly pdf: LaneState<H>;
    readonly vision: LaneState<H>;
    readonly zip: LaneState<H>;
  };
};

type ClaimOutcome<H> =
  | {
      readonly _tag: "Saturated";
      readonly error: PoolSaturated;
    }
  | { readonly _tag: "UseExisting"; readonly slot: LiveSlot<H> }
  | { readonly _tag: "SpawnNew"; readonly slotIndex: number; readonly respawn: boolean }
  | { readonly _tag: "Wait"; readonly waiterId: number };

const toNonNegativeInt = (value: number): number =>
  Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0;

const defaultMaxQueue = (maxSlots: number): number => Math.max(maxSlots * 4, 16);

const makeLaneState = <H>(limits: WorkerLaneLimits): LaneState<H> => ({
  maxSlots: limits.maxSlots,
  maxQueue: limits.maxQueue ?? defaultMaxQueue(limits.maxSlots),
  slots: [],
  waiters: [],
  spawning: 0,
  deadCount: 0,
});

const withLane = <H>(
  state: PoolState<H>,
  lane: WorkerLane,
  nextLane: LaneState<H>,
  nextReservedBytes = state.reservedBytes,
  nextId = state.nextId,
): PoolState<H> => ({
  nextId,
  reservedBytes: nextReservedBytes,
  lanes: {
    ...state.lanes,
    [lane]: nextLane,
  },
});

const nextSlotIndex = <H>(laneState: LaneState<H>): number => {
  const used = new Set(laneState.slots.filter((slot) => !slot.dead).map((slot) => slot.slotIndex));
  for (let index = 0; index < laneState.maxSlots; index += 1) {
    if (!used.has(index)) return index;
  }
  return laneState.slots.length;
};

const laneSnapshot = <H>(laneState: LaneState<H>): LaneSnapshot => {
  const live = laneState.slots.filter((slot) => !slot.dead);
  return {
    activeSlots: live.length,
    busySlots: live.filter((slot) => slot.busy).length,
    queuedJobs: laneState.waiters.length,
    maxSlots: laneState.maxSlots,
    maxQueue: laneState.maxQueue,
  };
};

export const makeWorkerPool = <H, SE = never>(
  limits: WorkerPoolLimits,
  spawnSlot: SpawnSlot<H, SE>,
): Effect.Effect<WorkerPoolService<H, SE>, never, Scope.Scope> =>
  Effect.gen(function* () {
    const decoded = yield* Schema.decodeUnknownEffect(WorkerPoolLimitsSchema)(limits).pipe(
      Effect.orDie,
    );
    const byteBudget = decoded.byteBudget ?? DEFAULT_POOL_BYTE_BUDGET;
    const idleShutdownMs = decoded.idleShutdownMs ?? DEFAULT_IDLE_SHUTDOWN_MS;
    const scope = yield* Effect.scope;
    const maybeSink = yield* Effect.serviceOption(TelemetrySink);

    const stateRef = yield* Ref.make<PoolState<H>>({
      nextId: 1,
      reservedBytes: 0,
      lanes: {
        signing: makeLaneState(decoded.lanes.signing),
        pdf: makeLaneState(decoded.lanes.pdf),
        vision: makeLaneState(decoded.lanes.vision),
        zip: makeLaneState(decoded.lanes.zip),
      },
    });

    const emitTelemetry = (event: ObservabilityEvent): Effect.Effect<void> =>
      Option.isSome(maybeSink) && maybeSink.value.enabled
        ? maybeSink.value.record(event).pipe(Effect.ignore)
        : Effect.void;

    const releaseBytes = (bytes: number): Effect.Effect<void> =>
      bytes === 0
        ? Effect.void
        : Ref.update(stateRef, (state) => ({
            ...state,
            reservedBytes: Math.max(0, state.reservedBytes - bytes),
          }));

    const reapIdleSlot = (
      lane: WorkerLane,
      slotId: number,
      expectedGeneration: number,
    ): Effect.Effect<void> =>
      Ref.modify(stateRef, (state) => {
        const laneState = state.lanes[lane];
        const target = laneState.slots.find(
          (slot) => slot.id === slotId && !slot.busy && slot.idleGeneration === expectedGeneration,
        );
        if (target === undefined) return [undefined, state];
        const nextLane: LaneState<H> = {
          ...laneState,
          slots: laneState.slots.filter((slot) => slot.id !== slotId),
        };
        return [target.slot.shutdown, withLane(state, lane, nextLane)];
      }).pipe(
        Effect.flatMap((shutdown) =>
          shutdown === undefined ? Effect.void : shutdown.pipe(Effect.ignore),
        ),
      );

    const scheduleIdleReap = (
      lane: WorkerLane,
      slotId: number,
      generation: number,
    ): Effect.Effect<void> =>
      idleShutdownMs <= 0
        ? Effect.void
        : Effect.sleep(Duration.millis(idleShutdownMs)).pipe(
            Effect.andThen(reapIdleSlot(lane, slotId, generation)),
            Effect.forkIn(scope),
            Effect.asVoid,
          );

    const releaseSpawnTicket = (
      lane: WorkerLane,
      slotIndex: number,
      respawn: boolean,
    ): Effect.Effect<void> =>
      Ref.modify(stateRef, (state) => {
        const laneState = state.lanes[lane];
        const [nextWaiter, ...restWaiters] = laneState.waiters;
        if (nextWaiter !== undefined) {
          const nextLane: LaneState<H> = {
            ...laneState,
            waiters: restWaiters,
          };
          return [nextWaiter, withLane(state, lane, nextLane)];
        }
        const nextLane: LaneState<H> = {
          ...laneState,
          spawning: Math.max(0, laneState.spawning - 1),
        };
        return [undefined, withLane(state, lane, nextLane)];
      }).pipe(
        Effect.flatMap((waiter) =>
          waiter === undefined
            ? Effect.void
            : Deferred.succeed(waiter.deferred, {
                _tag: "Spawn",
                slotIndex,
                respawn,
              }).pipe(Effect.asVoid),
        ),
      );

    type ReleaseOutcome =
      | { readonly _tag: "Gone" }
      | { readonly _tag: "Drop"; readonly shutdown: Effect.Effect<void> }
      | {
          readonly _tag: "DropAndRespawn";
          readonly shutdown: Effect.Effect<void>;
          readonly waiter: Waiter<H>;
          readonly slotIndex: number;
        }
      | { readonly _tag: "Handoff"; readonly waiter: Waiter<H>; readonly slot: LiveSlot<H> }
      | { readonly _tag: "Idle"; readonly slotId: number; readonly generation: number };

    const releaseSlot = (lane: WorkerLane, live: LiveSlot<H>): Effect.Effect<void> =>
      Effect.gen(function* () {
        const aliveExit = yield* Effect.exit(live.slot.isAlive);
        const reportedAlive = Exit.isSuccess(aliveExit) && aliveExit.value;
        const outcome = yield* Ref.modify(
          stateRef,
          (state): readonly [ReleaseOutcome, PoolState<H>] => {
            const laneState = state.lanes[lane];
            const current = laneState.slots.find((item) => item.id === live.id);
            if (current === undefined) {
              return [{ _tag: "Gone" }, state];
            }
            if (current.dead || !reportedAlive) {
              const remainingSlots = laneState.slots.filter((item) => item.id !== live.id);
              const [nextWaiter, ...restWaiters] = laneState.waiters;
              if (nextWaiter !== undefined) {
                const nextLane: LaneState<H> = {
                  ...laneState,
                  slots: remainingSlots,
                  waiters: restWaiters,
                  spawning: laneState.spawning + 1,
                  deadCount: laneState.deadCount + 1,
                };
                return [
                  {
                    _tag: "DropAndRespawn",
                    shutdown: current.slot.shutdown,
                    waiter: nextWaiter,
                    slotIndex: current.slotIndex,
                  },
                  withLane(state, lane, nextLane),
                ];
              }
              const nextLane: LaneState<H> = {
                ...laneState,
                slots: remainingSlots,
                deadCount: laneState.deadCount + 1,
              };
              return [
                { _tag: "Drop", shutdown: current.slot.shutdown },
                withLane(state, lane, nextLane),
              ];
            }

            const [nextWaiter, ...restWaiters] = laneState.waiters;
            if (nextWaiter !== undefined) {
              const handedSlot: LiveSlot<H> = {
                ...current,
                busy: true,
                idleGeneration: current.idleGeneration + 1,
              };
              const nextLane: LaneState<H> = {
                ...laneState,
                slots: laneState.slots.map((item) => (item.id === live.id ? handedSlot : item)),
                waiters: restWaiters,
              };
              return [
                { _tag: "Handoff", waiter: nextWaiter, slot: handedSlot },
                withLane(state, lane, nextLane),
              ];
            }

            const idleGeneration = current.idleGeneration + 1;
            const idleSlot: LiveSlot<H> = {
              ...current,
              busy: false,
              idleGeneration,
            };
            const nextLane: LaneState<H> = {
              ...laneState,
              slots: laneState.slots.map((item) => (item.id === live.id ? idleSlot : item)),
            };
            return [
              { _tag: "Idle", slotId: current.id, generation: idleGeneration },
              withLane(state, lane, nextLane),
            ];
          },
        );

        if (outcome._tag === "Drop") {
          yield* outcome.shutdown.pipe(Effect.ignore);
          return;
        }
        if (outcome._tag === "DropAndRespawn") {
          yield* outcome.shutdown.pipe(Effect.ignore);
          yield* Deferred.succeed(outcome.waiter.deferred, {
            _tag: "Spawn",
            slotIndex: outcome.slotIndex,
            respawn: true,
          });
          return;
        }
        if (outcome._tag === "Handoff") {
          yield* Deferred.succeed(outcome.waiter.deferred, {
            _tag: "Slot",
            slot: outcome.slot,
          });
          return;
        }
        if (outcome._tag === "Idle") {
          yield* scheduleIdleReap(lane, outcome.slotId, outcome.generation);
        }
      });

    const spawnAndRegister = (
      lane: WorkerLane,
      slotIndex: number,
      respawn: boolean,
      restore: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>,
    ): Effect.Effect<LiveSlot<H>, SE> =>
      Effect.gen(function* () {
        const telemetryEnabled = Option.isSome(maybeSink) && maybeSink.value.enabled;
        const startedAt = telemetryEnabled ? yield* Clock.currentTimeMillis : 0;
        const exit = yield* Effect.exit(restore(spawnSlot(lane, slotIndex)));
        if (Exit.isFailure(exit)) {
          yield* releaseSpawnTicket(lane, slotIndex, respawn);
          return yield* Effect.failCause(exit.cause);
        }
        const created = exit.value;
        const [registered, activeSlots] = yield* Ref.modify(
          stateRef,
          (state): readonly [readonly [LiveSlot<H>, number], PoolState<H>] => {
            const laneState = state.lanes[lane];
            const live: LiveSlot<H> = {
              id: state.nextId,
              slotIndex,
              slot: created,
              busy: true,
              dead: false,
              idleGeneration: 0,
            };
            const nextSlots = [...laneState.slots, live];
            const nextLane: LaneState<H> = {
              ...laneState,
              slots: nextSlots,
              spawning: Math.max(0, laneState.spawning - 1),
            };
            const liveCount = nextSlots.filter((slot) => !slot.dead).length;
            return [
              [live, liveCount],
              withLane(state, lane, nextLane, state.reservedBytes, state.nextId + 1),
            ];
          },
        );
        if (telemetryEnabled) {
          const endedAt = yield* Clock.currentTimeMillis;
          yield* emitTelemetry({
            _tag: "WorkerBoot",
            lane,
            backend: "helper",
            durationMs: toNonNegativeInt(Math.round(endedAt - startedAt)),
            respawn,
            activeSlots,
          });
        }
        return registered;
      });

    const ensureLiveSlot = (
      lane: WorkerLane,
      candidate: LiveSlot<H>,
      restore: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>,
    ): Effect.Effect<LiveSlot<H>, SE> =>
      Effect.gen(function* () {
        const aliveExit = yield* Effect.exit(candidate.slot.isAlive);
        const reportedAlive = Exit.isSuccess(aliveExit) && aliveExit.value;
        if (!candidate.dead && reportedAlive) {
          return candidate;
        }
        yield* Ref.update(stateRef, (state) => {
          const laneState = state.lanes[lane];
          const nextLane: LaneState<H> = {
            ...laneState,
            slots: laneState.slots.filter((item) => item.id !== candidate.id),
            spawning: laneState.spawning + 1,
            deadCount: laneState.deadCount + 1,
          };
          return withLane(state, lane, nextLane);
        });
        yield* candidate.slot.shutdown.pipe(Effect.ignore);
        return yield* spawnAndRegister(lane, candidate.slotIndex, true, restore);
      });

    const acquireGrant = (
      lane: WorkerLane,
      requestedBytes: number,
      restore: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>,
    ): Effect.Effect<LiveSlot<H>, SE | PoolSaturated> =>
      Effect.gen(function* () {
        const waiterDeferred = yield* Deferred.make<WaitGrant<H>>();
        const claim = yield* Ref.modify(
          stateRef,
          (state): readonly [ClaimOutcome<H>, PoolState<H>] => {
            const laneState = state.lanes[lane];
            const liveSlots = laneState.slots.filter((slot) => !slot.dead);
            if (state.reservedBytes + requestedBytes > byteBudget) {
              return [
                {
                  _tag: "Saturated",
                  error: new PoolSaturated({
                    reason: "byteBudget",
                    lane,
                    activeSlots: liveSlots.length,
                    queuedJobs: laneState.waiters.length,
                    reservedBytes: state.reservedBytes,
                    requestedBytes,
                  }),
                },
                state,
              ];
            }
            if (laneState.maxSlots === 0) {
              return [
                {
                  _tag: "Saturated",
                  error: new PoolSaturated({
                    reason: "queueFull",
                    lane,
                    activeSlots: 0,
                    queuedJobs: 0,
                    reservedBytes: state.reservedBytes,
                    requestedBytes,
                  }),
                },
                state,
              ];
            }

            const idle = liveSlots.find((slot) => !slot.busy);
            if (idle !== undefined) {
              const busySlot: LiveSlot<H> = {
                ...idle,
                busy: true,
                idleGeneration: idle.idleGeneration + 1,
              };
              const nextLane: LaneState<H> = {
                ...laneState,
                slots: laneState.slots.map((item) => (item.id === idle.id ? busySlot : item)),
              };
              return [
                { _tag: "UseExisting", slot: busySlot },
                withLane(state, lane, nextLane, state.reservedBytes + requestedBytes),
              ];
            }

            if (liveSlots.length + laneState.spawning < laneState.maxSlots) {
              const slotIndex = nextSlotIndex(laneState);
              const nextLane: LaneState<H> = {
                ...laneState,
                spawning: laneState.spawning + 1,
              };
              return [
                { _tag: "SpawnNew", slotIndex, respawn: laneState.deadCount > 0 },
                withLane(state, lane, nextLane, state.reservedBytes + requestedBytes),
              ];
            }

            if (laneState.waiters.length >= laneState.maxQueue) {
              return [
                {
                  _tag: "Saturated",
                  error: new PoolSaturated({
                    reason: "queueFull",
                    lane,
                    activeSlots: liveSlots.length,
                    queuedJobs: laneState.waiters.length,
                    reservedBytes: state.reservedBytes,
                    requestedBytes,
                  }),
                },
                state,
              ];
            }

            const waiterId = state.nextId;
            const nextLane: LaneState<H> = {
              ...laneState,
              waiters: [...laneState.waiters, { id: waiterId, deferred: waiterDeferred }],
            };
            return [
              { _tag: "Wait", waiterId },
              withLane(
                state,
                lane,
                nextLane,
                state.reservedBytes + requestedBytes,
                state.nextId + 1,
              ),
            ];
          },
        );

        if (claim._tag === "Saturated") {
          yield* emitTelemetry({
            _tag: "PoolSaturated",
            lane,
            reason: claim.error.reason,
            activeSlots: claim.error.activeSlots,
            queuedJobs: claim.error.queuedJobs,
            reservedBytes: claim.error.reservedBytes,
            requestedBytes: claim.error.requestedBytes,
          });
          return yield* claim.error;
        }

        if (claim._tag === "UseExisting") {
          const slotExit = yield* Effect.exit(ensureLiveSlot(lane, claim.slot, restore));
          if (Exit.isFailure(slotExit)) {
            yield* releaseBytes(requestedBytes);
            return yield* Effect.failCause(slotExit.cause);
          }
          return slotExit.value;
        }

        if (claim._tag === "SpawnNew") {
          const slotExit = yield* Effect.exit(
            spawnAndRegister(lane, claim.slotIndex, claim.respawn, restore),
          );
          if (Exit.isFailure(slotExit)) {
            yield* releaseBytes(requestedBytes);
            return yield* Effect.failCause(slotExit.cause);
          }
          return slotExit.value;
        }

        const waitExit = yield* Effect.exit(restore(Deferred.await(waiterDeferred)));
        if (Exit.isFailure(waitExit)) {
          const removedFromQueue = yield* Ref.modify(stateRef, (state) => {
            const laneState = state.lanes[lane];
            const present = laneState.waiters.some((waiter) => waiter.id === claim.waiterId);
            if (!present) return [false, state];
            const nextLane: LaneState<H> = {
              ...laneState,
              waiters: laneState.waiters.filter((waiter) => waiter.id !== claim.waiterId),
            };
            return [true, withLane(state, lane, nextLane)];
          });
          if (!removedFromQueue) {
            const grant = yield* Deferred.await(waiterDeferred);
            if (grant._tag === "Slot") {
              yield* releaseSlot(lane, grant.slot);
            } else {
              yield* releaseSpawnTicket(lane, grant.slotIndex, grant.respawn);
            }
          }
          yield* releaseBytes(requestedBytes);
          return yield* Effect.failCause(waitExit.cause);
        }

        const grant = waitExit.value;
        const slotExit = yield* Effect.exit(
          grant._tag === "Slot"
            ? ensureLiveSlot(lane, grant.slot, restore)
            : spawnAndRegister(lane, grant.slotIndex, grant.respawn, restore),
        );
        if (Exit.isFailure(slotExit)) {
          yield* releaseBytes(requestedBytes);
          return yield* Effect.failCause(slotExit.cause);
        }
        return slotExit.value;
      });

    const shutdownAll = Ref.modify(stateRef, (state) => {
      const allSlots = [
        ...state.lanes.signing.slots,
        ...state.lanes.pdf.slots,
        ...state.lanes.vision.slots,
        ...state.lanes.zip.slots,
      ];
      return [
        allSlots,
        {
          ...state,
          lanes: {
            signing: { ...state.lanes.signing, slots: [] },
            pdf: { ...state.lanes.pdf, slots: [] },
            vision: { ...state.lanes.vision, slots: [] },
            zip: { ...state.lanes.zip, slots: [] },
          },
        },
      ];
    }).pipe(
      Effect.flatMap((slots) =>
        Effect.forEach(slots, (live) => live.slot.shutdown.pipe(Effect.ignore), {
          concurrency: "unbounded",
          discard: true,
        }),
      ),
    );

    yield* Effect.addFinalizer(() => shutdownAll);

    return {
      run: <A, E, R = never>(
        lane: WorkerLane,
        bytes: number,
        task: (handle: H) => Effect.Effect<A, E, R>,
      ): Effect.Effect<A, E | SE | PoolSaturated, R> => {
        const requestedBytes = toNonNegativeInt(bytes);
        return Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            const live = yield* acquireGrant(lane, requestedBytes, restore);
            const taskExit = yield* Effect.exit(restore(task(live.slot.handle)));
            yield* releaseBytes(requestedBytes);
            yield* releaseSlot(lane, live);
            return yield* taskExit;
          }),
        );
      },
      markDead: (lane, handle) =>
        Ref.modify(stateRef, (state) => {
          const laneState = state.lanes[lane];
          const target = laneState.slots.find((item) => item.slot.handle === handle);
          if (target === undefined || target.dead) return [undefined, state];
          if (!target.busy) {
            const nextLane: LaneState<H> = {
              ...laneState,
              slots: laneState.slots.filter((item) => item.id !== target.id),
              deadCount: laneState.deadCount + 1,
            };
            return [target.slot.shutdown, withLane(state, lane, nextLane)];
          }
          const nextLane: LaneState<H> = {
            ...laneState,
            slots: laneState.slots.map((item) =>
              item.id === target.id ? { ...item, dead: true } : item,
            ),
          };
          return [undefined, withLane(state, lane, nextLane)];
        }).pipe(
          Effect.flatMap((shutdown) =>
            shutdown === undefined ? Effect.void : shutdown.pipe(Effect.ignore),
          ),
        ),
      snapshot: Ref.get(stateRef).pipe(
        Effect.map((state) => ({
          reservedBytes: state.reservedBytes,
          byteBudget,
          lanes: {
            signing: laneSnapshot(state.lanes.signing),
            pdf: laneSnapshot(state.lanes.pdf),
            vision: laneSnapshot(state.lanes.vision),
            zip: laneSnapshot(state.lanes.zip),
          },
        })),
      ),
      shutdownIdle: Ref.modify(stateRef, (state) => {
        const idleSlots: Array<LiveSlot<H>> = [];
        const partition = (laneState: LaneState<H>): LaneState<H> => {
          const kept: Array<LiveSlot<H>> = [];
          for (const slot of laneState.slots) {
            if (!slot.busy) idleSlots.push(slot);
            else kept.push(slot);
          }
          return { ...laneState, slots: kept };
        };
        return [
          idleSlots,
          {
            ...state,
            lanes: {
              signing: partition(state.lanes.signing),
              pdf: partition(state.lanes.pdf),
              vision: partition(state.lanes.vision),
              zip: partition(state.lanes.zip),
            },
          },
        ];
      }).pipe(
        Effect.flatMap((slots) =>
          Effect.forEach(slots, (live) => live.slot.shutdown.pipe(Effect.ignore), {
            concurrency: "unbounded",
            discard: true,
          }),
        ),
      ),
    };
  });

export const workerPoolLayer = (limits: WorkerPoolLimits, spawnSlot: SpawnSlot<unknown>) =>
  Layer.effect(WorkerPool, makeWorkerPool(limits, spawnSlot));
