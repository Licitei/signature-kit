import {
  Context,
  Duration,
  Effect,
  Fiber,
  Layer,
  Redacted,
  Schedule,
  Schema,
  Stream,
} from "effect";
import { commands } from "vitest/browser";
import { expect, inject, it } from "vitest";
import type {
  A1SessionBinding,
  BatchSelection,
  PdfPrepareOptions,
} from "@signature-kit/engine/rpc";
import { contractDocument } from "../../../tooling/testing/compose-documents.js";
import { pdfCoreBrowserLayer } from "@signature-kit/engine/wasm/browser";
import { PdfCore } from "@signature-kit/engine/wasm/pdf-core";
import ecpf from "../../../tooling/testing/fixtures/local/ecpf.p12?inline";
import { createPages } from "../../../tooling/testing/fixtures/local/pdf.js";
import { signingCorpus } from "../../../tooling/testing/pdf-signing-benchmark.js";
import { LocalClient, localClientLayer } from "../src/client.js";
import { phase } from "./phase.js";

const perfTrials = inject("perfTrials");
const plainWorker = () =>
  new Worker(new URL("./batch-benchmark.worker.ts", import.meta.url), { type: "module" });
const bundledWorker = () => new Worker(inject("bundledWorkerUrl"), { type: "module" });
const bundledSigningWorker = () =>
  new Worker(inject("bundledSigningWorkerUrl"), { type: "module" });

const nearest = (values: ReadonlyArray<number>, p: number) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)] ?? 0;
};
const round = (value: number) => Math.round(value * 100) / 100;
const summary = (values: ReadonlyArray<number>) => ({
  min: round(nearest(values, 0)),
  p50: round(nearest(values, 0.5)),
  p95: round(nearest(values, 0.95)),
  n: values.length,
});
const summarize = (rows: ReadonlyArray<Record<string, number>>) => {
  const [first] = rows;
  if (first === undefined) return {};
  return Object.fromEntries(
    Object.keys(first).map((key) => [key, summary(rows.map((row) => row[key] ?? 0))]),
  );
};

const pfxBytes = Effect.promise(
  async () => new Uint8Array(await (await fetch(ecpf)).arrayBuffer()),
);
const openSession = Effect.gen(function* () {
  const client = yield* LocalClient;
  return yield* client.openA1({
    pfx: Redacted.make(yield* pfxBytes),
    password: Redacted.make("changeit"),
  });
});
const blockNetwork = Effect.acquireRelease(
  Effect.promise(() => commands.blockLocalRuntimeNetwork(true)),
  () => Effect.promise(() => commands.blockLocalRuntimeNetwork(false)),
);
const memorySampler = Effect.gen(function* () {
  const peak = { pageHeapBytes: 0, workerHeapBytes: 0, workerBackingBytes: 0, workers: 0 };
  const sample = Effect.promise(() => commands.sampleRuntimeMemory()).pipe(
    Effect.tap((memory) =>
      Effect.sync(() => {
        peak.pageHeapBytes = Math.max(peak.pageHeapBytes, memory.pageHeapBytes);
        peak.workerHeapBytes = Math.max(peak.workerHeapBytes, memory.workerHeapBytes);
        peak.workerBackingBytes = Math.max(peak.workerBackingBytes, memory.workerBackingBytes);
        peak.workers = Math.max(peak.workers, memory.workers);
      }),
    ),
  );
  const fiber = yield* sample.pipe(Effect.repeat(Schedule.spaced("20 millis")), Effect.forkScoped);
  return {
    stop: Effect.gen(function* () {
      yield* Fiber.interrupt(fiber);
      yield* sample;
      return { ...peak };
    }),
  };
});

const now = Effect.sync(() => performance.now());
const timed = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const started = yield* now;
    const value = yield* effect;
    return { value, ms: (yield* now) - started };
  });

type Fixture = {
  readonly name: string;
  readonly bytes: Uint8Array;
  readonly options: (session: A1SessionBinding) => PdfPrepareOptions;
  readonly warmups: number;
  readonly samples: number;
};

