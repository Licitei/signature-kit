import {
  Cause,
  Clock,
  Duration,
  Effect,
  Exit,
  Layer,
  ManagedRuntime,
  Random,
  Redacted,
  Schema,
} from "effect";
import { Digest, SecureRandom, Signature } from "effect/crypto";
import { FetchHttpClient } from "effect/http";
import { openA1RawSigner, readA1Certificate } from "./a1-raw.js";
import { signDetachedCms, verifyDetachedCms } from "./cades.js";
import type { DetachedCmsVerificationOptions } from "./cades.js";
import { SignatureTimestampSchema } from "./cms/timestamp.js";
import { A1Sessions, Documents } from "./engine.js";
import { compose, ComposeOptionsSchema, Document, Page } from "./compose.js";
import type {
  ComposeDocument,
  ComposeFont,
  ComposeNode,
  ComposeOptions,
  ComposeRuntime,
} from "./compose.js";
import { ComposeError, ComposeErrorCode } from "./composition/config.js";
import { PageSchema } from "./composition/schemas.js";
import { evidenceFetcherHttpLayer } from "./evidence-fetcher.js";
import {
  createEventEmitter,
  DiagnosticCode,
  EventListenerSchema,
  TelemetryConfigSchema,
  toByteBucket,
  toEventErrorCode,
  toPageBucket,
} from "./events.js";
import type { EventEmitter, ParserFormat, SignatureKitEventInput } from "./events.js";
import { extractText } from "./extract-text.js";
import type { ExtractTextOptions } from "./extract-text.js";
import { createFontFamily as fontFamily, withFonts } from "./fonts.js";
import type { FontFamilyDefinition, FontLibrary } from "./fonts.js";
import { markdownNodes, MarkdownComposeOptionsSchema } from "./markdown.js";
import { loadImage, readImage } from "./pdf-images.js";
import type { ImageInfo, ImageSource } from "./pdf-images.js";
import { renderLetterhead } from "./pdf-letterheads.js";
import type { LetterheadContentProps } from "./pdf-letterheads.js";
import { richText, RichTextOptionsSchema } from "./rich-text.js";
import type { RichTextContent } from "./rich-text.js";
import type { ImageBatchResolver } from "./composition/sources.js";
import { PdfSignatures } from "./pdf-signatures.js";
import { resolveStampOptions } from "./pdf-stamps.js";
import { composeView, renderView, staticPdf } from "./pdf-ui.js";
import type { StaticPdfRender } from "./pdf-ui.js";
import {
  LocalError,
  PdfReceipt,
  StampSelection,
  WorkerPrepareOptionsSchema,
} from "./rpc-signing.js";
import type { PdfPrepareOptions, WorkerPrepareOptions } from "./rpc-signing.js";
import type { Codecs } from "./wasm/codecs.js";
import { CmsErrorCodeSchema } from "./cms/config.js";
import { PdfCoreErrorCodeSchema } from "./wasm/config.js";
import { CsvWriteOptions as CsvWriteOptionsSchema, Parsers, ParsersError } from "./wasm/parsers.js";
import type {
  CsvDocument,
  CsvOptions,
  CsvWriteOptions,
  ParsersService,
  ZipCreateEntry,
} from "./wasm/parsers.js";
import type { ZipCreateOptions } from "./wasm/config.js";
import type { PdfCore } from "./wasm/pdf-core.js";

export { formatSignatureKitError, isSignatureKitError, SignatureKitErrorLocale } from "./errors.js";
export type { StaticPdfRender } from "./pdf-ui.js";

export const MarkdownPdfOptionsSchema = Schema.Struct({
  ...MarkdownComposeOptionsSchema.fields,
  page: Schema.optional(
    Schema.Struct({
      size: Schema.optionalKey(PageSchema.fields.size),
      margins: Schema.optionalKey(PageSchema.fields.margins),
    }),
  ),
  compose: Schema.optional(ComposeOptionsSchema),
});
export type MarkdownPdfOptions = typeof MarkdownPdfOptionsSchema.Type;

export const PromiseTelemetryOptionsSchema = Schema.Struct({
  telemetry: Schema.optional(TelemetryConfigSchema),
  onEvent: Schema.optional(EventListenerSchema),
});
export type PromiseTelemetryOptions = typeof PromiseTelemetryOptionsSchema.Type;

