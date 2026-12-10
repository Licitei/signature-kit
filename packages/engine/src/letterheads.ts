import { Schema } from "effect";
import { Hex } from "effect/encoding";
import type { Theme } from "./compose.js";
import { PhotoAdjustments, PhotoFocus, PhotoSource } from "./composition/schemas.js";
import { FontFamily } from "./fonts.js";

const HexColor = Schema.String.check(Schema.isPattern(/^#[a-fA-F0-9]{6}$/));
const cnpjValue = (character: string) => character.charCodeAt(0) - 48;
const cnpjDigit = (characters: readonly string[]) => {
  const total = characters.reduce(
    (sum, character, index) =>
      sum + cnpjValue(character) * (((characters.length - 1 - index) % 8) + 2),
    0,
  );
  const remainder = total % 11;
  return remainder < 2 ? 0 : 11 - remainder;
};
export const Cnpj = Schema.String.check(
  Schema.isPattern(/^[\dA-Z]{2}\.[\dA-Z]{3}\.[\dA-Z]{3}\/[\dA-Z]{4}-\d{2}$/),
  Schema.makeFilter((value: string) => {
    const characters = value.replace(/[./-]/g, "").split("");
    if (characters.every((character) => character === characters[0]))
      return "A CNPJ cannot repeat a single character";
    const base = characters.slice(0, 12);
    const first = cnpjDigit(base);
    const second = cnpjDigit([...base, String(first)]);
    return characters[12] === String(first) && characters[13] === String(second)
      ? true
      : "The CNPJ check digits do not match";
  }),
);
const Pixels = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 20000 }));
export const BrandLogo = Schema.Struct({
  bytes: Schema.Uint8Array,
  width: Pixels,
  height: Pixels,
});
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

const WHITE = "#ffffff";
const BLACK = "#000000";
const channels = (hex: string) =>
  [1, 3, 5].map((index) => Number.parseInt(hex.slice(index, index + 2), 16));
const linear = (value: number) => {
  const unit = value / 255;
  return unit <= 0.04045 ? unit / 12.92 : ((unit + 0.055) / 1.055) ** 2.4;
};
export const relativeLuminance = (hex: string) => {
  const [red = 0, green = 0, blue = 0] = channels(hex).map(linear);
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
};
export const contrastRatio = (first: string, second: string) => {
  const [light, dark] = [relativeLuminance(first), relativeLuminance(second)].sort(
    (left, right) => right - left,
  );
  return ((light ?? 0) + 0.05) / ((dark ?? 0) + 0.05);
};
export const mixColor = (from: string, to: string, amount: number) => {
  const target = channels(to);
  return `#${Hex.encode(
    Uint8Array.from(channels(from), (value, index) =>
      Math.round(value + ((target[index] ?? value) - value) * amount),
    ),
  )}`;
};
const legible = (color: string, background: string, minimum: number) => {
  const toward = relativeLuminance(background) > 0.18 ? BLACK : WHITE;
  const step = Array.from({ length: 21 }, (_, index) => index / 20).find(
    (amount) => contrastRatio(mixColor(color, toward, amount), background) >= minimum,
  );
  return mixColor(color, toward, step ?? 1);
};
export const textOn = (background: string, ink: string) => {
  const strong = [WHITE, ink, BLACK].find((color) => contrastRatio(color, background) >= 4.5);
  const chosen =
    strong ??
    (contrastRatio(WHITE, background) >= contrastRatio(BLACK, background) ? WHITE : BLACK);
  const soft = [0.3, 0.25, 0.2, 0.15, 0.1, 0.05, 0]
    .map((amount) => mixColor(chosen, background, amount))
    .find((color) => contrastRatio(color, background) >= 4.5);
  return { strong: chosen, soft: soft ?? chosen };
};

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
  brand.cnpj === undefined ? brand.name : `${brand.name}  ·  CNPJ ${brand.cnpj}`;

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

export const fitLogo = (logo: BrandLogo, maxWidth: number, maxHeight: number) => {
  const width = Math.min(maxWidth, (maxHeight * logo.width) / logo.height);
  return { width, height: (width * logo.height) / logo.width };
};
