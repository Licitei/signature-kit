import type { Locale } from "./locale.js";
import { Schema } from "effect";

export const NetworkPolicyErrorCode = Schema.Literals(["blockedHost", "resolveFailed"]);
export type NetworkPolicyErrorCode = typeof NetworkPolicyErrorCode.Type;

export const networkPolicyErrorMessages = {
  "en-US": {
    blockedHost: "The host is private, loopback or not allowed by the network policy.",
    resolveFailed: "The host name could not be resolved.",
  },
  "pt-BR": {
    blockedHost: "O servidor é privado, local ou não é permitido pela política de rede.",
    resolveFailed: "Não foi possível resolver o nome do servidor.",
  },
} satisfies Record<Locale, Record<NetworkPolicyErrorCode, string>>;

export class NetworkPolicyError extends Schema.TaggedError<
  NetworkPolicyError,
  { readonly brand: unique symbol }
>()("NetworkPolicyError", { code: NetworkPolicyErrorCode }) {
  get message(): string {
    return networkPolicyErrorMessages["en-US"][this.code];
  }
}
