import { docsClientLayer } from "../docs-client";
import { Command, Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { LocalClient } from "@signature-kit/browser/client";
import type { LocalError } from "@signature-kit/engine/rpc";
import { Effect, Layer, Schema } from "effect";
import { Button } from "../fluid/components/button";
import { Field, FieldDescription, FieldLabel } from "../fluid/components/field";
import { Input } from "../fluid/components/input";
import { Select } from "../fluid/components/select";
import { Slider } from "../fluid/components/slider";
import { cx } from "../styles";
import { kit } from "../styles/tools";
import { describeError, unexpectedMessage } from "../tool-client";
import { icon } from "../icons";
import { downloadLink, fileDrop, privacyNote, problemBanner } from "./parts";
import {
  baseName,
  bitmapBlob,
  ChosenFiles,
  chosenFile,
  EngineState,
  formatBytes,
  ImageFormat,
  isPdf,
  ObjectUrls,
  ToolState,
  withDocument,
} from "./runtime";

const Image = Schema.Struct({
  url: Schema.String,
  name: Schema.String,
  type: ImageFormat,
  bytes: Schema.Int,
  width: Schema.Int,
  height: Schema.Int,
});

const Message = UiSchema.TaggedEnum({
  Warmed: { ok: Schema.Boolean },
  EngineFailed: {},
  ChoseFiles: { files: Schema.Array(Schema.instanceOf(File)) },
  ChangedDrag: { over: Schema.Boolean },
  Opened: { pageCount: Schema.Int },
  ChangedFormat: { value: Schema.String },
  ChangedDpi: { value: Schema.String },
  ChangedQuality: { value: Schema.Finite },
  ChangedPages: { value: Schema.String },
  RequestedConvert: {},
  Converted: { images: Schema.Array(Image) },
  Failed: { message: Schema.String },
});

const Model = Schema.Struct({
  engine: EngineState,
  state: ToolState,
  fileName: Schema.NullOr(Schema.String),
  over: Schema.Boolean,
  pageCount: Schema.Int,
  format: ImageFormat,
  dpi: Schema.Int,
  quality: Schema.Int,
  pages: Schema.String,
  images: Schema.Array(Image),
  problem: Schema.NullOr(Schema.String),
});

const slot = "images";
const dpiChoices = [72, 96, 150, 200, 300];
const formats: ReadonlyArray<{ readonly value: ImageFormat; readonly label: string }> = [
  { value: "image/jpeg", label: "JPG" },
  { value: "image/png", label: "PNG" },
];

const pageRange = (part: string, pageCount: number) => {
  const match = /^\s*(\d+)\s*(?:-\s*(\d+)\s*)?$/.exec(part);
  if (match === null) return null;
  const start = Number(match[1]);
  const end = match[2] === undefined ? start : Number(match[2]);
  return start < 1 || end < start || end > pageCount ? null : { start, end };
};

const addPageRange = (pages: Set<number>, part: string, pageCount: number) => {
  const range = pageRange(part, pageCount);
  if (range === null) return false;
  for (const offset of Array.from({ length: range.end - range.start + 1 }, (_, index) => index))
    pages.add(range.start + offset - 1);
  return true;
};

export const parsePages = (text: string, pageCount: number): ReadonlyArray<number> | null => {
  if (text.trim() === "") return Array.from({ length: pageCount }, (_, index) => index);
  const pages = new Set<number>();
  return text.split(",").every((part) => addPageRange(pages, part, pageCount)) ? [...pages] : null;
};

class Warm extends Command.Service<Warm>()("docs/images/Warm", { success: Message }) {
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

class OpenPdf extends Command.Service<OpenPdf>()("docs/images/Open", {
  args: { file: Schema.instanceOf(File) },
  success: Message,
  mode: "switch",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* LocalClient;
      const files = yield* ChosenFiles;
      return ({ file }) =>
        files.put(slot, file).pipe(
          Effect.andThen(
            withDocument(client, file, (revision) => client.inspectPdf(revision.handle)),
          ),
          Effect.map((inspection) => Message.Opened({ pageCount: inspection.pageCount })),
          Effect.catch((error: LocalError) =>
            Effect.succeed(Message.Failed({ message: describeError(error) })),
          ),
          Effect.catchDefect(() => Effect.succeed(Message.Failed({ message: unexpectedMessage }))),
        );
    }),
  );
}

