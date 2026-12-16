import { Schema } from "effect";
import * as Rpc from "effect/rpc/Rpc";
import type { ComposeFont } from "../composition/schemas.js";
import { LocalRpcs, ToolsRpcs } from "./rpc.js";
import { LocalError, RegisteredFontsSchema } from "./signing.js";

export { fontKey } from "./fonts.js";

export type RegisteredFont = ComposeFont;

export const RegisterFonts = Rpc.make("RegisterFonts", {
  payload: Schema.Struct({ fonts: RegisteredFontsSchema }),
  error: LocalError,
});

export const ToolsServerRpcs = ToolsRpcs.add(RegisterFonts);
export const LocalServerRpcs = LocalRpcs.add(RegisterFonts);
