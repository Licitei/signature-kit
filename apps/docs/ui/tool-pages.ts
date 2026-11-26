import { Option, Schema } from "effect";
import type { View } from "@effect/ui";
import type { Html } from "@effect/ui/html";
import * as stylex from "@stylexjs/stylex";
import { landing } from "../foldkit/styles/landing";
import { tokens } from "../foldkit/styles/tokens.stylex";
import { pages } from "../foldkit/styles/pages";
import type {
  CompiledStyles,
  InlineStyles,
  StyleXArray,
  Theme,
  VarGroup,
} from "@stylexjs/stylex/lib/types/StyleXTypes";
import { cx } from "./styles";

type StyleArg = StyleXArray<
  | null
  | undefined
  | boolean
  | CompiledStyles
  | Theme<VarGroup<{}>>
  | Readonly<[CompiledStyles, InlineStyles]>
>;

export const FaqIndex = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

const desktop = "@media (min-width: 960px)";
const roomy = "@container (min-width: 760px)";

export const signing = stylex.create({
  modes: {
    position: "relative",
    display: "inline-grid",
    gridTemplateColumns: "1fr 1fr",
    justifySelf: "start",
    width: "fit-content",
    gap: "2px",
    padding: "3px",
    marginBottom: "14px",
    borderRadius: "10px",
    backgroundColor: tokens.bgSubtle,
  },
  modeThumb: {
    position: "absolute",
    top: "3px",
    bottom: "3px",
    left: "3px",
    width: "calc(50% - 4px)",
    borderRadius: "8px",
    backgroundColor: tokens.bgElevated,
    boxShadow: "0 1px 2px rgba(13, 26, 32, 0.1)",
    transitionProperty: "transform",
    transitionDuration: "220ms",
    transitionTimingFunction: tokens.ease,
    "@media (prefers-reduced-motion: reduce)": { transitionDuration: "0.01ms" },
  },
  modeThumbEnd: {
    transform: "translateX(calc(100% + 2px))",
  },
  mode: {
    position: "relative",
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    gap: "6px",
    padding: "6px 12px",
    borderWidth: 0,
    borderRadius: "8px",
    backgroundColor: "transparent",
    color: tokens.muted,
    font: "inherit",
    fontSize: "0.8125rem",
    fontWeight: 500,
    cursor: "pointer",
    ":hover": { color: tokens.fg },
    ":focus-visible": { outline: "none", boxShadow: `inset 0 0 0 1.5px ${tokens.teal}` },
  },
  modeOn: {
    color: tokens.fg,
  },
  flat: {
    margin: 0,
    minWidth: 0,
    padding: 0,
    borderWidth: 0,
  },
  srOnly: {
    position: "absolute",
    width: "1px",
    height: "1px",
    overflow: "hidden",
    clip: "rect(0 0 0 0)",
    whiteSpace: "nowrap",
  },
  dropGlyph: {
    display: "grid",
    placeItems: "center",
    flexShrink: 0,
    width: "36px",
    height: "36px",
    borderRadius: "10px",
    backgroundColor: tokens.tealSoft,
    color: tokens.teal,
    fontSize: "1.0625rem",
  },
  dropText: {
    display: "grid",
    gap: "1px",
    flex: 1,
    minWidth: 0,
  },
  dropTitle: {
    fontSize: "0.875rem",
    fontWeight: 600,
  },
  dropHint: {
    color: tokens.faint,
    fontSize: "0.75rem",
  },
  dropAction: {
    padding: "5px 10px",
    borderRadius: "8px",
    borderWidth: "1px",
    borderStyle: "solid",
    borderColor: tokens.line,
    backgroundColor: tokens.bgElevated,
    fontSize: "0.75rem",
    fontWeight: 500,
  },
  group: {
    display: "flex",
    alignItems: "center",
    height: "46px",
    overflow: "hidden",
    borderWidth: "1px",
    borderStyle: "solid",
    borderColor: tokens.line,
    borderRadius: "12px",
    backgroundColor: tokens.bgElevated,
    ":focus-within": { borderColor: tokens.teal, boxShadow: `0 0 0 3px ${tokens.tealSoft}` },
  },
  groupGlyph: {
    display: "grid",
    placeItems: "center",
    width: "44px",
    color: tokens.faint,
    fontSize: "1rem",
  },
  groupInput: {
    flex: 1,
    minWidth: 0,
    height: "100%",
    borderWidth: 0,
    backgroundColor: "transparent",
    color: tokens.fg,
    font: "inherit",
    fontSize: "0.9375rem",
    outline: "none",
  },
  groupButton: {
    alignSelf: "stretch",
    paddingInline: "16px",
    borderWidth: 0,
    borderLeftWidth: "1px",
    borderLeftStyle: "solid",
    borderLeftColor: tokens.line,
    backgroundColor: { default: tokens.bgSubtle, ":hover": tokens.line },
    color: tokens.fg,
    font: "inherit",
    fontSize: "0.8125rem",
    fontWeight: 600,
    cursor: "pointer",
    ":focus-visible": { outline: "none", boxShadow: `inset ${tokens.focus}` },
  },
  submit: {
    flex: 1,
    height: "46px",
    borderRadius: "12px",
  },
  cancel: {
    paddingInline: "14px",
    borderWidth: 0,
    backgroundColor: "transparent",
    color: tokens.muted,
    font: "inherit",
    fontSize: "0.875rem",
    cursor: "pointer",
    ":hover": { color: tokens.fg },
    ":focus-visible": { outline: "none", boxShadow: tokens.focus, borderRadius: "8px" },
  },
  page: {
    display: "grid",
    gap: "16px",
    minWidth: 0,
    containerType: "inline-size",
  },
  title: {
    margin: 0,
    fontSize: "clamp(2rem, 4.4vw, 3.25rem)",
    letterSpacing: "-0.045em",
    lineHeight: 1,
    fontWeight: 600,
  },
  intro: {
    margin: 0,
    color: tokens.muted,
    fontSize: "1.0625rem",
  },
  form: {
    display: "grid",
    gap: "10px",
    alignItems: "start",
    gridTemplateColumns: {
      default: "minmax(0, 1fr)",
      [roomy]: "minmax(0, 5fr) minmax(0, 7fr)",
    },
    gridTemplateAreas: {
      default: '"certificate" "document" "place" "sign"',
      [roomy]: '"certificate place" "document place" "sign place" ". place"',
    },
    gridTemplateRows: { default: "auto", [roomy]: "auto auto auto 1fr" },
  },
  formRapid: {
    gridTemplateColumns: "minmax(0, 1fr)",
    gridTemplateAreas: '"certificate" "document" "sign"',
    gridTemplateRows: "auto",
  },
  privacy: {
    display: "flex",
    alignItems: "center",
    gap: "8px",
    margin: "0 0 16px",
    color: tokens.muted,
    fontSize: "0.8125rem",
  },
  areaCertificate: { gridArea: "certificate" },
  areaDocument: { gridArea: "document" },
  areaPlace: { gridArea: "place", alignSelf: "stretch" },
  areaSign: { gridArea: "sign" },
  placeWrap: { display: "grid", minWidth: 0 },
  card: {
    margin: 0,
    minWidth: 0,
    borderWidth: "1px",
    borderStyle: "solid",
    borderColor: tokens.line,
    borderRadius: "14px",
    padding: "14px 16px 16px",
    backgroundColor: tokens.bgElevated,
  },
  legend: {
    padding: "0 6px",
    marginLeft: "-6px",
    color: tokens.fg,
    fontSize: "0.875rem",
    fontWeight: 600,
    letterSpacing: "-0.01em",
  },
  fields: {
    display: "grid",
    gap: "10px",
  },
  label: {
    display: "grid",
    gap: "6px",
    fontSize: "0.8125rem",
    color: tokens.muted,
  },
  hint: {
    margin: 0,
    color: tokens.muted,
    fontSize: "0.875rem",
    ":empty": { display: "none" },
  },
  control: {
    width: "100%",
    boxSizing: "border-box",
    borderWidth: "1px",
    borderStyle: "solid",
    borderColor: tokens.line,
    borderRadius: "8px",
    backgroundColor: tokens.bgElevated,
    color: tokens.fg,
    font: "inherit",
    fontSize: "0.875rem",
    padding: "8px 10px",
    ":focus-visible": { outline: "none", boxShadow: tokens.focus },
  },
  drop: {
    position: "relative",
    display: "flex",
    alignItems: "center",
    gap: "12px",
    padding: "10px 12px",
    borderWidth: "1px",
    borderStyle: "dashed",
    borderColor: tokens.line,
    borderRadius: "12px",
    backgroundColor: tokens.bgElevated,
    cursor: "pointer",
    color: tokens.fg,
    fontSize: "0.875rem",
    ":hover": { borderColor: tokens.faint },
    ":focus-within": { boxShadow: tokens.focus },
  },
  dropOver: {
    borderColor: tokens.accent,
    backgroundColor: tokens.bgSubtle,
  },
  fileInput: {
    position: "absolute",
    width: "1px",
    height: "1px",
    padding: 0,
    margin: "-1px",
    overflow: "hidden",
    clipPath: "inset(50%)",
    whiteSpace: "nowrap",
    borderWidth: 0,
  },
  color: {
    width: "3rem",
    height: "2.25rem",
    padding: "4px",
    borderWidth: "1px",
    borderStyle: "solid",
    borderColor: tokens.line,
    borderRadius: "8px",
    backgroundColor: tokens.bgElevated,
    ":focus-visible": { outline: "none", boxShadow: tokens.focus },
  },
  switchRow: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: "12px",
    fontSize: "0.875rem",
  },
  switchButton: {
    flexShrink: 0,
    width: "38px",
    height: "22px",
    borderRadius: "999px",
    borderWidth: "1px",
    borderStyle: "solid",
    borderColor: tokens.line,
    backgroundColor: tokens.bgSubtle,
    position: "relative",
    cursor: "pointer",
    padding: 0,
    ":focus-visible": { outline: "none", boxShadow: tokens.focus },
  },
  switchOn: {
    backgroundColor: tokens.accent,
    borderColor: tokens.accent,
  },
  knob: {
    position: "absolute",
    top: "2px",
    left: "2px",
    width: "16px",
    height: "16px",
    borderRadius: "999px",
    backgroundColor: "#ffffff",
    transitionProperty: "transform",
    transitionDuration: "180ms",
    transitionTimingFunction: tokens.ease,
    "@media (prefers-reduced-motion: reduce)": {
      transitionDuration: "0.01ms",
    },
  },
  knobOn: {
    transform: "translateX(16px)",
  },
  radios: {
    display: "flex",
    flexWrap: "wrap",
    gap: "6px",
  },
  radio: {
    borderWidth: "1px",
    borderStyle: "solid",
    borderColor: tokens.line,
    borderRadius: "999px",
    backgroundColor: "transparent",
    color: tokens.fg,
    font: "inherit",
    fontSize: "0.8125rem",
    padding: "5px 12px",
    cursor: "pointer",
    ":focus-visible": { outline: "none", boxShadow: tokens.focus },
  },
  radioOn: {
    borderColor: tokens.accent,
    backgroundColor: tokens.bgSubtle,
  },
  actions: {
    display: "flex",
    flexWrap: "wrap",
    gap: "6px",
  },
  smallButton: {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    gap: "6px",
    height: "32px",
    paddingInline: "12px",
    borderRadius: "8px",
    borderWidth: "1px",
    borderStyle: "solid",
    borderColor: tokens.line,
    backgroundColor: { default: tokens.bgElevated, ":hover": tokens.bgSubtle },
    color: tokens.fg,
    font: "inherit",
    fontSize: "0.8125rem",
    fontWeight: 500,
    whiteSpace: "nowrap",
    cursor: "pointer",
    ":disabled": { opacity: 0.5, cursor: "default" },
    ":active": { transform: "scale(0.97)" },
    ":focus-visible": { outline: "none", boxShadow: tokens.focus },
  },
  chevron: {
    display: "inline-flex",
    color: tokens.faint,
    transitionProperty: "transform",
    transitionDuration: "200ms",
  },
  chevronOpen: {
    transform: "rotate(180deg)",
  },
  stage: {
    display: "grid",
    placeItems: "center",
    gap: "10px",
    minHeight: { default: "240px", [desktop]: "360px" },
    borderWidth: "1px",
    borderStyle: "dashed",
    borderColor: tokens.line,
    borderRadius: "10px",
    padding: "12px",
    textAlign: "center",
    backgroundColor: tokens.bgSubtle,
    backgroundImage: `radial-gradient(${tokens.line} 1px, transparent 1px)`,
    backgroundSize: "16px 16px",
  },
  previewBar: {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    gap: "8px",
    width: "100%",
  },
  previewSelect: {
    width: "auto",
    minWidth: 0,
    flexGrow: 1,
  },
  previewLabel: {
    margin: 0,
    fontFamily: tokens.mono,
    fontSize: "0.75rem",
    color: tokens.muted,
  },
  documentPage: {
    position: "relative",
    width: "fit-content",
    maxWidth: "100%",
    boxShadow: tokens.shadow,
    cursor: "crosshair",
    ":focus-visible": { outline: "none", boxShadow: tokens.focus },
  },
  pageImage: {
    display: "block",
    maxWidth: "100%",
    maxHeight: "520px",
    height: "auto",
  },
  rectangle: {
    position: "absolute",
    boxSizing: "border-box",
    borderWidth: "2px",
    borderStyle: "solid",
    borderColor: tokens.accent,
    backgroundColor: "rgba(246, 96, 19, 0.16)",
    pointerEvents: "none",
  },
  appearance: {
    borderTopWidth: "1px",
    borderTopStyle: "solid",
    borderTopColor: tokens.line,
    paddingTop: "4px",
  },
  appearanceButton: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    width: "100%",
    borderWidth: 0,
    backgroundColor: "transparent",
    color: tokens.fg,
    font: "inherit",
    fontSize: "0.875rem",
    fontWeight: 500,
    padding: "8px 0",
    cursor: "pointer",
    ":focus-visible": { outline: "none", boxShadow: tokens.focus },
  },
  appearancePanel: {
    paddingBlock: "4px 8px",
  },
  download: {
    color: tokens.fg,
    fontWeight: 500,
    textUnderlineOffset: "3px",
    ":focus-visible": { outline: "none", boxShadow: tokens.focus },
  },
  downloads: {
    display: "grid",
    gap: "6px",
    ":empty": { display: "none" },
  },
});


