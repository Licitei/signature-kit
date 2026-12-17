import type { EventDetails } from "./events.js";
import { observe, signFailed, toByteBucket } from "./events.js";
import { Clock, Effect, Option, Schema } from "effect";
import { Digest, Signature } from "effect/crypto";
import { CmsError, CmsErrorCodeValue, CmsOperationValue } from "./cms/config.js";
import { IcpBrasilCadesPolicy, verifyIcpBrasilPolicyHash } from "./cms/icp-brasil.js";
import { bindExternalSigner, ExternalSignerSchema } from "./cms/signer.js";
import type { ExternalSigner } from "./cms/signer.js";
import {
  makeTimestampRequester,
  SignatureTimestampSchema,
  readTimestamp,
  timestampSignature,
} from "./cms/timestamp.js";
import type { SignatureTimestamp } from "./cms/timestamp.js";
import { verifySignedData } from "./cms/verify.js";
import { digestAlgorithm } from "./crypto/config.js";
import { TrustStore } from "./validation/trust-store.js";
import { Codecs } from "./wasm/codecs.js";
import * as Traced from "./tracing.js";

export { CmsError };
export type { ExternalSigner, SignatureTimestamp };

const OfflineDetachedCmsOptionsSchema = Schema.Struct({
  signer: ExternalSignerSchema,
  policy: Schema.optional(Schema.Literal("AD-RB")),
  timestamp: Schema.optional(Schema.Undefined),
});
export type OfflineDetachedCmsOptions = typeof OfflineDetachedCmsOptionsSchema.Type;

const DetachedCmsOptionsSchema = Schema.Union([
  OfflineDetachedCmsOptionsSchema.mapFields((fields) => ({
    ...fields,
    timestamp: Schema.optional(SignatureTimestampSchema),
  })),
  Schema.Struct({
    signer: ExternalSignerSchema,
    policy: Schema.Literal("AD-RT"),
    timestamp: SignatureTimestampSchema,
  }),
]);
export type DetachedCmsOptions = typeof DetachedCmsOptionsSchema.Type;

const observeSign = <E, R>(
  effect: Effect.Effect<
    {
      readonly cms: Uint8Array;
      readonly policy: "cades" | NonNullable<DetachedCmsOptions["policy"]>;
    },
    E,
    R
  >,
  content: Uint8Array,
) =>
  observe(
    "cms.sign",
    effect,
    ({ policy }) => ({
      type: "pdf.signed",
      format: "cades",
      policy,
      byteBucket: toByteBucket(content.byteLength),
    }),
    signFailed("cades"),
  ).pipe(Effect.map(({ cms }) => cms));

const decodeOptions = <S extends Schema.Decoder<unknown>>(schema: S, options: unknown) =>
  Schema.decodeUnknownEffect(schema)(options).pipe(
    Effect.mapError(
      (issue) =>
        new CmsError({
          code: CmsErrorCodeValue.policyError,
          operation: CmsOperationValue.sign,
          schemaName: "DetachedCmsOptions",
          issueMessage: String(issue),
        }),
    ),
  );

const signCms = Effect.fnUntraced(function* (content: Uint8Array, valid: DetachedCmsOptions) {
  const codecs = yield* Codecs;
  const digest = yield* Digest.Digest;
  const signer = yield* bindExternalSigner(
    valid.signer,
    digest,
    yield* Signature.Signature,
    codecs,
  );
  const signingTime = new Date(yield* Clock.currentTimeMillis);
  const messageDigest = yield* digest.digest(digestAlgorithm(signer.hash), content);
  const detached = yield* (yield* signer.cms)({
    messageDigest,
    signingTime,
    icpBrasil: valid.policy === undefined ? undefined : IcpBrasilCadesPolicy[valid.policy],
  });
  const cms = yield* detached.sign((attributes) =>
    Effect.flatMap(signer.sign(attributes, messageDigest), signer.encode),
  );
  if (!(yield* detached.verify(cms)))
    return yield* new CmsError({
      code: CmsErrorCodeValue.verifyError,
      operation: CmsOperationValue.sign,
    });
  return { cms, codecs, digest };
});

const signOffline = Effect.fn(
  function* (content: Uint8Array, options: unknown) {
    const valid = yield* decodeOptions(OfflineDetachedCmsOptionsSchema, options);
    const { cms } = yield* signCms(content, valid);
    return { cms, policy: valid.policy ?? ("cades" as const) };
  },
  observeSign,
  Traced.withSpan("cades.sign"),
);

