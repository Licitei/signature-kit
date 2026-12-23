import { BitmapDelivery, bitmapDelivery, bitmapProtocolLayer } from "./bitmap-delivery.js";
import { BROWSER_VERSION } from "./version.js";
import { makeHandleRouting } from "./handle-routing.js";
import {
  LocalClientOptionsSchema,
  rpcClient,
  rpcUnavailable,
  supervise,
  type Binding,
  type LocalClientOptions,
  type OperationClass,
  type Rpc,
  type WorkerSession,
} from "./worker-session.js";
export {
  Lifecycle,
  lifecycleLayer,
  type LifecycleEvent,
  type LifecycleService,
} from "./lifecycle.js";
export type { LocalClientOptions } from "./worker-session.js";
import * as BrowserWorker from "@effect/platform-browser/BrowserWorker";
import {
  Context,
  Deferred,
  Duration,
  Effect,
  Exit,
  Layer,
  MutableRef,
  Option,
  Predicate,
  Redacted,
  Ref,
  Schema,
  SchemaIssue,
  Scope,
  Semaphore,
  Stream,
} from "effect";
import type { RpcClientError } from "effect/rpc/RpcClientError";
import * as RpcClient from "effect/rpc/RpcClient";
import * as EffectWorker from "effect/workers/Worker";
import {
  makeObserver,
  SignatureKitEvents,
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
  makeWithA1,
  makeFitPdf,
  settleAll,
  withRollback,
  PdfComposeDocumentInputSchema,
  fontKey,
} from "@signature-kit/engine/rpc";
import type {
  A1OpenInput,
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
  RegisteredFont,
} from "@signature-kit/engine/rpc";

type ParserMethods = {
  readonly [K in keyof ParsersService]: (
    ...args: Parameters<ParsersService[K]>
  ) => Effect.Effect<Effect.Success<ReturnType<ParsersService[K]>>, LocalError | ParsersError>;
};