const iconPaths = {
  copy: ["M8 8h11v11H8z", "M16 8V5H5v11h3"],
  file: ["M14 3H6v18h12V7z", "M14 3v4h4", "M9 12h6", "M9 16h6"],
  sparkles: [
    "M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9z",
    "M19 15l.8 2.2L22 18l-2.2.8L19 21l-.8-2.2L16 18l2.2-.8z",
  ],
  chat: ["M4 5h16v11H9l-5 4z", "M8 9h8", "M8 12h5"],
  prompt: ["M4 6l5 6-5 6", "M12 18h8"],
  external: ["M14 4h6v6", "M20 4l-9 9", "M18 14v6H4V6h6"],
  info: ["M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z", "M12 11v5", "M12 8h.01"],
  warn: ["M12 3l10 18H2z", "M12 10v5", "M12 18h.01"],
  error: ["M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z", "M15 9l-6 6", "M9 9l6 6"],
  book: ["M4 5a2 2 0 0 1 2-2h14v16H6a2 2 0 0 0-2 2z", "M4 19V5", "M8 7h8"],
  rocket: [
    "M5 15c-1.5 1.5-2 5-2 5s3.5-.5 5-2",
    "M9 15l-3-3c2-6 7-9 14-9 0 7-3 12-9 14z",
    "M15 9h.01",
  ],
  pen: ["M16 3l5 5L8 21H3v-5z", "M13 6l5 5"],
  flask: ["M9 3h6", "M10 3v6L4 19a1.5 1.5 0 0 0 1.3 2h13.4a1.5 1.5 0 0 0 1.3-2L14 9V3", "M7 15h10"],
  bulb: [
    "M9 18h6",
    "M10 21h4",
    "M12 3a6 6 0 0 0-3.5 10.9c.6.5 1 1.2 1 2.1h5c0-.9.4-1.6 1-2.1A6 6 0 0 0 12 3z",
  ],
  plug: ["M9 2v6", "M15 2v6", "M6 8h12v3a6 6 0 0 1-12 0z", "M12 17v5"],
  signature: ["M3 17c3 0 4-9 7-9s-2 11 2 11 3-7 6-7-1 5 2 5", "M3 21h18"],
  list: ["M9 6h11", "M9 12h11", "M9 18h11", "M4 6h.01", "M4 12h.01", "M4 18h.01"],
  check: ["M5 12l5 5 9-10"],
  chevron: ["M6 9l6 6 6-6"],
  key: [
    "M7.5 15.5a4 4 0 1 1 3.4-6.1L20 9.4V13h-2.5v2.5H15V13h-4.1a4 4 0 0 1-3.4 2.5z",
    "M7.5 11.5h.01",
  ],
  zap: ["M13 2L4 14h7l-1 8 9-12h-7z"],
  sliders: [
    "M4 6h10",
    "M18 6h2",
    "M4 12h4",
    "M12 12h8",
    "M4 18h12",
    "M20 18h0",
    "M16 4v4",
    "M10 10v4",
    "M18 16v4",
  ],
  upload: ["M12 15V4", "M7 9l5-5 5 5", "M5 20h14"],
  lock: ["M6 11h12v9H6z", "M8.5 11V8a3.5 3.5 0 0 1 7 0v3"],
  terminal: ["M4 17l6-5-6-5", "M12 19h8"],
  menu: ["M4 7h16", "M4 12h16", "M4 17h16"],
  search: ["M11 18a7 7 0 1 0 0-14 7 7 0 0 0 0 14z", "M20 20l-4-4"],
  thumbsUp: [
    "M7 10v11H3V10z",
    "M7 10l4-8a3 3 0 0 1 3 3v4h5.5a2 2 0 0 1 2 2.3l-1.4 8A2 2 0 0 1 18.1 21H7",
  ],
  thumbsDown: [
    "M17 14V3h4v11z",
    "M17 14l-4-8a3 3 0 0 1-3-3v-4H4.5a2 2 0 0 1-2-2.3l1.4-8A2 2 0 0 1 5.9 3H17",
  ],
} satisfies Record<string, ReadonlyArray<string>>;

