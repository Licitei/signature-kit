import { expect, it } from "@effect/vitest";
import {
  EvidenceFetcher,
  evidenceFetcherHttpLayer,
  networkPolicyLayer,
} from "@signature-kit/engine/evidence-fetcher";
import { Effect, Layer } from "effect";
import { FetchHttpClient } from "effect/http";
import { describe } from "vitest";
import { isPrivateHost } from "../dist/network-policy.js";
import { localHttpServer } from "../../../tooling/testing/local-http.js";

const fetcher = (allowPrivateHosts?: boolean) =>
  evidenceFetcherHttpLayer.pipe(
    Layer.provide([
      FetchHttpClient.layer,
      allowPrivateHosts === undefined ? Layer.empty : networkPolicyLayer({ allowPrivateHosts }),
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
});
