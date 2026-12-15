import type { FileHandle } from "node:fs/promises";
import { readFile } from "node:fs/promises";
import * as NodePath from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Effect, FileSystem, Layer, Path, PlatformError, Schema } from "effect";
import { Digest } from "effect/crypto";

import { a1Details } from "../a1-certificate.js";
import type { DetachedCmsVerificationOptions } from "../cades.js";
import type { ComposeDocument, ComposeOptions } from "../compose.js";
import { localRuntimeLayer, pdfEngineLayer, webCryptoLayer } from "../engine.js";
import type { ExtractTextOptions } from "../extract-text.js";
import { pdfSignaturesLayer } from "../pdf-signatures.js";
import {
  createCmsClient,
  createComposeClient,
  createParsersClient,
  createPdfSignerClient,
} from "../promise.js";
import type {
  A1Signer,
  A1CertificateInput,
  A1DetachedCmsInput,
  A1PdfSignInput,
  MarkdownPdfOptions,
  ParsersClient,
  PromiseTelemetryOptions,
  SignedPdfResult,
} from "../promise.js";
import type { StaticPdfRender } from "../pdf-ui.js";
import { composeFileLayer } from "./compose.js";
import { PdfCoreError, PdfCoreErrorCodeValue, PdfCoreOperationValue } from "./config.js";
import { codecsFileLayer, pdfCoreFileLayer } from "./file.js";
import { fontLibraryFileLayer } from "./fonts.js";
import { parsersFileLayer } from "./parsers.js";
import { createPdfCoreClient } from "./promise.js";
import type { PdfCoreClient, PdfCorePromiseRangeSource } from "./promise.js";

const NodeErrorSchema = Schema.Struct({ code: Schema.String });

const systemErrorTag = (cause: unknown): PlatformError.SystemErrorTag => {
  if (!Schema.is(NodeErrorSchema)(cause)) return "Unknown";
  switch (cause.code) {
    case "ENOENT":
      return "NotFound";
    case "EACCES":
    case "EPERM":
      return "PermissionDenied";
    case "EISDIR":
      return "BadResource";
    default:
      return "Unknown";
  }
};

const nodeFileSystem = FileSystem.makeNoop({
  readFile: (path) =>
    Effect.tryPromise({
      try: () => readFile(path),
      catch: (cause) =>
        PlatformError.systemError({
          _tag: systemErrorTag(cause),
          module: "FileSystem",
          method: "readFile",
          pathOrDescriptor: path,
          cause,
        }),
    }),
});

const badUrl = (method: string, cause: unknown) =>
  new PlatformError.BadArgument({ module: "Path", method, cause });

const nodePath = Path.make({
  sep: NodePath.sep,
  basename: NodePath.basename,
  dirname: NodePath.dirname,
  extname: NodePath.extname,
  format: NodePath.format,
  isAbsolute: NodePath.isAbsolute,
  join: NodePath.join,
  normalize: NodePath.normalize,
  parse: NodePath.parse,
  relative: NodePath.relative,
  resolve: NodePath.resolve,
  toNamespacedPath: NodePath.toNamespacedPath,
  fromFileUrl: (url) =>
    Effect.try({ try: () => fileURLToPath(url), catch: (cause) => badUrl("fromFileUrl", cause) }),
  toFileUrl: (path) =>
    Effect.try({ try: () => pathToFileURL(path), catch: (cause) => badUrl("toFileUrl", cause) }),
});

export const nodeFileSystemLayer: Layer.Layer<FileSystem.FileSystem | Path.Path> = Layer.mergeAll(
  Layer.succeed(FileSystem.FileSystem, nodeFileSystem),
  Layer.succeed(Path.Path, nodePath),
);

export const nodeParsersLayer = parsersFileLayer.pipe(Layer.provide(nodeFileSystemLayer));
export const nodeComposeLayer = composeFileLayer.pipe(
  Layer.provide([nodeFileSystemLayer, Digest.layerWebCrypto]),
);
export const nodeFontLibraryLayer = fontLibraryFileLayer.pipe(Layer.provide(nodeFileSystemLayer));
export const nodeCodecsLayer = codecsFileLayer.pipe(Layer.provide(nodeFileSystemLayer));
export const nodePdfCoreLayer = pdfCoreFileLayer.pipe(Layer.provide(nodeFileSystemLayer));
export const nodeEngineLayer = Layer.mergeAll(
  nodeParsersLayer,
  nodeComposeLayer,
  nodeFontLibraryLayer,
  nodeCodecsLayer,
  nodePdfCoreLayer,
  webCryptoLayer,
);

const nodePdfBaseLayer = Layer.provideMerge(localRuntimeLayer(), nodeEngineLayer);
const nodePdfEngineLayer = Layer.provideMerge(pdfEngineLayer, nodePdfBaseLayer);
export const nodePdfSigningLayer = Layer.provideMerge(pdfSignaturesLayer, nodePdfEngineLayer);