export type IconName = keyof typeof iconPaths;

const iconStyles = stylex.create({
  glyph: {
    width: "1em",
    height: "1em",
    fill: "none",
    stroke: "currentColor",
    strokeWidth: 1.8,
    strokeLinecap: "round",
    strokeLinejoin: "round",
    flexShrink: 0,
  },
});

export const icon = <Msg>(h: Html.H<Msg>, name: IconName): View.Input<Msg, unknown> =>
  h.el("svg")
    .attr("viewBox", "0 0 24 24")
    .attr("aria-hidden", "true")
    .attr("class", cx(iconStyles.glyph))
    .children(
      iconPaths[name].map((d) => h.el("path").attr("d", d)),
    );

export type ToolPageLink = {
  readonly label: string;
  readonly hint: string;
  readonly href: string;
  readonly kind?: string;
};

export type ToolId = "verify" | "certificate" | "xml" | "pdfcore";

export type ToolPage = {
  readonly path: string;
  readonly kind: "signer" | ToolId;
  readonly preset?: "lote" | "rubrica";
  readonly anchor: string;
  readonly tone: "dark" | "light";
  readonly title: string;
  readonly description: string;
  readonly social: string;
  readonly nav: { readonly label: string; readonly hint: string; readonly glyph: IconName };
  readonly eyebrow: string;
  readonly heading: string;
  readonly lead: string;
  readonly facts: ReadonlyArray<{ readonly glyph: IconName; readonly text: string }>;
  readonly stepsTitle: string;
  readonly stepsLead: string;
  readonly steps: ReadonlyArray<{ readonly title: string; readonly body: string }>;
  readonly outcomesTitle: string;
  readonly outcomes: ReadonlyArray<{ readonly title: string; readonly body: string }>;
  readonly aside: {
    readonly title: string;
    readonly lead: string;
    readonly link: { readonly label: string; readonly href: string };
    readonly items: ReadonlyArray<{
      readonly title: string;
      readonly body: string;
      readonly current: boolean;
    }>;
  };
  readonly faqLead: string;
  readonly faqLink: { readonly label: string; readonly href: string };
  readonly faqs: ReadonlyArray<{ readonly question: string; readonly answer: string }>;
  readonly related: ReadonlyArray<ToolPageLink>;
  readonly app: { readonly name: string; readonly howTo: string; readonly totalTime: string };
};

const blog = {
  a1a3: {
    label: "Certificado A1 ou A3: qual escolher",
    hint: "Onde a chave fica, validade e quando cada tipo faz sentido.",
    href: "/blog/certificado-a1-ou-a3",
  },
  niveis: {
    label: "Assinatura simples, avançada e qualificada",
    hint: "O que a Lei 14.063/2020 diz sobre cada nível.",
    href: "/blog/assinatura-simples-avancada-qualificada",
  },
  validar: {
    label: "Como validar uma assinatura no Validar do ITI",
    hint: "Passo a passo no verificador oficial e como ler o relatório.",
    href: "/blog/como-validar-assinatura-digital-no-validar-iti",
  },
  xml: {
    label: "Como funciona a assinatura de XML",
    hint: "Referência, canonicalização e resumo no XML-DSig.",
    href: "/blog/como-funciona-assinatura-xml-dsig",
  },
} satisfies Record<string, ToolPageLink>;

const docs = {
  browser: {
    label: "Assinatura A1 no navegador",
    hint: "Como o fluxo desta página funciona por dentro.",
    href: "/docs/a1-signing/browser-pdf-flow",
  },
  pdf: {
    label: "Referência de PDF e PAdES",
    hint: "Assinar, carimbar e verificar PDFs pela biblioteca.",
    href: "/docs/signing/pdf",
  },
  xml: {
    label: "Referência de XML-DSig",
    hint: "signXml e verifyXml no seu sistema.",
    href: "/docs/signing/xml",
  },
  certificates: {
    label: "Referência de certificados",
    hint: "Leia PKCS#12 e X.509 pela biblioteca.",
    href: "/docs/signing/certificates",
  },
} satisfies Record<string, ToolPageLink>;

const tool = {
  sign: {
    label: "Assinar PDF grátis",
    hint: "Assinatura PAdES com certificado A1, no navegador.",
    href: "/assine-documentos-gratis",
  },
  batch: {
    label: "Assinar PDF em lote",
    hint: "Até 100 PDFs com o mesmo certificado.",
    href: "/assinar-pdf-em-lote",
  },
  rubric: {
    label: "Rubricar PDF",
    hint: "Rubrica em cada página e assinatura digital.",
    href: "/rubricar-pdf",
  },
  verify: {
    label: "Verificar assinatura de PDF",
    hint: "Veja quem assinou e se o arquivo mudou.",
    href: "/verificar-assinatura-pdf",
  },
  certificate: {
    label: "Ler certificado A1",
    hint: "Titular, CPF ou CNPJ, emissor e validade.",
    href: "/ler-certificado-pfx",
  },
  xml: {
    label: "Assinar XML",
    hint: "XML-DSig enveloped com certificado A1.",
    href: "/assinar-xml-com-certificado-a1",
  },
} satisfies Record<string, ToolPageLink>;

const legalAside = {
  title: "Validade jurídica",
  lead: "A Lei 14.063/2020 define três níveis de assinatura eletrônica. Com certificado ICP-Brasil, a sua é qualificada, o nível com presunção de validade jurídica dada pela MP 2.200-2/2001.",
  link: { label: "Validar a assinatura no ITI →", href: "https://validar.iti.gov.br" },
  items: [
    {
      title: "Simples",
      body: "Identifica o signatário por meios simples, como e-mail ou código por SMS.",
      current: false,
    },
    {
      title: "Avançada",
      body: "Associa a assinatura ao signatário de forma unívoca, como a assinatura gov.br.",
      current: false,
    },
    {
      title: "Qualificada",
      body: "Usa certificado digital ICP-Brasil, como o seu A1. É o nível gerado por esta página.",
      current: true,
    },
  ],
};

const signerFaqs = {
  legal: {
    question: "A assinatura tem validade jurídica?",
    answer:
      "Sim. Com certificado ICP-Brasil, a assinatura é qualificada, o nível mais alto da Lei 14.063/2020, e tem presunção de validade jurídica pela MP 2.200-2/2001.",
  },
  signup: {
    question: "Precisa de cadastro?",
    answer: "Não. Basta o PDF, o arquivo do certificado A1 (.pfx ou .p12) e a senha.",
  },
  server: {
    question: "O documento vai para algum servidor?",
    answer:
      "Não. O PDF, o certificado e a senha ficam na memória do seu navegador durante a assinatura e não são enviados a nenhum servidor.",
  },
  check: {
    question: "Como confiro se a assinatura é válida?",
    answer:
      "Envie o PDF assinado ao Validar, verificador oficial do ITI (validar.iti.gov.br), ou abra o arquivo no Adobe Acrobat Reader e confira o painel de assinaturas.",
  },
  a3: {
    question: "Funciona com certificado A3 (token, cartão ou nuvem)?",
    answer:
      "Não. Esta página assina apenas com certificado A1, o arquivo .pfx ou .p12. O A3 fica em token, cartão ou nuvem, e o navegador não tem acesso direto a ele.",
  },
};

