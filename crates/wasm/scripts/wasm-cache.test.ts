import { afterEach, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const script = fileURLToPath(new URL("./wasm-cache.sh", import.meta.url));
const names = ["one.wasm", "two.wasm", "three.wasm"];
const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const cache = (action: "restore" | "store", directory: string, key: string, out: string) =>
  run("bash", [script, action, directory, key, out, ...names]).then(
    () => 0,
    (error: { readonly code?: number }) => error.code ?? -1,
  );

const writer = async (root: string, label: string) => {
  const out = join(root, label);
  await mkdir(out);
  for (const name of names) await writeFile(join(out, name), Buffer.alloc(4 << 20, label));
  return out;
};

const contents = async (directory: string) =>
  Promise.all(names.map((name) => readFile(join(directory, name)).then((bytes) => bytes[0])));

it("publishes one complete entry when writers race and never restores a partial one", async () => {
  const root = await mkdtemp(join(tmpdir(), "signature-kit-wasm-cache-"));
  roots.push(root);
  const first = await writer(root, "a");
  const second = await writer(root, "b");
  for (let round = 0; round < 6; round += 1) {
    const directory = join(root, `cache-${round}`);
    const restored = join(root, `restored-${round}`);
    expect(await cache("restore", directory, "key", restored)).toBe(1);
    const [left, right, ...reads] = await Promise.all([
      cache("store", directory, "key", first),
      cache("store", directory, "key", second),
      ...Array.from({ length: 4 }, (_, index) =>
        cache("restore", directory, "key", join(root, `read-${round}-${index}`)),
      ),
    ]);
    expect([left, right]).toEqual([0, 0]);
    for (const [index, code] of reads.entries()) {
      if (code === 0) {
        expect(new Set(await contents(join(root, `read-${round}-${index}`))).size).toBe(1);
      } else {
        expect(code).toBe(1);
      }
    }
    expect(await cache("restore", directory, "key", restored)).toBe(0);
    expect(new Set(await contents(restored)).size).toBe(1);
    expect(await readdir(directory)).toEqual(["key"]);
  }
}, 30_000);
