import { Array, Bytes, Duration, Effect, Result } from "effect";
import type { CmsError } from "../cms/config.js";
import { CmsErrorCodeValue } from "../cms/config.js";
import { readTimestampToken } from "../cms/timestamp.js";
import type { TimestampDigest } from "../cms/timestamp.js";
import type { PdfCoreError } from "../wasm/config.js";
import { CLOCK_SKEW } from "./config.js";
import { timestampRevocation } from "./revocation.js";
import type { RevocationEvidence, RevocationServices, TimestampRevocation } from "./revocation.js";

type TimestampPlace = {
  readonly kind: "content" | "signature" | "document";
  readonly dictionary: number;
  readonly start: number;
  readonly end: number;
};

export type TimestampSource = TimestampPlace & {
  readonly der: Uint8Array;
  readonly digest: TimestampDigest;
};

export type Timestamp = TimestampPlace & {
  readonly genTime: Date;
  readonly certificate: Uint8Array;
  readonly path: ReadonlyArray<Uint8Array>;
  readonly chainSearchLimited: boolean;
  readonly certificates: ReadonlyArray<Uint8Array>;
  readonly revocation: RevocationEvidence;
};

export type RejectedTimestamp = TimestampPlace & {
  readonly reason: "tsaTrustMissing" | "invalidToken";
};

export type JudgedTimestamp = Omit<Timestamp, "revocation"> & {
  readonly revocation: TimestampRevocation;
  readonly embedded: TimestampRevocation;
  readonly selfContained: boolean;
};

export type JudgedTimestamps = {
  readonly judged: ReadonlyArray<JudgedTimestamp>;
  readonly rejected: ReadonlyArray<RejectedTimestamp>;
};

export const distinct = (items: ReadonlyArray<Uint8Array>) =>
  Array.dedupeWith(items, Bytes.Equivalence);

export const mergeEvidence = (sources: ReadonlyArray<RevocationEvidence>): RevocationEvidence => ({
  ocsp: distinct(sources.flatMap(({ ocsp }) => ocsp)),
  crls: distinct(sources.flatMap(({ crls }) => crls)),
});

const covers = (outer: TimestampPlace, inner: TimestampPlace) =>
  inner.end <= outer.start ||
  (inner.dictionary === outer.dictionary && inner.kind === "content" && outer.kind === "signature");

const isTechnical = (failure: CmsError | PdfCoreError) =>
  failure._tag === "PdfCoreError" ||
  failure.code === CmsErrorCodeValue.verifyError ||
  failure.code === CmsErrorCodeValue.unsupportedAlgorithm;

export const collectTimestamps = Effect.fn(function* (
  sources: ReadonlyArray<TimestampSource>,
  roots: ReadonlyArray<Uint8Array>,
  certificates: ReadonlyArray<Uint8Array>,
  at: Date,
  services: RevocationServices,
) {
  if (roots.length === 0)
    return {
      timestamps: [],
      rejected: sources.map(({ kind, dictionary, start, end }): RejectedTimestamp => ({
        kind,
        dictionary,
        start,
        end,
        reason: "tsaTrustMissing",
      })),
    };
  const read = ({ der, digest }: TimestampSource, pool: ReadonlyArray<Uint8Array>) =>
    readTimestampToken(der, digest, roots, pool, at, services).pipe(Effect.result);
  const own = yield* Effect.forEach(sources, (source) => read(source, []));
  const pool = distinct([
    ...certificates,
    ...own.flatMap((token) => (Result.isSuccess(token) ? token.success.certificates : [])),
  ]);
  const tokens = yield* Effect.forEach(sources, (source, index) => {
    const token = own[index];
    return token === undefined || (Result.isSuccess(token) && token.success.path.length === 0)
      ? read(source, pool)
      : Effect.succeed(token);
  });
  const timestamps: Array<Timestamp> = [];
  const rejected: Array<RejectedTimestamp> = [];
  const faults: Array<TimestampPlace & { readonly failure: CmsError | PdfCoreError }> = [];
  for (const [index, { kind, dictionary, start, end }] of sources.entries()) {
    const place = { kind, dictionary, start, end };
    const token = tokens[index];
    if (token === undefined) continue;
    if (Result.isFailure(token)) {
      if (isTechnical(token.failure)) faults.push({ ...place, failure: token.failure });
      rejected.push({ ...place, reason: "invalidToken" });
      continue;
    }
    const { certificate, ...read } = token.success;
    if (certificate === undefined) rejected.push({ ...place, reason: "tsaTrustMissing" });
    else timestamps.push({ ...place, ...read, certificate });
  }
  const fault = faults.find(
    ({ kind, dictionary, failure }) =>
      failure._tag === "PdfCoreError" ||
      (kind !== "content" &&
        !timestamps.some((other) => other.kind === kind && other.dictionary === dictionary)),
  );
  return fault === undefined ? { timestamps, rejected } : yield* fault.failure;
});

const kindOrder = { document: 0, signature: 1, content: 2 };

export const isProof = ({ path, revocation }: JudgedTimestamp) =>
  path.length > 0 && revocation.status === "good";

export const mayLackEvidence = ({ path, revocation }: JudgedTimestamp) =>
  path.length > 0 &&
  revocation.status !== "revoked" &&
  revocation.links.every(({ status, stated }) => status === "good" || stated === undefined);

export type StoredEvidence = RevocationEvidence & {
  readonly certificates: ReadonlyArray<Uint8Array>;
};

export type LocatedEvidence = StoredEvidence & { readonly end: number };

export const mergeStored = (sources: ReadonlyArray<StoredEvidence>): StoredEvidence => ({
  ...mergeEvidence(sources),
  certificates: distinct(sources.flatMap(({ certificates }) => certificates)),
});

