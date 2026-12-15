import type { ComposeFont } from "@signature-kit/engine/compose";
import { LocalError, RegisteredFontsSchema } from "@signature-kit/engine/rpc-signing";
import { Schema } from "effect";
import * as Rpc from "effect/rpc/Rpc";

export type RegisteredFont = ComposeFont;

export const fontKey = ({ family, weight, style }: RegisteredFont) =>
  JSON.stringify([family, weight, style]);

export const RegisterFonts = Rpc.make("RegisterFonts", {
  payload: Schema.Struct({ fonts: RegisteredFontsSchema }),
  error: LocalError,
});
