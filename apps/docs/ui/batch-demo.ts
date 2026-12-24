import { Command, Component, Mount, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { LocalClient } from "@signature-kit/browser/client";
import { paintPage } from "@signature-kit/browser/viewer";
import {
  BatchId,
  BatchSelection,
  Handle,
  LocalError,
  LocalErrorCode,
  PreparationId,
  localErrorMessages,
} from "@signature-kit/engine/rpc";
import type { A1SessionBinding, BatchSnapshot } from "@signature-kit/engine/rpc";
import { Context, Effect, Exit, Layer, Option, Redacted, Ref, Schema, Stream } from "effect";
import { exampleContract } from "./compose-preview";
import { docsClientLayer } from "./docs-client";
import { Button } from "./fluid/components/button";
import { Checkbox } from "./fluid/components/checkbox";
import { Field, FieldLabel } from "./fluid/components/field";
import { Input } from "./fluid/components/input";

const BatchItemView = Schema.Struct({
  itemId: Schema.String,
  preparationId: Schema.optional(PreparationId),
  handle: Schema.optional(Handle),
  reason: Schema.optional(LocalErrorCode),
});
type BatchItemView = typeof BatchItemView.Type;

const Collecting = Schema.TaggedStruct("collecting", {});
const Preparing = Schema.TaggedStruct("preparing", {});
const Reviewing = Schema.TaggedStruct("reviewing", {
  batchId: BatchId,
  items: Schema.Array(BatchItemView),
  selected: Schema.Array(Schema.String),
});
const Signing = Schema.TaggedStruct("signing", {
  batchId: BatchId,
  items: Schema.Array(BatchItemView),
  selected: Schema.Array(Schema.String),
});
const Finished = Schema.TaggedStruct("finished", { items: Schema.Array(BatchItemView) });
const Failed = Schema.TaggedStruct("failed", { code: LocalErrorCode });
const BatchDemoPhase = Schema.Union([Collecting, Preparing, Reviewing, Signing, Finished, Failed]);

export const BatchDemoModel = Schema.Struct({
  certificate: Schema.NullOr(Schema.instanceOf(File)),
  password: Schema.Redacted(Schema.String),
  phase: BatchDemoPhase,
  notice: Schema.NullOr(LocalErrorCode),
});
export type BatchDemoModel = typeof BatchDemoModel.Type;

export const BatchDemoMessage = UiSchema.TaggedEnum({
  PickedCertificate: { file: Schema.NullOr(Schema.instanceOf(File)) },
  UpdatedPassword: { password: Schema.Redacted(Schema.String) },
  ClickedPrepare: {},
  SucceededPrepareContractBatch: { batchId: BatchId, items: Schema.Array(BatchItemView) },
  FailedPrepareContractBatch: { code: LocalErrorCode },
  ToggledContract: { itemId: Schema.String, checked: Schema.Boolean },
  ClickedSign: {},
  SucceededSignContractBatch: { items: Schema.Array(BatchItemView) },
  FailedSignContractBatch: { code: LocalErrorCode },
  ClickedDownload: { itemId: Schema.String, handle: Handle },
  FailedDownloadSignedPdf: { code: LocalErrorCode },
  FailedPaintBatchPreview: { code: LocalErrorCode },
  ClickedRestart: {},
  FailedStartBatchWorker: {},
});
export type BatchDemoMessage = typeof BatchDemoMessage.Type;

const reviewItems = (batch: BatchSnapshot): ReadonlyArray<BatchItemView> =>
  batch.items.map((item) => ({
    itemId: item.itemId,
    preparationId: item.preparation?.preparationId,
    handle: item.preparation?.previewRevision.handle,
    reason: item.reason,
  }));

export type HeldBatch = {
  readonly batchId: typeof BatchId.Type;
  readonly session: A1SessionBinding;
};

export class HeldContractBatch extends Context.Service<
  HeldContractBatch,
  Ref.Ref<Option.Option<HeldBatch>>
>()("docs/HeldContractBatch") {
  static readonly layer = Layer.effect(HeldContractBatch, Ref.make(Option.none<HeldBatch>()));
}

class ContractBatch extends Context.Service<
  ContractBatch,
  {
    readonly prepare: (
      certificate: File,
      password: Redacted.Redacted<string>,
    ) => Effect.Effect<BatchSnapshot, LocalError>;
    readonly release: Effect.Effect<void>;
  }
>()("docs/ContractBatch") {
  static readonly layer = Layer.effect(
    ContractBatch,
    Effect.gen(function* () {
      const client = yield* LocalClient;
      const held = yield* HeldContractBatch;
      const release = Ref.getAndSet(held, Option.none()).pipe(
        Effect.flatMap(
          Option.match({
            onNone: () => Effect.void,
            onSome: ({ batchId, session }) =>
              client
                .cancelBatch(batchId)
                .pipe(
                  Effect.ignore,
                  Effect.andThen(client.batchEvents(batchId).pipe(Stream.runDrain, Effect.ignore)),
                  Effect.andThen(client.releaseBatch(batchId).pipe(Effect.ignore)),
                  Effect.andThen(client.closeA1(session.generation).pipe(Effect.ignore)),
                ),
          }),
        ),
        Effect.uninterruptible,
      );
      yield* Effect.addFinalizer(() => release);
      const openContract = (itemId: string) =>
        Effect.acquireRelease(client.composeDocument({ document: exampleContract() }), (revision) =>
          client.releaseDocument(revision.handle).pipe(Effect.ignore),
        ).pipe(Effect.map((revision) => ({ itemId, revision })));
      const prepare = (certificate: File, password: Redacted.Redacted<string>) =>
        Effect.gen(function* () {
          yield* release;
          const pfx = yield* Effect.tryPromise({
            try: () => certificate.arrayBuffer(),
            catch: () => new LocalError({ code: "invalidPkcs12" }),
          });
          const session = yield* Effect.uninterruptibleMask((restore) =>
            restore(client.openA1({ pfx: Redacted.make(new Uint8Array(pfx)), password })).pipe(
              Effect.tap(({ generation }) =>
                Effect.addFinalizer((exit) =>
                  Exit.isSuccess(exit)
                    ? Effect.void
                    : client.closeA1(generation).pipe(Effect.ignore),
                ),
              ),
            ),
          );
          const first = yield* openContract("1");
          const second = yield* openContract("2");
          const third = yield* openContract("3");
          return yield* Effect.uninterruptibleMask((restore) =>
            restore(
              client.prepareBatch({
                documents: [first, second, third],
                session,
                template: {
                  field: { kind: "existing", name: "assinatura-contratante" },
                  appearance: { kind: "visible" },
                  policy: "cades",
                },
              }),
            ).pipe(
              Effect.tap(({ batchId }) => Ref.set(held, Option.some({ batchId, session }))),
              Effect.tap(() =>
                Effect.addFinalizer((exit) => (Exit.isSuccess(exit) ? Effect.void : release)),
              ),
            ),
          );
        }).pipe(Effect.scoped);
      return ContractBatch.of({ prepare, release });
    }),
  );
}

class PrepareContractBatch extends Command.Service<PrepareContractBatch>()(
  "docs/PrepareContractBatch",
  {
    args: {
      certificate: Schema.instanceOf(File),
      password: Schema.Redacted(Schema.String),
    },
    success: BatchDemoMessage,
    mode: "switch",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const batch = yield* ContractBatch;
      return ({ certificate, password }) =>
        batch.prepare(certificate, password).pipe(
          Effect.match({
            onSuccess: (prepared) =>
              BatchDemoMessage.SucceededPrepareContractBatch({
                batchId: prepared.batchId,
                items: reviewItems(prepared),
              }),
            onFailure: ({ code }) => BatchDemoMessage.FailedPrepareContractBatch({ code }),
          }),
        );
    }),
  );
}

