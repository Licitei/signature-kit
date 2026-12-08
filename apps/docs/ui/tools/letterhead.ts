import { Command, Component, Mount, UiSchema } from "@effect/ui";
import { Html } from "@effect/ui/html";
import { LocalClient } from "@signature-kit/browser/client";
import { detectPhotoFormat, PhotoFocus, photoSource } from "@signature-kit/engine/compose";
import { FontFamily, FontLibrary, withFonts } from "@signature-kit/engine/fonts";
import { Brand, brandTheme, Cnpj } from "@signature-kit/engine/letterheads";
import { DocumentHeader, ProposalItems, SignatureBlock } from "@signature-kit/engine/pdf-blocks";
import { Letterhead, LetterheadDesign } from "@signature-kit/engine/pdf-letterheads";
import { component as pdfComponent, renderDocument } from "@signature-kit/engine/pdf-ui";
import { fontLibraryBrowserLayer } from "@signature-kit/engine/wasm/fonts";
import { LocalError } from "@signature-kit/engine/rpc";
import { Effect, Layer, Option, Schema, Stream } from "effect";
import { Accordion, toggleExpanded } from "../fluid/components/accordion";
import type { Options as AccordionOptions } from "../fluid/components/accordion";
import { Button } from "../fluid/components/button";
import { Field, FieldLabel } from "../fluid/components/field";
import { Slider } from "../fluid/components/slider";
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
const Tuning = Schema.Struct({
  exposure: Schema.Finite,
  brightness: Schema.Finite,
  contrast: Schema.Finite,
  saturation: Schema.Finite,
  gamma: Schema.Finite,
  sharpen: Schema.Finite,
  vignette: Schema.Finite,
  blur: Schema.Finite,
  posterize: Schema.Finite,
  edges: Schema.Finite,
  grayscale: Schema.Boolean,
  duotone: Schema.Boolean,
});
type Tuning = typeof Tuning.Type;
const TuningField = Schema.Literals([
  "exposure",
  "brightness",
  "contrast",
  "saturation",
  "gamma",
  "sharpen",
  "vignette",
  "blur",
  "posterize",
]);
type TuningField = typeof TuningField.Type;
const PhotoPreset = Schema.Literals(["natural", "soft", "mono", "duotone", "engraving", "custom"]);
type PhotoPreset = typeof PhotoPreset.Type;
const PhotoLook = Schema.Struct({ focus: PhotoFocus, tuning: Tuning });
const ChosenPhoto = Schema.Struct({
  name: Schema.String,
  thumb: Schema.String,
  focus: PhotoFocus,
  preset: PhotoPreset,
  tuning: Tuning,
});
type ChosenPhoto = typeof ChosenPhoto.Type;

const Message = UiSchema.TaggedEnum({
  Warmed: { ok: Schema.Boolean },
  EngineFailed: {},
  ChangedField: { field: BrandField, value: Schema.String },
  ChangedSetting: { setting: SettingField, value: Schema.String },
  ChoseLogo: { files: Schema.Array(Schema.instanceOf(File)) },
  ChosePhoto: { files: Schema.Array(Schema.instanceOf(File)) },
  UsedSamplePhoto: {},
  KeptPhoto: { name: Schema.String, thumb: Schema.String },
  RemovedPhoto: {},
  MovedFocus: { x: Schema.Finite, y: Schema.Finite },
  PickedPreset: { preset: PhotoPreset },
  ChangedTuning: { field: TuningField, value: Schema.Finite },
  ToggledAdjustments: { value: Schema.String },
  ChangedDrag: { over: Schema.Boolean },
  ChangedPhotoDrag: { over: Schema.Boolean },
  Rendered: { preview: Schema.String, pdf: Schema.String },
  Failed: { message: Schema.String },
});

const Model = Schema.Struct({
  engine: EngineState,
  state: ToolState,
  form: BrandForm,
  settings: Settings,
  logo: Schema.NullOr(Schema.String),
  photo: Schema.NullOr(ChosenPhoto),
  designPicked: Schema.Boolean,
  expanded: Schema.Array(Schema.String),
  over: Schema.Boolean,
  photoOver: Schema.Boolean,
  preview: Schema.NullOr(Schema.String),
  pdf: Schema.NullOr(Schema.String),
  problem: Schema.NullOr(Schema.String),
});

