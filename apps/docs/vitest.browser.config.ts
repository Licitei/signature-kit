import path from "node:path";
import { fileURLToPath } from "node:url";

import stylex from "@stylexjs/unplugin";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "vitest/config";
import { playwright } from "@vitest/browser-playwright";
import { contentPlugin } from "./ui/content-plugin";

const docsRoot = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  cacheDir: "node_modules/.vite/signature-kit-docs-browser",
  assetsInclude: ["**/*.p12"],
  plugins: [
    contentPlugin(),
    tailwindcss(),
    stylex.vite({
      useCSSLayers: true,
      runtimeInjection: false,
      dev: false,
      unstable_moduleResolution: { type: "commonJS", rootDir: docsRoot },
    }),
  ],
  optimizeDeps: {
    entries: ["apps/docs/**/*.browser.test.*", "apps/docs/ui/compose-worker.ts"],
    include: [
      "posthog-js",
      "@effect/platform-browser",
      "@effect/platform-browser/BrowserRuntime",
      "effect/persistence/KeyValueStore",
      "@effect/platform-browser/BrowserWorkerRunner",
      "effect/encoding",
      "effect/rpc/RpcServer",
      "effect/ui/testing",
      "effect/workers/WorkerRunner",
    ],
    exclude: ["@typeonce/effect-machine"],
  },
  test: {
    include: ["apps/docs/**/*.browser.test.*"],
    setupFiles: [path.join(docsRoot, "ui/styles/fluid.css")],
    teardownTimeout: 2000,
    deps: {
      optimizer: {
        client: { enabled: false },
        ssr: { enabled: false },
      },
    },
    browser: {
      enabled: true,
      headless: true,
      instances: [{ browser: "chromium" }],
      provider: playwright({
        launchOptions: { channel: "chromium", ignoreDefaultArgs: ["--disable-back-forward-cache"] },
        contextOptions: { permissions: ["clipboard-read", "clipboard-write"] },
      }),
    },
  },
  resolve: {
    alias: {
      "@": docsRoot,
      "posthog-js": path.join(docsRoot, "node_modules/posthog-js"),
    },
  },
});
