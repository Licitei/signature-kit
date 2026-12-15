import * as BrowserWorker from "@effect/platform-browser/BrowserWorker";
import {
  Context,
  Deferred,
  Effect,
  Function,
  Layer,
  Option,
  Redacted,
  Ref,
  Schema,
  Stream,
  Tracer,
} from "effect";
import type { Duration } from "effect";
import * as RpcClient from "effect/rpc/RpcClient";
import type { RpcClientError } from "effect/rpc/RpcClientError";
import {
  DocumentOpenOptionsSchema,
  isDedicatedBuffer,
  LocalTelemetry,
  LocalError,
  LocalRpcs,
  PROTOCOL_VERSION,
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
  PdfComposeInput,
  PdfInspection,
  PdfNewSignatureFields,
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
  OperationalCapabilities,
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
  ZipExtractedEntry,
  ZipLimits,
} from "@signature-kit/engine/rpc";

type ParserMethods = {
  readonly [K in keyof ParsersService]: (
    ...args: Parameters<ParsersService[K]>
  ) => Effect.Effect<Effect.Success<ReturnType<ParsersService[K]>>, LocalError | ParsersError>;
};

export class LocalClient extends Context.Service<
  LocalClient,
  OperationalCapabilities &
    ParserMethods & {
      readonly extractText: (
        bytes: Uint8Array,
        options?: ExtractTextOptions,
      ) => Effect.Effect<ExtractedText, LocalError | ParsersError>;
      readonly a1Details: (session: A1SessionBinding) => Effect.Effect<A1Details, LocalError>;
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
      readonly instanceId: InstanceId;
      readonly capabilities: ReadonlyArray<ToolMethod>;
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
        bytes: Uint8Array,
        options?: DocumentOpenOptions,
      ) => Effect.Effect<RevisionRef, LocalError>;
      readonly documentDigest: (revision: RevisionRef) => Effect.Effect<string, LocalError>;
      readonly exportDocument: (
        handle: Handle,
      ) => Effect.Effect<Uint8Array<ArrayBuffer>, LocalError>;
      readonly exportZip: (
        entries: ReadonlyArray<ZipExportEntry>,
        options?: DocumentsExportZipOptions,
      ) => Effect.Effect<Uint8Array<ArrayBuffer>, LocalError>;
      readonly extractZip: (
        bytes: Uint8Array,
        limits?: ZipLimits,
      ) => Effect.Effect<ReadonlyArray<ZipExtractedEntry>, LocalError>;
      readonly releaseDocument: (handle: Handle) => Effect.Effect<void, LocalError>;
      readonly composePdf: (input: PdfComposeInput) => Effect.Effect<RevisionRef, LocalError>;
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
      readonly collectTelemetry: () => Effect.Effect<void, LocalError>;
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
      ) => Effect.Effect<Uint8Array, LocalError>;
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
      readonly deleteBatch: (batchId: string) => Effect.Effect<void, LocalError>;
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

const LocalClientOptionsSchema = Schema.Struct({
  requestTimeout: Schema.optional(Schema.Duration),
  prewarmOnIdle: Schema.optional(Schema.Boolean),
});
export type LocalClientOptions = (typeof LocalClientOptionsSchema)["Type"];

const rpcUnavailable = ({ reason }: RpcClientError) =>
  Effect.fail(new LocalError({ code: "workerUnavailable", workerReason: reason._tag }));

const withTimeout =
  (duration: Duration.Input) =>
  <A, E>(effect: Effect.Effect<A, E>): Effect.Effect<A, E | LocalError> =>
    effect.pipe(
      Effect.timeoutOrElse({
        duration,
        orElse: () =>
          Effect.fail(
            new LocalError({ code: "workerUnavailable", workerReason: "requestDeadline" }),
          ),
      }),
    );

const copyA1Input = ({ pfx, password, validateValidity }: A1OpenInput): A1OpenInput => ({
  pfx: Redacted.make(new Uint8Array(Redacted.value(pfx))),
  password,
  validateValidity,
});