const contractOptions = (session: A1SessionBinding): PdfPrepareOptions => ({
  session,
  field: { kind: "existing", name: "assinatura-contratante" },
  appearance: { kind: "visible" },
  policy: "cades",
});

const fixtures = Effect.gen(function* () {
  const client = yield* LocalClient;
  const composed = yield* Effect.forEach(
    [
      { name: "contract-1p", pages: 1 },
      { name: "contract-10p", pages: 10 },
      { name: "report-100p", pages: 100 },
    ],
    ({ name, pages }) =>
      Effect.gen(function* () {
        const revision = yield* client.composeDocument({ document: contractDocument(pages) });
        const bytes = yield* client.exportDocument(revision.handle);
        yield* client.releaseDocument(revision.handle);
        return { name, bytes, options: contractOptions, warmups: 3, samples: 21 } satisfies Fixture;
      }),
  );
  const large = yield* Effect.gen(function* () {
    const core = yield* PdfCore;
    const entry = signingCorpus(core).find(({ name }) => name === "synthetic-21mib");
    if (entry === undefined) return yield* Effect.die("Missing the 21 MiB corpus entry.");
    return yield* entry.pdf;
  }).pipe(Effect.provide(pdfCoreBrowserLayer), Effect.orDie);
  return [
    ...composed,
    {
      name: "synthetic-21mib",
      bytes: large,
      options: (session: A1SessionBinding): PdfPrepareOptions => ({
        session,
        field: { kind: "create", name: "Approval", page: 0, rect: [32, 28, 248, 72] },
        appearance: { kind: "visible" },
        policy: "cades",
      }),
      warmups: 2,
      samples: 11,
    },
  ] satisfies ReadonlyArray<Fixture>;
});

const signOnce = (
  fixture: Fixture,
  session: A1SessionBinding,
  render = false,
  checksum?: (hash: string, exportedAt: number) => void,
) =>
  Effect.gen(function* () {
    const client = yield* LocalClient;
    const copied =
      fixture.name === "synthetic-21mib"
        ? yield* timed(client.openDocument(fixture.bytes, { transfer: false }))
        : undefined;
    if (copied !== undefined) yield* client.releaseDocument(copied.value.handle);
    const owned = fixture.bytes.slice();
    const { value: source, ms: openMs } = yield* timed(
      client.openDocument(owned, { transfer: true }),
    );
    const { value: preparation, ms: prepareMs } = yield* timed(
      client.preparePdf(source, fixture.options(session)),
    );
    const { value: receipt, ms: confirmMs } = yield* timed(
      client.confirmPdf(preparation.preparationId),
    );
    const { value: signed, ms: exportMs } = yield* timed(
      client.exportDocument(receipt.signedRevision.handle),
    );
    const exportedAt = checksum === undefined ? 0 : performance.now();
    expect(signed.byteLength).toBe(receipt.signedRevision.byteLength);
    const renderMs = render
      ? yield* timed(
          client.renderPage({
            handle: receipt.signedRevision.handle,
            pageIndex: 0,
            scale: 2,
          }),
        ).pipe(
          Effect.map(({ value, ms }) => {
            value.bitmap.close();
            return ms;
          }),
        )
      : 0;
    yield* client.releasePdf(preparation.preparationId);
    yield* client.releaseDocument(preparation.previewRevision.handle);
    yield* client.releaseDocument(receipt.signedRevision.handle);
    yield* client.releaseDocument(source.handle);
    if (checksum !== undefined) {
      const digest = yield* Effect.promise(() => crypto.subtle.digest("SHA-256", signed.slice()));
      checksum(
        Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join(""),
        exportedAt,
      );
    }
    return {
      openMs,
      ...(copied === undefined ? {} : { openCopyMs: copied.ms }),
      prepareMs,
      confirmMs,
      exportMs,
      totalMs: openMs + prepareMs + confirmMs + exportMs,
      renderMs,
      signedBytes: signed.byteLength,
    };
  });

