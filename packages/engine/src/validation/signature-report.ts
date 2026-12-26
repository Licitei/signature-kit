import { Duration, Effect, Match, Option } from "effect";
import { Digest } from "effect/crypto";
import {
  decide,
  legalLevel,
  profileEvidence,
  embeddedCaRevocation,
  isSuspended,
  signatureLtv,
} from "./decisions.js";
import { verifyIcpBrasilPolicyHash } from "../cms/icp-brasil.js";
import { reportPolicy, violatesFieldLock } from "../verification-evidence.js";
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
import { evaluateLink, isHold } from "./revocation.js";
import type { RevokedVerdict } from "./config.js";
import type { LinkOutcome } from "./revocation.js";
import { codecsUnavailable } from "./online-evidence.js";
import type { Certificates, FetchedEvidence } from "./online-evidence.js";
import type { JudgedTimestamp } from "./timestamps.js";
import type { TrustAnchor, TrustStore } from "./trust-store.js";
import type { CodecCertificate } from "../wasm/codecs.js";
import type { PdfCoreRevisionChanges, PdfCoreSignatureFields } from "../wasm/config.js";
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
    Match.when("fieldAppearance", () => "fieldAppearance"),
    Match.whenOr("annotation", "link", () => "annotation"),
    Match.when("dss", () => "validationData"),
    Match.when("docTimeStamp", () => "documentTimestamp"),
    Match.when("pageContent", () => "pageContent"),
    Match.whenOr("catalogOther", "metadata", () => "metadata"),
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
  createdAfter: Date | undefined,
): ValidationCode => {
  if (failure === "outsideValidity") {
    const outside = chain.find(
      ({ info }) =>
        info.notAfter.getTime() < time.getTime() || info.notBefore.getTime() > time.getTime(),
    );
    if (outside !== undefined && outside.info.notBefore.getTime() > time.getTime()) {
      return "certificateNotYetValid";
    }
    return outside !== undefined &&
      createdAfter !== undefined &&
      outside.info.notAfter < createdAfter
      ? "certificateExpired"
      : "certificateOutOfBoundsNoProof";
  }
  if (failure === "signingKeyUsageMissing") return "certificateNotForSigning";
  if (failure === "searchLimitReached") return "chainSearchLimitReached";
  if (failure === "tooLong" || failure === "tooManyCandidates") return "chainGeneralFailure";
  if (failure === "anchorSignatureInvalid") return "forgedTrustAnchor";
  if (failure === undefined || failure === "issuerNotFound" || failure === "pathSignatureInvalid")
    return "chainUntrusted";
  return "chainConstraintsFailure";
};

const chainStatus = (
  statuses: ReadonlyArray<ValidationRevocation["status"]>,
): ValidationRevocation["chain"] =>
  statuses.length === 0
    ? "checked"
    : statuses.includes("revoked")
      ? "revoked"
      : statuses.every((status) => status === "good")
        ? "checked"
        : statuses.includes("good")
          ? "partial"
          : "notChecked";

const revocationFacts = (revoked: { readonly at: Date; readonly reason?: number | undefined }) => ({
  revokedAt: revoked.at,
  ...(revoked.reason === undefined ? {} : { reasonCode: revoked.reason }),
});

const revocationCode = (
  revocations: ReadonlyArray<RevokedVerdict>,
  createdAfter: Date | undefined,
  provenTime: Date | undefined,
): ValidationCode => {
  const judge = (revoked: RevokedVerdict): ValidationCode => {
    const isLater = createdAfter !== undefined && revoked.at < createdAfter;
    const isEarlier = provenTime !== undefined && provenTime < revoked.at;
    if (isEarlier && !isLater) return "revokedAfterSigning";
    if (isHold(revoked)) return "certificateOnHold";
    return isLater && !isEarlier ? "revoked" : "revokedNoProof";
  };
  const permanent = revocations.filter((revoked) => !isHold(revoked)).map(judge);
  if (permanent.length > 0 && permanent.every((code) => code === "revoked")) return "revoked";
  const [code = "revokedNoProof", ...others] = new Set(revocations.map(judge));
  if (others.length === 0) return code;
  return permanent.length === 0 ? "certificateOnHold" : "revokedNoProof";
};

const linkStatus = (link: LinkOutcome): ValidationRevocation["status"] =>
  link.report.kind !== "verified"
    ? "notChecked"
    : isSuspended(link.report)
      ? "unknown"
      : link.report.result.status;

