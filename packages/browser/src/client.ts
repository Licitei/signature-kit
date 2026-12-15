import { fontKey, RegisterFonts, type RegisteredFont } from "./font-rpc.js";
import { BROWSER_VERSION } from "./version.js";
import { currentPublisher, type LifecycleEvent } from "./lifecycle.js";
export {
  Lifecycle,
  lifecycleLayer,
  type LifecycleEvent,
  type LifecycleService,
} from "./lifecycle.js";
import * as BrowserWorker from "@effect/platform-browser/BrowserWorker";
import {
  Cause,
  Context,
  Deferred,
  Duration,
  Effect,
  Exit,
  FiberHandle,
  Layer,
  MutableRef,
  Option,
  Redacted,
  Ref,
  Schema,
  SchemaIssue,
  Scope,
  ScopedCache,
  Semaphore,
  Stream,
  Tracer,
} from "effect";
import * as RpcClient from "effect/rpc/RpcClient";
import * as EffectWorker from "effect/workers/Worker";
import { WorkerError, WorkerSpawnError } from "effect/workers/WorkerError";
import { RpcClientError } from "effect/rpc/RpcClientError";
import {
  makeObserver,
  Traced,
  ObservabilityConfigSchema,
  currentEvents,
  signFailed,
  a1Failed,
  classifyUnsupportedFeature,
  toByteBucket,
  toPageBucket,
  DocumentOpenOptionsSchema,
  batchSigningOptions,
  checkAppearanceClaims,
  needsStampRenderer,
  isDedicatedBuffer,
  LocalError,
  LocalRpcs,
  makeWithA1,
  makeFitPdf,
  PdfComposeDocumentInputSchema,
  PROTOCOL_VERSION,
} from "@signature-kit/engine/rpc";
import type {
  A1OpenInput,
  WorkerInit,
  A1SessionBinding,
  DocumentOpenOptions,
  DocumentsExportZipOptions,
  BatchEvent,
  BatchItemIds,
  BatchPrepareInput,
  BatchSelection,
  BatchSnapshot,
  ComparisonReport,
  A1SessionInfo,
  Handle,
  InstanceId,
  PdfInspection,
  PdfFindTextInput,
  PdfSearchPage,
  PdfNewSignatureFields,
  PdfFitOptions,
  PdfOptimizeInput,
  PdfOptimizeResult,
  PdfSplitInput,
  PdfSplitResult,
  PdfTransformInput,
  PdfTransformResult,
  PdfPageBitmap,
  PdfRenderInput,
  ToolMethod,
  PdfReadPageInput,
  PdfReadPageResult,
  PdfMergeInput,
  PdfRedactInput,
  PdfRedactResult,
  PdfSanitizeInput,
  PdfSanitizeResult,
  PdfDecryptInput,
  PdfOptimizeToTargetInput,
  PdfOptimizeToTargetResult,
  PdfPreparation,
  WorkerPrepareOptions,
  A1Details,
  PdfComposeDocumentInput,
  PdfRubricFields,
  ValidationReportPdfOptions,
  ParsersService,
  ParsersError,
  ExtractTextOptions,
  ExtractedText,
  PdfReceipt,
  PdfSignatureFields,
  PlacementContext,
  PdfVerificationReport,
  PdfValidationData,
  PdfVerifyOptions,
  PreparationId,
  RevisionRef,
  StampFacts,
  ValidationError,
  ValidationOptions,
  ValidationReport,
  ZipExportEntry,
} from "@signature-kit/engine/rpc";

type ParserMethods = {
  readonly [K in keyof ParsersService]: (
    ...args: Parameters<ParsersService[K]>
  ) => Effect.Effect<Effect.Success<ReturnType<ParsersService[K]>>, LocalError | ParsersError>;
};