const signTimestamped = Effect.fn(
  function* (content: Uint8Array, options: unknown) {
    const valid = yield* decodeOptions(DetachedCmsOptionsSchema, options);
    const { cms, codecs, digest } = yield* signCms(content, valid);
    return {
      cms:
        valid.timestamp === undefined
          ? cms
          : yield* timestampSignature(
              cms,
              valid.timestamp,
              yield* makeTimestampRequester(),
              codecs,
              digest,
            ),
      policy: valid.policy ?? ("cades" as const),
    };
  },
  observeSign,
  Traced.withSpan("cades.sign"),
);

export function signDetachedCms(
  content: Uint8Array,
  options: OfflineDetachedCmsOptions,
): ReturnType<typeof signOffline>;
export function signDetachedCms(
  content: Uint8Array,
  options: DetachedCmsOptions,
): ReturnType<typeof signTimestamped>;
export function signDetachedCms(
  content: Uint8Array,
  options: DetachedCmsOptions | OfflineDetachedCmsOptions,
) {
  return Schema.is(OfflineDetachedCmsOptionsSchema)(options)
    ? signOffline(content, options)
    : signTimestamped(content, options);
}

const DetachedCmsVerificationOptionsSchema = Schema.Struct({
  trustedRoots: Schema.optional(Schema.Array(Schema.Uint8Array)),
  tsaTrust: Schema.optional(Schema.Array(Schema.Uint8Array)),
  certificates: Schema.optional(Schema.Array(Schema.Uint8Array)),
  at: Schema.optional(Schema.Date),
});
export type DetachedCmsVerificationOptions = typeof DetachedCmsVerificationOptionsSchema.Type;

export const verifyDetachedCms = Effect.fn(
  function* (content: Uint8Array, cms: Uint8Array, options: DetachedCmsVerificationOptions = {}) {
    const valid = yield* Schema.decodeUnknownEffect(DetachedCmsVerificationOptionsSchema)(
      options,
    ).pipe(
      Effect.mapError(
        (issue) =>
          new CmsError({
            code: CmsErrorCodeValue.verifyError,
            operation: CmsOperationValue.verify,
            schemaName: "DetachedCmsVerificationOptions",
            issueMessage: String(issue),
          }),
      ),
    );
    const store = Option.getOrUndefined(yield* Effect.serviceOption(TrustStore));
    const trustedRoots = valid.trustedRoots ?? store?.anchors.map(({ certificate }) => certificate);
    const services = {
      codecs: yield* Codecs,
      digest: yield* Digest.Digest,
      signature: yield* Signature.Signature,
    };
    const at = valid.at ?? new Date(yield* Clock.currentTimeMillis);
    const verify = (time: Date) =>
      verifySignedData(
        { content, cms, at: time, trustedRoots, certificates: valid.certificates },
        true,
        services,
      );
    const first = yield* verify(at);
    const value = first.signatureValue;
    const timestampEvidence =
      first.result.valid && value !== undefined
        ? yield* readTimestamp(
            first.timestampTokens,
            (hash) => services.digest.digest(digestAlgorithm(hash), value),
            valid.tsaTrust ?? trustedRoots ?? [],
            at,
            services,
          )
        : ({ kind: "absent" } satisfies Effect.Success<ReturnType<typeof readTimestamp>>);
    const evaluatedAt = timestampEvidence.kind === "verified" ? timestampEvidence.genTime : at;
    const evidence =
      (trustedRoots?.length ?? 0) > 0 && evaluatedAt !== at ? yield* verify(evaluatedAt) : first;
    const { policy } = evidence.signerReport;
    return {
      ...evidence.result,
      integrity: evidence.outcome,
      certificatePath: evidence.certificatePath,
      pathFailure: evidence.pathFailure,
      claimedSigningTime: evidence.claimedSigningTime,
      evaluatedAt,
      timestampEvidence,
      policy:
        policy === undefined
          ? undefined
          : {
              oid: policy.oid,
              hashValid: verifyIcpBrasilPolicyHash(policy.oid, policy.hashAlgorithm, policy.hash),
            },
    };
  },
  (effect, content, _cms, _options?) => {
    const validated = (status: "valid" | "invalid" | "indeterminate"): EventDetails => ({
      type: "pdf.validated",
      check: "detachedCms",
      status,
      issueCodes: [],
      ltvLevels: [],
      byteBucket: toByteBucket(content.byteLength),
    });
    return observe(
      "cms.verify",
      effect,
      ({ valid }) => validated(valid ? "valid" : "invalid"),
      () => validated("indeterminate"),
    );
  },
  Traced.withSpan("cades.verify"),
);
export type DetachedCmsVerification = Effect.Success<ReturnType<typeof verifyDetachedCms>>;
