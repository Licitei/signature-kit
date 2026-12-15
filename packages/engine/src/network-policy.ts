import { Context, Effect, Layer, Option, Schema } from "effect";

export const NetworkPolicyErrorCode = Schema.Literals(["blockedHost", "resolveFailed"]);
export type NetworkPolicyErrorCode = typeof NetworkPolicyErrorCode.Type;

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

export const currentNetworkPolicy = Effect.map(
  Effect.serviceOption(NetworkPolicy),
  Option.getOrElse(() => ({ allowPrivateHosts: false, resolveHost: unresolved })),
);

const ipv4Octets = (host: string): ReadonlyArray<number> | undefined => {
  const parts = host.split(".");
  if (parts.length !== 4 || parts.some((part) => !/^\d{1,3}$/.test(part))) return undefined;
  const octets = parts.map(Number);
  return octets.every((octet) => octet <= 255) ? octets : undefined;
};

const privateIpv4 = ([first = 0, second = 0]: ReadonlyArray<number>): boolean =>
  first === 0 ||
  first === 10 ||
  first === 127 ||
  (first === 169 && second === 254) ||
  (first === 172 && second >= 16 && second <= 31) ||
  (first === 192 && second === 168);

const ipv6Hextets = (host: string): ReadonlyArray<number> | undefined => {
  const halves = host.split("::");
  if (halves.length > 2) return undefined;
  const group = (part: string) => (part === "" ? [] : part.split(":"));
  const head = group(halves[0] ?? "");
  const tail = group(halves[1] ?? "");
  const words = [...head, ...tail];
  if (words.some((word) => !/^[0-9a-f]{1,4}$/.test(word))) return undefined;
  const missing = 8 - words.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return undefined;
  return [
    ...head.map((word) => Number.parseInt(word, 16)),
    ...Array.from({ length: halves.length === 1 ? 0 : missing }, () => 0),
    ...tail.map((word) => Number.parseInt(word, 16)),
  ];
};

const privateIpv6 = (hextets: ReadonlyArray<number>): boolean => {
  const [first = 0] = hextets;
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
  if (host.startsWith("[") && host.endsWith("]")) {
    const hextets = ipv6Hextets(host.slice(1, -1));
    return hextets === undefined || privateIpv6(hextets);
  }
  const octets = ipv4Octets(host);
  return octets !== undefined && privateIpv4(octets);
};

export const permitsHost = (policy: NetworkPolicy["Service"], url: URL) =>
  policy.allowPrivateHosts || !isPrivateHost(url.hostname);

export const isPrivateAddress = (address: string): boolean =>
  isPrivateHost(address.includes(":") ? `[${address.toLowerCase()}]` : address);

const isAddressLiteral = (hostname: string) =>
  hostname.startsWith("[") || ipv4Octets(hostname) !== undefined;

export const checkUrl = (
  policy: NetworkPolicy["Service"],
  url: URL,
): Effect.Effect<void, NetworkPolicyError> => {
  if (policy.allowPrivateHosts) return Effect.void;
  if (isPrivateHost(url.hostname))
    return Effect.fail(new NetworkPolicyError({ code: "blockedHost" }));
  if (isAddressLiteral(url.hostname)) return Effect.void;
  return Effect.flatMap(policy.resolveHost(url.hostname), (addresses) =>
    addresses.some(isPrivateAddress)
      ? Effect.fail(new NetworkPolicyError({ code: "blockedHost" }))
      : Effect.void,
  );
};
