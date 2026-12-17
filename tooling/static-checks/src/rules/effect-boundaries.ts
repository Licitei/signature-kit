import * as ts from "typescript";
import type { Check, CheckContext } from "../model";
import {
  allowedContextReferences,
  allowedEffectProvideSites,
  exactEffectProvideSites,
  lazyChunkBoundaries,
  nodeBoundaryModules,
} from "../config";
import { hasDirectiveFor } from "../directives";
import { normalizeSource } from "../normalize";

const librarySourcePathPattern =
  /^packages\/[^/]+\/src\/(?!__tests__\/).+\.(?:ts|tsx|js|jsx|mjs|cjs)$/;
const effectCallLines = new WeakMap<ts.SourceFile, ReadonlySet<string>>();
const forbiddenEffectLines = new WeakMap<ts.SourceFile, ReadonlySet<number>>();
const dynamicImportLines = new WeakMap<ts.SourceFile, ReadonlySet<number>>();
const directNodeImportLines = new WeakMap<ts.SourceFile, ReadonlySet<number>>();
const namedEffectEscapeLines = new WeakMap<ts.SourceFile, ReadonlySet<number>>();
const provideReferenceLines = new WeakMap<
  ts.SourceFile,
  ReadonlyMap<number, readonly ProvideReference[]>
>();
const exactSiteViolationLines = new WeakMap<ts.SourceFile, ReadonlySet<number>>();

const lineOf = (sourceFile: ts.SourceFile, node: ts.Node): number =>
  sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line;