const buildClient = <E>(layer: Layer.Layer<LocalClient, E>) =>
  Layer.build(layer).pipe(
    Effect.map((context) => Context.get(context, LocalClient)),
    Effect.tap((client) => client.instanceId),
  );

const coldPlain = (fixture: Fixture, createWorker: () => Worker, prewarm = false) =>
  Effect.scoped(
    Effect.gen(function* () {
      const { value: client, ms: bootMs } = yield* timed(
        buildClient(localClientLayer(createWorker)),
      );
      return yield* Effect.gen(function* () {
        const { ms: prewarmMs } = yield* timed(prewarm ? client.prewarm() : Effect.void);
        yield* blockNetwork;
        const { value: session, ms: a1OpenMs } = yield* timed(openSession);
        const signing = yield* signOnce(fixture, session);
        return {
          bootMs,
          ...(prewarm ? { prewarmMs } : {}),
          a1OpenMs,
          ...signing,
          firstSignatureMs: bootMs + prewarmMs + a1OpenMs + signing.totalMs,
          afterBootMs: a1OpenMs + signing.totalMs,
        };
      }).pipe(Effect.provideService(LocalClient, client));
    }),
  );

const batchRun = (
  count: number,
  session: A1SessionBinding,
  appearance: PdfPrepareOptions["appearance"] = { kind: "visible" },
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const client = yield* LocalClient;
      const documents = yield* Effect.forEach(
        Array.from({ length: count }, (_, index) => index),
        (index) =>
          Effect.acquireRelease(
            client.composeDocument({ document: contractDocument(2 + (index % 2)) }),
            (revision) => client.releaseDocument(revision.handle).pipe(Effect.ignore),
          ).pipe(Effect.map((revision) => ({ itemId: String(index + 1), revision }))),
      );
      const [first, ...rest] = documents;
      if (first === undefined) return yield* Effect.die("Expected at least one document.");
      const memory = yield* memorySampler;
      const { value: reviewed, ms: prepareMs } = yield* timed(
        client.prepareBatch({
          session,
          documents: [first, ...rest],
          template: {
            field: { kind: "existing", name: "assinatura-contratante" },
            appearance,
            policy: "cades",
          },
        }),
      );
      const [selectedFirst, ...selectedRest] = reviewed.items.flatMap(({ itemId, preparation }) =>
        preparation === undefined ? [] : [{ itemId, preparationId: preparation.preparationId }],
      );
      if (selectedFirst === undefined) {
        return yield* Effect.die(
          `Expected reviewed items: ${JSON.stringify(reviewed.items.slice(0, 3))}`,
        );
      }
      const selection: BatchSelection = [selectedFirst, ...selectedRest];
      const signStarted = yield* now;
      yield* client.confirmBatch(reviewed.batchId, selection);
      yield* client.batchEvents(reviewed.batchId).pipe(Stream.runDrain);
      const completed = yield* client.batchSnapshot(reviewed.batchId);
      const signMs = (yield* now) - signStarted;
      const peaks = yield* memory.stop;
      if (completed.progress.signed !== count) {
        return yield* Effect.die(
          `Expected ${count} signed items: ${JSON.stringify(completed.items.slice(0, 2))}`,
        );
      }
      const valid = yield* Effect.forEach(completed.items.slice(0, 3), ({ receipt }) =>
        receipt === undefined
          ? Effect.succeed(false)
          : client
              .verifyPdf(receipt.signedRevision)
              .pipe(Effect.map(({ signatures }) => signatures[0]?.integrity === "valid")),
      );
      expect(valid.every(Boolean)).toBe(true);
      yield* client.releaseBatch(reviewed.batchId);
      return {
        prepareMs,
        signMs,
        totalMs: prepareMs + signMs,
        budgetPeakBytes: completed.progress.peakBytes,
        ...peaks,
      };
    }),
  );

const ProbeSnapshot = Schema.Struct({
  entryMs: Schema.Finite,
  timeOrigin: Schema.Finite,
  hops: Schema.Int,
  timerWaitMs: Schema.Finite,
});

