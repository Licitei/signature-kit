import { Bytes, Duration, Effect, Order } from "effect";
import type { Signature } from "effect/crypto";
import { Hex } from "effect/encoding";
import type { PdfCoreError } from "../wasm/config.js";
import { verifySignatureCheck } from "../wasm/codecs.js";
import type { CodecsService, RevocationVerdictReport, SignatureCheck } from "../wasm/codecs.js";
import { CERTIFICATE_HOLD, CLOCK_SKEW, RevocationError } from "./config.js";
import type { RevocationReason, RevocationReport, RevokedVerdict } from "./config.js";

export type RevocationEvidence = {
  readonly ocsp: ReadonlyArray<Uint8Array>;
  readonly crls: ReadonlyArray<Uint8Array>;
};

export type Moment = {
  readonly at: Date;
  readonly horizon: Date;
};

export type RevocationServices = {
  readonly codecs: CodecsService;
  readonly signature: Signature.Signature["Service"];
};

type Link = {
  readonly signer: Uint8Array;
  readonly issuer: Uint8Array;
};

type Subject = Link & { readonly at: Date };

type EvidenceReport = {
  readonly scope: string;
  readonly sequence: bigint | undefined;
  readonly issuedAt: Date;
  readonly producedAt: Date;
  readonly verdict: RevocationVerdictReport;
};

const checkSignature = (signature: Signature.Signature["Service"], check: SignatureCheck) =>
  verifySignatureCheck(signature, check).pipe(
    Effect.catchTag("CryptoError", () => Effect.succeed("unverifiable" as const)),
  );

const verifyOcsp = Effect.fn(function* (
  { codecs, signature }: RevocationServices,
  evidence: Uint8Array,
  subject: Subject,
): Effect.fn.Return<EvidenceReport, RevocationError | PdfCoreError> {
  const report = yield* codecs.ocsp({ evidence, ...subject });
  const attempts: Array<{ readonly authorized: boolean; readonly unverifiable: boolean }> = [];
  for (const responder of report.responders) {
    const delegated =
      responder.delegation === undefined
        ? true
        : yield* checkSignature(signature, responder.delegation);
    if (delegated !== true) {
      attempts.push({ authorized: false, unverifiable: delegated === "unverifiable" });
      continue;
    }
    const signed = yield* checkSignature(signature, responder.response);
    if (signed === true)
      return {
        scope: "ocsp",
        sequence: undefined,
        issuedAt: report.issuedAt,
        producedAt: report.producedAt,
        verdict: report.verdict,
      };
    attempts.push({ authorized: true, unverifiable: signed === "unverifiable" });
  }
  return yield* new RevocationError({
    code: attempts.some((attempt) => attempt.unverifiable)
      ? "unverifiableSignature"
      : attempts.some((attempt) => attempt.authorized)
        ? "invalidSignature"
        : "unauthorizedResponder",
  });
});

const verifyCrl = Effect.fn(function* (
  { codecs, signature }: RevocationServices,
  evidence: Uint8Array,
  subject: Subject,
): Effect.fn.Return<EvidenceReport, RevocationError | PdfCoreError> {
  const report = yield* codecs.crl({ evidence, ...subject });
  const signed = yield* checkSignature(signature, report.check);
  if (signed !== true) {
    return yield* new RevocationError({
      code: signed === false ? "invalidSignature" : "unverifiableSignature",
    });
  }
  const { crlNumber, issuingDistributionPoint, issuedAt, verdict } = report;
  return {
    scope: `crl:${Hex.encode(issuingDistributionPoint ?? new Uint8Array())}`,
    sequence: crlNumber,
    issuedAt,
    producedAt: issuedAt,
    verdict,
  };
});

type Statement = Omit<EvidenceReport, "verdict"> & {
  readonly source: "ocsp" | "crl";
  readonly currentAt: Date | undefined;
  readonly fact: { readonly status: "good" } | { readonly status: "unknown" } | RevokedVerdict;
};

type Revocation = Statement & { readonly fact: RevokedVerdict };

type Statements = {
  readonly statements: ReadonlyArray<Statement>;
  readonly reasons: ReadonlySet<RevocationReason>;
};

const beforeAnyRevocation = new Date(0);

const isAdmissible = ({ issuedAt, producedAt }: EvidenceReport, horizon: Date) =>
  Math.max(issuedAt.getTime(), producedAt.getTime()) <=
  horizon.getTime() + Duration.toMillis(CLOCK_SKEW);

