import { closeSync, openSync, readSync, readdirSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import { bookProjection } from "./book-projection.ts";
import { bookRanges, sharedBookBytes } from "./book-schedule.ts";
import { openSlicedWasm, openWasm } from "./book-wasm.ts";

type Stats = {
  readonly pages: number;
  readonly wallMs: number;
  readonly cpuMs: number;
  readonly peakRssKiB: number;
  readonly wasmBytes: number;
  readonly outputBytes: number;
  readonly uploadMs: number | null;
  readonly downloadMs: number | null;
  readonly alphanumerics: number;
  readonly chapterHeadings: number;
  readonly emptyPages: number | null;
  readonly digest: string;
  readonly numberedChapters: number;
  readonly bytesRead: number | null;
  readonly fallbackWorkers: number | null;
  readonly coordinatorMs?: number;
  readonly planBytes?: number;
  readonly wasmInputBytes?: number;
  readonly sparseRounds?: number;
  readonly sharedInput?: boolean;
  readonly workerTimings?: ReadonlyArray<{ startupMs: number; finishMs: number; tasks: number }>;
};

function wasmText(module: WebAssembly.Module, pdf: Uint8Array, mode: string) {
  const opened = openWasm(module, pdf);
  try {
    return opened.read(mode, 0, 0);
  } finally {
    opened.close();
  }
}

function indexBytes(module: WebAssembly.Module, pdf: Uint8Array) {
  const opened = openWasm(module, pdf);
  try {
    return opened.prepare();
  } finally {
    opened.close();
  }
}

async function prepareInWorker(module: WebAssembly.Module, pdf: Uint8Array) {
  const worker = new Worker(import.meta.filename, { workerData: { module, pdf, planOnly: true } });
  try {
    return await new Promise<Uint8Array>((resolve, reject) => {
      worker.once("message", resolve);
      worker.once("error", reject);
      worker.once("exit", (code) => reject(new Error(`Book planner exited with status ${code}`)));
    });
  } finally {
    await worker.terminate();
  }
}

function sharedFile(file: string) {
  const bytes = new Uint8Array(new SharedArrayBuffer(statSync(file).size));
  const fd = openSync(file, "r");
  try {
    const fill = (offset: number): void => {
      if (offset >= bytes.length) return;
      const count = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (count === 0) throw new Error("PDF ended during shared input read");
      fill(offset + count);
    };
    fill(0);
  } finally {
    closeSync(fd);
  }
  return bytes;
}

function quality(text: string, markdown = true) {
  const alphanumerics = Array.from(text.matchAll(/[\p{L}\p{N}]+/gu)).reduce(
    (total, match) => total + Array.from(match[0]).length,
    0,
  );
  const chapterPattern = markdown
    ? /^#{1,6}[ \t]+(?:chapter|cap[ií]tulo)[ \t]+(\d+)\b/gimu
    : /^[ \t]*(?:chapter|cap[ií]tulo)[ \t]+(\d+)\b/gimu;
  const numberedChapters = new Set(
    Array.from(text.matchAll(chapterPattern), (match) => Number(match[1])),
  ).size;
  return {
    outputBytes: Buffer.byteLength(text),
    numberedChapters,
    alphanumerics,
    chapterHeadings: [...text.matchAll(/^#{1,6}\s+(?:chapter|cap[ií]tulo|volume)\b/gimu)].length,
    digest: new Bun.CryptoHasher("sha256").update(text).digest("hex"),
  };
}

async function measure(mode: string, file: string, pages: number, workers: number): Promise<Stats> {
  const cpuStart = process.cpuUsage();
  const started = performance.now();
  const wasm = Bun.file(
    (mode === "baseline" ? process.env.SIGNATURE_KIT_BOOK_BASELINE_WASM : undefined) ??
      process.env.SIGNATURE_KIT_BOOK_WASM ??
      new URL("../dist/wasm/signature-kit.wasm", import.meta.url),
  );
  const module = await WebAssembly.compile(await wasm.arrayBuffer());
  const fanout = mode.startsWith("parallel");
  const result = fanout
    ? await parallel(module, file, pages, workers, mode)
    : {
        ...wasmText(module, new Uint8Array(await Bun.file(file).arrayBuffer()), mode),
        bytesRead: statSync(file).size,
        fallbackWorkers: null,
      };
  const wallMs = performance.now() - started;
  const cpu = process.cpuUsage(cpuStart);
  return {
    pages: result.pages,
    wallMs,
    cpuMs: (cpu.user + cpu.system) / 1000,
    peakRssKiB: process.resourceUsage().maxRSS,
    wasmBytes: result.wasmBytes,
    uploadMs: result.uploadMs,
    downloadMs: result.downloadMs,
    emptyPages: result.emptyPages,
    bytesRead: result.bytesRead,
    fallbackWorkers: result.fallbackWorkers,
    ...("workerTimings" in result
      ? {
          coordinatorMs: result.coordinatorMs,
          planBytes: result.planBytes,
          wasmInputBytes: result.wasmInputBytes,
          sparseRounds: result.sparseRounds,
          sharedInput: result.sharedInput,
          workerTimings: result.workerTimings,
        }
      : {}),
    ...quality(result.markdown),
  };
}

async function lazyText(module: WebAssembly.Module, file: string, start: number, end: number) {
  const { Effect } = await import("effect");
  const { makePdfCore, pdfCoreBlobSource } = await import("../dist/wasm/pdf-core.js");
  const probe = process.env.SIGNATURE_KIT_BOOK_PROBE_BYTES;
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const core = yield* makePdfCore(module);
        const document = yield* core.openLazy(pdfCoreBlobSource(Bun.file(file)), {
          allowFullRead: process.env.SIGNATURE_KIT_BOOK_REQUIRE_LAZY !== "1",
          ...(probe === undefined ? {} : { probeBytes: Number(probe) }),
        });
        const result = yield* document.book({ start, end });
        const stats = yield* document.stats;
        return {
          markdown: result.markdown,
          pages: result.pages,
          wasmBytes: yield* core.wasmMemoryBytes(),
          uploadMs: null,
          downloadMs: null,
          bytesRead: stats.bytesRead,
          sparseRounds: stats.rounds,
          fallback: stats.strategy === "fallback",
          emptyPages: result.pages - result.nonemptyPages,
        };
      }),
    ),
  );
}

