import { playwright } from "@vitest/browser-playwright";
import { configDefaults, defineConfig } from "vitest/config";
import { blockLocalRuntimeNetwork, trackLocalRuntimeRequests } from "./local-runtime-network.ts";
import { sampleBatchPageHeap, verifyPdfIndependently } from "./batch-command.ts";
import { runCosignMilestone } from "./cosign-command.ts";
import { captureConsole, otlpReceiver } from "./observability-commands.ts";
import { evidenceHost, runLtvMilestone } from "./ltv-command.ts";
import {
  runtimeContractPkiIdentifyingHeaders,
  runtimeContractPkiRequests,
  startRuntimeContractPki,
  stopRuntimeContractPki,
  stopRuntimeContractPkis,
} from "./runtime-contract-command.ts";
import { stallWasmDownload } from "./wasm-stall-command.ts";

export default defineConfig({
  assetsInclude: ["**/*.p12"],
  optimizeDeps: {
    entries: [
      "packages/**/*.browser.test.ts",
      "packages/browser/src/worker.ts",
      "packages/browser/__tests__/cosign-page.ts",
      "packages/browser/__tests__/batch-page.ts",
      "packages/browser/__tests__/ltv-page.ts",
      "packages/browser/__tests__/*.worker.ts",
    ],
    include: [
      "@effect/platform-browser",
      "@effect/platform-browser/BrowserRuntime",
      "@effect/platform-browser/BrowserWorkerRunner",
      "effect/rpc/RpcServer",
      "effect/encoding",
      "effect/testing/TestClock",
    ],
    exclude: ["@typeonce/effect-machine"],
  },
  test: {
    include: ["packages/**/*.browser.test.*"],
    exclude: [...configDefaults.exclude, "**/*.performance.browser.test.*"],
    teardownTimeout: 2000,
    deps: {
      optimizer: {
        client: { enabled: false },
        ssr: { enabled: false },
      },
    },
    browser: {
      enabled: true,
      commands: {
        blockLocalRuntimeNetwork,
        captureConsole,
        otlpReceiver,
        trackLocalRuntimeRequests,
        runCosignMilestone,
        runLtvMilestone,
        runtimeContractPkiIdentifyingHeaders,
        runtimeContractPkiRequests,
        sampleBatchPageHeap,
        startRuntimeContractPki,
        stopRuntimeContractPki,
        stopRuntimeContractPkis,
        stallWasmDownload,
        verifyPdfIndependently,
      },
      headless: true,
      provider: playwright({
        launchOptions: { args: [`--host-resolver-rules=MAP ${evidenceHost} 127.0.0.1`] },
      }),
      instances: [{ browser: "chromium" }],
    },
  },
});