export const signFreePage: ToolPage = {
  path: "assine-documentos-gratis",
  tone: "dark",
  kind: "signer",
  anchor: "assinar",
  title: "Assinar PDF grátis com certificado digital A1",
  description:
    "Assine PDF grátis com certificado digital A1 ICP-Brasil, no padrão PAdES. Sem cadastro: o PDF, o certificado e a senha não saem do seu navegador.",
  social: "Assinar PDF grátis",
  nav: { label: tool.sign.label, hint: tool.sign.hint, glyph: "pen" },
  eyebrow: "Assinador de PDF grátis",
  heading: "Assine PDF com certificado digital A1.",
  lead: "Assinatura qualificada ICP-Brasil feita no seu navegador. Escolha o certificado, digite a senha, adicione os PDFs e baixe os arquivos assinados.",
  facts: [
    { glyph: "lock", text: "O PDF, o certificado e a senha não saem do seu dispositivo" },
    { glyph: "zap", text: "Sem cadastro, até 100 PDFs por vez" },
    { glyph: "check", text: "Assinatura qualificada ICP-Brasil, no padrão PAdES" },
  ],
  stepsTitle: "Como assinar um PDF com certificado A1",
  stepsLead: "São quatro passos, todos no seu navegador.",
  steps: [
    {
      title: "Carregue o certificado A1",
      body: "Escolha o arquivo .pfx ou .p12 e digite a senha do certificado.",
    },
    { title: "Escolha os PDFs", body: "Os arquivos são lidos no próprio navegador, sem upload." },
    {
      title: "Posicione a assinatura",
      body: "Clique onde a assinatura deve aparecer ou use o posicionamento automático.",
    },
    { title: "Assine e baixe", body: "Clique em Assinar e baixe os PDFs assinados em PAdES." },
  ],
  outcomesTitle: "O que você recebe",
  outcomes: [
    {
      title: "PDF assinado em PAdES",
      body: "O padrão de assinatura de PDF da ICP-Brasil, com a cadeia do seu certificado incluída no arquivo.",
    },
    {
      title: "Validação independente",
      body: "Confira a assinatura no Validar do ITI ou no Adobe Acrobat Reader, sem depender do SignatureKit.",
    },
    {
      title: "Carimbo visível e rubricas",
      body: "No modo Completa, posicione o carimbo na página certa e rubrique as demais.",
    },
    {
      title: "Lote de até 100 PDFs",
      body: "Assine contratos, aditivos e procurações de uma vez, com o mesmo certificado.",
    },
  ],
  aside: legalAside,
  faqLead:
    "Não encontrou sua dúvida? A documentação explica como a assinatura funciona no navegador.",
  faqLink: { label: "Ver a documentação →", href: docs.browser.href },
  faqs: [
    signerFaqs.legal,
    signerFaqs.signup,
    signerFaqs.server,
    signerFaqs.check,
    signerFaqs.a3,
    {
      question: "Posso assinar vários PDFs de uma vez?",
      answer:
        "Sim. Escolha até 100 PDFs. Todos são assinados com o mesmo certificado, um de cada vez.",
    },
    {
      question: "Dá para escolher onde a assinatura aparece?",
      answer:
        "Sim. Clique na página para posicionar a assinatura. No modo Completa você também ajusta a aparência do carimbo e pode rubricar as demais páginas.",
    },
  ],
  related: [tool.verify, tool.batch, tool.rubric, blog.niveis],
  app: {
    name: "Assinador de PDF grátis do SignatureKit",
    howTo: "Como assinar um PDF com certificado digital A1",
    totalTime: "PT2M",
  },
};

const batchPage: ToolPage = {
  path: "assinar-pdf-em-lote",
  tone: "dark",
  kind: "signer",
  preset: "lote",
  anchor: "assinar",
  title: "Assinar PDF em lote com certificado A1, grátis",
  description:
    "Assine até 100 PDFs de uma vez com certificado digital A1, no padrão PAdES. Grátis e sem cadastro: os arquivos não saem do seu navegador.",
  social: "Assinar PDF em lote",
  nav: { label: tool.batch.label, hint: tool.batch.hint, glyph: "zap" },
  eyebrow: "Assinatura de PDF em lote",
  heading: "Assine vários PDFs de uma vez.",
  lead: "Carregue o certificado A1, adicione até 100 PDFs e assine todos em sequência. Cada arquivo recebe uma assinatura qualificada ICP-Brasil, feita no seu navegador.",
  facts: [
    { glyph: "zap", text: "Até 100 PDFs por lote, com o mesmo certificado" },
    { glyph: "lock", text: "Os PDFs, o certificado e a senha não saem do seu dispositivo" },
    { glyph: "check", text: "Assinatura PAdES em cada arquivo" },
  ],
  stepsTitle: "Como assinar PDFs em lote",
  stepsLead: "O certificado é carregado uma vez e vale para o lote inteiro.",
  steps: [
    {
      title: "Carregue o certificado A1",
      body: "Escolha o arquivo .pfx ou .p12 e digite a senha do certificado.",
    },
    {
      title: "Adicione os PDFs",
      body: "Arraste até 100 arquivos de uma vez ou escolha no computador.",
    },
    {
      title: "Assine o lote",
      body: "No modo Rápida, a assinatura é posicionada automaticamente em cada documento.",
    },
    {
      title: "Baixe os arquivos",
      body: "Cada PDF assinado ganha um link de download assim que fica pronto.",
    },
  ],
  outcomesTitle: "O que o lote entrega",
  outcomes: [
    {
      title: "Uma assinatura por arquivo",
      body: "Cada PDF é assinado separadamente e pode ser validado sozinho.",
    },
    {
      title: "Progresso por documento",
      body: "A página mostra o andamento e permite cancelar o lote a qualquer momento.",
    },
    {
      title: "Posicionamento automático",
      body: "A assinatura procura a linha ou o campo de assinatura do documento.",
    },
    {
      title: "Ajuste manual quando precisar",
      body: "No modo Completa, revise a posição documento por documento antes de assinar.",
    },
  ],
  aside: legalAside,
  faqLead: "Quer assinar em lote dentro do seu sistema? A biblioteca faz o mesmo no servidor.",
  faqLink: { label: "Ver a documentação →", href: docs.pdf.href },
  faqs: [
    {
      question: "Quantos PDFs posso assinar de uma vez?",
      answer: "Até 100 por lote. Para mais arquivos, repita o processo com um novo lote.",
    },
    {
      question: "Os PDFs são assinados ao mesmo tempo?",
      answer:
        "Eles são assinados um de cada vez, em sequência, com o mesmo certificado. O progresso aparece na página.",
    },
    {
      question: "A assinatura fica na mesma posição em todos?",
      answer:
        "No modo Rápida, a posição é escolhida automaticamente em cada documento. No modo Completa, você revisa e ajusta a posição de cada PDF.",
    },
    signerFaqs.server,
    signerFaqs.legal,
    signerFaqs.a3,
    {
      question: "Posso cancelar no meio do lote?",
      answer:
        "Sim. Os PDFs já assinados continuam disponíveis para download e os demais ficam sem assinatura.",
    },
  ],
  related: [tool.sign, tool.rubric, tool.verify, blog.a1a3],
  app: {
    name: "Assinador de PDF em lote do SignatureKit",
    howTo: "Como assinar vários PDFs de uma vez com certificado A1",
    totalTime: "PT3M",
  },
};

const rubricPage: ToolPage = {
  path: "rubricar-pdf",
  tone: "light",
  kind: "signer",
  preset: "rubrica",
  anchor: "assinar",
  title: "Rubricar PDF online com certificado A1, grátis",
  description:
    "Rubrique as páginas de um PDF e assine com certificado digital A1, no padrão PAdES. Grátis, sem cadastro e sem enviar o arquivo a servidores.",
  social: "Rubricar PDF",
  nav: { label: tool.rubric.label, hint: tool.rubric.hint, glyph: "signature" },
  eyebrow: "Rubrica e assinatura de PDF",
  heading: "Rubrique e assine PDF com certificado A1.",
  lead: "Marque as páginas com a sua rubrica e aplique a assinatura digital na página que você escolher. O PDF, o certificado e a senha ficam no seu navegador.",
  facts: [
    { glyph: "signature", text: "Rubrica em todas as páginas, menos a da assinatura" },
    { glyph: "lock", text: "O PDF, o certificado e a senha não saem do seu dispositivo" },
    { glyph: "check", text: "Uma assinatura PAdES cobre o documento inteiro" },
  ],
  stepsTitle: "Como rubricar um PDF",
  stepsLead: "A opção de rubrica já vem ligada no formulário desta página.",
  steps: [
    {
      title: "Carregue o certificado A1",
      body: "Escolha o arquivo .pfx ou .p12, digite a senha e clique em Carregar.",
    },
    { title: "Escolha o PDF", body: "O arquivo é lido no navegador, sem upload." },
    {
      title: "Posicione a assinatura",
      body: "Clique na página onde o carimbo da assinatura deve ficar. As outras recebem a rubrica.",
    },
    {
      title: "Assine e baixe",
      body: "A página aplica as rubricas, assina o documento e libera o download.",
    },
  ],
  outcomesTitle: "Como a rubrica funciona",
  outcomes: [
    {
      title: "Rubrica com o seu nome",
      body: "Gerada a partir do nome do certificado ou de um texto que você digita.",
    },
    {
      title: "Todas as páginas marcadas",
      body: "A página da assinatura recebe o carimbo completo e as demais recebem a rubrica.",
    },
    {
      title: "Assinatura digital única",
      body: "A assinatura PAdES é aplicada depois das rubricas e protege o arquivo inteiro.",
    },
    {
      title: "Carimbo ajustável",
      body: "Defina título, cor, logo e quais dados do signatário aparecem.",
    },
  ],
  aside: {
    title: "Rubrica e assinatura digital",
    lead: "A rubrica é uma marca visual que mostra que cada página foi vista. Quem garante a autoria e a integridade do documento é a assinatura digital com certificado ICP-Brasil.",
    link: { label: "Entender os níveis de assinatura →", href: blog.niveis.href },
    items: [
      {
        title: "Rubrica",
        body: "Marca visual em cada página. Sozinha, não identifica o signatário nem detecta alterações.",
        current: false,
      },
      {
        title: "Assinatura digital",
        body: "Cobre todos os bytes do PDF, incluindo as rubricas. Qualquer alteração posterior aparece na validação.",
        current: true,
      },
    ],
  },
  faqLead: "Quer rubricar e assinar dentro do seu sistema? A biblioteca expõe as mesmas opções.",
  faqLink: { label: "Ver a documentação →", href: docs.browser.href },
  faqs: [
    {
      question: "A rubrica é uma assinatura digital?",
      answer:
        "Não. A rubrica é uma marca visual em cada página. A validade do documento vem da assinatura digital com certificado ICP-Brasil, que cobre o arquivo inteiro, incluindo as rubricas.",
    },
    {
      question: "Em quais páginas a rubrica aparece?",
      answer:
        "Em todas, menos na página que recebe o carimbo completo da assinatura. Um PDF de uma página recebe só o carimbo.",
    },
    {
      question: "Posso escolher o texto da rubrica?",
      answer:
        "Sim. Use o nome do certificado ou digite um texto, em Aparência do carimbo, no modo Completa.",
    },
    signerFaqs.server,
    signerFaqs.legal,
    signerFaqs.a3,
  ],
  related: [tool.sign, tool.batch, tool.verify, blog.niveis],
  app: {
    name: "Rubricador de PDF do SignatureKit",
    howTo: "Como rubricar e assinar um PDF com certificado A1",
    totalTime: "PT3M",
  },
};

