import { closeSync, openSync, readSync, readdirSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";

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
};

type Exports = {
  readonly memory: WebAssembly.Memory;
  readonly pdf_core_alloc: (length: number) => number;
  readonly pdf_core_free: (pointer: number, length: number) => void;
  readonly pdf_core_text: (
    pointer: number,
    length: number,
    flags: number,
    selection: number,
    count: number,
  ) => number;
  readonly pdf_core_book:
    | ((pointer: number, length: number, start: number, end: number) => number)
    | undefined;
};

function coreExports(instance: WebAssembly.Instance): Exports {
  const { memory, pdf_core_alloc, pdf_core_free, pdf_core_text, pdf_core_book } = instance.exports;
  if (
    !(memory instanceof WebAssembly.Memory) ||
    typeof pdf_core_alloc !== "function" ||
    typeof pdf_core_free !== "function" ||
    typeof pdf_core_text !== "function"
  ) {
    throw new Error("Missing PDF ABI exports");
  }
  return {
    memory,
    pdf_core_alloc,
    pdf_core_free,
    pdf_core_text,
    pdf_core_book: typeof pdf_core_book === "function" ? pdf_core_book : undefined,
  };
}

function wasmText(
  module: WebAssembly.Module,
  pdf: Uint8Array,
  mode: string,
  start: number,
  end: number,
) {
  const core = coreExports(new WebAssembly.Instance(module));
  const uploadStart = performance.now();
  const input = core.pdf_core_alloc(pdf.length) >>> 0;
  if (input === 0) throw new Error("Could not allocate PDF input");
  new Uint8Array(core.memory.buffer, input, pdf.length).set(pdf);
  const uploadMs = performance.now() - uploadStart;
  let output = 0;
  let length = 0;
  try {
    output =
      (mode === "baseline"
        ? core.pdf_core_text(input, pdf.length, 8 | 16, 0, 0)
        : (core.pdf_core_book?.(input, pdf.length, start, end) ?? 0)) >>> 0;
    if (output === 0) throw new Error("Could not allocate book output or missing book ABI export");
    const downloadStart = performance.now();
    const view = new DataView(core.memory.buffer, output);
    length = view.getUint32(0, true);
    if (view.getUint32(4, true) !== 0) {
      const reason = new TextDecoder().decode(
        new Uint8Array(core.memory.buffer, output + 8, length - 8),
      );
      throw new Error(reason);
    }
    const utf8 = new TextDecoder();
    const pages = view.getUint32(mode === "baseline" ? 16 : 8, true);
    const wasmBytes = core.memory.buffer.byteLength;
    if (mode !== "baseline") {
      const markdown = utf8.decode(new Uint8Array(core.memory.buffer, output + 16, length - 16));
      return {
        markdown,
        pages,
        wasmBytes,
        uploadMs,
        downloadMs: performance.now() - downloadStart,
        emptyPages: pages - view.getUint32(12, true),
      };
    }
    const pageOffsets = 24;
    const blob = Math.ceil((pageOffsets + (pages + 1) * 4) / 8) * 8;
    const texts = Array.from({ length: pages }, (_, index) => {
      const from = view.getUint32(pageOffsets + index * 4, true);
      const to = view.getUint32(pageOffsets + (index + 1) * 4, true);
      return utf8.decode(new Uint8Array(core.memory.buffer, output + blob + from, to - from));
    });
    const markdown = texts.filter(Boolean).join("\n\n");
    return {
      markdown,
      pages,
      wasmBytes,
      uploadMs,
      downloadMs: performance.now() - downloadStart,
      emptyPages: texts.filter((page) => page.trim() === "").length,
    };
  } finally {
    core.pdf_core_free(output, length);
    core.pdf_core_free(input, pdf.length);
  }
}

function quality(text: string, markdown = true) {
  let alphanumerics = 0;
  for (const match of text.matchAll(/[\p{L}\p{N}]+/gu)) {
    alphanumerics += Array.from(match[0]).length;
  }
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
  const fanout = mode === "parallel" || mode === "parallel-lazy";
  const result = fanout
    ? await parallel(module, file, pages, workers, mode === "parallel-lazy")
    : {
        ...wasmText(module, new Uint8Array(await Bun.file(file).arrayBuffer()), mode, 0, 0),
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
    ...quality(result.markdown),
  };
}

