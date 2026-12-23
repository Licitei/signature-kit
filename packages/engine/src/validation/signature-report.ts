import { Duration, Effect, Match, Option } from "effect";
import { Digest } from "effect/crypto";
import {
  decide,
  legalLevel,
  profileEvidence,
  embeddedCaRevocation,
  signatureLtv,
} from "./decisions.js";
import { verifyIcpBrasilPolicyHash } from "../cms/icp-brasil.js";
import { reportPolicy } from "../verification-evidence.js";
import type {
  SignatureEvidence,
  VerificationServices,
  VerifiedDocumentTimestamp,
} from "../verification-evidence.js";
import { sliceParts } from "../pdf-contents.js";
import type { PdfSignatureVerification } from "../rpc.js";
import { icpBrasilCertificateType, icpBrasilSignaturePolicy } from "./icp-brasil-oids.js";
import { ValidationCurve, validationSeverities } from "./report.js";
import type {
  ChangeCategory,
  SignatureValidation,
  ValidationCertificate,
  ValidationChange,
  ValidationCode,
  ValidationIssue,
  ValidationRevocation,
} from "./report.js";
import { evaluateRevocation } from "./revocation.js";
import { codecsUnavailable } from "./online-evidence.js";
import type { Certificates, FetchedEvidence } from "./online-evidence.js";
import type { RevocationReport } from "./config.js";
import type { TrustAnchor, TrustStore } from "./trust-store.js";
import type { CodecCertificate } from "../wasm/codecs.js";
import type {
  PdfCoreError,
  PdfCoreRevisionChanges,
  PdfCoreSignatureFields,
} from "../wasm/config.js";
import * as Traced from "../tracing.js";

export const DEFAULT_TIMEOUT = Duration.seconds(10);
export const DEFAULT_MAX_FETCHES = 16;
export const CLAIMED_TIME_SKEW = Duration.minutes(5);
export const CLAIMED_TIME_LAG = Duration.hours(24);

export type CertificateDetails = {
  readonly der: Uint8Array;
  readonly info: CodecCertificate;
  readonly sha256: string;
};

export const issue = (code: ValidationCode): ValidationIssue => ({
  code,
  severity: validationSeverities[code],
});

export type TrustIndex = {
  readonly store: TrustStore["Service"];
  readonly roots: ReadonlyArray<Uint8Array>;
  readonly anchorDigests: ReadonlyMap<string, TrustAnchor>;
  readonly anchorSubjects: ReadonlySet<string>;
};

export const maskCpf = (cpf: string) => `***.${cpf.slice(3, 6)}.${cpf.slice(6, 9)}-**`;
export const maskCnpj = (cnpj: string) =>
  `${cnpj.slice(0, 2)}.${cnpj.slice(2, 5)}.${cnpj.slice(5, 8)}/${cnpj.slice(8, 12)}-**`;

export const maskIdentifiers = (text: string) =>
  text
    .replace(/:(?:\d{14}|\d{11})(?=$|[,;+])/g, "")
    .replace(/(?<!\d)\d{14}(?!\d)/g, maskCnpj)
    .replace(/(?<!\d)\d{11}(?!\d)/g, maskCpf);

export const maskName = (text: string | null) => (text === null ? null : maskIdentifiers(text));

export const signerDocument = (
  cpf: string | null,
  cnpj: string | null,
): Pick<NonNullable<SignatureValidation["signer"]>, "document"> =>
  cnpj !== null
    ? { document: { kind: "cnpj", masked: maskCnpj(cnpj) } }
    : cpf !== null
      ? { document: { kind: "cpf", masked: maskCpf(cpf) } }
      : {};

export const changeCategory = (
  kind: PdfCoreRevisionChanges["changes"][number]["kind"],
): ChangeCategory =>
  Match.value(kind).pipe(
    Match.withReturnType<ChangeCategory>(),
    Match.when("signature", () => "signature"),
    Match.whenOr("signatureField", "widgetAppearance", "acroForm", () => "signatureField"),
    Match.when("formValue", () => "formFill"),
    Match.whenOr("annotation", "link", () => "annotation"),
    Match.when("dss", () => "validationData"),
    Match.when("docTimeStamp", () => "documentTimestamp"),
    Match.when("pageContent", () => "pageContent"),
    Match.when("catalogOther", () => "metadata"),
    Match.when("unknown", () => "unknown"),
    Match.exhaustive,
  );

