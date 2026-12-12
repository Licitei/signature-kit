import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["**/*.formal.test.ts"],
    exclude: [...configDefaults.exclude, ".claude/worktrees/**", "**/.cache/**", "**/dist/**"],
    pool: "forks",
    execArgv: ["--no-memory-protection-keys", "--no-wasm-code-gc"],
    testTimeout: 120_000,
    hookTimeout: 120_000,
    teardownTimeout: 5_000,
  },
});
