import { BROWSER_VERSION } from "./version.js";
import * as BrowserWorker from "@effect/platform-browser/BrowserWorker";
import { Context, Deferred, Effect, Layer, Redacted, Ref, Schema, Semaphore, Stream } from "effect";
import type { Duration } from "effect";
import * as RpcClient from "effect/rpc/RpcClient";
import { RpcClientError } from "effect/rpc/RpcClientError";
import {
  observe,
  observeParser,
  signFailed,
  a1Failed,
  classifyUnsupportedFeature,
  toByteBucket,
  toPageBucket,
  DocumentOpenOptionsSchema,
  isDedicatedBuffer,
  LocalError,
  LocalRpcs,
  makeWithA1,
  makeFitPdf,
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
  PdfInspection,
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

const rpcUnavailable = <E>(error: E | RpcClientError) =>
  Schema.is(RpcClientError)(error)
    ? new LocalError({ code: "workerUnavailable", workerReason: error.reason._tag })
    : error;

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
          const rpc = yield* RpcClient.make(LocalRpcs, { disableTracing: true });
          const { instanceId, capabilities, version, offscreenCanvas, onlineValidation } =
            yield* observe(
              deadline(
                rpc.Hello({ version: PROTOCOL_VERSION }).pipe(Effect.mapError(rpcUnavailable)),
              ),
              () => ({ type: "worker.ready" }),
              undefined,
              BROWSER_VERSION,
            );
          if (version !== PROTOCOL_VERSION)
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
              () => deadline(request()),
              () => settle,
            );
          const call = <A, E>(request: () => Effect.Effect<A, E | RpcClientError>) =>
            run(() => request().pipe(Effect.mapError(rpcUnavailable)));
          const tool = <A, E>(
            method: ToolMethod,
            request: () => Effect.Effect<A, E | RpcClientError>,
          ) =>
            capabilities.includes(method)
              ? call(request)
              : Effect.fail(new LocalError({ code: "operationUnavailable" }));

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

          const generation = yield* Semaphore.make(1);
          const prepare = (revision: RevisionRef, options: WorkerPrepareOptions) =>
            call(() => rpc.PdfPrepare({ revision, options }));
          const confirm = (preparationId: PreparationId) =>
            call(() => rpc.PdfConfirm({ preparationId }));
          const progress = (effect: Effect.Effect<BatchSnapshot, LocalError>) =>
            observe(
              effect,
              (snapshot) => ({
                type: "batch.progress",
                status: snapshot.state,
                totalBucket: toPageBucket(snapshot.progress.total),
                completedBucket:
                  snapshot.progress.signed > 0 ? toPageBucket(snapshot.progress.signed) : undefined,
              }),
              undefined,
              BROWSER_VERSION,
            );
          const client: Omit<LocalClient["Service"], "fitPdf" | "withA1"> = {
            instanceId,
            capabilities,
            offscreenCanvas,
            onlineValidation,
            composeDocument: (input) =>
              observe(
                tool("PdfComposeDocument", () => rpc.PdfComposeDocument(input)),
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
                BROWSER_VERSION,
              ),
            addPdfRubricFields: (revision, fields) =>
              tool("PdfAddRubricFields", () => rpc.PdfAddRubricFields({ revision, fields })),
            validationReportPdf: (report, options) =>
              tool("PdfValidationReport", () => rpc.PdfValidationReport({ report, options })),
            parseCsv: (bytes, options) =>
              observeParser(
                tool("ParserParseCsv", () => rpc.ParserParseCsv({ bytes, options })),
                "csv",
                bytes,
                BROWSER_VERSION,
              ),
            writeCsv: (rows, options) =>
              observeParser(
                tool("ParserWriteCsv", () => rpc.ParserWriteCsv({ rows, options })),
                "csv",
                undefined,
                BROWSER_VERSION,
              ),
            parseXlsx: (bytes, options) =>
              observeParser(
                tool("ParserParseXlsx", () => rpc.ParserParseXlsx({ bytes, options })),
                "xlsx",
                bytes,
                BROWSER_VERSION,
              ),
            writeXlsx: (workbook) =>
              observeParser(
                tool("ParserWriteXlsx", () => rpc.ParserWriteXlsx({ workbook })),
                "xlsx",
                undefined,
                BROWSER_VERSION,
              ),
            parseDocx: (bytes, options) =>
              observeParser(
                tool("ParserParseDocx", () => rpc.ParserParseDocx({ bytes, options })),
                "docx",
                bytes,
                BROWSER_VERSION,
              ),
            parseRtf: (bytes, options) =>
              observeParser(
                tool("ParserParseRtf", () => rpc.ParserParseRtf({ bytes, options })),
                "rtf",
                bytes,
                BROWSER_VERSION,
              ),
            scanXml: (bytes, options) =>
              observeParser(
                tool("ParserScanXml", () => rpc.ParserScanXml({ bytes, options })),
                "xml",
                bytes,
                BROWSER_VERSION,
              ),
            zipList: (bytes, options) =>
              observeParser(
                tool("ParserZipList", () => rpc.ParserZipList({ bytes, options })),
                "zip",
                bytes,
                BROWSER_VERSION,
              ),
            zipReadEntry: (bytes, name, options) =>
              observeParser(
                tool("ParserZipReadEntry", () => rpc.ParserZipReadEntry({ bytes, name, options })),
                "zip",
                bytes,
                BROWSER_VERSION,
              ),
            zipCreate: (entries, options) =>
              observeParser(
                tool("ParserZipCreate", () => rpc.ParserZipCreate({ entries, options })),
                "zip",
                undefined,
                BROWSER_VERSION,
              ),
            extractText: (bytes, options) =>
              observeParser(
                tool("ParserExtractText", () => rpc.ParserExtractText({ bytes, options })),
                options?.format,
                bytes,
                BROWSER_VERSION,
                (value) => value,
              ),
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
            zipExtract: (bytes, limits) =>
              observeParser(
                tool("ZipExtract", () => rpc.ZipExtract({ bytes: new Uint8Array(bytes), limits })),
                "zip",
                bytes,
                BROWSER_VERSION,
              ),
            releaseDocument: (handle) => call(() => rpc.DocumentsRelease({ handle })),

            inspectPdf: (handle) => call(() => rpc.PdfInspect({ handle })),
            optimizePdf: (revision, options) =>
              tool("PdfOptimize", () => rpc.PdfOptimize({ revision, options })),
            transformPdf: (revision, steps, options) =>
              tool("PdfTransform", () => rpc.PdfTransform({ revision, steps, options })),
            splitPdf: (revision, plan, options) =>
              tool("PdfSplit", () => rpc.PdfSplit({ revision, plan, options })),
            readPage: (input) => tool("PdfReadPage", () => rpc.PdfReadPage(input)),
            mergePdfs: (sources, options) =>
              tool("PdfMerge", () => rpc.PdfMerge({ sources, options })),
            redactPdf: (revision, request) =>
              tool("PdfRedact", () => rpc.PdfRedact({ revision, request })),
            sanitizePdf: (revision, options) =>
              tool("PdfSanitize", () => rpc.PdfSanitize({ revision, options })),
            decryptPdf: (revision, password) =>
              tool("PdfDecrypt", () => rpc.PdfDecrypt({ revision, password })),
            optimizePdfToTarget: (revision, targetMaxBytes, options) =>
              tool("PdfOptimizeToTarget", () =>
                rpc.PdfOptimizeToTarget({ revision, targetMaxBytes, options }),
              ),
            renderPage: (input) =>
              observe(
                tool("PdfRenderPage", () => rpc.PdfRenderPage(input)),
                ({ diagnostics }) => ({
                  type: "pdf.rendered",
                  pageBucket: toPageBucket(input.pageIndex + 1),
                  unsupportedFeatures: [
                    ...new Set(diagnostics.unsupportedFeatures.map(classifyUnsupportedFeature)),
                  ].slice(0, 32),
                }),
                undefined,
                BROWSER_VERSION,
              ),
            openA1: (input) =>
              observe(
                call(() => rpc.A1Open(copyA1Input(input))),
                (info) => ({ type: "a1.opened", holderKind: info.profile.holderKind }),
                a1Failed,
                BROWSER_VERSION,
              ),
            readA1: (input) =>
              observe(
                call(() => rpc.A1Read(copyA1Input(input))),
                (info) => ({ type: "a1.opened", holderKind: info.holderKind }),
                a1Failed,
                BROWSER_VERSION,
              ),
            closeA1: (generation) => call(() => rpc.A1Close({ generation })),
            a1Details: (session) => call(() => rpc.A1Details({ session })),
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
              tool("PdfCompare", () => rpc.PdfCompare({ sent, returned, options })),
            preparePdf: (revision, options) =>
              observe(prepare(revision, options), undefined, signFailed("pades"), BROWSER_VERSION),
            confirmPdf: (preparationId) =>
              observe(
                confirm(preparationId),
                (receipt) => ({
                  type: "pdf.signed",
                  format: "pades",
                  byteBucket: toByteBucket(receipt.signedRevision.byteLength),
                }),
                signFailed("pades"),
                BROWSER_VERSION,
              ),
            releasePdf: (preparationId) => call(() => rpc.PdfRelease({ preparationId })),
            prepareBatch: (input) => progress(call(() => rpc.BatchPrepare(input))),
            confirmBatch: (batchId, selection) =>
              progress(call(() => rpc.BatchConfirm({ batchId, selection }))),
            cancelBatch: (batchId) => progress(call(() => rpc.BatchCancel({ batchId }))),
            retryBatch: (batchId, itemIds) =>
              progress(call(() => rpc.BatchRetry({ batchId, itemIds }))),
            batchSnapshot: (batchId) => progress(call(() => rpc.BatchSnapshot({ batchId }))),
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
            releaseBatch: (batchId) => progress(call(() => rpc.BatchRelease({ batchId }))),
            verifyPdf: (revision, options = {}) =>
              tool("PdfVerify", () => rpc.PdfVerify({ revision, options })),
            validatePdf: (revision, options) =>
              observe(
                tool("PdfValidate", () => rpc.PdfValidate({ revision, options })),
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
                BROWSER_VERSION,
              ),
          };
          const documents = {
            open: client.openDocument,
            release: client.releaseDocument,
            export: client.exportDocument,
          };
          const fit = makeFitPdf(documents, client.optimizePdfToTarget, client.splitPdf);
          return LocalClient.of({
            ...client,
            fitPdf: Effect.fn(function* (source, settings) {
              const original = yield* Effect.acquireRelease(
                client.openDocument(source),
                ({ handle }) => client.releaseDocument(handle).pipe(Effect.orDie),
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
              documents,
              { open: client.openA1, close: client.closeA1, details: client.a1Details },
              { prepare, confirm, release: client.releasePdf },
              BROWSER_VERSION,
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
