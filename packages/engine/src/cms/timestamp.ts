import { Bytes, Clock, Effect, Option, Result, Schema } from "effect";
import { Digest, SecureRandom, Signature } from "effect/crypto";
import { digestAlgorithm, HashAlgorithmSchema } from "../crypto/config.js";
import type { HashAlgorithm } from "../crypto/config.js";
import { Codecs, verifySignatureCheck } from "../wasm/codecs.js";
import type { CodecsService, SignatureCheck, SignedDataReport } from "../wasm/codecs.js";
import { CmsError, CmsErrorCodeValue, CmsOperationValue, TimeoutMillisSchema } from "./config.js";
import { EvidenceFetcher } from "../validation/evidence-fetcher.js";

const TSA_TST_INFO_CONTENT_TYPE = "1.2.840.113549.1.9.16.1.4";
const diagnosticTimestampUrl = (url: string): string =>
  url.replace(/^([a-z][a-z\d+.-]*:\/\/)(?:[^/?#]*@)/i, "$1").replace(/[?#].*$/, "");

const timestampError = (reason: string) =>
  new CmsError({
    code: CmsErrorCodeValue.timestampError,
    reason,
    operation: CmsOperationValue.timestamp,
  });

export const SignatureTimestampSchema = Schema.Struct({
  tsaUrl: Schema.NonEmptyString,
  trustedRoots: Schema.NonEmptyArray(Schema.Uint8Array),
  timeoutMillis: Schema.optional(TimeoutMillisSchema),
});
export type SignatureTimestamp = typeof SignatureTimestampSchema.Type;
const TimestampImprintRequest = Schema.Struct({
  ...SignatureTimestampSchema.fields,
  imprint: Schema.Uint8Array,
  hashAlgorithm: HashAlgorithmSchema,
});
type TimestampImprintRequest = (typeof TimestampImprintRequest)["Type"];

export type TimestampServices = {
  readonly codecs: CodecsService;
  readonly signature: Signature.Signature["Service"];
};

const decodeTimestampToken = Effect.fnUntraced(function* (
  codecs: CodecsService,
  der: Uint8Array,
  roots: ReadonlyArray<Uint8Array>,
  at: Date,
) {
  const report = yield* codecs
    .signedData({ cms: der, roots, at, timestamp: true }, CmsOperationValue.timestamp)
    .pipe(
      Effect.catchTag("CmsError", (error) =>
        Effect.fail(
          error.reason === "Failed to parse a TSA trusted root DER."
            ? error
            : timestampError("Expected a single RFC 3161 timestamp token with TSTInfo."),
        ),
      ),
    );
  const info = report.timestamp;
  if (info === undefined || report.contentType !== TSA_TST_INFO_CONTENT_TYPE) {
    return yield* timestampError("Expected a single RFC 3161 timestamp token with TSTInfo.");
  }
  return { report, info };
});

const validateTimestampToken = Effect.fnUntraced(function* (
  signature: Signature.Signature["Service"],
  report: SignedDataReport,
) {
  const signer = report.signer;
  if (report.signerCount !== 1 || signer === undefined) {
    return yield* timestampError("TSA did not return a valid signed RFC 3161 timestamp token.");
  }
  if (signer.ess === "missing") {
    return yield* timestampError("TSA timestamp token is missing required signed attributes.");
  }
  const verify = (check: SignatureCheck) =>
    verifySignatureCheck(signature, check).pipe(
      Effect.mapError(
        (error) =>
          new CmsError({
            code:
              error.reason._tag === "Unsupported"
                ? CmsErrorCodeValue.unsupportedAlgorithm
                : CmsErrorCodeValue.verifyError,
            reason: `TSA timestamp token signature could not be verified: ${error.message}`,
            operation: CmsOperationValue.timestamp,
          }),
      ),
    );
  const check = signer.check;
  const signed = check !== undefined && signer.contentDigest === "match" && (yield* verify(check));
  const path = signer.path;
  const chained =
    path.kind === "valid" && (yield* Effect.forEach(path.checks, verify)).every(Boolean);
  if (!signed || !chained) {
    return yield* timestampError("TSA timestamp token signature or certificate chain is invalid.");
  }
  if (!signer.timestampAuthority) {
    return yield* timestampError(
      "TSA signer certificate is not a critical timestamping-only certificate.",
    );
  }
  if (signer.ess !== "bound") {
    return yield* timestampError(
      "TSA signing-certificate attribute does not bind the signer certificate.",
    );
  }
});

type TimestampDigest = (hash: HashAlgorithm) => Effect.Effect<Uint8Array, CmsError>;

export const verifyTimestampTokenImprint = Effect.fn(function* (
  der: Uint8Array,
  hash: TimestampDigest,
  roots: readonly Uint8Array[],
  at: Date,
  { codecs, signature }: TimestampServices,
) {
  if (roots.length === 0) {
    return yield* timestampError(
      "The RFC 3161 token requires explicit TSA roots and a generation time within the evaluation horizon.",
    );
  }
  const { report, info } = yield* decodeTimestampToken(codecs, der, roots, at);
  if (info.genTime > at)
    return yield* timestampError(
      "The RFC 3161 token requires explicit TSA roots and a generation time within the evaluation horizon.",
    );
  if (info.hash === undefined)
    return yield* new CmsError({
      code: CmsErrorCodeValue.unsupportedAlgorithm,
      reason: "The RFC 3161 message imprint algorithm is unsupported.",
      operation: CmsOperationValue.timestamp,
    });
  const imprint = yield* hash(info.hash);
  if (!Bytes.Equivalence(imprint, info.hashedMessage)) {
    return yield* timestampError("TSA timestamp message imprint does not match the request.");
  }
  yield* validateTimestampToken(signature, report);
  const path = report.signer?.path;
  return { genTime: info.genTime, path: path?.kind === "valid" ? path.chain : [] };
});

export const readTimestamp = Effect.fn(function* (
  tokens: readonly Uint8Array[],
  hash: TimestampDigest,
  roots: readonly Uint8Array[],
  at: Date,
  services: TimestampServices,
) {
  if (tokens.length === 0) return { kind: "absent" } as const;
  if (roots.length === 0) return { kind: "unverified", reason: "tsaTrustMissing" } as const;
  const attempts = yield* Effect.forEach(tokens, (token) =>
    verifyTimestampTokenImprint(token, hash, roots, at, services).pipe(Effect.result),
  );
  const first = attempts
    .flatMap((attempt) => (Result.isSuccess(attempt) ? [attempt.success] : []))
    .sort((a, b) => a.genTime.getTime() - b.genTime.getTime())[0];
  if (first !== undefined) return { kind: "verified", ...first } as const;
  const technical = attempts.flatMap((attempt) =>
    Result.isFailure(attempt) &&
    (attempt.failure._tag === "PdfCoreError" ||
      attempt.failure.code === CmsErrorCodeValue.verifyError ||
      attempt.failure.code === CmsErrorCodeValue.unsupportedAlgorithm)
      ? [attempt.failure]
      : [],
  )[0];
  if (technical !== undefined) return yield* technical;
  return { kind: "unverified", reason: "invalidToken" } as const;
});

export const makeTimestampRequester = Effect.gen(function* () {
  const codecs = yield* Codecs;
  const random = yield* SecureRandom.SecureRandom;
  const signature = yield* Signature.Signature;
  const fetcher = yield* Effect.serviceOption(EvidenceFetcher);
  return Effect.fn(CmsOperationValue.timestamp)(function* (input: TimestampImprintRequest) {
    const valid = yield* Schema.decodeUnknownEffect(TimestampImprintRequest)(input).pipe(
      Effect.mapError(
        (issue) =>
          new CmsError({
            code: CmsErrorCodeValue.timestampError,
            reason: `Invalid RFC 3161 timestamp input: ${String(issue)}`,
            operation: CmsOperationValue.timestamp,
          }),
      ),
    );
    if (valid.imprint.length !== digestAlgorithm(valid.hashAlgorithm).outputLength)
      return yield* timestampError("The imprint length does not match its hash algorithm.");

    const request = yield* codecs.timestampRequest(
      valid.hashAlgorithm,
      valid.imprint,
      yield* random.randomBytes(16),
    );

    if (Option.isNone(fetcher))
      return yield* new CmsError({
        code: CmsErrorCodeValue.timestampError,
        reason: "An explicit evidence fetcher is required to request an RFC 3161 timestamp.",
        operation: CmsOperationValue.timestamp,
      });
    const diagnosticUrl = diagnosticTimestampUrl(valid.tsaUrl);
    const response = yield* fetcher.value
      .timestamp(valid.tsaUrl, request.der, valid.timeoutMillis)
      .pipe(
        Effect.mapError(
          ({ code, status }) =>
            new CmsError({
              code: CmsErrorCodeValue.timestampError,
              reason:
                code === "timeout"
                  ? `TSA request to ${diagnosticUrl} timed out.`
                  : status === undefined
                    ? `TSA request to ${diagnosticUrl} failed.`
                    : `TSA request to ${diagnosticUrl} failed with HTTP ${status}.`,
              operation: CmsOperationValue.timestamp,
            }),
        ),
      );
    const envelope = yield* codecs.timestampResponse(response);
    if (envelope.status > 1) {
      return yield* timestampError(
        `TSA did not grant a timestamp token; PKIStatus=${envelope.status}.`,
      );
    }
    const der = envelope.token;
    if (der === undefined)
      return yield* timestampError("TSA response contains no timestamp token.");
    const { report, info } = yield* decodeTimestampToken(
      codecs,
      der,
      valid.trustedRoots,
      new Date(yield* Clock.currentTimeMillis),
    );
    if (info.nonce === undefined || !Bytes.Equivalence(info.nonce, request.nonce))
      return yield* timestampError("TSA timestamp nonce does not match the request.");
    if (
      info.hash !== valid.hashAlgorithm ||
      !Bytes.Equivalence(info.hashedMessage, valid.imprint)
    ) {
      return yield* timestampError("TSA timestamp message imprint does not match the request.");
    }
    if (info.genTime.getTime() > (yield* Clock.currentTimeMillis))
      return yield* timestampError("TSA generation time is in the future.");
    yield* validateTimestampToken(signature, report);
    return der;
  });
});

export const requestTimestampForImprint = (input: TimestampImprintRequest) =>
  Effect.flatMap(makeTimestampRequester, (request) => request(input));

export const timestampSignature = Effect.fn(function* (
  cms: Uint8Array,
  options: SignatureTimestamp,
  request: Effect.Success<typeof makeTimestampRequester>,
  codecs: CodecsService,
  digest: Digest.Digest["Service"],
) {
  const { signer } = yield* codecs.signedData(
    { cms, at: new Date(yield* Clock.currentTimeMillis) },
    CmsOperationValue.timestamp,
  );
  if (signer === undefined) return yield* timestampError("The CMS signature is missing.");
  const imprint = yield* digest.digest(Digest.sha256, signer.signature);
  const token = yield* request({ ...options, imprint, hashAlgorithm: "sha256" });
  return yield* codecs.attachSignatureTimestamp(cms, token);
});

export const attachSignatureTimestamp = Effect.fn(CmsOperationValue.timestamp)(function* (
  cms: Uint8Array,
  token: Uint8Array,
) {
  const codecs = yield* Codecs;
  return yield* codecs.attachSignatureTimestamp(cms, token);
});
