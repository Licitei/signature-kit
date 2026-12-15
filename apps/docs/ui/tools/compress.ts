import { docsClientLayer } from "../docs-client";
import { Command, Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { LocalClient } from "@signature-kit/browser/client";
import type { LocalError } from "@signature-kit/engine/rpc";
import { Effect, Layer, Schema } from "effect";
import { Button } from "../fluid/components/button";
import { Select } from "../fluid/components/select";
import { Slider } from "../fluid/components/slider";
import { cx } from "../styles";
import { kit } from "../styles/tools";
import { describeError, unexpectedMessage } from "../tool-client";
import { icon } from "../icons";
import { downloadLink, fileDrop, privacyNote, problemBanner, statList } from "./parts";
import {
  baseName,
  ChosenFiles,
  chosenFile,
  EngineState,
  formatBytes,
  isPdf,
  ObjectUrls,
  pdfBlob,
  takeRevision,
  ToolState,
  withDocument,
} from "./runtime";

const Result = Schema.Struct({
  url: Schema.String,
  name: Schema.String,
  inputBytes: Schema.Int,
  outputBytes: Schema.Int,
  imagesSeen: Schema.Int,
  imagesDownsampled: Schema.Int,
  streamsRecompressed: Schema.Int,
  duplicatesMerged: Schema.Int,
  objectsDropped: Schema.Int,
});
type Result = typeof Result.Type;

const Message = UiSchema.TaggedEnum({
  Warmed: { ok: Schema.Boolean },
  EngineFailed: {},
  ChoseFiles: { files: Schema.Array(Schema.instanceOf(File)) },
  ChangedDrag: { over: Schema.Boolean },
  ChangedQuality: { value: Schema.Finite },
  ChangedDpi: { value: Schema.String },
  RequestedCompress: {},
  Compressed: { result: Result },
  Failed: { message: Schema.String },
});

const Model = Schema.Struct({
  engine: EngineState,
  state: ToolState,
  fileName: Schema.NullOr(Schema.String),
  over: Schema.Boolean,
  quality: Schema.Int,
  dpi: Schema.Int,
  result: Schema.NullOr(Result),
  problem: Schema.NullOr(Schema.String),
});

const slot = "compress";
const dpiChoices = [72, 96, 150, 200, 300];

class Warm extends Command.Service<Warm>()("docs/compress/Warm", { success: Message }) {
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

class KeepPdf extends Command.Service<KeepPdf>()("docs/compress/Keep", {
  args: { file: Schema.instanceOf(File) },
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const files = yield* ChosenFiles;
      return ({ file }) => files.put(slot, file);
    }),
  );
}

class Compress extends Command.Service<Compress>()("docs/compress/Compress", {
  args: { quality: Schema.Int, dpi: Schema.Int, previous: Schema.NullOr(Schema.String) },
  success: Message,
  mode: "switch",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* LocalClient;
      const files = yield* ChosenFiles;
      const urls = yield* ObjectUrls;
      return ({ quality, dpi, previous }) =>
        Effect.gen(function* () {
          const file = yield* chosenFile(files, slot);
          const optimized = yield* withDocument(client, file, (revision) =>
            client.optimizePdf(revision, { jpegQuality: quality, maxImageDpi: dpi }),
          );
          const bytes = yield* takeRevision(client, optimized.revision);
          yield* urls.revoke(previous === null ? [] : [previous]);
          const url = yield* urls.make(pdfBlob(bytes));
          const stats = optimized.stats;
          return Message.Compressed({
            result: {
              url,
              name: `${baseName(file.name)}-comprimido.pdf`,
              inputBytes: file.size,
              outputBytes: bytes.byteLength,
              imagesSeen: stats.imagesSeen,
              imagesDownsampled: stats.imagesDownsampled,
              streamsRecompressed: stats.streamsRecompressed,
              duplicatesMerged: stats.duplicatesMerged,
              objectsDropped: stats.objectsDropped,
            },
          });
        }).pipe(
          Effect.catch((error: LocalError) =>
            Effect.succeed(
              Message.Failed({
                message:
                  error.code === "pdfOptimizeFailed"
                    ? "Não foi possível comprimir este PDF. PDFs assinados digitalmente não são alterados, para não invalidar a assinatura."
                    : describeError(error),
              }),
            ),
          ),
          Effect.catchDefect(() => Effect.succeed(Message.Failed({ message: unexpectedMessage }))),
        );
    }),
  );
}

const saving = (result: Result) =>
  result.inputBytes === 0 ? 0 : 1 - result.outputBytes / result.inputBytes;

const CompressDef = Html.component({
  name: "CompressTool",
  props: Schema.Struct({}),
  model: Model,
  message: Message,
});

