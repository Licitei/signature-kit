import { Command, Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { Effect, Layer, Schema } from "effect";
import { captureDocsEvent } from "./analytics";
import { landing } from "./styles/landing";
import { shell } from "./styles/shell";
import { cx } from "./styles";

export const demoNames = [
  "Contrato de serviços",
  "Aditivo contratual",
  "Procuração",
  "Termo de adesão",
];
const demoIndexes = [0, 1, 2, 3];

export const DemoVariant = Schema.Literals(["line", "field", "witnessed", "initials"]);
export type DemoVariant = typeof DemoVariant.Type;
export const demoVariants: ReadonlyArray<DemoVariant> = ["line", "field", "witnessed", "initials"];

export const HomeDemoMessage = UiSchema.TaggedEnum({
  PreviousRequested: {},
  NextRequested: {},
  MarkRequested: {},
  ResetRequested: {},
  DownloadRequested: {},
  TabSelected: { index: Schema.Int },
  TabKeyPressed: { key: Schema.String, index: Schema.Int },
  SucceededGenerateDemoExamples: {
    marked: Schema.Boolean,
    pdfs: Schema.Array(Schema.String),
    images: Schema.Array(Schema.String),
  },
  FailedGenerateDemoExamples: {},
  FailedStartDemoWorker: {},
  RetryRequested: {},
});
export type HomeDemoMessage = typeof HomeDemoMessage.Type;

export class GenerateDemoExamples extends Command.Service<GenerateDemoExamples>()(
  "docs/GenerateDemoExamples",
  { args: { marked: Schema.Boolean }, success: HomeDemoMessage, mode: "switch" },
) {}

export class ReleaseDemoExamples extends Command.Service<ReleaseDemoExamples>()(
  "docs/ReleaseDemoExamples",
  { args: { urls: Schema.Array(Schema.String) } },
) {}

const RecordDemoEvent = Command.make(
  "RecordDemoEvent",
  { args: { action: Schema.Literals(["run", "reset", "download"]), index: Schema.Int } },
  ({ action, index }) =>
    Effect.sync(() => {
      if (action === "run") captureDocsEvent("auto_sign_demo_started", { document_count: 4 });
      if (action === "reset") captureDocsEvent("auto_sign_demo_reset", { document_count: 4 });
      if (action === "download")
        captureDocsEvent("auto_sign_demo_downloaded", {
          document_id: ["doc-contrato", "doc-aditivo", "doc-procuracao", "doc-adesao"][index],
          signed: false,
        });
      return Component.noop;
    }),
);

const HomeDemoModel = Schema.Struct({
  active: Schema.Int,
  marked: Schema.Boolean,
  status: Schema.Literals(["generating", "ready", "failed", "unavailable"]),
  attempt: Schema.Int,
  pdfs: Schema.Array(Schema.String),
  images: Schema.Array(Schema.String),
});
type HomeDemoModel = typeof HomeDemoModel.Type;

const HomeDemoDef = Html.component({
  name: "HomeDemo",
  props: Schema.Struct({}),
  model: HomeDemoModel,
  message: HomeDemoMessage,
});

const statusText = (model: HomeDemoModel) =>
  model.status === "generating"
    ? "Preparando exemplos…"
    : model.status === "failed"
      ? "Não foi possível gerar os exemplos."
      : model.status === "unavailable"
        ? "Não foi possível iniciar o gerador de exemplos."
        : model.marked
          ? "Marcas ilustrativas aplicadas. Não são assinaturas digitais."
          : "Exemplos prontos, sem assinatura digital.";

export const HomeDemoNoDeps = HomeDemoDef.make({
  init: ($) =>
    $.set({
      active: 0,
      marked: false,
      status: "generating",
      attempt: 0,
      pdfs: [],
      images: [],
    }).run(GenerateDemoExamples.make({ marked: false })),
  update: {
    PreviousRequested: ($) => $.evolve({ active: (active) => (active + 3) % 4 }),
    NextRequested: ($) => $.evolve({ active: (active) => (active + 1) % 4 }),
    TabSelected: ($, { index }) => $.evolve({ active: index }),
    TabKeyPressed: ($, { key, index }) => {
      const next =
        key === "ArrowRight"
          ? (index + 1) % 4
          : key === "ArrowLeft"
            ? (index + 3) % 4
            : key === "Home"
              ? 0
              : key === "End"
                ? 3
                : index;
      return next === index ? $ : $.evolve({ active: next });
    },
    MarkRequested: ($) =>
      $.evolve({ marked: true, status: "generating" })
        .run(GenerateDemoExamples.make({ marked: true }))
        .run(RecordDemoEvent.make({ action: "run", index: $.model.active })),
    ResetRequested: ($) =>
      $.evolve({ marked: false, status: "generating" })
        .run(GenerateDemoExamples.make({ marked: false }))
        .run(RecordDemoEvent.make({ action: "reset", index: $.model.active })),
    DownloadRequested: ($) =>
      $.run(RecordDemoEvent.make({ action: "download", index: $.model.active })),
    SucceededGenerateDemoExamples: ($, { marked, pdfs, images }) =>
      $.evolve({ marked, status: "ready", pdfs, images }).run(
        ReleaseDemoExamples.make({ urls: [...$.model.pdfs, ...$.model.images] }),
      ),
    FailedGenerateDemoExamples: ($) => $.evolve({ status: "failed" }),
    FailedStartDemoWorker: ($) => $.evolve({ status: "unavailable" }),
    RetryRequested: ($) =>
      $.model.status === "unavailable"
        ? $.evolve({ status: "generating", attempt: (attempt) => attempt + 1 }).run(
            GenerateDemoExamples.make({ marked: $.model.marked }),
          )
        : $,
  },
  view: (h, model) => {
    const pdf = model.pdfs[model.active];
    const image = model.images[model.active];
    const busy = model.status === "generating" || model.status === "unavailable";
    return h.div.attr("class", cx("home-demo", landing.demo)).children(
      h.p
        .attr("class", cx(landing.demoNote))
        .children("Exemplo visual: não é uma assinatura digital e não usa certificado."),
      h.div
        .attr("class", cx("home-demo-controls", landing.tabs, landing.toolbar))
        .attr("role", "tablist")
        .attr("aria-label", "Documentos de exemplo")
        .children(
          ...demoIndexes.map((index) =>
            h.button
              .attr("class", cx(landing.tab, model.active === index && landing.tabOn))
              .attr("type", "button")
              .attr("role", "tab")
              .attr("id", `home-demo-documents-tab-${String(index)}`)
              .attr("aria-selected", model.active === index ? "true" : "false")
              .attr("aria-controls", `home-demo-documents-panel-${String(index)}`)
              .attr("tabindex", model.active === index ? "0" : "-1")
              .attr("data-demo-index", String(index))
              .on("click", HomeDemoMessage.TabSelected({ index }))
              .on("keydown", ({ key }) => HomeDemoMessage.TabKeyPressed({ key, index }))
              .children(demoNames[index] ?? ""),
          ),
        ),
      h.div
        .attr("class", cx(landing.stage))
        .attr("id", `home-demo-documents-panel-${String(model.active)}`)
        .attr("role", "tabpanel")
        .attr("aria-labelledby", `home-demo-documents-tab-${String(model.active)}`)
        .children(
          h.img
            .attr("data-demo-preview", "")
            .attr("class", cx(landing.preview))
            .attr("src", image)
            .attr(
              "alt",
              image === undefined ? "" : `Prévia: ${demoNames[model.active] ?? "exemplo"}`,
            ),
        ),
      h.div.attr("class", cx("home-demo-controls", landing.toolbar)).children(
        h.button
          .attr("class", cx(shell.primary))
          .attr("type", "button")
          .attr("data-demo-run", "")
          .attr("disabled", busy ? "" : undefined)
          .on("click", HomeDemoMessage.MarkRequested())
          .children("Aplicar marcas ilustrativas"),
        h.button
          .attr("class", cx(shell.ghost))
          .attr("type", "button")
          .attr("data-demo-reset", "")
          .attr("disabled", busy ? "" : undefined)
          .on("click", HomeDemoMessage.ResetRequested())
          .children("Reiniciar"),
        h.button
          .attr("class", cx(shell.ghost))
          .attr("type", "button")
          .attr("data-demo-previous", "")
          .attr("aria-label", "Documento anterior")
          .on("click", HomeDemoMessage.PreviousRequested())
          .children("←"),
        h.button
          .attr("class", cx(shell.ghost))
          .attr("type", "button")
          .attr("data-demo-next", "")
          .attr("aria-label", "Próximo documento")
          .on("click", HomeDemoMessage.NextRequested())
          .children("→"),
        h.a
          .attr("class", cx(landing.link))
          .attr("data-demo-download", "")
          .attr("href", pdf)
          .attr(
            "download",
            pdf === undefined ? undefined : `${demoNames[model.active] ?? "example"}.pdf`,
          )
          .on("click", HomeDemoMessage.DownloadRequested())
          .children("Baixar exemplo"),
        h.p
          .attr("class", cx(landing.status))
          .attr("data-demo-label", "")
          .children(`${demoNames[model.active] ?? ""} · ${model.active + 1} / 4`),
      ),
      h.p
        .attr("data-demo-status", "")
        .attr("role", "status")
        .attr("class", cx(landing.status))
        .children(statusText(model)),
      model.status === "unavailable"
        ? h.button
            .attr("class", cx(shell.ghost))
            .attr("type", "button")
            .attr("data-demo-retry", "")
            .on("click", HomeDemoMessage.RetryRequested())
            .children("Tentar novamente")
        : null,
    );
  },
});

const homeDemoLayer = Layer.unwrap(
  Effect.promise(() => import("./home-demo-engine")).pipe(
    Effect.map(({ homeDemoEngineLayer }) => homeDemoEngineLayer),
  ),
);

export const withHomeDemoEngine = <E>(
  engine: Layer.Layer<GenerateDemoExamples | ReleaseDemoExamples, E>,
) =>
  Component.provide(
    HomeDemoNoDeps,
    { key: (_, model) => model.attempt, layer: () => engine },
    { onFailure: () => HomeDemoMessage.FailedStartDemoWorker(), server: false },
  );

export const HomeDemo = withHomeDemoEngine(homeDemoLayer);
