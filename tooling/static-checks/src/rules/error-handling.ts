import * as ts from "typescript";
import { asn1InstanceofDebtModules, docsPathPrefix, toolingPathPrefix } from "../config";
import type { Check, CheckContext } from "../model";
const hasHttpClientErrorInspector = (line: string): boolean =>
  /\b(?:const|function)\s+(?:isRecord|get[A-Za-z_$][\w$]*Error[A-Za-z_$\w$]*|create[A-Za-z_$][\w$]*Error[A-Za-z_$\w$]*)\b/.test(
    line,
  );
type RuntimeErrorLines = {
  readonly tries: ReadonlySet<number>;
  readonly throws: ReadonlySet<number>;
  readonly assertionThrows: ReadonlySet<number>;
  readonly errorInstanceofs: ReadonlySet<number>;
  readonly classInstanceofs: ReadonlySet<number>;
};
const runtimeErrorLines = new WeakMap<ts.SourceFile, RuntimeErrorLines>();
const errorClassNamePattern =
  /(?:^|\.)(?:Error|DOMException|[A-Za-z_$][\w$]*(?:Error|Failure|Fault|Exception))$/;
const librarySourcePattern = /^packages\/[^/]+\/src\/(?!(?:.*\/)?__tests__\/)/;

const lineOf = (sourceFile: ts.SourceFile, node: ts.Node): number =>
  sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line;

const debtImportBindings = (sourceFile: ts.SourceFile): ReadonlySet<string> => {
  const names = new Set<string>();
  for (const statement of sourceFile.statements) {
    if (
      !ts.isImportDeclaration(statement) ||
      !ts.isStringLiteral(statement.moduleSpecifier) ||
      !asn1InstanceofDebtModules.includes(statement.moduleSpecifier.text)
    ) {
      continue;
    }
    const clause = statement.importClause;
    if (clause?.name !== undefined) {
      names.add(clause.name.text);
    }
    const bindings = clause?.namedBindings;
    if (bindings !== undefined && ts.isNamespaceImport(bindings)) {
      names.add(bindings.name.text);
    }
    if (bindings !== undefined && ts.isNamedImports(bindings)) {
      for (const element of bindings.elements) {
        names.add(element.name.text);
      }
    }
  }
  return names;
};

const rootIdentifier = (expression: ts.Expression): string | undefined => {
  if (ts.isIdentifier(expression)) {
    return expression.text;
  }
  if (ts.isPropertyAccessExpression(expression) || ts.isElementAccessExpression(expression)) {
    return rootIdentifier(expression.expression);
  }
  if (ts.isParenthesizedExpression(expression)) {
    return rootIdentifier(expression.expression);
  }
  return undefined;
};

