import { Context, Effect, Layer, Redacted } from "effect";
import { commands } from "vitest/browser";
import { expect, inject, it } from "vitest";
import ecpf from "../../../tooling/testing/fixtures/local/ecpf.p12?inline";
import { LocalClient, localClientLayer } from "../src/client.js";

const secret = { authorization: "Bearer telemetry-secret" };

const readWith = (
  url: string,
  receiver: string,
  headers: Record<string, string> | undefined,
  whileOpen: () => Promise<void> = async () => {},
) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const started = performance.now();
        const client = Context.get(
          yield* Layer.build(
            localClientLayer(() => new Worker(url, { type: "module" }), {
              observability: {
                traces: receiver + "/v1/traces",
                logs: receiver + "/v1/logs",
                ...(headers === undefined ? {} : { headers }),
                exportIntervalMs: 50,
                console: { level: "Debug", format: "json" },
              },
            }),
          ),
          LocalClient,
        );
        yield* client.instanceId;
        const helloMs = performance.now() - started;
        const pfx = new Uint8Array(
          yield* Effect.promise(async () => (await fetch(ecpf)).arrayBuffer()),
        );
        const details = yield* client.readA1({
          pfx: Redacted.make(pfx),
          password: Redacted.make("changeit"),
        });
        yield* Effect.promise(whileOpen);
        return { helloMs, details };
      }),
    ),
  );

const telemetryLines = async () =>
  (await commands.captureConsole("read")).filter((line) => line.includes("telemetry exporters"));

const start = async (onTestFinished: (fn: () => Promise<void>) => void) => {
  const { baseUrl } = await commands.otlpReceiver("start");
  onTestFinished(async () => {
    await commands.otlpReceiver("stop");
  });
  await commands.captureConsole("start");
  onTestFinished(async () => {
    await commands.captureConsole("stop");
  });
  return baseUrl;
};

it("loads the OTLP chunk of the production signing worker and exports logs", async ({
  onTestFinished,
}) => {
  const receiver = await start(onTestFinished);
  const { details } = await readWith(inject("bundledSigningWorkerUrl"), receiver, undefined, () =>
    expect
      .poll(
        async () =>
          (await commands.otlpReceiver("read")).requests.some(
            ({ path, body }) => path === "/v1/logs" && body.includes("SignatureKit operation"),
          ),
        { timeout: 10_000 },
      )
      .toBe(true),
  );
  expect(details.fingerprintSha256).toMatch(/^[0-9a-f]{64}$/);
  expect(await telemetryLines()).toEqual([]);
}, 30_000);

it("keeps signing available and reports a typed, sanitized code when the OTLP chunk is missing", async ({
  onTestFinished,
}) => {
  const receiver = await start(onTestFinished);
  const { details } = await readWith(inject("otlpMissingSigningWorkerUrl"), receiver, secret);
  expect(details.fingerprintSha256).toMatch(/^[0-9a-f]{64}$/);
  await expect.poll(telemetryLines, { timeout: 5_000 }).toHaveLength(1);
  const [line = ""] = await telemetryLines();
  expect(line).toContain("exporterUnavailable");
  expect(line).not.toContain(receiver);
  expect(line).not.toContain("telemetry-secret");
}, 30_000);

it("bounds Hello and keeps signing available while the OTLP chunk download is pending", async ({
  onTestFinished,
}) => {
  const receiver = await start(onTestFinished);
  const { helloMs, details } = await readWith(
    inject("otlpStalledSigningWorkerUrl"),
    receiver,
    secret,
  );
  expect(helloMs).toBeLessThan(5_000);
  expect(details.fingerprintSha256).toMatch(/^[0-9a-f]{64}$/);
  const lines = await telemetryLines();
  expect(lines).toHaveLength(1);
  expect(lines[0]).toContain("exporterTimeout");
  expect(lines[0]).not.toContain(receiver);
  expect(lines[0]).not.toContain("telemetry-secret");
}, 30_000);
