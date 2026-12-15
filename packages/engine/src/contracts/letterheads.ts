import { Schema, SchemaTransformation } from "effect";
import { cnpjIssue, formattedCnpj, tryCnpj } from "../cnpj.js";
import { DedicatedBytes } from "../composition/config.js";
import { readImageDimensions } from "../composition/images.js";
import { PhotoAdjustments, PhotoFocus, PhotoSource } from "../composition/schemas.js";
import { FontFamilyName } from "./fonts.js";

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
  bytes: DedicatedBytes,
  width: Schema.optional(Pixels),
  height: Schema.optional(Pixels),
  maxWidth: Schema.optional(LogoBox),
  maxHeight: Schema.optional(LogoBox),
  scale: Schema.optional(Schema.Finite.check(Schema.isBetween({ minimum: 0.1, maximum: 2.5 }))),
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
  heading: Schema.optional(FontFamilyName),
  body: Schema.optional(FontFamilyName),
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
  image: DedicatedBytes,
  safeMargins: Schema.optional(Schema.Tuple([margin, margin, margin, margin])),
  brand: Schema.optional(Brand),
});
export type CustomImageLetterhead = typeof CustomImageLetterhead.Type;
