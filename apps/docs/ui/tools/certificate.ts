import { docsClientLayer } from "../docs-client";
import { Command, Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { LocalClient } from "@signature-kit/browser/client";
import type { LocalError } from "@signature-kit/engine/rpc";
import { Effect, Layer, Option, Redacted, Schema } from "effect";
import { Badge } from "../fluid/components/badge";
import { Button } from "../fluid/components/button";
import { Input } from "../fluid/components/input";
import { cx } from "../styles";
import { kit, tools } from "../styles/tools";
import {
  CertificateReport,
  describeError,
  readCertificateFile,
  unexpectedMessage,
} from "../tool-client";
import { icon } from "../icons";
import { fileDrop, privacyNote, problemBanner } from "./parts";
import { ChosenFiles, EngineState, ToolState } from "./runtime";

const Message = UiSchema.TaggedEnum({
  Warmed: { ok: Schema.Boolean },
  EngineFailed: {},
  ChoseFiles: { files: Schema.Array(Schema.instanceOf(File)) },
  ChangedDrag: { over: Schema.Boolean },
  ToggledReveal: {},
  Submitted: { password: Schema.Redacted(Schema.String) },
  Read: { report: CertificateReport },
  Failed: { message: Schema.String },
});

const Model = Schema.Struct({
  engine: EngineState,
  state: ToolState,
  fileName: Schema.NullOr(Schema.String),
  over: Schema.Boolean,
  reveal: Schema.Boolean,
  report: Schema.NullOr(CertificateReport),
  problem: Schema.NullOr(Schema.String),
});

const slot = "certificate";

class Warm extends Command.Service<Warm>()("docs/certificate/Warm", { success: Message }) {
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

class KeepCertificate extends Command.Service<KeepCertificate>()("docs/certificate/Keep", {
  args: { file: Schema.instanceOf(File) },
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const files = yield* ChosenFiles;
      return ({ file }) => files.put(slot, file);
    }),
  );
}