export class LocalClient extends Context.Service<
  LocalClient,
  ParserMethods & {
    readonly extractText: (
      bytes: Uint8Array,
      options?: ExtractTextOptions,
    ) => Effect.Effect<ExtractedText, LocalError | ParsersError>;
    readonly a1Details: (session: A1SessionBinding) => Effect.Effect<A1Details, LocalError>;
    readonly registerFonts: (fonts: readonly RegisteredFont[]) => Effect.Effect<void, LocalError>;
    readonly composeDocument: (
      input: PdfComposeDocumentInput,
    ) => Effect.Effect<RevisionRef, LocalError>;
    readonly validationReportPdf: (
      report: ValidationReport,
      options: ValidationReportPdfOptions,
    ) => Effect.Effect<Uint8Array<ArrayBuffer>, LocalError | ValidationError>;
    readonly addPdfRubricFields: (
      revision: RevisionRef,
      fields: PdfRubricFields,
    ) => Effect.Effect<RevisionRef, LocalError>;
    readonly instanceId: Effect.Effect<InstanceId, LocalError>;
    readonly capabilities: Effect.Effect<ReadonlyArray<ToolMethod>, LocalError>;
    readonly offscreenCanvas: Effect.Effect<boolean, LocalError>;
    readonly onlineValidation: Effect.Effect<boolean, LocalError>;
    readonly findText: (input: PdfFindTextInput) => Stream.Stream<PdfSearchPage, LocalError>;
    readonly thumbnail: (input: PdfRenderInput) => Effect.Effect<PdfPageBitmap, LocalError>;
    readonly readPage: (input: PdfReadPageInput) => Effect.Effect<PdfReadPageResult, LocalError>;
    readonly mergePdfs: (
      sources: PdfMergeInput["sources"],
      options?: PdfMergeInput["options"],
    ) => Effect.Effect<RevisionRef, LocalError>;
    readonly redactPdf: (
      revision: RevisionRef,
      request: PdfRedactInput["request"],
    ) => Effect.Effect<PdfRedactResult, LocalError>;
    readonly sanitizePdf: (
      revision: RevisionRef,
      options?: PdfSanitizeInput["options"],
    ) => Effect.Effect<PdfSanitizeResult, LocalError>;
    readonly decryptPdf: (
      revision: RevisionRef,
      password: PdfDecryptInput["password"],
    ) => Effect.Effect<RevisionRef, LocalError>;
    readonly optimizePdfToTarget: (
      revision: RevisionRef,
      targetMaxBytes: number,
      options?: PdfOptimizeToTargetInput["options"],
    ) => Effect.Effect<PdfOptimizeToTargetResult, LocalError>;
    readonly prewarm: () => Effect.Effect<void, LocalError>;
    readonly openDocument: (
      bytes: Uint8Array | Blob,
      options?: DocumentOpenOptions,
    ) => Effect.Effect<RevisionRef, LocalError>;
    readonly documentDigest: (revision: RevisionRef) => Effect.Effect<string, LocalError>;
    readonly exportDocument: (handle: Handle) => Effect.Effect<Uint8Array<ArrayBuffer>, LocalError>;
    readonly exportZip: (
      entries: ReadonlyArray<ZipExportEntry>,
      options?: DocumentsExportZipOptions,
    ) => Effect.Effect<Uint8Array<ArrayBuffer>, LocalError>;
    readonly withA1: ReturnType<typeof makeWithA1<never>>;
    readonly fitPdf: (
      source: Uint8Array,
      settings: PdfFitOptions,
    ) => Effect.Effect<
      {
        readonly achieved: boolean;
        readonly parts: ReadonlyArray<{
          readonly bytes: Uint8Array<ArrayBuffer>;
          readonly overBudget: boolean;
        }>;
      },
      LocalError
    >;
    readonly releaseDocument: (handle: Handle) => Effect.Effect<void, LocalError>;

    readonly inspectPdf: (handle: Handle) => Effect.Effect<PdfInspection, LocalError>;
    readonly optimizePdf: (
      revision: RevisionRef,
      options?: PdfOptimizeInput["options"],
    ) => Effect.Effect<PdfOptimizeResult, LocalError>;
    readonly transformPdf: (
      revision: RevisionRef,
      steps: PdfTransformInput["steps"],
      options?: PdfTransformInput["options"],
    ) => Effect.Effect<PdfTransformResult, LocalError>;
    readonly splitPdf: (
      revision: RevisionRef,
      plan: PdfSplitInput["plan"],
      options?: PdfSplitInput["options"],
    ) => Effect.Effect<PdfSplitResult, LocalError>;
    readonly renderPage: (input: PdfRenderInput) => Effect.Effect<PdfPageBitmap, LocalError>;
    readonly readA1: (input: A1OpenInput) => Effect.Effect<A1Details, LocalError>;
    readonly openA1: (input: A1OpenInput) => Effect.Effect<A1SessionInfo, LocalError>;
    readonly closeA1: (generation?: number) => Effect.Effect<void, LocalError>;
    readonly pdfSignatureFields: (
      revision: RevisionRef,
    ) => Effect.Effect<PdfSignatureFields, LocalError>;
    readonly pdfStampFacts: (session: A1SessionBinding) => Effect.Effect<StampFacts, LocalError>;
    readonly addPdfSignatureFields: (
      revision: RevisionRef,
      fields: PdfNewSignatureFields,
    ) => Effect.Effect<RevisionRef, LocalError>;
    readonly pdfPlacementContext: (
      revision: RevisionRef,
      pageIndexes?: ReadonlyArray<number>,
    ) => Effect.Effect<PlacementContext, LocalError>;
    readonly addPdfValidationData: (
      revision: RevisionRef,
      evidence: PdfValidationData,
    ) => Effect.Effect<RevisionRef, LocalError>;
    readonly preparePdfDocumentTimestamp: (
      revision: RevisionRef,
    ) => Effect.Effect<Uint8Array<ArrayBuffer>, LocalError>;
    readonly addPdfDocumentTimestamp: (
      revision: RevisionRef,
      token: Uint8Array,
    ) => Effect.Effect<RevisionRef, LocalError>;
    readonly comparePdf: (
      sent: RevisionRef,
      returned: RevisionRef,
      options?: PdfVerifyOptions,
    ) => Effect.Effect<ComparisonReport, LocalError>;
    readonly preparePdf: (
      revision: RevisionRef,
      options: WorkerPrepareOptions,
    ) => Effect.Effect<PdfPreparation, LocalError>;
    readonly confirmPdf: (preparationId: PreparationId) => Effect.Effect<PdfReceipt, LocalError>;
    readonly releasePdf: (preparationId: PreparationId) => Effect.Effect<void, LocalError>;
    readonly prepareBatch: (input: BatchPrepareInput) => Effect.Effect<BatchSnapshot, LocalError>;
    readonly confirmBatch: (
      batchId: string,
      selection: BatchSelection,
    ) => Effect.Effect<BatchSnapshot, LocalError>;
    readonly cancelBatch: (batchId: string) => Effect.Effect<BatchSnapshot, LocalError>;
    readonly retryBatch: (
      batchId: string,
      itemIds: BatchItemIds,
    ) => Effect.Effect<BatchSnapshot, LocalError>;
    readonly batchSnapshot: (batchId: string) => Effect.Effect<BatchSnapshot, LocalError>;
    readonly batchEvents: (batchId: string) => Stream.Stream<BatchEvent, LocalError>;
    readonly releaseBatch: (batchId: string) => Effect.Effect<BatchSnapshot, LocalError>;
    readonly verifyPdf: (
      revision: RevisionRef,
      options?: PdfVerifyOptions,
    ) => Effect.Effect<PdfVerificationReport, LocalError>;
    readonly validatePdf: (
      revision: RevisionRef,
      options: ValidationOptions,
    ) => Effect.Effect<ValidationReport, LocalError | ValidationError>;
  }
>()("@signature-kit/browser/LocalClient") {}