const artDesigns: ReadonlyArray<{ readonly value: LetterheadDesign; readonly label: string }> = [
  { value: "chapada", label: "Chapada" },
  { value: "scanline", label: "Varredura" },
  { value: "charfield", label: "Campo ASCII" },
  { value: "horizon", label: "Horizonte pixel" },
  { value: "blocks", label: "Escada de blocos" },
  { value: "monogram", label: "Monograma ASCII" },
  { value: "stipple", label: "Pontilhismo" },
  { value: "bitmap", label: "Bitmap monocor" },
  { value: "riso", label: "Risografia" },
  { value: "gazette", label: "Gazeta" },
  { value: "window", label: "Janela 1-bit" },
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
  { value: "photo", label: "Fotografia" },
];

const neutral: Tuning = {
  exposure: 0,
  brightness: 0,
  contrast: 0,
  saturation: 0,
  gamma: 1,
  sharpen: 0,
  vignette: 0,
  blur: 0,
  posterize: 0,
  edges: 0,
  grayscale: false,
  duotone: false,
};

const presets: ReadonlyArray<{
  readonly value: Exclude<PhotoPreset, "custom">;
  readonly label: string;
  readonly tuning: Tuning;
}> = [
  { value: "natural", label: "Natural", tuning: neutral },
  {
    value: "soft",
    label: "Suave",
    tuning: { ...neutral, exposure: 0.2, contrast: -0.2, saturation: -0.3, vignette: 0.2 },
  },
  { value: "mono", label: "P&B", tuning: { ...neutral, contrast: 0.15, grayscale: true } },
  {
    value: "duotone",
    label: "Duotone da marca",
    tuning: { ...neutral, contrast: 0.1, duotone: true },
  },
  {
    value: "engraving",
    label: "Gravura",
    tuning: { ...neutral, contrast: 0.45, sharpen: 1.5, edges: 0.5, grayscale: true },
  },
];

const sliders: ReadonlyArray<{
  readonly field: TuningField;
  readonly label: string;
  readonly min?: number;
  readonly max?: number;
  readonly step?: number;
  readonly steps?: ReadonlyArray<number>;
  readonly format?: (value: number) => string;
}> = [
  { field: "exposure", label: "Exposição", min: -2, max: 2, step: 0.1 },
  { field: "brightness", label: "Brilho", min: -1, max: 1, step: 0.05 },
  { field: "contrast", label: "Contraste", min: -1, max: 1, step: 0.05 },
  { field: "saturation", label: "Saturação", min: -1, max: 1, step: 0.05 },
  { field: "gamma", label: "Gama", min: 0.4, max: 2.4, step: 0.1 },
  { field: "sharpen", label: "Nitidez", min: 0, max: 4, step: 0.25 },
  { field: "vignette", label: "Vinheta", min: 0, max: 1, step: 0.05 },
  { field: "blur", label: "Desfoque", min: 0, max: 16, step: 0.5 },
  {
    field: "posterize",
    label: "Posterização",
    steps: [0, 2, 3, 4, 6, 8, 12, 16],
    format: (value) => (value === 0 ? "Não" : `${value} tons`),
  },
];

const adjustmentsGroup = "ajustes";
const adjustmentsAccordion = {
  items: [{ value: adjustmentsGroup, label: "Ajustes" }],
  type: "single",
  collapsible: true,
} satisfies AccordionOptions;

const tint = (hex: string, amount: number) => {
  const channel = (offset: number) => {
    const value = Number.parseInt(hex.slice(offset, offset + 2), 16);
    return Math.round(value + (255 - value) * amount)
      .toString(16)
      .padStart(2, "0");
  };
  return `#${channel(1)}${channel(3)}${channel(5)}`;
};

const adjustmentsOf = (tuning: Tuning, primary: string) => ({
  ...(tuning.exposure === 0 ? {} : { exposure: tuning.exposure }),
  ...(tuning.brightness === 0 ? {} : { brightness: tuning.brightness }),
  ...(tuning.contrast === 0 ? {} : { contrast: tuning.contrast }),
  ...(tuning.saturation === 0 ? {} : { saturation: tuning.saturation }),
  ...(tuning.gamma === 1 ? {} : { gamma: tuning.gamma }),
  ...(tuning.sharpen === 0 ? {} : { sharpen: { amount: tuning.sharpen } }),
  ...(tuning.vignette === 0 ? {} : { vignette: { amount: tuning.vignette } }),
  ...(tuning.blur === 0 ? {} : { blur: tuning.blur }),
  ...(tuning.posterize < 2 ? {} : { posterize: tuning.posterize }),
  ...(tuning.edges === 0 ? {} : { edges: tuning.edges }),
  ...(tuning.grayscale ? { grayscale: true } : {}),
  ...(tuning.duotone ? { tone: [primary, tint(primary, 0.86)] } : {}),
});