export const groupChanges = (
  entries: ReadonlyArray<{
    readonly change: PdfCoreRevisionChanges["changes"][number];
    readonly permitted: boolean;
  }>,
  revisions: ReadonlyArray<number>,
): ValidationChange[] => {
  const groups = new Map<string, ValidationChange>();
  for (const { change, permitted } of entries) {
    const category = changeCategory(change.kind);
    const revisionIndex = Math.max(0, revisions.indexOf(change.revisionEnd));
    const key = `${revisionIndex}:${category}:${change.change}:${permitted}`;
    const current = groups.get(key);
    groups.set(key, {
      category,
      change: change.change,
      revisionIndex,
      permitted,
      count: (current?.count ?? 0) + 1,
      fieldNames: [...new Set([...(current?.fieldNames ?? []), ...change.fieldNames])],
    });
  }
  return [...groups.values()].sort((a, b) => a.revisionIndex - b.revisionIndex);
};

export type LinkOutcome = {
  readonly report: RevocationReport;
  readonly at: Date | undefined;
  readonly origin: "embedded" | "fetched" | undefined;
};

export const outcomeRank = ({ report }: LinkOutcome) =>
  report.kind === "verified"
    ? { revoked: 0, good: 1, unknown: 2 }[report.result.status]
    : report.kind === "embeddedEvidence"
      ? 3
      : 4;

export const evaluateLink = Effect.fn(function* (
  embedded: SignatureEvidence["revocation"],
  fetched: SignatureEvidence["revocation"],
  certificate: Uint8Array,
  issuer: Uint8Array,
  times: ReadonlyArray<Date>,
  fetchedTimes: ReadonlyArray<Date>,
  services: VerificationServices,
): Effect.fn.Return<LinkOutcome, PdfCoreError> {
  const attempt = (
    evidence: SignatureEvidence["revocation"],
    at: Date,
    origin: "embedded" | "fetched",
  ) => ({ evidence, at, origin });
  const attempts = [
    ...times.map((at) => attempt(embedded, at, "embedded")),
    ...fetchedTimes.map((at) => attempt(fetched, at, "fetched")),
  ];
  const outcomes = yield* Effect.forEach(attempts, ({ evidence, at, origin }) =>
    evaluateRevocation(evidence, [certificate, issuer], at, services).pipe(
      Effect.map((report): LinkOutcome => ({ report, at, origin })),
    ),
  );
  const best = [...outcomes].sort((left, right) => outcomeRank(left) - outcomeRank(right))[0];
  return best === undefined || best.report.kind === "notChecked"
    ? { report: { kind: "notChecked" }, at: undefined, origin: undefined }
    : best.report.kind === "verified"
      ? best
      : { ...best, at: undefined, origin: undefined };
});

export const describeCertificates = Effect.fn(function* (
  certificates: Certificates,
  ders: ReadonlyArray<Uint8Array>,
) {
  const byDigest = new Map<string, CertificateDetails | undefined>();
  const digests: string[] = [];
  for (const der of ders) {
    const { sha256, info } = yield* certificates(der);
    digests.push(sha256);
    if (byDigest.has(sha256)) continue;
    byDigest.set(
      sha256,
      Option.isSome(info)
        ? ({ der, info: info.value, sha256 } satisfies CertificateDetails)
        : undefined,
    );
  }
  return { byDigest, digests };
});

export const displayChain = (
  signer: CertificateDetails,
  pool: ReadonlyArray<CertificateDetails>,
): CertificateDetails[] => {
  const extend = (
    chain: CertificateDetails[],
    current: CertificateDetails,
  ): CertificateDetails[] => {
    if (chain.length >= 8 || current.info.subject.raw === current.info.issuer.raw) return chain;
    const next = pool.find(
      (candidate) =>
        candidate.info.subject.raw === current.info.issuer.raw &&
        !chain.some(({ sha256 }) => sha256 === candidate.sha256),
    );
    return next === undefined ? chain : extend([...chain, next], next);
  };
  return extend([signer], signer);
};

export const certificateEntry = (
  details: CertificateDetails,
  role: ValidationCertificate["role"],
  anchor: TrustAnchor | undefined,
): ValidationCertificate => ({
  subject: maskIdentifiers(details.info.subject.raw),
  commonName: maskName(details.info.subject.commonName),
  issuer: maskIdentifiers(details.info.issuer.raw),
  serialNumber: details.info.serialNumber,
  notBefore: details.info.notBefore,
  notAfter: details.info.notAfter,
  sha256: details.sha256,
  role,
  ...(anchor === undefined ? {} : { anchor: anchor.id }),
});

