import { docsClientLayer } from "../docs-client";
import { Command, Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { LocalClient } from "@signature-kit/browser/client";
import type { LocalError, PdfTransformInput } from "@signature-kit/engine/rpc";
import { Effect, Layer, Schema } from "effect";
import { Button } from "../fluid/components/button";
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

const Output = Schema.Struct({ url: Schema.String, name: Schema.String, pages: Schema.Int });

const Mode = Schema.Literals(["organize", "split"]);

const Message = UiSchema.TaggedEnum({
  Warmed: { ok: Schema.Boolean },
  EngineFailed: {},
  ChoseFiles: { files: Schema.Array(Schema.instanceOf(File)) },
  ChangedDrag: { over: Schema.Boolean },
  Rendered: { pages: Schema.Array(Page) },
  RotatedPage: { position: Schema.Int },
  ToggledPage: { position: Schema.Int },
  MovedPage: { position: Schema.Int, offset: Schema.Int },
  ChangedEvery: { value: Schema.Finite },
  Requested: { mode: Mode },
  Produced: { outputs: Schema.Array(Output) },
  Failed: { message: Schema.String },
});

const Model = Schema.Struct({
  engine: EngineState,
  state: ToolState,
  fileName: Schema.NullOr(Schema.String),
  over: Schema.Boolean,
  pages: Schema.Array(Page),
  every: Schema.Int,
  outputs: Schema.Array(Output),
  problem: Schema.NullOr(Schema.String),
});

const slot = "split";
const thumbLimit = 60;

class Warm extends Command.Service<Warm>()("docs/split/Warm", { success: Message }) {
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
      error.code === "pdfTransformFailed" || error.code === "pdfSplitFailed"
        ? "Não foi possível alterar as páginas deste PDF. PDFs assinados digitalmente não são alterados, para não invalidar a assinatura."
        : describeError(error),
  });

