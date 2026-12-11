import type { LocalClient } from "@signature-kit/browser/client";
import { LocalError, localErrorMessages } from "@signature-kit/engine/rpc";
import { pdfCoreErrorMessages } from "@signature-kit/engine/wasm/config";
import type { PdfCoreError } from "@signature-kit/engine/wasm/config";
import { Effect, Redacted, Schema } from "effect";
import { captureDocsEvent } from "./analytics";

export const describeError = (error: LocalError): string => localErrorMessages["pt-BR"][error.code];

export const describePdfCoreError = (error: PdfCoreError): string =>
  pdfCoreErrorMessages["pt-BR"][error.code];

export const unexpectedMessage =
  "Algo deu errado ao processar o arquivo. Recarregue a página e tente de novo.";

export const fileBytes = (file: File) =>
  Effect.tryPromise({
    try: async () => new Uint8Array(await file.arrayBuffer()),
    catch: () => new LocalError({ code: "pdfReadFailed" }),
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

export const readCertificateFile = (
  client: LocalClient["Service"],
  file: File,
  password: Redacted.Redacted<string>,
) =>
  Effect.gen(function* () {
    const bytes = yield* fileBytes(file);
    const profile = yield* Effect.acquireUseRelease(
      client.openA1({
        pfx: Redacted.make(bytes),
        password,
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
