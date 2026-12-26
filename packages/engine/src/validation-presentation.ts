import { Match, Schema } from "effect";
import { Locale } from "./locale.js";
import { StampTimeZone } from "./stamp-facts.js";
import { CERTIFICATE_HOLD } from "./validation/config.js";
import {
  ValidationCode,
  validationMessages,
  ValidationRect,
  ValidationSeverity,
  ValidationStatus,
} from "./validation/report.js";
import type {
  LegalLevel,
  RevisionEvent,
  SignatureValidation,
  ValidationReport,
  ValidationRevocation,
} from "./validation/report.js";

export const PresentationTone = Schema.Literals(["success", "warning", "danger", "neutral"]);
export type PresentationTone = (typeof PresentationTone)["Type"];

export const PresentationOptionsSchema = Schema.Struct({
  locale: Locale,
  timeZone: Schema.optional(StampTimeZone),
});
export type PresentationOptions = (typeof PresentationOptionsSchema)["Type"];

export const PresentedMessage = Schema.Struct({
  code: ValidationCode,
  severity: ValidationSeverity,
  text: Schema.String,
});
export type PresentedMessage = (typeof PresentedMessage)["Type"];

export const PresentedField = Schema.Struct({ label: Schema.String, value: Schema.String });
export type PresentedField = (typeof PresentedField)["Type"];

export const SignatureSummary = Schema.Struct({
  index: Schema.Int,
  status: ValidationStatus,
  tone: PresentationTone,
  statusLabel: Schema.String,
  headline: Schema.String,
  signer: Schema.String,
  document: Schema.optional(Schema.String),
  holderProfile: Schema.String,
  issuer: Schema.optional(Schema.String),
  signedAt: Schema.String,
  timeSource: Schema.String,
  legalLevel: Schema.optional(Schema.String),
  policy: Schema.optional(Schema.String),
  fields: Schema.Array(PresentedField),
  messages: Schema.Array(PresentedMessage),
  page: Schema.optional(Schema.Int),
});
export type SignatureSummary = (typeof SignatureSummary)["Type"];

export const DocumentSummary = Schema.Struct({
  status: ValidationStatus,
  tone: PresentationTone,
  statusLabel: Schema.String,
  headline: Schema.String,
  detail: Schema.String,
  signatureCount: Schema.Int,
  validatedAt: Schema.String,
  sha256: Schema.String,
  messages: Schema.Array(PresentedMessage),
});
export type DocumentSummary = (typeof DocumentSummary)["Type"];

export const TimelineEntry = Schema.Struct({
  revisionIndex: Schema.Int,
  title: Schema.String,
  detail: Schema.String,
  time: Schema.optional(Schema.String),
  signatureIndex: Schema.optional(Schema.Int),
  tone: PresentationTone,
});
export type TimelineEntry = (typeof TimelineEntry)["Type"];

export const SignatureHighlight = Schema.Struct({
  signatureIndex: Schema.Int,
  page: Schema.Int,
  rect: ValidationRect,
  tone: PresentationTone,
  label: Schema.String,
});
export type SignatureHighlight = (typeof SignatureHighlight)["Type"];