const snapshot = (worker: Worker) =>
  Effect.scoped(
    Effect.gen(function* () {
      const channel = yield* Effect.acquireRelease(
        Effect.sync(() => new MessageChannel()),
        ({ port1 }) => Effect.sync(() => port1.close()),
      );
      const data = yield* Effect.callback<unknown>((resume) => {
        channel.port1.onmessage = ({ data }) => resume(Effect.succeed(data));
        worker.postMessage("signature-kit-cold-boot-probe", [channel.port2]);
      }).pipe(Effect.timeout("5 seconds"));
      return yield* Schema.decodeUnknownEffect(ProbeSnapshot)(data);
    }),
  );

const bootProbe = (url: string, kind: "visible" | "badge", pfx: Uint8Array, prewarm: boolean) =>
  Effect.scoped(
    Effect.gen(function* () {
      const fixture: Fixture = {
        name: "cold-boot",
        bytes: createPages(1),
        options: (session) => ({
          session,
          field: { kind: "create", name: "Approval", page: 0, rect: [32, 28, 192, 82] },
          appearance: { kind },
          policy: "cades",
        }),
        warmups: 0,
        samples: 1,
      };
      const workers: Array<Worker> = [];
      const started = performance.timeOrigin + performance.now();
      const client = yield* buildClient(
        localClientLayer(() => {
          const created = new Worker(url, { type: "module" });
          workers.push(created);
          return created;
        }),
      );
      const worker = workers[0];
      if (worker === undefined) return yield* Effect.die("Cold boot worker was not created");
      const hello = performance.timeOrigin + performance.now();
      const boot = yield* snapshot(worker);
      const { ms: prewarmMs } = prewarm ? yield* timed(client.prewarm()) : { ms: 0 };
      const clickedAt = performance.now();
      const { value: session, ms: a1OpenMs } = yield* timed(
        client.openA1({
          pfx: Redacted.make(pfx.slice()),
          password: Redacted.make("changeit"),
        }),
      );
      const checksums: Array<{ readonly sha256: string; readonly clickToSignedMs: number }> = [];
      const signed = yield* signOnce(fixture, session, false, (hash, exportedAt) => {
        checksums.push({ sha256: hash, clickToSignedMs: exportedAt - clickedAt });
      }).pipe(Effect.provideService(LocalClient, client));
      const { sha256, clickToSignedMs } = checksums.at(-1) ?? { sha256: "", clickToSignedMs: 0 };
      const end = yield* snapshot(worker);
      const entry = boot.timeOrigin + boot.entryMs;
      return {
        sha256,
        helloMs: hello - started,
        prewarmMs,
        entryMs: entry - started,
        layersAndHelloMs: hello - entry,
        bootTimerHops: boot.hops,
        bootTimerWaitMs: boot.timerWaitMs,
        totalTimerHops: end.hops,
        totalTimerWaitMs: end.timerWaitMs,
        a1OpenMs,
        certificate: session.profile.fingerprintSha256,
        ...signed,
        clickToSignedMs,
        coldMs: hello - started + prewarmMs + clickToSignedMs,
      };
    }),
  );

it("keeps the signing worker JavaScript within budget", () => {
  const worker = inject("bundleSizes")["signing-worker"]?.["worker.js"] ?? 0;
  expect(worker, "signing worker entry bytes").toBeGreaterThan(0);
  expect(worker, "signing worker entry bytes").toBeLessThanOrEqual(560_000);
});

