import { docsClientLayer } from "../docs-client";
import { Command, Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { LocalClient } from "@signature-kit/browser/client";
import type { LocalError, PdfTransformInput } from "@signature-kit/engine/rpc";
import { Effect, Layer, Schema } from "effect";
import { Button } from "../fluid/components/button";
import { cx } from "../styles";
import { kit } from "../styles/tools";
import { describeError, unexpectedMessage } from "../tool-client";
import { icon } from "../icons";
import { downloadLink, fileDrop, privacyNote, problemBanner, statList } from "./parts";
import {
  baseName,
  bitmapBlob,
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

const Rotation = Schema.Literals([0, 90, 180, 270]);
type Rotation = typeof Rotation.Type;

const Page = Schema.Struct({
  index: Schema.Int,
  rotation: Rotation,
  removed: Schema.Boolean,
  thumb: Schema.NullOr(Schema.String),
});
type Page = typeof Page.Type;

const Output = Schema.Struct({
  url: Schema.String,
  name: Schema.String,
  pages: Schema.Int,
  bytes: Schema.Int,
});
type Output = typeof Output.Type;

const Direction = Schema.Literals(["cw", "ccw"]);
type Direction = typeof Direction.Type;

const Message = UiSchema.TaggedEnum({
  Warmed: { ok: Schema.Boolean },
  EngineFailed: {},
  ChoseFiles: { files: Schema.Array(Schema.instanceOf(File)) },
  ChangedDrag: { over: Schema.Boolean },
  Rendered: { pages: Schema.Array(Page) },
  RotatedPage: { position: Schema.Int, direction: Direction },
  RotatedAll: { direction: Direction },
  ToggledPage: { position: Schema.Int },
  MovedPage: { position: Schema.Int, offset: Schema.Int },
  ResetPages: {},
  RequestedApply: {},
  Produced: { output: Output },
  Failed: { message: Schema.String },
});

const Model = Schema.Struct({
  engine: EngineState,
  state: ToolState,
  fileName: Schema.NullOr(Schema.String),
  over: Schema.Boolean,
  pages: Schema.Array(Page),
  output: Schema.NullOr(Output),
  problem: Schema.NullOr(Schema.String),
});

const slot = "organize";
const thumbLimit = 60;

class Warm extends Command.Service<Warm>()("docs/organize/Warm", { success: Message }) {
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

const failure = (error: LocalError) =>
  Message.Failed({
    message:
      error.code === "pdfTransformFailed"
        ? "Não foi possível alterar as páginas deste PDF. PDFs assinados digitalmente não são alterados, para não invalidar a assinatura."
        : describeError(error),
  });

class OpenPdf extends Command.Service<OpenPdf>()("docs/organize/Open", {
  args: { file: Schema.instanceOf(File), previous: Schema.Array(Schema.String) },
  success: Message,
  mode: "switch",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* LocalClient;
      const files = yield* ChosenFiles;
      const urls = yield* ObjectUrls;
      return ({ file, previous }) =>
        Effect.gen(function* () {
          yield* urls.revoke(previous);
          yield* files.put(slot, file);
          const pages = yield* withDocument(client, file, (revision) =>
            Effect.gen(function* () {
              const inspection = yield* client.inspectPdf(revision.handle);
              return yield* Effect.forEach(inspection.pages, (page, index) => {
                if (index >= thumbLimit)
                  return Effect.succeed<Page>({ index, rotation: 0, removed: false, thumb: null });
                const width = Math.abs(page.cropBox[2] - page.cropBox[0]) || 612;
                return client
                  .renderPage({
                    handle: revision.handle,
                    pageIndex: index,
                    scale: 220 / width,
                    priority: "thumbnail",
                  })
                  .pipe(
                    Effect.flatMap((bitmap) => bitmapBlob(bitmap, "image/jpeg", 0.8)),
                    Effect.flatMap(urls.make),
                    Effect.map((thumb): Page => ({ index, rotation: 0, removed: false, thumb })),
                  );
              });
            }),
          );
          return Message.Rendered({ pages });
        }).pipe(
          Effect.catch((error: LocalError) => Effect.succeed(failure(error))),
          Effect.catchDefect(() => Effect.succeed(Message.Failed({ message: unexpectedMessage }))),
        );
    }),
  );
}

type Step = PdfTransformInput["steps"][number];
const turns: ReadonlyArray<90 | 180 | 270> = [90, 180, 270];

const transformSteps = (pages: ReadonlyArray<Page>): PdfTransformInput["steps"] => {
  const kept = pages.filter((page) => !page.removed);
  const rotations = turns.flatMap((degrees): ReadonlyArray<Step> => {
    const [first, ...rest] = kept
      .filter((page) => page.rotation === degrees)
      .map((page) => ({ start: page.index, end: page.index }));
    return first === undefined ? [] : [{ op: "rotate", degrees, pages: [first, ...rest] }];
  });
  const [first, ...rest] = kept.map((page) => ({ start: page.index, end: page.index }));
  return first === undefined
    ? rotations
    : [...rotations, { op: "select", ranges: [first, ...rest] }];
};

class ApplyOrganize extends Command.Service<ApplyOrganize>()("docs/organize/Apply", {
  args: {
    pages: Schema.Array(Page),
    previous: Schema.NullOr(Schema.String),
  },
  success: Message,
  mode: "switch",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* LocalClient;
      const files = yield* ChosenFiles;
      const urls = yield* ObjectUrls;
      return ({ pages, previous }) =>
        Effect.gen(function* () {
          const file = yield* chosenFile(files, slot);
          const name = baseName(file.name);
          yield* urls.revoke(previous === null ? [] : [previous]);
          const kept = pages.filter((page) => !page.removed).length;
          const bytes = yield* withDocument(client, file, (revision) =>
            client
              .transformPdf(revision, transformSteps(pages))
              .pipe(Effect.flatMap(({ revision: organized }) => takeRevision(client, organized))),
          );
          const url = yield* urls.make(pdfBlob(bytes));
          return Message.Produced({
            output: {
              url,
              name: `${name}-organizado.pdf`,
              pages: kept,
              bytes: bytes.byteLength,
            },
          });
        }).pipe(
          Effect.catch((error: LocalError) => Effect.succeed(failure(error))),
          Effect.catchDefect(() => Effect.succeed(Message.Failed({ message: unexpectedMessage }))),
        );
    }),
  );
}

