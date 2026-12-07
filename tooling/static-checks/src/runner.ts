import { readFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import * as ts from "typescript";
import { docsPathPrefix, roots, toolingPathPrefix } from "./config";
import { misplacedDirectiveLines } from "./directives";
import { walk } from "./filesystem";
import type { Check } from "./model";
import { runWorkspaceLayerChecks } from "./layers";
import { checks } from "./rule-set";
import { configChecks } from "./rules/config";
import { effectBoundaryChecks } from "./rules/effect-boundaries";
import { errorHandlingChecks } from "./rules/error-handling";
import { typeSafetyChecks } from "./rules/type-safety";
import { createCheckContexts, parseSourceFile } from "./source-context";

const normalizePath = (path: string): string => path.replaceAll("\\", "/");

export const importDeclarationLineMap = (
  rawLines: readonly string[],
  sourceFile = parseSourceFile("fixture.ts", rawLines.join("\n")),
): readonly boolean[] => {
  const lines = rawLines.map(() => false);
  for (const statement of sourceFile.statements) {
    if (!ts.isImportDeclaration(statement)) {
      continue;
    }
    const start = sourceFile.getLineAndCharacterOfPosition(statement.getStart(sourceFile)).line;
    const end = sourceFile.getLineAndCharacterOfPosition(statement.end).line;
    for (let index = start; index <= end && index < lines.length; index += 1) {
      lines[index] = true;
    }
  }
  return lines;
};

const codeExtensionPattern = /\.(?:ts|tsx|js|jsx|mjs|cjs)$/;

const checksForPath = (path: string): readonly Check[] => {
  const isTestFile = /(?:^|\/)__tests__\/|(?:\.test|\.spec)\.[^./]+$/.test(path);
  const isScriptTree = path.startsWith(docsPathPrefix) || path.startsWith(toolingPathPrefix);
  if (isScriptTree && !codeExtensionPattern.test(path)) {
    return [];
  }
  if (isTestFile || path.startsWith(toolingPathPrefix)) {
    return checks.filter(
      (check) => typeSafetyChecks.includes(check) || errorHandlingChecks.includes(check),
    );
  }
  if (path.startsWith(docsPathPrefix)) {
    return checks.filter(
      (check) =>
        typeSafetyChecks.includes(check) ||
        errorHandlingChecks.includes(check) ||
        effectBoundaryChecks.includes(check) ||
        configChecks.includes(check),
    );
  }
  return checks;
};

const directiveMessage =
  "`[allow-run|allow-provide|allow-string-secret: reason]` directives need a reason and are allowed only in apps/docs (allow-run also in the Promise entry modules).";

export const runFileDeclarativeChecks = (
  file: string,
  source: string,
  rootDirectory = process.cwd(),
): boolean => {
  const displayPath = normalizePath(relative(rootDirectory, file));
  const contexts = createCheckContexts(displayPath, source);
  const sourceFile = contexts[0]?.sourceFile ?? parseSourceFile(displayPath, source);
  const importLines = importDeclarationLineMap(
    contexts.map((context) => context.rawLine),
    sourceFile,
  );
  const activeChecks = checksForPath(displayPath);
  let failed = false;

  if (codeExtensionPattern.test(displayPath)) {
    for (const line of misplacedDirectiveLines(sourceFile, displayPath)) {
      console.error(`${displayPath}:${line + 1}: ${contexts[line]?.rawLine.trim() ?? ""}`);
      console.error(`Declarative error handling check failed. ${directiveMessage}`);
      failed = true;
    }
  }

  for (const [index, context] of contexts.entries()) {
    if (
      context.line.length === 0 ||
      context.line.startsWith("*") ||
      context.line.startsWith("//")
    ) {
      continue;
    }

    for (const check of activeChecks) {
      if (check.ignoreImportLine && importLines[index] === true) {
        continue;
      }
      if (!check.test(context)) {
        continue;
      }

      console.error(`${displayPath}:${context.lineNumber}: ${context.line}`);
      console.error(`Declarative error handling check failed. ${check.message}`);
      failed = true;
      break;
    }
  }
  return failed;
};

export const runDeclarativeChecks = (
  rootDirectory = process.cwd(),
  selectedRoots: readonly string[] = roots,
): boolean => {
  let failed = runWorkspaceLayerChecks(rootDirectory);
  for (const configuredRoot of selectedRoots) {
    const root = resolve(rootDirectory, configuredRoot);
    for (const file of walk(root)) {
      const source = readFileSync(file, "utf8");
      if (runFileDeclarativeChecks(file, source, rootDirectory)) {
        failed = true;
      }
    }
  }
  return failed;
};
