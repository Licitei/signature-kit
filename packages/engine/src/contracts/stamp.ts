import { Schema } from "effect";
import { DedicatedBytes } from "../composition/config.js";
import { meetsWcagAA } from "../composition/colors.js";
import { StampFactsSchema, StampTimeZone } from "../stamp-facts.js";
import { FontFamilyName, ScriptFamily } from "./fonts.js";

const HexColor = Schema.String.check(Schema.isPattern(/^#[a-fA-F0-9]{6}$/));
const Label = Schema.NonEmptyString.check(Schema.isMaxLength(160));

export const StampLayout = Schema.Literals(["horizontal", "vertical", "compact", "rubric"]);
export type StampLayout = typeof StampLayout.Type;

export const StampField = Schema.Literals([
  "name",
  "document",
  "organization",
  "role",
  "time",
  "reason",
  "location",
  "issuer",
  "icpBrasil",
  "verification",
]);
export type StampField = typeof StampField.Type;

const StrokePoint = Schema.Tuple([Schema.Finite, Schema.Finite]);
export const StampStroke = Schema.Array(StrokePoint).check(
  Schema.isMinLength(2),
  Schema.isMaxLength(512),
);
export type StampStroke = typeof StampStroke.Type;

export const StampHandwriting = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("drawn"),
    strokes: Schema.Array(StampStroke).check(Schema.isMinLength(1), Schema.isMaxLength(64)),
  }),
  Schema.Struct({
    kind: Schema.Literal("image"),
    bytes: DedicatedBytes.check(Schema.isMinLength(8), Schema.isMaxLength(512 * 1024)),
  }),
  Schema.Struct({
    kind: Schema.Literal("typed"),
    font: ScriptFamily,
  }),
]);
export type StampHandwriting = typeof StampHandwriting.Type;

export const StampColors = Schema.Struct({
  ink: Schema.optional(HexColor),
  accent: Schema.optional(HexColor),
  muted: Schema.optional(HexColor),
  paper: Schema.optional(HexColor),
  line: Schema.optional(HexColor),
});
export type StampColors = typeof StampColors.Type;

export type StampPalette = { readonly [Key in keyof StampColors]-?: string };

const defaultColors = {
  ink: "#16202a",
  accent: "#1d4f91",
  muted: "#5b6672",
  paper: "#ffffff",
  line: "#c9d1da",
} satisfies StampPalette;

export const stampColors = (colors: StampColors = {}): StampPalette => ({
  ink: colors.ink ?? defaultColors.ink,
  accent: colors.accent ?? defaultColors.accent,
  muted: colors.muted ?? defaultColors.muted,
  paper: colors.paper ?? defaultColors.paper,
  line: colors.line ?? defaultColors.line,
});

export const stampContrastIssue = (colors: StampColors | undefined): string | undefined => {
  const { ink, accent, muted, paper } = stampColors(colors);
  if (!meetsWcagAA(ink, paper)) return "Stamp ink needs a 4.5:1 contrast against paper";
  if (!meetsWcagAA(accent, paper)) return "Stamp accent needs a 4.5:1 contrast against paper";
  if (!meetsWcagAA(muted, paper)) return "Stamp muted text needs a 4.5:1 contrast";
  return undefined;
};

export const StampArtStyle = Schema.Literals([
  "chapada",
  "horizon",
  "scanline",
  "stipple",
  "riso",
  "bitmap",
  "ascii",
  "portrait",
  "guilloche",
]);
export type StampArtStyle = typeof StampArtStyle.Type;

export const StampFade = Schema.Literals(["linear", "radial", "moon"]);
export type StampFade = typeof StampFade.Type;

const StampArtFields = {
  style: StampArtStyle,
  intensity: Schema.optional(Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 }))),
  fade: Schema.optional(StampFade),
  second: Schema.optional(HexColor),
};
const StampPhoto = Schema.isMaxLength(1024 * 1024);
export const StampArt = Schema.Struct({
  ...StampArtFields,
  photo: Schema.optional(DedicatedBytes.check(Schema.isMinLength(8), StampPhoto)),
});
export type StampArt = typeof StampArt.Type;

export const StampPreset = Schema.Literals([
  "classic",
  "manuscript",
  "seal",
  "compact",
  ...StampArtStyle.literals,
]);
export type StampPreset = typeof StampPreset.Type;

export const StampConfigSchema = Schema.Struct({
  preset: Schema.optional(StampPreset),
  layout: StampLayout,
  fields: Schema.Array(StampField).check(Schema.isMaxLength(10)),
  handwriting: Schema.optional(StampHandwriting),
  colors: Schema.optional(StampColors),
  fontFamily: Schema.optional(FontFamilyName),
  frame: Schema.optional(Schema.Literals(["none", "line", "card"])),
  mark: Schema.optional(Schema.Literals(["none", "bar", "seal"])),
  width: Schema.optional(Schema.Finite.check(Schema.isBetween({ minimum: 48, maximum: 420 }))),
  aspect: Schema.optional(Schema.Finite.check(Schema.isBetween({ minimum: 1, maximum: 6 }))),
  role: Schema.optional(Label),
  timeZone: Schema.optional(StampTimeZone),
  verificationUrl: Schema.optional(Schema.String.check(Schema.isPattern(/^https:\/\/[^\s]+$/))),
  qr: Schema.optional(Schema.Boolean),
  art: Schema.optional(StampArt),
}).check(
  Schema.makeFilter(
    ({ colors }: { readonly colors?: StampColors | undefined }) =>
      stampContrastIssue(colors) ?? true,
  ),
);
export type StampConfig = typeof StampConfigSchema.Type;

export const StampFieldsSchema = Schema.Struct({
  role: Schema.optional(Label),
  reason: Schema.optional(Label),
  location: Schema.optional(Label),
});
export type StampFields = typeof StampFieldsSchema.Type;

export const freeStampFields = (fields: StampFields | undefined): StampFields => ({
  ...(fields?.role === undefined ? {} : { role: fields.role }),
  ...(fields?.reason === undefined ? {} : { reason: fields.reason }),
  ...(fields?.location === undefined ? {} : { location: fields.location }),
});

export const StampDataSchema = Schema.Struct({
  ...StampFactsSchema.fields,
  ...StampFieldsSchema.fields,
  timeZone: Schema.optional(StampTimeZone),
});
export type StampData = typeof StampDataSchema.Type;
