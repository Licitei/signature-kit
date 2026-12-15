import { docsClientLayer } from "../docs-client";
import { Command, Component, UiSchema } from "effect/ui";
import type { View } from "effect/ui";
import { Html } from "effect/ui/html";
import { LocalClient } from "@signature-kit/browser/client";
import { pdfToCanvasRect } from "@signature-kit/browser/viewer";
import type { ComposeRuntime } from "@signature-kit/engine/compose";
import {
  signedRevision,
  validationErrorMessages,
  ValidationRect,
  ValidationReport,
} from "@signature-kit/engine/document-validation";
import type { ValidationError } from "@signature-kit/engine/document-validation";
import type { FontLibrary } from "@signature-kit/engine/fonts";
import { validationReportPdf } from "@signature-kit/engine/pdf-validation-report";
import { Handle } from "@signature-kit/engine/rpc";
import type { LocalError } from "@signature-kit/engine/rpc";
import {
  revisionTimeline,
  signatureHighlights,
  summarizeReport,
  summarizeSignature,
} from "@signature-kit/engine/validation-presentation";
import type {
  PresentationOptions,
  PresentationTone,
  PresentedField,
  PresentedMessage,
} from "@signature-kit/engine/validation-presentation";
import { composeBrowserLayer } from "@signature-kit/engine/wasm/compose";
import { fontLibraryBrowserLayer } from "@signature-kit/engine/wasm/fonts";
import { Effect, Layer, Schema } from "effect";
import { Digest } from "effect/crypto";
import { captureDocsEvent } from "../analytics";
import { Badge } from "../fluid/components/badge";
import type { Color } from "../fluid/components/badge";
import { Button } from "../fluid/components/button";
import { siteOrigin } from "../site-origin";
import { cx } from "../styles";
import { tools } from "../styles/tools";
import { describeError, fileBytes, unexpectedMessage } from "../tool-client";
import { icon } from "../icons";
import { downloadLink, fileDrop, problemBanner } from "./parts";
import {
  baseName,
  bitmapBlob,
  EngineState,
  isPdf,
  ObjectUrls,
  pdfBlob,
  ToolState,
} from "./runtime";

const Download = Schema.Struct({ url: Schema.String, name: Schema.String });

const SignedCopy = Schema.Struct({
  signatureIndex: Schema.Int,
  url: Schema.String,
  name: Schema.String,
});

const Box = Schema.Struct({
  left: Schema.Finite,
  top: Schema.Finite,
  width: Schema.Finite,
  height: Schema.Finite,
});

const Preview = Schema.Struct({
  signatureIndex: Schema.Int,
  page: Schema.Int,
  url: Schema.String,
  box: Schema.NullOr(Box),
});

const Message = UiSchema.TaggedEnum({
  Warmed: { ok: Schema.Boolean },
  EngineFailed: {},
  ChoseFiles: { files: Schema.Array(Schema.instanceOf(File)) },
  ChangedDrag: { over: Schema.Boolean },
  Validated: {
    report: ValidationReport,
    handle: Handle,
    copies: Schema.Array(SignedCopy),
  },
  Failed: { message: Schema.String },
  SelectedSignature: { signatureIndex: Schema.Int },
  ShowedPage: { preview: Preview },
  ComposedReport: { file: Download },
  ReportFailed: { message: Schema.String },
});

const Model = Schema.Struct({
  engine: EngineState,
  state: ToolState,
  fileName: Schema.NullOr(Schema.String),
  over: Schema.Boolean,
  problem: Schema.NullOr(Schema.String),
  report: Schema.NullOr(ValidationReport),
  handle: Schema.NullOr(Handle),
  copies: Schema.Array(SignedCopy),
  selected: Schema.NullOr(Schema.Int),
  preview: Schema.NullOr(Preview),
  reportState: ToolState,
  reportFile: Schema.NullOr(Download),
});
type Model = typeof Model.Type;

const presentation: PresentationOptions = { locale: "pt-BR" };

const verificationUrl = `${siteOrigin}/verificar-assinatura-pdf`;