const getEffectCallLines = (sourceFile: ts.SourceFile): ReadonlySet<string> => {
  const cached = effectCallLines.get(sourceFile);
  if (cached !== undefined) {
    return cached;
  }
  const lines = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const expression = node.expression.expression;
      if (ts.isIdentifier(expression)) {
        lines.add(`${expression.text}.${node.expression.name.text}:${lineOf(sourceFile, node)}`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  effectCallLines.set(sourceFile, lines);
  return lines;
};

const getForbiddenEffectLines = (sourceFile: ts.SourceFile): ReadonlySet<number> => {
  const cached = forbiddenEffectLines.get(sourceFile);
  if (cached !== undefined) {
    return cached;
  }
  const lines = new Set<number>();
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      if (
        ts.isPropertyAccessExpression(node.expression) &&
        ts.isIdentifier(node.expression.expression) &&
        node.expression.expression.text === "Effect" &&
        (node.expression.name.text === "either" || node.expression.name.text === "effect")
      ) {
        lines.add(lineOf(sourceFile, node));
      }
      if (ts.isIdentifier(node.expression) && node.expression.text === "Either") {
        lines.add(lineOf(sourceFile, node));
      }
    }
    if (
      ts.isTypeReferenceNode(node) &&
      ts.isIdentifier(node.typeName) &&
      node.typeName.text === "Either"
    ) {
      lines.add(lineOf(sourceFile, node));
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  forbiddenEffectLines.set(sourceFile, lines);
  return lines;
};

const hasForbiddenEffectConstruct = (context: CheckContext): boolean =>
  getForbiddenEffectLines(context.sourceFile).has(context.lineNumber - 1);

const getDynamicImportLines = (sourceFile: ts.SourceFile, path: string): ReadonlySet<number> => {
  const cached = dynamicImportLines.get(sourceFile);
  if (cached !== undefined) {
    return cached;
  }
  const lazyChunks = lazyChunkBoundaries[path] ?? [];
  const lines = new Set<number>();
  const visit = (node: ts.Node): void => {
    const argument = ts.isCallExpression(node) ? node.arguments[0] : undefined;
    if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      argument !== undefined &&
      ts.isStringLiteralLike(argument) &&
      /^(?:\.{1,2}\/|node:|effect(?:\/|$)|@effect\/|@signature-kit\/)/.test(argument.text) &&
      !lazyChunks.includes(argument.text)
    ) {
      lines.add(lineOf(sourceFile, node));
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  dynamicImportLines.set(sourceFile, lines);
  return lines;
};

const hasKnownDynamicImport = (context: CheckContext): boolean =>
  librarySourcePathPattern.test(context.path) &&
  getDynamicImportLines(context.sourceFile, context.path).has(context.lineNumber - 1);

const getDirectNodeImportLines = (sourceFile: ts.SourceFile): ReadonlySet<number> => {
  const cached = directNodeImportLines.get(sourceFile);
  if (cached !== undefined) {
    return cached;
  }
  const lines = new Set<number>();
  for (const statement of sourceFile.statements) {
    if (
      ts.isImportDeclaration(statement) &&
      ts.isStringLiteral(statement.moduleSpecifier) &&
      /^(?:node:|@effect\/platform-node(?:\/|$))/.test(statement.moduleSpecifier.text)
    ) {
      lines.add(lineOf(sourceFile, statement));
    }
  }
  directNodeImportLines.set(sourceFile, lines);
  return lines;
};

const hasDirectNodeOrPlatformImport = (context: CheckContext): boolean =>
  librarySourcePathPattern.test(context.path) &&
  !nodeBoundaryModules.includes(context.path) &&
  getDirectNodeImportLines(context.sourceFile).has(context.lineNumber - 1);

const hasLocalEffectRunBoundary = (context: CheckContext): boolean =>
  hasDirectiveFor(context.sourceFile, context.path, "run", context.lineNumber - 1);

const effectMethodCallOnLine = (
  context: CheckContext,
  objectName: string,
  methodNames: readonly string[],
): boolean => {
  const lines = getEffectCallLines(context.sourceFile);
  return methodNames.some((methodName) =>
    lines.has(`${objectName}.${methodName}:${context.lineNumber - 1}`),
  );
};

const getNamedEffectEscapeLines = (sourceFile: ts.SourceFile): ReadonlySet<number> => {
  const cached = namedEffectEscapeLines.get(sourceFile);
  if (cached !== undefined) {
    return cached;
  }
  const names = new Set<string>();
  for (const statement of sourceFile.statements) {
    if (
      !ts.isImportDeclaration(statement) ||
      !ts.isStringLiteral(statement.moduleSpecifier) ||
      !(
        statement.moduleSpecifier.text === "effect" ||
        statement.moduleSpecifier.text.startsWith("effect/")
      ) ||
      statement.importClause?.namedBindings === undefined ||
      !ts.isNamedImports(statement.importClause.namedBindings)
    ) {
      continue;
    }
    for (const element of statement.importClause.namedBindings.elements) {
      const imported = element.propertyName?.text ?? element.name.text;
      if (
        [
          "runSync",
          "runPromise",
          "runFork",
          "runCallback",
          "runSyncWith",
          "runPromiseWith",
          "runForkWith",
          "runCallbackWith",
          "decodeUnknownSync",
          "decodeSync",
          "decodeUnknownPromise",
          "decodePromise",
        ].includes(imported)
      ) {
        names.add(element.name.text);
      }
    }
  }
  const lines = new Set<number>();
  if (names.size > 0) {
    const visit = (node: ts.Node): void => {
      if (
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        names.has(node.expression.text)
      ) {
        lines.add(lineOf(sourceFile, node));
      }
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);
  }
  namedEffectEscapeLines.set(sourceFile, lines);
  return lines;
};

const hasNamedEffectEscape = (context: CheckContext): boolean =>
  librarySourcePathPattern.test(context.path) &&
  !hasLocalEffectRunBoundary(context) &&
  getNamedEffectEscapeLines(context.sourceFile).has(context.lineNumber - 1);

const hasEscapedEffectBoundary = (context: CheckContext): boolean =>
  !hasLocalEffectRunBoundary(context) &&
  (effectMethodCallOnLine(context, "Effect", [
    "runSync",
    "runPromise",
    "runFork",
    "runCallback",
    "runSyncExit",
    "runPromiseExit",
    "runForkExit",
    "runCallbackExit",
    "runSyncWith",
    "runPromiseWith",
    "runForkWith",
    "runCallbackWith",
    "runSyncExitWith",
    "runPromiseExitWith",
  ]) ||
    effectMethodCallOnLine(context, "Schema", [
      "decodeSync",
      "decodePromise",
      "decodeUnknownSync",
      "decodeUnknownPromise",
      "encodeSync",
      "encodePromise",
      "encodeUnknownSync",
      "encodeUnknownPromise",
    ]));

const hasLegacyEffectServiceApi = (line: string): boolean =>
  /\b(?:Context\.(?:Tag|GenericTag)|Effect\.(?:Tag|Service))\s*[<(]/.test(line);

const contextReferenceDeclaration =
  /^(?:export\s+)?(?:const\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=|class\s+([A-Za-z_$][\w$]*)\s+extends)\s*Context\.Reference\s*[<(]/;

const hasUnlistedContextReference = ({ line, path }: CheckContext): boolean => {
  if (!/\bContext\.Reference\b/.test(line)) return false;
  const match = contextReferenceDeclaration.exec(line);
  const declared = match?.[1] ?? match?.[2];
  return declared === undefined || !(allowedContextReferences[path] ?? []).includes(declared);
};

const hasLocalEffectBoundary = (context: CheckContext): boolean =>
  hasDirectiveFor(context.sourceFile, context.path, "provide", context.lineNumber - 1);

const provideApis: Record<string, readonly string[]> = {
  Effect: [
    "provide",
    "provideContext",
    "provideService",
    "provideServiceEffect",
    "provideLayer",
    "provideMerge",
  ],
  Layer: ["provide", "provideMerge", "provideLayer"],
};
const exactSiteApis: readonly string[] = ["Effect.provideContext", "Effect.provideServiceEffect"];

type ProvideReference = { readonly api: string; readonly site: string };

const effectModuleOf = (specifier: string): string | undefined => {
  if (specifier === "effect") {
    return "";
  }
  const module = /^effect\/(Effect|Layer)$/.exec(specifier)?.[1];
  return module;
};

const importedProvideBindings = (sourceFile: ts.SourceFile) => {
  const modules = new Map<string, string>([
    ["Effect", "Effect"],
    ["Layer", "Layer"],
  ]);
  const roots = new Set<string>();
  const functions = new Map<string, string>();
  for (const statement of sourceFile.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) {
      continue;
    }
    const module = effectModuleOf(statement.moduleSpecifier.text);
    const bindings = statement.importClause?.namedBindings;
    if (module === undefined || bindings === undefined) {
      continue;
    }
    if (ts.isNamespaceImport(bindings)) {
      if (module === "") {
        roots.add(bindings.name.text);
      } else {
        modules.set(bindings.name.text, module);
      }
      continue;
    }
    for (const element of bindings.elements) {
      const imported = element.propertyName?.text ?? element.name.text;
      if (module === "") {
        if (provideApis[imported] !== undefined) {
          modules.set(element.name.text, imported);
        }
      } else if (provideApis[module]?.includes(imported) === true) {
        functions.set(element.name.text, `${module}.${imported}`);
      }
    }
  }
  return { modules, roots, functions };
};

const memberName = (node: ts.Node): string | undefined => {
  if (ts.isPropertyAccessExpression(node)) {
    return node.name.text;
  }
  if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) {
    return node.argumentExpression.text;
  }
  return undefined;
};

const memberObject = (node: ts.Node): ts.Expression | undefined =>
  ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)
    ? node.expression
    : undefined;

const enclosingDeclarationName = (node: ts.Node | undefined): string => {
  if (node === undefined || ts.isSourceFile(node)) {
    return "<module>";
  }
  if (
    (ts.isVariableDeclaration(node) ||
      ts.isFunctionDeclaration(node) ||
      ts.isMethodDeclaration(node) ||
      ts.isPropertyAssignment(node) ||
      ts.isPropertyDeclaration(node)) &&
    node.name !== undefined &&
    ts.isIdentifier(node.name)
  ) {
    return node.name.text;
  }
  return enclosingDeclarationName(node.parent);
};

const compact = (text: string): string => normalizeSource(text).replace(/\s+/g, "");

const getProvideReferences = (
  sourceFile: ts.SourceFile,
): ReadonlyMap<number, readonly ProvideReference[]> => {
  const cached = provideReferenceLines.get(sourceFile);
  if (cached !== undefined) {
    return cached;
  }
  const { modules, roots, functions } = importedProvideBindings(sourceFile);
  const references = new Map<number, ProvideReference[]>();
  const moduleOf = (expression: ts.Expression): string | undefined => {
    if (ts.isIdentifier(expression)) {
      return modules.get(expression.text);
    }
    const name = memberName(expression);
    const object = memberObject(expression);
    return name !== undefined &&
      provideApis[name] !== undefined &&
      object !== undefined &&
      ts.isIdentifier(object) &&
      roots.has(object.text)
      ? name
      : undefined;
  };
  const apiOf = (node: ts.Node): string | undefined => {
    if (ts.isIdentifier(node)) {
      return functions.get(node.text);
    }
    const name = memberName(node);
    const object = memberObject(node);
    if (name === undefined || object === undefined) {
      return undefined;
    }
    const module = moduleOf(object);
    return module !== undefined && provideApis[module]?.includes(name) === true
      ? `${module}.${name}`
      : undefined;
  };
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node)) {
      return;
    }
    const api =
      ts.isIdentifier(node) &&
      ts.isPropertyAccessExpression(node.parent) &&
      node.parent.name === node
        ? undefined
        : apiOf(node);
    if (api !== undefined) {
      const call =
        ts.isCallExpression(node.parent) && node.parent.expression === node ? node.parent : node;
      const line = lineOf(sourceFile, node);
      const site = `${enclosingDeclarationName(call.parent)}: ${compact(call.getText(sourceFile))}`;
      references.set(line, [...(references.get(line) ?? []), { api, site }]);
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  provideReferenceLines.set(sourceFile, references);
  return references;
};

const getExactSiteViolations = (sourceFile: ts.SourceFile, path: string): ReadonlySet<number> => {
  const cached = exactSiteViolationLines.get(sourceFile);
  if (cached !== undefined) {
    return cached;
  }
  const remaining = (exactEffectProvideSites[path] ?? []).map(compact);
  const lines = new Set<number>();
  for (const [line, references] of getProvideReferences(sourceFile)) {
    for (const reference of references) {
      if (!exactSiteApis.includes(reference.api)) {
        continue;
      }
      const index = remaining.indexOf(compact(reference.site));
      if (index === -1) {
        lines.add(line);
      } else {
        remaining.splice(index, 1);
      }
    }
  }
  exactSiteViolationLines.set(sourceFile, lines);
  return lines;
};

const hasAllowedEffectProvideSite = (context: CheckContext): boolean => {
  const allowedArguments = allowedEffectProvideSites[context.path];
  if (allowedArguments === undefined) {
    return false;
  }
  const code = context.lines.join("\n");
  return allowedArguments.some((argument) => code.includes(argument));
};

const hasHiddenEffectProvide = (context: CheckContext): boolean => {
  if (/\.(?:test|spec)\.tsx?$/.test(context.path) || hasLocalEffectBoundary(context)) {
    return false;
  }
  const line = context.lineNumber - 1;
  const references = getProvideReferences(context.sourceFile).get(line) ?? [];
  if (references.length === 0) {
    return false;
  }
  if (getExactSiteViolations(context.sourceFile, context.path).has(line)) {
    return true;
  }
  return (
    references.some((reference) => !exactSiteApis.includes(reference.api)) &&
    !hasAllowedEffectProvideSite(context)
  );
};

export const effectBoundaryChecks: readonly Check[] = [
  {
    message:
      "Do not escape the Effect error channel with runSync/runPromise/runFork or Schema.decodeUnknownSync.",
    test: hasEscapedEffectBoundary,
    ignoreImportLine: false,
  },
  {
    message:
      "Use Effect error channels directly; do not use Effect.either, Effect.effect, or Either in library modules.",
    test: hasForbiddenEffectConstruct,
    ignoreImportLine: false,
  },
  {
    message:
      "Library modules must not dynamically import known dependencies or relative modules; use static imports or an explicit runtime plugin boundary.",
    test: hasKnownDynamicImport,
    ignoreImportLine: false,
  },
  {
    message:
      "Library modules must use portable platform services; direct node or @effect/platform-node imports belong at application or test boundaries.",
    test: hasDirectNodeOrPlatformImport,
    ignoreImportLine: false,
  },
  {
    message:
      "Do not escape the Effect error channel through named run/decode imports; use an Effect boundary with explicit documentation.",
    test: hasNamedEffectEscape,
    ignoreImportLine: false,
  },
  {
    message: "Use Context.Service/Layer v4; do not use Context.Tag/Effect.Tag.",
    test: ({ line }) => hasLegacyEffectServiceApi(line),
    ignoreImportLine: true,
  },
  {
    message:
      "Context.Reference is only for a real default: declare it as `const Name = Context.Reference(...)` in its owner module and list Name under that path in allowedContextReferences (tooling/static-checks/src/config.ts); required dependencies use Context.Service so they appear in R.",
    test: hasUnlistedContextReference,
    ignoreImportLine: true,
  },
  {
    message:
      "Do not apply Effect/Layer provide inside the library without an adjacent `[allow-provide: reason]` boundary marker or allowlist entry.",
    test: hasHiddenEffectProvide,
    ignoreImportLine: true,
  },
];
