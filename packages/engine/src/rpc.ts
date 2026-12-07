import type { RpcGroup, Rpcs } from "effect/rpc/RpcGroup";
import { SigningRpcs } from "./rpc-signing.js";
import { ToolsRpcs } from "./rpc-tools.js";

export * from "./rpc-signing.js";
export * from "./rpc-tools.js";

export const LocalRpcs: RpcGroup<Rpcs<typeof SigningRpcs> | Rpcs<typeof ToolsRpcs>> =
  SigningRpcs.merge(ToolsRpcs);