const shared = <A>(make: () => Promise<A>) => {
  let value: Promise<A> | undefined;
  return () =>
    (value ??= make().catch((error: unknown) => {
      value = undefined;
      return Promise.reject(error);
    }));
};

const sharedByTelemetry = <A>(make: (telemetry: PromiseTelemetryOptions) => Promise<A>) => {
  const plain = shared(() => make({}));
  const observed = new WeakMap<object, () => Promise<A>>();
  return (telemetry: PromiseTelemetryOptions = {}) => {
    const key = telemetry.telemetry ?? telemetry.onEvent;
    if (key === undefined) return plain();
    const known = observed.get(key);
    if (known !== undefined) return known();
    const created = shared(() => make(telemetry));
    observed.set(key, created);
    return created();
  };
};

const composeNode = sharedByTelemetry((telemetry) =>
  createComposeClient(Layer.mergeAll(nodeComposeLayer, nodeFontLibraryLayer), telemetry),
);
const parsersNode = sharedByTelemetry((telemetry) => createParsersNode(telemetry));
const cmsNode = sharedByTelemetry((telemetry) => createCmsClient(nodeCodecsLayer, telemetry));
const pdfSignerNode = sharedByTelemetry((telemetry) =>
  createPdfSignerClient(nodePdfSigningLayer, telemetry),
);

export const composePdfNode = (
  document: ComposeDocument,
  options?: ComposeOptions,
  telemetry?: PromiseTelemetryOptions,
) => composeNode(telemetry).then((client) => client.compose(document, options));

export const renderPdfViewNode = (
  render: StaticPdfRender,
  options?: ComposeOptions,
  telemetry?: PromiseTelemetryOptions,
) => composeNode(telemetry).then((client) => client.composeView(render, options));

export const markdownToPdfNode = (
  source: string,
  options?: MarkdownPdfOptions,
  telemetry?: PromiseTelemetryOptions,
) => composeNode(telemetry).then((client) => client.markdownToPdf(source, options));

export const createParsersNode = (telemetry?: PromiseTelemetryOptions): Promise<ParsersClient> =>
  createParsersClient(Layer.mergeAll(nodeParsersLayer, nodePdfCoreLayer), telemetry);

export const extractTextNode = (
  bytes: Uint8Array,
  options?: ExtractTextOptions,
  telemetry?: PromiseTelemetryOptions,
) => parsersNode(telemetry).then((client) => client.extractText(bytes, options));

export const parseA1Node = (input: A1CertificateInput, telemetry?: PromiseTelemetryOptions) =>
  cmsNode(telemetry).then((client) => client.readA1(input));

export type { A1Details, A1Signer, A1SignDocument } from "../rpc-signing.js";

export const readA1Node = (input: A1CertificateInput, telemetry?: PromiseTelemetryOptions) =>
  parseA1Node(input, telemetry).then(({ profile }) => a1Details(profile));

export const withA1Node = <A>(
  input: A1CertificateInput,
  use: (signer: A1Signer) => Promise<A>,
  telemetry?: PromiseTelemetryOptions,
) => pdfSignerNode(telemetry).then((client) => client.withA1(input, use));

export const signDetachedCmsNode = (
  input: A1DetachedCmsInput,
  telemetry?: PromiseTelemetryOptions,
) => cmsNode(telemetry).then((client) => client.signDetached(input));

export const verifyDetachedCmsNode = (
  content: Uint8Array,
  cms: Uint8Array,
  options?: DetachedCmsVerificationOptions,
  telemetry?: PromiseTelemetryOptions,
) => cmsNode(telemetry).then((client) => client.verifyDetached(content, cms, options));

export const signPdfNode = (
  input: A1PdfSignInput,
  telemetry?: PromiseTelemetryOptions,
): Promise<SignedPdfResult> => pdfSignerNode(telemetry).then((client) => client.signPdf(input));

export const loadPdfCoreNode = (): Promise<PdfCoreClient> =>
  // effect-boundary: promise entry point for Node apps without Effect [allow-run: rejects with the PdfCoreError]
  Effect.runPromise(
    Effect.tryPromise({
      try: async () =>
        WebAssembly.compile(await readFile(new URL("./signature-kit.wasm", import.meta.url))),
      catch: () =>
        new PdfCoreError({
          code: PdfCoreErrorCodeValue.wasmLoadFailed,
          operation: PdfCoreOperationValue.load,
          reason: "The PDF core WebAssembly module could not be read or compiled.",
        }),
    }),
  ).then(createPdfCoreClient);

export const pdfCoreNodeSource = (file: FileHandle, size: number): PdfCorePromiseRangeSource => ({
  size,
  read: async (offset, length) => {
    const bytes = new Uint8Array(length);
    let total = 0;
    while (total < length) {
      const { bytesRead } = await file.read(bytes, total, length - total, offset + total);
      if (bytesRead === 0) {
        break;
      }
      total += bytesRead;
    }
    return bytes.subarray(0, total);
  },
});
