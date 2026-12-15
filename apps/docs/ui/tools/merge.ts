import { Command, Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { pdfCoreBrowserLayer } from "@signature-kit/engine/wasm/browser";
import type { PdfCoreError } from "@signature-kit/engine/wasm/config";
import { PdfCore } from "@signature-kit/engine/wasm/pdf-core";
import { LocalError } from "@signature-kit/engine/rpc";
import { Context, Effect, HashMap, Layer, Option, Ref, Schema } from "effect";
import { Button } from "../fluid/components/button";
import { cx } from "../styles";
import { kit } from "../styles/tools";
import { describeError, describePdfCoreError, fileBytes, unexpectedMessage } from "../tool-client";
import { icon } from "../icons";
import { downloadLink, fileDrop, privacyNote, problemBanner, statList } from "./parts";
import {
  baseName,
  EngineState,
  formatBytes,
  isPdf,
  ObjectUrls,
  pdfBlob,
  ToolState,
} from "./runtime";

const MergeItem = Schema.Struct({
  id: Schema.Int,
  name: Schema.String,
  size: Schema.Int,
  pages: Schema.Int,
});
type MergeItem = typeof MergeItem.Type;

const MergeResult = Schema.Struct({
  url: Schema.String,
  name: Schema.String,
  files: Schema.Int,
  pages: Schema.Int,
  bytes: Schema.Int,
});
type MergeResult = typeof MergeResult.Type;

const Message = UiSchema.TaggedEnum({
  Warmed: { ok: Schema.Boolean },
  EngineFailed: {},
  ChoseFiles: { files: Schema.Array(Schema.instanceOf(File)) },
  ChangedDrag: { over: Schema.Boolean },
  AddedItems: { items: Schema.Array(MergeItem) },
  MovedItem: { position: Schema.Int, offset: Schema.Int },
  RemovedItem: { id: Schema.Int },
  Cleared: {},
  RequestedMerge: {},
  Merged: { result: MergeResult },
  Failed: { message: Schema.String },
});

const Model = Schema.Struct({
  engine: EngineState,
  state: ToolState,
  over: Schema.Boolean,
  items: Schema.Array(MergeItem),
  result: Schema.NullOr(MergeResult),
  problem: Schema.NullOr(Schema.String),
});

class MergeFiles extends Context.Service<
  MergeFiles,
  {
    readonly put: (file: File) => Effect.Effect<number>;
    readonly get: (id: number) => Effect.Effect<Option.Option<File>>;
    readonly remove: (id: number) => Effect.Effect<void>;
    readonly clear: Effect.Effect<void>;
  }
>()("docs/merge/MergeFiles") {
  static readonly layer = Layer.fresh(
    Layer.effect(
      MergeFiles,
      Effect.gen(function* () {
        const store = yield* Ref.make(HashMap.empty<number, File>());
        const ids = yield* Ref.make(0);
        return {
          put: (file) =>
            Ref.updateAndGet(ids, (current) => current + 1).pipe(
              Effect.tap((id) => Ref.update(store, HashMap.set(id, file))),
            ),
          get: (id) => Ref.get(store).pipe(Effect.map(HashMap.get(id))),
          remove: (id) => Ref.update(store, HashMap.remove(id)),
          clear: Ref.set(store, HashMap.empty()),
        };
      }),
    ),
  );
}

const describeFailure = (error: LocalError | PdfCoreError) =>
  error._tag === "PdfCoreError" ? describePdfCoreError(error) : describeError(error);

class Warm extends Command.Service<Warm>()("docs/merge/Warm", { success: Message }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      yield* PdfCore;
      return () => Effect.succeed(Message.Warmed({ ok: true }));
    }),
  );
}

class AddFiles extends Command.Service<AddFiles>()("docs/merge/AddFiles", {
  args: { files: Schema.Array(Schema.instanceOf(File)) },
  success: Message,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const core = yield* PdfCore;
      const store = yield* MergeFiles;
      return ({ files }) =>
        Effect.forEach(files, (file) =>
          Effect.gen(function* () {
            const bytes = yield* fileBytes(file);
            const inspection = yield* core.inspect(bytes, { text: false, links: false });
            const id = yield* store.put(file);
            return {
              id,
              name: file.name,
              size: file.size,
              pages: inspection.pages.length,
            } satisfies MergeItem;
          }),
        ).pipe(
          Effect.map((items) => Message.AddedItems({ items })),
          Effect.catch((error: LocalError | PdfCoreError) =>
            Effect.succeed(Message.Failed({ message: describeFailure(error) })),
          ),
          Effect.catchDefect(() => Effect.succeed(Message.Failed({ message: unexpectedMessage }))),
        );
    }),
  );
}

