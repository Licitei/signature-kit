import {
  Cause,
  Clock,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  FiberHandle,
  Option,
  Ref,
  Schema,
  Scope,
  ScopedCache,
  Stream,
  Tracer,
} from "effect";
import * as RpcClient from "effect/rpc/RpcClient";
import { RpcClientError } from "effect/rpc/RpcClientError";
import type { WorkerError } from "effect/workers/WorkerError";
import {
  LocalError,
  LocalServerRpcs,
  ObservabilityConfigSchema,
  PROTOCOL_VERSION,
  settleAll,
  Traced,
} from "@signature-kit/engine/rpc";
import type { Handle, WorkerInit } from "@signature-kit/engine/rpc";
import { LifecyclePublisher, type LifecycleEvent } from "./lifecycle.js";

const deadlines = {
  control: Duration.seconds(5),
  interactive: Duration.seconds(10),
  thumbnail: Duration.seconds(30),
  sign: Duration.seconds(60),
  heavy: Duration.seconds(120),
  stream: Duration.seconds(120),
};
export type OperationClass = keyof typeof deadlines;
export const LocalClientOptionsSchema = Schema.Struct({
  requestTimeout: Schema.optional(Schema.Duration),
  timeouts: Schema.optional(
    Schema.Struct({
      control: Schema.optional(Schema.Duration),
      interactive: Schema.optional(Schema.Duration),
      thumbnail: Schema.optional(Schema.Duration),
      sign: Schema.optional(Schema.Duration),
      heavy: Schema.optional(Schema.Duration),
      stream: Schema.optional(Schema.Duration),
    }),
  ),
  idleTimeoutMs: Schema.optional(Schema.Int.check(Schema.isGreaterThan(0))),
  prewarmOnIdle: Schema.optional(Schema.Boolean),
  observability: Schema.optional(ObservabilityConfigSchema),
});
export type LocalClientOptions = (typeof LocalClientOptionsSchema)["Type"];
export const rpcUnavailable = <E>(error: E | RpcClientError) =>
  Schema.is(RpcClientError)(error)
    ? new LocalError({ code: "workerUnavailable", workerReason: error.reason._tag })
    : error;

export const rpcClient = RpcClient.make(LocalServerRpcs, {
  spanPrefix: "signatureKit.rpc",
});
export type Rpc = Effect.Success<typeof rpcClient>;
const timeout = (kind: OperationClass) =>
  new LocalError({ code: "workerTimeout", workerReason: "requestDeadline", detail: kind });

export type Lane = "tools" | "signer";
type Hello = Effect.Success<ReturnType<Rpc["Hello"]>>;

type Claim = { readonly generation: number; readonly count: number };
type SignedRevision = {
  readonly generation: number;
  readonly handle: Handle;
  readonly owned: boolean;
  readonly released: boolean;
  readonly closed: boolean;
  readonly discard?: ((closed: boolean) => Effect.Effect<void>) | undefined;
};
type Discarding = { readonly generation: number; readonly done: Deferred.Deferred<void> };
type Confirmations = {
  readonly pending: number;
  readonly signed: ReadonlyArray<SignedRevision>;
  readonly discarding?: Discarding | undefined;
};
type Usage = {
  readonly calls: number;
  readonly orphans: number;
  readonly handles: ReadonlyMap<Handle, Claim>;
  readonly batches: ReadonlyMap<string, Claim>;
  readonly receipts: ReadonlyMap<string, Confirmations>;
  readonly live: ReadonlySet<number>;
};
type Retained = {
  readonly handles: ReadonlyArray<Handle>;
  readonly batches: ReadonlyArray<string>;
};
const claim = <K>(claims: ReadonlyMap<K, Claim>, keys: ReadonlyArray<K>, generation: number) => {
  const next = new Map(claims);
  for (const key of keys) next.set(key, { generation, count: (next.get(key)?.count ?? 0) + 1 });
  return next;
};
const unclaim = <K>(claims: ReadonlyMap<K, Claim>, keys: ReadonlyArray<K>) => {
  const next = new Map(claims);
  for (const key of keys) {
    const held = next.get(key);
    if (held === undefined) continue;
    if (held.count > 1) next.set(key, { ...held, count: held.count - 1 });
    else next.delete(key);
  }
  return next;
};
const without = <K>(claims: ReadonlyMap<K, Claim>, key: K) => {
  const next = new Map(claims);
  next.delete(key);
  return next;
};
const noConfirmations: Confirmations = { pending: 0, signed: [] };
const place = (
  receipts: Map<string, Confirmations>,
  group: string,
  { pending, signed, discarding }: Confirmations,
) => {
  const kept = pending > 0 ? signed : signed.filter(({ released, closed }) => !released || !closed);
  return pending > 0 || discarding !== undefined || kept.length > 0
    ? receipts.set(group, { pending, signed: kept, discarding })
    : receipts;
};
const confirmed = (
  receipts: Usage["receipts"],
  group: string,
  change: (current: Confirmations) => Confirmations,
) => {
  const next = new Map(receipts);
  next.delete(group);
  return place(next, group, change(receipts.get(group) ?? noConfirmations));
};
const everyReceipt = (
  receipts: Usage["receipts"],
  update: (current: Confirmations) => Confirmations,
) => {
  const next = new Map<string, Confirmations>();
  for (const [group, current] of receipts) place(next, group, update(current));
  return next;
};
const holds = ({ pending, signed, discarding }: Confirmations) =>
  pending > 0 || discarding !== undefined || signed.some(({ released }) => !released);
