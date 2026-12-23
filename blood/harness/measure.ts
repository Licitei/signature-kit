import { readFileSync } from "node:fs";
import { join } from "node:path";
import { brotliCompressSync, constants, deflateRawSync, deflateSync, gzipSync } from "node:zlib";

import {
  csvOps,
  csvRequest,
  derFixtures,
  derOps,
  derRequest,
  flateOps,
  flateRequest,
  openCsv,
} from "./cases.ts";
import { call, compile, concat, instantiate, modulePath, text, u32 } from "./module.ts";
import type { Engine, Level, ModuleName } from "./module.ts";
import { makeRandom } from "./random.ts";

const engines: ReadonlyArray<Engine> = ["blood", "rust"];
const modules: ReadonlyArray<ModuleName> = ["flate", "der", "csv"];
const level: Level = process.argv[2] === "size" ? "size" : "speed";
const rounds = Number(process.argv[3] ?? "21");
const sampleMs = 12;

const quantile = (sorted: ReadonlyArray<number>, share: number) =>
  sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * share))] ?? Number.NaN;

const summarize = (samples: ReadonlyArray<number>) => {
  const sorted = [...samples].sort((a, b) => a - b);
  return {
    median: quantile(sorted, 0.5),
    low: quantile(sorted, 0.25),
    high: quantile(sorted, 0.75),
  };
};

const format = (value: number) => (value >= 100 ? value.toFixed(0) : value.toPrecision(3));
const spread = (s: ReturnType<typeof summarize>) =>
  `${format(s.median)} (${format(s.low)}..${format(s.high)})`;

const reportSizes = () => {
  console.log(
    `\n| ${level} module | engine | raw | gzip | brotli |\n| --- | --- | ---: | ---: | ---: |`,
  );
  modules.forEach((module) =>
    engines.forEach((engine) => {
      const bytes = readFileSync(modulePath(level, module, engine));
      const gzip = gzipSync(bytes, { level: 9 }).length;
      const brotli = brotliCompressSync(bytes, {
        params: { [constants.BROTLI_PARAM_QUALITY]: 11 },
      }).length;
      console.log(`| ${module} | ${engine} | ${bytes.length} | ${gzip} | ${brotli} |`);
    }),
  );
};

const reportStartup = () => {
  console.log(`\n| ${level} module | engine | compile ms | instantiate ms | first memory KiB |`);
  console.log("| --- | --- | ---: | ---: | ---: |");
  modules.forEach((module) => {
    const samples = engines.map((engine) => {
      const compileMs: Array<number> = [];
      const instantiateMs: Array<number> = [];
      const path = modulePath(level, module, engine);
      return {
        engine,
        bytes: readFileSync(path),
        compiled: compile(path),
        compileMs,
        instantiateMs,
      };
    });
    Array.from({ length: 101 }, (_, round) =>
      (round % 2 === 0 ? samples : samples.toReversed()).forEach((sample) => {
        const start = performance.now();
        const compiled = new WebAssembly.Module(sample.bytes);
        const between = performance.now();
        instantiate(compiled);
        sample.compileMs.push(between - start);
        sample.instantiateMs.push(performance.now() - between);
      }),
    );
    samples.forEach(({ compiled, compileMs, engine, instantiateMs }) =>
      console.log(
        `| ${module} | ${engine} | ${spread(summarize(compileMs))} | ${spread(summarize(instantiateMs))} | ${instantiate(compiled).memory.buffer.byteLength / 1024} |`,
      ),
    );
  });
};

const source = (path: string) =>
  new Uint8Array(readFileSync(join(import.meta.dirname, "..", "..", path)));

