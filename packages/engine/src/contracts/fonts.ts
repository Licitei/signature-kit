import { Schema } from "effect";

export const FontFamily = Schema.Literals(["Plex Sans", "Plex Serif", "Plex Mono", "Geist"]);
export type FontFamily = typeof FontFamily.Type;

export const ScriptFamily = Schema.Literals(["Sacramento", "Mr Dafoe"]);
export type ScriptFamily = typeof ScriptFamily.Type;

export const FontFamilyName = Schema.NonEmptyString.check(Schema.isMaxLength(128));
export type FontFamilyName = typeof FontFamilyName.Type;

export const FontFace = Schema.Struct({
  family: FontFamilyName,
  weight: Schema.Int.check(Schema.isBetween({ minimum: 100, maximum: 900 })),
  style: Schema.Literals(["normal", "italic"]),
});
export type FontFace = typeof FontFace.Type;

export const fontKey = ({ family, weight, style }: FontFace) =>
  JSON.stringify([family, weight, style]);