const copy = {
  "pt-BR": {
    status: {
      valid: "Válida",
      validWithWarnings: "Válida com ressalvas",
      invalid: "Inválida",
      indeterminate: "Indeterminada",
    },
    documentStatus: {
      valid: "Documento válido",
      validWithWarnings: "Documento válido com ressalvas",
      invalid: "Documento inválido",
      indeterminate: "Validação indeterminada",
    },
    unknownSigner: "Signatário não identificado",
    holder: { "e-cpf": "e-CPF", "e-cnpj": "e-CNPJ", other: "Certificado" },
    icp: "ICP-Brasil",
    notIcp: "fora da ICP-Brasil",
    untrusted: "emissor não confiável",
    legal: {
      simple: "Assinatura eletrônica simples",
      advanced: "Assinatura eletrônica avançada",
      qualified: "Assinatura eletrônica qualificada",
    },
    lawSuffix: " (Lei 14.063/2020)",
    source: {
      signatureTimestamp: "carimbo do tempo da assinatura",
      documentTimestamp: "carimbo do tempo do documento",
      claimed: "data declarada pelo signatário (sem carimbo do tempo)",
      none: "data não informada",
    },
    labels: {
      integrity: "Integridade",
      coverage: "Cobertura",
      chain: "Cadeia",
      revocation: "Revogação",
      timestamp: "Carimbo do tempo",
      changes: "Alterações depois",
      ltv: "Validação de longo prazo",
      algorithms: "Algoritmos",
      field: "Campo",
    },
    integrity: { intact: "íntegra", broken: "violada", unsupported: "formato não suportado" },
    coverage: {
      wholeDocument: "documento inteiro",
      earlierRevision: "revisão anterior (houve revisões depois)",
      invalid: "inválida",
    },
    revocation: {
      good: "não revogado",
      revoked: "revogado",
      onHold: "suspenso",
      unknown: "situação desconhecida",
      notChecked: "não verificada",
      failed: "dados inválidos",
    },
    origin: { embedded: "dados embutidos", fetched: "consulta online" },
    changes: { none: "nenhuma", permitted: "apenas permitidas", forbidden: "não permitidas" },
    ltvYes: "autossuficiente",
    ltvNo: "depende de consulta online",
    trusted: "confiável até",
    untrustedChain: "não confiável",
    weak: "fraco",
    ok: "adequados",
    algorithmsUnknown: "Não foi possível identificar os algoritmos",
    unsupportedAlgorithm: "algoritmo não suportado",
    noTimestamp: "ausente",
    timestamp: {
      valid: "válido",
      invalid: "inválido",
      untrusted: "não confiável",
      indeterminate: "não confirmado",
      timestampRevocationNotChecked: "revogação da autoridade não confirmada",
      timestampChainSearchLimitReached: "busca pela cadeia da autoridade interrompida no limite",
      timestampOrderContradictory: "data em conflito com outro carimbo",
    },
    noSignatures: "Nenhuma assinatura encontrada.",
    encrypted: "Desbloqueie o PDF com a senha para conferir as assinaturas.",
    signatures: (count: number) =>
      count === 1 ? "1 assinatura analisada." : `${count} assinaturas analisadas.`,
    event: {
      original: "Documento original",
      signature: "Assinatura",
      documentTimestamp: "Carimbo do tempo do documento",
      validationData: "Dados de validação (LTV)",
      rubric: "Rubricas",
      formFill: "Preenchimento de formulário",
      fieldAppearance: "Aparência de campo alterada sem mudança de valor",
      annotation: "Anotações",
      fields: "Campos de assinatura",
      pageContent: "Conteúdo de página alterado",
      unknown: "Alterações não classificadas",
    },
    revision: (index: number) => `Revisão ${index}`,
    signedBy: (name: string) => `Assinado por ${name}`,
    forbidden: "contém alterações não permitidas",
  },
  "en-US": {
    status: {
      valid: "Valid",
      validWithWarnings: "Valid with warnings",
      invalid: "Invalid",
      indeterminate: "Indeterminate",
    },
    documentStatus: {
      valid: "Valid document",
      validWithWarnings: "Valid document with warnings",
      invalid: "Invalid document",
      indeterminate: "Indeterminate validation",
    },
    unknownSigner: "Unidentified signer",
    holder: { "e-cpf": "e-CPF", "e-cnpj": "e-CNPJ", other: "Certificate" },
    icp: "ICP-Brasil",
    notIcp: "outside ICP-Brasil",
    untrusted: "untrusted issuer",
    legal: {
      simple: "Simple electronic signature",
      advanced: "Advanced electronic signature",
      qualified: "Qualified electronic signature",
    },
    lawSuffix: " (Law 14.063/2020)",
    source: {
      signatureTimestamp: "signature timestamp",
      documentTimestamp: "document timestamp",
      claimed: "time claimed by the signer (no timestamp)",
      none: "time not given",
    },
    labels: {
      integrity: "Integrity",
      coverage: "Coverage",
      chain: "Chain",
      revocation: "Revocation",
      timestamp: "Timestamp",
      changes: "Later changes",
      ltv: "Long-term validation",
      algorithms: "Algorithms",
      field: "Field",
    },
    integrity: { intact: "intact", broken: "broken", unsupported: "unsupported format" },
    coverage: {
      wholeDocument: "whole document",
      earlierRevision: "earlier revision (later revisions exist)",
      invalid: "invalid",
    },
    revocation: {
      good: "not revoked",
      revoked: "revoked",
      onHold: "on hold",
      unknown: "unknown status",
      notChecked: "not checked",
      failed: "invalid data",
    },
    origin: { embedded: "embedded data", fetched: "online lookup" },
    changes: { none: "none", permitted: "permitted only", forbidden: "not permitted" },
    ltvYes: "self-contained",
    ltvNo: "needs an online lookup",
    trusted: "trusted up to",
    untrustedChain: "untrusted",
    weak: "weak",
    ok: "adequate",
    algorithmsUnknown: "The algorithms could not be identified",
    unsupportedAlgorithm: "unsupported algorithm",
    noTimestamp: "absent",
    timestamp: {
      valid: "valid",
      invalid: "invalid",
      untrusted: "untrusted",
      indeterminate: "not confirmed",
      timestampRevocationNotChecked: "authority revocation not confirmed",
      timestampChainSearchLimitReached: "authority chain search stopped at its limit",
      timestampOrderContradictory: "time conflicts with another timestamp",
    },
    noSignatures: "No signature found.",
    encrypted: "Unlock the PDF with its password to check the signatures.",
    signatures: (count: number) =>
      count === 1 ? "1 signature checked." : `${count} signatures checked.`,
    event: {
      original: "Original document",
      signature: "Signature",
      documentTimestamp: "Document timestamp",
      validationData: "Validation data (LTV)",
      rubric: "Initials",
      formFill: "Form filling",
      fieldAppearance: "Field appearance changed without a value change",
      annotation: "Annotations",
      fields: "Signature fields",
      pageContent: "Page content changed",
      unknown: "Unclassified changes",
    },
    revision: (index: number) => `Revision ${index}`,
    signedBy: (name: string) => `Signed by ${name}`,
    forbidden: "contains changes that are not permitted",
  },
};