type WorkerResult =
  | Awaited<ReturnType<typeof lazyText>>
  | (ReturnType<ReturnType<typeof openWasm>["read"]> & {
      bytesRead: number;
      fallback: boolean;
      sparseRounds: number;
    });

async function parallel(
  module: WebAssembly.Module,
  file: string,
  pages: number,
  workers: number,
  mode: string,
) {
  const lazy = mode === "parallel-lazy";
  const started = performance.now();
  const share =
    process.env.SIGNATURE_KIT_BOOK_SHARED !== "0" && typeof SharedArrayBuffer !== "undefined";
  const pdf = lazy
    ? undefined
    : share
      ? sharedFile(file)
      : new Uint8Array(await Bun.file(file).arrayBuffer());
  const plan =
    pdf === undefined ||
    mode === "parallel" ||
    mode === "parallel-control" ||
    mode === "parallel-sliced-worker"
      ? undefined
      : await preparePlan(module, pdf);
  const prepared =
    pdf === undefined
      ? undefined
      : mode === "parallel-sliced-worker"
        ? await prepareInWorker(module, pdf)
        : plan?.index;
  const index = prepared === undefined ? undefined : sharedBookBytes(prepared, share);
  const count = Math.min(workers, pages);
  const ranges = bookRanges(
    pages,
    mode === "parallel-steal" ? count * 2 : count,
    mode === "parallel-weighted" ? plan?.pageCosts : undefined,
  );
  const project =
    mode.startsWith("parallel-sliced") && index !== undefined && share
      ? bookProjection(index)
      : undefined;
  const projections =
    pdf === undefined || project === undefined
      ? []
      : ranges.map((range) => {
          const projected = project(pdf, range);
          return projected.bytes < pdf.byteLength ? projected : undefined;
        });
  const coordinatorMs = performance.now() - started;
  const queue = ranges.entries();
  const output: WorkerResult[] = [];
  const workerMetrics = await Promise.all(
    Array.from({ length: count }, async (_, workerIndex) => {
      const workerStart = performance.now();
      const worker = new Worker(import.meta.filename, {
        workerData: { module, pdf, index, file, projection: projections[workerIndex] },
      });
      const receive = <A>() =>
        new Promise<A>((accept, reject) => {
          const clear = () => {
            worker.off("message", message);
            worker.off("error", failure);
            worker.off("exit", ended);
          };
          const message = (value: A) => {
            clear();
            accept(value);
          };
          const failure = (error: Error) => {
            clear();
            reject(error);
          };
          const ended = (code: number) =>
            failure(new Error(`Book worker exited with status ${code}`));
          worker.on("message", message);
          worker.on("error", failure);
          worker.on("exit", ended);
        });
      try {
        const uploadMs = await receive<number>();
        const startupMs = performance.now() - workerStart;
        const pinned = ranges[workerIndex];
        const assigned =
          mode === "parallel-steal"
            ? queue
            : pinned === undefined
              ? []
              : [[workerIndex, pinned] satisfies [number, typeof pinned]];
        const results: WorkerResult[] = [];
        for (const [ordinal, range] of assigned) {
          const pending = receive<WorkerResult>();
          worker.postMessage(range);
          const result = await pending;
          output[ordinal] = result;
          results.push(result);
        }
        return {
          startupMs,
          finishMs: performance.now() - started,
          tasks: results.length,
          wasmBytes: Math.max(0, ...results.map((result) => result.wasmBytes)),
          uploadMs,
        };
      } finally {
        await worker.terminate();
      }
    }),
  );
  return {
    markdown: output.map((task) => task.markdown).join(""),
    pages: output.reduce((sum, task) => sum + task.pages, 0),
    wasmBytes: workerMetrics.reduce((sum, worker) => sum + worker.wasmBytes, 0),
    uploadMs: lazy ? null : workerMetrics.reduce((sum, worker) => sum + worker.uploadMs, 0),
    downloadMs: lazy ? null : output.reduce((sum, task) => sum + (task.downloadMs ?? 0), 0),
    bytesRead: lazy ? output.reduce((sum, task) => sum + task.bytesRead, 0) : statSync(file).size,
    emptyPages: output.reduce((sum, task) => sum + task.emptyPages, 0),
    fallbackWorkers:
      lazy || project !== undefined ? output.filter((task) => task.fallback).length : null,
    coordinatorMs,
    planBytes: index?.byteLength ?? 0,
    wasmInputBytes:
      pdf === undefined
        ? undefined
        : projections.length === 0
          ? pdf.byteLength * count
          : projections.reduce((sum, part) => sum + (part?.bytes ?? pdf.byteLength), 0) +
            output.filter((task) => task.fallback).length * pdf.byteLength,
    sparseRounds: output.reduce((rounds, task) => rounds + task.sparseRounds, 0),
    sharedInput: share && !lazy,
    workerTimings: workerMetrics.map(({ startupMs, finishMs, tasks }) => ({
      startupMs,
      finishMs,
      tasks,
    })),
  };
}

