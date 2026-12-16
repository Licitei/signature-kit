import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { checkSnippets, defaultSources, extractSnippets } from "../src/snippets";

const root = process.cwd();

const fixtureDirectory = Effect.acquireRelease(
  Effect.promise(async () => {
    await mkdir(join(root, ".cache"), { recursive: true });
    return mkdtemp(join(root, ".cache", "doc-snippets-test-"));
  }),
  (path) => Effect.promise(() => rm(path, { recursive: true, force: true })),
);

const check = (sources: Record<string, string>) =>
  Effect.gen(function* () {
    const directory = yield* fixtureDirectory;
    const paths = yield* Effect.forEach(Object.entries(sources), ([name, source]) =>
      Effect.promise(async () => {
        const path = join(directory, "docs", name);
        await mkdir(join(directory, "docs"), { recursive: true });
        await writeFile(path, source);
        return path;
      }),
    );
    const failures = checkSnippets({
      root,
      sources: paths,
      workDirectory: join(directory, "work"),
    });
    const prefix = `${relative(root, join(directory, "docs"))}/`;
    return failures.map((failure) => ({ ...failure, source: failure.source.replace(prefix, "") }));
  });

const fence = (meta: string, body: string) => `\`\`\`${meta}\n${body}\n\`\`\`\n`;

describe("doc snippet extraction", () => {
  it("extracts ts and tsx fences, skips other languages and fragments, and keeps indentation-relative bodies", () => {
    const { snippets, failures } = extractSnippets(
      "page.mdx",
      [
        "# Title",
        fence("sh", "bun add effect"),
        fence("ts", "const a = 1;"),
        fence("ts fragment", "yield* nothing;"),
        "  <Step>",
        "  ```tsx",
        "  const b = <div />;",
        "  ```",
        fence("ts runtime.ts", "export const runtime = 1;"),
      ].join("\n"),
    );
    expect(failures).toEqual([]);
    expect(snippets.map(({ line, fileName, code }) => ({ line, fileName, code }))).toEqual([
      { line: 6, fileName: "snippet-6.ts", code: "const a = 1;\n" },
      { line: 15, fileName: "snippet-15.tsx", code: "const b = <div />;\n" },
      { line: 18, fileName: "runtime.ts", code: "export const runtime = 1;\n" },
    ]);
  });

  it("rejects unknown fence meta, duplicate file names and unterminated fences", () => {
    const { failures } = extractSnippets(
      "page.md",
      [
        fence("ts title", "const a = 1;"),
        fence("ts runtime.ts", "export const a = 1;"),
        fence("ts runtime.ts", "export const b = 1;"),
        "```ts",
        "const open = true;",
      ].join("\n"),
    );
    expect(failures.map(({ line, message }) => `${line} ${message.split(":")[0]}`)).toEqual([
      '1 unsupported fence meta "title"',
      "9 duplicate snippet file name runtime.ts",
      "13 unterminated code fence",
    ]);
  });
});

describe("doc snippet type-check gate", () => {
  it(
    "rejects a planted broken snippet and reports its source line",
    () =>
      Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const failures = yield* check({
              "broken.mdx": [
                "---",
                "title: Broken",
                "---",
                "",
                fence(
                  "ts",
                  [
                    'import { Paragraph } from "@signature-kit/engine/compose";',
                    'import { notExported } from "@signature-kit/engine/compose";',
                    "",
                    "const node = Paragraph(42);",
                    "const values: ReadonlyArray<number> = [1];",
                    "const first: number = values[0];",
                  ].join("\n"),
                ),
              ].join("\n"),
            });
            expect(
              failures.map(
                ({ source, line, message }) => `${source}:${line} ${/TS\d+/.exec(message)?.[0]}`,
              ),
            ).toEqual(["broken.mdx:7 TS2305", "broken.mdx:9 TS2345", "broken.mdx:11 TS2322"]);
          }),
        ),
      ),
    60_000,
  );

  it(
    "accepts valid snippets, multi-file imports and fragments",
    () =>
      Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const failures = yield* check({
              "steps.mdx": [
                fence(
                  "ts runtime.ts",
                  [
                    'import LocalWorker from "@signature-kit/browser/worker?worker";',
                    'import { localClientLayer } from "@signature-kit/browser/client";',
                    "",
                    "export const runtime = localClientLayer(() => new LocalWorker());",
                  ].join("\n"),
                ),
                fence(
                  "ts",
                  [
                    'import { Layer } from "effect";',
                    'import { runtime } from "./runtime";',
                    "",
                    "export const app = Layer.mergeAll(runtime);",
                  ].join("\n"),
                ),
                fence("ts fragment", "const pages = yield* client.inspect(revision);"),
              ].join("\n"),
            });
            expect(failures).toEqual([]);
          }),
        ),
      ),
    60_000,
  );

  it(
    "accepts the current docs and package READMEs",
    () =>
      Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const directory = yield* fixtureDirectory;
            const failures = checkSnippets({
              root,
              sources: defaultSources(root),
              workDirectory: join(directory, "work"),
            });
            expect(failures).toEqual([]);
          }),
        ),
      ),
    60_000,
  );
});
