import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer, Logger, Redacted, Schema } from "effect";
import { FetchHttpClient } from "effect/http";
import { OtlpMetrics, OtlpSerialization, OtlpTracer } from "effect/observability";
import { localHttpServer } from "../../../tooling/testing/local-http.js";
import { readA1Certificate } from "../dist/a1-raw.js";
import { composeDocument, Document, Page, Text } from "../dist/compose.js";
import { composeView, staticPdf } from "../dist/pdf-ui.js";
import { withA1 } from "../dist/pdf-signatures.js";
import { nodePdfSigningLayer } from "../dist/wasm/node.js";
import { withSpan } from "../dist/tracing.js";
import { CryptoError, CryptoErrorCodeSchema } from "../dist/crypto/config.js";
import { NetworkPolicyError, NetworkPolicyErrorCode } from "../dist/network-policy-error.js";
import {
  EvidenceFetchCode,
  EvidenceFetchError,
  RevocationError,
  RevocationReason,
} from "../dist/validation/config.js";
import { VisionError, VisionErrorCodeSchema } from "../dist/vision.js";
import { recordSpans } from "../../../tooling/testing/tracing.ts";

const Attribute = Schema.Struct({
  key: Schema.String,
  value: Schema.Struct({ stringValue: Schema.optional(Schema.String) }),
});
const Span = Schema.Struct({
  name: Schema.String,
  traceId: Schema.String,
  spanId: Schema.String,
  parentSpanId: Schema.optional(Schema.String),
  attributes: Schema.Array(Attribute),
  status: Schema.optional(Schema.Struct({ code: Schema.Finite })),
});
const Traces = Schema.Struct({
  resourceSpans: Schema.Array(
    Schema.Struct({ scopeSpans: Schema.Array(Schema.Struct({ spans: Schema.Array(Span) })) }),
  ),
});
const DataPoint = Schema.Struct({ attributes: Schema.Array(Attribute) });
const Metrics = Schema.Struct({
  resourceMetrics: Schema.Array(
    Schema.Struct({
      scopeMetrics: Schema.Array(
        Schema.Struct({
          metrics: Schema.Array(
            Schema.Struct({
              name: Schema.String,
              sum: Schema.optional(Schema.Struct({ dataPoints: Schema.Array(DataPoint) })),
              histogram: Schema.optional(Schema.Struct({ dataPoints: Schema.Array(DataPoint) })),
            }),
          ),
        }),
      ),
    }),
  ),
});

const fixturePath = "tooling/testing/fixtures/validation/signer.p12";
const fixture = (path: string) =>
  Effect.promise(() =>
    readFile(new URL(`../../../${path}`, import.meta.url)).then((bytes) => new Uint8Array(bytes)),
  );
const attributes = (entries: ReadonlyArray<typeof Attribute.Type>) =>
  Object.fromEntries(entries.map(({ key, value }) => [key, value.stringValue]));

