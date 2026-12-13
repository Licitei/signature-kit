import { createReadStream } from "node:fs";
import { configDefaults, defineConfig } from "vitest/config";
import browser from "./browser.config.ts";
import { benchmarkWriter, sampleRuntimeMemory } from "./benchmark-command.ts";
import { benchmarkWorkerAssets } from "./benchmark-worker-bundle.ts";

declare module "vitest" {
  interface ProvidedContext {
    benchmarkNovelPdfUrl: string | undefined;
    bookBrowserModes: ReadonlyArray<string> | undefined;
    bookBrowserTrials: number;
    benchmarkWorkers: number;
    perfTrials: number | undefined;
  }
}

const novelPdf = process.env.SIGNATURE_KIT_BENCH_NOVEL_PDF ?? "";
const benchmarkLabel = process.env.SIGNATURE_KIT_BENCH_LABEL ?? "current";
const benchmarkWorkers = Number(process.env.SIGNATURE_KIT_BENCH_WORKERS ?? "7");
const parsedPerfTrials = Number(process.env.SIGNATURE_KIT_PERF_TRIALS);
const perfTrials =
  Number.isInteger(parsedPerfTrials) && parsedPerfTrials > 0 ? parsedPerfTrials : undefined;
const benchmarkBaselineDirectory = process.env.SIGNATURE_KIT_BENCH_BASELINE;
const benchmarkSaveBaselineDirectory = process.env.SIGNATURE_KIT_BENCH_SAVE_BASELINE;
const novelPdfUrl = novelPdf.length > 0 ? "/__signature-kit-novel.pdf" : undefined;
const bookBrowserModes = process.env.SIGNATURE_KIT_BOOK_BROWSER_MODES?.split(",");
const isolate =
  novelPdfUrl !== undefined && (bookBrowserModes ?? ["shared"]).some((mode) => mode !== "copy");
const plugins = [...(browser.plugins ?? []), benchmarkWorkerAssets(benchmarkBaselineDirectory)];

export default defineConfig({
  ...browser,
  plugins,
  ...(isolate
    ? {
        server: {
          ...browser.server,
          headers: {
            ...browser.server?.headers,
            "Cross-Origin-Opener-Policy": "same-origin",
            "Cross-Origin-Embedder-Policy": "require-corp",
          },
        },
      }
    : {}),
  ...(novelPdfUrl === undefined
    ? {}
    : {
        plugins: [
          ...plugins,
          {
            name: "signature-kit-benchmark-novel",
            configureServer(server) {
              server.middlewares.use((request, response, next) => {
                if (request.url !== novelPdfUrl) {
                  next();
                  return;
                }
                const address = request.socket.remoteAddress;
                if (
                  address !== "127.0.0.1" &&
                  address !== "::1" &&
                  address !== "::ffff:127.0.0.1"
                ) {
                  response.writeHead(403).end();
                  return;
                }
                if (request.method !== "GET") {
                  response.writeHead(405, { Allow: "GET" }).end();
                  return;
                }
                const source = createReadStream(novelPdf);
                source.on("error", () => {
                  if (response.headersSent) response.destroy();
                  else response.writeHead(404).end();
                });
                response.setHeader("Content-Type", "application/pdf");
                response.setHeader("Cache-Control", "no-store");
                response.setHeader("Cross-Origin-Resource-Policy", "same-origin");
                response.on("close", () => source.destroy());
                source.pipe(response);
              });
            },
          },
        ],
      }),
  test: {
    ...browser.test,
    provide: {
      ...browser.test?.provide,
      benchmarkNovelPdfUrl: novelPdfUrl,
      bookBrowserModes,
      bookBrowserTrials: Number(process.env.SIGNATURE_KIT_BOOK_BROWSER_TRIALS ?? 9),
      benchmarkWorkers,
      perfTrials,
      benchmarkBaselineDirectory,
      benchmarkSaveBaselineDirectory,
    },
    include: ["packages/**/*.performance.browser.test.*"],
    exclude: configDefaults.exclude,
    globalSetup: [
      ...[browser.test?.globalSetup ?? []].flat(),
      "tooling/vitest/benchmark-worker-bundle.ts",
    ],
    browser: {
      ...browser.test?.browser,
      commands: {
        ...browser.test?.browser?.commands,
        sampleRuntimeMemory,
        writeBenchmark: benchmarkWriter(benchmarkLabel),
      },
    },
  },
});