class DropFile extends Command.Service<DropFile>()("docs/merge/DropFile", {
  args: { id: Schema.Int },
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const store = yield* MergeFiles;
      return ({ id }) => store.remove(id);
    }),
  );
}

class ClearFiles extends Command.Service<ClearFiles>()("docs/merge/ClearFiles", {
  args: { previous: Schema.NullOr(Schema.String) },
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const store = yield* MergeFiles;
      const urls = yield* ObjectUrls;
      return ({ previous }) =>
        store.clear.pipe(Effect.andThen(urls.revoke(previous === null ? [] : [previous])));
    }),
  );
}

class RunMerge extends Command.Service<RunMerge>()("docs/merge/Run", {
  args: {
    items: Schema.Array(MergeItem),
    previous: Schema.NullOr(Schema.String),
  },
  success: Message,
  mode: "switch",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const core = yield* PdfCore;
      const store = yield* MergeFiles;
      const urls = yield* ObjectUrls;
      return ({ items, previous }) =>
        Effect.gen(function* () {
          const sources = yield* Effect.forEach(items, (item) =>
            store.get(item.id).pipe(
              Effect.flatMap(
                Option.match({
                  onNone: () => Effect.fail(new LocalError({ code: "unknownHandle" })),
                  onSome: fileBytes,
                }),
              ),
              Effect.map((pdf) => ({ pdf })),
            ),
          );
          const merged = yield* core.merge(sources);
          const inspection = yield* core.inspect(merged, { text: false, links: false });
          yield* urls.revoke(previous === null ? [] : [previous]);
          const url = yield* urls.make(pdfBlob(merged));
          const first = items[0];
          const name = first === undefined ? "pdf-unido.pdf" : `${baseName(first.name)}-unido.pdf`;
          return Message.Merged({
            result: {
              url,
              name,
              files: items.length,
              pages: inspection.pages.length,
              bytes: merged.byteLength,
            },
          });
        }).pipe(
          Effect.catch((error: LocalError | PdfCoreError) =>
            Effect.succeed(Message.Failed({ message: describeFailure(error) })),
          ),
          Effect.catchDefect(() => Effect.succeed(Message.Failed({ message: unexpectedMessage }))),
        );
    }),
  );
}

const MergeDef = Html.component({
  name: "MergeTool",
  props: Schema.Struct({}),
  model: Model,
  message: Message,
});

