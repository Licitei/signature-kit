import { Context, Effect, Layer, Schema } from "effect";
import { Digest } from "effect/crypto";
import { Sha256 } from "../contracts/signing.js";
import * as Traced from "../tracing.js";

export const TrustAnchorKind = Schema.Literals(["icpBrasil", "custom"]);
export type TrustAnchorKind = (typeof TrustAnchorKind)["Type"];

export const TrustAnchorSource = Schema.Struct({
  id: Schema.NonEmptyString,
  name: Schema.NonEmptyString,
  kind: TrustAnchorKind,
  certificate: Schema.Uint8ArrayFromBase64,
  sha256: Sha256,
  notAfter: Schema.DateFromString,
  source: Schema.optional(Schema.String),
});

export const TrustStoreSource = Schema.Struct({
  id: Schema.NonEmptyString,
  version: Schema.NonEmptyString,
  source: Schema.String,
  retrievedAt: Schema.String,
  anchors: Schema.Array(TrustAnchorSource),
});
export type TrustStoreSource = (typeof TrustStoreSource)["Encoded"];

export const TrustAnchor = Schema.Struct({
  id: Schema.NonEmptyString,
  name: Schema.NonEmptyString,
  kind: TrustAnchorKind,
  certificate: Schema.Uint8Array,
  sha256: Sha256,
  notAfter: Schema.Date,
});
export type TrustAnchor = (typeof TrustAnchor)["Type"];

export const TrustStoreDataSchema = Schema.Struct({
  id: Schema.NonEmptyString,
  version: Schema.NonEmptyString,
  anchors: Schema.Array(TrustAnchor),
});
export type TrustStoreData = (typeof TrustStoreDataSchema)["Type"];

export class TrustStore extends Context.Service<TrustStore, TrustStoreData>()(
  "@signature-kit/engine/TrustStore",
) {}

export type DecodedTrustStoreSource = (typeof TrustStoreSource)["Type"];

export const pinTrustStore = Effect.fn(function* (source: DecodedTrustStoreSource) {
  const digest = yield* Digest.Digest;
  const anchors = yield* Effect.forEach(source.anchors, (anchor) =>
    Effect.gen(function* () {
      const actual = yield* digest.digestHex(Digest.sha256, anchor.certificate);
      if (actual !== anchor.sha256) {
        return yield* Effect.die(`Trust anchor ${anchor.id} does not match its SHA-256 pin.`);
      }
      return {
        id: anchor.id,
        name: anchor.name,
        kind: anchor.kind,
        certificate: anchor.certificate,
        sha256: anchor.sha256,
        notAfter: anchor.notAfter,
      } satisfies TrustAnchor;
    }),
  );
  return TrustStore.of({ id: source.id, version: source.version, anchors });
}, Traced.withSpan("validation.trustStore"));

export const loadTrustStore = Effect.fn(function* (source: unknown) {
  const decoded = yield* Schema.decodeUnknownEffect(TrustStoreSource)(source).pipe(Effect.orDie);
  return yield* pinTrustStore(decoded);
});

export const decodedTrustStoreLayer = (source: DecodedTrustStoreSource) =>
  Layer.effect(TrustStore, pinTrustStore(source));

export const trustStoreLayer = (source: TrustStoreSource) =>
  Layer.effect(TrustStore, loadTrustStore(source));