const validationProblem = (error: LocalError | ValidationError) =>
  error._tag === "ValidationError"
    ? validationErrorMessages["pt-BR"][error.code]
    : describeError(error);

class Warm extends Command.Service<Warm>()("docs/verify/Warm", { success: Message }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* LocalClient;
      return () =>
        client.prewarm().pipe(
          Effect.as(Message.Warmed({ ok: true })),
          Effect.orElseSucceed(() => Message.Warmed({ ok: false })),
        );
    }),
  );
}

class Validate extends Command.Service<Validate>()("docs/verify/Validate", {
  args: {
    file: Schema.instanceOf(File),
    previous: Schema.NullOr(Handle),
    urls: Schema.Array(Schema.String),
  },
  success: Message,
  mode: "switch",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* LocalClient;
      const objectUrls = yield* ObjectUrls;
      const crypto = yield* Effect.context<Digest.Digest>();
      return ({ file, previous, urls }) =>
        Effect.gen(function* () {
          yield* objectUrls.revoke(urls);
          if (previous !== null) yield* client.releaseDocument(previous).pipe(Effect.ignore);
          const bytes = yield* fileBytes(file);
          const revision = yield* client.openDocument(bytes, { transfer: false });
          return yield* Effect.gen(function* () {
            const report = yield* client.validatePdf(revision, { mode: "offline" });
            const copies = yield* Effect.forEach(
              report.signatures.filter(
                ({ integrity, coverage }) =>
                  integrity.status === "intact" && coverage.revisionEnd !== undefined,
              ),
              ({ index }) =>
                signedRevision(bytes, report, index).pipe(
                  Effect.flatMap((signed) => objectUrls.make(pdfBlob(signed))),
                  Effect.map((url) => ({
                    signatureIndex: index,
                    url,
                    name: `${baseName(file.name)}-assinatura-${index + 1}.pdf`,
                  })),
                ),
            ).pipe(
              // [allow-provide: docs tool binds the WebCrypto digest captured at assembly]
              Effect.provide(crypto),
            );
            captureDocsEvent("tool_finished", {
              tool: "verify",
              ok: true,
              signature_count: report.signatures.length,
              status: report.verdict.status,
            });
            return Message.Validated({ report, handle: revision.handle, copies });
          }).pipe(
            Effect.onError(() => client.releaseDocument(revision.handle).pipe(Effect.ignore)),
          );
        }).pipe(
          Effect.catch((error: LocalError | ValidationError) =>
            Effect.succeed(Message.Failed({ message: validationProblem(error) })),
          ),
          Effect.catchDefect(() => Effect.succeed(Message.Failed({ message: unexpectedMessage }))),
        );
    }),
  );
}

const pageScale = 1.5;

class ShowSignature extends Command.Service<ShowSignature>()("docs/verify/ShowSignature", {
  args: {
    handle: Handle,
    signatureIndex: Schema.Int,
    page: Schema.Int,
    rect: ValidationRect,
    previous: Schema.NullOr(Schema.String),
  },
  success: Message,
  mode: "switch",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* LocalClient;
      const objectUrls = yield* ObjectUrls;
      return ({ handle, signatureIndex, page, rect, previous }) =>
        Effect.gen(function* () {
          yield* objectUrls.revoke(previous === null ? [] : [previous]);
          const rendered = yield* client.renderPage({ handle, pageIndex: page, scale: pageScale });
          const [x0, y0, x1, y1] = pdfToCanvasRect(rendered, rect);
          const url = yield* bitmapBlob(rendered, "image/png").pipe(
            Effect.flatMap((blob) => objectUrls.make(blob)),
          );
          const visible = x1 - x0 >= 1 && y1 - y0 >= 1;
          return Message.ShowedPage({
            preview: {
              signatureIndex,
              page,
              url,
              box: visible
                ? {
                    left: (x0 / rendered.width) * 100,
                    top: (y0 / rendered.height) * 100,
                    width: ((x1 - x0) / rendered.width) * 100,
                    height: ((y1 - y0) / rendered.height) * 100,
                  }
                : null,
            },
          });
        }).pipe(
          Effect.catch((error: LocalError) =>
            Effect.succeed(Message.Failed({ message: describeError(error) })),
          ),
          Effect.catchDefect(() => Effect.succeed(Message.Failed({ message: unexpectedMessage }))),
        );
    }),
  );
}

