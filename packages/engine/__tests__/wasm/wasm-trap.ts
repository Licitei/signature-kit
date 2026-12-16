import { Schema } from "effect";

export const isWasmTrap = Schema.is(Schema.instanceOf(WebAssembly.RuntimeError));