describe("OpenTelemetry instrumentation", () => {
  it.live(
    "exports operation spans under the caller span and low-cardinality metrics without PII",
    () =>
      Effect.gen(function* () {
        const receiver = yield* localHttpServer(async () => ({
          status: 200,
          headers: { "content-type": "application/json" },
          body: "{}",
        }));
        const pfx = yield* fixture(fixturePath);
        const exporters = Layer.mergeAll(
          OtlpTracer.layer({
            url: receiver.baseUrl + "/v1/traces",
            resource: { serviceName: "observability-test" },
            exportInterval: "20 millis",
          }),
          OtlpMetrics.layer({
            url: receiver.baseUrl + "/v1/metrics",
            resource: { serviceName: "observability-test" },
            exportInterval: "20 millis",
          }),
        ).pipe(
          Layer.provide(
            Layer.mergeAll(OtlpSerialization.layerJson, FetchHttpClient.layer, Logger.layer([])),
          ),
        );
        const subject = yield* Effect.scoped(
          Effect.gen(function* () {
            const certificate = yield* readA1Certificate({
              pfx,
              password: Redacted.make("changeit"),
            });
            const unsigned = yield* composeDocument(
              Document(Page([Text("Contrato CPF 123.456.789-09")])),
            );
            yield* withA1(
              { pfx: Redacted.make(pfx), password: Redacted.make("changeit") },
              (signer) =>
                signer.signPdf({
                  pdf: unsigned,
                  field: { kind: "create", name: "sig-private", page: 0, rect: [48, 48, 288, 128] },
                  policy: "cades",
                }),
            );
            yield* Effect.flip(
              readA1Certificate({ pfx, password: Redacted.make("wrong-password") }),
            );
            yield* Effect.flip(
              composeDocument(
                Document(Page([Text("report", { family: "Customer-CPF-000.000.000-00" })])),
              ),
            );
            yield* Effect.flip(
              composeView(
                staticPdf((h) =>
                  h.document(
                    h.page(
                      h.text.style({ family: "Customer-CPF-000.000.000-00" }).children("report"),
                    ),
                  ),
                ),
                {},
              ),
            );
            return certificate.profile.subjectName;
          }).pipe(
            Effect.withSpan("app.request"),
            Effect.provide(nodePdfSigningLayer()),
            Effect.provide(exporters),
          ),
        );

        const bodies = receiver.requests.map(({ body }) => body);
        const traces = yield* Effect.forEach(
          receiver.requests.filter(({ pathname }) => pathname === "/v1/traces"),
          ({ body }) => Schema.decodeUnknownEffect(Schema.fromJsonString(Traces))(body),
        );
        const spans = traces
          .flatMap(({ resourceSpans }) => resourceSpans)
          .flatMap(({ scopeSpans }) => scopeSpans.flatMap(({ spans }) => spans));
        const byId = new Map(spans.map((span) => [span.spanId, span]));
        const app = spans.find(({ name }) => name === "app.request");
        const sign = spans.find(({ name }) => name === "signatureKit.pdf.sign");
        if (app === undefined || sign === undefined) throw new Error("missing exported spans");
        const ancestors = (span: typeof Span.Type): ReadonlyArray<string> => {
          const parent = span.parentSpanId === undefined ? undefined : byId.get(span.parentSpanId);
          return parent === undefined ? [] : [parent.name, ...ancestors(parent)];
        };
        expect(sign.traceId).toBe(app.traceId);
        expect(ancestors(sign)).toContain("app.request");
        expect(attributes(sign.attributes)).toMatchObject({
          "signatureKit.operation": "pdf.sign",
          "signatureKit.status": "success",
        });
        expect(
          spans
            .filter(({ name }) => name === "signatureKit.a1.read")
            .map((span) => attributes(span.attributes)["signatureKit.status"]),
        ).toEqual(["success", "error"]);
        expect(
          spans
            .filter(({ name }) => name === "signatureKit.pdf.compose")
            .map((span) => attributes(span.attributes)["signatureKit.status"]),
        ).toContain("error");
        const view = spans.find(({ name }) => name === "composeView");
        expect(view?.status?.code).toBe(2);
        expect(ancestors(view ?? app)).toContain("app.request");

        const metrics = yield* Effect.forEach(
          receiver.requests.filter(({ pathname }) => pathname === "/v1/metrics"),
          ({ body }) => Schema.decodeUnknownEffect(Schema.fromJsonString(Metrics))(body),
        );
        const points = metrics
          .flatMap(({ resourceMetrics }) => resourceMetrics)
          .flatMap(({ scopeMetrics }) => scopeMetrics.flatMap(({ metrics }) => metrics))
          .flatMap((metric) =>
            [...(metric.sum?.dataPoints ?? []), ...(metric.histogram?.dataPoints ?? [])].map(
              (point) => ({ name: metric.name, ...attributes(point.attributes) }),
            ),
          );
        expect(points).toContainEqual(
          expect.objectContaining({
            name: "signatureKit.operations",
            operation: "pdf.sign",
            status: "success",
          }),
        );
        expect(points).toContainEqual(
          expect.objectContaining({
            name: "signatureKit.operation.duration",
            operation: "a1.read",
            status: "error",
          }),
        );
        for (const leak of [
          subject,
          "signer.p12",
          "changeit",
          "wrong-password",
          "123.456.789-09",
          "Contrato",
          "sig-private",
          "Customer-CPF",
          "%PDF-",
        ])
          for (const body of bodies) expect(body).not.toContain(leak);
      }),
    30_000,
  );
});