const runtimeErrorLinesOf = (sourceFile: ts.SourceFile): RuntimeErrorLines => {
  const cached = runtimeErrorLines.get(sourceFile);
  if (cached !== undefined) {
    return cached;
  }
  const tries = new Set<number>();
  const throws = new Set<number>();
  const assertionThrows = new Set<number>();
  const errorInstanceofs = new Set<number>();
  const classInstanceofs = new Set<number>();
  const debtBindings = debtImportBindings(sourceFile);
  const visit = (node: ts.Node): void => {
    if (ts.isTryStatement(node)) {
      tries.add(lineOf(sourceFile, node));
    }
    if (ts.isThrowStatement(node)) {
      const line = lineOf(sourceFile, node);
      throws.add(line);
      const expression = node.expression;
      if (
        ts.isNewExpression(expression) &&
        ts.isIdentifier(expression.expression) &&
        expression.expression.text === "Error"
      ) {
        assertionThrows.add(line);
      }
    }
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.InstanceOfKeyword
    ) {
      const line = lineOf(sourceFile, node);
      if (errorClassNamePattern.test(node.right.getText(sourceFile))) {
        errorInstanceofs.add(line);
      }
      const root = rootIdentifier(node.right);
      if (root === undefined || !debtBindings.has(root)) {
        classInstanceofs.add(line);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  const lines = { tries, throws, assertionThrows, errorInstanceofs, classInstanceofs };
  runtimeErrorLines.set(sourceFile, lines);
  return lines;
};

const httpErrorNamePattern = new RegExp(
  `\\b(?:${["isHTTP", "isTimeout", "HTTP", "Timeout"].map((name) => `${name}Error`).join("|")})\\b(?!\\s*:)`,
);

const hasRuntimeErrorHelpers = (context: CheckContext): boolean => {
  const line = context.lineNumber - 1;
  const lines = runtimeErrorLinesOf(context.sourceFile);
  const isTestFile = /(?:^|\/)__tests__\/|(?:\.test|\.spec)\.[^./]+$/.test(context.path);
  const isTooling = context.path.startsWith(toolingPathPrefix);
  const isDocs = context.path.startsWith(docsPathPrefix);
  if (lines.tries.has(line) && !isTooling) {
    return true;
  }
  if (
    lines.throws.has(line) &&
    !isTooling &&
    !isDocs &&
    !(isTestFile && lines.assertionThrows.has(line))
  ) {
    return true;
  }
  if (lines.errorInstanceofs.has(line)) {
    return true;
  }
  if (librarySourcePattern.test(context.path) && lines.classInstanceofs.has(line)) {
    return true;
  }
  return httpErrorNamePattern.test(context.line);
};

const reasonMessageLines = new WeakMap<ts.SourceFile, ReadonlySet<number>>();

const isMemberNamed = (expression: ts.Expression, name: string): boolean => {
  const inner = ts.isParenthesizedExpression(expression) ? expression.expression : expression;
  return (
    (ts.isPropertyAccessExpression(inner) || ts.isPropertyAccessChain(inner)) &&
    inner.name.text === name &&
    inner.expression.kind !== ts.SyntaxKind.ThisKeyword
  );
};

const getReasonMessageLines = (sourceFile: ts.SourceFile): ReadonlySet<number> => {
  const cached = reasonMessageLines.get(sourceFile);
  if (cached !== undefined) {
    return cached;
  }
  const lines = new Set<number>();
  const visit = (node: ts.Node): void => {
    if (
      ts.isBinaryExpression(node) &&
      (node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
        node.operatorToken.kind === ts.SyntaxKind.BarBarToken) &&
      ((isMemberNamed(node.left, "reason") && isMemberNamed(node.right, "message")) ||
        (isMemberNamed(node.left, "message") && isMemberNamed(node.right, "reason")))
    ) {
      lines.add(lineOf(sourceFile, node));
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  reasonMessageLines.set(sourceFile, lines);
  return lines;
};

const hasReasonMessageFallback = (context: CheckContext): boolean =>
  getReasonMessageLines(context.sourceFile).has(context.lineNumber - 1);

const hasErrorFactoryOrClassName = (line: string, _path: string, source: string): boolean => {
  if (/TaggedError/.test(line) || /Schema\.TaggedError/.test(line)) {
    return false;
  }

  const declarationMatch =
    /\b(?:export\s+)?(?:(function|class)\s+([A-Za-z_$][\w$]*)|(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=)/.exec(
      line,
    );
  if (declarationMatch === null) {
    return false;
  }

  const declarationKind = declarationMatch[1];
  const name = declarationMatch[2] ?? declarationMatch[3] ?? "";
  if (!/(?:Failure|Fault|Error)$/.test(name)) {
    return /\b(?:create|make|parse|build|normalize|sanitize|coerce|assert|wrap|unwrap|map)[A-Za-z_$]*(?:Error|Failure|Fault)\b/.test(
      name,
    );
  }

  if (
    declarationKind === undefined &&
    !/^(?:create|make|parse|build|normalize|sanitize|coerce|assert|wrap|unwrap|map)/.test(name)
  ) {
    return false;
  }
  if (declarationKind === "function" && /^expect[A-Z]/.test(name)) {
    return false;
  }

  if (declarationKind === "class" && /TaggedError/i.test(source)) {
    const start = source.indexOf(line);
    if (start !== -1) {
      const tail = source.slice(start, start + line.length + 200);
      if (/\bTaggedError\b/.test(tail) || /\bSchema\.TaggedError\b/.test(tail)) {
        return false;
      }
    }
  }

  return true;
};
const hasStringErrorOnlyMapping = (line: string): boolean =>
  /\b(?:reason|cause|message)\s*:\s*String\s*\(\s*(?:error|_error|issue|reason|cause|unknown)\s*\)/.test(
    line,
  ) ||
  /\b(?:reason|cause|message)\s*:\s*(?:error|_error|reason|cause|unknown)\.message\b/.test(line);

const hasGenericCauseMetadataWrapper = (line: string): boolean =>
  /\b(?:safe|to)[A-Za-z_$]*CauseMetadata\b|\bfirstStringField\b/.test(line);
const hasDirectEventSinkCallback = (line: string): boolean =>
  /\beventSink\?\.\s*\(|\beventSink\s*\(/.test(line) &&
  !/\b(?:readonly\s+eventSink|eventSink\s*:|type\s+.*EventSink|eventSink\s*===)/.test(line);

export const errorHandlingChecks: readonly Check[] = [
  {
    message:
      "Map HttpClient errors directly with Match.value(error.reason); do not build isRecord/get*Error*/create*Error* inspectors.",
    test: ({ line }) => hasHttpClientErrorInspector(line),
    ignoreImportLine: true,
  },
  {
    message:
      "Use a tagged Effect error at the decision point; do not `throw`, `instanceof`, or library `try/catch/finally` (adapt with Effect.try/tryPromise and explicit operation/reason/status metadata).",
    test: hasRuntimeErrorHelpers,
    ignoreImportLine: false,
  },
  {
    message:
      "Use a TaggedError/Schema.TaggedError helper at the decision point. Do not create *Failure/*Fault/*Error helpers elsewhere.",
    test: ({ line, path, source }) => hasErrorFactoryOrClassName(line, path, source),
    ignoreImportLine: true,
  },
  {
    message:
      "Do not hide unknown causes behind generic safeCauseMetadata/toCauseMetadata wrappers; use explicit typed metadata or defects.",
    test: ({ line }) => hasGenericCauseMetadataWrapper(line),
    ignoreImportLine: true,
  },
  {
    message:
      "Do not use String(error/reason/cause) or error.message as the only preserved error data.",
    test: ({ line }) => hasStringErrorOnlyMapping(line),
    ignoreImportLine: false,
  },
  {
    message:
      "Do not launder an upstream error through `x.reason ?? x.message`; carry its typed code/_tag and stable reason instead.",
    test: hasReasonMessageFallback,
    ignoreImportLine: false,
  },
  {
    message: "Do not call eventSink directly; use a safe Effect-native sink.",
    test: ({ line }) => hasDirectEventSinkCallback(line),
    ignoreImportLine: false,
  },
];
