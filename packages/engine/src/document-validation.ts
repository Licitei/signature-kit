import {
  Cache,
  Clock,
  Context,
  Duration,
  Effect,
  Layer,
  Match,
  Option,
  Result,
  Schema,
} from "effect";
import { Digest, Signature } from "effect/crypto";
import { Hex } from "effect/encoding";
import { bytesEqual } from "./bytes.js";
import { verifyIcpBrasilPolicyHash } from "./cms/icp-brasil.js";
import { Documents, PdfEngine } from "./engine.js";
import { hasNonWhitespaceFrom, readVerification, reportPolicy } from "./verification-evidence.js";
import type {
  SignatureEvidence,
  VerificationServices,
  VerifiedDocumentTimestamp,
} from "./verification-evidence.js";
import { sliceParts } from "./pdf-contents.js";
import type { RevisionBytes } from "./revision-hash.js";
import { loadRevision } from "./revision-hash.js";
import type { LocalError, PdfSignatureVerification, RevisionRef } from "./rpc.js";
import { EvidenceFetcher } from "./validation/evidence-fetcher.js";
import {
  icpBrasilCertificateType,
  icpBrasilSignaturePolicy,
} from "./validation/icp-brasil-oids.js";
import { icpBrasilTrustStoreSource } from "./validation/icp-brasil-roots.js";
import {
  ValidationError,
  ValidationOptionsSchema,
  validationSeverities,
  VALIDATION_REPORT_VERSION,
} from "./validation/report.js";
import type {
  ChangeCategory,
  EtsiIndication,
  EtsiSubIndication,
  RevisionEvent,
  SignatureValidation,
  ValidationCertificate,
  ValidationChange,
  ValidationCode,
  ValidationIssue,
  ValidationMode,
  ValidationOptions,
  ValidationReport,
  ValidationRevision,
  ValidationRevocation,
  ValidationStatus,
  ValidationVerdict,
} from "./validation/report.js";
import { evaluateRevocation } from "./validation/revocation.js";
import type { EvidenceFetchError, RevocationReport } from "./validation/config.js";
import { loadTrustStore, TrustStore, trustStoreLayer } from "./validation/trust-store.js";
import type { TrustAnchor } from "./validation/trust-store.js";
import { matchVerificationLink, parseVerificationLink } from "./verification-link.js";
import { Codecs } from "./wasm/codecs.js";
import type { CodecCertificate, CodecsService } from "./wasm/codecs.js";
import type { PdfCoreRevisionChanges, PdfCoreSignatureFields } from "./wasm/config.js";

export * from "./validation/report.js";
export { TrustStore, trustStoreLayer, loadTrustStore };
export type { TrustAnchor, TrustStoreData, TrustStoreSource } from "./validation/trust-store.js";
export { icpBrasilTrustStoreSource };

export const icpBrasilTrustStoreLayer = trustStoreLayer(icpBrasilTrustStoreSource);

const DEFAULT_TIMEOUT = Duration.seconds(10);
const DEFAULT_MAX_FETCHES = 16;
const CLAIMED_TIME_SKEW = Duration.minutes(5);
const CLAIMED_TIME_LAG = Duration.hours(24);

type FetchedEvidence = {
  readonly certificates: Uint8Array[];
  readonly ocsp: Uint8Array[];
  readonly crls: Uint8Array[];
  readonly failures: Set<number>;
  readonly fetchedAt: Date;
  readonly remaining: number;
};

type CertificateDetails = {
  readonly der: Uint8Array;
  readonly info: CodecCertificate;
  readonly sha256: string;
};

type Network = {
  readonly fetcher: EvidenceFetcher["Service"];
  readonly timeoutMillis: number;
  readonly hosts: ReadonlyArray<string>;
  readonly crls: Cache.Cache<string, Uint8Array, EvidenceFetchError>;
  readonly issuers: Cache.Cache<string, Uint8Array, EvidenceFetchError>;
};

