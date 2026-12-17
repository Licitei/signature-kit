import { expect, it, onTestFinished } from "vitest";
import { commands } from "vitest/browser";
import { Effect, ManagedRuntime } from "effect";
import { LocalClient } from "@signature-kit/browser";
import { localClientLayer } from "@signature-kit/browser/client";
import { createPages } from "../../../tooling/testing/fixtures/local/pdf.js";

const deadlineWorker = () =>
  new Worker(new URL("./wasm-deadline.worker.ts", import.meta.url), { type: "module" });

it("applies the worker's configured download deadline to a call that joins the PDF core prefetch and recovers", async () => {
  await commands.stallWasmDownload("stall", "signature-kit.wasm");
  onTestFinished(async () => {
    await commands.stallWasmDownload("release", "signature-kit.wasm");
  });
  await using runtime = ManagedRuntime.make(localClientLayer(deadlineWorker));
  const client = await runtime.runPromise(Effect.service(LocalClient));
  const revision = await runtime.runPromise(client.openDocument(createPages(2)));
  const started = performance.now();
  const failure = await runtime.runPromise(Effect.flip(client.inspectPdf(revision.handle)));
  const elapsed = performance.now() - started;
  expect([failure._tag, failure.code, failure.pdfCode]).toEqual([
    "LocalError",
    "pdfInspectFailed",
    "pdfCore.WASM_LOAD_TIMEOUT",
  ]);
  expect(elapsed).toBeLessThan(5_000);
  expect(await commands.stallWasmDownload("release", "signature-kit.wasm")).toBe(1);
  expect((await runtime.runPromise(client.inspectPdf(revision.handle))).pageCount).toBe(2);
}, 20_000);
