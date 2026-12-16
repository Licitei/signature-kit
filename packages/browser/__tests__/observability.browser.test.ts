import { expect, it } from "vitest";
import { commands } from "vitest/browser";
import {
  Effect,
  Exit,
  Layer,
  Logger,
  ManagedRuntime,
  Metric,
  Redacted,
  Schema,
  Stream,
} from "effect";
import { FetchHttpClient } from "effect/http";
import { OtlpSerialization, OtlpTracer } from "effect/observability";
import { Document, Page, Text } from "@signature-kit/engine/compose";
import { LocalClient, SignatureKit, type ObservabilityConfig } from "@signature-kit/browser";
import { WorkerObservability, workerObservabilityLayer } from "../src/observability.js";
import pfxUrl from "../../../tooling/testing/fixtures/cosign/ecpf.p12?url&inline";

const workers = {
  createToolsWorker: () =>
    new Worker(new URL("../src/worker.ts", import.meta.url), { type: "module" }),
  createSignerWorker: () =>
    new Worker(new URL("../src/signing-worker.ts", import.meta.url), { type: "module" }),
};
const credentials = async () => ({
  pfx: Redacted.make(new Uint8Array(await (await fetch(pfxUrl)).arrayBuffer())),
  password: Redacted.make("changeit"),
});

const Attribute = Schema.Struct({
  key: Schema.String,
  value: Schema.Struct({ stringValue: Schema.optional(Schema.String) }),
});
const Span = Schema.Struct({
  name: Schema.String,
  traceId: Schema.String,
  spanId: Schema.String,
  parentSpanId: Schema.optional(Schema.String),
  status: Schema.optional(Schema.Struct({ code: Schema.optional(Schema.Finite) })),
});
const Traces = Schema.Struct({
  resourceSpans: Schema.Array(
    Schema.Struct({
      resource: Schema.Struct({ attributes: Schema.Array(Attribute) }),
      scopeSpans: Schema.Array(Schema.Struct({ spans: Schema.Array(Span) })),
    }),
  ),
});

const exportedSpans = async () => {
  const { requests } = await commands.otlpReceiver("read");
  const traces = await Effect.runPromise(
    Effect.forEach(
      requests.filter(({ path }) => path === "/v1/traces"),
      ({ body }) => Schema.decodeUnknownEffect(Schema.fromJsonString(Traces))(body),
    ),
  );
  return traces
    .flatMap(({ resourceSpans }) => resourceSpans)
    .flatMap(({ resource, scopeSpans }) => {
      const runtime = resource.attributes.find(({ key }) => key === "signatureKit.runtime")?.value
        .stringValue;
      return scopeSpans.flatMap(({ spans }) => spans.map((span) => ({ ...span, runtime })));
    });
};

const pageTracer = (baseUrl: string) =>
  OtlpTracer.layer({
    url: baseUrl + "/v1/traces",
    resource: { serviceName: "page-test", attributes: { "signatureKit.runtime": "page" } },
    exportInterval: "50 millis",
  }).pipe(
    Layer.provide(
      Layer.mergeAll(OtlpSerialization.layerJson, FetchHttpClient.layer, Logger.layer([])),
    ),
  );

const workerConfig = (baseUrl: string): ObservabilityConfig => ({
  traces: baseUrl + "/v1/traces",
  metrics: baseUrl + "/v1/metrics",
  exportIntervalMs: 50,
  console: { level: "Debug", format: "json" },
});

const leaks = (details: {
  readonly subjectName: string;
  readonly issuerName: string;
  readonly fingerprintSha256: string;
  readonly cpf: string | null;
  readonly cnpj: string | null;
  readonly organization: string | null;
}) =>
  [
    details.subjectName,
    details.issuerName,
    details.fingerprintSha256,
    details.cpf,
    details.cnpj,
    details.organization,
  ].filter((value): value is string => value !== null && value.length >= 8);

