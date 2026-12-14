import { Effect, Schema } from "effect";
import type { Style } from "./compose.js";
import { component, composeView } from "./pdf-ui.js";
import { StampTimeZone } from "./stamp-facts.js";
import type { H } from "./pdf-ui.js";
import {
  revisionTimeline,
  summarizeReport,
  summarizeSignature,
} from "./validation-presentation.js";
import type {
  PresentationTone,
  PresentedMessage,
  SignatureSummary,
} from "./validation-presentation.js";
import { ValidationError, ValidationLocale, ValidationReport } from "./validation/report.js";
import { VerificationUrlSchema, verificationLinkUrl } from "./verification-link.js";

export const ValidationReportPdfOptionsSchema = Schema.Struct({
  locale: ValidationLocale,
  timeZone: Schema.optional(StampTimeZone),
  documentName: Schema.optional(Schema.String.check(Schema.isMaxLength(240))),
  verificationUrl: Schema.optional(VerificationUrlSchema),
  issuer: Schema.optional(Schema.String.check(Schema.isMaxLength(120))),
});
export type ValidationReportPdfOptions = (typeof ValidationReportPdfOptionsSchema)["Type"];

const Props = Schema.Struct({
  report: ValidationReport,
  options: ValidationReportPdfOptionsSchema,
  code: Schema.String,
});

const tones = {
  success: { color: "#0f5e3a", background: "#e3f4ea", border: "#9fd3b4" },
  warning: { color: "#7a410c", background: "#fff0d5", border: "#f0c987" },
  danger: { color: "#9c252c", background: "#fae7e7", border: "#e9a9ac" },
  neutral: { color: "#3d4650", background: "#eef0f2", border: "#c9ced4" },
} satisfies Record<PresentationTone, { color: string; background: string; border: string }>;

const severityTone = {
  error: "danger",
  indeterminate: "warning",
  warning: "warning",
  info: "neutral",
} satisfies Record<PresentedMessage["severity"], PresentationTone>;

const copy = {
  "pt-BR": {
    eyebrow: "RELATÓRIO DE VALIDAÇÃO DE ASSINATURAS",
    document: "DOCUMENTO VALIDADO",
    unnamed: "Documento sem nome",
    sha: "SHA-256",
    size: "Tamanho",
    revisions: "Revisões",
    validatedAt: "Validado em",
    mode: "Modo",
    trust: "Lista de confiança",
    modes: {
      offline: "offline (somente dados do PDF)",
      online: "online (OCSP/LCR consultados)",
      onlineIdle: "online (nenhuma consulta OCSP/LCR realizada)",
    },
    signatures: "Assinaturas",
    signature: (index: number) => `ASSINATURA ${String(index + 1).padStart(2, "0")}`,
    signedAt: "Assinado em",
    legal: "Lei 14.063",
    policy: "Política",
    chain: "Cadeia de certificação",
    findings: "Constatações",
    timeline: "Linha do tempo do documento",
    none: "Nenhuma assinatura encontrada neste documento.",
    scan: "Escaneie para verificar",
    hash: "Escaneie para obter o hash",
    severity: {
      error: "Erro",
      warning: "Aviso",
      indeterminate: "Indeterminado",
      info: "Informação",
    },
    footer: "Relatório gerado pelo SignatureKit",
    note: "Este relatório descreve a validação feita no momento indicado, com a lista de confiança indicada. Ele não substitui o documento assinado.",
    bytes: (count: number) => `${new Intl.NumberFormat("pt-BR").format(count)} bytes`,
    page: "Página",
    of: "de",
  },
  "en-US": {
    eyebrow: "SIGNATURE VALIDATION REPORT",
    document: "VALIDATED DOCUMENT",
    unnamed: "Unnamed document",
    sha: "SHA-256",
    size: "Size",
    revisions: "Revisions",
    validatedAt: "Validated at",
    mode: "Mode",
    trust: "Trust list",
    modes: {
      offline: "offline (PDF data only)",
      online: "online (OCSP/CRL looked up)",
      onlineIdle: "online (no OCSP/CRL lookup performed)",
    },
    signatures: "Signatures",
    signature: (index: number) => `SIGNATURE ${String(index + 1).padStart(2, "0")}`,
    signedAt: "Signed at",
    legal: "Law 14.063",
    policy: "Policy",
    chain: "Certification chain",
    findings: "Findings",
    timeline: "Document timeline",
    none: "No signature was found in this document.",
    scan: "Scan to verify",
    hash: "Scan for the hash",
    severity: { error: "Error", warning: "Warning", indeterminate: "Indeterminate", info: "Info" },
    footer: "Report produced by SignatureKit",
    note: "This report describes the validation made at the time shown, with the trust list shown. It does not replace the signed document.",
    bytes: (count: number) => `${new Intl.NumberFormat("en-US").format(count)} bytes`,
    page: "Page",
    of: "of",
  },
};

