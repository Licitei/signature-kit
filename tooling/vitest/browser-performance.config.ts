import path from "node:path";
import { configDefaults, defineConfig } from "vitest/config";
import browser from "./browser.config.ts";
import { sampleRuntimeMemory, writeBenchmark } from "./benchmark-command.ts";

const novelPdf = process.env.SIGNATURE_KIT_BENCH_NOVEL_PDF;
const filesystemAllow = [path.resolve(".")];
if (novelPdf !== undefined && novelPdf.length > 0) {
  filesystemAllow.push(path.dirname(path.resolve(novelPdf)));
}

export default defineConfig({
  ...browser,
  server: {
    ...browser.server,
    fs: {
      ...browser.server?.fs,
      allow: filesystemAllow,
    },
  },
  test: {
    ...browser.test,
    include: ["packages/**/*.performance.browser.test.*"],
    exclude: configDefaults.exclude,
    globalSetup: [
      ...[browser.test?.globalSetup ?? []].flat(),
      "tooling/vitest/benchmark-worker-bundle.ts",
    ],
    browser: {
      ...browser.test?.browser,
      commands: { ...browser.test?.browser?.commands, sampleRuntimeMemory, writeBenchmark },
    },
  },
});
