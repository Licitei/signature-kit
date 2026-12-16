import { readFile } from "node:fs/promises";
import {
  Duration,
  Effect,
  Exit,
  Fiber,
  Layer,
  ManagedRuntime,
  Redacted,
  Result,
  Scope,
} from "effect";
import type * as RpcClient from "effect/rpc/RpcClient";
import * as RpcTest from "effect/rpc/RpcTest";
import type { RpcClientError } from "effect/rpc/RpcClientError";
import { describe, expect, it } from "vitest";
import { composeDocumentInput } from "../dist/compose-input.js";
import { Document, Page, Text } from "../dist/compose.js";
import { LocalServerRpcs } from "../dist/rpc.js";
import type { RegisteredFont } from "../dist/rpc.js";
import { Documents } from "../dist/engine.js";
import { extractTextWithPdf } from "../dist/extract-text.js";
import { signingOptions } from "../dist/rpc-signing.js";
import { nodeComposeLayer, nodeParsersLayer, nodePdfCoreLayer } from "../dist/wasm/node.js";
import { nodeHandlersLayer } from "./node-rpc-server.ts";

const fixture = (path: string) =>
  readFile(new URL(`../../../${path}`, import.meta.url)).then((bytes) => new Uint8Array(bytes));

const local = <A, E>(effect: Effect.Effect<A, E | RpcClientError>) =>
  effect.pipe(Effect.catchTag("RpcClientError", (error) => Effect.die(error)));

describe("composeDocumentInput", () => {
  it("composes markdown with a letterhead and signatories outside the browser worker", async () => {
    await using runtime = ManagedRuntime.make(
      Layer.mergeAll(nodeComposeLayer, nodeParsersLayer, nodePdfCoreLayer),
    );
    const text = await runtime.runPromise(
      Effect.gen(function* () {
        const pdf = yield* composeDocumentInput(
          {
            markdown: "Licitação confidencial\n\nCláusula primeira",
            letterhead: {
              design: "minimal",
              brand: { name: "Exemplo", typography: { body: "Plex Serif" } },
            },
            signatories: [
              { id: "one", name: "Primeiro" },
              { id: "two", name: "Segundo" },
            ],
          },
          [],
        );
        return yield* extractTextWithPdf(new Uint8Array(pdf));
      }),
    );
    expect(text.text).toContain("Licitação confidencial");
    expect(text.text).toContain("Cláusula primeira");
    expect(text.text).toContain("Primeiro");
    expect(text.text).toContain("Segundo");
  });
});

describe("RegisterFonts", () => {
  const font = (bytes: Uint8Array<ArrayBuffer>, index: number): RegisteredFont => ({
    family: `Family ${index}`,
    weight: 400,
    style: "normal",
    bytes: bytes.slice(),
  });

  it("merges concurrent registrations atomically and rejects merges past the replay limit", async () => {
    const bytes = await fixture("packages/engine/assets/fonts/Geist-Regular.ttf");
    await Effect.gen(function* () {
      const client = yield* RpcTest.makeClient(LocalServerRpcs);
      const batch = (from: number) =>
        Array.from({ length: 30 }, (_, index) => font(bytes, from + index));
      const composes = (family: string) =>
        local(
          client.PdfComposeDocument({
            document: Document(Page([Text("Hello")])),
            options: { theme: { fontFamily: family } },
          }),
        ).pipe(
          Effect.as(true),
          Effect.catchTag("LocalError", () => Effect.succeed(false)),
        );
      yield* Effect.all(
        [
          local(client.RegisterFonts({ fonts: batch(0) })),
          local(client.RegisterFonts({ fonts: batch(30) })),
        ],
        { concurrency: "unbounded" },
      );
      expect(
        yield* Effect.flip(
          local(client.RegisterFonts({ fonts: [font(bytes, 60), font(bytes, 0)] })),
        ),
      ).toMatchObject({ _tag: "LocalError", code: "pdfComposeFailed", composeCode: "invalidFont" });
      yield* local(client.RegisterFonts({ fonts: [font(bytes, 0)] }));
      expect(
        yield* Effect.all([composes("Family 0"), composes("Family 59"), composes("Family 60")]),
      ).toEqual([true, true, false]);
    }).pipe(Effect.scoped, Effect.provide(nodeHandlersLayer), Effect.runPromise);
  });
});