export const isHold = ({ reason }: RevokedVerdict) => reason === CERTIFICATE_HOLD;

const readStatements = Effect.fnUntraced(function* (
  { ocsp, crls }: RevocationEvidence,
  link: Link,
  times: ReadonlyArray<Date>,
  horizon: Date,
  services: RevocationServices,
): Effect.fn.Return<Statements, PdfCoreError> {
  const reasons = new Set<RevocationReason>();
  const statements: Array<Statement> = [];
  for (const [source, entries, verify] of [
    ["ocsp", ocsp, verifyOcsp],
    ["crl", crls, verifyCrl],
  ] as const) {
    for (const entry of entries) {
      const readAt = ([at, ...later]: ReadonlyArray<Date>): Effect.Effect<
        (EvidenceReport & { readonly currentAt: Date | undefined }) | undefined,
        PdfCoreError
      > =>
        verify(services, entry, { ...link, at: at ?? beforeAnyRevocation }).pipe(
          Effect.map((report) => ({ ...report, currentAt: at })),
          Effect.catchTag("RevocationError", ({ code }) => {
            if (at !== undefined && code === "outsideValidity") return readAt(later);
            reasons.add(code);
            return Effect.undefined;
          }),
        );
      const report = yield* readAt(times);
      if (report === undefined) continue;
      if (!isAdmissible(report, horizon)) {
        reasons.add("outsideValidity");
        continue;
      }
      const { verdict, ...statement } = report;
      if (verdict.status === "malformed") {
        reasons.add("malformedEvidence");
        continue;
      }
      if (statement.currentAt === undefined) reasons.add("outsideValidity");
      statements.push({
        ...statement,
        source,
        fact:
          verdict.status === "unknown" && verdict.revokedLater !== undefined
            ? verdict.revokedLater
            : verdict,
      });
    }
  }
  return { statements, reasons };
});

const isRevocation = (statement: Statement): statement is Revocation =>
  statement.fact.status === "revoked";

const isHeld = (statement: Statement) => isRevocation(statement) && isHold(statement.fact);

const isNewer = (left: Statement, right: Statement) => {
  if (left.source === "crl" && right.source === "crl" && left.scope !== right.scope) return false;
  const issued = Order.Date(left.issuedAt, right.issuedAt);
  if (left.sequence !== undefined && right.sequence !== undefined)
    return left.sequence > right.sequence && issued >= 0;
  const produced =
    left.source === "ocsp" && right.source === "ocsp"
      ? Order.Date(left.producedAt, right.producedAt)
      : issued;
  return Math.min(issued, produced) >= 0 && Math.max(issued, produced) > 0;
};

const isReleased = (revocation: Revocation, statements: ReadonlyArray<Statement>) =>
  isHold(revocation.fact) &&
  statements.some((other) => other.fact.status === "good" && isNewer(other, revocation));

const isSuperseded = (good: Statement, statements: ReadonlyArray<Statement>) =>
  statements.some(
    (other) =>
      good.currentAt !== undefined &&
      other.issuedAt <= good.currentAt &&
      (isHeld(other)
        ? !isNewer(good, other)
        : other.scope === good.scope &&
          (other.fact.status !== "unknown" || other.source === "ocsp") &&
          isNewer(other, good)),
  );

const byCaution = Order.combineAll<Revocation>([
  Order.mapInput(Order.Boolean, ({ fact }) => isHold(fact)),
  Order.mapInput(Order.Date, ({ fact }) => fact.at),
  Order.mapInput(Order.Number, ({ fact }) => fact.reason ?? -1),
  Order.mapInput(Order.Boolean, ({ source }) => source === "crl"),
]);

const byUse = Order.combineAll<Statement>([
  Order.mapInput(Order.Boolean, ({ source }) => source === "crl"),
  Order.mapInput(Order.Date, ({ currentAt }) => currentAt ?? beforeAnyRevocation),
]);

const standingRevocations = (statements: ReadonlyArray<Statement>) =>
  statements
    .filter(isRevocation)
    .filter((revocation) => !isReleased(revocation, statements))
    .sort(byCaution);