export interface LocalClientService extends ParserMethods {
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

export class LocalClient extends Context.Service<LocalClient, LocalClientService>()(
  "@signature-kit/browser/LocalClient",
) {}

export type WorkerFactories = {
  readonly createSignerWorker: () => Worker;
  readonly createToolsWorker: () => Worker;
};

const isBlob = Schema.is(Schema.instanceOf(Blob));
const formatIssue = SchemaIssue.makeFormatterDefault();
const transferBytes = (bytes: Uint8Array) =>
  isDedicatedBuffer(bytes) ? bytes : new Uint8Array(bytes);
const transferA1 = (input: A1OpenInput): A1OpenInput => ({
  ...input,
  pfx: Redacted.make(transferBytes(Redacted.value(input.pfx))),
});
const oneShotPlatform = (ended: (exit: Exit.Exit<unknown, unknown>) => Effect.Effect<void>) =>
  Layer.effect(
    EffectWorker.WorkerPlatform,
    Effect.gen(function* () {
      const base = yield* EffectWorker.WorkerPlatform;
      const started = MutableRef.make(false);
      return EffectWorker.WorkerPlatform.of({
        spawn: <O, I>(id: number) =>
          Effect.map(base.spawn<O, I>(id), (backing) => ({
            ...backing,
            run: <A, E, R>(
              handler: (message: O) => Effect.Effect<A, E, R>,
              options?: { readonly onSpawn?: Effect.Effect<void> | undefined },
            ) =>
              Effect.suspend(() =>
                MutableRef.compareAndSet(started, false, true)
                  ? backing.run(handler, options).pipe(Effect.onExit((exit) => ended(exit)))
                  : Effect.never,
              ),
          })),
      });
    }),
  );

const connectWorker = Effect.fnUntraced(function* (
  worker: Worker,
  ended: (exit: Exit.Exit<unknown, unknown>) => Effect.Effect<void>,
) {
  const context = yield* Layer.buildWithScope(
    bitmapProtocolLayer.pipe(
      Layer.provide(
        RpcClient.layerProtocolWorker({
          minSize: 0,
          maxSize: 1,
          concurrency: 16,
          timeToLive: Duration.infinity,
        }),
      ),
      Layer.provide(oneShotPlatform(ended)),
      Layer.provide(BrowserWorker.layer(() => worker)),
    ),
    yield* Effect.scope,
  );
  return yield* rpcClient.pipe(Effect.provideContext(context));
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
      const observer = makeObserver(yield* SignatureKitEvents, { browserVersion: BROWSER_VERSION });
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
        connectWorker,
      );
      const signer =
        typeof createWorker === "function"
          ? tools
          : yield* supervise(
              "signer",
              createWorker.createSignerWorker,
              options,
              Effect.succeed(observability),
              connectWorker,
            );
      const { owner, localHandle, localRevision, forgetCopy } = yield* makeHandleRouting(
        tools,
        signer,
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
        lane: WorkerSession,
        kind: OperationClass,
        request: (rpc: Rpc) => Effect.Effect<A, E | RpcClientError>,
        binding?: Binding<A>,
      ) =>
        binding?.retain === undefined
          ? run(() => lane.call(kind, request, binding))
          : withRollback(binding.rollback, (rollback) =>
              run(() => lane.call(kind, request, { ...binding, rollback })),
            );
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
      const retainRevision = ({ handle }: RevisionRef) => [handle];
      const retainResult = ({ revision }: { readonly revision: RevisionRef }) => [revision.handle];
      const hello = run(() => tools.connect);
      const tool = <A, E>(
        method: ToolMethod,
        request: (rpc: Rpc) => Effect.Effect<A, E | RpcClientError>,
        options: Binding<A> & { readonly kind?: OperationClass } = {},
      ) =>
        Effect.flatMap(hello, ({ capabilities }) =>
          capabilities.includes(method)
            ? call(
                tools,
                options.kind ??
                  (method === "PdfReadPage" || method === "PdfRenderPage"
                    ? "interactive"
                    : "heavy"),
                request,
                options,
              )
            : Effect.fail(new LocalError({ code: "operationUnavailable" })),
        );
      const onTools = <A, E>(
        revision: RevisionRef,
        use: (local: RevisionRef) => Effect.Effect<A, E>,
      ) => Effect.flatMap(localRevision(tools, revision), use);
      const readBytes = <A, E>(
        method: ToolMethod,
        format: Parameters<typeof observeParser>[1],
        bytes: Uint8Array,
        request: (
          rpc: Rpc,
          bytes: ReturnType<typeof transferBytes>,
        ) => Effect.Effect<A, E | RpcClientError>,
      ) =>
        observeParser(
          tool(method, (rpc) => request(rpc, transferBytes(bytes))),
          format,
          bytes,
        );
      const stream = <A>(source: Stream.Stream<A, LocalError>) =>
        Stream.unwrap(
          Effect.gen(function* () {
            yield* Effect.acquireRelease(admit, () => settle);
            return source.pipe(Stream.interruptWhen(Deferred.await(closingSignal)));
          }),
        );
      if (options.prewarmOnIdle === true) {
        const idleTime =
          typeof requestIdleCallback === "function" && typeof cancelIdleCallback === "function"
            ? Effect.callback<void>((resume) => {
                const id = requestIdleCallback(() => resume(Effect.void));
                return Effect.sync(() => cancelIdleCallback(id));
              })
            : Effect.sleep(Duration.millis(1));
        yield* idleTime.pipe(
          Effect.andThen(call(signer, "sign", (rpc) => rpc.Prewarm(undefined))),
          Effect.ignore,
          Effect.forkScoped,
        );
      }

      const generation = yield* Semaphore.make(1);
      type Holds = {
        readonly preparing: number;
        readonly instance: string;
        readonly prepared: ReadonlyMap<PreparationId, number>;
        readonly abandoned: ReadonlyMap<PreparationId, Handle>;
      };
      const holds = yield* Ref.make<Holds>({
        preparing: 0,
        instance: "",
        prepared: new Map(),
        abandoned: new Map(),
      });
      const hold = (handle: Handle, change: (held: Holds) => Holds) => {
        const instance = handle.slice(0, handle.indexOf("/"));
        return Effect.flatMap(signer.owns(handle), (live) =>
          live
            ? Ref.update(holds, (held) =>
                change(
                  held.instance === instance
                    ? held
                    : { ...held, instance, prepared: new Map(), abandoned: new Map() },
                ),
              )
            : Effect.void,
        );
      };
      const holdScope = yield* Effect.scope;
      const reconcile = Ref.modify(holds, (held) => {
        const kept = ([preparationId]: readonly [PreparationId, Handle]) =>
          held.preparing > 0 || held.prepared.has(preparationId);
        const abandoned = [...held.abandoned];
        return [
          abandoned.filter((entry) => !kept(entry)),
          { ...held, abandoned: new Map(abandoned.filter(kept)) },
        ];
      }).pipe(
        Effect.flatMap((ready) =>
          settleAll(
            ready.map(([preparationId, handle]) =>
              Effect.flatMap(signer.owns(handle), (live) =>
                live
                  ? Effect.ignore(
                      call(signer, "control", (rpc) => rpc.PdfRelease({ preparationId }), {
                        handles: [handle],
                      }),
                    )
                  : Effect.void,
              ),
            ),
          ),
        ),
        Effect.forkIn(holdScope),
        Effect.asVoid,
      );
      const abandon = ({ preparationId, previewRevision: { handle } }: PdfPreparation) =>
        hold(handle, (held) => ({
          ...held,
          abandoned: new Map(held.abandoned).set(preparationId, handle),
        })).pipe(Effect.andThen(reconcile));
      const releasePreparation = (rpc: Rpc, preparationId: PreparationId) =>
        rpc.PdfRelease({ preparationId }).pipe(
          Effect.tap(() =>
            Ref.update(holds, (held) => {
              const prepared = new Map(held.prepared);
              const abandoned = new Map(held.abandoned);
              prepared.delete(preparationId);
              abandoned.delete(preparationId);
              return { ...held, prepared, abandoned };
            }),
          ),
        );
      const renderStamp = Effect.fn(function* (
        revision: RevisionRef,
        options: WorkerPrepareOptions,
      ) {
        const facts = yield* call(signer, "control", (rpc) =>
          rpc.PdfStampFacts({ session: options.session }),
        );
        const signed = yield* signer.owns(revision.handle);
        const fields = signed
          ? yield* call(signer, "sign", (rpc) => rpc.PdfSignatureFields({ revision }), {
              handles: [revision.handle],
            })
          : undefined;
        return yield* tool(
          "PdfResolveStamp",
          (rpc) => rpc.PdfResolveStamp({ revision, options, facts, fields }),
          { handles: signed ? [] : [revision.handle] },
        );
      });
      const openA1 = (input: A1OpenInput, rollback?: Scope.Scope) =>
        withRollback(rollback, (owned) =>
          observe(
            "a1.open",
            call(signer, "sign", (rpc) => rpc.A1Open(transferA1(input)), {
              orphan: (rpc, { generation }) => rpc.A1Close({ generation }),
              rollback: owned,
            }),
            (info) => ({ type: "a1.opened", holderKind: info.profile.holderKind }),
            a1Failed,
          ),
        );
      const claimPrepared = (
        { preparationId, previewRevision: { handle } }: PdfPreparation,
        delta: number,
      ) =>
        hold(handle, (held) => {
          const count = (held.prepared.get(preparationId) ?? 0) + delta;
          const prepared = new Map(held.prepared);
          if (count > 0) prepared.set(preparationId, count);
          else prepared.delete(preparationId);
          const abandoned = new Map(held.abandoned);
          if (delta > 0) abandoned.delete(preparationId);
          return { ...held, prepared, abandoned };
        });
      const prepareWith = Effect.fn(function* (
        revision: RevisionRef,
        options: WorkerPrepareOptions,
        rollback: Scope.Scope,
      ) {
        yield* checkAppearanceClaims(options.appearance);
        const resolved =
          signer !== tools && needsStampRenderer(options)
            ? yield* renderStamp(revision, options)
            : options;
        const source = yield* localRevision(signer, revision);
        return yield* Effect.acquireUseRelease(
          Ref.update(holds, (held) => ({ ...held, preparing: held.preparing + 1 })),
          () =>
            call(signer, "sign", (rpc) => rpc.PdfPrepare({ revision: source, options: resolved }), {
              handles: [source.handle],
              retain: ({ previewRevision }) => [previewRevision.handle],
              orphan: (rpc, prepared) =>
                rpc
                  .DocumentsRelease({ handle: prepared.previewRevision.handle })
                  .pipe(Effect.ensuring(abandon(prepared))),
              rollback,
            }).pipe(
              Effect.tap((prepared) =>
                claimPrepared(prepared, 1).pipe(
                  Effect.andThen(
                    Scope.addFinalizer(
                      rollback,
                      claimPrepared(prepared, -1).pipe(Effect.andThen(reconcile)),
                    ),
                  ),
                  Effect.uninterruptible,
                ),
              ),
            ),
          () =>
            Ref.update(holds, (held) => ({ ...held, preparing: held.preparing - 1 })).pipe(
              Effect.andThen(reconcile),
            ),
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
          Effect.result,
        );
        return { ...item, revision, rendered };
      });
      const confirm = (
        preparationId: PreparationId,
        delivery: Pick<Binding<PdfReceipt>, "rollback" | "taken"> = {},
      ) =>
        call(signer, "sign", (rpc) => rpc.PdfConfirm({ preparationId }), {
          receipt: {
            group: preparationId,
            handle: ({ signedRevision }) => signedRevision.handle,
            release: (rpc) => releasePreparation(rpc, preparationId),
          },
          orphan: (rpc, { signedRevision }) =>
            rpc.DocumentsRelease({ handle: signedRevision.handle }),
          ...delivery,
        });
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
      const untrackBatch = (batchId: string) =>
        Ref.modify(batchRevisions, (tracked) => {
          const next = new Map(tracked);
          next.delete(batchId);
          return [tracked.get(batchId) ?? new Set<Handle>(), next];
        }).pipe(Effect.flatMap((handles) => settleAll([...handles].map(forgetCopy))));
      const batchGone = (exit: Exit.Exit<unknown, unknown>) =>
        Exit.isSuccess(exit) ||
        Exit.findErrorOption(exit).pipe(
          Option.exists((error) => Schema.is(LocalError)(error) && error.code === "batchUnknown"),
        );
      const trackEvent = (batchId: string, event: BatchEvent) =>
        event._tag === "snapshot"
          ? trackBatch(batchId, event.snapshot.items)
          : event._tag === "itemStateChanged"
            ? trackBatch(batchId, [event.item])
            : Effect.void;
      const batchProgress = (effect: Effect.Effect<BatchSnapshot, LocalError>) =>
        observe(
          "batch.progress",
          effect,
          (snapshot) => ({
            type: "batch.progress",
            status: snapshot.state,
            totalBucket: toPageBucket(snapshot.progress.total),
            completedBucket:
              snapshot.progress.signed > 0 ? toPageBucket(snapshot.progress.signed) : undefined,
          }),
          undefined,
        );
      const progress = (effect: Effect.Effect<BatchSnapshot, LocalError>) =>
        batchProgress(
          effect.pipe(Effect.tap((snapshot) => trackBatch(snapshot.batchId, snapshot.items))),
        );
      const client: Omit<LocalClientService, "fitPdf" | "withA1"> = {
        instanceId: Effect.map(hello, ({ instanceId }) => instanceId),
        capabilities: Effect.map(hello, ({ capabilities }) => capabilities),
        offscreenCanvas: Effect.map(hello, ({ offscreenCanvas }) => offscreenCanvas),
        onlineValidation: Effect.map(hello, ({ onlineValidation }) => onlineValidation),
        registerFonts: (fonts) =>
          Effect.suspend(() => {
            const backup = fonts.map((font) => ({ ...font, bytes: new Uint8Array(font.bytes) }));
            const replay = Ref.update(registeredFonts, (saved) => {
              const next = new Map(saved);
              for (const font of backup) next.set(fontKey(font), font);
              return next;
            });
            return tool("PdfComposeDocument", (rpc) => sendFonts(rpc, fonts), {
              orphan: () => replay,
            }).pipe(Effect.tap(() => replay));
          }),
        composeDocument: (input) =>
          withRollback(undefined, (rollback) =>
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
                      detail: formatIssue(issue),
                    }),
                ),
                Effect.flatMap((payload) =>
                  tool("PdfComposeDocument", (rpc) => rpc.PdfComposeDocument(payload), {
                    retain: retainRevision,
                    rollback,
                  }),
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
                format: Predicate.hasProperty(input, "markdown") ? "markdown" : "document",
                composeCode: Schema.is(LocalError)(cause)
                  ? (cause.composeCode ?? "unexpected")
                  : "unexpected",
              }),
            ),
          ),
        addPdfRubricFields: (revision, fields) =>
          onTools(revision, (local) =>
            tool(
              "PdfAddRubricFields",
              (rpc) => rpc.PdfAddRubricFields({ revision: local, fields }),
              { handles: [local.handle], retain: retainRevision },
            ),
          ),
        validationReportPdf: (report, options) =>
          tool("PdfValidationReport", (rpc) => rpc.PdfValidationReport({ report, options })),
        parseCsv: (bytes, options) =>
          readBytes("ParserParseCsv", "csv", bytes, (rpc, bytes) =>
            rpc.ParserParseCsv({ bytes, options }),
          ),
        writeCsv: (rows, options) =>
          observeParser(
            tool("ParserWriteCsv", (rpc) => rpc.ParserWriteCsv({ rows, options })),
            "csv",
            undefined,
          ),
        parseXlsx: (bytes, options) =>
          readBytes("ParserParseXlsx", "xlsx", bytes, (rpc, bytes) =>
            rpc.ParserParseXlsx({ bytes, options }),
          ),
        writeXlsx: (workbook) =>
          observeParser(
            tool("ParserWriteXlsx", (rpc) => rpc.ParserWriteXlsx({ workbook })),
            "xlsx",
            undefined,
          ),
        parseDocx: (bytes, options) =>
          readBytes("ParserParseDocx", "docx", bytes, (rpc, bytes) =>
            rpc.ParserParseDocx({ bytes, options }),
          ),
        parseRtf: (bytes, options) =>
          readBytes("ParserParseRtf", "rtf", bytes, (rpc, bytes) =>
            rpc.ParserParseRtf({ bytes, options }),
          ),
        scanXml: (bytes, options) =>
          readBytes("ParserScanXml", "xml", bytes, (rpc, bytes) =>
            rpc.ParserScanXml({ bytes, options }),
          ),
        zipList: (bytes, options) =>
          readBytes("ParserZipList", "zip", bytes, (rpc, bytes) =>
            rpc.ParserZipList({ bytes, options }),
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
          withRollback(undefined, (rollback) =>
            call(
              tools,
              "heavy",
              Effect.fnUntraced(function* (rpc: Rpc) {
                if (isBlob(bytes)) return yield* rpc.DocumentsOpenBlob({ blob: bytes });
                const parsed =
                  options === undefined
                    ? undefined
                    : yield* Schema.decodeUnknownEffect(DocumentOpenOptionsSchema)(options).pipe(
                        Effect.mapError(
                          LocalError.fromSchemaIssue("pdfReadFailed", "DocumentOpenOptions"),
                        ),
                      );
                const transfer = parsed?.transfer !== false && isDedicatedBuffer(bytes);
                return yield* rpc.DocumentsOpen({
                  bytes: transfer ? bytes : new Uint8Array(bytes),
                });
              }),
              { retain: retainRevision, rollback },
            ),
          ),
        documentDigest: (revision) =>
          callOwner(revision.handle, "heavy", (rpc) => rpc.DocumentsDigest({ revision })),
        exportDocument: (handle) =>
          callOwner(handle, "heavy", (rpc) => rpc.DocumentsExport({ handle })),
        exportZip: (entries, options) =>
          Effect.gen(function* () {
            const signed = yield* Effect.filter(entries, ({ handle }) => signer.owns(handle));
            const lane = signed.length * 2 > entries.length ? signer : tools;
            const local = yield* Effect.forEach(entries, (entry) =>
              Effect.map(localHandle(lane, entry.handle), (handle) => ({ ...entry, handle })),
            );
            return yield* call(
              lane,
              "heavy",
              (rpc) => rpc.DocumentsExportZip({ entries: local, ...options }),
              { handles: local.map(({ handle }) => handle) },
            );
          }),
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
            ).pipe(Effect.ensuring(forgetCopy(handle)), Effect.ensuring(lane.forget(handle))),
          ),

        inspectPdf: (handle) =>
          localHandle(tools, handle).pipe(
            Effect.flatMap((local) =>
              call(tools, "interactive", (rpc) => rpc.PdfInspect({ handle: local }), {
                handles: [local],
              }),
            ),
          ),
        optimizePdf: (revision, options) =>
          onTools(revision, (local) =>
            tool("PdfOptimize", (rpc) => rpc.PdfOptimize({ revision: local, options }), {
              handles: [local.handle],
              retain: retainResult,
            }),
          ),
        transformPdf: (revision, steps, options) =>
          onTools(revision, (local) =>
            tool("PdfTransform", (rpc) => rpc.PdfTransform({ revision: local, steps, options }), {
              handles: [local.handle],
              retain: retainResult,
            }),
          ),
        splitPdf: (revision, plan, options) =>
          onTools(revision, (local) =>
            tool("PdfSplit", (rpc) => rpc.PdfSplit({ revision: local, plan, options }), {
              handles: [local.handle],
              retain: ({ revisions }) => revisions.map(({ handle }) => handle),
            }),
          ),
        readPage: (input) =>
          localHandle(tools, input.handle).pipe(
            Effect.flatMap((handle) =>
              tool("PdfReadPage", (rpc) => rpc.PdfReadPage({ ...input, handle }), {
                handles: [handle],
              }),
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
              tool("PdfMerge", (rpc) => rpc.PdfMerge({ sources: local, options }), {
                handles: local.map(({ revision }) => revision.handle),
                retain: retainRevision,
              }),
            ),
          ),
        redactPdf: (revision, request) =>
          onTools(revision, (local) =>
            tool("PdfRedact", (rpc) => rpc.PdfRedact({ revision: local, request }), {
              handles: [local.handle],
              retain: retainResult,
            }),
          ),
        sanitizePdf: (revision, options) =>
          onTools(revision, (local) =>
            tool("PdfSanitize", (rpc) => rpc.PdfSanitize({ revision: local, options }), {
              handles: [local.handle],
              retain: retainResult,
            }),
          ),
        decryptPdf: (revision, password) =>
          onTools(revision, (local) =>
            tool("PdfDecrypt", (rpc) => rpc.PdfDecrypt({ revision: local, password }), {
              handles: [local.handle],
              retain: retainRevision,
            }),
          ),
        optimizePdfToTarget: (revision, targetMaxBytes, options) =>
          onTools(revision, (local) =>
            tool(
              "PdfOptimizeToTarget",
              (rpc) => rpc.PdfOptimizeToTarget({ revision: local, targetMaxBytes, options }),
              { handles: [local.handle], retain: retainResult },
            ),
          ),
        renderPage: (input) =>
          withRollback(undefined, (rollback) =>
            observe(
              "pdf.render",
              Effect.gen(function* () {
                const handle = yield* localHandle(tools, input.handle);
                const delivery = yield* bitmapDelivery(rollback);
                return yield* tool(
                  "PdfRenderPage",
                  (rpc) =>
                    rpc
                      .PdfRenderPage({ ...input, handle })
                      .pipe(Effect.provideService(BitmapDelivery, delivery)),
                  {
                    kind: input.priority === "thumbnail" ? "thumbnail" : "interactive",
                    handles: [handle],
                  },
                );
              }),
              ({ diagnostics }) => ({
                type: "pdf.rendered",
                pageBucket: toPageBucket(input.pageIndex + 1),
                unsupportedFeatures: [
                  ...new Set(diagnostics.unsupportedFeatures.map(classifyUnsupportedFeature)),
                ].slice(0, 32),
              }),
              undefined,
            ),
          ),
        openA1: (input) => openA1(input),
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
              tool("PdfCompare", (rpc) => rpc.PdfCompare({ sent: a, returned: b, options }), {
                handles: [a.handle, b.handle],
              }),
            ),
          ),
        preparePdf: (revision, options) =>
          withRollback(undefined, (rollback) =>
            observe(
              "pdf.prepare",
              prepareWith(revision, options, rollback),
              undefined,
              signFailed("pades"),
            ),
          ),
        confirmPdf: (preparationId) =>
          Effect.flatMap(Deferred.make<void>(), (taken) =>
            withRollback(
              undefined,
              (rollback) =>
                observe(
                  "pdf.sign",
                  confirm(preparationId, { rollback, taken }),
                  (receipt) => ({
                    type: "pdf.signed",
                    format: "pades",
                    byteBucket: toByteBucket(receipt.signedRevision.byteLength),
                  }),
                  signFailed("pades"),
                ),
              () => Deferred.doneUnsafe(taken, Effect.void),
            ),
          ),
        releasePdf: (preparationId) =>
          call(
            signer,
            "control",
            (rpc) =>
              releasePreparation(rpc, preparationId).pipe(
                Effect.tap(() => signer.closeReceipt(preparationId)),
              ),
            { orphan: () => Effect.void },
          ),
        prepareBatch: (input) =>
          withRollback(undefined, (rollback) =>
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
                return yield* call(
                  signer,
                  "sign",
                  (rpc) => rpc.BatchPrepare({ ...input, documents }),
                  {
                    batch: ({ batchId }) => batchId,
                    orphan: (rpc, { batchId }) =>
                      rpc
                        .BatchCancel({ batchId })
                        .pipe(
                          Effect.andThen(rpc.BatchRelease({ batchId })),
                          Effect.ensuring(untrackBatch(batchId)),
                        ),
                    rollback,
                  },
                );
              }),
            ),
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
          run(() =>
            batchProgress(
              signer.call(
                "control",
                (rpc) =>
                  rpc.BatchRelease({ batchId }).pipe(
                    Effect.tap(({ items }) => trackBatch(batchId, items)),
                    Effect.onExit((exit) =>
                      batchGone(exit)
                        ? untrackBatch(batchId).pipe(Effect.ensuring(signer.forgetBatch(batchId)))
                        : Effect.void,
                    ),
                  ),
                { orphan: () => Effect.void },
              ),
            ),
          ),
        verifyPdf: (revision, options = {}) =>
          onTools(revision, (local) =>
            tool("PdfVerify", (rpc) => rpc.PdfVerify({ revision: local, options }), {
              handles: [local.handle],
            }),
          ),
        validatePdf: (revision, options) =>
          observe(
            "pdf.validate",
            onTools(revision, (local) =>
              tool("PdfValidate", (rpc) => rpc.PdfValidate({ revision: local, options }), {
                handles: [local.handle],
              }),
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
            open: (bytes, rollback) =>
              call(signer, "heavy", (rpc) => rpc.DocumentsOpen({ bytes: new Uint8Array(bytes) }), {
                retain: retainRevision,
                rollback,
              }),
          },
          { open: openA1, close: client.closeA1, details: client.a1Details },
          {
            prepare: prepareWith,
            confirm: (id) => confirm(id),
            release: client.releasePdf,
          },
        ),
      });
    }),
  );