const holdsPath = (path: ReadonlyArray<Uint8Array>, certificates: ReadonlyArray<Uint8Array>) =>
  path
    .slice(0, -1)
    .every((certificate) =>
      certificates.some((candidate) => Bytes.Equivalence(candidate, certificate)),
    );

const outerProofs = (judged: ReadonlyArray<JudgedTimestamp>, timestamp: TimestampPlace) =>
  judged.filter((outer) => isProof(outer) && covers(outer, timestamp));

export const isProtected = Effect.fn(function* (
  timestamp: JudgedTimestamp,
  judged: ReadonlyArray<JudgedTimestamp>,
  covered: StoredEvidence,
  horizon: Date,
  services: RevocationServices,
) {
  const { path, genTime } = timestamp;
  if (path.length === 0 || !holdsPath(path, covered.certificates)) return false;
  const proofs = outerProofs(judged, timestamp);
  const { status } = yield* timestampRevocation(
    covered,
    path,
    { at: genTime, horizon },
    proofs,
    services,
  );
  return status === "good";
});

export const judgeTimestamps = Effect.fn(function* (
  timestamps: ReadonlyArray<Timestamp>,
  embedded: StoredEvidence,
  supplied: RevocationEvidence,
  horizon: Date,
  services: RevocationServices,
) {
  const judged: Array<JudgedTimestamp> = [];
  const evidence = mergeEvidence([embedded, supplied]);
  const outermostFirst = [...timestamps].sort(
    (left, right) => right.start - left.start || kindOrder[left.kind] - kindOrder[right.kind],
  );
  for (const timestamp of outermostFirst) {
    const { path, genTime } = timestamp;
    const proofs = outerProofs(judged, timestamp);
    const moment = { at: genTime, horizon };
    const revocation = yield* timestampRevocation(evidence, path, moment, proofs, services);
    const stored =
      supplied.ocsp.length + supplied.crls.length === 0
        ? revocation
        : yield* timestampRevocation(embedded, path, moment, proofs, services);
    judged.push({
      ...timestamp,
      revocation,
      embedded: stored,
      selfContained:
        path.length > 0 && stored.status === "good" && holdsPath(path, embedded.certificates),
    });
  }
  return judged;
});

const byGenTime = (left: JudgedTimestamp, right: JudgedTimestamp) =>
  left.genTime.getTime() - right.genTime.getTime();

const inconclusiveReasons = {
  revoked: "tsaRevoked",
  unknown: "tsaRevocationUnknown",
  notChecked: "tsaRevocationNotChecked",
} as const;

export const timestampEvidence = (
  { judged, rejected }: JudgedTimestamps,
  kind: TimestampPlace["kind"],
  dictionary: number,
  contradictory: boolean,
) => {
  const own = judged
    .filter((entry) => entry.kind === kind && entry.dictionary === dictionary)
    .sort(byGenTime);
  const timestamp =
    own.find(isProof) ??
    own.find(({ path, revocation }) => path.length > 0 && revocation.status !== "revoked") ??
    own.find(({ chainSearchLimited }) => chainSearchLimited) ??
    own.find(({ path }) => path.length === 0) ??
    own[0];
  if (timestamp === undefined) {
    const failure = rejected.find(
      (entry) => entry.kind === kind && entry.dictionary === dictionary,
    );
    return {
      timestamp,
      evidence:
        failure === undefined
          ? ({ kind: "absent" } as const)
          : ({ kind: "unverified", reason: failure.reason } as const),
    };
  }
  const { genTime, path, chainSearchLimited, revocation } = timestamp;
  return {
    timestamp,
    evidence:
      path.length === 0
        ? ({
            kind: "unverified",
            reason: chainSearchLimited ? "chainSearchLimitReached" : "tsaTrustMissing",
            genTime,
          } as const)
        : revocation.status !== "good"
          ? ({
              kind: "unverified",
              reason: inconclusiveReasons[revocation.status],
              genTime,
              revocation: revocation.report,
            } as const)
          : contradictory
            ? ({ kind: "unverified", reason: "timestampOrder", genTime } as const)
            : ({ kind: "verified", genTime } as const),
  };
};

export const signatureTimes = (
  { judged, rejected }: JudgedTimestamps,
  signature: Omit<TimestampPlace, "kind">,
) => {
  const isOwn = ({ dictionary }: TimestampPlace) => dictionary === signature.dictionary;
  const isCovering = ({ kind, start }: TimestampPlace) =>
    kind === "document" && start >= signature.end;
  const isEarlier = ({ end }: TimestampPlace) => end <= signature.start;
  const lower = judged
    .filter(
      (entry) => isProof(entry) && (isOwn(entry) ? entry.kind === "content" : isEarlier(entry)),
    )
    .sort(byGenTime);
  const upper = judged
    .filter(
      (entry) => isProof(entry) && (isOwn(entry) ? entry.kind === "signature" : isCovering(entry)),
    )
    .sort(byGenTime);
  const contradictory = [...lower, ...upper].some((inner) =>
    upper.some(
      (outer) =>
        (lower.includes(inner) || covers(outer, inner)) &&
        inner.genTime.getTime() - outer.genTime.getTime() > Duration.toMillis(CLOCK_SKEW),
    ),
  );
  return {
    contradictory,
    createdAfter: lower.at(-1)?.genTime,
    provenBy: contradictory
      ? undefined
      : (upper.find(({ kind }) => kind === "signature") ?? upper[0]),
    incorporated: judged.filter((entry) => isOwn(entry) || isCovering(entry)),
    ownRejected: rejected.some(isOwn),
    unresolved: rejected.some(
      (entry) => entry.reason === "tsaTrustMissing" && (isOwn(entry) || isCovering(entry)),
    ),
  };
};
