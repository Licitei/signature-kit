import {
  Cause,
  Clock,
  Duration,
  Effect,
  Exit,
  ManagedRuntime,
  Random,
  Redacted,
  Schema,
  Semaphore,
  Stream,
} from "effect";
import {
  createEventEmitter,
  classifyUnsupportedFeature,
  DiagnosticCode,
  toByteBucket,
  toPageBucket,
  toEventErrorCode,
  TelemetryConfigSchema,
  EventListenerSchema,
} from "@signature-kit/engine/events";
import type {
  SignatureKitEventInput,
  TelemetryConfig,
  EventListener,
  ParserFormat,
} from "@signature-kit/engine/events";
import { LocalError, isDedicatedBuffer, signingOptions } from "@signature-kit/engine/rpc";
import type * as Rpc from "@signature-kit/engine/rpc";
import { LocalClient, localClientLayer } from "./client.js";
import { BROWSER_VERSION } from "./version.js";
import type { PageRenderOptions } from "./viewer.js";
export { mountPage, paintPageToCanvas, openViewer, paintThumbnail } from "./viewer.js";
export type {
  MountedPage,
  PageMatch,
  SearchOptions,
  MountPageOptions,
  PageRenderOptions,
} from "./viewer.js";
export type {
  SignatureKitEvent,
  EventListener,
  TelemetryConfig,
  UnsupportedFeatureCode,
} from "@signature-kit/engine/events";
export type {
  BatchEvent,
  A1Signer,
  A1SignDocument,
  A1Details,
  ValidationReport,
} from "@signature-kit/engine/rpc";

export type BinarySource = Blob | Uint8Array;

const BrowserClientOptionsSchema = Schema.Struct({
  createWorker: Schema.declare((value): value is () => Worker => typeof value === "function"),
  requestTimeoutMs: Schema.optional(Schema.Finite.check(Schema.isGreaterThan(0))),
  prewarmOnIdle: Schema.optional(Schema.Boolean),
  signal: Schema.optional(Schema.instanceOf(AbortSignal)),
  onEvent: Schema.optional(EventListenerSchema),
  telemetry: Schema.optional(
    Schema.Struct({
      ...TelemetryConfigSchema.fields,
      onEvent: Schema.optional(EventListenerSchema),
    }),
  ),
});
export type BrowserClientOptions = {
  readonly createWorker: () => Worker;
  readonly requestTimeoutMs?: number;
  readonly prewarmOnIdle?: boolean;
  readonly signal?: AbortSignal;
  readonly telemetry?: Partial<TelemetryConfig>;
  readonly onEvent?: EventListener;
};

type Resource<A> = A & {
  readonly close: () => Promise<void>;
  readonly [Symbol.asyncDispose]: () => Promise<void>;
};

const disposable = (release: () => Promise<void>) => {
  let closing: Promise<void> | undefined;
  const close = () => (closing ??= release());
  return { close, [Symbol.asyncDispose]: close };
};

export type A1Session = Resource<
  Rpc.A1SessionInfo & {
    readonly details: () => Promise<Rpc.A1Details>;
    readonly stampFacts: () => Promise<Rpc.StampFacts>;
  }
>;

export type PdfPreparation = Resource<
  Rpc.PdfPreparation & {
    readonly preview: PdfDocument;
    readonly confirm: () => Promise<SignedPdf>;
  }
>;

type SignRequest = Omit<Rpc.A1SignDocument, "pdf"> & {
  readonly session: Rpc.A1SessionBinding;
};
type ValidationSettings =
  | { readonly mode: "offline"; readonly at?: Date }
  | {
      readonly mode: "online";
      readonly at?: Date;
      readonly network: {
        readonly timeoutMs?: number;
        readonly hosts: readonly [string, ...string[]];
        readonly maxFetches?: number;
      };
    };