export const pathFailureCode = (
  failure: SignatureEvidence["pathFailure"],
  chain: ReadonlyArray<CertificateDetails>,
  time: Date,
  proven: boolean,
): ValidationCode => {
  if (failure === "outsideValidity") {
    const outside = chain.find(
      ({ info }) =>
        info.notAfter.getTime() < time.getTime() || info.notBefore.getTime() > time.getTime(),
    );
    if (outside !== undefined && outside.info.notBefore.getTime() > time.getTime()) {
      return "certificateNotYetValid";
    }
    return proven ? "certificateExpired" : "certificateOutOfBoundsNoProof";
  }
  if (failure === "signingKeyUsageMissing") return "certificateNotForSigning";
  if (failure === "searchLimitReached") return "chainSearchLimitReached";
  if (failure === "tooLong" || failure === "tooManyCandidates") return "chainGeneralFailure";
  if (failure === undefined || failure === "issuerNotFound") return "chainUntrusted";
  return "chainConstraintsFailure";
};

export type RevocationCheck = {
  readonly revocation: ValidationRevocation;
  readonly caRevocationEmbedded: boolean;
};

export type SignatureContext = {
  readonly index: number;
  readonly parts: ReadonlyArray<Uint8Array>;
  readonly byteLength: number;
  readonly sha256: string;
  readonly verification: PdfSignatureVerification;
  readonly evidence: SignatureEvidence | undefined;
  readonly embeddedPath: ReadonlyArray<Uint8Array>;
  readonly changes: PdfCoreRevisionChanges | undefined;
  readonly fields: PdfCoreSignatureFields;
  readonly fieldNames: ReadonlyArray<string>;
  readonly revisions: ReadonlyArray<number>;
  readonly validatedAt: Date;
  readonly anchorDigests: ReadonlyMap<string, TrustAnchor>;
  readonly anchorSubjects: ReadonlySet<string>;
  readonly verifiedTimestamps: ReadonlyArray<VerifiedDocumentTimestamp>;
  readonly fetched: FetchedEvidence | undefined;
  readonly certificates: Certificates;
};