async function preparePlan(module: WebAssembly.Module, pdf: Uint8Array) {
  const { Effect } = await import("effect");
  const { makePdfCore } = await import("../dist/wasm/pdf-core.js");
  return Effect.runPromise(makePdfCore(module).pipe(Effect.flatMap((core) => core.bookPlan(pdf))));
}

function poppler(file: string, layout: boolean) {
  const result = Bun.spawnSync([
    "python3",
    "-c",
    `
import json, os, subprocess, sys, time
start = time.monotonic()
process = subprocess.Popen(["pdftotext", *sys.argv[2:], sys.argv[1], "-"], stdout=subprocess.PIPE)
data = process.stdout.read()
_, status, usage = os.wait4(process.pid, 0)
process.returncode = os.waitstatus_to_exitcode(status)
if process.returncode:
    sys.exit(process.returncode)
print(json.dumps([(time.monotonic() - start) * 1000, (usage.ru_utime + usage.ru_stime) * 1000, usage.ru_maxrss]), file=sys.stderr)
sys.stdout.buffer.write(data)
`,
    file,
    ...(layout ? ["-layout"] : []),
  ]);
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  const [wallMs, cpuMs, peakRssKiB] = JSON.parse(
    result.stderr.toString().trim().split("\n").at(-1) ?? "[]",
  );
  const text = result.stdout.toString();
  const pages = text.split("\f");
  if (pages.at(-1) === "") pages.pop();
  const chapterHeadings = [...text.matchAll(/^\s*(?:chapter|cap[ií]tulo|volume)\s+\w+/gimu)].length;
  return {
    pages: pages.length,
    wallMs,
    cpuMs,
    peakRssKiB,
    wasmBytes: 0,
    uploadMs: 0,
    downloadMs: 0,
    emptyPages: pages.filter((page) => page.trim() === "").length,
    bytesRead: null,
    fallbackWorkers: null,
    ...quality(text, false),
    chapterHeadings,
  };
}

