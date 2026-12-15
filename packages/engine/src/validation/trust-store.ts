import { Context, Effect, Layer, Schema } from "effect";
import { Digest } from "effect/crypto";
import { Hex } from "effect/encoding";
import * as Traced from "../tracing.js";

export const TrustAnchorKind = Schema.Literals(["icpBrasil", "custom"]);
export type TrustAnchorKind = (typeof TrustAnchorKind)["Type"];

const Sha256Hex = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));

export const TrustAnchorSource = Schema.Struct({
  id: Schema.NonEmptyString,
  name: Schema.NonEmptyString,
  kind: TrustAnchorKind,
  certificate: Schema.Uint8ArrayFromBase64,
  sha256: Sha256Hex,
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
  sha256: Sha256Hex,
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

export const loadTrustStore = Effect.fn(function* (source: unknown) {
  const decoded = yield* Schema.decodeUnknownEffect(TrustStoreSource)(source).pipe(Effect.orDie);
  const digest = yield* Digest.Digest;
  const anchors = yield* Effect.forEach(decoded.anchors, (anchor) =>
    Effect.gen(function* () {
      const actual = Hex.encode(
        yield* digest.digest(Digest.sha256, anchor.certificate).pipe(Effect.orDie),
      );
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
  return TrustStore.of({ id: decoded.id, version: decoded.version, anchors });
}, Traced.withSpan("validation.trustStore"));

export const trustStoreLayer = (source: TrustStoreSource) =>
  Layer.effect(TrustStore, loadTrustStore(source));