const run = (mode: string) =>
  Effect.callback<string>((resume) => {
    execFile(
      process.execPath,
      [fileURLToPath(new URL("./fixtures/console-logging.mjs", import.meta.url)), mode],
      { cwd: fileURLToPath(new URL("..", import.meta.url)) },
      (error, stdout, stderr) =>
        resume(
          error === null
            ? Effect.succeed(stdout + stderr)
            : Effect.die(new Error(`console fixture failed: ${stderr}`)),
        ),
    );
  });

describe("Console logging", () => {
  it.live(
    "stays silent by default and prints zero-PII operation logs at the chosen level",
    () =>
      Effect.gen(function* () {
        expect(yield* run("default")).toBe("");
        expect(yield* run("warning")).toBe("");
        const debug = yield* run("debug");
        const lines = debug
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line));
        expect(lines).toContainEqual(
          expect.objectContaining({
            message: "SignatureKit operation",
            level: "DEBUG",
            annotations: expect.objectContaining({ operation: "a1.read", status: "success" }),
          }),
        );
        for (const leak of ["signer.p12", "changeit", "CN="]) expect(debug).not.toContain(leak);
      }),
    30_000,
  );
});

describe("Sanitized spans", () => {
  const failures = [
    ...EvidenceFetchCode.literals.map(
      (code) => new EvidenceFetchError({ code, operation: "crl", status: 503 }),
    ),
    ...NetworkPolicyErrorCode.literals.map((code) => new NetworkPolicyError({ code })),
    ...RevocationReason.literals.map((code) => new RevocationError({ code })),
    ...VisionErrorCodeSchema.literals.map(
      (code) => new VisionError({ code, reason: "secret https://user:pw@host/path" }),
    ),
    ...CryptoErrorCodeSchema.literals.map(
      (code) => new CryptoError({ code, reason: "secret https://user:pw@host/path" }),
    ),
  ];

  it.effect("records exactly one span whose exit carries the tag and code only", () =>
    Effect.gen(function* () {
      for (const failure of failures) {
        const { spans } = yield* recordSpans(
          Effect.fail(failure).pipe(withSpan("signatureKit.test")),
        );
        expect(spans, `${failure._tag}:${failure.code}`).toHaveLength(1);
        expect(spans[0]?.status).toEqual({ code: "error", message: failure.code });
        expect(spans[0]?.events).toContainEqual({
          name: "exception",
          attributes: { "exception.type": failure._tag, "exception.message": failure.code },
        });
        expect(JSON.stringify(spans)).not.toContain("secret");
      }
    }),
  );

  it.effect("drops tags whose code does not belong to the tag catalog", () =>
    Effect.gen(function* () {
      for (const cause of [
        { _tag: "Leaky user@example.com", code: "timeout" },
        { _tag: "VisionError", code: "timeout" },
        { _tag: "CryptoError", code: "a secret reason" },
      ]) {
        const { spans } = yield* recordSpans(
          Effect.fail(cause).pipe(withSpan("signatureKit.test")),
        );
        expect(spans).toHaveLength(1);
        expect(spans[0]?.events).toContainEqual({
          name: "exception",
          attributes: {
            "exception.type": "UnexpectedError",
            "exception.message": cause.code === "timeout" ? "timeout" : "unexpected",
          },
        });
      }
    }),
  );
});