class ComposeReport extends Command.Service<ComposeReport>()("docs/verify/ComposeReport", {
  args: {
    report: ValidationReport,
    fileName: Schema.String,
  },
  success: Message,
  mode: "switch",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const objectUrls = yield* ObjectUrls;
      const compose = yield* Effect.context<ComposeRuntime | FontLibrary>();
      return ({ report, fileName }) =>
        Effect.gen(function* () {
          const bytes = yield* validationReportPdf(report, {
            locale: "pt-BR",
            documentName: fileName.slice(0, 240),
            verificationUrl,
            issuer: "SignatureKit",
          }).pipe(
            // [allow-provide: docs tool binds the compose runtime captured at assembly]
            Effect.provide(compose),
          );
          const url = yield* objectUrls.make(pdfBlob(bytes));
          return Message.ComposedReport({
            file: { url, name: `${baseName(fileName)}-relatorio-de-validacao.pdf` },
          });
        }).pipe(
          Effect.catch((error: ValidationError) =>
            Effect.succeed(Message.ReportFailed({ message: validationProblem(error) })),
          ),
          Effect.catchDefect(() =>
            Effect.succeed(Message.ReportFailed({ message: unexpectedMessage })),
          ),
        );
    }),
  );
}

const ownedUrls = (model: Model) => [
  ...model.copies.map(({ url }) => url),
  ...(model.preview === null ? [] : [model.preview.url]),
  ...(model.reportFile === null ? [] : [model.reportFile.url]),
];

const highlightFor = (report: ValidationReport, signatureIndex: number) =>
  signatureHighlights(report, presentation).find(
    (highlight) => highlight.signatureIndex === signatureIndex,
  );

const toneBadge: Record<PresentationTone, { variant: "solid" | "dot"; color: Color }> = {
  success: { variant: "solid", color: "gray" },
  warning: { variant: "dot", color: "amber" },
  danger: { variant: "dot", color: "red" },
  neutral: { variant: "dot", color: "gray" },
};

const VerifyDef = Html.component({
  name: "VerifyTool",
  props: Schema.Struct({}),
  model: Model,
  message: Message,
});

const facts = <Msg>(h: Html.H<Msg>, rows: ReadonlyArray<PresentedField>): View.Input<Msg> =>
  h.dl
    .attr("class", cx(tools.trailFacts))
    .children(
      rows.flatMap(({ label, value }) => [
        h.dt.key(`${label}-term`).attr("class", cx(tools.term)).children(label),
        h.dd.key(`${label}-value`).attr("class", cx(tools.value)).children(value),
      ]),
    );

const messageList = <Msg>(h: Html.H<Msg>, messages: ReadonlyArray<PresentedMessage>) =>
  messages.length === 0
    ? null
    : h.ul
        .attr("class", cx(tools.messages))
        .children(
          messages.map((message) =>
            h.li.key(message.code).attr("data-severity", message.severity).children(message.text),
          ),
        );

const toneLabel = <Msg>(h: Html.H<Msg>, tone: PresentationTone, label: string) =>
  Badge(h, { ...toneBadge[tone], size: "compact", children: [label] });

