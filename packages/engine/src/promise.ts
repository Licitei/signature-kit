import { Effect, Layer, ManagedRuntime, Redacted, Schema } from "effect";
import { Digest, SecureRandom, Signature } from "effect/crypto";
import { FetchHttpClient } from "effect/http";
import { openA1RawSigner, readA1Certificate } from "./a1-raw.js";
import { signDetachedCms, verifyDetachedCms } from "./cades.js";
import type { DetachedCmsVerificationOptions } from "./cades.js";
import { SignatureTimestampSchema } from "./cms/timestamp.js";
import { compose, ComposeOptionsSchema, Document, Page } from "./compose.js";
import type { ComposeDocument, ComposeOptions, ComposeRuntime } from "./compose.js";
import { PageSchema } from "./composition/schemas.js";
import { evidenceFetcherHttpLayer } from "./evidence-fetcher.js";
import { extractText } from "./extract-text.js";
import type { ExtractTextOptions } from "./extract-text.js";
import { withFonts } from "./fonts.js";
import type { FontLibrary } from "./fonts.js";
import { markdownNodes, MarkdownComposeOptionsSchema } from "./markdown.js";
import type { MarkdownComposeOptions } from "./markdown.js";
import { composeView, renderView, staticPdf } from "./pdf-ui.js";
import type { StaticPdfRender } from "./pdf-ui.js";
import type { Codecs } from "./wasm/codecs.js";
import { Parsers } from "./wasm/parsers.js";
import type { ParsersService } from "./wasm/parsers.js";

export { formatSignatureKitError, SignatureKitErrorLocale } from "./errors.js";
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

type Disposable = {
  readonly dispose: () => Promise<void>;
  readonly [Symbol.asyncDispose]: () => Promise<void>;
};

const run = <A, E>(effect: Effect.Effect<A, E>): Promise<A> =>
  // effect-boundary: promise entry point for apps without Effect [allow-run: rejects with the typed SignatureKit error]
  Effect.runPromise(effect);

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

export const markdownNodesPromise = (source: string, options: MarkdownComposeOptions = {}) =>
  run(markdownNodes(source, options));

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
): Promise<ComposeClient> => {
  const { runtime, disposable } = await managed(layer);
  return {
    ...disposable,
    compose: (document, options = {}) => runtime.runPromise(composeDocument(document, options)),
    composeView: (render, options = {}) =>
      runtime.runPromise(composeView(staticPdf(render), {}, options)),
    markdownToPdf: (source, { page, compose: composeOptions = {}, ...markdown } = {}) =>
      runtime.runPromise(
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

export type ParsersClient = Disposable &
  PromiseMethods<ParsersService> & {
    readonly extractText: (
      bytes: Uint8Array,
      options?: ExtractTextOptions,
    ) => Promise<Effect.Success<ReturnType<typeof extractText>>>;
  };

export const createParsersClient = async <E>(
  layer: Layer.Layer<Parsers, E>,
): Promise<ParsersClient> => {
  const { runtime, disposable } = await managed(layer);
  const parsers = await runtime.runPromise(Effect.service(Parsers));
  return {
    ...disposable,
    writeCsv: (...args) => runtime.runPromise(parsers.writeCsv(...args)),
    writeXlsx: (...args) => runtime.runPromise(parsers.writeXlsx(...args)),
    scanXml: (...args) => runtime.runPromise(parsers.scanXml(...args)),
    zipList: (...args) => runtime.runPromise(parsers.zipList(...args)),
    zipReadEntry: (...args) => runtime.runPromise(parsers.zipReadEntry(...args)),
    parseCsv: (...args) => runtime.runPromise(parsers.parseCsv(...args)),
    parseDocx: (...args) => runtime.runPromise(parsers.parseDocx(...args)),
    parseXlsx: (...args) => runtime.runPromise(parsers.parseXlsx(...args)),
    parseRtf: (...args) => runtime.runPromise(parsers.parseRtf(...args)),
    zipCreate: (...args) => runtime.runPromise(parsers.zipCreate(...args)),
    zipExtract: (...args) => runtime.runPromise(parsers.zipExtract(...args)),
    extractText: (bytes, options = {}) => runtime.runPromise(extractText(bytes, options)),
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

export const createCmsClient = async <E>(codecs: Layer.Layer<Codecs, E>): Promise<CmsClient> => {
  const { runtime, disposable } = await managed(cmsLayer(codecs));
  return {
    ...disposable,
    readA1: (input) => runtime.runPromise(readA1(input)),
    signDetached: (input) => runtime.runPromise(signA1Detached(input)),
    verifyDetached: (content, cms, options = {}) =>
      runtime.runPromise(verifyDetachedCms(content, cms, options)),
  };
};

export const parseA1CertificatePromise = <E>(
  input: A1CertificateInput,
  codecs: Layer.Layer<Codecs, E>,
) =>
  createCmsClient(codecs).then((client) =>
    client.readA1(input).then(
      (certificate) => client.dispose().then(() => certificate),
      (error: unknown) => client.dispose().then(() => Promise.reject(error)),
    ),
  );