const rotateBy = (rotation: Rotation, direction: Direction): Rotation =>
  direction === "cw"
    ? rotation === 0
      ? 90
      : rotation === 90
        ? 180
        : rotation === 180
          ? 270
          : 0
    : rotation === 0
      ? 270
      : rotation === 270
        ? 180
        : rotation === 180
          ? 90
          : 0;

const urlsOf = (model: { readonly pages: ReadonlyArray<Page> }) =>
  model.pages.flatMap((page) => (page.thumb === null ? [] : [page.thumb]));

const OrganizeDef = Html.component({
  name: "OrganizeTool",
  props: Schema.Struct({}),
  model: Model,
  message: Message,
});

const OrganizeView = OrganizeDef.make({
  init: ($) =>
    $.set({
      engine: "starting",
      state: "idle",
      fileName: null,
      over: false,
      pages: [],
      output: null,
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
        pages: [],
        output: null,
        problem: null,
      }).run(
        OpenPdf.make({
          file,
          previous: [...urlsOf($.model), ...($.model.output === null ? [] : [$.model.output.url])],
        }),
      );
    },
    Rendered: ($, { pages }) => $.evolve({ state: "idle", pages }),
    RotatedPage: ($, { position, direction }) =>
      $.evolve({
        output: null,
        pages: (pages) =>
          pages.map((page, index) =>
            index === position ? { ...page, rotation: rotateBy(page.rotation, direction) } : page,
          ),
      }),
    RotatedAll: ($, { direction }) =>
      $.evolve({
        output: null,
        pages: (pages) =>
          pages.map((page) =>
            page.removed ? page : { ...page, rotation: rotateBy(page.rotation, direction) },
          ),
      }),
    ToggledPage: ($, { position }) =>
      $.evolve({
        output: null,
        pages: (pages) =>
          pages.map((page, index) =>
            index === position ? { ...page, removed: !page.removed } : page,
          ),
      }),
    MovedPage: ($, { position, offset }) =>
      $.evolve({
        output: null,
        pages: (pages) => {
          const target = position + offset;
          const moving = pages[position];
          const other = pages[target];
          if (moving === undefined || other === undefined) return pages;
          return pages.map((page, index) =>
            index === position ? other : index === target ? moving : page,
          );
        },
      }),
    ResetPages: ($) =>
      $.evolve({
        output: null,
        pages: (pages) =>
          [...pages]
            .sort((left, right) => left.index - right.index)
            .map((page) => ({ ...page, rotation: 0, removed: false })),
      }),
    RequestedApply: ($) => {
      if ($.model.pages.length === 0)
        return $.evolve({ state: "failed", problem: "Escolha um arquivo PDF." });
      if ($.model.pages.every((page) => page.removed))
        return $.evolve({ state: "failed", problem: "Mantenha pelo menos uma página." });
      return $.evolve({ state: "working", problem: null }).run(
        ApplyOrganize.make({
          pages: $.model.pages,
          previous: $.model.output?.url ?? null,
        }),
      );
    },
    Produced: ($, { output }) => $.evolve({ state: "done", output }),
    Failed: ($, { message }) => $.evolve({ state: "failed", problem: message }),
  },
  view: (h, model) => {
    const kept = model.pages.filter((page) => !page.removed).length;
    const busy = model.state === "working";
    const output = model.output;
    return h.section
      .attr("class", cx("ph-no-capture", kit.panel))
      .attr("data-analytics-sensitive", "true")
      .attr("data-tool", "organize")
      .attr("data-state", model.state)
      .attr("data-engine", model.engine)
      .children(
        h.h2.attr("class", cx(kit.heading)).children("Organizar e girar páginas de um PDF"),
        privacyNote(h, "O PDF é reorganizado no seu navegador. Nada é enviado."),
        fileDrop(h, {
          id: "tool-organize-pdf",
          accept: "application/pdf,.pdf",
          glyph: "sliders",
          title: model.fileName ?? "Solte o PDF aqui",
          hint:
            model.pages.length === 0
              ? "ou clique para escolher um arquivo .pdf"
              : `${model.pages.length} páginas · ${kept} mantidas`,
          action: model.fileName === null ? "Escolher" : "Trocar",
          over: model.over,
          onFiles: (files) => Message.ChoseFiles({ files }),
          onOver: (over) => Message.ChangedDrag({ over }),
        }),
        h.div
          .attr("role", "status")
          .attr("aria-live", "polite")
          .children(problemBanner(h, "tool-organize-problem", model.problem)),
        model.pages.length === 0
          ? h.p
              .attr("class", cx(kit.note))
              .children(
                busy
                  ? "Lendo o PDF e desenhando as páginas…"
                  : "As miniaturas aparecem aqui. Gire 90° para esquerda ou direita, reordene ou remova páginas antes de baixar.",
              )
          : h.ol
              .attr("class", cx(kit.pages))
              .attr("data-organize-pages", String(model.pages.length))
              .children(
                model.pages.map((page, position) =>
                  h.li
                    .key(String(page.index))
                    .attr("class", cx(kit.page, page.removed && kit.pageRemoved))
                    .attr("data-page", String(page.index + 1))
                    .attr("data-rotation", String(page.rotation))
                    .attr("data-removed", String(page.removed))
                    .children(
                      h.div
                        .attr("class", cx(kit.thumbFrame))
                        .style({ minHeight: "0", overflow: "hidden" })
                        .children(
                          page.thumb === null
                            ? h.span.attr("class", cx(kit.thumbGhost))
                            : h.img
                                .attr("class", cx(kit.thumb))
                                .attr("src", page.thumb)
                                .attr("alt", `Página ${page.index + 1}`)
                                .style({
                                  width: "auto",
                                  height: "auto",
                                  maxWidth: "100%",
                                  maxHeight: "100%",
                                  objectFit: "contain",
                                  transform: `rotate(${page.rotation}deg)`,
                                }),
                        ),
                      h.span.children(
                        page.rotation === 0
                          ? `Página ${page.index + 1}`
                          : `Página ${page.index + 1} · ${page.rotation}°`,
                      ),
                      h.div.attr("class", cx(kit.pageButtons)).children(
                        Button(h, {
                          variant: "ghost",
                          size: "icon-compact",
                          label: `Girar a página ${page.index + 1} para a esquerda`,
                          onPress: Message.RotatedPage({ position, direction: "ccw" }),
                          children: "↺",
                        }).attr("data-organize-ccw", String(page.index + 1)),
                        Button(h, {
                          variant: "ghost",
                          size: "icon-compact",
                          label: `Girar a página ${page.index + 1} para a direita`,
                          onPress: Message.RotatedPage({ position, direction: "cw" }),
                          children: "↻",
                        }).attr("data-organize-cw", String(page.index + 1)),
                      ),
                      h.div.attr("class", cx(kit.pageButtons)).children(
                        Button(h, {
                          variant: "ghost",
                          size: "icon-compact",
                          label: `Mover a página ${page.index + 1} para trás`,
                          disabled: position === 0,
                          onPress: Message.MovedPage({ position, offset: -1 }),
                          children: "←",
                        }).attr("data-organize-prev", String(page.index + 1)),
                        Button(h, {
                          variant: "ghost",
                          size: "icon-compact",
                          label: page.removed
                            ? `Manter a página ${page.index + 1}`
                            : `Remover a página ${page.index + 1}`,
                          active: page.removed,
                          onPress: Message.ToggledPage({ position }),
                          children: page.removed ? "+" : "×",
                        })
                          .attr("aria-pressed", page.removed ? "true" : "false")
                          .attr("data-organize-toggle", String(page.index + 1)),
                        Button(h, {
                          variant: "ghost",
                          size: "icon-compact",
                          label: `Mover a página ${page.index + 1} para frente`,
                          disabled: position === model.pages.length - 1,
                          onPress: Message.MovedPage({ position, offset: 1 }),
                          children: "→",
                        }).attr("data-organize-next", String(page.index + 1)),
                      ),
                    ),
                ),
              ),
        model.pages.length === 0
          ? null
          : h.div.attr("class", cx(kit.actions)).children(
              Button(h, {
                onPress: Message.RequestedApply(),
                loading: busy,
                leadingIcon: icon(h, "check"),
                children: "Aplicar alterações",
              }).attr("data-organize-run", ""),
              Button(h, {
                variant: "secondary",
                onPress: Message.RotatedAll({ direction: "cw" }),
                disabled: busy,
                children: "Girar todas 90°",
              }).attr("data-organize-rotate-all", ""),
              Button(h, {
                variant: "secondary",
                onPress: Message.ResetPages(),
                disabled: busy,
                children: "Restaurar",
              }).attr("data-organize-reset", ""),
            ),
        output === null
          ? null
          : h.div
              .attr("class", cx(kit.column))
              .attr("data-organize-result", "")
              .attr("data-organize-output-pages", String(output.pages))
              .children(
                statList(h, [
                  ["Páginas no arquivo", String(output.pages)],
                  ["Tamanho final", formatBytes(output.bytes)],
                ]),
                downloadLink(h, {
                  href: output.url,
                  name: output.name,
                  label: "Baixar PDF organizado",
                }),
              ),
      );
  },
});

export const OrganizeTool = Component.provide(
  OrganizeView,
  Layer.mergeAll(Warm.layer, OpenPdf.layer, ApplyOrganize.layer).pipe(
    // [allow-provide: docs tool component assembly]
    Layer.provide([docsClientLayer, ChosenFiles.layer, ObjectUrls.layer]),
  ),
  { onFailure: () => Message.EngineFailed(), server: false },
);