class OpenPdf extends Command.Service<OpenPdf>()("docs/split/Open", {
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

class Produce extends Command.Service<Produce>()("docs/split/Produce", {
  args: {
    mode: Mode,
    pages: Schema.Array(Page),
    every: Schema.Int,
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
      return ({ mode, pages, every, previous }) =>
        Effect.gen(function* () {
          const file = yield* chosenFile(files, slot);
          const name = baseName(file.name);
          yield* urls.revoke(previous);
          const kept = pages.filter((page) => !page.removed).length;
          const outputs = yield* withDocument(client, file, (revision) =>
            Effect.acquireUseRelease(
              client.transformPdf(revision, transformSteps(pages)),
              ({ revision: organized }) =>
                mode === "organize"
                  ? takeRevision(client, organized).pipe(
                      Effect.flatMap((bytes) => urls.make(pdfBlob(bytes))),
                      Effect.map((url) => [{ url, name: `${name}-paginas.pdf`, pages: kept }]),
                    )
                  : client.splitPdf(organized, { kind: "everyPages", pages: every }).pipe(
                      Effect.flatMap(({ revisions }) =>
                        Effect.forEach(revisions, (part, index) =>
                          takeRevision(client, part).pipe(
                            Effect.flatMap((bytes) => urls.make(pdfBlob(bytes))),
                            Effect.map((url) => ({
                              url,
                              name: `${name}-parte-${index + 1}.pdf`,
                              pages: Math.min(every, kept - index * every),
                            })),
                          ),
                        ),
                      ),
                    ),
              ({ revision: organized }) =>
                client.releaseDocument(organized.handle).pipe(Effect.ignore),
            ),
          );
          return Message.Produced({ outputs });
        }).pipe(
          Effect.catch((error: LocalError) => Effect.succeed(failure(error))),
          Effect.catchDefect(() => Effect.succeed(Message.Failed({ message: unexpectedMessage }))),
        );
    }),
  );
}

const nextRotation = (rotation: Rotation): Rotation =>
  rotation === 0 ? 90 : rotation === 90 ? 180 : rotation === 180 ? 270 : 0;

const urlsOf = (model: { readonly pages: ReadonlyArray<Page> }) =>
  model.pages.flatMap((page) => (page.thumb === null ? [] : [page.thumb]));

const SplitDef = Html.component({
  name: "SplitTool",
  props: Schema.Struct({}),
  model: Model,
  message: Message,
});

const SplitView = SplitDef.make({
  init: ($) =>
    $.set({
      engine: "starting",
      state: "idle",
      fileName: null,
      over: false,
      pages: [],
      every: 1,
      outputs: [],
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
        outputs: [],
        problem: null,
      }).run(
        OpenPdf.make({
          file,
          previous: [...urlsOf($.model), ...$.model.outputs.map((output) => output.url)],
        }),
      );
    },
    Rendered: ($, { pages }) =>
      $.evolve({ state: "idle", pages, every: Math.max(1, Math.ceil(pages.length / 2)) }),
    RotatedPage: ($, { position }) =>
      $.evolve({
        pages: (pages) =>
          pages.map((page, index) =>
            index === position ? { ...page, rotation: nextRotation(page.rotation) } : page,
          ),
      }),
    ToggledPage: ($, { position }) =>
      $.evolve({
        pages: (pages) =>
          pages.map((page, index) =>
            index === position ? { ...page, removed: !page.removed } : page,
          ),
      }),
    MovedPage: ($, { position, offset }) =>
      $.evolve({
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
    ChangedEvery: ($, { value }) => $.evolve({ every: Math.max(1, Math.round(value)) }),
    Requested: ($, { mode }) => {
      if ($.model.pages.length === 0)
        return $.evolve({ state: "failed", problem: "Escolha um arquivo PDF." });
      if ($.model.pages.every((page) => page.removed))
        return $.evolve({ state: "failed", problem: "Mantenha pelo menos uma página." });
      return $.evolve({ state: "working", problem: null }).run(
        Produce.make({
          mode,
          pages: $.model.pages,
          every: $.model.every,
          previous: $.model.outputs.map((output) => output.url),
        }),
      );
    },
    Produced: ($, { outputs }) => $.evolve({ state: "done", outputs }),
    Failed: ($, { message }) => $.evolve({ state: "failed", problem: message }),
  },
  view: (h, model) => {
    const kept = model.pages.filter((page) => !page.removed).length;
    const busy = model.state === "working";
    return h.section
      .attr("class", cx("ph-no-capture", kit.panel))
      .attr("data-analytics-sensitive", "true")
      .attr("data-tool", "split")
      .attr("data-state", model.state)
      .attr("data-engine", model.engine)
      .children(
        h.h2.attr("class", cx(kit.heading)).children("Dividir e organizar um PDF"),
        privacyNote(h, "O PDF é processado no seu navegador. Nada é enviado."),
        fileDrop(h, {
          id: "tool-split-pdf",
          accept: "application/pdf,.pdf",
          glyph: "scissors",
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
          .children(problemBanner(h, "tool-split-problem", model.problem)),
        model.pages.length === 0
          ? h.p
              .attr("class", cx(kit.note))
              .children(
                busy
                  ? "Lendo o PDF e desenhando as páginas…"
                  : "As páginas aparecem aqui. Gire, remova ou mude a ordem antes de baixar ou dividir.",
              )
          : h.ol
              .attr("class", cx(kit.pages))
              .attr("data-split-pages", String(model.pages.length))
              .children(
                model.pages.map((page, position) =>
                  h.li
                    .key(String(page.index))
                    .attr("class", cx(kit.page, page.removed && kit.pageRemoved))
                    .attr("data-page", String(page.index + 1))
                    .attr("data-removed", String(page.removed))
                    .children(
                      h.div.attr("class", cx(kit.thumbFrame)).children(
                        page.thumb === null
                          ? h.span.attr("class", cx(kit.thumbGhost))
                          : h.img
                              .attr("class", cx(kit.thumb))
                              .attr("src", page.thumb)
                              .attr("alt", `Página ${page.index + 1}`)
                              .style({ transform: `rotate(${page.rotation}deg)` }),
                      ),
                      h.span.children(`Página ${page.index + 1}`),
                      h.div.attr("class", cx(kit.pageButtons)).children(
                        Button(h, {
                          variant: "ghost",
                          size: "icon-compact",
                          label: `Mover a página ${page.index + 1} para trás`,
                          disabled: position === 0,
                          onPress: Message.MovedPage({ position, offset: -1 }),
                          children: "←",
                        }),
                        Button(h, {
                          variant: "ghost",
                          size: "icon-compact",
                          label: `Girar a página ${page.index + 1}`,
                          onPress: Message.RotatedPage({ position }),
                          children: "↻",
                        }),
                        Button(h, {
                          variant: "ghost",
                          size: "icon-compact",
                          label: page.removed
                            ? `Manter a página ${page.index + 1}`
                            : `Remover a página ${page.index + 1}`,
                          active: page.removed,
                          onPress: Message.ToggledPage({ position }),
                          children: page.removed ? "+" : "×",
                        }).attr("aria-pressed", page.removed ? "true" : "false"),
                        Button(h, {
                          variant: "ghost",
                          size: "icon-compact",
                          label: `Mover a página ${page.index + 1} para frente`,
                          disabled: position === model.pages.length - 1,
                          onPress: Message.MovedPage({ position, offset: 1 }),
                          children: "→",
                        }),
                      ),
                    ),
                ),
              ),
        model.pages.length === 0
          ? null
          : h.div.attr("class", cx(kit.split)).children(
              h.div.attr("class", cx(kit.controls)).children(
                h.p
                  .attr("class", cx(kit.note))
                  .children(
                    "Baixe um único PDF com as páginas mantidas, na ordem e na rotação escolhidas.",
                  ),
                Button(h, {
                  onPress: Message.Requested({ mode: "organize" }),
                  loading: busy,
                  leadingIcon: icon(h, "file"),
                  children: "Gerar PDF com estas páginas",
                }).attr("data-split-organize", ""),
              ),
              h.div.attr("class", cx(kit.controls)).children(
                Slider(h, {
                  key: "every",
                  props: {
                    id: "tool-split-every",
                    label: "Páginas por arquivo",
                    value: Math.min(model.every, Math.max(1, kept)),
                    min: 1,
                    max: Math.max(2, kept),
                    step: 1,
                    showValue: true,
                  },
                  onEmit: { RequestedValue: ({ value }) => Message.ChangedEvery({ value }) },
                }),
                Button(h, {
                  variant: "secondary",
                  onPress: Message.Requested({ mode: "split" }),
                  loading: busy,
                  leadingIcon: icon(h, "scissors"),
                  children: "Dividir em vários PDFs",
                }).attr("data-split-run", ""),
              ),
            ),
        model.outputs.length === 0
          ? null
          : h.ul
              .attr("class", cx(kit.downloads))
              .attr("data-split-outputs", String(model.outputs.length))
              .children(
                model.outputs.map((output) =>
                  h.li
                    .key(output.url)
                    .attr("class", cx(kit.download))
                    .children(
                      h.span.children(
                        `${output.name} · ${output.pages} ${output.pages === 1 ? "página" : "páginas"}`,
                      ),
                      downloadLink(h, {
                        href: output.url,
                        name: output.name,
                        label: "Baixar",
                        variant: "secondary",
                      }),
                    ),
                ),
              ),
      );
  },
});

export const SplitTool = Component.provide(
  SplitView,
  Layer.mergeAll(Warm.layer, OpenPdf.layer, Produce.layer).pipe(
    // [allow-provide: docs tool component assembly]
    Layer.provide([docsClientLayer, ChosenFiles.layer, ObjectUrls.layer]),
  ),
  { onFailure: () => Message.EngineFailed(), server: false },
);
