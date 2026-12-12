import { existsSync, readdirSync, rmSync } from "node:fs";
import { join, relative } from "node:path";

const emitted = /\.(?:js|d\.ts)(?:\.map)?$/;
const source = /\.tsx?$/;
const buildInfo = ".cache/tsbuildinfo.json";

const files = (directory: string): readonly string[] =>
  existsSync(directory)
    ? readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
        const path = join(directory, entry.name);
        return entry.isDirectory() ? files(path) : entry.isFile() ? [path] : [];
      })
    : [];

export const orphanOutputs = (packageDirectory: string): readonly string[] => {
  const dist = join(packageDirectory, "dist");
  return files(dist).filter((path) => {
    if (!emitted.test(path)) return false;
    const base = join(packageDirectory, "src", relative(dist, path).replace(emitted, ""));
    return !existsSync(`${base}.ts`) && !existsSync(`${base}.tsx`);
  });
};

export const missingOutputs = (packageDirectory: string): readonly string[] => {
  const src = join(packageDirectory, "src");
  return files(src).flatMap((path) => {
    if (!source.test(path) || path.endsWith(".d.ts")) return [];
    const output = join(packageDirectory, "dist", relative(src, path).replace(source, ".js"));
    return existsSync(output) ? [] : [output];
  });
};

export const pruneDist = (packageDirectory: string) => {
  const orphans = orphanOutputs(packageDirectory);
  for (const path of orphans) rmSync(path);
  const stale = missingOutputs(packageDirectory).length > 0;
  if (stale) rmSync(join(packageDirectory, buildInfo), { force: true });
  return { orphans, stale };
};

if (import.meta.main) {
  const { orphans, stale } = pruneDist(process.cwd());
  for (const path of orphans) console.log(`pruned ${path}`);
  if (stale) console.log(`removed ${buildInfo}: emitted output is missing`);
}
