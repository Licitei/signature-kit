import { Command, Component, UiSchema } from "@effect/ui";
import { Html } from "@effect/ui/html";
import { Effect, Layer, Schema } from "effect";
import { CodeBlock } from "../fluid/components/code-block";
import { PdfCoreExtractor } from "../pdf-core-extraction";
import { cx } from "../styles";
import { kit } from "../styles/tools";
import { downloadLink, fileDrop, privacyNote, problemBanner, statList } from "./parts";
import { baseName, EngineState, isPdf, ObjectUrls, ToolState } from "./runtime";

const Message = UiSchema.TaggedEnum({
  Warmed: { ok: Schema.Boolean },
  EngineFailed: {},
  ChoseFiles: { files: Schema.Array(Schema.instanceOf(File)) },
  ChangedDrag: { over: Schema.Boolean },
  Extracted: {
    markdown: Schema.String,
    pages: Schema.Int,
    emptyPages: Schema.Int,
    elapsed: Schema.Finite,
    url: Schema.String,
    name: Schema.String,
  },
  Failed: { message: Schema.String },
});

const Model = Schema.Struct({
  engine: EngineState,
  state: ToolState,
  fileName: Schema.NullOr(Schema.String),
  over: Schema.Boolean,
  markdown: Schema.String,
  pages: Schema.Int,
  emptyPages: Schema.Int,
  elapsed: Schema.Finite,
  url: Schema.NullOr(Schema.String),
  name: Schema.String,
  problem: Schema.NullOr(Schema.String),
});

class Warm extends Command.Service<Warm>()("docs/markdown/Warm", { success: Message }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const extractor = yield* PdfCoreExtractor;
      return () => extractor.warm.pipe(Effect.map((ok) => Message.Warmed({ ok })));
    }),
  );
}

class ExtractDocument extends Command.Service<ExtractDocument>()("docs/markdown/Extract", {
  args: { file: Schema.instanceOf(File), previous: Schema.NullOr(Schema.String) },
  success: Message,
  mode: "switch",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const extractor = yield* PdfCoreExtractor;
      const urls = yield* ObjectUrls;
      return ({ file, previous }) =>
        Effect.gen(function* () {
          yield* urls.revoke(previous === null ? [] : [previous]);
          const result = yield* extractor.extract(file, "all");
          if (result._tag === "Failed")
            return Message.Failed({ message: "Não foi possível extrair texto deste PDF." });
          const markdown = result.pages
            .map((page) => page.trim())
            .filter((page) => page !== "")
            .join("\n\n---\n\n");
          const url = yield* urls.make(
            new Blob([markdown], { type: "text/markdown;charset=utf-8" }),
          );
          return Message.Extracted({
            markdown,
            pages: result.pages.length,
            emptyPages: result.pages.filter((page) => page.trim() === "").length,
            elapsed: result.elapsed,
            url,
            name: `${baseName(file.name)}.md`,
          });
        });
    }),
  );
}

const MarkdownDef = Html.component({
  name: "MarkdownTool",
  props: Schema.Struct({}),
  model: Model,
  message: Message,
});

const MarkdownView = MarkdownDef.make({
  init: ($) =>
    $.set({
      engine: "starting",
      state: "idle",
      fileName: null,
      over: false,
      markdown: "",
      pages: 0,
      emptyPages: 0,
      elapsed: 0,
      url: null,
      name: "",
      problem: null,
    }).run(Warm.make()),
  update: {
    Warmed: ($, { ok }) => $.evolve({ engine: ok ? "ready" : "failed" }),
    EngineFailed: ($) =>
      $.evolve({
        engine: "failed",
        state: "failed",
        problem: "Não foi possível iniciar o motor de PDF. Recarregue a página.",
      }),
    ChangedDrag: ($, { over }) => $.evolve({ over }),
    ChoseFiles: ($, { files }) => {
      const [file] = files;
      if (file === undefined) return $.evolve({ over: false });
      if (!isPdf(file))
        return $.evolve({ over: false, state: "failed", problem: "Escolha um arquivo PDF." });
      return $.evolve({
        over: false,
        fileName: file.name,
        state: "working",
        problem: null,
      }).run(ExtractDocument.make({ file, previous: $.model.url }));
    },
    Extracted: ($, message) =>
      $.evolve({
        state: "done",
        markdown: message.markdown,
        pages: message.pages,
        emptyPages: message.emptyPages,
        elapsed: message.elapsed,
        url: message.url,
        name: message.name,
      }),
    Failed: ($, { message }) => $.evolve({ state: "failed", problem: message, url: null }),
  },
  view: (h, model) =>
    h.section
      .attr("class", cx("ph-no-capture", kit.panel))
      .attr("data-analytics-sensitive", "true")
      .attr("data-tool", "markdown")
      .attr("data-state", model.state)
      .attr("data-engine", model.engine)
      .children(
        h.h2.attr("class", cx(kit.heading)).children("Converter PDF em Markdown"),
        privacyNote(h, "O PDF é lido no seu navegador pelo pdf-core. Nada é enviado."),
        fileDrop(h, {
          id: "tool-markdown-pdf",
          accept: "application/pdf,.pdf",
          glyph: "markdown",
          title: model.fileName ?? "Solte o PDF aqui",
          hint: "ou clique para escolher um arquivo .pdf",
          action: model.fileName === null ? "Escolher" : "Trocar",
          over: model.over,
          onFiles: (files) => Message.ChoseFiles({ files }),
          onOver: (over) => Message.ChangedDrag({ over }),
        }),
        h.div
          .attr("role", "status")
          .attr("aria-live", "polite")
          .children(
            problemBanner(h, "tool-markdown-problem", model.problem),
            model.state === "working"
              ? h.p.attr("class", cx(kit.note)).children("Extraindo o texto de todas as páginas…")
              : null,
          ),
        model.state !== "done" || model.url === null
          ? null
          : h.div.attr("class", cx(kit.column)).children(
              statList(h, [
                ["Páginas", String(model.pages)],
                ["Sem texto selecionável", String(model.emptyPages)],
                [
                  "Tempo",
                  `${model.elapsed.toLocaleString("pt-BR", { maximumFractionDigits: 0 })} ms`,
                ],
              ]),
              model.markdown === ""
                ? h.p
                    .attr("class", cx(kit.note))
                    .children(
                      "Nenhuma página tem texto selecionável. PDFs escaneados precisam de OCR, que esta ferramenta não faz.",
                    )
                : h.div
                    .attr("class", cx(kit.markdown))
                    .attr("data-markdown-output", "")
                    .children(
                      CodeBlock(h, {
                        key: model.url,
                        code: model.markdown,
                        title: model.name,
                        language: "markdown",
                        wrap: true,
                      }),
                    ),
              h.div.attr("class", cx(kit.actions)).children(
                downloadLink(h, {
                  href: model.url,
                  name: model.name,
                  label: "Baixar arquivo .md",
                }),
              ),
            ),
      ),
});

export const MarkdownTool = Component.provide(
  MarkdownView,
  Layer.mergeAll(Warm.layer, ExtractDocument.layer).pipe(
    // [allow-provide: docs tool component assembly]
    Layer.provide([PdfCoreExtractor.layer, ObjectUrls.layer]),
  ),
  { onFailure: () => Message.EngineFailed(), server: false, local: true },
);
