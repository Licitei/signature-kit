import path from "node:path";
import { fileURLToPath } from "node:url";
import stylex from "@stylexjs/unplugin";
import { defineConfig } from "vite";

const docsRoot = path.dirname(fileURLToPath(import.meta.url));

export const uiVitePlugins = () => [
  stylex.vite({
    useCSSLayers: true,
    runtimeInjection: false,
    dev: process.env.NODE_ENV === "development",
    unstable_moduleResolution: { type: "commonJS", rootDir: docsRoot },
  }),
];

export default defineConfig({
  worker: { format: "es" },
  envPrefix: ["VITE_", "WAKU_PUBLIC_"],
  define: {
    "process.env.VERCEL_PROJECT_PRODUCTION_URL": JSON.stringify(
      process.env.VERCEL_PROJECT_PRODUCTION_URL ?? "",
    ),
  },
  plugins: uiVitePlugins(),
});
