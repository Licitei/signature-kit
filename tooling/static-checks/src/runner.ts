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
  const ranges = sourceFile.statements.filter(ts.isImportDeclaration).map((statement) => ({
    start: sourceFile.getLineAndCharacterOfPosition(statement.getStart(sourceFile)).line,
    end: sourceFile.getLineAndCharacterOfPosition(statement.end).line,
  }));
  return rawLines.map((_, index) =>
    ranges.some(({ start, end }) => index >= start && index <= end),
  );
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
  const misplaced = codeExtensionPattern.test(displayPath)
    ? misplacedDirectiveLines(sourceFile, displayPath)
    : new Set<number>();
  for (const line of misplaced) {
    console.error(`${displayPath}:${line + 1}: ${contexts[line]?.rawLine.trim() ?? ""}`);
    console.error(`Declarative error handling check failed. ${directiveMessage}`);
  }

  const violations = contexts.flatMap((context, index) => {
    if (
      context.line.length === 0 ||
      context.line.startsWith("*") ||
      context.line.startsWith("//")
    ) {
      return [];
    }
    const check = activeChecks.find(
      (candidate) =>
        !(candidate.ignoreImportLine && importLines[index] === true) && candidate.test(context),
    );
    return check === undefined ? [] : [{ context, check }];
  });
  for (const { context, check } of violations) {
    console.error(`${displayPath}:${context.lineNumber}: ${context.line}`);
    console.error(`Declarative error handling check failed. ${check.message}`);
  }
  return misplaced.size > 0 || violations.length > 0;
};

export const runDeclarativeChecks = (
  rootDirectory = process.cwd(),
  selectedRoots: readonly string[] = roots,
): boolean => {
  const layerFailed = runWorkspaceLayerChecks(rootDirectory);
  const fileFailures = selectedRoots.flatMap((configuredRoot) =>
    Array.from(walk(resolve(rootDirectory, configuredRoot)), (file) =>
      runFileDeclarativeChecks(file, readFileSync(file, "utf8"), rootDirectory),
    ),
  );
  return layerFailed || fileFailures.some(Boolean);
};