export const signatureReport = Effect.fn(function* (
  context: SignatureContext,
  services: VerificationServices,
) {
  const { verification, evidence, validatedAt } = context;
  const issues: ValidationCode[] = [];
  const field = context.fields.fields.find(({ name }) => name === verification.fieldName);
  const widget = field?.widgets.find(
    (candidate) => candidate.page !== undefined && candidate.rect !== undefined,
  );
  const revisionEnd = verification.coverage.revisionEnd;
  const revisionIndex =
    revisionEnd === undefined ? undefined : context.revisions.indexOf(revisionEnd);
  const laterRevisions =
    revisionIndex === undefined || revisionIndex < 0
      ? 0
      : context.revisions.length - 1 - revisionIndex;

  const timestampStatus =
    verification.timestampEvidence.kind === "verified"
      ? "valid"
      : verification.timestampEvidence.kind === "unverified"
        ? verification.timestampEvidence.reason === "invalidToken"
          ? "invalid"
          : "untrusted"
        : undefined;
  const proven =
    verification.evaluationTime.source === "signatureTimestamp" ||
    verification.evaluationTime.source === "documentTimestamp";
  const bestSignatureTime = proven ? verification.evaluationTime.at : validatedAt;
  const time: SignatureValidation["time"] = {
    ...(verification.claimedSigningTime === undefined
      ? {}
      : { claimed: verification.claimedSigningTime }),
    ...(timestampStatus === undefined
      ? {}
      : {
          signatureTimestamp: {
            status: timestampStatus,
            ...(verification.timestampEvidence.kind === "verified"
              ? { genTime: verification.timestampEvidence.genTime }
              : {}),
          },
        }),
    ...(verification.evaluationTime.source === "documentTimestamp"
      ? { documentTimestamp: verification.evaluationTime.at }
      : {}),
    bestSignatureTime,
    source:
      verification.evaluationTime.source === "signatureTimestamp"
        ? "signatureTimestamp"
        : verification.evaluationTime.source === "documentTimestamp"
          ? "documentTimestamp"
          : "validationTime",
  };

  const signerReport = evidence?.signerReport;
  const isSignature = verification.kind === "signature";
  const curve =
    signerReport?.check?.scheme === "ecdsa"
      ? ValidationCurve.literals[signerReport.check.parameter - 1]
      : undefined;

  const integrity: SignatureValidation["integrity"] = {
    status:
      verification.integrity === "valid"
        ? "intact"
        : verification.integrity === "unsupported"
          ? "unsupported"
          : "broken",
    ...(evidence === undefined
      ? {}
      : {
          byteRange: [
            evidence.byteRange[0],
            evidence.byteRange[1],
            evidence.byteRange[2],
            evidence.byteRange[3],
          ],
          ...(evidence.subFilter === undefined ? {} : { subFilter: evidence.subFilter }),
        }),
    ...(signerReport?.digest === undefined ? {} : { digestAlgorithm: signerReport.digest }),
  };
  if (verification.coverage.kind === "invalid") issues.push("byteRangeInvalid");
  else if (!isSignature) {
    const stamp = verification.timestampEvidence;
    issues.push(
      stamp.kind === "verified"
        ? "documentTimestampValid"
        : stamp.kind === "unverified"
          ? stamp.reason === "tsaTrustMissing"
            ? "chainUntrusted"
            : stamp.reason === "chainSearchLimitReached"
              ? "chainSearchLimitReached"
              : "signatureMismatch"
          : "signatureDataMalformed",
    );
  } else if (verification.integrity === "unsupported") issues.push("unsupportedSignatureFormat");
  else if (verification.integrity === "invalid") {
    issues.push(
      evidence === undefined
        ? "signatureDataMalformed"
        : evidence.outcome === "digestMismatch"
          ? "digestMismatch"
          : "signatureMismatch",
    );
  }

  const signerDer = signerReport?.certificate;
  const poolDers = [
    ...(evidence?.cmsCertificates ?? []),
    ...(evidence?.certificates ?? []),
    ...(context.fetched?.certificates ?? []),
  ];
  const pathDers = evidence?.certificatePath ?? [];
  const described = yield* describeCertificates(context.certificates, [
    ...(signerDer === undefined ? [] : [signerDer]),
    ...poolDers,
    ...pathDers,
  ]);
  const signerOffset = signerDer === undefined ? 0 : 1;
  const signerDetails =
    signerDer === undefined ? undefined : described.byDigest.get(described.digests[0] ?? "");
  const resolveList = (start: number, length: number) =>
    described.digests.slice(start, start + length).flatMap((digestHex) => {
      const details = described.byDigest.get(digestHex);
      return details === undefined ? [] : [details];
    });
  const pool = resolveList(signerOffset, poolDers.length);
  const trustedPath = resolveList(signerOffset + poolDers.length, pathDers.length);
  const anchorDetails = trustedPath.at(-1);
  const anchor =
    anchorDetails === undefined ? undefined : context.anchorDigests.get(anchorDetails.sha256);
  const trusted = anchor !== undefined && trustedPath.length > 0;
  const shownChain = trusted
    ? trustedPath
    : signerDetails === undefined
      ? []
      : displayChain(signerDetails, pool);
  const chain = shownChain.map((details, position) =>
    certificateEntry(
      details,
      position === 0
        ? "signer"
        : position === shownChain.length - 1 && details.info.profile?.selfIssued === true
          ? "root"
          : "intermediate",
      context.anchorDigests.get(details.sha256),
    ),
  );

  const intact = verification.integrity === "valid";
  if (isSignature && intact) {
    if (signerDetails === undefined) issues.push("signerCertificateMissing");
    else if (!trusted) {
      const top = shownChain.at(-1);
      const forged =
        (evidence?.pathFailure === undefined || evidence.pathFailure === "issuerNotFound") &&
        (shownChain.some(
          (details) =>
            context.anchorSubjects.has(details.info.subject.raw) &&
            !context.anchorDigests.has(details.sha256),
        ) ||
          (top !== undefined &&
            top.info.subject.raw !== top.info.issuer.raw &&
            context.anchorSubjects.has(top.info.issuer.raw)));
      issues.push(
        forged
          ? "forgedTrustAnchor"
          : pathFailureCode(evidence?.pathFailure, shownChain, bestSignatureTime, proven),
      );
    }
  }

  const profile = signerDetails?.info.profile;
  if (isSignature && signerDetails !== undefined && profile?.keyUsage !== undefined) {
    if ((profile.keyUsage & 0xc000) === 0) issues.push("certificateNotForSigning");
  }
  if (
    isSignature &&
    trusted &&
    signerDetails !== undefined &&
    signerDetails.info.notAfter.getTime() < validatedAt.getTime()
  ) {
    issues.push("certificateExpiredSinceSigning");
  }

  const unchecked: RevocationCheck = {
    revocation: { status: "notChecked", chain: "notApplicable" },
    caRevocationEmbedded: true,
  };
  const checkRevocation = Effect.fnUntraced(function* () {
    if (!isSignature || !intact || !trusted || evidence === undefined) return unchecked;
    const path = evidence.certificatePath;
    const [signer, issuer] = path;
    const embedded = evidence.revocation;
    const fetchedEvidence = {
      ocsp: context.fetched?.ocsp ?? [],
      crls: context.fetched?.crls ?? [],
    };
    const times = proven ? [bestSignatureTime, validatedAt] : [validatedAt];
    const evaluate = (certificate: Uint8Array, certificateIssuer: Uint8Array) =>
      evaluateLink(
        embedded,
        fetchedEvidence,
        certificate,
        certificateIssuer,
        times,
        context.fetched === undefined ? [validatedAt] : [validatedAt, context.fetched.fetchedAt],
        services,
      ).pipe(Effect.mapError(codecsUnavailable));
    if (signer === undefined || issuer === undefined) return unchecked;
    const leaf = yield* evaluate(signer, issuer);
    const caLinks = yield* Effect.forEach(
      path.slice(1, -1).flatMap((certificate, offset) => {
        const certificateIssuer = path[offset + 2];
        return certificateIssuer === undefined ? [] : [{ certificate, certificateIssuer }];
      }),
      ({ certificate, certificateIssuer }) => evaluate(certificate, certificateIssuer),
    );
    const caStatuses = caLinks.map((link) =>
      link.report.kind === "verified" ? link.report.result.status : "notChecked",
    );
    const chainStatus: ValidationRevocation["chain"] =
      caStatuses.length === 0
        ? "checked"
        : caStatuses.includes("revoked")
          ? "revoked"
          : caStatuses.every((status) => status === "good")
            ? "checked"
            : caStatuses.some((status) => status === "good")
              ? "partial"
              : "notChecked";
    const report = leaf.report;
    const leafRevocation: ValidationRevocation =
      report.kind === "verified"
        ? {
            status: report.result.status,
            source: report.source,
            ...(leaf.origin === undefined ? {} : { origin: leaf.origin }),
            ...(leaf.at === undefined ? {} : { checkedAt: leaf.at }),
            ...(report.result.status === "revoked" ? { revokedAt: report.result.at } : {}),
            ...(report.result.status === "revoked" && report.result.reason !== undefined
              ? { reasonCode: report.result.reason }
              : {}),
            chain: chainStatus,
          }
        : {
            status: report.kind === "embeddedEvidence" ? "failed" : "notChecked",
            chain: chainStatus,
          };
    if (report.kind !== "verified") {
      issues.push("revocationNotChecked");
      if (report.kind === "embeddedEvidence") issues.push("revocationEvidenceInvalid");
    } else if (report.result.status === "revoked") {
      if (!proven) issues.push("revokedNoProof");
      else if (report.result.at.getTime() <= bestSignatureTime.getTime()) issues.push("revoked");
      else issues.push("revokedAfterSigning");
    } else if (report.result.status === "unknown") issues.push("revocationNotChecked");
    if (chainStatus === "revoked") issues.push("caRevoked");
    else if (chainStatus !== "checked") issues.push("caRevocationNotChecked");
    if (context.fetched?.failures.has(context.index) === true) issues.push("revocationFetchFailed");
    return {
      revocation: leafRevocation,
      caRevocationEmbedded: embeddedCaRevocation(caLinks, context.embeddedPath, path),
    };
  });
  const { revocation, caRevocationEmbedded } = yield* checkRevocation();

  if (isSignature && intact) {
    if (timestampStatus === undefined) issues.push("noTimestamp");
    else if (timestampStatus === "invalid") issues.push("timestampInvalid");
    else if (timestampStatus === "untrusted") issues.push("timestampUntrusted");
    const claimed = verification.claimedSigningTime;
    if (claimed !== undefined && verification.timestampEvidence.kind === "verified") {
      const genTime = verification.timestampEvidence.genTime.getTime();
      if (
        claimed.getTime() - genTime > Duration.toMillis(CLAIMED_TIME_SKEW) ||
        genTime - claimed.getTime() > Duration.toMillis(CLAIMED_TIME_LAG)
      ) {
        issues.push("claimedTimeMismatch");
      }
    }
  }

  const keyBits = profile?.publicKey.bits;
  const weakDigest = signerReport?.digest === "sha1";
  const weakKey =
    profile !== undefined &&
    ((profile.publicKey.kind === "rsa" && profile.publicKey.bits < 2048) ||
      (profile.publicKey.kind === "ec" && profile.publicKey.bits < 256));
  if (isSignature && intact && weakDigest) issues.push("weakDigestAlgorithm");
  if (isSignature && intact && weakKey) issues.push("weakKey");

  const reportedPolicy = signerReport?.policy;
  const policyHashValid =
    reportedPolicy === undefined
      ? undefined
      : verifyIcpBrasilPolicyHash(
          reportedPolicy.oid,
          reportedPolicy.hashAlgorithm,
          reportedPolicy.hash,
        );
  const policy =
    reportedPolicy === undefined || policyHashValid === false
      ? undefined
      : icpBrasilSignaturePolicy(reportedPolicy.oid);
  if (isSignature && intact && policy === undefined) issues.push("noSignaturePolicy");
  if (isSignature && intact && trusted && anchor?.kind !== "icpBrasil") issues.push("notIcpBrasil");

  const changes = context.changes;
  const policyEntry =
    changes === undefined || revisionEnd === undefined
      ? undefined
      : changes.policies.find(
          ({ byteRange }) => verification.coverage.revisionEnd === byteRange[2] + byteRange[3],
        );
  if (changes === undefined && verification.coverage.kind !== "invalid" && intact) {
    issues.push("unknownChangesAfterSigning");
  }
  const classifyModifications = (): SignatureValidation["modifications"] => {
    if (changes === undefined || verification.coverage.kind === "invalid") {
      return { fieldLock: false, status: "none", changes: [], pageContentChanged: false };
    }
    const classified = reportPolicy(
      {
        byteRange: policyEntry?.byteRange ?? [0, 0, 0, 0],
        fieldName: policyEntry?.fieldName ?? "",
        fieldLocks: policyEntry?.fieldLocks ?? [],
        docMdp: policyEntry?.docMdp ?? 2,
      },
      changes,
      context.fieldNames,
      context.verifiedTimestamps,
    );
    const permitted = classified?.permittedChanges ?? [];
    const violations = classified?.violations ?? [];
    const entries = [
      ...permitted.map((change) => ({ change, permitted: true })),
      ...violations.map((change) => ({ change, permitted: false })),
    ];
    const grouped = groupChanges(entries, context.revisions);
    const forbidden = violations.length > 0 || changes.pageContentChanged;
    if (changes.pageContentChanged) issues.push("pageContentChangedAfterSigning");
    if (violations.some(({ kind }) => kind === "unknown"))
      issues.push("unknownObjectsAfterSigning");
    if (violations.some(({ kind }) => kind !== "unknown")) {
      issues.push(
        policyEntry?.docMdp !== undefined || (policyEntry?.fieldLocks.length ?? 0) > 0
          ? "mdpViolation"
          : "forbiddenChangesAfterSigning",
      );
    }
    if (permitted.length > 0) issues.push("permittedChangesAfterSigning");
    return {
      ...(policyEntry?.docMdp === undefined ? {} : { docMdp: policyEntry.docMdp }),
      fieldLock: (policyEntry?.fieldLocks.length ?? 0) > 0,
      status: forbidden ? "forbidden" : entries.length > 0 ? "permitted" : "none",
      changes: grouped,
      pageContentChanged: changes.pageContentChanged,
    };
  };
  const modifications = classifyModifications();
  if (laterRevisions > 0) issues.push("laterRevisions");

  const timestamped = timestampStatus === "valid" || time.documentTimestamp !== undefined;
  const trustedSignature = isSignature && intact && trusted;
  const tsaPaths = evidence?.tsaPaths ?? [];
  const tsaRevocation =
    tsaPaths.length > 0 &&
    evidence !== undefined &&
    (yield* Effect.forEach(tsaPaths, ({ path, genTime }) =>
      evaluateRevocation(evidence.revocation, path, genTime, services).pipe(
        Effect.map((report) => report.kind === "verified" && report.result.status === "good"),
        Effect.mapError(codecsUnavailable),
      ),
    )).every(Boolean);
  const ltv = signatureLtv(
    trustedSignature,
    timestamped,
    revocation,
    caRevocationEmbedded,
    verification.ltvLevel,
    tsaRevocation,
  );
  if (trustedSignature && !ltv.selfContained) issues.push("ltvIncomplete");

  if (isSignature && issues.length === 0 && intact) issues.push("signatureIntact");

  const revisionSha256 =
    revisionEnd === undefined || integrity.status !== "intact"
      ? undefined
      : revisionEnd === context.byteLength
        ? context.sha256
        : yield* services.digest.digestHex(
            Digest.sha256,
            sliceParts(context.parts, 0, Math.min(revisionEnd, context.byteLength)),
          );

  const unique = [...new Set(issues)].map(issue);
  const icpBrasilType =
    profile === undefined ? undefined : icpBrasilCertificateType(profile.policies);
  const cpf = signerDetails?.info.cpf ?? null;
  const cnpj = signerDetails?.info.cnpj ?? null;
  const verdict = decide(
    unique,
    verification.kind === "documentTimestamp" ? "documentTimestampValid" : "signatureIntact",
  );
  const passed = verdict.indication === "TOTAL-PASSED";
  const evidenceProfile = profileEvidence(
    evidence?.observedLevel,
    policy,
    policyHashValid,
    intact,
    trusted,
    passed,
    timestamped,
    verification.ltvLevel === "B-LTA",
    ltv,
  );
  const level = legalLevel(
    passed,
    trustedSignature && revocation.status === "good" && revocation.chain === "checked",
    anchor?.kind === "icpBrasil",
    evidenceProfile.complete,
    timestamped
      ? tsaRevocation && timestampStatus !== "invalid" && timestampStatus !== "untrusted"
      : timestampStatus === undefined &&
          !evidenceProfile.missing.includes("timestamp") &&
          !evidenceProfile.missing.includes("tsaChain"),
  );
  return {
    index: context.index,
    kind: verification.kind,
    ...(verification.fieldName === undefined ? {} : { fieldName: verification.fieldName }),
    ...(widget?.page === undefined || widget.rect === undefined
      ? {}
      : { widget: { page: widget.page, rect: widget.rect } }),
    verdict,
    ...(signerDetails === undefined
      ? {}
      : {
          signer: {
            name: maskName(signerDetails.info.subject.commonName),
            holderKind: signerDetails.info.holderKind,
            ...signerDocument(cpf, cnpj),
            organization: maskName(signerDetails.info.subject.organization),
            email:
              signerDetails.info.subjectAltName
                ?.split(", ")
                .find((name) => name.startsWith("email="))
                ?.slice("email=".length) ?? null,
            ...(icpBrasilType === undefined ? {} : { icpBrasilType }),
            policies: profile?.policies ?? [],
          },
        }),
    chain,
    trust: trusted
      ? { status: "trusted", anchor: anchor.id, anchorKind: anchor.kind }
      : { status: "untrusted" },
    ...(policy === undefined ? {} : { policy }),
    ...(isSignature ? { profileEvidence: evidenceProfile } : {}),
    ...(level === undefined ? {} : { legalLevel: level }),
    time,
    integrity,
    coverage: {
      kind:
        verification.coverage.kind === "wholeFile"
          ? "wholeDocument"
          : verification.coverage.kind === "partial"
            ? "earlierRevision"
            : "invalid",
      ...(revisionIndex === undefined || revisionIndex < 0 ? {} : { revisionIndex }),
      ...(revisionEnd === undefined ? {} : { revisionEnd }),
      ...(revisionSha256 === undefined ? {} : { revisionSha256 }),
      ...(verification.coverage.bytesAfter === undefined
        ? {}
        : { bytesAfter: verification.coverage.bytesAfter }),
      laterRevisions,
    },
    modifications,
    revocation,
    ltv,
    algorithms: {
      ...(signerReport?.digest === undefined ? {} : { digest: signerReport.digest }),
      ...(signerReport?.check === undefined ? {} : { signature: signerReport.check.scheme }),
      ...(curve === undefined ? {} : { curve }),
      ...(keyBits === undefined ? {} : { keyBits }),
      weak: weakDigest || weakKey,
    },
    issues: unique,
  } satisfies SignatureValidation;
}, Traced.withSpan("validation.signature"));
