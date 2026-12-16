import { lookup } from "node:dns";
import type { LookupAddress } from "node:dns";
import type { LookupFunction } from "node:net";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import * as NodePath from "@effect/platform-node/NodePath";
import { Effect, FileSystem, Layer, Option, Path, Schema } from "effect";
import { Digest } from "effect/crypto";
import { HttpClient, HttpClientError } from "effect/http";

import { batchRuntimeLayer } from "../batches.js";
import { ComposeError } from "../composition/config.js";
import { ResourceLoader } from "../composition/sources.js";
import {
  documentValidationLayer,
  icpBrasilTrustStoreLayer,
  offlineDocumentValidationLayer,
  TrustStore,
} from "../document-validation.js";
import { localRuntimeLayer, pdfEngineLayer, webCryptoLayer } from "../engine.js";
import { evidenceFetcherHttpLayer } from "../evidence-fetcher.js";
import {
  isAddressLiteral,
  isPrivateAddress,
  isPrivateHost,
  NetworkPolicy,
  NetworkPolicyError,
  NetworkPolicyOptionsSchema,
} from "../network-policy.js";
import type { NetworkPolicyOptions } from "../network-policy.js";
import { TrustStoreSource } from "../validation/trust-store.js";
import { pdfSignaturesLayer } from "../pdf-signatures.js";
import { stampResolverLayer } from "../pdf-stamps.js";
import { withRegisteredFonts } from "../fonts.js";
import type { ComposeFont } from "../composition/schemas.js";
import { pdfVerificationLayer } from "../pdf-verification.js";
import { pdfCoreBackendLayer } from "./pdf-signing-core.js";
import { composeFileLayer } from "./compose.js";
import { codecsFileLayer, pdfCoreFileLayer } from "./file.js";
import { fontLibraryFileLayer } from "./fonts.js";
import { parsersFileLayer } from "./parsers.js";

export { isSignatureKitError } from "../errors.js";
export type { SignatureKitError } from "../errors.js";
export { PdfCoreError, PdfCoreErrorCodeValue } from "./config.js";
export { pdfCoreFileSource } from "./file.js";
export { PdfCore } from "./pdf-core.js";
export type { PdfCoreRangeSource, PdfCoreService } from "./pdf-core.js";