const verifyPage: ToolPage = {
  path: "verificar-assinatura-pdf",
  tone: "light",
  kind: "verify",
  anchor: "verificar",
  title: "Verificar assinatura digital de PDF online, grátis",
  description:
    "Verifique a assinatura digital de um PDF no navegador: veja quem assinou, o CPF ou CNPJ, o emissor do certificado e se o arquivo foi alterado.",
  social: "Verificar assinatura de PDF",
  nav: { label: tool.verify.label, hint: tool.verify.hint, glyph: "search" },
  eyebrow: "Verificador de assinatura de PDF",
  heading: "Verifique a assinatura digital de um PDF.",
  lead: "Solte um PDF assinado e veja quem assinou, com qual certificado e se o conteúdo mudou depois da assinatura. A leitura acontece no seu navegador.",
  facts: [
    { glyph: "lock", text: "O PDF não sai do seu dispositivo" },
    { glyph: "search", text: "Signatário, CPF ou CNPJ e emissor do certificado" },
    { glyph: "check", text: "Integridade conferida assinatura por assinatura" },
  ],
  stepsTitle: "Como verificar a assinatura de um PDF",
  stepsLead: "Não precisa de cadastro nem de certificado.",
  steps: [
    {
      title: "Escolha o PDF assinado",
      body: "Arraste o arquivo ou escolha no computador. Ele é lido localmente, sem upload.",
    },
    {
      title: "Confira cada assinatura",
      body: "A página lista o signatário, o CPF ou CNPJ, o emissor e a validade do certificado.",
    },
    {
      title: "Veja se o arquivo mudou",
      body: "Cada assinatura informa se o conteúdo coberto por ela continua igual ao que foi assinado.",
    },
    {
      title: "Valide no ITI quando precisar",
      body: "Para um relatório oficial de conformidade com a ICP-Brasil, envie o PDF ao Validar do ITI.",
    },
  ],
  outcomesTitle: "O que a verificação mostra",
  outcomes: [
    {
      title: "Quem assinou",
      body: "Nome do titular e CPF ou CNPJ gravados no certificado.",
    },
    {
      title: "Integridade",
      body: "Se o trecho do PDF coberto pela assinatura continua exatamente como foi assinado.",
    },
    {
      title: "Certificado",
      body: "Emissor e período de validade do certificado usado na assinatura.",
    },
    {
      title: "Data informada",
      body: "A data registrada na assinatura, que vem do relógio de quem assinou.",
    },
  ],
  aside: {
    title: "Verificação local e validação oficial",
    lead: "Conferir a integridade mostra que o arquivo não mudou depois de assinado. A validade jurídica da assinatura qualificada depende também da cadeia de certificação da ICP-Brasil e da situação do certificado, e quem atesta isso é o Validar do ITI.",
    link: { label: "Abrir o Validar do ITI →", href: "https://validar.iti.gov.br" },
    items: [
      {
        title: "O que esta página confere",
        body: "A integridade do conteúdo assinado, os dados do signatário e a validade declarada no certificado.",
        current: true,
      },
      {
        title: "O que ela não confere",
        body: "A cadeia até a AC Raiz da ICP-Brasil, a revogação do certificado e o carimbo do tempo.",
        current: false,
      },
      {
        title: "Onde validar oficialmente",
        body: "No Validar do ITI (validar.iti.gov.br), que emite o relatório de conformidade.",
        current: false,
      },
    ],
  },
  faqLead: "Quer verificar assinaturas dentro do seu sistema? A biblioteca faz a mesma checagem.",
  faqLink: { label: "Ver a referência de PDF →", href: docs.pdf.href },
  faqs: [
    {
      question: "A verificação desta página tem valor jurídico?",
      answer:
        "Não. Ela mostra se o arquivo foi alterado e quem consta como signatário, mas não valida a cadeia da ICP-Brasil nem a revogação do certificado. Para isso, use o Validar do ITI (validar.iti.gov.br).",
    },
    {
      question: "O PDF é enviado para algum servidor?",
      answer: "Não. O arquivo é lido e verificado na memória do seu navegador.",
    },
    {
      question: "O que significa “Íntegra”?",
      answer:
        "Que o trecho do PDF coberto pela assinatura é exatamente o que foi assinado. Qualquer alteração nesse trecho faz a assinatura aparecer como inválida.",
    },
    {
      question: "E “Cobertura parcial”?",
      answer:
        "A assinatura confere, mas não cobre o arquivo até o fim ou não termina em uma revisão completa do PDF. Pode haver conteúdo incluído depois dela.",
    },
    {
      question: "Funciona com PDFs assinados em outros sistemas?",
      answer:
        "Sim, desde que a assinatura esteja embutida no PDF. Arquivos com carimbo do tempo de documento (DocTimeStamp) ainda não são verificados aqui. Nesse caso, use o Validar do ITI.",
    },
    {
      question: "Por que a data aparece como “informada”?",
      answer:
        "Porque ela vem do relógio do computador de quem assinou. Só um carimbo do tempo emitido por uma autoridade comprova o momento da assinatura.",
    },
    {
      question: "Posso verificar um PDF com várias assinaturas?",
      answer: "Sim. Cada assinatura aparece em um cartão, na ordem em que foi aplicada.",
    },
  ],
  related: [blog.validar, tool.sign, tool.certificate, docs.pdf],
  app: {
    name: "Verificador de assinatura de PDF do SignatureKit",
    howTo: "Como verificar a assinatura digital de um PDF",
    totalTime: "PT1M",
  },
};

