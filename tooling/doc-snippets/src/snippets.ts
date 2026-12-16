import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import remarkGfm from "remark-gfm";
import remarkMdx from "remark-mdx";
import remarkParse from "remark-parse";
import { unified } from "unified";

export const fragmentMarker = "fragment";

const checkedLanguages = new Set(["ts", "tsx", "typescript"]);
const fileNamePattern = /^[A-Za-z0-9][\w-]*\.tsx?$/;

const markdownParser = unified().use(remarkParse).use(remarkGfm);
const mdxParser = unified().use(remarkParse).use(remarkGfm).use(remarkMdx);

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

export interface Extraction {
  readonly snippets: ReadonlyArray<Snippet>;
  readonly fragments: number;
  readonly failures: ReadonlyArray<SnippetFailure>;
}

interface ContentNode {
  readonly type: string;
  readonly lang?: string | null | undefined;
  readonly meta?: string | null | undefined;
  readonly value?: string | undefined;
  readonly position?: { readonly start: { readonly line: number } } | undefined;
  readonly children?: ReadonlyArray<ContentNode> | undefined;
}

const codeNodes = (root: ContentNode): Array<ContentNode> => {
  const found: Array<ContentNode> = [];
  const pending: Array<ContentNode> = [root];
  while (pending.length > 0) {
    const node = pending.pop();
    if (node === undefined) break;
    if (node.type === "code") found.push(node);
    if (node.children !== undefined) pending.push(...[...node.children].reverse());
  }
  return found;
};

const withoutFrontmatter = (text: string) => {
  const lines = text.split("\n");
  if (lines[0]?.trim() !== "---") return text;
  const end = lines.findIndex((line, index) => index > 0 && line.trim() === "---");
  return end < 0 ? text : lines.map((line, index) => (index <= end ? "" : line)).join("\n");
};

const stem = (fileName: string) => fileName.replace(/\.tsx?$/, "");

export const extractSnippets = (source: string, text: string): Extraction => {
  const parser = source.endsWith(".mdx") ? mdxParser : markdownParser;
  const tree: ContentNode = parser.parse(withoutFrontmatter(text));
  const snippets: Array<Snippet> = [];
  const failures: Array<SnippetFailure> = [];
  const stems = new Set<string>();
  const state = { fragments: 0 };
  codeNodes(tree).forEach((node) => {
    const language = (node.lang ?? "").toLowerCase();
    if (!checkedLanguages.has(language)) return;
    const line = node.position?.start.line ?? 0;
    const meta = (node.meta ?? "").split(/\s+/).filter((token) => token.length > 0);
    if (meta.includes(fragmentMarker)) {
      if (meta.length === 1) {
        state.fragments += 1;
        return;
      }
      failures.push({
        source,
        line,
        message: `"${fragmentMarker}" must be the only fence meta, got "${meta.join(" ")}"`,
      });
      return;
    }
    if (meta.length > 1 || (meta.length === 1 && !fileNamePattern.test(meta[0] ?? ""))) {
      failures.push({
        source,
        line,
        message: `unsupported fence meta "${meta.join(" ")}": use one file name (name.ts or name.tsx) or "${fragmentMarker}"`,
      });
      return;
    }
    const fileName = meta[0] ?? `snippet-${line}.${language === "tsx" ? "tsx" : "ts"}`;
    if (stems.has(stem(fileName))) {
      failures.push({ source, line, message: `duplicate snippet module name ${stem(fileName)}` });
      return;
    }
    stems.add(stem(fileName));
    snippets.push({ source, line, fileName, code: `${node.value ?? ""}\n` });
  });
  return { snippets, fragments: state.fragments, failures };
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

export interface CheckResult {
  readonly checked: number;
  readonly fragments: number;
  readonly failures: ReadonlyArray<SnippetFailure>;
}

export const checkSnippets = (options: {
  readonly root: string;
  readonly sources: ReadonlyArray<string>;
  readonly workDirectory: string;
}): CheckResult => {
  const { root, sources, workDirectory } = options;
  rmSync(workDirectory, { recursive: true, force: true });
  mkdirSync(workDirectory, { recursive: true });
  const failures: Array<SnippetFailure> = [];
  const byFile = new Map<string, Snippet>();
  const state = { fragments: 0 };
  sources.forEach((path, index) => {
    const source = relative(root, path);
    const extracted = extractSnippets(source, readFileSync(path, "utf8"));
    failures.push(...extracted.failures);
    state.fragments += extracted.fragments;
    const directory = join(workDirectory, "snippets", String(index));
    mkdirSync(directory, { recursive: true });
    extracted.snippets.forEach((snippet) => {
      const file = join(directory, snippet.fileName);
      writeFileSync(file, snippet.code);
      byFile.set(resolve(file), snippet);
    });
  });
  const result = { checked: byFile.size, fragments: state.fragments };
  if (byFile.size === 0) return { ...result, failures };
  const toPosix = (path: string) => path.split(sep).join("/");
  writeFileSync(
    join(workDirectory, "tsconfig.json"),
    `${JSON.stringify(
      {
        extends: toPosix(relative(workDirectory, join(root, "tooling/typescript/base.json"))),
        compilerOptions: {
          composite: false,
          declaration: false,
          declarationMap: false,
          incremental: false,
          noEmit: true,
          emitDeclarationOnly: false,
          allowImportingTsExtensions: true,
          jsx: "preserve",
          types: ["bun", "vite/client"],
        },
        files: [...byFile.keys()].map((file) => toPosix(relative(workDirectory, file))),
      },
      null,
      2,
    )}\n`,
  );
  const run = spawnSync(
    join(root, "node_modules/.bin/tsc"),
    ["-p", join(workDirectory, "tsconfig.json"), "--pretty", "false"],
    { cwd: workDirectory, encoding: "utf8" },
  );
  if (run.error !== undefined) throw run.error;
  `${run.stdout}${run.stderr}`
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .forEach((line) => {
      const match = diagnosticPattern.exec(line);
      if (match === null) {
        if (!line.startsWith(" ")) failures.push({ source: "tsc", line: 0, message: line });
        return;
      }
      const file = resolve(workDirectory, match[1] ?? "");
      const snippet = byFile.get(file);
      if (snippet === undefined) {
        failures.push({
          source: relative(root, file),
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
  if (run.status !== 0 && failures.length === 0) {
    failures.push({ source: "tsc", line: 0, message: `exited with ${String(run.status)}` });
  }
  return {
    ...result,
    failures: failures.toSorted((left, right) =>
      left.source === right.source ? left.line - right.line : left.source < right.source ? -1 : 1,
    ),
  };
};