export const statusTone = (status: ValidationReport["verdict"]["status"]): PresentationTone =>
  Match.value(status).pipe(
    Match.withReturnType<PresentationTone>(),
    Match.when("valid", () => "success"),
    Match.when("validWithWarnings", () => "warning"),
    Match.when("invalid", () => "danger"),
    Match.when("indeterminate", () => "neutral"),
    Match.exhaustive,
  );

export const validationMessage = (code: ValidationCode, locale: Locale): string =>
  validationMessages[locale][code];

const formatTime = (date: Date, { locale, timeZone }: PresentationOptions) =>
  new Intl.DateTimeFormat(locale, {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    timeZone: timeZone ?? (locale === "pt-BR" ? "America/Sao_Paulo" : "UTC"),
    timeZoneName: "short",
  }).format(date);

const severityOrder = { error: 0, indeterminate: 1, warning: 2, info: 3 };

const messages = (issues: SignatureValidation["issues"], locale: Locale): PresentedMessage[] =>
  [...issues]
    .sort((a, b) => severityOrder[a.severity] - severityOrder[b.severity])
    .map(({ code, severity }) => ({ code, severity, text: validationMessages[locale][code] }));

const revocationText = (revocation: ValidationRevocation, locale: Locale) => {
  const text = copy[locale];
  const base =
    revocation.status === "revoked" && revocation.reasonCode === CERTIFICATE_HOLD
      ? text.revocation.onHold
      : text.revocation[revocation.status];
  const source =
    revocation.source === undefined
      ? ""
      : ` · ${revocation.source.toUpperCase()}${revocation.origin === undefined ? "" : ` (${text.origin[revocation.origin]})`}`;
  return `${base}${source}`;
};

const UnconfirmedTimestampCode = Schema.Literals([
  "timestampOrderContradictory",
  "timestampChainSearchLimitReached",
  "timestampRevocationNotChecked",
]);

const timestampLabel = (
  issues: SignatureValidation["issues"],
  status: NonNullable<SignatureValidation["time"]["signatureTimestamp"]>["status"],
) =>
  status === "indeterminate"
    ? (UnconfirmedTimestampCode.literals.find((code) =>
        issues.some((issue) => issue.code === code),
      ) ?? status)
    : status;

