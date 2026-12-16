import { expect, it } from "@effect/vitest";
import {
  defaultNetworkPolicyLayer,
  EvidenceFetcher,
  evidenceFetcherHttpLayer,
  NetworkPolicy,
  networkPolicyLayer,
} from "@signature-kit/engine/evidence-fetcher";
import { nodeNetworkPolicyLayer, nodePinnedHttpClientLayer } from "@signature-kit/engine/node";
import { Effect, Layer, MutableRef } from "effect";
import { FetchHttpClient, HttpClient } from "effect/http";
import { ResourceLoader, httpResourceLoaderLayer } from "@signature-kit/engine/fonts";
import { describe } from "vitest";
import { checkUrl, isPrivateAddress, isPrivateHost } from "../dist/network-policy.js";
import { localHttpServer } from "../../../tooling/testing/local-http.js";

const fetcher = (allowPrivateHosts?: boolean) =>
  evidenceFetcherHttpLayer.pipe(
    Layer.provide([
      FetchHttpClient.layer,
      allowPrivateHosts === undefined
        ? defaultNetworkPolicyLayer
        : networkPolicyLayer({ allowPrivateHosts }),
    ]),
  );

describe("NetworkPolicy", () => {
  it("classifies private, loopback and link-local literals", () => {
    const hostOf = (address: string) => new URL(address).hostname;
    const blocked = [
      "http://127.0.0.1/",
      "http://127.255.1.9/",
      "http://2130706433/",
      "http://10.4.5.6/",
      "http://172.16.0.1/",
      "http://172.31.255.255/",
      "http://192.168.1.1/",
      "http://169.254.169.254/",
      "http://0.0.0.0/",
      "http://[::1]/",
      "http://[::]/",
      "http://[fc00::1]/",
      "http://[fdff::1]/",
      "http://[fe80::1]/",
      "http://[febf::1]/",
      "http://[::ffff:127.0.0.1]/",
      "http://[::ffff:192.168.0.1]/",
      "http://localhost/",
      "http://LOCALHOST./",
      "http://api.localhost/",
    ];
    const allowed = [
      "http://172.32.0.1/",
      "http://172.15.0.1/",
      "http://8.8.8.8/",
      "http://192.169.0.1/",
      "http://[2001:db8::1]/",
      "http://[fec0::1]/",
      "http://[::ffff:8.8.8.8]/",
      "http://ocsp.example.com/",
      "http://localhost.example.com/",
    ];
    expect(blocked.filter((address) => !isPrivateHost(hostOf(address)))).toEqual([]);
    expect(allowed.filter((address) => isPrivateHost(hostOf(address)))).toEqual([]);
  });

  it("rejects special-use networks and zone IDs in DNS and URL notation", () => {
    const blocked = [
      "100.64.0.0",
      "100.127.255.255",
      "192.0.0.0",
      "192.0.0.255",
      "198.18.0.0",
      "198.19.255.255",
      "224.0.0.0",
      "239.255.255.255",
      "240.0.0.0",
      "255.255.255.255",
      "64:ff9b::192.168.1.1",
      "64:ff9b::ffff:ffff",
      "64:ff9b:1:abcd::1",
      "2002:808:808::",
      "2001:0:1234::1",
      "ff02::1",
      "::ffff:127.0.0.1",
      "::ffff:7f00:1",
      "::ffff:10.0.0.1",
      "::ffff:100.64.0.1",
      "::ffff:c000:fe",
      "::FFFF:C612:1",
      "::ffff:240.0.0.1",
    ];
    for (const address of blocked) {
      expect(isPrivateAddress(address), address).toBe(true);
      const host = address.includes(":") ? `[${address}]` : address;
      expect(isPrivateHost(new URL(`https://${host}/`).hostname), host).toBe(true);
    }
    for (const host of ["fe80::1%eth0", "[fe80::1%25eth0]", "2001:db8::1%eth0"])
      expect(isPrivateHost(host), host).toBe(true);
    for (const address of [
      "100.63.255.255",
      "100.128.0.0",
      "192.0.1.1",
      "198.17.255.255",
      "198.20.0.0",
      "223.255.255.255",
      "::ffff:8.8.8.8",
      "64:ff9b:2::1",
      "64:ff9b:0:1::1",
      "2001:1::1",
      "2003::1",
    ])
      expect(isPrivateAddress(address), address).toBe(false);
  });

  it.live("fails closed for empty DNS answers and resolver errors", () =>
    Effect.gen(function* () {
      const policy = yield* NetworkPolicy;
      expect(yield* Effect.flip(policy.resolveHost("x".repeat(256)))).toMatchObject({
        code: "resolveFailed",
      });
      expect(
        yield* Effect.flip(
          checkUrl(
            {
              allowPrivateHosts: false,
              resolveHost: () => Effect.succeed([]),
            },
            new URL("https://example.org/"),
          ),
        ),
      ).toMatchObject({ code: "resolveFailed" });
    }).pipe(Effect.provide(nodeNetworkPolicyLayer())),
  );

  it.live("blocks literal and socket-resolved loopback addresses before TCP connect", () =>
    Effect.gen(function* () {
      const server = yield* localHttpServer(async () => ({ status: 200, body: "forbidden" }));
      const connections = MutableRef.make(0);
      server.server.on("connection", () => {
        MutableRef.increment(connections);
      });
      const client = yield* HttpClient.HttpClient;
      for (const host of ["127.0.0.1", "localhost", "[::ffff:7f00:1]"]) {
        const url = `http://${host}:${new URL(server.baseUrl).port}/crl`;
        expect(yield* Effect.flip(client.get(url))).toMatchObject({
          reason: {
            _tag: "TransportError",
            cause: { _tag: "NetworkPolicyError", code: "blockedHost" },
          },
        });
      }
      expect(MutableRef.get(connections)).toBe(0);
      expect(server.requests).toEqual([]);
    }).pipe(
      Effect.scoped,
      Effect.provide(nodePinnedHttpClientLayer.pipe(Layer.provide(nodeNetworkPolicyLayer()))),
    ),
  );

  it.live("preserves socket policy failures through evidence and asset loaders", () =>
    Effect.gen(function* () {
      const url = new URL("http://localhost:1/");
      const evidence = yield* EvidenceFetcher;
      const loader = yield* ResourceLoader;
      expect(yield* Effect.flip(evidence.crl(url.href))).toMatchObject({
        code: "blockedHost",
        operation: "crl",
      });
      expect(yield* Effect.flip(loader.load(url))).toMatchObject({
        code: "assetLoadFailed",
        reason: expect.stringContaining("private"),
      });
    }).pipe(
      Effect.provide(
        Layer.merge(evidenceFetcherHttpLayer, httpResourceLoaderLayer({ maxBytes: 10 })).pipe(
          Layer.provide([
            nodePinnedHttpClientLayer.pipe(Layer.provide(nodeNetworkPolicyLayer())),
            networkPolicyLayer({ allowPrivateHosts: true }),
          ]),
        ),
      ),
    ),
  );

  it.live(
    "preserves the host and bytes, refuses redirects and aborts stalled response bodies",
    () =>
      Effect.gen(function* () {
        const closed = Promise.withResolvers<void>();
        const server = yield* localHttpServer(async ({ pathname }) =>
          pathname === "/redirect"
            ? { status: 302, headers: { location: "/other" } }
            : pathname === "/stall"
              ? { status: 200, body: "first", keepOpen: true, onClose: closed.resolve }
              : { status: 200, body: new Uint8Array([0x30, 0]) },
        );
        const host = `localhost:${new URL(server.baseUrl).port}`;
        const url = `http://${host}`;
        const evidence = yield* EvidenceFetcher;
        const loader = yield* ResourceLoader;
        const bytes = new Uint8Array([0x30, 0]);
        expect(yield* evidence.ocsp(url + "/ocsp", bytes)).toEqual(bytes);
        expect(server.requests[0]?.headers.host).toBe(host);
        expect(Array.from(server.requests[0]?.bodyBytes ?? [])).toEqual([...bytes]);
        expect(yield* loader.load(new URL(url + "/image"))).toEqual(bytes);
        expect(yield* Effect.flip(evidence.crl(url + "/redirect"))).toMatchObject({
          code: "status",
          status: 302,
        });
        expect(yield* Effect.flip(evidence.crl(url + "/stall", 200))).toMatchObject({
          code: "timeout",
        });
        yield* Effect.promise(() => closed.promise).pipe(Effect.timeout("2 seconds"));
        expect(server.requests.map(({ pathname }) => pathname)).toEqual([
          "/ocsp",
          "/image",
          "/redirect",
          "/stall",
        ]);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.merge(evidenceFetcherHttpLayer, httpResourceLoaderLayer({ maxBytes: 10 })).pipe(
            Layer.provide(
              nodePinnedHttpClientLayer.pipe(
                Layer.provideMerge(nodeNetworkPolicyLayer({ allowPrivateHosts: true })),
              ),
            ),
          ),
        ),
      ),
  );

  it.live("blocks private evidence hosts unless the caller opts in", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const server = yield* localHttpServer(async () => ({
          status: 200,
          headers: { "content-type": "application/pkix-crl" },
          body: new Uint8Array([0x30, 0x00]),
        }));
        const url = `${server.baseUrl}/crl`;
        const crl = Effect.gen(function* () {
          const evidence = yield* EvidenceFetcher;
          return yield* evidence.crl(url);
        });
        for (const layer of [fetcher(), fetcher(false)]) {
          const blocked = yield* Effect.flip(crl.pipe(Effect.provide(layer)));
          expect(blocked).toMatchObject({ code: "blockedHost", operation: "crl" });
        }
        expect(server.requests).toEqual([]);
        expect(yield* crl.pipe(Effect.provide(fetcher(true)))).toEqual(
          new Uint8Array([0x30, 0x00]),
        );
        expect(server.requests.map(({ pathname }) => pathname)).toEqual(["/crl"]);
      }),
    ),
  );

  it.effect("rejects hostnames that resolve to private, loopback or link-local addresses", () =>
    Effect.gen(function* () {
      const resolving = (addresses: ReadonlyArray<string>) => ({
        allowPrivateHosts: false,
        resolveHost: () => Effect.succeed(addresses),
      });
      const url = new URL("http://evidence.example/crl");
      for (const addresses of [
        ["127.0.0.1"],
        ["93.184.216.34", "10.1.2.3"],
        ["169.254.169.254"],
        ["::1"],
        ["2001:db8::1", "fd12::1"],
        ["fe80::1%eth0"],
        ["::"],
      ]) {
        expect(yield* Effect.flip(checkUrl(resolving(addresses), url))).toMatchObject({
          _tag: "NetworkPolicyError",
          code: "blockedHost",
        });
      }
      yield* checkUrl(resolving(["93.184.216.34", "2001:db8::1"]), url);
      yield* checkUrl({ ...resolving(["127.0.0.1"]), allowPrivateHosts: true }, url);
      const literals = { allowPrivateHosts: false, resolveHost: () => Effect.die("resolved") };
      yield* checkUrl(literals, new URL("http://8.8.8.8/"));
      yield* checkUrl(literals, new URL("http://[2001:db8::1]/"));
      expect(isPrivateAddress("::ffff:10.0.0.1")).toBe(true);
    }),
  );

  it.live("blocks evidence hosts whose DNS answer is private before any request", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const server = yield* localHttpServer(async () => ({
          status: 200,
          headers: { "content-type": "application/pkix-crl" },
          body: new Uint8Array([0x30, 0x00]),
        }));
        const rebinding = Layer.succeed(NetworkPolicy, {
          allowPrivateHosts: false,
          resolveHost: () => Effect.succeed(["127.0.0.1"]),
        });
        const blocked = yield* Effect.flip(
          Effect.gen(function* () {
            const evidence = yield* EvidenceFetcher;
            return yield* evidence.crl(
              `http://evidence.example:${new URL(server.baseUrl).port}/crl`,
            );
          }).pipe(
            Effect.provide(
              evidenceFetcherHttpLayer.pipe(Layer.provide([FetchHttpClient.layer, rebinding])),
            ),
          ),
        );
        expect(blocked).toMatchObject({ code: "blockedHost", operation: "crl" });
        expect(server.requests).toEqual([]);
      }),
    ),
  );

  it.live("resolves hostnames through the Node DNS resolver", () =>
    Effect.gen(function* () {
      const policy = yield* NetworkPolicy;
      const local = yield* policy.resolveHost("localhost");
      expect(local.length).toBeGreaterThan(0);
      expect(local.every(isPrivateAddress)).toBe(true);
    }).pipe(Effect.provide(nodeNetworkPolicyLayer())),
  );
});
