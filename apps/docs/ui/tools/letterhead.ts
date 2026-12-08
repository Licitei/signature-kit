import { Command, Component, UiSchema } from "@effect/ui";
import { Html } from "@effect/ui/html";
import { LocalClient } from "@signature-kit/browser/client";
import { FontFamily, FontLibrary, withFonts } from "@signature-kit/engine/fonts";
import { Brand, brandTheme, Cnpj } from "@signature-kit/engine/letterheads";
import { DocumentHeader, ProposalItems, SignatureBlock } from "@signature-kit/engine/pdf-blocks";
import { Letterhead, LetterheadDesign } from "@signature-kit/engine/pdf-letterheads";
import { component as pdfComponent, renderDocument } from "@signature-kit/engine/pdf-ui";
import { fontLibraryBrowserLayer } from "@signature-kit/engine/wasm/fonts";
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
  secondary: Schema.String,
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
  "secondary",
  "tagline",
]);
type BrandField = typeof BrandField.Type;
const Sample = Schema.Literals(["proposal", "declaration"]);
type Sample = typeof Sample.Type;
const Settings = Schema.Struct({
  design: LetterheadDesign,
  heading: FontFamily,
  body: FontFamily,
  sample: Sample,
});
type Settings = typeof Settings.Type;
const SettingField = Schema.Literals(["design", "heading", "body", "sample"]);
type SettingField = typeof SettingField.Type;

const Message = UiSchema.TaggedEnum({
  Warmed: { ok: Schema.Boolean },
  EngineFailed: {},
  ChangedField: { field: BrandField, value: Schema.String },
  ChangedSetting: { setting: SettingField, value: Schema.String },
  ChoseLogo: { files: Schema.Array(Schema.instanceOf(File)) },
  ChangedDrag: { over: Schema.Boolean },
  Rendered: { preview: Schema.String, pdf: Schema.String },
  Failed: { message: Schema.String },
});

const Model = Schema.Struct({
  engine: EngineState,
  state: ToolState,
  form: BrandForm,
  settings: Settings,
  logo: Schema.NullOr(Schema.String),
  over: Schema.Boolean,
  preview: Schema.NullOr(Schema.String),
  pdf: Schema.NullOr(Schema.String),
  problem: Schema.NullOr(Schema.String),
});

const artDesigns: ReadonlyArray<{ readonly value: LetterheadDesign; readonly label: string }> = [
  { value: "chapada", label: "Chapada" },
  { value: "charfield", label: "Campo ASCII" },
  { value: "glyphband", label: "Glifos do ofício" },
  { value: "command", label: "Logo de comando" },
  { value: "emblem", label: "Emblema ASCII" },
  { value: "lettering", label: "Letreiro hachurado" },
  { value: "outline", label: "Pixel vazado" },
  { value: "terminal", label: "Terminal" },
  { value: "datasheet", label: "Ficha técnica" },
  { value: "monogram", label: "Monograma ASCII" },
  { value: "bitmap", label: "Bitmap monocor" },
  { value: "gazette", label: "Gazeta" },
  { value: "horizon", label: "Horizonte pixel" },
  { value: "blocks", label: "Escada de blocos" },
  { value: "riso", label: "Risografia" },
  { value: "scanline", label: "Varredura" },
  { value: "dotseal", label: "Selo de pontos" },
  { value: "figure", label: "Figura técnica" },
  { value: "hatchrule", label: "Filetes hachurados" },
  { value: "cartridge", label: "Cartucho 1-bit" },
  { value: "window", label: "Janela 1-bit" },
  { value: "stamp", label: "Carimbo" },
  { value: "stipple", label: "Pontilhismo" },
  { value: "nocturne", label: "Noturno" },
  { value: "blueprint", label: "Prancha técnica" },
  { value: "tractor", label: "Formulário contínuo" },
  { value: "topography", label: "Topografia" },
];

const designs: ReadonlyArray<{ readonly value: LetterheadDesign; readonly label: string }> = [
  ...artDesigns,
  { value: "classic", label: "Clássico" },
  { value: "topBand", label: "Faixa no topo" },
  { value: "sideStripe", label: "Faixa lateral" },
  { value: "minimal", label: "Minimalista" },
  { value: "formal", label: "Formal" },
  { value: "editorial", label: "Editorial" },
  { value: "ledger", label: "Grade" },
  { value: "corner", label: "Canto" },
  { value: "institutional", label: "Institucional" },
];

const fonts: ReadonlyArray<{ readonly value: FontFamily; readonly label: string }> = [
  { value: "Plex Sans", label: "IBM Plex Sans" },
  { value: "Plex Serif", label: "IBM Plex Serif" },
  { value: "Geist", label: "Geist" },
];

