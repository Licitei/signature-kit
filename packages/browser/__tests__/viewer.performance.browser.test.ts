import { Effect } from "effect";
import { expect, inject, it } from "vitest";
import { commands } from "vitest/browser";
import { PdfCore } from "@signature-kit/engine/wasm/pdf-core";
import { pdfCoreBrowserLayer } from "@signature-kit/engine/wasm/browser";
import { signingCorpus } from "../../../tooling/testing/pdf-signing-benchmark.js";
import { createPages } from "../../../tooling/testing/fixtures/local/pdf.js";
import { LocalClient, localClientLayer } from "../src/client.js";
import { paintPage } from "../src/viewer.js";

const createWorker = () =>
  new Worker(new URL("../src/worker.ts", import.meta.url), { type: "module" });
const fixtures = import.meta.glob<string>(
  [
    "../../../crates/pdf/tests/fixtures/pdf/render/{embedded-fonts,images,masks,rotated}.pdf",
    "../../../crates/pdf/tests/fixtures/pdf/habilitacao-150.pdf",
  ],
  { query: "?url", import: "default", eager: true },
);
const fixture = (name: string) => {
  const url = Object.entries(fixtures).find(([path]) => path.endsWith(`/${name}.pdf`))?.[1];
  return fetchBytes(url ?? expect.fail(`Missing PDF fixture ${name}`));
};
const fetchBytes = async (url: string) => new Uint8Array(await (await fetch(url)).arrayBuffer());
const filesystemUrl = (path: string) =>
  `/@fs${path
    .split("/")
    .map((part) => encodeURIComponent(part))
    .join("/")}`;

type Source = {
  readonly name: string;
  readonly bytes: Uint8Array;
};
type Trial = {
  readonly round: number;
  readonly openMs: number;
  readonly firstMs: number;
  readonly ttfpMs: number;
  readonly scrollMs: number;
  readonly scrollPages: number;
  readonly scrollPagesPerSecond: number;
};

const trials = 12;
const scrollPages = 8;
const scale = 1;

const round = (value: number) => Math.round(value * 100) / 100;
const median = (values: ReadonlyArray<number>) => {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.floor((sorted.length - 1) / 2)] ?? 0;
};
const summarize = (values: ReadonlyArray<number>) => ({
  min: round(Math.min(...values)),
  median: round(median(values)),
});
const summarizeTrials = (rows: ReadonlyArray<Trial>) => ({
  trials: rows.length,
  openMs: summarize(rows.map((row) => row.openMs)),
  firstMs: summarize(rows.map((row) => row.firstMs)),
  ttfpMs: summarize(rows.map((row) => row.ttfpMs)),
  scrollPagesPerSecond: summarize(rows.map((row) => row.scrollPagesPerSecond)),
  scrollMs: summarize(rows.map((row) => row.scrollMs)),
});

const largePdf = Effect.gen(function* () {
  const core = yield* PdfCore;
  const entry = signingCorpus(core).find(({ name }) => name === "synthetic-21mib");
  if (entry === undefined) return yield* Effect.die("Missing the 21 MiB corpus entry.");
  return yield* entry.pdf;
}).pipe(Effect.provide(pdfCoreBrowserLayer), Effect.orDie);

const measure = (canvas: HTMLCanvasElement, source: Source, roundIndex: number) =>
  Effect.gen(function* () {
    const client = yield* LocalClient;
    const started = performance.now();
    const { handle } = yield* client.openDocument(source.bytes);
    const opened = performance.now();
    yield* paintPage(canvas, { handle, pageIndex: 0, scale, rotation: 0 });
    const firstDone = performance.now();
    const inspection = yield* client.inspectPdf(handle);
    expect(inspection.pageCount).toBeGreaterThan(0);
    const scrollStarted = performance.now();
    for (let step = 0; step < scrollPages; step += 1) {
      const pageIndex = (1 + step * 7 + roundIndex) % inspection.pageCount;
      yield* paintPage(canvas, { handle, pageIndex, scale, rotation: 0 });
    }
    const scrollDone = performance.now();
    yield* client.releaseDocument(handle);
    const scrollMs = scrollDone - scrollStarted;
    return {
      round: roundIndex,
      openMs: opened - started,
      firstMs: firstDone - opened,
      ttfpMs: firstDone - started,
      scrollMs,
      scrollPages,
      scrollPagesPerSecond: (scrollPages * 1000) / scrollMs,
    } satisfies Trial;
  });

it("measures viewer time to first page and scrolling throughput", async () => {
  const novelPath = inject("benchmarkNovelPdfPath");
  const large = await Effect.runPromise(largePdf);
  const sources: Source[] = [
    { name: "fixture-embedded-fonts", bytes: await fixture("embedded-fonts") },
    { name: "fixture-images", bytes: await fixture("images") },
    { name: "fixture-masks", bytes: await fixture("masks") },
    { name: "fixture-rotated", bytes: await fixture("rotated") },
    { name: "fixture-habilitacao-150", bytes: await fixture("habilitacao-150") },
    { name: "generated-20", bytes: createPages(20) },
    { name: "synthetic-21mib", bytes: large },
  ];
  if (novelPath.length > 0) {
    sources.push({
      name: "external-novel-19004",
      bytes: await fetchBytes(filesystemUrl(novelPath)),
    });
  }

  const rows = new Map<string, Trial[]>();
  const canvas = document.createElement("canvas");
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const client = yield* LocalClient;
        yield* client.prewarm();
        for (let roundIndex = 0; roundIndex < trials; roundIndex += 1) {
          for (let offset = 0; offset < sources.length; offset += 1) {
            const source =
              sources[(roundIndex + offset) % sources.length] ?? expect.fail("Missing source");
            const trial = yield* measure(canvas, source, roundIndex);
            const existing = rows.get(source.name) ?? [];
            existing.push(trial);
            rows.set(source.name, existing);
          }
        }
      }).pipe(Effect.provide(localClientLayer(createWorker))),
    ),
  );

  const summary = Object.fromEntries(
    sources.map((source) => {
      const measurements = rows.get(source.name) ?? [];
      expect(measurements).toHaveLength(trials);
      return [source.name, summarizeTrials(measurements)];
    }),
  );
  const file = await commands.writeBenchmark(
    "viewer",
    JSON.stringify({ scale, trials, scrollPages, summary }, undefined, 2),
  );
  console.info(file, JSON.stringify(summary));
}, 600_000);
