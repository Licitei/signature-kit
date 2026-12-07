import { Command, Component, UiSchema } from "@effect/ui";
import { Html } from "@effect/ui/html";
import { LocalClient } from "@signature-kit/browser/client";
import { Heading, Paragraph, Text } from "@signature-kit/engine/compose";
import {
  Brand,
  Cnpj,
  LetterheadDesign,
  letterhead,
  letterheadDocument,
} from "@signature-kit/engine/letterheads";
import { LocalError } from "@signature-kit/engine/rpc";
import { Effect, Layer, Option, Schema } from "effect";
import { Field, FieldLabel } from "../fluid/components/field";
import { Input } from "../fluid/components/input";
import { Select } from "../fluid/components/select";
import { cx } from "../styles";
import { kit } from "../styles/tools";
import { describeError, fileBytes, unexpectedMessage } from "../tool-client";
import { downloadLink, fileDrop, privacyNote, problemBanner } from "./parts";
import {
  bitmapBlob,
  ChosenFiles,
  EngineState,
  ObjectUrls,
  pdfBlob,
  takeRevision,
  toolClientLayer,
  ToolState,
} from "./runtime";

const BrandForm = Schema.Struct({
  name: Schema.String,
  cnpj: Schema.String,
  address: Schema.String,
  phone: Schema.String,
  email: Schema.String,
  site: Schema.String,
  color: Schema.String,
  tagline: Schema.String,
});
type BrandForm = typeof BrandForm.Type;
const BrandField = Schema.Literals([
  "name",
  "cnpj",
  "address",
  "phone",
  "email",
  "site",
  "color",
  "tagline",
]);
type BrandField = typeof BrandField.Type;

const Message = UiSchema.TaggedEnum({
  Warmed: { ok: Schema.Boolean },
  EngineFailed: {},
  ChangedField: { field: BrandField, value: Schema.String },
  ChangedDesign: { value: Schema.String },
  ChoseLogo: { files: Schema.Array(Schema.instanceOf(File)) },
  ChangedDrag: { over: Schema.Boolean },
  Rendered: { preview: Schema.String, pdf: Schema.String },
  Failed: { message: Schema.String },
});

const Model = Schema.Struct({
  engine: EngineState,
  state: ToolState,
  form: BrandForm,
  design: LetterheadDesign,
  logo: Schema.NullOr(Schema.String),
  over: Schema.Boolean,
  preview: Schema.NullOr(Schema.String),
  pdf: Schema.NullOr(Schema.String),
  problem: Schema.NullOr(Schema.String),
});

const designs: ReadonlyArray<{ readonly value: LetterheadDesign; readonly label: string }> = [
  { value: "classic", label: "Clássico" },
  { value: "topBand", label: "Faixa no topo" },
  { value: "sideStripe", label: "Faixa lateral" },
  { value: "minimal", label: "Minimalista" },
  { value: "formal", label: "Formal" },
];

const logoSlot = "logo";

const sampleBody = [
  Heading("Proposta comercial"),
  Text("Prezados,", { margin: [0, 0, 8, 0] }),
  Paragraph(
    "Este é um exemplo de documento com o seu papel timbrado. O cabeçalho e o rodapé se repetem em todas as páginas, com o nome da empresa, o CNPJ, o endereço e os contatos que você informou.",
    { textAlign: "justify" },
  ),
  Paragraph(
    "Substitua este texto pelo conteúdo do seu documento. Para gerar documentos com este timbre no seu sistema, use a biblioteca SignatureKit, que compõe o PDF com as mesmas funções.",
    { textAlign: "justify" },
  ),
];

const optional = (value: string) => (value.trim() === "" ? undefined : value.trim());

class Warm extends Command.Service<Warm>()("docs/letterhead/Warm", { success: Message }) {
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

class KeepLogo extends Command.Service<KeepLogo>()("docs/letterhead/KeepLogo", {
  args: { file: Schema.instanceOf(File) },
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const files = yield* ChosenFiles;
      return ({ file }) => files.put(logoSlot, file);
    }),
  );
}

const logoOf = (file: File) =>
  Effect.gen(function* () {
    const bytes = yield* fileBytes(file);
    const size = yield* Effect.acquireUseRelease(
      Effect.tryPromise({
        try: () => createImageBitmap(file),
        catch: () => new LocalError({ code: "canvasUnavailable" }),
      }),
      (bitmap) => Effect.succeed({ width: bitmap.width, height: bitmap.height }),
      (bitmap) => Effect.sync(() => bitmap.close()),
    );
    return { bytes, ...size };
  });

