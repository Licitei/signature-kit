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
const contextReferenceLines = new WeakMap<ts.SourceFile, ReadonlySet<number>>();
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

type EffectBinding = "effect" | "context" | "reference";

type Origin =
  | EffectBinding
  | { readonly promise: Origin }
  | { readonly tuple: readonly (Origin | undefined)[] };

const moduleBinding = (module: string): EffectBinding | undefined => {
  if (module === "effect") return "effect";
  return module === "effect/Context" ? "context" : undefined;
};

const memberBinding = (binding: EffectBinding, member: string): EffectBinding | undefined => {
  if (binding === "effect" && member === "Context") return "context";
  return binding === "context" && member === "Reference" ? "reference" : undefined;
};

const isRelevant = (origin: Origin | undefined): boolean => {
  if (origin === undefined) return false;
  if (typeof origin === "string") return true;
  return "promise" in origin ? isRelevant(origin.promise) : origin.tuple.some(isRelevant);
};

const awaitedOrigin = (origin: Origin | undefined): Origin | undefined =>
  origin !== undefined && typeof origin !== "string" && "promise" in origin
    ? origin.promise
    : origin;

const promisedOrigin = (origin: Origin | undefined): Origin | undefined =>
  origin !== undefined && typeof origin !== "string" && "promise" in origin
    ? origin.promise
    : undefined;

const memberOrigin = (
  origin: Origin | undefined,
  member: string | undefined,
): Origin | undefined => {
  if (origin === undefined || member === undefined) return undefined;
  if (typeof origin === "string") return memberBinding(origin, member);
  return "tuple" in origin && /^\d+$/.test(member) ? origin.tuple[Number(member)] : undefined;
};

const innerExpression = (node: ts.Expression): ts.Expression =>
  ts.isParenthesizedExpression(node) ||
  ts.isAsExpression(node) ||
  ts.isSatisfiesExpression(node) ||
  ts.isNonNullExpression(node) ||
  ts.isTypeAssertionExpression(node)
    ? innerExpression(node.expression)
    : node;

const isWrapper = (node: ts.Node): boolean =>
  ts.isParenthesizedExpression(node) ||
  ts.isAsExpression(node) ||
  ts.isSatisfiesExpression(node) ||
  ts.isNonNullExpression(node) ||
  ts.isTypeAssertionExpression(node);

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

const outermostExpression = (node: ts.Node): ts.Node =>
  isWrapper(node.parent) ? outermostExpression(node.parent) : node;

const staticImportBinding = (declaration: ts.Declaration): EffectBinding | undefined => {
  const statement = ts.findAncestor(declaration, ts.isImportDeclaration);
  if (statement === undefined || !ts.isStringLiteral(statement.moduleSpecifier)) return undefined;
  const module = moduleBinding(statement.moduleSpecifier.text);
  if (module === undefined) return undefined;
  if (ts.isNamespaceImport(declaration)) return module;
  return ts.isImportSpecifier(declaration)
    ? memberBinding(module, (declaration.propertyName ?? declaration.name).text)
    : undefined;
};

const singleFileChecker = (sourceFile: ts.SourceFile): ts.TypeChecker =>
  ts
    .createProgram({
      rootNames: [sourceFile.fileName],
      options: { allowJs: true, noLib: true, noResolve: true, types: [] },
      host: {
        fileExists: (name) => name === sourceFile.fileName,
        getCanonicalFileName: (name) => name,
        getCurrentDirectory: () => "",
        getDefaultLibFileName: () => "lib.d.ts",
        getNewLine: () => "\n",
        getSourceFile: (name) => (name === sourceFile.fileName ? sourceFile : undefined),
        readFile: () => undefined,
        useCaseSensitiveFileNames: () => true,
        writeFile: () => undefined,
      },
    })
    .getTypeChecker();

const valueSymbol = (checker: ts.TypeChecker, node: ts.Identifier): ts.Symbol | undefined => {
  if (ts.isShorthandPropertyAssignment(node.parent)) {
    return checker.getShorthandAssignmentValueSymbol(node.parent);
  }
  return ts.isExportSpecifier(node.parent)
    ? checker.getExportSpecifierLocalTargetSymbol(node.parent)
    : checker.getSymbolAtLocation(node);
};

type Seen = ReadonlySet<ts.Node>;