export type PdfDocument = Resource<{
  readonly revision: Rpc.RevisionRef;
  readonly export: () => Promise<Uint8Array<ArrayBuffer>>;
  readonly digest: () => Promise<string>;
  readonly inspect: () => Promise<Rpc.PdfInspection>;
  readonly readPage: (pageIndex: number, signal?: AbortSignal) => Promise<Rpc.PdfReadPageResult>;
  readonly renderPage: (options?: PageRenderOptions) => Promise<Rpc.PdfPageBitmap>;
  readonly signatureFields: () => Promise<Rpc.PdfSignatureFields>;
  readonly addSignatureFields: (fields: Rpc.PdfNewSignatureFields) => Promise<PdfDocument>;
  readonly addRubricFields: (fields: Rpc.PdfRubricFields) => Promise<PdfDocument>;
  readonly placementContext: (pageIndexes?: ReadonlyArray<number>) => Promise<Rpc.PlacementContext>;
  readonly prepare: (request: SignRequest) => Promise<PdfPreparation>;
  readonly sign: (request: SignRequest) => Promise<SignedPdf>;
  readonly verify: (options?: Rpc.PdfVerifyOptions) => Promise<Rpc.PdfVerificationReport>;
  readonly compare: (
    returned: PdfDocument,
    options?: Rpc.PdfVerifyOptions,
  ) => Promise<Rpc.ComparisonReport>;
  readonly validate: (options?: ValidationSettings) => Promise<Rpc.ValidationReport>;
  readonly optimize: (options?: Rpc.PdfOptimizeInput["options"]) => Promise<PdfDocument>;
  readonly optimizeToTarget: (
    targetMaxBytes: number,
    options?: Rpc.PdfOptimizeToTargetInput["options"],
  ) => Promise<PdfDocument>;
  readonly transform: (
    steps: Rpc.PdfTransformInput["steps"],
    options?: Rpc.PdfTransformInput["options"],
  ) => Promise<PdfDocument>;
  readonly split: (
    plan: Rpc.PdfSplitInput["plan"],
    options?: Rpc.PdfSplitInput["options"],
  ) => Promise<ReadonlyArray<PdfDocument & { readonly overBudget: boolean }>>;
  // [allow-string-secret: wrapped at the Promise boundary]
  readonly decrypt: (password: string) => Promise<PdfDocument>;
}>;
export type SignedPdf = PdfDocument & { readonly receipt: Rpc.PdfReceipt };

export type BrowserParsers = {
  readonly parseCsv: (source: BinarySource, options?: Rpc.CsvOptions) => Promise<Rpc.CsvDocument>;
  readonly writeCsv: (
    rows: ReadonlyArray<ReadonlyArray<string>>,
    options?: Rpc.CsvWriteOptions,
  ) => Promise<Uint8Array>;
  readonly parseXlsx: (
    source: BinarySource,
    options?: Rpc.OfficeLimits,
  ) => Promise<Rpc.XlsxWorkbook>;
  readonly writeXlsx: (workbook: Rpc.XlsxWriteWorkbook) => Promise<Uint8Array>;
  readonly parseDocx: (
    source: BinarySource,
    options?: Rpc.OfficeLimits,
  ) => Promise<Rpc.DocxDocument>;
  readonly parseRtf: (source: BinarySource, options?: Rpc.RtfLimits) => Promise<Rpc.RtfDocument>;
  readonly scanXml: (source: BinarySource, options?: Rpc.XmlLimits) => Promise<Rpc.ScannedXml>;
  readonly zipList: (
    source: BinarySource,
    options?: Rpc.ZipLimits,
  ) => Promise<ReadonlyArray<Rpc.ZipEntryMetadata>>;
  readonly zipReadEntry: (
    source: BinarySource,
    name: string,
    options?: Rpc.ZipLimits,
  ) => Promise<Uint8Array>;
  readonly zipCreate: (
    entries: ReadonlyArray<Rpc.ZipCreateInputEntry>,
    options?: Rpc.ZipCreateOptions,
  ) => Promise<Uint8Array>;
  readonly zipExtract: (
    source: BinarySource,
    options?: Rpc.ZipLimits,
  ) => Promise<ReadonlyArray<Rpc.ZipExtractedEntry>>;
  readonly extractText: (
    source: BinarySource,
    options?: Rpc.ExtractTextOptions,
  ) => Promise<Rpc.ExtractedText>;
};

