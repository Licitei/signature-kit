import { Command, Component, UiSchema } from "@effect/ui";
import { Html } from "@effect/ui/html";
import { LocalClient } from "@signature-kit/browser/client";
import type { LocalError } from "@signature-kit/engine/rpc";
import { Effect, Layer, Schema } from "effect";
import { Badge } from "../fluid/components/badge";
import { cx } from "../styles";
import { tools } from "../styles/tools";
import {
  describeError,
  PdfSignatureReport,
  unexpectedMessage,
  verifyPdfFile,
} from "../tool-client";
import { icon } from "../tool-pages";
import { fileDrop, problemBanner } from "./parts";
import { EngineState, isPdf, toolClientLayer, ToolState } from "./runtime";

const Message = UiSchema.TaggedEnum({
  Warmed: { ok: Schema.Boolean },
  EngineFailed: {},
  ChoseFiles: { files: Schema.Array(Schema.instanceOf(File)) },
  ChangedDrag: { over: Schema.Boolean },
  Verified: { reports: Schema.Array(PdfSignatureReport) },
  Failed: { message: Schema.String },
});

const Model = Schema.Struct({
  engine: EngineState,
  state: ToolState,
  fileName: Schema.NullOr(Schema.String),
  over: Schema.Boolean,
  reports: Schema.Array(PdfSignatureReport),
  problem: Schema.NullOr(Schema.String),
});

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

class VerifyPdf extends Command.Service<VerifyPdf>()("docs/verify/VerifyPdf", {
  args: { file: Schema.instanceOf(File) },
  success: Message,
  mode: "switch",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* LocalClient;
      return ({ file }) =>
        verifyPdfFile(client, file).pipe(
          Effect.map((reports) => Message.Verified({ reports })),
          Effect.catch((error: LocalError) =>
            Effect.succeed(Message.Failed({ message: describeError(error) })),
          ),
          Effect.catchDefect(() => Effect.succeed(Message.Failed({ message: unexpectedMessage }))),
        );
    }),
  );
}

const formatCpf = (value: string) => value.replace(/^(\d{3})(\d{3})(\d{3})(\d{2})$/, "$1.$2.$3-$4");
const formatCnpj = (value: string) =>
  value.replace(/^(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})$/, "$1.$2.$3/$4-$5");
const formatDay = (time: number) => new Date(time).toLocaleDateString("pt-BR");
const formatMoment = (time: number) =>
  new Date(time).toLocaleString("pt-BR", { dateStyle: "short", timeStyle: "short" });
const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

export const itiValidarUrl = "https://validar.iti.gov.br";

const VerifyDef = Html.component({
  name: "VerifyTool",
  props: Schema.Struct({}),
  model: Model,
  message: Message,
});