type EventDetails = SignatureKitEventInput extends infer Event
  ? Event extends SignatureKitEventInput
    ? Omit<Event, "timestamp" | "operationId" | "durationMs">
    : never
  : never;

const emitters = new WeakMap<object, EventEmitter>();

const eventEmitter = (options: PromiseTelemetryOptions = {}): EventEmitter | undefined => {
  const key = options.telemetry ?? options.onEvent;
  if (key === undefined) return undefined;
  const known = emitters.get(key);
  if (known !== undefined) return known;
  const emitter = createEventEmitter(
    options.telemetry ?? {
      onEvent: key === options.onEvent ? key : () => undefined,
      sampleRate: 1,
    },
  );
  emitters.set(key, emitter);
  return emitter;
};

const CauseCodes = Schema.Struct({
  pdfCode: Schema.optional(PdfCoreErrorCodeSchema),
  cmsCode: Schema.optional(CmsErrorCodeSchema),
});

const causeCodes = (cause: unknown) => {
  if (!Schema.is(CauseCodes)(cause)) return {};
  return {
    ...(cause.pdfCode === undefined ? {} : { pdfCode: cause.pdfCode }),
    ...(cause.cmsCode === undefined ? {} : { cmsCode: cause.cmsCode }),
  };
};

const Diagnostics = Schema.Struct({
  diagnostics: Schema.Array(Schema.Struct({ code: DiagnosticCode })),
});

const diagnosticCodes = (value: unknown) =>
  Schema.is(Diagnostics)(value) ? [...new Set(value.diagnostics.map(({ code }) => code))] : [];

const byteLengthOf = (values: ReadonlyArray<unknown>) =>
  values.find(Schema.is(Schema.Uint8Array))?.byteLength ?? 0;

const observe = <A, E, R>(
  emitter: EventEmitter | undefined,
  effect: Effect.Effect<A, E, R>,
  success: (value: A) => EventDetails,
  failure: (cause: unknown) => EventDetails,
): Effect.Effect<A, E, R> =>
  emitter === undefined
    ? effect
    : Effect.gen(function* () {
        const [duration, exit] = yield* Effect.timed(Effect.exit(effect));
        const timestamp = yield* Clock.currentTimeMillis;
        const nonce = yield* Random.nextIntBetween(0, 2 ** 31);
        const operationId = `${timestamp.toString(36)}-${nonce.toString(36)}`;
        const durationMs = Math.round(Duration.toMillis(duration));
        if (Exit.isSuccess(exit)) {
          emitter.emit({ ...success(exit.value), timestamp, operationId, durationMs });
        } else if (!Cause.hasInterruptsOnly(exit.cause)) {
          emitter.emit({
            ...failure(Cause.squash(exit.cause)),
            timestamp,
            operationId,
            durationMs,
          });
        }
        return yield* exit;
      });

type Disposable = {
  readonly dispose: () => Promise<void>;
  readonly [Symbol.asyncDispose]: () => Promise<void>;
};

const run = <A, E>(
  effect: Effect.Effect<A, E>,
  options?: { readonly signal?: AbortSignal | undefined },
): Promise<A> =>
  // effect-boundary: promise entry point for apps without Effect [allow-run: rejects with the typed SignatureKit error]
  Effect.runPromise(effect, options);

const managed = async <S, E>(layer: Layer.Layer<S, E>) => {
  const runtime = ManagedRuntime.make(layer);
  await runtime.runPromise(Effect.void).catch(async (error: unknown) => {
    await runtime.dispose();
    return Promise.reject(error);
  });
  const dispose = () => runtime.dispose();
  return { runtime, disposable: { dispose, [Symbol.asyncDispose]: dispose } };
};

export const renderViewPromise = (render: StaticPdfRender): Promise<ComposeDocument> =>
  run(renderView(render));

const fetchRuntime = ManagedRuntime.make(FetchHttpClient.layer);

export type PromiseImageResolver = (
  sources: ReadonlyArray<string>,
) => Promise<Readonly<Record<string, Uint8Array>>>;