const standingAt = (statements: ReadonlyArray<Statement>, at: Date) => {
  const revocations = standingRevocations(statements);
  const revoked = revocations.find(({ fact }) => fact.at <= at);
  if (revoked !== undefined) return { ...revoked, revocations };
  const current = statements.filter(({ currentAt }) => currentAt !== undefined).sort(byUse);
  const good = current.find(
    (statement) => statement.fact.status === "good" && !isSuperseded(statement, statements),
  );
  if (good !== undefined) return { ...good, revocations };
  const undecided = current.find(({ fact }) => fact.status === "unknown") ?? current[0];
  return undecided === undefined
    ? undefined
    : { ...undecided, fact: { status: "unknown" as const }, revocations };
};

export type DatedEvidence = {
  readonly evidence: RevocationEvidence;
  readonly times: ReadonlyArray<Date>;
};

export type LinkOutcome = {
  readonly report: RevocationReport;
  readonly at: Date | undefined;
  readonly origin: "embedded" | "fetched" | undefined;
  readonly revocations: ReadonlyArray<RevokedVerdict>;
};

export const evaluateLink = Effect.fn(function* (
  embedded: DatedEvidence,
  fetched: DatedEvidence,
  link: Link,
  horizon: Date,
  services: RevocationServices,
): Effect.fn.Return<LinkOutcome, PdfCoreError> {
  const stored = yield* readStatements(embedded.evidence, link, embedded.times, horizon, services);
  const online = yield* readStatements(fetched.evidence, link, fetched.times, horizon, services);
  const at = [...embedded.times, ...fetched.times].reduce(Order.max(Order.Date));
  const found = standingAt([...stored.statements, ...online.statements], at);
  if (found === undefined) {
    const ocspCount = embedded.evidence.ocsp.length + fetched.evidence.ocsp.length;
    const crlCount = embedded.evidence.crls.length + fetched.evidence.crls.length;
    return {
      report:
        ocspCount + crlCount === 0
          ? { kind: "notChecked" }
          : {
              kind: "embeddedEvidence",
              ocspCount,
              crlCount,
              reasons: [...new Set([...stored.reasons, ...online.reasons])],
            },
      at: undefined,
      origin: undefined,
      revocations: [],
    };
  }
  const { source, fact, currentAt, revocations } = found;
  const origin =
    standingAt(stored.statements, at)?.fact.status === fact.status ? "embedded" : "fetched";
  const { times } = origin === "embedded" ? embedded : fetched;
  return {
    report: { kind: "verified", source, result: fact },
    at: fact.status === "revoked" ? times.find((time) => time >= fact.at) : currentAt,
    origin,
    revocations: revocations.map((revocation) => revocation.fact),
  };
});

const noEvidence: DatedEvidence = { evidence: { ocsp: [], crls: [] }, times: [] };

export const evaluateRevocation = Effect.fn(function* (
  evidence: RevocationEvidence,
  path: ReadonlyArray<Uint8Array>,
  { at, horizon }: Moment,
  services: RevocationServices,
): Effect.fn.Return<RevocationReport, PdfCoreError> {
  const { ocsp, crls } = evidence;
  if (ocsp.length + crls.length === 0) return { kind: "notChecked" };
  if (path.length < 2) {
    return {
      kind: "embeddedEvidence",
      ocspCount: ocsp.length,
      crlCount: crls.length,
      reasons: ["untrustedIssuer"],
    };
  }
  const reasons = new Set<typeof RevocationReason.Type>();
  const reports: Array<RevocationReport> = [];
  for (const [index, signer] of path.slice(0, -1).entries()) {
    const issuer = path[index + 1];
    if (issuer === undefined) continue;
    const { report } = yield* evaluateLink(
      { evidence, times: [at] },
      noEvidence,
      { signer, issuer },
      horizon,
      services,
    );
    if (report.kind === "verified" && report.result.status === "revoked") return report;
    reports.push(report);
  }
  const verified = reports.filter(
    (report): report is Extract<RevocationReport, { kind: "verified" }> =>
      report.kind === "verified",
  );
  for (const report of reports) {
    if (report.kind === "embeddedEvidence")
      for (const reason of report.reasons) reasons.add(reason);
  }
  const firstGood = verified.find((report) => report.result.status === "good");
  const firstUnknown = verified.find((report) => report.result.status !== "good");
  if (verified.length === reports.length && firstUnknown === undefined && firstGood !== undefined)
    return firstGood;
  if (verified.length === reports.length && firstUnknown !== undefined) return firstUnknown;
  return {
    kind: "embeddedEvidence",
    ocspCount: ocsp.length,
    crlCount: crls.length,
    reasons: [...reasons],
  };
});

