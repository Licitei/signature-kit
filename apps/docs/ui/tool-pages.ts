import { Option, Schema } from "effect";
import type { View } from "@effect/ui";
import type { Html } from "@effect/ui/html";
import * as stylex from "@stylexjs/stylex";
import { landing } from "./styles/landing";
import { tokens } from "./styles/tokens.stylex";
import { pages } from "./styles/pages";
import type {
  CompiledStyles,
  InlineStyles,
  StyleXArray,
  Theme,
  VarGroup,
} from "@stylexjs/stylex/lib/types/StyleXTypes";
import { cx } from "./styles";
import type { IconName as NavIconName } from "./icons";
import type { ToolWidgetId } from "./tool-view";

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
  eye: ["M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12z", "M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z"],
  eyeOff: [
    "M3 3l18 18",
    "M10.6 6.1A9.7 9.7 0 0 1 12 6c6 0 10 6 10 6a17 17 0 0 1-3.2 3.8",
    "M6.6 6.6C3.8 8.4 2 12 2 12s4 7 10 7a9.5 9.5 0 0 0 5.4-1.6",
    "M9.9 9.9a3 3 0 0 0 4.2 4.2",
  ],
  compress: ["M4 9h16", "M4 15h16", "M12 3v4l-2-2", "M12 7l2-2", "M12 21v-4l-2 2", "M12 17l2 2"],
  scissors: [
    "M6 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6z",
    "M6 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6z",
    "M8.1 7.9L20 20",
    "M8.1 16.1L20 4",
  ],
  image: ["M4 5h16v14H4z", "M4 16l5-5 4 4 3-3 4 4", "M15 9h.01"],
  stamp: ["M9 4h6l-1 7h-4z", "M5 15h14v3H5z", "M7 21h10", "M8 11h8v4H8z"],
  letter: ["M5 3h14v18H5z", "M5 7h14", "M8 11h8", "M8 14h8", "M8 17h5"],
  markdown: ["M3 6h18v12H3z", "M6 15V9l2.5 3L11 9v6", "M15 9v6", "M13 13l2 2 2-2"],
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

export const icon = <Msg>(h: Html.H<Msg>, name: IconName) =>
  h
    .el("svg")
    .attr("viewBox", "0 0 24 24")
    .attr("aria-hidden", "true")
    .attr("class", cx(iconStyles.glyph))
    .children(iconPaths[name].map((d) => h.el("path").attr("d", d)));

export type ToolPageLink = {
  readonly label: string;
  readonly hint: string;
  readonly href: string;
  readonly kind?: string;
};

export type ToolId = ToolWidgetId;

export type ToolPage = {
  readonly path: string;
  readonly kind: "signer" | ToolId;
  readonly preset?: "lote" | "rubrica";
  readonly anchor: string;
  readonly tone: "dark" | "light";
  readonly title: string;
  readonly description: string;
  readonly social: string;
  readonly nav: { readonly label: string; readonly hint: string; readonly glyph: NavIconName };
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
} satisfies Record<string, ToolPageLink>;

