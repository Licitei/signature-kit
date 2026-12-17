import {
  Cause,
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
  Traced,
} from "@signature-kit/engine/rpc";
import type { Handle, WorkerInit } from "@signature-kit/engine/rpc";
import { currentPublisher, type LifecycleEvent } from "./lifecycle.js";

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
export const clientScope: unique symbol = Symbol.for("@signature-kit/browser/LocalClient.scope");
const timeout = (kind: OperationClass) =>
  new LocalError({ code: "workerTimeout", workerReason: "requestDeadline", detail: kind });

export type Lane = "tools" | "signer";
type Hello = Effect.Success<ReturnType<Rpc["Hello"]>>;

type Receipt = { readonly generation: number; readonly group: string; readonly handle: Handle };
type Usage = {
  readonly calls: number;
  readonly orphans: number;
  readonly handles: ReadonlyMap<Handle, number>;
  readonly batches: ReadonlyMap<string, number>;
  readonly receipts: ReadonlyArray<Receipt>;
  readonly live: ReadonlySet<number>;
};
type Retained = {
  readonly handles: ReadonlyArray<Handle>;
  readonly batch?: string | undefined;
  readonly receipt?: Receipt | undefined;
};
type Session = { readonly generation: number; readonly rpc: Rpc; readonly hello: Hello };
export type Binding<A> = {
  readonly handles?: ReadonlyArray<Handle> | undefined;
  readonly retain?: ((value: A) => ReadonlyArray<Handle>) | undefined;
  readonly batch?: ((value: A) => string) | undefined;
  readonly receipt?:
    | ((value: A) => { readonly group: string; readonly handle: Handle })
    | undefined;
  readonly orphan?:
    | ((rpc: Rpc, value: A) => Effect.Effect<unknown, LocalError | RpcClientError>)
    | undefined;
  readonly rollback?: Scope.Scope | undefined;
};

