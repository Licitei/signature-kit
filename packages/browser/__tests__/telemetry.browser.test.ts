import { Effect, Layer, Schema } from "effect";
import { expect, inject, it } from "vitest";
import { commands } from "vitest/browser";
import { LocalClient, localClientLayer } from "../src/client.js";
import { LocalTelemetry } from "@signature-kit/engine/rpc";
import { localTelemetryLayer, summarizeTelemetry } from "@signature-kit/engine/telemetry";
import { localTelemetryOtlpLayer } from "../src/telemetry-otlp.js";
import { paintPage } from "../src/viewer.js";
import { createPages } from "../../../tooling/testing/fixtures/local/pdf.js";

const createTelemetryWorker = () =>
  new Worker(new URL("../src/worker-telemetry.ts", import.meta.url), { type: "module" });
const clientWithTelemetry = localClientLayer(createTelemetryWorker).pipe(
  Layer.provideMerge(localTelemetryLayer()),
);
const offline = Effect.acquireRelease(
  Effect.promise(() => commands.blockLocalRuntimeNetwork(true)),
  () => Effect.promise(() => commands.blockLocalRuntimeNetwork(false)),
);
const collectorPayload = (endpoint: string) =>
  Effect.promise(async () => (await fetch(endpoint)).text());

const OtlpResponse = Schema.fromJsonString(
  Schema.Struct({
    resourceSpans: Schema.Array(
      Schema.Struct({
        scopeSpans: Schema.Array(
          Schema.Struct({
            spans: Schema.Array(
              Schema.Struct({
                name: Schema.String,
                traceId: Schema.String,
                spanId: Schema.String,
                parentSpanId: Schema.optional(Schema.String),
                attributes: Schema.Array(Schema.Struct({ key: Schema.String })),
              }),
            ),
          }),
        ),
      }),
    ),
  }),
);

it("propagates a single trace through offline Chromium and exports the sanitized batch over OTLP", async () => {
  const endpoint = `${inject("localTelemetryCollectorOrigin")}/telemetry-test`;
  await Effect.runPromise(
    Effect.gen(function* () {
      const client = yield* LocalClient;
      const telemetry = yield* LocalTelemetry;
      yield* telemetry.drain;
      yield* client.collectTelemetry();
      yield* telemetry.drain;

      yield* Effect.acquireRelease(
        Effect.promise(() => commands.trackLocalRuntimeRequests("start")),
        () => Effect.promise(() => commands.trackLocalRuntimeRequests("stop")),
      );
      const input = createPages(1);
      const batch = yield* Effect.gen(function* () {
        yield* offline;
        const revision = yield* client.openDocument(input);
        const { handle } = revision;
        expect(yield* client.documentDigest(revision)).toMatch(/^[0-9a-f]{64}$/);
        yield* client.validatePdf(revision, { mode: "offline" });
        const canvas = document.createElement("canvas");
        yield* paintPage(canvas, { handle, pageIndex: 0, scale: 1 }).pipe(
          Effect.withSpan("local.viewer.paintPage", {
            attributes: { filename: "restricted.pdf", holderKind: "111.444.777-35" },
          }),
        );
        yield* client.collectTelemetry();
        const urls = yield* Effect.promise(() => commands.trackLocalRuntimeRequests("read"));
        expect(urls).toEqual([]);
        return yield* telemetry.snapshot;
      }).pipe(Effect.scoped);

      const pageSpan = batch.spans.find(({ name }) => name === "local.viewer.paintPage");
      const rpc = batch.spans.find(({ name }) => name === "local.client.PdfRenderPage");
      const worker = batch.spans.find(({ name }) => name === "local.worker.PdfRenderPage");
      const engine = batch.spans.find(({ name }) => name === "local.pdf.renderPage");
      expect(pageSpan).toBeDefined();
      expect(rpc).toMatchObject({ traceId: pageSpan?.traceId, parentSpanId: pageSpan?.spanId });
      expect(worker).toMatchObject({ traceId: rpc?.traceId, parentSpanId: rpc?.spanId });
      expect(engine).toMatchObject({ traceId: worker?.traceId, parentSpanId: worker?.spanId });
      expect(
        batch.spans.some(
          ({ name, traceId }) => name === "pdfCore.wasm.run" && traceId === rpc?.traceId,
        ),
      ).toBe(true);
      const summary = summarizeTelemetry(batch.spans);
      expect(summary.get("PdfRenderPage")).toMatchObject({ success: 1, matchedRoundTrips: 1 });
      expect(summary.get("PdfRenderPage")?.wasmMs).toBeGreaterThanOrEqual(0);
      expect(summary.get("PdfRenderPage")?.bytesToWasm).toBeGreaterThan(0);
      expect(summary.get("PdfRenderPage")?.bytesFromWasm).toBeGreaterThan(0);
      expect(summary.get("PdfValidate")).toMatchObject({ success: 1, matchedRoundTrips: 1 });
      expect(summary.get("PdfValidate")?.bytesToWasm).toBeGreaterThanOrEqual(input.byteLength);
      expect(batch.spans.some(({ name }) => name === "local.crypto.documentDigest")).toBe(true);
      expect(summary.get("DocumentsDigest")).toMatchObject({ success: 1, matchedRoundTrips: 1 });
      expect(summary.get("DocumentsDigest")?.cryptoMs).toBeGreaterThanOrEqual(0);

      expect(yield* collectorPayload(endpoint)).toBe("null");
      yield* Layer.build(localTelemetryOtlpLayer(endpoint));
      const payload = yield* Effect.promise(() =>
        expect.poll(async () => (await fetch(endpoint)).text()).not.toBe("null"),
      ).pipe(Effect.andThen(collectorPayload(endpoint)));
      const { resourceSpans } = yield* Schema.decodeUnknownEffect(OtlpResponse)(payload);
      const received = resourceSpans.flatMap(({ scopeSpans }) =>
        scopeSpans.flatMap(({ spans }) => spans),
      );
      expect(received.find(({ name }) => name === "local.worker.PdfRenderPage")).toMatchObject({
        traceId: rpc?.traceId,
        parentSpanId: rpc?.spanId,
      });
      const exported = new Map(batch.spans.map((span) => [span.spanId, span]));
      for (const span of received) {
        const original = exported.get(span.spanId);
        expect(original).toBeDefined();
        expect(span.attributes.map(({ key }) => key)).toEqual(
          original?.attributes.map(([key]) => key),
        );
      }
      expect(payload).not.toContain("restricted.pdf");
      expect(payload).not.toContain("111.444.777-35");
    }).pipe(Effect.provide(clientWithTelemetry), Effect.scoped),
  );
}, 30_000);
