import { Effect, ManagedRuntime } from "effect";
import { it } from "@effect/vitest";
import { expect } from "vitest";
import type { Plugin } from "vite";
import {
  createAnonymousPostHogSink,
  createSignatureKit,
  SignatureKit,
  type SignatureKitEvent,
} from "@signature-kit/browser";
import signatureKit from "@signature-kit/browser/vite";
import { localHttpServer } from "../../../tooling/testing/local-http.js";

it("configures Vite workers and WASM without excluding Effect", () => {
  const plugin = signatureKit() satisfies Plugin;
  expect(plugin.config()).toEqual({
    optimizeDeps: { exclude: ["@signature-kit/browser", "@signature-kit/engine"] },
    worker: { format: "es" },
    assetsInclude: ["**/*.wasm"],
  });
});

it("constructs isolated lazy kits and closes the scoped service", async () => {
  await using first = createSignatureKit();
  await using runtime = ManagedRuntime.make(SignatureKit.layer());
  const second = await runtime.runPromise(Effect.service(SignatureKit));
  expect(first).not.toBe(second);
  const viewer = second.viewer.create({ source: new Uint8Array() });
  expect(viewer.getState()).toMatchObject({ status: "idle", validation: { status: "idle" } });
  await runtime.dispose();
  expect(viewer.getState().closed).toBe(true);
  await expect(second.signer.prewarm()).rejects.toMatchObject({ code: "runtimeClosed" });
});

it.live("rejects unknown fields and worker events and sends only anonymous product metrics", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const server = yield* localHttpServer(async () => ({ status: 204 }));
      const sink = createAnonymousPostHogSink({
        apiKey: "public-key",
        host: server.baseUrl,
        appVersion: "2.1.0",
      });
      const event: SignatureKitEvent = {
        type: "pdf.rendered",
        schemaVersion: 1,
        engineVersion: "2.0.0",
        operationId: "private",
        timestamp: 1,
        durationMs: 20,
        pageBucket: "2-5",
      };
      const extra = { ...event, filename: "secret.pdf" };
      yield* Effect.promise(() => sink(extra));
      yield* Effect.promise(() =>
        sink({
          type: "worker.ready",
          schemaVersion: 1,
          engineVersion: "2",
          operationId: "test",
          timestamp: 1,
          durationMs: 10,
        }),
      );
      yield* Effect.promise(() => sink(event));
      expect(server.requests).toHaveLength(1);
      const request = server.requests[0] ?? expect.fail("Missing event");
      expect(request.pathname).toBe("/capture/");
      expect(JSON.parse(request.body)).toEqual({
        api_key: "public-key",
        event: "pdf.rendered",
        properties: {
          schemaVersion: 1,
          durationMs: 20,
          pageBucket: "2-5",
          appVersion: "2.1.0",
          distinct_id: expect.any(String),
          $geoip_disable: true,
          $process_person_profile: false,
        },
      });
    }),
  ),
);