class RenderLetterhead extends Command.Service<RenderLetterhead>()("docs/letterhead/Render", {
  args: {
    form: BrandForm,
    design: LetterheadDesign,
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
      return ({ form, design, previous }) =>
        Effect.gen(function* () {
          yield* Effect.sleep("200 millis");
          const cnpj = yield* Schema.decodeUnknownEffect(Cnpj)(form.cnpj.trim()).pipe(
            Effect.option,
          );
          if (Option.isNone(cnpj))
            return Message.Failed({
              message: "Digite um CNPJ válido no formato 00.000.000/0000-00.",
            });
          const logoFile = yield* files.get(logoSlot);
          const logo = Option.isSome(logoFile)
            ? yield* logoOf(logoFile.value).pipe(Effect.option)
            : Option.none();
          const brand = yield* Schema.decodeUnknownEffect(Brand)({
            name: form.name.trim(),
            cnpj: cnpj.value,
            address: form.address.trim(),
            contact: {
              phone: optional(form.phone),
              email: optional(form.email),
              site: optional(form.site),
            },
            colors: { primary: form.color },
            tagline: optional(form.tagline),
            logo: Option.getOrUndefined(logo),
          }).pipe(Effect.option);
          if (Option.isNone(brand))
            return Message.Failed({
              message: "Preencha o nome da empresa, o CNPJ e o endereço.",
            });
          const furniture = letterhead(design, brand.value);
          const revision = yield* client.composePdf({
            document: letterheadDocument(furniture, sampleBody),
            options: { theme: furniture.theme },
          });
          const preview = yield* client
            .renderPage({ handle: revision.handle, pageIndex: 0, scale: 1.4 })
            .pipe(
              Effect.flatMap((page) => bitmapBlob(page, "image/png")),
              Effect.onError(() => client.releaseDocument(revision.handle).pipe(Effect.ignore)),
            );
          const bytes = yield* takeRevision(client, revision);
          yield* urls.revoke(previous);
          return Message.Rendered({
            preview: yield* urls.make(preview),
            pdf: yield* urls.make(pdfBlob(bytes)),
          });
        }).pipe(
          Effect.catch((error: LocalError) =>
            Effect.succeed(Message.Failed({ message: describeError(error) })),
          ),
          Effect.catchDefect(() => Effect.succeed(Message.Failed({ message: unexpectedMessage }))),
        );
    }),
  );
}

const initialForm: BrandForm = {
  name: "Construtora Exemplo Ltda.",
  cnpj: "11.222.333/0001-81",
  address: "Av. Paulista, 1000, Bela Vista, São Paulo, SP, 01310-100",
  phone: "(11) 3000-0000",
  email: "contato@exemplo.com.br",
  site: "exemplo.com.br",
  color: "#1f2937",
  tagline: "",
};

const fields: ReadonlyArray<{
  readonly field: BrandField;
  readonly label: string;
  readonly type: string;
}> = [
  { field: "name", label: "Nome da empresa", type: "text" },
  { field: "cnpj", label: "CNPJ", type: "text" },
  { field: "address", label: "Endereço", type: "text" },
  { field: "phone", label: "Telefone", type: "tel" },
  { field: "email", label: "E-mail", type: "email" },
  { field: "site", label: "Site", type: "text" },
  { field: "tagline", label: "Slogan (opcional)", type: "text" },
];

const previousOf = (model: { readonly preview: string | null; readonly pdf: string | null }) =>
  [model.preview, model.pdf].flatMap((url) => (url === null ? [] : [url]));

const LetterheadDef = Html.component({
  name: "LetterheadTool",
  props: Schema.Struct({}),
  model: Model,
  message: Message,
});