it("pairs cold signing starts and records worker entry and timer hops", async () => {
  const baseline = inject("baselineSigningWorkerUrl");
  const current = inject("probedSigningWorkerUrl");
  const trials = await Effect.runPromise(
    Effect.gen(function* () {
      const pfx = yield* pfxBytes;
      const legacyPfx = yield* Effect.promise(
        async () =>
          new Uint8Array(await (await fetch(inject("benchmarkLegacyPfxUrl"))).arrayBuffer()),
      );
      const scenarios = [
        { name: "visible", kind: "visible", pfx, prewarm: false },
        { name: "badge", kind: "badge", pfx, prewarm: false },
        { name: "legacy", kind: "visible", pfx: legacyPfx, prewarm: false },
        { name: "ready-badge", kind: "badge", pfx, prewarm: true },
      ] satisfies ReadonlyArray<{
        name: string;
        kind: "visible" | "badge";
        pfx: Uint8Array;
        prewarm: boolean;
      }>;
      const pairedTrials = perfTrials ?? 3;
      return yield* Effect.forEach(
        Array.from({ length: pairedTrials }, (_, index) => index),
        (index) =>
          Effect.forEach(scenarios, ({ name, kind, pfx, prewarm }) =>
            Effect.gen(function* () {
              const a = baseline ?? current;
              const order =
                index % 2 === 0
                  ? [
                      ["baseline", a],
                      ["current", current],
                    ]
                  : [
                      ["current", current],
                      ["baseline", a],
                    ];
              const runs = yield* Effect.forEach(order, ([label, url]) =>
                bootProbe(url ?? current, kind, pfx, prewarm).pipe(
                  Effect.map((result) => ({ label, ...result })),
                ),
              );
              expect(
                new Set(runs.map(({ sha256 }) => sha256)).size,
                `${name} trial ${index + 1}`,
              ).toBe(1);
              return { kind: name, runs };
            }),
          ),
      );
    }),
  );
  const checksums = trials.flatMap((trial) =>
    trial
      .filter(({ kind }) => kind === "visible" || kind === "legacy")
      .flatMap(({ runs }) => runs.map(({ sha256 }) => sha256)),
  );
  expect(new Set(checksums).size).toBe(1);
  const file = await commands.writeBenchmark(
    "cold-boot-paired",
    JSON.stringify(trials, undefined, 2),
  );
  const ready = trials.flatMap((trial) =>
    trial
      .filter(({ kind }) => kind === "ready-badge")
      .flatMap(({ runs }) =>
        runs
          .filter(({ label }) => label === "current")
          .map(({ clickToSignedMs }) => clickToSignedMs),
      ),
  );
  expect(summary(ready).p50, "prewarmed badge click to signed").toBeLessThanOrEqual(110);
  console.info(file);
}, 180_000);