const timestampAuthorityRevocation = ({
  revocation: { links },
  embedded,
  genTime,
}: JudgedTimestamp): ValidationRevocation => {
  const [leaf, ...authorities] = links;
  if (leaf === undefined) return { status: "notChecked", chain: "notApplicable" };
  const chain = chainStatus(authorities.map(({ status }) => status));
  const { report, stated } = leaf;
  if (report.kind !== "verified")
    return { status: report.kind === "embeddedEvidence" ? "failed" : "notChecked", chain };
  return {
    status: report.result.status,
    source: report.source,
    origin: embedded.links[0]?.status === leaf.status ? "embedded" : "fetched",
    checkedAt: genTime,
    ...(report.result.status === "revoked"
      ? revocationFacts(report.result)
      : stated === undefined
        ? {}
        : revocationFacts(stated)),
    chain,
  };
};

const timestampStanding = (
  evidence: PdfSignatureVerification["timestampEvidence"],
): NonNullable<SignatureValidation["time"]["signatureTimestamp"]>["status"] | undefined =>
  evidence.kind === "verified"
    ? "valid"
    : evidence.kind === "absent"
      ? undefined
      : Match.value(evidence.reason).pipe(
          Match.when("tsaTrustMissing", () => "untrusted" as const),
          Match.whenOr("invalidToken", "tsaRevoked", () => "invalid" as const),
          Match.whenOr(
            "chainSearchLimitReached",
            "tsaRevocationUnknown",
            "tsaRevocationNotChecked",
            "timestampOrder",
            () => "indeterminate" as const,
          ),
          Match.exhaustive,
        );

const timestampTime = (
  status: ReturnType<typeof timestampStanding>,
  timestamp: JudgedTimestamp | undefined,
) =>
  status === undefined
    ? undefined
    : {
        status,
        ...(timestamp === undefined
          ? {}
          : {
              genTime: timestamp.genTime,
              tsaRevocation: timestampAuthorityRevocation(timestamp),
            }),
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
  readonly timestamp: JudgedTimestamp | undefined;
  readonly embeddedPath: ReadonlyArray<Uint8Array>;
  readonly changes: PdfCoreRevisionChanges | undefined;
  readonly fields: PdfCoreSignatureFields;
  readonly fieldNames: ReadonlyArray<string>;
  readonly revisions: ReadonlyArray<number>;
  readonly validatedAt: Date;
  readonly horizon: Date;
  readonly anchorDigests: ReadonlyMap<string, TrustAnchor>;
  readonly verifiedTimestamps: ReadonlyArray<VerifiedDocumentTimestamp>;
  readonly fetched: FetchedEvidence | undefined;
  readonly certificates: Certificates;
};