const issue = (code: ValidationCode): ValidationIssue => ({
  code,
  severity: validationSeverities[code],
});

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
  certificateExpired: "EXPIRED",
  certificateNotYetValid: "NOT_YET_VALID",
  certificateOutOfBoundsNoProof: "OUT_OF_BOUNDS_NO_POE",
  revoked: "REVOKED",
  revokedNoProof: "REVOKED_NO_POE",
  caRevoked: "REVOKED_CA_NO_POE",
  revocationNotChecked: "TRY_LATER",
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

type TrustIndex = {
  readonly store: TrustStore["Service"];
  readonly roots: ReadonlyArray<Uint8Array>;
  readonly anchorDigests: ReadonlyMap<string, TrustAnchor>;
  readonly anchorSubjects: ReadonlySet<string>;
};

const decide = (
  issues: ReadonlyArray<ValidationIssue>,
  passed: ValidationCode,
): ValidationVerdict => {
  const top = [...issues].sort((a, b) => severityRank[b.severity] - severityRank[a.severity])[0];
  const indication: EtsiIndication =
    top?.severity === "error" && !modificationCodes.has(top.code)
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

const maskCpf = (cpf: string) => `***.${cpf.slice(3, 6)}.${cpf.slice(6, 9)}-**`;
const maskCnpj = (cnpj: string) =>
  `${cnpj.slice(0, 2)}.${cnpj.slice(2, 5)}.${cnpj.slice(5, 8)}/${cnpj.slice(8, 12)}-**`;

const maskIdentifiers = (text: string) =>
  text
    .replace(/:(?:\d{14}|\d{11})(?=$|[,;+])/g, "")
    .replace(/(?<!\d)\d{14}(?!\d)/g, maskCnpj)
    .replace(/(?<!\d)\d{11}(?!\d)/g, maskCpf);

const maskName = (text: string | null) => (text === null ? null : maskIdentifiers(text));

const signerDocument = (
  cpf: string | null,
  cnpj: string | null,
): Pick<NonNullable<SignatureValidation["signer"]>, "document"> =>
  cnpj !== null
    ? { document: { kind: "cnpj", masked: maskCnpj(cnpj) } }
    : cpf !== null
      ? { document: { kind: "cpf", masked: maskCpf(cpf) } }
      : {};

const changeCategory = (kind: PdfCoreRevisionChanges["changes"][number]["kind"]): ChangeCategory =>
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

const groupChanges = (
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

type LinkOutcome = {
  readonly report: RevocationReport;
  readonly at: Date | undefined;
  readonly origin: "embedded" | "fetched" | undefined;
};

const outcomeRank = ({ report }: LinkOutcome) =>
  report.kind === "verified"
    ? { revoked: 0, good: 1, unknown: 2 }[report.result.status]
    : report.kind === "embeddedEvidence"
      ? 3
      : 4;

const evaluateLink = Effect.fn(function* (
  embedded: SignatureEvidence["revocation"],
  fetched: SignatureEvidence["revocation"],
  certificate: Uint8Array,
  issuer: Uint8Array,
  times: ReadonlyArray<Date>,
  fetchedTimes: ReadonlyArray<Date>,
  services: VerificationServices,
): Effect.fn.Return<LinkOutcome> {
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
      Effect.orElseSucceed((): RevocationReport => ({ kind: "notChecked" })),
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

const describeCertificates = Effect.fn(function* (
  codecs: CodecsService,
  digest: Digest.Digest["Service"],
  ders: ReadonlyArray<Uint8Array>,
) {
  const byDigest = new Map<string, CertificateDetails | undefined>();
  const digests: string[] = [];
  for (const der of ders) {
    const sha256 = Hex.encode(yield* digest.digest(Digest.sha256, der).pipe(Effect.orDie));
    digests.push(sha256);
    if (byDigest.has(sha256)) continue;
    const info = yield* codecs.certificate(der).pipe(Effect.option);
    byDigest.set(
      sha256,
      Option.isSome(info)
        ? ({ der, info: info.value, sha256 } satisfies CertificateDetails)
        : undefined,
    );
  }
  return { byDigest, digests };
});

const displayChain = (
  signer: CertificateDetails,
  pool: ReadonlyArray<CertificateDetails>,
): CertificateDetails[] => {
  const chain = [signer];
  let current = signer;
  while (chain.length < 8 && current.info.subject.raw !== current.info.issuer.raw) {
    const next = pool.find(
      (candidate) =>
        candidate.info.subject.raw === current.info.issuer.raw &&
        !chain.some(({ sha256 }) => sha256 === candidate.sha256),
    );
    if (next === undefined) break;
    chain.push(next);
    current = next;
  }
  return chain;
};

const certificateEntry = (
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

const pathFailureCode = (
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
  if (failure === "tooLong" || failure === "tooManyCandidates") return "chainGeneralFailure";
  if (failure === undefined || failure === "issuerNotFound") return "chainUntrusted";
  return "chainConstraintsFailure";
};

const fetchOnline = Effect.fn("validation.fetch")(function* (
  network: Network,
  services: VerificationServices,
  signatures: ReadonlyArray<SignatureEvidence | undefined>,
  budget: number,
  at: Date,
) {
  const fetched = {
    certificates: new Array<Uint8Array>(),
    ocsp: new Array<Uint8Array>(),
    crls: new Array<Uint8Array>(),
    failures: new Set<number>(),
  };
  let remaining = budget;
  const take = () => {
    if (remaining <= 0) return false;
    remaining -= 1;
    return true;
  };
  const allowed = (candidate: string) => {
    if (!/^https?:\/\//.test(candidate) || !URL.canParse(candidate)) return false;
    const { hostname, username, password } = new URL(candidate);
    if (username !== "" || password !== "") return false;
    return network.hosts.some((pattern) =>
      pattern.startsWith("*.") ? hostname.endsWith(pattern.slice(1)) : hostname === pattern,
    );
  };
  for (const [index, entry] of signatures.entries()) {
    if (entry === undefined) continue;
    const signerDer = entry.signerReport.certificate;
    if (signerDer === undefined) continue;
    let path = entry.certificatePath;
    if (path.length === 0 && entry.pathFailure === "issuerNotFound") {
      let current: Uint8Array = signerDer;
      for (let hop = 0; hop < 4; hop += 1) {
        const info = yield* services.codecs.certificate(current).pipe(Effect.option);
        const urls = Option.getOrUndefined(info)?.profile?.caIssuerUrls ?? [];
        const url = urls.find(allowed);
        if (url === undefined || !take()) break;
        const body = yield* Cache.get(network.issuers, url).pipe(
          Effect.timeout(Duration.millis(network.timeoutMillis)),
          Effect.option,
        );
        if (Option.isNone(body)) {
          fetched.failures.add(index);
          break;
        }
        const direct = yield* services.codecs.certificate(body.value).pipe(Effect.option);
        const certificates = Option.isSome(direct)
          ? [body.value]
          : (Option.getOrUndefined(
              yield* services.codecs
                .signedData({ cms: body.value, at, inspect: true }, "cms.parse")
                .pipe(Effect.option),
            )?.certificates ?? []);
        if (certificates.length === 0) break;
        fetched.certificates.push(...certificates);
        const issuer = certificates.find((candidate) => candidate !== current);
        if (issuer === undefined) break;
        current = issuer;
      }
      path = [];
    }
    if (path.length < 2) continue;
    for (let link = 0; link + 1 < path.length; link += 1) {
      const certificate = path[link];
      const issuer = path[link + 1];
      if (certificate === undefined || issuer === undefined) continue;
      const known = yield* evaluateRevocation(
        {
          ocsp: [...entry.revocation.ocsp, ...fetched.ocsp],
          crls: [...entry.revocation.crls, ...fetched.crls],
        },
        [certificate, issuer],
        at,
        services,
      ).pipe(Effect.orElseSucceed((): RevocationReport => ({ kind: "notChecked" })));
      if (known.kind === "verified" && known.result.status !== "unknown") continue;
      const info = yield* services.codecs.certificate(certificate).pipe(Effect.option);
      const profile = Option.getOrUndefined(info)?.profile;
      const ocspUrl = profile?.ocspUrls.find(allowed);
      const crlUrl = profile?.crlUrls.find(allowed);
      let resolved = false;
      if (ocspUrl !== undefined && take()) {
        const response = yield* services.codecs.ocspRequest(certificate, issuer).pipe(
          Effect.flatMap((request) =>
            network.fetcher.ocsp(ocspUrl, request, network.timeoutMillis),
          ),
          Effect.option,
        );
        if (Option.isSome(response)) {
          fetched.ocsp.push(response.value);
          resolved = true;
        }
      }
      if (!resolved && crlUrl !== undefined && take()) {
        const crl = yield* Cache.get(network.crls, crlUrl).pipe(
          Effect.timeout(Duration.millis(network.timeoutMillis)),
          Effect.option,
        );
        if (Option.isSome(crl)) {
          fetched.crls.push(crl.value);
          resolved = true;
        }
      }
      if (!resolved && (ocspUrl !== undefined || crlUrl !== undefined)) {
        fetched.failures.add(index);
      }
    }
  }
  return {
    ...fetched,
    fetchedAt: new Date(yield* Clock.currentTimeMillis),
    remaining,
  } satisfies FetchedEvidence;
});

type SignatureContext = {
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
};

const signatureReport = Effect.fn("validation.signature")(function* (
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
        ? verification.timestampEvidence.reason === "tsaTrustMissing"
          ? "untrusted"
          : "invalid"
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
  const described = yield* describeCertificates(services.codecs, services.digest, [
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
        shownChain.some(
          (details) =>
            context.anchorSubjects.has(details.info.subject.raw) &&
            !context.anchorDigests.has(details.sha256),
        ) ||
        (top !== undefined &&
          top.info.subject.raw !== top.info.issuer.raw &&
          context.anchorSubjects.has(top.info.issuer.raw) &&
          (evidence?.pathFailure === undefined || evidence.pathFailure === "issuerNotFound"));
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

  let caRevocationEmbedded = true;
  let revocation: ValidationRevocation = { status: "notChecked", chain: "notApplicable" };
  if (isSignature && intact && trusted && evidence !== undefined) {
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
      );
    if (signer !== undefined && issuer !== undefined) {
      const leaf = yield* evaluate(signer, issuer);
      const caLinks = yield* Effect.forEach(
        path.slice(1, -1).flatMap((certificate, offset) => {
          const certificateIssuer = path[offset + 2];
          return certificateIssuer === undefined ? [] : [{ certificate, certificateIssuer }];
        }),
        ({ certificate, certificateIssuer }) => evaluate(certificate, certificateIssuer),
      );
      caRevocationEmbedded = caLinks.every(({ origin }, index) => {
        const embeddedIssuer = context.embeddedPath[index + 1];
        const issuerDer = path[index + 1];
        return (
          origin === "embedded" &&
          embeddedIssuer !== undefined &&
          issuerDer !== undefined &&
          bytesEqual(embeddedIssuer, issuerDer)
        );
      });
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
      if (leaf.report.kind === "verified") {
        const result = leaf.report.result;
        revocation = {
          status: result.status,
          source: leaf.report.source,
          ...(leaf.origin === undefined ? {} : { origin: leaf.origin }),
          ...(leaf.at === undefined ? {} : { checkedAt: leaf.at }),
          ...(result.status === "revoked" ? { revokedAt: result.at } : {}),
          ...(result.status === "revoked" && result.reason !== undefined
            ? { reasonCode: result.reason }
            : {}),
          chain: chainStatus,
        };
        if (result.status === "revoked") {
          if (!proven) issues.push("revokedNoProof");
          else if (result.at.getTime() <= bestSignatureTime.getTime()) issues.push("revoked");
          else issues.push("revokedAfterSigning");
        } else if (result.status === "unknown") issues.push("revocationNotChecked");
      } else {
        revocation = {
          status: leaf.report.kind === "embeddedEvidence" ? "failed" : "notChecked",
          chain: chainStatus,
        };
        issues.push("revocationNotChecked");
        if (leaf.report.kind === "embeddedEvidence") issues.push("revocationEvidenceInvalid");
      }
      if (chainStatus === "revoked") issues.push("caRevoked");
      else if (chainStatus !== "checked") issues.push("caRevocationNotChecked");
      if (context.fetched?.failures.has(context.index) === true)
        issues.push("revocationFetchFailed");
    }
  }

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
  let modifications: SignatureValidation["modifications"] = {
    fieldLock: false,
    status: "none",
    changes: [],
    pageContentChanged: false,
  };
  if (changes === undefined && verification.coverage.kind !== "invalid" && intact) {
    issues.push("unknownChangesAfterSigning");
  }
  if (changes !== undefined && verification.coverage.kind !== "invalid") {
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
    modifications = {
      ...(policyEntry?.docMdp === undefined ? {} : { docMdp: policyEntry.docMdp }),
      fieldLock: (policyEntry?.fieldLocks.length ?? 0) > 0,
      status: forbidden ? "forbidden" : entries.length > 0 ? "permitted" : "none",
      changes: grouped,
      pageContentChanged: changes.pageContentChanged,
    };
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
  }
  if (laterRevisions > 0) issues.push("laterRevisions");

  const timestamped = timestampStatus === "valid" || time.documentTimestamp !== undefined;
  const missing: SignatureValidation["ltv"]["missing"][number][] = [];
  if (!timestamped) missing.push("timestamp");
  if (!(revocation.status === "good" && revocation.origin === "embedded"))
    missing.push("revocation");
  if (
    !caRevocationEmbedded ||
    (revocation.chain !== "checked" && revocation.chain !== "notApplicable")
  )
    missing.push("caRevocation");
  if (verification.ltvLevel !== "B-LTA") missing.push("archiveTimestamp");
  const selfContained = missing.every((item) => item === "archiveTimestamp");
  if (isSignature && intact && trusted && !selfContained) issues.push("ltvIncomplete");

  if (isSignature && issues.length === 0 && intact) issues.push("signatureIntact");

  const revisionSha256 =
    revisionEnd === undefined || integrity.status !== "intact"
      ? undefined
      : revisionEnd === context.byteLength
        ? context.sha256
        : Hex.encode(
            yield* services.digest
              .digest(
                Digest.sha256,
                sliceParts(context.parts, 0, Math.min(revisionEnd, context.byteLength)),
              )
              .pipe(Effect.orDie),
          );

  const unique = [...new Set(issues)].map(issue);
  const icpBrasilType =
    profile === undefined ? undefined : icpBrasilCertificateType(profile.policies);
  const cpf = signerDetails?.info.cpf ?? null;
  const cnpj = signerDetails?.info.cnpj ?? null;
  const legalLevel: SignatureValidation["legalLevel"] = !intact
    ? undefined
    : trusted
      ? anchor.kind === "icpBrasil"
        ? "qualified"
        : "advanced"
      : signerDetails === undefined
        ? undefined
        : "simple";

  const verdict = decide(
    unique,
    verification.kind === "documentTimestamp" ? "documentTimestampValid" : "signatureIntact",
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
    ...(legalLevel === undefined || verdict.status === "invalid" ? {} : { legalLevel }),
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
    ltv: {
      ...(verification.ltvLevel === undefined ? {} : { level: verification.ltvLevel }),
      selfContained: isSignature && intact && trusted && selfContained,
      missing,
    },
    algorithms: {
      ...(signerReport?.digest === undefined ? {} : { digest: signerReport.digest }),
      ...(signerReport?.check === undefined ? {} : { signature: signerReport.check.scheme }),
      ...(keyBits === undefined ? {} : { keyBits }),
      weak: weakDigest || weakKey,
    },
    issues: unique,
  } satisfies SignatureValidation;
});

const revisionTimeline = (
  revisions: ReadonlyArray<number>,
  changes: PdfCoreRevisionChanges | undefined,
  signatures: ReadonlyArray<SignatureValidation>,
): ValidationRevision[] => {
  const forbidden = new Set(
    signatures.flatMap(({ modifications }) =>
      modifications.changes
        .filter(({ permitted }) => !permitted)
        .map(({ revisionIndex }) => revisionIndex),
    ),
  );
  return revisions.map((end, index) => {
    const events: RevisionEvent[] = [];
    if (index === 0) events.push({ kind: "original", count: 1 });
    for (const signature of signatures) {
      if (signature.coverage.revisionEnd === end) {
        events.push({
          kind: signature.kind === "documentTimestamp" ? "documentTimestamp" : "signature",
          signatureIndex: signature.index,
          count: 1,
        });
      }
    }
    const counts = new Map<RevisionEvent["kind"], number>();
    for (const change of changes?.changes ?? []) {
      if (change.revisionEnd !== end) continue;
      const category = changeCategory(change.kind);
      const kind = Match.value(category).pipe(
        Match.withReturnType<RevisionEvent["kind"] | undefined>(),
        Match.whenOr("signature", "documentTimestamp", () => undefined),
        Match.when("signatureField", () => "fields"),
        Match.when("rubric", () => "rubric"),
        Match.when("formFill", () => "formFill"),
        Match.when("annotation", () => "annotation"),
        Match.when("validationData", () => "validationData"),
        Match.when("pageContent", () => "pageContent"),
        Match.whenOr("metadata", "unknown", () => "unknown"),
        Match.exhaustive,
      );
      if (kind !== undefined) counts.set(kind, (counts.get(kind) ?? 0) + 1);
    }
    for (const [kind, count] of counts) events.push({ kind, count });
    return { index, end, events, permitted: !forbidden.has(index) };
  });
};

const unreadableReport = (
  sha256: string,
  byteLength: number,
  validatedAt: Date,
  mode: ValidationMode,
  store: TrustStore["Service"],
): ValidationReport => {
  const issues = [issue("unreadableDocument")];
  return {
    format: "signature-kit/validation-report",
    version: VALIDATION_REPORT_VERSION,
    document: { sha256, byteLength, revisionCount: 0 },
    validatedAt,
    mode,
    trustStore: { id: store.id, version: store.version },
    verdict: decide(issues, "signatureIntact"),
    signatures: [],
    revisions: [],
    issues,
  };
};

const validatePdf = Effect.fn("validation.validate")(function* (
  document: Uint8Array | RevisionBytes,
  source: Effect.Effect<Option.Option<Parameters<typeof readVerification>[0]>>,
  input: unknown,
  services: VerificationServices,
  trustIndex: Effect.Effect<TrustIndex>,
  store: TrustStore["Service"],
  network: Omit<Network, "timeoutMillis" | "hosts"> | undefined,
) {
  const options = yield* Schema.decodeUnknownEffect(ValidationOptionsSchema)(input).pipe(
    Effect.mapError(
      (cause) => new ValidationError({ code: "invalidOptions", issueMessage: String(cause) }),
    ),
  );
  if (options.mode === "online" && network === undefined) {
    return yield* new ValidationError({ code: "networkUnavailable" });
  }
  const validatedAt = options.at ?? new Date(yield* Clock.currentTimeMillis);
  const { byteLength } = document;
  const revision = ArrayBuffer.isView(document)
    ? {
        parts: [document],
        hash: { digest: services.digest.digestHex(Digest.sha256, document), checkpoint: undefined },
      }
    : document;
  const {
    parts,
    hash: { digest, checkpoint },
  } = revision;
  const sha256 = yield* digest;
  const signing = yield* source;
  if (Option.isNone(signing)) {
    return unreadableReport(sha256, byteLength, validatedAt, options.mode, store);
  }
  const { roots, anchorDigests, anchorSubjects } = yield* trustIndex;
  const verifyOptions = { trust: roots, tsaTrust: roots, at: validatedAt };
  const first = yield* readVerification(
    signing.value,
    services,
    parts,
    verifyOptions,
    checkpoint,
  ).pipe(Effect.result);
  if (Result.isFailure(first)) {
    return unreadableReport(sha256, byteLength, validatedAt, options.mode, store);
  }
  let pass = first.success;
  let fetched: FetchedEvidence | undefined;
  if (options.mode === "online" && network !== undefined) {
    const { timeout, hosts, maxFetches } = options.network;
    const policy = {
      ...network,
      timeoutMillis: Duration.toMillis(timeout ?? DEFAULT_TIMEOUT),
      hosts,
    };
    fetched = yield* fetchOnline(
      policy,
      services,
      pass.evidence,
      maxFetches ?? DEFAULT_MAX_FETCHES,
      validatedAt,
    );
    if (fetched.certificates.length > 0) {
      const second = yield* readVerification(
        signing.value,
        services,
        parts,
        verifyOptions,
        checkpoint,
        {
          certificates: fetched.certificates,
          ocsp: [],
          crls: [],
        },
      ).pipe(Effect.result);
      if (Result.isSuccess(second)) {
        pass = second.success;
        const more = yield* fetchOnline(
          policy,
          services,
          pass.evidence,
          fetched.remaining,
          validatedAt,
        );
        fetched = {
          certificates: fetched.certificates,
          ocsp: [...fetched.ocsp, ...more.ocsp],
          crls: [...fetched.crls, ...more.crls],
          failures: new Set([...fetched.failures, ...more.failures]),
          fetchedAt: more.fetchedAt,
          remaining: more.remaining,
        };
      }
    }
  }
  const revisions = pass.revisions;
  const firstEnd = revisions[0];
  const allChanges =
    firstEnd === undefined
      ? undefined
      : Option.getOrUndefined(yield* signing.value.changes(firstEnd).pipe(Effect.option));
  const fieldNames = pass.fields.fields.map(({ name }) => name);
  const signatures = yield* Effect.forEach(pass.signatures, (verification, index) =>
    signatureReport(
      {
        index,
        parts,
        byteLength,
        sha256,
        verification,
        evidence: pass.evidence[index],
        embeddedPath: first.success.evidence[index]?.certificatePath ?? [],
        changes: pass.changes[index],
        fields: pass.fields,
        fieldNames,
        revisions,
        validatedAt,
        anchorDigests,
        anchorSubjects,
        verifiedTimestamps: pass.verifiedTimestamps,
        fetched,
      },
      services,
    ),
  );
  const documentIssues: ValidationCode[] = [];
  const signed = signatures.filter(({ kind }) => kind === "signature");
  if (signed.length === 0) documentIssues.push("noSignatures");
  const lastEnd = revisions.at(-1) ?? 0;
  if (signatures.length > 0 && hasNonWhitespaceFrom(parts, lastEnd)) {
    documentIssues.push("trailingBytes");
  }
  if (signatures.some(({ modifications }) => modifications.status === "forbidden")) {
    documentIssues.push("modifiedAfterSigning");
  }
  if (
    signatures.some(
      ({ kind, verdict }) => kind === "documentTimestamp" && verdict.indication !== "TOTAL-PASSED",
    )
  ) {
    documentIssues.push("documentTimestampInvalid");
  }
  const issues = [...new Set(documentIssues)].map(issue);
  const signatureIssues = signed.flatMap(({ verdict }) =>
    verdict.status === "valid" ? [] : [issue(verdict.reason)],
  );
  const verdict = decide([...issues, ...signatureIssues], "signatureIntact");
  return {
    format: "signature-kit/validation-report",
    version: VALIDATION_REPORT_VERSION,
    document: { sha256, byteLength, revisionCount: revisions.length },
    validatedAt,
    mode: options.mode,
    trustStore: { id: store.id, version: store.version },
    verdict,
    signatures,
    revisions: revisionTimeline(revisions, allChanges, signatures),
    issues,
  } satisfies ValidationReport;
});

export class DocumentValidation extends Context.Service<
  DocumentValidation,
  {
    readonly validate: (
      revision: RevisionRef,
      options: ValidationOptions,
    ) => Effect.Effect<ValidationReport, ValidationError | LocalError>;
    readonly validateBytes: (
      pdf: Uint8Array,
      options: ValidationOptions,
    ) => Effect.Effect<ValidationReport, ValidationError | LocalError>;
  }
>()("@signature-kit/engine/DocumentValidation") {}

export const documentValidationLayer = Layer.effect(
  DocumentValidation,
  Effect.gen(function* () {
    const documents = yield* Documents;
    const engine = yield* PdfEngine;
    const store = yield* TrustStore;
    const services = {
      codecs: yield* Codecs,
      digest: yield* Digest.Digest,
      signature: yield* Signature.Signature,
    };
    const trustIndex = yield* Effect.cached(
      Effect.gen(function* () {
        const roots = store.anchors.map(({ certificate }) => certificate);
        const anchorDigests = new Map(store.anchors.map((anchor) => [anchor.sha256, anchor]));
        const subjects = yield* Effect.forEach(roots, (der) =>
          services.codecs.certificate(der).pipe(Effect.option),
        );
        const anchorSubjects = new Set(
          subjects.flatMap((info) => (Option.isSome(info) ? [info.value.subject.raw] : [])),
        );
        return { store, roots, anchorDigests, anchorSubjects } satisfies TrustIndex;
      }),
    );
    const fetcher = yield* Effect.serviceOption(EvidenceFetcher);
    const network = Option.isNone(fetcher)
      ? undefined
      : {
          fetcher: fetcher.value,
          crls: yield* Cache.makeWith((url: string) => fetcher.value.crl(url), {
            capacity: 64,
            timeToLive: (exit) => (exit._tag === "Success" ? Duration.minutes(10) : Duration.zero),
          }),
          issuers: yield* Cache.makeWith((url: string) => fetcher.value.certificate(url), {
            capacity: 64,
            timeToLive: (exit) => (exit._tag === "Success" ? Duration.hours(1) : Duration.zero),
          }),
        };
    const validate = Effect.fn("validation.document")(function* (
      revision: RevisionRef,
      options: ValidationOptions,
    ) {
      const bytes = yield* documents[loadRevision](revision.handle);
      const inspect = (source: Parameters<typeof validatePdf>[1]) =>
        validatePdf(bytes, source, options, services, trustIndex, store, network);
      return yield* engine
        .withRevision(revision, (source) => inspect(source.signing.pipe(Effect.option)))
        .pipe(Effect.catchTag("LocalError", () => inspect(Effect.succeedNone)));
    });
    return DocumentValidation.of({
      validate,
      validateBytes: (pdf, options) =>
        Effect.acquireUseRelease(
          documents.open(pdf).pipe(Effect.option),
          (revision) =>
            Option.isSome(revision)
              ? validate(revision.value, options)
              : validatePdf(pdf, Effect.succeedNone, options, services, trustIndex, store, network),
          (revision) =>
            Option.isSome(revision)
              ? documents.release(revision.value.handle).pipe(Effect.ignore)
              : Effect.void,
        ),
    });
  }),
);

export const validateDocument = Effect.fn("validation.validateDocument")(function* (
  pdf: Uint8Array,
  options: ValidationOptions,
) {
  return yield* (yield* DocumentValidation).validateBytes(pdf, options);
});

export const signedRevision = Effect.fn("validation.signedRevision")(function* (
  pdf: Uint8Array,
  report: ValidationReport,
  signatureIndex: number,
) {
  const digest = yield* Digest.Digest;
  const sha256 = Hex.encode(yield* digest.digest(Digest.sha256, pdf).pipe(Effect.orDie));
  if (sha256 !== report.document.sha256) {
    return yield* new ValidationError({ code: "documentMismatch" });
  }
  const signature = report.signatures.find(({ index }) => index === signatureIndex);
  const end = signature?.coverage.revisionEnd;
  if (signature === undefined || end === undefined || signature.integrity.status !== "intact") {
    return yield* new ValidationError({ code: "signatureNotFound" });
  }
  return pdf.slice(0, end);
});

export const resolveVerificationLink = Effect.fn("validation.resolveVerificationLink")(function* (
  content: string,
  pdf: Uint8Array,
  options: ValidationOptions,
) {
  const link = yield* parseVerificationLink(content);
  const report = yield* validateDocument(pdf, options);
  return { link, report, match: matchVerificationLink(link, report) };
});