export const nodeFileSystemLayer: Layer.Layer<FileSystem.FileSystem | Path.Path> = Layer.mergeAll(
  NodeFileSystem.layer,
  NodePath.layer,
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
export { extendFontLibrary, withRegisteredFonts } from "../fonts.js";
export const nodeFontLibraryLayer = fontLibraryFileLayer.pipe(Layer.provide(nodeFileSystemLayer));
export const nodeComposeLayer = Layer.merge(
  composeFileLayer.pipe(Layer.provide([nodeFileSystemLayer, Digest.layerWebCrypto])),
  nodeFontLibraryLayer,
);
export const nodeCodecsLayer = codecsFileLayer.pipe(Layer.provide(nodeFileSystemLayer));
export const nodePdfCoreLayer = pdfCoreFileLayer.pipe(Layer.provideMerge(nodeFileSystemLayer));
export const nodeEngineLayer = Layer.mergeAll(
  nodeParsersLayer,
  nodeComposeLayer,
  nodeCodecsLayer,
  nodePdfCoreLayer,
  webCryptoLayer,
);

const nodePdfBaseLayer = localRuntimeLayer().pipe(
  Layer.provideMerge(pdfCoreBackendLayer),
  Layer.provideMerge(Layer.mergeAll(nodeCodecsLayer, nodePdfCoreLayer, webCryptoLayer)),
);

export const nodePdfEngineLayer = pdfVerificationLayer.pipe(
  Layer.provideMerge(pdfEngineLayer),
  Layer.provideMerge(nodePdfBaseLayer),
);

const lookupHost = (
  hostname: string,
  done: (error: NetworkPolicyError | undefined, entries: LookupAddress[]) => void,
) =>
  lookup(hostname, { all: true }, (error, entries) => {
    if (error !== null || entries.length === 0)
      return done(new NetworkPolicyError({ code: "resolveFailed" }), []);
    done(undefined, entries);
  });

const resolveHost = (hostname: string) =>
  Effect.callback<ReadonlyArray<string>, NetworkPolicyError>((resume) => {
    lookupHost(hostname, (error, entries) =>
      resume(
        error !== undefined
          ? Effect.fail(error)
          : Effect.succeed(entries.map(({ address }) => address)),
      ),
    );
  });

export const nodeNetworkPolicyLayer = ({ allowPrivateHosts = false }: NetworkPolicyOptions = {}) =>
  Layer.succeed(NetworkPolicy, { allowPrivateHosts, resolveHost: Option.some(resolveHost) });

const pinnedLookup =
  (policy: NetworkPolicy["Service"]): LookupFunction =>
  (hostname, options, done) => {
    lookupHost(hostname, (error, entries) => {
      const first = entries[0];
      if (error !== undefined || first === undefined)
        return done(error ?? new NetworkPolicyError({ code: "resolveFailed" }), "");
      if (
        !policy.allowPrivateHosts &&
        (entries.some(({ address }) => isPrivateAddress(address)) || isPrivateHost(hostname))
      )
        return done(new NetworkPolicyError({ code: "blockedHost" }), "");
      if (options.all === true) done(null, entries);
      else done(null, first.address, first.family);
    });
  };

const blockedLiteral = (policy: NetworkPolicy["Service"], address: string) => {
  if (policy.allowPrivateHosts || !URL.canParse(address)) return false;
  const { hostname } = new URL(address);
  return isAddressLiteral(hostname) && isPrivateAddress(hostname);
};

export const nodePinnedHttpClientLayer = Layer.unwrap(
  Effect.map(NetworkPolicy, (policy) =>
    Layer.effect(
      HttpClient.HttpClient,
      Effect.map(HttpClient.HttpClient, (client) =>
        HttpClient.transform(client, (response, request) =>
          blockedLiteral(policy, request.url)
            ? Effect.fail(
                new HttpClientError.HttpClientError({
                  reason: new HttpClientError.TransportError({
                    request,
                    cause: new NetworkPolicyError({ code: "blockedHost" }),
                  }),
                }),
              )
            : response,
        ),
      ),
    ).pipe(
      Layer.provide(
        NodeHttpClient.layerNodeHttpOptions({ lookup: pinnedLookup(policy), keepAlive: false }),
      ),
    ),
  ),
);

const nodeEvidenceFetcherLayer = (network: NetworkPolicyOptions) =>
  evidenceFetcherHttpLayer.pipe(
    Layer.provide(
      nodePinnedHttpClientLayer.pipe(Layer.provideMerge(nodeNetworkPolicyLayer(network))),
    ),
  );

export const nodePdfSigningLayer = ({
  fonts = [],
  network = {},
}: {
  readonly fonts?: ReadonlyArray<ComposeFont>;
  readonly network?: NetworkPolicyOptions;
} = {}) => {
  const engine =
    fonts.length === 0
      ? nodeEngineLayer
      : Layer.provideMerge(withRegisteredFonts(fonts), nodeEngineLayer);
  const base = Layer.merge(nodePdfEngineLayer, engine);
  const signing = pdfSignaturesLayer.pipe(
    Layer.provide(Layer.fresh(nodeEvidenceFetcherLayer(network))),
  );
  const stamps = Layer.fresh(stampResolverLayer);
  return batchRuntimeLayer().pipe(
    Layer.provideMerge(stamps),
    Layer.provideMerge(signing),
    Layer.provideMerge(base),
  );
};

export const NodeValidationOptionsSchema = Schema.Struct({
  trustStore: Schema.optional(TrustStoreSource),
  network: Schema.optional(NetworkPolicyOptionsSchema),
});
export type NodeValidationOptions = typeof NodeValidationOptionsSchema.Type;

const checkNodeValidationOptions = Schema.decodeUnknownEffect(
  Schema.toType(NodeValidationOptionsSchema),
  { onExcessProperty: "error" },
);

const pinnedTrustStoreLayer = ({ id, version, anchors }: typeof TrustStoreSource.Type) =>
  Layer.effect(
    TrustStore,
    Effect.gen(function* () {
      const digest = yield* Digest.Digest;
      const pinned = yield* Effect.forEach(
        anchors,
        ({ id, name, kind, certificate, sha256, notAfter }) =>
          Effect.flatMap(digest.digestHex(Digest.sha256, certificate), (actual) =>
            actual === sha256
              ? Effect.succeed({ id, name, kind, certificate, sha256, notAfter })
              : Effect.die(`Trust anchor ${id} does not match its SHA-256 pin.`),
          ),
      );
      return TrustStore.of({ id, version, anchors: pinned });
    }),
  );

export const nodeValidationLayer = (options: NodeValidationOptions = {}) =>
  Layer.unwrap(
    checkNodeValidationOptions(options).pipe(
      Effect.orDie,
      Effect.map(({ trustStore, network }) =>
        Layer.fresh(
          (network === undefined
            ? offlineDocumentValidationLayer
            : documentValidationLayer.pipe(Layer.provide(nodeEvidenceFetcherLayer(network)))
          ).pipe(
            Layer.provideMerge(
              trustStore === undefined
                ? icpBrasilTrustStoreLayer
                : pinnedTrustStoreLayer(trustStore),
            ),
          ),
        ),
      ),
    ),
  ).pipe(Layer.provideMerge(nodePdfEngineLayer));