const makeOriginResolver = (checker: ts.TypeChecker) => {
  const literalText = (node: ts.Expression, seen: Seen): string | undefined => {
    const expression = innerExpression(node);
    if (ts.isStringLiteralLike(expression) || ts.isNumericLiteral(expression)) {
      return expression.text;
    }
    if (!ts.isIdentifier(expression)) return undefined;
    const declaration = checker.getSymbolAtLocation(expression)?.declarations?.[0];
    return declaration !== undefined &&
      !seen.has(declaration) &&
      ts.isVariableDeclaration(declaration) &&
      ts.isVariableDeclarationList(declaration.parent) &&
      (declaration.parent.flags & ts.NodeFlags.Const) !== 0 &&
      declaration.initializer !== undefined
      ? literalText(declaration.initializer, new Set([...seen, declaration]))
      : undefined;
  };

  const keyText = (name: ts.PropertyName, seen: Seen): string | undefined => {
    if (ts.isComputedPropertyName(name)) return literalText(name.expression, seen);
    return ts.isIdentifier(name) || ts.isStringLiteralLike(name) || ts.isNumericLiteral(name)
      ? name.text
      : undefined;
  };

  const elementKey = (element: ts.BindingElement, seen: Seen): string | undefined => {
    if (ts.isArrayBindingPattern(element.parent)) {
      return String(element.parent.elements.indexOf(element));
    }
    if (element.propertyName !== undefined) return keyText(element.propertyName, seen);
    return ts.isIdentifier(element.name) ? element.name.text : undefined;
  };

  const elementOrigin = (element: ts.BindingElement, seen: Seen): Origin | undefined => {
    const source = patternOrigin(element.parent, seen);
    if (element.dotDotDotToken !== undefined) {
      return ts.isObjectBindingPattern(element.parent) ? source : undefined;
    }
    return memberOrigin(source, elementKey(element, seen));
  };

  const patternOrigin = (pattern: ts.BindingPattern, seen: Seen): Origin | undefined => {
    const owner = pattern.parent;
    if (ts.isBindingElement(owner)) return elementOrigin(owner, seen);
    if (ts.isParameter(owner)) return parameterOrigin(owner, seen);
    return ts.isVariableDeclaration(owner) && owner.initializer !== undefined
      ? expressionOrigin(owner.initializer, seen)
      : undefined;
  };

  const thenTarget = (call: ts.CallExpression, seen: Seen): Origin | undefined => {
    const target = innerExpression(call.expression);
    const promise = memberObject(target);
    return memberName(target) === "then" && promise !== undefined
      ? promisedOrigin(expressionOrigin(promise, seen))
      : undefined;
  };

  const parameterOrigin = (parameter: ts.ParameterDeclaration, seen: Seen): Origin | undefined => {
    const callback = parameter.parent;
    if (!(ts.isArrowFunction(callback) || ts.isFunctionExpression(callback))) return undefined;
    const parameters = callback.parameters.filter(
      (item) => !(ts.isIdentifier(item.name) && item.name.text === "this"),
    );
    if (parameters[0] !== parameter) return undefined;
    const argument = outermostExpression(callback);
    const call = argument.parent;
    return ts.isCallExpression(call) && call.arguments[0] === argument
      ? thenTarget(call, seen)
      : undefined;
  };

  const declarationOrigin = (declaration: ts.Declaration, seen: Seen): Origin | undefined => {
    if (seen.has(declaration)) return undefined;
    const next = new Set([...seen, declaration]);
    if (ts.isNamespaceImport(declaration) || ts.isImportSpecifier(declaration)) {
      return staticImportBinding(declaration);
    }
    if (ts.isBindingElement(declaration)) return elementOrigin(declaration, next);
    if (ts.isParameter(declaration)) return parameterOrigin(declaration, next);
    return ts.isVariableDeclaration(declaration) && declaration.initializer !== undefined
      ? expressionOrigin(declaration.initializer, next)
      : undefined;
  };

  const isPromiseAll = (call: ts.CallExpression): boolean => {
    const target = innerExpression(call.expression);
    const owner = memberObject(target);
    const receiver = owner === undefined ? undefined : innerExpression(owner);
    return (
      memberName(target) === "all" &&
      receiver !== undefined &&
      ts.isIdentifier(receiver) &&
      receiver.text === "Promise"
    );
  };

  const callOrigin = (call: ts.CallExpression, seen: Seen): Origin | undefined => {
    if (call.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const specifier = call.arguments[0];
      const module = specifier === undefined ? undefined : literalText(specifier, seen);
      const binding = module === undefined ? undefined : moduleBinding(module);
      return binding === undefined ? undefined : { promise: binding };
    }
    const values = call.arguments[0];
    if (!isPromiseAll(call) || values === undefined) return undefined;
    const tuple = expressionOrigin(values, seen);
    return tuple !== undefined && typeof tuple !== "string" && "tuple" in tuple
      ? { promise: { tuple: tuple.tuple.map(awaitedOrigin) } }
      : undefined;
  };

  const expressionOrigin = (node: ts.Expression, seen: Seen): Origin | undefined => {
    const expression = innerExpression(node);
    if (ts.isIdentifier(expression)) {
      const declaration = valueSymbol(checker, expression)?.declarations?.[0];
      return declaration === undefined ? undefined : declarationOrigin(declaration, seen);
    }
    if (ts.isAwaitExpression(expression)) {
      return awaitedOrigin(expressionOrigin(expression.expression, seen));
    }
    if (ts.isPropertyAccessExpression(expression)) {
      return memberOrigin(expressionOrigin(expression.expression, seen), expression.name.text);
    }
    if (ts.isElementAccessExpression(expression)) {
      return memberOrigin(
        expressionOrigin(expression.expression, seen),
        literalText(expression.argumentExpression, seen),
      );
    }
    if (ts.isArrayLiteralExpression(expression)) {
      const spread = expression.elements.findIndex(ts.isSpreadElement);
      const elements = spread === -1 ? expression.elements : expression.elements.slice(0, spread);
      const tuple = elements.map((element) => expressionOrigin(element, seen));
      return tuple.some(isRelevant) ? { tuple } : undefined;
    }
    return ts.isCallExpression(expression) ? callOrigin(expression, seen) : undefined;
  };

  return {
    literalText,
    elementKey,
    elementOrigin,
    parameterOrigin,
    expressionOrigin,
    isPromiseAll,
  };
};