const VerifyView = VerifyDef.make({
  init: ($) =>
    $.set({
      engine: "starting",
      state: "idle",
      fileName: null,
      over: false,
      reports: [],
      problem: null,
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
          reports: [],
          problem: "Escolha um arquivo PDF.",
        });
      return $.evolve({
        over: false,
        fileName: file.name,
        state: "working",
        reports: [],
        problem: null,
      }).run(VerifyPdf.make({ file }));
    },
    Verified: ($, { reports }) => $.evolve({ state: "done", reports }),
    Failed: ($, { message }) => $.evolve({ state: "failed", problem: message }),
  },
  view: (h, model) => {
    const reports = model.reports;
    const sound = reports.filter((report) => report.intact && report.coverage).length;
    const pairs = (rows: ReadonlyArray<readonly [string, string | null]>) =>
      rows.flatMap(([term, value]) =>
        value === null || value === ""
          ? []
          : [
              h.dt.key(`${term}-term`).attr("class", cx(tools.term)).children(term),
              h.dd.key(`${term}-value`).attr("class", cx(tools.value)).children(value),
            ],
      );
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
            h.h2.attr("class", cx(tools.sheetTitle)).children("Laudo de verificação"),
            h.p
              .attr("class", cx(tools.sheetMeta))
              .children(icon(h, "lock"), "Lido no seu navegador. Nada é enviado."),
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
                  ? "Verificando as assinaturas…"
                  : model.state === "done"
                    ? `${plural(reports.length, "assinatura", "assinaturas")}, ${sound === reports.length ? (sound === 1 ? "íntegra" : "todas íntegras") : `${reports.length - sound} com problema`}.`
                    : "ou clique para escolher um arquivo .pdf",
              action: model.fileName === null ? "Escolher" : "Trocar",
              over: model.over,
              onFiles: (files) => Message.ChoseFiles({ files }),
              onOver: (over) => Message.ChangedDrag({ over }),
            }),
          ),
          h.div
            .attr("class", cx(tools.column))
            .attr("role", "status")
            .attr("aria-live", "polite")
            .children(
              h.p.attr("class", cx(tools.label)).children("Assinaturas"),
              problemBanner(h, "tool-verify-problem", model.problem),
              model.state === "done"
                ? h.ol
                    .key("trail")
                    .attr("class", cx(tools.trail))
                    .attr("data-stagger", "")
                    .children(
                      reports.map((report) => {
                        const ok = report.intact && report.coverage;
                        return h.li
                          .key(String(report.index))
                          .attr("class", cx(tools.trailItem))
                          .attr("data-signature-intact", String(ok))
                          .children(
                            h.div.attr("class", cx(tools.trailBody)).children(
                              h.div.attr("class", cx(tools.trailHead)).children(
                                h.p
                                  .attr("class", cx(tools.name))
                                  .children(report.signer ?? `Assinatura ${report.index + 1}`),
                                Badge(h, {
                                  variant: ok ? "solid" : "dot",
                                  color: ok ? "gray" : "red",
                                  size: "compact",
                                  children: [
                                    !report.intact
                                      ? "Inválida"
                                      : !report.coverage
                                        ? "Cobertura parcial"
                                        : "Íntegra",
                                  ],
                                }),
                              ),
                              h.p
                                .attr("class", cx(tools.verdict))
                                .children(
                                  !report.intact
                                    ? "O conteúdo assinado foi alterado ou a assinatura não confere."
                                    : !report.coverage
                                      ? "A assinatura confere, mas não cobre o arquivo inteiro. Pode haver conteúdo incluído depois dela."
                                      : report.coversFileEnd
                                        ? "O conteúdo não foi alterado depois desta assinatura."
                                        : "O conteúdo coberto por esta assinatura não foi alterado. Há assinaturas ou revisões posteriores.",
                                ),
                              h.dl.attr("class", cx(tools.trailFacts)).children(
                                pairs([
                                  ["CPF", report.cpf === null ? null : formatCpf(report.cpf)],
                                  ["CNPJ", report.cnpj === null ? null : formatCnpj(report.cnpj)],
                                  ["Emissor", report.issuer],
                                  [
                                    "Certificado",
                                    report.validFrom === null || report.validTo === null
                                      ? null
                                      : `${formatDay(report.validFrom)} a ${formatDay(report.validTo)}`,
                                  ],
                                  [
                                    "Data informada",
                                    report.declaredAt === null
                                      ? null
                                      : formatMoment(report.declaredAt),
                                  ],
                                  ["Formato", report.format],
                                ]),
                              ),
                            ),
                          );
                      }),
                    )
                : model.state === "failed"
                  ? null
                  : h.p
                      .key("hint")
                      .attr("class", cx(tools.verdict))
                      .children(
                        model.state === "working"
                          ? "Lendo o arquivo e conferindo cada assinatura…"
                          : "As assinaturas aparecem aqui, na ordem em que foram aplicadas.",
                      ),
            ),
        ),
        h.div
          .attr("class", cx(tools.sheetFoot))
          .children(
            h.p
              .attr("class", cx(tools.footText))
              .children(
                "Este laudo confere a integridade de cada assinatura e lê o certificado do signatário. Ele não valida a cadeia da ICP-Brasil nem a revogação do certificado. A data informada vem do relógio de quem assinou.",
              ),
            h.a
              .attr("class", cx(tools.noteLink))
              .attr("href", itiValidarUrl)
              .attr("target", "_blank")
              .attr("rel", "noopener")
              .children("Validar no ITI ↗"),
          ),
      );
  },
});

export const VerifyTool = Component.provide(
  VerifyView,
  // [allow-provide: docs tool component assembly]
  Layer.mergeAll(Warm.layer, VerifyPdf.layer).pipe(Layer.provide(toolClientLayer)),
  { onFailure: () => Message.EngineFailed(), server: false },
);
