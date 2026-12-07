import type * as RpcGroup from "effect/rpc/RpcGroup";
import { SigningRpcs } from "./rpc-signing.js";
import { ToolsRpcs } from "./rpc-tools.js";

export * from "./rpc-signing.js";
export * from "./rpc-tools.js";

export const LocalRpcs: RpcGroup.RpcGroup<
  RpcGroup.Rpcs<typeof SigningRpcs> | RpcGroup.Rpcs<typeof ToolsRpcs>
> = SigningRpcs.merge(ToolsRpcs);
