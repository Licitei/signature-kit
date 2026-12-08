import { afterEach, expect, it } from "vitest";
import { startVitest } from "vitest/node";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { globModuleCache } from "../module-cache.ts";

const cacheDirectory = fileURLToPath(new URL("../../../.cache/", import.meta.url));
const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const fixture = [
  'import { expect, it } from "vitest";',
  'import expected from "./expected.txt?raw";',
  'const items = import.meta.glob<string>("./items/*.txt", { eager: true, query: "?raw", import: "default" });',
  'it("sees every globbed file", () => expect(Object.keys(items)).toHaveLength(Number(expected)));',
  "",
].join("\n");

const run = async (root: string) => {
  const vitest = await startVitest(
    "test",
    [],
    {
      root,
      config: false,
      watch: false,
      reporters: [],
      fsModuleCache: true,
      fsModuleCachePath: join(root, ".vitest-cache"),
    },
    { plugins: [globModuleCache()] },
  );
  const files = vitest.state.getFiles();
  await vitest.close();
  return files.map((file) => file.result?.state);
};

it("re-transforms typed import.meta.glob modules when the globbed files change", async () => {
  await mkdir(cacheDirectory, { recursive: true });
  const root = await mkdtemp(join(cacheDirectory, "module-cache-"));
  roots.push(root);
  await mkdir(join(root, "items"));
  await writeFile(join(root, "glob.test.ts"), fixture);
  await writeFile(join(root, "items/a.txt"), "a");
  await writeFile(join(root, "expected.txt"), "1");
  expect(await run(root)).toEqual(["pass"]);

  await writeFile(join(root, "items/b.txt"), "b");
  await writeFile(join(root, "expected.txt"), "2");
  expect(await run(root)).toEqual(["pass"]);
}, 30_000);
