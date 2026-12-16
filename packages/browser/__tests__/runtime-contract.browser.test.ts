import { LocalClient, localClientLayer } from "@signature-kit/browser/client";
import type { WorkerFactories } from "@signature-kit/browser/client";
import { webCryptoLayer } from "@signature-kit/engine/engine";
import type { ValidationError } from "@signature-kit/engine/document-validation";
import {
  defaultNetworkPolicyLayer,
  EvidenceFetcher,
  evidenceFetcherHttpLayer,
  requestOcsp,
  requestTimestampForImprint,
} from "@signature-kit/engine/evidence-fetcher";
import type { LocalError } from "@signature-kit/engine/rpc";
import type { ParsersError } from "@signature-kit/engine/parsers";
import { codecsBrowserLayer } from "@signature-kit/engine/wasm/signing-browser";
import { Context, Effect, Layer, Result, Schema } from "effect";
import * as Base64 from "effect/encoding/Base64";
import { FetchHttpClient } from "effect/http";
import { afterAll, describe, expect, it } from "vitest";
import { commands } from "vitest/browser";
import { LocalWorkerOptionsJson } from "./worker-options.js";
import { runtimeContractCases } from "../../../tooling/testing/runtime-contract.js";
import type {
  RuntimeContractClient,
  RuntimeContractEvidence,
  RuntimeContractTrustStore,
} from "../../../tooling/testing/runtime-contract.js";
import brandFontUrl from "pdfjs-dist/standard_fonts/LiberationSans-Regular.ttf?url";
import ecpfUrl from "../../../tooling/testing/fixtures/local/ecpf.p12?inline";

const toolsWorker = () =>
  new Worker(new URL("./validation-network.worker.ts", import.meta.url), { type: "module" });
const signerWorker = () =>
  new Worker(new URL("../src/signing-worker.ts", import.meta.url), { type: "module" });

const trustedWorker = (trustStore: RuntimeContractTrustStore) =>
  Schema.encodeEffect(LocalWorkerOptionsJson)({
    validation: { trustStore, network: {} },
  }).pipe(
    Effect.orDie,
    Effect.map(
      (name) => () =>
        new Worker(new URL("./trusted-validation.worker.ts", import.meta.url), {
          type: "module",
          name,
        }),
    ),
  );

type Assembly = (tools: () => Worker) => (() => Worker) | WorkerFactories;

const assemblies: ReadonlyArray<readonly [string, Assembly]> = [
  ["single worker", (tools) => tools],
  ["split workers", (tools) => ({ createToolsWorker: tools, createSignerWorker: signerWorker })],
];

const download = (url: string) =>
  Effect.promise(async () => new Uint8Array(await (await fetch(url)).arrayBuffer()));
const decode = (text: string) => new Uint8Array(Result.getOrThrow(Base64.decode(text)));

const pki = Effect.acquireRelease(
  Effect.promise(() => commands.startRuntimeContractPki()),
  ({ id }) => Effect.promise(() => commands.stopRuntimeContractPki(id)),
).pipe(
  Effect.map((encoded) => ({
    host: encoded.host,
    ocspUrl: encoded.ocspUrl,
    crlUrl: encoded.crlUrl,
    tsaUrl: encoded.tsaUrl,
    ca: decode(encoded.ca),
    ocspSigner: decode(encoded.ocspSigner),
    caSha256: encoded.caSha256,
    caNotAfter: new Date(encoded.caNotAfter),
    ocspSignerCertificate: decode(encoded.ocspSignerCertificate),
    tsaCertificate: decode(encoded.tsaCertificate),
    revokedSigner: decode(encoded.revokedSigner),
    revokedSignerCertificate: decode(encoded.revokedSignerCertificate),
    requests: Effect.promise(() => commands.runtimeContractPkiRequests(encoded.id)),
    identifyingHeaders: Effect.promise(() =>
      commands.runtimeContractPkiIdentifyingHeaders(encoded.id),
    ),
  })),
);

const evidenceLayer = Layer.mergeAll(
  evidenceFetcherHttpLayer.pipe(Layer.provide([FetchHttpClient.layer, defaultNetworkPolicyLayer])),
  codecsBrowserLayer,
  webCryptoLayer,
);

type EvidenceError =
  | Effect.Error<ReturnType<typeof requestOcsp>>
  | Effect.Error<ReturnType<typeof requestTimestampForImprint>>;
type BrowserContractError = LocalError | ParsersError | ValidationError | EvidenceError;

const evidence: RuntimeContractEvidence<BrowserContractError> = {
  ocsp: (input) => requestOcsp(input).pipe(Effect.provide(evidenceLayer)),
  crl: (url) =>
    Effect.gen(function* () {
      const fetcher = yield* EvidenceFetcher;
      return yield* fetcher.crl(url);
    }).pipe(Effect.provide(evidenceLayer)),
  timestamp: (input) =>
    requestTimestampForImprint({ ...input, hashAlgorithm: "sha256" }).pipe(
      Effect.provide(evidenceLayer),
    ),
};

afterAll(() => commands.stopRuntimeContractPkis());

describe.each(assemblies)("shared runtime contract on %s", (_, assemble) => {
  it.for(runtimeContractCases)("%s", { timeout: 60_000 }, ([, run], { signal }) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const [ecpf, brandFont] = yield* Effect.all([download(ecpfUrl), download(brandFontUrl)]);
        const service = yield* LocalClient;
        expect(yield* service.onlineValidation).toBe(true);
        const client: RuntimeContractClient<BrowserContractError> = service;
        yield* run(client, {
          ecpf,
          brandFont,
          pki,
          evidence,
          trustedClient: (trustStore) =>
            trustedWorker(trustStore).pipe(
              Effect.flatMap((worker) => Layer.build(localClientLayer(assemble(worker)))),
              Effect.map((context): RuntimeContractClient<BrowserContractError> =>
                Context.get(context, LocalClient),
              ),
            ),
        });
      }).pipe(Effect.scoped, Effect.provide(localClientLayer(assemble(toolsWorker)))),
      { signal },
    ),
  );
});