const imageBatch = (resolve: PromiseImageResolver | undefined): ImageBatchResolver | undefined =>
  resolve === undefined
    ? undefined
    : (sources) =>
        Effect.tryPromise({
          try: () => resolve(sources),
          catch: () =>
            new ComposeError({
              code: "assetLoadFailed",
              reason: `resolveImages rejected for ${sources.length} image source(s)`,
            }),
        });

const PromiseImageResolverSchema = Schema.declare(
  (value): value is PromiseImageResolver => typeof value === "function",
);

export const MarkdownNodesPromiseOptionsSchema = Schema.Struct({
  ...MarkdownComposeOptionsSchema.fields,
  resolveImages: Schema.optional(PromiseImageResolverSchema),
});
export type MarkdownNodesPromiseOptions = typeof MarkdownNodesPromiseOptionsSchema.Type;

export const markdownNodesPromise = (
  source: string,
  { resolveImages, ...options }: MarkdownNodesPromiseOptions = {},
) => run(markdownNodes(source, options, imageBatch(resolveImages)));

export const RichTextNodesPromiseOptionsSchema = Schema.Struct({
  ...RichTextOptionsSchema.fields,
  resolveImages: Schema.optional(PromiseImageResolverSchema),
});
export type RichTextNodesPromiseOptions = typeof RichTextNodesPromiseOptionsSchema.Type;

export const richTextNodesPromise = (
  content: RichTextContent,
  { resolveImages, ...options }: RichTextNodesPromiseOptions = {},
): Promise<ReadonlyArray<ComposeNode>> =>
  run(richText(content, options, imageBatch(resolveImages)));

export const renderLetterheadPromise = (input: LetterheadContentProps): Promise<ComposeDocument> =>
  run(renderLetterhead(input));

export const readImagePromise = (bytes: Uint8Array): Promise<ImageInfo> => run(readImage(bytes));

export const loadImagePromise = (
  source: ImageSource,
  options: { readonly signal?: AbortSignal | undefined } = {},
): Promise<ImageInfo> => fetchRuntime.runPromise(loadImage(source), options);

export type PromiseFontFamily = {
  readonly family: string;
  readonly load: () => Promise<ReadonlyArray<ComposeFont>>;
};

export const createFontFamily = (definition: FontFamilyDefinition): PromiseFontFamily => {
  const family = fetchRuntime.runPromise(fontFamily(definition));
  return { family: definition.family, load: () => family.then(({ load }) => run(load)) };
};

const composeDocument = Effect.fnUntraced(function* (
  document: ComposeDocument,
  options: ComposeOptions,
) {
  return yield* compose(document, yield* withFonts(document, options));
});

export type ComposeClient = Disposable & {
  readonly compose: (document: ComposeDocument, options?: ComposeOptions) => Promise<Uint8Array>;
  readonly composeView: (render: StaticPdfRender, options?: ComposeOptions) => Promise<Uint8Array>;
  readonly markdownToPdf: (source: string, options?: MarkdownPdfOptions) => Promise<Uint8Array>;
};

export const createComposeClient = async <E>(
  layer: Layer.Layer<ComposeRuntime | FontLibrary, E>,
  options: PromiseTelemetryOptions = {},
): Promise<ComposeClient> => {
  const { runtime, disposable } = await managed(layer);
  const emitter = eventEmitter(options);
  const observed = <E>(
    format: "document" | "view" | "markdown",
    conformance: ComposeOptions["conformance"],
    effect: Effect.Effect<Uint8Array, E, ComposeRuntime | FontLibrary>,
  ) =>
    runtime.runPromise(
      observe(
        emitter,
        effect,
        (bytes) => ({
          type: "pdf.composed",
          format,
          byteBucket: toByteBucket(bytes.byteLength),
          ...(conformance === undefined ? {} : { conformance }),
        }),
        (cause) => {
          const code = toEventErrorCode(cause);
          return {
            type: "pdf.composeFailed",
            format,
            composeCode: Schema.is(ComposeErrorCode)(code) ? code : "unexpected",
          };
        },
      ),
    );
  return {
    ...disposable,
    compose: (document, composeOptions = {}) =>
      observed("document", composeOptions.conformance, composeDocument(document, composeOptions)),
    composeView: (render, composeOptions = {}) =>
      observed(
        "view",
        composeOptions.conformance,
        composeView(staticPdf(render), {}, composeOptions),
      ),
    markdownToPdf: (source, { page, compose: composeOptions = {}, ...markdown } = {}) =>
      observed(
        "markdown",
        composeOptions.conformance,
        markdownNodes(source, markdown).pipe(
          Effect.flatMap((nodes) =>
            composeDocument(Document(Page([...nodes], page)), composeOptions),
          ),
        ),
      ),
  };
};