class SignContractBatch extends Command.Service<SignContractBatch>()("docs/SignContractBatch", {
  args: { batchId: BatchId, selection: BatchSelection },
  success: BatchDemoMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* LocalClient;
      return ({ batchId, selection }) =>
        Effect.gen(function* () {
          yield* client.confirmBatch(batchId, selection);
          yield* client.batchEvents(batchId).pipe(Stream.runDrain);
          const result = yield* client.batchSnapshot(batchId);
          if (result.reason !== undefined) return yield* new LocalError({ code: result.reason });
          return result.items.map((item) => ({
            itemId: item.itemId,
            handle: item.receipt?.signedRevision.handle,
            reason: item.reason,
          }));
        }).pipe(
          Effect.match({
            onSuccess: (items) => BatchDemoMessage.SucceededSignContractBatch({ items }),
            onFailure: ({ code }) => BatchDemoMessage.FailedSignContractBatch({ code }),
          }),
        );
    }),
  );
}

class ReleaseContractBatch extends Command.Service<ReleaseContractBatch>()(
  "docs/ReleaseContractBatch",
  { args: {} },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const batch = yield* ContractBatch;
      return () => batch.release;
    }),
  );
}

class DownloadSignedPdf extends Command.Service<DownloadSignedPdf>()("docs/DownloadSignedPdf", {
  args: { handle: Handle, fileName: Schema.String },
  success: Schema.Union([BatchDemoMessage, Component.Noop]),
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* LocalClient;
      return ({ handle, fileName }) =>
        client.exportDocument(handle).pipe(
          Effect.flatMap((bytes) =>
            Effect.acquireUseRelease(
              Effect.sync(() =>
                URL.createObjectURL(new Blob([bytes], { type: "application/pdf" })),
              ),
              (url) =>
                Effect.sync(() => {
                  const link = document.createElement("a");
                  link.href = url;
                  link.download = fileName;
                  link.click();
                }).pipe(Effect.andThen(Effect.sleep("1 second"))),
              (url) => Effect.sync(() => URL.revokeObjectURL(url)),
            ),
          ),
          Effect.match({
            onSuccess: () => Component.noop,
            onFailure: ({ code }) => BatchDemoMessage.FailedDownloadSignedPdf({ code }),
          }),
        );
    }),
  );
}

