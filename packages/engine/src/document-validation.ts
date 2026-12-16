import {
  Cache,
  Clock,
  Context,
  Duration,
  Effect,
  Equal,
  Exit,
  Hash,
  Layer,
  Match,
  MutableRef,
  Option,
  Result,
  Schema,
} from "effect";
import { Digest, Signature } from "effect/crypto";
import {
  LOOKUP_CEILING_MILLIS,
  makeRevocationCaches,
  resolveRevocation,
} from "./validation/resolve-revocation.js";
import {
  conclusiveRevocation,
  decide,
  legalLevel,
  profileEvidence,
  embeddedCaRevocation,
  signatureLtv,
} from "./validation/decisions.js";
import { verifyIcpBrasilPolicyHash } from "./cms/icp-brasil.js";
import { Documents } from "./engine.js";
import { DocumentStore, PdfRevisions } from "./engine-internals.js";
import {
  contentEvidence,
  hasNonWhitespaceFrom,
  pdfDocumentFaultCodes,
  readVerification,
  reportPolicy,
} from "./verification-evidence.js";
import type {
  SignatureEvidence,
  VerificationServices,
  VerifiedDocumentTimestamp,
} from "./verification-evidence.js";
import { sliceParts } from "./pdf-contents.js";
import type { RevisionBytes } from "./revision-hash.js";
import { LocalError } from "./rpc.js";
import type { LocalErrorCode, PdfSignatureVerification, RevisionRef } from "./rpc.js";
import { EvidenceFetcher } from "./validation/evidence-fetcher.js";
import {
  icpBrasilCertificateType,
  icpBrasilSignaturePolicy,
} from "./validation/icp-brasil-oids.js";
import { icpBrasilTrustStoreSource } from "./validation/icp-brasil-roots.js";
import {
  ValidationCurve,
  ValidationError,
  ValidationOptionsSchema,
  validationSeverities,
  VALIDATION_REPORT_VERSION,
} from "./validation/report.js";
import type {
  ChangeCategory,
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
} from "./validation/report.js";
import { evaluateRevocation } from "./validation/revocation.js";
import type { EvidenceFetchError, RevocationReport } from "./validation/config.js";
import { loadTrustStore, TrustStore, trustStoreLayer } from "./validation/trust-store.js";
import type { TrustAnchor } from "./validation/trust-store.js";
import { matchVerificationLink, parseVerificationLink } from "./verification-link.js";
import { Codecs } from "./wasm/codecs.js";
import type { CodecCertificate, CodecsService } from "./wasm/codecs.js";
import { PdfCoreErrorCodeValue } from "./wasm/config.js";
import type {
  PdfCoreError,
  PdfCoreRevisionChanges,
  PdfCoreSignatureFields,
} from "./wasm/config.js";

export * from "./validation/report.js";
import * as Traced from "./tracing.js";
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

type Network = Effect.Success<ReturnType<typeof makeRevocationCaches>> & {
  readonly timeout: Duration.Duration;
  readonly hosts: ReadonlyArray<string>;
  readonly issuers: Cache.Cache<{ readonly url: string }, Uint8Array, EvidenceFetchError>;
};

const issue = (code: ValidationCode): ValidationIssue => ({
  code,
  severity: validationSeverities[code],
});

