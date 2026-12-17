import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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
    const { failures } = checkSnippets({
      root,
      sources: paths,
      workDirectory: join(directory, "work"),
    });
    const prefix = `${relative(root, join(directory, "docs"))}/`;
    return failures.map((failure) => ({ ...failure, source: failure.source.replace(prefix, "") }));
  });

const fence = (meta: string, body: string) => `\`\`\`${meta}\n${body}\n\`\`\`\n`;

describe("doc snippet extraction", () => {
  it("extracts ts and tsx fences through the MDX parser, counting fragments and skipping other languages", () => {
    const { snippets, fragments, failures } = extractSnippets(
      "page.mdx",
      [
        "# Title",
        fence("sh", "bun add effect"),
        fence("ts", "const a = 1;"),
        fence("ts fragment", "yield* nothing;"),
        "<Steps>",
        "",
        "```tsx",
        "const b = <div />;",
        "```",
        "",
        "</Steps>",
        "",
        fence("ts runtime.ts", "export const runtime = 1;"),
      ].join("\n"),
    );
    expect(failures).toEqual([]);
    expect(fragments).toBe(1);
    expect(snippets.map(({ line, fileName, code }) => ({ line, fileName, code }))).toEqual([
      { line: 6, fileName: "snippet-6.ts", code: "const a = 1;\n" },
      { line: 16, fileName: "snippet-16.tsx", code: "const b = <div />;\n" },
      { line: 22, fileName: "runtime.ts", code: "export const runtime = 1;\n" },
    ]);
  });

  it("finds fences nested in blockquotes and lists", () => {
    const { snippets } = extractSnippets(
      "page.md",
      [
        "> ```ts",
        "> const quoted = 1;",
        "> ```",
        "",
        "- item",
        "",
        "  ```ts",
        "  const listed = 2;",
        "  ```",
      ].join("\n"),
    );
    expect(snippets.map(({ line, code }) => `${line} ${code.trim()}`)).toEqual([
      "1 const quoted = 1;",
      "7 const listed = 2;",
    ]);
  });

  it("rejects fragment combined with other meta, unknown meta and unsafe or colliding file names", () => {
    const metas = [
      "ts title",
      "ts fragment invalid",
      "ts runtime.ts fragment",
      "ts .example.ts",
      "ts declared.d.ts",
      "ts ../escape.ts",
      "ts collision.ts",
      "tsx collision.tsx",
    ];
    const { snippets, failures } = extractSnippets(
      "page.md",
      metas.map((meta) => fence(meta, "export const value = 1;")).join("\n"),
    );
    expect(snippets.map(({ fileName }) => fileName)).toEqual(["collision.ts"]);
    expect(failures.map(({ message }) => message.split(":")[0])).toEqual([
      'unsupported fence meta "title"',
      '"fragment" must be the only fence meta, got "fragment invalid"',
      '"fragment" must be the only fence meta, got "runtime.ts fragment"',
      'unsupported fence meta ".example.ts"',
      'unsupported fence meta "declared.d.ts"',
      'unsupported fence meta "../escape.ts"',
      "duplicate snippet module name collision",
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
                    "const optional: { readonly label?: string } = { label: undefined };",
                  ].join("\n"),
                ),
                "> ```ts",
                '> const quoted: number = "not a number";',
                "> ```",
              ].join("\n"),
            });
            expect(
              failures.map(
                ({ source, line, message }) => `${source}:${line} ${/TS\d+/.exec(message)?.[0]}`,
              ),
            ).toEqual([
              "broken.mdx:7 TS2305",
              "broken.mdx:9 TS2345",
              "broken.mdx:11 TS2322",
              "broken.mdx:12 TS2375",
              "broken.mdx:16 TS2322",
            ]);
          }),
        ),
      ),
    60_000,
  );

  it(
    "fails instead of skipping snippets whose file names would escape the compiler",
    () =>
      Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const invalid = 'export const value: number = "not a number";';
            const failures = yield* check({
              "names.md": [
                fence("ts .example.ts", invalid),
                fence("ts declared.d.ts", invalid),
                fence("ts collision.ts", "export const fine = 1;"),
                fence("tsx collision.tsx", invalid),
              ].join("\n"),
            });
            expect(failures.map(({ source, line }) => `${source}:${line}`)).toEqual([
              "names.md:1",
              "names.md:5",
              "names.md:13",
            ]);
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
            const result = checkSnippets({
              root,
              sources: defaultSources(root),
              workDirectory: join(directory, "work"),
            });
            expect(result.failures).toEqual([]);
            expect(result.checked).toBeGreaterThan(result.fragments * 10);
          }),
        ),
      ),
    60_000,
  );

  it.each(["packages/browser/README.md", "apps/docs/content/docs/concepts/effect-runtime.mdx"])(
    "shows the tested delivery example in %s",
    async (page) => {
      const example = await readFile(
        join(root, "packages/browser/__tests__/fixtures/delivery-boundary.ts"),
        "utf8",
      );
      const { snippets } = extractSnippets(page, await readFile(join(root, page), "utf8"));
      expect(snippets.map(({ code }) => code)).toContain(example);
    },
  );
});