type PromiseMethods<Service> = {
  readonly [Name in keyof Service]: Service[Name] extends (
    ...args: infer Args
  ) => Effect.Effect<infer A, infer _E, infer _R>
    ? (...args: Args) => Promise<A>
    : never;
};

export type PromiseZipEntry =
  | ZipCreateEntry
  | {
      readonly name: string;
      readonly data: Blob;
      readonly compression?: ZipCreateEntry["compression"];
    };

export const CsvTextWriteOptionsSchema = Schema.Struct({
  ...CsvWriteOptionsSchema.fields,
  output: Schema.optional(Schema.Literals(["bytes", "text"])),
});
export type CsvTextWriteOptions = typeof CsvTextWriteOptionsSchema.Type;

export type ParsersClient = Disposable &
  Omit<PromiseMethods<ParsersService>, "parseCsv" | "writeCsv" | "zipCreate"> & {
    readonly parseCsv: (input: string | Uint8Array, options?: CsvOptions) => Promise<CsvDocument>;
    readonly writeCsv: ReturnType<typeof csvWriter>;
    readonly zipCreate: (
      entries: ReadonlyArray<PromiseZipEntry>,
      options?: ZipCreateOptions,
    ) => Promise<Effect.Success<ReturnType<ParsersService["zipCreate"]>>>;
    readonly extractText: (
      bytes: Uint8Array,
      options?: ExtractTextOptions,
    ) => Promise<Effect.Success<ReturnType<typeof extractText>>>;
  };

const csvBytes = new TextEncoder();
type CsvRows = ReadonlyArray<ReadonlyArray<string>>;

const csvWriter = (write: (rows: CsvRows, options: CsvWriteOptions) => Promise<Uint8Array>) => {
  function writeCsv(
    rows: CsvRows,
    options?: CsvWriteOptions & { readonly output?: "bytes" },
  ): Promise<Uint8Array>;
  function writeCsv(
    rows: CsvRows,
    options: CsvWriteOptions & { readonly output: "text" },
  ): Promise<string>;
  function writeCsv(rows: CsvRows, options?: CsvTextWriteOptions): Promise<Uint8Array | string>;
  function writeCsv(rows: CsvRows, { output = "bytes", ...format }: CsvTextWriteOptions = {}) {
    const written = write(rows, format);
    return output === "text" ? written.then((bytes) => csvText.decode(bytes)) : written;
  }
  return writeCsv;
};
const csvText = new TextDecoder("utf-8", { ignoreBOM: true });
const isBlobEntry = Schema.is(
  Schema.Struct({ name: Schema.String, data: Schema.instanceOf(Blob) }),
);

