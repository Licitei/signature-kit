import { Context, Effect, Layer, Schema } from "effect";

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
} satisfies Record<"en-US" | "pt-BR", Record<NetworkPolicyErrorCode, string>>;

export class NetworkPolicyError extends Schema.TaggedError<
  NetworkPolicyError,
  { readonly brand: unique symbol }
>()("NetworkPolicyError", { code: NetworkPolicyErrorCode }) {}

export class NetworkPolicy extends Context.Service<
  NetworkPolicy,
  {
    readonly allowPrivateHosts: boolean;
    readonly resolveHost: (
      hostname: string,
    ) => Effect.Effect<ReadonlyArray<string>, NetworkPolicyError>;
  }
>()("@signature-kit/engine/NetworkPolicy") {}

export const NetworkPolicyOptionsSchema = Schema.Struct({
  allowPrivateHosts: Schema.optional(Schema.Boolean),
});
export type NetworkPolicyOptions = typeof NetworkPolicyOptionsSchema.Type;

const unresolved = () => Effect.succeed([]);

export const networkPolicyLayer = ({ allowPrivateHosts = false }: NetworkPolicyOptions) =>
  Layer.succeed(NetworkPolicy, { allowPrivateHosts, resolveHost: unresolved });

export const defaultNetworkPolicyLayer = networkPolicyLayer({});

const ipv4Octets = (host: string): ReadonlyArray<number> | undefined => {
  const parts = host.split(".");
  if (parts.length !== 4 || parts.some((part) => !/^\d{1,3}$/.test(part))) return undefined;
  const octets = parts.map(Number);
  return octets.every((octet) => octet <= 255) ? octets : undefined;
};

const privateIpv4 = ([first = 0, second = 0, third = 0]: ReadonlyArray<number>): boolean =>
  first === 0 ||
  first === 10 ||
  (first === 100 && second >= 64 && second <= 127) ||
  first === 127 ||
  (first === 169 && second === 254) ||
  (first === 172 && second >= 16 && second <= 31) ||
  (first === 192 && second === 0 && third === 0) ||
  (first === 192 && second === 168) ||
  (first === 198 && (second === 18 || second === 19)) ||
  first >= 224;

const ipv6Hextets = (host: string): ReadonlyArray<number> | undefined => {
  const literal = host.startsWith("[") ? host : `[${host}]`;
  const url = `http://${literal}/`;
  if (!URL.canParse(url)) return undefined;
  const normalized = new URL(url).hostname.slice(1, -1);
  const [head = "", tail = ""] = normalized.split("::");
  const words = (part: string) =>
    part === "" ? [] : part.split(":").map((word) => Number.parseInt(word, 16));
  const left = words(head);
  const right = words(tail);
  return [...left, ...Array.from({ length: 8 - left.length - right.length }, () => 0), ...right];
};

const privateIpv6 = (hextets: ReadonlyArray<number>): boolean => {
  const [first = 0, second, third] = hextets;
  if (
    (first === 0x64 &&
      second === 0xff9b &&
      (third === 1 || hextets.slice(2, 6).every((word) => word === 0))) ||
    first === 0x2002 ||
    (first === 0x2001 && second === 0) ||
    (first & 0xff00) === 0xff00
  )
    return true;
  const prefixZero = hextets.slice(0, 5).every((word) => word === 0);
  const low = hextets.slice(6);
  if (prefixZero && hextets[5] === 0xffff) {
    const [high = 0, rest = 0] = low;
    return privateIpv4([high >> 8, high & 0xff, rest >> 8, rest & 0xff]);
  }
  const unspecifiedOrLoopback =
    hextets.slice(0, 7).every((word) => word === 0) && (hextets[7] === 0 || hextets[7] === 1);
  return unspecifiedOrLoopback || (first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80;
};

export const isPrivateHost = (hostname: string): boolean => {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (host.includes("%")) return true;
  if (host.includes(":") || host.startsWith("[")) {
    const hextets = ipv6Hextets(host);
    return hextets === undefined || privateIpv6(hextets);
  }
  const octets = ipv4Octets(host);
  return octets !== undefined && privateIpv4(octets);
};

export const permitsHost = (policy: NetworkPolicy["Service"], url: URL) =>
  policy.allowPrivateHosts || !isPrivateHost(url.hostname);

export const isPrivateAddress = isPrivateHost;

export const isAddressLiteral = (hostname: string) =>
  hostname.startsWith("[") || ipv4Octets(hostname) !== undefined;

export const checkUrl = (
  policy: NetworkPolicy["Service"],
  url: URL,
): Effect.Effect<void, NetworkPolicyError> => {
  if (policy.allowPrivateHosts) return Effect.void;
  if (isPrivateHost(url.hostname))
    return Effect.fail(new NetworkPolicyError({ code: "blockedHost" }));
  if (isAddressLiteral(url.hostname) || policy.resolveHost === unresolved) return Effect.void;
  return Effect.flatMap(policy.resolveHost(url.hostname), (addresses) =>
    addresses.length === 0
      ? Effect.fail(new NetworkPolicyError({ code: "resolveFailed" }))
      : addresses.some(isPrivateAddress)
        ? Effect.fail(new NetworkPolicyError({ code: "blockedHost" }))
        : Effect.void,
  );
};
