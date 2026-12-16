import { Bytes, Clock, Effect, Match, Schema } from "effect";
import { Digest, Signature } from "effect/crypto";
import type { CryptoError } from "effect/crypto";
import { A1Hash } from "../a1-certificate.js";
import { digestAlgorithm } from "../crypto/config.js";
import type { HashAlgorithm } from "../crypto/config.js";
import { evaluateRevocation } from "../validation/revocation.js";
import { Codecs, verifySignatureCheck } from "../wasm/codecs.js";
import type { CodecsService, SignatureCheck, SignerReport } from "../wasm/codecs.js";
import {
  VerifyDetachedSignedDataEvidenceInputSchema,
  CmsError,
  CmsErrorCodeValue,
  CmsOid,
  CmsOperationValue,
} from "./config.js";
import * as Traced from "../tracing.js";
import type { RevocationReport } from "../validation/config.js";
import type {
  CmsRevocationStatus,
  CmsVerifyResult,
  VerifyDetachedSignedDataEvidenceInput,
  VerifyDetachedSignedDataInput,
} from "./config.js";

export type CmsVerifyServices = {
  readonly codecs: CodecsService;
  readonly digest: Digest.Digest["Service"];
  readonly signature: Signature.Signature["Service"];
};

export type DetachedContent = {
  readonly byteLength: number;
  readonly bytes: () => Uint8Array;
  readonly digest: (hash: A1Hash) => Effect.Effect<Uint8Array, CmsError>;
};

const contentDigest = (
  digest: Digest.Digest["Service"],
  hash: HashAlgorithm,
  content: Uint8Array,
  detached: DetachedContent | undefined,
) => {
  const ranged = A1Hash.literals.find((candidate) => candidate === hash);
  return detached !== undefined && detached.byteLength > 0 && ranged !== undefined
    ? detached.digest(ranged)
    : digest.digest(digestAlgorithm(hash), detached?.bytes() ?? content).pipe(
        Effect.mapError(
          () =>
            new CmsError({
              code: CmsErrorCodeValue.verifyError,
              reason: "Failed to digest the CMS content.",
              operation: CmsOperationValue.verify,
            }),
        ),
      );
};

const unverifiable = (error: CryptoError.CryptoError) =>
  new CmsError({
    code:
      error.reason._tag === "Unsupported"
        ? CmsErrorCodeValue.unsupportedAlgorithm
        : CmsErrorCodeValue.verifyError,
    reason: `The CMS signature could not be verified: ${error.message}`,
    operation: CmsOperationValue.verify,
  });

const verifyCheck = (
  signature: Signature.Signature["Service"],
  check: SignatureCheck,
  data?: Uint8Array,
) => verifySignatureCheck(signature, check, data).pipe(Effect.mapError(unverifiable));

export type SignatureOutcome = "valid" | "digestMismatch" | "signatureMismatch";
const rejected: SignatureOutcome = "signatureMismatch";

const signatureOutcome = Effect.fnUntraced(function* (
  { digest, signature }: CmsVerifyServices,
  signer: SignerReport,
  content: Uint8Array,
  detached: DetachedContent | undefined,
): Effect.fn.Return<SignatureOutcome, CmsError> {
  const check = signer.check;
  if (check === undefined) return "signatureMismatch";
  if (signer.ess === "unbound") return "signatureMismatch";
  if (signer.signedAttributes === undefined) {
    return (yield* verifyCheck(signature, check, detached?.bytes() ?? content))
      ? "valid"
      : "signatureMismatch";
  }
  const expected = signer.messageDigest;
  const hash = signer.digest;
  if (expected === undefined) return "digestMismatch";
  if (hash === undefined) {
    return yield* new CmsError({
      code: CmsErrorCodeValue.unsupportedAlgorithm,
      reason: "The CMS message digest algorithm is not supported.",
      operation: CmsOperationValue.verify,
    });
  }
  const actual = yield* contentDigest(digest, hash, content, detached);
  if (!Bytes.Equivalence(actual, expected)) return "digestMismatch";
  return (yield* verifyCheck(signature, check)) ? "valid" : "signatureMismatch";
});

const LinkStatus = Schema.Literals(["good", "revoked", "failed", "none"]);
type LinkStatus = (typeof LinkStatus)["Type"];

const linkStatus = (report: RevocationReport): LinkStatus =>
  Match.value(report).pipe(
    Match.withReturnType<LinkStatus>(),
    Match.when({ kind: "verified" }, ({ result }) =>
      result.status === "unknown" ? "none" : result.status,
    ),
    Match.when({ kind: "embeddedEvidence" }, ({ reasons }) =>
      reasons.some((reason) => reason !== "certificateMismatch") ? "failed" : "none",
    ),
    Match.when({ kind: "notChecked" }, () => "none"),
    Match.exhaustive,
  );

const pathRevocationStatus = (links: ReadonlyArray<LinkStatus>): CmsRevocationStatus =>
  links.includes("revoked")
    ? "revoked"
    : links.includes("failed")
      ? "failed"
      : links.length > 0 && links.every((link) => link === "good")
        ? "checked"
        : links.includes("good")
          ? "partial"
          : "not_checked";