const constructionOwner = (callee: ts.Node): string | undefined => {
  if (!ts.isCallExpression(callee.parent) || callee.parent.expression !== callee) return undefined;
  const construction = outermostExpression(callee.parent);
  const parent = construction.parent;
  if (ts.isVariableDeclaration(parent) && parent.initializer === construction) {
    return ts.isIdentifier(parent.name) &&
      (parent.parent.flags & ts.NodeFlags.Const) !== 0 &&
      ts.isSourceFile(parent.parent.parent.parent)
      ? parent.name.text
      : undefined;
  }
  return ts.isExpressionWithTypeArguments(parent) &&
    ts.isHeritageClause(parent.parent) &&
    ts.isClassDeclaration(parent.parent.parent) &&
    ts.isSourceFile(parent.parent.parent.parent)
    ? parent.parent.parent.name?.text
    : undefined;
};

const isTypeOnly = (node: ts.Node): boolean =>
  ts.isImportDeclaration(node) ||
  ts.isInterfaceDeclaration(node) ||
  ((ts.isExportDeclaration(node) || ts.isExportSpecifier(node)) && node.isTypeOnly) ||
  (ts.isHeritageClause(node) && node.token === ts.SyntaxKind.ImplementsKeyword) ||
  (ts.isTypeNode(node) && !ts.isExpressionWithTypeArguments(node));

const isValueIdentifier = (node: ts.Identifier): boolean => {
  const parent = node.parent;
  return !(
    (ts.isVariableDeclaration(parent) && parent.name === node) ||
    (ts.isParameter(parent) && parent.name === node) ||
    (ts.isBindingElement(parent) && parent.initializer !== node) ||
    (ts.isPropertyAccessExpression(parent) && parent.name === node) ||
    (ts.isPropertyAssignment(parent) && parent.name === node)
  );
};

const isOriginCandidate = (node: ts.Node): node is ts.Expression =>
  (ts.isIdentifier(node) && isValueIdentifier(node)) ||
  ts.isPropertyAccessExpression(node) ||
  ts.isElementAccessExpression(node) ||
  ts.isAwaitExpression(node) ||
  ts.isCallExpression(node) ||
  ts.isArrayLiteralExpression(node) ||
  isWrapper(node);

