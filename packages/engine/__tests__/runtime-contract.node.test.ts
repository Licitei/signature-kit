import { readFile } from "node:fs/promises";
import { Worker } from "node:worker_threads";
import * as NodeWorker from "@effect/platform-node/NodeWorker";
import { Effect, Layer, Stream } from "effect";
import { FetchHttpClient } from "effect/http";
import * as RpcClient from "effect/rpc/RpcClient";
import type { RpcClientError } from "effect/rpc/RpcClientError";
import { describe, expect, it } from "vitest";
import type { ValidationError } from "../dist/document-validation.js";
import {
  EvidenceFetcher,
  evidenceFetcherHttpLayer,
  requestOcsp,
  requestTimestampForImprint,
} from "../dist/evidence-fetcher.js";
import { LocalServerRpcs, makeWithA1, PROTOCOL_VERSION } from "../dist/rpc.js";
import type {
  A1OpenInput,
  Handle,
  LocalError,
  PreparationId,
  RevisionRef,
  WorkerPrepareOptions,
} from "../dist/rpc.js";
import type { ParsersError } from "../dist/wasm/parsers.js";
import { webCryptoLayer } from "../dist/engine.js";
import type { NodeValidationOptions } from "../dist/wasm/node.js";
import {
  nodeCodecsLayer,
  nodeNetworkPolicyLayer,
  nodePinnedHttpClientLayer,
} from "../dist/wasm/node.js";
import { runtimeContractPki } from "../../../tooling/testing/runtime-contract-pki.js";
import { runtimeContractCases } from "../../../tooling/testing/runtime-contract.js";
import type {
  RuntimeContractClient,
  RuntimeContractEvidence,
  RuntimeContractTrustStore,
} from "../../../tooling/testing/runtime-contract.js";
import { nodeCapabilities } from "./node-rpc-server.ts";

const fixture = (path: string) =>
  Effect.promise(() =>
    readFile(new URL(`../../../${path}`, import.meta.url)).then((bytes) => new Uint8Array(bytes)),
  );

const local = <A, E>(effect: Effect.Effect<A, E | RpcClientError>) =>
  effect.pipe(Effect.catchTag("RpcClientError", (error) => Effect.die(error)));

const evidenceLayer = Layer.mergeAll(
  evidenceFetcherHttpLayer.pipe(
    Layer.provide(nodePinnedHttpClientLayer),
    Layer.provide([FetchHttpClient.layer, nodeNetworkPolicyLayer({ allowPrivateHosts: true })]),
  ),
  nodeCodecsLayer,
  webCryptoLayer,
);

type EvidenceError =
  | Effect.Error<ReturnType<typeof requestOcsp>>
  | Effect.Error<ReturnType<typeof requestTimestampForImprint>>;
type NodeContractError = LocalError | ParsersError | ValidationError | EvidenceError;