export const createParsersClient = async <E>(
  layer: Layer.Layer<Parsers, E>,
  options: PromiseTelemetryOptions = {},
): Promise<ParsersClient> => {
  const { runtime, disposable } = await managed(layer);
  const parsers = await runtime.runPromise(Effect.service(Parsers));
  const emitter = eventEmitter(options);
  const observed = <A, E>(
    format: ParserFormat | undefined,
    args: ReadonlyArray<unknown>,
    effect: Effect.Effect<A, E, Parsers>,
    describe: (value: A) => {
      readonly format?: ParserFormat;
      readonly pages?: number;
    } = () => ({}),
  ) =>
    runtime.runPromise(
      observe(
        emitter,
        effect,
        (value) => {
          const details = describe(value);
          return {
            type: "parser.parsed",
            format: details.format ?? format ?? "txt",
            byteBucket: toByteBucket(byteLengthOf([...args, value])),
            diagnosticCodes: diagnosticCodes(value),
            ...(details.pages === undefined ? {} : { pageBucket: toPageBucket(details.pages) }),
          };
        },
        (cause) => ({
          type: "parser.failed",
          code: toEventErrorCode(cause),
          ...(format === undefined ? {} : { format }),
        }),
      ),
    );
  return {
    ...disposable,
    writeCsv: csvWriter((rows, format) => observed("csv", [rows], parsers.writeCsv(rows, format))),
    writeXlsx: (...args) => observed("xlsx", args, parsers.writeXlsx(...args)),
    scanXml: (...args) => observed("xml", args, parsers.scanXml(...args)),
    zipList: (...args) => observed("zip", args, parsers.zipList(...args)),
    zipReadEntry: (...args) => observed("zip", args, parsers.zipReadEntry(...args)),
    parseCsv: (input, csvOptions) => {
      const bytes = typeof input === "string" ? csvBytes.encode(input) : input;
      return observed("csv", [bytes], parsers.parseCsv(bytes, csvOptions));
    },
    parseDocx: (...args) => observed("docx", args, parsers.parseDocx(...args)),
    parseXlsx: (...args) => observed("xlsx", args, parsers.parseXlsx(...args)),
    parseRtf: (...args) => observed("rtf", args, parsers.parseRtf(...args)),
    zipCreate: (entries, zipOptions) =>
      observed(
        "zip",
        [],
        Effect.forEach(entries, (entry) =>
          isBlobEntry(entry)
            ? Effect.tryPromise({
                try: () => entry.data.arrayBuffer(),
                catch: () => new ParsersError({ code: "invalidOptions" }),
              }).pipe(Effect.map((buffer) => ({ ...entry, data: new Uint8Array(buffer) })))
            : Effect.succeed(entry),
        ).pipe(Effect.flatMap((resolved) => parsers.zipCreate(resolved, zipOptions))),
      ),
    zipExtract: (...args) => observed("zip", args, parsers.zipExtract(...args)),
    extractText: (bytes, extractOptions = {}) =>
      observed(
        extractOptions.format,
        [bytes],
        extractText(bytes, extractOptions),
        ({ format, sections }) => {
          const pages = sections.filter(({ kind }) => kind === "page").length;
          return pages === 0 ? { format } : { format, pages };
        },
      ),
  };
};

const A1CertificateFields = {
  pfx: Schema.Uint8Array,
  // [allow-string-secret: Promise callers pass plain strings; wrapped in Redacted before use]
  password: Schema.String,
};
export const A1CertificateInputSchema = Schema.Struct(A1CertificateFields);
export type A1CertificateInput = typeof A1CertificateInputSchema.Type;

export const A1DetachedCmsInputSchema = Schema.Union([
  Schema.Struct({
    ...A1CertificateFields,
    content: Schema.Uint8Array,
    policy: Schema.optional(Schema.Literal("AD-RB")),
    timestamp: Schema.optional(SignatureTimestampSchema),
  }),
  Schema.Struct({
    ...A1CertificateFields,
    content: Schema.Uint8Array,
    policy: Schema.Literal("AD-RT"),
    timestamp: SignatureTimestampSchema,
  }),
]);
export type A1DetachedCmsInput = typeof A1DetachedCmsInputSchema.Type;

const readA1 = (input: A1CertificateInput) =>
  readA1Certificate({ pfx: input.pfx, password: Redacted.make(input.password) });

const signA1Detached = Effect.fnUntraced(function* (input: A1DetachedCmsInput) {
  const signer = yield* openA1RawSigner({
    pfx: input.pfx,
    password: Redacted.make(input.password),
  });
  const external = {
    certificateDer: signer.certificateDer,
    chainDer: signer.chainDer,
    sign: (attributes: Uint8Array, hash: Parameters<typeof signer.sign>[1]) =>
      signer.sign(attributes, hash),
  };
  return yield* signDetachedCms(
    input.content,
    input.policy === "AD-RT"
      ? { signer: external, policy: "AD-RT", timestamp: input.timestamp }
      : {
          signer: external,
          ...(input.policy === undefined ? {} : { policy: input.policy }),
          ...(input.timestamp === undefined ? {} : { timestamp: input.timestamp }),
        },
  );
});

const cmsLayer = <E>(codecs: Layer.Layer<Codecs, E>) =>
  Layer.mergeAll(
    codecs,
    Digest.layerWebCrypto,
    Signature.layerWebCrypto.pipe(Layer.provideMerge(SecureRandom.layerWebCrypto)),
    evidenceFetcherHttpLayer.pipe(Layer.provide(FetchHttpClient.layer)),
  );

