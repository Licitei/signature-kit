import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer, Redacted } from "effect";
import { TestClock } from "effect/testing";
import { Signature } from "effect/crypto";
import { readFile } from "node:fs/promises";
import { A1Sessions, localRuntimeLayer, webCryptoLayer } from "../src/engine.js";
import { makeChainTrust } from "../src/stamp-trust.js";
import { icpBrasilTrustStoreSource } from "../src/validation/icp-brasil-roots.js";
import { loadTrustStore } from "../src/validation/trust-store.js";
import { Codecs } from "../src/wasm/codecs.js";
import { A1Keys } from "../src/engine-internals.js";
import { codecsTestLayer } from "./fixtures/codecs.js";
import { pdfBackendTestLayer } from "./fixtures/pdf-backend.js";

const layer = localRuntimeLayer().pipe(
  Layer.provideMerge(Layer.mergeAll(webCryptoLayer, codecsTestLayer, pdfBackendTestLayer)),
);
const fixture = (path: string) =>
  Effect.promise(
    async () =>
      new Uint8Array(
        await readFile(new URL(`../../../tooling/testing/fixtures/${path}`, import.meta.url)),
      ),
  );
const password = Redacted.make("changeit");
const at = new Date("2027-01-01T00:00:00Z");
const chainTrusted = (
  services: Parameters<typeof makeChainTrust>[0],
  signer: Parameters<Effect.Success<ReturnType<typeof makeChainTrust>>>[0],
  roots: ReadonlyArray<Uint8Array>,
  time: Date,
) => Effect.flatMap(makeChainTrust(services, roots), (trusted) => trusted(signer, time));

describe("stamp chain trust", () => {
  it.layer(layer, { buildPerTest: true })((it) => {
    it.effect("trusts a chain only when it ends at one of the given anchors", () =>
      Effect.gen(function* () {
        const a1 = yield* A1Sessions;
        const services = { codecs: yield* Codecs, signature: yield* Signature.Signature };
        const session = yield* a1.open({
          pfx: Redacted.make(yield* fixture("cosign/ecpf.p12")),
          password,
        });
        const signer = yield* (yield* A1Keys).certificate(session);
        const root = yield* fixture("cosign/root.der");
        const icpBrasil = (yield* loadTrustStore(icpBrasilTrustStoreSource)).anchors.map(
          ({ certificate }) => certificate,
        );
        expect(yield* chainTrusted(services, signer, [root], at)).toBe(true);
        expect(yield* chainTrusted(services, signer, icpBrasil, at)).toBe(false);
        expect(yield* chainTrusted(services, signer, [], at)).toBe(false);
        expect(
          yield* chainTrusted(services, signer, [yield* fixture("cosign/forged-root.der")], at),
        ).toBe(false);
        expect(
          yield* chainTrusted(services, signer, [yield* fixture("cosign/unrelated-root.der")], at),
        ).toBe(false);
        expect(
          yield* chainTrusted(services, signer, [root], new Date("2041-01-01T00:00:00Z")),
        ).toBe(false);
      }),
    );

    it.effect("rechecks the chain validity window on every cached lookup", () =>
      Effect.gen(function* () {
        const a1 = yield* A1Sessions;
        const services = { codecs: yield* Codecs, signature: yield* Signature.Signature };
        const session = yield* a1.open({
          pfx: Redacted.make(yield* fixture("cosign/ecpf.p12")),
          password,
        });
        const signer = yield* (yield* A1Keys).certificate(session);
        const trusted = yield* makeChainTrust(services, [yield* fixture("cosign/root.der")]);
        const expiry = Date.parse("2035-12-08T16:20:35Z");
        expect(yield* trusted(signer, new Date(expiry - 1000))).toBe(true);
        yield* TestClock.adjust("30 seconds");
        expect(yield* trusted(signer, new Date(expiry + 1))).toBe(false);
        expect(yield* trusted(signer, new Date(expiry - 500))).toBe(true);
        expect(yield* trusted(signer, new Date("2026-11-25T16:20:34Z"))).toBe(false);
        expect(yield* trusted(signer, new Date("2026-11-25T16:20:35Z"))).toBe(true);
      }),
    );

    it.effect("does not cache a lookup made before the chain becomes valid", () =>
      Effect.gen(function* () {
        const a1 = yield* A1Sessions;
        const services = { codecs: yield* Codecs, signature: yield* Signature.Signature };
        const session = yield* a1.open({
          pfx: Redacted.make(yield* fixture("cosign/ecpf.p12")),
          password,
        });
        const signer = yield* (yield* A1Keys).certificate(session);
        const trusted = yield* makeChainTrust(services, [yield* fixture("cosign/root.der")]);
        expect(yield* trusted(signer, new Date("2026-11-25T16:20:34Z"))).toBe(false);
        yield* TestClock.adjust("1 second");
        expect(yield* trusted(signer, new Date("2026-11-25T16:20:35Z"))).toBe(true);
      }),
    );

    it.effect("never trusts the synthetic self-issued e-CPF against ICP-Brasil anchors", () =>
      Effect.gen(function* () {
        const a1 = yield* A1Sessions;
        const services = { codecs: yield* Codecs, signature: yield* Signature.Signature };
        const session = yield* a1.open({
          pfx: Redacted.make(yield* fixture("local/ecpf.p12")),
          password,
        });
        const signer = yield* (yield* A1Keys).certificate(session);
        expect(signer.profile.holderKind).toBe("e-cpf");
        const icpBrasil = (yield* loadTrustStore(icpBrasilTrustStoreSource)).anchors.map(
          ({ certificate }) => certificate,
        );
        expect(yield* chainTrusted(services, signer, icpBrasil, at)).toBe(false);
      }),
    );
  });
});