const digestName = (digest: string) => {
  const bits = /^sha-?(\d+)$/iu.exec(digest)?.[1];
  return bits === undefined ? digest.toUpperCase() : `SHA-${bits}`;
};

const signatureName = (algorithms: SignatureValidation["algorithms"], locale: Locale) =>
  Match.value(algorithms.signature).pipe(
    Match.when("rsaPkcs1", () => "RSA PKCS#1 v1.5"),
    Match.when("rsaPss", () => "RSA-PSS"),
    Match.when("ecdsa", () =>
      algorithms.curve === undefined ? "ECDSA" : `ECDSA ${algorithms.curve}`,
    ),
    Match.when("unsupported", () => copy[locale].unsupportedAlgorithm),
    Match.orElse((other) => other),
  );

const algorithmText = (signature: SignatureValidation, locale: Locale) => {
  const text = copy[locale];
  const { algorithms } = signature;
  const identified =
    (algorithms.digest !== undefined || algorithms.signature !== undefined) &&
    !signature.issues.some(({ code }) => code === "signatureDataMalformed");
  if (!identified) return text.algorithmsUnknown;
  return [
    algorithms.digest === undefined ? undefined : digestName(algorithms.digest),
    signatureName(algorithms, locale),
    algorithms.keyBits === undefined ? undefined : `${algorithms.keyBits} bits`,
    algorithms.weak ? text.weak : text.ok,
  ]
    .filter((part) => part !== undefined)
    .join(" · ");
};

const generatedFieldName = /^signature-/u;

const legalText = (level: LegalLevel, locale: Locale) =>
  `${copy[locale].legal[level]}${copy[locale].lawSuffix}`;

export const summarizeSignature = (
  signature: SignatureValidation,
  options: PresentationOptions,
): SignatureSummary => {
  const text = copy[options.locale];
  const { signer, time, verdict } = signature;
  const name =
    signature.kind === "documentTimestamp"
      ? text.event.documentTimestamp
      : (signer?.name ?? text.unknownSigner);
  const holder = signer === undefined ? text.holder.other : text.holder[signer.holderKind];
  const scope =
    signature.trust.status === "untrusted"
      ? text.untrusted
      : signature.trust.anchorKind === "icpBrasil"
        ? text.icp
        : text.notIcp;
  const holderProfile = [holder, signer?.icpBrasilType, scope]
    .filter((part) => part !== undefined && part !== "other")
    .join(" · ");
  const issuer = signature.chain[1]?.commonName ?? undefined;
  const sourceLabel =
    time.source === "signatureTimestamp"
      ? text.source.signatureTimestamp
      : time.source === "documentTimestamp"
        ? text.source.documentTimestamp
        : time.claimed !== undefined
          ? text.source.claimed
          : text.source.none;
  const shownTime = time.source === "validationTime" ? time.claimed : time.bestSignatureTime;
  const root = signature.chain.at(-1);
  const fields: PresentedField[] = [
    { label: text.labels.integrity, value: text.integrity[signature.integrity.status] },
    { label: text.labels.coverage, value: text.coverage[signature.coverage.kind] },
    {
      label: text.labels.chain,
      value:
        signature.trust.status === "trusted"
          ? `${text.trusted} ${root?.commonName ?? signature.trust.anchor ?? ""}`.trim()
          : text.untrustedChain,
    },
    { label: text.labels.revocation, value: revocationText(signature.revocation, options.locale) },
    {
      label: text.labels.timestamp,
      value:
        time.signatureTimestamp === undefined
          ? text.noTimestamp
          : text.timestamp[timestampLabel(signature.issues, time.signatureTimestamp.status)],
    },
    { label: text.labels.changes, value: text.changes[signature.modifications.status] },
    {
      label: text.labels.ltv,
      value: `${signature.ltv.level ?? "—"} · ${signature.ltv.selfContained ? text.ltvYes : text.ltvNo}`,
    },
    { label: text.labels.algorithms, value: algorithmText(signature, options.locale) },
    ...(signature.fieldName === undefined || generatedFieldName.test(signature.fieldName)
      ? []
      : [{ label: text.labels.field, value: signature.fieldName }]),
  ];
  const policy =
    signature.policy === undefined
      ? undefined
      : signature.policy.kind === undefined
        ? signature.policy.oid
        : `${signature.policy.family ?? ""} ${signature.policy.kind} v${signature.policy.version ?? "?"}`.trim();
  return {
    index: signature.index,
    status: verdict.status,
    tone: statusTone(verdict.status),
    statusLabel: text.status[verdict.status],
    headline: validationMessages[options.locale][verdict.reason],
    signer: name,
    ...(signer?.document === undefined
      ? {}
      : { document: `${signer.document.kind.toUpperCase()} ${signer.document.masked}` }),
    holderProfile,
    ...(issuer === undefined || issuer === null ? {} : { issuer }),
    signedAt: shownTime === undefined ? text.source.none : formatTime(shownTime, options),
    timeSource: sourceLabel,
    ...(signature.legalLevel === undefined
      ? {}
      : { legalLevel: legalText(signature.legalLevel, options.locale) }),
    ...(policy === undefined ? {} : { policy }),
    fields,
    messages: messages(signature.issues, options.locale),
    ...(signature.widget === undefined ? {} : { page: signature.widget.page }),
  };
};