it("measures cold and warm single signatures and batches in a Chromium worker", async () => {
  const program = Effect.gen(function* () {
    const client = yield* LocalClient;
    const corpus = yield* fixtures.pipe(phase("fixtures", "1 minute"));
    const [contract] = corpus;
    if (contract === undefined) return yield* Effect.die("Expected the contract fixture.");

    const coldTrials = perfTrials ?? 3;
    const cold = yield* Effect.forEach(Array.from({ length: coldTrials }), () =>
      coldPlain(contract, plainWorker),
    ).pipe(phase("cold plain worker", "1 minute"));
    const coldBundled = yield* Effect.forEach(Array.from({ length: coldTrials }), () =>
      coldPlain(contract, bundledWorker),
    ).pipe(phase("cold bundled worker", "1 minute"));
    const coldPrewarmed = yield* Effect.forEach(Array.from({ length: coldTrials }), () =>
      coldPlain(contract, bundledWorker, true),
    ).pipe(phase("cold prewarmed worker", "1 minute"));
    const coldSigning = yield* Effect.forEach(Array.from({ length: coldTrials }), () =>
      coldPlain(contract, bundledSigningWorker),
    ).pipe(phase("cold signing worker", "1 minute"));

    yield* client.prewarm().pipe(phase("prewarm", "30 seconds"));
    yield* blockNetwork;
    const session = yield* openSession;
    const warm = yield* Effect.forEach(corpus, (fixture) =>
      Effect.gen(function* () {
        yield* Effect.forEach(
          Array.from({ length: fixture.warmups }),
          () => signOnce(fixture, session),
          { discard: true },
        );
        const samples = yield* Effect.forEach(Array.from({ length: fixture.samples }), () =>
          signOnce(fixture, session),
        );
        return { fixture: fixture.name, bytes: fixture.bytes.byteLength, ...summarize(samples) };
      }).pipe(phase(`warm ${fixture.name}`, "1 minute")),
    );

    const afterWarm = yield* Effect.promise(() => commands.sampleRuntimeMemory());
    const batches = [];
    yield* batchRun(10, session).pipe(phase("batch warmup 10", "30 seconds"));
    const batchRuns = new Map<number, Array<Effect.Success<ReturnType<typeof batchRun>>>>();
    const batchCounts = [50, 200];
    const batchTrials = perfTrials ?? 3;
    for (const count of batchCounts) batchRuns.set(count, []);
    for (const trial of Array.from({ length: batchTrials }, (_, index) => index)) {
      const order = trial % 2 === 0 ? batchCounts : [...batchCounts].reverse();
      for (const count of order) {
        batchRuns
          .get(count)
          ?.push(
            yield* batchRun(count, session).pipe(
              phase(`batch ${count} trial ${trial + 1}`, "30 seconds"),
            ),
          );
      }
    }
    for (const count of batchCounts) {
      const runs = batchRuns.get(count) ?? [];
      batches.push({
        documents: count,
        prepareMs: summary(runs.map(({ prepareMs }) => prepareMs)),
        signMs: summary(runs.map(({ signMs }) => signMs)),
        totalMs: summary(runs.map(({ totalMs }) => totalMs)),
        budgetPeakBytes: Math.max(...runs.map(({ budgetPeakBytes }) => budgetPeakBytes)),
        pageHeapPeakBytes: Math.max(...runs.map(({ pageHeapBytes }) => pageHeapBytes)),
        workerHeapPeakBytes: Math.max(...runs.map(({ workerHeapBytes }) => workerHeapBytes)),
        workerBackingMinBytes: Math.min(
          ...runs.map(({ workerBackingBytes }) => workerBackingBytes),
        ),
        workerBackingPeakBytes: Math.max(
          ...runs.map(({ workerBackingBytes }) => workerBackingBytes),
        ),
        workers: Math.max(...runs.map(({ workers }) => workers)),
      });
    }
    yield* client.closeA1();
    return {
      cold: summarize(cold),
      coldBundled: summarize(coldBundled),
      coldPrewarmed: summarize(coldPrewarmed),
      coldSigning: summarize(coldSigning),
      warm,
      backingAfterWarmBytes: afterWarm.workerBackingBytes,
      batches,
    };
  });

  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const measured = yield* Effect.scoped(program).pipe(
        Effect.provide(localClientLayer(plainWorker, { requestTimeout: Duration.seconds(120) })),
        phase("measured program", "5 minutes"),
      );
      return {
        hardwareConcurrency: navigator.hardwareConcurrency,
        bundleSizes: inject("bundleSizes"),
        ...measured,
      };
    }),
  );
  const json = JSON.stringify(result, null, 2);
  console.info(json);
  await commands.writeBenchmark("signing", json);

  const p50 = (value: unknown) =>
    typeof value === "object" && value !== null && "p50" in value && typeof value.p50 === "number"
      ? value.p50
      : Infinity;
  const warm = (fixture: string, metric: string) =>
    p50(
      new Map(Object.entries(result.warm.find((row) => row.fixture === fixture) ?? {})).get(metric),
    );
  const batch = (documents: number) =>
    p50(result.batches.find((row) => row.documents === documents)?.totalMs);
  const gates = [
    { name: "contract-1p prepare", measured: warm("contract-1p", "prepareMs"), limit: 5 },
    { name: "contract-1p confirm", measured: warm("contract-1p", "confirmMs"), limit: 8 },
    { name: "report-100p total", measured: warm("report-100p", "totalMs"), limit: 25 },
    { name: "synthetic-21mib prepare", measured: warm("synthetic-21mib", "prepareMs"), limit: 140 },
    { name: "synthetic-21mib confirm", measured: warm("synthetic-21mib", "confirmMs"), limit: 12 },
    { name: "synthetic-21mib total", measured: warm("synthetic-21mib", "totalMs"), limit: 210 },
    { name: "batch of 50 total", measured: batch(50), limit: 250 },
    { name: "batch of 200 total", measured: batch(200), limit: 800 },
    {
      name: "cold bundled first signature",
      measured: p50(result.coldBundled["firstSignatureMs"]),
      limit: 325,
    },
    {
      name: "cold bundled signing-only Hello",
      measured: p50(result.coldSigning["bootMs"]),
      limit: 210,
    },
    {
      name: "cold bundled signing-only first signature",
      measured: p50(result.coldSigning["firstSignatureMs"]),
      limit: 275,
    },
    {
      name: "signing-only A1 open and signature after Hello",
      measured: p50(result.coldSigning["afterBootMs"]),
      limit: 115,
    },
    { name: "bundled prewarm", measured: p50(result.coldPrewarmed["prewarmMs"]), limit: 500 },
    { name: "cold A1 open", measured: p50(result.cold["a1OpenMs"]), limit: 70 },
  ];
  for (const { name, measured, limit } of gates) {
    expect.soft(measured, name).toBeLessThanOrEqual(limit);
  }
}, 900_000);