const caption = {
  fontSize: 7.2,
  fontWeight: 700,
  letterSpacing: 0.9,
  color: "muted",
} satisfies Style;

const pill = <M>(h: H<M>, label: string, tone: PresentationTone) =>
  h.text
    .style({
      fontSize: 8,
      fontWeight: 700,
      color: tones[tone].color,
      background: tones[tone].background,
      borderRadius: 3,
      padding: [2, 6, 2, 6],
    })
    .children(label);

const pair = <M>(h: H<M>, label: string, value: string, style: Style = {}) =>
  h.view
    .style({ gap: 1, basis: 1, grow: 1, ...style })
    .children(
      h.text.style(caption).children(label.toUpperCase()),
      h.text.style({ fontSize: 9, color: "ink" }).children(value),
    );

const messageList = <M>(
  h: H<M>,
  messages: ReadonlyArray<PresentedMessage>,
  labels: (typeof copy)["pt-BR"]["severity"],
) =>
  h.view
    .style({ gap: 4 })
    .children(
      ...messages.map(({ severity, text }) =>
        h.row
          .style({ gap: 8, align: "start", keepTogether: true })
          .children(
            h.view
              .style({ width: 78, shrink: 0 })
              .children(pill(h, labels[severity], severityTone[severity])),
            h.text.style({ fontSize: 8.6, color: "ink", grow: 1, basis: 1 }).children(text),
          ),
      ),
    );

const signatureCard = <M>(
  h: H<M>,
  summary: SignatureSummary,
  chain: ReadonlyArray<string>,
  text: (typeof copy)["pt-BR"],
) => {
  const rows = Array.from({ length: Math.ceil(summary.fields.length / 3) }, (_, index) =>
    summary.fields.slice(index * 3, index * 3 + 3),
  );
  return h.view.style({ gap: 9 }).children(
    h.view
      .style({
        borderWidth: 0.7,
        borderColor: tones[summary.tone].border,
        borderRadius: 6,
        padding: 12,
        gap: 9,
        keepTogether: true,
      })
      .children(
        h.row
          .style({ gap: 10, align: "start" })
          .children(
            h.view
              .style({ grow: 1, basis: 1, gap: 2 })
              .children(
                h.text.style(caption).children(text.signature(summary.index)),
                h.text
                  .style({ fontSize: 12.5, fontWeight: 700, color: "ink" })
                  .children(summary.signer),
                h.text
                  .style({ fontSize: 8.6, color: "muted" })
                  .children(
                    [summary.document, summary.holderProfile, summary.issuer]
                      .filter((part) => part !== undefined)
                      .join("  ·  "),
                  ),
              ),
            pill(h, summary.statusLabel, summary.tone),
          ),
        h.text
          .style({ fontSize: 9.4, fontWeight: 600, color: tones[summary.tone].color })
          .children(summary.headline),
        h.row
          .style({ gap: 12 })
          .children(
            pair(h, text.signedAt, `${summary.signedAt} — ${summary.timeSource}`, { grow: 2 }),
            summary.legalLevel === undefined ? undefined : pair(h, text.legal, summary.legalLevel),
            summary.policy === undefined ? undefined : pair(h, text.policy, summary.policy),
          ),
        h.view
          .style({ borderTopWidth: 0.5, borderColor: "line", padding: [8, 0, 0, 0], gap: 7 })
          .children(
            ...rows.map((row) =>
              h.row
                .style({ gap: 12 })
                .children(
                  ...row.map((field) => pair(h, field.label, field.value)),
                  ...Array.from({ length: 3 - row.length }, () =>
                    h.view.style({ basis: 1, grow: 1 }),
                  ),
                ),
            ),
          ),
      ),
    chain.length === 0
      ? undefined
      : h.view
          .style({ gap: 2 })
          .children(
            h.text.style({ ...caption, keepWithNext: true }).children(text.chain.toUpperCase()),
            ...chain.map((entry, depth) =>
              h.text
                .style({ fontSize: 8.2, color: "ink", margin: [0, 0, 0, Math.min(depth, 5) * 8] })
                .children(`${depth === 0 ? "" : "↳ "}${entry}`),
            ),
          ),
    summary.messages.length === 0
      ? undefined
      : h.view
          .style({ gap: 4 })
          .children(
            h.text.style({ ...caption, keepWithNext: true }).children(text.findings.toUpperCase()),
            messageList(h, summary.messages, text.severity),
          ),
  );
};

