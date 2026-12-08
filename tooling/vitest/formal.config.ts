import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["**/*.formal.test.ts"],
    exclude: [...configDefaults.exclude, "**/.cache/**", "**/dist/**"],
    testTimeout: 120_000,
    hookTimeout: 120_000,
    teardownTimeout: 5_000,
  },
});
