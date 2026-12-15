import type { PresetEntry } from "./preset-catalog.js";
import { artCopy, presetCopy } from "./preset-catalog.js";
import { cnpjIssue, formatCnpj, formattedCnpj, tryCnpj } from "./cnpj.js";
import { Schema, SchemaTransformation } from "effect";
export { formatCnpj, tryCnpj } from "./cnpj.js";
import { BLACK, WHITE, legible, mixColor } from "./composition/colors.js";
export {
  contrastRatio,
  meetsWcagAA,
  mixColor,
  relativeLuminance,
  textOn,
} from "./composition/colors.js";
import type { Theme } from "./compose.js";
import { readImageDimensions } from "./composition/images.js";
import { PhotoAdjustments, PhotoFocus, PhotoSource } from "./composition/schemas.js";
import { FontFamily } from "./fonts.js";

const HexColor = Schema.String.check(Schema.isPattern(/^#[a-fA-F0-9]{6}$/));
const FormattedCnpj = Schema.String.check(
  Schema.isPattern(formattedCnpj),
  Schema.makeFilter((value: string) => cnpjIssue(value) ?? true),
);
export const Cnpj = Schema.String.pipe(
  Schema.decodeTo(
    FormattedCnpj,
    SchemaTransformation.transform({
      decode: (value: string) => tryCnpj(value) ?? value,
      encode: (value: string) => value,
    }),
  ),
);
const Pixels = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 20000 }));
const LogoBox = Schema.Finite.check(Schema.isGreaterThan(0));
export const BrandLogo = Schema.Struct({
  bytes: Schema.Uint8Array,
  width: Schema.optional(Pixels),
  height: Schema.optional(Pixels),
  maxWidth: Schema.optional(LogoBox),
  maxHeight: Schema.optional(LogoBox),
  scale: Schema.optional(Schema.Finite.check(Schema.isBetween({ minimum: 0.1, maximum: 1 }))),
}).check(
  Schema.makeFilter(
    (logo) =>
      (logo.width !== undefined && logo.height !== undefined) ||
      readImageDimensions(logo.bytes) !== undefined ||
      "Logos need width and height or PNG, JPEG or WebP bytes with a readable header",
  ),
);
export type BrandLogo = typeof BrandLogo.Type;
export const BrandContact = Schema.Struct({
  phone: Schema.optional(Schema.NonEmptyString),
  email: Schema.optional(Schema.NonEmptyString),
  site: Schema.optional(Schema.NonEmptyString),
});
export const BrandColors = Schema.Struct({
  primary: Schema.optional(HexColor),
  secondary: Schema.optional(HexColor),
  neutral: Schema.optional(HexColor),
});
export const BrandTypography = Schema.Struct({
  heading: Schema.optional(FontFamily),
  body: Schema.optional(FontFamily),
});
export const BrandPhoto = Schema.Struct({
  source: PhotoSource,
  focus: Schema.optional(PhotoFocus),
  adjustments: Schema.optional(PhotoAdjustments),
  credit: Schema.optional(Schema.NonEmptyString),
});
export type BrandPhoto = typeof BrandPhoto.Type;
export const Brand = Schema.Struct({
  name: Schema.NonEmptyString,
  displayName: Schema.optional(Schema.NonEmptyString),
  cnpj: Schema.optional(Cnpj),
  address: Schema.optional(Schema.NonEmptyString),
  contact: Schema.optional(BrandContact),
  logo: Schema.optional(BrandLogo),
  photo: Schema.optional(BrandPhoto),
  colors: Schema.optional(BrandColors),
  typography: Schema.optional(BrandTypography),
  tagline: Schema.optional(Schema.NonEmptyString),
});
export type Brand = typeof Brand.Type;
export const defaultBrandColors = { primary: "#2f4f5f", neutral: "#5d6970" };

export const brandPrimary = (brand: Brand) => brand.colors?.primary ?? defaultBrandColors.primary;
export const brandSecondary = (brand: Brand, fallback: number) =>
  brand.colors?.secondary ?? mixColor(brandPrimary(brand), BLACK, fallback);
export const brandTint = (brand: Brand, amount: number) =>
  mixColor(brandPrimary(brand), WHITE, amount);

export const brandTheme = (brand: Brand): Theme => {
  const neutral = brand.colors?.neutral ?? defaultBrandColors.neutral;
  const primary = brandPrimary(brand);
  const body = brand.typography?.body;
  return {
    accent: legible(primary, WHITE, 4.5),
    ink: legible(mixColor(neutral, BLACK, 0.74), WHITE, 12),
    line: mixColor(neutral, WHITE, 0.76),
    muted: legible(neutral, WHITE, 4.5),
    paper: mixColor(neutral, WHITE, 0.95),
    tint: mixColor(primary, WHITE, 0.9),
    white: WHITE,
    ...(body === undefined ? {} : { fontFamily: body }),
  };
};

export const brandHeading = (brand: Brand): FontFamily =>
  brand.typography?.heading ?? brand.typography?.body ?? "Plex Sans";

export type ContactLink = { readonly label: string; readonly href: string };