export const statedRevocation = Effect.fn(function* (
  evidence: RevocationEvidence,
  [signer, issuer]: ReadonlyArray<Uint8Array>,
  { at: after, horizon }: Moment,
  services: RevocationServices,
) {
  if (signer === undefined || issuer === undefined) return undefined;
  const { statements } = yield* readStatements(evidence, { signer, issuer }, [], horizon, services);
  const later = standingRevocations(statements).find(({ fact }) => fact.at > after);
  return later === undefined
    ? undefined
    : { kind: "verified" as const, source: later.source, result: later.fact };
});

const retiredKeyReasons: ReadonlySet<number> = new Set([0, 3, 4, 5]);

export type TimestampRevocationStatus = "good" | "revoked" | "unknown" | "notChecked";

type TimestampLink = {
  readonly status: TimestampRevocationStatus;
  readonly report: RevocationReport;
  readonly stated?: RevokedVerdict;
};

export type TimestampRevocation = Omit<TimestampLink, "stated"> & {
  readonly links: ReadonlyArray<TimestampLink>;
};

export type TimeProof = {
  readonly genTime: Date;
  readonly path: ReadonlyArray<Uint8Array>;
};

const survives = (
  { at, reason }: RevokedVerdict,
  { signer, at: genTime }: Subject,
  proofs: ReadonlyArray<TimeProof>,
) =>
  reason !== undefined &&
  genTime < at &&
  (retiredKeyReasons.has(reason) ||
    proofs.some(
      (proof) =>
        proof.genTime >= genTime &&
        proof.genTime < at &&
        !proof.path.some((certificate) => Bytes.Equivalence(certificate, signer)),
    ));

const timestampLink = Effect.fnUntraced(function* (
  evidence: RevocationEvidence,
  subject: Subject,
  horizon: Date,
  proofs: ReadonlyArray<TimeProof>,
  services: RevocationServices,
): Effect.fn.Return<TimestampLink, PdfCoreError> {
  const { statements, reasons } = yield* readStatements(
    evidence,
    subject,
    [subject.at],
    horizon,
    services,
  );
  const revocations = standingRevocations(statements);
  const isFatal = ({ fact }: Revocation) => !survives(fact, subject, proofs);
  const permanent = revocations.filter(({ fact }) => !isHold(fact));
  const worst = revocations.find(isFatal) ?? revocations[0];
  if (worst !== undefined) {
    const { source, fact } = worst;
    return isFatal(worst)
      ? {
          status: permanent.length > 0 && permanent.every(isFatal) ? "revoked" : "unknown",
          report: { kind: "verified", source, result: fact },
          stated: fact,
        }
      : {
          status: "good",
          report: { kind: "verified", source, result: { status: "good" } },
          stated: fact,
        };
  }
  const found = standingAt(statements, subject.at);
  if (found !== undefined)
    return {
      status: found.fact.status,
      report: { kind: "verified", source: found.source, result: found.fact },
    };
  const rejected = [...reasons].filter((reason) => reason !== "certificateMismatch");
  return rejected.length === 0
    ? { status: "notChecked", report: { kind: "notChecked" } }
    : {
        status: "unknown",
        report: {
          kind: "embeddedEvidence",
          ocspCount: evidence.ocsp.length,
          crlCount: evidence.crls.length,
          reasons: rejected,
        },
      };
});

export const timestampRevocation = Effect.fn(function* (
  evidence: RevocationEvidence,
  path: ReadonlyArray<Uint8Array>,
  { at, horizon }: Moment,
  proofs: ReadonlyArray<TimeProof>,
  services: RevocationServices,
): Effect.fn.Return<TimestampRevocation, PdfCoreError> {
  const links = yield* Effect.forEach(
    path.slice(1).flatMap((issuer, index) => {
      const signer = path[index];
      return signer === undefined ? [] : [{ signer, issuer, at }];
    }),
    (subject) => timestampLink(evidence, subject, horizon, proofs, services),
  );
  const worst =
    links.find(({ status }) => status === "revoked") ??
    links.find(({ status }) => status === "unknown") ??
    links.find(({ status }) => status === "notChecked") ??
    links[0];
  return worst === undefined
    ? {
        status: path.length === 0 ? "notChecked" : "good",
        report: { kind: "notChecked" },
        links,
      }
    : { status: worst.status, report: worst.report, links };
});