async function bench(dir: string) {
  const modes = (
    process.env.SIGNATURE_KIT_BOOK_MODES ??
    "poppler,poppler-layout,baseline,wasm,parallel,parallel-lazy,native"
  ).split(",");
  const repetitions = Number(process.env.SIGNATURE_KIT_BOOK_TRIALS ?? 1);
  const workers = Number(process.env.SIGNATURE_KIT_BOOK_WORKERS ?? 4);
  if (
    !Number.isSafeInteger(repetitions) ||
    repetitions < 1 ||
    !Number.isSafeInteger(workers) ||
    workers < 1
  ) {
    throw new Error("Trials and workers must be positive integers");
  }
  const files =
    process.argv.length > 2
      ? process.argv.slice(2).map((file) => resolve(dir, file))
      : readdirSync(dir)
          .filter((file) => file.toLowerCase().endsWith(".pdf"))
          .sort()
          .map((file) => join(dir, file));
  if (files.length === 0) throw new Error("No PDFs in the book corpus");
  for (const file of files) {
    const pdfinfo = Bun.spawnSync(["pdfinfo", file]);
    const pages = Number(/^Pages:\s+(\d+)/m.exec(pdfinfo.stdout.toString())?.[1]);
    if (pdfinfo.exitCode !== 0 || !Number.isSafeInteger(pages) || pages < 1) {
      throw new Error(`Cannot determine page count for ${basename(file)}`);
    }
    const inputBytes = statSync(file).size;
    const samples = new Map<string, Stats[]>();
    const failed = new Set<string>();
    for (const trial of Array.from({ length: repetitions }, (_, index) => index)) {
      const offset = trial % modes.length;
      for (const mode of [...modes.slice(offset), ...modes.slice(0, offset)]) {
        if (failed.has(mode)) continue;
        try {
          const result =
            mode === "poppler" || mode === "poppler-layout"
              ? poppler(file, mode === "poppler-layout")
              : childMeasure(mode, file, pages, workers);
          const rows = samples.get(mode) ?? [];
          rows.push(result);
          samples.set(mode, rows);
          console.log(JSON.stringify({ file: basename(file), trial: trial + 1, mode, ...result }));
        } catch (error) {
          failed.add(mode);
          console.error(JSON.stringify({ file: basename(file), mode, error: String(error) }));
        }
      }
    }
    const reference = best(samples.get("poppler"));
    const wasm = best(samples.get("wasm") ?? samples.get("parallel"));
    for (const [mode, rows] of samples) {
      const fastest = best(rows);
      if (fastest === undefined) continue;
      const compare = mode.startsWith("parallel") || mode === "native";
      const matchingWasmDigest =
        compare && wasm !== undefined ? wasm.digest === fastest.digest : null;
      console.log(
        JSON.stringify({
          file: basename(file),
          mode,
          trials: rows.length,
          expectedPages: pages,
          inputBytes,
          ...fastest,
          pagesPerSecond: (fastest.pages * 1000) / fastest.wallMs,
          mbPerSecond: inputBytes / fastest.wallMs / 1000,
          vsPoppler: reference === undefined ? null : reference.wallMs / fastest.wallMs,
          characterRatio:
            reference === undefined ? null : fastest.alphanumerics / reference.alphanumerics,
          matchingWasmDigest,
        }),
      );
      if (rows.some((row) => row.pages !== pages || row.digest !== fastest.digest))
        process.exitCode = 1;
      if (matchingWasmDigest === false) process.exitCode = 1;
    }
    compareNativeTrials(basename(file), samples);
    if (failed.size > 0) process.exitCode = 1;
  }
}

function best(rows: readonly Stats[] | undefined): Stats | undefined {
  return rows?.reduce((left, right) => (left.wallMs <= right.wallMs ? left : right));
}

function median(values: readonly number[]) {
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  const right = sorted[middle] ?? 0;
  return sorted.length % 2 === 0 ? ((sorted[middle - 1] ?? right) + right) / 2 : right;
}