it("compares vector badge and text-only signing in paired Chromium trials", async () => {
  const results = await Effect.runPromise(
    Effect.gen(function* () {
      const client = yield* LocalClient;
      const revision = yield* client.composeDocument({ document: contractDocument(1) });
      const bytes = yield* client.exportDocument(revision.handle);
      yield* client.releaseDocument(revision.handle);
      const session = yield* openSession;
      yield* client.prewarm();

      const signSingle = (badge: boolean) => {
        const appearance: PdfPrepareOptions["appearance"] = badge
          ? { kind: "badge" }
          : { kind: "visible" };
        return signOnce(
          {
            name: "contract-1p",
            bytes,
            options: (binding) => ({ ...contractOptions(binding), appearance }),
            warmups: 0,
            samples: 1,
          },
          session,
          true,
        );
      };
      const run = (badge: boolean) => {
        const appearance: PdfPrepareOptions["appearance"] = badge
          ? { kind: "badge" }
          : { kind: "visible" };
        return Effect.gen(function* () {
          const single = yield* signSingle(badge);
          const batch = yield* batchRun(200, session, appearance).pipe(
            phase(`${badge ? "badge" : "text"} batch 200`, "1 minute"),
          );
          return {
            badge,
            singlePrepareMs: single.prepareMs,
            renderMs: single.renderMs,
            signedBytes: single.signedBytes,
            batchPrepareMs: batch.prepareMs,
            batchTotalMs: batch.totalMs,
          };
        });
      };
      const firstBadge = yield* signSingle(true);
      yield* signSingle(false);
      yield* blockNetwork;
      const badgePairs = perfTrials ?? 2;
      const pairs = yield* Effect.forEach(
        Array.from({ length: badgePairs }, (_, index) => index),
        (index) => Effect.forEach(index % 2 === 0 ? [false, true] : [true, false], run),
      );
      const rows = pairs.flat();
      yield* client.closeA1();
      const summarizeMode = (badge: boolean) =>
        summarize(
          rows.filter((row) => row.badge === badge).map(({ badge: _badge, ...timings }) => timings),
        );
      return { firstBadge, withoutBadge: summarizeMode(false), withBadge: summarizeMode(true) };
    }).pipe(
      Effect.scoped,
      Effect.provide(localClientLayer(plainWorker, { requestTimeout: Duration.seconds(120) })),
      phase("badge comparison", "10 minutes"),
    ),
  );
  const json = JSON.stringify(results, null, 2);
  console.info(json);
  await commands.writeBenchmark("signing-badge", json);
}, 900_000);

it("keeps the tools worker JavaScript within budget", () => {
  const worker = inject("bundleSizes").worker?.["worker.js"] ?? 0;
  expect(worker, "tools worker entry bytes").toBeGreaterThan(0);
  expect(worker, "tools worker entry bytes").toBeLessThanOrEqual(1_096_300);
});