const samples: ReadonlyArray<{ readonly value: Sample; readonly label: string }> = [
  { value: "proposal", label: "Proposta de preços" },
  { value: "declaration", label: "Declaração" },
];

const choices: Readonly<
  Record<SettingField, ReadonlyArray<{ readonly value: string; readonly label: string }>>
> = { design: designs, heading: fonts, body: fonts, sample: samples };

const settingLabels: ReadonlyArray<{ readonly setting: SettingField; readonly label: string }> = [
  { setting: "design", label: "Modelo" },
  { setting: "sample", label: "Documento de exemplo" },
  { setting: "heading", label: "Fonte do nome" },
  { setting: "body", label: "Fonte do texto" },
];

const logoSlot = "logo";

const asset = (name: string) =>
  Effect.tryPromise({
    try: async (signal) => {
      const response = await fetch(`/letterheads/art/${name}`, { signal });
      return response.ok
        ? new Uint8Array(await response.arrayBuffer())
        : Promise.reject(response.status);
    },
    catch: () => "unavailable",
  }).pipe(Effect.option);

const SampleDocument = pdfComponent({
  name: "LetterheadSample",
  props: Schema.Struct({
    design: LetterheadDesign,
    brand: Brand,
    sample: Sample,
    artwork: Schema.optional(Schema.Uint8Array),
    highlights: Schema.optional(Schema.Uint8Array),
  }),
  model: Schema.Struct({}),
  message: Schema.Never,
}).make({
  init: () => ({}),
  update: ($) => $.model,
  view: (h) => {
    const { design, brand, sample, artwork, highlights } = h.props;
    const paragraph = (text: string) =>
      h.text.style({ textAlign: "justify", lineHeight: 1.55, margin: [0, 0, 8, 0] }).children(text);
    return h.document(
      Letterhead(h, { design, brand, artwork, highlights }).children(
        ...(sample === "proposal"
          ? [
              DocumentHeader(h, {
                reference: "Pregão eletrônico nº 90.014/2026",
                title: "Proposta de preços",
                summary:
                  "Apresentamos nossa proposta para o fornecimento descrito abaixo, nos termos do edital e de seus anexos.",
              }),
              ProposalItems(h, {
                items: [
                  {
                    description: "Cadeira giratória com apoio lombar",
                    unit: "UN",
                    quantity: 40,
                    unitPrice: 689.9,
                  },
                  {
                    description: "Mesa de trabalho 140 × 70 cm",
                    unit: "UN",
                    quantity: 20,
                    unitPrice: 1245,
                  },
                  {
                    description: "Armário alto com duas portas",
                    unit: "UN",
                    quantity: 8,
                    unitPrice: 1890.5,
                  },
                  {
                    description: "Montagem e instalação",
                    unit: "SV",
                    quantity: 1,
                    unitPrice: 3200,
                  },
                ],
              }),
              paragraph(
                "Validade da proposta: 60 dias. Prazo de entrega: 30 dias corridos após o recebimento da nota de empenho.",
              ),
            ]
          : [
              h.text
                .style({
                  fontSize: 14,
                  fontWeight: 700,
                  textAlign: "center",
                  margin: [0, 0, 18, 0],
                })
                .children("Declaração de inexistência de fato impeditivo"),
              paragraph(
                "A empresa acima qualificada declara, sob as penas da lei, que até a presente data inexistem fatos impeditivos para sua habilitação no presente processo licitatório, ciente da obrigatoriedade de declarar ocorrências posteriores.",
              ),
              paragraph(
                "Por ser expressão da verdade, firma a presente declaração para que produza seus efeitos legais.",
              ),
            ]),
        SignatureBlock(h, {
          anchor: "assinatura",
          name: "Representante legal",
          place: "Local e data",
        }),
      ),
    );
  },
});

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
    settings: Settings,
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
      const library = yield* FontLibrary;
      return ({ form, settings, previous }) =>
        Effect.gen(function* () {
          yield* Effect.sleep("200 millis");
          const cnpjText = form.cnpj.trim();
          const cnpj =
            cnpjText === ""
              ? Option.some(undefined)
              : yield* Schema.decodeUnknownEffect(Cnpj)(cnpjText).pipe(Effect.option);
          if (Option.isNone(cnpj))
            return Message.Failed({
              message: "Digite um CNPJ válido no formato 00.000.000/0000-00 ou deixe em branco.",
            });
          const logoFile = yield* files.get(logoSlot);
          const logo = Option.isSome(logoFile)
            ? yield* logoOf(logoFile.value).pipe(Effect.option)
            : Option.none();
          const brand = yield* Schema.decodeUnknownEffect(Brand)({
            name: form.name.trim(),
            cnpj: cnpj.value,
            address: optional(form.address),
            contact: {
              phone: optional(form.phone),
              email: optional(form.email),
              site: optional(form.site),
            },
            colors: { primary: form.color, secondary: form.secondary },
            typography: { heading: settings.heading, body: settings.body },
            tagline: optional(form.tagline),
            logo: Option.getOrUndefined(logo),
          }).pipe(Effect.option);
          if (Option.isNone(brand))
            return Message.Failed({ message: "Preencha o nome da empresa." });
          const [artwork, highlights] =
            settings.design === "chapada"
              ? yield* Effect.all([asset("chapada.jpg"), asset("chapada-sun.jpg")])
              : [Option.none(), Option.none()];
          const document = yield* renderDocument(SampleDocument, {
            design: settings.design,
            brand: brand.value,
            sample: settings.sample,
            artwork: Option.getOrUndefined(artwork),
            highlights: Option.getOrUndefined(highlights),
          });
          const options = yield* withFonts(document, {
            theme: brandTheme(brand.value),
            metadata: { title: "Papel timbrado" },
          }).pipe(
            // [allow-provide: docs tool hands its loaded font library to the composer]
            Effect.provideService(FontLibrary, library),
          );
          const revision = yield* client.composePdf({ document, options });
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
          Effect.catchTag("ComposeError", () =>
            Effect.succeed(
              Message.Failed({
                message:
                  "Não foi possível montar o documento com esses dados. Revise o logo e os campos.",
              }),
            ),
          ),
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
  secondary: "#b45309",
  tagline: "",
};

const initialSettings: Settings = {
  design: "chapada",
  heading: "Plex Sans",
  body: "Plex Sans",
  sample: "proposal",
};

const fields: ReadonlyArray<{
  readonly field: BrandField;
  readonly label: string;
  readonly type: string;
}> = [
  { field: "name", label: "Nome da empresa", type: "text" },
  { field: "cnpj", label: "CNPJ (opcional)", type: "text" },
  { field: "address", label: "Endereço (opcional)", type: "text" },
  { field: "phone", label: "Telefone (opcional)", type: "tel" },
  { field: "email", label: "E-mail (opcional)", type: "email" },
  { field: "site", label: "Site (opcional)", type: "text" },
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
      settings: initialSettings,
      logo: null,
      over: false,
      preview: null,
      pdf: null,
      problem: null,
    }).run(
      Warm.make(),
      RenderLetterhead.make({ form: initialForm, settings: initialSettings, previous: [] }),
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
        RenderLetterhead.make({ form, settings: $.model.settings, previous: previousOf($.model) }),
      );
    },
    ChangedSetting: ($, { setting, value }) => {
      const settings = Schema.decodeUnknownOption(Settings)({
        ...$.model.settings,
        [setting]: value,
      }).pipe(Option.getOrElse(() => $.model.settings));
      return $.evolve({ settings, state: "working" }).run(
        RenderLetterhead.make({ form: $.model.form, settings, previous: previousOf($.model) }),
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
          settings: $.model.settings,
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
        h.div
          .attr("class", cx(kit.gallery))
          .attr("data-letterhead-gallery", "")
          .children(
            ...artDesigns.map(({ value, label }) =>
              h.button
                .attr("type", "button")
                .attr(
                  "class",
                  cx(kit.galleryItem, model.settings.design === value && kit.galleryItemActive),
                )
                .attr("aria-pressed", model.settings.design === value ? "true" : "false")
                .on("click", Message.ChangedSetting({ setting: "design", value }))
                .children(
                  h.img
                    .attr("class", cx(kit.galleryImage))
                    .attr("src", `/letterheads/${value}.png`)
                    .attr("width", "280")
                    .attr("height", "396")
                    .attr("loading", "lazy")
                    .attr("alt", `Modelo ${label}`),
                  label,
                )
                .key(value),
            ),
          ),
        h.div.attr("class", cx(kit.split)).children(
          h.div.attr("class", cx(kit.controls)).children(
            ...settingLabels.map(({ setting, label }) =>
              Select(h, {
                key: setting,
                props: {
                  id: `tool-letterhead-${setting}`,
                  label,
                  value: model.settings[setting],
                  items: choices[setting],
                },
                onPick: (value) => Message.ChangedSetting({ setting, value }),
              }),
            ),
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
            h.label.attr("class", cx(kit.colorRow)).children(
              h.input
                .attr("type", "color")
                .attr("id", "tool-letterhead-secondary")
                .attr("class", cx(kit.color))
                .value(model.form.secondary)
                .on("input", ({ value }) => Message.ChangedField({ field: "secondary", value })),
              "Cor de apoio",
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
    Layer.provide([toolClientLayer, ChosenFiles.layer, ObjectUrls.layer, fontLibraryBrowserLayer]),
  ),
  { onFailure: () => Message.EngineFailed(), server: false, local: true },
);