const clamp = (value: number) => Math.min(1, Math.max(0, value));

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
const photoSlot = "photo";
const samplePhoto = { href: "/photos/canteiro-de-obras.webp", name: "canteiro-de-obras.webp" };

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

const rejectedPhoto = "Use uma foto em JPEG, PNG ou WebP.";

const keepPhoto = (
  files: ChosenFiles["Service"],
  urls: ObjectUrls["Service"],
  file: File,
  previous: string | null,
) =>
  Effect.gen(function* () {
    const bytes = yield* fileBytes(file);
    if (detectPhotoFormat(bytes) === undefined) return Message.Failed({ message: rejectedPhoto });
    yield* files.put(photoSlot, file);
    yield* urls.revoke(previous === null ? [] : [previous]);
    return Message.KeptPhoto({ name: file.name, thumb: yield* urls.make(file) });
  }).pipe(Effect.orElseSucceed(() => Message.Failed({ message: rejectedPhoto })));

class KeepPhoto extends Command.Service<KeepPhoto>()("docs/letterhead/KeepPhoto", {
  args: { file: Schema.instanceOf(File), previous: Schema.NullOr(Schema.String) },
  success: Message,
  mode: "switch",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const files = yield* ChosenFiles;
      const urls = yield* ObjectUrls;
      return ({ file, previous }) => keepPhoto(files, urls, file, previous);
    }),
  );
}

class LoadSamplePhoto extends Command.Service<LoadSamplePhoto>()(
  "docs/letterhead/LoadSamplePhoto",
  { args: { previous: Schema.NullOr(Schema.String) }, success: Message, mode: "switch" },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const files = yield* ChosenFiles;
      const urls = yield* ObjectUrls;
      return ({ previous }) =>
        Effect.tryPromise({
          try: async () => {
            const response = await fetch(samplePhoto.href);
            return response.ok ? await response.blob() : undefined;
          },
          catch: () => new LocalError({ code: "pdfReadFailed" }),
        }).pipe(
          Effect.flatMap((blob) =>
            blob === undefined
              ? Effect.succeed(
                  Message.Failed({ message: "Não foi possível carregar a foto de exemplo." }),
                )
              : keepPhoto(
                  files,
                  urls,
                  new File([blob], samplePhoto.name, { type: blob.type }),
                  previous,
                ),
          ),
          Effect.orElseSucceed(() =>
            Message.Failed({ message: "Não foi possível carregar a foto de exemplo." }),
          ),
        );
    }),
  );
}

class DropPhoto extends Command.Service<DropPhoto>()("docs/letterhead/DropPhoto", {
  args: { thumb: Schema.String },
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const files = yield* ChosenFiles;
      const urls = yield* ObjectUrls;
      return ({ thumb }) => files.drop(photoSlot).pipe(Effect.andThen(urls.revoke([thumb])));
    }),
  );
}

const FocusPointer = Mount.makeStream("LetterheadFocusPointer", { args: {} }, (node: HTMLElement) =>
  Stream.fromEventListener<MouseEvent>(node, "click").pipe(
    Stream.map((event) => {
      const bounds = node.getBoundingClientRect();
      return {
        x: (event.clientX - bounds.left) / bounds.width,
        y: (event.clientY - bounds.top) / bounds.height,
      };
    }),
  ),
);

const focusKey = (focus: { readonly x: number; readonly y: number }, key: string) => {
  const step = 0.05;
  if (key === "ArrowLeft") return Message.MovedFocus({ x: focus.x - step, y: focus.y });
  if (key === "ArrowRight") return Message.MovedFocus({ x: focus.x + step, y: focus.y });
  if (key === "ArrowUp") return Message.MovedFocus({ x: focus.x, y: focus.y - step });
  if (key === "ArrowDown") return Message.MovedFocus({ x: focus.x, y: focus.y + step });
  return undefined;
};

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
    photo: Schema.NullOr(PhotoLook),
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
      return ({ form, settings, photo, previous }) =>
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
          const photoFile = photo === null ? Option.none() : yield* files.get(photoSlot);
          const brandPhoto =
            photo === null || Option.isNone(photoFile)
              ? undefined
              : {
                  source: yield* photoSource(yield* fileBytes(photoFile.value)),
                  focus: photo.focus,
                  adjustments: adjustmentsOf(photo.tuning, form.color),
                };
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
            photo: brandPhoto,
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
                  "Não foi possível montar o documento com esses dados. Revise o logo, a foto e os campos.",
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

type Model = typeof Model.Type;