const docs = {
  overview: {
    label: "Documentação do SignatureKit 2.0",
    hint: "Como o runtime processa PDFs e certificados A1 no navegador.",
    href: "/docs",
  },
  batch: {
    label: "Assinatura em lote",
    hint: "Preparação e confirmação de vários PDFs no runtime local.",
    href: "/docs/signing/batch",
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
    hint: "Carimbo visível e assinatura digital.",
    href: "/rubricar-pdf",
  },
  verify: {
    label: "Validar assinatura de PDF",
    hint: "Veredito, cadeia ICP-Brasil e revisões.",
    href: "/verificar-assinatura-pdf",
  },
  certificate: {
    label: "Ler certificado A1",
    hint: "Titular, CPF ou CNPJ, emissor e validade.",
    href: "/ler-certificado-pfx",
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
      body: "No modo Completa, arraste o carimbo, ajuste o tamanho pelo canto ou use o posicionamento automático. Ele se encaixa nas linhas de assinatura.",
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
      title: "Carimbo visível",
      body: "No modo Completa, posicione o carimbo na página certa e ajuste a cor e o logo.",
    },
    {
      title: "Lote de até 100 PDFs",
      body: "Assine contratos, aditivos e procurações de uma vez, com o mesmo certificado.",
    },
  ],
  aside: legalAside,
  faqLead:
    "Não encontrou sua dúvida? A documentação explica como a assinatura funciona no navegador.",
  faqLink: { label: "Ver a documentação →", href: docs.overview.href },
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
        "Sim. No modo Completa, clique na página ou arraste o carimbo até onde ele deve ficar e ajuste o tamanho pelo canto. Ele se encaixa nas linhas e nos campos de assinatura e avisa quando cobre texto. Pelo teclado, as setas movem e Shift com as setas redimensiona.",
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
  faqLink: { label: "Ver a documentação →", href: docs.batch.href },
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
    "Assine PDF com certificado A1 e carimbo visível na página que você escolher, no padrão PAdES. Grátis, sem cadastro e sem enviar o arquivo a servidores.",
  social: "Rubricar PDF",
  nav: { label: tool.rubric.label, hint: tool.rubric.hint, glyph: "signature" },
  eyebrow: "Rubrica e assinatura de PDF",
  heading: "Assine PDF com carimbo visível e certificado A1.",
  lead: "Aplique a assinatura digital com carimbo visível na página que você escolher. A rubrica nas demais páginas ainda não está disponível nesta ferramenta. O PDF, o certificado e a senha ficam no seu navegador.",
  facts: [
    { glyph: "signature", text: "Carimbo visível na página que você escolher" },
    { glyph: "lock", text: "O PDF, o certificado e a senha não saem do seu dispositivo" },
    { glyph: "check", text: "Uma assinatura PAdES cobre o documento inteiro" },
  ],
  stepsTitle: "Como rubricar um PDF",
  stepsLead: "O modo Completa já vem aberto, com a aparência do carimbo.",
  steps: [
    {
      title: "Carregue o certificado A1",
      body: "Escolha o arquivo .pfx ou .p12, digite a senha e clique em Carregar.",
    },
    { title: "Escolha o PDF", body: "O arquivo é lido no navegador, sem upload." },
    {
      title: "Posicione a assinatura",
      body: "Clique na página onde o carimbo da assinatura deve ficar.",
    },
    {
      title: "Assine e baixe",
      body: "A página assina o documento e libera o download.",
    },
  ],
  outcomesTitle: "Como o carimbo funciona",
  outcomes: [
    {
      title: "Carimbo com o seu nome",
      body: "Mostra o signatário, a data e quem emitiu o certificado, lidos do seu A1.",
    },
    {
      title: "Rubrica por página ainda não disponível",
      body: "Por enquanto, só a página escolhida recebe o carimbo. As demais páginas não são marcadas.",
    },
    {
      title: "Assinatura digital única",
      body: "A assinatura PAdES protege o arquivo inteiro.",
    },
    {
      title: "Carimbo ajustável",
      body: "Defina a cor e o logo do carimbo.",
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
  faqLink: { label: "Ver a documentação →", href: docs.overview.href },
  faqs: [
    {
      question: "A rubrica é uma assinatura digital?",
      answer:
        "Não. A rubrica é uma marca visual em cada página. A validade do documento vem da assinatura digital com certificado ICP-Brasil, que cobre o arquivo inteiro, incluindo as rubricas.",
    },
    {
      question: "Em quais páginas a rubrica aparece?",
      answer:
        "Esta ferramenta ainda não aplica rubrica nas demais páginas. O carimbo aparece só na página que você escolher.",
    },
    {
      question: "Posso personalizar o carimbo?",
      answer: "Sim. Em Aparência do carimbo, no modo Completa, escolha a cor e envie um logo PNG.",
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
  anchor: "validar",
  title: "Validar assinatura digital de PDF online, grátis",
  description:
    "Valide a assinatura digital de um PDF no navegador: veredito, cadeia ICP-Brasil, revisões, relatório em PDF e a versão assinada de cada signatário.",
  social: "Validar assinatura de PDF",
  nav: { label: tool.verify.label, hint: tool.verify.hint, glyph: "search" },
  eyebrow: "Validador de assinatura de PDF",
  heading: "Valide a assinatura digital de um PDF.",
  lead: "Solte um PDF assinado e veja o veredito de cada assinatura, a cadeia de certificação, as revisões do arquivo e onde cada assinatura aparece na página. Tudo roda no seu navegador.",
  facts: [
    { glyph: "lock", text: "O PDF não sai do seu dispositivo" },
    { glyph: "search", text: "Cadeia ICP-Brasil, revogação embutida e carimbo do tempo" },
    { glyph: "check", text: "Relatório em PDF e versão assinada de cada signatário" },
  ],
  stepsTitle: "Como validar a assinatura de um PDF",
  stepsLead: "Não precisa de cadastro nem de certificado.",
  steps: [
    {
      title: "Escolha o PDF assinado",
      body: "Arraste o arquivo ou escolha no computador. Ele é lido localmente, sem upload.",
    },
    {
      title: "Leia o veredito",
      body: "O documento recebe um veredito geral, e cada assinatura ganha um cartão com signatário, certificado, cadeia, revogação e alterações posteriores.",
    },
    {
      title: "Confira as revisões",
      body: "A linha do tempo mostra cada revisão do PDF, e a página destaca o campo de cada assinatura.",
    },
    {
      title: "Baixe o relatório",
      body: "Baixe o relatório de validação em PDF ou a versão do arquivo exatamente como estava quando cada pessoa assinou.",
    },
  ],
  outcomesTitle: "O que a validação mostra",
  outcomes: [
    {
      title: "Veredito",
      body: "Válida, válida com ressalvas, inválida ou indeterminada, com o motivo de cada resultado.",
    },
    {
      title: "Cadeia e revogação",
      body: "Se o certificado chega a uma AC Raiz da ICP-Brasil e o que os dados de revogação embutidos dizem.",
    },
    {
      title: "Revisões",
      body: "O que mudou depois de cada assinatura e se essas mudanças eram permitidas.",
    },
    {
      title: "Versão assinada",
      body: "Os bytes do PDF no momento de cada assinatura, para comparar com a versão final.",
    },
  ],
  aside: {
    title: "Validação local e validação oficial",
    lead: "Esta página valida a assinatura no seu navegador, sem servidor. A consulta online de revogação (OCSP e LCR) precisa de um servidor ou proxy, e o relatório oficial de conformidade com a ICP-Brasil é emitido pelo Validar do ITI.",
    link: { label: "Abrir o Validar do ITI →", href: "https://validar.iti.gov.br" },
    items: [
      {
        title: "O que esta página confere",
        body: "Integridade, cadeia até a AC Raiz da ICP-Brasil, revogação embutida, carimbo do tempo, política e alterações entre revisões.",
        current: true,
      },
      {
        title: "O que ela não consulta",
        body: "Os servidores OCSP e LCR das ACs. O navegador bloqueia essas respostas, então uma revogação que não está no PDF fica sem confirmação.",
        current: false,
      },
      {
        title: "Onde validar oficialmente",
        body: "No Validar do ITI (validar.iti.gov.br), que emite o relatório de conformidade.",
        current: false,
      },
    ],
  },
  faqLead:
    "Quer validar assinaturas dentro do seu sistema? A biblioteca entrega o mesmo relatório.",
  faqLink: { label: "Ver a documentação →", href: docs.overview.href },
  faqs: [
    {
      question: "A validação desta página tem valor jurídico?",
      answer:
        "Ela aplica as regras de validação, mas não substitui o relatório de conformidade oficial. Para isso, use o Validar do ITI (validar.iti.gov.br).",
    },
    {
      question: "O PDF é enviado para algum servidor?",
      answer: "Não. O arquivo é lido e validado na memória do seu navegador.",
    },
    {
      question: "Por que a assinatura aparece como “Indeterminada”?",
      answer:
        "Porque falta uma prova para decidir, como uma cadeia que não chega a uma AC Raiz da ICP-Brasil ou uma revogação que não pode ser confirmada sem consulta online.",
    },
    {
      question: "Por que a validação é offline?",
      answer:
        "Os servidores OCSP e LCR das ACs da ICP-Brasil não aceitam chamadas feitas direto do navegador. A página usa os dados de revogação embutidos no PDF. A validação online precisa de um servidor ou proxy.",
    },
    {
      question: "O que é a versão assinada?",
      answer:
        "É o PDF exatamente como estava quando aquela pessoa assinou. Revisões feitas depois, como outra assinatura, não aparecem nela.",
    },
    {
      question: "Por que a data pode aparecer como “declarada”?",
      answer:
        "Sem carimbo do tempo, a data vem do relógio do computador de quem assinou. Só um carimbo do tempo emitido por uma autoridade comprova o momento da assinatura.",
    },
    {
      question: "Posso validar um PDF com várias assinaturas?",
      answer: "Sim. Cada assinatura aparece em um cartão, na ordem em que foi aplicada.",
    },
  ],
  related: [blog.validar, tool.sign, tool.certificate, docs.overview],
  app: {
    name: "Validador de assinatura de PDF do SignatureKit",
    howTo: "Como validar a assinatura digital de um PDF",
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
  faqLink: { label: "Ver a documentação →", href: docs.overview.href },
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
  related: [blog.a1a3, tool.sign, docs.overview],
  app: {
    name: "Leitor de certificado A1 do SignatureKit",
    howTo: "Como ler um certificado digital .pfx ou .p12",
    totalTime: "PT1M",
  },
};

const pdfTools = {
  compress: {
    label: "Comprimir PDF",
    hint: "Reduza imagens e remova objetos repetidos.",
    href: "/comprimir-pdf",
  },
  split: {
    label: "Dividir e organizar PDF",
    hint: "Separe, gire, reordene e remova páginas.",
    href: "/dividir-pdf",
  },
  merge: {
    label: "Juntar PDF",
    hint: "Una vários PDFs em um único arquivo, na ordem certa.",
    href: "/juntar-pdf",
  },
  organize: {
    label: "Organizar e girar PDF",
    hint: "Gire 90°, mude a ordem e remova páginas.",
    href: "/organizar-pdf",
  },
  markdown: {
    label: "PDF para Markdown",
    hint: "O texto do documento inteiro em Markdown.",
    href: "/pdf-para-markdown",
  },
  letterhead: {
    label: "Papel timbrado em PDF",
    hint: "Cabeçalho e rodapé com os dados da empresa.",
    href: "/papel-timbrado",
  },
  badge: {
    label: "Selo de assinatura",
    hint: "Prévia do selo visual que acompanha a assinatura.",
    href: "/selo-de-assinatura",
  },
  images: {
    label: "PDF para JPG",
    hint: "Cada página vira uma imagem JPG ou PNG.",
    href: "/pdf-para-jpg",
  },
} satisfies Record<string, ToolPageLink>;

const engine = {
  pdfCore: {
    label: "pdf-core, o motor de PDF",
    hint: "Extração, renderização e escrita de PDF em Rust e WebAssembly.",
    href: "/pdf-core",
  },
  rust: {
    label: "Por que escrevemos um motor de PDF em Rust",
    hint: "Os motivos e os números por trás do pdf-core.",
    href: "/blog/por-que-escrevemos-um-motor-de-pdf-em-rust",
  },
  compose: {
    label: "Composição de PDF",
    hint: "Gere documentos com cabeçalho, rodapé e timbre pela biblioteca.",
    href: "/docs/pdf/compose",
  },
} satisfies Record<string, ToolPageLink>;

const localAside = (done: string, not: string) => ({
  title: "Processamento local",
  lead: "Esta ferramenta roda no seu navegador, com o mesmo motor da biblioteca SignatureKit. O arquivo não é enviado a nenhum servidor e some quando você fecha a aba.",
  link: { label: "Conhecer o pdf-core →", href: engine.pdfCore.href },
  items: [
    { title: "O que esta ferramenta faz", body: done, current: true },
    { title: "O que ela não faz", body: not, current: false },
    {
      title: "PDFs assinados",
      body: "Um PDF com assinatura digital não é alterado. Qualquer mudança no arquivo invalidaria a assinatura.",
      current: false,
    },
  ],
});

const compressPage: ToolPage = {
  path: "comprimir-pdf",
  tone: "light",
  kind: "compress",
  anchor: "comprimir",
  title: "Comprimir PDF online, grátis e sem upload",
  description:
    "Reduza o tamanho de um PDF no navegador: escolha a qualidade e a resolução das imagens e baixe o arquivo menor. O PDF não sai do seu dispositivo.",
  social: "Comprimir PDF",
  nav: { label: pdfTools.compress.label, hint: pdfTools.compress.hint, glyph: "compress" },
  eyebrow: "Compressor de PDF",
  heading: "Deixe o seu PDF menor sem enviá-lo para ninguém.",
  lead: "Escolha a qualidade das imagens e a resolução máxima. A ferramenta recomprime as imagens, une objetos repetidos e mostra o tamanho antes e depois.",
  facts: [
    { glyph: "lock", text: "O PDF não sai do seu dispositivo" },
    { glyph: "sliders", text: "Qualidade JPEG e resolução ajustáveis" },
    { glyph: "check", text: "Tamanho antes e depois, com o que mudou" },
  ],
  stepsTitle: "Como comprimir um PDF",
  stepsLead: "Sem cadastro e sem limite de arquivos.",
  steps: [
    {
      title: "Escolha o PDF",
      body: "Arraste o arquivo ou clique para escolher. A compressão começa com as opções recomendadas.",
    },
    {
      title: "Ajuste a qualidade",
      body: "Diminua a qualidade JPEG ou a resolução máxima para um arquivo menor, ou aumente para preservar detalhes.",
    },
    {
      title: "Compare os tamanhos",
      body: "Veja o tamanho antes e depois, quantas imagens foram reduzidas e quantos objetos repetidos foram unidos.",
    },
    { title: "Baixe o resultado", body: "Salve o PDF comprimido. O original continua intacto." },
  ],
  outcomesTitle: "O que a compressão faz",
  outcomes: [
    {
      title: "Imagens menores",
      body: "Imagens acima da resolução escolhida são reduzidas e recomprimidas em JPEG.",
    },
    {
      title: "Objetos repetidos",
      body: "Fontes e imagens idênticas passam a ser gravadas uma única vez.",
    },
    {
      title: "Fluxos recomprimidos",
      body: "Conteúdo de página e dados internos são comprimidos de novo quando isso reduz o arquivo.",
    },
    {
      title: "Texto preservado",
      body: "O texto continua selecionável e pesquisável. Só as imagens perdem qualidade.",
    },
  ],
  aside: localAside(
    "Recomprime imagens, une objetos duplicados e regrava o PDF de forma mais compacta.",
    "Não faz OCR, não converte texto em imagem e não remove páginas. PDFs que já são compactos podem não diminuir.",
  ),
  faqLead: "Quer comprimir PDFs dentro do seu sistema? A biblioteca expõe a mesma função.",
  faqLink: { label: "Ver a documentação →", href: docs.overview.href },
  faqs: [
    {
      question: "O PDF é enviado para algum servidor?",
      answer:
        "Não. O arquivo é lido e comprimido na memória do seu navegador, pelo motor do SignatureKit compilado para WebAssembly.",
    },
    {
      question: "Por que o meu PDF quase não diminuiu?",
      answer:
        "A maior parte do tamanho de um PDF costuma vir das imagens. Se o arquivo tem poucas imagens ou elas já estão em baixa resolução, sobra pouco para reduzir.",
    },
    {
      question: "O texto perde qualidade?",
      answer: "Não. Texto e vetores não mudam. Apenas as imagens são reduzidas e recomprimidas.",
    },
    {
      question: "Posso comprimir um PDF assinado digitalmente?",
      answer:
        "Não. Qualquer alteração no arquivo invalida a assinatura digital, por isso a ferramenta não altera PDFs assinados. Comprima antes de assinar.",
    },
    {
      question: "Qual resolução devo escolher?",
      answer:
        "150 DPI é um bom equilíbrio para leitura na tela e impressão comum. Use 96 ou 72 DPI para o menor arquivo possível e 300 DPI para impressão de qualidade.",
    },
  ],
  related: [pdfTools.split, pdfTools.images, engine.pdfCore, tool.sign],
  app: {
    name: "Compressor de PDF do SignatureKit",
    howTo: "Como comprimir um PDF no navegador",
    totalTime: "PT1M",
  },
};

const splitPage: ToolPage = {
  path: "dividir-pdf",
  tone: "light",
  kind: "split",
  anchor: "dividir",
  title: "Dividir PDF online: separar, girar e remover páginas",
  description:
    "Divida um PDF em vários arquivos, extraia páginas, gire, reordene ou remova páginas no navegador. O arquivo não é enviado a nenhum servidor.",
  social: "Dividir e organizar PDF",
  nav: { label: pdfTools.split.label, hint: pdfTools.split.hint, glyph: "scissors" },
  eyebrow: "Divisor de PDF",
  heading: "Separe, gire e reorganize as páginas de um PDF.",
  lead: "Veja as miniaturas das páginas e escolha quais manter, em que ordem e em que rotação. Depois, baixe um PDF único ou divida em vários arquivos.",
  facts: [
    { glyph: "lock", text: "O PDF não sai do seu dispositivo" },
    { glyph: "scissors", text: "Divide a cada N páginas" },
    { glyph: "check", text: "Gira, remove e reordena com miniaturas" },
  ],
  stepsTitle: "Como dividir um PDF",
  stepsLead: "Sem cadastro e sem marca-d'água.",
  steps: [
    {
      title: "Escolha o PDF",
      body: "As miniaturas das páginas aparecem logo depois de abrir o arquivo.",
    },
    {
      title: "Organize as páginas",
      body: "Gire, remova ou mude a ordem de cada página pelos botões abaixo da miniatura.",
    },
    {
      title: "Escolha o resultado",
      body: "Gere um PDF com as páginas mantidas ou divida o documento em arquivos com o número de páginas que você quiser.",
    },
    { title: "Baixe os arquivos", body: "Cada parte tem o seu próprio botão de download." },
  ],
  outcomesTitle: "O que você pode fazer",
  outcomes: [
    {
      title: "Extrair páginas",
      body: "Remova as páginas que não interessam e baixe só as que ficaram.",
    },
    {
      title: "Dividir em partes",
      body: "Separe o documento em arquivos de uma, duas ou quantas páginas precisar.",
    },
    {
      title: "Girar páginas",
      body: "Corrija páginas digitalizadas de lado ou de cabeça para baixo.",
    },
    { title: "Reordenar", body: "Mude a posição de cada página antes de gerar o arquivo." },
  ],
  aside: localAside(
    "Seleciona, gira, reordena e divide as páginas, mantendo o conteúdo de cada uma como está.",
    "Não junta PDFs diferentes, não edita o conteúdo das páginas e mostra miniaturas só das 60 primeiras páginas.",
  ),
  faqLead: "Precisa dividir PDFs no seu sistema? A biblioteca expõe as mesmas operações.",
  faqLink: { label: "Ver a documentação →", href: docs.overview.href },
  faqs: [
    {
      question: "O PDF é enviado para algum servidor?",
      answer: "Não. As páginas são lidas, desenhadas e regravadas no seu navegador.",
    },
    {
      question: "A qualidade das páginas muda?",
      answer:
        "Não. As páginas são copiadas como estão, sem conversão em imagem. O texto continua selecionável.",
    },
    {
      question: "Posso dividir um PDF assinado digitalmente?",
      answer:
        "Não. Separar ou girar páginas muda o arquivo e invalidaria a assinatura, por isso a ferramenta não altera PDFs assinados.",
    },
    {
      question: "Como extraio uma única página?",
      answer:
        "Remova todas as outras páginas e gere o PDF, ou divida o documento a cada uma página e baixe só a parte que interessa.",
    },
    {
      question: "Dá para juntar vários PDFs em um?",
      answer: "Ainda não. Esta ferramenta trabalha com um PDF por vez.",
    },
  ],
  related: [pdfTools.merge, pdfTools.organize, pdfTools.compress, engine.pdfCore],
  app: {
    name: "Divisor de PDF do SignatureKit",
    howTo: "Como dividir e organizar as páginas de um PDF",
    totalTime: "PT2M",
  },
};

const mergePage: ToolPage = {
  path: "juntar-pdf",
  tone: "light",
  kind: "merge",
  anchor: "juntar",
  title: "Juntar PDF online: unir arquivos grátis, sem upload",
  description:
    "Junte vários arquivos PDF em um só, na ordem que você escolher, direto no navegador. Sem cadastro e sem enviar seus documentos a servidores.",
  social: "Juntar PDF",
  nav: { label: pdfTools.merge.label, hint: pdfTools.merge.hint, glyph: "file" },
  eyebrow: "Unificador de PDF",
  heading: "Junte vários arquivos PDF em um único documento.",
  lead: "Adicione dois ou mais PDFs, ajuste a sequência dos arquivos e baixe o documento unido. Tudo acontece localmente no seu navegador.",
  facts: [
    { glyph: "lock", text: "Os PDFs não saem do seu dispositivo" },
    { glyph: "list", text: "Reordene ou remova arquivos antes de juntar" },
    { glyph: "check", text: "Preserva texto selecionável, fontes e páginas originais" },
  ],
  stepsTitle: "Como juntar arquivos PDF",
  stepsLead: "Sem cadastro, sem limite artificial e sem marca-d'água.",
  steps: [
    {
      title: "Escolha os PDFs",
      body: "Selecione dois ou mais arquivos PDF de uma vez, ou adicione outros arquivos na lista.",
    },
    {
      title: "Defina a ordem",
      body: "Use as setas para subir ou descer cada arquivo, ou remova itens que não devem entrar.",
    },
    {
      title: "Junte e baixe",
      body: "Clique em Juntar PDFs para gerar o arquivo único e conferir o total de páginas antes de baixar.",
    },
  ],
  outcomesTitle: "O que a união entrega",
  outcomes: [
    {
      title: "Um único PDF",
      body: "Todas as páginas dos arquivos escolhidos reunidas na ordem exata da lista.",
    },
    {
      title: "Texto preservado",
      body: "As páginas são copiadas sem conversão em imagem, mantendo texto pesquisável.",
    },
    {
      title: "Contagem de páginas",
      body: "Veja quantas páginas cada arquivo tem e o total combinado do PDF final.",
    },
    {
      title: "Privacidade local",
      body: "Contratos, propostas e documentos fiscais nunca passam por servidores externos.",
    },
  ],
  aside: localAside(
    "Combina as páginas de dois ou mais PDFs em um único documento, preservando texto e vetores.",
    "Não altera PDFs assinados mantendo a assinatura: unir arquivos gera um novo PDF sem as assinaturas anteriores.",
  ),
  faqLead: "Precisa unir PDFs no seu sistema? A biblioteca expõe a mesma função.",
  faqLink: { label: "Ver a documentação →", href: docs.overview.href },
  faqs: [
    {
      question: "Os PDFs são enviados para algum servidor?",
      answer: "Não. Os arquivos são lidos e unidos na memória do seu navegador via WebAssembly.",
    },
    {
      question: "Posso mudar a ordem dos arquivos?",
      answer:
        "Sim. Use os botões de subir e descer ao lado de cada arquivo antes de clicar em Juntar PDFs.",
    },
    {
      question: "A qualidade do PDF muda ao juntar?",
      answer:
        "Não. As páginas são copiadas diretamente, sem recomprimir nem transformar texto em imagem.",
    },
    {
      question: "O que acontece com assinaturas digitais?",
      answer:
        "Juntar arquivos cria um novo PDF, o que invalida assinaturas anteriores. Por isso, junte os PDFs antes de assinar digitalmente.",
    },
  ],
  related: [pdfTools.organize, pdfTools.split, pdfTools.compress, tool.sign],
  app: {
    name: "Unificador de PDF do SignatureKit",
    howTo: "Como juntar vários arquivos PDF em um só",
    totalTime: "PT1M",
  },
};

const organizePage: ToolPage = {
  path: "organizar-pdf",
  tone: "light",
  kind: "organize",
  anchor: "organizar",
  title: "Organizar e girar páginas de PDF online, grátis",
  description:
    "Gire, reordene e remova páginas de um PDF com prévia no navegador. Sem marca-d'água e sem enviar o arquivo a nenhum servidor.",
  social: "Organizar e girar PDF",
  nav: { label: pdfTools.organize.label, hint: pdfTools.organize.hint, glyph: "sliders" },
  eyebrow: "Organizador de PDF",
  heading: "Gire, reordene e remova páginas de um PDF.",
  lead: "Visualize as miniaturas de cada página, gire 90° para esquerda ou direita, troque a ordem ou exclua páginas indesejadas antes de baixar o arquivo atualizado.",
  facts: [
    { glyph: "lock", text: "O PDF não sai do seu dispositivo" },
    { glyph: "sliders", text: "Gire páginas individualmente ou todas de uma vez" },
    { glyph: "check", text: "Reordene, remova e baixe mantendo o texto selecionável" },
  ],
  stepsTitle: "Como organizar e girar um PDF",
  stepsLead: "Prévia instantânea das páginas no navegador.",
  steps: [
    {
      title: "Escolha o PDF",
      body: "Arraste o arquivo ou clique para selecionar. As miniaturas carregam localmente.",
    },
    {
      title: "Gire ou reordene",
      body: "Use os botões de cada página para girar 90° no sentido horário ou anti-horário, mover ou remover.",
    },
    {
      title: "Aplique e baixe",
      body: "Clique em Aplicar alterações para gerar o PDF reorganizado e fazer o download.",
    },
  ],
  outcomesTitle: "O que você pode ajustar",
  outcomes: [
    {
      title: "Rotação precisa",
      body: "Gire páginas digitalizadas de lado ou de cabeça para baixo em passos de 90°.",
    },
    {
      title: "Nova ordem",
      body: "Mova páginas para frente ou para trás até deixar o documento na sequência certa.",
    },
    {
      title: "Remoção seletiva",
      body: "Exclua páginas em branco ou anexos desnecessários sem recriar o documento.",
    },
    {
      title: "Sem perda de qualidade",
      body: "O conteúdo original das páginas é mantido intacto, com texto pesquisável.",
    },
  ],
  aside: localAside(
    "Gira, reordena e remove páginas de um PDF no navegador, mantendo texto e gráficos originais.",
    "Não edita o texto dentro das páginas e não altera PDFs assinados digitalmente.",
  ),
  faqLead: "Quer transformar páginas de PDF no seu sistema? A biblioteca expõe a mesma API.",
  faqLink: { label: "Ver a documentação →", href: docs.overview.href },
  faqs: [
    {
      question: "O PDF é enviado para algum servidor?",
      answer: "Não. A leitura, as miniaturas e a gravação do novo PDF acontecem no seu navegador.",
    },
    {
      question: "Posso girar só uma página do PDF?",
      answer:
        "Sim. Cada miniatura tem botões para girar 90° para a esquerda ou direita de forma independente.",
    },
    {
      question: "Posso organizar um PDF assinado digitalmente?",
      answer:
        "Não. Girar ou remover páginas altera o arquivo e invalidaria a assinatura, por isso a ferramenta não altera PDFs assinados.",
    },
    {
      question: "A qualidade do documento cai após girar?",
      answer:
        "Não. A rotação e a seleção ajustam a estrutura do PDF sem converter páginas em imagem.",
    },
  ],
  related: [pdfTools.merge, pdfTools.split, pdfTools.compress, tool.sign],
  app: {
    name: "Organizador de PDF do SignatureKit",
    howTo: "Como girar, reordenar e remover páginas de um PDF",
    totalTime: "PT1M",
  },
};

const markdownPage: ToolPage = {
  path: "pdf-para-markdown",
  tone: "light",
  kind: "markdown",
  anchor: "converter",
  title: "Converter PDF em Markdown online, grátis",
  description:
    "Extraia o texto de todas as páginas de um PDF em Markdown, com títulos, listas e parágrafos. Copie ou baixe o .md. Tudo roda no seu navegador.",
  social: "PDF para Markdown",
  nav: { label: pdfTools.markdown.label, hint: pdfTools.markdown.hint, glyph: "markdown" },
  eyebrow: "Conversor de PDF para Markdown",
  heading: "Transforme um PDF em Markdown.",
  lead: "O pdf-core lê o texto em ordem de leitura, reconhece títulos, listas e parágrafos e devolve Markdown pronto para colar em documentação, wikis ou prompts de IA.",
  facts: [
    { glyph: "lock", text: "O PDF não sai do seu dispositivo" },
    { glyph: "file", text: "Todas as páginas, em ordem de leitura" },
    { glyph: "copy", text: "Copie ou baixe o arquivo .md" },
  ],
  stepsTitle: "Como converter PDF em Markdown",
  stepsLead: "Sem cadastro e sem limite de páginas.",
  steps: [
    { title: "Escolha o PDF", body: "Arraste o arquivo ou clique para escolher." },
    {
      title: "Aguarde a extração",
      body: "O texto de cada página é extraído no navegador. As páginas são separadas por uma linha horizontal.",
    },
    {
      title: "Copie ou baixe",
      body: "Copie o Markdown com um clique ou baixe o arquivo .md com o mesmo nome do PDF.",
    },
  ],
  outcomesTitle: "O que a conversão entrega",
  outcomes: [
    { title: "Títulos", body: "Trechos em fonte maior viram títulos em Markdown." },
    { title: "Listas", body: "Itens com marcadores ou números viram listas." },
    {
      title: "Parágrafos inteiros",
      body: "Linhas quebradas no meio da frase são reunidas no mesmo parágrafo.",
    },
    {
      title: "Ordem de leitura",
      body: "Documentos em colunas são lidos coluna por coluna, não linha por linha.",
    },
  ],
  aside: localAside(
    "Extrai o texto selecionável de todas as páginas e o organiza em Markdown.",
    "Não faz OCR: PDFs escaneados, só com imagens, não têm texto para extrair. Tabelas complexas podem perder a estrutura.",
  ),
  faqLead: "Quer extrair texto de PDFs no seu sistema? A biblioteca expõe a mesma extração.",
  faqLink: { label: "Conhecer o pdf-core →", href: engine.pdfCore.href },
  faqs: [
    {
      question: "O PDF é enviado para algum servidor?",
      answer:
        "Não. A extração roda em um Web Worker no seu navegador, com o pdf-core compilado para WebAssembly.",
    },
    {
      question: "Funciona com PDF escaneado?",
      answer:
        "Não. Um PDF escaneado é uma imagem de cada página, sem texto selecionável. Nesse caso a ferramenta mostra quantas páginas ficaram sem texto.",
    },
    {
      question: "Por que usar Markdown?",
      answer:
        "Markdown preserva a estrutura do texto, como títulos e listas, em um formato simples que editores, wikis e modelos de IA leem bem.",
    },
    {
      question: "Imagens e tabelas entram no Markdown?",
      answer:
        "Imagens não. Tabelas simples saem como texto em linhas. A ferramenta foca no texto do documento.",
    },
  ],
  related: [engine.pdfCore, engine.rust, pdfTools.split, pdfTools.images],
  app: {
    name: "Conversor de PDF para Markdown do SignatureKit",
    howTo: "Como converter um PDF em Markdown",
    totalTime: "PT1M",
  },
};

const letterheadPage: ToolPage = {
  path: "papel-timbrado",
  tone: "light",
  kind: "letterhead",
  anchor: "criar",
  title: "Papel timbrado em PDF: gerador online e grátis",
  description:
    "Crie papel timbrado em PDF com nome, CNPJ, endereço, contatos, cor e logo da empresa. Escolha entre cinco modelos e baixe o PDF. Sem cadastro.",
  social: "Papel timbrado em PDF",
  nav: { label: pdfTools.letterhead.label, hint: pdfTools.letterhead.hint, glyph: "letter" },
  eyebrow: "Gerador de papel timbrado",
  heading: "Crie o papel timbrado da sua empresa em PDF.",
  lead: "Preencha os dados da empresa, escolha um modelo e uma cor, envie o logo e veja a prévia na hora. O PDF é gerado no seu navegador.",
  facts: [
    { glyph: "lock", text: "Dados e logo ficam no seu dispositivo" },
    { glyph: "letter", text: "Cinco modelos de cabeçalho e rodapé" },
    { glyph: "check", text: "Prévia ao vivo da primeira página" },
  ],
  stepsTitle: "Como criar o papel timbrado",
  stepsLead: "Leva menos de um minuto.",
  steps: [
    {
      title: "Preencha os dados",
      body: "Nome da empresa, CNPJ, endereço e os contatos que devem aparecer no timbre.",
    },
    {
      title: "Escolha o modelo e a cor",
      body: "Clássico, faixa no topo, faixa lateral, minimalista ou formal, na cor da sua marca.",
    },
    {
      title: "Envie o logo",
      body: "Um arquivo PNG ou JPEG. Ele é ajustado ao espaço do cabeçalho.",
    },
    {
      title: "Baixe o PDF",
      body: "O PDF de exemplo traz o timbre em todas as páginas, com numeração.",
    },
  ],
  outcomesTitle: "O que vai no timbre",
  outcomes: [
    { title: "Identificação", body: "Nome da empresa e CNPJ em todas as páginas." },
    { title: "Contatos", body: "Endereço, telefone, e-mail e site." },
    { title: "Marca", body: "Logo, cor principal e um slogan opcional." },
    { title: "Numeração", body: "Página atual e total de páginas em cada folha." },
  ],
  aside: {
    title: "Do modelo ao seu sistema",
    lead: "O timbre desta página é composto pelas mesmas funções públicas da biblioteca SignatureKit. No seu sistema, você gera propostas, contratos e relatórios com o mesmo cabeçalho e rodapé.",
    link: { label: "Ver a composição de PDF →", href: engine.compose.href },
    items: [
      {
        title: "O que esta ferramenta faz",
        body: "Gera um PDF de exemplo com o timbre aplicado, pronto para conferir e baixar.",
        current: true,
      },
      {
        title: "O que ela não faz",
        body: "Não aplica o timbre em um PDF que você já tem e não gera arquivo do Word.",
        current: false,
      },
      {
        title: "CNPJ validado",
        body: "O CNPJ precisa ter dígitos verificadores corretos, inclusive no novo formato alfanumérico.",
        current: false,
      },
    ],
  },
  faqLead: "Quer gerar documentos com timbre no seu sistema? A biblioteca compõe o PDF.",
  faqLink: { label: "Ver a composição de PDF →", href: engine.compose.href },
  faqs: [
    {
      question: "Os dados da empresa são enviados para algum servidor?",
      answer: "Não. O PDF é composto no seu navegador. Nada do que você digita sai do dispositivo.",
    },
    {
      question: "Posso usar o PDF gerado como modelo no Word?",
      answer:
        "O resultado é um PDF. Para escrever sobre ele, use um editor de PDF ou gere os documentos pela biblioteca, que aplica o timbre automaticamente.",
    },
    {
      question: "Que formato de logo devo usar?",
      answer: "PNG ou JPEG. PNG com fundo transparente fica melhor nos modelos com faixa colorida.",
    },
    {
      question: "Por que o CNPJ é recusado?",
      answer:
        "A ferramenta confere os dígitos verificadores. Digite o CNPJ completo no formato 00.000.000/0000-00.",
    },
  ],
  related: [engine.compose, pdfTools.badge, tool.sign, pdfTools.compress],
  app: {
    name: "Gerador de papel timbrado do SignatureKit",
    howTo: "Como criar papel timbrado em PDF",
    totalTime: "PT2M",
  },
};

const badgePage: ToolPage = {
  path: "selo-de-assinatura",
  tone: "light",
  kind: "badge",
  anchor: "selo",
  title: "Selo de assinatura digital: prévia e personalização",
  description:
    "Veja como fica o selo visual da assinatura digital no PDF: formato, cores, logo, signatário e data. Prévia visual, sem assinatura e sem certificado.",
  social: "Selo de assinatura",
  nav: { label: pdfTools.badge.label, hint: pdfTools.badge.hint, glyph: "stamp" },
  eyebrow: "Prévia do selo de assinatura",
  heading: "Veja como o selo da assinatura aparece no PDF.",
  lead: "O selo é a parte visível de uma assinatura digital: signatário, documento, data e onde verificar. Ajuste o formato, as cores e o logo e veja a prévia visual, sem assinatura, em uma página de exemplo.",
  facts: [
    { glyph: "lock", text: "Prévia visual, sem assinatura e sem certificado" },
    { glyph: "stamp", text: "Formato completo ou compacto" },
    { glyph: "check", text: "Cores e logo da sua marca" },
  ],
  stepsTitle: "Como personalizar o selo",
  stepsLead: "A prévia muda a cada ajuste.",
  steps: [
    {
      title: "Escolha o formato",
      body: "O completo traz todas as linhas. O compacto cabe em espaços menores, como rodapés.",
    },
    {
      title: "Preencha os dados",
      body: "Nome do signatário, CPF ou CNPJ, autoridade certificadora e data. O CPF aparece mascarado.",
    },
    { title: "Ajuste cores e logo", body: "Use a cor de destaque e o logo da sua marca." },
    {
      title: "Assine de verdade",
      body: "Para aplicar o selo com uma assinatura digital, use a página de assinatura com o seu certificado A1.",
    },
  ],
  outcomesTitle: "O que o selo mostra",
  outcomes: [
    { title: "Signatário", body: "Nome do titular do certificado, em destaque." },
    {
      title: "Documento",
      body: "CPF mascarado ou CNPJ completo, e a organização quando houver.",
    },
    {
      title: "Data e emissor",
      body: "Quando foi assinado e qual autoridade emitiu o certificado.",
    },
    {
      title: "Onde verificar",
      body: "A base legal e o link para o Validar do ITI, o verificador oficial.",
    },
  ],
  aside: {
    title: "Selo não é assinatura",
    lead: "O selo é só a aparência. O que dá validade jurídica é a assinatura digital embutida no PDF com um certificado ICP-Brasil. Esta página mostra uma prévia visual, sem assinatura.",
    link: { label: "Assinar um PDF com certificado A1 →", href: tool.sign.href },
    items: [
      {
        title: "O que esta ferramenta faz",
        body: "Desenha o selo em uma página de exemplo para você conferir layout, cores e logo.",
        current: true,
      },
      {
        title: "O que ela não faz",
        body: "Não assina o PDF, não usa certificado e não gera um documento com validade jurídica.",
        current: false,
      },
      {
        title: "Na assinatura real",
        body: "Os dados do selo vêm do certificado A1 usado para assinar, e a data vem do momento da assinatura.",
        current: false,
      },
    ],
  },
  faqLead: "Quer assinar PDFs com selo no seu sistema? A biblioteca desenha o selo ao assinar.",
  faqLink: { label: "Ver a documentação →", href: docs.overview.href },
  faqs: [
    {
      question: "O PDF de prévia tem assinatura digital?",
      answer:
        "Não. É uma prévia visual, sem assinatura e sem certificado. Para assinar, use a página de assinatura com o seu certificado A1.",
    },
    {
      question: "Por que o CPF aparece mascarado?",
      answer:
        "Para proteger o signatário, o selo mostra só os dígitos do meio do CPF. O CNPJ, que é público, aparece completo.",
    },
    {
      question: "Posso pôr o logo da empresa no selo?",
      answer: "Sim. Use um PNG ou JPEG de até 256 KB.",
    },
    {
      question: "Qual formato escolher?",
      answer:
        "O completo, de 220 por 70 pontos, para assinaturas em destaque. O compacto, de 155 por 48 pontos, para rodapés e campos pequenos.",
    },
  ],
  related: [tool.sign, tool.verify, pdfTools.letterhead, blog.niveis],
  app: {
    name: "Prévia de selo de assinatura do SignatureKit",
    howTo: "Como personalizar o selo visual de uma assinatura digital",
    totalTime: "PT1M",
  },
};

const imagesPage: ToolPage = {
  path: "pdf-para-jpg",
  tone: "light",
  kind: "jpg",
  anchor: "converter",
  title: "Converter PDF em JPG online, grátis e sem upload",
  description:
    "Transforme as páginas de um PDF em imagens JPG ou PNG, na resolução que você escolher. A conversão acontece no navegador, sem enviar o arquivo.",
  social: "PDF para JPG",
  nav: { label: pdfTools.images.label, hint: pdfTools.images.hint, glyph: "image" },
  eyebrow: "Conversor de PDF para imagem",
  heading: "Converta as páginas de um PDF em imagens.",
  lead: "Escolha o formato, a resolução e as páginas. Cada página vira uma imagem JPG ou PNG que você baixa separadamente.",
  facts: [
    { glyph: "lock", text: "O PDF não sai do seu dispositivo" },
    { glyph: "image", text: "JPG ou PNG, de 72 a 300 DPI" },
    { glyph: "check", text: "Todas as páginas ou só as que você escolher" },
  ],
  stepsTitle: "Como converter PDF em JPG",
  stepsLead: "Sem cadastro e sem marca-d'água.",
  steps: [
    { title: "Escolha o PDF", body: "Arraste o arquivo ou clique para escolher." },
    {
      title: "Defina formato e resolução",
      body: "JPG para arquivos menores, PNG para texto nítido. 150 DPI serve para a tela, 300 DPI para impressão.",
    },
    {
      title: "Escolha as páginas",
      body: "Deixe em branco para converter todas ou informe intervalos, como 1-3, 5.",
    },
    { title: "Baixe as imagens", body: "Cada página tem o seu botão de download." },
  ],
  outcomesTitle: "O que a conversão entrega",
  outcomes: [
    { title: "Uma imagem por página", body: "Com o nome do PDF e o número da página." },
    {
      title: "Resolução escolhida",
      body: "As dimensões em pixels aparecem ao lado de cada imagem.",
    },
    { title: "Fundo branco", body: "Páginas sem fundo ganham fundo branco no JPG." },
    { title: "Qualidade ajustável", body: "Controle a compressão do JPG antes de converter." },
  ],
  aside: localAside(
    "Desenha cada página com o motor do SignatureKit e salva como imagem.",
    "Não compacta as imagens em um .zip: cada página é baixada separadamente.",
  ),
  faqLead: "Precisa renderizar páginas de PDF no seu sistema? A biblioteca faz o mesmo.",
  faqLink: { label: "Conhecer o pdf-core →", href: engine.pdfCore.href },
  faqs: [
    {
      question: "O PDF é enviado para algum servidor?",
      answer: "Não. As páginas são desenhadas no seu navegador e as imagens nunca saem dele.",
    },
    {
      question: "JPG ou PNG?",
      answer:
        "JPG gera arquivos menores e serve bem para fotos e páginas digitalizadas. PNG mantém texto e linhas nítidos, com arquivos maiores.",
    },
    {
      question: "Qual resolução devo usar?",
      answer:
        "150 DPI para ver na tela e compartilhar. 300 DPI para imprimir. Resoluções altas geram imagens grandes em páginas grandes.",
    },
    {
      question: "Dá para baixar tudo em um .zip?",
      answer: "Ainda não. Cada imagem tem o seu próprio botão de download.",
    },
  ],
  related: [pdfTools.compress, pdfTools.split, pdfTools.markdown, engine.pdfCore],
  app: {
    name: "Conversor de PDF para JPG do SignatureKit",
    howTo: "Como converter as páginas de um PDF em imagens JPG",
    totalTime: "PT1M",
  },
};

export const toolPages: ReadonlyArray<ToolPage> = [
  signFreePage,
  batchPage,
  rubricPage,
  verifyPage,
  certificatePage,
  compressPage,
  splitPage,
  mergePage,
  organizePage,
  markdownPage,
  letterheadPage,
  badgePage,
  imagesPage,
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

const factList = <Msg>(h: Html.H<Msg>, page: ToolPage, light: boolean): View.Input<Msg> =>
  h.ul.attr("class", cx(landing.signFacts, light && pages.factsLight)).children(
    page.facts.map((fact) =>
      h.li
        .key(fact.text)
        .attr("class", cx(landing.signFact))
        .children(
          h.span
            .attr("class", cx(landing.signFactIcon, light && pages.factIconLight))
            .children(icon(h, fact.glyph)),
          fact.text,
        ),
    ),
  );

const stepItems = <Msg>(h: Html.H<Msg>, page: ToolPage) =>
  page.steps.map((step, index) =>
    h.li
      .key(step.title)
      .attr("class", cx(landing.railItem))
      .children(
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
  h.h3.attr("class", cx(landing.railHeading, "reveal-scroll")).children(page.outcomesTitle),
  h.ul.attr("class", cx(landing.rail, landing.railPlain, "reveal-scroll")).children(
    page.outcomes.map((item) =>
      h.li
        .key(item.title)
        .attr("class", cx(landing.railItem, landing.railItemPlain))
        .children(
          h.div.children(
            h.h4.attr("class", cx(landing.cellTitle)).children(item.title),
            h.p.attr("class", cx(landing.cellBody)).children(item.body),
          ),
        ),
    ),
  ),
];

const stepsRail = <Msg>(h: Html.H<Msg>, page: ToolPage): View.Input<Msg> =>
  h.section
    .attr("class", cx(landing.section))
    .children(
      h.div
        .attr("class", cx(landing.head, "reveal-scroll"))
        .children(
          h.h2.attr("class", cx(landing.sectionTitle)).children(page.stepsTitle),
          h.p.attr("class", cx(landing.lead)).children(page.stepsLead),
        ),
      h.ol
        .attr(
          "class",
          cx(landing.rail, page.steps.length === 3 && landing.railThree, "reveal-scroll"),
        )
        .children(...stepItems(h, page)),
      ...outcomeRail(h, page),
    );

const stepsPath = <Msg>(h: Html.H<Msg>, page: ToolPage): View.Input<Msg> =>
  h.section.attr("class", cx(landing.section, landing.split)).children(
    h.div
      .attr("class", cx(landing.head, pages.sticky, "reveal-scroll"))
      .children(
        h.h2.attr("class", cx(landing.sectionTitle)).children(page.stepsTitle),
        h.p.attr("class", cx(landing.lead)).children(page.stepsLead),
      ),
    h.ol.attr("class", cx(pages.path, "reveal-scroll")).children(
      page.steps.map((step, index) =>
        h.li
          .key(step.title)
          .attr("class", cx(pages.pathItem))
          .children(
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

const outcomeGrid = <Msg>(h: Html.H<Msg>, page: ToolPage, mono: boolean): View.Input<Msg> =>
  h.section.attr("class", cx(landing.section, pages.tight)).children(
    h.div
      .attr("class", cx(landing.head, "reveal-scroll"))
      .children(h.h2.attr("class", cx(landing.sectionTitle)).children(page.outcomesTitle)),
    h.ul.attr("class", cx(pages.tiles, "reveal-scroll")).children(
      page.outcomes.map((item) =>
        h.li
          .key(item.title)
          .attr("class", cx(pages.tile))
          .children(
            h.h3.attr("class", cx(landing.cellTitle, mono && pages.tileMono)).children(item.title),
            h.p.attr("class", cx(landing.cellBody)).children(item.body),
          ),
      ),
    ),
  );

const asideLevels = <Msg>(h: Html.H<Msg>, page: ToolPage): View.Input<Msg> =>
  h.section.attr("class", cx(landing.section, landing.split)).children(
    h.div.attr("class", cx(landing.head, "reveal-scroll")).children(
      h.h2.attr("class", cx(landing.sectionTitle)).children(page.aside.title),
      h.p.attr("class", cx(landing.lead)).children(page.aside.lead),
      h.a
        .attr("class", cx(landing.textLink))
        .attr("href", page.aside.link.href)
        .attr("target", external(page.aside.link.href) ? "_blank" : undefined)
        .attr("rel", external(page.aside.link.href) ? "noopener" : undefined)
        .children(page.aside.link.label),
    ),
    h.ol.attr("class", cx(landing.levels, "reveal-scroll")).children(
      page.aside.items.map((item) =>
        h.li
          .key(item.title)
          .attr("class", cx(landing.level, item.current && landing.levelCurrent))
          .children(
            h.strong.attr("class", cx(landing.levelHead)).children(item.title),
            h.p.attr("class", cx(landing.cellBody)).children(item.body),
          ),
      ),
    ),
  );

const asideLedger = <Msg>(h: Html.H<Msg>, page: ToolPage): View.Input<Msg> =>
  h.section.attr("class", cx(landing.section)).children(
    h.div.attr("class", cx(pages.ledger, "reveal-scroll")).children(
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
          h.li
            .key(item.title)
            .attr("class", cx(pages.ledgerRow))
            .children(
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
        h
          .el("div")
          .attr(
            "style",
            `display: grid; grid-template-rows: ${isOpen ? "1fr" : "0fr"}; transition: grid-template-rows 200ms ease-out; overflow: hidden`,
          )
          .children(
            h
              .el("div")
              .attr("style", "min-height: 0px; overflow: hidden")
              .attr("inert", isOpen ? undefined : "")
              .attr("aria-hidden", isOpen ? undefined : "true")
              .children(panel),
          ),
      ),
    );
  });

const faqSplit = <Msg>(h: Html.H<Msg>, page: ToolPage, faq: Faq<Msg>): View.Input<Msg> =>
  h.section
    .attr("class", cx(landing.section, landing.split))
    .children(
      h.div
        .attr("class", cx(landing.head, "reveal-scroll"))
        .children(
          h.h2.attr("class", cx(landing.sectionTitle)).children("Perguntas frequentes"),
          h.p.attr("class", cx(landing.lead)).children(page.faqLead),
          h.a
            .attr("class", cx(landing.textLink))
            .attr("href", page.faqLink.href)
            .children(page.faqLink.label),
        ),
      h.div.children(...faqItems(h, page, faq)),
    );

const faqColumn = <Msg>(h: Html.H<Msg>, page: ToolPage, faq: Faq<Msg>): View.Input<Msg> =>
  h.section
    .attr("class", cx(landing.section, pages.narrow))
    .children(
      h.div
        .attr("class", cx(landing.head, pages.centered, "reveal-scroll"))
        .children(
          h.h2.attr("class", cx(landing.sectionTitle)).children("Perguntas frequentes"),
          h.p.attr("class", cx(landing.lead)).children(page.faqLead),
          h.a
            .attr("class", cx(landing.textLink))
            .attr("href", page.faqLink.href)
            .children(page.faqLink.label),
        ),
      h.div.children(...faqItems(h, page, faq)),
    );

const relatedKind = (href: string) =>
  href.startsWith("/blog/") ? "Artigo" : href.startsWith("/docs/") ? "Documentação" : "Ferramenta";

export const relatedSection = <Msg>(
  h: Html.H<Msg>,
  links: ReadonlyArray<ToolPageLink>,
): View.Input<Msg> =>
  h.section.attr("class", cx(landing.section)).children(
    h.div
      .attr("class", cx(landing.head, "reveal-scroll"))
      .children(h.h2.attr("class", cx(landing.sectionTitle)).children("Continue por aqui")),
    h.ul.attr("class", cx(landing.related, "reveal-scroll")).children(
      links.map((link) =>
        h.li.key(link.href).children(
          h.a
            .attr("class", cx(landing.relatedCard))
            .attr("href", link.href)
            .attr("target", external(link.href) ? "_blank" : undefined)
            .attr("rel", external(link.href) ? "noopener" : undefined)
            .children(
              h.span
                .attr("class", cx(landing.relatedKind))
                .children(link.kind ?? relatedKind(link.href)),
              h.strong.attr("class", cx(landing.relatedTitle)).children(link.label),
              h.span.attr("class", cx(landing.cellBody)).children(link.hint),
              h.span
                .attr("class", cx(landing.relatedArrow))
                .attr("aria-hidden", "true")
                .children("→"),
            ),
        ),
      ),
    ),
  );

const pageStrip = <Msg>(h: Html.H<Msg>): View.Input<Msg> =>
  h
    .el("svg")
    .attr("viewBox", "0 0 520 150")
    .attr("aria-hidden", "true")
    .attr("class", cx(pages.strip))
    .children(
      [0, 1, 2, 3, 4].flatMap((index) => {
        const x = 6 + index * 104;
        const last = index === 4;
        return [
          h
            .el("rect")
            .key(`sheet-${index}`)
            .attr("x", String(x))
            .attr("y", "6")
            .attr("width", "92")
            .attr("height", "130")
            .attr("rx", "6")
            .attr("class", cx(pages.stripSheet)),
          ...[0, 1, 2, 3].map((line) =>
            h
              .el("path")
              .key(`text-${index}-${line}`)
              .attr("d", `M${x + 12} ${28 + line * 14}h${line === 3 ? 40 : 68}`)
              .attr("class", cx(pages.stripText)),
          ),
          last
            ? h
                .el("rect")
                .key("stamp")
                .attr("x", String(x + 12))
                .attr("y", "92")
                .attr("width", "68")
                .attr("height", "30")
                .attr("rx", "4")
                .attr("class", cx(pages.stripStamp))
            : h
                .el("path")
                .key(`rubric-${index}`)
                .attr("d", `M${x + 54} 118c5 0 6-12 10-12s-2 14 3 14 4-9 8-9-1 6 3 6`)
                .attr("class", cx(pages.stripRubric)),
        ];
      }),
    );

export const toolLanding = <Msg>(
  h: Html.H<Msg>,
  page: ToolPage,
  widget: View.Input<Msg>,
  faq: Faq<Msg>,
): ReadonlyArray<View.Input<Msg>> => {
  const copy = (light: boolean, ...extra: ReadonlyArray<StyleArg | string>) =>
    h.div
      .attr("class", cx(landing.signCopy, ...extra))
      .attr("data-enter", "")
      .children(
        h.p
          .attr("class", cx(landing.signEyebrow, light && pages.eyebrowLight))
          .children(page.eyebrow),
        h.h1.attr("class", cx(landing.signTitle, light && pages.titleLight)).children(page.heading),
        h.p.attr("class", cx(landing.signLead, light && pages.leadLight)).children(page.lead),
      );
  if (page.kind !== "signer" && page.kind !== "certificate")
    return [
      h.section
        .attr("class", cx(pages.lightHero))
        .attr("id", page.anchor)
        .children(
          h.div
            .attr("class", cx(pages.lightHead))
            .children(copy(true), h.div.attr("data-enter", "").children(factList(h, page, true))),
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
      h.section
        .attr("class", cx(landing.signHero, pages.centerHero))
        .attr("id", page.anchor)
        .children(
          h.div.attr("class", cx(pages.centerInner)).children(
            copy(false, pages.centered, pages.centerCopy),
            h.div.attr("class", cx(pages.wide)).attr("data-enter-card", "").children(widget),
            h.div
              .attr("class", cx(pages.factRow))
              .attr("data-enter", "")
              .children(factList(h, page, false)),
          ),
        ),
      stepsRail(h, page),
      asideLevels(h, page),
      faqSplit(h, page, faq),
      relatedSection(h, page.related),
    ];
  if (page.preset === "rubrica")
    return [
      h.section
        .attr("class", cx(pages.lightHero))
        .attr("id", page.anchor)
        .children(
          h.div.attr("class", cx(pages.lightHead)).children(
            copy(true),
            h.div
              .attr("class", cx(pages.stripWrap))
              .attr("data-enter", "")
              .children(pageStrip(h), factList(h, page, true)),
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
          h.div
            .attr("class", cx(landing.signCopy))
            .attr("data-enter", "")
            .children(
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