function sharedFile(file: string) {
  const bytes = new Uint8Array(new SharedArrayBuffer(statSync(file).size));
  const fd = openSync(file, "r");
  try {
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (count === 0) throw new Error("PDF ended during shared input read");
      offset += count;
    }
  } finally {
    closeSync(fd);
  }
  return bytes;
}

async function lazyText(module: WebAssembly.Module, file: string, start: number, end: number) {
  const { Effect } = await import("effect");
  const { makePdfCore, pdfCoreBlobSource } = await import("../dist/wasm/pdf-core.js");
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const core = yield* makePdfCore(module);
        const document = yield* core.openLazy(pdfCoreBlobSource(Bun.file(file)), {
          allowFullRead: process.env.SIGNATURE_KIT_BOOK_REQUIRE_LAZY !== "1",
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
          fallback: stats.strategy === "fallback",
          emptyPages: result.pages - result.nonemptyPages,
        };
      }),
    ),
  );
}

type WorkerResult =
  | Awaited<ReturnType<typeof lazyText>>
  | (ReturnType<typeof wasmText> & { bytesRead: number; fallback: boolean });

async function parallel(
  module: WebAssembly.Module,
  file: string,
  pages: number,
  workers: number,
  lazy: boolean,
) {
  const shared = lazy ? undefined : sharedFile(file);
  const count = Math.min(workers, pages);
  const tasks = await Promise.all(
    Array.from({ length: count }, async (_, index) => {
      const start = Math.floor((pages * index) / count);
      const end = Math.floor((pages * (index + 1)) / count);
      const worker = new Worker(import.meta.filename, {
        workerData: { module, pdf: shared, file, start, end },
      });
      try {
        return await new Promise<WorkerResult>((accept, reject) => {
          worker.once("message", accept);
          worker.once("error", reject);
          worker.once("exit", (code) =>
            reject(new Error(`Book worker exited with status ${code}`)),
          );
        });
      } finally {
        await worker.terminate();
      }
    }),
  );
  return {
    markdown: tasks.map((task) => task.markdown).join(""),
    pages: tasks.reduce((sum, task) => sum + task.pages, 0),
    wasmBytes: tasks.reduce((sum, task) => sum + task.wasmBytes, 0),
    uploadMs: lazy ? null : tasks.reduce((sum, task) => sum + (task.uploadMs ?? 0), 0),
    downloadMs: lazy ? null : tasks.reduce((sum, task) => sum + (task.downloadMs ?? 0), 0),
    bytesRead: lazy ? tasks.reduce((sum, task) => sum + task.bytesRead, 0) : statSync(file).size,
    emptyPages: tasks.reduce((sum, task) => sum + task.emptyPages, 0),
    fallbackWorkers: lazy ? tasks.filter((task) => task.fallback).length : null,
  };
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
    for (let trial = 0; trial < repetitions; trial++) {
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
    const wasm = best(samples.get("wasm"));
    for (const [mode, rows] of samples) {
      const fastest = best(rows);
      if (fastest === undefined) continue;
      const compare = mode === "parallel" || mode === "parallel-lazy" || mode === "native";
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
  const controls: number[] = [];
  const gains: number[] = [];
  let matchingDigest = true;
  for (const [index, first] of baseline.entries()) {
    const second = control[index];
    const next = candidate[index];
    if (second === undefined || next === undefined) continue;
    controls.push(Math.abs(first.cpuMs - second.cpuMs));
    gains.push((first.cpuMs + second.cpuMs) / 2 - next.cpuMs);
    matchingDigest &&= first.digest === second.digest && first.digest === next.digest;
  }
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
  const { module, pdf, file, start, end } = workerData;
  parentPort?.postMessage(
    pdf === undefined
      ? await lazyText(module, file, start, end)
      : { ...wasmText(module, pdf, "wasm", start, end), bytesRead: 0, fallback: false },
  );
} else if (process.argv[2] === "--measure") {
  const [, , , mode = "", file = "", pages = "0", workers = "1"] = process.argv;
  console.log(JSON.stringify(await measure(mode, file, Number(pages), Number(workers))));
} else if (process.env.SIGNATURE_KIT_BOOK_CORPUS === undefined) {
  console.log("Set SIGNATURE_KIT_BOOK_CORPUS to run the private book benchmark.");
} else {
  await bench(process.env.SIGNATURE_KIT_BOOK_CORPUS);
}