type TrustIndex = {
  readonly store: TrustStore["Service"];
  readonly roots: ReadonlyArray<Uint8Array>;
  readonly anchorDigests: ReadonlyMap<string, TrustAnchor>;
  readonly anchorSubjects: ReadonlySet<string>;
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

const codecsUnavailable = ({ code }: PdfCoreError) =>
  new LocalError({ code: "operationUnavailable", pdfCode: code });

const certificateInfo = (codecs: CodecsService, der: Uint8Array) =>
  codecs.certificate(der).pipe(
    Effect.asSome,
    Effect.catchTags({
      CertificateError: () => Effect.succeedNone,
      PdfCoreError: (error) => Effect.fail(codecsUnavailable(error)),
    }),
  );

class CertificateKey implements Equal.Equal {
  constructor(
    readonly sha256: string,
    readonly der: Uint8Array,
  ) {}

  [Equal.symbol](that: Equal.Equal): boolean {
    return that instanceof CertificateKey && that.sha256 === this.sha256;
  }

  [Hash.symbol](): number {
    return Hash.string(this.sha256);
  }
}

type Certificates = (
  der: Uint8Array,
) => Effect.Effect<
  { readonly sha256: string; readonly info: Option.Option<CodecCertificate> },
  LocalError
>;

const makeCertificates = Effect.fnUntraced(function* (
  codecs: CodecsService,
  digest: Digest.Digest["Service"],
) {
  const cache = yield* Cache.makeWith((key: CertificateKey) => certificateInfo(codecs, key.der), {
    capacity: 1024,
    timeToLive: (exit) => (Exit.isSuccess(exit) ? Duration.infinity : Duration.zero),
  });
  return Effect.fnUntraced(function* (der: Uint8Array) {
    const sha256 = yield* digest.digestHex(Digest.sha256, der);
    return { sha256, info: yield* Cache.get(cache, new CertificateKey(sha256, der)) };
  }) satisfies Certificates;
});

const describeCertificates = Effect.fn(function* (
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

const displayChain = (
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

type RevocationCheck = {
  readonly revocation: ValidationRevocation;
  readonly caRevocationEmbedded: boolean;
};

const fetchOnline = Effect.fn(function* (
  network: Network,
  services: VerificationServices,
  certificates: Certificates,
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
  const remaining = MutableRef.make(budget);
  const take = () => {
    if (MutableRef.get(remaining) <= 0) return false;
    MutableRef.decrement(remaining);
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
  const fetchIssuer = Effect.fnUntraced(function* (current: Uint8Array, index: number) {
    const { info } = yield* certificates(current);
    const urls = Option.getOrUndefined(info)?.profile?.caIssuerUrls ?? [];
    const url = urls.find(allowed);
    if (url === undefined || !take()) return undefined;
    const body = yield* Cache.get(network.issuers, { url }).pipe(
      Effect.timeout(network.timeout),
      Effect.option,
    );
    if (Option.isNone(body)) {
      fetched.failures.add(index);
      return undefined;
    }
    const direct = yield* certificates(body.value);
    const found = Option.isSome(direct.info)
      ? [body.value]
      : (Option.getOrUndefined(
          yield* services.codecs
            .signedData({ cms: body.value, at, inspect: true }, "cms.parse")
            .pipe(
              Effect.asSome,
              Effect.catchTags({
                CmsError: () => Effect.succeedNone,
                PdfCoreError: (error) => Effect.fail(codecsUnavailable(error)),
              }),
            ),
        )?.certificates ?? []);
    fetched.certificates.push(...found);
    return found.find((candidate) => candidate !== current);
  });
  for (const [index, entry] of signatures.entries()) {
    if (entry === undefined) continue;
    const signerDer = entry.signerReport.certificate;
    if (signerDer === undefined) continue;
    const path = entry.certificatePath;
    if (path.length === 0 && entry.pathFailure === "issuerNotFound") {
      yield* Effect.reduce(
        Array.from({ length: 4 }),
        (): Uint8Array | undefined => signerDer,
        (current) =>
          current === undefined ? Effect.succeed(undefined) : fetchIssuer(current, index),
      );
      continue;
    }
    for (const [link, certificate] of path.entries()) {
      const issuer = path[link + 1];
      if (issuer === undefined) continue;
      const known = yield* evaluateRevocation(
        {
          ocsp: [...entry.revocation.ocsp, ...fetched.ocsp],
          crls: [...entry.revocation.crls, ...fetched.crls],
        },
        [certificate, issuer],
        at,
        services,
      ).pipe(Effect.mapError(codecsUnavailable));
      if (conclusiveRevocation(known)) continue;
      const { info } = yield* certificates(certificate);
      const profile = Option.getOrUndefined(info)?.profile;
      const ocspUrl = profile?.ocspUrls.find(allowed);
      const crlUrl = profile?.crlUrls.find(allowed);
      const resolved = yield* resolveRevocation(
        services,
        network,
        certificate,
        issuer,
        at,
        ocspUrl,
        crlUrl,
        network.timeout,
        take,
      ).pipe(Effect.mapError(codecsUnavailable));
      if (resolved !== undefined) {
        fetched[resolved.source === "ocsp" ? "ocsp" : "crls"].push(resolved.bytes);
      } else if (ocspUrl !== undefined || crlUrl !== undefined) {
        fetched.failures.add(index);
      }
    }
  }
  return {
    ...fetched,
    fetchedAt: new Date(yield* Clock.currentTimeMillis),
    remaining: MutableRef.get(remaining),
  } satisfies FetchedEvidence;
}, Traced.withSpan("validation.fetch"));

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
  readonly certificates: Certificates;
};

const signatureReport = Effect.fn(function* (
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

const unreadableCodes: ReadonlySet<LocalErrorCode> = new Set([
  "pdfReadFailed",
  "pdfInspectFailed",
  "pdfRenderFailed",
]);

const isDocumentFault = (error: LocalError) =>
  unreadableCodes.has(error.code) &&
  (error.pdfCode === undefined || pdfDocumentFaultCodes.has(error.pdfCode));

const unreadableReport = (
  sha256: string,
  byteLength: number,
  validatedAt: Date,
  mode: ValidationMode,
  store: TrustStore["Service"],
  cause: LocalError,
): ValidationReport => {
  const issues = [
    issue(
      cause.pdfCode === PdfCoreErrorCodeValue.encryptedPdf
        ? "encryptedDocument"
        : "unreadableDocument",
    ),
  ];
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

const validatePdf = Effect.fn(function* (
  document: Uint8Array | RevisionBytes,
  source: Effect.Effect<Parameters<typeof readVerification>[0], LocalError>,
  input: unknown,
  services: VerificationServices,
  trustIndex: Effect.Effect<TrustIndex, LocalError | ValidationError>,
  store: TrustStore["Service"],
  network: Omit<Network, "timeout" | "hosts"> | undefined,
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
  const signing = yield* Effect.result(source);
  if (Result.isFailure(signing)) {
    if (!isDocumentFault(signing.failure)) return yield* signing.failure;
    return unreadableReport(sha256, byteLength, validatedAt, options.mode, store, signing.failure);
  }
  const { roots, anchorDigests, anchorSubjects } = yield* trustIndex;
  const certificates = yield* makeCertificates(services.codecs, services.digest);
  const verifyOptions = { trust: roots, tsaTrust: roots, at: validatedAt };
  const first = yield* readVerification(
    signing.success,
    services,
    parts,
    verifyOptions,
    checkpoint,
  ).pipe(Effect.result);
  if (Result.isFailure(first)) {
    if (!isDocumentFault(first.failure)) return yield* first.failure;
    return unreadableReport(sha256, byteLength, validatedAt, options.mode, store, first.failure);
  }
  const readOnline = Effect.fnUntraced(function* () {
    if (options.mode !== "online" || network === undefined) {
      return { pass: first.success, fetched: undefined, unusable: false };
    }
    const { timeout, hosts, maxFetches } = options.network;
    const policy = { ...network, timeout: timeout ?? DEFAULT_TIMEOUT, hosts };
    const initial = yield* fetchOnline(
      policy,
      services,
      certificates,
      first.success.evidence,
      maxFetches ?? DEFAULT_MAX_FETCHES,
      validatedAt,
    );
    if (initial.certificates.length === 0) {
      return { pass: first.success, fetched: initial, unusable: false };
    }
    const second = yield* readVerification(
      signing.success,
      services,
      parts,
      verifyOptions,
      checkpoint,
      {
        certificates: initial.certificates,
        ocsp: [],
        crls: [],
      },
    ).pipe(Effect.result);
    if (Result.isFailure(second)) {
      if (!isDocumentFault(second.failure)) return yield* second.failure;
      return { pass: first.success, fetched: initial, unusable: true };
    }
    const more = yield* fetchOnline(
      policy,
      services,
      certificates,
      second.success.evidence,
      initial.remaining,
      validatedAt,
    );
    const merged: FetchedEvidence = {
      certificates: initial.certificates,
      ocsp: [...initial.ocsp, ...more.ocsp],
      crls: [...initial.crls, ...more.crls],
      failures: new Set([...initial.failures, ...more.failures]),
      fetchedAt: more.fetchedAt,
      remaining: more.remaining,
    };
    return { pass: second.success, fetched: merged, unusable: false };
  });
  const { pass, fetched, unusable } = yield* readOnline();
  const revisions = pass.revisions;
  const firstEnd = revisions[0];
  const allChanges =
    firstEnd === undefined
      ? undefined
      : Option.getOrUndefined(yield* contentEvidence(signing.success.changes(firstEnd)));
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
        certificates,
      },
      services,
    ),
  );
  const documentIssues: ValidationCode[] = [];
  const signed = signatures.filter(({ kind }) => kind === "signature");
  if (signed.length === 0) documentIssues.push("noSignatures");
  if (unusable) documentIssues.push("fetchedEvidenceUnusable");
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
    signatures:
      verdict.indication === "TOTAL-PASSED" && !documentIssues.includes("documentTimestampInvalid")
        ? signatures
        : signatures.map(({ legalLevel: _level, ...signature }) => signature),
    revisions: revisionTimeline(revisions, allChanges, signatures),
    issues,
  } satisfies ValidationReport;
}, Traced.withSpan("validation.validate"));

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

const embeddedAnchorDigests: ReadonlySet<string> = new Set(
  icpBrasilTrustStoreSource.anchors.map(({ sha256 }) => sha256),
);

const makeDocumentValidation = (fetcher: EvidenceFetcher["Service"] | undefined) =>
  Effect.gen(function* () {
    const documents = yield* Documents;
    const engine = yield* PdfRevisions;
    const documentStore = yield* DocumentStore;
    const store = yield* TrustStore;
    const services = {
      codecs: yield* Codecs,
      digest: yield* Digest.Digest,
      signature: yield* Signature.Signature,
    };
    const trustIndex = yield* Effect.cachedWithTTL(
      Effect.gen(function* () {
        const roots = store.anchors.map(({ certificate }) => certificate);
        const anchorDigests = new Map(store.anchors.map((anchor) => [anchor.sha256, anchor]));
        const subjects = yield* Effect.forEach(store.anchors, ({ id, certificate, sha256 }) =>
          services.codecs.certificate(certificate).pipe(
            Effect.map(({ subject }) => subject.raw),
            Effect.catchTags({
              CertificateError: (cause) =>
                embeddedAnchorDigests.has(sha256)
                  ? Effect.die(`Trust anchor ${id} is not a decodable X.509 certificate.`)
                  : Effect.fail(
                      new ValidationError({
                        code: "invalidTrustAnchor",
                        issueMessage: `Trust anchor ${id}: ${cause.code}`,
                      }),
                    ),
              PdfCoreError: (error) => Effect.fail(codecsUnavailable(error)),
            }),
          ),
        );
        return {
          store,
          roots,
          anchorDigests,
          anchorSubjects: new Set(subjects),
        } satisfies TrustIndex;
      }),
      (exit) => (Exit.isSuccess(exit) ? Duration.infinity : Duration.zero),
    );
    const network =
      fetcher === undefined
        ? undefined
        : {
            ...(yield* makeRevocationCaches(fetcher)),
            issuers: yield* Cache.makeWith(
              ({ url }: { readonly url: string }) =>
                fetcher.certificate(url, LOOKUP_CEILING_MILLIS),
              {
                capacity: 64,
                timeToLive: (exit) => (exit._tag === "Success" ? Duration.hours(1) : Duration.zero),
              },
            ),
          };
    const validate = Effect.fn(function* (revision: RevisionRef, options: ValidationOptions) {
      const bytes = yield* documentStore.loadRevision(revision.handle);
      const inspect = (source: Parameters<typeof validatePdf>[1]) =>
        validatePdf(bytes, source, options, services, trustIndex, store, network);
      return yield* engine
        .withRevision(revision, (source) => inspect(source.signing))
        .pipe(
          Effect.catchIf(
            (error): error is LocalError => error._tag === "LocalError" && isDocumentFault(error),
            (error) => inspect(Effect.fail(error)),
          ),
        );
    }, Traced.withSpan("validation.document"));
    return DocumentValidation.of({
      validate,
      validateBytes: (pdf, options) =>
        Effect.acquireUseRelease(
          documents.open(pdf).pipe(Effect.result),
          (revision) =>
            Result.isSuccess(revision)
              ? validate(revision.success, options)
              : validatePdf(
                  pdf,
                  Effect.fail(revision.failure),
                  options,
                  services,
                  trustIndex,
                  store,
                  network,
                ),
          (revision) =>
            Result.isSuccess(revision)
              ? documents.release(revision.success.handle).pipe(Effect.ignore)
              : Effect.void,
        ),
    });
  });

export const documentValidationLayer = Layer.effect(
  DocumentValidation,
  Effect.gen(function* () {
    return yield* makeDocumentValidation(yield* EvidenceFetcher);
  }),
);

export const offlineDocumentValidationLayer = Layer.effect(
  DocumentValidation,
  makeDocumentValidation(undefined),
);

export const validateDocument = Effect.fn(function* (pdf: Uint8Array, options: ValidationOptions) {
  return yield* (yield* DocumentValidation).validateBytes(pdf, options);
}, Traced.withSpan("validation.validateDocument"));

export const signedRevision = Effect.fn(function* (
  pdf: Uint8Array,
  report: ValidationReport,
  signatureIndex: number,
) {
  const sha256 = yield* (yield* Digest.Digest).digestHex(Digest.sha256, pdf);
  if (sha256 !== report.document.sha256) {
    return yield* new ValidationError({ code: "documentMismatch" });
  }
  const signature = report.signatures.find(({ index }) => index === signatureIndex);
  const end = signature?.coverage.revisionEnd;
  if (signature === undefined || end === undefined || signature.integrity.status !== "intact") {
    return yield* new ValidationError({ code: "signatureNotFound" });
  }
  return pdf.slice(0, end);
}, Traced.withSpan("validation.signedRevision"));

export const resolveVerificationLink = Effect.fn(function* (
  content: string,
  pdf: Uint8Array,
  options: ValidationOptions,
) {
  const link = yield* parseVerificationLink(content);
  const report = yield* validateDocument(pdf, options);
  return { link, report, match: matchVerificationLink(link, report) };
}, Traced.withSpan("validation.resolveVerificationLink"));
