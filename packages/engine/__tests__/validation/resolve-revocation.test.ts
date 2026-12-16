import { expect, it } from "@effect/vitest";
import { Duration, Effect, Layer } from "effect";
import { Digest, Signature } from "effect/crypto";
import { FetchHttpClient } from "effect/http";
import { webCryptoLayer } from "../../src/engine.js";
import {
  EvidenceFetcher,
  evidenceFetcherHttpLayer,
  networkPolicyLayer,
} from "../../src/evidence-fetcher.js";
import { makeCertificates } from "../../src/validation/online-evidence.js";
import {
  makeRevocationCaches,
  resolveRevocation,
} from "../../src/validation/resolve-revocation.js";
import { Codecs, makeCodecs } from "../../src/wasm/codecs.js";
import { PdfCoreError, PdfCoreErrorCodeValue } from "../../src/wasm/config.js";
import {
  localEvidenceServers,
  validationFixture,
} from "../../../../tooling/testing/evidence-servers.js";
import { codecsTestLayer } from "../fixtures/codecs.js";

const services = Layer.mergeAll(
  codecsTestLayer,
  webCryptoLayer,
  evidenceFetcherHttpLayer.pipe(
    Layer.provide([FetchHttpClient.layer, networkPolicyLayer({ allowPrivateHosts: true })]),
  ),
);

const unavailableCodecs = makeCodecs(
  Effect.fail(new PdfCoreError({ code: PdfCoreErrorCodeValue.wasmLoadFailed })),
);

it.live("propagates codecs faults from OCSP requests and cached CRL checks", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const servers = yield* localEvidenceServers;
      const signer = yield* validationFixture("signer.der");
      const ca = yield* validationFixture("ca.der");
      const caches = yield* makeRevocationCaches(yield* EvidenceFetcher);
      const signature = yield* Signature.Signature;
      const working = yield* Codecs;
      const broken = yield* unavailableCodecs;
      const resolve = (
        codecs: typeof working,
        ocspUrl: string | undefined,
        crlUrl: string | undefined,
      ) =>
        resolveRevocation(
          { codecs, signature },
          caches,
          signer,
          ca,
          new Date(),
          ocspUrl,
          crlUrl,
          Duration.seconds(5),
          () => true,
        );
      expect(yield* Effect.flip(resolve(broken, servers.ocspUrl, servers.crlUrl))).toMatchObject({
        _tag: "PdfCoreError",
        code: PdfCoreErrorCodeValue.wasmLoadFailed,
      });
      expect(servers.requests).toHaveLength(0);
      expect(yield* resolve(working, undefined, servers.crlUrl)).toMatchObject({ source: "crl" });
      expect(servers.requests).toHaveLength(1);
      expect(yield* Effect.flip(resolve(broken, undefined, servers.crlUrl))).toMatchObject({
        _tag: "PdfCoreError",
        code: PdfCoreErrorCodeValue.wasmLoadFailed,
      });
      expect(yield* resolve(working, undefined, servers.crlUrl)).toMatchObject({ source: "crl" });
      expect(servers.requests).toHaveLength(1);
    }).pipe(Effect.provide(services)),
  ),
);

it.effect("reuses one certificate decode per DER digest within a validation only", () =>
  Effect.gen(function* () {
    const signer = yield* validationFixture("signer.der");
    const codecs = yield* Codecs;
    const digest = yield* Digest.Digest;
    const first = yield* makeCertificates(codecs, digest);
    const second = yield* makeCertificates(codecs, digest);
    const decoded = yield* first(signer);
    const again = yield* first(new Uint8Array(signer));
    expect(again.sha256).toBe(decoded.sha256);
    expect(again.info).toBe(decoded.info);
    expect((yield* second(signer)).info).not.toBe(decoded.info);
  }).pipe(Effect.provide(Layer.merge(codecsTestLayer, webCryptoLayer))),
);