const PaintBatchPreview = Mount.make(
  "PaintBatchPreview",
  { args: { handle: Handle } },
  (canvas: HTMLCanvasElement, { handle }) =>
    paintPage(canvas, { handle, pageIndex: 0, scale: 1 }).pipe(
      Effect.match({
        onSuccess: () => Component.noop,
        onFailure: ({ code }) => BatchDemoMessage.FailedPaintBatchPreview({ code }),
      }),
    ),
);

const failureCopy = (code: LocalErrorCode) =>
  code === "wrongPassword"
    ? "A senha do certificado está incorreta."
    : code === "invalidPkcs12"
      ? "Não foi possível ler o arquivo .pfx ou .p12."
      : code === "certificateExpired"
        ? "O certificado está vencido."
        : code === "workerUnavailable"
          ? "O worker local não respondeu."
          : code === "pkcs12LimitExceeded"
            ? localErrorMessages["pt-BR"].pkcs12LimitExceeded
            : "Não foi possível concluir esta etapa.";

const BatchDemoDef = Html.component({
  name: "BatchDemo",
  props: Schema.Struct({}),
  model: BatchDemoModel,
  message: BatchDemoMessage,
});

const itemLabel = (item: BatchItemView) => `Contrato #${item.itemId}`;

const itemsView = (
  h: Html.H<BatchDemoMessage>,
  items: ReadonlyArray<BatchItemView>,
  selection: { readonly selected: ReadonlyArray<string>; readonly disabled: boolean } | undefined,
) =>
  h.ul.class("grid gap-3 sm:grid-cols-3").children(
    items.map((item) =>
      h.li
        .key(item.itemId)
        .class("flex flex-col gap-2 rounded-md border border-border p-3")
        .children(
          item.handle !== undefined && selection !== undefined
            ? h.canvas
                .key(item.handle)
                .class("h-auto w-full rounded-sm border border-border bg-white")
                .attr("role", "img")
                .attr("aria-label", `Prévia da primeira página do ${itemLabel(item)}`)
                .onMount(PaintBatchPreview({ handle: item.handle }))
            : null,
          item.reason !== undefined
            ? h.p
                .class("text-[13px] text-muted-foreground")
                .children(`${itemLabel(item)}: `, h.code.children(item.reason))
            : selection !== undefined && item.preparationId !== undefined
              ? Checkbox(h, {
                  id: `batch-item-${item.itemId}`,
                  label: `Assinar o ${itemLabel(item)}`,
                  checked: selection.selected.includes(item.itemId),
                  disabled: selection.disabled,
                  onToggle: (checked) =>
                    BatchDemoMessage.ToggledContract({ itemId: item.itemId, checked }),
                })
              : item.handle !== undefined
                ? Button(h, {
                    variant: "secondary",
                    size: "compact",
                    onPress: BatchDemoMessage.ClickedDownload({
                      itemId: item.itemId,
                      handle: item.handle,
                    }),
                    children: `Baixar ${itemLabel(item)}`,
                  })
                : null,
        ),
    ),
  );