const evidence: RuntimeContractEvidence<NodeContractError> = {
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

const workerClient = Effect.gen(function* () {
  const client = yield* RpcClient.make(LocalServerRpcs);
  yield* local(client.Hello({ version: PROTOCOL_VERSION, init: {} }));
  const documents = {
    open: (bytes: Uint8Array) => local(client.DocumentsOpen({ bytes: new Uint8Array(bytes) })),
    export: (handle: Handle) => local(client.DocumentsExport({ handle })),
    release: (handle: Handle) => local(client.DocumentsRelease({ handle })),
  };
  const sessions = {
    open: (input: A1OpenInput) => local(client.A1Open(input)),
    close: (generation?: number) => local(client.A1Close({ generation })),
    details: (session: Parameters<typeof client.A1Details>[0]["session"]) =>
      local(client.A1Details({ session })),
  };
  const signatures = {
    prepare: (revision: RevisionRef, options: WorkerPrepareOptions) =>
      local(client.PdfPrepare({ revision, options })),
    confirm: (preparationId: PreparationId) => local(client.PdfConfirm({ preparationId })),
    release: (preparationId: PreparationId) => local(client.PdfRelease({ preparationId })),
  };
  const contract: RuntimeContractClient<NodeContractError> = {
    composeDocument: (input) => local(client.PdfComposeDocument(input)),
    registerFonts: (fonts) => local(client.RegisterFonts({ fonts })),
    openDocument: documents.open,
    exportDocument: documents.export,
    releaseDocument: documents.release,
    inspectPdf: (handle) => local(client.PdfInspect({ handle })),
    extractText: (bytes) => local(client.ParserExtractText({ bytes })),
    parseCsv: (bytes, options) =>
      local(client.ParserParseCsv({ bytes: new Uint8Array(bytes), options })),
    zipList: (bytes, options) =>
      local(client.ParserZipList({ bytes: new Uint8Array(bytes), options })),
    zipCreate: (entries, options) => local(client.ParserZipCreate({ entries, options })),
    mergePdfs: (sources) => local(client.PdfMerge({ sources })),
    splitPdf: (revision, plan) => local(client.PdfSplit({ revision, plan })),
    withA1: makeWithA1({ withPermit: (effect) => effect }, documents, sessions, signatures),
    openA1: sessions.open,
    readA1: (input) => local(client.A1Read(input)),
    a1Details: sessions.details,
    closeA1: sessions.close,
    preparePdf: signatures.prepare,
    confirmPdf: signatures.confirm,
    releasePdf: signatures.release,
    prepareBatch: (input) => local(client.BatchPrepare(input)),
    confirmBatch: (batchId, selection) => local(client.BatchConfirm({ batchId, selection })),
    batchEvents: (batchId) =>
      client
        .BatchEvents({ batchId })
        .pipe(Stream.catchTag("RpcClientError", (error) => Stream.die(error))),
    batchSnapshot: (batchId) => local(client.BatchSnapshot({ batchId })),
    releaseBatch: (batchId) => local(client.BatchRelease({ batchId })),
    cancelBatch: (batchId) => local(client.BatchCancel({ batchId })),
    retryBatch: (batchId, itemIds) => local(client.BatchRetry({ batchId, itemIds })),
    verifyPdf: (revision, options = {}) => local(client.PdfVerify({ revision, options })),
    validatePdf: (revision, options) => local(client.PdfValidate({ revision, options })),
    addPdfValidationData: (revision, evidence) =>
      local(client.PdfAddValidationData({ revision, evidence })),
    preparePdfDocumentTimestamp: (revision) =>
      local(client.PdfPrepareDocumentTimestamp({ revision })),
    addPdfDocumentTimestamp: (revision, token) =>
      local(client.PdfAddDocumentTimestamp({ revision, token: new Uint8Array(token) })),
  };
  return contract;
});

const nodeWorker = (workerData: NodeValidationOptions | undefined) =>
  RpcClient.layerProtocolWorker({ size: 1 }).pipe(
    Layer.provide(
      NodeWorker.layer(
        () => new Worker(new URL("./rpc-server.worker.ts", import.meta.url), { workerData }),
      ),
    ),
  );
const nodeWorkerLayer = nodeWorker({ network: { allowPrivateHosts: true } });

const trustedClient = (trustStore: RuntimeContractTrustStore) =>
  Layer.build(nodeWorker({ trustStore, network: { allowPrivateHosts: true } })).pipe(
    Effect.flatMap((context) => Effect.provideContext(workerClient, context)),
    Effect.orDie,
  );

describe("shared runtime contract over a Node worker thread", () => {
  it.each([
    ["default options", undefined, false],
    ["a validation network", { network: { allowPrivateHosts: true } }, true],
  ] as const)(
    "negotiates the protocol and advertises the Node capabilities with %s",
    (_, options, onlineValidation) =>
      Effect.runPromise(
        Effect.gen(function* () {
          const client = yield* RpcClient.make(LocalServerRpcs);
          expect(
            yield* Effect.flip(local(client.Hello({ version: PROTOCOL_VERSION + 1 }))),
          ).toMatchObject({ _tag: "LocalError", code: "protocolMismatch" });
          expect(yield* local(client.Hello({ version: PROTOCOL_VERSION, init: {} }))).toMatchObject(
            {
              capabilities: nodeCapabilities,
              offscreenCanvas: false,
              onlineValidation,
            },
          );
        }).pipe(Effect.scoped, Effect.provide(nodeWorker(options))),
      ),
  );

  it("rejects a protocol 24 peer now that the metadata change kind and the search and key derivation limit codes are on the wire", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        expect(PROTOCOL_VERSION).toBe(25);
        const client = yield* RpcClient.make(LocalServerRpcs);
        expect(yield* Effect.flip(local(client.Hello({ version: 24 })))).toMatchObject({
          _tag: "LocalError",
          code: "protocolMismatch",
        });
        expect(yield* local(client.Hello({ version: 25, init: {} }))).toMatchObject({
          version: 25,
        });
      }).pipe(Effect.scoped, Effect.provide(nodeWorker(undefined))),
    ));

  it.for(runtimeContractCases)("%s", { timeout: 60_000 }, ([, run], { signal }) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const [ecpf, brandFont] = yield* Effect.all([
          fixture("tooling/testing/fixtures/local/ecpf.p12"),
          fixture("packages/engine/assets/fonts/Geist-Regular.ttf"),
        ]);
        const client = yield* workerClient;
        yield* run(client, {
          ecpf,
          brandFont,
          evidence,
          trustedClient,
          pki: Effect.map(runtimeContractPki("127.0.0.1"), (pki) => ({
            ...pki,
            requests: Effect.sync(pki.requests),
            identifyingHeaders: Effect.sync(pki.identifyingHeaders),
          })),
        });
      }).pipe(Effect.scoped, Effect.provide(nodeWorkerLayer)),
      { signal },
    ),
  );
});
