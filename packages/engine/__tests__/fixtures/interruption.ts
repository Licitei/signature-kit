import { batchRuntimeLayer } from "@signature-kit/engine/batches";
import {
  Documents,
  LocalRuntime,
  localRuntimeLayer,
  pdfEngineLayer,
} from "@signature-kit/engine/engine";
import {
  evidenceFetcherHttpLayer,
  networkPolicyLayer,
} from "@signature-kit/engine/evidence-fetcher";
import { pdfTimestampSignaturesLayer } from "@signature-kit/engine/pdf-signatures";
import { stampResolverLayer } from "@signature-kit/engine/pdf-stamps";
import { Handle } from "@signature-kit/engine/rpc-signing";
import { Effect, Exit, Layer, Stream } from "effect";
import { Digest, SecureRandom, Signature } from "effect/crypto";
import { FetchHttpClient } from "effect/http";
import { readFile } from "node:fs/promises";
import { codecsTestLayer } from "./codecs.js";
import { stampingBackendTestLayer } from "./pdf-backend.js";

export const repositoryFile = (path: string) =>
  Effect.promise(
    async () => new Uint8Array(await readFile(new URL(`../../../../${path}`, import.meta.url))),
  );

const LANES = [1, 2, 3, 4];

export type Outcome = {
  readonly deadlocked: boolean;
  readonly interrupted: boolean;
  readonly leaked: boolean;
};

export const pointsWhere = <A extends Outcome>(
  outcomes: ReadonlyArray<A & { readonly point: number }>,
  broken: (outcome: A) => boolean,
) =>
  outcomes
    .filter(broken)
    .map(({ point }) => point)
    .toSorted((left, right) => left - right);

export const sweepPoints = <A extends Outcome, E, R>(
  lane: (
    collect: <E2, R2>(
      at: (point: number) => Effect.Effect<A, E2, R2>,
    ) => Effect.Effect<ReadonlyArray<A & { readonly point: number }>, E2, R2>,
  ) => Effect.Effect<ReadonlyArray<A & { readonly point: number }>, E, R>,
) =>
  Effect.map(
    Effect.forEach(
      LANES,
      (first) =>
        lane((at) =>
          Stream.iterate(first, (point) => point + LANES.length).pipe(
            Stream.mapEffect((point) =>
              Effect.map(at(point), (outcome) => ({ ...outcome, point })),
            ),
            Stream.takeUntil(({ deadlocked, interrupted }) => deadlocked || !interrupted),
            Stream.runCollect,
          ),
        ),
      { concurrency: "unbounded" },
    ),
    (lanes) => lanes.flat(),
  );

export const countedRuntime = () => {
  const state = { issued: 0, signatures: 0 };
  const bytesAt = (index: number, size: number) => {
    const bytes = new Uint8Array(size);
    new DataView(bytes.buffer).setUint32(0, index, true);
    bytes[size - 1] = 0xa5;
    return bytes;
  };
  const random = SecureRandom.make((size) => {
    state.issued += 1;
    return bytesAt(state.issued, size);
  });
  const signature = Layer.effect(
    Signature.Signature,
    Signature.Signature.useSync((service) =>
      Signature.Signature.of({
        ...service,
        sign: (key, data) =>
          Effect.tap(service.sign(key, data), () =>
            Effect.sync(() => {
              state.signatures += 1;
            }),
          ),
      }),
    ),
  ).pipe(Layer.provide(Signature.layerWebCrypto), Layer.provide(SecureRandom.layerWebCrypto));
  const layer = batchRuntimeLayer().pipe(
    Layer.provideMerge(stampResolverLayer),
    Layer.provideMerge(pdfTimestampSignaturesLayer()),
    Layer.provideMerge(evidenceFetcherHttpLayer.pipe(Layer.provide(FetchHttpClient.layer))),
    Layer.provideMerge(networkPolicyLayer({ allowPrivateHosts: true })),
    Layer.provideMerge(pdfEngineLayer),
    Layer.provideMerge(
      localRuntimeLayer().pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            Digest.layerWebCrypto,
            signature,
            Layer.succeed(SecureRandom.SecureRandom, random),
            codecsTestLayer,
          ),
        ),
      ),
    ),
    Layer.provideMerge(stampingBackendTestLayer),
  );
  const liveSince = Effect.fnUntraced(function* (from: number) {
    const documents = yield* Documents;
    const { instanceId } = yield* LocalRuntime;
    const ids = yield* Effect.forEach(
      Array.from({ length: state.issued - from }, (_, index) => from + index + 1),
      (index) => SecureRandom.make((size) => bytesAt(index, size)).uuidV4(),
    );
    return yield* Effect.filter(
      ids.map((id) => Handle.make(`${instanceId}/${id}`)),
      (handle) => Effect.map(Effect.exit(documents.export(handle)), Exit.isSuccess),
    );
  });
  return { state, layer, liveSince };
};
