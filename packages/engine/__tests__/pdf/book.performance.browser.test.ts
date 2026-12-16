import wasmUrl from "@signature-kit/engine/signature-kit.wasm?url";
import { makePdfCore } from "@signature-kit/engine/wasm/pdf-core";
import { Effect } from "effect";
import { expect, inject, it } from "vitest";
import { commands } from "vitest/browser";
import { bookProjection } from "../../bench/book-projection.ts";
import { bookRanges, sharedBookBytes } from "../../bench/book-schedule.ts";
import type { openWasm } from "../../bench/book-wasm.ts";

type WorkerResult = ReturnType<ReturnType<typeof openWasm>["read"]> & { fallback: boolean };

const modes = [
  "copy",
  "shared",
  "shared-control",
  "planned",
  "sliced",
  "sliced-worker",
  "weighted",
  "steal",
];

const makeWorker = Effect.acquireRelease(
  Effect.sync(
    () => new Worker(new URL("./book-benchmark.worker.ts", import.meta.url), { type: "module" }),
  ),
  (worker) => Effect.sync(() => worker.terminate()),
);

const receive = <A>(worker: Worker) =>
  new Promise<A>((resolve, reject) => {
    const clear = () => {
      worker.removeEventListener("message", success);
      worker.removeEventListener("error", failure);
      worker.removeEventListener("messageerror", failure);
    };
    const success = (event: MessageEvent<A>) => {
      clear();
      resolve(event.data);
    };
    const failure = (event: Event) => {
      clear();
      reject(event);
    };
    worker.addEventListener("message", success);
    worker.addEventListener("error", failure);
    worker.addEventListener("messageerror", failure);
  });

const digest = async (markdown: string) =>
  Array.from(
    new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(markdown))),
    (byte) => byte.toString(16).padStart(2, "0"),
  ).join("");

async function run(module: WebAssembly.Module, bytes: Uint8Array, pages: number, mode: string) {
  const start = performance.now();
  const count = Math.min(8, pages);
  const useShared = mode !== "copy" && globalThis.crossOriginIsolated;
  const pdf = sharedBookBytes(bytes, useShared);
  const plan =
    mode === "copy" || mode === "shared" || mode === "shared-control"
      ? undefined
      : mode === "sliced-worker"
        ? {
            index: await Effect.runPromise(
              Effect.scoped(
                Effect.gen(function* () {
                  const worker = yield* makeWorker;
                  return yield* Effect.promise(() => {
                    const ready = receive<Uint8Array>(worker);
                    worker.postMessage({ module, pdf, planOnly: true });
                    return ready;
                  });
                }),
              ),
            ),
            pageCosts: undefined,
          }
        : await Effect.runPromise(
            makePdfCore(module).pipe(Effect.flatMap((core) => core.bookPlan(pdf))),
          );
  const index = plan === undefined ? undefined : sharedBookBytes(plan.index, useShared);
  const ranges = bookRanges(
    pages,
    mode === "steal" ? count * 2 : count,
    mode === "weighted" ? plan?.pageCosts : undefined,
  );
  const project =
    mode.startsWith("sliced") && index !== undefined && useShared
      ? bookProjection(index)
      : undefined;
  const projections =
    project === undefined
      ? []
      : ranges.map((range) => {
          const projected = project(pdf, range);
          return projected.bytes < pdf.byteLength ? projected : undefined;
        });
  const coordinatorMs = performance.now() - start;
  const queue = ranges.entries();
  const output: WorkerResult[] = [];
  const workers = await Effect.runPromise(
    Effect.forEach(
      Array.from({ length: count }, (_, workerIndex) => workerIndex),
      (workerIndex) =>
        Effect.scoped(
          Effect.gen(function* () {
            const launched = performance.now();
            const worker = yield* makeWorker;
            const uploadMs = yield* Effect.promise(() => {
              const ready = receive<number>(worker);
              worker.postMessage({ module, pdf, index, projection: projections[workerIndex] });
              return ready;
            });
            const startupMs = performance.now() - launched;
            const pinned = ranges[workerIndex];
            const tasks =
              mode === "steal"
                ? queue
                : pinned === undefined
                  ? []
                  : [[workerIndex, pinned] satisfies [number, typeof pinned]];
            const results: WorkerResult[] = [];
            for (const [ordinal, range] of tasks) {
              const result = yield* Effect.promise(() => {
                const pending = receive<WorkerResult>(worker);
                worker.postMessage(range);
                return pending;
              });
              output[ordinal] = result;
              results.push(result);
            }
            return {
              startupMs,
              uploadMs,
              finishMs: performance.now() - start,
              wasmBytes: Math.max(0, ...results.map((result) => result.wasmBytes)),
              tasks: results.length,
            };
          }),
        ),
      { concurrency: "unbounded" },
    ),
  );
  const markdown = output.map((result) => result.markdown).join("");
  const wallMs = performance.now() - start;
  return {
    mode,
    wallMs,
    coordinatorMs,
    workers,
    shared: useShared,
    planBytes: index?.byteLength ?? 0,
    fallbackWorkers: output.filter((result) => result.fallback).length,
    wasmInputBytes:
      projections.length === 0
        ? pdf.byteLength * count
        : projections.reduce((sum, part) => sum + (part?.bytes ?? pdf.byteLength), 0) +
          output.filter((result) => result.fallback).length * pdf.byteLength,
    pages: output.reduce((sum, result) => sum + result.pages, 0),
    wasmBytes: workers.reduce((sum, worker) => sum + worker.wasmBytes, 0),
    digest: await digest(markdown),
  };
}

const novelPdfUrl = inject("benchmarkNovelPdfUrl");

it.skipIf(novelPdfUrl === undefined)(
  "measures whole-book ranges in Chromium workers",
  async () => {
    const requested = inject("bookBrowserModes") ?? modes;
    expect(requested.length).toBeGreaterThan(0);
    expect(requested.every((mode) => modes.includes(mode))).toBe(true);
    expect(globalThis.crossOriginIsolated).toBe(requested.some((mode) => mode !== "copy"));
    const response = await fetch(novelPdfUrl ?? expect.fail("Missing the benchmark PDF URL"));
    expect(response.ok).toBe(true);
    const pdf = new Uint8Array(await response.arrayBuffer());
    const module = await WebAssembly.compileStreaming(fetch(wasmUrl));
    const reference = await Effect.runPromise(
      makePdfCore(module).pipe(Effect.flatMap((core) => core.book(pdf))),
    );
    const expected = await digest(reference.markdown);
    const samples = [];
    const paths: string[] = [];
    for (const trial of Array.from({ length: inject("bookBrowserTrials") }, (_, index) => index)) {
      const offset = trial % requested.length;
      for (const mode of [...requested.slice(offset), ...requested.slice(0, offset)]) {
        const row = await run(module, pdf, reference.pages, mode);
        expect(row.pages).toBe(reference.pages);
        expect(row.digest).toBe(expected);
        if (mode !== "copy") expect(row.shared).toBe(true);
        samples.push({ trial: trial + 1, ...row });
      }
      paths.push(
        await commands.writeBenchmark("book-workers-chromium", JSON.stringify(samples, null, 2)),
      );
    }
    console.log(paths.at(-1) ?? "");
  },
  600_000,
);