function compareNativeTrials(file: string, samples: ReadonlyMap<string, Stats[]>) {
  const baseline = samples.get("native-baseline");
  const control = samples.get("native-control");
  const candidate = samples.get("native");
  if (baseline === undefined || control === undefined || candidate === undefined) return;
  if (baseline.length !== control.length || baseline.length !== candidate.length) return;
  const triples = baseline.flatMap((first, index) => {
    const second = control[index];
    const next = candidate[index];
    return second === undefined || next === undefined ? [] : [{ first, second, next }];
  });
  const controls = triples.map(({ first, second }) => Math.abs(first.cpuMs - second.cpuMs));
  const gains = triples.map(
    ({ first, second, next }) => (first.cpuMs + second.cpuMs) / 2 - next.cpuMs,
  );
  const matchingDigest = triples.every(
    ({ first, second, next }) => first.digest === second.digest && first.digest === next.digest,
  );
  const controlSpreadMs = Math.max(...controls);
  const pairedMedianGainMs = median(gains);
  console.log(
    JSON.stringify({
      file,
      comparison: "native-aab",
      trials: gains.length,
      controlSpreadMs,
      pairedMedianGainMs,
      minBaselineCpuMs: Math.min(...baseline.map(({ cpuMs }) => cpuMs)),
      minControlCpuMs: Math.min(...control.map(({ cpuMs }) => cpuMs)),
      minCandidateCpuMs: Math.min(...candidate.map(({ cpuMs }) => cpuMs)),
      matchingDigest,
      beatsControlSpread:
        gains.length >= 9 && matchingDigest && pairedMedianGainMs > controlSpreadMs,
    }),
  );
}

function childMeasure(mode: string, file: string, pages: number, workers: number): Stats {
  const nativeBaseline = mode === "native-baseline" || mode === "native-control";
  const native = mode === "native" || nativeBaseline;
  const executable = nativeBaseline
    ? process.env.SIGNATURE_KIT_BOOK_NATIVE_BASELINE
    : (process.env.SIGNATURE_KIT_BOOK_NATIVE ?? "target/release/examples/book");
  if (native && executable === undefined) {
    throw new Error("Set SIGNATURE_KIT_BOOK_NATIVE_BASELINE for native control trials");
  }
  const cmd =
    native && executable !== undefined
      ? [executable, file]
      : [
          process.execPath,
          import.meta.filename,
          "--measure",
          mode,
          file,
          String(pages),
          String(workers),
        ];
  const result = Bun.spawnSync(cmd);
  if (result.exitCode !== 0)
    throw new Error(
      result.stderr.toString() ||
        `Benchmark process exited with status ${result.exitCode ?? result.signalCode}`,
    );
  if (native) {
    return {
      ...JSON.parse(result.stderr.toString()),
      bytesRead: statSync(file).size,
      fallbackWorkers: null,
      ...quality(result.stdout.toString()),
    };
  }
  return JSON.parse(result.stdout.toString());
}

if (!isMainThread) {
  const { module, pdf, index, file, projection, planOnly } = workerData;
  if (planOnly === true) {
    const bytes = indexBytes(module, pdf);
    parentPort?.postMessage(bytes, [bytes.buffer]);
  } else {
    const opened = pdf === undefined ? undefined : openSlicedWasm(module, pdf, index, projection);
    parentPort?.on("message", ({ start, end }) => {
      if (opened !== undefined) {
        parentPort?.postMessage({ ...opened.read(start, end), bytesRead: 0, sparseRounds: 0 });
        return;
      }
      void lazyText(module, file, start, end).then(
        (result) => parentPort?.postMessage(result),
        (error: unknown) =>
          queueMicrotask(() => {
            throw error;
          }),
      );
    });
    parentPort?.postMessage(opened?.uploadMs ?? 0);
  }
} else if (process.argv[2] === "--measure") {
  const [, , , mode = "", file = "", pages = "0", workers = "1"] = process.argv;
  console.log(JSON.stringify(await measure(mode, file, Number(pages), Number(workers))));
} else if (process.env.SIGNATURE_KIT_BOOK_CORPUS === undefined) {
  console.log("Set SIGNATURE_KIT_BOOK_CORPUS to run the private book benchmark.");
} else {
  await bench(process.env.SIGNATURE_KIT_BOOK_CORPUS);
}
