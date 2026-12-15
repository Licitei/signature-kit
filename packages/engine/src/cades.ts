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

const DetachedCmsOptionsSchema = Schema.Union([
  Schema.Struct({
    signer: ExternalSignerSchema,
    policy: Schema.optional(Schema.Literal("AD-RB")),
    timestamp: Schema.optional(SignatureTimestampSchema),
  }),
  Schema.Struct({
    signer: ExternalSignerSchema,
    policy: Schema.Literal("AD-RT"),
    timestamp: SignatureTimestampSchema,
  }),
]);
export type DetachedCmsOptions = typeof DetachedCmsOptionsSchema.Type;

export const signDetachedCms = Effect.fn(
  function* (content: Uint8Array, options: DetachedCmsOptions) {
    if (!Schema.is(DetachedCmsOptionsSchema)(options))
      return yield* new CmsError({
        code: CmsErrorCodeValue.policyError,
        operation: CmsOperationValue.sign,
      });
    const codecs = yield* Codecs;
    const digest = yield* Digest.Digest;
    const signer = yield* bindExternalSigner(
      options.signer,
      digest,
      yield* Signature.Signature,
      codecs,
    );
    const signingTime = new Date(yield* Clock.currentTimeMillis);
    const messageDigest = yield* digest.digest(digestAlgorithm(signer.hash), content);
    const detached = yield* (yield* signer.cms)({
      messageDigest,
      signingTime,
      icpBrasil: options.policy === undefined ? undefined : IcpBrasilCadesPolicy[options.policy],
    });
    const cms = yield* detached.sign((attributes) => signer.sign(attributes, messageDigest));
    if (!(yield* detached.verify(cms)))
      return yield* new CmsError({
        code: CmsErrorCodeValue.verifyError,
        operation: CmsOperationValue.sign,
      });
    return options.timestamp === undefined
      ? cms
      : yield* timestampSignature(
          cms,
          options.timestamp,
          yield* makeTimestampRequester,
          codecs,
          digest,
        );
  },
  (effect, content, options) =>
    observe(
      "cms.sign",
      effect,
      () => ({
        type: "pdf.signed",
        format: "cades",
        policy: options.policy ?? "cades",
        byteBucket: toByteBucket(content.byteLength),
      }),
      signFailed("cades"),
    ),
  Traced.withSpan("cades.sign"),
);

const DetachedCmsVerificationOptionsSchema = Schema.Struct({
  trustedRoots: Schema.optional(Schema.Array(Schema.Uint8Array)),
  tsaTrust: Schema.optional(Schema.Array(Schema.Uint8Array)),
  certificates: Schema.optional(Schema.Array(Schema.Uint8Array)),
  at: Schema.optional(Schema.Date),
});
export type DetachedCmsVerificationOptions = typeof DetachedCmsVerificationOptionsSchema.Type;

export const verifyDetachedCms = Effect.fn(
  function* (content: Uint8Array, cms: Uint8Array, options: DetachedCmsVerificationOptions = {}) {
    if (!Schema.is(DetachedCmsVerificationOptionsSchema)(options))
      return yield* new CmsError({
        code: CmsErrorCodeValue.verifyError,
        operation: CmsOperationValue.verify,
      });
    const store = Option.getOrUndefined(yield* Effect.serviceOption(TrustStore));
    const trustedRoots =
      options.trustedRoots ?? store?.anchors.map(({ certificate }) => certificate);
    const services = {
      codecs: yield* Codecs,
      digest: yield* Digest.Digest,
      signature: yield* Signature.Signature,
    };
    const at = options.at ?? new Date(yield* Clock.currentTimeMillis);
    const verify = (time: Date) =>
      verifySignedData(
        { content, cms, at: time, trustedRoots, certificates: options.certificates },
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
            options.tsaTrust ?? trustedRoots ?? [],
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
