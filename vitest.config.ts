import { createRequire } from "node:module";
import { availableParallelism } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { configDefaults, defineConfig } from "vitest/config";
import { contentPlugin } from "./apps/docs/ui/content-plugin";
import { globModuleCache } from "./tooling/vitest/module-cache.ts";

declare module "vitest" {
  interface ProvidedContext {
    badgeArtifactsDirectory: string | undefined;
  }
}

const root = path.dirname(fileURLToPath(import.meta.url));
const stylex = createRequire(new URL("./apps/docs/package.json", import.meta.url))(
  "@stylexjs/unplugin",
);

export default defineConfig({
  plugins: [
    globModuleCache(),
    contentPlugin(),
    stylex.vite({
      useCSSLayers: true,
      runtimeInjection: false,
      dev: false,
      unstable_moduleResolution: {
        type: "commonJS",
        rootDir: path.join(root, "apps/docs"),
      },
    }),
  ],
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./apps/docs", import.meta.url)),
    },
  },
  test: {
    isolate: false,
    maxWorkers:
      process.env.CI !== undefined && process.env.CI !== ""
        ? availableParallelism()
        : Math.min(8, Math.max(2, Math.floor(availableParallelism() / 2))),
    teardownTimeout: 2000,
    provide: { badgeArtifactsDirectory: process.env.SIGNATURE_KIT_BADGE_ARTIFACTS },
    exclude: [...configDefaults.exclude, ".claude/worktrees/**", "**/.cache/**", "**/*.live.test.*"],
  },
});
