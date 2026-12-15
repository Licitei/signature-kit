import { readFile } from "node:fs/promises";
import { Effect, Exit, Layer, ManagedRuntime, Schema } from "effect";
import { FetchHttpClient } from "effect/http";
import { afterAll, describe, expect, it } from "vitest";
import { validateDocument } from "../dist/document-validation.js";
import { Documents, PdfEngine } from "../dist/engine.js";
import { PdfFitOptionsSchema } from "../dist/rpc.js";
import { evidenceFetcherHttpLayer, networkPolicyLayer } from "../dist/evidence-fetcher.js";
import { nodePdfEngineLayer, nodeValidationLayer } from "../dist/wasm/node.js";
import { localHttpServer } from "../../../tooling/testing/local-http.js";

const fixture = (path: string) =>
  readFile(new URL(`../../../${path}`, import.meta.url)).then((bytes) => new Uint8Array(bytes));

describe("nodePdfEngineLayer", () => {
  const runtime = ManagedRuntime.make(nodePdfEngineLayer);
  afterAll(() => runtime.dispose());

  it("returns the source revision when it already fits the signature budget", async () => {
    const pdf = await fixture("crates/pdf/tests/fixtures/pdf/helvetica-winansi.pdf");
    await runtime.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const documents = yield* Documents;
          const engine = yield* PdfEngine;
          const source = yield* Effect.acquireRelease(documents.open(pdf), ({ handle }) =>
            documents.release(handle).pipe(Effect.orDie),
          );
          const fits = yield* Effect.scoped(
            engine.fitPdf(source, {
              maxBytes: pdf.byteLength + 32_768,
              reserveSignature: 32_768,
            }),
          );
          expect(fits).toEqual({
            parts: [{ revision: source, overBudget: false }],
            achieved: true,
          });
          const reserved = yield* Effect.scoped(
            engine.fitPdf(source, { maxBytes: pdf.byteLength + 10, reserveSignature: 20 }),
          );
          expect(reserved.parts).toHaveLength(1);
          expect(reserved.parts[0]?.revision.handle).not.toBe(source.handle);
          expect(reserved.achieved).toBe(
            (reserved.parts[0]?.revision.byteLength ?? Infinity) <= pdf.byteLength - 10,
          );
          expect(yield* documents.export(source.handle)).toEqual(pdf);
        }),
      ),
    );
  });

  it("rejects a signature reserve that consumes the whole budget", () => {
    const decode = Schema.decodeUnknownExit(PdfFitOptionsSchema);
    expect(Exit.isFailure(decode({ maxBytes: 100, reserveSignature: 100 }))).toBe(true);
    expect(Exit.isSuccess(decode({ maxBytes: 100, reserveSignature: 99 }))).toBe(true);
  });
});

describe("nodeValidationLayer", () => {
  it("validates signed PDFs offline and wires online evidence on demand", async () => {
    const pdf = await fixture("tooling/testing/fixtures/cosign/cosigned.pdf");
    await using connected = ManagedRuntime.make(nodeValidationLayer());
    const offline = await connected.runPromise(validateDocument(pdf, { mode: "offline" }));
    expect(offline.signatures.map(({ integrity }) => integrity.status)).toEqual([
      "intact",
      "intact",
    ]);
    const online = await connected.runPromise(
      validateDocument(pdf, {
        mode: "online",
        network: { hosts: ["signature-kit.invalid"], maxFetches: 0 },
      }),
    );
    expect(online.signatures).toHaveLength(2);

    await using isolated = ManagedRuntime.make(nodeValidationLayer({ network: false }));
    const failure = await isolated.runPromise(
      Effect.flip(
        validateDocument(pdf, { mode: "online", network: { hosts: ["signature-kit.invalid"] } }),
      ),
    );
    expect(failure).toMatchObject({ _tag: "ValidationError", code: "networkUnavailable" });
  });

  it("stays offline with network: false even when an outer EvidenceFetcher is provided", async () => {
    const pdf = await fixture("tooling/testing/fixtures/cosign/cosigned.pdf");
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const server = yield* localHttpServer(async () => ({
            status: 200,
            headers: { "content-type": "application/pkix-crl" },
            body: new Uint8Array([0x30, 0x00]),
          }));
          const host = new URL(server.baseUrl).hostname;
          const ambient = evidenceFetcherHttpLayer.pipe(
            Layer.provide([FetchHttpClient.layer, networkPolicyLayer({ allowPrivateHosts: true })]),
          );
          const failure = yield* Effect.flip(
            validateDocument(pdf, { mode: "online", network: { hosts: [host] } }).pipe(
              Effect.provide(nodeValidationLayer({ network: false })),
              Effect.provide(ambient),
            ),
          );
          expect(failure).toMatchObject({ _tag: "ValidationError", code: "networkUnavailable" });
          expect(server.requests).toEqual([]);
        }),
      ),
    );
  });
});