const workloads = () => {
  const random = makeRandom(7);
  const lock = source("bun.lock");
  const large = concat(lock, lock, lock, lock).subarray(0, 1 << 20);
  const small = lock.subarray(0, 1024);
  const noise = random.bytes(1 << 20);
  const pixels = Uint8Array.from({ length: 1 << 20 }, (_, i) => (i >> 4) + (random.below(8) >> 2));
  const row = 'Pregão 12/2026;"Serviço de limpeza; lote 3";1.234,56;"aspas ""duplas""";SP\r\n';
  const table = new TextEncoder().encode(row.repeat(50_000));
  const certificate = derFixtures().find(({ label }) => label.endsWith("cosign-ecnpj.der"));
  const store = derFixtures().toSorted((a, b) => b.bytes.length - a.bytes.length)[0];
  if (certificate === undefined || store === undefined) throw new Error("no DER fixtures");
  const flate = (operation: number, label: string, data: Uint8Array, measured = data.length) => ({
    module: "flate" as const,
    label,
    operation,
    measured,
    request: flateRequest(1 << 26, data),
  });
  const der = (operation: number, label: string, data: Uint8Array) => ({
    module: "der" as const,
    label,
    operation,
    measured: data.length,
    request: derRequest("ber", false, data),
  });
  const csv = (label: string, data: Uint8Array) => ({
    module: "csv" as const,
    label,
    operation: csvOps.parse,
    measured: data.length,
    request: csvRequest(openCsv, data),
  });
  const written = concat(
    u32(1),
    u32(20_000),
    ...Array.from({ length: 20_000 }, () =>
      concat(u32(3), text("Pregão 12/2026"), text('aspas "duplas"; ponto'), text("1.234,56")),
    ),
  );
  return [
    flate(flateOps.inflateRaw, "inflate raw, text 1 MiB", deflateRawSync(large), large.length),
    flate(flateOps.inflateZlib, "inflate zlib, text 1 MiB", deflateSync(large), large.length),
    flate(flateOps.inflateZlib, "inflate zlib, pixels 1 MiB", deflateSync(pixels), pixels.length),
    flate(flateOps.inflateZlib, "inflate zlib, text 1 KiB", deflateSync(small), small.length),
    flate(flateOps.zlibFast, "compress fast, text 1 MiB", large),
    flate(flateOps.zlibBest, "compress best, text 1 MiB", large),
    flate(flateOps.zlibFast, "compress fast, noise 1 MiB", noise),
    flate(flateOps.zlibFast, "compress fast, text 1 KiB", small),
    der(derOps.count, `walk, ${store.bytes.length} B`, store.bytes),
    der(derOps.dump, "decode every value, certificate", certificate.bytes),
    der(derOps.reencode, "re-encode, certificate", certificate.bytes),
    csv(`parse, ${(table.length / 2 ** 20).toFixed(1)} MiB`, table),
    csv("parse, 1 KiB", table.subarray(0, 1024)),
    {
      module: "csv" as const,
      label: `write, ${(written.length / 2 ** 20).toFixed(1)} MiB`,
      operation: csvOps.write,
      measured: written.length,
      request: written,
    },
  ];
};

const reportThroughput = () => {
  console.log(
    `\n| ${level} workload | Blood MiB/s | Rust MiB/s | Blood/Rust | Blood peak KiB | Rust peak KiB |`,
  );
  console.log("| --- | ---: | ---: | ---: | ---: | ---: |");
  const filter = process.argv[4];
  workloads()
    .filter(({ module }) => filter === undefined || module === filter)
    .forEach(({ label, measured, module, operation, request }) => {
      const runs = engines.map((engine) => {
        const core = instantiate(compile(modulePath(level, module, engine)));
        const once = () => {
          const answer = call(core, operation, request);
          if (answer.kind !== "ok") throw new Error(`${engine} ${label}: ${answer.kind}`);
        };
        once();
        const peak = core.memory.buffer.byteLength / 1024;
        const warm = performance.now();
        const calls = { count: 0 };
        while (performance.now() - warm < 250) {
          once();
          calls.count += 1;
        }
        const perSample = Math.max(1, Math.ceil((calls.count * sampleMs) / 250));
        const rates: Array<number> = [];
        return { once, peak, perSample, rates };
      });
      Array.from({ length: rounds }, (_, round) =>
        (round % 2 === 0 ? runs : runs.toReversed()).forEach((run) => {
          const start = performance.now();
          Array.from({ length: run.perSample }, run.once);
          const seconds = (performance.now() - start) / 1000;
          run.rates.push((measured * run.perSample) / 2 ** 20 / seconds);
        }),
      );
      const [blood, rust] = runs.map(({ rates }) => summarize(rates));
      if (blood === undefined || rust === undefined) return;
      console.log(
        `| ${module}: ${label} | ${spread(blood)} | ${spread(rust)} | ${(blood.median / rust.median).toFixed(2)} | ${runs.map(({ peak }) => peak).join(" | ")} |`,
      );
    });
};

if (process.argv[4] === undefined) {
  reportSizes();
  reportStartup();
}
reportThroughput();