const rendering = (model: Model) =>
  RenderLetterhead.make({
    form: model.form,
    settings: model.settings,
    photo: model.photo === null ? null : { focus: model.photo.focus, tuning: model.photo.tuning },
    previous: previousOf(model),
  });

const initialModel: Model = {
  engine: "starting",
  state: "working",
  form: initialForm,
  settings: initialSettings,
  logo: null,
  photo: null,
  designPicked: false,
  expanded: [],
  over: false,
  photoOver: false,
  preview: null,
  pdf: null,
  problem: null,
};

const LetterheadDef = Html.component({
  name: "LetterheadTool",
  props: Schema.Struct({}),
  model: Model,
  message: Message,
});

const photoEditor = LetterheadDef.fragment(
  (h, photo: ChosenPhoto, expanded: ReadonlyArray<string>) =>
    h.div.attr("class", cx(kit.photo)).children(
      h.div
        .attr("class", cx(kit.focusFrame))
        .attrs({
          role: "button",
          tabindex: "0",
          "aria-label":
            "Ponto de foco da foto. Clique na foto ou use as setas para escolher a parte que aparece no cabeçalho.",
          "data-photo-focus": `${photo.focus.x.toFixed(2)},${photo.focus.y.toFixed(2)}`,
        })
        .onMount(FocusPointer({}).pipe(Mount.map(({ x, y }) => Message.MovedFocus({ x, y }))))
        .on("keydown", ({ key }) => focusKey(photo.focus, key), { preventDefault: true })
        .children(
          h.img
            .attr("class", cx(kit.focusImage))
            .attr("src", photo.thumb)
            .attr("alt", "")
            .attr("draggable", "false"),
          h.span
            .attr("class", cx(kit.focusMarker))
            .attr("aria-hidden", "true")
            .style({ left: `${photo.focus.x * 100}%`, top: `${photo.focus.y * 100}%` }),
        ),
      h.p
        .attr("class", cx(kit.note))
        .children("Toque na foto para escolher o ponto que fica sempre visível."),
      h.div
        .attr("class", cx(kit.actions))
        .attr("role", "group")
        .attr("aria-label", "Estilo da foto")
        .children(
          ...presets.map(({ value, label }) =>
            Button(h, {
              variant: "secondary",
              size: "sm",
              active: photo.preset === value,
              children: label,
              onPress: Message.PickedPreset({ preset: value }),
            })
              .key(value)
              .attr("aria-pressed", photo.preset === value ? "true" : "false")
              .attr("data-photo-preset", value),
          ),
        ),
      Accordion(h, {
        id: "tool-letterhead-adjustments",
        ...adjustmentsAccordion,
        size: "compact",
        expanded,
        onPress: (value) => Message.ToggledAdjustments({ value }),
        renderContent: () =>
          h.div.attr("class", cx(kit.controls)).children(
            ...sliders.map(({ field, label, min, max, step, steps, format }) =>
              Slider(h, {
                key: field,
                props: {
                  id: `tool-letterhead-${field}`,
                  label,
                  value: photo.tuning[field],
                  min,
                  max,
                  step,
                  steps,
                  formatValue: format,
                  showValue: true,
                },
                onEmit: { RequestedValue: ({ value }) => Message.ChangedTuning({ field, value }) },
              }),
            ),
          ),
      }),
      h.div.attr("class", cx(kit.actions)).children(
        Button(h, {
          variant: "tertiary",
          size: "sm",
          children: "Remover foto",
          onPress: Message.RemovedPhoto(),
        }).attr("data-photo-remove", ""),
      ),
    ),
);

const photoView = LetterheadDef.fragment((h, model: Model) =>
  h.div
    .attr("class", cx(kit.photo))
    .attr("data-letterhead-photo", "")
    .children(
      fileDrop(h, {
        id: "tool-letterhead-photo",
        accept: "image/jpeg,image/png,image/webp",
        glyph: "image",
        title: model.photo?.name ?? "Foto (opcional)",
        hint: "JPEG, PNG ou WebP. A foto fica no seu navegador.",
        action: model.photo === null ? "Escolher" : "Trocar",
        over: model.photoOver,
        onFiles: (files) => Message.ChosePhoto({ files }),
        onOver: (over) => Message.ChangedPhotoDrag({ over }),
      }),
      model.photo === null
        ? h.div.attr("class", cx(kit.actions)).children(
            Button(h, {
              variant: "tertiary",
              size: "sm",
              children: "Usar foto de exemplo",
              onPress: Message.UsedSamplePhoto(),
            }).attr("data-photo-sample", ""),
          )
        : photoEditor(h, model.photo, model.expanded),
    ),
);