const certificatePage: ToolPage = {
  path: "ler-certificado-pfx",
  tone: "dark",
  kind: "certificate",
  anchor: "ler",
  title: "Ler certificado digital A1 (.pfx ou .p12) online",
  description:
    "Abra um certificado A1 (.pfx ou .p12) no navegador e veja titular, CPF ou CNPJ, emissor e validade. O arquivo e a senha não saem do seu dispositivo.",
  social: "Ler certificado A1",
  nav: { label: tool.certificate.label, hint: tool.certificate.hint, glyph: "key" },
  eyebrow: "Leitor de certificado A1",
  heading: "Veja o que há no seu certificado A1.",
  lead: "Escolha o arquivo .pfx ou .p12, digite a senha e confira titular, CPF ou CNPJ, emissor e validade. O certificado é lido no seu navegador.",
  facts: [
    { glyph: "lock", text: "O certificado e a senha não saem do seu dispositivo" },
    { glyph: "key", text: "Aceita arquivos .pfx e .p12" },
    { glyph: "check", text: "Mostra a validade e quantos dias faltam para expirar" },
  ],
  stepsTitle: "Como ler um certificado .pfx",
  stepsLead: "São três passos e nenhum cadastro.",
  steps: [
    { title: "Escolha o arquivo", body: "Selecione o .pfx ou .p12 do seu certificado A1." },
    {
      title: "Digite a senha",
      body: "É a senha definida quando o certificado foi emitido ou exportado.",
    },
    {
      title: "Confira os dados",
      body: "Titular, CPF ou CNPJ, emissor, validade, número de série e impressão digital.",
    },
  ],
  outcomesTitle: "O que a leitura mostra",
  outcomes: [
    {
      title: "Titular e documento",
      body: "Nome do titular e CPF (e-CPF) ou CNPJ (e-CNPJ) gravados no certificado.",
    },
    {
      title: "Validade",
      body: "Datas de início e fim e quantos dias faltam para o certificado expirar.",
    },
    { title: "Emissor", body: "A autoridade certificadora que emitiu o certificado." },
    {
      title: "Identificadores",
      body: "Número de série e impressão digital SHA-256, úteis em suporte e auditoria.",
    },
  ],
  aside: {
    title: "A1 e A3",
    lead: "O A1 é um arquivo protegido por senha, com validade de um ano. O A3 fica em token, cartão ou nuvem e não pode ser copiado como arquivo, por isso não é lido por esta página.",
    link: { label: "Comparar A1 e A3 →", href: blog.a1a3.href },
    items: [
      {
        title: "A1",
        body: "Arquivo .pfx ou .p12 guardado no computador ou no servidor. É o tipo lido aqui.",
        current: true,
      },
      {
        title: "A3",
        body: "Chave em token, cartão inteligente, nuvem ou HSM. Exige o dispositivo ou o serviço do emissor.",
        current: false,
      },
    ],
  },
  faqLead: "Precisa ler certificados no seu sistema? A biblioteca expõe os mesmos dados.",
  faqLink: { label: "Ver a referência de certificados →", href: docs.certificates.href },
  faqs: [
    {
      question: "É seguro digitar a senha do certificado aqui?",
      answer:
        "A leitura acontece na memória do seu navegador. O arquivo e a senha não são enviados nem gravados. O código é aberto e pode ser auditado no GitHub.",
    },
    {
      question: "Esqueci a senha do certificado. Dá para recuperar?",
      answer:
        "Não por esta página. A senha protege a chave privada e não fica guardada em lugar nenhum do arquivo. Sem ela, o caminho é emitir um novo certificado com a sua autoridade certificadora.",
    },
    {
      question: "Funciona com certificado A3?",
      answer:
        "Não. O A3 fica em token, cartão ou nuvem, e a chave não pode ser exportada como arquivo.",
    },
    {
      question: "Como sei se o certificado é ICP-Brasil?",
      answer:
        "Confira o emissor mostrado na leitura: certificados ICP-Brasil são emitidos por autoridades certificadoras credenciadas pelo ITI. Esta página lê os dados do certificado, mas não valida a cadeia de certificação.",
    },
    {
      question: "Qual a diferença entre .pfx e .p12?",
      answer:
        "Na prática, nenhuma. As duas extensões indicam o mesmo formato, o PKCS#12, que guarda o certificado e a chave privada protegidos por senha.",
    },
    {
      question: "Um certificado expirado ainda é lido?",
      answer:
        "Sim. A página mostra os dados e avisa que ele expirou. Um certificado expirado não serve para novas assinaturas.",
    },
  ],
  related: [blog.a1a3, tool.sign, tool.xml, docs.certificates],
  app: {
    name: "Leitor de certificado A1 do SignatureKit",
    howTo: "Como ler um certificado digital .pfx ou .p12",
    totalTime: "PT1M",
  },
};

const xmlPage: ToolPage = {
  path: "assinar-xml-com-certificado-a1",
  tone: "dark",
  kind: "xml",
  anchor: "assinar",
  title: "Assinar XML com certificado A1 online (XML-DSig)",
  description:
    "Assine um arquivo XML com certificado A1 no padrão XML-DSig, direto no navegador. O XML, o certificado e a senha não saem do seu dispositivo.",
  social: "Assinar XML com A1",
  nav: { label: tool.xml.label, hint: tool.xml.hint, glyph: "terminal" },
  eyebrow: "Assinador de XML",
  heading: "Assine XML com certificado A1.",
  lead: "Gere uma assinatura XML-DSig enveloped com o seu certificado ICP-Brasil e baixe o arquivo assinado. O XML, o certificado e a senha ficam no seu navegador.",
  facts: [
    { glyph: "lock", text: "Nada é enviado a servidores" },
    { glyph: "signature", text: "XML-DSig enveloped com RSA-SHA256" },
    { glyph: "check", text: "A assinatura é conferida logo depois de gerada" },
  ],
  stepsTitle: "Como assinar um XML com certificado A1",
  stepsLead: "São quatro passos, todos no seu navegador.",
  steps: [
    { title: "Escolha o XML", body: "O arquivo precisa estar em UTF-8. Ele é lido no navegador." },
    {
      title: "Carregue o certificado A1",
      body: "Selecione o arquivo .pfx ou .p12 e digite a senha.",
    },
    {
      title: "Defina o que assinar",
      body: "Deixe em branco para assinar o documento inteiro ou informe o Id de um elemento.",
    },
    {
      title: "Assine e baixe",
      body: "A página gera a assinatura, confere o resultado e libera o download.",
    },
  ],
  outcomesTitle: "O que a página gera",
  outcomes: [
    {
      title: "Assinatura enveloped",
      body: "O elemento Signature é inserido dentro do próprio XML, como define o XML-DSig.",
    },
    {
      title: "RSA-SHA256",
      body: "Resumo SHA-256 do conteúdo e assinatura RSA com a chave do seu certificado.",
    },
    {
      title: "Canonicalização exclusiva",
      body: "O conteúdo é normalizado com Exclusive C14N antes do cálculo do resumo.",
    },
    {
      title: "Certificado incluído",
      body: "O certificado X.509 do signatário vai em KeyInfo, para quem for validar.",
    },
  ],
  aside: {
    title: "Layouts fiscais têm regras próprias",
    lead: "Documentos como a NF-e usam XML-DSig, mas definem qual elemento assinar, onde a assinatura fica e quais algoritmos usar. Esta página gera uma assinatura XML-DSig genérica e não valida o XML contra esses layouts.",
    link: { label: "Como funciona a assinatura de XML →", href: blog.xml.href },
    items: [
      {
        title: "O que esta página faz",
        body: "Assina o documento inteiro ou um elemento identificado por Id, com Exclusive C14N e RSA-SHA256.",
        current: true,
      },
      {
        title: "O que ela não faz",
        body: "Não valida schemas, não transmite documentos e não aplica regras de layouts como NF-e, NFS-e ou eSocial.",
        current: false,
      },
      {
        title: "Para integrar ao seu sistema",
        body: "Use a biblioteca: a função signXml aceita algoritmo, canonicalização e referência.",
        current: false,
      },
    ],
  },
  faqLead: "Precisa assinar XML no seu sistema? A mesma função roda no servidor e no navegador.",
  faqLink: { label: "Ver a referência de XML →", href: docs.xml.href },
  faqs: [
    {
      question: "O que é XML-DSig?",
      answer:
        "É o padrão do W3C para assinar documentos XML. A assinatura fica em um elemento Signature, com o resumo do conteúdo, o valor da assinatura e o certificado do signatário.",
    },
    {
      question: "Serve para NF-e, NFS-e ou eSocial?",
      answer:
        "Esses documentos usam XML-DSig, mas cada layout define o elemento assinado, a posição da assinatura e os algoritmos. Esta página gera uma assinatura genérica e não garante conformidade com esses layouts. Para emissão fiscal, use o seu sistema emissor.",
    },
    {
      question: "O XML é enviado para algum servidor?",
      answer:
        "Não. O XML, o certificado e a senha ficam na memória do seu navegador durante a assinatura.",
    },
    {
      question: "O que é o Id do elemento?",
      answer:
        "É o valor do atributo Id do elemento que será assinado. Com ele, a referência da assinatura aponta para esse elemento. Em branco, a assinatura cobre o documento inteiro.",
    },
    {
      question: "Funciona com certificado A3?",
      answer:
        "Não. Esta página assina apenas com certificado A1, o arquivo .pfx ou .p12. O A3 fica em token, cartão ou nuvem, e o navegador não tem acesso direto a ele.",
    },
    {
      question: "Como confiro a assinatura depois?",
      answer:
        "A página confere a assinatura com o seu certificado logo depois de gerar. No seu sistema, use a função verifyXml do SignatureKit ou outro validador de XML-DSig.",
    },
    {
      question: "Meu XML não está em UTF-8. E agora?",
      answer:
        "Converta o arquivo para UTF-8 antes de assinar. A página recusa outras codificações para não corromper os acentos.",
    },
  ],
  related: [blog.xml, tool.certificate, tool.sign, docs.xml],
  app: {
    name: "Assinador de XML do SignatureKit",
    howTo: "Como assinar um XML com certificado digital A1",
    totalTime: "PT2M",
  },
};

export const toolPages: ReadonlyArray<ToolPage> = [
  signFreePage,
  batchPage,
  rubricPage,
  verifyPage,
  certificatePage,
  xmlPage,
];

export const toolPageAt = (route: string) => toolPages.find((page) => `/${page.path}` === route);

export const toolPageStructuredData = (page: ToolPage, origin: string) => {
  const url = `${origin}/${page.path}`;
  return {
    "@context": "https://schema.org",
    "@graph": [
      {
        "@type": "SoftwareApplication",
        name: page.app.name,
        applicationCategory: "BusinessApplication",
        operatingSystem: "Web",
        url,
        description: page.description,
        offers: { "@type": "Offer", price: "0", priceCurrency: "BRL" },
      },
      {
        "@type": "HowTo",
        name: page.app.howTo,
        description: page.description,
        totalTime: page.app.totalTime,
        step: page.steps.map((step, index) => ({
          "@type": "HowToStep",
          position: index + 1,
          name: step.title,
          text: step.body,
          url: `${url}#${page.anchor}`,
        })),
      },
      {
        "@type": "FAQPage",
        mainEntity: page.faqs.map((item) => ({
          "@type": "Question",
          name: item.question,
          acceptedAnswer: { "@type": "Answer", text: item.answer },
        })),
      },
    ],
  };
};