class Convert extends Command.Service<Convert>()("docs/images/Convert", {
  args: {
    pages: Schema.Array(Schema.Int),
    format: ImageFormat,
    dpi: Schema.Int,
    quality: Schema.Int,
    previous: Schema.Array(Schema.String),
  },
  success: Message,
  mode: "switch",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* LocalClient;
      const files = yield* ChosenFiles;
      const urls = yield* ObjectUrls;
      return ({ pages, format, dpi, quality, previous }) =>
        Effect.gen(function* () {
          const file = yield* chosenFile(files, slot);
          yield* urls.revoke(previous);
          const extension = format === "image/jpeg" ? "jpg" : "png";
          const images = yield* withDocument(client, file, (revision) =>
            Effect.forEach(pages, (pageIndex) =>
              client.renderPage({ handle: revision.handle, pageIndex, scale: dpi / 72 }).pipe(
                Effect.flatMap((page) =>
                  bitmapBlob(page, format, quality / 100).pipe(
                    Effect.flatMap((blob) =>
                      urls.make(blob).pipe(
                        Effect.map((url) => ({
                          url,
                          name: `${baseName(file.name)}-pagina-${pageIndex + 1}.${extension}`,
                          type: format,
                          bytes: blob.size,
                          width: page.width,
                          height: page.height,
                        })),
                      ),
                    ),
                  ),
                ),
              ),
            ),
          );
          return Message.Converted({ images });
        }).pipe(
          Effect.catch((error: LocalError) =>
            Effect.succeed(Message.Failed({ message: describeError(error) })),
          ),
          Effect.catchDefect(() => Effect.succeed(Message.Failed({ message: unexpectedMessage }))),
        );
    }),
  );
}

const ImagesDef = Html.component({
  name: "ImagesTool",
  props: Schema.Struct({}),
  model: Model,
  message: Message,
});

