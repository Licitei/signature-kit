import { expect, it } from "@effect/vitest";
import {
  defaultNetworkPolicyLayer,
  EvidenceFetcher,
  evidenceFetcherHttpLayer,
  NetworkPolicy,
  networkPolicyLayer,
} from "@signature-kit/engine/evidence-fetcher";
import { nodeNetworkPolicyLayer, nodePinnedHttpClientLayer } from "@signature-kit/engine/node";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Effect, Fiber, Layer, MutableRef, Option } from "effect";
import { FetchHttpClient, HttpClient } from "effect/http";
import { TestClock } from "effect/testing";
import { ResourceLoader, httpResourceLoaderLayer } from "@signature-kit/engine/fonts";
import { describe } from "vitest";
import {
  allowsUrl,
  checkUrl,
  isPrivateAddress,
  isPrivateHost,
  NetworkPolicyError,
  networkPolicyErrorMessages,
} from "../dist/network-policy.js";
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
  it.each([
    ["http://crl.example/a.crl", true],
    ["HTTPS://CRL.example/a.crl", true],
    ["https://a.b.wild.example/a.crl", true],
    ["https://wild.example/a.crl", false],
    ["https://notwild.example/a.crl", false],
    ["ldap://crl.example/cn=ca", false],
    ["ftp://crl.example/a.crl", false],
    ["http://user:secret@crl.example/a.crl", false],
    ["http://crl.example.attacker.test/a.crl", false],
    ["crl.example/a.crl", false],
  ])("allows only HTTP URLs without credentials on a listed host: %s", (candidate, allowed) => {
    expect(allowsUrl(["crl.example", "*.wild.example"], candidate)).toBe(allowed);
  });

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
      "http://[fec0::1]/",
      "http://[::127.0.0.1]/",
      "http://[::ffff:0:127.0.0.1]/",
      "http://[100::1]/",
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
      "::2",
      "::10.0.0.1",
      "::8.8.8.8",
      "::ffff:0:10.0.0.1",
      "::ffff:0:8.8.8.8",
      "feff:ffff::1",
      "100::ffff:ffff:ffff:ffff",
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
      "::1:0:0:1",
      "::fffe:0:a00:1",
      "2606:4700::1111",
      "100:0:0:1::1",
    ])
      expect(isPrivateAddress(address), address).toBe(false);
  });

  it.live("fails closed for empty DNS answers and resolver errors", () =>
    Effect.gen(function* () {
      const policy = yield* NetworkPolicy;
      const resolveHost = Option.getOrThrow(policy.resolveHost);
      expect(yield* Effect.flip(resolveHost("x".repeat(256)))).toMatchObject({
        code: "resolveFailed",
      });
      expect(
        yield* Effect.flip(
          checkUrl(
            {
              allowPrivateHosts: false,
              resolveHost: Option.some(() => Effect.succeed([])),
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
        resolveHost: Option.some(() => Effect.succeed(addresses)),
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
      const literals = {
        allowPrivateHosts: false,
        resolveHost: Option.some(() => Effect.die("resolved")),
      };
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
          resolveHost: Option.some(() => Effect.succeed(["127.0.0.1"])),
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

  it.live("checks the DNS answer again before each retry", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const server = yield* localHttpServer(async () => ({ status: 503 }));
        const answers = MutableRef.make<ReadonlyArray<string>>(["93.184.216.34"]);
        const rebinding = Layer.succeed(NetworkPolicy, {
          allowPrivateHosts: false,
          resolveHost: Option.some(() =>
            Effect.sync(() => MutableRef.getAndSet(answers, ["127.0.0.1"])),
          ),
        });
        const local = Object.assign(
          (_input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) =>
            globalThis.fetch(`${server.baseUrl}/crl`, init),
          globalThis.fetch,
        );
        const blocked = yield* Effect.flip(
          EvidenceFetcher.use((evidence) => evidence.crl("http://evidence.example/crl")).pipe(
            Effect.provide(
              evidenceFetcherHttpLayer.pipe(Layer.provide([FetchHttpClient.layer, rebinding])),
            ),
            Effect.provideService(FetchHttpClient.Fetch, local),
          ),
        );
        expect(blocked).toMatchObject({ code: "blockedHost", operation: "crl" });
        expect(server.requests).toHaveLength(1);
      }),
    ),
  );

  it.live("sends evidence and asset requests without credentials or ambient headers", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const server = yield* localHttpServer(async () => ({
          status: 200,
          body: new Uint8Array([0x30, 0x00]),
        }));
        const inits = MutableRef.make<ReadonlyArray<RequestInit | undefined>>([]);
        const recording = Object.assign(
          (input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => {
            MutableRef.update(inits, (seen) => [...seen, init]);
            return globalThis.fetch(input, init);
          },
          globalThis.fetch,
        );
        const evidence = yield* EvidenceFetcher.pipe(Effect.provide(fetcher(true)));
        const loader = yield* ResourceLoader.pipe(
          Effect.provide(
            httpResourceLoaderLayer({ maxBytes: 16 }).pipe(
              Layer.provide([
                FetchHttpClient.layer,
                networkPolicyLayer({ allowPrivateHosts: true }),
              ]),
            ),
          ),
        );
        yield* Effect.all([
          evidence.crl(`${server.baseUrl}/crl`),
          evidence.certificate(`${server.baseUrl}/certificate`),
          evidence.ocsp(`${server.baseUrl}/ocsp`, new Uint8Array([0x30, 0x00])),
          evidence.timestamp(`${server.baseUrl}/tsa`, new Uint8Array([0x30, 0x00])),
          loader.load(new URL(`${server.baseUrl}/logo`)),
        ]).pipe(
          Effect.withSpan("caller"),
          Effect.provideService(FetchHttpClient.Fetch, recording),
          Effect.provideService(FetchHttpClient.RequestInit, {
            credentials: "include",
            referrer: "https://app.example/private",
            referrerPolicy: "unsafe-url",
            headers: { authorization: "Bearer ambient" },
          }),
        );
        const sent = MutableRef.get(inits);
        expect(sent).toHaveLength(5);
        for (const init of sent) {
          expect(init).toMatchObject({
            credentials: "omit",
            referrerPolicy: "no-referrer",
            redirect: "manual",
          });
          expect(init?.referrer).toBeUndefined();
        }
        for (const { headers } of server.requests) {
          expect(headers.authorization).toBeUndefined();
          expect(headers.referer).toBeUndefined();
          expect(headers.traceparent).toBeUndefined();
        }
      }),
    ),
  );

  it.live("resolves hostnames through the Node DNS resolver", () =>
    Effect.gen(function* () {
      const policy = yield* NetworkPolicy;
      const resolveHost = Option.getOrThrow(policy.resolveHost);
      const local = yield* resolveHost("localhost");
      expect(local.length).toBeGreaterThan(0);
      expect(local.every(isPrivateAddress)).toBe(true);
    }).pipe(Effect.provide(nodeNetworkPolicyLayer())),
  );
  it("explains every NetworkPolicyError code in both locales without echoing the host", () => {
    for (const code of ["blockedHost", "resolveFailed"] as const) {
      const error = new NetworkPolicyError({ code });
      expect(error.message).toBe(networkPolicyErrorMessages["en-US"][code]);
      expect(networkPolicyErrorMessages["pt-BR"][code].length).toBeGreaterThan(0);
      expect(error.message).not.toMatch(/https?:|\d+\.\d+\.\d+\.\d+/);
    }
  });

  it.effect("starts the evidence timeout before DNS resolution and never dispatches after it", () =>
    Effect.gen(function* () {
      const interrupted = MutableRef.make(false);
      const dispatched = MutableRef.make(0);
      const slowDns = Layer.succeed(NetworkPolicy, {
        allowPrivateHosts: false,
        resolveHost: Option.some(() =>
          Effect.sleep("1 minute").pipe(
            Effect.as(["93.184.216.34"]),
            Effect.onInterrupt(() => Effect.sync(() => MutableRef.set(interrupted, true))),
          ),
        ),
      });
      const counting = Object.assign((...args: Parameters<typeof globalThis.fetch>) => {
        MutableRef.increment(dispatched);
        return globalThis.fetch(...args);
      }, globalThis.fetch);
      const fiber = yield* Effect.forkChild(
        Effect.flip(
          EvidenceFetcher.use((evidence) => evidence.crl("http://evidence.example/crl", 200)).pipe(
            Effect.provide(
              evidenceFetcherHttpLayer.pipe(Layer.provide([FetchHttpClient.layer, slowDns])),
            ),
            Effect.provideService(FetchHttpClient.Fetch, counting),
          ),
        ),
      );
      yield* TestClock.adjust("200 millis");
      expect(yield* Fiber.join(fiber)).toMatchObject({ code: "timeout", operation: "crl" });
      yield* TestClock.adjust("2 minutes");
      expect(MutableRef.get(interrupted)).toBe(true);
      expect(MutableRef.get(dispatched)).toBe(0);
    }),
  );

  it.live("bounds asset bodies at exactly maxBytes and keeps refusing redirects", () =>
    Effect.gen(function* () {
      const server = yield* localHttpServer(async ({ pathname }) =>
        pathname === "/redirect"
          ? { status: 302, headers: { location: "/exact" } }
          : { status: 200, body: new Uint8Array(pathname === "/exact" ? 4 : 5).fill(7) },
      );
      const loader = yield* ResourceLoader;
      expect(yield* loader.load(new URL(`${server.baseUrl}/exact`))).toEqual(
        new Uint8Array(4).fill(7),
      );
      expect(yield* Effect.flip(loader.load(new URL(`${server.baseUrl}/over`)))).toMatchObject({
        code: "assetLoadFailed",
        reason: "Asset response exceeds 4 bytes",
      });
      expect(yield* Effect.flip(loader.load(new URL(`${server.baseUrl}/redirect`)))).toMatchObject({
        code: "assetLoadFailed",
        status: 302,
      });
      expect(server.requests.map(({ pathname }) => pathname)).toEqual([
        "/exact",
        "/over",
        "/redirect",
      ]);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        httpResourceLoaderLayer({ maxBytes: 4 }).pipe(
          Layer.provide([FetchHttpClient.layer, networkPolicyLayer({ allowPrivateHosts: true })]),
        ),
      ),
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "follow" }),
    ),
  );

  it.effect("fails an asset load from a server that never answers once the deadline passes", () =>
    Effect.gen(function* () {
      const received = Promise.withResolvers<void>();
      const closed = Promise.withResolvers<void>();
      const server = yield* localHttpServer(() => {
        received.resolve();
        return new Promise(() => {});
      });
      server.server.on("connection", (socket) => {
        socket.once("close", () => closed.resolve());
      });
      const loader = yield* ResourceLoader;
      const fiber = yield* Effect.forkChild(
        Effect.flip(loader.load(new URL(`${server.baseUrl}/never`))),
      );
      yield* Effect.promise(() => received.promise);
      yield* TestClock.adjust("1 second");
      expect(yield* Fiber.join(fiber)).toMatchObject({
        code: "assetLoadFailed",
        reason: "Asset request timed out after 1000 ms",
      });
      yield* Effect.promise(() => closed.promise);
      expect(server.requests.map(({ pathname }) => pathname)).toEqual(["/never"]);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        httpResourceLoaderLayer({ maxBytes: 4, timeoutMillis: 1000 }).pipe(
          Layer.provide([FetchHttpClient.layer, networkPolicyLayer({ allowPrivateHosts: true })]),
        ),
      ),
    ),
  );

  it.live.each(["node", "bun"])(
    "pins lookups, rejects literals, keeps redirects and aborts stalled bodies under %s",
    (runtime) =>
      Effect.gen(function* () {
        const closed = Promise.withResolvers<void>();
        const server = yield* localHttpServer(async ({ pathname, bodyBytes }) =>
          pathname === "/redirect"
            ? { status: 302, headers: { location: "/other" } }
            : pathname === "/stall"
              ? { status: 200, body: "first", keepOpen: true, onClose: closed.resolve }
              : { status: 200, body: bodyBytes },
        );
        const script = new URL("./fixtures/pinned-http-parity.ts", import.meta.url).pathname;
        const { stdout } = yield* Effect.promise(() =>
          promisify(execFile)(runtime, [script, new URL(server.baseUrl).port], {
            timeout: 30_000,
          }),
        );
        expect(JSON.parse(stdout)).toEqual({
          blocked: [
            { error: "TransportError:blockedHost" },
            { error: "TransportError:blockedHost" },
            { error: "TransportError:blockedHost" },
          ],
          echo: [200, [0x30, 0x00]],
          redirect: 302,
          stall: "timeout",
        });
        yield* Effect.promise(() => closed.promise).pipe(Effect.timeout("5 seconds"));
        expect(server.requests.map(({ pathname }) => pathname)).toEqual([
          "/echo",
          "/redirect",
          "/stall",
        ]);
      }).pipe(Effect.scoped),
  );
});
