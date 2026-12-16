import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { Effect, Exit, Layer, ManagedRuntime, Redacted, Ref, Schema, Scope } from "effect";
import { FetchHttpClient } from "effect/http";
import { afterAll, describe, expect, it } from "vitest";
import { composeDocument, Document, Page, Text } from "../dist/compose.js";
import { DocumentValidation, validateDocument } from "../dist/document-validation.js";
import { A1Sessions, Documents, LocalRuntime, PdfEngine } from "../dist/engine.js";
import { PdfSignatures, withA1 } from "../dist/pdf-signatures.js";
import { PdfVerification } from "../dist/pdf-verification.js";
import { stampConfig } from "../dist/stamp.js";
import { PdfFitOptionsSchema } from "../dist/rpc.js";
import type { LocalError, RevisionRef } from "../dist/rpc.js";
import type { ComposeError } from "../dist/errors.js";
import type { ValidationError } from "../dist/document-validation.js";
import { evidenceFetcherHttpLayer, networkPolicyLayer } from "../dist/evidence-fetcher.js";
import {
  nodeComposeLayer,
  nodeParsersLayer,
  nodePdfCoreLayer,
  nodePdfEngineLayer,
  nodePdfSigningLayer,
  nodeValidationLayer,
  PdfCore,
  PdfCoreErrorCodeValue,
  pdfCoreFileSource,
} from "../dist/wasm/node.js";
import type { NodeValidationOptions } from "../dist/wasm/node.js";
import { localHttpServer } from "../../../tooling/testing/local-http.js";
import { runRuntimeContract } from "../../../tooling/testing/runtime-contract.js";
import { extractTextWithPdf } from "../dist/extract-text.js";
import type { ParsersError } from "../dist/wasm/parsers.js";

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
    await using connected = ManagedRuntime.make(nodeValidationLayer({ network: {} }));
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

    await using isolated = ManagedRuntime.make(nodeValidationLayer());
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

  it("stays offline without network options even when an outer EvidenceFetcher is provided", async () => {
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
              Effect.provide(nodeValidationLayer()),
              Effect.provide(ambient),
            ),
          );
          expect(failure).toMatchObject({ _tag: "ValidationError", code: "networkUnavailable" });
          expect(server.requests).toEqual([]);
        }),
      ),
    );
  });

  it("signs PDFs with a custom stamp fontFamily registered through nodePdfSigningLayer({ fonts })", async () => {
    const [pdf, pfx, fontBytes] = await Promise.all([
      fixture("crates/pdf/tests/fixtures/pdf/helvetica-winansi.pdf"),
      fixture("tooling/testing/fixtures/cosign/ecpf.p12"),
      fixture("packages/engine/assets/fonts/IBMPlexSans-Regular.ttf"),
    ]);
    const customLayer = nodePdfSigningLayer({
      fonts: [
        { family: "BrandCustom", weight: 400, style: "normal", bytes: fontBytes },
        { family: "BrandCustom", weight: 700, style: "normal", bytes: fontBytes },
      ],
    });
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
    await using runtime = ManagedRuntime.make(nodePdfSigningLayer());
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

describe("node layer composition", () => {
  const orders = [
    ["signing first", () => Layer.merge(nodePdfSigningLayer(), nodeValidationLayer())],
    ["validation first", () => Layer.merge(nodeValidationLayer(), nodePdfSigningLayer())],
  ] as const;

  it.each(orders)(
    "composes, signs, validates and releases through one document store (%s)",
    async (_, layer) => {
      const pfx = await fixture("tooling/testing/fixtures/cosign/ecpf.p12");
      await using runtime = ManagedRuntime.make(layer());
      const { instanceId } = await runtime.runPromise(Effect.service(LocalRuntime));
      const documents = await runtime.runPromise(Effect.service(Documents));
      const handles = await runtime.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const release = ({ handle }: RevisionRef) =>
              documents.release(handle).pipe(Effect.orDie);
            const composed = yield* composeDocument(Document(Page([Text("Node parity")])));
            expect(composed.buffer).toBeInstanceOf(ArrayBuffer);
            const source = yield* Effect.acquireRelease(documents.open(composed), release);
            expect(source.handle.startsWith(`${instanceId}/`)).toBe(true);
            const signed = yield* withA1(
              { pfx: Redacted.make(pfx), password: Redacted.make("changeit") },
              (signer) =>
                Effect.flatMap(documents.export(source.handle), (pdf) =>
                  signer.signPdf({
                    pdf,
                    field: { kind: "lastPage", size: { width: 220, height: 70 } },
                    stamp: "classic",
                  }),
                ),
            );
            expect(signed.pdf.buffer).toBeInstanceOf(ArrayBuffer);
            expect(signed.receipt.signedRevision.handle.startsWith(`${instanceId}/`)).toBe(true);
            const revision = yield* Effect.acquireRelease(documents.open(signed.pdf), release);
            const report = yield* (yield* DocumentValidation).validate(revision, {
              mode: "offline",
            });
            expect(report.signatures.map(({ integrity }) => integrity.status)).toEqual(["intact"]);
            return [source.handle, revision.handle] as const;
          }),
        ),
      );
      for (const handle of handles)
        await expect(runtime.runPromise(documents.export(handle))).rejects.toMatchObject({
          code: "unknownHandle",
        });
    },
  );

  it("reads PDF ranges through pdfCoreFileSource and closes the file with its scope", async () => {
    const url = new URL("../../../crates/pdf/tests/fixtures/pdf/links.pdf", import.meta.url);
    const pdf = new Uint8Array(await readFile(url));
    await using runtime = ManagedRuntime.make(nodePdfCoreLayer);
    const scope = await runtime.runPromise(Scope.make());
    const source = await runtime.runPromise(
      pdfCoreFileSource(fileURLToPath(url)).pipe(Scope.provide(scope)),
    );
    expect(source.size).toBe(pdf.byteLength);
    expect(await runtime.runPromise(source.read(10, 32))).toEqual(pdf.subarray(10, 42));
    expect(await runtime.runPromise(source.read(pdf.byteLength - 8, 64))).toEqual(
      pdf.subarray(pdf.byteLength - 8),
    );
    const firstRead = source.read(0, 5);
    const first = await runtime.runPromise(firstRead);
    const second = await runtime.runPromise(firstRead);
    second.fill(0);
    expect(first).toEqual(pdf.subarray(0, 5));
    const options = { pageIndexes: [0], format: "markdown" } as const;
    const text = await runtime.runPromise(
      Effect.gen(function* () {
        const core = yield* PdfCore;
        const document = yield* core.openLazy(source);
        const lazy = yield* document.text(options);
        expect(lazy).toEqual(yield* core.text(pdf, options));
        return lazy;
      }).pipe(Effect.scoped),
    );
    expect(text.length).toBeGreaterThan(0);
    await runtime.runPromise(Scope.close(scope, Exit.void));
    await expect(runtime.runPromise(source.read(0, 8))).rejects.toMatchObject({
      code: PdfCoreErrorCodeValue.rangeReadFailed,
    });
  });
});