export type CmsClient = Disposable & {
  readonly readA1: (
    input: A1CertificateInput,
  ) => Promise<Effect.Success<ReturnType<typeof readA1Certificate>>>;
  readonly signDetached: (input: A1DetachedCmsInput) => Promise<Uint8Array>;
  readonly verifyDetached: (
    content: Uint8Array,
    cms: Uint8Array,
    options?: DetachedCmsVerificationOptions,
  ) => Promise<Effect.Success<ReturnType<typeof verifyDetachedCms>>>;
};

export const createCmsClient = async <E>(
  codecs: Layer.Layer<Codecs, E>,
  options: PromiseTelemetryOptions = {},
): Promise<CmsClient> => {
  const { runtime, disposable } = await managed(cmsLayer(codecs));
  const emitter = eventEmitter(options);
  return {
    ...disposable,
    readA1: (input) =>
      runtime.runPromise(
        observe(
          emitter,
          readA1(input),
          ({ profile }) => ({ type: "a1.opened", holderKind: profile.holderKind }),
          (cause) => ({ type: "a1.failed", code: toEventErrorCode(cause) }),
        ),
      ),
    signDetached: (input) =>
      runtime.runPromise(
        observe(
          emitter,
          signA1Detached(input),
          () => ({
            type: "pdf.signed",
            format: "cades",
            byteBucket: toByteBucket(input.content.byteLength),
            policy: input.policy ?? "cades",
          }),
          (cause) => ({
            type: "pdf.signFailed",
            format: "cades",
            code: toEventErrorCode(cause),
            ...causeCodes(cause),
          }),
        ),
      ),
    verifyDetached: (content, cms, verifyOptions = {}) =>
      runtime.runPromise(
        observe(
          emitter,
          verifyDetachedCms(content, cms, verifyOptions),
          (verification) => ({
            type: "pdf.validated",
            check: "detachedCms",
            status: verification.valid ? "valid" : "invalid",
            issueCodes: [],
            ltvLevels: [],
            byteBucket: toByteBucket(content.byteLength),
          }),
          () => ({
            type: "pdf.validated",
            check: "detachedCms",
            status: "indeterminate",
            issueCodes: [],
            ltvLevels: [],
            byteBucket: toByteBucket(content.byteLength),
          }),
        ),
      ),
  };
};

export const parseA1CertificatePromise = <E>(
  input: A1CertificateInput,
  codecs: Layer.Layer<Codecs, E>,
  options: PromiseTelemetryOptions = {},
) =>
  createCmsClient(codecs, options).then((client) =>
    client.readA1(input).then(
      (certificate) => client.dispose().then(() => certificate),
      (error: unknown) => client.dispose().then(() => Promise.reject(error)),
    ),
  );

export const A1PdfSignInputSchema = Schema.Struct({
  ...A1CertificateFields,
  pdf: Schema.Uint8Array,
  validateValidity: Schema.optional(Schema.Boolean),
  field: Schema.optional(WorkerPrepareOptionsSchema.fields.field),
  signatoryId: Schema.optional(Schema.String),
  appearance: Schema.optional(WorkerPrepareOptionsSchema.fields.appearance),
  stamp: Schema.optional(StampSelection),
  policy: Schema.optional(WorkerPrepareOptionsSchema.fields.policy),
  rubric: WorkerPrepareOptionsSchema.fields.rubric,
  rubricConfig: Schema.optional(StampSelection),
  signatory: WorkerPrepareOptionsSchema.fields.signatory,
  reason: WorkerPrepareOptionsSchema.fields.reason,
  location: WorkerPrepareOptionsSchema.fields.location,
  docMdp: WorkerPrepareOptionsSchema.fields.docMdp,
});
export type A1PdfSignInput = typeof A1PdfSignInputSchema.Type;

export const SignedPdfResultSchema = Schema.Struct({
  pdf: Schema.Uint8Array,
  receipt: PdfReceipt,
});
export type SignedPdfResult = typeof SignedPdfResultSchema.Type;

export type PdfSignerClient = Disposable & {
  readonly signPdf: (input: A1PdfSignInput) => Promise<SignedPdfResult>;
};