const LetterheadView = LetterheadDef.make({
  init: ($) => $.set(initialModel).run(Warm.make(), rendering(initialModel)),
  update: {
    Warmed: ($, { ok }) => $.evolve({ engine: ok ? "ready" : "failed" }),
    EngineFailed: ($) =>
      $.evolve({
        engine: "failed",
        state: "failed",
        problem: "Não foi possível iniciar a ferramenta. Recarregue a página e tente novamente.",
      }),
    ChangedDrag: ($, { over }) => $.evolve({ over }),
    ChangedPhotoDrag: ($, { over }) => $.evolve({ photoOver: over }),
    ChangedField: ($, { field, value }) => {
      const model: Model = {
        ...$.model,
        form: { ...$.model.form, [field]: value },
        state: "working",
      };
      return $.set(model).run(rendering(model));
    },
    ChangedSetting: ($, { setting, value }) => {
      const settings = Schema.decodeUnknownOption(Settings)({
        ...$.model.settings,
        [setting]: value,
      }).pipe(Option.getOrElse(() => $.model.settings));
      const model: Model = {
        ...$.model,
        settings,
        designPicked: $.model.designPicked || setting === "design",
        state: "working",
      };
      return $.set(model).run(rendering(model));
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
        rendering($.model),
      );
    },
    ChosePhoto: ($, { files }) => {
      const [file] = files;
      if (file === undefined) return $.evolve({ photoOver: false });
      return $.evolve({ photoOver: false, state: "working" }).run(
        KeepPhoto.make({ file, previous: $.model.photo?.thumb ?? null }),
      );
    },
    UsedSamplePhoto: ($) =>
      $.evolve({ state: "working" }).run(
        LoadSamplePhoto.make({ previous: $.model.photo?.thumb ?? null }),
      ),
    KeptPhoto: ($, { name, thumb }) => {
      const model: Model = {
        ...$.model,
        photo: {
          name,
          thumb,
          focus: { x: 0.5, y: 0.5 },
          preset: $.model.photo?.preset ?? "natural",
          tuning: $.model.photo?.tuning ?? neutral,
        },
        settings: $.model.designPicked
          ? $.model.settings
          : { ...$.model.settings, design: "photo" },
        state: "working",
      };
      return $.set(model).run(rendering(model));
    },
    RemovedPhoto: ($) => {
      if ($.model.photo === null) return $;
      const model: Model = {
        ...$.model,
        photo: null,
        settings: $.model.designPicked
          ? $.model.settings
          : { ...$.model.settings, design: initialSettings.design },
        state: "working",
      };
      return $.set(model).run(DropPhoto.make({ thumb: $.model.photo.thumb }), rendering(model));
    },
    MovedFocus: ($, { x, y }) => {
      if ($.model.photo === null) return $;
      const model: Model = {
        ...$.model,
        photo: { ...$.model.photo, focus: { x: clamp(x), y: clamp(y) } },
        state: "working",
      };
      return $.set(model).run(rendering(model));
    },
    PickedPreset: ($, { preset }) => {
      const picked = presets.find((item) => item.value === preset);
      if ($.model.photo === null || picked === undefined) return $;
      const model: Model = {
        ...$.model,
        photo: { ...$.model.photo, preset, tuning: picked.tuning },
        state: "working",
      };
      return $.set(model).run(rendering(model));
    },
    ChangedTuning: ($, { field, value }) => {
      if ($.model.photo === null) return $;
      const model: Model = {
        ...$.model,
        photo: {
          ...$.model.photo,
          preset: "custom",
          tuning: { ...$.model.photo.tuning, [field]: value },
        },
        state: "working",
      };
      return $.set(model).run(rendering(model));
    },
    ToggledAdjustments: ($, { value }) =>
      $.evolve({ expanded: (expanded) => toggleExpanded(expanded, value, adjustmentsAccordion) }),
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
        privacyNote(h, "Os dados, o logo e a foto ficam no seu navegador. Nada é enviado."),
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
            photoView(h, model),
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
  Layer.mergeAll(
    Warm.layer,
    KeepLogo.layer,
    KeepPhoto.layer,
    LoadSamplePhoto.layer,
    DropPhoto.layer,
    RenderLetterhead.layer,
  ).pipe(
    // [allow-provide: docs tool component assembly]
    Layer.provide([toolClientLayer, ChosenFiles.layer, ObjectUrls.layer, fontLibraryBrowserLayer]),
  ),
  { onFailure: () => Message.EngineFailed(), server: false, local: true },
);
