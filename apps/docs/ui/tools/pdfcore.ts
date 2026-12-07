import { Command, Component, UiSchema } from "@effect/ui";
import { Html } from "@effect/ui/html";
import { Effect, Layer, Schema } from "effect";
import { Badge } from "../fluid/components/badge";
import { PdfCoreExtractor } from "../pdf-core-extraction";
import { cx } from "../styles";
import { kit, tools } from "../styles/tools";
import { icon } from "../tool-pages";
import { problemBanner } from "./parts";
import { EngineState, ToolState } from "./runtime";

const Message = UiSchema.TaggedEnum({
  Warmed: { ok: Schema.Boolean },
  EngineFailed: {},
  ChoseFiles: { files: Schema.Array(Schema.instanceOf(File)) },
  ChangedDrag: { over: Schema.Boolean },
  Extracted: { elapsed: Schema.Finite, markdown: Schema.String },
  FailedExtraction: {},
});

const Model = Schema.Struct({
  engine: EngineState,
  state: ToolState,
  fileName: Schema.NullOr(Schema.String),
  over: Schema.Boolean,
  elapsed: Schema.Finite,
  markdown: Schema.String,
});

const failedMessage = "Não foi possível extrair texto deste PDF.";

class Warm extends Command.Service<Warm>()("docs/pdfcore/Warm", { success: Message }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const extractor = yield* PdfCoreExtractor;
      return () => extractor.warm.pipe(Effect.map((ok) => Message.Warmed({ ok })));
    }),
  );
}

class ExtractFirstPage extends Command.Service<ExtractFirstPage>()(
  "docs/pdfcore/ExtractFirstPage",
  { args: { file: Schema.instanceOf(File) }, success: Message, mode: "switch" },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const extractor = yield* PdfCoreExtractor;
      return ({ file }) =>
        extractor
          .extract(file, "first")
          .pipe(
            Effect.map((result) =>
              result._tag === "Extracted"
                ? Message.Extracted({ elapsed: result.elapsed, markdown: result.pages[0] ?? "" })
                : Message.FailedExtraction(),
            ),
          );
    }),
  );
}

const PdfCoreDef = Html.component({
  name: "PdfCoreTool",
  model: Model,
  message: Message,
});

const PdfCoreView = PdfCoreDef.make({
  init: ($) =>
    $.set({
      engine: "starting",
      state: "idle",
      fileName: null,
      over: false,
      elapsed: 0,
      markdown: "",
    }).run(Warm.make()),
  update: {
    Warmed: ($, { ok }) => $.evolve({ engine: ok ? "ready" : "failed" }),
    EngineFailed: ($) => $.evolve({ engine: "failed", state: "failed" }),
    ChangedDrag: ($, { over }) => $.evolve({ over }),
    ChoseFiles: ($, { files }) => {
      const [file] = files;
      if (file === undefined) return $.evolve({ over: false });
      return $.evolve({ over: false, fileName: file.name, state: "working" }).run(
        ExtractFirstPage.make({ file }),
      );
    },
    Extracted: ($, { elapsed, markdown }) => $.evolve({ state: "done", elapsed, markdown }),
    FailedExtraction: ($) => $.evolve({ state: "failed", markdown: "" }),
  },
  view: (h, model) =>
    h.section
      .attr("class", cx("ph-no-capture", tools.bench))
      .attr("data-analytics-sensitive", "true")
      .attr("data-tool", "pdfcore")
      .attr("data-state", model.state)
      .attr("data-engine", model.engine)
      .children(
        h.label
          .attr("class", cx(tools.benchDrop, model.over && tools.benchDropOver))
          .attr("for", "tool-pdfcore-pdf")
          .dropTarget({ accepts: ["Files"], dropEffect: "copy" })
          .on("dragenter", () => Message.ChangedDrag({ over: true }))
          .on("dragleave", () => Message.ChangedDrag({ over: false }))
          .on("drop", ({ files }) => Message.ChoseFiles({ files }))
          .children(
            h.span.attr("class", cx(tools.benchGlyph)).children(icon(h, "file")),
            h.div
              .attr("class", cx(kit.grow))
              .children(
                h.strong
                  .attr("class", cx(tools.benchTitle))
                  .children(model.fileName ?? "Escolha um PDF"),
                h.p
                  .attr("class", cx(tools.benchHint))
                  .children("Extração em Markdown da primeira página"),
              ),
            Badge(h, {
              variant: "dot",
              color:
                model.engine === "failed" ? "red" : model.engine === "ready" ? "green" : "gray",
              size: "compact",
              children: [
                model.engine === "ready"
                  ? "Motor pronto"
                  : model.engine === "failed"
                    ? "Motor indisponível"
                    : "Carregando motor",
              ],
            }),
            h.input
              .attr("id", "tool-pdfcore-pdf")
              .attr("type", "file")
              .attr("accept", "application/pdf,.pdf")
              .attr("class", cx(kit.srOnly))
              .value("")
              .on("change", ({ files }) =>
                files.length === 0 ? undefined : Message.ChoseFiles({ files }),
              ),
          ),
        h.div
          .attr("role", "status")
          .attr("aria-live", "polite")
          .children(
            model.state === "working"
              ? h.p.attr("class", cx(tools.benchStat)).children("Extraindo texto…")
              : model.state === "done"
                ? h.p
                    .attr("class", cx(tools.benchStat))
                    .children(
                      `${model.elapsed.toLocaleString("pt-BR", { maximumFractionDigits: 2 })} ms · primeira página`,
                    )
                : null,
          ),
        problemBanner(
          h,
          "tool-pdfcore-problem",
          model.state === "failed"
            ? model.engine === "failed"
              ? "Não foi possível iniciar o motor de PDF. Recarregue a página."
              : failedMessage
            : null,
        ),
        model.state === "done"
          ? h.pre
              .attr("class", cx(tools.benchText, tools.extractionText))
              .attr("data-pdf-core-markdown", "")
              .children(
                model.markdown.trim() === ""
                  ? "A primeira página não contém texto selecionável."
                  : model.markdown,
              )
          : null,
      ),
});

export const PdfCoreTool = Component.provide(
  PdfCoreView,
  // [allow-provide: docs tool component assembly]
  Layer.mergeAll(Warm.layer, ExtractFirstPage.layer).pipe(Layer.provide(PdfCoreExtractor.layer)),
  { onFailure: () => Message.EngineFailed(), server: false },
);