const phaseView = (h: Html.H<BatchDemoMessage>, model: BatchDemoModel) => {
  const { phase } = model;
  switch (phase._tag) {
    case "collecting":
    case "preparing":
      return h.div.class("flex flex-col gap-4").children(
        Field(h, {
          children: [
            FieldLabel(h, { htmlFor: "batch-certificate", children: ["Certificado A1"] }),
            Input(h, {
              id: "batch-certificate",
              type: "file",
              accept: ".p12,.pfx",
              disabled: phase._tag === "preparing",
              onFiles: (files) => BatchDemoMessage.PickedCertificate({ file: files[0] ?? null }),
            }),
          ],
        }),
        Field(h, {
          children: [
            FieldLabel(h, { htmlFor: "batch-password", children: ["Senha do certificado"] }),
            Input(h, {
              id: "batch-password",
              type: "password",
              autoComplete: "off",
              value: Redacted.value(model.password),
              disabled: phase._tag === "preparing",
              onInput: (value) =>
                BatchDemoMessage.UpdatedPassword({ password: Redacted.make(value) }),
            }),
          ],
        }),
        h.div.children(
          Button(h, {
            onPress: BatchDemoMessage.ClickedPrepare(),
            disabled: model.certificate === null || Redacted.value(model.password) === "",
            loading: phase._tag === "preparing",
            children: "Preparar três contratos",
          }),
        ),
      );
    case "reviewing":
    case "signing":
      return h.div.class("flex flex-col gap-4").children(
        h.p
          .class("text-[13px] text-muted-foreground")
          .children("Revise as prévias e marque os contratos que você quer assinar."),
        itemsView(h, phase.items, {
          selected: phase.selected,
          disabled: phase._tag === "signing",
        }),
        h.div.children(
          Button(h, {
            onPress: BatchDemoMessage.ClickedSign(),
            disabled: phase.selected.length === 0,
            loading: phase._tag === "signing",
            children: "Assinar selecionados",
          }),
        ),
      );
    case "finished":
      return h.div.class("flex flex-col gap-4").children(
        h.p
          .class("text-[13px] text-muted-foreground")
          .attr("role", "status")
          .children("Lote concluído. Baixe os PDFs assinados abaixo."),
        itemsView(h, phase.items, undefined),
        h.div.children(
          Button(h, {
            variant: "ghost",
            onPress: BatchDemoMessage.ClickedRestart(),
            children: "Assinar outro lote",
          }),
        ),
      );
    case "failed":
      return h.div.class("flex flex-col gap-4").children(
        h.p
          .class("text-[13px] text-foreground")
          .attr("role", "alert")
          .children(failureCopy(phase.code), " (", h.code.children(phase.code), ")"),
        h.div.children(
          Button(h, {
            variant: "secondary",
            onPress: BatchDemoMessage.ClickedRestart(),
            children: "Tentar de novo",
          }),
        ),
      );
  }
};

