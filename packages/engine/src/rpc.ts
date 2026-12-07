import { SigningRpcs } from "./rpc-signing.js";
import { ToolsRpcs } from "./rpc-tools.js";

export * from "./rpc-signing.js";
export * from "./rpc-tools.js";

export const LocalRpcs = SigningRpcs.merge(ToolsRpcs);