export const localClientLayer = (createWorker: () => Worker, options: LocalClientOptions = {}) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const worker = yield* Effect.acquireRelease(
        Effect.try({
          try: createWorker,
          catch: () =>
            new LocalError({ code: "workerUnavailable", workerReason: "workerCreation" }),
        }),
        (worker) => Effect.sync(() => worker.terminate()),
      );
      const deadline = withTimeout(options.requestTimeout ?? "30 seconds");
      return Layer.effect(
        LocalClient,
        Effect.gen(function* () {
          const telemetry = Option.getOrUndefined(yield* Effect.serviceOption(LocalTelemetry));
          const tracer = yield* Tracer.Tracer;
          const trace = telemetry === undefined ? Function.identity : Effect.withTracer(tracer);
          const rpc = yield* RpcClient.make(LocalRpcs, {
            spanPrefix: "local.client",
            disableTracing: telemetry === undefined,
          });
          const {
            instanceId,
            capabilities,
            version,
            telemetry: workerTelemetry,
            offscreenCanvas,
            persistence,
            onlineValidation,
          } = yield* trace(
            deadline(
              rpc
                .Hello({ version: PROTOCOL_VERSION })
                .pipe(Effect.catchTag("RpcClientError", rpcUnavailable)),
            ),
          );
          if (version !== PROTOCOL_VERSION || workerTelemetry !== (telemetry !== undefined))
            return yield* new LocalError({ code: "protocolMismatch" });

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
            Effect.acquireUseRelease(
              admit,
              () => trace(deadline(request())),
              () => settle,
            );
          const parserCall = <A>(
            request: () => Effect.Effect<A, LocalError | ParsersError | RpcClientError>,
          ) => run(() => request().pipe(Effect.catchTag("RpcClientError", rpcUnavailable)));
          const call = <A>(request: () => Effect.Effect<A, LocalError | RpcClientError>) =>
            run(() => request().pipe(Effect.catchTag("RpcClientError", rpcUnavailable)));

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
              Effect.andThen(call(() => rpc.Prewarm(undefined))),
              Effect.ignore,
              Effect.forkScoped,
            );
          }

          return LocalClient.of({
            instanceId,
            capabilities,
            offscreenCanvas,
            persistence,
            onlineValidation,
            composeDocument: (input) => call(() => rpc.PdfComposeDocument(input)),
            addPdfRubricFields: (revision, fields) =>
              call(() => rpc.PdfAddRubricFields({ revision, fields })),
            validationReportPdf: (report, options) =>
              run(() =>
                rpc
                  .PdfValidationReport({ report, options })
                  .pipe(Effect.catchTag("RpcClientError", rpcUnavailable)),
              ),
            parseCsv: (bytes, options) => parserCall(() => rpc.ParserParseCsv({ bytes, options })),
            writeCsv: (rows, options) => parserCall(() => rpc.ParserWriteCsv({ rows, options })),
            parseXlsx: (bytes, options) =>
              parserCall(() => rpc.ParserParseXlsx({ bytes, options })),
            writeXlsx: (workbook) => parserCall(() => rpc.ParserWriteXlsx({ workbook })),
            parseDocx: (bytes, options) =>
              parserCall(() => rpc.ParserParseDocx({ bytes, options })),
            parseRtf: (bytes, options) => parserCall(() => rpc.ParserParseRtf({ bytes, options })),
            scanXml: (bytes, options) => parserCall(() => rpc.ParserScanXml({ bytes, options })),
            zipList: (bytes, options) => parserCall(() => rpc.ParserZipList({ bytes, options })),
            zipReadEntry: (bytes, name, options) =>
              parserCall(() => rpc.ParserZipReadEntry({ bytes, name, options })),
            zipCreate: (entries, options) =>
              parserCall(() => rpc.ParserZipCreate({ entries, options })),
            zipExtract: (bytes, options) =>
              parserCall(() => rpc.ParserZipExtract({ bytes, options })),
            extractText: (bytes, options) =>
              parserCall(() => rpc.ParserExtractText({ bytes, options })),
            prewarm: () => call(() => rpc.Prewarm(undefined)),
            openDocument: (bytes, options) =>
              call(() =>
                Effect.gen(function* () {
                  const parsed =
                    options === undefined
                      ? undefined
                      : yield* Schema.decodeUnknownEffect(DocumentOpenOptionsSchema)(options).pipe(
                          Effect.mapError(() => new LocalError({ code: "pdfReadFailed" })),
                        );
                  const transfer = parsed?.transfer === true && isDedicatedBuffer(bytes);
                  return yield* rpc.DocumentsOpen({
                    bytes: transfer ? bytes : new Uint8Array(bytes),
                  });
                }),
              ),
            documentDigest: (revision) => call(() => rpc.DocumentsDigest({ revision })),
            exportDocument: (handle) => call(() => rpc.DocumentsExport({ handle })),
            exportZip: (entries, options) =>
              call(() => rpc.DocumentsExportZip({ entries, ...options })),
            extractZip: (bytes, limits) =>
              call(() => rpc.ZipExtract({ bytes: new Uint8Array(bytes), limits })),
            releaseDocument: (handle) => call(() => rpc.DocumentsRelease({ handle })),
            composePdf: (input) => call(() => rpc.PdfCompose(input)),
            inspectPdf: (handle) => call(() => rpc.PdfInspect({ handle })),
            optimizePdf: (revision, options) => call(() => rpc.PdfOptimize({ revision, options })),
            transformPdf: (revision, steps, options) =>
              call(() => rpc.PdfTransform({ revision, steps, options })),
            splitPdf: (revision, plan, options) =>
              call(() => rpc.PdfSplit({ revision, plan, options })),
            readPage: (input) => call(() => rpc.PdfReadPage(input)),
            mergePdfs: (sources, options) => call(() => rpc.PdfMerge({ sources, options })),
            redactPdf: (revision, request) => call(() => rpc.PdfRedact({ revision, request })),
            sanitizePdf: (revision, options) => call(() => rpc.PdfSanitize({ revision, options })),
            decryptPdf: (revision, password) => call(() => rpc.PdfDecrypt({ revision, password })),
            optimizePdfToTarget: (revision, targetMaxBytes, options) =>
              call(() => rpc.PdfOptimizeToTarget({ revision, targetMaxBytes, options })),
            renderPage: (input) => call(() => rpc.PdfRenderPage(input)),
            openA1: (input) => call(() => rpc.A1Open(copyA1Input(input))),
            readA1: (input) => call(() => rpc.A1Read(copyA1Input(input))),
            closeA1: (generation) => call(() => rpc.A1Close({ generation })),
            a1Details: (session) => call(() => rpc.A1Details({ session })),
            collectTelemetry:
              telemetry === undefined
                ? () => Effect.void
                : () =>
                    call(() =>
                      rpc.TelemetryDrain(undefined).pipe(Effect.withTracerEnabled(false)),
                    ).pipe(Effect.flatMap(telemetry.receive)),
            pdfSignatureFields: (revision) => call(() => rpc.PdfSignatureFields({ revision })),
            pdfStampFacts: (session) => call(() => rpc.PdfStampFacts({ session })),
            addPdfSignatureFields: (revision, fields) =>
              call(() => rpc.PdfAddSignatureFields({ revision, fields })),
            pdfPlacementContext: (revision, pageIndexes) =>
              call(() => rpc.PdfPlacementContext({ revision, pageIndexes })),
            addPdfValidationData: (revision, evidence) =>
              call(() => rpc.PdfAddValidationData({ revision, evidence })),
            preparePdfDocumentTimestamp: (revision) =>
              call(() => rpc.PdfPrepareDocumentTimestamp({ revision })),
            addPdfDocumentTimestamp: (revision, token) =>
              call(() => rpc.PdfAddDocumentTimestamp({ revision, token })),
            comparePdf: (sent, returned, options = {}) =>
              call(() => rpc.PdfCompare({ sent, returned, options })),
            preparePdf: (revision, options) => call(() => rpc.PdfPrepare({ revision, options })),
            confirmPdf: (preparationId) => call(() => rpc.PdfConfirm({ preparationId })),
            releasePdf: (preparationId) => call(() => rpc.PdfRelease({ preparationId })),
            prepareBatch: (input) => call(() => rpc.BatchPrepare(input)),
            confirmBatch: (batchId, selection) =>
              call(() => rpc.BatchConfirm({ batchId, selection })),
            cancelBatch: (batchId) => call(() => rpc.BatchCancel({ batchId })),
            retryBatch: (batchId, itemIds) => call(() => rpc.BatchRetry({ batchId, itemIds })),
            batchSnapshot: (batchId) => call(() => rpc.BatchSnapshot({ batchId })),
            batchEvents: (batchId) =>
              Stream.unwrap(
                Effect.gen(function* () {
                  const pull = yield* Stream.toPull(
                    rpc.BatchEvents({ batchId }).pipe(
                      Stream.catchTag("RpcClientError", ({ reason }) =>
                        Stream.fail(
                          new LocalError({
                            code: "workerUnavailable",
                            workerReason: reason._tag,
                          }),
                        ),
                      ),
                    ),
                  );
                  let first = true;
                  return Stream.fromPull(
                    Effect.succeed(
                      Effect.acquireUseRelease(
                        admit,
                        () => {
                          if (!first) return pull;
                          first = false;
                          return deadline(pull);
                        },
                        () => settle,
                      ),
                    ),
                  ).pipe(Stream.interruptWhen(Deferred.await(closingSignal)));
                }),
              ),
            releaseBatch: (batchId) => call(() => rpc.BatchRelease({ batchId })),
            deleteBatch: (batchId) => call(() => rpc.BatchDelete({ batchId })),
            verifyPdf: (revision, options = {}) => call(() => rpc.PdfVerify({ revision, options })),
            validatePdf: (revision, options) =>
              run(() =>
                rpc
                  .PdfValidate({ revision, options })
                  .pipe(Effect.catchTag("RpcClientError", rpcUnavailable)),
              ),
          });
        }),
      ).pipe(
        Layer.provide(
          RpcClient.layerProtocolWorker({ size: 1, concurrency: 16 }).pipe(
            Layer.provide(BrowserWorker.layer(() => worker)),
            Layer.catchTag("WorkerError", ({ reason }) =>
              Layer.effect(
                RpcClient.Protocol,
                Effect.fail(
                  new LocalError({ code: "workerUnavailable", workerReason: reason._tag }),
                ),
              ),
            ),
          ),
        ),
      );
    }),
  );
