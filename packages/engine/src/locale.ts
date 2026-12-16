import { Schema } from "effect";

export const Locale = Schema.Literals(["pt-BR", "en-US"]);
export type Locale = typeof Locale.Type;
