import { docsClientLayer } from "../docs-client";
import { Command, Component, Mount, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { LocalClient } from "@signature-kit/browser/client";
import { detectPhotoFormat, PhotoFocus, photoSource } from "@signature-kit/engine/compose";
import { FontFamily, FontLibrary, ScriptFamily, withFonts } from "@signature-kit/engine/fonts";
import { Brand, brandTheme, Cnpj } from "@signature-kit/engine/letterheads";
import { DocumentHeader, ProposalItems } from "@signature-kit/engine/pdf-blocks";
import {
  Letterhead,
  LetterheadDesign,
  letterheadStamp,
} from "@signature-kit/engine/pdf-letterheads";
import { rubricSource, SignaturePanel, stampSource } from "@signature-kit/engine/pdf-stamps";
import type { SignaturePreview } from "@signature-kit/engine/pdf-stamps";
import { component as pdfComponent, renderDocument } from "@signature-kit/engine/pdf-ui";
import { fontLibraryBrowserLayer } from "@signature-kit/engine/wasm/fonts";
import { LocalError } from "@signature-kit/engine/rpc";
import { SIGNATURE_FIELD_SIZE, Signatory } from "@signature-kit/engine/signatories";
import {
  StampConfigSchema,
  StampFade,
  StampField,
  StampPreset,
  stampPresets,
  stampSize,
} from "@signature-kit/engine/stamp";
import type { StampConfig, StampHandwriting } from "@signature-kit/engine/stamp";
import { Clock, Duration, Effect, Layer, Option, Schema, Stream } from "effect";
import { Accordion, toggleExpanded } from "../fluid/components/accordion";
import type { Options as AccordionOptions } from "../fluid/components/accordion";
import { Button } from "../fluid/components/button";
import { Checkbox } from "../fluid/components/checkbox";
import { Field, FieldLabel } from "../fluid/components/field";
import { Slider } from "../fluid/components/slider";
import { Input } from "../fluid/components/input";
import { Select } from "../fluid/components/select";
import { polyline, svg } from "../fluid/components/svg";
import { Switch } from "../fluid/components/switch";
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
const StampSource = Schema.Literals(["letterhead", ...StampPreset.literals]);
type StampSource = typeof StampSource.Type;
const StampShape = Schema.Literals(["horizontal", "vertical", "compact"]);
const Writing = Schema.Literals(["none", "typed", "drawn"]);
const PadPoint = Schema.Tuple([Schema.Finite, Schema.Finite]);
const PadStroke = Schema.Array(PadPoint);
type PadStroke = typeof PadStroke.Type;
const PadPhase = Schema.Literals(["start", "move", "end"]);
type PadPhase = typeof PadPhase.Type;
const ArtIntensity = Schema.Literals(["soft", "medium", "strong"]);
const ArtFade = Schema.Literals(["auto", ...StampFade.literals]);
const artIntensities = { soft: 0.3, medium: 0.6, strong: 0.9 } satisfies Record<
  typeof ArtIntensity.Type,
  number
>;
const StampForm = Schema.Struct({
  preset: StampSource,
  layout: StampShape,
  fields: Schema.Array(StampField),
  qr: Schema.Boolean,
  writing: Writing,
  font: ScriptFamily,
  strokes: Schema.Array(PadStroke),
  intensity: ArtIntensity,
  fade: ArtFade,
});
type StampForm = typeof StampForm.Type;
const StampControl = Schema.Literals(["preset", "layout", "writing", "font", "intensity", "fade"]);
type StampControl = typeof StampControl.Type;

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
  ChangedStamp: { control: StampControl, value: Schema.String },
  ToggledStampField: { field: StampField, checked: Schema.Boolean },
  ToggledStampQr: { checked: Schema.Boolean },
  Drew: { phase: PadPhase, x: Schema.Finite, y: Schema.Finite },
  ClearedDrawing: {},
  Rendered: { preview: Schema.String, pages: Schema.Array(Schema.String), pdf: Schema.String },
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
  stamp: StampForm,
  drawing: Schema.NullOr(PadStroke),
  preview: Schema.NullOr(Schema.String),
  pages: Schema.Array(Schema.String),
  pdf: Schema.NullOr(Schema.String),
  problem: Schema.NullOr(Schema.String),
});