describe("signing handler ownership", () => {
  const serve = <A, E>(
    body: (
      client: RpcClient.FromGroup<typeof LocalServerRpcs>,
      services: { readonly documents: Documents["Service"]; readonly pdf: Uint8Array<ArrayBuffer> },
    ) => Effect.Effect<A, E, Scope.Scope>,
  ) =>
    Effect.gen(function* () {
      const pdf = yield* Effect.promise(() =>
        fixture("crates/pdf/tests/fixtures/pdf/helvetica-winansi.pdf"),
      );
      const client = yield* RpcTest.makeClient(LocalServerRpcs);
      return yield* body(client, { documents: yield* Documents, pdf });
    }).pipe(Effect.scoped, Effect.provide(nodeHandlersLayer), Effect.runPromise);
  const steps = Array.from({ length: 60 }, (_, index) => index);
  const interruptAfter = <A, E>(step: number, request: Effect.Effect<A, E>) =>
    Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(request);
      yield* step < 40
        ? Effect.yieldNow.pipe(Effect.repeat({ times: step }))
        : Effect.sleep(Duration.millis(step - 39));
      yield* Fiber.interrupt(fiber);
      const exit = yield* Fiber.await(fiber);
      yield* Effect.sleep("5 millis");
      return exit;
    });
  const signingSession = (client: RpcClient.FromGroup<typeof LocalServerRpcs>) =>
    Effect.promise(() => fixture("tooling/testing/fixtures/local/ecpf.p12")).pipe(
      Effect.flatMap((pfx) =>
        local(client.A1Open({ pfx: Redacted.make(pfx), password: Redacted.make("changeit") })),
      ),
    );
  const prepareOptions = (session: Effect.Success<ReturnType<typeof signingSession>>) => {
    const options = signingOptions(
      {
        field: { kind: "lastPage", size: { width: 220, height: 70 } },
        stamp: "classic",
      },
      session,
    );
    return options === undefined
      ? Effect.die("Expected signing options.")
      : Effect.succeed(options);
  };
  const preparing = (client: RpcClient.FromGroup<typeof LocalServerRpcs>, pdf: Uint8Array) =>
    Effect.gen(function* () {
      const options = yield* prepareOptions(yield* signingSession(client));
      const open = local(client.DocumentsOpen({ bytes: pdf.slice() }));
      return { open, options };
    });

  it("abandons only undelivered receipts when a confirm is interrupted", () =>
    serve((client, { documents, pdf }) =>
      Effect.gen(function* () {
        const { open, options } = yield* preparing(client, pdf);
        const abandoned = yield* Effect.forEach(steps, (step) =>
          Effect.gen(function* () {
            const revision = yield* open;
            const { preparationId } = yield* local(client.PdfPrepare({ revision, options }));
            const exit = yield* interruptAfter(step, local(client.PdfConfirm({ preparationId })));
            const retried = yield* Effect.result(local(client.PdfConfirm({ preparationId })));
            if (Result.isSuccess(retried)) {
              const signed = yield* documents.export(retried.success.signedRevision.handle);
              expect(signed.byteLength).toBeGreaterThan(pdf.byteLength);
              if (Exit.isSuccess(exit))
                expect(retried.success.signedRevision.handle).toBe(
                  exit.value.signedRevision.handle,
                );
              return false;
            }
            expect(Exit.isSuccess(exit)).toBe(false);
            expect(retried.failure).toMatchObject({ code: "preparationUnknown" });
            return true;
          }),
        );
        expect(abandoned).toContain(true);
      }),
    ));

  it("keeps a delivered receipt when a duplicate confirm is interrupted", () =>
    serve((client, { documents, pdf }) =>
      Effect.gen(function* () {
        const { open, options } = yield* preparing(client, pdf);
        yield* Effect.forEach(steps, (step) =>
          Effect.gen(function* () {
            const revision = yield* open;
            const { preparationId } = yield* local(client.PdfPrepare({ revision, options }));
            const first = yield* Effect.forkChild(local(client.PdfConfirm({ preparationId })));
            yield* interruptAfter(step, local(client.PdfConfirm({ preparationId })));
            const receipt = yield* Fiber.join(first);
            yield* documents.export(receipt.signedRevision.handle);
            const retried = yield* local(client.PdfConfirm({ preparationId }));
            expect(retried.signedRevision.handle).toBe(receipt.signedRevision.handle);
          }),
        );
      }),
    ));

  it("keeps the receipt of a waiting confirm when the first confirm is interrupted", () =>
    serve((client, { documents, pdf }) =>
      Effect.gen(function* () {
        const { open, options } = yield* preparing(client, pdf);
        yield* Effect.forEach(steps, (step) =>
          Effect.gen(function* () {
            const revision = yield* open;
            const { preparationId } = yield* local(client.PdfPrepare({ revision, options }));
            const first = yield* Effect.forkChild(local(client.PdfConfirm({ preparationId })));
            const second = yield* Effect.forkChild(local(client.PdfConfirm({ preparationId })));
            yield* step < 40
              ? Effect.yieldNow.pipe(Effect.repeat({ times: step }))
              : Effect.sleep(Duration.millis(step - 39));
            yield* Fiber.interrupt(first);
            const receipt = yield* Fiber.join(second);
            yield* Effect.sleep("5 millis");
            yield* documents.export(receipt.signedRevision.handle);
            const retried = yield* local(client.PdfConfirm({ preparationId }));
            expect(retried.signedRevision.handle).toBe(receipt.signedRevision.handle);
          }),
        );
      }),
    ));

  it("keeps a shared preparation when an equivalent prepare is interrupted", () =>
    serve((client, { pdf }) =>
      Effect.gen(function* () {
        const { open, options } = yield* preparing(client, pdf);
        yield* Effect.forEach(steps, (step) =>
          Effect.gen(function* () {
            const revision = yield* open;
            const first = yield* local(client.PdfPrepare({ revision, options }));
            yield* interruptAfter(step, local(client.PdfPrepare({ revision, options })));
            const receipt = yield* local(client.PdfConfirm({ preparationId: first.preparationId }));
            expect(receipt.preparationId).toBe(first.preparationId);
          }),
        );
      }),
    ));

  it("cancels and releases a batch whose prepare is interrupted after it was created", async () => {
    const pdf = await fixture("crates/pdf/tests/fixtures/pdf/helvetica-winansi.pdf");
    const released = new Set<string>();
    const hooks = Scope.makeUnsafe();
    const runtime = ManagedRuntime.make(nodeHandlersLayer);
    const interrupted = await runtime.runPromise(
      Effect.gen(function* () {
        const documents = yield* Documents;
        yield* documents
          .onRelease((handle) => Effect.sync(() => released.add(handle)))
          .pipe(Scope.provide(hooks));
        const client = yield* RpcTest.makeClient(LocalServerRpcs);
        const session = yield* signingSession(client);
        return yield* Effect.forEach(steps, (step) =>
          Effect.gen(function* () {
            const revision = yield* local(client.DocumentsOpen({ bytes: pdf.slice() }));
            const exit = yield* interruptAfter(
              step,
              local(
                client.BatchPrepare({
                  session,
                  documents: [{ itemId: "contract", revision }],
                  template: {
                    field: { kind: "lastPage", size: { width: 220, height: 70 } },
                    policy: "cades",
                    stampConfig: "classic",
                  },
                }),
              ),
            );
            if (Exit.isSuccess(exit)) {
              yield* local(client.BatchCancel({ batchId: exit.value.batchId }));
              yield* local(client.BatchRelease({ batchId: exit.value.batchId }));
            }
            yield* local(client.DocumentsRelease({ handle: revision.handle }));
            return Exit.isFailure(exit);
          }),
        );
      }).pipe(Effect.scoped),
    );
    expect(interrupted).toContain(true);
    const settled = released.size;
    await runtime.dispose();
    expect(released.size).toBe(settled);
    await Effect.runPromise(Scope.close(hooks, Exit.void));
  });
});