const reportMode = (report: ValidationReport) =>
  report.mode === "offline"
    ? "offline"
    : report.signatures.some(
          ({ revocation, issues }) =>
            revocation.origin === "fetched" ||
            issues.some(({ code }) => code === "revocationFetchFailed"),
        )
      ? "online"
      : "onlineIdle";

const ValidationReportView = component({
  name: "ValidationReport",
  props: Props,
  model: Schema.Struct({}),
  message: Schema.Never,
}).make({
  init: () => ({}),
  update: ($) => $.model,
  view: (h) => {
    const { report, options, code } = h.props;
    const text = copy[options.locale];
    const presentation = {
      locale: options.locale,
      ...(options.timeZone === undefined ? {} : { timeZone: options.timeZone }),
    };
    const document = summarizeReport(report, presentation);
    const timeline = revisionTimeline(report, presentation);
    return h.document(
      h.page
        .size("A4")
        .margins([48, 48, 54, 48])
        .children(
          h.footer(
            h.view
              .style({ gap: 4, margin: [12, 0, 0, 0] })
              .children(
                h.text.style({ fontSize: 6.8, color: "muted" }).children(text.note),
                h.row
                  .style({ borderTopWidth: 0.5, borderColor: "line", padding: [5, 0, 0, 0] })
                  .children(
                    h.text
                      .style({ fontSize: 7.2, color: "muted", grow: 1 })
                      .children(
                        options.issuer === undefined
                          ? text.footer
                          : `${options.issuer} · ${text.footer}`,
                      ),
                    h.text
                      .style({ fontSize: 7.2, color: "muted", textAlign: "right" })
                      .children(`${text.page} `, h.pageNumber, ` ${text.of} `, h.totalPages),
                  ),
              ),
          ),
          h.view.style({ gap: 14 }).children(
            h.row.style({ gap: 16, align: "start" }).children(
              h.view.style({ grow: 1, basis: 1, gap: 6 }).children(
                h.text.style({ ...caption, color: "accent" }).children(text.eyebrow),
                h.view
                  .style({
                    background: tones[document.tone].background,
                    borderRadius: 6,
                    padding: 14,
                    gap: 4,
                  })
                  .children(
                    h.text
                      .style({ fontSize: 20, fontWeight: 700, color: tones[document.tone].color })
                      .children(document.statusLabel),
                    h.text.style({ fontSize: 10, color: "ink" }).children(document.headline),
                    h.text.style({ fontSize: 8.6, color: "muted" }).children(document.detail),
                  ),
              ),
              h.view
                .style({ width: 92, gap: 4, align: "center", shrink: 0 })
                .children(
                  h.code
                    .symbology("qr")
                    .data(code)
                    .errorCorrection("M")
                    .style({ width: 86, height: 86 }),
                  h.text
                    .style({ fontSize: 6.8, color: "muted", textAlign: "center" })
                    .children(options.verificationUrl === undefined ? text.hash : text.scan),
                ),
            ),
            h.view
              .style({
                borderWidth: 0.6,
                borderColor: "line",
                borderRadius: 6,
                padding: 12,
                gap: 8,
              })
              .children(
                h.text.style(caption).children(text.document),
                h.text
                  .style({ fontSize: 12, fontWeight: 700, color: "ink" })
                  .children(options.documentName ?? text.unnamed),
                h.row.style({ gap: 8, align: "center" }).children(
                  h.text.style({ ...caption, width: 46, shrink: 0 }).children(text.sha),
                  h.text
                    .style({
                      fontSize: 8.2,
                      letterSpacing: 0.3,
                      color: "ink",
                      grow: 1,
                      family: "Plex Mono",
                    })
                    .children(report.document.sha256),
                ),
                h.row
                  .style({ gap: 12 })
                  .children(
                    pair(h, text.size, text.bytes(report.document.byteLength)),
                    pair(h, text.revisions, String(report.document.revisionCount)),
                    pair(h, text.validatedAt, document.validatedAt),
                  ),
                h.row.style({ gap: 12 }).children(
                  pair(h, text.mode, text.modes[reportMode(report)]),
                  pair(h, text.trust, `${report.trustStore.id} ${report.trustStore.version}`, {
                    grow: 2,
                  }),
                ),
              ),
            document.messages.length === 0
              ? undefined
              : messageList(h, document.messages, text.severity),
            h.text
              .style({ fontSize: 13, fontWeight: 700, color: "ink", keepWithNext: true })
              .children(text.signatures),
            ...(report.signatures.length === 0
              ? [h.text.style({ fontSize: 9.4, color: "muted" }).children(text.none)]
              : report.signatures.map((signature) =>
                  signatureCard(
                    h,
                    summarizeSignature(signature, presentation),
                    signature.chain.map((entry) => entry.commonName ?? entry.subject),
                    text,
                  ),
                )),
            h.text
              .style({ fontSize: 13, fontWeight: 700, color: "ink", keepWithNext: true })
              .children(text.timeline),
            h.view.style({ gap: 0 }).children(
              ...timeline.map((entry) =>
                h.row
                  .style({
                    gap: 10,
                    padding: [6, 0, 6, 0],
                    borderTopWidth: 0.5,
                    borderColor: "line",
                    keepTogether: true,
                  })
                  .children(
                    h.shape.style({
                      width: 7,
                      height: 7,
                      borderRadius: 4,
                      background: tones[entry.tone].color,
                      margin: [2, 0, 0, 0],
                      shrink: 0,
                    }),
                    h.view
                      .style({ width: 120, shrink: 0, gap: 1 })
                      .children(
                        h.text
                          .style({ fontSize: 8.6, fontWeight: 700, color: "ink" })
                          .children(entry.title),
                        entry.time === undefined
                          ? undefined
                          : h.text.style({ fontSize: 7.6, color: "muted" }).children(entry.time),
                      ),
                    h.text
                      .style({ fontSize: 8.6, color: "ink", grow: 1, basis: 1 })
                      .children(entry.detail),
                  ),
              ),
            ),
          ),
        ),
    );
  },
});

export const validationReportPdf = Effect.fn("validation.reportPdf")(function* (
  report: ValidationReport,
  input: ValidationReportPdfOptions,
) {
  const options = yield* Schema.decodeUnknownEffect(ValidationReportPdfOptionsSchema)(input).pipe(
    Effect.mapError(
      (cause) => new ValidationError({ code: "invalidOptions", issueMessage: String(cause) }),
    ),
  );
  const code =
    options.verificationUrl === undefined
      ? `SHA256:${report.document.sha256}`
      : yield* verificationLinkUrl({
          url: options.verificationUrl,
          documentSha256: report.document.sha256,
        });
  return yield* composeView(ValidationReportView, { report, options, code }).pipe(
    Effect.mapError(
      ({ code: composeCode }) =>
        new ValidationError({ code: "reportFailed", issueMessage: composeCode }),
    ),
  );
});