export const summarizeReport = (
  report: ValidationReport,
  options: PresentationOptions,
): DocumentSummary => {
  const text = copy[options.locale];
  const signed = report.signatures.filter(({ kind }) => kind === "signature").length;
  return {
    status: report.verdict.status,
    tone: statusTone(report.verdict.status),
    statusLabel: text.documentStatus[report.verdict.status],
    headline: validationMessages[options.locale][report.verdict.reason],
    detail: report.issues.some(({ code }) => code === "encryptedDocument")
      ? text.encrypted
      : signed === 0
        ? text.noSignatures
        : text.signatures(signed),
    signatureCount: signed,
    validatedAt: formatTime(report.validatedAt, options),
    sha256: report.document.sha256,
    messages: messages(report.issues, options.locale),
  };
};

const eventText = (
  event: RevisionEvent,
  report: ValidationReport,
  options: PresentationOptions,
) => {
  const text = copy[options.locale];
  const signature =
    event.signatureIndex === undefined
      ? undefined
      : report.signatures.find(({ index }) => index === event.signatureIndex);
  if (event.kind === "signature" && signature !== undefined) {
    return text.signedBy(signature.signer?.name ?? text.unknownSigner);
  }
  return event.count > 1 && event.kind !== "original"
    ? `${text.event[event.kind]} (${event.count})`
    : text.event[event.kind];
};

export const revisionTimeline = (
  report: ValidationReport,
  options: PresentationOptions,
): TimelineEntry[] => {
  const text = copy[options.locale];
  return report.revisions.map((revision) => {
    const signatureEvent = revision.events.find(
      ({ kind }) => kind === "signature" || kind === "documentTimestamp",
    );
    const signature =
      signatureEvent?.signatureIndex === undefined
        ? undefined
        : report.signatures.find(({ index }) => index === signatureEvent.signatureIndex);
    const time =
      signature === undefined
        ? undefined
        : signature.time.source === "validationTime"
          ? signature.time.claimed
          : signature.time.bestSignatureTime;
    const details = revision.events.map((event) => eventText(event, report, options));
    return {
      revisionIndex: revision.index,
      title: text.revision(revision.index),
      detail: [...details, ...(revision.permitted ? [] : [text.forbidden])].join(" · "),
      ...(time === undefined ? {} : { time: formatTime(time, options) }),
      ...(signature === undefined ? {} : { signatureIndex: signature.index }),
      tone: !revision.permitted
        ? "danger"
        : signature === undefined
          ? "neutral"
          : statusTone(signature.verdict.status),
    };
  });
};

export const signatureHighlights = (
  report: ValidationReport,
  options: PresentationOptions,
): SignatureHighlight[] =>
  report.signatures.flatMap((signature) =>
    signature.widget === undefined
      ? []
      : [
          {
            signatureIndex: signature.index,
            page: signature.widget.page,
            rect: signature.widget.rect,
            tone: statusTone(signature.verdict.status),
            label: `${signature.signer?.name ?? copy[options.locale].unknownSigner} · ${copy[options.locale].status[signature.verdict.status]}`,
          },
        ],
  );