it("links page spans to worker spans, isolates app metrics and logs zero-PII lines at the chosen level", async ({
  onTestFinished,
}) => {
  const { baseUrl } = await commands.otlpReceiver("start");
  onTestFinished(async () => {
    await commands.otlpReceiver("stop");
  });
  await commands.captureConsole("start");
  onTestFinished(async () => {
    await commands.captureConsole("stop");
  });
  await using runtime = ManagedRuntime.make(
    SignatureKit.layer({ workers, observability: workerConfig(baseUrl) }).pipe(
      Layer.provideMerge(pageTracer(baseUrl)),
    ),
  );
  const details = await runtime.runPromise(
    Effect.gen(function* () {
      yield* Metric.update(
        Metric.withAttributes(Metric.counter("app.private"), {
          customer: "Cliente-Fulano-Privado",
        }),
        1,
      );
      return yield* SignatureKit.use(({ signer }) =>
        Effect.promise(credentials).pipe(Effect.flatMap(signer.readA1)),
      );
    }),
  );
  await expect
    .poll(async () => (await exportedSpans()).map(({ name }) => name), { timeout: 10_000 })
    .toEqual(
      expect.arrayContaining([
        "signatureKit.a1.read",
        "signatureKit.rpc.A1Read",
        "signatureKit.worker.A1Read",
      ]),
    );
  await expect
    .poll(async () => (await commands.otlpReceiver("read")).requests.map(({ path }) => path), {
      timeout: 10_000,
    })
    .toContain("/v1/metrics");
  await runtime.dispose();

  const spans = await exportedSpans();
  const byId = new Map(spans.map((span) => [span.spanId, span]));
  const ancestors = (span: (typeof spans)[number] | undefined): ReadonlyArray<string> => {
    const parent = span?.parentSpanId === undefined ? undefined : byId.get(span.parentSpanId);
    return parent === undefined ? [] : [parent.spanId, ...ancestors(parent)];
  };
  const page = spans.find(
    ({ name, runtime }) => name === "signatureKit.a1.read" && runtime === "page",
  );
  const client = spans.find(({ name }) => name === "signatureKit.rpc.A1Read");
  const server = spans.find(({ name }) => name === "signatureKit.worker.A1Read");
  expect(client).toMatchObject({ runtime: "page", traceId: page?.traceId });
  expect(ancestors(client)).toContain(page?.spanId);
  expect(server).toMatchObject({
    runtime: "worker",
    traceId: page?.traceId,
    parentSpanId: client?.spanId,
  });
  expect(spans).toContainEqual(
    expect.objectContaining({
      name: "signatureKit.a1.read",
      runtime: "worker",
      traceId: page?.traceId,
    }),
  );

  const { requests } = await commands.otlpReceiver("read");
  const fromWorker = requests.filter(({ body }) => !body.includes("page-test"));
  expect(fromWorker.length).toBeGreaterThan(0);
  for (const request of fromWorker)
    expect(request).toMatchObject({ cookie: null, referer: null, authorization: null });
  const lines = await commands.captureConsole("read");
  const operations = lines.filter((line) => line.includes("SignatureKit operation"));
  expect(operations.map((line) => JSON.parse(line))).toContainEqual(
    expect.objectContaining({
      level: "DEBUG",
      annotations: expect.objectContaining({ operation: "a1.read", status: "success" }),
    }),
  );
  const exported = [...requests.map(({ body }) => body), ...lines].join("\n");
  for (const leak of [...leaks(details), "changeit", "ecpf.p12", "app.private", "Cliente-Fulano"])
    expect(exported).not.toContain(leak);
}, 30_000);

