import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Effect, Exit, Layer, ManagedRuntime, Redacted, Ref, Schema } from "effect";
import { FetchHttpClient } from "effect/http";
import { afterAll, describe, expect, it } from "vitest";
import { validateDocument } from "../dist/document-validation.js";
import { A1Sessions, Documents, PdfEngine } from "../dist/engine.js";
import { PdfSignatures, withA1 } from "../dist/pdf-signatures.js";
import { PdfVerification, pdfVerificationLayer } from "../dist/pdf-verification.js";
import { stampResolverLayer } from "../dist/pdf-stamps.js";
import { stampConfig } from "../dist/stamp.js";
import { PdfFitOptionsSchema } from "../dist/rpc.js";
import { evidenceFetcherHttpLayer, networkPolicyLayer } from "../dist/evidence-fetcher.js";
import {
  nodePdfEngineLayer,
  nodePdfSigningLayer,
  nodeValidationLayer,
  withRegisteredFonts,
} from "../dist/wasm/node.js";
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
    const unreadable = await connected.runPromise(
      validateDocument(new TextEncoder().encode("%PDF-1.7\n%%EOF"), { mode: "offline" }),
    );
    expect(unreadable.issues.map(({ code }) => code)).toEqual(["unreadableDocument"]);

    await using isolated = ManagedRuntime.make(nodeValidationLayer({ network: false }));
    const failure = await isolated.runPromise(
      Effect.flip(
        validateDocument(pdf, { mode: "online", network: { hosts: ["signature-kit.invalid"] } }),
      ),
    );
    expect(failure).toMatchObject({ _tag: "ValidationError", code: "networkUnavailable" });
  });

  it("fails with invalidTrustAnchor for a custom trust anchor that is not a certificate", async () => {
    const pdf = await fixture("tooling/testing/fixtures/cosign/cosigned.pdf");
    const der = new Uint8Array([0x30, 0x03, 0x02, 0x01, 0x00]);
    await using runtime = ManagedRuntime.make(
      nodeValidationLayer({
        network: false,
        trustStore: {
          id: "external",
          version: "1",
          source: "fixtures",
          retrievedAt: "2026-12-08",
          anchors: [
            {
              id: "external",
              name: "External",
              kind: "custom",
              certificate: Buffer.from(der).toString("base64"),
              sha256: createHash("sha256").update(der).digest("hex"),
              notAfter: "2036-11-22T00:00:00.000Z",
            },
          ],
        },
      }),
    );
    const failure = await runtime.runPromise(
      Effect.flip(validateDocument(pdf, { mode: "offline" })),
    );
    expect(failure).toMatchObject({ _tag: "ValidationError", code: "invalidTrustAnchor" });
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

  it("signs PDFs with a custom stamp fontFamily via withRegisteredFonts in Node", async () => {
    const [pdf, pfx, fontBytes] = await Promise.all([
      fixture("crates/pdf/tests/fixtures/pdf/helvetica-winansi.pdf"),
      fixture("tooling/testing/fixtures/cosign/ecpf.p12"),
      fixture("packages/engine/assets/fonts/IBMPlexSans-Regular.ttf"),
    ]);
    const customLayer = stampResolverLayer.pipe(
      Layer.provideMerge(
        withRegisteredFonts([
          { family: "BrandCustom", weight: 400, style: "normal", bytes: fontBytes },
          { family: "BrandCustom", weight: 700, style: "normal", bytes: fontBytes },
        ]),
      ),
      Layer.provideMerge(nodePdfSigningLayer),
    );
    await using runtime = ManagedRuntime.make(customLayer);
    const signed = await runtime.runPromise(
      withA1({ pfx: Redacted.make(pfx), password: Redacted.make("changeit") }, (signer) =>
        signer.signPdf({
          pdf,
          field: { kind: "lastPage", size: { width: 220, height: 70 } },
          stamp: { ...stampConfig("classic"), fontFamily: "BrandCustom" },
        }),
      ),
    );
    expect(signed.pdf.byteLength).toBeGreaterThan(pdf.byteLength);
    expect(signed.receipt.fieldName).toBeDefined();
  });
});

describe("nodePdfSigningLayer contracts", () => {
  it("signs, verifies and notifies release subscribers for every revision the signing path frees", async () => {
    const [pdf, pfx] = await Promise.all([
      fixture("crates/pdf/tests/fixtures/pdf/helvetica-winansi.pdf"),
      fixture("tooling/testing/fixtures/cosign/ecpf.p12"),
    ]);
    await using runtime = ManagedRuntime.make(
      Layer.provideMerge(pdfVerificationLayer, nodePdfSigningLayer),
    );
    const { released, signed, verified, keys } = await runtime.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const documents = yield* Documents;
          const released = yield* Ref.make<ReadonlyArray<string>>([]);
          yield* documents.onRelease((handle) =>
            Ref.update(released, (handles) => [...handles, handle]),
          );
          yield* (yield* PdfSignatures).prewarm;
          const prewarmed = (yield* Ref.get(released)).length;
          const signed = yield* withA1(
            { pfx: Redacted.make(pfx), password: Redacted.make("changeit") },
            (signer) =>
              signer.signPdf({
                pdf,
                field: { kind: "lastPage", size: { width: 220, height: 70 } },
                stamp: stampConfig("classic"),
              }),
          );
          const reopened = yield* documents.open(signed.pdf);
          const verified = yield* (yield* PdfVerification).verify(reopened);
          yield* documents.release(reopened.handle);
          return {
            released: { prewarmed, total: yield* Ref.get(released) },
            signed,
            verified,
            keys: Object.keys(yield* A1Sessions).sort(),
          };
        }),
      ),
    );
    expect(keys).toEqual(["close", "details", "open", "validate"]);
    expect(released.prewarmed).toBeGreaterThanOrEqual(1);
    expect(released.total.length).toBeGreaterThanOrEqual(released.prewarmed + 4);
    expect(new Set(released.total).size).toBe(released.total.length);
    expect(signed.pdf.byteLength).toBeGreaterThan(pdf.byteLength);
    expect(verified.signatures[0]).toMatchObject({ integrity: "valid" });
  });
});
