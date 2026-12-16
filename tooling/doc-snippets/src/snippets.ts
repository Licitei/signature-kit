import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";

export const fragmentMarker = "fragment";

const checkedLanguages = new Set(["ts", "tsx", "typescript"]);
const fileNamePattern = /^[\w.-]+\.tsx?$/;
const fenceOpenPattern = /^(\s*)(`{3,}|~{3,})\s*([^\s`]*)\s*(.*)$/;

export interface Snippet {
  readonly source: string;
  readonly line: number;
  readonly fileName: string;
  readonly code: string;
}

export interface SnippetFailure {
  readonly source: string;
  readonly line: number;
  readonly message: string;
}

interface OpenFence {
  readonly indent: number;
  readonly fence: string;
  readonly language: string;
  readonly meta: ReadonlyArray<string>;
  readonly line: number;
  readonly body: Array<string>;
}

const stripIndent = (line: string, indent: number) => {
  const leading = line.length - line.trimStart().length;
  return line.slice(Math.min(leading, indent));
};

export const extractSnippets = (
  source: string,
  text: string,
): {
  readonly snippets: ReadonlyArray<Snippet>;
  readonly failures: ReadonlyArray<SnippetFailure>;
} => {
  const snippets: Array<Snippet> = [];
  const failures: Array<SnippetFailure> = [];
  const names = new Set<string>();
  const state: { open: OpenFence | undefined } = { open: undefined };
  const lines = text.split("\n");
  lines.forEach((line, index) => {
    const open = state.open;
    if (open === undefined) {
      const match = fenceOpenPattern.exec(line);
      if (match === null) return;
      state.open = {
        indent: (match[1] ?? "").length,
        fence: match[2] ?? "```",
        language: (match[3] ?? "").toLowerCase(),
        meta: (match[4] ?? "").split(/\s+/).filter((token) => token.length > 0),
        line: index + 1,
        body: [],
      };
      return;
    }
    const trimmed = line.trim();
    if (
      trimmed.startsWith(open.fence) &&
      trimmed.slice(open.fence.length).replaceAll(open.fence[0] ?? "`", "").length === 0
    ) {
      state.open = undefined;
      if (!checkedLanguages.has(open.language) || open.meta.includes(fragmentMarker)) return;
      const declared = open.meta.filter((token) => fileNamePattern.test(token));
      const unknown = open.meta.filter(
        (token) => token !== fragmentMarker && !fileNamePattern.test(token),
      );
      if (unknown.length > 0 || declared.length > 1) {
        failures.push({
          source,
          line: open.line,
          message: `unsupported fence meta "${open.meta.join(" ")}": use one file name (name.ts) or "${fragmentMarker}"`,
        });
        return;
      }
      const extension = open.language === "tsx" ? "tsx" : "ts";
      const fileName = declared[0] ?? `snippet-${open.line}.${extension}`;
      if (names.has(fileName)) {
        failures.push({
          source,
          line: open.line,
          message: `duplicate snippet file name ${fileName}`,
        });
        return;
      }
      names.add(fileName);
      snippets.push({ source, line: open.line, fileName, code: `${open.body.join("\n")}\n` });
      return;
    }
    open.body.push(stripIndent(line, open.indent));
  });
  if (state.open !== undefined) {
    failures.push({ source, line: state.open.line, message: "unterminated code fence" });
  }
  return { snippets, failures };
};

const listFiles = (directory: string, extensions: ReadonlyArray<string>): Array<string> =>
  readdirSync(directory, { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile() && extensions.some((ext) => entry.name.endsWith(ext)))
    .map((entry) => join(entry.parentPath, entry.name))
    .sort();

export const defaultSources = (root: string): ReadonlyArray<string> => [
  join(root, "README.md"),
  ...listFiles(join(root, "apps/docs/content"), [".md", ".mdx"]),
  ...readdirSync(join(root, "packages"))
    .map((name) => join(root, "packages", name, "README.md"))
    .filter((path) => existsSync(path)),
];

const diagnosticPattern = /^(.+?)\((\d+),(\d+)\): (error TS\d+: .*)$/;

export const checkSnippets = (options: {
  readonly root: string;
  readonly sources: ReadonlyArray<string>;
  readonly workDirectory: string;
}): ReadonlyArray<SnippetFailure> => {
  const { root, sources, workDirectory } = options;
  rmSync(workDirectory, { recursive: true, force: true });
  mkdirSync(workDirectory, { recursive: true });
  const failures: Array<SnippetFailure> = [];
  const byFile = new Map<string, Snippet>();
  sources.forEach((path, index) => {
    const source = relative(root, path);
    const extracted = extractSnippets(source, readFileSync(path, "utf8"));
    failures.push(...extracted.failures);
    extracted.snippets.forEach((snippet) => {
      const file = join(workDirectory, "snippets", String(index), snippet.fileName);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, snippet.code);
      byFile.set(resolve(file), snippet);
    });
  });
  if (byFile.size === 0) return failures;
  writeFileSync(
    join(workDirectory, "tsconfig.json"),
    `${JSON.stringify(
      {
        extends: relative(workDirectory, join(root, "tooling/typescript/base.json"))
          .split(sep)
          .join("/"),
        compilerOptions: {
          composite: false,
          declaration: false,
          declarationMap: false,
          incremental: false,
          noEmit: true,
          emitDeclarationOnly: false,
          allowImportingTsExtensions: true,
          noUnusedLocals: false,
          jsx: "preserve",
          types: ["bun", "vite/client"],
        },
        include: ["snippets/**/*.ts", "snippets/**/*.tsx"],
      },
      null,
      2,
    )}\n`,
  );
  const result = spawnSync(
    join(root, "node_modules/.bin/tsc"),
    ["-p", join(workDirectory, "tsconfig.json"), "--pretty", "false"],
    { cwd: workDirectory, encoding: "utf8" },
  );
  if (result.error !== undefined) throw result.error;
  const output = `${result.stdout}${result.stderr}`;
  const diagnostics = output.split("\n").filter((line) => line.trim().length > 0);
  diagnostics.forEach((line) => {
    const match = diagnosticPattern.exec(line);
    if (match === null) {
      if (!line.startsWith(" ")) failures.push({ source: "tsc", line: 0, message: line });
      return;
    }
    const snippet = byFile.get(resolve(workDirectory, match[1] ?? ""));
    if (snippet === undefined) {
      failures.push({
        source: relative(root, resolve(workDirectory, match[1] ?? "")),
        line: Number(match[2]),
        message: match[4] ?? line,
      });
      return;
    }
    failures.push({
      source: snippet.source,
      line: snippet.line + Number(match[2]),
      message: `${snippet.fileName}: ${match[4] ?? line}`,
    });
  });
  if (result.status !== 0 && failures.length === 0) {
    failures.push({ source: "tsc", line: 0, message: `exited with ${String(result.status)}` });
  }
  return failures;
};