const LetterheadView = LetterheadDef.make({
  init: ($) =>
    $.set({
      engine: "starting",
      state: "working",
      form: initialForm,
      design: "topBand",
      logo: null,
      over: false,
      preview: null,
      pdf: null,
      problem: null,
    }).run(
      Warm.make(),
      RenderLetterhead.make({ form: initialForm, design: "topBand", previous: [] }),
    ),
  update: {
    Warmed: ($, { ok }) => $.evolve({ engine: ok ? "ready" : "failed" }),
    EngineFailed: ($) =>
      $.evolve({
        engine: "failed",
        state: "failed",
        problem: "Não foi possível iniciar a ferramenta. Recarregue a página e tente novamente.",
      }),
    ChangedDrag: ($, { over }) => $.evolve({ over }),
    ChangedField: ($, { field, value }) => {
      const form = { ...$.model.form, [field]: value };
      return $.evolve({ form, state: "working" }).run(
        RenderLetterhead.make({ form, design: $.model.design, previous: previousOf($.model) }),
      );
    },
    ChangedDesign: ($, { value }) => {
      const design = designs.find((entry) => entry.value === value)?.value ?? $.model.design;
      return $.evolve({ design, state: "working" }).run(
        RenderLetterhead.make({ form: $.model.form, design, previous: previousOf($.model) }),
      );
    },
    ChoseLogo: ($, { files }) => {
      const [file] = files;
      if (file === undefined) return $.evolve({ over: false });
      if (file.type !== "image/png" && file.type !== "image/jpeg")
        return $.evolve({
          over: false,
          state: "failed",
          problem: "Use um logo em PNG ou JPEG.",
        });
      return $.evolve({ over: false, logo: file.name, state: "working" }).run(
        KeepLogo.make({ file }),
        RenderLetterhead.make({
          form: $.model.form,
          design: $.model.design,
          previous: previousOf($.model),
        }),
      );
    },
    Rendered: ($, { preview, pdf }) => $.evolve({ state: "done", preview, pdf, problem: null }),
    Failed: ($, { message }) => $.evolve({ state: "failed", problem: message }),
  },
  view: (h, model) =>
    h.section
      .attr("class", cx("ph-no-capture", kit.panel))
      .attr("data-analytics-sensitive", "true")
      .attr("data-tool", "letterhead")
      .attr("data-state", model.state)
      .attr("data-engine", model.engine)
      .children(
        h.h2.attr("class", cx(kit.heading)).children("Criar papel timbrado em PDF"),
        privacyNote(h, "Os dados e o logo ficam no seu navegador. Nada é enviado."),
        h.div.attr("class", cx(kit.split)).children(
          h.div.attr("class", cx(kit.controls)).children(
            Select(h, {
              key: "design",
              props: {
                id: "tool-letterhead-design",
                label: "Modelo",
                value: model.design,
                items: designs,
              },
              onPick: (value) => Message.ChangedDesign({ value }),
            }),
            ...fields.map(({ field, label, type }) =>
              Field(h, {
                children: [
                  FieldLabel(h, { htmlFor: `tool-letterhead-${field}`, children: [label] }),
                  Input(h, {
                    id: `tool-letterhead-${field}`,
                    type,
                    value: model.form[field],
                    onInput: (value) => Message.ChangedField({ field, value }),
                  }),
                ],
              }).key(field),
            ),
            h.label.attr("class", cx(kit.colorRow)).children(
              h.input
                .attr("type", "color")
                .attr("id", "tool-letterhead-color")
                .attr("class", cx(kit.color))
                .value(model.form.color)
                .on("input", ({ value }) => Message.ChangedField({ field: "color", value })),
              "Cor principal",
            ),
            fileDrop(h, {
              id: "tool-letterhead-logo",
              accept: "image/png,image/jpeg",
              glyph: "image",
              title: model.logo ?? "Logo (opcional)",
              hint: "PNG ou JPEG",
              action: model.logo === null ? "Escolher" : "Trocar",
              over: model.over,
              onFiles: (files) => Message.ChoseLogo({ files }),
              onOver: (over) => Message.ChangedDrag({ over }),
            }),
          ),
          h.div
            .attr("class", cx(kit.column))
            .attr("role", "status")
            .attr("aria-live", "polite")
            .children(
              problemBanner(h, "tool-letterhead-problem", model.problem),
              model.preview === null
                ? h.div.attr("class", cx(kit.previewGhost)).attr("aria-hidden", "true")
                : h.img
                    .attr("class", cx(kit.preview))
                    .attr("src", model.preview)
                    .attr("data-letterhead-preview", "")
                    .attr("alt", "Prévia da primeira página com o papel timbrado"),
              model.pdf === null
                ? null
                : h.div.attr("class", cx(kit.actions)).children(
                    downloadLink(h, {
                      href: model.pdf,
                      name: "papel-timbrado.pdf",
                      label: "Baixar PDF",
                    }),
                  ),
            ),
        ),
      ),
});

export const LetterheadTool = Component.provide(
  LetterheadView,
  Layer.mergeAll(Warm.layer, KeepLogo.layer, RenderLetterhead.layer).pipe(
    // [allow-provide: docs tool component assembly]
    Layer.provide([toolClientLayer, ChosenFiles.layer, ObjectUrls.layer]),
  ),
  { onFailure: () => Message.EngineFailed(), server: false, local: true },
);
