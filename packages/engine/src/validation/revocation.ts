import { Effect, Result } from "effect";
import type { Signature } from "effect/crypto";
import type { PdfCoreError } from "../wasm/config.js";
import { verifySignatureCheck } from "../wasm/codecs.js";
import type { CodecsService, RevocationVerdictReport, SignatureCheck } from "../wasm/codecs.js";
import { RevocationError } from "./config.js";
import type { RevocationReason, RevocationReport, RevocationVerdict } from "./config.js";

export type RevocationEvidence = {
  readonly ocsp: ReadonlyArray<Uint8Array>;
  readonly crls: ReadonlyArray<Uint8Array>;
};

export type RevocationServices = {
  readonly codecs: CodecsService;
  readonly signature: Signature.Signature["Service"];
};

type Subject = {
  readonly signer: Uint8Array;
  readonly issuer: Uint8Array;
  readonly at: Date;
};

const settle = (verdict: RevocationVerdictReport) =>
  verdict.status === "malformed"
    ? Effect.fail(new RevocationError({ code: "malformedEvidence" }))
    : Effect.succeed<typeof RevocationVerdict.Type>(
        verdict.status === "revoked"
          ? {
              status: "revoked",
              at: verdict.at,
              ...(verdict.reason === undefined ? {} : { reason: verdict.reason }),
            }
          : { status: verdict.status },
      );

const checkSignature = (signature: Signature.Signature["Service"], check: SignatureCheck) =>
  verifySignatureCheck(signature, check).pipe(
    Effect.catchTag("CryptoError", () => Effect.succeed("unverifiable" as const)),
  );

const verifyOcsp = Effect.fn(function* (
  { codecs, signature }: RevocationServices,
  evidence: Uint8Array,
  subject: Subject,
) {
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
    if (signed === true) return yield* settle(report.verdict);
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
) {
  const report = yield* codecs.crl({ evidence, ...subject });
  const signed = yield* checkSignature(signature, report.check);
  if (signed !== true) {
    return yield* new RevocationError({
      code: signed === false ? "invalidSignature" : "unverifiableSignature",
    });
  }
  return yield* settle(report.verdict);
});

const evaluateSubject = Effect.fn(function* (
  evidence: RevocationEvidence,
  subject: Subject,
  services: RevocationServices,
): Effect.fn.Return<RevocationReport, PdfCoreError> {
  const { ocsp, crls } = evidence;
  const reasons = new Set<typeof RevocationReason.Type>();
  const verified: Array<Extract<RevocationReport, { kind: "verified" }>> = [];
  for (const [source, entries, verify] of [
    ["ocsp", ocsp, verifyOcsp],
    ["crl", crls, verifyCrl],
  ] satisfies ReadonlyArray<
    readonly ["ocsp" | "crl", ReadonlyArray<Uint8Array>, typeof verifyOcsp]
  >) {
    for (const entry of entries) {
      const verdict = yield* Effect.result(verify(services, entry, subject));
      if (Result.isFailure(verdict)) {
        if (verdict.failure._tag === "PdfCoreError") return yield* verdict.failure;
        reasons.add(verdict.failure.code);
      } else {
        const result = verdict.success;
        if (result.status === "revoked") return { kind: "verified", source, result };
        verified.push({ kind: "verified", source, result });
      }
    }
  }
  return (
    verified.find((report) => report.result.status === "good") ??
    verified[0] ?? {
      kind: "embeddedEvidence",
      ocspCount: ocsp.length,
      crlCount: crls.length,
      reasons: [...reasons],
    }
  );
});

export const evaluateRevocation = Effect.fn(function* (
  evidence: RevocationEvidence,
  path: ReadonlyArray<Uint8Array>,
  at: Date,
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
    const report = yield* evaluateSubject(evidence, { signer, issuer, at }, services);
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
