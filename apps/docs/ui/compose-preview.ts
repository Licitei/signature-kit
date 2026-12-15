import { Command, Component, Mount, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { LocalClient, localClientLayer } from "@signature-kit/browser/client";
import { paintPage } from "@signature-kit/browser/viewer";
import { Handle, LocalErrorCode } from "@signature-kit/engine/rpc";
import {
  Document,
  Heading,
  Page,
  Paragraph,
  Rule,
  SignatureField,
  Stack,
  Text,
} from "@signature-kit/engine/compose";
import { Effect, Layer, Schema } from "effect";
import { Button } from "./fluid/components/button";

export const ComposeTemplate = Schema.Literals(["contract", "report", "receipt"]);
export type ComposeTemplate = typeof ComposeTemplate.Type;

const previewChoices = [
  { value: "contract", label: "Contrato" },
  { value: "report", label: "Relatório de evidências" },
  { value: "receipt", label: "Recibo" },
] satisfies ReadonlyArray<{ value: ComposeTemplate; label: string }>;

export const exampleContract = () =>
  Document(
    Page([
      Stack(
        [
          Heading("Contrato de prestação de serviços"),
          Rule(),
          Paragraph(
            "A Aurora Editorial contrata o Estúdio Campo Digital para criar um portal de atendimento.",
          ),
          Heading("Prazo e pagamento", { fontSize: "subtitle" }),
          Paragraph(
            "O prazo é de 60 dias. A contratante pagará R$ 24.800,00 em duas parcelas iguais.",
          ),
        ],
        { gap: "lg" },
      ),
    ]),
    Page([
      Stack(
        [
          Heading("Assinaturas"),
          Paragraph("As partes concordam com as condições da página anterior."),
          Text("Aurora Editorial"),
          SignatureField("assinatura-contratante", { height: 52, background: "paper" }),
          Text("Estúdio Campo Digital"),
          SignatureField("assinatura-contratada", { height: 52, background: "paper" }),
        ],
        { gap: "lg" },
      ),
    ]),
  );

const examples = {
  contract: exampleContract,
  report: () =>
    Document(
      Page([
        Stack(
          [
            Heading("Relatório de evidências"),
            Rule(),
            Text("Contrato de prestação de serviços"),
            Paragraph("10h30 · Criação do documento"),
            Paragraph("10h42 · Assinatura da Aurora Editorial"),
            Paragraph("11h08 · Assinatura do Estúdio Campo Digital"),
          ],
          { gap: "lg" },
        ),
      ]),
    ),
  receipt: () =>
    Document(
      Page([
        Stack(
          [
            Heading("Recibo de serviços"),
            Rule(),
            Paragraph(
              "O Estúdio Campo Digital recebeu da Aurora Editorial a primeira parcela do contrato de criação do portal de atendimento.",
            ),
            Text("R$ 12.400,00", { fontSize: "display", color: "accent" }),
          ],
          { gap: "lg" },
        ),
      ]),
    ),
};

export const previewClientLayer = () =>
  localClientLayer(
    () => new Worker(new URL("./compose-worker.ts", import.meta.url), { type: "module" }),
  );

const Composing = Schema.TaggedStruct("composing", { template: ComposeTemplate });
const Composed = Schema.TaggedStruct("composed", {
  template: ComposeTemplate,
  handle: Handle,
  pageCount: Schema.Int,
});
const Failed = Schema.TaggedStruct("failed", { template: ComposeTemplate, code: LocalErrorCode });
const ComposePreviewState = Schema.Union([Composing, Composed, Failed]);

export const ComposePreviewModel = Schema.Struct({
  template: ComposeTemplate,
  preview: ComposePreviewState,
});
export type ComposePreviewModel = typeof ComposePreviewModel.Type;

export const ComposePreviewMessage = UiSchema.TaggedEnum({
  ClickedTemplate: { template: ComposeTemplate },
  SucceededComposeTemplatePdf: {
    template: ComposeTemplate,
    handle: Handle,
    pageCount: Schema.Int,
  },
  FailedComposeTemplatePdf: { template: ComposeTemplate, code: LocalErrorCode },
  FailedPaintPreviewPage: { handle: Handle, code: LocalErrorCode },
  FailedStartPreviewWorker: {},
});
export type ComposePreviewMessage = typeof ComposePreviewMessage.Type;

class ComposeTemplatePdf extends Command.Service<ComposeTemplatePdf>()("docs/ComposeTemplatePdf", {
  args: { template: ComposeTemplate },
  success: ComposePreviewMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* LocalClient;
      return ({ template }) =>
        Effect.gen(function* () {
          const { handle } = yield* client.composeDocument({ document: examples[template]() });
          const { pageCount } = yield* client
            .inspectPdf(handle)
            .pipe(Effect.onError(() => client.releaseDocument(handle).pipe(Effect.ignore)));
          return { handle, pageCount };
        }).pipe(
          Effect.match({
            onSuccess: ({ handle, pageCount }) =>
              ComposePreviewMessage.SucceededComposeTemplatePdf({ template, handle, pageCount }),
            onFailure: ({ code }) =>
              ComposePreviewMessage.FailedComposeTemplatePdf({ template, code }),
          }),
        );
    }),
  );
}