const VerifyView = VerifyDef.make({
  init: ($) =>
    $.set({
      engine: "starting",
      state: "idle",
      fileName: null,
      over: false,
      problem: null,
      report: null,
      handle: null,
      copies: [],
      selected: null,
      preview: null,
      reportState: "idle",
      reportFile: null,
    }).run(Warm.make()),
  update: {
    Warmed: ($, { ok }) => $.evolve({ engine: ok ? "ready" : "failed" }),
    EngineFailed: ($) =>
      $.evolve({
        engine: "failed",
        state: "failed",
        problem: "Não foi possível iniciar a ferramenta. Recarregue a página e tente novamente.",
      }),
    ChangedDrag: ($, { over }) => $.evolve({ over }),
    ChoseFiles: ($, { files }) => {
      const [file] = files;
      if (file === undefined) return $.evolve({ over: false });
      if (!isPdf(file))
        return $.evolve({
          over: false,
          fileName: file.name,
          state: "failed",
          problem: "Escolha um arquivo PDF.",
        });
      return $.evolve({
        over: false,
        fileName: file.name,
        state: "working",
        problem: null,
        report: null,
        handle: null,
        copies: [],
        selected: null,
        preview: null,
        reportState: "idle",
        reportFile: null,
      }).run(Validate.make({ file, previous: $.model.handle, urls: ownedUrls($.model) }));
    },
    Validated: ($, { report, handle, copies }) => {
      const [first] = signatureHighlights(report, presentation);
      const next = $.evolve({
        state: "done",
        report,
        handle,
        copies,
        selected: first?.signatureIndex ?? report.signatures[0]?.index ?? null,
        reportState: "working",
      }).run(
        ComposeReport.make({
          report,
          fileName: $.model.fileName ?? "documento.pdf",
        }),
      );
      return first === undefined
        ? next
        : next.run(
            ShowSignature.make({
              handle,
              signatureIndex: first.signatureIndex,
              page: first.page,
              rect: first.rect,
              previous: null,
            }),
          );
    },
    Failed: ($, { message }) => $.evolve({ state: "failed", problem: message }),
    SelectedSignature: ($, { signatureIndex }) => {
      const { report, handle } = $.model;
      if (report === null || handle === null) return $.model;
      const highlight = highlightFor(report, signatureIndex);
      const selected = $.evolve({ selected: signatureIndex });
      return highlight === undefined
        ? selected
        : selected.run(
            ShowSignature.make({
              handle,
              signatureIndex,
              page: highlight.page,
              rect: highlight.rect,
              previous: $.model.preview?.url ?? null,
            }),
          );
    },
    ShowedPage: ($, { preview }) => $.evolve({ preview }),
    ComposedReport: ($, { file }) => $.evolve({ reportState: "done", reportFile: file }),
    ReportFailed: ($, { message }) => $.evolve({ reportState: "failed", problem: message }),
  },
  view: (h, model) => {
    const report = model.report;
    const summary = report === null ? null : summarizeReport(report, presentation);
    const timeline = report === null ? [] : revisionTimeline(report, presentation);
    const preview = model.preview;
    const highlight =
      report === null || preview === null
        ? undefined
        : highlightFor(report, preview.signatureIndex);
    return h.section
      .attr("class", cx("ph-no-capture", tools.sheet))
      .attr("data-analytics-sensitive", "true")
      .attr("data-tool", "verify")
      .attr("data-state", model.state)
      .attr("data-engine", model.engine)
      .children(
        h.div
          .attr("class", cx(tools.sheetBand))
          .children(
            h.h2.attr("class", cx(tools.sheetTitle)).children("Relatório de validação"),
            h.p
              .attr("class", cx(tools.sheetMeta))
              .children(icon(h, "lock"), "Validado no seu navegador. Nada é enviado."),
          ),
        h.div.attr("class", cx(tools.sheetBody)).children(
          h.div.attr("class", cx(tools.column)).children(
            h.p.attr("class", cx(tools.label)).children("Documento"),
            fileDrop(h, {
              id: "tool-verify-pdf",
              accept: "application/pdf,.pdf",
              glyph: "file",
              title: model.fileName ?? "Solte o PDF assinado aqui",
              hint:
                model.state === "working"
                  ? "Validando as assinaturas…"
                  : summary !== null
                    ? summary.detail
                    : "ou clique para escolher um arquivo .pdf",
              action: model.fileName === null ? "Escolher" : "Trocar",
              over: model.over,
              onFiles: (files) => Message.ChoseFiles({ files }),
              onOver: (over) => Message.ChangedDrag({ over }),
            }),
            problemBanner(h, "tool-verify-problem", model.problem),
            summary === null
              ? null
              : h.div
                  .key("verdict")
                  .attr("class", cx(tools.trailBody))
                  .attr("data-validation-verdict", summary.status)
                  .attr("role", "status")
                  .attr("aria-live", "polite")
                  .children(
                    h.div
                      .attr("class", cx(tools.trailHead))
                      .children(
                        h.p.attr("class", cx(tools.name)).children(summary.statusLabel),
                        toneLabel(h, summary.tone, summary.detail),
                      ),
                    h.p.attr("class", cx(tools.verdict)).children(summary.headline),
                    messageList(h, summary.messages),
                    facts(h, [
                      { label: "Validado em", value: summary.validatedAt },
                      { label: "Modo", value: "offline, com os dados embutidos no PDF" },
                      { label: "SHA-256", value: summary.sha256 },
                    ]),
                    h.div
                      .attr("class", cx(tools.cardActions))
                      .attr("data-validation-report", model.reportState)
                      .children(
                        model.reportFile === null
                          ? Button(h, {
                              variant: "secondary",
                              loading: model.reportState === "working",
                              disabled: true,
                              children:
                                model.reportState === "failed"
                                  ? "Relatório em PDF indisponível"
                                  : "Gerando o relatório em PDF…",
                            })
                          : downloadLink(h, {
                              href: model.reportFile.url,
                              name: model.reportFile.name,
                              label: "Baixar relatório em PDF",
                            }),
                      ),
                  ),
            preview === null
              ? null
              : h.figure
                  .key("viewer")
                  .attr("class", cx(tools.column))
                  .attr("data-validation-viewer", String(preview.signatureIndex))
                  .children(
                    h.p.attr("class", cx(tools.label)).children(`Página ${preview.page + 1}`),
                    h.div.attr("class", cx(tools.viewer)).children(
                      h.img
                        .attr("class", cx(tools.viewerImage))
                        .attr("src", preview.url)
                        .attr("alt", `Página ${preview.page + 1} do documento`),
                      preview.box === null
                        ? null
                        : h.span
                            .key(`highlight-${preview.signatureIndex}`)
                            .attr("class", cx(tools.highlight))
                            .attr("data-signature-highlight", String(preview.signatureIndex))
                            .attr("aria-hidden", "true")
                            .style({
                              left: `${preview.box.left}%`,
                              top: `${preview.box.top}%`,
                              width: `${preview.box.width}%`,
                              height: `${preview.box.height}%`,
                            }),
                    ),
                    h.figcaption
                      .attr("class", cx(tools.verdict))
                      .children(highlight?.label ?? null),
                  ),
          ),
          h.div.attr("class", cx(tools.column)).children(
            h.p.attr("class", cx(tools.label)).children("Assinaturas"),
            report === null
              ? h.p
                  .key("hint")
                  .attr("class", cx(tools.verdict))
                  .children(
                    model.state === "working"
                      ? "Conferindo integridade, cadeia, revogação e alterações de cada assinatura…"
                      : "Cada assinatura aparece aqui, na ordem em que foi aplicada.",
                  )
              : h.ol
                  .key("signatures")
                  .attr("class", cx(tools.results))
                  .children(
                    report.signatures.map((signature) => {
                      const card = summarizeSignature(signature, presentation);
                      const copy = model.copies.find(
                        ({ signatureIndex }) => signatureIndex === signature.index,
                      );
                      return h.li
                        .key(String(card.index))
                        .attr("class", cx(tools.result))
                        .attr("data-signature-card", String(card.index))
                        .attr("data-signature-status", card.status)
                        .attr("aria-current", model.selected === card.index ? "true" : undefined)
                        .children(
                          h.div
                            .attr("class", cx(tools.trailHead))
                            .children(
                              h.p.attr("class", cx(tools.name)).children(card.signer),
                              toneLabel(h, card.tone, card.statusLabel),
                            ),
                          h.p.attr("class", cx(tools.verdict)).children(card.headline),
                          messageList(h, card.messages),
                          facts(h, [
                            ...(card.document === undefined
                              ? []
                              : [{ label: "Documento", value: card.document }]),
                            { label: "Certificado", value: card.holderProfile },
                            ...(card.issuer === undefined
                              ? []
                              : [{ label: "Emissor", value: card.issuer }]),
                            {
                              label: "Assinado em",
                              value: `${card.signedAt} (${card.timeSource})`,
                            },
                            ...(card.legalLevel === undefined
                              ? []
                              : [{ label: "Nível", value: card.legalLevel }]),
                            ...(card.policy === undefined
                              ? []
                              : [{ label: "Política", value: card.policy }]),
                            ...card.fields,
                          ]),
                          h.div.attr("class", cx(tools.cardActions)).children(
                            card.page === undefined
                              ? null
                              : Button(h, {
                                  variant: model.selected === card.index ? "primary" : "secondary",
                                  size: "compact",
                                  active: model.selected === card.index,
                                  onPress: Message.SelectedSignature({
                                    signatureIndex: card.index,
                                  }),
                                  leadingIcon: icon(h, "eye"),
                                  children: `Ver na página ${card.page + 1}`,
                                }).attr("data-show-signature", String(card.index)),
                            copy === undefined
                              ? null
                              : downloadLink(h, {
                                  href: copy.url,
                                  name: copy.name,
                                  label: "Baixar a versão assinada",
                                  variant: "tertiary",
                                }),
                          ),
                        );
                    }),
                  ),
            timeline.length === 0
              ? null
              : h.p.key("revisions-label").attr("class", cx(tools.label)).children("Revisões"),
            timeline.length === 0
              ? null
              : h.ol
                  .key("revisions")
                  .attr("class", cx(tools.trail))
                  .children(
                    timeline.map((entry) =>
                      h.li
                        .key(String(entry.revisionIndex))
                        .attr("class", cx(tools.trailItem))
                        .attr("data-revision", String(entry.revisionIndex))
                        .attr("data-tone", entry.tone)
                        .children(
                          h.span
                            .attr("class", cx(tools.revisionMark))
                            .children(String(entry.revisionIndex)),
                          h.div
                            .attr("class", cx(tools.trailBody))
                            .children(
                              h.div
                                .attr("class", cx(tools.trailHead))
                                .children(
                                  h.p.attr("class", cx(tools.name)).children(entry.title),
                                  entry.time === undefined
                                    ? null
                                    : toneLabel(h, entry.tone, entry.time),
                                ),
                              h.p.attr("class", cx(tools.verdict)).children(entry.detail),
                            ),
                        ),
                    ),
                  ),
          ),
        ),
        h.div
          .attr("class", cx(tools.sheetFoot))
          .children(
            h.p
              .attr("class", cx(tools.footText))
              .children(
                "A validação roda offline: confere a cadeia até a AC Raiz da ICP-Brasil e usa só os dados de revogação embutidos no PDF. Os servidores OCSP e LCR das ACs não respondem a chamadas feitas direto do navegador, então a consulta online precisa de um servidor ou proxy.",
              ),
            h.a
              .attr("class", cx(tools.noteLink))
              .attr("href", "https://validar.iti.gov.br")
              .attr("target", "_blank")
              .attr("rel", "noopener")
              .children("Validar no ITI ↗"),
          ),
      );
  },
});

const composeLayer = Layer.mergeAll(composeBrowserLayer, fontLibraryBrowserLayer).pipe(
  // [allow-provide: docs tool composes the validation report on the page]
  Layer.provideMerge(Digest.layerWebCrypto),
);

export const VerifyTool = Component.provide(
  VerifyView,
  Layer.mergeAll(Warm.layer, Validate.layer, ShowSignature.layer, ComposeReport.layer).pipe(
    // [allow-provide: docs tool component assembly]
    Layer.provide([docsClientLayer, ObjectUrls.layer, composeLayer]),
  ),
  { onFailure: () => Message.EngineFailed(), server: false },
);
