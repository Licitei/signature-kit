import type { ComposeFont } from "@signature-kit/engine/compose";
import { FontFace } from "@signature-kit/engine/fonts";
import { isDedicatedBuffer, LocalError } from "@signature-kit/engine/rpc";
import { Schema } from "effect";
import * as Rpc from "effect/rpc/Rpc";
import * as Transferable from "effect/workers/Transferable";

export type RegisteredFont = ComposeFont;
const RegisteredFontSchema = Schema.Struct({ ...FontFace.fields, bytes: Schema.Uint8Array });

export const RegisteredFontsSchema = Transferable.schema(
  Schema.Array(RegisteredFontSchema).check(Schema.isMaxLength(60)),
  (fonts) =>
    new Set(fonts.flatMap(({ bytes }) => (isDedicatedBuffer(bytes) ? [bytes.buffer] : []))),
);

export const RegisterFonts = Rpc.make("RegisterFonts", {
  payload: Schema.Struct({ fonts: RegisteredFontsSchema }),
  error: LocalError,
});