type CertificateUpload = {
  readonly pfx: BinarySource;
  // [allow-string-secret: wrapped at the Promise boundary]
  readonly password: string;
  readonly validateValidity?: boolean;
};
export type BrowserClient = Resource<
  BrowserParsers &
    Rpc.OperationalCapabilities & {
      readonly instanceId: string;
      readonly closed: boolean;
      readonly readA1: (input: CertificateUpload) => Promise<Rpc.A1Details>;
      readonly withA1: <A>(
        input: CertificateUpload,
        use: (signer: Rpc.A1Signer) => Promise<A>,
      ) => Promise<A>;
      readonly composePdfBytes: (
        input: Rpc.PdfComposeDocumentInput,
      ) => Promise<Uint8Array<ArrayBuffer>>;
      readonly fitPdf: (
        source: BinarySource,
        settings: {
          readonly maxBytes: number;
          readonly split?: boolean;
          readonly options?: Rpc.PdfOptimizeToTargetInput["options"];
        },
      ) => Promise<{
        readonly parts: ReadonlyArray<{
          readonly bytes: Uint8Array<ArrayBuffer>;
          readonly overBudget: boolean;
        }>;
        readonly achieved: boolean;
      }>;
      readonly capabilities: ReadonlyArray<Rpc.ToolMethod>;
      readonly onEvent: (listener: EventListener) => () => void;
      readonly parsers: BrowserParsers;
      readonly prewarm: () => Promise<void>;
      readonly openDocument: (source: BinarySource) => Promise<PdfDocument>;
      readonly openPdf: (source: BinarySource) => Promise<PdfDocument>;
      readonly composeDocument: (input: Rpc.PdfComposeDocumentInput) => Promise<PdfDocument>;
      readonly composePdf: (input: Rpc.PdfComposeInput) => Promise<PdfDocument>;
      readonly validationReportPdf: (
        report: Rpc.ValidationReport,
        options?: Rpc.ValidationReportPdfOptions,
      ) => Promise<Uint8Array<ArrayBuffer>>;
      readonly openA1: {
        (input: CertificateUpload): Promise<A1Session>;
        (
          pfx: BinarySource,
          // [allow-string-secret: wrapped at the Promise boundary]
          password: string,
          options?: { readonly validateValidity?: boolean },
        ): Promise<A1Session>;
      };
      readonly mergePdfs: (
        sources: Rpc.PdfMergeInput["sources"],
        options?: Rpc.PdfMergeInput["options"],
      ) => Promise<PdfDocument>;
      readonly prepareBatch: (input: Rpc.BatchPrepareInput) => Promise<Rpc.BatchSnapshot>;
      readonly confirmBatch: (
        id: string,
        selection: Rpc.BatchSelection,
      ) => Promise<Rpc.BatchSnapshot>;
      readonly retryBatch: (id: string, items: Rpc.BatchItemIds) => Promise<Rpc.BatchSnapshot>;
      readonly cancelBatch: (id: string) => Promise<Rpc.BatchSnapshot>;
      readonly batchSnapshot: (id: string) => Promise<Rpc.BatchSnapshot>;
      readonly batchEvents: (id: string) => AsyncIterable<Rpc.BatchEvent>;
      readonly releaseBatch: (id: string) => Promise<Rpc.BatchSnapshot>;
      readonly deleteBatch: (id: string) => Promise<void>;
    }
>;

const read = async (source: BinarySource) =>
  "arrayBuffer" in source ? new Uint8Array(await source.arrayBuffer()) : source;
type Details = SignatureKitEventInput extends infer Event
  ? Event extends SignatureKitEventInput
    ? Omit<Event, "operationId" | "timestamp" | "durationMs" | "browserVersion">
    : never
  : never;
const Diagnostics = Schema.Struct({
  diagnostics: Schema.Array(Schema.Struct({ code: DiagnosticCode })),
});
const validationSettings = (options: ValidationSettings): Rpc.ValidationOptions => {
  if (options.mode === "offline") return options;
  const { timeoutMs, ...network } = options.network;
  return {
    ...options,
    network: {
      ...network,
      timeout: timeoutMs === undefined ? undefined : Duration.millis(timeoutMs),
    },
  };
};

