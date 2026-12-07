import { LocalClient } from "@signature-kit/browser/client";
import { LocalError } from "@signature-kit/engine/rpc";
import type { LocalErrorCode, PdfSignatureVerification } from "@signature-kit/engine/rpc";
import { Effect, Redacted, Schema } from "effect";
import { captureDocsEvent } from "./analytics";

export const toolErrorMessages: Record<LocalErrorCode, string> = {
  staleHandle: "O documento não está mais disponível. Recarregue a página.",
  unknownHandle: "O documento não está mais disponível. Recarregue a página.",
  pdfInspectFailed: "Não foi possível ler a estrutura do PDF.",
  pdfComposeFailed: "Não foi possível compor o PDF.",
  pdfRenderFailed: "Não foi possível renderizar a página do PDF.",
  invalidPageIndex: "A página do PDF está fora do documento.",
  renderTooLarge: "A página do PDF é grande demais para renderizar.",
  canvasUnavailable: "Não foi possível desenhar a página no navegador.",
  invalidPkcs12: "O arquivo não é um certificado PKCS#12 válido (.pfx ou .p12).",
  wrongPassword: "Senha do certificado incorreta.",
  sessionClosed: "A sessão do certificado foi encerrada. Carregue o certificado de novo.",
  staleGeneration: "O certificado mudou. Carregue o certificado de novo.",
  protocolMismatch: "A versão do assinador não confere. Recarregue a página.",
  workerUnavailable:
    "Não foi possível iniciar a ferramenta. Recarregue a página e tente novamente.",
  operationUnavailable: "Esta operação não está disponível nesta página.",
  runtimeClosed: "A ferramenta foi encerrada. Recarregue a página.",
  digestFailed: "Não foi possível calcular o resumo do documento.",
  keyImportFailed: "Não foi possível importar a chave do certificado.",
  signFailed: "A assinatura falhou.",
  pdfReadFailed: "Não foi possível ler os dados de assinatura do PDF.",
  pdfPrepareFailed: "Não foi possível preparar o PDF para assinatura.",
  validationDataFailed: "Não foi possível anexar os dados de validação ao PDF.",
  documentTimestampFailed: "Não foi possível aplicar o carimbo do tempo ao documento.",
  fieldNotFound: "O PDF não tem assinatura digital ou o campo de assinatura não foi encontrado.",
  fieldAmbiguous: "O campo de assinatura do PDF é ambíguo.",
  fieldSigned: "O campo de assinatura já está assinado.",
  documentLocked: "O PDF está protegido contra novas assinaturas.",
  preparationUnknown: "A preparação da assinatura expirou. Tente novamente.",
  preparationStale: "O documento mudou depois da preparação. Tente novamente.",
  certificateExpired: "O certificado está expirado.",
  certificateNotYetValid: "O certificado ainda não está vigente.",
  signatureTooLarge: "A assinatura não coube no espaço reservado do PDF.",
  batchUnknown: "O lote não está mais disponível.",
  batchTransition: "O lote não aceita essa operação agora.",
  batchSelection: "A seleção não confere com os documentos do lote.",
  itemExceedsBudget: "Um dos documentos é grande demais para o lote.",
  batchBudgetFull: "O lote não tem espaço para todos os documentos.",
  batchResumeUnavailable: "O lote não pode ser retomado nesta página.",
  batchLocked: "O lote está em uso por outra aba.",
  batchStorageFailed: "Não foi possível ler o lote salvo no navegador.",
  batchStorageQuota: "O armazenamento do navegador está cheio.",
  batchStorageCorrupt: "O lote salvo no navegador está corrompido.",
  batchExecutionFailed: "O lote parou depois de uma falha inesperada.",
  batchResumeMismatch: "Os documentos não conferem com o lote salvo.",
  selfVerificationFailed: "O PDF assinado não passou na conferência interna.",
  placementNoMatch: "O texto de referência da assinatura não foi encontrado no PDF.",
  placementAmbiguous:
    "O texto de referência aparece mais de uma vez. Escolha qual ocorrência usar.",
  placementRectOutsidePage: "A posição da assinatura fica fora da página.",
  pdfOptimizeFailed: "Não foi possível otimizar o PDF.",
  pdfTransformFailed: "Não foi possível transformar as páginas do PDF.",
  pdfSplitFailed: "Não foi possível dividir o PDF.",
};

export const describeError = (error: LocalError): string => toolErrorMessages[error.code];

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
