import { Effect } from "effect";
import { isSignatureKitError } from "@signature-kit/engine/errors";
import { it } from "@effect/vitest";
import { expect } from "vitest";
import type { Plugin } from "vite";
import {
  createAnonymousPostHogSink,
  createSignatureKit,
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

it("constructs lazy kits and closes owned controllers with runtimeClosed errors", async () => {
  const lifecycle: string[] = [];
  await using kit = createSignatureKit({ onLifecycle: ({ type }) => lifecycle.push(type) });
  const viewer = kit.viewer.create({ source: new Uint8Array() });
  expect(viewer.getState()).toMatchObject({ status: "idle", validation: { status: "idle" } });
  await kit.dispose();
  expect(lifecycle).toEqual([]);
  expect(viewer.getState().closed).toBe(true);
  const rejection = (promise: Promise<unknown>) =>
    promise.then(
      () => expect.fail("Expected a runtimeClosed rejection"),
      (error: unknown) => {
        expect(isSignatureKitError(error)).toBe(true);
        expect(error).toMatchObject({ _tag: "LocalError", code: "runtimeClosed" });
      },
    );
  await rejection(kit.signer.prewarm());
  await rejection(kit.runPromise(Effect.void));
  await rejection(viewer.open());
  const late = kit.viewer.create({ source: new Uint8Array() });
  expect(late.getState().closed).toBe(true);
  await rejection(late.open());
  await rejection(kit.thumbnails.create({ source: new Uint8Array() }).acquire(0));
});

it("rejects telemetry hosts that are not HTTPS unless loopback is explicitly allowed", () => {
  expect(() => createAnonymousPostHogSink({ apiKey: "key", host: "http://example.com" })).toThrow(
    "Schema validation failed",
  );
  expect(() =>
    createAnonymousPostHogSink({
      apiKey: "key",
      host: "http://example.com",
      allowInsecureLocalhost: true,
    }),
  ).toThrow("Schema validation failed");
  expect(() => createAnonymousPostHogSink({ apiKey: "key", host: "http://127.0.0.1:1" })).toThrow(
    "Schema validation failed",
  );
  for (const host of ["http://127.0.0.1:1", "http://localhost:1", "http://[::1]:1"])
    expect(
      createAnonymousPostHogSink({ apiKey: "key", host, allowInsecureLocalhost: true }),
    ).toBeTypeOf("function");
  expect(createAnonymousPostHogSink({ apiKey: "key", host: "https://example.com" })).toBeTypeOf(
    "function",
  );
});

it.live("rejects unknown fields and worker events and sends only anonymous product metrics", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const server = yield* localHttpServer(async () => ({ status: 204 }));
      const sink = createAnonymousPostHogSink({
        apiKey: "public-key",
        host: server.baseUrl,
        appVersion: "2.1.0",
        allowInsecureLocalhost: true,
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
