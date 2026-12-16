import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { Effect, Schema } from "effect";
import { describe, expect, it } from "vitest";

const DiagnosticsSchema = Schema.Struct({
  diagnostics: Schema.Array(
    Schema.Struct({
      code: Schema.String,
      filename: Schema.String,
      labels: Schema.Array(Schema.Struct({ span: Schema.Struct({ line: Schema.Finite }) })),
    }),
  ),
});

const root = process.cwd();

const runNoLet = (files: ReadonlyArray<string>) =>
  spawnSync(
    process.execPath,
    [
      resolve(root, "node_modules/oxlint/bin/oxlint"),
      "--config",
      resolve(root, "tooling/oxc/no-let.json"),
      "--no-ignore",
      "--deny-warnings",
      "--format",
      "json",
      ...files,
    ],
    { cwd: root, encoding: "utf8" },
  );

const fixtureDirectory = Effect.acquireRelease(
  Effect.promise(async () => {
    await mkdir(join(root, ".cache"), { recursive: true });
    return mkdtemp(join(root, ".cache", "no-let-oxlint-"));
  }),
  (path) => Effect.promise(() => rm(path, { recursive: true, force: true })),
);

const writeFixtures = (directory: string, sources: Record<string, string>) =>
  Effect.forEach(Object.entries(sources), ([name, source]) =>
    Effect.promise(async () => {
      const path = join(directory, name);
      await writeFile(path, source);
      return path;
    }),
  );

describe("no-let Oxlint rule", () => {
  it(
    "rejects let declarations in .ts, .tsx, .mts and .mjs sources, including for loop heads",
    () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const directory = yield* fixtureDirectory;
          const files = yield* writeFixtures(directory, {
            "declaration.ts":
              "export const read = () => {\n  let value = 1;\n  value += 1;\n  return value;\n};\n",
            "loop.ts":
              "export const sum = (values: ReadonlyArray<number>) => {\n  const total: Array<number> = [];\n  for (let index = 0; index < values.length; index += 1) total.push(values[index] ?? 0);\n  for (let value of values) total.push(value);\n  return total;\n};\n",
            "component.tsx":
              'export const Label = () => {\n  let text = "label";\n  return <span>{text}</span>;\n};\n',
            "module.mts":
              "export const next = (input: number) => {\n  let output = input;\n  output += 1;\n  return output;\n};\n",
            "script.mjs":
              "export const count = () => {\n  let total = 0;\n  total += 1;\n  return total;\n};\n",
          });
          const rejected = runNoLet(files);
          expect(rejected.error).toBeUndefined();
          expect(rejected.status).toBe(1);
          const report = yield* Schema.decodeUnknownEffect(DiagnosticsSchema)(
            JSON.parse(rejected.stdout),
          );
          const found = report.diagnostics
            .map(
              (diagnostic) =>
                `${diagnostic.code} ${basename(diagnostic.filename)}:${diagnostic.labels[0]?.span.line}`,
            )
            .sort();
          expect(found).toEqual([
            "signature-kit(no-let) component.tsx:2",
            "signature-kit(no-let) declaration.ts:2",
            "signature-kit(no-let) loop.ts:3",
            "signature-kit(no-let) loop.ts:4",
            "signature-kit(no-let) module.mts:2",
            "signature-kit(no-let) script.mjs:2",
          ]);
        }).pipe(Effect.scoped),
      ),
    30000,
  );

  it(
    "accepts const declarations and shader source text that contains let",
    () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const directory = yield* fixtureDirectory;
          const files = yield* writeFixtures(directory, {
            "shader.ts": [
              'export const wgsl = "fn main() { let x = 1.0; }";',
              "export const template = `@compute fn run() {\\n  let index = 0u;\\n}`;",
              "export const total = [1, 2, 3].reduce((sum, value) => sum + value, 0);",
              "export const label = (value: number) => { const doubled = value * 2; return `let ${doubled}`; };",
              "",
            ].join("\n"),
            "component.tsx": "export const Label = () => <span>let it be</span>;\n",
          });
          const accepted = runNoLet(files);
          expect(accepted.error).toBeUndefined();
          expect(accepted.status, accepted.stdout + accepted.stderr).toBe(0);
        }).pipe(Effect.scoped),
      ),
    30000,
  );
});