export const signatureReport = Effect.fn(function* (
  context: SignatureContext,
  services: VerificationServices,
) {
  const { verification, evidence, timestamp, validatedAt } = context;
  const { timestampEvidence } = verification;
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

  const timestampStatus = timestampStanding(timestampEvidence);
  const chainSearchLimited =
    timestampEvidence.kind === "unverified" &&
    timestampEvidence.reason === "chainSearchLimitReached";
  const signatureTimestamp = timestampTime(timestampStatus, timestamp);
  const contentTimestamp = timestampTime(
    timestampStanding(verification.contentTimestampEvidence ?? { kind: "absent" }),
    evidence?.contentTimestamp,
  );
  const proven =
    verification.evaluationTime.source === "signatureTimestamp" ||
    verification.evaluationTime.source === "documentTimestamp";
  const bestSignatureTime = proven ? verification.evaluationTime.at : validatedAt;
  const time: SignatureValidation["time"] = {
    ...(verification.claimedSigningTime === undefined
      ? {}
      : { claimed: verification.claimedSigningTime }),
    ...(signatureTimestamp === undefined ? {} : { signatureTimestamp }),
    ...(contentTimestamp === undefined ? {} : { contentTimestamp }),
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
    const authority = timestamp?.revocation;
    if (authority?.status === "revoked")
      issues.push(authority.links[0]?.status === "revoked" ? "revokedNoProof" : "caRevoked");
    else if (chainSearchLimited) issues.push("chainSearchLimitReached");
    else if (timestampStatus === "indeterminate") {
      const stated = authority?.links.flatMap(({ status, stated }) =>
        status === "unknown" && stated !== undefined ? [stated] : [],
      );
      issues.push(
        stated === undefined || stated.length === 0
          ? "revocationNotChecked"
          : stated.every(isHold)
            ? "certificateOnHold"
            : "revokedNoProof",
      );
      if (authority?.links.some(({ report }) => report.kind === "embeddedEvidence") === true)
        issues.push("revocationEvidenceInvalid");
    } else
      issues.push(
        timestampStatus === "valid"
          ? "documentTimestampValid"
          : timestampStatus === "untrusted"
            ? "chainUntrusted"
            : timestampStatus === "invalid"
              ? "signatureMismatch"
              : "signatureDataMalformed",
      );
    if (context.fetched?.failures.has(context.index) === true) issues.push("revocationFetchFailed");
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

  const contradictory = evidence?.timestampsContradictory === true;
  if (isSignature && contradictory) issues.push("timestampOrderContradictory");

  const signerDer = signerReport?.certificate;
  const poolDers = [
    ...(evidence?.cmsCertificates ?? []),
    ...(evidence?.certificates ?? []),
    ...(context.fetched?.certificates ?? []),
  ];
  const pathDers = evidence?.certificatePath ?? (isSignature ? [] : (timestamp?.path ?? []));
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
      issues.push(
        pathFailureCode(
          evidence?.pathFailure,
          shownChain,
          bestSignatureTime,
          evidence?.createdAfter,
        ),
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
    revocation:
      !isSignature && timestamp !== undefined
        ? timestampAuthorityRevocation(timestamp)
        : { status: "notChecked", chain: "notApplicable" },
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
        { evidence: embedded, times },
        {
          evidence: fetchedEvidence,
          times:
            context.fetched === undefined
              ? [validatedAt]
              : [validatedAt, context.fetched.fetchedAt],
        },
        { signer: certificate, issuer: certificateIssuer },
        context.horizon,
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
    const authorities = chainStatus(caLinks.map(linkStatus));
    const report = leaf.report;
    const leafRevocation: ValidationRevocation =
      report.kind === "verified"
        ? {
            status: report.result.status,
            source: report.source,
            ...(leaf.origin === undefined ? {} : { origin: leaf.origin }),
            ...(leaf.at === undefined ? {} : { checkedAt: leaf.at }),
            ...(report.result.status === "revoked" ? revocationFacts(report.result) : {}),
            chain: authorities,
          }
        : {
            status: report.kind === "embeddedEvidence" ? "failed" : "notChecked",
            chain: authorities,
          };
    if (report.kind !== "verified") {
      issues.push("revocationNotChecked");
      if (report.kind === "embeddedEvidence") issues.push("revocationEvidenceInvalid");
    } else if (report.result.status === "revoked") {
      issues.push(
        revocationCode(
          leaf.revocations,
          evidence.createdAfter,
          proven ? bestSignatureTime : undefined,
        ),
      );
    } else if (report.result.status === "unknown") issues.push("revocationNotChecked");
    if (authorities === "revoked") issues.push("caRevoked");
    else if (caLinks.some(({ report }) => isSuspended(report))) issues.push("certificateOnHold");
    else if (authorities !== "checked") issues.push("caRevocationNotChecked");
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
    else if (chainSearchLimited) issues.push("timestampChainSearchLimitReached");
    else if (timestampStatus === "indeterminate" && !contradictory)
      issues.push("timestampRevocationNotChecked");
    if (contentTimestamp !== undefined && contentTimestamp.status !== "valid" && !contradictory)
      issues.push("contentTimestampNotVerified");
    const claimed = verification.claimedSigningTime;
    if (claimed !== undefined && timestampEvidence.kind === "verified") {
      const genTime = timestampEvidence.genTime.getTime();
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
  const granted =
    policyEntry?.docMdp ??
    changes?.policies
      .flatMap(({ docMdp }) => (docMdp === undefined ? [] : [docMdp]))
      .toSorted((left, right) => left - right)[0];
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
        docMdp: granted ?? 2,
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
        granted !== undefined ||
          violations.some((change) => violatesFieldLock(policyEntry?.fieldLocks ?? [], change))
          ? "mdpViolation"
          : "forbiddenChangesAfterSigning",
      );
    }
    if (changes.changes.some(({ coversSignedText }) => coversSignedText === true)) {
      issues.push("signedTextCovered");
    }
    if (changes.signedTextNotChecked === true) issues.push("signedTextNotChecked");
    if (permitted.some(({ kind }) => kind === "fieldAppearance")) {
      issues.push("fieldAppearanceChanged");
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
  const ltv = signatureLtv(
    trustedSignature,
    evidence?.timestamped === true,
    revocation,
    caRevocationEmbedded,
    verification.ltvLevel,
    evidence?.tsaRevocationEmbedded === true,
    evidence?.archived === true,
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
    evidence?.archived === true,
    ltv,
  );
  const level = legalLevel(
    passed,
    trustedSignature && revocation.status === "good" && revocation.chain === "checked",
    anchor?.kind === "icpBrasil",
    evidenceProfile.complete,
    evidence?.timestampsConclusive === true &&
      (timestamped ||
        !evidenceProfile.missing.some(
          (item) => item === "timestamp" || item === "tsaChain" || item === "tsaRevocation",
        )),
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
