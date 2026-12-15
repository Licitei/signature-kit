import type { PresetEntry } from "./preset-catalog.js";
import { artCopy, presetCopy } from "./preset-catalog.js";
import { formatCnpj } from "./cnpj.js";
import { Schema } from "effect";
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
import { ArtDesign, LetterheadDesign } from "./contracts/letterheads.js";
import type { Brand, BrandLogo } from "./contracts/letterheads.js";
export {
  ArtDesign,
  Brand,
  BrandColors,
  BrandContact,
  BrandLogo,
  BrandPhoto,
  BrandTypography,
  ClassicDesign,
  Cnpj,
  CustomImageLetterhead,
  LetterheadDesign,
  PhotoDesign,
} from "./contracts/letterheads.js";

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

export const brandHeading = (brand: Brand): string =>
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

export const fitLogo = (logo: BrandLogo, widthAtOne: number, heightAtOne: number) => {
  const scale = logo.scale ?? 1;
  const boxWidth = Math.min(widthAtOne * scale, logo.maxWidth ?? Infinity);
  const boxHeight = Math.min(heightAtOne * scale, logo.maxHeight ?? Infinity);
  const size = logoSize(logo);
  if (size === undefined) return { width: boxWidth, height: boxHeight };
  const width = Math.min(boxWidth, (boxHeight * size.width) / size.height);
  return { width, height: (width * size.height) / size.width };
};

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