export const contactLinks = (brand: Brand): ReadonlyArray<ContactLink> => {
  const { phone, email, site } = brand.contact ?? {};
  const dial = phone?.replace(/[^\d+]/g, "");
  return [
    ...(phone === undefined || dial === undefined || dial.replace("+", "").length < 3
      ? []
      : [{ label: phone, href: `tel:${dial}` }]),
    ...(email === undefined ? [] : [{ label: email, href: `mailto:${email}` }]),
    ...(site === undefined
      ? []
      : [
          {
            label: site.replace(/^https?:\/\//, "").replace(/\/$/, ""),
            href: /^https?:\/\//.test(site) ? site : `https://${site}`,
          },
        ]),
  ];
};

export const legalLine = (brand: Brand) =>
  brand.cnpj === undefined ? brand.name : `${brand.name}  ·  CNPJ ${formatCnpj(brand.cnpj)}`;

const graphemes = new Intl.Segmenter("pt-BR", { granularity: "grapheme" });
const leading = (text: string) =>
  graphemes.segment(text)[Symbol.iterator]().next().value?.segment ?? "";
const SUFFIXES = new Set(["LTDA", "SA", "S/A", "ME", "EPP", "EIRELI", "MEI", "SS", "CIA"]);
const PARTICLES = new Set(["DE", "DA", "DO", "DAS", "DOS", "E", "&"]);
export const initials = (name: string) => {
  const words = name
    .toLocaleUpperCase("pt-BR")
    .split(/\s+/)
    .map((word) => word.replace(/[^\p{L}\p{M}\p{N}&/]/gu, ""))
    .filter((word) => word.length > 0 && !SUFFIXES.has(word.replace(/\./g, "")));
  const significant = words.filter((word) => !PARTICLES.has(word));
  const source = significant.length > 0 ? significant : words;
  const letters = source.slice(0, 2).map(leading);
  return letters.join("") || leading(name.trim()).toLocaleUpperCase("pt-BR");
};

const logoSize = (logo: BrandLogo) =>
  logo.width !== undefined && logo.height !== undefined
    ? { width: logo.width, height: logo.height }
    : readImageDimensions(logo.bytes);

export const fitLogo = (logo: BrandLogo, maxWidth: number, maxHeight: number) => {
  const scale = logo.scale ?? 1;
  const boxWidth = Math.min(maxWidth * scale, logo.maxWidth ?? maxWidth);
  const boxHeight = Math.min(maxHeight * scale, logo.maxHeight ?? maxHeight);
  const size = logoSize(logo);
  if (size === undefined) return { width: boxWidth, height: boxHeight };
  const width = Math.min(boxWidth, (boxHeight * size.width) / size.height);
  return { width, height: (width * size.height) / size.width };
};

export const ArtDesign = Schema.Literals([
  "chapada",
  "horizon",
  "scanline",
  "stipple",
  "bitmap",
  "riso",
  "ascii",
]);
export type ArtDesign = typeof ArtDesign.Type;

export const PhotoDesign = Schema.Literals(["chapada", "bitmap"]);
export type PhotoDesign = typeof PhotoDesign.Type;

export const ClassicDesign = Schema.Literals([
  "classic",
  "topBand",
  "sideStripe",
  "minimal",
  "formal",
  "editorial",
  "ledger",
  "corner",
  "institutional",
  "photo",
]);

export const LetterheadDesign = Schema.Literals([...ClassicDesign.literals, ...ArtDesign.literals]);
export type LetterheadDesign = typeof LetterheadDesign.Type;

const margin = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0));
export const CustomImageLetterhead = Schema.Struct({
  design: Schema.Literal("customImage"),
  image: Schema.Uint8Array,
  safeMargins: Schema.optional(Schema.Tuple([margin, margin, margin, margin])),
  brand: Schema.optional(Brand),
});
export type CustomImageLetterhead = typeof CustomImageLetterhead.Type;

const letterheadCopy = {
  ...artCopy,
  classic: presetCopy(
    "Clássico",
    "Classic",
    "Marca e nome acima de um filete.",
    "Logo and name above a fine rule.",
  ),
  topBand: presetCopy(
    "Faixa no topo",
    "Top band",
    "Faixa colorida no topo da página.",
    "A colored band across the top of the page.",
  ),
  sideStripe: presetCopy(
    "Faixa lateral",
    "Side stripe",
    "Duas faixas na margem esquerda.",
    "Twin stripes along the left margin.",
  ),
  minimal: presetCopy(
    "Minimalista",
    "Minimal",
    "Cabeçalho discreto com contatos.",
    "A compact header with contact details.",
  ),
  formal: presetCopy(
    "Formal",
    "Formal",
    "Título centralizado e marca-d’água.",
    "A centered title and watermark.",
  ),
  editorial: presetCopy(
    "Editorial",
    "Editorial",
    "Título grande com contatos à direita.",
    "A large title with contacts on the right.",
  ),
  ledger: presetCopy(
    "Grade",
    "Ledger",
    "Dados da empresa separados por linhas.",
    "Company details arranged in a ruled grid.",
  ),
  corner: presetCopy(
    "Canto",
    "Corner",
    "Grade decorativa no canto superior.",
    "A decorative grid in the top corner.",
  ),
  institutional: presetCopy(
    "Institucional",
    "Institutional",
    "Identificação com filete vertical.",
    "Company name beside a vertical rule.",
  ),
  photo: presetCopy(
    "Fotografia",
    "Photography",
    "Faixa fotográfica acima da marca.",
    "A photo banner above the logo.",
  ),
};

export const LETTERHEAD_CATALOG: ReadonlyArray<PresetEntry<LetterheadDesign>> =
  LetterheadDesign.literals.map((id) => ({
    id,
    group: Schema.is(ArtDesign)(id) ? "art" : "classic",
    ...letterheadCopy[id],
  }));