const signA1Pdf = Effect.fnUntraced(function* (input: A1PdfSignInput) {
  const documents = yield* Documents;
  const sessions = yield* A1Sessions;
  const signatures = yield* PdfSignatures;
  const {
    pdf,
    pfx,
    password,
    validateValidity,
    signatoryId,
    rubricConfig,
    stamp,
    policy = "cades",
    ...rest
  } = input;
  const field =
    input.field ??
    (signatoryId === undefined
      ? undefined
      : ({
          kind: "existing",
          name: `signature-${signatoryId}`,
        } satisfies PdfPrepareOptions["field"]));
  if (field === undefined) return yield* new LocalError({ code: "fieldNotFound" });
  const rawAppearance =
    input.appearance ??
    (stamp === undefined
      ? ({ kind: "none" } satisfies PdfPrepareOptions["appearance"])
      : ({ kind: "stampConfig", config: stamp } satisfies WorkerPrepareOptions["appearance"]));
  const revision = yield* documents.open(pdf);
  const session = yield* sessions
    .open({
      pfx: Redacted.make(new Uint8Array(pfx)),
      password: Redacted.make(password),
      ...(validateValidity === undefined ? {} : { validateValidity }),
    })
    .pipe(Effect.onError(() => documents.release(revision.handle).pipe(Effect.ignore)));
  const binding = { generation: session.generation, sessionId: session.sessionId };
  return yield* Effect.gen(function* () {
    const prepareOptions = yield* resolveStampOptions(signatures, revision, {
      ...rest,
      field,
      policy,
      session: binding,
      appearance: rawAppearance,
      rubric:
        input.rubric ??
        (rubricConfig === undefined
          ? undefined
          : {
              kind: "rubricConfig",
              config: rubricConfig,
              name: signatoryId === undefined ? undefined : "rubric-" + signatoryId,
            }),
    });
    const prepared = yield* signatures.prepare(revision, prepareOptions);
    return yield* Effect.gen(function* () {
      const receipt = yield* signatures.confirm(prepared.preparationId);
      const signedBytes = yield* documents
        .export(receipt.signedRevision.handle)
        .pipe(
          Effect.ensuring(documents.release(receipt.signedRevision.handle).pipe(Effect.ignore)),
        );
      return { pdf: signedBytes, receipt } satisfies SignedPdfResult;
    }).pipe(
      Effect.ensuring(
        Effect.all(
          [
            signatures.release(prepared.preparationId).pipe(Effect.ignore),
            documents.release(prepared.previewRevision.handle).pipe(Effect.ignore),
          ],
          { discard: true },
        ),
      ),
    );
  }).pipe(
    Effect.ensuring(
      Effect.all(
        [
          sessions.close(session.generation).pipe(Effect.ignore),
          documents.release(revision.handle).pipe(Effect.ignore),
        ],
        { discard: true },
      ),
    ),
  );
});

export const createPdfSignerClient = async <E>(
  layer: Layer.Layer<
    PdfSignatures | Documents | A1Sessions | ComposeRuntime | FontLibrary | PdfCore,
    E
  >,
  options: PromiseTelemetryOptions = {},
): Promise<PdfSignerClient> => {
  const { runtime, disposable } = await managed(layer);
  const emitter = eventEmitter(options);
  return {
    ...disposable,
    signPdf: (input) =>
      runtime.runPromise(
        observe(
          emitter,
          signA1Pdf(input),
          ({ pdf }) => {
            const appearanceKind =
              input.appearance !== undefined
                ? input.appearance.kind === "stampConfig"
                  ? "stamp"
                  : input.appearance.kind
                : input.stamp !== undefined
                  ? "stamp"
                  : "none";
            const stampPreset =
              input.appearance?.kind === "stampConfig" &&
              typeof input.appearance.config === "string"
                ? input.appearance.config
                : typeof input.stamp === "string"
                  ? input.stamp
                  : undefined;
            return {
              type: "pdf.signed",
              format: "pades",
              policy: input.policy ?? "cades",
              byteBucket: toByteBucket(pdf.byteLength),
              appearanceKind,
              ...(stampPreset === undefined ? {} : { stampPreset }),
            };
          },
          (cause) => ({
            type: "pdf.signFailed",
            format: "pades",
            code: toEventErrorCode(cause),
            ...causeCodes(cause),
          }),
        ),
      ),
  };
};
