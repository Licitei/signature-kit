import { Bytes } from "effect";
import type { RevocationReport } from "./config.js";
import { isHold } from "./revocation.js";
import type {
  ProfileEvidence,
  ValidationPolicy,
  LegalLevel,
  EtsiIndication,
  EtsiSubIndication,
  ValidationCode,
  ValidationIssue,
  ValidationLtv,
  ValidationRevocation,
  ValidationStatus,
  ValidationVerdict,
} from "./report.js";

const modificationCodes = new Set<ValidationCode>([
  "forgedTrustAnchor",
  "modifiedAfterSigning",
  "trailingBytes",
  "unknownChangesAfterSigning",
  "mdpViolation",
  "pageContentChangedAfterSigning",
  "unknownObjectsAfterSigning",
  "forbiddenChangesAfterSigning",
]);

const subIndications: Partial<Record<ValidationCode, EtsiSubIndication>> = {
  byteRangeInvalid: "FORMAT_FAILURE",
  signatureDataMalformed: "FORMAT_FAILURE",
  digestMismatch: "HASH_FAILURE",
  signatureMismatch: "SIG_CRYPTO_FAILURE",
  signerCertificateMissing: "NO_SIGNING_CERTIFICATE_FOUND",
  chainUntrusted: "NO_CERTIFICATE_CHAIN_FOUND",
  forgedTrustAnchor: "NO_CERTIFICATE_CHAIN_FOUND",
  chainConstraintsFailure: "CHAIN_CONSTRAINTS_FAILURE",
  chainGeneralFailure: "CERTIFICATE_CHAIN_GENERAL_FAILURE",
  chainSearchLimitReached: "CERTIFICATE_CHAIN_GENERAL_FAILURE",
  certificateExpired: "EXPIRED",
  certificateNotYetValid: "NOT_YET_VALID",
  certificateOutOfBoundsNoProof: "OUT_OF_BOUNDS_NO_POE",
  revoked: "REVOKED",
  revokedNoProof: "REVOKED_NO_POE",
  caRevoked: "REVOKED_CA_NO_POE",
  timestampOrderContradictory: "TIMESTAMP_ORDER_FAILURE",
  revocationNotChecked: "TRY_LATER",
  certificateOnHold: "TRY_LATER",
  noSignatures: "SIGNED_DATA_NOT_FOUND",
  unreadableDocument: "FORMAT_FAILURE",
  mdpViolation: "SIG_CONSTRAINTS_FAILURE",
  pageContentChangedAfterSigning: "SIG_CONSTRAINTS_FAILURE",
  unknownObjectsAfterSigning: "SIG_CONSTRAINTS_FAILURE",
  forbiddenChangesAfterSigning: "SIG_CONSTRAINTS_FAILURE",
  unknownChangesAfterSigning: "SIG_CONSTRAINTS_FAILURE",
  modifiedAfterSigning: "SIG_CONSTRAINTS_FAILURE",
  trailingBytes: "SIG_CONSTRAINTS_FAILURE",
  weakDigestAlgorithm: "CRYPTO_CONSTRAINTS_FAILURE_NO_POE",
  weakKey: "CRYPTO_CONSTRAINTS_FAILURE_NO_POE",
  certificateNotForSigning: "CHAIN_CONSTRAINTS_FAILURE",
  unsupportedSignatureFormat: "FORMAT_FAILURE",
};

const severityRank = { error: 3, indeterminate: 2, warning: 1, info: 0 };

export const decide = (
  issues: ReadonlyArray<ValidationIssue>,
  passed: ValidationCode,
): ValidationVerdict => {
  const failed = ({ code, severity }: ValidationIssue) =>
    severity === "error" && !modificationCodes.has(code);
  const rank = (entry: ValidationIssue) => (failed(entry) ? 4 : severityRank[entry.severity]);
  const top = [...issues].sort((a, b) => rank(b) - rank(a))[0];
  const indication: EtsiIndication =
    top !== undefined && failed(top)
      ? "TOTAL-FAILED"
      : top?.severity === "error" || top?.severity === "indeterminate"
        ? "INDETERMINATE"
        : "TOTAL-PASSED";
  const status: ValidationStatus =
    top?.severity === "error"
      ? "invalid"
      : top?.severity === "indeterminate"
        ? "indeterminate"
        : top?.severity === "warning"
          ? "validWithWarnings"
          : "valid";
  const subIndication =
    indication === "TOTAL-PASSED" || top === undefined ? undefined : subIndications[top.code];
  return {
    status,
    indication,
    ...(subIndication === undefined ? {} : { subIndication }),
    reason: top !== undefined && top.severity !== "info" ? top.code : passed,
  };
};