const MergeView = MergeDef.make({
  init: ($) =>
    $.set({
      engine: "starting",
      state: "idle",
      over: false,
      items: [],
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
      if (files.length === 0) return $.evolve({ over: false });
      const pdfs = files.filter(isPdf);
      if (pdfs.length !== files.length)
        return $.evolve({
          over: false,
          state: "failed",
          problem: "Escolha apenas arquivos PDF.",
        });
      return $.evolve({ over: false, state: "working", problem: null }).run(
        AddFiles.make({ files: pdfs }),
      );
    },
    AddedItems: ($, { items }) =>
      $.evolve({
        state: "idle",
        items: (current) => [...current, ...items],
        result: null,
        problem: null,
      }),
    MovedItem: ($, { position, offset }) =>
      $.evolve({
        result: null,
        items: (items) => {
          const target = position + offset;
          const moving = items[position];
          const other = items[target];
          if (moving === undefined || other === undefined) return items;
          return items.map((item, index) =>
            index === position ? other : index === target ? moving : item,
          );
        },
      }),
    RemovedItem: ($, { id }) =>
      $.evolve({
        result: null,
        items: (items) => items.filter((item) => item.id !== id),
      }).run(DropFile.make({ id })),
    Cleared: ($) =>
      $.evolve({
        state: "idle",
        items: [],
        result: null,
        problem: null,
      }).run(ClearFiles.make({ previous: $.model.result?.url ?? null })),
    RequestedMerge: ($) => {
      if ($.model.items.length < 2)
        return $.evolve({
          state: "failed",
          problem: "Adicione pelo menos dois arquivos PDF para juntar.",
        });
      return $.evolve({ state: "working", problem: null }).run(
        RunMerge.make({
          items: $.model.items,
          previous: $.model.result?.url ?? null,
        }),
      );
    },
    Merged: ($, { result }) => $.evolve({ state: "done", result }),
    Failed: ($, { message }) => $.evolve({ state: "failed", problem: message }),
  },
  view: (h, model) => {
    const busy = model.state === "working";
    const totalPages = model.items.reduce((sum, item) => sum + item.pages, 0);
    const result = model.result;
    return h.section
      .attr("class", cx("ph-no-capture", kit.panel))
      .attr("data-analytics-sensitive", "true")
      .attr("data-tool", "merge")
      .attr("data-state", model.state)
      .attr("data-engine", model.engine)
      .children(
        h.h2.attr("class", cx(kit.heading)).children("Juntar arquivos PDF"),
        privacyNote(h, "Os PDFs são unidos no seu navegador. Nenhum arquivo é enviado."),
        fileDrop(h, {
          id: "tool-merge-pdf",
          accept: "application/pdf,.pdf",
          multiple: true,
          glyph: "file",
          title:
            model.items.length === 0
              ? "Solte os PDFs aqui"
              : `${model.items.length} ${model.items.length === 1 ? "PDF selecionado" : "PDFs selecionados"}`,
          hint:
            model.items.length === 0
              ? "escolha dois ou mais arquivos .pdf"
              : `${totalPages} ${totalPages === 1 ? "página" : "páginas"} no total · adicione mais arquivos se quiser`,
          action: model.items.length === 0 ? "Escolher" : "Adicionar",
          over: model.over,
          onFiles: (files) => Message.ChoseFiles({ files }),
          onOver: (over) => Message.ChangedDrag({ over }),
        }),
        h.div
          .attr("role", "status")
          .attr("aria-live", "polite")
          .children(problemBanner(h, "tool-merge-problem", model.problem)),
        model.items.length === 0
          ? h.p
              .attr("class", cx(kit.note))
              .children(
                busy
                  ? "Lendo os arquivos PDF…"
                  : "Os arquivos escolhidos aparecem aqui. Reordene a sequência antes de gerar o PDF único.",
              )
          : h.ol
              .attr("class", cx(kit.downloads))
              .attr("data-merge-files", String(model.items.length))
              .children(
                model.items.map((item, position) =>
                  h.li
                    .key(String(item.id))
                    .attr("class", cx(kit.download))
                    .attr("data-merge-item", String(position))
                    .children(
                      h.span
                        .attr("class", cx(kit.grow))
                        .children(
                          `${position + 1}. ${item.name} · ${item.pages} ${item.pages === 1 ? "página" : "páginas"} · ${formatBytes(item.size)}`,
                        ),
                      h.div.attr("class", cx(kit.pageButtons)).children(
                        Button(h, {
                          variant: "ghost",
                          size: "icon-compact",
                          label: `Mover ${item.name} para cima`,
                          disabled: position === 0 || busy,
                          onPress: Message.MovedItem({ position, offset: -1 }),
                          children: "↑",
                        }).attr("data-merge-up", String(position)),
                        Button(h, {
                          variant: "ghost",
                          size: "icon-compact",
                          label: `Mover ${item.name} para baixo`,
                          disabled: position === model.items.length - 1 || busy,
                          onPress: Message.MovedItem({ position, offset: 1 }),
                          children: "↓",
                        }).attr("data-merge-down", String(position)),
                        Button(h, {
                          variant: "ghost",
                          size: "icon-compact",
                          label: `Remover ${item.name}`,
                          disabled: busy,
                          onPress: Message.RemovedItem({ id: item.id }),
                          children: "×",
                        }).attr("data-merge-remove", String(position)),
                      ),
                    ),
                ),
              ),
        model.items.length === 0
          ? null
          : h.div.attr("class", cx(kit.actions)).children(
              Button(h, {
                onPress: Message.RequestedMerge(),
                loading: busy,
                disabled: model.items.length < 2,
                leadingIcon: icon(h, "file"),
                children: "Juntar PDFs",
              }).attr("data-merge-run", ""),
              Button(h, {
                variant: "secondary",
                onPress: Message.Cleared(),
                disabled: busy,
                children: "Limpar lista",
              }).attr("data-merge-clear", ""),
            ),
        result === null
          ? null
          : h.div
              .attr("class", cx(kit.column))
              .attr("data-merge-result", "")
              .attr("data-merge-pages", String(result.pages))
              .children(
                statList(h, [
                  ["Arquivos unidos", String(result.files)],
                  ["Total de páginas", String(result.pages)],
                  ["Tamanho final", formatBytes(result.bytes)],
                ]),
                downloadLink(h, {
                  href: result.url,
                  name: result.name,
                  label: "Baixar PDF unido",
                }),
              ),
      );
  },
});

export const MergeTool = Component.provide(
  MergeView,
  Layer.mergeAll(Warm.layer, AddFiles.layer, DropFile.layer, ClearFiles.layer, RunMerge.layer).pipe(
    // [allow-provide: docs tool component assembly]
    Layer.provide([pdfCoreBrowserLayer, MergeFiles.layer, ObjectUrls.layer]),
  ),
  { onFailure: () => Message.EngineFailed(), server: false },
);