const ImagesView = ImagesDef.make({
  init: ($) =>
    $.set({
      engine: "starting",
      state: "idle",
      fileName: null,
      over: false,
      pageCount: 0,
      format: "image/jpeg",
      dpi: 150,
      quality: 85,
      pages: "",
      images: [],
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
        pageCount: 0,
        pages: "",
        problem: null,
      }).run(OpenPdf.make({ file }));
    },
    Opened: ($, { pageCount }) => $.evolve({ state: "idle", pageCount }),
    ChangedFormat: ($, { value }) =>
      $.evolve({ format: formats.find((entry) => entry.value === value)?.value ?? $.model.format }),
    ChangedDpi: ($, { value }) => $.evolve({ dpi: Number(value) }),
    ChangedQuality: ($, { value }) => $.evolve({ quality: Math.round(value) }),
    ChangedPages: ($, { value }) => $.evolve({ pages: value }),
    RequestedConvert: ($) => {
      if ($.model.pageCount === 0)
        return $.evolve({ state: "failed", problem: "Escolha um arquivo PDF." });
      const pages = parsePages($.model.pages, $.model.pageCount);
      if (pages === null || pages.length === 0)
        return $.evolve({
          state: "failed",
          problem: `Informe páginas entre 1 e ${$.model.pageCount}, como 1-3, 5.`,
        });
      return $.evolve({ state: "working", problem: null }).run(
        Convert.make({
          pages,
          format: $.model.format,
          dpi: $.model.dpi,
          quality: $.model.quality,
          previous: $.model.images.map((image) => image.url),
        }),
      );
    },
    Converted: ($, { images }) => $.evolve({ state: "done", images }),
    Failed: ($, { message }) => $.evolve({ state: "failed", problem: message }),
  },
  view: (h, model) =>
    h.section
      .attr("class", cx("ph-no-capture", kit.panel))
      .attr("data-analytics-sensitive", "true")
      .attr("data-tool", "jpg")
      .attr("data-state", model.state)
      .attr("data-engine", model.engine)
      .children(
        h.h2.attr("class", cx(kit.heading)).children("Converter PDF em imagens"),
        privacyNote(h, "As páginas são desenhadas no seu navegador. Nada é enviado."),
        h.div.attr("class", cx(kit.split)).children(
          h.div.attr("class", cx(kit.controls)).children(
            fileDrop(h, {
              id: "tool-images-pdf",
              accept: "application/pdf,.pdf",
              glyph: "image",
              title: model.fileName ?? "Solte o PDF aqui",
              hint:
                model.pageCount === 0
                  ? "ou clique para escolher um arquivo .pdf"
                  : `${model.pageCount} ${model.pageCount === 1 ? "página" : "páginas"}`,
              action: model.fileName === null ? "Escolher" : "Trocar",
              over: model.over,
              onFiles: (files) => Message.ChoseFiles({ files }),
              onOver: (over) => Message.ChangedDrag({ over }),
            }),
            Select(h, {
              key: "format",
              props: {
                id: "tool-images-format",
                label: "Formato",
                value: model.format,
                items: formats,
              },
              onPick: (value) => Message.ChangedFormat({ value }),
            }),
            Select(h, {
              key: "dpi",
              props: {
                id: "tool-images-dpi",
                label: "Resolução",
                value: String(model.dpi),
                items: dpiChoices.map((dpi) => ({ value: String(dpi), label: `${dpi} DPI` })),
              },
              onPick: (value) => Message.ChangedDpi({ value }),
            }),
            model.format === "image/jpeg"
              ? Slider(h, {
                  key: "quality",
                  props: {
                    id: "tool-images-quality",
                    label: "Qualidade do JPG",
                    value: model.quality,
                    min: 40,
                    max: 100,
                    step: 5,
                    showValue: true,
                  },
                  onEmit: { RequestedValue: ({ value }) => Message.ChangedQuality({ value }) },
                })
              : null,
            Field(h, {
              children: [
                FieldLabel(h, { htmlFor: "tool-images-pages", children: ["Páginas"] }),
                Input(h, {
                  id: "tool-images-pages",
                  value: model.pages,
                  placeholder: "Todas",
                  describedBy: "tool-images-pages-hint",
                  onInput: (value) => Message.ChangedPages({ value }),
                }),
                FieldDescription(h, {
                  id: "tool-images-pages-hint",
                  children: ["Deixe em branco para todas, ou informe algo como 1-3, 5."],
                }),
              ],
            }),
            Button(h, {
              onPress: Message.RequestedConvert(),
              loading: model.state === "working",
              disabled: model.pageCount === 0,
              leadingIcon: icon(h, "image"),
              children: "Converter páginas",
            }).attr("data-images-run", ""),
          ),
          h.div
            .attr("class", cx(kit.column))
            .attr("role", "status")
            .attr("aria-live", "polite")
            .children(
              problemBanner(h, "tool-images-problem", model.problem),
              model.images.length === 0
                ? h.p
                    .attr("class", cx(kit.note))
                    .children(
                      model.state === "working"
                        ? "Desenhando as páginas…"
                        : "Cada página vira uma imagem que você baixa separadamente.",
                    )
                : h.ul
                    .attr("class", cx(kit.downloads))
                    .attr("data-images-output", String(model.images.length))
                    .children(
                      model.images.map((image) =>
                        h.li
                          .key(image.url)
                          .attr("class", cx(kit.download))
                          .attr("data-image-type", image.type)
                          .children(
                            h.span.children(
                              `${image.name} · ${image.width} × ${image.height} px · ${formatBytes(image.bytes)}`,
                            ),
                            downloadLink(h, {
                              href: image.url,
                              name: image.name,
                              label: "Baixar",
                              variant: "secondary",
                            }),
                          ),
                      ),
                    ),
            ),
        ),
      ),
});

export const ImagesTool = Component.provide(
  ImagesView,
  Layer.mergeAll(Warm.layer, OpenPdf.layer, Convert.layer).pipe(
    // [allow-provide: docs tool component assembly]
    Layer.provide([docsClientLayer, ChosenFiles.layer, ObjectUrls.layer]),
  ),
  { onFailure: () => Message.EngineFailed(), server: false },
);
