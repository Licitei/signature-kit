import { Context, Effect, Layer, Option, Result, Schema } from "effect";
import { FetchHttpClient, HttpClient } from "effect/http";
import { IpNetwork, NetAddress } from "effect/net";
import { NetworkPolicyError } from "./network-policy-error.js";

export {
  NetworkPolicyError,
  NetworkPolicyErrorCode,
  networkPolicyErrorMessages,
} from "./network-policy-error.js";

export type ResolveHost = (
  hostname: string,
) => Effect.Effect<ReadonlyArray<string>, NetworkPolicyError>;

export class NetworkPolicy extends Context.Service<
  NetworkPolicy,
  {
    readonly allowPrivateHosts: boolean;
    readonly resolveHost: Option.Option<ResolveHost>;
  }
>()("@signature-kit/engine/NetworkPolicy") {}

export const NetworkPolicyOptionsSchema = Schema.Struct({
  allowPrivateHosts: Schema.optional(Schema.Boolean),
});
export type NetworkPolicyOptions = typeof NetworkPolicyOptionsSchema.Type;

export const networkPolicyLayer = ({ allowPrivateHosts = false }: NetworkPolicyOptions) =>
  Layer.succeed(NetworkPolicy, { allowPrivateHosts, resolveHost: Option.none() });

export const defaultNetworkPolicyLayer = networkPolicyLayer({});

const networks = (cidrs: ReadonlyArray<string>) => cidrs.map(IpNetwork.fromStringUnsafe);

const blockedIpv4Networks = networks([
  "0.0.0.0/8",
  "100.64.0.0/10",
  "192.0.0.0/24",
  "198.18.0.0/15",
  "240.0.0.0/4",
]);

const blockedIpv6Networks = networks([
  "::/96",
  "::ffff:0:0:0/96",
  "64:ff9b::/96",
  "64:ff9b:1::/48",
  "2001::/32",
  "2002::/16",
  "100::/64",
  "fec0::/10",
]);

const blockedIp = (address: NetAddress.IpAddress): boolean => {
  if (NetAddress.isIpv6Address(address))
    return Option.match(NetAddress.fromIpv4Mapped(address), {
      onSome: blockedIp,
      onNone: () =>
        NetAddress.isUnspecified(address) ||
        NetAddress.isLoopback(address) ||
        NetAddress.isLinkLocal(address) ||
        NetAddress.isUniqueLocal(address) ||
        NetAddress.isMulticast(address) ||
        blockedIpv6Networks.some((network) => IpNetwork.contains(network, address)),
    });
  return (
    NetAddress.isUnspecified(address) ||
    NetAddress.isLoopback(address) ||
    NetAddress.isLinkLocal(address) ||
    NetAddress.isPrivate(address) ||
    NetAddress.isMulticast(address) ||
    blockedIpv4Networks.some((network) => IpNetwork.contains(network, address))
  );
};

const numericHost = /^[\d.]+$/;

export const isPrivateHost = (hostname: string): boolean => {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (host.includes("%")) return true;
  const bare = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  return Result.match(NetAddress.ipFromString(bare), {
    onSuccess: blockedIp,
    onFailure: () => bare.includes(":") || bare.includes("[") || numericHost.test(bare),
  });
};

export const permitsHost = (policy: NetworkPolicy["Service"], url: URL) =>
  policy.allowPrivateHosts || !isPrivateHost(url.hostname);

export const allowsUrl = (hosts: ReadonlyArray<string>, candidate: string): boolean => {
  if (!URL.canParse(candidate)) return false;
  const { hostname, protocol, username, password } = new URL(candidate);
  return (
    (protocol === "http:" || protocol === "https:") &&
    username === "" &&
    password === "" &&
    hosts.some((pattern) =>
      pattern.startsWith("*.") ? hostname.endsWith(pattern.slice(1)) : hostname === pattern,
    )
  );
};

export const isPrivateAddress = isPrivateHost;

export const isAddressLiteral = (hostname: string) =>
  hostname.startsWith("[") || Result.isSuccess(NetAddress.ipv4FromString(hostname));

export const checkUrl = (
  policy: NetworkPolicy["Service"],
  url: URL,
): Effect.Effect<void, NetworkPolicyError> => {
  if (policy.allowPrivateHosts) return Effect.void;
  if (isPrivateHost(url.hostname))
    return Effect.fail(new NetworkPolicyError({ code: "blockedHost" }));
  if (isAddressLiteral(url.hostname)) return Effect.void;
  return Option.match(policy.resolveHost, {
    onNone: () => Effect.void,
    onSome: (resolveHost) =>
      Effect.flatMap(resolveHost(url.hostname), (addresses) =>
        addresses.length === 0
          ? Effect.fail(new NetworkPolicyError({ code: "resolveFailed" }))
          : addresses.some(isPrivateAddress)
            ? Effect.fail(new NetworkPolicyError({ code: "blockedHost" }))
            : Effect.void,
      ),
  });
};

const anonymousRequest: RequestInit = {
  credentials: "omit",
  referrerPolicy: "no-referrer",
  redirect: "manual",
};

export const withAnonymousRequests = <E, R>(client: HttpClient.HttpClient.With<E, R>) =>
  HttpClient.withScope(
    HttpClient.transform(client, (response) =>
      Effect.updateContext(response, (context: Context.Context<R>) =>
        Context.add(context, FetchHttpClient.RequestInit, anonymousRequest),
      ).pipe(Effect.withTracerEnabled(false)),
    ),
  );