const getContextReferenceLines = (sourceFile: ts.SourceFile, path: string): ReadonlySet<number> => {
  const cached = contextReferenceLines.get(sourceFile);
  if (cached !== undefined) return cached;
  const lines = new Set<number>();
  contextReferenceLines.set(sourceFile, lines);
  const importsEffect = sourceFile.statements.some(
    (statement) =>
      ts.isImportDeclaration(statement) &&
      ts.isStringLiteral(statement.moduleSpecifier) &&
      moduleBinding(statement.moduleSpecifier.text) !== undefined,
  );
  if (!importsEffect && !/\bimport\s*\(/.test(sourceFile.text)) return lines;
  const resolver = makeOriginResolver(singleFileChecker(sourceFile));
  const allowed = allowedContextReferences[path] ?? [];
  const none: Seen = new Set();
  const flag = (node: ts.Node): void => {
    lines.add(lineOf(sourceFile, node));
  };
  const consumes = (node: ts.Expression): boolean => {
    const parent = node.parent;
    if (isWrapper(parent) || ts.isAwaitExpression(parent) || ts.isExpressionStatement(parent)) {
      return true;
    }
    if (ts.isPropertyAccessExpression(parent)) return true;
    if (ts.isArrayLiteralExpression(parent)) {
      const spread = parent.elements.findIndex(ts.isSpreadElement);
      return spread === -1 || parent.elements.indexOf(node) < spread;
    }
    if (ts.isElementAccessExpression(parent)) {
      return (
        parent.expression !== node ||
        resolver.literalText(parent.argumentExpression, none) !== undefined
      );
    }
    if (ts.isVariableDeclaration(parent)) return parent.initializer === node;
    return (
      ts.isCallExpression(parent) &&
      (parent.expression === node ||
        (parent.arguments[0] === node &&
          resolver.isPromiseAll(parent) &&
          ts.isArrayLiteralExpression(innerExpression(node))))
    );
  };
  const checkPattern = (name: ts.BindingName, origin: Origin | undefined): void => {
    if (ts.isIdentifier(name)) {
      if (origin === "reference") flag(name);
      return;
    }
    for (const element of name.elements) {
      if (ts.isOmittedExpression(element)) continue;
      const key = resolver.elementKey(element, none);
      const relevant = isRelevant(origin);
      if (relevant && (element.dotDotDotToken !== undefined || key === undefined)) {
        flag(element);
        continue;
      }
      checkPattern(element.name, resolver.elementOrigin(element, none));
    }
  };
  const hasOpaqueThenCallback = (call: ts.CallExpression): boolean => {
    const target = innerExpression(call.expression);
    const promise = memberObject(target);
    const callback = call.arguments[0];
    const inner = callback === undefined ? undefined : innerExpression(callback);
    return (
      memberName(target) === "then" &&
      promise !== undefined &&
      isRelevant(resolver.expressionOrigin(promise, none)) &&
      !(inner !== undefined && (ts.isArrowFunction(inner) || ts.isFunctionExpression(inner)))
    );
  };
  const checkExpression = (node: ts.Expression): void => {
    if (ts.isCallExpression(node) && hasOpaqueThenCallback(node)) flag(node);
    const origin = resolver.expressionOrigin(node, none);
    if (!isRelevant(origin)) return;
    const parent = node.parent;
    if (ts.isCallExpression(parent) && parent.expression === node) {
      if (origin !== "reference") return;
      const owner = constructionOwner(node);
      if (owner === undefined || !allowed.includes(owner)) flag(node);
      return;
    }
    if (!consumes(node)) flag(node);
  };
  const visit = (node: ts.Node): void => {
    if (isTypeOnly(node)) return;
    if (ts.isVariableDeclaration(node) && node.initializer !== undefined) {
      checkPattern(node.name, resolver.expressionOrigin(node.initializer, none));
    }
    if (ts.isParameter(node)) checkPattern(node.name, resolver.parameterOrigin(node, none));
    if (isOriginCandidate(node)) checkExpression(node);
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return lines;
};

const hasUnlistedContextReference = (context: CheckContext): boolean =>
  getContextReferenceLines(context.sourceFile, context.path).has(context.lineNumber - 1);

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
    ignoreImportLine: false,
  },
  {
    message:
      "Do not apply Effect/Layer provide inside the library without an adjacent `[allow-provide: reason]` boundary marker or allowlist entry.",
    test: hasHiddenEffectProvide,
    ignoreImportLine: true,
  },
];