class ReleasePreviewDocument extends Command.Service<ReleasePreviewDocument>()(
  "docs/ReleasePreviewDocument",
  { args: { handle: Handle } },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* LocalClient;
      return ({ handle }) => client.releaseDocument(handle).pipe(Effect.ignore);
    }),
  );
}

const PaintPreviewPage = Mount.make(
  "PaintPreviewPage",
  { args: { handle: Handle, pageIndex: Schema.Int } },
  (canvas: HTMLCanvasElement, { handle, pageIndex }) =>
    paintPage(canvas, { handle, pageIndex, scale: 1.5 }).pipe(
      Effect.match({
        onSuccess: () => Component.noop,
        onFailure: ({ code }) => ComposePreviewMessage.FailedPaintPreviewPage({ handle, code }),
      }),
    ),
);

const ComposePreviewDef = Html.component({
  name: "ComposePreview",
  props: Schema.Struct({}),
  model: ComposePreviewModel,
  message: ComposePreviewMessage,
});

const previewView = (h: Html.H<ComposePreviewMessage>, model: ComposePreviewModel) => {
  const { preview } = model;
  switch (preview._tag) {
    case "composing":
      return h.p
        .class("text-[13px] text-muted-foreground")
        .attr("role", "status")
        .children("Gerando o PDF no worker local…");
    case "failed":
      return h.p
        .class("text-[13px] text-foreground")
        .attr("role", "alert")
        .children("Não foi possível gerar a prévia (", h.code.children(preview.code), ").");
    case "composed":
      return h.div.class("grid gap-3 sm:grid-cols-2").children(
        Array.from({ length: preview.pageCount }, (_, pageIndex) =>
          h.canvas
            .key(`${preview.handle}-${String(pageIndex)}`)
            .class("h-auto w-full rounded-md border border-border bg-white")
            .attr("role", "img")
            .attr("aria-label", `Página ${String(pageIndex + 1)} de ${String(preview.pageCount)}`)
            .onMount(PaintPreviewPage({ handle: preview.handle, pageIndex })),
        ),
      );
  }
};

const ComposePreviewView = ComposePreviewDef.make({
  init: ($) =>
    $.set({ template: "contract", preview: Composing.make({ template: "contract" }) }).run(
      ComposeTemplatePdf.make({ template: "contract" }),
    ),
  update: {
    ClickedTemplate: ($, { template: value }) => {
      if (value === $.model.template) return $.model;
      const next = $.evolve({
        template: value,
        preview: Composing.make({ template: value }),
      }).run(ComposeTemplatePdf.make({ template: value }));
      return $.model.preview._tag === "composed"
        ? next.run(ReleasePreviewDocument.make({ handle: $.model.preview.handle }))
        : next;
    },
    SucceededComposeTemplatePdf: ($, { template, handle, pageCount }) =>
      template === $.model.template
        ? $.evolve({ preview: Composed.make({ template, handle, pageCount }) })
        : $.run(ReleasePreviewDocument.make({ handle })),
    FailedComposeTemplatePdf: ($, { template, code }) =>
      template === $.model.template
        ? $.evolve({ preview: Failed.make({ template, code }) })
        : $.model,
    FailedPaintPreviewPage: ($, { handle, code }) =>
      $.model.preview._tag === "composed" && $.model.preview.handle === handle
        ? $.evolve({ preview: Failed.make({ template: $.model.template, code }) }).run(
            ReleasePreviewDocument.make({ handle }),
          )
        : $.model,
    FailedStartPreviewWorker: ($) =>
      $.evolve({ preview: Failed.make({ template: $.model.template, code: "workerUnavailable" }) }),
  },
  view: (h, model) =>
    h.div
      .class("my-6 flex flex-col gap-4")
      .attr("data-compose-preview", "")
      .children(
        h.div
          .class("flex flex-wrap gap-2")
          .attr("role", "group")
          .attr("aria-label", "Modelos de exemplo")
          .children(
            previewChoices.map(({ value, label }) =>
              Button(h, {
                variant: model.template === value ? "primary" : "secondary",
                size: "compact",
                active: model.template === value,
                onPress: ComposePreviewMessage.ClickedTemplate({ template: value }),
                children: label,
              })
                .key(value)
                .attr("aria-pressed", model.template === value ? "true" : "false"),
            ),
          ),
        h.div.attr("aria-live", "polite").children(previewView(h, model)),
      ),
});

export const ComposePreview = Component.provide(
  ComposePreviewView,
  Layer.mergeAll(ComposeTemplatePdf.layer, ReleasePreviewDocument.layer).pipe(
    // [allow-provide: docs demo component assembly]
    Layer.provideMerge(previewClientLayer()),
  ),
  {
    onFailure: () => ComposePreviewMessage.FailedStartPreviewWorker(),
    local: true,
    server: false,
  },
);