export const verifySignedData = Effect.fn(function* (
  input: VerifyDetachedSignedDataEvidenceInput,
  checkRevocation: boolean,
  services: CmsVerifyServices,
  detached?: DetachedContent,
) {
  const valid = yield* Schema.decodeUnknownEffect(VerifyDetachedSignedDataEvidenceInputSchema)(
    input,
  ).pipe(
    Effect.mapError(
      (issue) =>
        new CmsError({
          code: CmsErrorCodeValue.verifyError,
          operation: CmsOperationValue.verify,
          schemaName: "VerifyDetachedSignedDataEvidenceInput",
          issueMessage: String(issue),
        }),
    ),
  );
  const { codecs, signature } = services;
  const roots = valid.trustedRoots ?? [];
  const at = valid.at ?? new Date(yield* Clock.currentTimeMillis);
  const report = yield* codecs.signedData(
    { cms: valid.cms, certificates: valid.certificates, roots, at },
    CmsOperationValue.verify,
  );
  const signer = report.signer;
  if (report.signerCount !== 1) {
    return yield* new CmsError({
      code: CmsErrorCodeValue.unsupportedSignerCount,
      operation: CmsOperationValue.verify,
      signerCount: report.signerCount,
    });
  }
  if (signer === undefined) {
    return yield* new CmsError({
      code: CmsErrorCodeValue.decodeError,
      reason: "CMS SignedData has no readable SignerInfo.",
      operation: CmsOperationValue.verify,
    });
  }
  if (report.contentType !== CmsOid.data) {
    return yield* new CmsError({
      code: CmsErrorCodeValue.decodeError,
      reason: "CMS SignedData eContentType is not id-data.",
      operation: CmsOperationValue.verify,
    });
  }
  if (report.content !== undefined) {
    return {
      result: {
        valid: false,
        chainValid: false,
        revocationStatus: "not_checked",
        signerSerialNumber: signer.serialNumber,
      } satisfies CmsVerifyResult,
      revocation: { ocsp: [], crls: [] },
      certificatePath: [],
      claimedSigningTime: undefined,
      timestampTokens: [],
      signatureValue: undefined,
      outcome: rejected,
      pathFailure: undefined,
      signerReport: signer,
      cmsCertificates: report.certificates,
    };
  }
  const checkChain = roots.length > 0;
  yield* Effect.annotateCurrentSpan({
    "signature_kit.cms.bytes": valid.cms.byteLength,
    "signature_kit.cms.content_bytes": detached?.byteLength ?? valid.content.byteLength,
    "signature_kit.cms.certificate_count": report.certificates.length,
    "signature_kit.cms.trusted_root_count": roots.length,
    "signature_kit.cms.chain_checked": checkChain,
  });
  const path = signer.path;
  const chainValid =
    signer.ess !== "unbound" &&
    path.kind === "valid" &&
    signer.certificate !== undefined &&
    (yield* Effect.forEach(path.checks, (check) => verifyCheck(signature, check))).every(Boolean);
  const revocation = { ocsp: [...report.revocation.ocsp], crls: [...report.revocation.crls] };
  const linkStatuses =
    checkRevocation && chainValid && path.kind === "valid"
      ? yield* Effect.forEach(path.chain.slice(0, -1), (certificate, index) =>
          Effect.gen(function* () {
            const issuer = path.chain[index + 1];
            if (issuer === undefined) return "none";
            const report = yield* evaluateRevocation(revocation, [certificate, issuer], at, {
              codecs,
              signature,
            }).pipe(
              Effect.mapError(
                () =>
                  new CmsError({
                    code: CmsErrorCodeValue.verifyError,
                    reason: "Failed to evaluate the embedded revocation evidence.",
                    operation: CmsOperationValue.verify,
                  }),
              ),
            );
            return linkStatus(report);
          }),
        )
      : [];
  const revocationStatus = pathRevocationStatus(linkStatuses);
  const outcome = yield* signatureOutcome(services, signer, valid.content, detached);
  const result: CmsVerifyResult = {
    valid: outcome === "valid",
    chainValid: chainValid && revocationStatus !== "revoked",
    revocationStatus,
    signerSerialNumber: signer.serialNumber,
  };
  yield* Effect.annotateCurrentSpan({
    "signature_kit.cms.valid": result.valid,
    "signature_kit.cms.chain_valid": result.chainValid,
    "signature_kit.cms.revocation_status": result.revocationStatus,
  });
  return {
    result,
    revocation,
    certificatePath: chainValid && path.kind === "valid" ? path.chain : [],
    claimedSigningTime: signer.signingTime,
    timestampTokens: signer.timestampTokens,
    signatureValue: signer.signature,
    outcome,
    pathFailure: path.kind === "failed" ? path.reason : undefined,
    signerReport: signer,
    cmsCertificates: report.certificates,
  };
}, Traced.withSpan(CmsOperationValue.verify));

export const verifyDetachedSignedDataEvidence = (
  input: Omit<VerifyDetachedSignedDataEvidenceInput, "content">,
  content: DetachedContent,
  services: CmsVerifyServices,
) => verifySignedData({ ...input, content: new Uint8Array(0) }, false, services, content);

export const verifyDetachedSignedData = Effect.fnUntraced(function* (
  input: VerifyDetachedSignedDataInput,
) {
  const services = {
    codecs: yield* Codecs,
    digest: yield* Digest.Digest,
    signature: yield* Signature.Signature,
  };
  const { result } = yield* verifySignedData(input, true, services);
  return result;
});