export const embeddedCaRevocation = (
  caLinks: ReadonlyArray<{ readonly origin: ValidationRevocation["origin"] }>,
  embeddedPath: ReadonlyArray<Uint8Array>,
  path: ReadonlyArray<Uint8Array>,
) =>
  caLinks.every(({ origin }, index) => {
    const embeddedIssuer = embeddedPath[index + 1];
    const issuerDer = path[index + 1];
    return (
      origin === "embedded" &&
      embeddedIssuer !== undefined &&
      issuerDer !== undefined &&
      Bytes.Equivalence(embeddedIssuer, issuerDer)
    );
  });

export const signatureLtv = (
  trustedSignature: boolean,
  stamped: boolean,
  revocation: ValidationRevocation,
  caRevocationEmbedded: boolean,
  level: ValidationLtv["level"],
  tsaRevocationEmbedded: boolean,
  archived: boolean,
): ValidationLtv => {
  const missing: ValidationLtv["missing"][number][] = [];
  if (!stamped) missing.push("timestamp");
  else if (!tsaRevocationEmbedded) missing.push("tsaRevocation");
  if (!(revocation.status === "good" && revocation.origin === "embedded"))
    missing.push("revocation");
  if (
    !caRevocationEmbedded ||
    (revocation.chain !== "checked" && revocation.chain !== "notApplicable")
  )
    missing.push("caRevocation");
  if (!archived) missing.push("archiveTimestamp");
  return {
    ...(level === undefined ? {} : { level }),
    selfContained: trustedSignature && missing.every((item) => item === "archiveTimestamp"),
    missing,
  };
};

export const isSuspended = (report: RevocationReport) =>
  report.kind === "verified" && report.result.status === "revoked" && isHold(report.result);

export const conclusiveRevocation = (report: RevocationReport) =>
  report.kind === "verified" && report.result.status !== "unknown";

export const profileEvidence = (
  observedLevel: ProfileEvidence["observedLevel"],
  policy: ValidationPolicy | undefined,
  policyHashValid: boolean | undefined,
  intact: boolean,
  trusted: boolean,
  passed: boolean,
  timestamped: boolean,
  archiveVerified: boolean,
  ltv: ValidationLtv,
): ProfileEvidence => {
  const missing: ProfileEvidence["missing"][number][] = [];
  const pades = policy?.family === "PAdES" && policyHashValid === true;
  const archive = policy?.kind === "AD-RA" || observedLevel === "B-LTA";
  const longTerm =
    archive || policy?.kind === "AD-RC" || policy?.kind === "AD-RV" || observedLevel === "B-LT";
  const needsTime = longTerm || policy?.kind === "AD-RT" || observedLevel === "B-T";
  if (!intact) missing.push("integrity");
  if (!trusted) missing.push("signerChain");
  if (!passed) missing.push("verdict");
  if (!pades) missing.push("policy");
  const hasData = observedLevel === "B-LT" || observedLevel === "B-LTA";
  if (needsTime && (!timestamped || longTerm) && ltv.missing.includes("tsaRevocation"))
    missing.push("tsaRevocation");
  else if (needsTime && !timestamped)
    missing.push(observedLevel === "B-B" ? "timestamp" : "tsaChain");
  if (longTerm) {
    if (!hasData) missing.push("validationData");
    for (const item of ltv.missing) {
      if (item === "revocation" || item === "caRevocation") missing.push(item);
    }
  }
  if (archive && !archiveVerified) missing.push("archiveTimestamp");
  const verifiedLevel =
    !intact || !trusted || observedLevel === undefined
      ? undefined
      : !timestamped
        ? "B-B"
        : !hasData || !ltv.selfContained
          ? "B-T"
          : archiveVerified && observedLevel === "B-LTA"
            ? "B-LTA"
            : "B-LT";
  return {
    observedLevel,
    verifiedLevel,
    policyHashValid,
    complete: verifiedLevel !== undefined && missing.length === 0,
    missing,
  };
};

export const legalLevel = (
  passed: boolean,
  trusted: boolean,
  icpBrasil: boolean,
  complete: boolean,
  tsaComplete: boolean,
): LegalLevel | undefined => {
  if (!passed || !trusted || !tsaComplete) return undefined;
  return icpBrasil && complete ? "qualified" : "advanced";
};
