import { Schema } from "effect";
import { ZipCompressionModeSchema } from "../wasm/config.js";

export const ZipCreateInputEntry = Schema.Struct({
  name: Schema.String,
  parts: Schema.Array(Schema.Uint8Array),
  compression: Schema.optional(ZipCompressionModeSchema),
});
export type ZipCreateInputEntry = typeof ZipCreateInputEntry.Type;

export const ZipCreateDataEntry = Schema.Struct({
  name: Schema.String,
  data: Schema.Union([Schema.Uint8Array, Schema.String]),
  compression: ZipCreateInputEntry.fields.compression,
});
export type ZipCreateDataEntry = typeof ZipCreateDataEntry.Type;
export const ZipCreateEntry = Schema.Union([ZipCreateInputEntry, ZipCreateDataEntry]);
export type ZipCreateEntry = typeof ZipCreateEntry.Type;