class ReadCertificate extends Command.Service<ReadCertificate>()("docs/certificate/Read", {
  args: { password: Schema.Redacted(Schema.String) },
  success: Message,
  mode: "switch",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* LocalClient;
      const files = yield* ChosenFiles;
      return ({ password }) =>
        files.get(slot).pipe(
          Effect.flatMap(
            Option.match({
              onNone: () =>
                Effect.succeed(Message.Failed({ message: "Escolha o arquivo do certificado." })),
              onSome: (file) =>
                readCertificateFile(client, file, password).pipe(
                  Effect.map((report) => Message.Read({ report })),
                  Effect.catch((error: LocalError) =>
                    Effect.succeed(Message.Failed({ message: describeError(error) })),
                  ),
                ),
            }),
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
const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

const CertificateDef = Html.component({
  name: "CertificateTool",
  props: Schema.Struct({}),
  model: Model,
  message: Message,
});

const CertificateView = CertificateDef.make({
  init: ($) =>
    $.set({
      engine: "starting",
      state: "idle",
      fileName: null,
      over: false,
      reveal: false,
      report: null,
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
    ToggledReveal: ($) => $.evolve({ reveal: (reveal) => !reveal }),
    ChoseFiles: ($, { files }) => {
      const [file] = files;
      if (file === undefined) return $.evolve({ over: false });
      return $.evolve({
        over: false,
        fileName: file.name,
        state: "idle",
        report: null,
        problem: null,
      }).run(KeepCertificate.make({ file }));
    },
    Submitted: ($, { password }) => {
      if ($.model.fileName === null)
        return $.evolve({ state: "failed", problem: "Escolha o arquivo do certificado." });
      if (Redacted.value(password) === "")
        return $.evolve({ state: "failed", problem: "Digite a senha do certificado." });
      return $.evolve({ state: "working", problem: null }).run(ReadCertificate.make({ password }));
    },
    Read: ($, { report }) => $.evolve({ state: "done", report }),
    Failed: ($, { message }) => $.evolve({ state: "failed", problem: message }),
  },
  view: (h, model) => {
    const report = model.report;
    const valid = report?.status === "valid";
    const elapsed = report?.elapsed ?? 0;
    const pairs = (rows: ReadonlyArray<readonly [string, string | null, boolean?]>) =>
      rows.flatMap(([term, value, mono]) =>
        value === null || value === ""
          ? []
          : [
              h.dt.key(`${term}-term`).attr("class", cx(tools.versoTerm)).children(term),
              h.dd
                .key(`${term}-value`)
                .attr("class", cx(tools.value, tools.valueDark, mono === true && tools.mono))
                .children(value),
            ],
      );
    return h.section
      .attr("class", cx("ph-no-capture", tools.stage))
      .attr("data-analytics-sensitive", "true")
      .attr("data-tool", "certificate")
      .attr("data-state", model.state)
      .attr("data-engine", model.engine)
      .children(
        h.div.attr("class", cx(tools.panel)).children(
          h.h2.attr("class", cx(tools.heading)).children("Ler um certificado A1"),
          privacyNote(h, "O certificado e a senha ficam no seu navegador."),
          h.form
            .attr("class", cx(tools.root))
            .on("submit", ({ fields }) =>
              Message.Submitted({ password: Redacted.make(fields.password ?? "") }),
            )
            .children(
              fileDrop(h, {
                id: "tool-certificate-pfx",
                accept: ".pfx,.p12,application/x-pkcs12",
                glyph: "key",
                title: model.fileName ?? "Certificado A1",
                hint:
                  model.fileName === null
                    ? "Arraste ou escolha um arquivo .pfx ou .p12"
                    : "Certificado A1",
                action: model.fileName === null ? "Escolher" : "Trocar",
                over: model.over,
                onFiles: (files) => Message.ChoseFiles({ files }),
                onOver: (over) => Message.ChangedDrag({ over }),
              }),
              h.div.attr("class", cx(kit.passwordRow)).children(
                h.span.attr("class", cx(kit.grow)).children(
                  Input(h, {
                    id: "tool-certificate-password",
                    name: "password",
                    type: model.reveal ? "text" : "password",
                    ariaLabel: "Senha do certificado",
                    placeholder: "Senha do certificado",
                    autoComplete: "off",
                  }),
                ),
                Button(h, {
                  variant: "tertiary",
                  size: "icon",
                  label: model.reveal ? "Ocultar senha" : "Mostrar senha",
                  active: model.reveal,
                  onPress: Message.ToggledReveal(),
                  children: icon(h, model.reveal ? "eyeOff" : "eye"),
                })
                  .attr("aria-pressed", model.reveal ? "true" : "false")
                  .attr("data-password-toggle", ""),
              ),
              Button(h, {
                type: "submit",
                loading: model.state === "working",
                leadingIcon: icon(h, "search"),
                children: model.state === "working" ? "Lendo…" : "Ler certificado",
              }),
            ),
          h.div
            .attr("role", "status")
            .attr("aria-live", "polite")
            .children(problemBanner(h, "tool-certificate-problem", model.problem)),
        ),
        h.div.attr("class", cx(tools.cardStage)).children(
          h.div
            .attr("class", cx(tools.card, report !== null && tools.cardFlipped))
            .attr("data-certificate-card", report === null ? "front" : "back")
            .children(
              h.div
                .attr("class", cx(tools.face, tools.front))
                .attr("aria-hidden", report !== null ? "true" : "false")
                .children(
                  h.div
                    .attr("class", cx(tools.cardRow))
                    .children(
                      h.p.attr("class", cx(tools.cardKind)).children("Certificado A1"),
                      h.span.attr("class", cx(tools.chip)).children(icon(h, "key")),
                    ),
                  h.div
                    .attr("class", cx(tools.masked))
                    .children(
                      h.span.attr("class", cx(tools.maskedBar)).attr("style", "width: 62%"),
                      h.span.attr("class", cx(tools.maskedBar)).attr("style", "width: 38%"),
                    ),
                  h.p
                    .attr("class", cx(tools.cardHint))
                    .children(
                      model.state === "working"
                        ? "Abrindo o arquivo…"
                        : "Titular, CPF ou CNPJ, emissor e validade aparecem aqui.",
                    ),
                ),
              h.div
                .attr("class", cx(tools.face, tools.back))
                .attr("aria-hidden", report === null ? "true" : "false")
                .children(
                  report === null
                    ? null
                    : [
                        h.div
                          .key("head")
                          .attr("class", cx(tools.cardRow))
                          .children(
                            h.p.attr("class", cx(tools.cardKind)).children("Certificado A1"),
                            Badge(h, {
                              variant: valid ? "solid" : "dot",
                              color: valid ? "gray" : "red",
                              size: "compact",
                              children: [
                                report.status === "expired"
                                  ? "Expirado"
                                  : report.status === "notYetValid"
                                    ? "Ainda não vigente"
                                    : "Vigente",
                              ],
                            }),
                          ),
                        h.div
                          .key("holder")
                          .children(
                            h.p.attr("class", cx(tools.holder)).children(report.holder),
                            h.p
                              .attr("class", cx(tools.holderDoc))
                              .children(
                                report.cnpj !== null
                                  ? `CNPJ ${formatCnpj(report.cnpj)}`
                                  : report.cpf !== null
                                    ? `CPF ${formatCpf(report.cpf)}`
                                    : report.holderKind === "e-cnpj"
                                      ? "Titular e-CNPJ"
                                      : report.holderKind === "e-cpf"
                                        ? "Titular e-CPF"
                                        : "Sem CPF ou CNPJ no certificado",
                              ),
                          ),
                        h.div
                          .key("validity")
                          .attr("class", cx(tools.validity))
                          .children(
                            h.p
                              .attr("class", cx(tools.verdict))
                              .children(
                                report.status === "expired"
                                  ? "Expirou e não serve mais para assinar."
                                  : report.status === "notYetValid"
                                    ? "Ainda não começou a valer."
                                    : report.daysUntilExpiry === 0
                                      ? "Expira hoje."
                                      : `Expira em ${plural(report.daysUntilExpiry, "dia", "dias")}.`,
                              ),
                            h.div
                              .attr("class", cx(tools.track))
                              .attr("aria-hidden", "true")
                              .children(
                                h.span
                                  .attr("class", cx(tools.fillSize))
                                  .attr("style", `width: ${(elapsed * 100).toFixed(2)}%`)
                                  .attr("data-validity-fill", elapsed.toFixed(4))
                                  .children(
                                    h.span.attr("class", cx(tools.fill, !valid && tools.fillWarn)),
                                  ),
                              ),
                            h.p
                              .attr("class", cx(tools.validityDates))
                              .children(
                                h.span.children(formatDay(report.validFrom)),
                                h.span.children(formatDay(report.validTo)),
                              ),
                          ),
                      ],
                ),
            ),
          report === null
            ? null
            : h.dl
                .key("verso")
                .attr("class", cx(tools.verso))
                .attr("data-stagger", "")
                .children(
                  pairs([
                    ["Organização", report.organization],
                    ["Emissor", report.issuer],
                    ["Tipo", "A1, em arquivo PKCS#12 (.pfx ou .p12)"],
                    [
                      "Cadeia no arquivo",
                      report.chainLength === 0
                        ? "Nenhum certificado intermediário"
                        : plural(
                            report.chainLength,
                            "certificado intermediário",
                            "certificados intermediários",
                          ),
                    ],
                    ["Número de série", report.serialNumber, true],
                    ["SHA-256", report.fingerprint, true],
                  ]),
                ),
        ),
      );
  },
});

export const CertificateTool = Component.provide(
  CertificateView,
  Layer.mergeAll(Warm.layer, KeepCertificate.layer, ReadCertificate.layer).pipe(
    // [allow-provide: docs tool component assembly]
    Layer.provide([docsClientLayer, ChosenFiles.layer]),
  ),
  { onFailure: () => Message.EngineFailed(), server: false },
);