const external = (href: string) => href.startsWith("http");

export type Faq<Msg> = {
  open: Option.Option<number>;
  toggle: (index: number, open: boolean) => Msg;
};

const factList = <Msg>(h: Html.H<Msg>, page: ToolPage, light: boolean): View.Input<Msg, unknown> =>
  h.ul
    .attr("class", cx(landing.signFacts, light && pages.factsLight))
    .children(
      page.facts.map((fact) =>
        h.li.key(fact.text).attr("class", cx(landing.signFact)).children(
          h.span.attr("class", cx(landing.signFactIcon, light && pages.factIconLight)).children(
            icon(h, fact.glyph),
          ),
          fact.text,
        ),
      ),
    );

const stepItems = <Msg>(h: Html.H<Msg>, page: ToolPage) =>
  page.steps.map((step, index) =>
    h.li.key(step.title).attr("class", cx(landing.railItem)).children(
      h.span
        .attr("class", cx(landing.railNumber))
        .attr("aria-hidden", "true")
        .children(String(index + 1).padStart(2, "0")),
      h.div.children(
        h.h3.attr("class", cx(landing.cellTitle)).children(step.title),
        h.p.attr("class", cx(landing.cellBody)).children(step.body),
      ),
    ),
  );

const outcomeRail = <Msg>(h: Html.H<Msg>, page: ToolPage) => [
  h.h3.attr("class", cx(landing.railHeading)).attr("data-reveal", "").children(page.outcomesTitle),
  h.ul
    .attr("class", cx(landing.rail, landing.railPlain))
    .attr("data-reveal", "")
    .attr("data-reveal-stagger", "")
    .children(
      page.outcomes.map((item) =>
        h.li.key(item.title).attr("class", cx(landing.railItem, landing.railItemPlain)).children(
          h.div.children(
            h.h4.attr("class", cx(landing.cellTitle)).children(item.title),
            h.p.attr("class", cx(landing.cellBody)).children(item.body),
          ),
        ),
      ),
    ),
];

const stepsRail = <Msg>(h: Html.H<Msg>, page: ToolPage): View.Input<Msg, unknown> =>
  h.section.attr("class", cx(landing.section)).children(
    h.div.attr("class", cx(landing.head)).attr("data-reveal", "").children(
      h.h2.attr("class", cx(landing.sectionTitle)).children(page.stepsTitle),
      h.p.attr("class", cx(landing.lead)).children(page.stepsLead),
    ),
    h.ol
      .attr("class", cx(landing.rail, page.steps.length === 3 && landing.railThree))
      .attr("data-reveal", "")
      .attr("data-reveal-stagger", "")
      .children(...stepItems(h, page)),
    ...outcomeRail(h, page),
  );

const stepsPath = <Msg>(h: Html.H<Msg>, page: ToolPage): View.Input<Msg, unknown> =>
  h.section.attr("class", cx(landing.section, landing.split)).children(
    h.div.attr("class", cx(landing.head, pages.sticky)).attr("data-reveal", "").children(
      h.h2.attr("class", cx(landing.sectionTitle)).children(page.stepsTitle),
      h.p.attr("class", cx(landing.lead)).children(page.stepsLead),
    ),
    h.ol
      .attr("class", cx(pages.path))
      .attr("data-reveal", "")
      .attr("data-reveal-stagger", "")
      .children(
        page.steps.map((step, index) =>
          h.li.key(step.title).attr("class", cx(pages.pathItem)).children(
            h.span
              .attr("class", cx(pages.pathNumber))
              .attr("aria-hidden", "true")
              .children(String(index + 1)),
            h.div.children(
              h.h3.attr("class", cx(landing.cellTitle)).children(step.title),
              h.p.attr("class", cx(landing.cellBody)).children(step.body),
            ),
          ),
        ),
      ),
  );

const outcomeGrid = <Msg>(h: Html.H<Msg>, page: ToolPage, mono: boolean): View.Input<Msg, unknown> =>
  h.section.attr("class", cx(landing.section, pages.tight)).children(
    h.div.attr("class", cx(landing.head)).attr("data-reveal", "").children(
      h.h2.attr("class", cx(landing.sectionTitle)).children(page.outcomesTitle),
    ),
    h.ul
      .attr("class", cx(pages.tiles))
      .attr("data-reveal", "")
      .attr("data-reveal-stagger", "")
      .children(
        page.outcomes.map((item) =>
          h.li.key(item.title).attr("class", cx(pages.tile)).children(
            h.h3.attr("class", cx(landing.cellTitle, mono && pages.tileMono)).children(item.title),
            h.p.attr("class", cx(landing.cellBody)).children(item.body),
          ),
        ),
      ),
  );

const asideLevels = <Msg>(h: Html.H<Msg>, page: ToolPage): View.Input<Msg, unknown> =>
  h.section.attr("class", cx(landing.section, landing.split)).children(
    h.div.attr("class", cx(landing.head)).attr("data-reveal", "").children(
      h.h2.attr("class", cx(landing.sectionTitle)).children(page.aside.title),
      h.p.attr("class", cx(landing.lead)).children(page.aside.lead),
      h.a
        .attr("class", cx(landing.textLink))
        .attr("href", page.aside.link.href)
        .attr("target", external(page.aside.link.href) ? "_blank" : undefined)
        .attr("rel", external(page.aside.link.href) ? "noopener" : undefined)
        .children(page.aside.link.label),
    ),
    h.ol
      .attr("class", cx(landing.levels))
      .attr("data-reveal", "")
      .attr("data-reveal-stagger", "")
      .children(
        page.aside.items.map((item) =>
          h.li.key(item.title).attr("class", cx(landing.level, item.current && landing.levelCurrent)).children(
            h.strong.attr("class", cx(landing.levelHead)).children(item.title),
            h.p.attr("class", cx(landing.cellBody)).children(item.body),
          ),
        ),
      ),
  );

const asideLedger = <Msg>(h: Html.H<Msg>, page: ToolPage): View.Input<Msg, unknown> =>
  h.section.attr("class", cx(landing.section)).children(
    h.div.attr("class", cx(pages.ledger)).attr("data-reveal", "").children(
      h.div.attr("class", cx(pages.ledgerHead)).children(
        h.h2.attr("class", cx(pages.ledgerTitle)).children(page.aside.title),
        h.p.attr("class", cx(pages.ledgerLead)).children(page.aside.lead),
        h.a
          .attr("class", cx(pages.ledgerLink))
          .attr("href", page.aside.link.href)
          .attr("target", external(page.aside.link.href) ? "_blank" : undefined)
          .attr("rel", external(page.aside.link.href) ? "noopener" : undefined)
          .children(page.aside.link.label),
      ),
      h.ul.attr("class", cx(pages.ledgerRows)).children(
        page.aside.items.map((item) =>
          h.li.key(item.title).attr("class", cx(pages.ledgerRow)).children(
            h.span
              .attr("class", cx(pages.ledgerMark, item.current && pages.ledgerMarkOn))
              .children(icon(h, item.current ? "check" : "info")),
            h.div.children(
              h.strong.attr("class", cx(pages.ledgerItem)).children(item.title),
              h.p.attr("class", cx(pages.ledgerBody)).children(item.body),
            ),
          ),
        ),
      ),
    ),
  );

const faqItems = <Msg>(h: Html.H<Msg>, page: ToolPage, faq: Faq<Msg>) =>
  page.faqs.map((item, index) => {
    const isOpen = Option.contains(index)(faq.open);
    const panel = h.p
      .attr("id", `tool-faq-${index}-panel`)
      .attr("data-open", isOpen ? "" : undefined)
      .attr("class", cx(landing.faqPanel))
      .children(item.answer);
    return h.div.key(item.question).children(
      h.div.attr("class", cx(landing.faq)).children(
        h.h3.attr("class", cx(landing.faqHeading)).children(
          h.button
            .attr("id", `tool-faq-${index}-button`)
            .attr("type", "button")
            .attr("aria-expanded", isOpen ? "true" : "false")
            .attr("aria-controls", isOpen ? `tool-faq-${index}-panel` : undefined)
            .attr("data-open", isOpen ? "" : undefined)
            .attr("class", cx(landing.faqButton))
            .on("click", faq.toggle(index, !isOpen))
            .children(
              item.question,
              h.span
                .attr("class", cx(landing.faqChevron, isOpen && landing.faqChevronOpen))
                .children(icon(h, "chevron")),
            ),
        ),
        h.el("div")
          .attr(
            "style",
            `display: grid; grid-template-rows: ${isOpen ? "1fr" : "0fr"}; transition: grid-template-rows 200ms ease-out; overflow: hidden`,
          )
          .children(
            h.el("div")
              .attr("style", "min-height: 0px; overflow: hidden")
              .attr("inert", isOpen ? undefined : "")
              .attr("aria-hidden", isOpen ? undefined : "true")
              .children(panel),
          ),
      ),
    );
  });