const artDesigns: ReadonlyArray<{ readonly value: LetterheadDesign; readonly label: string }> = [
  { value: "chapada", label: "Chapada" },
  { value: "scanline", label: "Varredura" },
  { value: "horizon", label: "Horizonte pixel" },
  { value: "stipple", label: "Pontilhismo" },
  { value: "bitmap", label: "Bitmap monocor" },
  { value: "riso", label: "Risografia" },
  { value: "ascii", label: "ASCII" },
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

const stampSources: ReadonlyArray<{ readonly value: StampSource; readonly label: string }> = [
  { value: "letterhead", label: "Do timbrado" },
  { value: "classic", label: "Clássico" },
  { value: "manuscript", label: "Manuscrito" },
  { value: "seal", label: "Selo" },
  { value: "compact", label: "Compacto" },
  { value: "chapada", label: "Chapada (arte)" },
  { value: "horizon", label: "Horizonte (arte)" },
  { value: "scanline", label: "Scanline (arte)" },
  { value: "stipple", label: "Pontilhado (arte)" },
  { value: "riso", label: "Riso (arte)" },
  { value: "bitmap", label: "Bitmap (arte)" },
  { value: "ascii", label: "ASCII (arte)" },
  { value: "portrait", label: "Retrato (arte)" },
  { value: "guilloche", label: "Guilhochê (arte)" },
];

const stampChoices: Readonly<
  Record<StampControl, ReadonlyArray<{ readonly value: string; readonly label: string }>>
> = {
  preset: stampSources,
  layout: [
    { value: "horizontal", label: "Horizontal" },
    { value: "vertical", label: "Vertical" },
    { value: "compact", label: "Compacto" },
  ],
  writing: [
    { value: "none", label: "Sem assinatura manuscrita" },
    { value: "typed", label: "Digitada em fonte cursiva" },
    { value: "drawn", label: "Desenhada à mão" },
  ],
  font: ScriptFamily.literals.map((value) => ({ value, label: value })),
  intensity: [
    { value: "soft", label: "Suave" },
    { value: "medium", label: "Média" },
    { value: "strong", label: "Forte" },
  ],
  fade: [
    { value: "auto", label: "Do estilo" },
    { value: "linear", label: "Linear" },
    { value: "radial", label: "Radial" },
    { value: "moon", label: "Meia-lua" },
  ],
};

const stampControlLabels: Readonly<Record<StampControl, string>> = {
  preset: "Estilo do selo",
  layout: "Disposição",
  writing: "Assinatura manuscrita",
  font: "Fonte cursiva",
  intensity: "Intensidade da arte",
  fade: "Forma do esmaecimento",
};

const stampFieldLabels: Readonly<Record<StampField, string>> = {
  name: "Nome",
  document: "CPF ou CNPJ",
  organization: "Organização",
  role: "Cargo",
  time: "Data e hora",
  reason: "Motivo",
  location: "Local",
  issuer: "Emissor do certificado",
  icpBrasil: "Selo ICP-Brasil",
  verification: "Link de verificação",
};

const pad = { width: 320, height: 120, spacing: 1.2, points: 512, strokes: 64 };
const previewLimit = 4;
const previewIssuer = "AC Exemplo";

const stampBase = (preset: StampSource): StampConfig =>
  preset === "letterhead" ? { ...stampPresets.classic, frame: "line" } : stampPresets[preset];

const stampFormOf = (preset: StampSource, current: StampForm): StampForm => {
  const base = stampBase(preset);
  const typed = base.handwriting?.kind === "typed" ? base.handwriting.font : undefined;
  return {
    preset,
    layout: base.layout === "rubric" ? "horizontal" : base.layout,
    fields: base.fields,
    qr: base.qr === true,
    writing: typed === undefined ? "none" : "typed",
    font: typed ?? current.font,
    strokes: current.strokes,
    intensity: current.intensity,
    fade: current.fade,
  };
};

const handwritingOf = (stamp: StampForm): StampHandwriting | undefined => {
  if (stamp.writing === "typed") return { kind: "typed", font: stamp.font };
  if (stamp.writing === "drawn" && stamp.strokes.length > 0)
    return { kind: "drawn", strokes: stamp.strokes };
  return undefined;
};

const stampOverrides = (stamp: StampForm) => {
  const handwriting = handwritingOf(stamp);
  return {
    layout: stamp.layout,
    fields: stamp.fields,
    qr: stamp.qr && stamp.fields.includes("verification"),
    ...(handwriting === undefined ? {} : { handwriting }),
  };
};

const artOf = (stamp: StampForm, art: StampConfig["art"]): Pick<StampConfig, "art"> =>
  art === undefined
    ? {}
    : {
        art: {
          ...art,
          intensity: artIntensities[stamp.intensity],
          ...(stamp.fade === "auto" ? {} : { fade: stamp.fade }),
        },
      };

const stampCandidate = (stamp: StampForm, design: LetterheadDesign, brand: Brand) => {
  const overrides = stampOverrides(stamp);
  if (stamp.preset === "letterhead") {
    const own = letterheadStamp(design, brand, overrides).config;
    return { ...own, ...artOf(stamp, own.art) };
  }
  const base = stampBase(stamp.preset);
  return {
    ...artOf(stamp, base.art),
    ...(base.frame === undefined ? {} : { frame: base.frame }),
    ...(base.mark === undefined ? {} : { mark: base.mark }),
    ...(base.colors === undefined ? {} : { colors: base.colors }),
    ...(base.fontFamily === undefined ? {} : { fontFamily: base.fontFamily }),
    ...overrides,
  };
};

const person: Signatory = {
  id: "representante",
  name: "Maria Oliveira Santos",
  role: "Representante legal",
  document: "52998224725",
};

const sampleCompany: Signatory = {
  id: "empresa",
  name: "Construtora Exemplo Ltda.",
  role: "Contratada",
  document: "11.222.333/0001-81",
};

const signatoriesOf = (brand: Brand): ReadonlyArray<Signatory> => {
  const company = {
    ...sampleCompany,
    name: brand.name,
    document: brand.cnpj ?? sampleCompany.document,
  };
  return [person, Schema.is(Signatory)(company) ? company : sampleCompany];
};

const clauses: ReadonlyArray<string> = [
  "1. Objeto. O fornecimento compreende todos os materiais, a mão de obra, os equipamentos, os transportes, os seguros, os tributos e os encargos necessários à execução completa do objeto, conforme as especificações do termo de referência e de seus anexos, sem qualquer custo adicional para a contratante.",
  "2. Preços. Os preços apresentados são fixos e irreajustáveis durante a vigência da proposta e incluem todas as despesas diretas e indiretas, inclusive frete até o local de entrega, embalagens, impostos, taxas, contribuições e demais encargos incidentes sobre o fornecimento.",
  "3. Entrega. A entrega será feita em remessa única, no endereço indicado pela contratante, em dias úteis, no horário das 8h às 17h, mediante agendamento prévio com o fiscal do contrato. Os itens serão entregues montados, embalados e identificados com o número da nota de empenho.",
  "4. Garantia. Os bens têm garantia mínima de doze meses contra defeitos de fabricação, contada do recebimento definitivo. Durante esse período, a contratada substituirá ou reparará, sem ônus, os itens defeituosos em até dez dias úteis após a comunicação formal.",
  "5. Pagamento. O pagamento será efetuado em até trinta dias após o recebimento definitivo e a apresentação da nota fiscal, por crédito em conta corrente de titularidade da contratada, observadas a regularidade fiscal e trabalhista e as retenções previstas em lei.",
  "6. Obrigações. A contratada manterá, durante toda a execução, as condições de habilitação e qualificação exigidas na licitação, responderá pelos danos causados à administração ou a terceiros e designará preposto para atender às solicitações da fiscalização.",
  "7. Sanções. O atraso injustificado na entrega sujeita a contratada às sanções previstas no edital e na Lei nº 14.133/2021, sem prejuízo da rescisão do contrato e da reparação das perdas e danos decorrentes do inadimplemento.",
  "8. Declarações. A proponente declara que conhece e aceita integralmente as condições do edital, que cumpre os requisitos de habilitação, que não emprega menores em desacordo com a Constituição Federal e que a proposta foi elaborada de forma independente.",
  "9. Foro. As partes elegem o foro da sede da contratante para dirimir as questões oriundas deste instrumento que não possam ser resolvidas na esfera administrativa, com renúncia a qualquer outro, por mais privilegiado que seja.",
];

const logoSlot = "logo";
const photoSlot = "photo";
const samplePhoto = { href: "/photos/canteiro-de-obras.webp", name: "canteiro-de-obras.webp" };

const assetDeadline = Duration.seconds(30);

const asset = (name: string) =>
  Effect.tryPromise({
    try: async (signal) => {
      const response = await fetch(`/letterheads/art/${name}`, { signal });
      return response.ok
        ? new Uint8Array(await response.arrayBuffer())
        : Promise.reject(response.status);
    },
    catch: () => "unavailable",
  }).pipe(
    Effect.timeoutOrElse({ duration: assetDeadline, orElse: () => Effect.fail("unavailable") }),
    Effect.option,
  );

const SampleDocument = pdfComponent({
  name: "LetterheadSample",
  props: Schema.Struct({
    design: LetterheadDesign,
    brand: Brand,
    sample: Sample,
    artwork: Schema.optional(Schema.Uint8Array),
    highlights: Schema.optional(Schema.Uint8Array),
    stamp: StampConfigSchema,
    fromLetterhead: Schema.Boolean,
    signedAt: Schema.Date,
  }),
  model: Schema.Struct({}),
  message: Schema.Never,
}).make({
  init: () => ({}),
  update: ($) => $.model,
  view: (h) => {
    const { design, brand, sample, artwork, highlights, stamp, fromLetterhead, signedAt } = h.props;
    const signatories = signatoriesOf(brand);
    const marks = fromLetterhead
      ? letterheadStamp(design, brand, stamp)
      : { stamp: stampSource(stamp), rubric: rubricSource(stamp) };
    const preview: SignaturePreview = {
      stamp: marks.stamp,
      rubric: marks.rubric,
      signedAt,
      issuer: previewIssuer,
    };
    const natural = stampSize(stamp);
    const day = new Intl.DateTimeFormat("pt-BR", {
      dateStyle: "long",
      timeZone: "America/Sao_Paulo",
    }).format(signedAt);
    const paragraph = (text: string) =>
      h.text.style({ textAlign: "justify", lineHeight: 1.55, margin: [0, 0, 8, 0] }).children(text);
    return h.document(
      Letterhead(h, { design, brand, artwork, highlights, signatories, preview }).children(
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
        h.text
          .style({ fontSize: 11, fontWeight: 700, margin: [10, 0, 8, 0] })
          .children("Condições gerais"),
        ...clauses.map(paragraph),
        SignaturePanel(h, {
          signatories,
          place: `São Paulo, ${day}`,
          preview,
          fieldSize: natural.width <= SIGNATURE_FIELD_SIZE.width ? natural : undefined,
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
          try: async (signal) => {
            const response = await fetch(samplePhoto.href, { signal });
            return response.ok ? await response.blob() : undefined;
          },
          catch: () => new LocalError({ code: "pdfReadFailed" }),
        }).pipe(
          Effect.timeoutOrElse({
            duration: assetDeadline,
            orElse: () => Effect.succeed(undefined),
          }),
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

const PadPointer = Mount.makeStream("LetterheadPadPointer", { args: {} }, (node: HTMLElement) => {
  const listen = (event: string, phase: PadPhase) =>
    Stream.fromEventListener<PointerEvent>(node, event).pipe(
      Stream.map(({ clientX, clientY }) => {
        const bounds = node.getBoundingClientRect();
        return {
          phase,
          x: Math.round(((clientX - bounds.left) / bounds.width) * pad.width * 10) / 10,
          y: Math.round(((clientY - bounds.top) / bounds.height) * pad.height * 10) / 10,
        };
      }),
    );
  return Stream.mergeAll(
    [
      listen("pointerdown", "start"),
      listen("pointermove", "move"),
      listen("pointerup", "end"),
      listen("pointercancel", "end"),
      listen("pointerleave", "end"),
    ],
    { concurrency: "unbounded" },
  );
});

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
    stamp: StampForm,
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
      return ({ form, settings, photo, stamp, previous }) =>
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
          const stampConfig = yield* Schema.decodeUnknownEffect(StampConfigSchema)(
            stampCandidate(stamp, settings.design, brand.value),
          ).pipe(Effect.option);
          if (Option.isNone(stampConfig))
            return Message.Failed({
              message:
                "Não foi possível montar o selo com essas opções. Escolha cores com mais contraste sobre o papel ou outro estilo de selo.",
            });
          const signedAt = new Date(yield* Clock.currentTimeMillis);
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
            stamp: stampConfig.value,
            fromLetterhead: stamp.preset === "letterhead",
            signedAt,
          });
          const options = yield* withFonts(document, {
            theme: brandTheme(brand.value),
            metadata: { title: "Papel timbrado" },
          }).pipe(
            // [allow-provide: docs tool hands its loaded font library to the composer]
            Effect.provideService(FontLibrary, library),
          );
          const revision = yield* client.composeDocument({ document, options });
          const sheets = yield* client.inspectPdf(revision.handle).pipe(
            Effect.flatMap(({ pageCount }) =>
              Effect.forEach(
                Array.from({ length: Math.min(pageCount, previewLimit) }, (_, index) => index),
                (pageIndex) =>
                  client
                    .renderPage({ handle: revision.handle, pageIndex, scale: 1.4 })
                    .pipe(Effect.flatMap((page) => bitmapBlob(page, "image/png"))),
              ),
            ),
            Effect.onError(() => client.releaseDocument(revision.handle).pipe(Effect.ignore)),
          );
          const bytes = yield* takeRevision(client, revision);
          const [first, ...rest] = sheets;
          if (first === undefined) return Message.Failed({ message: unexpectedMessage });
          yield* urls.revoke(previous);
          return Message.Rendered({
            preview: yield* urls.make(first),
            pages: yield* Effect.forEach(rest, urls.make),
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

const initialStamp: StampForm = stampFormOf("letterhead", {
  preset: "letterhead",
  layout: "horizontal",
  fields: [],
  qr: false,
  writing: "none",
  font: "Sacramento",
  strokes: [],
  intensity: "medium",
  fade: "auto",
});

const previousOf = (model: {
  readonly preview: string | null;
  readonly pages: ReadonlyArray<string>;
  readonly pdf: string | null;
}) => [model.preview, ...model.pages, model.pdf].flatMap((url) => (url === null ? [] : [url]));

type Model = typeof Model.Type;

const rendering = (model: Model) =>
  RenderLetterhead.make({
    form: model.form,
    settings: model.settings,
    photo: model.photo === null ? null : { focus: model.photo.focus, tuning: model.photo.tuning },
    stamp: model.stamp,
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
  stamp: initialStamp,
  drawing: null,
  preview: null,
  pages: [],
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

const padPoints = (stroke: PadStroke) => stroke.map(([x, y]) => `${x},${y}`).join(" ");

const drawingPad = LetterheadDef.fragment(
  (h, strokes: ReadonlyArray<PadStroke>, drawing: PadStroke | null) =>
    h.div.attr("class", cx(kit.photo)).children(
      h.div
        .attr("class", cx(kit.pad))
        .attrs({
          role: "img",
          "aria-label": "Área de desenho da assinatura. Desenhe com o mouse, o dedo ou a caneta.",
          "data-stamp-pad": String(strokes.length),
        })
        .onMount(PadPointer({}).pipe(Mount.map((point) => Message.Drew(point))))
        .children(
          svg<typeof Message.Type>()
            .attrs({
              class: cx(kit.padInk),
              viewBox: `0 0 ${pad.width} ${pad.height}`,
              fill: "none",
              stroke: "currentColor",
              "stroke-width": "2",
              "stroke-linecap": "round",
              "stroke-linejoin": "round",
              "aria-hidden": "true",
            })
            .children(
              ...[...strokes, ...(drawing === null ? [] : [drawing])].map((stroke, index) =>
                polyline<typeof Message.Type>()
                  .attr("points", padPoints(stroke))
                  .key(String(index)),
              ),
            ),
        ),
      h.p
        .attr("class", cx(kit.note))
        .children(
          strokes.length === 0
            ? "Desenhe sua assinatura no quadro. Ela aparece no selo e na rubrica de cada página."
            : strokes.length >= pad.strokes
              ? "O desenho chegou ao limite de traços. Limpe para recomeçar."
              : "Continue desenhando ou limpe para recomeçar.",
        ),
      h.div.attr("class", cx(kit.actions)).children(
        Button(h, {
          variant: "tertiary",
          size: "sm",
          children: "Limpar desenho",
          onPress: Message.ClearedDrawing(),
        }).attr("data-stamp-clear", ""),
      ),
    ),
);

const stampSelect = LetterheadDef.fragment((h, control: StampControl, value: string) =>
  Select(h, {
    key: `stamp-${control}`,
    props: {
      id: `tool-letterhead-stamp-${control}`,
      label: stampControlLabels[control],
      value,
      items: stampChoices[control],
    },
    onPick: (picked) => Message.ChangedStamp({ control, value: picked }),
  }),
);

const stampView = LetterheadDef.fragment((h, stamp: StampForm, drawing: PadStroke | null) =>
  h.fieldset
    .attr("class", cx(kit.stamp))
    .attr("data-letterhead-stamp", stamp.preset)
    .children(
      h.legend.attr("class", cx(kit.stampTitle)).children("Selo e rubrica"),
      h.p
        .attr("class", cx(kit.note))
        .children(
          "A prévia mostra o selo no quadro de assinaturas da última página e a rubrica nas demais.",
        ),
      stampSelect(h, "preset", stamp.preset),
      stampSelect(h, "layout", stamp.layout),
      stampSelect(h, "intensity", stamp.intensity),
      stampSelect(h, "fade", stamp.fade),
      h.div
        .attr("class", cx(kit.stampFields))
        .attr("role", "group")
        .attr("aria-label", "Informações exibidas no selo")
        .children(
          ...StampField.literals.map((field) =>
            Checkbox(h, {
              id: `tool-letterhead-stamp-field-${field}`,
              label: stampFieldLabels[field],
              checked: stamp.fields.includes(field),
              size: "compact",
              onToggle: (checked) => Message.ToggledStampField({ field, checked }),
            }),
          ),
        ),
      Switch(h, {
        id: "tool-letterhead-stamp-qr",
        label: "QR code de verificação",
        checked: stamp.qr && stamp.fields.includes("verification"),
        disabled: !stamp.fields.includes("verification"),
        size: "compact",
        onToggle: (checked) => Message.ToggledStampQr({ checked }),
      }),
      stampSelect(h, "writing", stamp.writing),
      stamp.writing === "typed" ? stampSelect(h, "font", stamp.font) : null,
      stamp.writing === "drawn" ? drawingPad(h, stamp.strokes, drawing) : null,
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
    ChangedStamp: ($, { control, value }) => {
      const stamp =
        control === "preset"
          ? Schema.decodeUnknownOption(StampSource)(value).pipe(
              Option.map((preset) => stampFormOf(preset, $.model.stamp)),
            )
          : Schema.decodeUnknownOption(StampForm)({ ...$.model.stamp, [control]: value });
      if (Option.isNone(stamp)) return $;
      const model: Model = { ...$.model, stamp: stamp.value, drawing: null, state: "working" };
      return $.set(model).run(rendering(model));
    },
    ToggledStampField: ($, { field, checked }) => {
      const kept = $.model.stamp.fields.filter((item) => item !== field);
      const model: Model = {
        ...$.model,
        stamp: { ...$.model.stamp, fields: checked ? [...kept, field] : kept },
        state: "working",
      };
      return $.set(model).run(rendering(model));
    },
    ToggledStampQr: ($, { checked }) => {
      const model: Model = {
        ...$.model,
        stamp: { ...$.model.stamp, qr: checked },
        state: "working",
      };
      return $.set(model).run(rendering(model));
    },
    Drew: ($, { phase, x, y }) => {
      const { drawing, stamp } = $.model;
      if (phase === "start")
        return stamp.strokes.length >= pad.strokes ? $ : $.evolve({ drawing: [[x, y]] });
      if (drawing === null) return $;
      if (phase === "move") {
        const last = drawing.at(-1);
        return drawing.length >= pad.points ||
          (last !== undefined && Math.hypot(x - last[0], y - last[1]) < pad.spacing)
          ? $
          : $.evolve({ drawing: [...drawing, [x, y]] });
      }
      if (drawing.length < 2) return $.evolve({ drawing: null });
      const model: Model = {
        ...$.model,
        stamp: { ...stamp, strokes: [...stamp.strokes, drawing] },
        drawing: null,
        state: "working",
      };
      return $.set(model).run(rendering(model));
    },
    ClearedDrawing: ($) => {
      if ($.model.stamp.strokes.length === 0) return $.evolve({ drawing: null });
      const model: Model = {
        ...$.model,
        stamp: { ...$.model.stamp, strokes: [] },
        drawing: null,
        state: "working",
      };
      return $.set(model).run(rendering(model));
    },
    Rendered: ($, { preview, pages, pdf }) =>
      $.evolve({ state: "done", preview, pages, pdf, problem: null }),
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
            stampView(h, model.stamp, model.drawing),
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
              ...model.pages.map((page, index) =>
                h.img
                  .attr("class", cx(kit.preview))
                  .attr("src", page)
                  .attr("data-letterhead-page", String(index + 2))
                  .attr("alt", `Prévia da página ${index + 2} com rubricas e quadro de assinaturas`)
                  .key(`page-${index + 2}`),
              ),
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
    Layer.provide([docsClientLayer, ChosenFiles.layer, ObjectUrls.layer, fontLibraryBrowserLayer]),
  ),
  { onFailure: () => Message.EngineFailed(), server: false },
);
