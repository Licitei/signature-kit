import { lookup } from "node:dns/promises";
import type { FileHandle } from "node:fs/promises";
import { readFile } from "node:fs/promises";
import * as NodePath from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Effect, FileSystem, Layer, Path, PlatformError, Schema } from "effect";
import { Digest } from "effect/crypto";
import { FetchHttpClient } from "effect/http";

import { ComposeError } from "../composition/config.js";
import { ResourceLoader } from "../composition/sources.js";
import {
  documentValidationLayer,
  icpBrasilTrustStoreLayer,
  offlineDocumentValidationLayer,
  trustStoreLayer,
} from "../document-validation.js";
import { localRuntimeLayer, pdfEngineLayer, webCryptoLayer } from "../engine.js";
import { evidenceFetcherHttpLayer } from "../evidence-fetcher.js";
import {
  NetworkPolicy,
  NetworkPolicyError,
  NetworkPolicyOptionsSchema,
} from "../network-policy.js";
import type { NetworkPolicyOptions } from "../network-policy.js";
import { TrustStoreSource } from "../validation/trust-store.js";
import { pdfSignaturesLayer } from "../pdf-signatures.js";
import { composeFileLayer } from "./compose.js";
import { PdfCoreError, PdfCoreErrorCodeValue, PdfCoreOperationValue } from "./config.js";
import { codecsFileLayer, pdfCoreFileLayer } from "./file.js";
import { fontLibraryFileLayer } from "./fonts.js";
import { parsersFileLayer } from "./parsers.js";
import type { PdfCoreRangeSource } from "./pdf-core.js";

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

export const nodeResourceLoaderLayer = Layer.effect(
  ResourceLoader,
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const failed = (reason: string) => new ComposeError({ code: "assetLoadFailed", reason });
    return {
      load: (url: URL) =>
        url.protocol === "file:"
          ? path.fromFileUrl(url).pipe(
              Effect.flatMap(fileSystem.readFile),
              Effect.map((bytes) => new Uint8Array(bytes)),
              Effect.mapError(() => failed("Local asset file could not be read")),
            )
          : Effect.fail(failed(`Asset URLs using ${url.protocol} need a ResourceLoader layer`)),
    };
  }),
).pipe(Layer.provide(nodeFileSystemLayer));

export const nodeParsersLayer = parsersFileLayer.pipe(Layer.provide(nodeFileSystemLayer));
export const nodeComposeLayer = composeFileLayer.pipe(
  Layer.provide([nodeFileSystemLayer, Digest.layerWebCrypto]),
);
export { extendFontLibrary, withRegisteredFonts } from "../fonts.js";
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
export const nodePdfSigningLayer = Layer.provideMerge(
  pdfSignaturesLayer,
  Layer.provideMerge(pdfEngineLayer, nodePdfBaseLayer),
);

export const nodePdfEngineLayer = Layer.provideMerge(
  pdfEngineLayer,
  Layer.provideMerge(
    localRuntimeLayer(),
    Layer.mergeAll(nodeCodecsLayer, nodePdfCoreLayer, webCryptoLayer),
  ),
);

export const NodeValidationOptionsSchema = Schema.Struct({
  trustStore: Schema.optional(Schema.toEncoded(TrustStoreSource)),
  network: Schema.optional(Schema.Union([NetworkPolicyOptionsSchema, Schema.Literal(false)])),
});
export type NodeValidationOptions = typeof NodeValidationOptionsSchema.Type;

const resolveHost = (hostname: string) =>
  Effect.tryPromise({
    try: () => lookup(hostname, { all: true }),
    catch: () => new NetworkPolicyError({ code: "resolveFailed" }),
  }).pipe(Effect.map((entries) => entries.map(({ address }) => address)));

export const nodeNetworkPolicyLayer = ({ allowPrivateHosts = false }: NetworkPolicyOptions = {}) =>
  Layer.succeed(NetworkPolicy, { allowPrivateHosts, resolveHost });

export const nodeValidationLayer = ({ trustStore, network = {} }: NodeValidationOptions = {}) =>
  (network === false
    ? offlineDocumentValidationLayer
    : documentValidationLayer.pipe(
        Layer.provide(
          evidenceFetcherHttpLayer.pipe(
            Layer.provide([FetchHttpClient.layer, nodeNetworkPolicyLayer(network)]),
          ),
        ),
      )
  ).pipe(
    Layer.provideMerge(
      trustStore === undefined ? icpBrasilTrustStoreLayer : trustStoreLayer(trustStore),
    ),
    Layer.provideMerge(nodePdfEngineLayer),
  );

export const pdfCoreNodeSource = (file: FileHandle, size: number): PdfCoreRangeSource => ({
  size,
  read: (offset, length) =>
    Effect.tryPromise({
      try: async () => {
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
      catch: () =>
        new PdfCoreError({
          code: PdfCoreErrorCodeValue.rangeReadFailed,
          operation: PdfCoreOperationValue.readRange,
          reason: "The PDF file range could not be read.",
        }),
    }),
});