const faqSplit = <Msg>(h: Html.H<Msg>, page: ToolPage, faq: Faq<Msg>): View.Input<Msg, unknown> =>
  h.section.attr("class", cx(landing.section, landing.split)).children(
    h.div.attr("class", cx(landing.head)).attr("data-reveal", "").children(
      h.h2.attr("class", cx(landing.sectionTitle)).children("Perguntas frequentes"),
      h.p.attr("class", cx(landing.lead)).children(page.faqLead),
      h.a.attr("class", cx(landing.textLink)).attr("href", page.faqLink.href).children(page.faqLink.label),
    ),
    h.div.children(...faqItems(h, page, faq)),
  );

const faqColumn = <Msg>(h: Html.H<Msg>, page: ToolPage, faq: Faq<Msg>): View.Input<Msg, unknown> =>
  h.section.attr("class", cx(landing.section, pages.narrow)).children(
    h.div.attr("class", cx(landing.head, pages.centered)).attr("data-reveal", "").children(
      h.h2.attr("class", cx(landing.sectionTitle)).children("Perguntas frequentes"),
      h.p.attr("class", cx(landing.lead)).children(page.faqLead),
      h.a.attr("class", cx(landing.textLink)).attr("href", page.faqLink.href).children(page.faqLink.label),
    ),
    h.div.children(...faqItems(h, page, faq)),
  );

const relatedKind = (href: string) =>
  href.startsWith("/blog/") ? "Artigo" : href.startsWith("/docs/") ? "Documentação" : "Ferramenta";

export const relatedSection = <Msg>(
  h: Html.H<Msg>,
  links: ReadonlyArray<ToolPageLink>,
): View.Input<Msg, unknown> =>
  h.section.attr("class", cx(landing.section)).children(
    h.div.attr("class", cx(landing.head)).attr("data-reveal", "").children(
      h.h2.attr("class", cx(landing.sectionTitle)).children("Continue por aqui"),
    ),
    h.ul
      .attr("class", cx(landing.related))
      .attr("data-reveal", "")
      .attr("data-reveal-stagger", "")
      .children(
        links.map((link) =>
          h.li.key(link.href).children(
            h.a
              .attr("class", cx(landing.relatedCard))
              .attr("href", link.href)
              .attr("target", external(link.href) ? "_blank" : undefined)
              .attr("rel", external(link.href) ? "noopener" : undefined)
              .children(
                h.span.attr("class", cx(landing.relatedKind)).children(link.kind ?? relatedKind(link.href)),
                h.strong.attr("class", cx(landing.relatedTitle)).children(link.label),
                h.span.attr("class", cx(landing.cellBody)).children(link.hint),
                h.span.attr("class", cx(landing.relatedArrow)).attr("aria-hidden", "true").children("→"),
              ),
          ),
        ),
      ),
  );

const pageStrip = <Msg>(h: Html.H<Msg>): View.Input<Msg, unknown> =>
  h.el("svg")
    .attr("viewBox", "0 0 520 150")
    .attr("aria-hidden", "true")
    .attr("class", cx(pages.strip))
    .children(
      [0, 1, 2, 3, 4].flatMap((index) => {
        const x = 6 + index * 104;
        const last = index === 4;
        return [
          h.el("rect").key(`sheet-${index}`)
            .attr("x", String(x))
            .attr("y", "6")
            .attr("width", "92")
            .attr("height", "130")
            .attr("rx", "6")
            .attr("class", cx(pages.stripSheet)),
          ...[0, 1, 2, 3].map((line) =>
            h.el("path").key(`text-${index}-${line}`)
              .attr("d", `M${x + 12} ${28 + line * 14}h${line === 3 ? 40 : 68}`)
              .attr("class", cx(pages.stripText)),
          ),
          last
            ? h.el("rect").key("stamp")
              .attr("x", String(x + 12))
              .attr("y", "92")
              .attr("width", "68")
              .attr("height", "30")
              .attr("rx", "4")
              .attr("class", cx(pages.stripStamp))
            : h.el("path").key(`rubric-${index}`)
              .attr("d", `M${x + 54} 118c5 0 6-12 10-12s-2 14 3 14 4-9 8-9-1 6 3 6`)
              .attr("class", cx(pages.stripRubric)),
        ];
      }),
    );

export const toolLanding = <Msg>(
  h: Html.H<Msg>,
  page: ToolPage,
  widget: View.Input<Msg, unknown>,
  faq: Faq<Msg>,
): ReadonlyArray<View.Input<Msg, unknown>> => {
  const copy = (light: boolean, ...extra: ReadonlyArray<StyleArg | string>) =>
    h.div
      .attr("class", cx(landing.signCopy, ...extra))
      .attr("data-enter", "")
      .children(
        h.p.attr("class", cx(landing.signEyebrow, light && pages.eyebrowLight)).children(page.eyebrow),
        h.h1.attr("class", cx(landing.signTitle, light && pages.titleLight)).children(page.heading),
        h.p.attr("class", cx(landing.signLead, light && pages.leadLight)).children(page.lead),
      );
  if (page.kind === "verify")
    return [
      h.section.attr("class", cx(pages.lightHero)).attr("id", page.anchor).children(
        h.div.attr("class", cx(pages.lightHead)).children(
          copy(true),
          h.div.attr("data-enter", "").children(factList(h, page, true)),
        ),
        h.div.attr("class", cx(pages.wide)).attr("data-enter-card", "").children(widget),
      ),
      asideLedger(h, page),
      stepsPath(h, page),
      outcomeGrid(h, page, false),
      faqColumn(h, page, faq),
      relatedSection(h, page.related),
    ];
  if (page.kind === "certificate")
    return [
      h.section.attr("class", cx(landing.signHero, pages.centerHero)).attr("id", page.anchor).children(
        h.div.attr("class", cx(pages.centerInner)).children(
          copy(false, pages.centered, pages.centerCopy),
          h.div.attr("class", cx(pages.wide)).attr("data-enter-card", "").children(widget),
          h.div.attr("class", cx(pages.factRow)).attr("data-enter", "").children(factList(h, page, false)),
        ),
      ),
      stepsRail(h, page),
      asideLevels(h, page),
      faqSplit(h, page, faq),
      relatedSection(h, page.related),
    ];
  if (page.kind === "xml")
    return [
      h.section.attr("class", cx(landing.signHero, pages.codeHero)).attr("id", page.anchor).children(
        h.div.attr("class", cx(pages.codeInner)).children(
          h.div.attr("class", cx(pages.codeHead)).children(
            copy(false, pages.codeCopy),
            h.div.attr("data-enter", "").children(factList(h, page, false)),
          ),
          h.div.attr("data-enter-card", "").children(widget),
        ),
      ),
      outcomeGrid(h, page, true),
      stepsPath(h, page),
      asideLedger(h, page),
      faqColumn(h, page, faq),
      relatedSection(h, page.related),
    ];
  if (page.preset === "rubrica")
    return [
      h.section.attr("class", cx(pages.lightHero)).attr("id", page.anchor).children(
        h.div.attr("class", cx(pages.lightHead)).children(
          copy(true),
          h.div.attr("class", cx(pages.stripWrap)).attr("data-enter", "").children(
            pageStrip(h),
            factList(h, page, true),
          ),
        ),
        h.div
          .attr("class", cx(landing.signCard, pages.wide, pages.cardLight))
          .attr("data-enter-card", "")
          .children(widget),
      ),
      stepsPath(h, page),
      asideLevels(h, page),
      outcomeGrid(h, page, false),
      faqSplit(h, page, faq),
      relatedSection(h, page.related),
    ];
  return [
    h.section
      .attr("class", cx(landing.signHero, page.preset === "lote" && pages.batchHero))
      .attr("id", page.anchor)
      .children(
        h.div.attr("class", cx(landing.signHeroInner)).children(
          h.div.attr("class", cx(landing.signCopy)).attr("data-enter", "").children(
            h.p.attr("class", cx(landing.signEyebrow)).children(page.eyebrow),
            h.h1.attr("class", cx(landing.signTitle)).children(page.heading),
            h.p.attr("class", cx(landing.signLead)).children(page.lead),
            factList(h, page, false),
          ),
          h.div
            .attr("class", cx(landing.signCard, page.preset === "lote" && pages.stacked))
            .attr("data-enter-card", "")
            .children(widget),
        ),
      ),
    ...(page.preset === "lote"
      ? [outcomeGrid(h, page, false), stepsPath(h, page), asideLevels(h, page)]
      : [stepsRail(h, page), asideLevels(h, page)]),
    faqSplit(h, page, faq),
    relatedSection(h, page.related),
  ];
};
