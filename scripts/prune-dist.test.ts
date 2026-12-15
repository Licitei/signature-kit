import { afterEach, expect, it } from "vitest";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pruneDist } from "./prune-dist.mts";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const project = async (paths: readonly string[]) => {
  const root = await mkdtemp(join(tmpdir(), "signature-kit-prune-dist-"));
  roots.push(root);
  for (const path of paths) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), "");
  }
  return root;
};

it("removes emitted outputs whose source was deleted and keeps the rest", async () => {
  const root = await project([
    "src/kept.ts",
    "src/nested/view.tsx",
    "dist/kept.js",
    "dist/kept.d.ts.map",
    "dist/nested/view.js",
    "dist/gone.js",
    "dist/gone.js.map",
    "dist/nested/gone.d.ts",
    "dist/wasm/core.wasm",
    ".cache/tsbuildinfo.json",
  ]);
  expect(pruneDist(root)).toEqual({
    orphans: expect.arrayContaining([
      join(root, "dist/gone.js"),
      join(root, "dist/gone.js.map"),
      join(root, "dist/nested/gone.d.ts"),
    ]),
    stale: false,
  });
  expect(existsSync(join(root, "dist/kept.js"))).toBe(true);
  expect(existsSync(join(root, "dist/kept.d.ts.map"))).toBe(true);
  expect(existsSync(join(root, "dist/nested/view.js"))).toBe(true);
  expect(existsSync(join(root, "dist/wasm/core.wasm"))).toBe(true);
  expect(existsSync(join(root, ".cache/tsbuildinfo.json"))).toBe(true);
});

it("drops the build info when a source has no emitted output", async () => {
  const root = await project([
    "src/kept.ts",
    "src/added.ts",
    "dist/kept.js",
    ".cache/tsbuildinfo.json",
  ]);
  expect(pruneDist(root)).toEqual({ orphans: [], stale: true });
  expect(existsSync(join(root, ".cache/tsbuildinfo.json"))).toBe(false);
});

it("accepts a package without dist", async () => {
  const root = await project(["src/kept.ts"]);
  expect(pruneDist(root)).toEqual({ orphans: [], stale: true });
});

it("removes retired WebAssembly files that the build-wasm target no longer produces", async () => {
  const root = await project([
    "src/kept.ts",
    "dist/kept.js",
    "dist/wasm/core.wasm",
    "dist/wasm/retired.wasm",
    "dist/wasm/font.ttf",
  ]);
  await writeFile(
    join(root, "package.json"),
    JSON.stringify({
      nx: {
        targets: {
          "build-wasm": {
            outputs: ["{projectRoot}/dist/wasm/core.wasm", "{projectRoot}/dist/wasm/font.ttf"],
          },
        },
      },
    }),
  );
  expect(pruneDist(root)).toEqual({
    orphans: [join(root, "dist/wasm/retired.wasm")],
    stale: false,
  });
  expect(existsSync(join(root, "dist/wasm/core.wasm"))).toBe(true);
  expect(existsSync(join(root, "dist/wasm/font.ttf"))).toBe(true);
  expect(existsSync(join(root, "dist/wasm/retired.wasm"))).toBe(false);
});
