import { lookup } from "node:dns";
import type { LookupAddress } from "node:dns";
import { request as httpRequest } from "node:http";
import type { IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import type { LookupFunction } from "node:net";
import { Readable } from "node:stream";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import { Effect, FileSystem, Layer, Path, Schema } from "effect";
import { Digest } from "effect/crypto";
import { HttpClient, HttpClientError, HttpClientResponse } from "effect/http";

import { batchRuntimeLayer } from "../batches.js";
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
  nodeFontLibraryLayer,
  nodeCodecsLayer,
  nodePdfCoreLayer,
  webCryptoLayer,
);

const nodePdfBaseLayer = Layer.provideMerge(
  localRuntimeLayer(),
  Layer.provideMerge(
    pdfCoreBackendLayer,
    Layer.mergeAll(nodeCodecsLayer, nodePdfCoreLayer, webCryptoLayer),
  ),
);

export const nodePdfEngineLayer = Layer.provideMerge(
  pdfVerificationLayer,
  Layer.provideMerge(pdfEngineLayer, nodePdfBaseLayer),
);

export const nodePdfSigningLayer = ({
  fonts = [],
}: { readonly fonts?: ReadonlyArray<ComposeFont> } = {}) =>
  Layer.provideMerge(
    batchRuntimeLayer(),
    Layer.provideMerge(
      Layer.fresh(stampResolverLayer),
      Layer.provideMerge(
        pdfSignaturesLayer,
        Layer.merge(
          nodePdfEngineLayer,
          fonts.length === 0
            ? nodeEngineLayer
            : Layer.provideMerge(withRegisteredFonts(fonts), nodeEngineLayer),
        ),
      ),
    ),
  );

export const NodeValidationOptionsSchema = Schema.Struct({
  trustStore: Schema.optional(Schema.toEncoded(TrustStoreSource)),
  network: Schema.optional(NetworkPolicyOptionsSchema),
});
export type NodeValidationOptions = typeof NodeValidationOptionsSchema.Type;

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
  Layer.succeed(NetworkPolicy, { allowPrivateHosts, resolveHost });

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

export const nodePinnedHttpClientLayer = Layer.effect(
  HttpClient.HttpClient,
  Effect.map(NetworkPolicy, (policy) =>
    HttpClient.make((request, url, signal) => {
      const transport = (cause: unknown) =>
        new HttpClientError.HttpClientError({
          reason: new HttpClientError.TransportError({ request, cause }),
        });
      if (
        isAddressLiteral(url.hostname) &&
        !policy.allowPrivateHosts &&
        isPrivateAddress(url.hostname)
      )
        return Effect.fail(transport(new NetworkPolicyError({ code: "blockedHost" })));
      const send = url.protocol === "https:" ? httpsRequest : httpRequest;
      const body = request.body;
      if (body._tag !== "Empty" && body._tag !== "Uint8Array")
        return Effect.fail(
          new HttpClientError.HttpClientError({
            reason: new HttpClientError.EncodeError({
              request,
              description: "Expected a byte request body",
            }),
          }),
        );
      return Effect.tryPromise({
        try: () =>
          new Promise<IncomingMessage>((resolve, reject) => {
            const outgoing = send(
              url,
              {
                agent: false,
                method: request.method,
                headers: request.headers,
                signal,
                lookup: pinnedLookup(policy),
              },
              resolve,
            );
            outgoing.once("error", reject);
            outgoing.end(body._tag === "Empty" ? undefined : body.body);
          }),
        catch: transport,
      }).pipe(
        Effect.flatMap((incoming) =>
          Effect.try({
            try: () => {
              const headers = new Headers();
              for (const [key, values] of Object.entries(incoming.headersDistinct))
                for (const value of values ?? []) headers.append(key, value);
              const status = incoming.statusCode ?? 0;
              const empty =
                request.method === "HEAD" || status === 204 || status === 205 || status === 304;
              if (empty) incoming.resume();
              const stream = empty ? null : Readable.toWeb(incoming);
              if (stream !== null) Schema.asserts(Schema.instanceOf(ReadableStream), stream);
              return HttpClientResponse.fromWeb(request, new Response(stream, { status, headers }));
            },
            catch: (cause) => {
              incoming.destroy();
              return transport(cause);
            },
          }),
        ),
      );
    }),
  ),
);

const decodeNodeValidationOptions = Schema.decodeUnknownEffect(NodeValidationOptionsSchema, {
  onExcessProperty: "error",
});

export const nodeValidationLayer = (options: NodeValidationOptions = {}) =>
  Layer.unwrap(
    decodeNodeValidationOptions(options).pipe(
      Effect.orDie,
      Effect.map(({ trustStore, network }) =>
        (network === undefined
          ? offlineDocumentValidationLayer
          : documentValidationLayer.pipe(
              Layer.provide(
                evidenceFetcherHttpLayer.pipe(
                  Layer.provide(
                    nodePinnedHttpClientLayer.pipe(
                      Layer.provideMerge(nodeNetworkPolicyLayer(network)),
                    ),
                  ),
                ),
              ),
            )
        ).pipe(
          Layer.provideMerge(
            trustStore === undefined ? icpBrasilTrustStoreLayer : trustStoreLayer(trustStore),
          ),
          Layer.provideMerge(nodePdfEngineLayer),
        ),
      ),
    ),
  );