it("exports WASM engine spans from the worker under the worker RPC span and the page span", async ({
  onTestFinished,
}) => {
  const { baseUrl } = await commands.otlpReceiver("start");
  onTestFinished(async () => {
    await commands.otlpReceiver("stop");
  });
  const runtime = ManagedRuntime.make(
    SignatureKit.layer({
      workers,
      observability: { traces: baseUrl + "/v1/traces", exportIntervalMs: 50 },
    }).pipe(Layer.provideMerge(pageTracer(baseUrl))),
  );
  await runtime.runPromise(
    SignatureKit.use(({ documents }) =>
      Effect.gen(function* () {
        const pdf = yield* documents.compose(Document(Page([Text("Rastreamento do núcleo")])));
        const revision = yield* documents.open(pdf, { transfer: false });
        yield* documents.inspect(revision.handle);
        yield* documents.release(revision.handle);
      }),
    ),
  );
  const wanted = [
    "wasm.compose.layout",
    "wasm.compose.paint",
    "wasm.font.subset",
    "wasm.pdf.lazy_feed",
    "wasm.pdf.lazy_run",
    "wasm.pdf.inspect",
  ];
  await expect
    .poll(async () => (await exportedSpans()).map(({ name }) => name), { timeout: 10_000 })
    .toEqual(expect.arrayContaining(wanted));
  await runtime.dispose();
  const spans = await exportedSpans();
  const byId = new Map(spans.map((span) => [span.spanId, span]));
  const chain = (
    span: (typeof spans)[number] | undefined,
  ): ReadonlyArray<(typeof spans)[number]> => {
    const parent = span?.parentSpanId === undefined ? undefined : byId.get(span.parentSpanId);
    return parent === undefined ? [] : [parent, ...chain(parent)];
  };
  for (const name of wanted) {
    const span = spans.find((candidate) => candidate.name === name);
    expect(span?.runtime).toBe("worker");
    const ancestors = chain(span);
    const server = ancestors.findIndex(({ name: parent }) =>
      parent.startsWith("signatureKit.worker."),
    );
    const client = ancestors.findIndex(({ name: parent }) =>
      parent.startsWith("signatureKit.rpc."),
    );
    const page = ancestors.findIndex(({ runtime }) => runtime === "page");
    expect(server).toBeGreaterThanOrEqual(0);
    expect(client).toBeGreaterThan(server);
    expect(page).toBeGreaterThan(server);
    expect(ancestors[server]?.runtime).toBe("worker");
    expect(new Set([span?.traceId, ...ancestors.map(({ traceId }) => traceId)]).size).toBe(1);
  }
}, 30_000);

it("ends failed spans with sanitized causes on the page, over RPC and in the worker", async ({
  onTestFinished,
}) => {
  const { baseUrl } = await commands.otlpReceiver("start");
  onTestFinished(async () => {
    await commands.otlpReceiver("stop");
  });
  const identifiers = [
    "Customer-CPF-000.000.000-00",
    "contrato-Fulano-de-Tal.xlsx",
    "Contrato de Beltrano Sicrano",
    "senha-Fulano-123",
  ];
  const batchId = crypto.randomUUID();
  await using runtime = ManagedRuntime.make(
    SignatureKit.layer({
      workers,
      observability: {
        traces: baseUrl + "/v1/traces",
        metrics: baseUrl + "/v1/metrics",
        logs: baseUrl + "/v1/logs",
        exportIntervalMs: 50,
      },
    }).pipe(Layer.provideMerge(pageTracer(baseUrl))),
  );
  await runtime.runPromise(
    Effect.gen(function* () {
      const { documents, signer } = yield* SignatureKit;
      const client = yield* LocalClient;
      const encode = (text: string) => new TextEncoder().encode(text);
      yield* Effect.result(
        documents.compose(
          Document(Page([Text("report", { family: "Customer-CPF-000.000.000-00" })])),
        ),
      );
      yield* Effect.result(
        signer.readA1({
          pfx: Redacted.make(encode("contrato-Fulano-de-Tal.xlsx")),
          password: Redacted.make("senha-Fulano-123"),
        }),
      );
      yield* Effect.result(
        client.parseXlsx(encode("contrato-Fulano-de-Tal.xlsx Contrato de Beltrano Sicrano")),
      );
      yield* Effect.result(
        client
          .openDocument(encode("%PDF-1.7\nContrato de Beltrano Sicrano\n%%EOF"))
          .pipe(Effect.flatMap((revision) => client.validatePdf(revision, { mode: "offline" }))),
      );
      yield* Effect.result(Stream.runDrain(client.batchEvents(batchId)));
    }),
  );
  await expect
    .poll(
      async () =>
        (await exportedSpans()).some(
          ({ name, status }) =>
            name === "signatureKit.worker.PdfComposeDocument" && status?.code === 2,
        ),
      { timeout: 10_000 },
    )
    .toBe(true);
  await runtime.dispose();
  const spans = await exportedSpans();
  expect(spans.filter(({ status }) => status?.code === 2).map(({ name }) => name)).toEqual(
    expect.arrayContaining([
      "signatureKit.pdf.compose",
      "signatureKit.rpc.PdfComposeDocument",
      "signatureKit.worker.PdfComposeDocument",
      "signatureKit.a1.read",
      "signatureKit.parser.parse",
      "signatureKit.rpc.BatchEvents",
    ]),
  );
  const { requests } = await commands.otlpReceiver("read");
  const fromWorker = requests.filter(({ body }) => !body.includes("page-test"));
  expect(new Set(fromWorker.map(({ path }) => path))).toEqual(
    new Set(["/v1/traces", "/v1/metrics", "/v1/logs"]),
  );
  for (const request of fromWorker)
    expect(request).toMatchObject({ cookie: null, referer: null, authorization: null });
  const logs = requests.filter(({ path }) => path === "/v1/logs").map(({ body }) => body);
  expect(logs.join("\n")).toContain("SignatureKit operation");
  const bodies = requests.map(({ body }) => body).join("\n");
  for (const identifier of [...identifiers, batchId]) expect(bodies).not.toContain(identifier);
}, 30_000);