export const openClient = async (options: BrowserClientOptions): Promise<BrowserClient> => {
  const { signal, requestTimeoutMs, createWorker, prewarmOnIdle, telemetry, onEvent } = options;
  signal?.throwIfAborted();
  if (!Schema.is(BrowserClientOptionsSchema)(options))
    return Promise.reject(new LocalError({ code: "protocolMismatch" }));
  const listeners = new Set<EventListener>();
  if (onEvent !== undefined) listeners.add(onEvent);
  if (telemetry?.onEvent !== undefined) listeners.add(telemetry.onEvent);
  const emitter = createEventEmitter({
    ...(telemetry ?? { sampleRate: 1 }),
    onEvent: (event) => {
      for (const listener of listeners)
        Promise.resolve(event)
          .then(listener)
          .catch(() => undefined);
    },
  });
  const runtime = ManagedRuntime.make(
    localClientLayer(createWorker, {
      requestTimeout:
        requestTimeoutMs === undefined ? undefined : Duration.millis(requestTimeoutMs),
      prewarmOnIdle,
    }),
  );
  const lifetime = new AbortController();
  const abort = () => {
    void resource.close();
  };
  const resource = disposable(async () => {
    signal?.removeEventListener("abort", abort);
    lifetime.abort();
    listeners.clear();
    await runtime.dispose();
  });
  const run = <A, E, R extends LocalClient>(
    effect: Effect.Effect<A, E, R>,
    success?: (value: A) => Details,
    failure?: (error: unknown) => Details,
    requestSignal?: AbortSignal,
  ): Promise<A> => {
    if (lifetime.signal.aborted) return Promise.reject(new LocalError({ code: "runtimeClosed" }));
    const observed =
      listeners.size === 0
        ? effect
        : Effect.gen(function* () {
            const [duration, exit] = yield* Effect.timed(Effect.exit(effect));
            const timestamp = yield* Clock.currentTimeMillis;
            const nonce = yield* Random.nextIntBetween(0, 2 ** 31);
            const common = {
              operationId: timestamp.toString(36) + "-" + nonce.toString(36),
              timestamp,
              durationMs: Duration.toMillis(duration),
              browserVersion: BROWSER_VERSION,
            };
            if (Exit.isSuccess(exit)) {
              if (success !== undefined) emitter.emit({ ...common, ...success(exit.value) });
            } else if (!Cause.hasInterruptsOnly(exit.cause)) {
              const error = Cause.squash(exit.cause);
              emitter.emit({
                ...common,
                ...(failure?.(error) ?? { type: "worker.error", code: toEventErrorCode(error) }),
              });
            }
            return yield* exit;
          });
    return runtime.runPromise(observed, { signal: requestSignal ?? lifetime.signal });
  };
  const client = await run(
    Effect.service(LocalClient),
    () => ({ type: "worker.ready" }),
    undefined,
    signal,
  ).catch(async (error: unknown) => {
    await resource.close();
    return Promise.reject(signal?.aborted === true ? signal.reason : error);
  });
  signal?.addEventListener("abort", abort, { once: true });
  if (signal?.aborted === true) {
    await resource.close();
    return Promise.reject(signal.reason);
  }
  const release = (effect: Effect.Effect<void, LocalError>) =>
    lifetime.signal.aborted ? Promise.resolve() : run(effect);
  const generation = await run(Semaphore.make(1));
  const acquireA1 = async (
    input: CertificateUpload | BinarySource,
    // [allow-string-secret: wrapped at the Promise boundary]
    password?: string,
    validity?: { readonly validateValidity?: boolean },
  ): Promise<A1Session> => {
    const secret = "pfx" in input ? input.password : password;
    if (secret === undefined) return Promise.reject(new LocalError({ code: "wrongPassword" }));
    const bytes = await read("pfx" in input ? input.pfx : input);
    const info = await run(
      client.openA1({
        pfx: Redacted.make(isDedicatedBuffer(bytes) ? bytes : new Uint8Array(bytes)),
        password: Redacted.make(secret),
        validateValidity: "pfx" in input ? input.validateValidity : validity?.validateValidity,
      }),
      ({ profile }) => ({ type: "a1.opened", holderKind: profile.holderKind }),
      (error) => ({ type: "a1.failed", code: toEventErrorCode(error) }),
    );
    const binding = { sessionId: info.sessionId, generation: info.generation };
    return {
      ...info,
      details: () => run(client.a1Details(binding)),
      stampFacts: () => run(client.pdfStampFacts(binding)),
      ...disposable(() => release(client.closeA1(info.generation))),
    };
  };
  const signFailed = (error: unknown): Details => ({
    type: "pdf.signFailed",
    format: "pades",
    code: toEventErrorCode(error),
  });
  const document = (revision: Rpc.RevisionRef): PdfDocument => {
    const { handle } = revision;
    const prepare = async (request: SignRequest): Promise<PdfPreparation> => {
      const options = signingOptions(request, request.session);
      if (options === undefined) return Promise.reject(new LocalError({ code: "fieldNotFound" }));
      const { appearance, policy } = options;
      const prepared = await run(client.preparePdf(revision, options), undefined, signFailed);
      const preview = document(prepared.previewRevision);
      const confirm = () =>
        run(
          client.confirmPdf(prepared.preparationId),
          (receipt) => ({
            type: "pdf.signed",
            format: "pades",
            policy,
            byteBucket: toByteBucket(receipt.signedRevision.byteLength),
            appearanceKind: appearance.kind === "stampConfig" ? "stamp" : appearance.kind,
            stampPreset:
              appearance.kind === "stampConfig" && typeof appearance.config === "string"
                ? appearance.config
                : undefined,
          }),
          signFailed,
        ).then((receipt) => ({ ...document(receipt.signedRevision), receipt }));
      return {
        ...prepared,
        preview,
        confirm,
        ...disposable(() =>
          Promise.all([release(client.releasePdf(prepared.preparationId)), preview.close()]).then(
            () => undefined,
          ),
        ),
      };
    };
    return {
      revision,
      export: () => run(client.exportDocument(handle)),
      digest: () => run(client.documentDigest(revision)),
      inspect: () => run(client.inspectPdf(handle)),
      readPage: (pageIndex, signal) =>
        run(client.readPage({ handle, pageIndex }), undefined, undefined, signal),
      renderPage: ({ pageIndex = 0, scale = 1, rotation, signal } = {}) =>
        run(
          client.renderPage({ handle, pageIndex, scale, rotation }),
          ({ diagnostics }) => ({
            type: "pdf.rendered",
            unsupportedFeatures: [
              ...new Set(diagnostics.unsupportedFeatures.map(classifyUnsupportedFeature)),
            ].slice(0, 32),
            pageBucket: toPageBucket(pageIndex + 1),
            byteBucket: toByteBucket(revision.byteLength),
          }),
          undefined,
          signal,
        ),
      signatureFields: () => run(client.pdfSignatureFields(revision)),
      addSignatureFields: (fields) =>
        run(client.addPdfSignatureFields(revision, fields)).then(document),
      addRubricFields: (fields) => run(client.addPdfRubricFields(revision, fields)).then(document),
      placementContext: (pages) => run(client.pdfPlacementContext(revision, pages)),
      prepare,
      sign: async (request) => {
        await using preparation = await prepare(request);
        return await preparation.confirm();
      },
      verify: (options) => run(client.verifyPdf(revision, options)),
      compare: (returned, options) => run(client.comparePdf(revision, returned.revision, options)),
      validate: (options = { mode: "offline" }) =>
        run(client.validatePdf(revision, validationSettings(options)), (report) => ({
          type: "pdf.validated",
          check: "pdf",
          status: report.verdict.status,
          mode: report.mode,
          byteBucket: toByteBucket(revision.byteLength),
          issueCodes: report.issues.slice(0, 64).map((issue) => issue.code),
          ltvLevels: report.signatures
            .flatMap(({ ltv }) => (ltv.level === undefined ? [] : [ltv.level]))
            .slice(0, 64),
        })),
      optimize: (options) =>
        run(client.optimizePdf(revision, options)).then((result) => document(result.revision)),
      optimizeToTarget: (targetMaxBytes, options) =>
        run(client.optimizePdfToTarget(revision, targetMaxBytes, options)).then((result) =>
          document(result.revision),
        ),
      transform: (steps, options) =>
        run(client.transformPdf(revision, steps, options)).then((result) =>
          document(result.revision),
        ),
      split: (plan, options) =>
        run(client.splitPdf(revision, plan, options)).then((result) =>
          result.revisions.map((part, index) => ({
            ...document(part),
            overBudget: result.overBudget.includes(index),
          })),
        ),
      decrypt: (password) =>
        run(client.decryptPdf(revision, Redacted.make(password))).then(document),
      ...disposable(() => release(client.releaseDocument(handle))),
    };
  };
  const openDocument = async (source: BinarySource) =>
    document(
      await run(client.openDocument(await read(source), { transfer: "arrayBuffer" in source })),
    );
  const withA1: BrowserClient["withA1"] = (input, use) =>
    run(
      generation.withPermit(
        Effect.promise(async () => {
          await using session = await acquireA1(input);
          const documents = await run(Semaphore.make(1));
          const signPdf: Rpc.A1Signer["signPdf"] = ({ pdf, ...request }) =>
            run(
              documents.withPermit(
                Effect.promise(async () => {
                  await using source = await openDocument(pdf);
                  await using signed = await source.sign({ ...request, session });
                  return { pdf: await signed.export(), receipt: signed.receipt };
                }),
              ),
            );
          await using _drain = disposable(() => run(documents.withPermit(Effect.void)));
          return await use({ profile: session.profile, details: session.details, signPdf });
        }),
      ),
    );
  const composeDocument = (input: Rpc.PdfComposeDocumentInput) => {
    const format = "markdown" in input ? "markdown" : "document";
    return run(
      client.composeDocument(input),
      (revision) => ({
        type: "pdf.composed",
        format,
        byteBucket: toByteBucket(revision.byteLength),
        letterheadDesign: "markdown" in input ? input.letterhead?.design : undefined,
        conformance: "options" in input ? input.options?.conformance : undefined,
      }),
      (error) => ({
        type: "pdf.composeFailed",
        format,
        composeCode: Schema.is(LocalError)(error)
          ? (error.composeCode ?? "unexpected")
          : "unexpected",
      }),
    ).then(document);
  };
  const parser = <A, E>(
    format: ParserFormat | undefined,
    size: number,
    effect: Effect.Effect<A, E>,
    describe?: (result: A) => Rpc.ExtractedText,
  ) =>
    run(
      effect,
      (result) => {
        const text = describe?.(result);
        const count = text?.sections.filter((section) => section.kind === "page").length;
        return {
          type: "parser.parsed",
          format: text?.format ?? format ?? "txt",
          byteBucket: toByteBucket(Schema.is(Schema.Uint8Array)(result) ? result.byteLength : size),
          pageBucket: count !== undefined && count > 0 ? toPageBucket(count) : undefined,
          diagnosticCodes: Schema.is(Diagnostics)(result)
            ? [...new Set(result.diagnostics.map((d) => d.code))]
            : [],
        };
      },
      (error) => ({ type: "parser.failed", format, code: toEventErrorCode(error) }),
    );
  const parsers: BrowserParsers = {
    parseCsv: async (source, options) => {
      const bytes = await read(source);
      return parser("csv", bytes.byteLength, client.parseCsv(bytes, options));
    },
    writeCsv: (rows, options) => parser("csv", 0, client.writeCsv(rows, options)),
    parseXlsx: async (source, options) => {
      const bytes = await read(source);
      return parser("xlsx", bytes.byteLength, client.parseXlsx(bytes, options));
    },
    writeXlsx: (workbook) => parser("xlsx", 0, client.writeXlsx(workbook)),
    parseDocx: async (source, options) => {
      const bytes = await read(source);
      return parser("docx", bytes.byteLength, client.parseDocx(bytes, options));
    },
    parseRtf: async (source, options) => {
      const bytes = await read(source);
      return parser("rtf", bytes.byteLength, client.parseRtf(bytes, options));
    },
    scanXml: async (source, options) => {
      const bytes = await read(source);
      return parser("xml", bytes.byteLength, client.scanXml(bytes, options));
    },
    zipList: async (source, options) => {
      const bytes = await read(source);
      return parser("zip", bytes.byteLength, client.zipList(bytes, options));
    },
    zipReadEntry: async (source, name, options) => {
      const bytes = await read(source);
      return parser("zip", bytes.byteLength, client.zipReadEntry(bytes, name, options));
    },
    zipCreate: (entries, options) => parser("zip", 0, client.zipCreate(entries, options)),
    zipExtract: async (source, options) => {
      const bytes = await read(source);
      return parser("zip", bytes.byteLength, client.zipExtract(bytes, options));
    },
    extractText: async (source, options) => {
      const bytes = await read(source);
      return parser(
        options?.format,
        bytes.byteLength,
        client.extractText(bytes, options),
        (result) => result,
      );
    },
  };
  const progress = (snapshot: Rpc.BatchSnapshot): Details => ({
    type: "batch.progress",
    status: snapshot.state,
    totalBucket: toPageBucket(snapshot.progress.total),
    completedBucket:
      snapshot.progress.signed > 0 ? toPageBucket(snapshot.progress.signed) : undefined,
  });
  return {
    ...resource,
    ...parsers,
    parsers,
    onEvent: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    get closed() {
      return lifetime.signal.aborted;
    },
    instanceId: client.instanceId,
    capabilities: client.capabilities,
    offscreenCanvas: client.offscreenCanvas,
    persistence: client.persistence,
    onlineValidation: client.onlineValidation,
    prewarm: () => run(client.prewarm()),
    openDocument,
    openPdf: openDocument,
    openA1: (...args: Parameters<typeof acquireA1>) =>
      run(generation.withPermit(Effect.promise(() => acquireA1(...args)))),
    withA1,
    readA1: async ({ pfx, password, validateValidity }) => {
      const bytes = await read(pfx);
      return run(
        client.readA1({
          pfx: Redacted.make(isDedicatedBuffer(bytes) ? bytes : new Uint8Array(bytes)),
          password: Redacted.make(password),
          validateValidity,
        }),
        ({ holderKind }) => ({ type: "a1.opened", holderKind }),
        (error) => ({ type: "a1.failed", code: toEventErrorCode(error) }),
      );
    },
    composePdfBytes: async (input) => {
      await using composed = await composeDocument(input);
      return await composed.export();
    },
    fitPdf: async (source, { maxBytes, split, options }) => {
      await using original = await openDocument(source);
      await using optimized = await original.optimizeToTarget(maxBytes, options);
      const overBudget = optimized.revision.byteLength > maxBytes;
      if (split !== true || !overBudget)
        return { parts: [{ bytes: await optimized.export(), overBudget }], achieved: !overBudget };
      const documents = await optimized.split({ kind: "maxBytes", maxBytes });
      await using _partsScope = disposable(async () => {
        await Promise.all(documents.map((part) => part.close()));
      });
      const parts = await run(
        Effect.forEach(documents, (part) =>
          Effect.map(client.exportDocument(part.revision.handle), (bytes) => ({
            bytes,
            overBudget: part.overBudget,
          })),
        ),
      );
      return { parts, achieved: parts.every((part) => !part.overBudget) };
    },
    composeDocument,
    composePdf: composeDocument,
    validationReportPdf: (report, options = { locale: "pt-BR" }) =>
      run(client.validationReportPdf(report, options)),
    mergePdfs: (sources, options) => run(client.mergePdfs(sources, options)).then(document),
    prepareBatch: (input) => run(client.prepareBatch(input), progress),
    confirmBatch: (id, selection) => run(client.confirmBatch(id, selection), progress),
    retryBatch: (id, items) => run(client.retryBatch(id, items), progress),
    cancelBatch: (id) => run(client.cancelBatch(id), progress),
    batchSnapshot: (id) => run(client.batchSnapshot(id), progress),
    releaseBatch: (id) => run(client.releaseBatch(id), progress),
    deleteBatch: (id) => run(client.deleteBatch(id)),
    batchEvents: (id) => Stream.toAsyncIterable(client.batchEvents(id)),
  };
};
export const createLocalClient = openClient;
export const openSigningClient = openClient;

export const createSharedClient = (options: BrowserClientOptions) => {
  let current:
    | {
        readonly opening: Promise<BrowserClient>;
        readonly controller: AbortController;
        client?: BrowserClient;
      }
    | undefined;
  let closing: Promise<void> | undefined;
  const get = (): Promise<BrowserClient> => {
    if (current !== undefined && current.client?.closed !== true) return current.opening;
    const controller = new AbortController();
    const signal =
      options.signal === undefined
        ? controller.signal
        : AbortSignal.any([controller.signal, options.signal]);
    const opening = openClient({ ...options, signal }).then(
      (client) => {
        if (current?.controller === controller) current.client = client;
        return client;
      },
      (error: unknown) => {
        if (current?.controller === controller) current = undefined;
        return Promise.reject(error);
      },
    );
    current = { opening, controller };
    return opening;
  };
  const dispose = () => {
    const active = current;
    if (active === undefined) return closing ?? Promise.resolve();
    current = undefined;
    active.controller.abort();
    closing = active.opening.then(
      (client) => client.close(),
      () => undefined,
    );
    return closing;
  };
  return { get, dispose };
};
