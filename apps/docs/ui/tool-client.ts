import { LocalClient } from "@signature-kit/browser/client";
import { LocalError, localErrorMessages } from "@signature-kit/engine/rpc";
import type { PdfSignatureVerification } from "@signature-kit/engine/rpc";
import { Effect, Redacted, Schema } from "effect";
import { captureDocsEvent } from "./analytics";

export const describeError = (error: LocalError): string => localErrorMessages["pt-BR"][error.code];

export const unexpectedMessage =
  "Algo deu errado ao processar o arquivo. Recarregue a página e tente de novo.";

export const fileBytes = (file: File) =>
  Effect.tryPromise({
    try: async () => new Uint8Array(await file.arrayBuffer()),
    catch: () => new LocalError({ code: "pdfReadFailed" }),
  });

export const PdfSignatureReport = Schema.Struct({
  index: Schema.Int,
  intact: Schema.Boolean,
  coverage: Schema.Boolean,
  coversFileEnd: Schema.Boolean,
  signer: Schema.NullOr(Schema.String),
  cpf: Schema.NullOr(Schema.String),
  cnpj: Schema.NullOr(Schema.String),
  issuer: Schema.NullOr(Schema.String),
  validFrom: Schema.NullOr(Schema.Finite),
  validTo: Schema.NullOr(Schema.Finite),
  declaredAt: Schema.NullOr(Schema.Finite),
  format: Schema.NullOr(Schema.String),
});
export type PdfSignatureReport = typeof PdfSignatureReport.Type;

const signatureRow = (signature: PdfSignatureVerification, index: number): PdfSignatureReport => ({
  index,
  intact: signature.integrity === "valid",
  coverage: signature.coverage.kind === "wholeFile",
  coversFileEnd: signature.coverage.kind === "wholeFile",
  signer: signature.signer?.commonName ?? null,
  cpf: signature.signer?.brazilian.cpf ?? null,
  cnpj: signature.signer?.brazilian.cnpj ?? null,
  issuer: null,
  validFrom: null,
  validTo: null,
  declaredAt: signature.claimedSigningTime?.getTime() ?? null,
  format: signature.ltvLevel ?? null,
});

export const verifyPdfFile = (file: File) =>
  Effect.gen(function* () {
    const client = yield* LocalClient;
    const bytes = yield* fileBytes(file);
    const rows = yield* Effect.acquireUseRelease(
      client.openDocument(bytes),
      (revision) => client.verifyPdf(revision),
      (revision) => client.releaseDocument(revision.handle).pipe(Effect.ignore),
    ).pipe(Effect.map((report) => report.signatures.map(signatureRow)));
    if (rows.length === 0) return yield* new LocalError({ code: "fieldNotFound" });
    captureDocsEvent("tool_finished", { tool: "verify", ok: true, signature_count: rows.length });
    return rows;
  });

export const CertificateReport = Schema.Struct({
  holder: Schema.String,
  holderKind: Schema.Literals(["e-cpf", "e-cnpj", "other"]),
  cpf: Schema.NullOr(Schema.String),
  cnpj: Schema.NullOr(Schema.String),
  organization: Schema.NullOr(Schema.String),
  issuer: Schema.String,
  issuerOrganization: Schema.NullOr(Schema.String),
  serialNumber: Schema.String,
  fingerprint: Schema.String,
  validFrom: Schema.Finite,
  validTo: Schema.Finite,
  status: Schema.Literals(["notYetValid", "valid", "expired"]),
  daysUntilExpiry: Schema.Int,
  elapsed: Schema.Finite,
  chainLength: Schema.Int,
});
export type CertificateReport = typeof CertificateReport.Type;

const dayMillis = 24 * 60 * 60 * 1000;

export const readCertificateFile = (file: File, password: string) =>
  Effect.gen(function* () {
    const client = yield* LocalClient;
    const bytes = yield* fileBytes(file);
    const profile = yield* Effect.acquireUseRelease(
      client.openA1({
        pfx: Redacted.make(bytes),
        password: Redacted.make(password),
      }),
      (session) => Effect.succeed(session.profile),
      () => client.closeA1().pipe(Effect.ignore),
    );
    const now = Date.now();
    const validFrom = profile.notBefore.getTime();
    const validTo = profile.notAfter.getTime();
    const status = now < validFrom ? "notYetValid" : now > validTo ? "expired" : "valid";
    const report: CertificateReport = {
      holder: profile.subjectName,
      holderKind: profile.holderKind,
      cpf: null,
      cnpj: null,
      organization: null,
      issuer: profile.issuerName,
      issuerOrganization: null,
      serialNumber: "",
      fingerprint: profile.fingerprintSha256,
      validFrom,
      validTo,
      status,
      daysUntilExpiry: Math.max(0, Math.ceil((validTo - now) / dayMillis)),
      elapsed: Math.max(0, Math.min(1, (now - validFrom) / Math.max(1, validTo - validFrom))),
      chainLength: 0,
    };
    captureDocsEvent("tool_finished", { tool: "certificate", ok: true });
    return report;
  });