it("stays silent without console config and honors the minimum level", async ({
  onTestFinished,
}) => {
  await commands.captureConsole("start");
  onTestFinished(async () => {
    await commands.captureConsole("stop");
  });
  for (const observability of [undefined, { console: { level: "Warning" as const } }]) {
    await using runtime = ManagedRuntime.make(
      SignatureKit.layer({ workers, ...(observability === undefined ? {} : { observability }) }),
    );
    await runtime.runPromise(
      SignatureKit.use(({ signer }) =>
        Effect.promise(credentials).pipe(Effect.flatMap(signer.readA1)),
      ),
    );
    await runtime.dispose();
  }
  expect(
    (await commands.captureConsole("read")).filter((line) => line.includes("SignatureKit")),
  ).toEqual([]);
}, 30_000);

const unreadableConfig = (): ObservabilityConfig => ({
  get traces(): string {
    throw new Error("exporter configuration unavailable");
  },
});

it("retries worker exporter installation after a failed build", async ({ onTestFinished }) => {
  const { baseUrl } = await commands.otlpReceiver("start");
  onTestFinished(async () => {
    await commands.otlpReceiver("stop");
  });
  await using runtime = ManagedRuntime.make(workerObservabilityLayer);
  const failed = await runtime.runPromiseExit(
    WorkerObservability.use(({ install }) => install(unreadableConfig())),
  );
  expect(Exit.isFailure(failed)).toBe(true);
  await runtime.runPromise(
    Effect.gen(function* () {
      const { install } = yield* WorkerObservability;
      yield* install({ traces: baseUrl + "/v1/traces", exportIntervalMs: 50 });
      yield* Effect.withSpan(Effect.void, "signatureKit.test.afterRetry");
    }),
  );
  await expect
    .poll(async () => (await exportedSpans()).map(({ name }) => name), { timeout: 10_000 })
    .toContain("signatureKit.test.afterRetry");
}, 30_000);

it("serializes concurrent worker exporter installations and builds the winner once", async ({
  onTestFinished,
}) => {
  const { baseUrl } = await commands.otlpReceiver("start");
  onTestFinished(async () => {
    await commands.otlpReceiver("stop");
  });
  const endpoints = (name: string): ObservabilityConfig => ({
    traces: `${baseUrl}/${name}/v1/traces`,
    metrics: `${baseUrl}/${name}/v1/metrics`,
    exportIntervalMs: 50,
  });
  await using runtime = ManagedRuntime.make(workerObservabilityLayer);
  const exits = await runtime.runPromise(
    WorkerObservability.use(({ install }) =>
      Effect.forEach(
        [unreadableConfig(), endpoints("first"), endpoints("second")],
        (config) => Effect.exit(install(config)),
        { concurrency: "unbounded" },
      ),
    ),
  );
  expect(exits.map(Exit.isSuccess)).toEqual([false, true, true]);
  await runtime.runPromise(
    Effect.withSpan(
      Metric.update(Metric.counter("signatureKit.test.concurrent"), 1),
      "signatureKit.test.concurrent",
    ),
  );
  const exported = async () => {
    const { requests } = await commands.otlpReceiver("read");
    return {
      traced: requests.some(
        ({ path, body }) =>
          path.endsWith("/v1/traces") && body.includes("signatureKit.test.concurrent"),
      ),
      metered: requests.some(
        ({ path, body }) =>
          path.endsWith("/v1/metrics") && body.includes("signatureKit.test.concurrent"),
      ),
    };
  };
  await expect.poll(exported, { timeout: 10_000 }).toEqual({ traced: true, metered: true });
  await new Promise((resolve) => setTimeout(resolve, 250));
  await runtime.dispose();
  const prefixes = new Set(
    (await commands.otlpReceiver("read")).requests.map(({ path }) => path.split("/")[1]),
  );
  expect(prefixes.size).toBe(1);
  expect(["first", "second"]).toContain([...prefixes][0]);
}, 30_000);