type Session = { readonly generation: number; readonly rpc: Rpc; readonly hello: Hello };
export type Binding<A> = {
  readonly handles?: ReadonlyArray<Handle> | undefined;
  readonly retain?: ((value: A) => ReadonlyArray<Handle>) | undefined;
  readonly batch?: ((value: A) => string) | undefined;
  readonly receipt?:
    | {
        readonly group: string;
        readonly handle: (value: A) => Handle;
        readonly release: (rpc: Rpc) => Effect.Effect<unknown, LocalError | RpcClientError>;
      }
    | undefined;
  readonly orphan?:
    | ((rpc: Rpc, value: A) => Effect.Effect<unknown, LocalError | RpcClientError>)
    | undefined;
  readonly rollback?: Scope.Scope | undefined;
  readonly taken?: Deferred.Deferred<void> | undefined;
};

const releaseRetained =
  <A>(retained: (value: A) => ReadonlyArray<Handle>) =>
  (rpc: Rpc, value: A) =>
    settleAll(retained(value).map((handle) => rpc.DocumentsRelease({ handle })));

const owned = (session: Session, handle: Handle) =>
  handle.startsWith(session.hello.instanceId + "/");

export const supervise = Effect.fn(function* (
  lane: Lane,
  createWorker: () => Worker,
  options: LocalClientOptions,
  init: Effect.Effect<WorkerInit>,
  open: (
    worker: Worker,
    ended: (exit: Exit.Exit<unknown, unknown>) => Effect.Effect<void>,
  ) => Effect.Effect<Rpc, WorkerError, Scope.Scope>,
) {
  const scope = yield* Effect.scope;
  const attempts = yield* Scope.fork(scope);
  const publisher = yield* LifecyclePublisher;
  const duration = (kind: OperationClass) =>
    options.timeouts?.[kind] ?? options.requestTimeout ?? deadlines[kind];
  const idle =
    lane === "tools" && options.idleTimeoutMs !== undefined
      ? Duration.millis(options.idleTimeoutMs)
      : undefined;
  const notify = (type: LifecycleEvent["type"]) => publisher.publishUnsafe({ type, worker: lane });
  const unavailable = (workerReason: LocalError["workerReason"]) =>
    new LocalError({ code: "workerUnavailable", workerReason });
  const generations = yield* Ref.make(0);
  const current = yield* Ref.make<Option.Option<Session>>(Option.none());
  const recovering = yield* Ref.make(false);
  const usage = yield* Ref.make<Usage>({
    calls: 0,
    orphans: 0,
    handles: new Map(),
    batches: new Map(),
    receipts: new Map(),
    live: new Set(),
  });
  const idler = yield* FiberHandle.make<void, never>();
  const expire = (generation: number) =>
    ScopedCache.invalidateWhen(sessions, lane, (session) => session.generation === generation);
  const retire = (generation: number, crashed: boolean) =>
    Ref.modify(usage, (state) => {
      const live = new Set(state.live);
      return [live.delete(generation), { ...state, live }];
    }).pipe(
      Effect.tap((live) =>
        Effect.andThen(
          Ref.update(
            current,
            Option.filter((session) => session.generation !== generation),
          ),
          live && crashed
            ? Effect.andThen(
                Ref.set(recovering, true),
                Effect.sync(() => notify("worker.crashed")),
              )
            : Effect.void,
        ),
      ),
    );
  const ended = (generation: number) =>
    Effect.fnUntraced(function* (exit: Exit.Exit<unknown, unknown>) {
      const crashed = Exit.isFailure(exit) && !Exit.hasInterrupts(exit);
      const live = yield* retire(generation, crashed);
      yield* endGeneration(generation);
      if (live && crashed) {
        yield* Effect.logDebug("SignatureKit worker crashed; respawning").pipe(
          Effect.annotateLogs("signatureKit.worker", lane),
        );
        yield* expire(generation).pipe(Effect.forkIn(scope));
      }
      notify("worker.disposed");
    });
  const withoutGeneration = (
    { calls, orphans, handles, batches, receipts, live }: Usage,
    generation: number,
  ): Usage => ({
    calls,
    orphans,
    handles: new Map([...handles].filter(([, held]) => held.generation !== generation)),
    batches: new Map([...batches].filter(([, held]) => held.generation !== generation)),
    receipts: everyReceipt(receipts, ({ pending, signed, discarding }) => ({
      pending,
      signed: signed.filter((revision) => revision.generation !== generation),
      discarding: discarding?.generation === generation ? undefined : discarding,
    })),
    live: new Set([...live].filter((entry) => entry !== generation)),
  });
  const endGeneration = (generation: number) =>
    Ref.modify(usage, (state) => [
      [...state.receipts.values()].flatMap(({ discarding }) =>
        discarding?.generation === generation ? [discarding.done] : [],
      ),
      withoutGeneration(state, generation),
    ]).pipe(
      Effect.flatMap((ended) =>
        Effect.forEach(ended, (done) => Deferred.succeed(done, undefined), { discard: true }),
      ),
    );
  const spawn = Effect.yieldNow.pipe(
    Effect.andThen(
      Effect.acquireRelease(
        Effect.try({
          try: () => {
            notify("worker.starting");
            const worker = createWorker();
            worker.addEventListener("messageerror", () =>
              worker.dispatchEvent(new ErrorEvent("error", { message: "messageerror" })),
            );
            return worker;
          },
          catch: () => unavailable("WorkerSpawnError"),
        }),
        (worker) => Effect.sync(() => worker.terminate()),
      ),
    ),
  );
  const sessions: ScopedCache.ScopedCache<Lane, Session, LocalError> = yield* ScopedCache.makeWith({
    capacity: 1,
    timeToLive: (exit) => (Exit.isSuccess(exit) ? Duration.infinity : Duration.zero),
    lookup: (_lane: Lane) =>
      Effect.gen(function* () {
        const generation = yield* Ref.updateAndGet(generations, (count) => count + 1);
        yield* Ref.update(usage, (state) => ({
          ...state,
          live: new Set(state.live).add(generation),
        }));
        const owner = yield* Scope.fork(yield* Effect.scope);
        const session = yield* Effect.gen(function* () {
          const rpc = yield* open(yield* spawn, ended(generation)).pipe(
            Effect.mapError(({ reason }) => unavailable(reason._tag)),
          );
          const hello = yield* rpc.Hello({ version: PROTOCOL_VERSION, init: yield* init }).pipe(
            Effect.mapError(rpcUnavailable),
            Effect.timeoutOrElse({
              duration: duration("control"),
              orElse: () => Effect.fail(timeout("control")),
            }),
          );
          if (hello.version !== PROTOCOL_VERSION)
            return yield* new LocalError({ code: "protocolMismatch" });
          return { generation, rpc, hello };
        }).pipe(
          Scope.provide(owner),
          Effect.onError((cause) =>
            Scope.close(owner, Exit.failCause(cause)).pipe(
              Effect.andThen(endGeneration(generation)),
            ),
          ),
          Traced.withSpan("signatureKit.worker.start", {
            attributes: { "signatureKit.worker": lane },
          }),
        );
        yield* Ref.set(current, Option.some(session));
        if (yield* Ref.getAndSet(recovering, false)) notify("worker.respawned");
        notify("worker.ready");
        return session;
      }),
  });
  const stop = ({ generation }: Session, crashed: boolean) =>
    Effect.flatMap(retire(generation, crashed), (live) =>
      live ? expire(generation) : Effect.void,
    ).pipe(Effect.asVoid, Effect.uninterruptible);
  const kill = (session: Session) => stop(session, true);
  const probe = Ref.get(current).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.void,
        onSome: (session) =>
          session.rpc.Hello({ version: PROTOCOL_VERSION }).pipe(
            Effect.timeout(duration("control")),
            Effect.catch(() =>
              Ref.get(usage).pipe(
                Effect.flatMap(({ calls, orphans }) =>
                  calls === orphans ? kill(session) : Effect.void,
                ),
              ),
            ),
            Effect.ignore,
          ),
      }),
    ),
    Effect.forkIn(scope),
    Effect.asVoid,
  );
  const unused = ({ calls, handles, batches, receipts }: Usage) =>
    calls === 0 && handles.size === 0 && batches.size === 0 && ![...receipts.values()].some(holds);
  const evict = Ref.get(current).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.void,
        onSome: (session) =>
          Ref.get(usage).pipe(
            Effect.flatMap((state) => (unused(state) ? stop(session, false) : Effect.void)),
          ),
      }),
    ),
    Effect.asVoid,
    Effect.uninterruptible,
  );
  const settle = (state: Usage) =>
    idle !== undefined && unused(state)
      ? FiberHandle.run(idler, Effect.andThen(Effect.sleep(idle), evict), {
          onlyIfMissing: true,
        }).pipe(Effect.asVoid)
      : Effect.void;
  const enter = Ref.update(usage, (state) => ({ ...state, calls: state.calls + 1 })).pipe(
    Effect.andThen(FiberHandle.clear(idler)),
  );
  const leave = (exit: Exit.Exit<unknown, unknown>) =>
    Ref.updateAndGet(usage, (state) => ({ ...state, calls: state.calls - 1 })).pipe(
      Effect.tap((state) =>
        lane === "tools" && state.calls === 0 && Exit.hasInterrupts(exit) ? probe : Effect.void,
      ),
      Effect.flatMap(settle),
    );
  const live = Effect.fnUntraced(function* (): Effect.fn.Return<Session, LocalError> {
    for (;;) {
      const session = yield* ScopedCache.get(sessions, lane);
      const state = yield* Ref.get(current);
      if (Option.exists(state, ({ generation }) => generation === session.generation))
        return session;
      yield* expire(session.generation);
    }
  });
  const use = <A, E>(request: (session: Session) => Effect.Effect<A, E>) =>
    Effect.acquireUseRelease(
      enter,
      () => Effect.flatMap(live(), request),
      (_, exit) => leave(exit),
    ).pipe(Traced.withSanitizedSpans);
  const change = (update: (state: Usage) => Usage) =>
    Ref.updateAndGet(usage, update).pipe(Effect.flatMap(settle));
  const retain = <A>(
    session: Session,
    binding: Binding<A>,
    value: A,
  ): Effect.Effect<Retained, LocalError> =>
    binding.retain === undefined && binding.receipt === undefined && binding.batch === undefined
      ? Effect.succeed({ handles: [], batches: [] })
      : Ref.modify(usage, (state): [Retained | undefined, Usage] => {
          const { generation } = session;
          if (!state.live.has(generation)) return [undefined, state];
          const handles = [...new Set(binding.retain?.(value))];
          const batches = binding.batch === undefined ? [] : [binding.batch(value)];
          const receipt = binding.receipt;
          const handle = receipt?.handle(value);
          return [
            { handles, batches },
            {
              ...state,
              handles: claim(state.handles, handles, generation),
              batches: claim(state.batches, batches, generation),
              receipts:
                receipt === undefined || handle === undefined
                  ? state.receipts
                  : confirmed(state.receipts, receipt.group, (current) =>
                      current.signed.some((revision) => revision.handle === handle)
                        ? current
                        : {
                            ...current,
                            signed: [
                              ...current.signed,
                              { generation, handle, owned: false, released: false, closed: false },
                            ],
                          },
                    ),
            },
          ];
        }).pipe(
          Effect.filterOrFail(
            (retained): retained is Retained => retained !== undefined,
            () => unavailable("WorkerReceiveError"),
          ),
        );
  const relinquish = ({ handles, batches }: Retained) =>
    change((state) => ({
      ...state,
      handles: unclaim(state.handles, handles),
      batches: unclaim(state.batches, batches),
    }));
  const begin = Effect.fnUntraced(function* (
    group: string,
    kind: OperationClass,
    restore: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>,
  ) {
    const started = yield* Clock.currentTimeMillis;
    for (;;) {
      const elapsed = Duration.millis((yield* Clock.currentTimeMillis) - started);
      const remaining = Duration.subtract(duration(kind), elapsed);
      const discarding = yield* Ref.modify(usage, (state) => {
        const active = state.receipts.get(group)?.discarding;
        return [
          active,
          active === undefined
            ? {
                ...state,
                receipts: confirmed(state.receipts, group, (current) => ({
                  ...current,
                  pending: current.pending + 1,
                })),
              }
            : state,
        ];
      });
      if (discarding === undefined) return remaining;
      yield* restore(
        Deferred.await(discarding.done).pipe(
          Effect.timeoutOrElse({
            duration: remaining,
            orElse: () => Effect.fail(timeout(kind)),
          }),
        ),
      );
    }
  });
  const conclude = Effect.fnUntraced(function* (
    group: string,
    handle?: Handle,
    discard?: SignedRevision["discard"],
  ) {
    const done = yield* Deferred.make<void>();
    const unowned = yield* Ref.modify(usage, (state) => {
      const current = state.receipts.get(group) ?? noConfirmations;
      const pending = current.pending - 1;
      const signed = current.signed.map((revision) =>
        revision.handle !== handle
          ? revision
          : discard === undefined
            ? { ...revision, owned: true }
            : { ...revision, discard },
      );
      const ready = pending > 0 ? [] : signed.filter(({ owned }) => !owned);
      return [
        ready,
        {
          ...state,
          receipts: confirmed(state.receipts, group, () => ({
            pending,
            signed: signed.filter((revision) => !ready.includes(revision)),
            discarding:
              ready[0] === undefined ? undefined : { generation: ready[0].generation, done },
          })),
        },
      ];
    });
    yield* Effect.forEach(
      unowned,
      ({ closed, discard }) => Effect.exit(discard?.(closed) ?? Effect.void),
      { discard: true },
    ).pipe(
      Effect.ensuring(
        change((state) =>
          state.receipts.get(group)?.discarding?.done === done
            ? {
                ...state,
                receipts: confirmed(state.receipts, group, (current) => ({
                  ...current,
                  discarding: undefined,
                })),
              }
            : state,
        ),
      ),
      Effect.ensuring(Deferred.succeed(done, undefined)),
    );
  }, Effect.uninterruptible);
  const stale = (session: Session, handles: ReadonlyArray<Handle> = []) =>
    handles.some((handle) => !owned(session, handle));
  const call = <A, E>(
    kind: OperationClass,
    request: (rpc: Rpc) => Effect.Effect<A, E | RpcClientError>,
    binding: Binding<A> = {},
  ) => {
    const attempt = (limit: Duration.Duration) =>
      use((session) =>
        (stale(session, binding.handles)
          ? Effect.fail(new LocalError({ code: "staleHandle" }))
          : request(session.rpc).pipe(
              Effect.mapError(rpcUnavailable),
              Effect.catchCauseIf(Cause.hasInterruptsOnly, () =>
                Effect.fail(unavailable("WorkerReceiveError")),
              ),
              Effect.timeoutOrElse({
                duration: limit,
                orElse: () => Effect.fail(timeout(kind)),
              }),
              Effect.flatMap((value) =>
                Effect.map(retain(session, binding, value), (retained) => ({
                  session,
                  value,
                  retained,
                })),
              ),
            )
        ).pipe(
          Effect.tapError((error) =>
            Schema.is(LocalError)(error) && error.code === "workerTimeout" && kind !== "thumbnail"
              ? kill(session)
              : Effect.void,
          ),
        ),
      );
    const orphan =
      binding.orphan ??
      (binding.retain === undefined ? undefined : releaseRetained(binding.retain));
    if (orphan === undefined) return Effect.map(attempt(duration(kind)), ({ value }) => value);
    const bounded = (
      session: Session,
      effect: Effect.Effect<unknown, LocalError | RpcClientError>,
    ) =>
      effect.pipe(
        Effect.timeoutOrElse({
          duration: duration("control"),
          orElse: () => kill(session),
        }),
        Effect.exit,
        Effect.asVoid,
      );
    const cleanup = (session: Session, value: A) => bounded(session, orphan(session.rpc, value));
    const { receipt, rollback, taken } = binding;
    const undo = ({ session, value, retained }: Effect.Success<ReturnType<typeof attempt>>) =>
      Effect.acquireUseRelease(
        enter,
        () =>
          receipt === undefined
            ? cleanup(session, value).pipe(Effect.ensuring(relinquish(retained)))
            : conclude(receipt.group, receipt.handle(value), (closed) =>
                (closed ? Effect.void : bounded(session, receipt.release(session.rpc))).pipe(
                  Effect.andThen(cleanup(session, value)),
                ),
              ),
        (_, exit) => leave(exit),
      );
    return Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const limit =
          receipt === undefined ? duration(kind) : yield* begin(receipt.group, kind, restore);
        const fiber = yield* Effect.forkIn(Effect.interruptible(attempt(limit)), attempts);
        const exit = yield* Effect.exit(restore(Fiber.join(fiber)));
        if (Exit.isSuccess(exit)) {
          const outcome = exit.value;
          const { value } = outcome;
          const commitNow =
            receipt === undefined ? Effect.void : conclude(receipt.group, receipt.handle(value));
          const commit =
            taken === undefined
              ? yield* Effect.as(commitNow, undefined)
              : yield* Deferred.await(taken).pipe(
                  Effect.andThen(commitNow),
                  Effect.forkIn(attempts),
                );
          if (rollback !== undefined)
            yield* Scope.addFinalizer(
              rollback,
              (commit === undefined ? Effect.void : Fiber.interrupt(commit)).pipe(
                Effect.andThen(undo(outcome)),
              ),
            );
          return value;
        }
        const pending = fiber.pollUnsafe() === undefined;
        const orphaned = (delta: number) =>
          pending
            ? Ref.update(usage, (state) => ({ ...state, orphans: state.orphans + delta }))
            : Effect.void;
        yield* orphaned(1);
        if (pending && lane === "tools") yield* probe;
        yield* Fiber.await(fiber).pipe(
          Effect.tap(() => orphaned(-1)),
          Effect.flatMap((late) =>
            Exit.isSuccess(late)
              ? undo(late.value)
              : receipt === undefined
                ? Effect.void
                : conclude(receipt.group),
          ),
          Effect.forkIn(attempts),
        );
        return yield* Effect.failCause(exit.cause);
      }),
    );
  };
  const stream = <A>(
    request: (rpc: Rpc) => Stream.Stream<A, LocalError | RpcClientError>,
    handles?: ReadonlyArray<Handle>,
  ) =>
    Stream.unwrap(
      Effect.gen(function* () {
        yield* Effect.acquireRelease(enter, (_, exit) => leave(exit));
        const session = yield* live();
        if (stale(session, handles)) return yield* new LocalError({ code: "staleHandle" });
        const tracer = Traced.sanitizingTracer(yield* Effect.tracer);
        return request(session.rpc).pipe(
          Stream.provideService(Tracer.Tracer, tracer),
          Stream.mapError(rpcUnavailable),
          Stream.catchCauseIf(Cause.hasInterruptsOnly, () =>
            Stream.fail(unavailable("WorkerReceiveError")),
          ),
          Stream.timeoutOrElse({
            duration: duration("stream"),
            orElse: () => Stream.fail(timeout("stream")),
          }),
          Stream.tapError((error) => (error.code === "workerTimeout" ? probe : Effect.void)),
        );
      }),
    );
  const connect = use((session) => Effect.succeed(session.hello));
  const forget = (handle: Handle) =>
    change((state) => ({
      ...state,
      handles: without(state.handles, handle),
      receipts: everyReceipt(state.receipts, (current) => ({
        ...current,
        signed: current.signed.map((revision) =>
          revision.handle === handle ? { ...revision, released: true } : revision,
        ),
      })),
    }));
  const forgetBatch = (batchId: string) =>
    change((state) => ({ ...state, batches: without(state.batches, batchId) }));
  const closeReceipt = (group: string) =>
    change((state) => ({
      ...state,
      receipts: confirmed(state.receipts, group, (current) => ({
        ...current,
        signed: current.signed.map((revision) => ({ ...revision, closed: true })),
      })),
    }));
  const owns = (handle: Handle) =>
    Effect.map(
      Ref.get(current),
      Option.exists((session) => owned(session, handle)),
    );
  return { call, stream, connect, owns, forget, forgetBatch, closeReceipt };
});

export type WorkerSession = Effect.Success<ReturnType<typeof supervise>>;