const CompressView = CompressDef.make({
  init: ($) =>
    $.set({
      engine: "starting",
      state: "idle",
      fileName: null,
      over: false,
      quality: 75,
      dpi: 150,
      result: null,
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
        return $.evolve({ over: false, state: "failed", problem: "Escolha um arquivo PDF." });
      return $.evolve({
        over: false,
        fileName: file.name,
        state: "working",
        problem: null,
      }).run(
        KeepPdf.make({ file }),
        Compress.make({
          quality: $.model.quality,
          dpi: $.model.dpi,
          previous: $.model.result?.url ?? null,
        }),
      );
    },
    ChangedQuality: ($, { value }) => $.evolve({ quality: Math.round(value) }),
    ChangedDpi: ($, { value }) => $.evolve({ dpi: Number(value) }),
    RequestedCompress: ($) =>
      $.model.fileName === null
        ? $.evolve({ state: "failed", problem: "Escolha um arquivo PDF." })
        : $.evolve({ state: "working", problem: null }).run(
            Compress.make({
              quality: $.model.quality,
              dpi: $.model.dpi,
              previous: $.model.result?.url ?? null,
            }),
          ),
    Compressed: ($, { result }) => $.evolve({ state: "done", result }),
    Failed: ($, { message }) => $.evolve({ state: "failed", problem: message }),
  },
  view: (h, model) => {
    const result = model.result;
    return h.section
      .attr("class", cx("ph-no-capture", kit.panel))
      .attr("data-analytics-sensitive", "true")
      .attr("data-tool", "compress")
      .attr("data-state", model.state)
      .attr("data-engine", model.engine)
      .children(
        h.h2.attr("class", cx(kit.heading)).children("Comprimir um PDF"),
        privacyNote(h, "O PDF é processado no seu navegador. Nada é enviado."),
        h.div.attr("class", cx(kit.split)).children(
          h.div.attr("class", cx(kit.controls)).children(
            fileDrop(h, {
              id: "tool-compress-pdf",
              accept: "application/pdf,.pdf",
              glyph: "compress",
              title: model.fileName ?? "Solte o PDF aqui",
              hint: "ou clique para escolher um arquivo .pdf",
              action: model.fileName === null ? "Escolher" : "Trocar",
              over: model.over,
              onFiles: (files) => Message.ChoseFiles({ files }),
              onOver: (over) => Message.ChangedDrag({ over }),
            }),
            Slider(h, {
              key: "quality",
              props: {
                id: "tool-compress-quality",
                label: "Qualidade das imagens JPEG",
                value: model.quality,
                min: 10,
                max: 95,
                step: 5,
                showValue: true,
              },
              onEmit: { RequestedValue: ({ value }) => Message.ChangedQuality({ value }) },
            }),
            Select(h, {
              key: "dpi",
              props: {
                id: "tool-compress-dpi",
                label: "Resolução máxima das imagens",
                value: String(model.dpi),
                items: dpiChoices.map((dpi) => ({
                  value: String(dpi),
                  label: `${dpi} DPI${dpi === 150 ? " (recomendado)" : ""}`,
                })),
              },
              onPick: (value) => Message.ChangedDpi({ value }),
            }),
            Button(h, {
              onPress: Message.RequestedCompress(),
              loading: model.state === "working",
              disabled: model.fileName === null,
              leadingIcon: icon(h, "compress"),
              children: result === null ? "Comprimir PDF" : "Comprimir de novo",
            }).attr("data-compress-run", ""),
          ),
          h.div
            .attr("class", cx(kit.column))
            .attr("role", "status")
            .attr("aria-live", "polite")
            .children(
              problemBanner(h, "tool-compress-problem", model.problem),
              result === null
                ? h.p
                    .attr("class", cx(kit.note))
                    .children(
                      model.state === "working"
                        ? "Recomprimindo imagens e removendo objetos repetidos…"
                        : "O tamanho antes e depois aparece aqui. Imagens acima da resolução escolhida são reduzidas e recomprimidas.",
                    )
                : h.div
                    .attr("class", cx(kit.column))
                    .attr("data-compress-result", "")
                    .attr("data-input-bytes", String(result.inputBytes))
                    .attr("data-output-bytes", String(result.outputBytes))
                    .children(
                      statList(h, [
                        ["Antes", formatBytes(result.inputBytes)],
                        ["Depois", formatBytes(result.outputBytes)],
                        [
                          "Redução",
                          saving(result) > 0
                            ? `${(saving(result) * 100).toLocaleString("pt-BR", { maximumFractionDigits: 1 })}%`
                            : "Nenhuma",
                        ],
                        [
                          "Imagens reduzidas",
                          `${result.imagesDownsampled} de ${result.imagesSeen}`,
                        ],
                        ["Fluxos recomprimidos", String(result.streamsRecompressed)],
                        ["Objetos duplicados unidos", String(result.duplicatesMerged)],
                      ]),
                      saving(result) > 0
                        ? null
                        : h.p
                            .attr("class", cx(kit.note))
                            .children(
                              "Este PDF já estava enxuto. Tente uma qualidade ou resolução menor, ou use o arquivo original.",
                            ),
                      h.div.attr("class", cx(kit.actions)).children(
                        downloadLink(h, {
                          href: result.url,
                          name: result.name,
                          label: "Baixar PDF comprimido",
                        }),
                      ),
                    ),
            ),
        ),
      );
  },
});

export const CompressTool = Component.provide(
  CompressView,
  Layer.mergeAll(Warm.layer, KeepPdf.layer, Compress.layer).pipe(
    // [allow-provide: docs tool component assembly]
    Layer.provide([docsClientLayer, ChosenFiles.layer, ObjectUrls.layer]),
  ),
  { onFailure: () => Message.EngineFailed(), server: false },
);
