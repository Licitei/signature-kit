import {
  isDedicatedBuffer,
  LocalError,
  PdfComposeDocumentInputSchema,
} from "@signature-kit/engine/rpc";
import { Schema } from "effect";
import * as Rpc from "effect/rpc/Rpc";
import * as Transferable from "effect/workers/Transferable";

const options = PdfComposeDocumentInputSchema.members[2].fields.options.schema.members[0];
const face = options.fields.fonts.schema.members[0].value;
export type RegisteredFont = typeof face.Type;

export const RegisterFonts = Rpc.make("RegisterFonts", {
  payload: Schema.Struct({
    fonts: Transferable.schema(
      Schema.Array(Schema.Struct({ ...face.fields, bytes: Schema.Uint8Array })).check(
        Schema.isMaxLength(60),
      ),
      (fonts) =>
        new Set(fonts.flatMap(({ bytes }) => (isDedicatedBuffer(bytes) ? [bytes.buffer] : []))),
    ),
  }),
  error: LocalError,
});