const BatchDemoView = BatchDemoDef.make({
  init: () => ({
    certificate: null,
    password: Redacted.make(""),
    phase: Collecting.make({}),
    notice: null,
  }),
  update: {
    PickedCertificate: ($, { file }) => $.evolve({ certificate: file }),
    UpdatedPassword: ($, { password }) => $.evolve({ password }),
    ClickedPrepare: ($) => {
      const { certificate, password, phase } = $.model;
      if (phase._tag !== "collecting" || certificate === null) return $.model;
      return $.evolve({
        password: Redacted.make(""),
        phase: Preparing.make({}),
        notice: null,
      }).run(PrepareContractBatch.make({ certificate, password }));
    },
    SucceededPrepareContractBatch: ($, { batchId, items }) =>
      $.model.phase._tag === "preparing"
        ? $.evolve({
            phase: Reviewing.make({
              batchId,
              items,
              selected: items.flatMap((item) =>
                item.preparationId !== undefined ? [item.itemId] : [],
              ),
            }),
          })
        : $.model,
    FailedPrepareContractBatch: ($, { code }) => $.evolve({ phase: Failed.make({ code }) }),
    ToggledContract: ($, { itemId, checked }) =>
      $.model.phase._tag === "reviewing"
        ? $.evolve({
            phase: Reviewing.make({
              ...$.model.phase,
              selected: checked
                ? [...$.model.phase.selected.filter((id) => id !== itemId), itemId]
                : $.model.phase.selected.filter((id) => id !== itemId),
            }),
          })
        : $.model,
    ClickedSign: ($) => {
      const { phase } = $.model;
      if (phase._tag !== "reviewing") return $.model;
      const [first, ...rest] = phase.items.flatMap(({ itemId, preparationId }) =>
        preparationId !== undefined && phase.selected.includes(itemId)
          ? [{ itemId, preparationId }]
          : [],
      );
      if (first === undefined) return $.model;
      return $.evolve({
        phase: Signing.make({
          batchId: phase.batchId,
          items: phase.items,
          selected: phase.selected,
        }),
        notice: null,
      }).run(SignContractBatch.make({ batchId: phase.batchId, selection: [first, ...rest] }));
    },
    SucceededSignContractBatch: ($, { items }) => $.evolve({ phase: Finished.make({ items }) }),
    FailedSignContractBatch: ($, { code }) => $.evolve({ phase: Failed.make({ code }) }),
    ClickedDownload: ($, { itemId, handle }) =>
      $.run(DownloadSignedPdf.make({ handle, fileName: `contrato-${itemId}-assinado.pdf` })),
    FailedDownloadSignedPdf: ($, { code }) => $.evolve({ notice: code }),
    FailedPaintBatchPreview: ($, { code }) =>
      $.model.phase._tag === "reviewing" ? $.evolve({ notice: code }) : $.model,
    ClickedRestart: ($) =>
      $.evolve({ phase: Collecting.make({}), notice: null }).run(
        Command.interrupt(SignContractBatch),
        ReleaseContractBatch.make({}),
      ),
    FailedStartBatchWorker: ($) => $.evolve({ phase: Failed.make({ code: "workerUnavailable" }) }),
  },
  view: (h, model) =>
    h.div
      .class("my-6 flex flex-col gap-4 rounded-lg border border-border p-4")
      .attr("data-batch-demo", "")
      .children(
        phaseView(h, model),
        model.notice !== null
          ? h.p
              .class("text-[13px] text-foreground")
              .attr("role", "alert")
              .children(failureCopy(model.notice), " (", h.code.children(model.notice), ")")
          : null,
      ),
});

export const withBatchClient = (
  client: Layer.Layer<LocalClient, LocalError>,
  held: Layer.Layer<HeldContractBatch> = HeldContractBatch.layer,
) =>
  Component.provide(
    BatchDemoView,
    Layer.mergeAll(
      PrepareContractBatch.layer,
      SignContractBatch.layer,
      DownloadSignedPdf.layer,
      ReleaseContractBatch.layer,
    ).pipe(
      // [allow-provide: docs demo component assembly]
      Layer.provideMerge(Layer.provideMerge(ContractBatch.layer, Layer.merge(client, held))),
    ),
    {
      onFailure: () => BatchDemoMessage.FailedStartBatchWorker(),
      server: false,
    },
  );

export const BatchDemo = withBatchClient(docsClientLayer);