const deadlines = {
  control: Duration.seconds(5),
  interactive: Duration.seconds(10),
  thumbnail: Duration.seconds(30),
  sign: Duration.seconds(60),
  heavy: Duration.seconds(120),
  stream: Duration.seconds(120),
};
type OperationClass = keyof typeof deadlines;
const LocalClientOptionsSchema = Schema.Struct({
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
export type WorkerFactories = {
  readonly createSignerWorker: () => Worker;
  readonly createToolsWorker: () => Worker;
};

const rpcUnavailable = <E>(error: E | RpcClientError) =>
  Schema.is(RpcClientError)(error)
    ? new LocalError({ code: "workerUnavailable", workerReason: error.reason._tag })
    : error;

const isBlob = Schema.is(Schema.instanceOf(Blob));
const transferBytes = (bytes: Uint8Array) =>
  isDedicatedBuffer(bytes) ? bytes : new Uint8Array(bytes);
const transferA1 = (input: A1OpenInput): A1OpenInput => ({
  ...input,
  pfx: Redacted.make(transferBytes(Redacted.value(input.pfx))),
});
const rpcClient = RpcClient.make(LocalRpcs.add(RegisterFonts), {
  spanPrefix: "signatureKit.rpc",
});
type Rpc = Effect.Success<typeof rpcClient>;
const timeout = (kind: OperationClass) =>
  new LocalError({ code: "workerTimeout", workerReason: "requestDeadline", detail: kind });

type Lane = "tools" | "signer";
type Hello = Effect.Success<ReturnType<Rpc["Hello"]>>;

type Usage = { readonly calls: number; readonly handles: ReadonlySet<Handle> };
type Session = { readonly generation: number; readonly rpc: Rpc; readonly hello: Hello };
type Binding<A> = {
  readonly handles?: ReadonlyArray<Handle> | undefined;
  readonly retain?: ((value: A) => ReadonlyArray<Handle>) | undefined;
};

const owned = (session: Session, handle: Handle) =>
  handle.startsWith(session.hello.instanceId + "/");

const supervise = Effect.fn(function* (
  lane: Lane,
  createWorker: () => Worker,
  options: LocalClientOptions,
  init: Effect.Effect<WorkerInit>,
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
  const usage = yield* Ref.make<Usage>({ calls: 0, handles: new Set() });
  const idler = yield* FiberHandle.make<void, never>();
  const expire = (generation: number) =>
    ScopedCache.invalidateWhen(sessions, lane, (session) => session.generation === generation);
  const transport = (generation: number) => {
    const worker = MutableRef.make<Worker | undefined>(undefined);
    const started = MutableRef.make(false);
    const open = () => {
      notify("worker.starting");
      const created = createWorker();
      created.addEventListener("messageerror", () =>
        created.dispatchEvent(new ErrorEvent("error", { message: "messageerror" })),
      );
      MutableRef.set(worker, created);
      return created;
    };
    const ended = (exit: Exit.Exit<unknown, unknown>): Effect.Effect<void> =>
      Effect.gen(function* () {
        MutableRef.getAndSet(worker, undefined)?.terminate();
        yield* Ref.update(
          current,
          Option.filter((session) => session.generation !== generation),
        );
        yield* Ref.update(usage, ({ calls }): Usage => ({ calls, handles: new Set() }));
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
    const platform: Layer.Layer<EffectWorker.WorkerPlatform> = Layer.effect(
      EffectWorker.WorkerPlatform,
      Effect.map(EffectWorker.WorkerPlatform, (base) =>
        EffectWorker.WorkerPlatform.of({
          spawn: <O, I>(id: number) =>
            Effect.try({
              try: open,
              catch: (cause) =>
                new WorkerError({
                  reason: new WorkerSpawnError({ message: "Worker creation failed", cause }),
                }),
            }).pipe(
              Effect.andThen(base.spawn<O, I>(id)),
              Effect.map((backing) => ({
                ...backing,
                run: <A, E, R>(
                  handler: (message: O) => Effect.Effect<A, E, R>,
                  runOptions?: { readonly onSpawn?: Effect.Effect<void> | undefined },
                ) =>
                  Effect.suspend(() => {
                    if (!MutableRef.compareAndSet(started, false, true)) return Effect.never;
                    return backing
                      .run(handler, runOptions)
                      .pipe(Effect.onExit((exit) => ended(exit)));
                  }),
              })),
            ),
        }),
      ),
    ).pipe(Layer.provide(BrowserWorker.layerPlatform));
    return Layer.mergeAll(
      platform,
      EffectWorker.layerSpawner(() => MutableRef.get(worker) ?? open()),
    );
  };
  const sessions: ScopedCache.ScopedCache<Lane, Session, LocalError> = yield* ScopedCache.makeWith<
    Lane,
    Session,
    LocalError
  >({
    capacity: 1,
    timeToLive: (exit) => (Exit.isSuccess(exit) ? Duration.infinity : Duration.zero),
    lookup: () =>
      Effect.gen(function* () {
        const generation = yield* Ref.updateAndGet(generations, (count) => count + 1);
        const owner = yield* Scope.fork(yield* Effect.scope);
        const session = yield* Effect.gen(function* () {
          const context = yield* Layer.buildWithScope(
            RpcClient.layerProtocolWorker({
              minSize: 0,
              maxSize: 1,
              concurrency: 16,
              timeToLive: Duration.infinity,
            }).pipe(Layer.provide(transport(generation))),
            owner,
          ).pipe(Effect.mapError(({ reason }) => unavailable(reason._tag)));
          const rpc = yield* rpcClient.pipe(Effect.provideContext(context), Scope.provide(owner));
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
          Effect.onError((cause) => Scope.close(owner, Exit.failCause(cause))),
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
                Effect.flatMap(({ calls }) => (calls === 0 ? kill(session) : Effect.void)),
              ),
            ),
            Effect.ignore,
          ),
      }),
    ),
    Effect.forkIn(scope),
    Effect.asVoid,
  );
  const unused = ({ calls, handles }: Usage) => calls === 0 && handles.size === 0;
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
  const enter = Ref.update(usage, ({ calls, handles }) => ({ calls: calls + 1, handles })).pipe(
    Effect.andThen(FiberHandle.clear(idler)),
  );
  const leave = (exit: Exit.Exit<unknown, unknown>) =>
    Ref.updateAndGet(usage, ({ calls, handles }) => ({ calls: calls - 1, handles })).pipe(
      Effect.tap((state) =>
        lane === "tools" && state.calls === 0 && Exit.hasInterrupts(exit) ? probe : Effect.void,
      ),
      Effect.flatMap(settle),
    );
  const live: Effect.Effect<Session, LocalError> = ScopedCache.get(sessions, lane).pipe(
    Effect.flatMap((session) =>
      Effect.flatMap(Ref.get(current), (state) =>
        Option.exists(state, ({ generation }) => generation === session.generation)
          ? Effect.succeed(session)
          : Effect.andThen(expire(session.generation), live),
      ),
    ),
  );
  const use = <A, E>(request: (session: Session) => Effect.Effect<A, E>) =>
    Effect.acquireUseRelease(
      enter,
      () => Effect.flatMap(live, request),
      (_, exit) => leave(exit),
    ).pipe(Traced.withSanitizedSpans);
  const retain = (kept: ReadonlyArray<Handle>) =>
    idle === undefined
      ? Effect.void
      : Ref.update(usage, ({ calls, handles }) => ({
          calls,
          handles: new Set([...handles, ...kept]),
        }));
  const stale = (session: Session, handles: ReadonlyArray<Handle> = []) =>
    handles.some((handle) => !owned(session, handle));
  const call = <A, E>(
    kind: OperationClass,
    request: (rpc: Rpc) => Effect.Effect<A, E | RpcClientError>,
    binding: Binding<A> = {},
  ) =>
    use((session) =>
      (stale(session, binding.handles)
        ? Effect.fail(new LocalError({ code: "staleHandle" }))
        : request(session.rpc).pipe(
            Effect.tap((value) =>
              binding.retain === undefined ? Effect.void : retain(binding.retain(value)),
            ),
            Effect.mapError(rpcUnavailable),
            Effect.catchCauseIf(Cause.hasInterruptsOnly, () =>
              Effect.fail(unavailable("WorkerReceiveError")),
            ),
            Effect.timeoutOrElse({
              duration: duration(kind),
              orElse: () => Effect.fail(timeout(kind)),
            }),
          )
      ).pipe(
        Effect.tapError((error) =>
          Schema.is(LocalError)(error) && error.code === "workerTimeout" && kind !== "thumbnail"
            ? kill(session)
            : Effect.void,
        ),
      ),
    );
  const stream = <A>(
    request: (rpc: Rpc) => Stream.Stream<A, LocalError | RpcClientError>,
    handles?: ReadonlyArray<Handle>,
  ) =>
    Stream.unwrap(
      Effect.gen(function* () {
        yield* Effect.acquireRelease(enter, (_, exit) => leave(exit));
        const session = yield* live;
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
      const handles = new Set(state.handles);
      handles.delete(handle);
      return [true, { calls: state.calls, handles }];
    }).pipe(
      Effect.flatMap((removed) => (removed ? Effect.flatMap(Ref.get(usage), settle) : Effect.void)),
    );
  const owns = (handle: Handle) =>
    Effect.map(
      Ref.get(current),
      Option.exists((session) => owned(session, handle)),
    );
  return { call, stream, connect, owns, forget };
});

export const localClientLayer = (
  createWorker: (() => Worker) | WorkerFactories,
  input: LocalClientOptions = {},
) =>
  Layer.effect(
    LocalClient,
    Effect.gen(function* () {
      const options = yield* Schema.decodeUnknownEffect(LocalClientOptionsSchema)(input).pipe(
        Effect.orDie,
      );
      const observer = makeObserver(yield* currentEvents, { browserVersion: BROWSER_VERSION });
      const { observe, observeParser } = observer;
      const observability =
        options.observability === undefined ? {} : { observability: options.observability };
      const registeredFonts = yield* Ref.make<ReadonlyMap<string, RegisteredFont>>(new Map());
      const sendFonts = (rpc: Rpc, fonts: readonly RegisteredFont[]) =>
        rpc
          .RegisterFonts({
            fonts: fonts.map((font) => ({
              ...font,
              bytes: fonts.some(
                (other) => other !== font && other.bytes.buffer === font.bytes.buffer,
              )
                ? new Uint8Array(font.bytes)
                : transferBytes(font.bytes),
            })),
          })
          .pipe(Effect.mapError(rpcUnavailable));
      const tools = yield* supervise(
        "tools",
        typeof createWorker === "function" ? createWorker : createWorker.createToolsWorker,
        options,
        Effect.map(Ref.get(registeredFonts), (saved) => ({
          ...observability,
          fonts: Array.from(saved.values(), (font) => ({
            ...font,
            bytes: new Uint8Array(font.bytes),
          })),
        })),
      );
      const signer =
        typeof createWorker === "function"
          ? tools
          : yield* supervise(
              "signer",
              createWorker.createSignerWorker,
              options,
              Effect.succeed(observability),
            );
      const owner = (handle: Handle) =>
        signer === tools
          ? Effect.succeed(tools)
          : Effect.map(signer.owns(handle), (owned) => (owned ? signer : tools));
      const copies = yield* ScopedCache.makeWith<Handle, RevisionRef, LocalError>({
        capacity: Infinity,
        timeToLive: (exit) => (Exit.isSuccess(exit) ? Duration.infinity : Duration.zero),
        lookup: Effect.fn(function* (handle: Handle) {
          const source = yield* owner(handle);
          const destination = source === tools ? signer : tools;
          const bytes = yield* source.call("heavy", (rpc) => rpc.DocumentsExport({ handle }), {
            handles: [handle],
          });
          return yield* Effect.acquireRelease(
            destination.call("heavy", (rpc) => rpc.DocumentsOpen({ bytes })),
            (revision) =>
              destination
                .call("control", (rpc) => rpc.DocumentsRelease({ handle: revision.handle }), {
                  handles: [revision.handle],
                })
                .pipe(Effect.ignore),
          );
        }),
      });
      const localHandle = (target: typeof tools, handle: Handle) =>
        Effect.gen(function* () {
          const source = yield* owner(handle);
          if (target === source) return handle;
          if (!(yield* source.owns(handle))) {
            yield* ScopedCache.invalidate(copies, handle);
            return yield* new LocalError({ code: "staleHandle" });
          }
          const copy = yield* ScopedCache.get(copies, handle);
          if (yield* target.owns(copy.handle)) return copy.handle;
          yield* ScopedCache.invalidate(copies, handle);
          return (yield* ScopedCache.get(copies, handle)).handle;
        });
      const localRevision = (target: typeof tools, revision: RevisionRef) =>
        localHandle(target, revision.handle).pipe(
          Effect.map((handle) => ({ handle, byteLength: revision.byteLength })),
        );
      const pending = yield* Ref.make({ closing: false, count: 0 });
      const drained = yield* Deferred.make<void>();
      const closingSignal = yield* Deferred.make<void>();
      yield* Effect.addFinalizer(() =>
        Effect.gen(function* () {
          const { count } = yield* Ref.updateAndGet(pending, (state) => ({
            ...state,
            closing: true,
          }));
          yield* Deferred.succeed(closingSignal, undefined);
          if (count > 0) yield* Deferred.await(drained);
        }),
      );
      const admit = Ref.modify(pending, (state) =>
        state.closing ? [false, state] : [true, { ...state, count: state.count + 1 }],
      ).pipe(
        Effect.filterOrFail(
          (admitted) => admitted,
          () => new LocalError({ code: "runtimeClosed" }),
        ),
      );
      const settle = Ref.updateAndGet(pending, (state) => ({
        ...state,
        count: state.count - 1,
      })).pipe(
        Effect.flatMap(({ closing, count }) =>
          closing && count === 0 ? Deferred.succeed(drained, undefined) : Effect.void,
        ),
      );
      const run = <A, E>(request: () => Effect.Effect<A, E>) =>
        Effect.acquireUseRelease(admit, request, () => settle);
      const call = <A, E>(
        lane: typeof tools,
        kind: OperationClass,
        request: (rpc: Rpc) => Effect.Effect<A, E | RpcClientError>,
        binding?: Binding<A>,
      ) => run(() => lane.call(kind, request, binding));
      const callOwner = <A, E>(
        handle: Handle,
        kind: OperationClass,
        request: (rpc: Rpc) => Effect.Effect<A, E | RpcClientError>,
        retain?: (value: A) => ReadonlyArray<Handle>,
      ) =>
        Effect.flatMap(owner(handle), (lane) =>
          call(lane, kind, request, { handles: [handle], retain }),
        );
      const appended =
        (source: Handle) =>
        ({ handle }: RevisionRef) =>
          handle === source ? [] : [handle];
      const keep = (handles: ReadonlyArray<Handle>) => ({
        handles,
        retain: (revision: RevisionRef) => [revision.handle],
      });
      const keepResult = (handles: ReadonlyArray<Handle>) => ({
        handles,
        retain: ({ revision }: { readonly revision: RevisionRef }) => [revision.handle],
      });
      const bound = (handles: ReadonlyArray<Handle>) => ({ handles });
      const hello = run(() => tools.connect);
      const tool = <A, E>(
        method: ToolMethod,
        request: (rpc: Rpc) => Effect.Effect<A, E | RpcClientError>,
        kind: OperationClass = method === "PdfReadPage" || method === "PdfRenderPage"
          ? "interactive"
          : "heavy",
        binding?: Binding<A>,
      ) =>
        Effect.flatMap(hello, ({ capabilities }) =>
          capabilities.includes(method)
            ? call(tools, kind, request, binding)
            : Effect.fail(new LocalError({ code: "operationUnavailable" })),
        );
      const stream = <A>(source: Stream.Stream<A, LocalError>) =>
        Stream.unwrap(
          Effect.gen(function* () {
            yield* Effect.acquireRelease(admit, () => settle);
            return source.pipe(Stream.interruptWhen(Deferred.await(closingSignal)));
          }),
        );
      if (options.prewarmOnIdle === true) {
        yield* Effect.callback<void>((resume) => {
          const ready = () => resume(Effect.void);
          if (
            typeof requestIdleCallback === "function" &&
            typeof cancelIdleCallback === "function"
          ) {
            const id = requestIdleCallback(ready);
            return Effect.sync(() => cancelIdleCallback(id));
          }
          const id = setTimeout(ready, 1);
          return Effect.sync(() => clearTimeout(id));
        }).pipe(
          Effect.andThen(call(signer, "sign", (rpc) => rpc.Prewarm(undefined))),
          Effect.ignore,
          Effect.forkScoped,
        );
      }

      const generation = yield* Semaphore.make(1);
      const renderStamp = Effect.fn(function* (
        revision: RevisionRef,
        options: WorkerPrepareOptions,
      ) {
        const facts = yield* call(signer, "control", (rpc) =>
          rpc.PdfStampFacts({ session: options.session }),
        );
        const local = yield* localRevision(tools, revision);
        return yield* tool(
          "PdfResolveStamp",
          (rpc) => rpc.PdfResolveStamp({ revision: local, options, facts }),
          undefined,
          bound([local.handle]),
        );
      });
      const prepare = Effect.fn(function* (revision: RevisionRef, options: WorkerPrepareOptions) {
        yield* checkAppearanceClaims(options.appearance);
        const resolved =
          signer !== tools && needsStampRenderer(options)
            ? yield* renderStamp(revision, options)
            : options;
        const source = yield* localRevision(signer, revision);
        return yield* call(
          signer,
          "sign",
          (rpc) => rpc.PdfPrepare({ revision: source, options: resolved }),
          {
            handles: [source.handle],
            retain: ({ previewRevision }) => [previewRevision.handle],
          },
        );
      });
      const prepareBatchItem = Effect.fn(function* (
        input: BatchPrepareInput,
        item: BatchPrepareInput["documents"][number],
      ) {
        const revision = yield* localRevision(signer, item.revision);
        const options = batchSigningOptions(input, item);
        if (options === undefined || !needsStampRenderer(options)) return { ...item, revision };
        const rendered = yield* renderStamp(item.revision, options).pipe(
          Effect.map(({ appearance, rubric }) => ({ appearance, rubric })),
          Effect.catch((error) => Effect.succeed(error)),
        );
        return { ...item, revision, rendered };
      });
      const confirmed = yield* Ref.make<ReadonlySet<PreparationId>>(new Set());
      const confirm = (preparationId: PreparationId) =>
        Ref.get(confirmed).pipe(
          Effect.flatMap((settled) =>
            call(
              signer,
              "sign",
              (rpc) => rpc.PdfConfirm({ preparationId }),
              settled.has(preparationId)
                ? {}
                : { retain: ({ signedRevision }) => [signedRevision.handle] },
            ),
          ),
          Effect.tap(() => Ref.update(confirmed, (settled) => new Set(settled).add(preparationId))),
        );
      const batchRevisions = yield* Ref.make(new Map<string, ReadonlySet<Handle>>());
      const trackBatch = (batchId: string, items: ReadonlyArray<BatchSnapshot["items"][number]>) =>
        Ref.update(batchRevisions, (tracked) => {
          const handles = new Set(tracked.get(batchId));
          for (const item of items) {
            if (item.preparation !== undefined)
              handles.add(item.preparation.previewRevision.handle);
            if (item.receipt !== undefined) handles.add(item.receipt.signedRevision.handle);
          }
          return new Map(tracked).set(batchId, handles);
        });
      const trackEvent = (batchId: string, event: BatchEvent) =>
        event._tag === "snapshot"
          ? trackBatch(batchId, event.snapshot.items)
          : event._tag === "itemStateChanged"
            ? trackBatch(batchId, [event.item])
            : Effect.void;
      const progress = (effect: Effect.Effect<BatchSnapshot, LocalError>) =>
        observe(
          "batch.progress",
          effect.pipe(Effect.tap((snapshot) => trackBatch(snapshot.batchId, snapshot.items))),
          (snapshot) => ({
            type: "batch.progress",
            status: snapshot.state,
            totalBucket: toPageBucket(snapshot.progress.total),
            completedBucket:
              snapshot.progress.signed > 0 ? toPageBucket(snapshot.progress.signed) : undefined,
          }),
          undefined,
        );
      const client: Omit<LocalClient["Service"], "fitPdf" | "withA1"> = {
        instanceId: Effect.map(hello, ({ instanceId }) => instanceId),
        capabilities: Effect.map(hello, ({ capabilities }) => capabilities),
        offscreenCanvas: Effect.map(hello, ({ offscreenCanvas }) => offscreenCanvas),
        onlineValidation: Effect.map(hello, ({ onlineValidation }) => onlineValidation),
        registerFonts: (fonts) =>
          Effect.suspend(() => {
            const backup = fonts.map((font) => ({ ...font, bytes: new Uint8Array(font.bytes) }));
            return tool("PdfComposeDocument", (rpc) => sendFonts(rpc, fonts)).pipe(
              Effect.tap(() =>
                Ref.update(registeredFonts, (saved) => {
                  const next = new Map(saved);
                  for (const font of backup) next.set(fontKey(font), font);
                  return next;
                }),
              ),
            );
          }),
        composeDocument: (input) =>
          observe(
            "pdf.compose",
            Schema.decodeUnknownEffect(PdfComposeDocumentInputSchema, {
              onExcessProperty: "error",
            })(input).pipe(
              Effect.mapError(
                ({ issue }) =>
                  new LocalError({
                    code: "pdfComposeFailed",
                    composeCode: "invalidDocument",
                    detail: SchemaIssue.makeFormatterDefault()(issue),
                  }),
              ),
              Effect.flatMap((payload) =>
                tool(
                  "PdfComposeDocument",
                  (rpc) => rpc.PdfComposeDocument(payload),
                  undefined,
                  keep([]),
                ),
              ),
            ),
            (revision) => ({
              type: "pdf.composed",
              format: "markdown" in input ? "markdown" : "document",
              byteBucket: toByteBucket(revision.byteLength),
              letterheadDesign: "markdown" in input ? input.letterhead?.design : undefined,
              conformance: "options" in input ? input.options?.conformance : undefined,
            }),
            (cause) => ({
              type: "pdf.composeFailed",
              format: "markdown" in input ? "markdown" : "document",
              composeCode: Schema.is(LocalError)(cause)
                ? (cause.composeCode ?? "unexpected")
                : "unexpected",
            }),
          ),
        addPdfRubricFields: (revision, fields) =>
          localRevision(tools, revision).pipe(
            Effect.flatMap((local) =>
              tool(
                "PdfAddRubricFields",
                (rpc) => rpc.PdfAddRubricFields({ revision: local, fields }),
                undefined,
                keep([local.handle]),
              ),
            ),
          ),
        validationReportPdf: (report, options) =>
          tool("PdfValidationReport", (rpc) => rpc.PdfValidationReport({ report, options })),
        parseCsv: (bytes, options) =>
          observeParser(
            tool("ParserParseCsv", (rpc) =>
              rpc.ParserParseCsv({ bytes: transferBytes(bytes), options }),
            ),
            "csv",
            bytes,
          ),
        writeCsv: (rows, options) =>
          observeParser(
            tool("ParserWriteCsv", (rpc) => rpc.ParserWriteCsv({ rows, options })),
            "csv",
            undefined,
          ),
        parseXlsx: (bytes, options) =>
          observeParser(
            tool("ParserParseXlsx", (rpc) =>
              rpc.ParserParseXlsx({ bytes: transferBytes(bytes), options }),
            ),
            "xlsx",
            bytes,
          ),
        writeXlsx: (workbook) =>
          observeParser(
            tool("ParserWriteXlsx", (rpc) => rpc.ParserWriteXlsx({ workbook })),
            "xlsx",
            undefined,
          ),
        parseDocx: (bytes, options) =>
          observeParser(
            tool("ParserParseDocx", (rpc) =>
              rpc.ParserParseDocx({ bytes: transferBytes(bytes), options }),
            ),
            "docx",
            bytes,
          ),
        parseRtf: (bytes, options) =>
          observeParser(
            tool("ParserParseRtf", (rpc) =>
              rpc.ParserParseRtf({ bytes: transferBytes(bytes), options }),
            ),
            "rtf",
            bytes,
          ),
        scanXml: (bytes, options) =>
          observeParser(
            tool("ParserScanXml", (rpc) =>
              rpc.ParserScanXml({ bytes: transferBytes(bytes), options }),
            ),
            "xml",
            bytes,
          ),
        zipList: (bytes, options) =>
          observeParser(
            tool("ParserZipList", (rpc) =>
              rpc.ParserZipList({ bytes: transferBytes(bytes), options }),
            ),
            "zip",
            bytes,
          ),
        zipReadEntry: (bytes, name, options) =>
          observeParser(
            tool("ParserZipReadEntry", (rpc) =>
              rpc.ParserZipReadEntry({ bytes: transferBytes(bytes), name, options }),
            ),
            "zip",
            bytes,
          ),
        zipCreate: (entries, options) =>
          observeParser(
            tool("ParserZipCreate", (rpc) => rpc.ParserZipCreate({ entries, options })),
            "zip",
            undefined,
          ),
        extractText: (bytes, options) =>
          observeParser(
            tool("ParserExtractText", (rpc) =>
              rpc.ParserExtractText({ bytes: transferBytes(bytes), options }),
            ),
            options?.format,
            bytes,
            (value) => value,
          ),
        prewarm: () => call(signer, "sign", (rpc) => rpc.Prewarm(undefined)),
        openDocument: (bytes, options) =>
          call(
            tools,
            "heavy",
            (rpc) =>
              Effect.gen(function* () {
                if (isBlob(bytes)) return yield* rpc.DocumentsOpenBlob({ blob: bytes });
                const parsed =
                  options === undefined
                    ? undefined
                    : yield* Schema.decodeUnknownEffect(DocumentOpenOptionsSchema)(options).pipe(
                        Effect.mapError(() => new LocalError({ code: "pdfReadFailed" })),
                      );
                const transfer = parsed?.transfer !== false && isDedicatedBuffer(bytes);
                return yield* rpc.DocumentsOpen({
                  bytes: transfer ? bytes : new Uint8Array(bytes),
                });
              }),
            keep([]),
          ),
        documentDigest: (revision) =>
          callOwner(revision.handle, "heavy", (rpc) => rpc.DocumentsDigest({ revision })),
        exportDocument: (handle) =>
          callOwner(handle, "heavy", (rpc) => rpc.DocumentsExport({ handle })),
        exportZip: (entries, options) =>
          Effect.forEach(entries, (entry) =>
            localHandle(tools, entry.handle).pipe(Effect.map((handle) => ({ ...entry, handle }))),
          ).pipe(
            Effect.flatMap((local) =>
              call(
                tools,
                "heavy",
                (rpc) => rpc.DocumentsExportZip({ entries: local, ...options }),
                bound(local.map(({ handle }) => handle)),
              ),
            ),
          ),
        zipExtract: (bytes, limits) =>
          observeParser(
            tool("ZipExtract", (rpc) => rpc.ZipExtract({ bytes: transferBytes(bytes), limits })),
            "zip",
            bytes,
          ),
        releaseDocument: (handle) =>
          Effect.flatMap(owner(handle), (lane) =>
            Effect.flatMap(lane.owns(handle), (live) =>
              live
                ? call(lane, "control", (rpc) => rpc.DocumentsRelease({ handle }), {
                    handles: [handle],
                  }).pipe(
                    Effect.catchIf(
                      ({ code }) =>
                        code === "staleHandle" ||
                        code === "unknownHandle" ||
                        code === "runtimeClosed" ||
                        code === "workerUnavailable" ||
                        code === "workerTimeout",
                      () => Effect.void,
                    ),
                  )
                : Effect.void,
            ).pipe(
              Effect.ensuring(ScopedCache.invalidate(copies, handle)),
              Effect.ensuring(lane.forget(handle)),
            ),
          ),

        inspectPdf: (handle) =>
          localHandle(tools, handle).pipe(
            Effect.flatMap((local) =>
              call(
                tools,
                "interactive",
                (rpc) => rpc.PdfInspect({ handle: local }),
                bound([local]),
              ),
            ),
          ),
        optimizePdf: (revision, options) =>
          localRevision(tools, revision).pipe(
            Effect.flatMap((local) =>
              tool(
                "PdfOptimize",
                (rpc) => rpc.PdfOptimize({ revision: local, options }),
                undefined,
                keepResult([local.handle]),
              ),
            ),
          ),
        transformPdf: (revision, steps, options) =>
          localRevision(tools, revision).pipe(
            Effect.flatMap((local) =>
              tool(
                "PdfTransform",
                (rpc) => rpc.PdfTransform({ revision: local, steps, options }),
                undefined,
                keepResult([local.handle]),
              ),
            ),
          ),
        splitPdf: (revision, plan, options) =>
          localRevision(tools, revision).pipe(
            Effect.flatMap((local) =>
              tool(
                "PdfSplit",
                (rpc) => rpc.PdfSplit({ revision: local, plan, options }),
                undefined,
                {
                  handles: [local.handle],
                  retain: ({ revisions }) => revisions.map(({ handle }) => handle),
                },
              ),
            ),
          ),
        readPage: (input) =>
          localHandle(tools, input.handle).pipe(
            Effect.flatMap((handle) =>
              tool(
                "PdfReadPage",
                (rpc) => rpc.PdfReadPage({ ...input, handle }),
                undefined,
                bound([handle]),
              ),
            ),
          ),
        thumbnail: (input) => client.renderPage({ ...input, priority: "thumbnail" }),
        findText: (input) =>
          stream(
            Stream.unwrap(
              Effect.map(tools.connect, ({ capabilities }) =>
                capabilities.includes("PdfFindText")
                  ? Stream.unwrap(
                      Effect.map(localHandle(tools, input.handle), (handle) =>
                        tools.stream((rpc) => rpc.PdfFindText({ ...input, handle }), [handle]),
                      ),
                    )
                  : Stream.fail(new LocalError({ code: "operationUnavailable" })),
              ),
            ),
          ),
        mergePdfs: (sources, options) =>
          Effect.forEach(
            sources,
            (source) =>
              localRevision(tools, source.revision).pipe(
                Effect.map((revision) => ({ ...source, revision })),
              ),
            { concurrency: 4 },
          ).pipe(
            Effect.flatMap((local) =>
              tool(
                "PdfMerge",
                (rpc) => rpc.PdfMerge({ sources: local, options }),
                undefined,
                keep(local.map(({ revision }) => revision.handle)),
              ),
            ),
          ),
        redactPdf: (revision, request) =>
          localRevision(tools, revision).pipe(
            Effect.flatMap((local) =>
              tool(
                "PdfRedact",
                (rpc) => rpc.PdfRedact({ revision: local, request }),
                undefined,
                keepResult([local.handle]),
              ),
            ),
          ),
        sanitizePdf: (revision, options) =>
          localRevision(tools, revision).pipe(
            Effect.flatMap((local) =>
              tool(
                "PdfSanitize",
                (rpc) => rpc.PdfSanitize({ revision: local, options }),
                undefined,
                keepResult([local.handle]),
              ),
            ),
          ),
        decryptPdf: (revision, password) =>
          localRevision(tools, revision).pipe(
            Effect.flatMap((local) =>
              tool(
                "PdfDecrypt",
                (rpc) => rpc.PdfDecrypt({ revision: local, password }),
                undefined,
                keep([local.handle]),
              ),
            ),
          ),
        optimizePdfToTarget: (revision, targetMaxBytes, options) =>
          localRevision(tools, revision).pipe(
            Effect.flatMap((local) =>
              tool(
                "PdfOptimizeToTarget",
                (rpc) => rpc.PdfOptimizeToTarget({ revision: local, targetMaxBytes, options }),
                undefined,
                keepResult([local.handle]),
              ),
            ),
          ),
        renderPage: (input) =>
          observe(
            "pdf.render",
            localHandle(tools, input.handle).pipe(
              Effect.flatMap((handle) =>
                tool(
                  "PdfRenderPage",
                  (rpc) => rpc.PdfRenderPage({ ...input, handle }),
                  input.priority === "thumbnail" ? "thumbnail" : "interactive",
                  bound([handle]),
                ),
              ),
            ),
            ({ diagnostics }) => ({
              type: "pdf.rendered",
              pageBucket: toPageBucket(input.pageIndex + 1),
              unsupportedFeatures: [
                ...new Set(diagnostics.unsupportedFeatures.map(classifyUnsupportedFeature)),
              ].slice(0, 32),
            }),
            undefined,
          ),
        openA1: (input) =>
          observe(
            "a1.open",
            call(signer, "sign", (rpc) => rpc.A1Open(transferA1(input))),
            (info) => ({ type: "a1.opened", holderKind: info.profile.holderKind }),
            a1Failed,
          ),
        readA1: (input) =>
          observe(
            "a1.read",
            call(signer, "sign", (rpc) => rpc.A1Read(transferA1(input))),
            (info) => ({ type: "a1.opened", holderKind: info.holderKind }),
            a1Failed,
          ),
        closeA1: (generation) => call(signer, "control", (rpc) => rpc.A1Close({ generation })),
        a1Details: (session) => call(signer, "control", (rpc) => rpc.A1Details({ session })),
        pdfSignatureFields: (revision) =>
          callOwner(revision.handle, "sign", (rpc) => rpc.PdfSignatureFields({ revision })),
        pdfStampFacts: (session) =>
          call(signer, "control", (rpc) => rpc.PdfStampFacts({ session })),
        addPdfSignatureFields: (revision, fields) =>
          callOwner(
            revision.handle,
            "sign",
            (rpc) => rpc.PdfAddSignatureFields({ revision, fields }),
            appended(revision.handle),
          ),
        pdfPlacementContext: (revision, pageIndexes) =>
          callOwner(revision.handle, "sign", (rpc) =>
            rpc.PdfPlacementContext({ revision, pageIndexes }),
          ),
        addPdfValidationData: (revision, evidence) =>
          callOwner(
            revision.handle,
            "sign",
            (rpc) => rpc.PdfAddValidationData({ revision, evidence }),
            appended(revision.handle),
          ),
        preparePdfDocumentTimestamp: (revision) =>
          callOwner(revision.handle, "sign", (rpc) =>
            rpc.PdfPrepareDocumentTimestamp({ revision }),
          ),
        addPdfDocumentTimestamp: (revision, token) =>
          callOwner(
            revision.handle,
            "sign",
            (rpc) => rpc.PdfAddDocumentTimestamp({ revision, token: transferBytes(token) }),
            appended(revision.handle),
          ),
        comparePdf: (sent, returned, options = {}) =>
          Effect.all([localRevision(tools, sent), localRevision(tools, returned)], {
            concurrency: 2,
          }).pipe(
            Effect.flatMap(([a, b]) =>
              tool(
                "PdfCompare",
                (rpc) => rpc.PdfCompare({ sent: a, returned: b, options }),
                undefined,
                bound([a.handle, b.handle]),
              ),
            ),
          ),
        preparePdf: (revision, options) =>
          observe("pdf.prepare", prepare(revision, options), undefined, signFailed("pades")),
        confirmPdf: (preparationId) =>
          observe(
            "pdf.sign",
            confirm(preparationId),
            (receipt) => ({
              type: "pdf.signed",
              format: "pades",
              byteBucket: toByteBucket(receipt.signedRevision.byteLength),
            }),
            signFailed("pades"),
          ),
        releasePdf: (preparationId) =>
          call(signer, "control", (rpc) => rpc.PdfRelease({ preparationId })).pipe(
            Effect.ensuring(
              Ref.update(confirmed, (settled) => {
                const next = new Set(settled);
                next.delete(preparationId);
                return next;
              }),
            ),
          ),
        prepareBatch: (input) =>
          progress(
            Effect.gen(function* () {
              if (input.template.appearance !== undefined)
                yield* checkAppearanceClaims(input.template.appearance);
              const documents =
                signer === tools
                  ? input.documents
                  : yield* Effect.forEach(
                      input.documents,
                      (item) => prepareBatchItem(input, item),
                      { concurrency: 4 },
                    );
              return yield* call(signer, "sign", (rpc) =>
                rpc.BatchPrepare({ ...input, documents }),
              );
            }),
          ),
        confirmBatch: (batchId, selection) =>
          progress(call(signer, "sign", (rpc) => rpc.BatchConfirm({ batchId, selection }))),
        cancelBatch: (batchId) =>
          progress(call(signer, "control", (rpc) => rpc.BatchCancel({ batchId }))),
        retryBatch: (batchId, itemIds) =>
          progress(call(signer, "sign", (rpc) => rpc.BatchRetry({ batchId, itemIds }))),
        batchSnapshot: (batchId) =>
          progress(call(signer, "control", (rpc) => rpc.BatchSnapshot({ batchId }))),
        batchEvents: (batchId) =>
          stream(signer.stream((rpc) => rpc.BatchEvents({ batchId }))).pipe(
            Stream.tap((event) => trackEvent(batchId, event)),
          ),
        releaseBatch: (batchId) =>
          progress(call(signer, "control", (rpc) => rpc.BatchRelease({ batchId }))).pipe(
            Effect.tap(() =>
              Ref.modify(batchRevisions, (tracked) => {
                const next = new Map(tracked);
                next.delete(batchId);
                return [tracked.get(batchId) ?? new Set<Handle>(), next];
              }).pipe(
                Effect.flatMap((handles) =>
                  Effect.forEach(handles, (handle) => ScopedCache.invalidate(copies, handle), {
                    discard: true,
                  }),
                ),
              ),
            ),
          ),
        verifyPdf: (revision, options = {}) =>
          localRevision(tools, revision).pipe(
            Effect.flatMap((local) =>
              tool(
                "PdfVerify",
                (rpc) => rpc.PdfVerify({ revision: local, options }),
                undefined,
                bound([local.handle]),
              ),
            ),
          ),
        validatePdf: (revision, options) =>
          observe(
            "pdf.validate",
            localRevision(tools, revision).pipe(
              Effect.flatMap((local) =>
                tool(
                  "PdfValidate",
                  (rpc) => rpc.PdfValidate({ revision: local, options }),
                  undefined,
                  bound([local.handle]),
                ),
              ),
            ),
            (report) => ({
              type: "pdf.validated",
              check: "pdf",
              status: report.verdict.status,
              mode: report.mode,
              byteBucket: toByteBucket(revision.byteLength),
              issueCodes: report.issues.slice(0, 64).map((issue) => issue.code),
              ltvLevels: report.signatures
                .flatMap(({ ltv }) => (ltv.level === undefined ? [] : [ltv.level]))
                .slice(0, 64),
            }),
            undefined,
          ),
      };
      const documents = {
        open: (bytes: Uint8Array) => client.openDocument(bytes, { transfer: false }),
        release: client.releaseDocument,
        export: client.exportDocument,
      };
      const fit = makeFitPdf(documents, client.optimizePdfToTarget, client.splitPdf);
      return LocalClient.of({
        ...client,
        fitPdf: Effect.fn(function* (source, settings) {
          const original = yield* Effect.acquireRelease(
            client.openDocument(source, { transfer: false }),
            ({ handle }) => client.releaseDocument(handle).pipe(Effect.ignore),
          );
          const { parts, achieved } = yield* fit(original, settings);
          return {
            achieved,
            parts: yield* Effect.forEach(parts, ({ revision, overBudget }) =>
              Effect.map(client.exportDocument(revision.handle), (bytes) => ({
                bytes,
                overBudget,
              })),
            ),
          };
        }, Effect.scoped),
        withA1: makeWithA1(
          generation,
          {
            ...documents,
            open: (bytes) =>
              call(
                signer,
                "heavy",
                (rpc) => rpc.DocumentsOpen({ bytes: new Uint8Array(bytes) }),
                keep([]),
              ),
          },
          { open: client.openA1, close: client.closeA1, details: client.a1Details },
          { prepare, confirm, release: client.releasePdf },
        ),
      });
    }),
  );