const releaseRetained =
  <A>(retained: (value: A) => ReadonlyArray<Handle>) =>
  (rpc: Rpc, value: A) =>
    Effect.forEach(retained(value), (handle) => rpc.DocumentsRelease({ handle }), {
      discard: true,
    });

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
  const publisher = yield* currentPublisher;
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
    receipts: [],
    live: new Set(),
  });
  const idler = yield* FiberHandle.make<void, never>();
  const expire = (generation: number) =>
    ScopedCache.invalidateWhen(sessions, lane, (session) => session.generation === generation);
  const ended = (generation: number) =>
    Effect.fnUntraced(function* (exit: Exit.Exit<unknown, unknown>) {
      yield* Ref.update(
        current,
        Option.filter((session) => session.generation !== generation),
      );
      yield* Ref.update(usage, (state): Usage => withoutGeneration(state, generation));
      if (Exit.isFailure(exit) && !Exit.hasInterrupts(exit)) {
        yield* Ref.set(recovering, true);
        notify("worker.crashed");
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
    handles: new Map([...handles].filter(([, owner]) => owner !== generation)),
    batches: new Map([...batches].filter(([, owner]) => owner !== generation)),
    receipts: receipts.filter((receipt) => receipt.generation !== generation),
    live: new Set([...live].filter((entry) => entry !== generation)),
  });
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
              Effect.andThen(Ref.update(usage, (state) => withoutGeneration(state, generation))),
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
  const kill = (session: Session) =>
    expire(session.generation).pipe(
      Effect.flatMap((killed) =>
        killed
          ? Ref.set(recovering, true).pipe(
              Effect.andThen(Effect.sync(() => notify("worker.crashed"))),
            )
          : Effect.void,
      ),
    );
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
  const unused = ({ calls, handles, batches }: Usage) =>
    calls === 0 && handles.size === 0 && batches.size === 0;
  const evict = Ref.get(current).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.void,
        onSome: (session) =>
          Ref.get(usage).pipe(
            Effect.flatMap((state) => (unused(state) ? expire(session.generation) : Effect.void)),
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
  const retain = <A>(
    session: Session,
    binding: Binding<A>,
    value: A,
  ): Effect.Effect<Retained, LocalError> =>
    idle === undefined ||
    (binding.retain === undefined && binding.receipt === undefined && binding.batch === undefined)
      ? Effect.succeed<Retained>({ handles: [] })
      : Ref.modify(usage, (state): [Retained | undefined, Usage] => {
          if (!state.live.has(session.generation)) return [undefined, state];
          const receipt = binding.receipt?.(value);
          if (
            receipt !== undefined &&
            state.receipts.some(
              ({ group, handle }) => group === receipt.group && handle === receipt.handle,
            )
          )
            return [{ handles: [] }, state];
          const kept = [
            ...(binding.retain?.(value) ?? []),
            ...(receipt === undefined ? [] : [receipt.handle]),
          ].filter((handle) => !state.handles.has(handle));
          const added =
            receipt === undefined ? undefined : { generation: session.generation, ...receipt };
          const batch = binding.batch?.(value);
          return [
            { handles: kept, batch, receipt: added },
            {
              ...state,
              batches:
                batch === undefined
                  ? state.batches
                  : new Map(state.batches).set(batch, session.generation),
              handles: new Map([
                ...state.handles,
                ...kept.map((handle) => [handle, session.generation] as const),
              ]),
              receipts: added === undefined ? state.receipts : [...state.receipts, added],
            },
          ];
        }).pipe(
          Effect.filterOrFail(
            (retained): retained is Retained => retained !== undefined,
            () => unavailable("WorkerReceiveError"),
          ),
        );
  const unretain = ({ handles, batch, receipt }: Retained) =>
    Ref.updateAndGet(usage, (state): Usage => {
      const kept = new Map(state.handles);
      for (const handle of handles) kept.delete(handle);
      const batches = new Map(state.batches);
      if (batch !== undefined) batches.delete(batch);
      return {
        ...state,
        handles: kept,
        batches,
        receipts: state.receipts.filter((entry) => entry !== receipt),
      };
    }).pipe(Effect.flatMap(settle));
  const stale = (session: Session, handles: ReadonlyArray<Handle> = []) =>
    handles.some((handle) => !owned(session, handle));
  const call = <A, E>(
    kind: OperationClass,
    request: (rpc: Rpc) => Effect.Effect<A, E | RpcClientError>,
    binding: Binding<A> = {},
  ) => {
    const attempt = use((session) =>
      (stale(session, binding.handles)
        ? Effect.fail(new LocalError({ code: "staleHandle" }))
        : request(session.rpc).pipe(
            Effect.mapError(rpcUnavailable),
            Effect.catchCauseIf(Cause.hasInterruptsOnly, () =>
              Effect.fail(unavailable("WorkerReceiveError")),
            ),
            Effect.timeoutOrElse({
              duration: duration(kind),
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
    if (orphan === undefined) return Effect.map(attempt, ({ value }) => value);
    const cleanup = (session: Session, value: A) =>
      orphan(session.rpc, value).pipe(
        Effect.timeoutOrElse({
          duration: duration("control"),
          orElse: () => kill(session),
        }),
        Effect.ignore,
      );
    return Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const fiber = yield* Effect.forkIn(Effect.interruptible(attempt), scope);
        const exit = yield* Effect.exit(restore(Fiber.join(fiber)));
        if (Exit.isSuccess(exit)) {
          const { session, value, retained } = exit.value;
          if (binding.rollback !== undefined)
            yield* Scope.addFinalizer(
              binding.rollback,
              cleanup(session, value).pipe(Effect.ensuring(unretain(retained))),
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
              ? cleanup(late.value.session, late.value.value).pipe(
                  Effect.ensuring(unretain(late.value.retained)),
                )
              : Effect.void,
          ),
          Effect.forkIn(scope),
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
    Ref.modify(usage, (state): [boolean, Usage] => {
      if (!state.handles.has(handle)) return [false, state];
      const handles = new Map(state.handles);
      handles.delete(handle);
      return [true, { ...state, handles }];
    }).pipe(
      Effect.flatMap((removed) => (removed ? Effect.flatMap(Ref.get(usage), settle) : Effect.void)),
    );
  const forgetBatch = (batchId: string) =>
    Ref.modify(usage, (state): [boolean, Usage] => {
      if (!state.batches.has(batchId)) return [false, state];
      const batches = new Map(state.batches);
      batches.delete(batchId);
      return [true, { ...state, batches }];
    }).pipe(
      Effect.flatMap((removed) => (removed ? Effect.flatMap(Ref.get(usage), settle) : Effect.void)),
    );
  const owns = (handle: Handle) =>
    Effect.map(
      Ref.get(current),
      Option.exists((session) => owned(session, handle)),
    );
  return { call, stream, connect, owns, forget, forgetBatch };
});

export type WorkerSession = Effect.Success<ReturnType<typeof supervise>>;