it("passes the shared runtime contract through the Node layers", async () => {
  const pfx = await fixture("tooling/testing/fixtures/local/ecpf.p12");
  const layer = Layer.mergeAll(nodePdfSigningLayer(), nodeValidationLayer(), nodeParsersLayer);
  await using runtime = ManagedRuntime.make(layer);
  await runtime.runPromise(
    Effect.gen(function* () {
      const documents = yield* Documents;
      const verification = yield* PdfVerification;
      const validation = yield* DocumentValidation;
      const context = yield* Effect.context<Layer.Success<typeof layer>>();
      const local = Effect.provideContext(context);
      yield* runRuntimeContract<ComposeError | LocalError | ParsersError | ValidationError>(
        {
          compose: (document) =>
            Effect.flatMap(composeDocument(document).pipe(local), documents.open),
          open: (bytes) => documents.open(bytes),
          export: documents.export,
          release: documents.release,
          signA1: (credentials, document) =>
            withA1(credentials, (signer) => signer.signPdf(document)).pipe(
              Effect.map(({ pdf }) => pdf),
              local,
            ),
          verify: (revision) => verification.verify(revision),
          validateOffline: (revision) => validation.validate(revision, { mode: "offline" }),
          extractText: (bytes) => extractTextWithPdf(bytes).pipe(local),
        },
        pfx,
      );
    }),
  );
});

describe("node layer configuration", () => {
  it.each([
    ["network: false", '{"network":false}'],
    ["an unknown option", '{"netwrok":{}}'],
  ])("rejects %s as a defect instead of choosing a validation mode", async (_, json) => {
    const pdf = await fixture("tooling/testing/fixtures/cosign/cosigned.pdf");
    const options: NodeValidationOptions = JSON.parse(json);
    await using runtime = ManagedRuntime.make(nodeValidationLayer(options));
    const exit = await runtime.runPromiseExit(
      validateDocument(pdf, {
        mode: "online",
        network: { hosts: ["signature-kit.invalid"], maxFetches: 0 },
      }),
    );
    expect(Exit.hasDies(exit)).toBe(true);
  });

  const signingWithFamily = (family: string, bytes: Uint8Array) =>
    nodePdfSigningLayer({
      fonts: [
        { family, weight: 400, style: "normal", bytes },
        { family, weight: 700, style: "normal", bytes },
      ],
    });

  it.each([
    ["BrandA then BrandB", "BrandA", "BrandB"],
    ["BrandB then BrandA", "BrandB", "BrandA"],
  ])("keeps one stamp resolver per signing layer when merged (%s)", async (_, first, last) => {
    const [pdf, pfx, fontBytes] = await Promise.all([
      fixture("crates/pdf/tests/fixtures/pdf/helvetica-winansi.pdf"),
      fixture("tooling/testing/fixtures/cosign/ecpf.p12"),
      fixture("packages/engine/assets/fonts/IBMPlexSans-Regular.ttf"),
    ]);
    await using runtime = ManagedRuntime.make(
      Layer.merge(signingWithFamily(first, fontBytes), signingWithFamily(last, fontBytes)),
    );
    const signed = await runtime.runPromise(
      withA1({ pfx: Redacted.make(pfx), password: Redacted.make("changeit") }, (signer) =>
        signer.signPdf({
          pdf,
          field: { kind: "lastPage", size: { width: 220, height: 70 } },
          stamp: { ...stampConfig("classic"), fontFamily: last },
        }),
      ),
    );
    const report = await runtime.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const documents = yield* Documents;
          const revision = yield* Effect.acquireRelease(documents.open(signed.pdf), ({ handle }) =>
            documents.release(handle).pipe(Effect.orDie),
          );
          return yield* (yield* PdfVerification).verify(revision);
        }),
      ),
    );
    expect(report.signatures.map(({ integrity }) => integrity)).toEqual(["valid"]);
  });

  it("composes with nodeComposeLayer alone", async () => {
    await using runtime = ManagedRuntime.make(nodeComposeLayer);
    const pdf = await runtime.runPromise(composeDocument(Document(Page([Text("Compose only")]))));
    expect(new TextDecoder().decode(pdf.subarray(0, 5))).toBe("%PDF-");
  });
});
